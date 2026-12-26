import { createImportRepository } from "../db/import-repository";
import { createAuditLog } from "../db/audit";
import { createSequenceRepository } from "../db/sequence-repository";
import type { Env } from "../env";
import { newCorrelationId } from "../shared/ids";
import { todayBangkokDate } from "../shared/time";
import { createAirtableProductsClient, createAirtableRecapturesClient } from "./airtable-products";
import { createAssetStore } from "./asset-store";
import { computeGroupHash, computeRecaptureGroupHash } from "./grouping";
import { checkManualPolicy, manualContext, manualPhotos, readManualBatch, type ManualBatch, type ManualPhoto } from "./manual-batch";
import { canApplyManualReview, reviewManualGroups, sameManualTarget, savedManualReview } from "./manual-review";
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

export async function applyManualGroup(env: Env, batch: ManualBatch, group: ManualGroup, photos: ManualPhoto[]) {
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
  const lock = [target.baseId, target.tableId, productRecordId] as const;
  await env.DB.prepare(`INSERT INTO manual_upload_merge_locks (base_id,table_id,record_id,batch_id) VALUES (?,?,?,?)
    ON CONFLICT DO NOTHING`).bind(...lock, batch.id).run();
  const owner = await env.DB.prepare("SELECT batch_id FROM manual_upload_merge_locks WHERE base_id=? AND table_id=? AND record_id=?")
    .bind(...lock).first<{ batch_id: string }>();
  if (owner?.batch_id !== batch.id) throw new Error("manual_recapture_busy");
  const recordId = await createAirtableRecapturesClient({ ...target, tableId: recapturesTableId }).saveRecapture({
    productRecordId, systemGroupId: hash, uploadDate: todayBangkokDate({ now: () => new Date(row.createdAt) }),
    productImages: await signGroupPhotos({ assets, assetUrlTtlSeconds: 300 }, persisted),
  });
  const summary = await runMergeRecapture({
    env: { AIRTABLE_BASE_ID: target.baseId, AIRTABLE_TOKEN: target.token,
      AIRTABLE_PRODUCTS_TABLE_ID: target.tableId, AIRTABLE_RECAPTURES_TABLE_ID: recapturesTableId,
      AIRTABLE_PRODUCT_FIELD_MAP: target.fieldMap },
    target: { recordId, productRecordId, systemGroupId: hash }, fetch: fetcher,
  });
  if (summary.failed || summary.applied + summary.skipped !== 1) throw new Error("manual_recapture_merge_pending");
  await repo.setGroupState(row.id, "succeeded", { airtableRecordId: recordId, failureReason: null });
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
      const current = await reviewManualGroups(env, batch, groups.map(group => group.start), photos.length);
      const changed = current.map((group, index) => sameManualTarget(groups[index]!, group)
        ? group : { ...group, error: group.error ?? "code_changed" });
      if (canApplyManualReview(changed)) return true;
      const started = await env.DB.prepare("SELECT 1 FROM product_groups WHERE import_run_id=? LIMIT 1").bind(runId).first();
      await env.DB.prepare(`UPDATE manual_upload_batches SET state=?,error_code=?,review_json=?
        WHERE id=? AND state='applying' AND generation=?`)
        .bind(started ? "retry" : "editing", "review_targets_changed", started ? batch.review_json : JSON.stringify(changed), batch.id, generation).run();
      return false;
    });
    if (!valid) return;
    for (const group of groups) {
      if (group.start.action === "ignore") continue;
      await step.do(`apply-group-${group.start.position}`, async () => {
        if (group.match) {
          const current = await reviewManualGroups(env, batch,
            [{ ...group.start, position: 0 }], group.count);
          if (!canApplyManualReview(current) || !sameManualTarget(group, current[0]!)) throw new Error("manual_target_changed");
        }
        await applyManualGroup(env, batch, group, photos.slice(group.start.position, group.start.position + group.count));
      });
    }
    await step.do("finish-manual-upload", async () => {
      await env.DB.batch([
        env.DB.prepare("UPDATE manual_upload_batches SET state='done',error_code=NULL WHERE id=? AND state='applying' AND generation=?")
          .bind(batch.id, generation),
        env.DB.prepare("DELETE FROM manual_upload_merge_locks WHERE batch_id=? AND changes()=1").bind(batch.id),
      ]);
    });
  } catch (error) {
    await step.do("record-manual-apply-failure", async () => {
      await env.DB.prepare(`UPDATE manual_upload_batches SET state='retry',error_code='apply_pending'
        WHERE id=? AND state='applying' AND generation=?`).bind(batch.id, generation).run();
    });
    throw error;
  }
}
