import { describe, expect, it } from "vitest";
import { testEnv } from "../helpers/env";
import { createImportRepository } from "../../src/db/import-repository";
import { fixedClock, sequentialIdGenerator } from "../helpers/fakes";

function repo() {
  return createImportRepository(testEnv().DB, sequentialIdGenerator("row"), fixedClock("2026-09-01T09:00:00.000Z"));
}

describe("import-repository", () => {
  it("commits a LINE result with finalization, rejects conflicts, and replays safely", async () => {
    const db = testEnv().DB;
    const r = repo();
    const id = crypto.randomUUID(), sourceAlbumId = crypto.randomUUID(), groupId = crypto.randomUUID();
    await r.createImportRun({ id, sourceAlbumId, trigger: "line" });
    await db.prepare("UPDATE import_runs SET settings_context_json=? WHERE id=?").bind(JSON.stringify({ replyGroupId: groupId }), id).run();
    const result = { schemaVersion: 1 as const, kind: "import" as const, runId: id, generation: 1, notificationCycle: 1, outcome: "success" as const, messages: [{ type: "text" as const, text: "done" }] };
    const input = { id, sourceAlbumId, status: "completed" as const, orphanPhotoCount: 0, checkpointPosition: 42, lineResult: { groupId, result } };
    await r.finalizeImportRun(input);
    await r.finalizeImportRun(input);
    const rows = await db.prepare("SELECT * FROM line_result_outbox WHERE result_key=?").bind(JSON.stringify(["import", id, 1, 1, "terminal"])).all();
    expect(rows.results).toHaveLength(1);
    await expect(r.finalizeImportRun({ ...input, lineResult: { groupId, result: { ...result, messages: [{ type: "text", text: "different" }] } } })).rejects.toThrow();
    expect(await r.getCheckpoint(sourceAlbumId)).toBe(42);
  });

  it("rolls back finalization if the LINE outbox conflicts", async () => {
    const db = testEnv().DB, r = repo();
    const id = crypto.randomUUID(), sourceAlbumId = crypto.randomUUID(), groupId = crypto.randomUUID();
    await r.createImportRun({ id, sourceAlbumId, trigger: "line" });
    await db.prepare("UPDATE import_runs SET settings_context_json=? WHERE id=?").bind(JSON.stringify({ replyGroupId: groupId }), id).run();
    await db.prepare("INSERT INTO line_result_outbox(result_key,group_id,result_json,created_at) VALUES(?,?,?,?)").bind(JSON.stringify(["import", id, 1, 1, "terminal"]), groupId, "{}", "now").run();
    await expect(r.finalizeImportRun({ id, sourceAlbumId, status: "completed", orphanPhotoCount: 0, checkpointPosition: 42, lineResult: { groupId, result: { schemaVersion: 1, kind: "import", runId: id, generation: 1, notificationCycle: 1, outcome: "success", messages: [{ type: "text", text: "done" }] } } })).rejects.toThrow();
    expect(await r.hasRunningImportRun(sourceAlbumId)).toBe(true);
    expect(await r.getCheckpoint(sourceAlbumId)).toBeNull();
  });

  it("rejects a LINE result for a different captured group without finalizing", async () => {
    const db = testEnv().DB, r = repo();
    const id = crypto.randomUUID(), sourceAlbumId = crypto.randomUUID();
    await r.createImportRun({ id, sourceAlbumId, trigger: "line" });
    await db.prepare("UPDATE import_runs SET settings_context_json=? WHERE id=?").bind(JSON.stringify({ replyGroupId: "owner" }), id).run();
    await expect(r.finalizeImportRun({ id, sourceAlbumId, status: "completed", orphanPhotoCount: 0, checkpointPosition: 1, lineResult: { groupId: "other", result: { schemaVersion: 1, kind: "import", runId: id, generation: 1, notificationCycle: 1, outcome: "success", messages: [{ type: "text", text: "done" }] } } })).rejects.toThrow();
    expect(await r.hasRunningImportRun(sourceAlbumId)).toBe(true);
    expect(await r.getCheckpoint(sourceAlbumId)).toBeNull();
    expect((await db.prepare("SELECT 1 FROM line_result_outbox WHERE result_key=?").bind(JSON.stringify(["import", id, 1, 1, "terminal"])).all()).results).toHaveLength(0);
  });

  it("creates a running import run and reports it as running", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: albumId, trigger: "cron" });
    expect(await r.hasRunningImportRun(albumId)).toBe(true);
    await r.finalizeImportRun({
      id: runId,
      sourceAlbumId: albumId,
      status: "completed",
      orphanPhotoCount: 0,
      checkpointPosition: 42,
    });
    expect(await r.hasRunningImportRun(albumId)).toBe(false);
    expect(await r.getCheckpoint(albumId)).toBe(42);
  });

  it("marks a running import run as start_failed", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: albumId, trigger: "cron" });

    await r.markImportRunStartFailed(runId);

    expect(await r.hasRunningImportRun(albumId)).toBe(false);
  });

  it("atomically records a LINE scan failure and its notice, fencing conflicts and replay", async () => {
    const db = testEnv().DB, r = repo();
    const id = crypto.randomUUID(), sourceAlbumId = crypto.randomUUID(), groupId = crypto.randomUUID();
    await r.createImportRun({ id, sourceAlbumId, trigger: "line" });
    await db.prepare("UPDATE import_runs SET settings_context_json=? WHERE id=?").bind(JSON.stringify({ replyGroupId: groupId }), id).run();
    const result = { schemaVersion: 1 as const, kind: "import" as const, runId: id, generation: 1, notificationCycle: 1, outcome: "failed" as const, messages: [{ type: "text" as const, text: "check run" }] };
    const input = { id, sourceAlbumId, failureReason: "source_unavailable", lineResult: { groupId, result } };
    await expect(r.failImportRun({ ...input, lineResult: { groupId: "other", result } })).rejects.toThrow();
    expect(await r.hasRunningImportRun(sourceAlbumId)).toBe(true);
    await r.failImportRun(input);
    await r.failImportRun(input);
    const rows = await db.prepare("SELECT group_id,result_json FROM line_result_outbox WHERE result_key=?").bind(JSON.stringify(["import", id, 1, 1, "terminal"])).all();
    expect(rows.results).toEqual([{ group_id: groupId, result_json: JSON.stringify(result) }]);
    await expect(r.failImportRun({ ...input, lineResult: { groupId, result: { ...result, messages: [{ type: "text", text: "different" }] } } })).rejects.toThrow();
    expect(await r.getCheckpoint(sourceAlbumId)).toBeNull();
  });

  it("rolls back a scan failure when its notice conflicts", async () => {
    const db = testEnv().DB, r = repo();
    const id = crypto.randomUUID(), sourceAlbumId = crypto.randomUUID(), groupId = crypto.randomUUID();
    await r.createImportRun({ id, sourceAlbumId, trigger: "line" });
    await db.prepare("UPDATE import_runs SET settings_context_json=? WHERE id=?").bind(JSON.stringify({ replyGroupId: groupId }), id).run();
    await db.prepare("INSERT INTO line_result_outbox(result_key,group_id,result_json,created_at) VALUES(?,?,?,?)").bind(JSON.stringify(["import", id, 1, 1, "terminal"]), groupId, "{}", "now").run();
    await expect(r.failImportRun({ id, sourceAlbumId, failureReason: "source_unavailable", lineResult: { groupId, result: { schemaVersion: 1, kind: "import", runId: id, generation: 1, notificationCycle: 1, outcome: "failed", messages: [{ type: "text", text: "check run" }] } } })).rejects.toThrow();
    expect(await r.hasRunningImportRun(sourceAlbumId)).toBe(true);
  });

  it("terminalizes a failed workflow run without advancing its checkpoint", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({
      id: runId,
      sourceAlbumId: albumId,
      trigger: "cron",
    });

    await r.failImportRun({
      id: runId,
      sourceAlbumId: albumId,
      failureReason: "icloud_invalid_webstream_response",
    });

    expect(await r.hasRunningImportRun(albumId)).toBe(false);
    expect(await r.getCheckpoint(albumId)).toBeNull();
    expect(
      await testEnv()
        .DB.prepare(
          `SELECT status, failure_reason, checkpoint_position
           FROM import_runs WHERE id = ?`,
        )
        .bind(runId)
        .first(),
    ).toEqual({
      status: "completed_with_failures",
      failure_reason: "icloud_invalid_webstream_response",
      checkpoint_position: null,
    });
  });

  it("does not let a stale workflow failure overwrite a completed run", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({
      id: runId,
      sourceAlbumId: albumId,
      trigger: "cron",
    });
    await r.finalizeImportRun({
      id: runId,
      sourceAlbumId: albumId,
      status: "completed",
      orphanPhotoCount: 0,
      checkpointPosition: 42,
    });

    await expect(
      r.failImportRun({
        id: runId,
        sourceAlbumId: albumId,
        failureReason: "icloud_invalid_webstream_response",
      }),
    ).rejects.toThrow(/cannot fail import run/);

    expect(await r.getCheckpoint(albumId)).toBe(42);
    expect(
      await testEnv()
        .DB.prepare(
          `SELECT status, failure_reason, checkpoint_position
           FROM import_runs WHERE id = ?`,
        )
        .bind(runId)
        .first(),
    ).toEqual({
      status: "completed",
      failure_reason: null,
      checkpoint_position: 42,
    });
  });

  it("refuses finalization and checkpoint advancement while a group is non-terminal", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: albumId, trigger: "cron" });
    await r.upsertPendingGroup({
      id: crypto.randomUUID(), importRunId: runId, ordinal: 0, groupHash: `hash-${crypto.randomUUID()}`,
      firstPhotoId: "apple-1", lastPhotoId: "apple-2",
    });

    await expect(r.finalizeImportRun({
      id: runId, sourceAlbumId: albumId, status: "completed", orphanPhotoCount: 0, checkpointPosition: 42,
    })).rejects.toThrow(/cannot finalize import run/);
    expect(await r.hasRunningImportRun(albumId)).toBe(true);
    expect(await r.getCheckpoint(albumId)).toBeNull();
  });

  it("refuses stale, mismatched, and already-finished finalization without moving a checkpoint", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: albumId, trigger: "cron" });

    await expect(r.finalizeImportRun({
      id: runId, sourceAlbumId: `${albumId}-wrong`, status: "completed", orphanPhotoCount: 0, checkpointPosition: 42,
    })).rejects.toThrow(/cannot finalize import run/);
    expect(await r.getCheckpoint(`${albumId}-wrong`)).toBeNull();
    await expect(r.finalizeImportRun({
      id: crypto.randomUUID(), sourceAlbumId: albumId, status: "completed", orphanPhotoCount: 0, checkpointPosition: 42,
    })).rejects.toThrow(/cannot finalize import run/);
    expect(await r.getCheckpoint(albumId)).toBeNull();

    await r.finalizeImportRun({
      id: runId, sourceAlbumId: albumId, status: "completed", orphanPhotoCount: 0, checkpointPosition: 42,
    });
    await expect(r.finalizeImportRun({
      id: runId, sourceAlbumId: albumId, status: "completed", orphanPhotoCount: 0, checkpointPosition: 99,
    })).rejects.toThrow(/cannot finalize import run/);
    expect(await r.getCheckpoint(albumId)).toBe(42);
  });

  it("accepts an identical terminal finalization retry after the first batch committed", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    const finalization = {
      id: runId,
      sourceAlbumId: albumId,
      status: "completed_with_failures" as const,
      orphanPhotoCount: 2,
      checkpointPosition: 42,
    };
    await r.createImportRun({
      id: runId,
      sourceAlbumId: albumId,
      trigger: "cron",
    });

    await r.finalizeImportRun(finalization);
    await expect(r.finalizeImportRun(finalization)).resolves.toBeUndefined();

    expect(await r.getCheckpoint(albumId)).toBe(42);
  });

  it("rejects a conflicting terminal finalization retry without moving the checkpoint", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({
      id: runId,
      sourceAlbumId: albumId,
      trigger: "cron",
    });
    await r.finalizeImportRun({
      id: runId,
      sourceAlbumId: albumId,
      status: "completed",
      orphanPhotoCount: 0,
      checkpointPosition: 42,
    });

    await expect(
      r.finalizeImportRun({
        id: runId,
        sourceAlbumId: albumId,
        status: "completed_with_failures",
        orphanPhotoCount: 1,
        checkpointPosition: 99,
      }),
    ).rejects.toThrow(/cannot finalize import run/);

    expect(await r.getCheckpoint(albumId)).toBe(42);
  });

  it("keeps checkpoints monotonic across completed runs", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const firstRunId = crypto.randomUUID();
    await r.createImportRun({ id: firstRunId, sourceAlbumId: albumId, trigger: "cron" });
    await r.finalizeImportRun({
      id: firstRunId, sourceAlbumId: albumId, status: "completed", orphanPhotoCount: 0, checkpointPosition: 42,
    });
    const secondRunId = crypto.randomUUID();
    await r.createImportRun({ id: secondRunId, sourceAlbumId: albumId, trigger: "line" });
    await r.finalizeImportRun({
      id: secondRunId, sourceAlbumId: albumId, status: "completed", orphanPhotoCount: 0, checkpointPosition: 7,
    });

    expect(await r.getCheckpoint(albumId)).toBe(42);
  });

  it("rejects a second running import for the same album at the database boundary", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    await r.createImportRun({ id: crypto.randomUUID(), sourceAlbumId: albumId, trigger: "cron" });

    await expect(
      r.createImportRun({ id: crypto.randomUUID(), sourceAlbumId: albumId, trigger: "line" }),
    ).rejects.toThrow();
  });

  it("records a photo asset and finds it by apple photo id and by content hash", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: albumId, trigger: "cron" });
    await r.recordPhotoAsset({
      id: crypto.randomUUID(), sourceAlbumId: albumId, applePhotoId: "apple-1",
      contentHash: "hash-1", r2Key: "assets/hash-1.jpg", position: 1, isMarker: false, markerKind: "none", importRunId: runId,
    });

    const byApple = await r.findAssetByApplePhotoId(albumId, "apple-1");
    expect(byApple?.r2Key).toBe("assets/hash-1.jpg");
    const byHash = await r.findAssetByContentHash("hash-1");
    expect(byHash?.applePhotoId).toBe("apple-1");
  });

  it("upsertPendingGroup is idempotent by group hash and preserves existing state", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: albumId, trigger: "cron" });
    const groupHash = `hash-${crypto.randomUUID()}`;

    const first = await r.upsertPendingGroup({ id: crypto.randomUUID(), importRunId: runId, ordinal: 0, groupHash, firstPhotoId: "apple-1", lastPhotoId: "apple-9" });
    expect(first.state).toBe("pending");

    await r.setGroupState(first.id, "succeeded", { productId: "A-501", airtableRecordId: "rec123" });
    await r.finalizeImportRun({
      id: runId,
      sourceAlbumId: albumId,
      status: "completed",
      orphanPhotoCount: 0,
      checkpointPosition: 9,
    });
    const secondRunId = crypto.randomUUID();
    await r.createImportRun({ id: secondRunId, sourceAlbumId: albumId, trigger: "line" });

    const second = await r.upsertPendingGroup({ id: crypto.randomUUID(), importRunId: secondRunId, ordinal: 0, groupHash, firstPhotoId: "apple-1", lastPhotoId: "apple-9" });
    expect(second.id).toBe(first.id);
    expect(second.state).toBe("succeeded");
    expect(second.productId).toBe("A-501");
  });

  it("claims an allocated Airtable create once and preserves its identity across runs", async () => {
    const r = repo();
    const album = `album-${crypto.randomUUID()}`;
    const run = crypto.randomUUID();
    await r.createImportRun({ id: run, sourceAlbumId: album, trigger: "cron" });
    const input = { id: crypto.randomUUID(), importRunId: run, ordinal: 0, groupHash: `hash-${crypto.randomUUID()}`, firstPhotoId: "a", lastPhotoId: "b" };
    const group = await r.upsertPendingGroup(input);
    const productId = `product-${crypto.randomUUID()}`;
    await r.setGroupState(group.id, "importing", { productId });
    const claim = { groupId: group.id, productId, baseId: "base", tableId: "table" };
    expect((await Promise.all([r.claimAirtableCreate(claim), r.claimAirtableCreate(claim)])).sort()).toEqual(["acquired", "existing"]);
    expect(await r.claimAirtableCreate({ ...claim, productId: "wrong" })).toBe("conflict");
    expect(await r.claimAirtableCreate({ ...claim, tableId: "other" })).toBe("conflict");
    expect(await r.claimAirtableCreate({ ...claim, baseId: "other" })).toBe("conflict");
    await expect(r.setGroupState(group.id, "failed", { productId: "wrong" })).rejects.toThrow();
    await r.setGroupState(group.id, "failed", { productId: null });
    await r.finalizeImportRun({ id: run, sourceAlbumId: album, status: "completed_with_failures", orphanPhotoCount: 0, checkpointPosition: 0 });
    const next = crypto.randomUUID();
    await r.createImportRun({ id: next, sourceAlbumId: album, trigger: "line" });
    expect(await r.upsertPendingGroup({ ...input, id: crypto.randomUUID(), importRunId: next })).toMatchObject({ id: group.id, state: "pending", productId });
    expect(await r.claimAirtableCreate(claim)).toBe("existing");
    expect(await r.claimAirtableCreate({ ...claim, productId: "wrong" })).toBe("conflict");
  });

  it("rejects claims without the group's allocated product ID", async () => {
    const r = repo();
    const run = crypto.randomUUID();
    await r.createImportRun({ id: run, sourceAlbumId: `album-${crypto.randomUUID()}`, trigger: "cron" });
    const group = await r.upsertPendingGroup({ id: crypto.randomUUID(), importRunId: run, ordinal: 0, groupHash: `hash-${crypto.randomUUID()}`, firstPhotoId: "a", lastPhotoId: "b" });
    expect(await r.claimAirtableCreate({ groupId: group.id, productId: "wrong", baseId: "base", tableId: "table" })).toBe("conflict");
  });

  it("setGroupState updates failureReason and attemptCount independently", async () => {
    const r = repo();
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: `album-${crypto.randomUUID()}`, trigger: "cron" });
    const group = await r.upsertPendingGroup({ id: crypto.randomUUID(), importRunId: runId, ordinal: 0, groupHash: `hash-${crypto.randomUUID()}`, firstPhotoId: "apple-1", lastPhotoId: "apple-2" });

    await r.setGroupState(group.id, "failed", { failureReason: "airtable_timeout", attemptCount: 1 });
    const failed = await r.findGroupByHash(group.groupHash);
    expect(failed).toMatchObject({ state: "failed", failureReason: "airtable_timeout", attemptCount: 1 });
  });

  it("preserves failureReason when setGroupState omits it", async () => {
    const r = repo();
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: `album-${crypto.randomUUID()}`, trigger: "cron" });
    const group = await r.upsertPendingGroup({ id: crypto.randomUUID(), importRunId: runId, ordinal: 0, groupHash: `hash-${crypto.randomUUID()}`, firstPhotoId: "apple-1", lastPhotoId: "apple-2" });
    await r.setGroupState(group.id, "failed", { failureReason: "airtable_timeout" });

    await r.setGroupState(group.id, "failed", { attemptCount: 2 });

    expect(await r.findGroupByHash(group.groupHash)).toMatchObject({ failureReason: "airtable_timeout", attemptCount: 2 });
  });

  it("clears failureReason only when setGroupState explicitly receives null", async () => {
    const r = repo();
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: `album-${crypto.randomUUID()}`, trigger: "cron" });
    const group = await r.upsertPendingGroup({ id: crypto.randomUUID(), importRunId: runId, ordinal: 0, groupHash: `hash-${crypto.randomUUID()}`, firstPhotoId: "apple-1", lastPhotoId: "apple-2" });
    await r.setGroupState(group.id, "failed", { failureReason: "airtable_timeout" });

    await r.setGroupState(group.id, "failed", { failureReason: null });

    expect(await r.findGroupByHash(group.groupHash)).toMatchObject({ failureReason: null });
  });

  it("resets an exhausted group only when a later import run sees the same group hash", async () => {
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const firstRunId = crypto.randomUUID();
    const secondRunId = crypto.randomUUID();
    const groupHash = `hash-${crypto.randomUUID()}`;
    await r.createImportRun({
      id: firstRunId,
      sourceAlbumId: albumId,
      trigger: "cron",
    });

    const first = await r.upsertPendingGroup({
      id: crypto.randomUUID(),
      importRunId: firstRunId,
      ordinal: 0,
      groupHash,
      firstPhotoId: "m1",
      lastPhotoId: "p9",
    });
    await r.setGroupState(first.id, "failed", {
      productId: "TASK13-A-501",
      airtableRecordId: "rec-partial",
      failureReason: "airtable_rate_limited",
      attemptCount: 6,
    });

    const sameRun = await r.upsertPendingGroup({
      id: crypto.randomUUID(),
      importRunId: firstRunId,
      ordinal: 0,
      groupHash,
      firstPhotoId: "m1",
      lastPhotoId: "p9",
    });
    expect(sameRun).toMatchObject({
      id: first.id,
      state: "failed",
      productId: "TASK13-A-501",
      airtableRecordId: "rec-partial",
      attemptCount: 6,
    });

    await r.finalizeImportRun({
      id: firstRunId,
      sourceAlbumId: albumId,
      status: "completed_with_failures",
      orphanPhotoCount: 0,
      checkpointPosition: 9,
    });
    await r.createImportRun({
      id: secondRunId,
      sourceAlbumId: albumId,
      trigger: "line",
    });

    const retried = await r.upsertPendingGroup({
      id: crypto.randomUUID(),
      importRunId: secondRunId,
      ordinal: 1,
      groupHash,
      firstPhotoId: "m1-new",
      lastPhotoId: "p9-new",
    });

    expect(retried).toMatchObject({
      id: first.id,
      importRunId: secondRunId,
      ordinal: 1,
      firstPhotoId: "m1-new",
      lastPhotoId: "p9-new",
      state: "pending",
      productId: null,
      airtableRecordId: null,
      attemptCount: 0,
      failureReason: null,
    });
  });
});

it("persists skipped metadata and only reuses real R2 objects by hash", async () => {
  const r = repo();
  const sourceAlbumId = `album-${crypto.randomUUID()}`;
  const importRunId = crypto.randomUUID();
  const hash = crypto.randomUUID();
  await r.createImportRun({ id: importRunId, sourceAlbumId, trigger: "line" });
  await r.recordPhotoAsset({ id: crypto.randomUUID(), sourceAlbumId,
    applePhotoId: "ignored", contentHash: hash, r2Key: null,
    markerKind: "none", position: 1, isMarker: false, importRunId });
  expect((await r.findAssetByApplePhotoId(sourceAlbumId, "ignored"))?.r2Key).toBeNull();
  expect(await r.findAssetByContentHash(hash)).toBeNull();
  await r.recordPhotoAsset({ id: crypto.randomUUID(), sourceAlbumId,
    applePhotoId: "stored", contentHash: hash, r2Key: `assets/${hash}.jpg`,
    markerKind: "none", position: 2, isMarker: false, importRunId });
  expect((await r.findAssetByContentHash(hash))?.applePhotoId).toBe("stored");
  await r.setAssetR2Key(sourceAlbumId, "ignored", `assets/${hash}.jpg`);
  expect((await r.findAssetByApplePhotoId(sourceAlbumId, "ignored"))?.r2Key).toBe(`assets/${hash}.jpg`);
  await expect(r.setAssetR2Key(sourceAlbumId, "missing", "assets/missing.jpg")).rejects.toThrow();
});

it.each([[1, "product_start"], [0, "none"]] as const)("reads old-worker rows with is_marker %s as %s", async (flag, kind) => {
  const r = repo();
  const sourceAlbumId = `album-${crypto.randomUUID()}`;
  const importRunId = crypto.randomUUID();
  await r.createImportRun({ id: importRunId, sourceAlbumId, trigger: "line" });
  await testEnv().DB.prepare(`INSERT INTO photo_assets (id, source_album_id, apple_photo_id, content_hash, r2_key, position, is_marker, import_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), sourceAlbumId, "legacy", crypto.randomUUID(), "assets/legacy.jpg", 1, flag, importRunId, "2026-10-08T00:00:00Z").run();
  expect((await r.findAssetByApplePhotoId(sourceAlbumId, "legacy"))?.markerKind).toBe(kind);
});

it('requires complete, valid, same-source history to skip reordered confirmed groups', async () => {
  const {computeGroupHash} = await import('../../src/import/grouping');
  const db = testEnv().DB, r = repo(), album = crypto.randomUUID(), run = crypto.randomUUID();
  await r.createImportRun({id:run,sourceAlbumId:album,trigger:'cron'});
  const groupHash = await computeGroupHash(album, ['marker','b','a'].map(applePhotoId => ({applePhotoId})));
  const group = await r.upsertPendingGroup({id:crypto.randomUUID(),importRunId:run,ordinal:0,groupHash,firstPhotoId:'marker',lastPhotoId:'a',photos:['marker','b','a'].map(applePhotoId => ({applePhotoId,r2Key:`key-${applePhotoId}`}))});
  await r.setGroupState(group.id,'succeeded',{productId:crypto.randomUUID(),airtableRecordId:'rec'});
  expect(await r.findConfirmedGroup(album,['marker','a','b'])).toMatchObject({id:group.id,groupHash});
  expect(await r.findConfirmedGroup('other-album',['marker','a','b'])).toBeNull();
  expect(await r.findConfirmedGroup(album,['marker','a','b','extra'])).toBeNull();
  expect(await r.findConfirmedGroup(album,['marker','a','a'])).toBeNull();
  await db.prepare('UPDATE product_group_image_members SET ordinal=5 WHERE group_id=? AND ordinal=2').bind(group.id).run();
  expect(await r.findConfirmedGroup(album,['marker','a','b'])).toBeNull();
  await db.prepare('UPDATE product_group_image_members SET ordinal=2,r2_key=NULL WHERE group_id=? AND ordinal=5').bind(group.id).run();
  expect(await r.findConfirmedGroup(album,['marker','a','b'])).toBeNull();
});

describe("findAssetsByApplePhotoIds", () => {
  function spyDb(db: D1Database) {
    const prepared: string[] = [];
    const wrapped = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (query: string) => {
            prepared.push(query);
            return target.prepare(query);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { db: wrapped, prepared };
  }

  it("short-circuits empty input with zero D1 prepare calls and executes one query for non-empty input", async () => {
    const rawDb = testEnv().DB;
    const seedRepo = createImportRepository(rawDb, sequentialIdGenerator("seed"), fixedClock("2026-09-01T09:00:00.000Z"));
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await seedRepo.createImportRun({ id: runId, sourceAlbumId: albumId, trigger: "cron" });
    await seedRepo.recordPhotoAsset({
      id: crypto.randomUUID(),
      sourceAlbumId: albumId,
      applePhotoId: "apple-1",
      contentHash: "hash-1",
      r2Key: "assets/hash-1.jpg",
      position: 1,
      isMarker: false,
      markerKind: "none",
      importRunId: runId,
    });

    const spied = spyDb(rawDb);
    const r = createImportRepository(spied.db, sequentialIdGenerator("row"), fixedClock("2026-09-01T09:00:00.000Z"));

    const empty = await r.findAssetsByApplePhotoIds(albumId, []);
    expect(empty).toBeInstanceOf(Map);
    expect(empty.size).toBe(0);
    expect(spied.prepared).toHaveLength(0);

    const populated = await r.findAssetsByApplePhotoIds(albumId, ["apple-1"]);
    expect(spied.prepared).toHaveLength(1);
    expect(populated.size).toBe(1);
    expect(populated.get("apple-1")).toMatchObject({
      sourceAlbumId: albumId,
      applePhotoId: "apple-1",
      contentHash: "hash-1",
      r2Key: "assets/hash-1.jpg",
    });
  });

  it("scopes lookups to the requested album, filters to requested ids, and deduplicates input ids", async () => {
    const r = repo();
    const albumA = `album-${crypto.randomUUID()}`;
    const albumB = `album-${crypto.randomUUID()}`;
    const runA = crypto.randomUUID();
    const runB = crypto.randomUUID();
    await r.createImportRun({ id: runA, sourceAlbumId: albumA, trigger: "cron" });
    await r.createImportRun({ id: runB, sourceAlbumId: albumB, trigger: "cron" });

    await r.recordPhotoAsset({
      id: crypto.randomUUID(),
      sourceAlbumId: albumA,
      applePhotoId: "p1",
      contentHash: "hash-a-1",
      r2Key: "assets/hash-a-1.jpg",
      position: 1,
      isMarker: true,
      markerKind: "product_start",
      importRunId: runA,
    });
    await r.recordPhotoAsset({
      id: crypto.randomUUID(),
      sourceAlbumId: albumA,
      applePhotoId: "p2",
      contentHash: "hash-a-2",
      r2Key: "assets/hash-a-2.jpg",
      position: 2,
      isMarker: false,
      markerKind: "none",
      importRunId: runA,
    });
    await r.recordPhotoAsset({
      id: crypto.randomUUID(),
      sourceAlbumId: albumA,
      applePhotoId: "p3-unrequested",
      contentHash: "hash-a-3",
      r2Key: "assets/hash-a-3.jpg",
      position: 3,
      isMarker: false,
      markerKind: "none",
      importRunId: runA,
    });
    await r.recordPhotoAsset({
      id: crypto.randomUUID(),
      sourceAlbumId: albumB,
      applePhotoId: "p1",
      contentHash: "hash-b-1",
      r2Key: "assets/hash-b-1.jpg",
      position: 1,
      isMarker: false,
      markerKind: "none",
      importRunId: runB,
    });
    await r.recordPhotoAsset({
      id: crypto.randomUUID(),
      sourceAlbumId: albumB,
      applePhotoId: "p-other-album",
      contentHash: "hash-b-2",
      r2Key: "assets/hash-b-2.jpg",
      position: 2,
      isMarker: false,
      markerKind: "none",
      importRunId: runB,
    });

    const found = await r.findAssetsByApplePhotoIds(albumA, ["p1", "p2", "p1", "missing", "p-other-album"]);
    expect([...found.keys()].sort()).toEqual(["p1", "p2"]);
    expect(found.get("p1")).toMatchObject({
      sourceAlbumId: albumA,
      contentHash: "hash-a-1",
      r2Key: "assets/hash-a-1.jpg",
      markerKind: "product_start",
      isMarker: true,
    });
    expect(found.get("p2")).toMatchObject({
      sourceAlbumId: albumA,
      contentHash: "hash-a-2",
      r2Key: "assets/hash-a-2.jpg",
      markerKind: "none",
      isMarker: false,
    });
    expect(found.has("p3-unrequested")).toBe(false);
    expect(found.has("p-other-album")).toBe(false);
    expect(found.has("missing")).toBe(false);
  });

  it("maps legacy rows with null marker_kind and rows with null r2_key", async () => {
    const db = testEnv().DB;
    const r = repo();
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await r.createImportRun({ id: runId, sourceAlbumId: albumId, trigger: "line" });

    await db.batch([
      db
        .prepare(
          `INSERT INTO photo_assets (id, source_album_id, apple_photo_id, content_hash, r2_key, position, is_marker, marker_kind, import_run_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .bind(crypto.randomUUID(), albumId, "legacy-marker", "hash-lm", "assets/lm.jpg", 1, 1, runId, "2026-10-08T00:00:00Z"),
      db
        .prepare(
          `INSERT INTO photo_assets (id, source_album_id, apple_photo_id, content_hash, r2_key, position, is_marker, marker_kind, import_run_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .bind(crypto.randomUUID(), albumId, "legacy-photo", "hash-lp", "assets/lp.jpg", 2, 0, runId, "2026-10-08T00:00:00Z"),
      db
        .prepare(
          `INSERT INTO photo_assets (id, source_album_id, apple_photo_id, content_hash, r2_key, position, is_marker, marker_kind, import_run_id, created_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .bind(crypto.randomUUID(), albumId, "skipped-photo", "hash-sp", 3, 0, "none", runId, "2026-10-08T00:00:00Z"),
      db
        .prepare(
          `INSERT INTO photo_assets (id, source_album_id, apple_photo_id, content_hash, r2_key, position, is_marker, marker_kind, import_run_id, created_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .bind(crypto.randomUUID(), albumId, "ignore-marker", "hash-im", 4, 0, "ignore_start", runId, "2026-10-08T00:00:00Z"),
    ]);

    const found = await r.findAssetsByApplePhotoIds(albumId, [
      "legacy-marker",
      "legacy-photo",
      "skipped-photo",
      "ignore-marker",
    ]);
    expect(found.size).toBe(4);
    expect(found.get("legacy-marker")).toMatchObject({
      markerKind: "product_start",
      isMarker: true,
      r2Key: "assets/lm.jpg",
    });
    expect(found.get("legacy-photo")).toMatchObject({
      markerKind: "none",
      isMarker: false,
      r2Key: "assets/lp.jpg",
    });
    expect(found.get("skipped-photo")).toMatchObject({
      markerKind: "none",
      isMarker: false,
      r2Key: null,
    });
    expect(found.get("ignore-marker")).toMatchObject({
      markerKind: "ignore_start",
      isMarker: false,
      r2Key: null,
    });
  });

  it("loads more than 100 apple photo ids in a single D1 query", async () => {
    const rawDb = testEnv().DB;
    const seedRepo = createImportRepository(rawDb, sequentialIdGenerator("seed"), fixedClock("2026-09-01T09:00:00.000Z"));
    const albumId = `album-${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    await seedRepo.createImportRun({ id: runId, sourceAlbumId: albumId, trigger: "cron" });

    const requestedIds = Array.from({ length: 120 }, (_, i) => `photo-${i + 1}`);
    const extraIds = Array.from({ length: 5 }, (_, i) => `extra-${i + 1}`);
    const allIds = [...requestedIds, ...extraIds];
    await rawDb.batch(
      allIds.map((applePhotoId, index) =>
        rawDb
          .prepare(
            `INSERT INTO photo_assets (id, source_album_id, apple_photo_id, content_hash, r2_key, position, is_marker, marker_kind, import_run_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            crypto.randomUUID(),
            albumId,
            applePhotoId,
            `hash-${applePhotoId}`,
            `assets/hash-${applePhotoId}.jpg`,
            index + 1,
            0,
            "none",
            runId,
            "2026-09-01T09:00:00.000Z",
          ),
      ),
    );

    const spied = spyDb(rawDb);
    const r = createImportRepository(spied.db, sequentialIdGenerator("row"), fixedClock("2026-09-01T09:00:00.000Z"));
    const found = await r.findAssetsByApplePhotoIds(albumId, requestedIds);

    expect(spied.prepared).toHaveLength(1);
    expect(found.size).toBe(120);
    for (const [index, id] of requestedIds.entries()) {
      expect(found.get(id)).toMatchObject({
        applePhotoId: id,
        contentHash: `hash-${id}`,
        r2Key: `assets/hash-${id}.jpg`,
        position: index + 1,
      });
    }
    for (const id of extraIds) {
      expect(found.has(id)).toBe(false);
    }
  });
});
