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

afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const base = { ...testEnv(), ...createTestEnv({ ICLOUD_SHARED_ALBUM_TOKEN: crypto.randomUUID() }) };
  const createBatch = vi.fn(async (_instances: Array<{ id: string; params: ImportWorkflowPayload }>) => []);
  const output = vi.fn(() => ({
    response: () => new Response("jpeg-preview", { headers: { "Content-Type": "image/jpeg" } }),
  }));
  const transform = vi.fn(() => ({ output }));
  const env = {
    ...base, LINE_UPLOAD_MODE: "manual", MANUAL_UPLOAD_WEB_ORIGIN: origin,
    AIRTABLE_RECAPTURES_TABLE_ID: "tblRecaptures",
    IMPORT_WORKFLOW: { createBatch, get: async () => ({ status: async () => ({ status: "running" }) }) },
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
  function prepare(batch: Awaited<ReturnType<typeof start>>, photos: SourcePhoto[]) {
    return prepareManualBatch(env, batch, {
      imageSource: { getSnapshot: async () => ({ sourceAlbumId: source.sourceAlbumId, fetchedAt: new Date().toISOString(), photos }), download },
      assets: createAssetStore(env.IMAGES_BUCKET, { signingSecret: "synthetic", publicBaseUrl: origin }, clock),
      marker,
    });
  }
  return { env, context, source, makePhotos, createBatch, transform, download, marker, prepare, start };
}

type RecordBody = { id: string; fields: Record<string, unknown> };
type Attachment = { id?: string; url?: string; filename?: string };

function mockAirtable() {
  const original = { id: "attExisting", filename: "existing.jpg" };
  const products = new Map<string, RecordBody>([["recProduct", {
    id: "recProduct", fields: { "Product ID": "A-7", "Brand Name": "Synthetic Brand", "Model Name": "Model 7", "Product Images": [original] },
  }]]);
  const recaptures = new Map<string, RecordBody>();
  let attachmentId = 0;
  let loseCreateResponse = true;
  let loseMergeResponse = true;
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
        const saved = { id: "recCapture", fields };
        recaptures.set(saved.id, saved);
        return Response.json({ records: [saved] });
      }
      const existing = rows.get(id)!;
      const fields = data.fields;
      if (fields["Product Images"]) fields["Product Images"] = importImages(fields["Product Images"], existing.fields["Product Images"] as Attachment[]);
      Object.assign(existing.fields, fields);
      if (table === "tblProducts" && loseMergeResponse) { loseMergeResponse = false; throw new Error("synthetic response loss after merge"); }
      return Response.json(existing);
    }
    if (id) return Response.json(rows.get(id));
    expect(formula).toMatch(/^\{(?:System Group ID|Product ID)\} = "/);
    const [, field, value] = /^\{(.+)\} = "(.*)"$/.exec(formula ?? "")!;
    if (field === "Product ID" && codeProblem === "unavailable") return Response.json({}, { status: 503 });
    const records = [...rows.values()].filter(record => record.fields[field!] === value);
    if (field === "Product ID" && codeProblem === "ambiguous" && records[0]) records.push({ ...records[0], id: "recDuplicate" });
    return Response.json({ records });
  });
  return { mock, products, recaptures, original, writes: () => writes, failLookup: (problem: typeof codeProblem) => { codeProblem = problem; } };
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
  await expect(runManualApply(env, batch.import_run_id, 3, step)).rejects.toThrow("manual_recapture_merge_pending");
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
    method: "POST", headers: { Origin: origin }, body: JSON.stringify({ action: "cancel", revision: 0 }),
  }));
  expect(await cancel.json()).toMatchObject({ state: "cancelled", count: 0 });
  expect(await manualPhotos(env.DB, mixed)).toEqual([]);
  const next = await start();
  await prepare(next, photos);
  await finishManualPreparation(env, next);
  expect((await manualPhotos(env.DB, next)).map(row => row.apple_photo_id)).toEqual(["apple-5", "apple-6", "apple-7", "apple-8"]);
});
