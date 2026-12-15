import { expect, it, vi } from "vitest";
import { createTestEnv, testEnv } from "../helpers/env";
import {
  handleLineRoute,
  parseUploadTriggerResponse,
  toLineDocsTriggerResult,
} from "../../src/routes/line";

const immediateContext = { waitUntil() {} } as unknown as ExecutionContext;

async function sign(body: Uint8Array, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  return btoa(String.fromCharCode(...bytes));
}

it("returns 401 before parsing an invalidly signed body", async () => {
  const process = vi.fn();

  const response = await handleLineRoute(
    new Request("https://worker/line/webhook", {
      method: "POST",
      headers: { "x-line-signature": "bad" },
      body: "not-json",
    }),
    { ...testEnv(), LINE_CHANNEL_SECRET: "secret" },
    immediateContext,
    { process },
  );

  expect(response.status).toBe(401);
  expect(process).not.toHaveBeenCalled();
});

it('rejects signed new events during maintenance without starting workflows', async () => {
  const body = new TextEncoder().encode(JSON.stringify({ events: [] }));
  const process = vi.fn();
  const env = { ...testEnv(), LINE_CHANNEL_SECRET: 'secret', CONFIGURATION_MODE: 'maintenance' as const };
  const response = await handleLineRoute(new Request('https://worker/line/webhook', {
    method: 'POST', headers: { 'x-line-signature': await sign(body, 'secret') }, body,
  }), env, immediateContext, { process });
  expect(response.status).toBe(503);
  expect(process).not.toHaveBeenCalled();
});

it("passes only schema-validated supported events", async () => {
  const body = new TextEncoder().encode(JSON.stringify({
    events: [
      {
        type: "message",
        webhookEventId: "evt-1",
        replyToken: "reply-1",
        source: { type: "group", groupId: "C1", userId: "U1" },
        message: { type: "text", id: "msg-1", text: "/help" },
      },
      { type: "follow", webhookEventId: "ignored" },
    ],
  }));
  const process = vi.fn().mockResolvedValue(undefined);

  const response = await handleLineRoute(
    new Request("https://worker/line/webhook", {
      method: "POST",
      headers: { "x-line-signature": await sign(body, "secret") },
      body,
    }),
    { ...testEnv(), LINE_CHANNEL_SECRET: "secret" },
    immediateContext,
    { process },
  );

  expect(response.status).toBe(200);
  expect(process).toHaveBeenCalledWith([
    expect.objectContaining({ webhookEventId: "evt-1" }),
  ]);
});

it("acknowledges an upload before command processing finishes", async () => {
  const body = new TextEncoder().encode(JSON.stringify({
    events: [{
      type: "message",
      webhookEventId: "evt-slow-upload",
      replyToken: "reply-slow-upload",
      source: { type: "group", groupId: "C1", userId: "U1" },
      message: { type: "text", id: "msg-slow-upload", text: "/upload" },
    }],
  }));
  let finishProcessing!: () => void;
  const processing = new Promise<void>((resolve) => { finishProcessing = resolve; });
  let processed = false;
  const backgroundTasks: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(task: Promise<unknown>) { backgroundTasks.push(task); },
  } as ExecutionContext;
  const responsePromise = handleLineRoute(
    new Request("https://worker/line/webhook", {
      method: "POST",
      headers: { "x-line-signature": await sign(body, "secret") },
      body,
    }),
    { ...testEnv(), LINE_CHANNEL_SECRET: "secret" },
    ctx,
    { async process() { await processing; processed = true; } },
  );

  try {
    const outcome = await Promise.race([
      responsePromise.then(() => "acknowledged"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);
    expect(outcome).toBe("acknowledged");
    expect((await responsePromise).status).toBe(200);
    expect(processed).toBe(false);
  } finally {
    finishProcessing();
    await responsePromise;
    await Promise.all(backgroundTasks);
  }
  expect(processed).toBe(true);
});

it("returns 400 for a signed malformed top-level payload", async () => {
  const body = new TextEncoder().encode('{"events":"wrong"}');

  const response = await handleLineRoute(
    new Request("https://worker/line/webhook", {
      method: "POST",
      headers: { "x-line-signature": await sign(body, "secret") },
      body,
    }),
    { ...testEnv(), LINE_CHANNEL_SECRET: "secret" },
    immediateContext,
    { process: vi.fn() },
  );

  expect(response.status).toBe(400);
});

it.each([
  [{ status: "started", importRunId: "import-1" }, { status: "started", importRunId: "import-1" }],
  [{ status: "already_running" }, { status: "already_running" }],
  [{ status: "busy" }, { status: "busy" }],
  [{ status: "owner_review", importRunId: "original" }, { status: "owner_review", importRunId: "original" }],
  [{ status: "checking", importRunId: "original" }, { status: "checking", importRunId: "original" }],
  [{ status: "sequence_not_bootstrapped" }, { status: "sequence_not_bootstrapped" }],
  [{ status: "workflow_start_failed" }, { status: "workflow_start_failed" }],
  [{ status: "import_trigger_failed" }, { status: "import_trigger_failed" }],
] as const)("preserves import trigger status %#", (body, expected) => {
  expect(parseUploadTriggerResponse(body)).toEqual(expected);
});

it.each([
  [{ status: "started", publicationRunId: "run-1" }, { status: "started", publicationRunId: "run-1" }],
  [{ status: "failed_to_start", publicationRunId: "run-1" }, { status: "failed_to_start", publicationRunId: "run-1" }],
  [{ status: "restarted", publicationRunId: "run-1" }, { status: "restarted", publicationRunId: "run-1" }],
  [{ status: "resumed", publicationRunId: "run-1" }, { status: "resumed", publicationRunId: "run-1" }],
  [{ status: "already_running", publicationRunId: "run-1" }, { status: "already_running", publicationRunId: "run-1" }],
  [{ status: "already_generated", publicationRunId: "run-1" }, { status: "already_generated", publicationRunId: "run-1" }],
  [{ status: "no_runnable_run" }, { status: "no_runnable_run" }],
  [{ status: "owner_review", publicationRunId: "run-1" }, { status: "owner_review", publicationRunId: "run-1" }],
  [{ status: "busy" }, { status: "busy" }],
] as const)("preserves publication trigger status %#", (result, expected) => {
  expect(toLineDocsTriggerResult(result)).toEqual(expected);
});

it("persists before acknowledging, deduplicates IDs, and returns 503 if persistence fails", async () => {
  const { createTestEnv } = await import("../helpers/env");
  const body = new TextEncoder().encode(JSON.stringify({ events: [{
    type: "message", webhookEventId: "evt-durable", replyToken: "reply",
    source: { type: "group", groupId: "CtestGroup", userId: "U1" },
    message: { type: "text", id: "msg", text: "/help" },
  }] }));
  const signature = await sign(body, "secret");
  const request = () => new Request("https://worker/line/webhook", {
    method: "POST", headers: { "x-line-signature": signature }, body,
  });
  let finish!: () => void;
  const createBatch = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("unavailable"));
  const env = { ...testEnv(), ...createTestEnv(), LINE_CHANNEL_SECRET: "secret", LINE_COMMAND_WORKFLOW: { createBatch } } as unknown as import("../../src/env").Env;
  let acknowledged = false;
  const first = handleLineRoute(request(), env, immediateContext).then(response => { acknowledged = true; return response; });
  await vi.waitFor(() => expect(createBatch).toHaveBeenCalledTimes(1));
  expect(acknowledged).toBe(false);
  finish();
  expect((await first).status).toBe(200);
  expect((await handleLineRoute(request(), env, immediateContext)).status).toBe(200);
  expect(createBatch.mock.calls[0]![0].map((item:any)=>item.id)).toEqual(createBatch.mock.calls[1]![0].map((item:any)=>item.id));
  expect(createBatch.mock.calls[0]![0][0].params.receivedAt).toEqual(expect.any(String));
  expect((await handleLineRoute(request(), env, immediateContext)).status).toBe(503);
});

it.each(['แมสเลย A-2','invalid'])('sanitizes messenger text before durable Workflow creation: %s',async instruction=>{
 const {createTestEnv}=await import('../helpers/env');
 const body=new TextEncoder().encode(JSON.stringify({events:[{type:'message',timestamp:Date.parse('2026-11-14T01:00:00Z'),webhookEventId:'mess-safe',replyToken:'r',source:{type:'group',groupId:'CtestGroup',userId:'Ustaff'},message:{type:'text',id:'m',quoteToken:'private-quote',text:'/mess\n'+instruction+'\n065 663 5369\nSTAY Hotel'}}]}));
 const createBatch=vi.fn(async()=>[]);
 const e={...testEnv(),...createTestEnv(),CONFIGURATION_MODE:'legacy' as const,LINE_CHANNEL_SECRET:'secret',LINE_COMMAND_WORKFLOW:{createBatch} as any};
 const response=await handleLineRoute(new Request('https://worker/line/webhook',{method:'POST',headers:{'x-line-signature':await sign(body,'secret')},body}),e,immediateContext);
 expect(response.status).toBe(200);expect(createBatch).toHaveBeenCalledTimes(1);
 const params=createBatch.mock.calls[0] as unknown as [unknown];expect(JSON.stringify(params)).not.toMatch(/065|STAY Hotel/);expect(JSON.stringify(params)).toContain('private-quote');
});

it('persists only metadata for conversation, stickers and actorless command-looking messages',async()=>{
 const {parseLineIngressEvents}=await import('../../src/line/types');
 const raw=(message:any,userId?:string)=>({type:'message',webhookEventId:crypto.randomUUID(),replyToken:'fresh',source:{type:'group',groupId:'C1',...(userId?{userId}:{})},message});
 const events=parseLineIngressEvents({events:[raw({type:'text',id:'m',text:'private conversation'},'U1'),raw({type:'sticker',id:'secret-media-id',packageId:'private'},'U2'),raw({type:'text',id:'m3',text:'/soldout A-1 THB 100'})]});
 expect(events).toHaveLength(3);for(const event of events)expect(event).toEqual({type:'queue-trigger',webhookEventId:expect.any(String),replyToken:'fresh',source:{type:'group',groupId:'C1'}});
 expect(parseLineIngressEvents({events:[raw({type:'text',id:'m',text:'/help'},'U1')]})).toMatchObject([{type:'message',source:{userId:'U1'},message:{text:'/help'}}]);
 expect(parseLineIngressEvents({events:[raw({type:'text',id:'m1',text:'/Search a-13117 '},'U1'),raw({type:'text',id:'m2',text:'/Seach a-13117'},'U1'),raw({type:'text',id:'m3',text:'/Book '},'U1'),raw({type:'text',id:'m4',text:'/Booking'},'U1')]})).toMatchObject([
  {type:'message',source:{userId:'U1'},message:{text:'/Search a-13117 '}},
  {type:'message',source:{userId:'U1'},message:{text:'/Seach a-13117'}},
  {type:'message',source:{userId:'U1'},message:{text:'/Book '}},
  {type:'queue-trigger',source:{groupId:'C1'}},
 ]);
 expect(parseLineIngressEvents({events:[{type:'queue-trigger',webhookEventId:'forged',replyToken:'fresh',source:{type:'group',groupId:'C1'}}]})).toEqual([]);
});

it("returns 503 without starting a command when settings storage is unavailable", async () => {
  const body = new TextEncoder().encode(JSON.stringify({ events: [{
    type: "message", webhookEventId: "evt-settings-outage", replyToken: "reply",
    source: { type: "group", groupId: "CtestGroup", userId: "U1" },
    message: { type: "text", id: "msg", text: "/upload" },
  }] }));
  const createBatch = vi.fn();
  const env = { ...testEnv(), CONFIGURATION_MODE: "d1", LINE_CHANNEL_SECRET: "secret",
    DB: { prepare() { throw new Error("unavailable"); } }, LINE_COMMAND_WORKFLOW: { createBatch } } as unknown as import("../../src/env").Env;
  const response = await handleLineRoute(new Request("https://worker/line/webhook", {
    method: "POST", headers: { "x-line-signature": await sign(body, "secret") }, body,
  }), env, immediateContext);
  expect(response.status).toBe(503);
  expect(createBatch).not.toHaveBeenCalled();
});

it('records eligible ingress before handoff and recovers a partially failed mixed batch', async () => {
  const { createTestEnv } = await import('../helpers/env');
  const db = testEnv().DB;
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const body = new TextEncoder().encode(JSON.stringify({events: ids.map((id, i) => ({type:'message', webhookEventId:id, replyToken:'secret-reply', source:{type:'group',groupId:'CtestGroup',userId:'U1'},message:{type:'text',id:'m',text: ['/docs', '/upload', '/help'][i]}}))}));
  const signature = await sign(body, 'secret');
  const request = () => new Request('https://worker/line/webhook',{method:'POST',headers:{'x-line-signature':signature},body});
  const created = new Set<string>();
  let fail = true;
  const createBatch = vi.fn(async (batch: any[]) => {
    for (const item of batch) {
      if (item.params.event.webhookEventId !== ids[2]) expect(await db.prepare('SELECT event_id FROM line_command_ingress WHERE event_id=?').bind(item.params.event.webhookEventId).first()).toBeTruthy();
      if (created.has(item.id)) throw new Error('duplicate');
      if (item.params.event.webhookEventId === ids[1] && fail) { fail = false; throw new Error('unavailable'); }
      created.add(item.id);
    }
    return [];
  });
  const get = vi.fn(async (id:string) => { if (!created.has(id)) throw new Error('missing'); return {status:async()=>({status:'running'})}; });
  const env = {...testEnv(),...createTestEnv(),DB:db,LINE_CHANNEL_SECRET:'secret',LINE_COMMAND_WORKFLOW:{createBatch,get}} as unknown as import('../../src/env').Env;
  expect((await handleLineRoute(request(),env,immediateContext)).status).toBe(503);
  env.ICLOUD_SHARED_ALBUM_TOKEN = 'ROTATED-TOKEN';
  expect((await handleLineRoute(request(),env,immediateContext)).status).toBe(200);
  const uploadContexts = createBatch.mock.calls.flatMap(([batch]) => batch)
    .filter(item => item.params.event.webhookEventId === ids[1])
    .map(item => item.params.context.importSource);
  expect(uploadContexts).toEqual(Array(2).fill({
    sourceAlbumId: 'eaf00f6811d7e301eff601ca3dc1e8c72202e63e7ebc28df6270d639cb491058',
    cutoff: null,
  }));
  expect(JSON.stringify(uploadContexts)).not.toContain('TEST-TOKEN-ABC123');
  expect(created.size).toBe(3);
  const rows = await db.prepare('SELECT * FROM line_command_ingress WHERE event_id IN (?,?)').bind(ids[0], ids[1]).all();
  expect(rows.results).toHaveLength(2);
  expect(JSON.stringify(rows.results)).not.toContain('secret-reply');
});

it('returns 503 without starting eligible work when ingress storage fails', async () => {
  const { createTestEnv } = await import('../helpers/env');
  const body = new TextEncoder().encode(JSON.stringify({events:[{type:'message',webhookEventId:crypto.randomUUID(),replyToken:'r',source:{type:'group',groupId:'CtestGroup',userId:'U1'},message:{type:'text',id:'m',text:'/upload'}}]}));
  const createBatch = vi.fn();
  const env = {...testEnv(),...createTestEnv(),LINE_CHANNEL_SECRET:'secret',DB:{prepare(){throw new Error('unavailable');}},LINE_COMMAND_WORKFLOW:{createBatch}} as unknown as import('../../src/env').Env;
  const response = await handleLineRoute(new Request('https://worker/line/webhook',{method:'POST',headers:{'x-line-signature':await sign(body,'secret')},body}),env,immediateContext);
  expect(response.status).toBe(503);
  expect(createBatch).not.toHaveBeenCalled();
});

it("admits a new upload only after capturing its source and keeps pre-migration ingress readable", async () => {
  const { createTestEnv } = await import("../helpers/env");
  const { lineCommandWorkflowId } = await import("../../src/line/mutation-recovery");
  const db = testEnv().DB;
  const eventId = crypto.randomUUID();
  const groupId = "CtestGroup";
  const body = new TextEncoder().encode(JSON.stringify({ events: [{
    type: "message", webhookEventId: eventId, replyToken: "r", source: { type: "group", groupId, userId: "U1" },
    message: { type: "text", id: "m", text: "/upload" },
  }] }));
  const signature = await sign(body, "secret");
  const request = () => new Request("https://worker/line/webhook", {
    method: "POST", headers: { "x-line-signature": signature }, body,
  });
  const createBatch = vi.fn(async (_batch: any[]) => []);
  const env = { ...testEnv(), ...createTestEnv(), DB: db, LINE_CHANNEL_SECRET: "secret",
    ICLOUD_SHARED_ALBUM_TOKEN: "", LINE_COMMAND_WORKFLOW: { createBatch } } as unknown as import("../../src/env").Env;
  expect((await handleLineRoute(request(), env, immediateContext)).status).toBe(503);
  expect(createBatch).not.toHaveBeenCalled();
  const statement = "SELECT import_source_json FROM line_command_ingress WHERE event_id=?";
  expect(await db.prepare(statement).bind(eventId).first()).toBeNull();
  await db.prepare("INSERT INTO line_command_ingress(event_id,group_id,operation,workflow_id,received_at) VALUES (?,?,?,?,?)")
    .bind(eventId, groupId, JSON.stringify({ type: "upload" }), await lineCommandWorkflowId(eventId), "2026-11-26T00:00:00Z").run();
  expect((await handleLineRoute(request(), env, immediateContext)).status).toBe(200);
  expect(createBatch.mock.calls[0]?.[0][0].params).toMatchObject({ receivedAt: "2026-11-26T00:00:00Z" });
  expect(createBatch.mock.calls[0]?.[0][0].params.context.importSource).toBeUndefined();
});

function searchWebhook(text: string) {
  const event = {
    type: "message",
    webhookEventId: crypto.randomUUID(),
    replyToken: "search-reply-token",
    source: { type: "group", groupId: "CtestGroup", userId: "U1" },
    message: { type: "text", id: "search-message", text },
  };
  const bindings = testEnv();
  const createBatch = vi.fn(async () => []);
  const env = {
    ...bindings,
    ...createTestEnv(),
    CONFIGURATION_MODE: "legacy" as const,
    LINE_CHANNEL_SECRET: "secret",
    LINE_COMMAND_WORKFLOW: {
      createBatch,
      create: bindings.LINE_COMMAND_WORKFLOW.create.bind(bindings.LINE_COMMAND_WORKFLOW),
      get: bindings.LINE_COMMAND_WORKFLOW.get.bind(bindings.LINE_COMMAND_WORKFLOW),
      deleteBatch: bindings.LINE_COMMAND_WORKFLOW.deleteBatch.bind(bindings.LINE_COMMAND_WORKFLOW),
    },
  };
  const tasks: Promise<unknown>[] = [];
  const ctx = { ...immediateContext, waitUntil(task: Promise<unknown>) { tasks.push(task); } };
  const deliver = async (isRedelivery = false) => {
    const body = new TextEncoder().encode(JSON.stringify({
      events: [{ ...event, deliveryContext: { isRedelivery } }],
    }));
    return handleLineRoute(new Request("https://worker/line/webhook", {
      method: "POST", headers: { "x-line-signature": await sign(body, "secret") }, body,
    }), env, ctx);
  };
  return { createBatch, deliver, env, event, tasks };
}

it("acknowledges search before Airtable responds and sends once across redelivery", async () => {
  const search = searchWebhook("/search 4821");
  let releaseAirtable!: () => void;
  const airtable = new Promise<void>(resolve => { releaseAirtable = resolve; });
  const replies: string[] = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.hostname === "api.airtable.com") {
      await airtable;
      return Response.json({ records: [] });
    }
    if (url.hostname === "api.line.me" && url.pathname === "/v2/bot/message/reply") {
      replies.push(String(init?.body));
      return Response.json({});
    }
    throw new Error("Unexpected provider");
  });
  try {
    expect((await search.deliver()).status).toBe(200);
    expect((await search.deliver(true)).status).toBe(200);
    expect(search.createBatch).not.toHaveBeenCalled();
    expect(search.tasks).toHaveLength(2);
    expect(replies).toHaveLength(0);
    releaseAirtable();
    await Promise.all(search.tasks);
    expect(replies.map(body => JSON.parse(body))).toEqual([{
      replyToken: search.event.replyToken,
      messages: [{ type: "text", text: "⚠️ ไม่พบสินค้า A-4821" }],
    }]);
  } finally {
    releaseAirtable();
    await Promise.allSettled(search.tasks);
    provider.mockRestore();
  }
});

it("keeps a search in the Workflow when a group notice is ready to send", async () => {
  const search = searchWebhook("/search A-4821");
  await search.env.DB.prepare(`INSERT INTO line_result_outbox
    (result_key, group_id, result_json, created_at) VALUES (?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), search.event.source.groupId, "{}", new Date().toISOString()).run();

  expect((await search.deliver()).status).toBe(200);
  expect(search.tasks).toHaveLength(0);
  expect(search.createBatch).toHaveBeenCalledWith([
    expect.objectContaining({ params: expect.objectContaining({
      event: expect.objectContaining({ webhookEventId: search.event.webhookEventId }),
    }) }),
  ]);
});

it.each(["line_events", "line_event_replies"] as const)(
  "does not resend a search already recorded in %s before the direct path",
  async (table) => {
    const search = searchWebhook("/search A-4821");
    const { DB } = search.env;
    const { webhookEventId, source } = search.event;
    if (table === "line_events") {
      await DB.prepare("INSERT INTO line_events (event_id, group_id, received_at) VALUES (?, ?, ?)")
        .bind(webhookEventId, source.groupId, new Date().toISOString()).run();
    } else {
      await DB.prepare("INSERT INTO line_event_replies (event_id, reply_json) VALUES (?, ?)")
        .bind(webhookEventId, JSON.stringify({ kind: "text", text: "Saved reply" })).run();
    }
    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      return Response.json(url.hostname === "api.airtable.com" ? { records: [] } : {});
    });
    try {
      expect((await search.deliver(true)).status).toBe(200);
      await Promise.all(search.tasks);
      expect(provider).not.toHaveBeenCalled();
    } finally {
      provider.mockRestore();
    }
  },
);
