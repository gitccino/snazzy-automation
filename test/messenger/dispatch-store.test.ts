import { testEnv } from "../helpers/env";
const env = testEnv();
import { beforeEach, expect, it } from "vitest";
import { bangkokDay } from "../../src/messenger/parser";
import { dispatchStages } from "../../src/messenger/dispatch-stage";
import { createDispatchStore } from "../../src/messenger/dispatch-store";
import { input } from "./fixtures";
const store = createDispatchStore(env.DB);
const now = "2026-11-14T01:00:00.000Z";
async function register(id = "job", group = "C1", method = "messenger", scheduled: string | null = input.scheduledAt) {
  const d = { ...input, id, productId: `A-${id === "job" ? 2 : 3}`, sourceGroupId: group, sourceEventId: `event-${id}`, sourceMessageId: `message-${id}` };
  await store.capture({ eventId: d.sourceEventId, groupId: group, messageId: d.sourceMessageId, text: `/delivery\nJt ka\n${d.productId}\nprivate address 0812345678` });
  return store.register(d, method, scheduled);
}
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM dispatch_jobs").run();
  await env.DB.prepare("DELETE FROM dispatch_ingress").run();
  await env.DB.prepare("UPDATE dispatch_meta SET active=1 WHERE id=1").run();
});
it("holds private text only in D1 and returns a privacy-minimal scoped board", async () => {
  await register();
  await register("other", "C2", "jt", null);
  const board = await store.board("2026-11-14", ["C1"]);
  expect(board.jobs).toHaveLength(1);
  expect(JSON.stringify(board)).not.toContain("private address");
  expect(board.jobs[0]).toMatchObject({ id: "job", stage: "waiting", methodId: "messenger", version: 1 });
  expect(await store.detail("job", ["C2"])).toBeNull();
  expect((await store.detail("job", ["C1"]))?.originalText).toContain("private address");
  expect(await env.DB.prepare("SELECT * FROM dispatch_ingress").all()).toMatchObject({ results: [] });
  expect(board.revision).toBe(await store.version());
});
it("offers Pickup on the board and changes only the method of an unscheduled delivery", async () => {
  await register("job", "C1", "jt", null);
  const before = await store.board("2026-11-14", ["C1"]);
  expect(before.methods).toContainEqual({ id: "pickup", label: "Pickup" });
  expect(before.jobs[0]).toMatchObject({
    methodId: "jt", stage: "waiting", scheduledAt: null, recordedAt: input.registeredAt,
  });
  expect(await store.edit("job", ["C1"], { version: 1, methodId: "pickup" },
    { id: "a", name: "Alice" }, "2026-11-15T01:00:00.000Z")).toBe("updated");
  const after = await store.board("2026-11-14", ["C1"]);
  expect(after.jobs).toEqual([{ ...before.jobs[0], methodId: "pickup", version: 2 }]);
});
it("has one claim winner and protects the assignee and sent-job metadata", async () => {
  await register();
  const [a, b] = await Promise.all([
    store.edit("job", ["C1"], { version: 1, stage: "preparing" }, { id: "a", name: "Alice" }, now),
    store.edit("job", ["C1"], { version: 1, stage: "preparing" }, { id: "b", name: "Bob" }, now),
  ]);
  expect([a, b].sort()).toEqual(["conflict", "updated"]);
  const claimed = await store.detail("job", ["C1"]);
  expect(["Alice", "Bob"]).toContain(claimed?.claimedBy);
  expect(await store.edit("job", ["C1"], { version: 2, stage: "ready" }, { id: "b", name: "Bob" }, now)).toBe("updated");
  expect(await store.edit("job", ["C1"], { version: 3, stage: "sent" }, { id: "b", name: "Bob" }, now)).toBe("updated");
  expect((await store.detail("job", ["C1"]))?.claimedBy).toBe(claimed?.claimedBy);
  expect(await store.edit("job", ["C1"], { version: 4, methodId: "ems" }, { id: "a", name: "Alice" }, now)).toBe("invalid");
});
const moves = dispatchStages.flatMap((from) =>
  dispatchStages.filter((to) => to !== from).map((to) => ({ from, to })),
);

it.each(moves)("moves directly from $from to $to", async ({ from, to }) => {
  await register();
  const previousActor = { id: "nok", name: "Nok" };
  const actor = { id: "may", name: "May" };
  await env.DB.prepare(`UPDATE dispatch_jobs SET stage=?, claimed_by=?, claimed_by_name=?,
    completed_at=?, completed_by_user_id=?, completed_by_name=? WHERE id='job'`)
    .bind(from, from === "waiting" ? null : previousActor.id, from === "waiting" ? null : previousActor.name,
      from === "sent" ? now : null, from === "sent" ? previousActor.id : null, from === "sent" ? previousActor.name : null).run();

  expect(await store.edit("job", ["C1"], { version: 1, stage: to }, actor, now)).toBe("updated");
  const assignee = from === "waiting" ? actor : previousActor;
  expect(await env.DB.prepare(`SELECT stage, claimed_by, claimed_by_name, version,
    completed_at, completed_by_user_id, completed_by_name FROM dispatch_jobs WHERE id='job'`).first())
    .toEqual({
      stage: to,
      claimed_by: to === "waiting" ? null : assignee.id,
      claimed_by_name: to === "waiting" ? null : assignee.name,
      version: 2,
      completed_at: to === "sent" ? now : null,
      completed_by_user_id: to === "sent" ? actor.id : null,
      completed_by_name: to === "sent" ? actor.name : null,
    });
});

it("guards group scope, activation, methods and Messenger schedules", async () => {
  await register();
  expect(await store.edit("job", ["C2"], { version: 1, stage: "preparing" }, { id: "a", name: "Alice" }, now)).toBe("not_found");
  expect(await store.edit("job", ["C1"], { version: 1, methodId: "fake" }, { id: "a", name: "Alice" }, now)).toBe("invalid");
  expect(await store.edit("job", ["C1"], { version: 1, scheduledAt: null }, { id: "a", name: "Alice" }, now)).toBe("invalid");
  await env.DB.prepare("UPDATE dispatch_meta SET active=0 WHERE id=1").run();
  expect(await store.ready()).toBe(false);
  expect(await store.edit("job", ["C1"], { version: 1, stage: "preparing" }, { id: "a", name: "Alice" }, now)).toBe("conflict");
});
it("resolves whole method tokens from D1 and rejects distinct-method ambiguity", async () => {
  const capture = async (text: string, id: string) => store.capture({ eventId: id, groupId: "C1", messageId: id, text });
  await capture("/delivery\nJt ka\nA-2", "jt");
  await capture("/delivery\nส่ง เจที J&T\nA-2", "thai");
  await capture("/delivery\nEMS J&T\nA-2", "ambiguous");
  await capture("/delivery\nproblems\nA-2", "fragment");
  await capture("/delivery\nแมส EMS\nA-2", "mixed");
  expect(await store.methodForEvent("jt")).toBe("jt");
  expect(await store.methodForEvent("thai")).toBe("jt");
  expect(await store.methodForEvent("ambiguous")).toBeNull();
  expect(await store.methodForEvent("fragment")).toBeNull();
  expect(await store.methodForEvent("mixed")).toBeNull();
  await env.DB.prepare("INSERT INTO dispatch_method_aliases(alias,method_id) VALUES ('parcel-x','ems')").run();
  await capture("/delivery\nparcel-x\nA-2", "dynamic");
  expect(await store.methodForEvent("dynamic")).toBe("ems");
});
it("deduplicates simultaneous registration and preserves first capture across redelivery", async () => {
  await store.capture({eventId: input.sourceEventId, groupId: "C1", messageId: input.sourceMessageId, text: "/mess A-2 แมสเลย\nfirst private text"});
  await store.capture({eventId: input.sourceEventId, groupId: "C1", messageId: input.sourceMessageId, text: "replacement"});
  const results = await Promise.all([store.register(input, "messenger", input.scheduledAt), store.register({...input,id:"second"}, "messenger", input.scheduledAt)]);
  expect(results[0]?.id).toBe(results[1]?.id);
  expect((await store.detail(input.id,["C1"]))?.originalText).toContain("first private text");
  await store.capture({eventId: input.sourceEventId, groupId: "C1", messageId: input.sourceMessageId, text: "replacement"});
  expect((await env.DB.prepare("SELECT * FROM dispatch_ingress").all()).results).toHaveLength(0);
});
it.each([
  { method: "jt", scheduledAt: null },
  { method: "messenger", scheduledAt: "2026-11-15T03:00:00.000Z" },
])("keeps $method jobs on the board only on the Bangkok day they were sent", async ({ method, scheduledAt }) => {
  await register("job", "C1", method, scheduledAt);
  const beforeMidnight = "2026-11-14T16:59:59.999Z";
  const atMidnight = "2026-11-14T17:00:00.000Z";
  const boardAt = (instant: string) => store.board(bangkokDay(Date.parse(instant)), ["C1"]);

  const waiting = await boardAt(beforeMidnight);
  expect(waiting.jobs).toMatchObject([{ id: "job", stage: "waiting" }]);
  expect(await store.edit("job", ["C1"], { version: 1, stage: "sent" }, { id: "u", name: "User" }, beforeMidnight))
    .toBe("updated");
  const sent = await boardAt(beforeMidnight);
  expect(sent.jobs).toMatchObject([{
    id: "job", stage: "sent", recordedAt: input.registeredAt, scheduledAt,
  }]);
  expect(await boardAt(atMidnight)).toMatchObject({ jobs: [], revision: sent.revision });
});
it("keeps older jobs sent today even when recorded and delivery dates were yesterday", async () => {
  await register("job", "C1", "jt", null);
  const today = "2026-11-15";
  await store.complete("job", { at: "2026-11-14T17:00:00.000Z", userId: "u", name: "User" });
  expect((await store.board(today, ["C1"])).jobs).toMatchObject([{
    id: "job", stage: "sent", recordedAt: input.registeredAt, scheduledAt: null,
  }]);
  expect((await store.board("2026-11-14", ["C1"])).jobs).toEqual([]);
});
it("retains the observed LINE version and resets a cleared schedule to its registration day", async () => {
  const d = { ...input, id:"reschedule", sourceEventId:"reschedule", sourceMessageId:"reschedule" };
  await store.capture({eventId:d.sourceEventId,groupId:d.sourceGroupId,messageId:d.sourceMessageId,text:"/delivery J&T A-2"});
  await store.register(d,"jt","2026-11-15T02:00:00.000Z");
  const duplicate = {...input,id:"same-registration-day",sourceEventId:"same-registration-day",sourceMessageId:"same-registration-day"};
  await store.capture({eventId:duplicate.sourceEventId,groupId:duplicate.sourceGroupId,messageId:duplicate.sourceMessageId,text:"/delivery EMS A-2"});
  await store.register(duplicate,"ems",null);
  expect(await store.edit(d.id,["C1"],{version:1,scheduledAt:null},{id:"a",name:"Alice"},now)).toBe("invalid");
  await env.DB.prepare("DELETE FROM dispatch_jobs WHERE id=?").bind(duplicate.id).run();
  expect(await store.edit(d.id,["C1"],{version:1,scheduledAt:null},{id:"a",name:"Alice"},now)).toBe("updated");
  expect(await env.DB.prepare("SELECT delivery_day,scheduled_at FROM dispatch_jobs WHERE id=?").bind(d.id).first())
    .toEqual({delivery_day:"2026-11-14",scheduled_at:null});
  await register("snapshot");
  const snapshot = (await store.listOverview(["C1"],"2026-11-14"))[0];
  expect(snapshot?.version).toBe(1);
  await store.edit("snapshot",["C1"],{version:1,stage:"preparing"},{id:"a",name:"Alice"},now);
  expect(snapshot?.version).toBe(1);
  expect((await store.get("snapshot"))?.version).toBe(2);
});
it("expires orphaned ingress in bounded batches and retains fresh retry captures", async () => {
  await env.DB.batch(Array.from({length:105},(_,index)=>env.DB.prepare(`INSERT INTO dispatch_ingress
    (event_id,group_id,message_id,original_text,captured_at) VALUES (?,'C1',?,'private expired','2000-01-01T00:00:00.000Z')`)
    .bind(`expired-${index}`,`message-${index}`)));
  const fresh = {eventId:"fresh",groupId:"C1",messageId:"fresh",text:"first private text"};
  await store.capture(fresh);
  expect(await env.DB.prepare("SELECT count(*) AS count FROM dispatch_ingress WHERE event_id LIKE 'expired-%'").first())
    .toEqual({count:5});
  await store.capture({...fresh,text:"replacement"});
  expect(await env.DB.prepare("SELECT count(*) AS count FROM dispatch_ingress WHERE event_id LIKE 'expired-%'").first())
    .toEqual({count:0});
  expect(await env.DB.prepare("SELECT original_text FROM dispatch_ingress WHERE event_id='fresh'").first())
    .toEqual({original_text:"first private text"});
});
it("revises snapshots for method insertion, display-name updates and deletion", async () => {
  const before = await store.version();
  await env.DB.prepare("INSERT INTO dispatch_methods(id,label) VALUES ('custom','Custom')").run();
  expect(await store.version()).toBe(before+1);
  await env.DB.prepare("UPDATE dispatch_methods SET label='Renamed' WHERE id='custom'").run();
  expect(await store.version()).toBe(before+2);
  expect((await store.board("2026-11-14",["C1"])).methods).toContainEqual({id:"custom",label:"Renamed"});
  await env.DB.prepare("DELETE FROM dispatch_methods WHERE id='custom'").run();
  expect(await store.version()).toBe(before+3);
});
it("accepts the approved Thai polite alias with full-token ambiguity guards", async () => {
  await store.capture({eventId:"thai-polite",groupId:"C1",messageId:"thai-polite",text:"/delivery\nเจทีค่ะ\nA-2"});
  await store.capture({eventId:"thai-mixed",groupId:"C1",messageId:"thai-mixed",text:"/delivery\nเจทีค่ะ EMS\nA-2"});
  expect(await store.methodForEvent("thai-polite")).toBe("jt");
  expect(await store.methodForEvent("thai-mixed")).toBeNull();
});
