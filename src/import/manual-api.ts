import { z } from "zod";
import type { Env } from "../env";
import { manualApplyId } from "./manual-apply";
import { checkManualPolicy, manualIdPattern, manualPreviewKey, manualTerminalExpiry, type ManualBatch } from "./manual-batch";
import { canApplyManualReview, reviewManualGroups, savedManualReview, savedManualStarts } from "./manual-review";
import { manualStartsSchema, type ManualBatchView } from "./manual-types";

const changeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("save"), revision: z.number().int().nonnegative(), starts: manualStartsSchema }),
  z.strictObject({ action: z.enum(["review", "done"]), revision: z.number().int().nonnegative() }),
  z.strictObject({ action: z.literal("cancel"), revision: z.number().int().nonnegative(), confirmed: z.literal(true) }),
]);

const privateHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: privateHeaders });
const problem = (error: string, status: number) => json({ error }, status);

export async function manualUploadApi(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const [, api, upload, id, preview, ordinal, extra] = url.pathname.split("/");
  if (api !== "api" || upload !== "upload" || !id || !manualIdPattern.test(id) || extra !== undefined) return problem("not_found", 404);
  const batch = await env.DB.prepare(`SELECT b.*,r.settings_context_json FROM manual_upload_batches b
    JOIN import_runs r ON r.id=b.import_run_id WHERE b.id=?`).bind(id).first<ManualBatch>();
  if (!batch || url.origin !== batch.web_origin || !await checkManualPolicy(env, batch)) return problem("not_found", 404);
  if (["done", "cancelled", "empty"].includes(batch.state) && batch.expires_at <= new Date().toISOString()) return problem("expired", 410);
  if (preview !== undefined) {
    if (request.method !== "GET" || preview !== "photo" || !ordinal || !/^(0|[1-9]\d{0,8})$/.test(ordinal) ||
      ["preparing", "failed", "cancelled", "empty"].includes(batch.state)) return problem("not_found", 404);
    const asset = await env.DB.prepare("SELECT original_key FROM manual_upload_photos WHERE batch_id=? AND ordinal=?")
      .bind(id, Number(ordinal)).first<{ original_key: string | null }>();
    if (!asset?.original_key) return problem("not_found", 404);
    const image = await env.IMAGES_BUCKET.get(manualPreviewKey(id, Number(ordinal)));
    return image ? new Response(image.body, { headers: { ...privateHeaders, "Content-Type": "image/jpeg" } })
      : problem("not_found", 404);
  }
  const counted = await env.DB.prepare("SELECT count(*) AS count FROM manual_upload_photos WHERE batch_id=? AND original_key IS NOT NULL")
    .bind(id).first<{ count: number }>();
  const count = counted?.count ?? 0;
  const view = (override: Partial<ManualBatchView> = {}) => json({
    state: batch.state, revision: batch.revision, count,
    starts: savedManualStarts(batch), groups: savedManualReview(batch), error: batch.error_code, ...override,
  } satisfies ManualBatchView);
  if (request.method === "GET") return view();
  if (request.method !== "POST") return problem("method_not_allowed", 405);
  if (request.headers.get("Origin") !== batch.web_origin) return problem("forbidden", 403);
  const body = await request.text();
  if (body.length > 65536) return problem("invalid_request", 400);
  let input: z.infer<typeof changeSchema>;
  try { input = changeSchema.parse(JSON.parse(body)); }
  catch { return problem("invalid_request", 400); }

  if (input.action === "done" && batch.state === "done") return view();
  if (input.action === "done" && batch.state === "applying") {
    const workflowId = manualApplyId(batch.import_run_id, batch.generation);
    const status = await env.IMPORT_WORKFLOW.get(workflowId).then(instance => instance.status()).catch(() => null);
    if (status && ["errored", "terminated", "complete"].includes(status.status)) {
      const updated = await env.DB.prepare(`UPDATE manual_upload_batches SET state='retry',error_code='apply_pending'
        WHERE id=? AND state='applying' AND generation=?`).bind(batch.id, batch.generation).run();
      return updated.meta.changes === 1 ? view({ state: "retry", error: "apply_pending" }) : problem("batch_changed", 409);
    }
    await env.IMPORT_WORKFLOW.createBatch([{ id: workflowId,
      params: { kind: "manual-apply", importRunId: batch.import_run_id, generation: batch.generation } }]);
    return view();
  }
  if (input.revision !== batch.revision) return problem("batch_changed", 409);

  if (input.action === "cancel") {
    if (!["editing", "reviewed", "failed"].includes(batch.state)) return problem("batch_changed", 409);
    const [updated] = await env.DB.batch([
      env.DB.prepare(`UPDATE manual_upload_batches SET state='cancelled',revision=revision+1,starts_json='[]',review_json=NULL,error_code=NULL,expires_at=?
        WHERE id=? AND revision=? AND state=?
        AND NOT EXISTS (SELECT 1 FROM product_groups WHERE import_run_id=manual_upload_batches.import_run_id)`)
        .bind(manualTerminalExpiry(new Date()), id, batch.revision, batch.state),
      env.DB.prepare("DELETE FROM manual_upload_photos WHERE batch_id=? AND changes()=1").bind(id),
    ]);
    return updated?.meta.changes === 1 ? view({ state: "cancelled", count: 0, revision: batch.revision + 1, starts: [], groups: null, error: null }) : problem("batch_changed", 409);
  }

  if (input.action === "done") {
    if (!["reviewed", "retry"].includes(batch.state) || !canApplyManualReview(savedManualReview(batch))) return problem("review_required", 409);
    const next = batch.generation + 1;
    const updated = await env.DB.prepare(`UPDATE manual_upload_batches SET state='applying',generation=?,error_code=NULL
      WHERE id=? AND revision=? AND state=? AND generation=?`).bind(next, id, batch.revision, batch.state, batch.generation).run();
    if (updated.meta.changes !== 1) return problem("batch_changed", 409);
    await env.IMPORT_WORKFLOW.createBatch([{ id: manualApplyId(batch.import_run_id, next),
      params: { kind: "manual-apply", importRunId: batch.import_run_id, generation: next } }]);
    return view({ state: "applying", error: null });
  }

  if (!["editing", "reviewed"].includes(batch.state)) return problem("batch_changed", 409);
  const starts = input.action === "save" ? input.starts : savedManualStarts(batch);
  if (starts.some((start, index) => start.position >= count || (index > 0 && start.position <= starts[index - 1]!.position))) {
    return problem("invalid_starts", 400);
  }
  const groups = input.action === "review" ? await reviewManualGroups(env, batch, starts, count) : null;
  const state = canApplyManualReview(groups) ? "reviewed" : "editing";
  const revision = batch.revision + 1;
  const error = groups?.length === 0 ? "first_photo" : null;
  const updated = await env.DB.prepare(`UPDATE manual_upload_batches SET state=?,revision=?,starts_json=?,review_json=?,error_code=?
    WHERE id=? AND revision=? AND state=?`).bind(state, revision, JSON.stringify(starts), groups ? JSON.stringify(groups) : null,
    error, id, batch.revision, batch.state).run();
  return updated.meta.changes === 1 ? view({ state, revision, starts, groups, error }) : problem("batch_changed", 409);
}
