import { afterEach, expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import { LineCommandWorkflow } from "../../src/line/command-workflow";
import { createLineReplyRepository } from "../../src/db/line-reply-repository";
import type { Env } from "../../src/env";
import { handleLineRoute } from "../../src/routes/line";
import { noRecording } from "../../src/line/inference-preview";
import { readLineContext } from "../../src/line/context";
import { createTestEnv, testEnv } from "../helpers/env";

const group = `C${"1".repeat(32)}`;
const otherGroup = `C${"2".repeat(32)}`;
const requester = `U${"1".repeat(32)}`;
const colleague = `U${"2".repeat(32)}`;
const outsider = `U${"3".repeat(32)}`;
const hour = 3_600_000;
const self = { mentionees: [{ type: "user", isSelf: true, index: 0, length: 4 }] };

function lineEvent(id: string, message: object, userId = requester, groupId = group, timestamp = Date.now()) {
  return { type: "message", webhookEventId: `evt-${id}`, replyToken: `reply-${id}`, source: { type: "group", groupId, userId }, timestamp, message: { id, ...message } };
}
const text = (value: string, extra: object = {}) => ({ type: "text", text: value, ...extra });
const tag = (value: string, quote?: string) => text(`@bot ${value}`, { mention: self, quotedMessageId: quote });
const unsend = (messageId: string) => ({ type: "unsend", timestamp: Date.now(), source: { type: "group", groupId: group, userId: requester }, unsend: { messageId } });

type ModelRequest = { model: string; messages: [{ content: { type: string; text?: string; source?: { data: string } }[] }] };
type ModelContext = { correction: boolean; messages: { alias: string; text?: string; speaker: string; current: boolean; quoted: boolean }[] };
const modelReply = (value: unknown) => Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(value) }] });
const modelContext = (body: ModelRequest): ModelContext => JSON.parse(body.messages[0].content[0]!.text!);
const proposal = (intent: string, inputs: object, sourceRefs: string[]) => ({ intent, inputs, sourceRefs });
const sale = (context: ModelContext, price: number) => proposal("soldout", { productId: "A1234", price }, context.messages.filter(message => message.current || context.correction && message.speaker === "requester" && message.text?.includes("15900")).map(message => message.alias));

function setup(overrides: Partial<Env> = {}, imageBodies: Record<string, Uint8Array> = {}) {
  const createBatch = vi.fn<Env["LINE_COMMAND_WORKFLOW"]["createBatch"]>().mockResolvedValue([]);
  const base = createTestEnv();
  const env: Env = {
    ...testEnv(), ...base, CONFIGURATION_MODE: "legacy", LINE_CHANNEL_SECRET: "signature-test-secret", ENVIRONMENT: "staging",
    LINE_INFERENCE_ENABLED: "true", LINE_INFERENCE_GROUP_ID: group, LINE_INFERENCE_STAFF_IDS: `${requester},${colleague}`,
    APP_CONFIG_JSON: JSON.stringify({ ...JSON.parse(base.APP_CONFIG_JSON), LINE_ALLOWED_GROUP_ID: group }),
    LINE_COMMAND_WORKFLOW: { createBatch } as unknown as Env["LINE_COMMAND_WORKFLOW"], ...overrides,
  };
  const tasks: Promise<unknown>[] = [];
  const ctx = { waitUntil: (task: Promise<unknown>) => tasks.push(task) } as unknown as ExecutionContext;
  const anthropic = vi.fn((body: ModelRequest): Response | Promise<Response> => modelReply({ actions: [sale(modelContext(body), 15900)], question: null }));
  const replies: { replyToken: string; messages: { text: string; type: string }[] }[] = [];
  const lineReply = vi.fn((_: unknown) => Response.json({
    sentMessages: [{ id: `bot-${replies.length}` }],
  }, { headers: { "x-line-request-id": "synthetic-receipt" } }));
  const provider = vi.fn(async (url: string, init: RequestInit) => {
    if (url === "https://api.anthropic.com/v1/messages") return anthropic(JSON.parse(String(init.body)));
    if (url.startsWith("https://api-data.line.me/")) {
      const id = url.split("/").at(-2)!;
      const body = imageBodies[id];
      return new Response(body ? body.slice().buffer : id, { headers: { "content-type": "image/jpeg" } });
    }
    if (url === "https://api.line.me/v2/bot/message/reply") {
      const reply = JSON.parse(String(init.body));
      replies.push(reply);
      return lineReply(reply);
    }
    throw new Error(`Unexpected mock target ${url}`);
  });
  vi.stubGlobal("fetch", provider);
  async function webhook(events: unknown[], signed = true) {
    const body = JSON.stringify({ events });
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", encoder.encode(env.LINE_CHANNEL_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)))));
    return handleLineRoute(new Request("https://worker/line/webhook", { method: "POST", body, headers: { "x-line-signature": signed ? signature : "bad" } }), env, ctx);
  }
  async function finish() { await Promise.all(tasks.splice(0)); }
  const stepResults: unknown[] = [];
  const step = { do: async (_name: string, options: unknown, callback?: () => Promise<unknown>) => {
    const result = await (callback ?? options as () => Promise<unknown>)();
    stepResults.push(result);
    return result;
  } } as unknown as WorkflowStep;
  let batchOffset = 0;
  async function replay(...events: unknown[]) {
    expect((await webhook(events)).status).toBe(200);
    await finish();
    for (const [batch] of createBatch.mock.calls.slice(batchOffset)) {
      for (const item of batch) {
        if (item.params?.event.type !== "queue-trigger") continue;
        await LineCommandWorkflow.prototype.run.call({ env } as unknown as LineCommandWorkflow,
          { payload: item.params, instanceId: item.id!, timestamp: new Date(), workflowName: "line-command" }, step);
      }
    }
    batchOffset = createBatch.mock.calls.length;
  }
  const queuePayload = () => createBatch.mock.calls.flatMap(([batch]) => batch.map(item => item.params));
  return { env, anthropic, replies, lineReply, provider, stepResults, webhook, finish, replay, queuePayload };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  const { DB, LINE_CONTEXT_BUCKET } = testEnv();
  await DB.batch([
    DB.prepare("DELETE FROM line_context"),
    DB.prepare("DELETE FROM line_reply_dispatches"),
    DB.prepare("DELETE FROM line_result_outbox"),
  ]);
  const { objects } = await LINE_CONTEXT_BUCKET.list();
  if (objects.length) await LINE_CONTEXT_BUCKET.delete(objects.map(object => object.key));
});

it("previews a signed sale and messenger request once, keeping the ordinary queue payload sanitized", async () => {
  const h = setup();
  const input = "A1234 ขายแล้ว 15900 ลงแมสพรุ่งนี้บ่ายสองด้วย";
  h.anthropic.mockImplementationOnce(body => {
    const current = modelContext(body).messages.find(message => message.current)!;
    return modelReply({ actions: [sale(modelContext(body), 15900), proposal("mess", { productId: "A1234", schedule: { mode: "scheduled", day: "tomorrow", time: "14:00" } }, [current.alias])], question: null });
  });
  const event = lineEvent("tag", tag(input));
  expect((await h.webhook([event], false)).status).toBe(401);
  expect(h.anthropic).not.toHaveBeenCalled();
  const queue = createLineReplyRepository(h.env.DB, { now: () => new Date() });
  const queued = { type: "text" as const, text: "Synthetic job result" };
  await queue.enqueueResult({ resultKey: "job", groupId: group, result: {
    schemaVersion: 1, kind: "import", runId: "job", generation: 1, notificationCycle: 1, outcome: "success", messages: [queued],
  } });
  await h.replay(event, event);
  await h.replay(event);
  expect(h.anthropic).toHaveBeenCalledOnce();
  const wire = h.anthropic.mock.calls[0]![0];
  expect(wire.model).toBe("claude-haiku-5-5");
  expect(wire.messages[0].content.filter(block => block.type === "image")).toHaveLength(0);
  expect(JSON.stringify(wire)).not.toContain(requester);
  expect(h.replies).toEqual([{ replyToken: "reply-tag", messages: [{ type: "text", text: expect.stringContaining(noRecording) }, queued] }]);
  expect(h.provider.mock.calls.map(([url]) => url)).toEqual([
    "https://api.anthropic.com/v1/messages", "https://api.line.me/v2/bot/message/reply",
  ]);
  expect(await queue.head(group)).toBeNull();
  expect(await h.env.DB.prepare("SELECT phase, request_id, messages_json FROM line_reply_dispatches WHERE event_id='evt-tag'").first())
    .toEqual({ phase: "accepted", request_id: "synthetic-receipt", messages_json: JSON.stringify([queued]) });
  expect(JSON.stringify(h.stepResults)).not.toContain(h.replies[0]!.messages[0]!.text);
  expect(h.replies[0]?.messages[0]?.text).toMatch(/\/soldout · A-1234 · ฿15,900\n\/mess · A-1234 · \d{4}-\d{2}-\d{2} 14:00/);
  expect(h.queuePayload()[0]?.event).toMatchObject({ type: "queue-trigger", replyToken: "reply-tag" });
  expect(h.queuePayload()[0]?.inferenceMessageId).toBe("tag");
  expect(JSON.stringify(h.queuePayload())).not.toContain(input);
  expect(JSON.stringify(h.queuePayload())).not.toContain(requester);
  expect(await h.env.DB.prepare("SELECT COUNT(*) AS n FROM pending_line_commands").first("n")).toBe(0);
  expect(await h.env.DB.prepare("SELECT COUNT(*) AS n FROM line_event_replies").first("n")).toBe(0);
});

it.each([
  { ENVIRONMENT: "production" }, { ENVIRONMENT: undefined }, { LINE_INFERENCE_ENABLED: undefined },
  { LINE_INFERENCE_GROUP_ID: undefined }, { LINE_INFERENCE_STAFF_IDS: undefined }, { ANTHROPIC_API_KEY: "" },
])("fails closed with %o while still enqueueing ordinary traffic", async overrides => {
  const h = setup(overrides);
  await h.replay(lineEvent("blocked", tag("A1234 ขายแล้ว 15900")));
  expect(h.anthropic).not.toHaveBeenCalled();
  expect(h.replies).toHaveLength(0);
  expect(h.queuePayload()).toHaveLength(1);
  expect(h.queuePayload()[0]?.inferenceMessageId).toBeUndefined();
});

it("bypasses inference for manual slash, plain handles, all-mentions, unknown users and other groups", async () => {
  const h = setup();
  await h.replay(
    lineEvent("manual", text("/reserve A1234", { mention: self })),
    lineEvent("unknown-slash", text("/unknown @bot", { mention: { mentionees: [{ type: "user", isSelf: true, index: 9, length: 4 }] } })),
    lineEvent("ordinary", text("@bot A1234 ขายแล้ว 15900")),
    lineEvent("all", text("@all A1234 ขายแล้ว 15900", { mention: { mentionees: [{ ...self.mentionees[0], type: "all" }] } })),
    lineEvent("outsider", tag("A1234 ขายแล้ว 15900"), outsider),
    lineEvent("other-group", tag("A1234 ขายแล้ว 15900"), requester, otherGroup),
  );
  expect(h.anthropic).not.toHaveBeenCalled();
  expect(h.replies).toHaveLength(0);
  expect(h.queuePayload().find(item => item?.event.webhookEventId === "evt-manual")?.event).toMatchObject({ type: "message", message: { text: "/reserve A1234" } });
});

it("selects an older quote first, then requester and authorized colleague images, capped at five", async () => {
  const h = setup();
  const now = Date.now();
  const image = (id: string, time: number, who = requester, where = group) => lineEvent(id, { type: "image" }, who, where, time);
  await h.replay(
    image("older-quote", now - 3 * hour), image("expired", now - 24 * hour),
    image("staff-1", now - 200, colleague), image("staff-2", now - 100, colleague), image("staff-3", now - 50, colleague),
    image("mine-1", now - 500), image("mine-2", now - 400), image("mine-3", now - 300),
    image("unsent", now - 60), image("unknown", now - 40, outsider), image("wrong-group", now - 30, requester, otherGroup),
    image("last", now - 25, colleague),
  );
  await h.replay(unsend("unsent"));
  await h.replay(lineEvent("ask", tag("A1234 ขายแล้ว 15900", "older-quote")));
  expect(h.anthropic).toHaveBeenCalledOnce();
  const blocks = h.anthropic.mock.calls[0]![0].messages[0].content;
  expect(blocks.flatMap(block => block.source ? [atob(block.source.data)] : [])).toEqual(["older-quote", "mine-3", "mine-2", "mine-1", "last"]);
  expect(h.queuePayload().find(item => item?.event.webhookEventId === "evt-ask")?.event).toEqual({ type: "queue-trigger", webhookEventId: "evt-ask", replyToken: "reply-ask", source: { type: "group", groupId: group }, timestamp: expect.any(Number) });
});

it("asks about a competing amount, but accepts an explicit correction of the same sale under its original requester", async () => {
  const h = setup();
  await h.replay(lineEvent("original", tag("A1234 ขายแล้ว 15900")));
  await h.replay(lineEvent("bare", text("16900", { quotedMessageId: "bot-1" }), colleague));
  expect(h.replies[1]?.messages[0]?.text).toContain("ราคาไหนคือราคาขายที่ถูกต้องของ A-1234");
  expect(h.anthropic).toHaveBeenCalledOnce();
  await h.replay(lineEvent("unrelated", text("วันนี้กินข้าวอะไร", { quotedMessageId: "bot-1" }), colleague));
  await h.replay(lineEvent("wrong-item", text("A2345 ขาย 16900 ราคาเมื่อกี้ผิด", { quotedMessageId: "bot-1" }), colleague));
  expect(h.anthropic).toHaveBeenCalledOnce();
  h.anthropic.mockImplementationOnce(body => {
    const context = modelContext(body);
    expect(context.correction).toBe(true);
    expect(context.messages.find(message => message.current)?.speaker).toBe("staff1");
    expect(context.messages.find(message => message.text?.includes("15900"))?.speaker).toBe("requester");
    expect(body.messages[0].content.filter(block => block.type === "image")).toHaveLength(5);
    return modelReply({ actions: [sale(context, 16900)], question: null });
  });
  await h.replay(...Array.from({ length: 5 }, (_, index) => lineEvent(`image-${index}`, { type: "image" }, requester)));
  await h.replay(lineEvent("correct", text("ตัวนี้ขาย 16900 นะ ราคาเมื่อกี้ผิด", { quotedMessageId: "bot-1" }), colleague));
  expect(h.anthropic).toHaveBeenCalledTimes(2);
  expect(h.replies[2]?.messages[0]?.text).toContain("/soldout · A-1234 · ฿16,900");
  const link = await h.env.DB.prepare("SELECT payload FROM line_context WHERE group_id=? AND message_id='bot-1'").bind(group).first<string>("payload");
  expect(JSON.parse(link!)).toEqual({ type: "inference-preview", originalId: "original", sourceIds: ["original"] });
});

it.each([-2000, 2000, 5000, 5001, -60_001])("bounds signed event skew and staleness at %i ms", async offset => {
  const h = setup();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await h.replay(
      lineEvent("after-event", text("A9999 ขายแล้ว 99900"), requester, group, now + offset + 1),
      lineEvent("future-quote", text("A5678 ขายแล้ว 80000"), requester, group, now + 1),
      lineEvent("current-" + offset, tag("A1234 ขายแล้ว 15900", "future-quote"), requester, group, now + offset),
    );
    if (Math.abs(offset) <= 5000) {
      expect(h.anthropic).toHaveBeenCalledOnce();
      const context = modelContext(h.anthropic.mock.calls[0]![0]);
      expect(context.messages).toEqual([expect.objectContaining({ current: true, text: "A1234 ขายแล้ว 15900" })]);
      expect(h.replies[0]?.messages[0]?.text).toContain("/soldout · A-1234 · ฿15,900");
    } else {
      expect(h.anthropic).not.toHaveBeenCalled();
      expect(h.replies).toHaveLength(0);
    }
  } finally {
    clock.mockRestore();
  }
});

it.each([
  { format: "plain JSON", wrap: (json: string) => json, stop: "end_turn", accepted: true },
  { format: "fenced JSON", wrap: (json: string) => "```json\n" + json + "\n```", stop: "end_turn", accepted: true },
  { format: "leading prose", wrap: (json: string) => "Result: " + json, stop: "end_turn", accepted: false },
  { format: "trailing prose", wrap: (json: string) => "```json\n" + json + "\n```\nDone", stop: "end_turn", accepted: false },
  { format: "multiple objects", wrap: (json: string) => json + json, stop: "end_turn", accepted: false },
  { format: "incomplete fence", wrap: (json: string) => "```json\n" + json, stop: "end_turn", accepted: false },
  { format: "truncated JSON", wrap: (json: string) => json.slice(0, -1), stop: "end_turn", accepted: false },
  { format: "token limit", wrap: (json: string) => json, stop: "max_tokens", accepted: false },
])("validates model framing for $format", async ({ format, wrap, stop, accepted }) => {
  const h = setup();
  h.anthropic.mockImplementationOnce(body => Response.json({
    stop_reason: stop,
    content: [{ type: "text", text: wrap(JSON.stringify({ actions: [sale(modelContext(body), 15900)], question: null })) }],
  }));
  await h.replay(lineEvent("framing-" + format, tag("A1234 ขายแล้ว 15900")));
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies[0]?.messages[0]?.text).toContain(noRecording);
  expect(h.replies[0]?.messages[0]?.text).toContain(accepted ? "/soldout · A-1234 · ฿15,900" : "ตอนนี้อ่านคำขอไม่ได้ค่ะ");
  if (!accepted) expect(h.replies[0]?.messages[0]?.text).not.toContain("฿15,900");
});

it.each([
  { name: "thinking + text", blocks: (json: string) => [{ type: "thinking", thinking: "reasoning", signature: "sig" }, { type: "text", text: json }], accepted: true },
  { name: "redacted_thinking + text", blocks: (json: string) => [{ type: "redacted_thinking", data: "opaque" }, { type: "text", text: json }], accepted: true },
  { name: "plain fence + thinking", blocks: (json: string) => [{ type: "thinking", thinking: "reasoning" }, { type: "text", text: "```\n" + json + "\n```" }], accepted: true },
  { name: "thinking only", blocks: () => [{ type: "thinking", thinking: "reasoning" }], accepted: false },
  { name: "two text blocks", blocks: (json: string) => [{ type: "text", text: json }, { type: "text", text: json }], accepted: false },
  { name: "tool_use + text", blocks: (json: string) => [{ type: "tool_use", id: "t1", name: "x", input: {} }, { type: "text", text: json }], accepted: false },
])("handles Claude Haiku 5.5 content blocks for $name", async ({ name, blocks, accepted }) => {
  const h = setup();
  h.anthropic.mockImplementationOnce(body => Response.json({
    stop_reason: "end_turn",
    content: blocks(JSON.stringify({ actions: [sale(modelContext(body), 15900)], question: null })),
  }));
  await h.replay(lineEvent("blocks-" + name, tag("A1234 ขายแล้ว 15900")));
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies[0]?.messages[0]?.text).toContain(noRecording);
  expect(h.replies[0]?.messages[0]?.text).toContain(accepted ? "/soldout · A-1234 · ฿15,900" : "ตอนนี้อ่านคำขอไม่ได้ค่ะ");
  if (!accepted) expect(h.replies[0]?.messages[0]?.text).not.toContain("฿15,900");
});

it("fails safely on provider error and never retries or routes elsewhere", async () => {
  const h = setup();
  h.anthropic.mockResolvedValueOnce(new Response("private provider error", { status: 503 }));
  await h.replay(lineEvent("failure", tag("A1234 ขายแล้ว 15900")));
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies[0]?.messages[0]?.text).toMatch(/ตอนนี้อ่านคำขอไม่ได้.*\nยังไม่มีการบันทึกข้อมูล/);
  expect(h.replies[0]?.messages[0]?.text).toContain("/soldout");
  expect(h.provider).toHaveBeenCalledTimes(2);
});

it("keeps provider-failure guidance generic when the request has multiple possible commands", async () => {
  const h = setup();
  h.anthropic.mockResolvedValueOnce(new Response("private provider error", { status: 503 }));
  await h.replay(lineEvent("multiple-failure", tag("A1234 ขายแล้ว 15900 ลงแมสพรุ่งนี้บ่ายสองด้วย")));
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies[0]?.messages[0]?.text).toContain("ใช้คำสั่งด้วยตนเอง");
  expect(h.replies[0]?.messages[0]?.text).not.toMatch(/\/(soldout|mess)/);
});

it("suppresses the reply if the request is unsent during the model call", async () => {
  const h = setup();
  h.anthropic.mockImplementationOnce(async body => {
    expect((await h.webhook([unsend("gone")])).status).toBe(200);
    return modelReply({ actions: [sale(modelContext(body), 15900)], question: null });
  });
  await h.replay(lineEvent("gone", tag("A1234 ขายแล้ว 15900")));
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies).toHaveLength(0);
  expect((await readLineContext(h.env.DB, group)).find(message => message.id === "gone")).toBeUndefined();
});

it("replays Thai ambiguity and refuses an unsupported completion based on an earlier sale", async () => {
  const h = setup();
  await h.replay(lineEvent("earlier", text("A1234 ขายแล้ว 15900")));
  h.anthropic.mockImplementationOnce(body => {
    const context = modelContext(body);
    const old = context.messages.find(message => !message.current)!;
    const current = context.messages.find(message => message.current)!;
    return modelReply({ actions: [proposal("soldout", { productId: "A1234", price: 15900 }, [old.alias])], question: { kind: "sale-or-reserve", productId: "A1234", sourceRefs: [current.alias] } });
  });
  await h.replay(lineEvent("unclear", tag("A1234 ลูกค้าเอาค่ะ 15900")));
  expect(h.replies[0]?.messages[0]?.text).toContain("ต้องการลงขายหรือลงจอง A-1234 คะ?");
  expect(h.replies[0]?.messages[0]?.text).not.toContain("฿15,900");
  await h.replay(lineEvent("hypothetical", tag("ถ้า A1234 ขายแล้ว 15900 ได้ไหม?")));
  expect(h.replies[1]?.messages[0]?.text).not.toContain("฿15,900");
});

it("delivers Haiku's safe Thai wording and replaces unsafe wording on signed ingress", async () => {
  const h = setup();
  const safe = "สำหรับ A-1234 ต้องการขายหรือจองไว้ดีคะ?";
  const unsafe = "ต้องการขาย 16900 หรือจอง A-1234 คะ? ส่งข้อมูลที่ https://example.test";
  for (const [id, wording] of [["safe", safe], ["unsafe", unsafe]] as const) {
    h.anthropic.mockImplementationOnce(body => {
      const current = modelContext(body).messages.find(message => message.current)!;
      return modelReply({ actions: [], question: {
        kind: "sale-or-reserve", productId: "A1234", sourceRefs: [current.alias], wording,
      } });
    });
    await h.replay(lineEvent(id, tag("A1234 ลูกค้าเอาค่ะ 15900")));
  }
  expect(h.replies[0]?.messages[0]?.text).toContain(safe);
  expect(h.replies[1]?.messages[0]?.text).toContain("ต้องการลงขายหรือลงจอง A-1234 คะ?");
  expect(h.replies[1]?.messages[0]?.text).not.toMatch(/16900|https/);
  expect(JSON.stringify(h.stepResults)).not.toContain(safe);
  expect(await h.env.DB.prepare("SELECT messages_json FROM line_reply_dispatches WHERE event_id='evt-safe'").first("messages_json")).toBe("[]");
  expect(h.provider.mock.calls.map(([url]) => url)).toEqual([
    "https://api.anthropic.com/v1/messages", "https://api.line.me/v2/bot/message/reply",
    "https://api.anthropic.com/v1/messages", "https://api.line.me/v2/bot/message/reply",
  ]);
});

it.each([
  ["negative-reserve", "ไม่ต้องจอง A1234", "reserve", { productId: "A1234", status: "set" }],
  ["negative-defer", "อย่าเพิ่งจอง A1234", "reserve", { productId: "A1234", status: "set" }],
  ["negative-sale", "ยังไม่ได้ขาย A1234 ห้ามลงขาย 15900", "soldout", { productId: "A1234", price: 15900 }],
] as const)("rejects the negated proposal in signed replay %s", async (id, request, intent, inputs) => {
  const h = setup();
  h.anthropic.mockImplementationOnce(body => {
    const current = modelContext(body).messages.find(message => message.current)!;
    return modelReply({ actions: [
      proposal(intent, inputs, [current.alias]),
      proposal("search", { productId: "A1234" }, [current.alias]),
    ], question: null });
  });
  await h.replay(lineEvent(id, tag(`${request} แล้วช่วยค้นหา A1234`)));
  expect(h.replies[0]?.messages[0]?.text).toContain("/search · A-1234");
  expect(h.replies[0]?.messages[0]?.text).not.toContain(`/${intent}`);
  expect(h.anthropic).toHaveBeenCalledOnce();
});

it("deduplicates a recent quoted image and ignores an older image kept in a different group", async () => {
  const h = setup();
  const now = Date.now() - 100;
  await h.env.LINE_CONTEXT_BUCKET.put("wrong-group-key", "isolated", { httpMetadata: { contentType: "image/jpeg" } });
  await h.env.DB.prepare("INSERT INTO line_context (group_id,message_id,sent_at,expires_at,payload,image_key) VALUES (?,?,?,?,?,?)")
    .bind(otherGroup, "shared-id", now, now + hour, JSON.stringify({ id: "shared-id", type: "image", userId: requester }), "wrong-group-key").run();
  await h.replay(lineEvent("shared-id", { type: "image" }, requester, group, now));
  await h.replay(lineEvent("deduplicated", tag("A1234 ขายแล้ว 15900", "shared-id")));
  const blocks = h.anthropic.mock.calls[0]![0].messages[0].content;
  expect(blocks.flatMap(block => block.source ? [atob(block.source.data)] : [])).toEqual(["shared-id"]);
});

it("rechecks quoted evidence on model return and sends only a safe fallback if that evidence was unsent", async () => {
  const h = setup();
  await h.replay(lineEvent("quote", text("A1234 ขายแล้ว 15900")));
  h.anthropic.mockImplementationOnce(async body => {
    const quoted = modelContext(body).messages.find(message => message.quoted)!;
    expect((await h.webhook([unsend("quote")])).status).toBe(200);
    return modelReply({ actions: [proposal("soldout", { productId: "A1234", price: 15900 }, [quoted.alias])], question: null });
  });
  await h.replay(lineEvent("still-here", tag("", "quote")));
  expect(h.replies[0]?.messages[0]?.text).toContain("ตอนนี้อ่านคำขอไม่ได้");
  expect(h.replies[0]?.messages[0]?.text).not.toContain("฿15,900");
});


it("retains a rejected queued result for the next ordinary message without replaying the preview", async () => {
  const h = setup();
  const queue = createLineReplyRepository(h.env.DB, { now: () => new Date() });
  const messages = [{ type: "text" as const, text: "Pending synthetic result" }];
  await queue.enqueueResult({ resultKey: "retry", groupId: group, result: {
    schemaVersion: 1, kind: "import", runId: "retry", generation: 1, notificationCycle: 1, outcome: "success", messages,
  } });
  h.lineReply.mockReturnValueOnce(Response.json({ message: "Invalid reply token" }, { status: 400 }));
  const first = lineEvent("rejected", tag("A1234 ขายแล้ว 15900"));
  await h.replay(first);
  expect(h.replies[0]?.messages).toHaveLength(2);
  expect((await queue.head(group))?.state).toBe("pending");
  await h.replay(first, lineEvent("new-token", text("ข้อความทั่วไป")));
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies).toHaveLength(2);
  expect(h.replies[1]).toEqual({ replyToken: "reply-new-token", messages });
  expect(await queue.head(group)).toBeNull();
});

const privateProviderDetail = "synthetic private provider detail";
const indexedReplyError = (...properties: (string | undefined)[]) => ({
  message: `The request body has ${properties.length} error(s)`,
  details: properties.map(property => ({ property, message: privateProviderDetail })),
});

it.each([
  { name: "opaque-400", status: 400, body: { message: "Invalid messages" }, state: "blocked" },
  { name: "opaque-token-reference", status: 400, body: { message: "Invalid messages for reply token" }, state: "blocked" },
  { name: "unsupported-error-summary", status: 400, body: { ...indexedReplyError("messages[0].text"), message: "Invalid messages" }, state: "blocked" },
  { name: "preview-only-400", status: 400, body: indexedReplyError("messages[0].text"), state: "pending" },
  { name: "mixed-indexes", status: 400, body: indexedReplyError("messages[0].text", "messages[1].text"), state: "blocked" },
  { name: "unindexed-detail", status: 400, body: indexedReplyError("messages[0].text", undefined), state: "blocked" },
  { name: "ambiguous-path", status: 400, body: indexedReplyError("messages[0].text, messages[1].text"), state: "blocked" },
  { name: "incomplete-details", status: 400, body: { ...indexedReplyError("messages[0].text"), message: "The request body has 2 error(s)" }, state: "blocked" },
  { name: "uncertain-500", status: 500, body: indexedReplyError("messages[0].text"), state: "uncertain" },
])("keeps queue delivery safe for $name", async ({ name, status, body, state }) => {
  const h = setup();
  const queue = createLineReplyRepository(h.env.DB, { now: () => new Date() });
  const messages = Array.from({ length: state === "pending" ? 4 : 1 }, (_, index) => ({ type: "text" as const, text: `Synthetic queued result ${index}` }));
  await queue.enqueueResult({ resultKey: name, groupId: group, result: {
    schemaVersion: 1, kind: "import", runId: name, generation: 1, notificationCycle: 1, outcome: "success", messages,
  } });
  h.lineReply.mockReturnValueOnce(Response.json(body, { status, headers: { "x-line-request-id": "synthetic-rejection" } }));
  const first = lineEvent(name, tag("A1234 ขายแล้ว 15900"));
  await h.replay(first);
  expect(h.replies).toEqual([{
    replyToken: `reply-${name}`,
    messages: [{ type: "text", text: expect.stringContaining(noRecording) }, ...messages],
  }]);
  expect((await queue.head(group))?.state).toBe(state);
  const dispatch = await h.env.DB.prepare("SELECT * FROM line_reply_dispatches WHERE event_id=?").bind(`evt-${name}`).first();
  expect(dispatch).toMatchObject({
    phase: state === "uncertain" ? "uncertain" : "rejected",
    disposition: state === "uncertain" ? null : state === "pending" ? "retry_on_new_event" : "blocked_payload",
    messages_json: JSON.stringify(messages), http_status: status, request_id: "synthetic-rejection",
    rejection_proven: state === "uncertain" ? 0 : 1,
  });
  for (const artifact of [dispatch, h.stepResults]) {
    expect(JSON.stringify(artifact)).not.toContain(privateProviderDetail);
    expect(JSON.stringify(artifact)).not.toContain(noRecording);
  }
  const next = lineEvent(`${name}-new-token`, text("ข้อความทั่วไป"));
  await h.replay(first, next, next);
  expect(h.anthropic).toHaveBeenCalledOnce();
  if (state === "pending") {
    expect(h.replies).toHaveLength(2);
    expect(h.replies[1]).toEqual({ replyToken: `reply-${name}-new-token`, messages });
    expect(await queue.head(group)).toBeNull();
  } else {
    expect(h.replies).toHaveLength(1);
    expect((await queue.head(group))?.state).toBe(state);
  }
});

it("leaves a full queue bundle intact and keeps its indexed rejection blocked without a bundled preview", async () => {
  const h = setup();
  const queue = createLineReplyRepository(h.env.DB, { now: () => new Date() });
  const messages = Array.from({ length: 5 }, (_, index) => ({ type: "text" as const, text: `Full bundle message ${index}` }));
  await queue.enqueueResult({ resultKey: "full-bundle", groupId: group, result: {
    schemaVersion: 1, kind: "import", runId: "full-bundle", generation: 1, notificationCycle: 1, outcome: "success", messages,
  } });
  h.lineReply.mockImplementationOnce(() => Response.json(indexedReplyError("messages[0].text"), { status: 400 }));
  await h.replay(lineEvent("full-bundle-preview", tag("A1234 ขายแล้ว 15900")));
  expect(h.replies[0]?.messages).toEqual([{ type: "text", text: expect.stringContaining(noRecording) }]);
  expect((await queue.head(group))?.state).toBe("pending");
  expect(await h.env.DB.prepare("SELECT disposition, messages_json, candidate_sequence FROM line_reply_dispatches WHERE event_id='evt-full-bundle-preview'").first())
    .toEqual({ disposition: "blocked_payload", messages_json: "[]", candidate_sequence: null });

  h.lineReply.mockImplementationOnce(() => Response.json(indexedReplyError("messages[0].text"), { status: 400 }));
  await h.replay(lineEvent("full-bundle-attempt", text("ข้อความทั่วไป")));
  expect(h.replies[1]).toEqual({ replyToken: "reply-full-bundle-attempt", messages });
  expect((await queue.head(group))?.state).toBe("blocked");
  await h.replay(lineEvent("full-bundle-followup", text("ข้อความทั่วไป")));
  expect(h.replies).toHaveLength(2);
  expect(h.anthropic).toHaveBeenCalledOnce();
});

it("holds the queued result if the group is removed during inference", async () => {
  const h = setup();
  const queue = createLineReplyRepository(h.env.DB, { now: () => new Date() });
  await queue.enqueueResult({ resultKey: "removed", groupId: group, result: {
    schemaVersion: 1, kind: "import", runId: "removed", generation: 1, notificationCycle: 1,
    outcome: "success", messages: [{ type: "text", text: "Same group only" }],
  } });
  h.anthropic.mockImplementationOnce(body => {
    h.env.APP_CONFIG_JSON = JSON.stringify({ ...JSON.parse(h.env.APP_CONFIG_JSON), LINE_ALLOWED_GROUP_ID: otherGroup });
    return modelReply({ actions: [sale(modelContext(body), 15900)], question: null });
  });
  await h.replay(lineEvent("removed", tag("A1234 ขายแล้ว 15900")));
  await h.replay(lineEvent("new-group", text("ข้อความทั่วไป"), requester, otherGroup));
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies).toHaveLength(0);
  expect((await queue.head(group))?.state).toBe("pending");
});

it("does not treat a quoted prohibition as an original sale eligible for correction", async () => {
  const h = setup();
  await h.replay(lineEvent("prohibited-sale", tag("ยังไม่ได้ขาย A1234 ห้ามลงขาย 15900")));
  await h.replay(lineEvent("apparent-correction", text("ตัวนี้ขาย 16900 นะ ราคาเมื่อกี้ผิด", {
    quotedMessageId: "prohibited-sale",
  }), colleague));
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies).toHaveLength(1);
  expect(h.replies[0]?.messages[0]?.text).not.toContain("/soldout");
});

it.each([
  ["original-tagged", true, "original"],
  ["original-untagged", false, "original"],
  ["preview-tagged", true, "preview"],
  ["preview-untagged", false, "preview"],
] as const)("handles competing price and explicit correction when quoting %s", async (label, tagged, target) => {
  const h = setup();
  const origId = `${label}-orig`;
  const quotedId = target === "preview" ? "bot-1" : origId;
  const replyMessage = (value: string) => tagged ? tag(value, quotedId) : text(value, { quotedMessageId: quotedId });
  h.anthropic.mockImplementationOnce(body => {
    const context = modelContext(body);
    const current = context.messages.find(message => message.current)!;
    return modelReply({ actions: [
      sale(context, 15900),
      proposal("mess", { productId: "A1234", schedule: { mode: "scheduled", day: "tomorrow", time: "14:00" } }, [current.alias]),
    ], question: null });
  });
  await h.replay(lineEvent(origId, tag("A1234 ขายแล้ว 15900 ลงแมสพรุ่งนี้บ่ายสองด้วย")));
  expect(h.replies[0]?.messages[0]?.text).toContain("/mess · A-1234");
  await h.replay(lineEvent(`${label}-bare`, replyMessage("16900 ค่ะ"), colleague));
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies[1]?.messages[0]?.text).toContain("ราคาไหนคือราคาขายที่ถูกต้องของ A-1234");
  expect(h.replies[1]?.messages[0]?.text).toContain(noRecording);
  h.anthropic.mockImplementationOnce(body => {
    const context = modelContext(body);
    expect(context.correction).toBe(true);
    expect(context.messages.find(message => message.current)?.speaker).toBe("staff1");
    expect(context.messages.find(message => message.text?.includes("15900"))?.speaker).toBe("requester");
    return modelReply({ actions: [sale(context, 16900)], question: null });
  });
  await h.replay(lineEvent(`${label}-correct`, replyMessage("ราคาเมื่อกี้ผิด แก้เป็น 16900"), colleague));
  expect(h.anthropic).toHaveBeenCalledTimes(2);
  expect(h.replies[2]?.messages[0]?.text).toContain("/soldout · A-1234 · ฿16,900");
  expect(h.replies[2]?.messages[0]?.text).toContain(noRecording);
  expect(h.replies[2]?.messages[0]?.text).not.toContain("/mess");
  expect(await h.env.DB.prepare("SELECT COUNT(*) AS n FROM line_context WHERE group_id=? AND json_extract(payload,'$.type')='inference-preview'").bind(group).first("n")).toBe(1);
  const link = await h.env.DB.prepare("SELECT payload FROM line_context WHERE group_id=? AND message_id='bot-1'").bind(group).first<string>("payload");
  expect(JSON.parse(link!)).toEqual({ type: "inference-preview", originalId: origId, sourceIds: [origId] });
  expect(await h.env.DB.prepare("SELECT COUNT(*) AS n FROM pending_line_commands").first("n")).toBe(0);
});

it("asks locally when a quoted correction has deposits, competing amounts, or contradictory instructions", async () => {
  const h = setup();
  await h.replay(lineEvent("conflicting-correction-orig", tag("A1234 ขายแล้ว 15900 ลงแมสพรุ่งนี้บ่ายสองด้วย")));
  const replies = [
    "ราคาเมื่อกี้ผิด แก้เป็นยอดมัดจำ 16900",
    "ราคาเมื่อกี้ผิด แก้เป็น 16900 หรือ 17900",
    "ราคาเมื่อกี้ผิด แก้เป็น 16900 แต่ห้ามลงขาย",
    "ราคาเมื่อกี้ผิด แก้เป็น 16900 ไม่ใช่ราคาขาย",
    "ราคาเมื่อกี้ผิด แก้เป็น 16900 ขอจองไว้ก่อน",
    "ไม่ต้องแก้ราคา ตัวนี้ขาย 16900",
  ];
  for (const [index, value] of replies.entries()) {
    await h.replay(lineEvent(`conflicting-correction-${index}`, tag(value, "conflicting-correction-orig"), colleague));
  }
  expect(h.anthropic).toHaveBeenCalledOnce();
  expect(h.replies.slice(1)).toHaveLength(replies.length);
  for (const reply of h.replies.slice(1)) {
    expect(reply.messages[0]?.text).toContain("ขอราคาขายที่ถูกต้องของ A-1234 อีกครั้งค่ะ");
    expect(reply.messages[0]?.text).not.toContain("/soldout");
  }
});

it("requires an unambiguous quoted sale before interpreting a price-only reply", async () => {
  const h = setup();
  for (const [index, original] of [
    "A1234 ขายแล้ว 15900 ลงแมสให้ A5678",
    "A1234 ขายแล้ว 15900 หรือ 17900",
    "A1234 ขายแล้ว 15900 ห้ามลงขาย",
    "A1234 ขายแล้ว มัดจำ 15900",
    "A1234 ขายแล้ว 15900 แต่ขอจองไว้",
    "A1234 ขายแล้ว 15900 ลงแมสพรุ่งนี้ และขายแล้ว 18900",
  ].entries()) {
    const origId = `unclear-original-${index}`;
    await h.replay(lineEvent(origId, tag(original)));
    await h.replay(lineEvent(`unclear-correction-${index}`, text("ราคาเมื่อกี้ผิด แก้เป็น 16900", { quotedMessageId: origId }), colleague));
  }
  expect(h.anthropic).toHaveBeenCalledTimes(6);
  expect(h.replies).toHaveLength(6);
});

it.each(["wrong-price", "missing-quote", "courier-sibling"])("rejects a correction model response with %s", async variant => {
  const h = setup();
  const origId = `guard-original-${variant}`;
  await h.replay(lineEvent(origId, tag("A1234 ขายแล้ว 15900 ลงแมสพรุ่งนี้บ่ายสองด้วย")));
  h.anthropic.mockImplementationOnce(body => {
    const context = modelContext(body);
    const current = context.messages.find(message => message.current)!;
    const corrected = sale(context, variant === "wrong-price" ? 15900 : 16900);
    if (variant === "missing-quote") corrected.sourceRefs = [current.alias];
    return modelReply({ actions: variant === "courier-sibling" ? [
      corrected, proposal("mess", { productId: "A1234" }, [current.alias]),
    ] : [corrected], question: null });
  });
  await h.replay(lineEvent(`guard-correction-${variant}`, text("ราคาเมื่อกี้ผิด แก้เป็น 16900", { quotedMessageId: origId }), colleague));
  expect(h.anthropic).toHaveBeenCalledTimes(2);
  expect(h.replies[1]?.messages[0]?.text).toContain("ขอราคาขายที่ถูกต้องของ A-1234 อีกครั้งค่ะ");
  expect(h.replies[1]?.messages[0]?.text).not.toContain("/soldout");
  expect(h.replies[1]?.messages[0]?.text).not.toContain("/mess");
});

it("keeps unrelated tagged requests independent and enforces group, staff and product boundaries on quoted sales", async () => {
  const h = setup();
  await h.replay(lineEvent("quoted-orig", tag("A1234 ขายแล้ว 15900")));
  h.anthropic.mockImplementationOnce(body => {
    const context = modelContext(body);
    expect(context.correction).toBe(false);
    const current = context.messages.find(message => message.current)!;
    expect(current.speaker).toBe("requester");
    expect(context.messages.find(message => message.text?.includes("15900"))?.speaker).toBe("staff1");
    return modelReply({ actions: [proposal("search", { productId: "A2345" }, [current.alias])], question: null });
  });
  await h.replay(lineEvent("new-search", tag("A2345 ค้นหา", "quoted-orig"), colleague));
  expect(h.replies[1]?.messages[0]?.text).toContain("/search · A-2345");
  h.anthropic.mockImplementationOnce(body => {
    const context = modelContext(body);
    expect(context.correction).toBe(false);
    const current = context.messages.find(message => message.current)!;
    expect(current.speaker).toBe("requester");
    return modelReply({ actions: [proposal("soldout", { productId: "A2345", price: 16900 }, [current.alias])], question: null });
  });
  await h.replay(lineEvent("other-product", tag("A2345 ขาย 16900 นะ ราคาเมื่อกี้ผิด", "quoted-orig"), colleague));
  expect(h.replies[2]?.messages[0]?.text).toContain("/soldout · A-2345 · ฿16,900");
  expect(h.replies[2]?.messages[0]?.text).not.toContain("A-1234");
  h.anthropic.mockImplementationOnce(body => {
    const context = modelContext(body);
    expect(context.correction).toBe(false);
    const current = context.messages.find(message => message.current)!;
    expect(current.speaker).toBe("requester");
    return modelReply({ actions: [proposal("search", { productId: "A3456" }, [current.alias])], question: null });
  });
  await h.replay(lineEvent("new-from-preview", tag("A3456 ค้นหา", "bot-1"), colleague));
  expect(h.replies[3]?.messages[0]?.text).toContain("/search · A-3456");
  const now = Date.now();
  await h.env.DB.prepare("INSERT INTO line_context (group_id,message_id,sent_at,expires_at,payload) VALUES (?,?,?,?,?)")
    .bind(otherGroup, "other-group-sale", now - 1000, now + hour, JSON.stringify({ id: "other-group-sale", userId: requester, ...tag("A1234 ขายแล้ว 15900") })).run();
  await h.replay(
    lineEvent("cross-group", text("ตัวนี้ขาย 16900 นะ ราคาเมื่อกี้ผิด", { quotedMessageId: "other-group-sale" }), colleague),
    lineEvent("wrong-product-untagged", text("A2345 ขาย 16900 นะ ราคาเมื่อกี้ผิด", { quotedMessageId: "quoted-orig" }), colleague),
  );
  expect(h.anthropic).toHaveBeenCalledTimes(4);
  h.env.LINE_INFERENCE_STAFF_IDS = colleague;
  await h.replay(lineEvent("revoked-before", text("ตัวนี้ขาย 16900 นะ ราคาเมื่อกี้ผิด", { quotedMessageId: "quoted-orig" }), colleague));
  expect(h.anthropic).toHaveBeenCalledTimes(4);
  h.env.LINE_INFERENCE_STAFF_IDS = `${requester},${colleague}`;
  h.anthropic.mockImplementationOnce(body => {
    const context = modelContext(body);
    expect(context.correction).toBe(true);
    h.env.LINE_INFERENCE_STAFF_IDS = colleague;
    return modelReply({ actions: [sale(context, 16900)], question: null });
  });
  await h.replay(lineEvent("revoked-midflight", tag("ตัวนี้ขาย 16900 นะ ราคาเมื่อกี้ผิด", "quoted-orig"), colleague));
  expect(h.anthropic).toHaveBeenCalledTimes(5);
  expect(h.replies).toHaveLength(4);
});

it("round-trips synthetic binary image bytes with base64 padding in quote-first order under the five-image cap", async () => {
  const quoteBytes = new Uint8Array([0, 128, 255, 1]);
  const mine3Bytes = new Uint8Array([0, 128, 255, 1, 2]);
  const mine2Bytes = new Uint8Array([0, 128, 255, 63, 64, 191]);
  const mine1Bytes = Uint8Array.from({ length: 8195 }, (_, index) => index & 255);
  const staff2Bytes = new Uint8Array([255, 128, 0]);
  const staff1Bytes = new Uint8Array([9, 8, 7]);
  const h = setup({}, {
    "older-quote": quoteBytes,
    "mine-3": mine3Bytes,
    "mine-2": mine2Bytes,
    "mine-1": mine1Bytes,
    "staff-2": staff2Bytes,
    "staff-1": staff1Bytes,
  });
  const now = Date.now();
  const image = (id: string, time: number, who = requester) => lineEvent(id, { type: "image" }, who, group, time);
  await h.replay(
    image("older-quote", now - 3 * hour),
    image("staff-1", now - 500, colleague),
    image("mine-1", now - 400),
    image("mine-2", now - 300),
    image("mine-3", now - 200),
    image("staff-2", now - 100, colleague),
  );
  await h.replay(lineEvent("ask-bytes", tag("A1234 ขายแล้ว 15900", "older-quote")));
  expect(h.anthropic).toHaveBeenCalledOnce();
  const imageBlocks = h.anthropic.mock.calls[0]![0].messages[0].content.filter(block => block.type === "image");
  expect(imageBlocks).toHaveLength(5);
  const encoded = imageBlocks.map(block => block.source!.data);
  expect(encoded[0]!.endsWith("==")).toBe(true);
  expect(/[^=]=$/.test(encoded[1]!)).toBe(true);
  expect(encoded[2]!.endsWith("=")).toBe(false);
  expect(/[^=]=$/.test(encoded[3]!)).toBe(true);
  expect(encoded[4]!.endsWith("=")).toBe(false);
  const decoded = encoded.map(data => Uint8Array.from(atob(data), char => char.charCodeAt(0)));
  expect(decoded).toEqual([quoteBytes, mine3Bytes, mine2Bytes, mine1Bytes, staff2Bytes]);
});
