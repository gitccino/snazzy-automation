import { compareAndSetSettings, readSettings } from "../db/settings-repository";
import {
  parseSaveSectionRequest,
  parseStoredSettings,
  type SettingsRecord,
  type SettingsResult,
  type StoredSettings,
} from "./schema";

type ValidateChanges = (
  current: StoredSettings,
  candidate: StoredSettings,
  changedKeys: string[],
) => Promise<SettingsResult<void>>;
const airtableKeys = [
  "AIRTABLE_PRODUCT_FIELD_MAP",
  "AIRTABLE_MESSENGER_DELIVERIES_TABLE_ID",
  "AIRTABLE_BASE_ID",
  "AIRTABLE_PRODUCTS_TABLE_ID",
  "AIRTABLE_PUBLICATION_RUNS_TABLE_ID",
];

export async function saveSettingsSection(
  db: D1Database,
  input: unknown,
  now: string,
  validate: ValidateChanges,
): Promise<SettingsResult<SettingsRecord>> {
  let request;
  try {
    request = parseSaveSectionRequest(input);
  } catch {
    return { ok: false, code: "invalid_settings" };
  }
  try {
    const current = await readSettings(db);
    if (!current) return { ok: false, code: "settings_unavailable" };
    if (current.revision !== request.expectedRevision)
      return { ok: false, code: "revision_conflict" };
    const candidate = parseStoredSettings({
      ...current.settings,
      ...request.changes,
    });
    const changedKeys = Object.keys(request.changes).filter(
      (key) =>
        JSON.stringify(candidate[key as keyof StoredSettings]) !==
        JSON.stringify(current.settings[key as keyof StoredSettings]),
    );
    if (
      changedKeys.some((key) => airtableKeys.includes(key)) &&
      !request.acknowledgeAirtableChange
    )
      return { ok: false, code: "confirmation_required" };
    const activeId = current.settings.ICLOUD_ACTIVE_SOURCE_ID;
    if (activeId && changedKeys.includes("FIRST_IMPORT_CUTOFF_DATE"))
      return { ok: false, code: "invalid_settings" };
    if (changedKeys.includes("ICLOUD_ALBUMS")) {
      const previous = new Map(current.settings.ICLOUD_ALBUMS.map(album => [album.sourceAlbumId, album]));
      if (candidate.ICLOUD_ALBUMS.length !== previous.size || candidate.ICLOUD_ALBUMS.some(album => {
        const original = previous.get(album.sourceAlbumId);
        return !original || album.url !== original.url
          || JSON.stringify(album.sourceAliases ?? []) !== JSON.stringify(original.sourceAliases ?? []);
      })) return { ok: false, code: "invalid_settings" };
    }
    const result = await validate(current.settings, candidate, changedKeys);
    if (!result.ok) return result;
    const updated = await compareAndSetSettings(
      db,
      request.expectedRevision,
      candidate,
      now,
    );
    return updated
      ? { ok: true, value: updated }
      : { ok: false, code: "revision_conflict" };
  } catch {
    return { ok: false, code: "settings_unavailable" };
  }
}
