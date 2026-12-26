import type { ManualBatch } from "../import/manual-batch";
import type { ManualGroup } from "../import/manual-types";
import { mergeWriteIntentSchema, type MergeWriteIntent } from "../import/merge-recaptures";

export async function claimManualRecapture(
  db: D1Database, batch: ManualBatch, group: ManualGroup, groupId: string,
  product: { baseId: string; tableId: string; recordId: string },
) {
  const key = [product.baseId, product.tableId, product.recordId] as const;
  const attempt = crypto.randomUUID();
  const active = "SELECT 1 FROM manual_upload_batches WHERE id=? AND state='applying' AND generation=?";
  const batchGeneration = [batch.id, batch.generation] as const;
  const claimed = await db.prepare(`INSERT INTO manual_upload_merge_locks
      (base_id,table_id,record_id,batch_id,group_id,generation,attempt_id)
    SELECT ?,?,?,b.id,g.id,b.generation,? FROM manual_upload_batches b
    JOIN product_groups g ON g.import_run_id=b.import_run_id
    JOIN json_each(b.review_json) frozen ON json_extract(frozen.value,'$.start.position')=g.ordinal
    WHERE b.id=? AND b.generation=? AND b.state='applying' AND g.id=? AND g.state!='succeeded'
      AND json_extract(frozen.value,'$.start.action')='recapture'
      AND json_extract(frozen.value,'$.start.position')=?
      AND json_extract(frozen.value,'$.match.recordId')=?
      AND json_extract(frozen.value,'$.match.code')=?
      AND json_extract(frozen.value,'$.count')=?
    ON CONFLICT(base_id,table_id,record_id) DO UPDATE SET generation=excluded.generation,attempt_id=excluded.attempt_id
    WHERE batch_id=excluded.batch_id AND group_id=excluded.group_id
      AND (generation<excluded.generation OR (generation=excluded.generation AND write_intent_json IS NOT NULL))
    RETURNING write_intent_json`)
    .bind(...key, attempt, ...batchGeneration, groupId, group.start.position, product.recordId, group.match?.code ?? null, group.count)
    .first<{ write_intent_json: string | null }>();
  if (!claimed) {
    const owner = await db.prepare("SELECT group_id FROM manual_upload_merge_locks WHERE base_id=? AND table_id=? AND record_id=?")
      .bind(...key).first<{ group_id: string | null }>();
    throw new Error(owner?.group_id === null ? "manual_recapture_unresolved" : "manual_recapture_busy");
  }

  const groupLock = "base_id=? AND table_id=? AND record_id=? AND batch_id=? AND group_id=?";
  const groupOwner = [...key, batch.id, groupId] as const;
  const owned = `${groupLock} AND generation=? AND attempt_id=?`;
  const owner = [...groupOwner, batch.generation, attempt] as const;
  let sentIntent: string | undefined;
  const activeOwner = `${owned} AND EXISTS (${active})`;
  const activeValues = [...owner, ...batchGeneration] as const;
  return {
    intent: claimed.write_intent_json === null ? null : mergeWriteIntentSchema.parse(JSON.parse(claimed.write_intent_json)),
    async assertActive() {
      const current = await db.prepare(`SELECT 1 FROM manual_upload_merge_locks WHERE ${activeOwner}`).bind(...activeValues).first();
      if (!current) throw new Error("batch_changed");
    },
    async beginWrite(intent: MergeWriteIntent) {
      const encoded = JSON.stringify({ ...intent, attempt });
      const result = await db.prepare(`UPDATE manual_upload_merge_locks SET write_intent_json=?
        WHERE ${activeOwner} AND write_intent_json IS NULL`).bind(encoded, ...activeValues).run();
      if (result.meta.changes !== 1) throw new Error("batch_changed");
      sentIntent = encoded;
    },
    async rejectWrite() {
      if (sentIntent === undefined) throw new Error("manual_write_intent_missing");
      await db.prepare(`UPDATE manual_upload_merge_locks SET write_intent_json=NULL WHERE ${groupLock} AND write_intent_json=?`)
        .bind(...groupOwner, sentIntent).run();
    },
    async releaseBeforeWrite() {
      const released = await db.prepare(`DELETE FROM manual_upload_merge_locks WHERE ${owned} AND write_intent_json IS NULL`)
        .bind(...owner).run();
      return released.meta.changes === 1;
    },
    async finish(recordId: string, now: string) {
      const [completed] = await db.batch([
        db.prepare(`UPDATE product_groups SET state='succeeded',airtable_record_id=?,failure_reason=NULL,updated_at=?
          WHERE id=? AND import_run_id=? AND state!='succeeded'
          AND EXISTS (SELECT 1 FROM manual_upload_merge_locks WHERE ${activeOwner})`)
          .bind(recordId, now, groupId, batch.import_run_id, ...activeValues),
        db.prepare(`DELETE FROM manual_upload_merge_locks WHERE ${owned} AND changes()=1`).bind(...owner),
      ]);
      if (completed?.meta.changes !== 1) throw new Error("batch_changed");
    },
  };
}
