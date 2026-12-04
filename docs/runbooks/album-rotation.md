# iCloud Shared Album Rotation Runbook

## Supported album sources

For D1 installations, **Settings → iCloud Albums** uses the saved active album. Until the first Settings switch, the Worker uses `ICLOUD_SHARED_ALBUM_TOKEN`. The Settings link field and the Worker accept:

- A full legacy `https://www.icloud.com/sharedalbum/#...` URL.
- A full iOS 27 `https://photos.icloud.com/shared/album/...` URL. Supply the full URL, not just its sharing key, so the client can select the new protocol.

An existing Worker secret can also contain a legacy raw token.

For iOS 27, enable access for anyone with the link in the album's Sharing Options. Albums requiring Apple login or approval cannot be read by the unattended import. Snazzy resolves fresh temporary credentials on each snapshot, follows pagination, joins asset/master records, and downloads JPEG derivatives rather than HEIC originals.

The new client orders photos by capture time, oldest first, regardless of the Photos display sort. Shoot each marker before its product photos and keep device clocks consistent. Identical capture timestamps or missing photo metadata stop the snapshot before processing rather than inventing a marker order. Import only still photos; unsupported media also stops the snapshot.

Existing legacy album IDs remain unchanged, including when switching from a raw token to its full legacy URL. New-format IDs are namespaced hashes of the sharing key. Upgrading a legacy album or changing its link may create a different source identity; do not assume prior checkpoints or Product deduplication carry over. Finish the prior import and set the first-import cutoff before switching. Use `/setup` and a small marker/product batch to verify the new source before resuming staff uploads.

Apple limits a Shared Album to 5,000 items. Check the active album's item count in Photos and rotate before about 4,500. At 100–500 new photos/day, 5,000 items lasts roughly 10–50 days (a 4,500-item rotation point is about 9–45 days from empty); use the measured count and recent daily additions to schedule the change.

## Routine D1 rotation

1. Confirm the environment and account in Settings. Pause LINE commands and let queued and active uploads finish. Check the Workflow and LINE ingress queues and verify that the Worker health endpoint reports `ok: true` and `importRunning: false`. Keep the pause in effect until verification succeeds.
2. Share the destination album as described above. In **iCloud Albums**, select **Switch album**, paste the link, and verify it. Confirm the outgoing album's first and last photo-added dates using Apple Photos. A readable empty album can keep both dates blank.
3. Name the new album. If populated, enter its photo-added date range. For a populated album with no previous import state, review which earlier captures could qualify and set the Bangkok capture-time cutoff. When returning to an earlier source, Settings shows the cutoff and checkpoint it will reuse.
4. Confirm the pause and save. Check the active badge, outgoing mapping, and Import cutoff. Confirm authenticated `GET /setup` reports `icloud_phase_zero.ok: true`. A readable empty album is healthy. Resume commands after verification.
5. When a real import is approved, capture a fresh marker before its product photos, all after any applicable cutoff. Run one `/upload` and check the result in LINE and Airtable. Keep earlier albums shared if the team still uses their links.

The first release relies on the pause through readback. The Settings revision protects concurrent saves. Upload work that was already admitted retains its original source and cutoff.

## Shared Album 57 operator cutover

Wait for the client to provide the public share link and authorize the production cutover. Apply migration `0039_line_ingress_import_source.sql` before deploying the automation Worker. Deploy the backend and, if needed, historical aliases before any live switch. Use the client’s Cloudflare account and the existing `snazzy-automation-production` Worker and D1 database.

1. Verify the full album snapshot with the deployed iCloud reader. Obtain the actual first and last photo-added dates using Apple Photos. Derive the link's source ID using `deriveSourceAlbumId`. Check the saved Album 57 and Mock II mappings, direct lookup references from import history for both Album 57 IDs, existing checkpoints, and baseline production health. A mismatch or unreadable snapshot needs review before the cutover.
2. Pause commands and drain LINE ingress and import workflows. Confirm that no new imports can be initiated during the operator window. Save the current D1 settings and revision in restricted storage. Record the agreed UTC cutover instant once. Preserve it if the operator has to retry.
3. Build the full candidate settings from that backup. Replace the historical Album 57 row with one canonical row keyed by the derived ID and containing the verified URL and photo-added dates. If import history references the old key, preserve it in that row's `sourceAliases`. Check import state under both IDs before activating. Alias lookup does not merge checkpoints or deduplication history. Remove the approved Mock II mapping. Set `ICLOUD_ACTIVE_SOURCE_ID` to Album 57's canonical ID and set its `ICLOUD_IMPORT_CUTOFFS` entry to `{ instant: recordedUtcInstant, mode: "exclusive" }`. Preserve all other settings, data, and history.
4. Validate the full candidate with `parseStoredSettings` and the source with `resolveICloudSource`. Use an authenticated operator D1 write with the exact `compareAndSetSettings` update below. Bind the JSON, UTC write time, and expected revision as parameters through the D1 API. Keep the request and response out of logs. One returned row confirms the save. A zero-row result means a newer revision won and requires renewed review. The client switch action keeps the outgoing mapping, so use this operator path to remove Mock II in the same write.

   ```sql
   UPDATE app_settings
   SET settings_json = ?, revision = revision + 1, updated_at = ?
   WHERE id = 1 AND revision = ?
   RETURNING revision;
   ```

5. Read back the revision, effective source, exclusive cutoff, and mapping. Confirm one Album 57 date match and any required historical direct lookup. Recheck `/setup` before reopening commands. After separate approval for an import, create a new marker and product photos captured strictly after the recorded instant, then verify only the expected group imports.
6. If validation fails, keep commands paused and restore the prior settings with a revision-checked write. Verify the old source before resuming. Restore compatible settings before rolling back to automation code predating managed albums or aliases. Restoring settings cannot undo an import that already wrote inventory records.

## Legacy deployments

Legacy deployments rotate by updating `ICLOUD_SHARED_ALBUM_TOKEN` and `FIRST_IMPORT_CUTOFF_DATE` in `APP_CONFIG_JSON` while commands are paused and drained. Back up the existing configuration first. Verify the album via authenticated `/setup` before resuming commands. D1 deployments use the workflows above.

For legacy URLs, the source ID is the SHA-256 of the token. New-format URLs use the SHA-256 of `icloud27:` followed by the sharing key. A new sharing key can produce a new source ID for the same physical album. Confirm the album's identity and its import history before changing that link.

| Date | Old album name | New album name | First import result |
|---|---|---|---|

Record names and outcome only. Keep share links and tokens in restricted storage.
