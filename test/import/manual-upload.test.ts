import { afterEach, expect, it, vi } from "vitest";
import { createTestEnv, testEnv } from "../helpers/env";
import type { Env } from "../../src/env";
import type { MarkerKind } from "../../src/import/marker";
import type { SourcePhoto } from "../../src/icloud/types";
import { createSequenceRepository } from "../../src/db/sequence-repository";
import { findImportedOriginal } from "../../src/db/product-image-repository";
import { captureOperationContext } from "../../src/settings/runtime";
import { captureICloudImportSource } from "../../src/settings/icloud-source";
import { handleUploadTrigger } from "../../src/routes/upload";
import { finishManualPreparation, manualPhotos, prepareManualBatch, readManualBatch } from "../../src/import/manual-batch";
import { createAssetStore } from "../../src/import/asset-store";
import { groupByMarkers } from "../../src/import/grouping";
import { manualUploadApi } from "../../src/import/manual-api";
import { runManualApply } from "../../src/import/manual-apply";
import type { ImportWorkflowPayload } from "../../src/import/types";
import type { ManualBatchView, ManualStart } from "../../src/import/manual-types";

const origin = "https://upload.example.test";
const groupId = "CtestGroup";
const clock = { now: () => new Date() };
const step = { do: <T>(_name: string, callback: () => Promise<T>) => callback() };

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function fixture(format: "legacy" | "upgraded" = "legacy") {
  const token = crypto.randomUUID();
  const input = format === "upgraded" ? `https://photos.icloud.com/shared/album/${token}` : token;
  const base = { ...testEnv(), ...createTestEnv({ ICLOUD_SHARED_ALBUM_TOKEN: input }) };
  const createBatch = vi.fn(async (_instances: Array<{ id: string; params: ImportWorkflowPayload }>) => []);
  const output = vi.fn(() => ({
    response: () => new Response("jpeg-preview", { headers: { "Content-Type": "image/jpeg" } }),
  }));
  const transform = vi.fn(() => ({ output }));
  let workflowStatus = "running";
  const env = {
    ...base, LINE_UPLOAD_MODE: "manual", MANUAL_UPLOAD_WEB_ORIGIN: origin,
    AIRTABLE_RECAPTURES_TABLE_ID: "tblRecaptures",
    IMPORT_WORKFLOW: { createBatch, get: async () => ({ status: async () => ({ status: workflowStatus }) }) },
    IMAGES: { input: () => ({ transform }) },
  } as unknown as Env;
  await createSequenceRepository(env.DB).bootstrap("product_id", 100);
  const context = await captureOperationContext(env, groupId);
  const source = await captureICloudImportSource(env, context.settings.config);
  const makePhotos = (count: number) => Array.from({ length: count }, (_, position): SourcePhoto => ({
    sourceAlbumId: source.sourceAlbumId, applePhotoId: `apple-${position}`, position,
    captureAt: new Date(Date.UTC(2026, 11, 21, 8, 0, position)).toISOString(), derivativeUrl: "https://photo.invalid", mediaType: "image/jpeg",
  }));
  const download = vi.fn(async (photo: SourcePhoto) => new Response(photo.applePhotoId));
  const marker = { detect: vi.fn(async (): Promise<MarkerKind> => "none") };
  async function start() {
    const id = crypto.randomUUID();
    const response = await handleUploadTrigger(env, "line", id, context, `event-${id}`);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "preparing_manual" });
    expect(createBatch.mock.lastCall?.[0][0]?.params).toEqual({ kind: "manual-prepare", importRunId: id });
    const batch = await readManualBatch(env.DB, id);
    expect(batch).toBeTruthy();
    return batch!;
  }
  function prepare(batch: Awaited<ReturnType<typeof start>>, photos: SourcePhoto[], nextSnapshot = photos) {
    let initial = true;
    return prepareManualBatch(env, batch, {
      imageSource: { getSnapshot: async () => {
        const snapshot = { sourceAlbumId: source.sourceAlbumId, fetchedAt: new Date().toISOString(), photos: initial ? photos : nextSnapshot };
        initial = false;
        return snapshot;
      }, download },
      assets: createAssetStore(env.IMAGES_BUCKET, { signingSecret: "synthetic", publicBaseUrl: origin }, clock),
      marker,
    });
  }
  function api(batch: { id: string }, body?: object) {
    return manualUploadApi(env, new Request(`${origin}/api/upload/${batch.id}`, {
      ...(body ? { method: "POST", headers: { Origin: origin }, body: JSON.stringify(body) } : {}),
    }));
  }
  async function action(batch: { id: string }, command: string, fields = {}) {
    const { revision } = await (await api(batch)).json<ManualBatchView>();
    const response = await api(batch, { action: command, revision, ...fields });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json<ManualBatchView>();
  }
  async function reviewed(photos: SourcePhoto[], starts: ManualStart[]) {
    const batch = await start();
    await prepare(batch, photos);
    await finishManualPreparation(env, batch);
    await action(batch, "save", { starts });
    expect((await action(batch, "review")).state).toBe("reviewed");
    return batch;
  }
  return { env, context, source, makePhotos, createBatch, transform, download, marker, prepare, start, api, action, reviewed,
    stopWorkflow: () => { workflowStatus = "terminated"; } };
}

type RecordBody = { id: string; fields: Record<string, unknown> };
type Attachment = { id?: string; url?: string; filename?: string };

function mockAirtable(loseResponses = true) {
  const hooks: {
    productPatch?: (id: string) => Promise<Response | undefined>;
    productRead?: (id: string) => Response | undefined;
  } = {};
  const productPatches: string[] = [];
  const codeLookups: string[] = [];
  const original = { id: "attExisting", filename: "existing.jpg" };
  const products = new Map<string, RecordBody>([["recProduct", {
    id: "recProduct", fields: { "Product ID": "A-7", "Brand Name": "Synthetic Brand", "Model Name": "Model 7", "Product Images": [original] },
  }]]);
  const recaptures = new Map<string, RecordBody>();
  let attachmentId = 0;
  let loseCreateResponse = loseResponses;
  let loseMergeResponse = loseResponses;
  let codeProblem: "ambiguous" | "unavailable" | undefined;
  let writes = 0;
  const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.airtable.com");
    const [, , baseId, table, id] = url.pathname.split("/");
    expect(baseId).toBe("appTest");
    const rows = table === "tblProducts" ? products : recaptures;
    const formula = url.searchParams.get("filterByFormula");
    const importImages = (images: Attachment[], previous: Attachment[] = []) => images.map(image =>
      image.id ? previous.find(existing => existing.id === image.id)!
        : { id: `att-${++attachmentId}`, filename: image.filename, url: "https://synthetic.airtableusercontent.com/image" });
    if (init?.method === "POST") {
      writes++;
      const fields = JSON.parse(String(init.body)).fields;
      fields["Product Images"] = importImages(fields["Product Images"]);
      const created = { id: `recNew${products.size}`, fields };
      products.set(created.id, created);
      if (loseCreateResponse) { loseCreateResponse = false; throw new Error("synthetic response loss after create"); }
      return Response.json(created);
    }
    if (init?.method === "PATCH") {
      writes++;
      const data = JSON.parse(String(init.body));
      if (!id) {
        const fields = data.records[0].fields;
        fields["Recapture Images"] = importImages(fields["Recapture Images"]);
        const saved = { id: recaptures.size ? `recCapture${recaptures.size}` : "recCapture", fields };
        recaptures.set(saved.id, saved);
        return Response.json({ records: [saved] });
      }
      const existing = rows.get(id)!;
      const fields = data.fields;
      if (table === "tblProducts") {
        productPatches.push(id);
        const response = await hooks.productPatch?.(id);
        if (response) return response;
      }
      if (fields["Product Images"]) fields["Product Images"] = importImages(fields["Product Images"], existing.fields["Product Images"] as Attachment[]);
      Object.assign(existing.fields, fields);
      if (table === "tblProducts" && loseMergeResponse) { loseMergeResponse = false; throw new Error("synthetic response loss after merge"); }
      return Response.json(existing);
    }
    if (id) return (table === "tblProducts" ? hooks.productRead?.(id) : undefined) ?? Response.json(rows.get(id));
    expect(formula).toMatch(/^\{(?:System Group ID|Product ID)\} = "/);
    const [, field, value] = /^\{(.+)\} = "(.*)"$/.exec(formula ?? "")!;
    if (field === "Product ID") codeLookups.push(value!);
    if (field === "Product ID" && codeProblem === "unavailable") return Response.json({}, { status: 503 });
    const records = [...rows.values()].filter(record => record.fields[field!] === value);
    if (field === "Product ID" && codeProblem === "ambiguous" && records[0]) records.push({ ...records[0], id: "recDuplicate" });
    return Response.json({ records });
  });
  function addProduct(id: string, code: string) {
    products.set(id, { id, fields: { "Product ID": code, "Product Images": [original] } });
  }
  const names = (id: string) => (products.get(id)!.fields["Product Images"] as Attachment[]).map(item => item.filename);
  return { mock, products, addProduct, recaptures, original, hooks, productPatches, codeLookups, names, writes: () => writes, failLookup: (problem: typeof codeProblem) => { codeProblem = problem; } };
}

it("queues complete private previews and reserves them across pending batches and QR boundaries", async () => {
  const { env, start, prepare, makePhotos, download, transform, context } = await fixture();
  const rejected = await handleUploadTrigger(env, "line", crypto.randomUUID(), { ...context, replyGroupId: "foreign" }, "trusted");
  expect(rejected.status).toBe(503);
  const first = await start();
  const photos = makePhotos(124);
  download.mockImplementationOnce(async () => new Response(null, { status: 500 }));
  await expect(prepare(first, photos)).rejects.toThrow("manual_download_failed");
  await expect(finishManualPreparation(env, first)).rejects.toThrow("manual_preview_incomplete");
  expect(await env.DB.prepare("SELECT 1 FROM line_result_outbox WHERE group_id=?").bind(groupId).first()).toBeNull();

  await prepare(first, photos);
  await finishManualPreparation(env, first);
  await finishManualPreparation(env, first);
  expect(transform).toHaveBeenCalledTimes(124);
  expect(transform).toHaveBeenCalledWith({ width: 600, height: 600, fit: "scale-down" });
  const reserved = await manualPhotos(env.DB, first);
  expect(reserved.map(row => row.apple_photo_id)).toEqual(photos.map(row => row.applePhotoId));
  for (const row of [reserved[0]!, reserved[123]!]) {
    expect(await (await env.IMAGES_BUCKET.get(row.original_key!))?.text()).toBe(row.apple_photo_id);
    const preview = await manualUploadApi(env, new Request(`${origin}/api/upload/${first.id}/photo/${row.ordinal}`));
    expect(preview.headers.get("Cache-Control")).toBe("private, no-store");
    expect(new TextDecoder().decode(await preview.arrayBuffer())).toBe("jpeg-preview");
  }
  const links = await env.DB.prepare("SELECT result_json FROM line_result_outbox WHERE group_id=?").bind(groupId).all<{ result_json: string }>();
  expect(links.results).toHaveLength(1);
  expect(links.results[0]!.result_json).toContain(`${origin}/upload/${first.id}`);

  const next = await start();
  await prepare(next, makePhotos(128));
  await finishManualPreparation(env, next);
  expect((await manualPhotos(env.DB, next)).map(row => row.apple_photo_id)).toEqual(["apple-124", "apple-125", "apple-126", "apple-127"]);
  expect((await manualUploadApi(env, new Request(`${origin}/api/upload/${next.id}/photo/123`))).status).toBe(404);

  const qr = groupByMarkers([
    { applePhotoId: "qr", position: 0, isMarker: true, r2Key: "qr" },
    { applePhotoId: "old", position: 1, isMarker: false, r2Key: "old" },
    { applePhotoId: "reserved", position: 2, isMarker: false, r2Key: null, manualReservation: true },
    { applePhotoId: "new", position: 3, isMarker: false, r2Key: "new" },
  ]);
  expect(qr.groups[0]?.photos.map(photo => photo.applePhotoId)).toEqual(["qr", "old"]);
  expect(qr.orphanPhotos.map(photo => photo.applePhotoId)).toEqual(["new"]);
});

it("reviews the match, rejects changes, and retries lost provider responses without duplicates", async () => {
  const { env, start, prepare, makePhotos, createBatch } = await fixture();
  const provider = mockAirtable();
  const batch = await start();
  await prepare(batch, makePhotos(14));
  await finishManualPreparation(env, batch);
  const api = (body?: object, requestOrigin = origin) => manualUploadApi(env, new Request(`${origin}/api/upload/${batch.id}`, {
    ...(body ? { method: "POST", headers: { Origin: requestOrigin }, body: JSON.stringify(body) } : {}),
  }));
  let view = await (await api()).json<ManualBatchView>();
  const command = async (action: string, starts?: ManualStart[]) => {
    const response = await api({ action, revision: view.revision, ...(starts ? { starts } : {}) });
    expect(response.status, await response.clone().text()).toBe(200);
    view = await response.json<ManualBatchView>();
  };
  expect((await api({ action: "done", revision: 0 }, "https://foreign.example")).status).toBe(403);
  expect((await api({ action: "done", revision: 0 })).status).toBe(409);
  await command("save", [{ position: 1, action: "new" }, { position: 2, action: "new" }]);
  await command("review");
  expect(view.groups?.map(group => group.error)).toEqual(["first_photo", undefined]);
  await command("save", [{ position: 0, action: "new" }, { position: 2, action: "ignore" }]);
  await command("review");
  expect(view.groups?.[0]?.error).toBe("four_photos");
  const starts: ManualStart[] = [{ position: 0, action: "new" }, { position: 4, action: "recapture", code: "A-8" },
    { position: 8, action: "ignore" }, { position: 10, action: "new" }];
  await command("save", starts);
  await command("review");
  expect(view.groups?.[1]?.error).toBe("code_unknown");
  starts[1] = { position: 4, action: "recapture", code: "A-7" };
  await command("save", starts);
  provider.failLookup("ambiguous");
  await command("review");
  expect(view.groups?.[1]?.error).toBe("code_ambiguous");
  provider.failLookup("unavailable");
  await command("review");
  expect(view.groups?.[1]?.error).toBe("lookup_unavailable");
  provider.failLookup(undefined);
  await command("review");
  expect(view.groups?.[1]?.match).toMatchObject({ recordId: "recProduct", name: "Synthetic Brand Model 7" });
  expect(view.groups?.map(group => group.count)).toEqual([4, 4, 2, 4]);
  await command("done");

  provider.products.get("recProduct")!.fields["Brand Name"] = "Changed";
  await runManualApply(env, batch.import_run_id, 1, step);
  view = await (await api()).json<ManualBatchView>();
  expect(view).toMatchObject({ state: "editing", error: "review_targets_changed" });
  expect(provider.writes()).toBe(0);
  await command("review");

  const done = { action: "done", revision: view.revision };
  const statuses = (await Promise.all([api(done), api(done)])).map(response => response.status);
  expect(statuses).toContain(200);
  expect(createBatch.mock.calls.slice(1).every(call => {
    const params = call[0][0]?.params;
    return params && "kind" in params && params.kind === "manual-apply";
  })).toBe(true);
  await expect(runManualApply(env, batch.import_run_id, 2, step)).rejects.toThrow("synthetic response loss after create");
  view = await (await api()).json<ManualBatchView>();
  expect(view.state).toBe("retry");
  await command("done");
  await expect(runManualApply(env, batch.import_run_id, 3, step)).rejects.toThrow("manual_recapture_unresolved");
  view = await (await api()).json<ManualBatchView>();
  expect(view.state).toBe("retry");
  await command("done");
  await runManualApply(env, batch.import_run_id, 4, step);
  view = await (await api()).json<ManualBatchView>();
  expect(view.state).toBe("done");

  const photoRows = await manualPhotos(env.DB, batch);
  const filename = (row: typeof photoRows[number]) => row.original_key?.slice("assets/".length);
  const airtableNames = (recordId: string) => (provider.products.get(recordId)!.fields["Product Images"] as Attachment[]).map(item => item.filename);
  expect(airtableNames("recNew1")).toEqual(photoRows.slice(0, 4).map(filename));
  expect(airtableNames("recProduct")).toEqual(["existing.jpg", ...photoRows.slice(4, 8).map(filename)]);
  expect(airtableNames("recNew2")).toEqual(photoRows.slice(10).map(filename));
  expect(provider.recaptures.get("recCapture")?.fields).toMatchObject({ Product: ["recProduct"], "Applied At": expect.any(String) });
  expect([...provider.products.values()].map(record => record.fields["Product ID"])).toEqual(["A-7", "A-100", "A-101"]);
  expect(await findImportedOriginal(env.DB, "recNew1", filename(photoRows[0]!)!)).toMatchObject({ r2Key: photoRows[0]!.original_key });
  const writes = provider.writes();
  await runManualApply(env, batch.import_run_id, 4, step);
  await command("done");
  expect(provider.writes()).toBe(writes);
  expect(await env.DB.prepare("SELECT next_value FROM sequences WHERE name='product_id'").first("next_value")).toBe(102);
  await env.DB.prepare("UPDATE manual_upload_batches SET expires_at='2000-01-01' WHERE id=?").bind(batch.id).run();
  expect((await api()).status).toBe(410);
}, 20000);

it("keeps earlier QR history out of a manual batch and releases a mixed batch on cancellation", async () => {
  const { env, start, prepare, makePhotos, download, marker, source } = await fixture();
  const past = crypto.randomUUID();
  const photos = makePhotos(9);
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO import_runs (id,source_album_id,trigger,status,started_at,finished_at)
    VALUES (?,?,'line','completed',?,?)`).bind(past, source.sourceAlbumId, now, now).run();
  await env.DB.prepare("INSERT INTO import_checkpoints VALUES (?,?,?)").bind(source.sourceAlbumId, 4, now).run();
  await env.DB.batch(photos.slice(0, 5).map(photo => env.DB.prepare(`INSERT INTO photo_assets
    (id,source_album_id,apple_photo_id,content_hash,r2_key,position,is_marker,marker_kind,import_run_id,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(), source.sourceAlbumId, photo.applePhotoId,
    `synthetic-${photo.position}`, `assets/old-${photo.position}.jpg`, photo.position,
    Number(photo.position === 0), photo.position === 0 ? "product_start" : "none", past, now)));
  const mixed = await start();
  marker.detect.mockResolvedValueOnce("ignore_start");
  await expect(prepare(mixed, photos)).rejects.toMatchObject({ code: "manual_mixed_qr" });
  expect(download.mock.calls.map(([photo]) => photo.applePhotoId)).toEqual(["apple-5"]);
  await finishManualPreparation(env, mixed, "manual_mixed_qr");
  const endpoint = `${origin}/api/upload/${mixed.id}`;
  const cancel = await manualUploadApi(env, new Request(endpoint, {
    method: "POST", headers: { Origin: origin }, body: JSON.stringify({ action: "cancel", revision: 0, confirmed: true }),
  }));
  expect(await cancel.json()).toMatchObject({ state: "cancelled", count: 0 });
  expect(await manualPhotos(env.DB, mixed)).toEqual([]);
  const next = await start();
  await prepare(next, photos);
  await finishManualPreparation(env, next);
  expect((await manualPhotos(env.DB, next)).map(row => row.apple_photo_id)).toEqual(["apple-5", "apple-6", "apple-7", "apple-8"]);
});

it("keeps old drafts accessible, requires explicit cancellation, and starts expiry at completion", async () => {
  const { env, start, prepare, makePhotos, api, action, stopWorkflow } = await fixture();
  const editing = await start();
  await prepare(editing, makePhotos(1));
  await finishManualPreparation(env, editing);
  const failed = await start();
  await prepare(failed, makePhotos(2));
  await finishManualPreparation(env, failed, "test_failure");
  const reviewed = await start();
  await prepare(reviewed, makePhotos(3));
  await finishManualPreparation(env, reviewed);
  await action(reviewed, "save", { starts: [{ position: 0, action: "ignore" }] });
  await action(reviewed, "review");

  vi.setSystemTime(new Date(Date.now() + 8 * 86400000));
  for (const [batch, state] of [[editing, "editing"], [failed, "failed"], [reviewed, "reviewed"]] as const) {
    const response = await api(batch);
    expect(response.status).toBe(200);
    expect((await response.json<ManualBatchView>()).state).toBe(state);
  }
  const disabled = { ...env, CONFIGURATION_MODE: "maintenance" } as Env;
  expect((await manualUploadApi(disabled, new Request(`${origin}/api/upload/${editing.id}`))).status).toBe(404);
  const { revision } = await action(editing, "save", { starts: [{ position: 0, action: "ignore" }] });
  expect((await api(editing, { action: "cancel", revision })).status).toBe(400);
  const original = (await manualPhotos(env.DB, editing))[0]!.original_key!;
  expect((await action(editing, "cancel", { confirmed: true })).state).toBe("cancelled");
  expect(await env.IMAGES_BUCKET.get(original)).not.toBeNull();
  expect((await action(failed, "cancel", { confirmed: true })).state).toBe("cancelled");

  expect((await action(reviewed, "done")).state).toBe("applying");
  vi.setSystemTime(new Date(Date.now() + 8 * 86400000));
  expect((await action(reviewed, "done")).state).toBe("applying");
  stopWorkflow();
  expect((await action(reviewed, "done")).state).toBe("retry");
  vi.setSystemTime(new Date(Date.now() + 8 * 86400000));
  expect((await api(reviewed)).status).toBe(200);
  expect((await action(reviewed, "done")).state).toBe("applying");
  await runManualApply(env, reviewed.import_run_id, 2, step);
  expect((await (await api(reviewed)).json<ManualBatchView>()).state).toBe("done");
  expect((await api(editing)).status).toBe(410);
  vi.setSystemTime(new Date(Date.now() + 7 * 86400000));
  expect((await api(reviewed)).status).toBe(410);
});

it("allows only one of cancellation and Done, and protects reservations once a group exists", async () => {
  const { env, reviewed, makePhotos, api } = await fixture();
  const photos = makePhotos(4);
  const batch = await reviewed(photos, [{ position: 0, action: "new" }]);
  const { revision } = await (await api(batch)).json<ManualBatchView>();
  const outcomes = await Promise.all([
    api(batch, { action: "done", revision }),
    api(batch, { action: "cancel", revision, confirmed: true }),
  ]);
  expect(outcomes.map(response => response.status).sort()).toEqual([200, 409]);
  const view = await (await api(batch)).json<ManualBatchView>();
  expect(await manualPhotos(env.DB, batch)).toHaveLength(view.state === "cancelled" ? 0 : 4);

  if (view.state === "cancelled") {
    expect((await api(batch, { action: "done", revision: view.revision })).status).toBe(409);
  } else {
    expect((await api(batch, { action: "cancel", revision, confirmed: true })).status).toBe(409);
  }

  const held = await reviewed(makePhotos(8), [{ position: 0, action: "new" }]);
  const heldView = await (await api(held)).json<ManualBatchView>();
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO product_groups (id,import_run_id,ordinal,group_hash,state,first_photo_id,last_photo_id,attempt_count,created_at,updated_at)
    VALUES ('prior-group',?,0,'prior-hash','pending',?,?,0,?,?)`)
    .bind(held.import_run_id, `apple-${8 - heldView.count}`, "apple-7", now, now).run();
  expect((await api(held, { action: "cancel", revision: heldView.revision, confirmed: true })).status).toBe(409);
  expect(await manualPhotos(env.DB, held)).toHaveLength(heldView.count);
});

it.each(["legacy", "upgraded"] as const)("rescans contiguous gaps around retained %s album batches", async format => {
  const { env, source, start, prepare, download, makePhotos, action } = await fixture(format);
  const qrCount = format === "upgraded" ? 2 : 0;
  const photos = makePhotos(qrCount + 12);
  if (qrCount) {
    const runId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(`INSERT INTO import_runs (id,source_album_id,trigger,status,started_at,finished_at)
      VALUES (?,?,'line','completed',?,?)`).bind(runId, source.sourceAlbumId, now, now).run();
    await env.DB.prepare("INSERT INTO import_checkpoints VALUES (?,?,?)").bind(source.sourceAlbumId, qrCount - 1, now).run();
    await env.DB.batch(photos.slice(0, qrCount).map(photo => env.DB.prepare(`INSERT INTO photo_assets
      (id,source_album_id,apple_photo_id,content_hash,r2_key,position,is_marker,marker_kind,import_run_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(), source.sourceAlbumId, photo.applePhotoId,
      `synthetic-${photo.position}`, `assets/old-${photo.position}.jpg`, photo.position,
      Number(photo.position === 0), photo.position === 0 ? "product_start" : "none", runId, now)));
  }

  const first = await start();
  await prepare(first, photos.slice(0, qrCount + 4));
  await finishManualPreparation(env, first);
  const retained = await start();
  await prepare(retained, photos.slice(0, qrCount + 8));
  await finishManualPreparation(env, retained);
  if (format === "upgraded") {
    await action(retained, "save", { starts: [{ position: 0, action: "ignore" }] });
    await action(retained, "review");
    await action(retained, "done");
    await runManualApply(env, retained.import_run_id, 1, step);
  }
  await action(first, "cancel", { confirmed: true });

  const inserted = (position: number) => [
    ...photos.slice(0, position),
    { ...photos[position]!, applePhotoId: "inserted" },
    ...photos.slice(position),
  ].map((photo, index) => ({ ...photo, position: index }));
  const gap = await start();
  download.mockClear();
  await expect(prepare(gap, inserted(qrCount + 5))).rejects.toMatchObject({ code: "manual_photo_changed" });
  expect(await manualPhotos(env.DB, gap)).toEqual([]);
  await expect(prepare(gap, photos, inserted(qrCount + 1))).rejects.toMatchObject({ code: "manual_photo_changed" });
  expect(download).not.toHaveBeenCalled();
  await prepare(gap, photos);
  await finishManualPreparation(env, gap);
  const reserved = async (batch: typeof gap) => (await manualPhotos(env.DB, batch)).map(row => row.apple_photo_id);
  expect(await reserved(gap)).toEqual(photos.slice(qrCount, qrCount + 4).map(photo => photo.applePhotoId));
  const queued = await env.DB.prepare("SELECT result_json FROM line_result_outbox WHERE result_json LIKE ?")
    .bind(`%${gap.id}%`).first<string>("result_json");
  expect(queued).toContain("ส่ง /upload อีกครั้ง");
  const later = await start();
  await prepare(later, photos);
  await finishManualPreparation(env, later);
  expect(await reserved(later)).toEqual(photos.slice(qrCount + 8).map(photo => photo.applePhotoId));
  expect(await reserved(retained)).toEqual(photos.slice(qrCount + 4, qrCount + 8).map(photo => photo.applePhotoId));
});

function signal() {
  let resolve!: () => void;
  const wait = new Promise<void>(done => { resolve = done; });
  return { wait, resolve };
}

const recapture = (position: number, code: string): ManualStart => ({ position, action: "recapture", code });

it("finishes opposite-order batches and a repeated target after releasing each completed lock", async () => {
  const { env, reviewed, makePhotos, action, api } = await fixture();
  const provider = mockAirtable(false);
  provider.addProduct("recOther", "A-8");
  const left = await reviewed(makePhotos(3), [recapture(0, "A-7"), recapture(1, "A-8"), recapture(2, "A-7")]);
  const right = await reviewed(makePhotos(5), [recapture(0, "A-8"), recapture(1, "A-7")]);
  await action(left, "done");
  await action(right, "done");

  const leftFirst = signal();
  const rightFirst = signal();
  const rightFinished = signal();
  const interleave = (
    first: ReturnType<typeof signal>, other: ReturnType<typeof signal>, beforeRepeated?: ReturnType<typeof signal>,
  ) => ({
    async do<T>(name: string, callback: () => Promise<T>) {
      if (name === "apply-group-2") await beforeRepeated?.wait;
      const result = await callback();
      if (name === "apply-group-0") {
        first.resolve();
        await other.wait;
      }
      return result;
    },
  });
  await Promise.all([
    runManualApply(env, left.import_run_id, 1, interleave(leftFirst, rightFirst, rightFinished)).finally(leftFirst.resolve),
    runManualApply(env, right.import_run_id, 1, interleave(rightFirst, leftFirst)).finally(() => {
      rightFirst.resolve();
      rightFinished.resolve();
    }),
  ]);
  for (const batch of [left, right]) expect((await (await api(batch)).json<ManualBatchView>()).state).toBe("done");
  const names = (await Promise.all([manualPhotos(env.DB, left), manualPhotos(env.DB, right)]))
    .flat().map(row => row.original_key!.slice("assets/".length));
  expect(provider.names("recProduct")).toEqual(["existing.jpg", names[0], names[4], names[2]]);
  expect(provider.names("recOther")).toEqual(["existing.jpg", names[3], names[1]]);
  expect(provider.recaptures.size).toBe(5);
  expect(provider.productPatches).toHaveLength(5);
  expect(await env.DB.prepare("SELECT 1 FROM manual_upload_merge_locks").first()).toBeNull();
}, 20000);

it("keeps a delayed product PATCH fenced across a stopped workflow and retries", async () => {
  const { env, reviewed, makePhotos, action, api, stopWorkflow } = await fixture();
  const provider = mockAirtable(false);
  provider.addProduct("recOther", "A-8");
  const first = await reviewed(makePhotos(1), [recapture(0, "A-7")]);
  const competing = await reviewed(makePhotos(2), [recapture(0, "A-7")]);
  const independent = await reviewed(makePhotos(3), [recapture(0, "A-8")]);
  const arrived = signal();
  const resume = signal();
  provider.hooks.productPatch = async id => {
    if (id === "recProduct" && provider.productPatches.length === 1) {
      arrived.resolve();
      await resume.wait;
    }
    return undefined;
  };
  await action(first, "done");
  const pending = runManualApply(env, first.import_run_id, 1, step).catch(error => error);
  await arrived.wait;
  try {
    stopWorkflow();
    expect((await action(first, "done")).state).toBe("retry");
    await action(competing, "done");
    await expect(runManualApply(env, competing.import_run_id, 1, step)).rejects.toThrow("manual_recapture_busy");
    await action(first, "done");
    await expect(runManualApply(env, first.import_run_id, 2, step)).rejects.toThrow("manual_recapture_unresolved");
    expect((await (await api(first)).json<ManualBatchView>()).error).toBe("manual_recapture_unresolved");
    expect(provider.productPatches).toEqual(["recProduct"]);
    await action(independent, "done");
    await runManualApply(env, independent.import_run_id, 1, step);
  } finally {
    resume.resolve();
    await pending;
  }
  await action(first, "done");
  await runManualApply(env, first.import_run_id, 3, step);
  await runManualApply(env, first.import_run_id, 1, step);
  await action(competing, "done");
  await runManualApply(env, competing.import_run_id, 2, step);
  const names = (await Promise.all([manualPhotos(env.DB, first), manualPhotos(env.DB, competing)]))
    .flat().map(row => row.original_key!.slice("assets/".length));
  expect(provider.productPatches).toEqual(["recProduct", "recOther", "recProduct"]);
  expect(provider.names("recProduct")).toEqual(["existing.jpg", ...names]);
}, 20000);

it("releases proven pre-write failures and rejections, but rolls back a failed group completion", async () => {
  const { env, reviewed, makePhotos, action } = await fixture();
  const provider = mockAirtable(false);
  const first = await reviewed(makePhotos(1), [recapture(0, "A-7")]);
  const rejected = await reviewed(makePhotos(2), [recapture(0, "A-7")]);
  const crash = await reviewed(makePhotos(3), [recapture(0, "A-7")]);
  await action(first, "done");
  provider.hooks.productRead = () => Response.json({}, { status: 503 });
  await expect(runManualApply(env, first.import_run_id, 1, step)).rejects.toThrow("manual_recapture_merge_pending");
  expect(provider.productPatches).toEqual([]);
  expect(await env.DB.prepare("SELECT 1 FROM manual_upload_merge_locks").first()).toBeNull();

  provider.hooks.productRead = undefined;
  provider.hooks.productPatch = async () => Response.json({}, { status: 422 });
  await action(rejected, "done");
  await expect(runManualApply(env, rejected.import_run_id, 1, step)).rejects.toThrow("manual_recapture_merge_pending");
  expect(await env.DB.prepare("SELECT 1 FROM manual_upload_merge_locks").first()).toBeNull();

  provider.hooks.productPatch = undefined;
  await env.DB.prepare(`CREATE TRIGGER fail_manual_unlock BEFORE DELETE ON manual_upload_merge_locks
    BEGIN SELECT RAISE(ABORT, 'synthetic completion failure'); END`).run();
  await action(crash, "done");
  await expect(runManualApply(env, crash.import_run_id, 1, step)).rejects.toThrow();
  expect(await env.DB.prepare("SELECT state FROM product_groups WHERE import_run_id=?").bind(crash.import_run_id).first("state")).toBe("pending");
  expect(await env.DB.prepare("SELECT batch_id FROM manual_upload_merge_locks").first("batch_id")).toBe(crash.id);
  await env.DB.prepare("DROP TRIGGER fail_manual_unlock").run();
  await action(crash, "done");
  await runManualApply(env, crash.import_run_id, 2, step);
  expect(provider.productPatches).toEqual(["recProduct", "recProduct"]);
  expect(await env.DB.prepare("SELECT 1 FROM manual_upload_merge_locks").first()).toBeNull();

  await action(first, "done");
  await runManualApply(env, first.import_run_id, 2, step);
  await action(rejected, "done");
  await runManualApply(env, rejected.import_run_id, 2, step);
  const names = (await Promise.all([crash, first, rejected].map(batch => manualPhotos(env.DB, batch))))
    .flat().map(row => row.original_key!.slice("assets/".length));
  expect(provider.names("recProduct")).toEqual(["existing.jpg", ...names]);
}, 20000);

it("skips completed targets on retry even when their Airtable match changes", async () => {
  const { env, reviewed, makePhotos, action } = await fixture();
  const provider = mockAirtable(false);
  provider.addProduct("recOther", "A-8");
  const batch = await reviewed(makePhotos(2), [recapture(0, "A-7"), recapture(1, "A-8")]);
  await action(batch, "done");
  provider.hooks.productRead = id => id === "recOther" ? Response.json({}, { status: 503 }) : undefined;
  await expect(runManualApply(env, batch.import_run_id, 1, step)).rejects.toThrow("manual_recapture_merge_pending");
  expect(provider.productPatches).toEqual(["recProduct"]);
  provider.products.get("recProduct")!.fields["Product ID"] = "A-9";
  provider.hooks.productRead = undefined;
  provider.codeLookups.length = 0;
  await action(batch, "done");
  await runManualApply(env, batch.import_run_id, 2, step);
  expect(provider.codeLookups).not.toContain("A-7");
  expect(provider.codeLookups).toContain("A-8");
  expect(provider.productPatches).toEqual(["recProduct", "recOther"]);
}, 10000);

it("holds a legacy batch-only lock for owner review", async () => {
  const { env, reviewed, makePhotos, api, action } = await fixture();
  const provider = mockAirtable(false);
  provider.addProduct("recLegacyLock", "A-17");
  const batch = await reviewed(makePhotos(1), [recapture(0, "A-17")]);
  await env.DB.prepare(`INSERT INTO manual_upload_merge_locks (base_id,table_id,record_id,batch_id)
    VALUES ('appTest','tblProducts','recLegacyLock',?)`).bind(batch.id).run();
  await action(batch, "done");
  await expect(runManualApply(env, batch.import_run_id, 1, step)).rejects.toThrow("manual_recapture_unresolved");
  expect((await (await api(batch)).json<ManualBatchView>()).error).toBe("manual_recapture_unresolved");
  expect(provider.productPatches).toEqual([]);
  expect(await env.DB.prepare("SELECT batch_id FROM manual_upload_merge_locks WHERE record_id='recLegacyLock'").first("batch_id")).toBe(batch.id);
});

it("withholds PATCH when a prior intent could have been sent", async () => {
  const { env, reviewed, makePhotos, action, api } = await fixture();
  const provider = mockAirtable(false);
  const batch = await reviewed(makePhotos(1), [recapture(0, "A-7")]);
  await action(batch, "done");
  const interrupted = new Proxy(env.DB, {
    get(db, key) {
      if (key === "prepare") return (sql: string) => {
        const prepared = db.prepare(sql);
        if (!sql.startsWith("UPDATE manual_upload_merge_locks SET write_intent_json=?")) return prepared;
        return {
          bind: (...bindings: unknown[]) => ({
            run: async () => {
              await prepared.bind(...bindings).run();
              throw new Error("synthetic crash after persisting intent");
            },
          }),
        };
      };
      const value = Reflect.get(db, key, db);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
  await expect(runManualApply({ ...env, DB: interrupted }, batch.import_run_id, 1, step)).rejects.toThrow("manual_recapture_unresolved");
  await action(batch, "done");
  await expect(runManualApply(env, batch.import_run_id, 2, step)).rejects.toThrow("manual_recapture_unresolved");
  expect(provider.productPatches).toEqual([]);
  expect((await (await api(batch)).json<ManualBatchView>()).state).toBe("retry");
  const lock = await env.DB.prepare("SELECT batch_id,write_intent_json FROM manual_upload_merge_locks WHERE record_id='recProduct'").first();
  expect(lock).toMatchObject({ batch_id: batch.id, write_intent_json: expect.any(String) });
}, 10000);
