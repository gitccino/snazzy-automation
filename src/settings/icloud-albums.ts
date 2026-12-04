import { ZodError } from "zod";
import { compareAndSetSettings, readSettings } from "../db/settings-repository";
import type { Env, Fetcher } from "../env";
import { createICloudClient, deriveSourceAlbumId } from "../icloud/client";
import type { Album } from "../line/album-lookup";
import { OperationalError } from "../shared/errors";
import { resolveICloudSource } from "./icloud-source";
import { toRuntimeSettings } from "./runtime";
import {
  iCloudAlbumRequests, parseStoredSettings, type CaptureCutoff, type ICloudAlbumAction,
  type ICloudAlbumInspection, type SettingsErrorCode, type SettingsRecord, type SettingsResult,
} from "./schema";

type ProbeAlbum = (input: string) => Promise<number>;
type AlbumMetadata = Pick<Album, "name" | "startDate" | "endDate">;

class AlbumActionError extends Error {
  constructor(readonly code: SettingsErrorCode, readonly field?: string, readonly detail?: string) {
    super(code);
  }
}

const invalid = (field?: string, detail?: string) => new AlbumActionError("invalid_settings", field, detail);
const requireDates = (album: AlbumMetadata, field: string) => {
  if (album.startDate === null) throw invalid(field, "Enter the first and last dates photos were added.");
};

export async function probeICloudAlbum(input: string, fetcher: Fetcher = fetch.bind(globalThis)): Promise<number> {
  const signal = AbortSignal.timeout(12_000);
  const boundedFetch: Fetcher = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request);
    const allowedHost = /^(?:p\d+-sharedstreams|(?:p\d+-)?ckdatabasews)\.icloud\.com(?:\.cn)?$/.test(url.hostname);
    if (!allowedHost || url.protocol !== "https:" || url.username || url.password || url.port)
      throw invalid("shareUrl", "iCloud returned an unsupported connection.");
    const response = await fetcher(request, { ...init, redirect: "manual", signal });
    if (response.status >= 300 && response.status < 400 && response.status !== 330)
      throw invalid("shareUrl", "iCloud returned an unexpected redirect.");
    return response;
  };
  return (await createICloudClient(input, boundedFetch).getSnapshot()).photos.length;
}

async function checkAlbum(input: string, probe: ProbeAlbum, field = "shareUrl"): Promise<number> {
  try {
    return await probe(input);
  } catch (error) {
    if (error instanceof AlbumActionError) throw error;
    if (error instanceof OperationalError && !error.retryable)
      throw new AlbumActionError("connection_validation_failed", field, "Check that the iCloud share link is usable by anyone with the link.");
    throw new AlbumActionError("provider_unavailable", field, "iCloud could not be reached. Try again before switching.");
  }
}

async function savedImportState(env: Env, record: SettingsRecord, sourceId: string,
  current: { sourceAlbumId: string; cutoff: CaptureCutoff } | null,
): Promise<ICloudAlbumInspection["savedImport"]> {
  const checkpoint = await env.DB.prepare("SELECT last_position FROM import_checkpoints WHERE source_album_id = ?")
    .bind(sourceId).first<number>("last_position");
  const cutoffs = record.settings.ICLOUD_IMPORT_CUTOFFS;
  if (cutoffs && Object.hasOwn(cutoffs, sourceId)) return { cutoff: cutoffs[sourceId]!, checkpoint };
  if (current?.sourceAlbumId === sourceId) return { cutoff: current.cutoff, checkpoint };
  const prior = await env.DB.prepare("SELECT 1 AS present FROM import_runs WHERE source_album_id = ? LIMIT 1")
    .bind(sourceId).first<number>("present");
  if (checkpoint !== null || prior)
    throw new AlbumActionError("album_history_unverified", "shareUrl", "This album has import history but no saved cutoff. Ask the operator to verify its previous import settings.");
  return null;
}

function upsertAlbum(albums: Album[], album: Album): Album[] {
  return albums.some(item => item.sourceAlbumId === album.sourceAlbumId)
    ? albums.map(item => item.sourceAlbumId === album.sourceAlbumId ? album : item)
    : [...albums, album];
}

function exclusive(instant: string | null): CaptureCutoff {
  return instant === null ? null : { instant, mode: "exclusive" };
}

export function runICloudAlbumAction(env: Env, action: "inspect", input: unknown, now: string,
  probe?: ProbeAlbum): Promise<SettingsResult<ICloudAlbumInspection>>;
export function runICloudAlbumAction(env: Env, action: Exclude<ICloudAlbumAction, "inspect">, input: unknown,
  now: string, probe?: ProbeAlbum): Promise<SettingsResult<SettingsRecord>>;
export async function runICloudAlbumAction(env: Env, action: ICloudAlbumAction, input: unknown, now: string,
  probe: ProbeAlbum = probeICloudAlbum,
): Promise<SettingsResult<SettingsRecord | ICloudAlbumInspection>> {
  try {
    if (env.CONFIGURATION_MODE !== "d1") return { ok: false, code: "settings_unavailable" };
    const record = await readSettings(env.DB);
    if (!record) return { ok: false, code: "settings_unavailable" };
    const settings = record.settings;
    const config = toRuntimeSettings(settings, env.PUBLIC_BASE_URL ?? "");

    if (action === "inspect") {
      const { shareUrl } = iCloudAlbumRequests.inspect.parse(input);
      const sourceAlbumId = await deriveSourceAlbumId(shareUrl);
      const current = await resolveICloudSource(env, config).catch(() => null);
      const isEmpty = (await checkAlbum(shareUrl, probe)) === 0;
      const savedImport = await savedImportState(env, record, sourceAlbumId, current);
      return { ok: true, value: {
        sourceAlbumId, isEmpty, savedImport,
        mapping: settings.ICLOUD_ALBUMS.find(album => album.sourceAlbumId === sourceAlbumId) ?? null,
      } };
    }

    let candidate = settings;
    if (action === "edit") {
      const { expectedRevision, sourceAlbumId, ...metadata } = iCloudAlbumRequests.edit.parse(input);
      if (expectedRevision !== record.revision) return { ok: false, code: "revision_conflict" };
      const original = settings.ICLOUD_ALBUMS.find(album => album.sourceAlbumId === sourceAlbumId);
      if (!original) throw invalid("sourceAlbumId", "This album is no longer in the mapping. Reload settings.");
      candidate = { ...settings, ICLOUD_ALBUMS: upsertAlbum(settings.ICLOUD_ALBUMS, { ...original, ...metadata }) };
    } else if (action === "cutoff") {
      const request = iCloudAlbumRequests.cutoff.parse(input);
      if (request.expectedRevision !== record.revision) return { ok: false, code: "revision_conflict" };
      const source = await resolveICloudSource(env, config);
      if (source.sourceAlbumId !== request.sourceAlbumId) return { ok: false, code: "revision_conflict" };
      if (!settings.ICLOUD_ACTIVE_SOURCE_ID) throw invalid();
      const cutoff = request.captureAfterUtc === (source.cutoff?.instant ?? null)
        ? source.cutoff : exclusive(request.captureAfterUtc);
      candidate = { ...settings, ICLOUD_IMPORT_CUTOFFS: {
        ...settings.ICLOUD_IMPORT_CUTOFFS, [source.sourceAlbumId]: cutoff,
      } };
    } else {
      const request = iCloudAlbumRequests.switch.parse(input);
      if (request.expectedRevision !== record.revision) return { ok: false, code: "revision_conflict" };
      const current = await resolveICloudSource(env, config);
      const { shareUrl, ...incoming } = request.incoming;
      const sourceAlbumId = await deriveSourceAlbumId(shareUrl);
      const oldMapping = settings.ICLOUD_ALBUMS.find(album => album.sourceAlbumId === current.sourceAlbumId);
      const newMapping = settings.ICLOUD_ALBUMS.find(album => album.sourceAlbumId === sourceAlbumId);
      if (sourceAlbumId === current.sourceAlbumId) {
        candidate = { ...settings, ICLOUD_ALBUMS: upsertAlbum(settings.ICLOUD_ALBUMS, {
          ...oldMapping, ...incoming, sourceAlbumId, url: oldMapping?.url ?? null,
        }) };
      } else {
        const sameName = settings.ICLOUD_ALBUMS.some(album => album.sourceAlbumId !== sourceAlbumId &&
          album.name.toLocaleLowerCase() === incoming.name.toLocaleLowerCase());
        if (!newMapping && sameName)
          throw invalid("incoming.name", "This name belongs to a different link in the mapping. Ask the operator if the link was replaced.");
        if (request.outgoing.startDate === null && await checkAlbum(current.input, probe, "outgoing.startDate") > 0)
          requireDates(request.outgoing, "outgoing.startDate");
        const populated = (await checkAlbum(shareUrl, probe)) > 0;
        if (populated) requireDates(incoming, "incoming.startDate");
        const saved = await savedImportState(env, record, sourceAlbumId, current);
        if (populated && !saved && request.captureAfterUtc === null)
          throw invalid("captureAfterUtc", "Review and enter a capture-time cutoff for this album.");
        const albums = upsertAlbum(settings.ICLOUD_ALBUMS, {
          ...oldMapping, ...request.outgoing, sourceAlbumId: current.sourceAlbumId, url: oldMapping?.url ?? null,
        });
        candidate = {
          ...settings,
          ICLOUD_ALBUMS: upsertAlbum(albums, { ...newMapping, ...incoming, sourceAlbumId, url: shareUrl }),
          ICLOUD_ACTIVE_SOURCE_ID: sourceAlbumId,
          ICLOUD_IMPORT_CUTOFFS: {
            ...settings.ICLOUD_IMPORT_CUTOFFS,
            [current.sourceAlbumId]: current.cutoff,
            [sourceAlbumId]: saved ? saved.cutoff : exclusive(request.captureAfterUtc),
          },
        };
      }
    }
    const validated = parseStoredSettings(candidate);
    const updated = await compareAndSetSettings(env.DB, record.revision, validated, now);
    return updated ? { ok: true, value: updated } : { ok: false, code: "revision_conflict" };
  } catch (error) {
    if (error instanceof AlbumActionError) return {
      ok: false, code: error.code,
      ...(error.field && error.detail ? { fieldErrors: { [error.field]: error.detail } } : {}),
    };
    if (error instanceof ZodError) return { ok: false, code: "invalid_settings", fieldErrors: { albums: "Check the album fields and date ranges. At most two ranges may overlap on the same day." } };
    if (error instanceof OperationalError) return { ok: false, code: "connection_validation_failed", fieldErrors: { shareUrl: "The current iCloud source could not be verified. Check its configuration before switching." } };
    return { ok: false, code: "settings_unavailable" };
  }
}
