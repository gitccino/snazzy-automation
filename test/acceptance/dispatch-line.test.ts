import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleLineRoute, createWebhookDeps } from "../../src/routes/line";
import { LineCommandWorkflow } from "../../src/line/command-workflow";
import { createDispatchStore } from "../../src/messenger/dispatch-store";
import { prepareMessengerReply } from "../../src/messenger/line";
import { createMessengerRepository } from "../../src/messenger/repository";
import { captureOperationContext } from "../../src/settings/runtime";
import { createTestEnv, testEnv } from "../helpers/env";
import type { Env } from "../../src/env";
import type { LineIngressEvent, LinePostbackEvent, LineTextEvent } from "../../src/line/types";
import type { OperationContext } from "../../src/settings/schema";
import { delivery, record } from "../messenger/fixtures";
const staff = "U" + "a".repeat(32);
const db = testEnv().DB;
const store = createDispatchStore(db);
beforeEach(async () => {
  await db.prepare("DELETE FROM dispatch_jobs").run();
  await db.prepare("DELETE FROM dispatch_ingress").run();
  await db.prepare("UPDATE dispatch_meta SET active=1 WHERE id=1").run();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
type Queued = { id: string; params: { event: LineIngressEvent; receivedAt: string; context: OperationContext; directDispatchComplete?: boolean } };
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
  async function workflow(index = queued.length - 1, beforeStep?: (name: string) => void) {
    const saved = queued[index];
    if (!saved) throw new Error("missing_queue_event");
    const step = {
      async do(name: string, optionsOrCallback: unknown, callback?: () => Promise<unknown>) {
        beforeStep?.(name);
        return (callback ?? optionsOrCallback as () => Promise<unknown>)();
      },
    };
    return Reflect.apply(LineCommandWorkflow.prototype.run, { env: environment }, [
      { instanceId: saved.id, payload: saved.params }, step,
    ]);
  }
  const replies = () => providers.mock.calls.filter(([url]) => String(url).endsWith("/message/reply"))
    .map(([, init]) => JSON.parse(String(init?.body)));
  return {environment,config,queued,providers,event,route,run,workflow,replies};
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
it("registers signed pickup without aliases, retains original text and replies once across replay", async () => {
  const f = fixture();
  const text = "/pickup A-100\nJ&T EMS\nprivate address 0812345678";
  const event = f.event(text);
  expect((await f.route(event, false)).status).toBe(401);
  expect((await f.route(f.event(text, crypto.randomUUID(), "Cdenied"))).status).toBe(200);
  expect(f.queued).toHaveLength(0);
  expect((await db.prepare("SELECT * FROM dispatch_ingress").all()).results).toHaveLength(0);
  expect((await f.route(event)).status).toBe(200);
  expect(f.queued[0]?.params.event).toMatchObject({
    message: { text: "/pickup" }, messenger: { ok: true, command: { methodId: "pickup" } },
  });
  expect(JSON.stringify(f.queued)).not.toContain("private address");
  await f.workflow();
  expect(f.replies()).toEqual([{ replyToken: "reply", messages: [{ type: "text", text: "บันทึกรายการจัดส่ง A-100 แล้ว" }] }]);
  const [job] = (await store.board("2026-11-14", ["CtestGroup"])).jobs;
  expect(job).toMatchObject({ productId: "A-100", methodId: "pickup", stage: "waiting", scheduledAt: null, version: 1 });
  expect(await db.prepare("SELECT schedule_type,delivery_day,original_text FROM dispatch_jobs WHERE id=?").bind(job!.id).first())
    .toEqual({ schedule_type: "Unscheduled", delivery_day: "2026-11-14", original_text: text });
  await f.route(event);
  await f.workflow();
  expect(f.replies()).toHaveLength(1);
  expect((await store.board("2026-11-14", ["CtestGroup"])).jobs).toEqual([job]);
  expect((await db.prepare("SELECT * FROM dispatch_ingress").all()).results).toHaveLength(0);
  expect(f.providers.mock.calls.filter(([url]) => String(url).includes("api.airtable.com"))).toHaveLength(1);
});
it.each([
  ["/pickup", "⚠️ ไม่สามารถบันทึกนัดรับได้"],
  ["/pickup A-XYZ", "⚠️ ไม่สามารถบันทึกนัดรับได้"],
  ["/pickup A-100 A-0", "⚠️ ไม่สามารถบันทึกนัดรับได้"],
  ["/pickup A-9007199254740992", "⚠️ ไม่สามารถบันทึกนัดรับได้"],
  ["/pickup A-100 A-101", "⚠️ กรุณาระบุสินค้าเพียงรายการเดียว เช่น /pickup A-100"],
])("replies to invalid signed pickup without capturing or creating a job: %s", async (text, reply) => {
  const f = fixture();
  expect((await f.route(f.event(text))).status).toBe(200);
  await f.workflow();
  expect(f.replies()).toEqual([{ replyToken: "reply", messages: [{ type: "text", text: reply }] }]);
  expect((await db.prepare("SELECT * FROM dispatch_jobs").all()).results).toHaveLength(0);
  expect((await db.prepare("SELECT * FROM dispatch_ingress").all()).results).toHaveLength(0);
  expect(f.providers.mock.calls.filter(([url]) => String(url).includes("api.airtable.com"))).toHaveLength(0);
});
it("replies with the existing not-found message for an unknown pickup product", async () => {
  const f = fixture();
  const fetcher = f.providers.getMockImplementation()!;
  f.providers.mockImplementation(async (url, init) => String(url).includes("api.airtable.com")
    ? Response.json({ records: [] }) : fetcher(url, init));
  await f.route(f.event("/pickup A-100"));
  await f.workflow();
  expect(f.replies()).toEqual([{ replyToken: "reply", messages: [{ type: "text", text: "⚠️ ไม่พบสินค้า A-100" }] }]);
  expect((await db.prepare("SELECT * FROM dispatch_jobs").all()).results).toHaveLength(0);
  expect((await db.prepare("SELECT * FROM dispatch_ingress").all()).results).toHaveLength(0);
});
it.each([
  ["/delivery J&T A-100", "/pickup A-100", "jt", "preparing"],
  ["/mess A-100 แมสเลย", "/pickup A-100", "messenger", "sent"],
  ["/pickup A-100", "/delivery EMS A-100", "pickup", "ready"],
  ["/pickup A-100", "/mess A-100 แมสเลย", "pickup", "sent"],
] as const)("preserves the existing method and stage when %s is followed by %s", async (first, duplicate, methodId, stage) => {
  const f = fixture();
  await f.route(f.event(first));
  await f.workflow();
  const [job] = (await store.board("2026-11-14", ["CtestGroup"])).jobs;
  expect(await store.edit(job!.id, ["CtestGroup"], { version: 1, stage }, { id: staff, name: "Staff" }, "2026-11-14T02:00:00Z")).toBe("updated");
  const before = await store.detail(job!.id, ["CtestGroup"]);
  f.providers.mockClear();
  await f.route(f.event(duplicate));
  await f.workflow();
  expect(f.replies()).toEqual([{ replyToken: "reply", messages: [{ type: "text", text: `มีรายการจัดส่ง A-100 สำหรับวันที่ 14/11/2026 แล้ว${stage === "sent" ? " · ✓ เสร็จสิ้น" : ""}` }] }]);
  expect(await store.detail(job!.id, ["CtestGroup"])).toEqual(before);
  expect(before).toMatchObject({ methodId, stage, originalText: first });
  expect((await db.prepare("SELECT * FROM dispatch_jobs").all()).results).toHaveLength(1);
  expect((await db.prepare("SELECT * FROM dispatch_ingress").all()).results).toHaveLength(0);
  expect(f.providers.mock.calls.filter(([url]) => String(url).includes("api.airtable.com"))).toHaveLength(0);
});
it("uses the original Bangkok date for unscheduled pickup across midnight", async () => {
  const f = fixture();
  for (const timestamp of ["2026-12-31T16:59:00Z", "2026-12-31T17:01:00Z"]) {
    await f.route({ ...f.event("/pickup A-100"), timestamp: Date.parse(timestamp) });
    await f.workflow();
  }
  expect((await db.prepare("SELECT delivery_day,scheduled_at,schedule_type FROM dispatch_jobs ORDER BY delivery_day").all()).results).toEqual([
    { delivery_day: "2026-12-31", scheduled_at: null, schedule_type: "Unscheduled" },
    { delivery_day: "2027-01-01", scheduled_at: null, schedule_type: "Unscheduled" },
  ]);
  expect(f.replies()).toHaveLength(2);
});
it.each(["/book", "/mess-overview"])("excludes pickup from %s while retaining messenger jobs", async command => {
  const f = fixture();
  await f.route(f.event("/pickup A-100")); await f.run();
  await f.route(f.event("/mess A-2 แมสเลย")); await f.run();
  await f.route(f.event(command));
  const overview = JSON.stringify(await f.run());
  expect(overview).toContain("A-2");
  expect(overview).not.toContain("A-100");
});
it("keeps pickup unavailable when Dispatch is inactive", async () => {
  const f = fixture();
  await db.prepare("UPDATE dispatch_meta SET active=0 WHERE id=1").run();
  await f.route(f.event("/pickup A-100"));
  await f.workflow();
  expect(f.replies()).toEqual([{ replyToken: "reply", messages: [{ type: "text", text: "⚠️ ระบบจัดส่งยังไม่พร้อมใช้งาน" }] }]);
  expect((await db.prepare("SELECT * FROM dispatch_jobs").all()).results).toHaveLength(0);
  expect(f.providers.mock.calls.filter(([url]) => String(url).includes("api.airtable.com"))).toHaveLength(0);
});
async function completionFixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-14T01:00:00Z"));
  const f = fixture();
  await f.route(f.event("/mess A-2 แมสเลย"));
  await f.run();
  await f.route(f.event("/book"));
  await f.run();
  const [job] = (await store.board("2026-11-14", ["CtestGroup"])).jobs;
  if (!job) throw new Error("missing_job");
  const binding = await db.prepare(`SELECT token FROM messenger_action_tokens
    WHERE json_extract(binding_json, '$.deliveryId')=? AND json_extract(binding_json, '$.kind')='complete'`)
    .bind(job.id).first<{ token: string }>();
  if (!binding) throw new Error("missing_completion_action");
  f.providers.mockClear();
  const action = (userId = staff): LinePostbackEvent => ({
    type: "postback", webhookEventId: crypto.randomUUID(), replyToken: "reply",
    source: { type: "group", groupId: "CtestGroup", userId },
    postback: { data: `messenger=complete&token=${binding.token}` },
  });
  const details = () => store.detail(job.id, ["CtestGroup"]);
  const replies = () => f.providers.mock.calls.filter(([url]) => String(url).endsWith("/message/reply"));
  const airtableCalls = () => f.providers.mock.calls.filter(([url]) => String(url).includes("api.airtable.com"));
  async function recover(event: LinePostbackEvent) {
    const recovery = f.queued.find(item => item.params.event.webhookEventId === event.webhookEventId);
    if (!recovery?.params.directDispatchComplete) throw new Error("missing_recovery_handoff");
    const step = {
      async sleepUntil(_name: string, at: Date) { vi.setSystemTime(at); },
      async do<T>(_name: string, _options: unknown, callback: () => Promise<T>) { return callback(); },
    };
    await Reflect.apply(LineCommandWorkflow.prototype.run, { env: f.environment }, [
      { instanceId: recovery.id, payload: recovery.params }, step,
    ]);
  }
  return { ...f, action, details, replies, airtableCalls, recover };
}

it("completes a Dispatch job before recovery and sends one reply across webhook redelivery", async () => {
  const f = await completionFixture();
  await f.route(f.action("U" + "b".repeat(32)));
  expect(await f.details()).toMatchObject({ stage: "waiting", version: 1 });
  expect(f.replies()).toHaveLength(1);
  f.providers.mockClear();
  const event = f.action();
  expect((await f.route(event)).status).toBe(200);
  expect(await f.details()).toMatchObject({ stage: "sent", version: 2 });
  expect(f.replies()).toHaveLength(1);
  await f.route(event);
  await f.recover(event);
  expect(await f.details()).toMatchObject({ stage: "sent", version: 2 });
  expect(f.replies()).toHaveLength(1);
  expect(f.airtableCalls()).toHaveLength(0);
});

it("sends one updated /book card for six distinct taps and Workflow recovery", async () => {
  const f = await completionFixture();
  const taps = Array.from({ length: 6 }, () => f.action());
  await Promise.all(taps.slice(0, 5).map(event => f.route(event)));
  await f.route(taps[5]!);
  await f.route(taps[0]!);
  for (const event of taps) await f.recover(event);

  expect(await f.details()).toMatchObject({ stage: "sent", version: 2 });
  const replies = f.replies().map(([, init]) => JSON.parse(String(init?.body)).messages);
  expect(replies.map(messages => messages[0]?.altText ?? messages[0]?.text))
    .toEqual([expect.stringContaining("เสร็จสิ้น 1")]);
});

it("lets Workflow recover the original /book reply when the direct refresh runs past its deadline", async () => {
  const f = await completionFixture();
  let markRefreshing!: () => void;
  const refreshing = new Promise<void>(resolve => { markRefreshing = resolve; });
  let resumeRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => { resumeRefresh = resolve; });
  const fetch = f.providers.getMockImplementation()!;
  let paused = false;
  f.providers.mockImplementation(async (url, init) => {
    if (!paused && String(url).endsWith("/summary")) {
      paused = true;
      markRefreshing();
      await refreshGate;
    }
    return fetch(url, init);
  });
  const original = { ...f.action(), replyToken: "original-reply" };
  const direct = f.route(original);
  await refreshing;
  try {
    expect(await f.details()).toMatchObject({ stage: "sent", version: 2 });
    await f.route({ ...f.action(), replyToken: "duplicate-reply" });
    expect(f.replies()).toHaveLength(0);
    await f.recover(original);
  } finally {
    resumeRefresh();
    await direct;
  }
  const replies = f.replies().map(([, init]) => JSON.parse(String(init?.body)));
  expect(replies).toEqual([{
    replyToken: "original-reply",
    messages: [expect.objectContaining({ type: "flex", altText: expect.stringContaining("เสร็จสิ้น 1") })],
  }]);
  expect(await f.details()).toMatchObject({ stage: "sent", version: 2 });
});

it("keeps /book completion available for a fresh card after a stale button", async () => {
  const f = await completionFixture();
  const job = (await f.details())!;
  expect(await store.edit(job.id, ["CtestGroup"], { version: job.version, stage: "preparing" },
    { id: staff, name: "Staff" }, "2026-11-14T01:00:00.000Z")).toBe("updated");
  await f.route(f.action());
  expect(await f.details()).toMatchObject({ stage: "preparing", version: 2 });

  await f.route(f.event("/book"));
  const card = await f.run();
  const token = /messenger=complete&token=([-A-Za-z0-9]+)/.exec(JSON.stringify(card))?.[1];
  if (!token) throw new Error("missing_current_completion_button");
  await f.route({ ...f.action(), postback: { data: `messenger=complete&token=${token}` } });
  expect(await f.details()).toMatchObject({ stage: "sent", version: 3 });
  const replies = f.replies().map(([, init]) => JSON.parse(String(init?.body)).messages[0]);
  expect(replies).toEqual([
    { type: "text", text: expect.stringContaining("ข้อมูลรายการเปลี่ยนแล้ว") },
    expect.objectContaining({ type: "flex", altText: expect.stringContaining("เสร็จสิ้น 1") }),
  ]);

  await f.route(f.event("/mess A-3 แมสเลย"));
  await f.run();
  await f.route(f.event("/book"));
  const nextCard = await f.run();
  const nextButton = /messenger=complete&token=([-A-Za-z0-9]+)/.exec(JSON.stringify(nextCard))?.[0];
  if (!nextButton) throw new Error("missing_next_completion_button");
  await f.route({ ...f.action(), postback: { data: nextButton } });
  const board = await store.board("2026-11-14", ["CtestGroup"]);
  expect(board.jobs).toEqual(expect.arrayContaining([
    expect.objectContaining({ productId: "A-2", stage: "sent", version: 3 }),
    expect.objectContaining({ productId: "A-3", stage: "sent", version: 2 }),
  ]));
  const [, init] = f.replies().at(-1)!;
  expect(JSON.parse(String(init?.body)).messages[0].altText).toContain("เสร็จสิ้น 2");
});

it("recovers a Dispatch completion after the webhook attempt fails before writing the job", async () => {
  const f = await completionFixture();
  const event = f.action();
  f.providers.mockRejectedValueOnce(new Error("profile unavailable"));
  expect((await f.route(event)).status).toBe(200);
  expect(await f.details()).toMatchObject({ stage: "waiting", version: 1 });
  expect(f.replies()).toHaveLength(0);
  await f.recover(event);
  expect(await f.details()).toMatchObject({ stage: "sent", version: 2 });
  expect(f.replies()).toHaveLength(1);
  expect(f.airtableCalls()).toHaveLength(0);
});

it("keeps the ordinary Workflow when Dispatch is off and never recovers into Airtable", async () => {
  const f = await completionFixture();
  const pending = f.action();
  f.providers.mockRejectedValueOnce(new Error("profile unavailable"));
  await f.route(pending);
  await db.prepare("UPDATE dispatch_meta SET active=0 WHERE id=1").run();
  await f.recover(pending);
  const legacy = f.action();
  expect((await f.route(legacy)).status).toBe(200);
  expect(f.queued.find(item => item.params.event.webhookEventId === legacy.webhookEventId)?.params)
    .not.toHaveProperty("directDispatchComplete");
  expect(f.replies()).toHaveLength(0);
  expect(f.airtableCalls()).toHaveLength(0);
});

it("requires durable recovery before completing and never repeats an ambiguous LINE send", async () => {
  const f = await completionFixture();
  const first = f.action();
  vi.mocked(f.environment.LINE_COMMAND_WORKFLOW.createBatch).mockRejectedValueOnce(new Error("handoff failed"));
  vi.mocked(f.environment.LINE_COMMAND_WORKFLOW.get).mockRejectedValueOnce(new Error("workflow missing"));
  expect((await f.route(first)).status).toBe(503);
  expect(await f.details()).toMatchObject({ stage: "waiting", version: 1 });

  const fetcher = f.providers.getMockImplementation();
  f.providers.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/message/reply")) throw new Error("reply receipt lost");
    if (!fetcher) throw new Error("missing_provider_fixture");
    return fetcher(url, init);
  });
  expect((await f.route(first)).status).toBe(200);
  await f.recover(first);
  expect(await f.details()).toMatchObject({ stage: "sent", version: 2 });
  await f.route(first);
  expect(f.replies()).toHaveLength(1);
  expect(f.airtableCalls()).toHaveLength(0);
});


async function legacyCompletionFixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-14T04:00:00Z"));
  await db.prepare("UPDATE dispatch_meta SET active=0 WHERE id=1").run();
  const f = fixture();
  const row = record({ ...delivery, id: crypto.randomUUID(), recordId: crypto.randomUUID(), sourceGroupId: "CtestGroup" });
  const write = vi.fn(async (fields: object) => {
    Object.assign(row.fields, fields);
    return Response.json(row);
  });
  const get = vi.fn(async () => Response.json(row));
  const fallback = f.providers.getMockImplementation()!;
  f.providers.mockImplementation(async (raw, init) => {
    const url = new URL(String(raw));
    if (url.pathname.endsWith(`/tblMess/${row.id}`))
      return init?.method === "PATCH" ? write(JSON.parse(String(init.body)).fields) : get();
    if (url.pathname.endsWith("/tblMess")) return Response.json({ records: [row] });
    return fallback(raw, init);
  });
  async function book() {
    await f.route(f.event("/book"));
    await f.workflow();
    const data = /messenger=complete&token=([-A-Za-z0-9]+)/.exec(JSON.stringify(f.replies().at(-1)))?.[0];
    if (!data) throw new Error("missing_legacy_completion_button");
    return data;
  }
  function tap(data: string, userId = staff): LinePostbackEvent {
    const id = crypto.randomUUID();
    return {
      type: "postback", webhookEventId: id, replyToken: id,
      source: { type: "group", groupId: "CtestGroup", userId }, postback: { data },
    };
  }
  async function run(event: LinePostbackEvent, beforeStep?: (name: string) => void) {
    expect((await f.route(event)).status).toBe(200);
    const index = f.queued.findIndex(item => item.params.event.webhookEventId === event.webhookEventId);
    expect(f.queued[index]?.params.directDispatchComplete).toBeUndefined();
    return f.workflow(index, beforeStep);
  }
  return { ...f, book, tap, run, row, get, write };
}

it("sends one legacy /book card across competing claims, an in-flight write and later taps", async () => {
  const f = await legacyCompletionFixture();
  const button = await f.book();
  const anotherButton = await f.book();
  f.providers.mockClear();
  const taps = Array.from({ length: 6 }, (_, i) => f.tap(i % 2 ? button : anotherButton));
  let releaseReads!: () => void;
  const readsReady = new Promise<void>(resolve => { releaseReads = resolve; });
  let initialReads = 0;
  f.get.mockImplementation(async () => {
    const result = Response.json(f.row);
    if (++initialReads <= 5) {
      if (initialReads === 5) releaseReads();
      await readsReady;
    }
    return result;
  });
  let releaseWrite!: () => void;
  const writeReady = new Promise<void>(resolve => { releaseWrite = resolve; });
  const write = f.write.getMockImplementation()!;
  f.write.mockImplementation(async fields => {
    await writeReady;
    return write(fields);
  });
  const concurrent = taps.slice(0, 5).map(event => f.run(event));
  try {
    await Promise.race(concurrent);
  } finally {
    releaseWrite();
    await Promise.all(concurrent);
  }
  await f.run(taps[5]!);
  await f.run(taps[0]!);

  expect(f.row.fields.Status).toBe("Done");
  expect(f.write).toHaveBeenCalledTimes(1);
  expect(f.replies().map(reply => reply.messages[0].altText ?? reply.messages[0].text)).toEqual([
    expect.stringContaining("เสร็จสิ้น 1"),
  ]);
});

it("reserves recovery for the original legacy /book event and accepts a fresh button after reopening", async () => {
  const f = await legacyCompletionFixture();
  const button = await f.book();
  f.providers.mockClear();
  const owner = f.tap(button);
  await expect(f.run(owner, name => {
    if (name === "record-command-completion") throw new Error("workflow interrupted");
  })).rejects.toThrow("workflow interrupted");
  expect(f.row.fields.Status).toBe("Done");
  expect(f.replies()).toHaveLength(0);

  await f.run(f.tap(button));
  await f.run(owner);
  await f.run(owner);
  expect(f.replies().map(reply => reply.replyToken)).toEqual([owner.replyToken]);

  f.row.fields.Status = "Pending";
  await f.run(f.tap(button));
  expect(f.replies().at(-1)?.messages[0].text).toContain("/mess-overview");
  expect(f.write).toHaveBeenCalledTimes(1);

  const reopened = await f.book();
  const next = f.tap(reopened);
  f.providers.mockClear();
  await f.run(next);
  await f.run(f.tap(reopened));
  expect(f.write).toHaveBeenCalledTimes(2);
  expect(f.replies().map(reply => reply.replyToken)).toEqual([next.replyToken]);
});

it("warns the legacy /book owner about an unconfirmed write and still rejects unauthorized taps", async () => {
  const f = await legacyCompletionFixture();
  const button = await f.book();
  f.providers.mockClear();
  const denied = f.tap(button, "U" + "b".repeat(32));
  await f.run(denied);
  expect(f.write).not.toHaveBeenCalled();

  f.write.mockRejectedValueOnce(new Error("Airtable write response lost"));
  const owner = f.tap(button);
  await f.run(owner);
  await f.run(f.tap(button));

  expect(f.row.fields.Status).toBe("Pending");
  expect(f.write).toHaveBeenCalledTimes(1);
  expect(f.replies().map(reply => [reply.replyToken, reply.messages[0].text])).toEqual([
    [denied.replyToken, expect.stringContaining("สิทธิ์")],
    [owner.replyToken, expect.stringContaining("ยังยืนยัน")],
  ]);
});
