import { beforeEach, expect, it, vi } from "vitest";
import { sampleView } from "../../apps/settings/test/sample";
import { compareAndSetSettings, initializeSettings, readSettings } from "../../src/db/settings-repository";
import { isCaptureEligible } from "../../src/import/capture-cutoff";
import { resolveAlbum } from "../../src/line/album-lookup";
import { deriveSourceAlbumId } from "../../src/icloud/client";
import { runICloudAlbumAction } from "../../src/settings/icloud-albums";
import { resolveICloudSource } from "../../src/settings/icloud-source";
import { toRuntimeSettings } from "../../src/settings/runtime";
import { saveSettingsSection } from "../../src/settings/service";
import { createTestEnv, testEnv } from "../helpers/env";

const now = "2026-11-26T07:00:00.000Z";
const oldCutoff = "2026-11-15T00:00:00Z";
const oldUrl = "https://www.icloud.com/sharedalbum/#old-album";
const newUrl = "https://www.icloud.com/sharedalbum/#new-album";
const dates = { startDate: "2026-11-10", endDate: "2026-11-25" };
const request = {
  expectedRevision: 1,
  outgoing: { name: "Old album", ...dates },
  incoming: { name: "New album", shareUrl: newUrl, startDate: null, endDate: null },
  captureAfterUtc: null,
};
const env = () => ({ ...testEnv(), ...createTestEnv({ ICLOUD_SHARED_ALBUM_TOKEN: oldUrl }),
  CONFIGURATION_MODE: "d1" as const, PUBLIC_BASE_URL: "https://snazzy.example" });
const empty = vi.fn(async () => 0);

beforeEach(async () => {
  empty.mockClear();
  const { DB } = env();
  await DB.prepare("DELETE FROM app_settings").run();
  await initializeSettings(DB, {
    ...sampleView().record.settings, ICLOUD_ALBUMS: [], FIRST_IMPORT_CUTOFF_DATE: oldCutoff,
  }, now);
});

it("inspects an empty link and atomically switches from legacy, preserving both album entries and cutoffs", async () => {
  const oldId = await deriveSourceAlbumId(oldUrl), newId = await deriveSourceAlbumId(newUrl);
  expect(await runICloudAlbumAction(env(), "inspect", { shareUrl: newUrl }, now, empty))
    .toMatchObject({ ok: true, value: { sourceAlbumId: newId, isEmpty: true, savedImport: null } });
  expect((await readSettings(env().DB))?.revision).toBe(1);
  expect(await runICloudAlbumAction(env(), "switch", request, now, empty)).toMatchObject({ ok: true, value: { revision: 2 } });
  expect((await readSettings(env().DB))?.settings).toMatchObject({
    ICLOUD_ACTIVE_SOURCE_ID: newId,
    ICLOUD_IMPORT_CUTOFFS: { [oldId]: { instant: oldCutoff, mode: "legacy-inclusive" }, [newId]: null },
    ICLOUD_ALBUMS: [
      { sourceAlbumId: oldId, name: "Old album", url: null, ...dates },
      { sourceAlbumId: newId, name: "New album", url: newUrl, startDate: null, endDate: null },
    ],
  });
});

it("requires dates and an explicit cutoff for a populated new source and keeps state on failure", async () => {
  const populated = async () => 25;
  const previous = await readSettings(env().DB);
  const full = { ...request, incoming: { ...request.incoming, ...dates } };
  for (const input of [request, full, { ...full, captureAfterUtc: now, expectedRevision: 2 },
    { ...full, captureAfterUtc: now, incoming: { ...full.incoming, endDate: "2026-11-01" } }]) {
    expect(await runICloudAlbumAction(env(), "switch", input, now, populated)).toMatchObject({ ok: false });
    expect(await readSettings(env().DB)).toEqual(previous);
  }
  expect(await runICloudAlbumAction(env(), "switch", { ...full, captureAfterUtc: now }, now, async () => {
    throw new Error("provider timeout");
  })).toMatchObject({ ok: false });
  expect(await readSettings(env().DB)).toEqual(previous);
  expect(await runICloudAlbumAction(env(), "switch", { ...full, captureAfterUtc: now }, now, populated)).toMatchObject({ ok: true });
  const newId = await deriveSourceAlbumId(newUrl);
  expect((await readSettings(env().DB))?.settings.ICLOUD_IMPORT_CUTOFFS?.[newId]).toEqual({ instant: now, mode: "exclusive" });
});

it("reuses the old cutoff when returning and protects the active link and cutoff from generic saves", async () => {
  const oldId = await deriveSourceAlbumId(oldUrl);
  await runICloudAlbumAction(env(), "switch", request, now, empty);
  const reverse = { expectedRevision: 2, outgoing: { name: "New album", startDate: null, endDate: null },
    incoming: { name: "Old again", shareUrl: oldUrl, ...dates }, captureAfterUtc: now };
  expect(await runICloudAlbumAction(env(), "switch", reverse, now, empty)).toMatchObject({ ok: true });
  const before = await readSettings(env().DB);
  expect(before?.settings.ICLOUD_IMPORT_CUTOFFS?.[oldId]).toEqual({ instant: oldCutoff, mode: "legacy-inclusive" });
  const validate = async () => ({ ok: true as const, value: undefined });
  for (const input of [
    { section: "connections", changes: { ICLOUD_ALBUMS: [] } },
    { section: "import", changes: { FIRST_IMPORT_CUTOFF_DATE: now } },
  ]) {
    expect(await saveSettingsSection(env().DB, { expectedRevision: 3, ...input }, now, validate)).toMatchObject({ ok: false });
  }
  expect(await readSettings(env().DB)).toEqual(before);
  expect(await runICloudAlbumAction(env(), "switch", { ...reverse, expectedRevision: 3, captureAfterUtc: null }, now, empty)).toMatchObject({ ok: true });
  expect((await readSettings(env().DB))?.settings.ICLOUD_IMPORT_CUTOFFS).toEqual(before?.settings.ICLOUD_IMPORT_CUTOFFS);
});

it("rehearses the operator cutover with one historical row, a strict boundary, and revision protection", async () => {
  const { DB } = env();
  const original = (await readSettings(DB))!;
  const mockId = await deriveSourceAlbumId(oldUrl);
  const activeId = await deriveSourceAlbumId(newUrl);
  const historical = { sourceAlbumId: "historical-57", name: "Shared Album 57", url: null, ...dates };
  const before = (await compareAndSetSettings(DB, original.revision, { ...original.settings, ICLOUD_ALBUMS: [
    historical, { sourceAlbumId: mockId, name: "Mock II", url: oldUrl, startDate: null, endDate: null },
  ] }, now))!;
  const canonical = { ...historical, sourceAlbumId: activeId, sourceAliases: [historical.sourceAlbumId], url: newUrl };
  const candidate = { ...before.settings, ICLOUD_ALBUMS: [canonical], ICLOUD_ACTIVE_SOURCE_ID: activeId,
    ICLOUD_IMPORT_CUTOFFS: { [activeId]: { instant: now, mode: "exclusive" as const } } };
  await expect(compareAndSetSettings(DB, original.revision, candidate, now)).resolves.toBeNull();
  expect(await readSettings(DB)).toEqual(before);
  const saved = (await compareAndSetSettings(DB, before.revision, candidate, now))!;
  expect(await readSettings(DB)).toEqual(saved);
  const source = await resolveICloudSource(env(), toRuntimeSettings(saved.settings, env().PUBLIC_BASE_URL));
  expect(source).toMatchObject({ sourceAlbumId: activeId, input: newUrl, cutoff: { instant: now, mode: "exclusive" } });
  expect(isCaptureEligible("2026-11-26T14:00:00+07:00", source.cutoff)).toBe(false);
  expect(isCaptureEligible("2026-11-26T07:00:00.001Z", source.cutoff)).toBe(true);
  expect(resolveAlbum(saved.settings.ICLOUD_ALBUMS, ["historical-57"], null)).toMatchObject({ basis: "source", albums: [canonical] });
  expect(resolveAlbum(saved.settings.ICLOUD_ALBUMS, null, dates.startDate)).toMatchObject({ basis: "date", albums: [canonical] });
  expect(resolveAlbum(saved.settings.ICLOUD_ALBUMS, [mockId], null)).toEqual({ status: "unknown" });
});
