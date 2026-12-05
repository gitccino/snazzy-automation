import { afterEach, expect, it, vi } from "vitest";
import { handleLineRoute } from "../../src/routes/line";
import { createMessengerRepository } from "../../src/messenger/repository";
import { createLineReplyRepository } from "../../src/db/line-reply-repository";
import { LineCommandWorkflow } from "../../src/line/command-workflow";
import { createTestEnv, testEnv } from "../helpers/env";
import { delivery, record } from "../messenger/fixtures";
import type { Env } from "../../src/env";

afterEach(() => vi.restoreAllMocks());
async function fixture() {
  const config = JSON.parse(createTestEnv().APP_CONFIG_JSON);
  config.AIRTABLE_MESSENGER_DELIVERIES_TABLE_ID = "tblMess";
  const queued: any[] = [],
    sends: any[] = [],
    pending: Promise<unknown>[] = [];
  const env = {
    ...testEnv(),
    ...createTestEnv(),
    CONFIGURATION_MODE: "legacy",
    LINE_CHANNEL_SECRET: "secret",
    APP_CONFIG_JSON: JSON.stringify(config),
    LINE_COMMAND_WORKFLOW: {
      createBatch: vi.fn(async (batch: any[]) => {
        queued.push(...batch);
        return [];
      }),
      get: vi.fn(async () => ({ status: async () => ({ status: "running" }) })),
    },
  } as unknown as Env;
  const token = crypto.randomUUID(),
    id = crypto.randomUUID();
  const connection = {
    baseId: "appTest",
    productsTableId: "tblProducts",
    deliveriesTableId: "tblMess",
  };
  await createMessengerRepository(env.DB).putAction({
    token,
    kind: "quote",
    deliveryId: delivery.id,
    recordId: delivery.recordId,
    groupId: "CtestGroup",
    day: "2026-11-14",
    page: 1,
    connection,
  });
  const current = { ...delivery, sourceGroupId: "CtestGroup" };
  let beforeRead = async () => {},
    beforeSend = async () => {};
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (raw, init) => {
      const url = String(raw);
      if (url.includes("api.airtable.com")) {
        await beforeRead();
        return Response.json(record(current));
      }
      if (url.endsWith("/message/reply")) {
        sends.push(JSON.parse(String(init?.body)));
        await beforeSend();
        return Response.json({});
      }
      throw new Error("unexpected provider");
    });
  const event = (eventId = id, data = `messenger=quote&token=${token}`) => ({
    type: "postback",
    webhookEventId: eventId,
    replyToken: "reply",
    source: { type: "group", groupId: "CtestGroup", userId: "staff" },
    postback: { data },
  });
  async function route(events: any[] = [event()], signatureValid = true) {
    const body = JSON.stringify({ events });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("secret"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = btoa(
      String.fromCharCode(
        ...new Uint8Array(
          await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
        ),
      ),
    );
    return handleLineRoute(
      new Request("https://worker/line/webhook", {
        method: "POST",
        body,
        headers: { "x-line-signature": signatureValid ? signature : "bad" },
      }),
      env,
      {
        waitUntil(p: Promise<unknown>) {
          pending.push(p);
        },
      } as any,
    );
  }
  async function runFallback() {
    const item = queued.shift();
    await LineCommandWorkflow.prototype.run.call(
      { env } as any,
      { payload: item.params, instanceId: item.id } as any,
      { do: async (_n: any, a: any, b: any) => (b ?? a)() } as any,
    );
  }
  return {
    env,
    config,
    current,
    queued,
    sends,
    pending,
    token,
    id,
    event,
    route,
    fetcher,
    runFallback,
    read(fn: () => Promise<void>) {
      beforeRead = fn;
    },
    send(fn: () => Promise<void>) {
      beforeSend = fn;
    },
  };
}
it("replies directly to signed quote taps and deduplicates concurrent redeliveries", async () => {
  const f = await fixture();
  expect((await f.route([], false)).status).toBe(401);
  const responses = await Promise.all([f.route(), f.route()]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  await f.route();
  expect(f.sends).toEqual([
    {
      replyToken: "reply",
      messages: [
        { type: "text", text: "รายการจัดส่ง A-2", quoteToken: "private-quote" },
      ],
    },
  ]);
  expect(f.queued).toEqual([]);
});
it("keeps completion and ordinary commands in a mixed batch on Workflow", async () => {
  const f = await fixture();
  await f.route([
    f.event(),
    f.event("complete", "messenger=complete&token=" + f.token),
    {
      ...f.event("ordinary"),
      type: "message",
      message: { type: "text", id: "m", text: "/help" },
    },
  ]);
  expect(f.sends).toHaveLength(1);
  expect(f.queued).toHaveLength(2);
  expect(f.queued.every((q) => !q.params.directMessengerQuote)).toBe(true);
});
it.each([
  "missing-token",
  "missing-quote",
  "stale",
  "cross-group",
  "connection",
  "permission",
])("guards %s", async (kind) => {
  const f = await fixture();
  if (kind === "missing-quote") f.current.quoteToken = null;
  if (kind === "stale") f.current.scheduledAt = "2026-11-15T02:00:00Z";
  if (kind === "cross-group") f.current.sourceGroupId = "other";
  if (kind === "connection" || kind === "permission")
    f.read(async () => {
      if (kind === "connection")
        f.config.AIRTABLE_MESSENGER_DELIVERIES_TABLE_ID = "tblChanged";
      else f.config.LINE_ALLOWED_GROUP_ID = "other";
      f.env.APP_CONFIG_JSON = JSON.stringify(f.config);
    });
  expect(
    (
      await f.route([
        f.event(
          f.id,
          kind === "missing-token"
            ? "messenger=quote&token=missing"
            : undefined,
        ),
      ])
    ).status,
  ).toBe(200);
  expect(JSON.stringify(f.sends)).not.toContain("private-quote");
  if (kind === "missing-quote")
    expect(JSON.stringify(f.sends)).toContain("ไม่สามารถอ้างอิง");
});
it("recovers a direct prepared row with fresh validation and preserves legacy queued preparations", async () => {
  const f = await fixture(),
    repo = createLineReplyRepository(f.env.DB, { now: () => new Date() });
  const input = {
    eventId: f.id,
    groupId: "CtestGroup",
    workflowId: "direct-quote:" + f.id,
    receivedAt: new Date().toISOString(),
    messages: [{ type: "text" as const, text: "old payload" }],
    candidateSequence: null,
  };
  await repo.prepareDispatch(input);
  await f.route();
  expect(f.sends).toHaveLength(1);
  expect(JSON.stringify(f.sends)).not.toContain("old payload");
  const legacy = "legacy-" + f.id;
  await repo.enqueueResult({
    resultKey: legacy,
    groupId: "CtestGroup",
    result: {
      schemaVersion: 1,
      kind: "import",
      runId: legacy,
      generation: 1,
      notificationCycle: 1,
      outcome: "success",
      messages: input.messages,
    },
  });
  const head = (await repo.head("CtestGroup"))!;
  await repo.prepareDispatch({
    ...input,
    eventId: legacy,
    workflowId: legacy,
    candidateSequence: head.sequence,
  });
  await f.route([f.event(legacy)]);
  expect(f.sends).toHaveLength(1);
  expect(await repo.head("CtestGroup")).toMatchObject({
    state: "reserved",
    sequence: head.sequence,
  });
});
it("hands slow preparation off durably while the original read can still win the send", async () => {
  const f = await fixture();
  let release!: () => void;
  const block = new Promise<void>((resolve) => (release = resolve));
  f.read(() => block);
  const started = Date.now();
  expect((await f.route()).status).toBe(200);
  expect(Date.now() - started).toBeLessThan(1800);
  expect(f.queued).toHaveLength(1);
  expect(f.queued[0].params.directMessengerQuote).toBe(true);
  release();
  await Promise.all(f.pending);
  expect(f.sends).toHaveLength(1);
  await f.runFallback();
  expect(f.sends).toHaveLength(1);
});
it("acknowledges a slow send through durable handoff without a second send", async () => {
  const f = await fixture();
  let release!: () => void;
  f.send(() => new Promise<void>((resolve) => (release = resolve)));
  expect((await f.route()).status).toBe(200);
  expect(f.sends).toHaveLength(1);
  expect(f.queued).toHaveLength(1);
  await f.runFallback();
  expect(f.sends).toHaveLength(1);
  release();
  await Promise.all(f.pending);
  await f.route();
  expect(f.sends).toHaveLength(1);
});
it("does not retry after uncertain provider acceptance", async () => {
  const f = await fixture();
  f.send(async () => {
    throw new Error("response lost");
  });
  await f.route();
  await f.route();
  expect(f.sends).toHaveLength(1);
  expect(
    await f.env.DB.prepare(
      "SELECT phase FROM line_reply_dispatches WHERE event_id=?",
    )
      .bind(f.id)
      .first(),
  ).toEqual({ phase: "uncertain" });
});

it("returns safe Thai feedback after a permanent Airtable read failure", async () => {
  const f = await fixture();
  f.read(async () => {
    throw new Error("read failed");
  });
  expect((await f.route()).status).toBe(200);
  expect(JSON.stringify(f.sends)).toContain("ประมวลผลคำสั่งไม่สำเร็จ");
  expect(f.queued).toHaveLength(0);
});

it("expires recovered preparations using their original receipt", async () => {
  const f = await fixture(),
    repo = createLineReplyRepository(f.env.DB, { now: () => new Date() });
  const receivedAt = new Date(Date.now() - 60_000).toISOString();
  await repo.prepareStandaloneReply({
    eventId: f.id,
    groupId: "CtestGroup",
    workflowId: "direct-quote:" + f.id,
    receivedAt,
    messages: [{ type: "text", text: "old" }],
  });
  await f.route();
  expect(f.sends).toHaveLength(0);
  expect(
    await f.env.DB.prepare(
      "SELECT received_at,phase FROM line_reply_dispatches WHERE event_id=?",
    )
      .bind(f.id)
      .first(),
  ).toEqual({ received_at: receivedAt, phase: "prepared" });
});
it("uses safely deliverable missing-settings feedback", async () => {
  const f = await fixture();
  delete f.config.AIRTABLE_MESSENGER_DELIVERIES_TABLE_ID;
  f.env.APP_CONFIG_JSON = JSON.stringify(f.config);
  await f.route();
  expect(JSON.stringify(f.sends)).toContain("กรุณาตั้งค่าตารางแมสเซนเจอร์");
});
it("hands off only the unsettled quote in a batch", async () => {
  const f = await fixture();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  f.read(() => blocked);
  // A missing action settles immediately without the slow Airtable lookup.
  await f.route([
    f.event(f.id, "messenger=quote&token=missing"),
    f.event("slow-" + f.id),
  ]);
  expect(f.sends).toHaveLength(1);
  expect(f.queued).toHaveLength(1);
  expect(f.queued[0].params.event.webhookEventId).toBe("slow-" + f.id);
  release();
  await Promise.all(f.pending);
  expect(f.sends).toHaveLength(2);
});
it("returns retryable failure if durable fallback cannot be proven", async () => {
  const f = await fixture();
  let release!: () => void;
  f.read(() => new Promise<void>((resolve) => (release = resolve)));
  vi.mocked(f.env.LINE_COMMAND_WORKFLOW.createBatch).mockRejectedValue(
    new Error("storage failed"),
  );
  vi.mocked(f.env.LINE_COMMAND_WORKFLOW.get).mockRejectedValue(
    new Error("not found"),
  );
  expect((await f.route()).status).toBe(503);
  release();
  await Promise.all(f.pending);
});
