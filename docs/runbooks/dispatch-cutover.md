# Move dispatch operations to D1

Review and rehearse the cutover in an isolated environment. The automation and staff Workers share one activation marker in `dispatch_meta`. While it is zero, LINE uses the existing messenger delivery store and the staff dispatch API reports unavailable. Switching it to one enables the board and routes LINE delivery operations to D1.

## Rehearse the import

1. Apply `0039_dispatch_deliveries.sql` to the target D1 database. Then deploy matching automation and staff builds to the rehearsal environment.
2. Export the Airtable delivery table as Web API record JSON. Gather all pages into a single `{"records":[...]}` object and remove the pagination offset only after receiving the final page. Preserve record IDs and all fields. The script rejects incomplete exports and duplicate identities.
3. Keep the export and SQL in a private temporary directory. The files include LINE reference tokens. When generating SQL, restrict file permissions with `umask 077`.
4. Build and apply the import twice. Repeating an identical import preserves the rows. Before activation, a fresh export can update changed fields when the delivery and source identities match. A different record with a conflicting identity fails the write or reconciliation.

   ```sh
   npx tsx scripts/dispatch-import.ts sql "$export_path" > "$import_path"
   npx wrangler d1 execute DB --local --file "$import_path"
   npx wrangler d1 execute DB --local --command 'SELECT * FROM dispatch_jobs ORDER BY id' --json > "$verification_path"
   npx tsx scripts/dispatch-import.ts verify "$export_path" "$verification_path"
   ```

5. Verify `missingOrChanged` and `extra` both equal zero. The verifier compares IDs, source references, schedules and completion fields. Pending jobs start in รอเตรียม and completed jobs start in ส่งแล้ว. Historical jobs have an empty original-message field. Resolve any mismatch while the marker is still zero.
6. Rehearse activating the marker and exercise the LINE commands, board updates, claims, and connection recovery. The existing settings Access audience may be used for an administrator-only pilot. Before onboarding dispatch-only staff into the Access application, set `SETTINGS_ADMIN_SUBJECTS` on the staff Worker to a comma-separated list of administrator Access JWT subject IDs. Verify an administrator retains settings access and a dispatch-only account cannot read, export, or modify settings. Claims are recorded with the authenticated staff identity. Confirm the notification recipient separately before enabling any live notifications. Original LINE text for a successful submission stays on its job. Each valid registration cleans up up to 100 unconsumed message captures older than seven days.

## Cut over during a maintenance window

1. Pause delivery submissions and legacy completion actions by running the automation Worker in maintenance mode. Pause direct Airtable edits and Airtable-side writers as well. Allow in-flight LINE workflows to drain. Check pending or uncertain messenger write intents against Airtable and resolve them before proceeding.
2. Export the final Airtable dataset after the pause. Apply the import and reconcile against that exact export in the intended environment. Production D1 commands must use the production environment and remote database when separately authorized.
3. With the old write paths still paused and reconciliation clean, run `UPDATE dispatch_meta SET active = 1 WHERE id = 1 AND active = 0;`. Check that the marker is one before restoring D1 configuration mode and LINE submissions. Request a fresh LINE overview before using actions from the new store.
4. Verify LINE and the board show the same messenger jobs. Check that a new website edit or LINE submission changes D1 and reaches the board. Keep the Airtable delivery table as a read-only migration archive.

If a problem occurs after D1 receives live writes, pause delivery operations and reconcile changes before another storage switch. A switch to Airtable requires transferring any D1-only creates or edits first.
