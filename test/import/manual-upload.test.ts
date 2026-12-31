import { afterEach, expect, it, vi } from "vitest";
import { NonRetryableError } from "cloudflare:workflows";
import jpeg from "jpeg-js";
import { markerCleanJpegBytes } from "../helpers/marker-fixtures";
import { createTestEnv, testEnv } from "../helpers/env";
import type { Env, Fetcher } from "../../src/env";
import type { MarkerKind } from "../../src/import/marker";
import type { SourcePhoto } from "../../src/icloud/types";
import { createSequenceRepository } from "../../src/db/sequence-repository";
import { createImportRepository } from "../../src/db/import-repository";
import { sequentialIdGenerator } from "../helpers/fakes";
import { serializeContext } from "../../src/db/execution-context-repository";
import { findImportedOriginal } from "../../src/db/product-image-repository";
import { captureOperationContext } from "../../src/settings/runtime";
import { captureICloudImportSource } from "../../src/settings/icloud-source";
import { handleUploadTrigger } from "../../src/routes/upload";
import { finishManualPreparation, manualContext, manualPhotos, manualPreviewKey, prepareManualBatch, readManualBatch } from "../../src/import/manual-batch";
import { createAssetStore } from "../../src/import/asset-store";
import { computeGroupHash, groupByMarkers } from "../../src/import/grouping";
import { manualUploadApi } from "../../src/import/manual-api";
import { runManualApply } from "../../src/import/manual-apply";
import { reviewManualGroups } from "../../src/import/manual-review";
import { ImportWorkflow } from "../../src/import/workflow";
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

async function fixture(format: "legacy" | "upgraded" = "legacy", lineGroupId = groupId) {
  const token = crypto.randomUUID();
  const input = format === "upgraded" ? `https://photos.icloud.com/shared/album/${token}` : token;
  const base = { ...testEnv(), ...createTestEnv({ ICLOUD_SHARED_ALBUM_TOKEN: input }) };
  base.APP_CONFIG_JSON = JSON.stringify({ ...JSON.parse(base.APP_CONFIG_JSON), LINE_ALLOWED_GROUP_ID: lineGroupId });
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
  const context = await captureOperationContext(env, lineGroupId);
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

type PreviewControl = "retry" | "order" | "qr" | "policy" | "invalid-preview" | "exhausted" | "sync" | "growing"
  | { status: number; persistent?: boolean; album?: boolean };

async function previewWorkflowFixture(control: PreviewControl, count = 132, format: "legacy" | "upgraded" = "legacy") {
  const lineGroupId = `C-${crypto.randomUUID()}`;
  const { env, start, makePhotos } = await fixture(format, lineGroupId);
  const batch = await start();
  const photos = makePhotos(count);
  const downloads: Array<{ ordinal: number; version: number }> = [];
  const writes = new Map<string, number>();
  let version = 0;
  const visiblePhotos = (scan: number) => {
    if (control === "sync" && scan === 1) return photos.filter(photo => [0, 2, 4, 5, 6].includes(photo.position));
    if (control === "growing") return photos.slice(0, scan);
    return photos;
  };
  let currentOrdinal = -1;
  let previewThrottled = false;
  const denial = typeof control === "object" ? control : undefined;
  const denyAlbum = () => denial?.album && downloads.some(photo => photo.ordinal === 125);
  const marker = control === "qr" ? Uint8Array.from(markerCleanJpegBytes()) : null;
  const plain = Uint8Array.from(jpeg.encode({ data: Buffer.alloc(16 * 16 * 4, 255), width: 16, height: 16 }).data);
  const original = (ordinal: number) => `${batch.id}-original-${ordinal}`;
  const preview = (ordinal: number) => `preview-${ordinal}`;
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "p01-sharedstreams.icloud.com" && url.pathname.endsWith("/webstream")) {
      if (denyAlbum()) return new Response(null, { status: 403 });
      const changed = control === "order" && downloads.length >= 40;
      return Response.json({ photos: visiblePhotos(version + 1).map(({ applePhotoId, captureAt, position }) => ({
        photoGuid: applePhotoId,
        dateCreated: changed && (position === 50 || position === 51) ? photos[position === 50 ? 51 : 50]!.captureAt : captureAt,
        derivatives: { "2048": { checksum: applePhotoId } },
      })).reverse() });
    }
    if (url.hostname === "p01-sharedstreams.icloud.com" && url.pathname.endsWith("/webasseturls")) {
      version++;
      return Response.json({ items: Object.fromEntries(photos.map(({ applePhotoId, position }) => [
        applePhotoId, { url_location: "manual-fixture.icloud-content.com", url_path: `/${position}?v=${version}` },
      ])) });
    }
    if (url.hostname === "ckdatabasews.icloud.com" && url.pathname.endsWith("/resolve")) {
      if (denyAlbum()) return Response.json({ results: [{ requireAppleLogin: true }] });
      version++;
      return Response.json({ results: [{
        zoneID: { zoneName: "zone", ownerRecordName: "fixture", zoneType: "REGULAR_CUSTOM_ZONE" },
        databaseScope: "SHARED",
        anonymousPublicAccess: { token: `fixture-${version}`, databasePartition: "https://p180-ckdatabasews.icloud.com" },
      }] });
    }
    if (url.hostname === "p180-ckdatabasews.icloud.com" && url.pathname.endsWith("/query")) {
      expect(url.searchParams.get("publicAccessAuthToken")).toBe(`fixture-${version}`);
      const offset = Number(JSON.parse(String(init?.body)).continuationMarker ?? 0);
      const pageSize = 50;
      return Response.json({
        continuationMarker: offset + pageSize < photos.length ? String(offset + pageSize) : undefined,
        records: visiblePhotos(version).slice(offset, offset + pageSize).reverse().flatMap(({ applePhotoId, captureAt, position }) => [
          { recordType: "CPLAsset", recordName: applePhotoId, fields: {
            assetDate: { value: Date.parse(captureAt!) }, masterRef: { value: { recordName: `master-${position}` } },
          } },
          { recordType: "CPLMaster", recordName: `master-${position}`, fields: {
            resJPEGMedRes: { value: { downloadURL: `https://manual-fixture.icloud-content.com/${position}?v=${version}` } },
          } },
        ]),
      });
    }
    if (url.hostname === "manual-fixture.icloud-content.com") {
      currentOrdinal = Number(url.pathname.slice(1));
      downloads.push({ ordinal: currentOrdinal, version: Number(url.searchParams.get("v")) });
      expect(url.searchParams.get("v")).toBe(String(version));
      if (currentOrdinal === 125 && denial &&
        (denial.persistent || downloads.filter(photo => photo.ordinal === 125).length === 1)) {
        return new Response("private-cdn-response", { status: denial.status });
      }
      if (currentOrdinal === 125 && (control === "exhausted" ||
        (control === "retry" && downloads.filter(photo => photo.ordinal === 125).length === 1))) {
        return new Response(null, { status: 503 });
      }
      return new Response(original(currentOrdinal));
    }
    throw new Error(`Unexpected request to ${url.hostname}`);
  });
  const bucket = env.IMAGES_BUCKET;
  const workflowEnv = {
    ...env,
    IMAGES_BUCKET: {
      async put(...args: Parameters<R2Bucket["put"]>) {
        const result = await bucket.put(...args);
        if (result) writes.set(args[0], (writes.get(args[0]) ?? 0) + 1);
        return result;
      },
    },
    IMAGES: {
      input: () => ({
        transform: ({ width }: { width: number }) => ({
          output: async () => ({ response: () => {
            if (width === 1024) return new Response(currentOrdinal === 43 && marker ? marker : plain);
            expect(width).toBe(600);
            if (currentOrdinal === 87 && control === "retry" && !previewThrottled) {
              previewThrottled = true;
              return new Response(null, { status: 429 });
            }
            if (currentOrdinal === 43 && control === "invalid-preview") {
              return new Response(null, { status: 422 });
            }
            return new Response(preview(currentOrdinal), { headers: { "content-type": "image/jpeg" } });
          } }),
        }),
      }),
    },
  } as unknown as Env;
  const completedSteps = new Map<string, unknown>();
  const attempts: string[] = [];
  let lostChunkResult = false;
  let pausedBeforeCompletion = false;
  const workflowStep = {
    async do<T>(
      name: string,
      config: { retries: { limit: number; delay: string; backoff?: string } } | (() => Promise<T>),
      callback?: () => Promise<T>,
    ): Promise<T> {
      if (completedSteps.has(name)) return completedSteps.get(name) as T;
      if (control === "policy" && name === "prepare-manual-previews-40") workflowEnv.CONFIGURATION_MODE = "maintenance";
      const run = typeof config === "function" ? config : callback!;
      if (name.startsWith("prepare-manual-previews-")) {
        expect(config).toEqual({ retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } });
      }
      const limit = typeof config === "function" ? 0 : config.retries.limit;
      for (let attempt = 0; ; attempt++) {
        attempts.push(name);
        if (control === "retry" && name === "queue-manual-preview-result" && !pausedBeforeCompletion) {
          pausedBeforeCompletion = true;
          throw new Error("Simulated interruption before completion");
        }
        try {
          const value = await run();
          if (control === "retry" && name === "prepare-manual-previews-120" && !lostChunkResult) {
            lostChunkResult = true;
            throw new Error("Simulated loss of a completed chunk result");
          }
          if (control === "retry" && name === "queue-manual-preview-result") await run();
          completedSteps.set(name, value);
          return value;
        } catch (error) {
          if (error instanceof NonRetryableError || attempt >= limit) throw error;
        }
      }
    },
  };
  async function run() {
    return ImportWorkflow.prototype.run.call(
      { env: workflowEnv } as unknown as ImportWorkflow,
      { payload: { kind: "manual-prepare", importRunId: batch.import_run_id } } as Parameters<ImportWorkflow["run"]>[0],
      workflowStep as unknown as Parameters<ImportWorkflow["run"]>[1],
    );
  }
  const outbox = () => env.DB.prepare("SELECT result_json FROM line_result_outbox WHERE group_id=?")
    .bind(lineGroupId).all<{ result_json: string }>().then(rows => rows.results.map(row => JSON.parse(row.result_json)));
  return { env, batch, photos, run, outbox, attempts, downloads, writes, original, preview, fetcher };
}

it.each(["legacy", "upgraded"] as const)("retries %s iCloud sync before reserving the full eight photos", async format => {
  const { env, batch, photos, run, outbox, attempts, downloads } = await previewWorkflowFixture("sync", 8, format);
  await run();
  expect(attempts).toEqual(["prepare-manual-previews-0", "prepare-manual-previews-0", "queue-manual-preview-result"]);
  expect((await manualPhotos(env.DB, batch)).map(row => row.apple_photo_id)).toEqual(photos.map(photo => photo.applePhotoId));
  expect(downloads.map(photo => photo.ordinal)).toEqual(photos.map(photo => photo.position));
  expect(await outbox()).toMatchObject([{ outcome: "success", messages: [{ type: "flex", altText: "รูปพร้อมจัดกลุ่มแล้ว (8 รูป)" }] }]);
});

it("stops without reservations after three retries when iCloud keeps adding photos", async () => {
  const { env, batch, run, outbox, attempts, downloads } = await previewWorkflowFixture("growing", 8);
  await run();
  expect(attempts).toEqual([...Array(4).fill("prepare-manual-previews-0"), "queue-manual-preview-result"]);
  expect(await manualPhotos(env.DB, batch)).toEqual([]);
  expect(downloads).toEqual([]);
  expect(await readManualBatch(env.DB, batch.import_run_id)).toMatchObject({ state: "failed", error_code: "manual_album_syncing" });
  expect(await outbox()).toMatchObject([{ outcome: "failed", messages: [{
    text: "iCloud ยังซิงก์รูปอยู่ รอให้ซิงก์เสร็จแล้วส่ง /upload อีกครั้ง",
  }] }]);
});

it("refuses to retry a sync that also loses a photo or changes its capture time", async () => {
  const { env, start, makePhotos, prepare, download } = await fixture();
  const batch = await start();
  const photos = makePhotos(8);
  for (const change of [{ applePhotoId: "replacement" }, { captureAt: photos[7]!.captureAt }]) {
    const refreshed = photos.map((photo, index) => index === 2 ? { ...photo, ...change } : photo);
    await expect(prepare(batch, photos.slice(0, 5), refreshed)).rejects.toMatchObject({ code: "manual_photo_changed", retryable: false });
  }
  expect(await manualPhotos(env.DB, batch)).toEqual([]);
  expect(download).not.toHaveBeenCalled();
});

it.each([
  [132, "legacy", [0, 40, 80, 80, 120, 120, 120]],
  [200, "upgraded", [0, 40, 80, 80, 120, 120, 120, 160]],
] as const)("prepares %i %s photos in frozen order across retries and replays", async (count, format, offsets) => {
  const { env, batch, photos, run, outbox, attempts, downloads, writes, original, preview, fetcher } =
    await previewWorkflowFixture("retry", count, format);
  await expect(run()).rejects.toThrow("Simulated interruption before completion");
  expect(await readManualBatch(env.DB, batch.import_run_id)).toMatchObject({ state: "preparing" });
  expect(await outbox()).toEqual([]);
  expect(await run()).toEqual({ kind: "manual-prepare" });
  const attemptCount = attempts.length;
  expect(await run()).toEqual({ kind: "manual-prepare" });
  expect(attempts).toHaveLength(attemptCount);
  expect(attempts).toEqual(offsets.map(offset => `prepare-manual-previews-${offset}`)
    .concat("queue-manual-preview-result", "queue-manual-preview-result"));
  const expectedDownloads = photos.flatMap(({ position }) => position === 87 || position === 125 ? [position, position] : [position]);
  expect(downloads.map(photo => photo.ordinal)).toEqual(expectedDownloads);
  for (const ordinal of [87, 125]) {
    const [before, after] = downloads.filter(photo => photo.ordinal === ordinal);
    expect(after!.version).toBeGreaterThan(before!.version);
  }

  const saved = await readManualBatch(env.DB, batch.import_run_id);
  expect(saved).toMatchObject({ state: "editing", error_code: null });
  const rows = await manualPhotos(env.DB, batch);
  expect(rows.map(row => [row.ordinal, row.apple_photo_id, row.capture_at]))
    .toEqual(photos.map(photo => [photo.position, photo.applePhotoId, photo.captureAt]));
  expect(writes.size).toBe(count * 2);
  expect([...writes.values()].every(count => count === 1)).toBe(true);
  for (const row of rows) {
    expect(await (await env.IMAGES_BUCKET.get(row.original_key!))?.text()).toBe(original(row.ordinal));
    expect(await (await env.IMAGES_BUCKET.get(manualPreviewKey(batch.id, row.ordinal)))?.text()).toBe(preview(row.ordinal));
  }
  expect(await outbox()).toMatchObject([{ outcome: "success", messages: [{
    type: "flex", altText: `รูปพร้อมจัดกลุ่มแล้ว (${count} รูป)`,
    contents: { type: "bubble", body: { contents: [
      { contents: [
        { type: "image", url: "https://example.workers.dev/line/icons/cloud-upload-v1.png" },
        { contents: [{ text: "รูปพร้อมจัดกลุ่มแล้ว" }, { text: `ทั้งหมด ${count} รูป` }] },
      ] },
      {
        action: { type: "uri", label: "เริ่มจัดกลุ่ม", uri: `${origin}/upload/${batch.id}?openExternalBrowser=1` },
        contents: [{ text: "เริ่มจัดกลุ่ม" }],
      },
    ] } },
  }] }]);
  expect(await env.DB.prepare("SELECT 1 FROM product_groups WHERE import_run_id=?").bind(batch.import_run_id).first()).toBeNull();
  expect(fetcher.mock.calls.every(([url]) => new URL(String(url)).hostname.endsWith("icloud.com") ||
    new URL(String(url)).hostname.endsWith("icloud-content.com"))).toBe(true);
});

it.each([
  ["order", "manual_photo_changed", 40, 40, [0, 40]],
  ["qr", "manual_mixed_qr", 44, 43, [0, 40]],
  ["policy", "manual_policy_changed", 40, 40, [0, 40]],
  ["invalid-preview", "product_image_preview_invalid", 44, 43, [0, 40]],
  ["exhausted", "http_5xx", 129, 125, [0, 40, 80, 120, 120, 120, 120]],
] as const)("fails closed during preparation for %s", async (control, error, downloadCount, storedCount, offsets) => {
  const { env, batch, run, outbox, attempts, downloads } = await previewWorkflowFixture(control);
  await run();
  expect(await readManualBatch(env.DB, batch.import_run_id)).toMatchObject({ state: "failed", error_code: error });
  expect((await manualPhotos(env.DB, batch)).filter(row => row.original_key)).toHaveLength(storedCount);
  expect(downloads).toHaveLength(downloadCount);
  expect(attempts).toEqual(offsets.map(offset => `prepare-manual-previews-${offset}`).concat("queue-manual-preview-result"));
  expect(await outbox()).toMatchObject([{ outcome: "failed", messages: [{ text: expect.stringContaining(error) }] }]);
  const response = await manualUploadApi(env, new Request(`${origin}/api/upload/${batch.id}/photo/0`));
  expect(response.status).toBe(404);
});

it.each([
  ["legacy", 401],
  ["upgraded", 403],
  ["upgraded", 410],
] as const)("refreshes %s download URLs after late HTTP %i", async (format, status) => {
  const { env, batch, photos, run, outbox, downloads, writes, fetcher } =
    await previewWorkflowFixture({ status }, 132, format);
  await run();
  await run();
  expect(await readManualBatch(env.DB, batch.import_run_id)).toMatchObject({ state: "editing", error_code: null });
  expect(downloads.map(photo => photo.ordinal)).toEqual(photos.flatMap(({ position }) => position === 125 ? [125, 125] : [position]));
  const [before, after] = downloads.filter(photo => photo.ordinal === 125);
  expect(after!.version).toBeGreaterThan(before!.version);
  const rows = await manualPhotos(env.DB, batch);
  expect(rows.map(row => [row.ordinal, row.apple_photo_id])).toEqual(photos.map(photo => [photo.position, photo.applePhotoId]));
  expect(rows.every(row => row.original_key)).toBe(true);
  expect(writes.size).toBe(264);
  expect([...writes.values()].every(count => count === 1)).toBe(true);
  expect(await outbox()).toMatchObject([{ outcome: "success", messages: [{ type: "flex", altText: "รูปพร้อมจัดกลุ่มแล้ว (132 รูป)" }] }]);
  expect(await env.DB.prepare("SELECT 1 FROM product_groups WHERE import_run_id=?").bind(batch.import_run_id).first()).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => new URL(String(url)).hostname === "api.airtable.com")).toBe(false);
});

it.each([
  ["legacy", { status: 403, persistent: true }, "manual_download_url_rejected", 4],
  ["upgraded", { status: 403, persistent: true }, "manual_download_url_rejected", 4],
  ["legacy", { status: 403, album: true }, "http_4xx", 1],
  ["upgraded", { status: 403, album: true }, "icloud_public_access_required", 1],
  ["upgraded", { status: 404, persistent: true }, "http_4xx", 1],
] as const)("fails closed for %s download case %j", async (format, control, code, downloadAttempts) => {
  const { env, batch, run, outbox, downloads, attempts, writes, fetcher } = await previewWorkflowFixture(control, 132, format);
  await run();
  await run();
  expect(await readManualBatch(env.DB, batch.import_run_id)).toMatchObject({ state: "failed", error_code: code });
  const denied = downloads.filter(photo => photo.ordinal === 125);
  expect(denied).toHaveLength(downloadAttempts);
  expect(new Set(denied.map(photo => photo.version)).size).toBe(downloadAttempts);
  expect(downloads.map(photo => photo.ordinal)).toEqual([
    ...Array.from({ length: 125 }, (_, position) => position),
    ...Array<number>(downloadAttempts).fill(125),
  ]);
  expect(attempts.filter(name => name === "prepare-manual-previews-120")).toHaveLength(downloadAttempts + ("album" in control ? 1 : 0));
  expect((await manualPhotos(env.DB, batch)).filter(row => row.original_key)).toHaveLength(125);
  expect(writes.size).toBe(250);
  expect([...writes.values()].every(count => count === 1)).toBe(true);
  const queued = await outbox();
  expect(queued).toMatchObject([{ outcome: "failed", messages: [{ text: expect.stringContaining(code) }] }]);
  expect(JSON.stringify(queued)).not.toMatch(/icloud-content\.com|private-cdn-response|\?v=/);
  expect(await env.DB.prepare("SELECT 1 FROM product_groups WHERE import_run_id=?").bind(batch.import_run_id).first()).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => new URL(String(url)).hostname === "api.airtable.com")).toBe(false);
});

type RecordBody = { id: string; fields: Record<string, unknown> };
type Attachment = { id?: string; url?: string; filename?: string };

function mockAirtable(loseResponses = true) {
  const hooks: {
    productPatch?: (id: string) => Promise<Response | undefined>;
    productRead?: (id: string) => Response | undefined;
  } = {};
  const productPatches: string[] = [];
  const codeLookups: string[] = [];
  const lookupQueries: URL[] = [];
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
    if (formula?.startsWith("OR(")) {
      const codes = [...formula.matchAll(/\{Product ID\} = "(A-[1-9]\d*)"/g)].map(term => term[1]!);
      expect(formula).toBe(`OR(${codes.map(code => `{Product ID} = "${code}"`).join(",")})`);
      lookupQueries.push(url);
      codeLookups.push(...codes);
      return Response.json({ records: [...rows.values()].filter(record => codes.includes(String(record.fields["Product ID"]))) });
    }
    expect(formula).toMatch(/^\{(?:System Group ID|Product ID)\} = "/);
    const [, field, value] = /^\{(.+)\} = "(.*)"$/.exec(formula ?? "")!;
    if (field === "Product ID") {
      lookupQueries.push(url);
      codeLookups.push(value!);
    }
    if (field === "Product ID" && codeProblem === "unavailable") return Response.json({}, { status: 503 });
    const records = [...rows.values()].filter(record => record.fields[field!] === value);
    if (field === "Product ID" && codeProblem === "ambiguous" && records[0]) records.push({ ...records[0], id: "recDuplicate" });
    return Response.json({ records });
  });
  function addProduct(id: string, code: string) {
    products.set(id, { id, fields: { "Product ID": code, "Product Images": [original] } });
  }
  const names = (id: string) => (products.get(id)!.fields["Product Images"] as Attachment[]).map(item => item.filename);
  return { mock, products, addProduct, recaptures, original, hooks, productPatches, codeLookups, lookupQueries, names, writes: () => writes, failLookup: (problem: typeof codeProblem) => { codeProblem = problem; } };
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

async function withFailedQrGroups() {
  const setup = await fixture();
  const { env, source: { sourceAlbumId }, makePhotos } = setup;
  const photos = makePhotos(38 + 132);
  const repo = createImportRepository(env.DB, sequentialIdGenerator("qr"), clock);
  const run = { id: crypto.randomUUID(), sourceAlbumId };
  await repo.createImportRun({ ...run, trigger: "line" });
  const groups = [[0, 4], [0, 4, 6], [8, 9, 10, 11, 12, 15], [16, 17]];
  for (const { applePhotoId, position } of photos.slice(0, 38)) {
    const isMarker = groups.some(group => group[0] === position);
    await repo.recordPhotoAsset({
      id: crypto.randomUUID(), importRunId: run.id, sourceAlbumId, applePhotoId, position,
      isMarker, markerKind: isMarker ? "product_start" : "none", contentHash: applePhotoId, r2Key: applePhotoId,
    });
  }
  for (const [ordinal, positions] of groups.entries()) {
    const members = positions.map(i => ({ applePhotoId: photos[i]!.applePhotoId, r2Key: photos[i]!.applePhotoId }));
    const group = await repo.upsertPendingGroup({
      id: crypto.randomUUID(), importRunId: run.id, ordinal, groupHash: await computeGroupHash(sourceAlbumId, members),
      firstPhotoId: members[0]!.applePhotoId, lastPhotoId: members.at(-1)!.applePhotoId, photos: members,
    });
    await repo.setGroupState(group.id, "failed", {
      failureReason: ordinal === 3 ? "insufficient_product_photos" : "confirmed_group_membership_changed",
    });
  }
  await repo.finalizeImportRun({ ...run, status: "completed_with_failures", checkpointPosition: 37, orphanPhotoCount: 0 });
  return { ...setup, photos, repo, runId: run.id };
}

it("prepares only the 132 new photos after four failed QR validation groups", async () => {
  const { env, start, prepare, photos, repo, source, download, runId } = await withFailedQrGroups();
  // An old asset's position records when it was first seen, before later QR scans.
  await env.DB.prepare("UPDATE photo_assets SET position=3 WHERE apple_photo_id='apple-4' AND import_run_id=?").bind(runId).run();
  const batch = await start();
  await prepare(batch, photos);
  await finishManualPreparation(env, batch);
  const expected = photos.slice(38).map(photo => photo.applePhotoId);
  expect(download.mock.calls.map(([photo]) => photo.applePhotoId)).toEqual(expected);
  expect((await manualPhotos(env.DB, batch)).map(row => row.apple_photo_id)).toEqual(expected);
  expect(await repo.getCheckpoint(source.sourceAlbumId)).toBe(37);
  expect(await env.DB.prepare("SELECT count(*) AS held FROM product_groups WHERE state='failed' AND import_run_id=?").bind(runId).first("held")).toBe(4);
  const repeat = await start();
  await prepare(repeat, photos);
  expect(await manualPhotos(env.DB, repeat)).toEqual([]);
}, 20000);

it.each([
  ["an active group", "UPDATE product_groups SET state='importing' WHERE import_run_id=? AND ordinal=2"],
  ["an unknown failure", "UPDATE product_groups SET failure_reason=NULL WHERE import_run_id=? AND ordinal=2"],
  ["an attempted write", "UPDATE product_groups SET attempt_count=1 WHERE import_run_id=? AND ordinal=2"],
  ["an allocated product", "UPDATE product_groups SET product_id='A-12' WHERE import_run_id=? AND ordinal=2"],
  ["a linked row", "UPDATE product_groups SET airtable_record_id='recOld' WHERE import_run_id=? AND ordinal=2"],
  ["a create claim", "INSERT INTO airtable_create_claims SELECT id,'A-12','base','table' FROM product_groups WHERE import_run_id=? AND ordinal=2"],
  ["missing members", "DELETE FROM product_group_image_members WHERE group_id IN (SELECT id FROM product_groups WHERE import_run_id=? AND ordinal=2)"],
  ["a replaced member", "UPDATE product_group_image_members SET apple_photo_id='apple-7' WHERE ordinal=3 AND group_id IN (SELECT id FROM product_groups WHERE import_run_id=?)"],
  ["missing history", "DELETE FROM photo_assets WHERE import_run_id=? AND apple_photo_id='apple-15'"],
  ["a missing checkpoint", "DELETE FROM import_checkpoints WHERE source_album_id=(SELECT source_album_id FROM import_runs WHERE id=?)"],
])("holds manual preparation when prior QR history has %s", async (_, change) => {
  const { env, start, prepare, photos, download, runId } = await withFailedQrGroups();
  expect((await env.DB.prepare(change).bind(runId).run()).meta.changes).toBeGreaterThan(0);
  const batch = await start();
  await expect(prepare(batch, photos)).rejects.toMatchObject({ code: "manual_qr_history" });
  expect(download).not.toHaveBeenCalled();
  expect(await manualPhotos(env.DB, batch)).toEqual([]);
});

it("holds a new photo inserted among the old QR photos", async () => {
  const { start, prepare, photos, download } = await withFailedQrGroups();
  [photos[15]!.applePhotoId, photos[38]!.applePhotoId] = [photos[38]!.applePhotoId, photos[15]!.applePhotoId];
  await expect(prepare(await start(), photos)).rejects.toMatchObject({ code: "manual_qr_history" });
  expect(download).not.toHaveBeenCalled();
});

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
  await expect(prepare(gap, photos, inserted(qrCount + 5))).rejects.toMatchObject({ code: "manual_photo_changed", retryable: false });
  await expect(prepare(gap, photos, inserted(qrCount + 1))).rejects.toMatchObject({ code: "manual_album_syncing", retryable: true });
  expect(await manualPhotos(env.DB, gap)).toEqual([]);
  expect(download).not.toHaveBeenCalled();
  await prepare(gap, photos);
  await finishManualPreparation(env, gap);
  const reserved = async (batch: typeof gap) => (await manualPhotos(env.DB, batch)).map(row => row.apple_photo_id);
  expect(await reserved(gap)).toEqual(photos.slice(qrCount, qrCount + 4).map(photo => photo.applePhotoId));
  const queued = await env.DB.prepare("SELECT result_json FROM line_result_outbox WHERE result_json LIKE ?")
    .bind(`%${gap.id}%`).first<string>("result_json");
  expect(JSON.parse(queued!).messages[0].contents.body.contents).toContainEqual(
    expect.objectContaining({ type: "text", text: "ส่ง /upload อีกครั้งเพื่อจัดกลุ่มรูปชุดถัดไป" }),
  );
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

it("publishes ordered Review results only after all pages validate", async () => {
  const { env, start, prepare, makePhotos, action, api, createBatch } = await fixture();
  const batch = await start();
  await prepare(batch, makePhotos(9));
  await finishManualPreparation(env, batch);
  const starts: ManualStart[] = [
    { position: 0, action: "ignore" }, recapture(1, " a-7 "), recapture(2, "A-8"),
    recapture(3, "A-9"), recapture(4, "A-10"), recapture(5, "A-901"),
    recapture(6, "A-7"), recapture(7, ""), recapture(8, "bad"),
  ];
  await action(batch, "save", { starts });
  const beforeOutbox = await env.DB.prepare("SELECT * FROM line_result_outbox ORDER BY result_key").all();
  const beforeSequence = await env.DB.prepare("SELECT next_value FROM sequences WHERE name='product_id'").first("next_value");
  let secondPageStatus = 503;
  const cursor = "opaque/+ =かな";
  const firstPage = [
    catalogRow("A-901", "recWrong", "https://synthetic.airtableusercontent.com/bag"),
    catalogRow("a-9"), catalogRow("A-8"), catalogRow("A-7", "rec7", "http://unsafe.example/bag"),
  ];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(init?.method ?? "GET").toBe("GET");
    expect(url.origin + url.pathname).toBe("https://api.airtable.com/v0/appTest/tblProducts");
    expect(url.searchParams.get("filterByFormula")).toBe('OR({Product ID} = "A-7",{Product ID} = "A-8",{Product ID} = "A-9",{Product ID} = "A-10",{Product ID} = "A-901")');
    expect(url.searchParams.get("pageSize")).toBe("100");
    expect(url.searchParams.has("maxRecords")).toBe(false);
    expect(url.searchParams.getAll("fields[]")).toEqual(["Product ID", "Brand Name", "Model Name", "Product Images"]);
    if (!url.searchParams.has("offset")) return Response.json({ records: firstPage, offset: cursor });
    expect(url.searchParams.get("offset")).toBe(cursor);
    return secondPageStatus === 200 ? Response.json({ records: [catalogRow("a-8")] })
      : new Response(null, { status: secondPageStatus });
  });

  let view = await action(batch, "review");
  expect(view.state).toBe("editing");
  expect(view.groups?.map(group => group.error)).toEqual([
    undefined, ...Array(6).fill("lookup_unavailable"), "code_missing", "code_invalid",
  ]);
  expect(view.groups?.some(group => group.match)).toBe(false);
  expect((await api(batch, { action: "done", revision: view.revision })).status).toBe(409);
  secondPageStatus = 200;
  view = await action(batch, "review");
  expect(view.state).toBe("editing");
  expect(view.groups?.map(group => group.start)).toEqual(starts);
  expect(view.groups?.map(group => group.count)).toEqual(Array(9).fill(1));
  expect(view.groups?.map(group => group.error)).toEqual([
    undefined, undefined, "code_ambiguous", "code_unknown", "code_unknown", undefined, undefined, "code_missing", "code_invalid",
  ]);
  expect(view.groups?.[1]?.match).toEqual({ recordId: "rec7", code: "A-7", name: "Synthetic Bag", image: null });
  expect(view.groups?.[6]?.match).toEqual(view.groups?.[1]?.match);
  expect(view.groups?.[5]?.match).toEqual({
    recordId: "recWrong", code: "A-901", name: "Synthetic Bag", image: "https://synthetic.airtableusercontent.com/bag",
  });
  expect(JSON.parse((await readManualBatch(env.DB, batch.import_run_id))!.review_json!)).toEqual(view.groups);
  expect((await api(batch, { action: "done", revision: view.revision })).status).toBe(409);
  expect(provider).toHaveBeenCalledTimes(4);
  expect(createBatch).toHaveBeenCalledTimes(1);
  expect(await env.DB.prepare("SELECT 1 FROM product_groups WHERE import_run_id=?").bind(batch.import_run_id).first()).toBeNull();
  expect(await env.DB.prepare("SELECT 1 FROM manual_upload_merge_locks WHERE batch_id=?").bind(batch.id).first()).toBeNull();
  expect((await env.DB.prepare("SELECT * FROM line_result_outbox ORDER BY result_key").all()).results).toEqual(beforeOutbox.results);
  expect(await env.DB.prepare("SELECT next_value FROM sequences WHERE name='product_id'").first("next_value")).toBe(beforeSequence);
});

function catalogRow(code: string, id = `rec${code}`, image?: string) {
  return { id, fields: {
    "Product ID": code, "Brand Name": "Synthetic", "Model Name": "Bag",
    ...(image ? { "Product Images": [{ url: image }] } : {}),
  } };
}

async function runLookup(
  starts: ManualStart[],
  reply: (url: URL, call: number, signal: AbortSignal) => Response | Promise<Response>,
) {
  const { env, start } = await fixture();
  const batch = await start();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: 0 });
  const requests: { url: URL; time: number }[] = [];
  const fetcher: Fetcher = async (input, init) => {
    expect(init?.method ?? "GET").toBe("GET");
    const url = new URL(String(input));
    requests.push({ url, time: Date.now() });
    return reply(url, requests.length, init!.signal!);
  };
  const result = reviewManualGroups(env, batch, starts, starts.length, fetcher);
  await vi.runAllTimersAsync();
  return { groups: await result, requests };
}

const recapturesFor = (count: number) => Array.from({ length: count }, (_, index) => recapture(index, `A-${index + 1}`));

it("uses no reads without eligible groups and a singleton for repeated codes", async () => {
  const { env, start } = await fixture();
  const batch = await start();
  const fetcher = vi.fn(async () => Response.json({ records: [catalogRow("A-7")], offset: "more" }));
  const starts: ManualStart[] = [{ position: 0, action: "new" }, { position: 1, action: "ignore" }, recapture(2, " "), recapture(3, "A-0")];
  const noReads = await reviewManualGroups(env, batch, starts, 4, fetcher);
  expect(noReads.map(group => group.error)).toEqual(["four_photos", undefined, "code_missing", "code_invalid"]);
  const repeated = [recapture(0, "a-7"), recapture(1, " A-7 ")];
  const unavailable = await reviewManualGroups(env, { ...batch, recaptures_table_id: "tblProducts" }, repeated, 2, fetcher);
  expect(unavailable.map(group => group.error)).toEqual(["recapture_unavailable", "recapture_unavailable"]);
  expect(fetcher).not.toHaveBeenCalled();
  const fetchSingleton = vi.fn<Fetcher>(fetcher);
  const groups = await reviewManualGroups(env, batch, repeated, 2, fetchSingleton);
  expect(groups.map(group => group.error)).toEqual(["code_ambiguous", "code_ambiguous"]);
  expect(fetchSingleton).toHaveBeenCalledTimes(1);
  const url = new URL(String(fetchSingleton.mock.calls[0]![0]));
  expect(url.searchParams.get("filterByFormula")).toBe('{Product ID} = "A-7"');
  expect(url.searchParams.get("maxRecords")).toBe("2");
  expect(url.searchParams.has("pageSize")).toBe(false);
});

it("paces chunks and pages and retains completed results when rate limited", async () => {
  const { groups, requests } = await runLookup(recapturesFor(42), (_url, call) => {
    if (call === 1) return Response.json({ records: [catalogRow("A-1")], offset: "second" });
    if (call === 2) return Response.json({ records: [] });
    return new Response(null, { status: 429, headers: { "Retry-After": "30" } });
  });
  expect(requests.map(request => request.time)).toEqual([0, 250, 500]);
  expect(requests[1]!.url.searchParams.get("offset")).toBe("second");
  const formulas = requests.map(request => request.url.searchParams.get("filterByFormula"));
  expect(formulas[1]).toBe(formulas[0]);
  expect(formulas[0]?.match(/Product ID/g)).toHaveLength(20);
  expect(formulas[2]).toContain('{Product ID} = "A-21"');
  expect(groups[0]?.match?.code).toBe("A-1");
  expect(groups.slice(1, 20).every(group => group.error === "code_unknown")).toBe(true);
  expect(groups.slice(20).every(group => group.error === "lookup_unavailable" && !group.match)).toBe(true);
});

it.each([
  ["malformed row", 2, () => ({ records: [catalogRow("A-1"), { id: "invalid", fields: {} }] })],
  ["unassignable row", 2, () => ({ records: [catalogRow("A-900")] })],
  ["conflicting record IDs", 2, () => ({ records: [catalogRow("A-2", "recA-1")] })],
  ["mapping offset beyond the hard URL limit", 1, () => ({ records: [catalogRow("A-1")], offset: "界".repeat(1700) })],
  ["empty cursor", 2, () => ({ records: [], offset: "" })],
  ["cursor cycle", 2, () => ({ records: [], offset: "cursor1" })],
  ["page exhaustion", 4, (call: number) => ({ records: [], offset: `cursor${call}` })],
] as const)("discards incomplete matches after %s and continues independent chunks", async (_label, pages, secondPage) => {
  const { groups, requests } = await runLookup(recapturesFor(21), (url, call) => {
    if (url.searchParams.has("maxRecords")) return Response.json({ records: [catalogRow("A-21")] });
    if (call === 1 && pages !== 1) return Response.json({ records: [catalogRow("A-1")], offset: "cursor1" });
    return Response.json(secondPage(call));
  });
  expect(requests).toHaveLength(pages + 1);
  expect(groups.slice(0, 20).every(group => group.error === "lookup_unavailable" && !group.match)).toBe(true);
  expect(groups[20]?.match?.code).toBe("A-21");
});

it("times out a page, discards its partial results, and continues independent lookups", async () => {
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  const { groups, requests } = await runLookup(recapturesFor(21), (url, call, abort) => {
    if (call === 1) return Response.json({ records: [catalogRow("A-1")], offset: "next" });
    if (url.searchParams.has("offset")) {
      return new Promise((_, reject) => abort.addEventListener("abort", () => reject(abort.reason), { once: true }));
    }
    return Response.json({ records: [catalogRow("A-21")] });
  });
  expect(requests.map(request => request.time)).toEqual([0, 250, 5250]);
  expect(groups.slice(0, 20).every(group => group.error === "lookup_unavailable" && !group.match)).toBe(true);
  expect(groups[20]?.match?.code).toBe("A-21");
});

it("stops after the request budget even when independent chunks remain", async () => {
  const { groups, requests } = await runLookup(recapturesFor(161), (_url, call) => Response.json({
    records: [], ...(call % 4 === 0 ? {} : { offset: `cursor${call}` }),
  }));
  expect(requests).toHaveLength(32);
  expect(groups.slice(0, 160).every(group => group.error === "code_unknown")).toBe(true);
  expect(groups[160]?.error).toBe("lookup_unavailable");
});

it("splits long mapped formulas before sending GETs with 64-character codes", async () => {
  const { env, start } = await fixture();
  const batch = await start();
  const context = manualContext(batch);
  const map = {
    "Product ID": "ร".repeat(200), "Brand Name": "ช".repeat(200),
    "Model Name": "น".repeat(200), "Product Images": "ภ".repeat(200),
  };
  batch.settings_context_json = serializeContext({
    ...context, settings: { ...context.settings, config: { ...context.settings.config, airtableProductFieldMap: map } },
  });
  const codes = Array.from({ length: 5 }, (_, index) => `A-${String(index + 1).repeat(62)}`);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: 0 });
  const fetcher = vi.fn<Fetcher>(async input => {
    const url = new URL(String(input));
    const requested = codes.filter(code => url.searchParams.get("filterByFormula")?.includes(`"${code}"`));
    return Response.json({ records: requested.map(code => ({
      id: `rec${code}`, fields: { [map["Product ID"]]: code, [map["Brand Name"]]: "Thai catalog" },
    })) });
  });
  const result = reviewManualGroups(env, batch, codes.map((code, index) => recapture(index, code)), codes.length, fetcher);
  await vi.runAllTimersAsync();
  expect((await result).map(group => group.match?.name)).toEqual(Array(5).fill("Thai catalog"));
  const urls = fetcher.mock.calls.map(([input]) => new URL(String(input)));
  expect(urls).toHaveLength(2);
  expect(urls.flatMap(url => [...url.searchParams.get("filterByFormula")!.matchAll(/"(A-\d+)"/g)].map(term => term[1]))).toEqual(codes);
  for (const url of urls) {
    expect(url.href.length).toBeLessThanOrEqual(14_000);
    expect(url.searchParams.get("filterByFormula")).toContain(`{${map["Product ID"]}}`);
    expect(url.searchParams.getAll("fields[]")).toEqual(Object.values(map));
  }
});

it("discards a blocked Review when Save advances the revision and recovers a lost Review response", async () => {
  const { start, prepare, makePhotos, env, action, api } = await fixture();
  const batch = await start();
  await prepare(batch, makePhotos(2));
  await finishManualPreparation(env, batch);
  const saved = await action(batch, "save", { starts: [recapture(0, "A-7"), recapture(1, "A-8")] });
  const started = signal();
  const released = signal();
  const provider = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
    started.resolve();
    await released.wait;
    return Response.json({ records: [catalogRow("A-7"), catalogRow("A-8")] });
  }).mockResolvedValueOnce(Response.json({ records: [catalogRow("A-9")] }));
  const review = api(batch, { action: "review", revision: saved.revision });
  await started.wait;
  const changed = { action: "save", revision: saved.revision, starts: [recapture(0, "A-9")] };
  try {
    const status = (await Promise.all([api(batch, changed), api(batch, changed)])).map(response => response.status).sort();
    expect(status).toEqual([200, 409]);
  } finally {
    released.resolve();
  }
  expect(await (await review).json()).toEqual({ error: "batch_changed" });
  const edited = await (await api(batch)).json<ManualBatchView>();
  expect(edited).toMatchObject({ revision: saved.revision + 1, starts: changed.starts, groups: null });
  await api(batch, { action: "review", revision: edited.revision });
  const loaded = await (await api(batch)).json<ManualBatchView>();
  expect(loaded).toMatchObject({
    state: "reviewed", revision: edited.revision + 1, groups: [{ match: { code: "A-9" } }],
  });
  expect((await api(batch, { action: "review", revision: edited.revision })).status).toBe(409);
  expect(provider).toHaveBeenCalledTimes(2);
});

it.each(["record ID", "code", "name"] as const)("blocks a changed %s at preflight and before a repeated recapture", async change => {
  const { env, reviewed, makePhotos, api, action } = await fixture();
  const provider = mockAirtable(false);
  provider.addProduct("recOther", "A-8");
  const batch = await reviewed(makePhotos(3), [recapture(0, "A-7"), recapture(1, "A-8"), recapture(2, "A-7")]);
  const original = provider.products.get("recProduct")!;
  const beforeSequence = await env.DB.prepare("SELECT next_value FROM sequences WHERE name='product_id'").first("next_value");
  const alter = () => {
    if (change === "record ID") {
      provider.products.delete(original.id);
      provider.products.set("recReplacement", { ...original, id: "recReplacement" });
    } else {
      const fields = change === "code" ? { "Product ID": "A-99" } : { "Brand Name": "Changed" };
      provider.products.set(original.id, { ...original, fields: { ...original.fields, ...fields } });
    }
  };
  const restore = () => {
    provider.products.delete("recReplacement");
    provider.products.set(original.id, original);
  };
  await action(batch, "done");
  alter();
  await runManualApply(env, batch.import_run_id, 1, step);
  expect(provider.writes()).toBe(0);
  expect(await (await api(batch)).json()).toMatchObject({ state: "editing", error: "review_targets_changed" });

  restore();
  await action(batch, "review");
  await action(batch, "done");
  provider.lookupQueries.length = 0;
  const alteredBeforeLast = {
    async do<T>(name: string, callback: () => Promise<T>) {
      if (name === "apply-group-2") alter();
      return callback();
    },
  };
  await expect(runManualApply(env, batch.import_run_id, 2, alteredBeforeLast)).rejects.toThrow("manual_target_changed");
  expect(provider.productPatches).toEqual(["recProduct", "recOther"]);
  expect(provider.recaptures.size).toBe(2);
  expect(provider.lookupQueries.map(url => url.searchParams.get("maxRecords"))).toEqual([null, "2", "2", "2"]);
  const frozen = await (await api(batch)).json<ManualBatchView>();
  expect(frozen.state).toBe("retry");
  expect(frozen.groups?.[2]?.match?.recordId).toBe(original.id);

  restore();
  const attachments = original.fields["Product Images"] as Attachment[];
  attachments[0]!.url = "https://synthetic.airtableusercontent.com/rotated";
  await action(batch, "done");
  await runManualApply(env, batch.import_run_id, 3, step);
  expect(await (await api(batch)).json()).toMatchObject({ state: "done" });
  expect(provider.productPatches).toEqual(["recProduct", "recOther", "recProduct"]);
  expect(provider.recaptures.size).toBe(3);
  expect(await env.DB.prepare("SELECT next_value FROM sequences WHERE name='product_id'").first("next_value")).toBe(beforeSequence);
}, 10000);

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
