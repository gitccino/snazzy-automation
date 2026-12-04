import { expect, it } from 'vitest';
import { importWorkflowId } from '../../src/shared/ids';
import { testEnv } from '../helpers/env';
import { claimImportVerification, readImportVerificationEvidence } from '../../src/db/import-repository';

it('reads only owned running import evidence and distinguishes incomplete from empty scans', async () => {
  const db = testEnv().DB, id = crypto.randomUUID(), album = crypto.randomUUID();
  await db.prepare("INSERT INTO import_runs(id,source_album_id,trigger,status,started_at,settings_context_json,scan_evidence_json) VALUES(?,?,'line','running','now',?,?)").bind(id,album,JSON.stringify({replyGroupId:'owner'}), '"incomplete"').run();
  const read = (group = 'owner', workflow = importWorkflowId(id)) => readImportVerificationEvidence(db, id, workflow, group);
  expect(await read()).toMatchObject({scan: 'incomplete', groups: {pending: 0, importing: 0, succeeded: 0, failed: 0}});
  expect(await read('foreign')).toBeNull();
  expect(await read('owner', 'other')).toBeNull();
  await db.prepare("UPDATE import_runs SET scan_evidence_json=NULL WHERE id=?").bind(id).run();
  expect(await read()).toBeNull();
  await db.prepare("UPDATE import_runs SET scan_evidence_json='[]' WHERE id=?").bind(id).run();
  expect(await read()).toMatchObject({scan: 'complete'});
  await db.prepare("INSERT INTO product_groups(id,import_run_id,ordinal,group_hash,state,first_photo_id,last_photo_id,created_at,updated_at) VALUES(?,?,0,?,'failed','a','b','now','now')").bind(crypto.randomUUID(),id,crypto.randomUUID()).run();
  expect(await read()).toMatchObject({groups: {failed: 1}});
  await db.prepare("UPDATE import_runs SET status='start_failed' WHERE id=?").bind(id).run();
  expect(await read()).toBeNull();
});


it('reads the persisted claim identity and rejects foreign or stale owners', async () => {
  const db = testEnv().DB, runId = `import-${crypto.randomUUID()}`, albumId = crypto.randomUUID();
  const contextJson = JSON.stringify({replyGroupId:'owner'});
  await db.prepare("INSERT INTO import_runs(id,source_album_id,trigger,status,started_at,settings_context_json,scan_evidence_json) VALUES(?,?,'line','running','now',?,'[]')").bind(runId, albumId, contextJson).run();
  expect(await claimImportVerification(db, {runId, albumId, workflowId:importWorkflowId(runId), groupId:'owner', contextJson})).toBe(true);
  const claim = await db.prepare('SELECT import_run_id, origin_workflow_id, group_id FROM import_verification_claims WHERE import_run_id=?').bind(runId).first<{import_run_id:string; origin_workflow_id:string; group_id:string}>();
  expect(claim).not.toBeNull();
  const read = (workflowId = claim!.origin_workflow_id, groupId = claim!.group_id) => readImportVerificationEvidence(db, claim!.import_run_id, workflowId, groupId);
  expect(await read()).toMatchObject({sourceAlbumId:albumId, scan:'complete'});
  expect(await read(runId)).toBeNull();
  expect(await read(importWorkflowId(crypto.randomUUID()))).toBeNull();
  expect(await read(undefined, 'foreign')).toBeNull();
  await db.prepare("UPDATE import_runs SET status='start_failed' WHERE id=?").bind(runId).run();
  expect(await read()).toBeNull();
});

it('admits only candidates with the original ordered membership and target', async () => {
  const { readImportVerificationCandidates } = await import('../../src/db/import-repository');
  const { computeGroupHash } = await import('../../src/import/grouping');
  const db = testEnv().DB, runId = crypto.randomUUID(), album = crypto.randomUUID(), group = crypto.randomUUID();
  const context = JSON.stringify({replyGroupId:'owner', settings:{config:{airtableBaseId:'base', airtableProductsTableId:'table'}}});
  await db.prepare("INSERT INTO import_runs(id,source_album_id,trigger,status,started_at,settings_context_json) VALUES(?,?,'line','running','now',?)").bind(runId,album,context).run();
  await claimImportVerification(db, {runId, albumId:album, workflowId:importWorkflowId(runId), groupId:'owner', contextJson:context});
  const verifier = `import-verification-${runId}`;
  const hash = await computeGroupHash(album, [{applePhotoId:'a'}, {applePhotoId:'b'}]);
  await db.prepare("INSERT INTO product_groups(id,import_run_id,ordinal,group_hash,state,product_id,airtable_record_id,first_photo_id,last_photo_id,created_at,updated_at) VALUES(?,?,0,?,'importing','A1','rec','a','b','now','now')").bind(group,runId,hash).run();
  await db.prepare("INSERT INTO airtable_create_claims VALUES(?,'A1','base','table')").bind(group).run();
  await db.prepare("INSERT INTO product_group_image_members VALUES(?,0,'a','key-a'),(?,1,'b','key-b')").bind(group,group).run();
  expect(await readImportVerificationCandidates(db,runId,verifier)).toHaveLength(1);
  expect(await readImportVerificationCandidates(db,runId,'foreign')).toHaveLength(0);
  await db.prepare("DELETE FROM product_group_image_members WHERE group_id=?").bind(group).run();
  await db.prepare("INSERT INTO product_group_image_members VALUES(?,0,'b','key-b'),(?,1,'a','key-a')").bind(group,group).run();
  expect(await readImportVerificationCandidates(db,runId,verifier)).toHaveLength(0);
});

it('writes grouping evidence once only for the running run and its exact saved scan', async () => {
  const { createImportRepository } = await import('../../src/db/import-repository');
  const db = testEnv().DB, id = crypto.randomUUID();
  const scan = [{applePhotoId:'a', position:0, captureAt:null, mediaType:'image/jpeg' as const}];
  await db.prepare("INSERT INTO import_runs(id,source_album_id,trigger,status,started_at,scan_evidence_json) VALUES(?,'album','line','running','now',?)").bind(id,JSON.stringify(scan)).run();
  const repo = createImportRepository(db, {next:()=>''}, {now:()=>new Date()});
  const facts = {version:1 as const, savedCheckpoint:null, firstImportCutoffDate:null, ignoredGroupCount:1, orphanRange:null, checkpointPosition:0};
  await expect(repo.recordGroupingEvidence(id, [], facts)).rejects.toThrow();
  await repo.recordGroupingEvidence(id, scan, facts);
  await repo.recordGroupingEvidence(id, scan, {...facts, ignoredGroupCount:0});
  const row = await db.prepare('SELECT grouping_evidence_json FROM import_runs WHERE id=?').bind(id).first<{grouping_evidence_json:string}>();
  expect(JSON.parse(row!.grouping_evidence_json)).toEqual(facts);
  await db.prepare("UPDATE import_runs SET status='completed' WHERE id=?").bind(id).run();
  expect(await repo.recordGroupingEvidence(id, scan, facts)).toEqual(facts);
});

 it('replays legacy evidence without inventing inputs', async () => {
  const { createImportRepository } = await import('../../src/db/import-repository');
  const db = testEnv().DB, id = crypto.randomUUID(), scan = [{applePhotoId:'a', position:0, captureAt:null, mediaType:'image/jpeg' as const}];
  const legacy = {ignoredGroupCount:1, orphanRange:null, checkpointPosition:0};
  await db.prepare("INSERT INTO import_runs(id,source_album_id,trigger,status,started_at,scan_evidence_json,grouping_evidence_json) VALUES(?,'album','line','running','now',?,?)").bind(id,JSON.stringify(scan),JSON.stringify(legacy)).run();
  const repo = createImportRepository(db, {next:()=>''}, {now:()=>new Date()});
  expect(await repo.recordGroupingEvidence(id, scan, {...legacy, version:1, savedCheckpoint:4, firstImportCutoffDate:'2026-01-01'})).toEqual(legacy);
});

it('reconstructs no-group evidence from the original scan and album assets, rejecting legacy and inconsistent facts', async () => {
  const repo = await import('../../src/db/import-repository');
  const db = testEnv().DB, id = crypto.randomUUID(), album = crypto.randomUUID();
  const context = JSON.stringify({replyGroupId:'owner'});
  const scan = [{applePhotoId:'a',position:0,captureAt:null,mediaType:'image/jpeg'}, {applePhotoId:'b',position:1,captureAt:null,mediaType:'image/jpeg'}];
  const facts = {version:1,savedCheckpoint:null,firstImportCutoffDate:null,ignoredGroupCount:1,orphanRange:null,checkpointPosition:1};
  await db.prepare("INSERT INTO import_runs(id,source_album_id,trigger,status,started_at,settings_context_json,scan_evidence_json,grouping_evidence_json) VALUES(?,?,'line','running','now',?,?,?)").bind(id,album,context,JSON.stringify(scan),JSON.stringify(facts)).run();
  await repo.claimImportVerification(db,{runId:id,albumId:album,workflowId:importWorkflowId(id),groupId:'owner',contextJson:context});
  const read = () => repo.readImportVerificationGroupingCandidate(db,id,`import-verification-${id}`);
  expect(await read()).toBeNull();
  await db.prepare("INSERT INTO photo_assets(id,source_album_id,apple_photo_id,content_hash,position,is_marker,marker_kind,import_run_id,created_at) VALUES(?,?,?,'hash',?,0,?,?,'now')").bind(crypto.randomUUID(),album,'a',0,'ignore_start',id).run();
  await db.prepare("INSERT INTO import_runs(id,source_album_id,trigger,status,started_at) VALUES('earlier',?,'admin','completed','now')").bind(album).run();
  await db.prepare("INSERT INTO photo_assets(id,source_album_id,apple_photo_id,content_hash,position,is_marker,marker_kind,import_run_id,created_at) VALUES(?,?,?,'hash2',?,0,?,'earlier','now')").bind(crypto.randomUUID(),album,'b',1,'none').run();
  expect(await read()).toMatchObject({ignoredGroupCount:1,orphanRange:null,checkpointPosition:1});
  expect(await repo.readImportVerificationGroupingCandidate(db,id,'stale')).toBeNull();
  await db.prepare("UPDATE photo_assets SET is_marker=1 WHERE source_album_id=? AND apple_photo_id='b'").bind(album).run();
  expect(await read()).toBeNull();
  await db.prepare("UPDATE photo_assets SET is_marker=0 WHERE source_album_id=? AND apple_photo_id='b'").bind(album).run();
  await db.prepare('UPDATE import_runs SET grouping_evidence_json=? WHERE id=?').bind(JSON.stringify({...facts,ignoredGroupCount:0}),id).run();
  expect(await read()).toBeNull();
  await db.prepare('UPDATE import_runs SET grouping_evidence_json=? WHERE id=?').bind(JSON.stringify({ignoredGroupCount:1,orphanRange:null,checkpointPosition:1}),id).run();
  expect(await read()).toBeNull();
});

it("reconstructs an exclusive cutoff from saved evidence using equivalent timestamps", async () => {
  const repo = await import('../../src/db/import-repository');
  const db = testEnv().DB, id = crypto.randomUUID(), album = crypto.randomUUID();
  const context = JSON.stringify({replyGroupId:'owner'});
  const scan = ["2026-11-26T06:59:59.999Z", "2026-11-26T07:00:00Z", "2026-11-26T14:00:00+07:00",
    null, "invalid", "2026-11-26T07:00:00.001Z"].map((captureAt, position) => ({
    applePhotoId: String(position), captureAt, position, mediaType: "image/jpeg",
  }));
  const orphanRange = { firstApplePhotoId: "5", lastApplePhotoId: "5", count: 1 };
  const facts = { version: 1, savedCheckpoint: null, firstImportCutoffDate: "2026-11-26T07:00:00.000Z",
    captureCutoffMode: "exclusive", ignoredGroupCount: 0, orphanRange, checkpointPosition: 5 };
  await db.prepare("INSERT INTO import_runs(id,source_album_id,trigger,status,started_at,settings_context_json,scan_evidence_json,grouping_evidence_json) VALUES(?,?,'line','running','now',?,?,?)").bind(id,album,context,JSON.stringify(scan),JSON.stringify(facts)).run();
  await repo.claimImportVerification(db,{runId:id,albumId:album,workflowId:importWorkflowId(id),groupId:'owner',contextJson:context});
  await db.prepare("INSERT INTO photo_assets(id,source_album_id,apple_photo_id,content_hash,position,is_marker,marker_kind,import_run_id,created_at) VALUES(?,?,'5','hash',5,0,'none',?,'now')").bind(crypto.randomUUID(),album,id).run();
  const read = () => repo.readImportVerificationGroupingCandidate(db,id,`import-verification-${id}`);
  expect(await read()).toMatchObject({ captureCutoffMode: "exclusive", orphanRange, checkpointPosition: 5 });
  const { captureCutoffMode: _mode, ...previousFacts } = facts;
  await db.prepare("UPDATE import_runs SET grouping_evidence_json=? WHERE id=?").bind(JSON.stringify(previousFacts),id).run();
  expect(await read()).toBeNull(); // Inclusive legacy evidence would also require the exact cutoff photo.
});
