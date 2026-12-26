import { createImportRepository } from "../db/import-repository";
import { claimManualRecapture } from "../db/manual-upload-repository";
import { createAuditLog } from "../db/audit";
import { createSequenceRepository } from "../db/sequence-repository";
import type { Env } from "../env";
import { newCorrelationId } from "../shared/ids";
import { todayBangkokDate } from "../shared/time";
import { createAirtableProductsClient, createAirtableRecapturesClient } from "./airtable-products";
import { createAssetStore } from "./asset-store";
import { computeGroupHash, computeRecaptureGroupHash } from "./grouping";
import { checkManualPolicy, manualContext, manualPhotos, manualTerminalExpiry, readManualBatch, type ManualBatch, type ManualPhoto } from "./manual-batch";
import { canApplyManualReview, resolveManualTargets, sameManualTarget, savedManualReview } from "./manual-review";
import { runMergeRecapture } from "./merge-recaptures";
import { processProductGroupAttempt, signGroupPhotos } from "./service";
import type { ManualGroup } from "./manual-types";

export const manualApplyId = (runId: string, generation: number) => `manual-apply-${runId}-${generation}`;
const clock = { now: () => new Date() };

async function groupIdentity(batch: ManualBatch, action: ManualGroup["start"]["action"], photos: ManualPhoto[]) {
  const members = photos.map(photo => {
    if (!photo.original_key) throw new Error("manual_original_missing");
    return { applePhotoId: photo.apple_photo_id, r2Key: photo.original_key };
  });
  const first = members[0];
  const last = members.at(-1);
  if (!first || !last) throw new Error("manual_group_empty");
  const hash = action === "recapture"
    ? await computeRecaptureGroupHash(batch.album_id, first.applePhotoId)
    : await computeGroupHash(batch.album_id, members);
  return { hash, first, last, members };
}

async function applyManualGroup(env: Env, batch: ManualBatch, group: ManualGroup, photos: ManualPhoto[]) {
  if (group.start.action === "ignore") return;
  if (!await checkManualPolicy(env, batch)) throw new Error("manual_policy_changed");
  const config = manualContext(batch).settings.config;
  const ids = { next: newCorrelationId };
  const repo = createImportRepository(env.DB, ids, clock);
  const { hash, first, last, members } = await groupIdentity(batch, group.start.action, photos);
  const previous = await repo.findGroupByHash(hash);
  if (previous?.state === "succeeded" && previous.importRunId === batch.import_run_id) return;
  if ((previous && previous.importRunId !== batch.import_run_id) ||
    await repo.findConfirmedOverlap(batch.album_id, hash, members.map(photo => photo.applePhotoId))) throw new Error("manual_group_overlap");
  const row = await repo.upsertPendingGroup({
    id: hash, importRunId: batch.import_run_id, ordinal: group.start.position,
    groupHash: hash, firstPhotoId: first.applePhotoId, lastPhotoId: last.applePhotoId, photos: members,
    manualApply: { batchId: batch.id, generation: batch.generation },
  });
  const fetcher = fetch.bind(globalThis);
  const target = { baseId: config.airtableBaseId, tableId: config.airtableProductsTableId,
    token: env.AIRTABLE_TOKEN, fetch: fetcher, fieldMap: config.airtableProductFieldMap };
  const assets = createAssetStore(env.IMAGES_BUCKET, {
    signingSecret: env.ASSET_URL_SIGNING_SECRET, publicBaseUrl: config.publicBaseUrl,
  }, clock, env.DB);
  const persisted = {
    groupId: hash, groupRowId: row.id, ordinal: group.start.position,
    markerPhotoId: first.applePhotoId, attachablePhotos: members,
  };
  if (group.start.action === "new") {
    const deps = {
      assets, repo, sequences: createSequenceRepository(env.DB),
      audit: createAuditLog(env.DB, ids, clock), airtable: createAirtableProductsClient(target),
      productIdPrefix: config.productIdPrefix, airtableBaseId: target.baseId, airtableTableId: target.tableId,
      assetUrlTtlSeconds: 300,
    };
    await processProductGroupAttempt(deps, persisted, batch.import_run_id, { manual: true });
    return;
  }
  const recapturesTableId = batch.recaptures_table_id;
  if (!recapturesTableId || !group.match) throw new Error("manual_recapture_not_reviewed");
  const productRecordId = group.match.recordId;
  const lock = await claimManualRecapture(env.DB, batch, group, row.id, { ...target, recordId: productRecordId });
  try {
    const current = await resolveManualTargets(env, batch, [{ start: group.start, count: group.count }]);
    if (!canApplyManualReview(current) || !sameManualTarget(group, current[0]!)) throw new Error("manual_target_changed");
    const recordId = lock.intent?.recordId ?? await createAirtableRecapturesClient({
      ...target,
      tableId: recapturesTableId,
      fetch: async (input, init) => {
        if (init?.method === "PATCH") await lock.assertActive();
        return fetcher(input, init);
      },
    }).saveRecapture({
      productRecordId, systemGroupId: hash, uploadDate: todayBangkokDate({ now: () => new Date(row.createdAt) }),
      productImages: await signGroupPhotos({ assets, assetUrlTtlSeconds: 300 }, persisted),
    });
    const summary = await runMergeRecapture({
      env: { AIRTABLE_BASE_ID: target.baseId, AIRTABLE_TOKEN: target.token,
        AIRTABLE_PRODUCTS_TABLE_ID: target.tableId, AIRTABLE_RECAPTURES_TABLE_ID: recapturesTableId,
        AIRTABLE_PRODUCT_FIELD_MAP: target.fieldMap },
      target: { recordId, productRecordId, systemGroupId: hash }, fetch: fetcher, manualWrite: lock,
    });
    if (summary.failed || summary.applied !== 1) throw new Error("manual_recapture_merge_pending");
    await lock.finish(recordId, clock.now().toISOString());
  } catch (error) {
    if (!await lock.releaseBeforeWrite()) {
      throw new Error("manual_recapture_unresolved", { cause: error });
    }
    throw error;
  }
}

type ApplyStep = { do<T>(name: string, callback: () => Promise<T>): Promise<T> };

export async function runManualApply(env: Env, runId: string, generation: number, step: ApplyStep) {
  const batch = await readManualBatch(env.DB, runId);
  if (!batch || batch.generation !== generation || batch.state !== "applying") return;
  try {
    const photos = await manualPhotos(env.DB, batch);
    const groups = savedManualReview(batch);
    if (!canApplyManualReview(groups)) throw new Error("manual_review_missing");
    const valid = await step.do("verify-reviewed-targets", async () => {
      if (!await checkManualPolicy(env, batch)) throw new Error("manual_policy_changed");
      const { results: persisted } = await env.DB.prepare("SELECT ordinal,state FROM product_groups WHERE import_run_id=?")
        .bind(runId).all<{ ordinal: number; state: string }>();
      const completed = new Set(persisted.filter(row => row.state === "succeeded").map(row => row.ordinal));
      const unfinished = groups.filter(group => !completed.has(group.start.position));
      const current = await resolveManualTargets(env, batch, unfinished.map(({ start, count }) => ({ start, count })));
      const changed = current.map((group, index) => sameManualTarget(unfinished[index]!, group)
        ? group : { ...group, error: group.error ?? "code_changed" });
      if (changed.every(group => !group.error)) return true;
      await env.DB.batch([
        env.DB.prepare(`UPDATE manual_upload_batches
          SET state=CASE WHEN EXISTS (SELECT 1 FROM product_groups WHERE import_run_id=?) THEN 'retry' ELSE 'editing' END,
            error_code='review_targets_changed',
            review_json=CASE WHEN EXISTS (SELECT 1 FROM product_groups WHERE import_run_id=?) THEN review_json ELSE ? END
          WHERE id=? AND state='applying' AND generation=?`)
          .bind(runId, runId, JSON.stringify(changed), batch.id, generation),
        env.DB.prepare(`DELETE FROM manual_upload_merge_locks
          WHERE batch_id=? AND group_id IS NOT NULL AND generation<=? AND write_intent_json IS NULL AND changes()=1`)
          .bind(batch.id, generation),
      ]);
      return false;
    });
    if (!valid) return;
    for (const group of groups) {
      if (group.start.action === "ignore") continue;
      await step.do(`apply-group-${group.start.position}`, async () => {
        await applyManualGroup(env, batch, group, photos.slice(group.start.position, group.start.position + group.count));
      });
    }
    await step.do("finish-manual-upload", async () => {
      await env.DB.prepare("UPDATE manual_upload_batches SET state='done',error_code=NULL,expires_at=? WHERE id=? AND state='applying' AND generation=?")
        .bind(manualTerminalExpiry(clock.now()), batch.id, generation).run();
    });
  } catch (error) {
    await step.do("record-manual-apply-failure", async () => {
      const reason = error instanceof Error && ["manual_recapture_busy", "manual_recapture_unresolved"].includes(error.message)
        ? error.message : "apply_pending";
      await env.DB.prepare(`UPDATE manual_upload_batches SET state='retry',error_code=?
        WHERE id=? AND state='applying' AND generation=?`).bind(reason, batch.id, generation).run();
    });
    throw error;
  }
}
