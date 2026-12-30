import { validateReplyMessages } from "../line/client";
import { manualUploadReadyCard } from "../line/upload-card";
import type { TerminalResultV1 } from "../line/reply-types";
import type { Env } from "../env";
import type { ImageSource, SourcePhoto } from "../icloud/types";
import { serializeContext, parseContext } from "../db/execution-context-repository";
import type { OperationContext } from "../settings/schema";
import { captureICloudImportSource } from "../settings/icloud-source";
import { loadSettingsSnapshot } from "../settings/runtime";
import { importWorkflowId, sha256Hex } from "../shared/ids";
import { OperationalError } from "../shared/errors";
import { renderAirtablePreview } from "./preview";
import { isCaptureEligible } from "./capture-cutoff";
import { computeGroupHash } from "./grouping";
import type { ImportServiceDeps } from "./service";
import type { ManualBatchState } from "./manual-types";

const clock = { now: () => new Date() };
export const manualTerminalExpiry = (now: Date) => new Date(+now + 7 * 86400000).toISOString();
export const manualIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export type ManualBatch = {
  id: string;
  import_run_id: string;
  album_id: string;
  group_id: string;
  web_origin: string;
  recaptures_table_id: string | null;
  expires_at: string;
  has_more_photos: number;
  state: ManualBatchState;
  revision: number;
  generation: number;
  starts_json: string;
  review_json: string | null;
  error_code: string | null;
  settings_context_json: string;
};

export type ManualPhoto = {
  apple_photo_id: string;
  ordinal: number;
  capture_at: string | null;
  original_key: string | null;
};

export function readManualBatch(db: D1Database, runId: string) {
  return db.prepare(`SELECT b.*, r.settings_context_json FROM manual_upload_batches b
    JOIN import_runs r ON r.id=b.import_run_id WHERE b.import_run_id=?`).bind(runId).first<ManualBatch>();
}

export function manualContext(batch: ManualBatch) {
  const context = parseContext(batch.settings_context_json);
  if (!context?.importSource || context.importSource.sourceAlbumId !== batch.album_id ||
    context.replyGroupId !== batch.group_id) throw new Error("manual_context_changed");
  return { ...context, importSource: context.importSource };
}

export async function checkManualPolicy(env: Env, batch: ManualBatch) {
  if (env.CONFIGURATION_MODE === "maintenance" || manualWebOrigin(env) !== batch.web_origin) return false;
  const { settings: { config: pinned } } = manualContext(batch);
  const { config } = await loadSettingsSnapshot(env);
  return config.lineAllowedGroupIds.includes(batch.group_id) &&
    config.airtableBaseId === pinned.airtableBaseId &&
    config.airtableProductsTableId === pinned.airtableProductsTableId &&
    config.productIdPrefix === pinned.productIdPrefix &&
    JSON.stringify(Object.entries(config.airtableProductFieldMap ?? {}).sort()) ===
      JSON.stringify(Object.entries(pinned.airtableProductFieldMap ?? {}).sort()) &&
    (env.AIRTABLE_RECAPTURES_TABLE_ID ?? null) === batch.recaptures_table_id;
}

export function manualWebOrigin(env: Pick<Env, "MANUAL_UPLOAD_WEB_ORIGIN">): string | null {
  try {
    const origin = new URL(env.MANUAL_UPLOAD_WEB_ORIGIN ?? "");
    return origin.origin === env.MANUAL_UPLOAD_WEB_ORIGIN &&
      (origin.protocol === "https:" || (origin.protocol === "http:" && ["localhost", "127.0.0.1"].includes(origin.hostname)))
      ? origin.origin : null;
  } catch {
    return null;
  }
}

async function dispatchManualPreparation(env: Env, batch: ManualBatch, recovering = false) {
  const id = importWorkflowId(batch.import_run_id);
  const status = () => env.IMPORT_WORKFLOW.get(id).then(instance => instance.status()).catch(() => null);
  if (recovering) {
    const state = await status();
    if (state && ["errored", "terminated", "complete"].includes(state.status)) {
      await finishManualPreparation(env, batch, "manual_preview_interrupted");
      return;
    }
  }
  try {
    await env.IMPORT_WORKFLOW.createBatch([{ id, params: { kind: "manual-prepare", importRunId: batch.import_run_id } }]);
  } catch {
    const saved = await status();
    if (!saved || saved.status === "unknown") {
      throw new OperationalError("workflow_start_failed", "Manual preview workflow handoff unconfirmed", true);
    }
  }
}

export async function startManualBatch(env: Env, runId: string, context: OperationContext) {
  const existing = await readManualBatch(env.DB, runId);
  const groupId = context.replyGroupId;
  const origin = manualWebOrigin(env);
  if (!groupId || !context.settings.config.lineAllowedGroupIds.includes(groupId) ||
    (existing ? existing.group_id !== groupId : !origin)) {
    return Response.json({ status: "import_trigger_failed" }, { status: 503 });
  }
  if (!existing) {
    const source = context.importSource ?? await captureICloudImportSource(env, context.settings.config);
    const now = clock.now();
    try {
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO import_runs (id,source_album_id,trigger,status,started_at,settings_context_json)
          VALUES (?,?,'line','running',?,?)`).bind(runId, source.sourceAlbumId, now.toISOString(), serializeContext({ ...context, importSource: source })),
        env.DB.prepare(`INSERT INTO manual_upload_batches
          (id,import_run_id,album_id,group_id,web_origin,recaptures_table_id,expires_at,state)
          VALUES (?,?,?,?,?,?,?,'preparing')`).bind(crypto.randomUUID(), runId, source.sourceAlbumId, groupId,
          origin, env.AIRTABLE_RECAPTURES_TABLE_ID ?? null, manualTerminalExpiry(now)),
      ]);
    } catch (error) {
      if (!await readManualBatch(env.DB, runId)) {
        const owner = await env.DB.prepare("SELECT id FROM import_runs WHERE source_album_id=? AND status='running'")
          .bind(source.sourceAlbumId).first<{ id: string }>();
        if (owner) {
          const previous = await readManualBatch(env.DB, owner.id);
          if (previous?.group_id === groupId && previous.state === "preparing") {
            await dispatchManualPreparation(env, previous, true);
          }
          return Response.json({ status: "already_running" }, { status: 409 });
        }
        throw error;
      }
    }
  }
  const accepted = existing ?? await readManualBatch(env.DB, runId);
  if (!accepted || accepted.group_id !== groupId) return Response.json({ status: "busy" }, { status: 409 });
  if (accepted.state === "preparing") await dispatchManualPreparation(env, accepted, existing !== null);
  return Response.json({ status: "preparing_manual", importRunId: runId }, { status: 202 });
}

export async function manualPhotos(db: D1Database, batch: ManualBatch) {
  return (await db.prepare("SELECT apple_photo_id,ordinal,capture_at,original_key FROM manual_upload_photos WHERE batch_id=? ORDER BY ordinal")
    .bind(batch.id).all<ManualPhoto>()).results;
}

export function manualPreviewKey(batchId: string, ordinal: number) {
  return `private/manual-upload/${batchId}/${ordinal}.jpg`;
}

async function orderedManualAlbum(batch: ManualBatch, source: ImageSource) {
  const snapshot = await source.getSnapshot();
  const photos = [...snapshot.photos].sort((a, b) => a.position - b.position);
  if (snapshot.sourceAlbumId !== batch.album_id || new Set(photos.map(photo => photo.applePhotoId)).size !== photos.length ||
    photos.some((photo, index) => photo.sourceAlbumId !== batch.album_id || photo.position !== index || photo.captureAt === null))
    throw new OperationalError("manual_album_order", "Album order or photo identity is incomplete", false);
  return photos;
}

function checkRetainedOrder(photos: SourcePhoto[], reserved: ManualPhoto[][]) {
  const byId = new Map(photos.map(photo => [photo.applePhotoId, photo]));
  for (const rows of reserved) {
    const first = byId.get(rows[0]!.apple_photo_id);
    for (const [index, row] of rows.entries()) {
      const photo = first && photos[first.position + index];
      if (!photo || row.ordinal !== index || photo.applePhotoId !== row.apple_photo_id || photo.captureAt !== row.capture_at)
        throw new OperationalError("manual_photo_changed", "A reserved run is missing photos or has changed order", false);
    }
  }
  return byId;
}

// Before reserving ordinals, allow a fresh scan only when the original sequence
// is intact and iCloud has inserted new photos. Signed download URLs may rotate.
function checkAlbumSync(initial: SourcePhoto[], refreshed: SourcePhoto[], retained: ManualPhoto[][]) {
  let matched = 0;
  for (const photo of refreshed) {
    const previous = initial[matched];
    if (previous && previous.applePhotoId === photo.applePhotoId && previous.captureAt === photo.captureAt) matched++;
  }
  if (matched !== initial.length) {
    throw new OperationalError("manual_photo_changed", "Album photos disappeared or changed during preparation", false);
  }
  if (refreshed.length > initial.length) {
    checkRetainedOrder(refreshed, retained);
    throw new OperationalError("manual_album_syncing", "New photos arrived while iCloud was syncing", true);
  }
}

async function retainedBatches(db: D1Database, albumId: string) {
  const { results } = await db.prepare(`SELECT batch_id,apple_photo_id,ordinal,capture_at,original_key
    FROM manual_upload_photos WHERE album_id=? ORDER BY batch_id,ordinal`)
    .bind(albumId).all<ManualPhoto & { batch_id: string }>();
  const batches = new Map<string, ManualPhoto[]>();
  for (const row of results) {
    if (!batches.has(row.batch_id)) batches.set(row.batch_id, []);
    batches.get(row.batch_id)!.push(row);
  }
  return [...batches.values()];
}

async function selectPhotos(db: D1Database, batch: ManualBatch, source: ImageSource) {
  const photos = await orderedManualAlbum(batch, source);
  type HeldMember = {
    id: string;
    run_status: string;
    state: string;
    failure_reason: string | null;
    attempt_count: number;
    product_id: string | null;
    airtable_record_id: string | null;
    claim_group_id: string | null;
    group_hash: string;
    first_photo_id: string;
    last_photo_id: string;
    ordinal: number | null;
    apple_photo_id: string | null;
    marker_kind: string | null;
  };
  const [{ results: history }, retained, checkpoint, { results: held }] = await Promise.all([
    db.prepare("SELECT apple_photo_id FROM photo_assets WHERE source_album_id=?").bind(batch.album_id).all<{ apple_photo_id: string }>(),
    retainedBatches(db, batch.album_id),
    db.prepare("SELECT last_position FROM import_checkpoints WHERE source_album_id=?").bind(batch.album_id).first<{ last_position: number }>(),
    db.prepare(`SELECT g.id,r.status AS run_status,g.state,g.failure_reason,g.attempt_count,g.product_id,
      g.airtable_record_id,c.group_id AS claim_group_id,g.group_hash,g.first_photo_id,g.last_photo_id,
      m.ordinal,m.apple_photo_id,
      COALESCE(a.marker_kind,CASE WHEN a.is_marker=1 THEN 'product_start' WHEN a.is_marker=0 THEN 'none' END) AS marker_kind
      FROM product_groups g JOIN import_runs r ON r.id=g.import_run_id
      LEFT JOIN airtable_create_claims c ON c.group_id=g.id
      LEFT JOIN product_group_image_members m ON m.group_id=g.id
      LEFT JOIN photo_assets a ON a.source_album_id=r.source_album_id AND a.apple_photo_id=m.apple_photo_id
      WHERE r.source_album_id=? AND g.state!='succeeded'
      AND NOT EXISTS (SELECT 1 FROM manual_upload_batches b WHERE b.import_run_id=r.id)
      ORDER BY g.id,m.ordinal`).bind(batch.album_id).all<HeldMember>(),
  ]);
  const qr = new Set(history.map(row => row.apple_photo_id));
  if (held.length) {
    if (!checkpoint || checkpoint.last_position < 0 || qr.size !== checkpoint.last_position + 1 ||
      photos.length < qr.size || photos.slice(0, qr.size).some(photo => !qr.has(photo.applePhotoId))) {
      throw new OperationalError("manual_qr_history", "Resolve earlier QR imports before preparing a manual batch", false);
    }
    const groups = new Map<string, HeldMember[]>();
    for (const row of held) {
      if (!groups.has(row.id)) groups.set(row.id, []);
      groups.get(row.id)!.push(row);
    }
    for (const members of groups.values()) {
      const group = members[0]!;
      if (group.run_status !== "completed_with_failures" || group.state !== "failed" ||
        !["confirmed_group_membership_changed", "insufficient_product_photos"].includes(group.failure_reason ?? "") ||
        group.attempt_count !== 0 || group.product_id !== null || group.airtable_record_id !== null || group.claim_group_id !== null ||
        members.some((member, index) => member.ordinal !== index || !member.apple_photo_id || !qr.has(member.apple_photo_id) ||
          member.marker_kind !== (index === 0 ? "product_start" : "none")) ||
        group.apple_photo_id !== group.first_photo_id || members.at(-1)!.apple_photo_id !== group.last_photo_id ||
        await computeGroupHash(batch.album_id, members.map(member => ({ applePhotoId: member.apple_photo_id! }))) !== group.group_hash) {
        throw new OperationalError("manual_qr_history", "Resolve earlier QR imports before preparing a manual batch", false);
      }
    }
  }
  checkRetainedOrder(photos, retained);
  const reserved = new Set(retained.flat().map(row => row.apple_photo_id));
  const cutoff = manualContext(batch).importSource.cutoff;
  const eligible = photos.filter(photo => isCaptureEligible(photo.captureAt, cutoff));
  const candidates = eligible.filter(photo => !qr.has(photo.applePhotoId) && !reserved.has(photo.applePhotoId));
  const boundary = Math.max(checkpoint?.last_position ?? -1, ...eligible.filter(photo => qr.has(photo.applePhotoId)).map(photo => photo.position));
  if ((history.length && !checkpoint) || candidates.some(photo => photo.position <= boundary)) {
    throw new OperationalError("manual_qr_history", "New photos overlap or precede earlier album history", false);
  }
  const gap = candidates.findIndex((photo, index) => index > 0 && photo.position !== candidates[index - 1]!.position + 1);
  const refreshed = await orderedManualAlbum(batch, source);
  checkAlbumSync(photos, refreshed, retained);
  return { photos: gap === -1 ? candidates : candidates.slice(0, gap), hasMore: gap !== -1, refreshed };
}

type ManualPreviewDeps = Pick<ImportServiceDeps, "imageSource" | "marker" | "assets">;
type ManualPreviewRange = { offset: number; expectedCount?: number };

export const manualPreviewChunkSize = 40;

export function assertManualPhotoResponse(response: Response, code: string) {
  if (response.ok) return;
  throw new OperationalError(code, code, response.status === 429 || response.status >= 500);
}

export async function prepareManualBatch(env: Env, batch: ManualBatch, deps: ManualPreviewDeps) {
  await prepareManualPreviewChunk(env, batch, deps);
}

export async function prepareManualPreviewChunk(env: Env, batch: ManualBatch, deps: ManualPreviewDeps, range?: ManualPreviewRange) {
  if (batch.state !== "preparing") return 0;
  if (!await checkManualPolicy(env, batch)) throw new OperationalError("manual_policy_changed", "Upload policy changed", false);
  let reserved = await manualPhotos(env.DB, batch);
  if (range?.expectedCount !== undefined && reserved.length !== range.expectedCount) {
    throw new OperationalError("manual_photo_changed", "The frozen photo count changed", false);
  }
  const selection = reserved.length ? null : await selectPhotos(env.DB, batch, deps.imageSource);
  if (selection) {
    const { photos, hasMore } = selection;
    if (!photos.length) return 0;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO manual_upload_photos (batch_id,album_id,apple_photo_id,ordinal,capture_at)
        SELECT ?,?,json_extract(value,'$.applePhotoId'),CAST(key AS INTEGER),json_extract(value,'$.captureAt') FROM json_each(?)`)
        .bind(batch.id, batch.album_id, JSON.stringify(photos.map(({ applePhotoId, captureAt }) => ({ applePhotoId, captureAt })))),
      env.DB.prepare("UPDATE manual_upload_batches SET has_more_photos=? WHERE id=?").bind(Number(hasMore), batch.id),
    ]);
    reserved = await manualPhotos(env.DB, batch);
  }
  const photos = selection?.refreshed ?? await orderedManualAlbum(batch, deps.imageSource);
  const byId = checkRetainedOrder(photos, await retainedBatches(env.DB, batch.album_id));
  const rows = range ? reserved.slice(range.offset, range.offset + manualPreviewChunkSize) : reserved;
  for (const row of rows) {
    if (row.original_key) continue;
    const photo = byId.get(row.apple_photo_id)!;
    const downloaded = await deps.imageSource.download(photo, { retryExpiredUrl: true });
    assertManualPhotoResponse(downloaded, "manual_download_failed");
    const bytes = await downloaded.arrayBuffer();
    if (!bytes.byteLength) throw new Error("manual_download_empty");
    if (await deps.marker.detect(bytes) !== "none")
      throw new OperationalError("manual_mixed_qr", "Remove QR markers before scanning again", false);
    const { r2Key } = await deps.assets.putIfAbsent(await sha256Hex(bytes), "jpg", bytes, photo.mediaType);
    const preview = await renderAirtablePreview(env.IMAGES, new Blob([bytes]).stream(),
      response => assertManualPhotoResponse(response, "product_image_preview_invalid"));
    const previewBytes = await preview.arrayBuffer();
    if (!previewBytes.byteLength) throw new Error("manual_preview_empty");
    await env.IMAGES_BUCKET.put(manualPreviewKey(batch.id, row.ordinal), previewBytes, { httpMetadata: { contentType: "image/jpeg" } });
    await env.DB.prepare("UPDATE manual_upload_photos SET original_key=? WHERE batch_id=? AND ordinal=?")
      .bind(r2Key, batch.id, row.ordinal).run();
  }
  return reserved.length;
}

export async function finishManualPreparation(env: Env, batch: ManualBatch, error?: string) {
  const [photos, latest] = await Promise.all([manualPhotos(env.DB, batch), readManualBatch(env.DB, batch.import_run_id)]);
  if (latest?.state !== "preparing") return;
  if (!error && photos.some(photo => !photo.original_key)) throw new Error("manual_preview_incomplete");
  const state = error ? "failed" : photos.length ? "editing" : "empty";
  const current = await loadSettingsSnapshot(env);
  const batchUrl = `${batch.web_origin}/upload/${batch.id}`;
  const message = state === "editing"
    ? manualUploadReadyCard(photos.length, batchUrl, current.config.publicBaseUrl, !!latest.has_more_photos)
    : {
        type: "text" as const,
        text: state === "empty" ? "ไม่มีรูปใหม่สำหรับจัดกลุ่ม"
          : error === "manual_album_syncing" && !photos.length
            ? "iCloud ยังซิงก์รูปอยู่ รอให้ซิงก์เสร็จแล้วส่ง /upload อีกครั้ง"
            : `เตรียมรูปไม่สำเร็จ (${error}) เปิดชุดนี้เพื่อยกเลิกและสแกนใหม่\n${batchUrl}`,
      };
  const result: TerminalResultV1 = {
    schemaVersion: 1, kind: "import", runId: batch.import_run_id, generation: 1, notificationCycle: 1,
    outcome: error ? "failed" : "success", messages: [message],
  };
  validateReplyMessages(result.messages);
  const now = clock.now();
  const [updated, released] = await env.DB.batch([
    env.DB.prepare("UPDATE manual_upload_batches SET state=?,error_code=?,expires_at=? WHERE id=? AND state='preparing'")
      .bind(state, error ?? null, manualTerminalExpiry(now), batch.id),
    env.DB.prepare(`UPDATE import_runs SET status=?,finished_at=?,failure_reason=?
      WHERE id=? AND status='running' AND changes()=1`)
      .bind(error ? "completed_with_failures" : "completed", now.toISOString(), error ?? null, batch.import_run_id),
    ...(current.config.lineAllowedGroupIds.includes(batch.group_id)
      ? [env.DB.prepare(`INSERT INTO line_result_outbox (result_key,group_id,result_json,created_at)
        SELECT ?,?,?,? WHERE changes()=1
        ON CONFLICT(result_key) DO UPDATE SET group_id=CASE
          WHEN group_id=excluded.group_id AND result_json=excluded.result_json THEN group_id ELSE NULL END`)
        .bind(JSON.stringify(["import", batch.import_run_id, 1, 1, "manual-preparation"]), batch.group_id, JSON.stringify(result), now.toISOString())]
      : []),
  ]);
  if (updated?.meta.changes !== released?.meta.changes) throw new Error("manual_run_inconsistent");
}
