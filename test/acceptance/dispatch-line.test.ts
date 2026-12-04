import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleLineRoute, createWebhookDeps } from "../../src/routes/line";
import { createDispatchStore } from "../../src/messenger/dispatch-store";
import { prepareMessengerReply } from "../../src/messenger/line";
import { createMessengerRepository } from "../../src/messenger/repository";
import { captureOperationContext } from "../../src/settings/runtime";
import { createTestEnv, testEnv } from "../helpers/env";
import type { Env } from "../../src/env";
import type { LineIngressEvent, LineTextEvent } from "../../src/line/types";
import type { OperationContext } from "../../src/settings/schema";
import { delivery } from "../messenger/fixtures";
const staff = "U" + "a".repeat(32);
const db = testEnv().DB;
const store = createDispatchStore(db);
beforeEach(async () => {
  await db.prepare("DELETE FROM dispatch_jobs").run();
  await db.prepare("DELETE FROM dispatch_ingress").run();
  await db.prepare("UPDATE dispatch_meta SET active=1 WHERE id=1").run();
});
afterEach(() => vi.restoreAllMocks());
type Queued = { id: string; params: { event: LineIngressEvent; receivedAt: string; context: OperationContext } };
function fixture() {
  const config = JSON.parse(createTestEnv().APP_CONFIG_JSON);
  config.AIRTABLE_MESSENGER_DELIVERIES_TABLE_ID = "tblMess";
  config.MESSENGER_COMPLETION_USER_IDS = [staff];
  const queued: Queued[] = [];
  const environment: Env = {
    ...testEnv(), ...createTestEnv(), CONFIGURATION_MODE: "legacy",
    LINE_CHANNEL_SECRET: "secret", APP_CONFIG_JSON: JSON.stringify(config),
    LINE_COMMAND_WORKFLOW: {
      createBatch: vi.fn(async (batch: Queued[]) => { queued.push(...batch); return []; }),
      get: vi.fn(async () => ({ status: async () => ({ status: "running" }) })),
    } as unknown as Env["LINE_COMMAND_WORKFLOW"],
  };
  const providers = vi.spyOn(globalThis, "fetch").mockImplementation(async raw => {
    const url = String(raw);
    if (url.includes("api.airtable.com") && url.includes("tblProducts")) return Response.json({records:[{id:"recProduct",fields:{"Product ID":"A-2"}}]});
    if (url.includes("/member/")) return Response.json({ displayName: "Staff", userId: staff });
    if (url.endsWith("/summary")) return Response.json({ groupName: "Sales" });
    if (url.endsWith("/message/reply")) return Response.json({});
    throw new Error("unexpected_provider_request");
  });
  function event(text: string, id = crypto.randomUUID(), group = "CtestGroup"): LineTextEvent {
    return { type:"message", webhookEventId:id, replyToken:"reply", timestamp:Date.parse("2026-11-14T01:00:00Z"),
      source:{type:"group",groupId:group,userId:staff}, message:{type:"text",id:`m-${id}`,text,quoteToken:"original-quote"} };
  }
  async function route(event: LineIngressEvent, validSignature = true) {
    const body = JSON.stringify({events:[event]});
    const key = await crypto.subtle.importKey("raw",new TextEncoder().encode("secret"),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
    const signed = new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(body)));
    const pending: Promise<unknown>[] = [];
    const ctx = {waitUntil(p: Promise<unknown>) {pending.push(p);}} as ExecutionContext;
    const result = await handleLineRoute(new Request("https://worker/line/webhook",{method:"POST",body,headers:{"x-line-signature":validSignature?btoa(String.fromCharCode(...signed)):"bad"}}),environment,ctx);
    await Promise.all(pending);
    return result;
  }
  async function run(index = queued.length - 1) {
    const saved = queued[index];
    if (!saved || saved.params.event.type === "queue-trigger") throw new Error("missing_queue_event");
    const deps = await createWebhookDeps(environment,saved.id,saved.params.context);
    if (!deps.messenger) throw new Error("missing_messenger");
    deps.messenger.clock = {now:()=>new Date("2026-11-14T01:00:00Z")};
    return prepareMessengerReply(saved.params.event,deps.messenger);
  }
  return {environment,config,queued,providers,event,route,run};
}
it("captures signed allowed /delivery once, strips private Workflow text and serves the D1 board", async () => {
  const f = fixture();
  const text = "/delivery\nJt ka\nA-2 ราคาขาย 5,999 บาท\nprivate address 0812345678";
  const event = f.event(text);
  expect((await f.route(event,false)).status).toBe(401);
  expect((await db.prepare("SELECT * FROM dispatch_ingress").all()).results).toHaveLength(0);
  expect((await f.route(f.event(text,crypto.randomUUID(),"Cdenied"))).status).toBe(200);
  expect(f.queued).toHaveLength(0);
  expect((await f.route(event)).status).toBe(200);
  expect(JSON.stringify(f.queued)).not.toContain("private address");
  expect(f.queued[0]?.params.event).toMatchObject({message:{text:"/delivery"}});
  expect(await f.run()).toMatchObject({kind:"text",text:expect.stringContaining("A-2")});
  const board = await store.board("2026-11-14",["CtestGroup"]);
  expect(board.jobs).toHaveLength(1);
  expect(board.jobs[0]).toMatchObject({methodId:"jt",scheduledAt:null,stage:"waiting"});
  const job = board.jobs[0];
  if (!job) throw new Error("missing_job");
  expect((await store.detail(job.id,["CtestGroup"]))?.originalText).toBe(text);
  expect((await f.route(event)).status).toBe(200);
  expect(await f.run()).toMatchObject({kind:"text",text:expect.stringContaining("บันทึกรายการจัดส่ง A-2 แล้ว")});
  expect((await store.board("2026-11-14",["CtestGroup"])).jobs).toHaveLength(1);
  expect((await db.prepare("SELECT * FROM dispatch_ingress").all()).results).toHaveLength(0);
  expect(f.providers.mock.calls.every(call=>!String(call[0]).includes("tblMess"))).toBe(true);
});
it("stores /mess original text, preserves timing and keeps postal jobs out of /mess-overview", async () => {
  const f = fixture();
  await f.route(f.event("/delivery\nEMS\nA-3\npostal private address")); await f.run();
  const text = "/mess A-2 พรุ่งนี้ 09:30\nprivate messenger address";
  await f.route(f.event(text)); await f.run();
  const board = await store.board("2026-11-14",["CtestGroup"]);
  expect(board.jobs).toHaveLength(2);
  const messenger = board.jobs.find(job=>job.methodId==="messenger");
  expect(messenger?.scheduledAt).toBe("2026-11-15T02:30:00.000Z");
  if (!messenger) throw new Error("missing_messenger_job");
  expect((await store.detail(messenger.id,["CtestGroup"]))?.originalText).toBe(text);
  await f.route(f.event("/mess-overview"));
  const overview = JSON.stringify(await f.run());
  expect(overview).toContain("A-2"); expect(overview).not.toContain("A-3");
  expect(overview).not.toContain("private messenger address");
});
it("revalidates current group policy and rejects stale legacy deps after cutover", async () => {
  const f = fixture();
  await db.prepare("UPDATE dispatch_meta SET active=0 WHERE id=1").run();
  const context = await captureOperationContext(f.environment,null);
  const stale = await createWebhookDeps(f.environment,"legacy",context);
  await db.prepare("UPDATE dispatch_meta SET active=1 WHERE id=1").run();
  const rejected = await prepareMessengerReply(f.event("/mess A-2 แมสเลย"),stale.messenger);
  expect(rejected).toMatchObject({kind:"text",text:expect.stringContaining("⚠️")});
  expect(f.providers).not.toHaveBeenCalled();
  await f.route(f.event("/mess A-2 แมสเลย"));
  f.config.LINE_ALLOWED_GROUP_ID="Cother"; f.environment.APP_CONFIG_JSON=JSON.stringify(f.config);
  expect(await f.run()).toMatchObject({kind:"text",text:expect.stringContaining("⚠️")});
  expect((await store.board("2026-11-14",["CtestGroup"])).jobs).toHaveLength(0);
});
it("honors legacy source quote identity from imported D1 rows without Airtable delivery reads", async () => {
  const f = fixture();
  await store.capture({eventId:delivery.sourceEventId,groupId:"CtestGroup",messageId:delivery.sourceMessageId,text:"/mess A-2 แมสเลย"});
  await store.register({...delivery,sourceGroupId:"CtestGroup"},"messenger",delivery.scheduledAt);
  await db.prepare("UPDATE dispatch_jobs SET legacy_record_id=? WHERE id=?").bind(delivery.recordId,delivery.id).run();
  const token = crypto.randomUUID();
  await createMessengerRepository(db).putAction({token,kind:"quote",deliveryId:delivery.id,recordId:delivery.recordId,groupId:"CtestGroup",day:"2026-11-14",page:1,
    connection:{baseId:"appTest",productsTableId:"tblProducts",deliveriesTableId:"tblMess"}});
  const event: LineIngressEvent = {type:"postback",webhookEventId:crypto.randomUUID(),replyToken:"reply",source:{type:"group",groupId:"CtestGroup",userId:staff},postback:{data:`messenger=quote&token=${token}`}};
  expect((await f.route(event)).status).toBe(200);
  expect(f.providers.mock.calls.some(call=>String(call[0]).endsWith("/message/reply"))).toBe(true);
  expect(f.providers.mock.calls.every(call=>!String(call[0]).includes("api.airtable.com"))).toBe(true);
});
it("keeps completion permission checks and atomically quick-completes a current D1 job", async () => {
  const f = fixture();
  await f.route(f.event("/mess A-2 แมสเลย\nprivate original")); await f.run();
  await f.route(f.event("/mess-overview")); await f.run();
  const jobs = (await store.board("2026-11-14",["CtestGroup"])).jobs;
  const job = jobs[0];
  if (!job) throw new Error("missing_job");
  const bindings = await db.prepare("SELECT token,binding_json FROM messenger_action_tokens").all<{token:string;binding_json:string}>();
  const completion = bindings.results.find(b=>JSON.parse(b.binding_json).deliveryId===job.id && JSON.parse(b.binding_json).kind==="complete");
  if (!completion) throw new Error("missing_completion_action");
  const action = (userId = staff): LineIngressEvent => ({type:"postback",webhookEventId:crypto.randomUUID(),replyToken:"reply",source:{type:"group",groupId:"CtestGroup",userId},postback:{data:`messenger=complete&token=${completion.token}`}});
  await f.route(action("U"+"b".repeat(32)));
  expect(await f.run()).toMatchObject({kind:"text",text:expect.stringContaining("ไม่มีสิทธิ์")});
  expect((await store.detail(job.id,["CtestGroup"]))?.stage).toBe("waiting");
  await f.route(action()); await f.run();
  expect((await store.detail(job.id,["CtestGroup"]))?.stage).toBe("sent");
  const finished = await db.prepare("SELECT completed_by_user_id,version FROM dispatch_jobs WHERE id=?").bind(job.id).first();
  expect(finished).toEqual({completed_by_user_id:staff,version:2});
  await f.route(action()); await f.run();
  expect(await db.prepare("SELECT completed_by_user_id,version FROM dispatch_jobs WHERE id=?").bind(job.id).first()).toEqual(finished);
  expect(f.providers.mock.calls.every(call=>!String(call[0]).includes("tblMess"))).toBe(true);
});
