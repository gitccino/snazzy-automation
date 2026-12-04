import { deriveSourceAlbumId } from "../icloud/client";
import { OperationalError } from "../shared/errors";
import type { Env } from "../env";
import type { CaptureCutoff, ImportSource, RuntimeSettings } from "./schema";

type SourceEnv = Pick<Env, "ICLOUD_SHARED_ALBUM_TOKEN">;

function legacyInput(env: SourceEnv): string {
  if (!env.ICLOUD_SHARED_ALBUM_TOKEN)
    throw new OperationalError("icloud_source_unavailable", "ICLOUD_SHARED_ALBUM_TOKEN missing", false);
  return env.ICLOUD_SHARED_ALBUM_TOKEN;
}

export function legacyCaptureCutoff(instant: string | null): CaptureCutoff {
  return instant === null ? null : { instant, mode: "legacy-inclusive" };
}

export async function resolveICloudSource(env: SourceEnv, config: RuntimeSettings) {
  if (!config.activeICloudSourceId) {
    const input = legacyInput(env);
    return {
      sourceAlbumId: await deriveSourceAlbumId(input),
      input,
      cutoff: legacyCaptureCutoff(config.firstImportCutoffDate),
    };
  }

  const sourceAlbumId = config.activeICloudSourceId;
  const input = config.icloudAlbums?.find(album => album.sourceAlbumId === sourceAlbumId)?.url;
  const cutoffs = config.icloudImportCutoffs;
  if (!input || !cutoffs || !Object.hasOwn(cutoffs, sourceAlbumId))
    throw new OperationalError("icloud_source_unavailable", "The active iCloud album is missing its share link or cutoff settings", false);
  if (await deriveSourceAlbumId(input) !== sourceAlbumId)
    throw new OperationalError("source_album_identity_mismatch", "The active iCloud link does not match its saved album", false);
  return { sourceAlbumId, input, cutoff: cutoffs[sourceAlbumId]! };
}

export async function captureICloudImportSource(env: SourceEnv, config: RuntimeSettings): Promise<ImportSource> {
  const { sourceAlbumId, input, cutoff } = await resolveICloudSource(env, config);
  return { sourceAlbumId, cutoff, ...(config.activeICloudSourceId ? { link: input } : {}) };
}

export async function resolvePinnedICloudSource(env: SourceEnv, source: ImportSource): Promise<string> {
  const input = source.link ?? legacyInput(env);
  if (await deriveSourceAlbumId(input) !== source.sourceAlbumId)
    throw new OperationalError("source_album_identity_mismatch", "The original iCloud album is unavailable. Restore its share link before retrying.", false);
  return input;
}

export function originalImportSource(config: RuntimeSettings, sourceAlbumId: string, pinned?: ImportSource): ImportSource {
  if (pinned && pinned.sourceAlbumId !== sourceAlbumId)
    throw new OperationalError("source_album_identity_mismatch", "The saved import does not match its original iCloud album", false);
  return pinned ?? { sourceAlbumId, cutoff: legacyCaptureCutoff(config.firstImportCutoffDate) };
}
