import { expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import { LineCommandWorkflow } from "../../src/line/command-workflow";
import { handleLineRoute } from "../../src/routes/line";
import { createTestEnv, testEnv } from "../helpers/env";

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

const immediateStep = {
  do: async (_name: string, optionsOrCallback: unknown, callback?: unknown) =>
    ((callback ?? optionsOrCallback) as () => Promise<unknown>)(),
  sleep: async () => undefined,
  sleepUntil: async () => undefined,
} as unknown as WorkflowStep;

function makeEnv(overrides: {
  airtableMessengerDeliveriesTableId?: string;
  messengerCompletionUserIds?: string[];
  soldoutConfirmationEnabled?: boolean;
} = {}) {
  const base = createTestEnv();
  const baseConfig = JSON.parse(base.APP_CONFIG_JSON) as Record<string, unknown>;
  const batches: Array<{ id: string; params: Record<string, unknown> }> = [];
  const createBatch = vi.fn(async (items: Array<{ id: string; params: Record<string, unknown> }>) => {
    batches.push(...items);
    return [];
  });
  const env = {
    ...testEnv(),
    ...base,
    CONFIGURATION_MODE: "legacy" as const,
    LINE_CHANNEL_SECRET: "secret",
    APP_CONFIG_JSON: JSON.stringify({
      ...baseConfig,
      ...(overrides.soldoutConfirmationEnabled === false ? { SOLDOUT_CONFIRMATION_ENABLED: false } : {}),
      ...(overrides.airtableMessengerDeliveriesTableId
        ? {
            AIRTABLE_MESSENGER_DELIVERIES_TABLE_ID: overrides.airtableMessengerDeliveriesTableId,
            MESSENGER_COMPLETION_USER_IDS: overrides.messengerCompletionUserIds ?? [`U${"1".repeat(32)}`],
          }
        : {}),
    }),
    LINE_COMMAND_WORKFLOW: {
      createBatch,
      get: vi.fn(async () => ({ status: async () => ({ status: "complete" }) })),
    },
    LINE_MUTATION_FOLLOWUP_WORKFLOW: {
      createBatch: vi.fn(async () => []),
      get: vi.fn(async () => ({ status: async () => ({ status: "running" }) })),
    },
  } as unknown as import("../../src/env").Env;
  return { env, batches, createBatch };
}

async function sendWebhookEvent(
  env: import("../../src/env").Env,
  event: Record<string, unknown>,
) {
  const body = new TextEncoder().encode(JSON.stringify({ events: [event] }));
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(task: Promise<unknown>) {
      tasks.push(task);
    },
  } as unknown as ExecutionContext;
  const response = await handleLineRoute(
    new Request("https://worker/line/webhook", {
      method: "POST",
      headers: { "x-line-signature": await sign(body, "secret") },
      body,
    }),
    env,
    ctx,
  );
  return { response, tasks };
}

async function runWorkflowBatch(
  env: import("../../src/env").Env,
  batches: Array<{ id: string; params: Record<string, unknown> }>,
) {
  const item = batches.at(-1);
  if (!item) throw new Error("Expected workflow batch item");
  return LineCommandWorkflow.prototype.run.call(
    { env } as unknown as LineCommandWorkflow,
    { payload: item.params, instanceId: item.id } as never,
    immediateStep,
  );
}

function productRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "recA13179",
    fields: {
      "Product ID": "A-13179",
      "Inventory Status": "In",
      "Upload Date": "2026-12-01",
      "Brand Name": "Chanel",
      ...overrides,
    },
  };
}

it("recovers /soldout a-13179 11,000 บาท when the first post-idle Airtable lookup times out", async () => {
  const { env, batches } = makeEnv();
  let airtableGets = 0;
  const replies: Array<{ messages: Array<{ type: string; text?: string; altText?: string }> }> = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "api.line.me" && url.pathname.includes("/member/")) {
      return Response.json({ userId: "U1", displayName: "K" });
    }
    if (url.hostname === "api.airtable.com") {
      airtableGets += 1;
      if (airtableGets === 1) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return Response.json({ records: [productRecord()] });
    }
    if (url.hostname === "api.line.me" && url.pathname === "/v2/bot/message/reply") {
      replies.push(JSON.parse(String(init?.body)));
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  try {
    const { response } = await sendWebhookEvent(env, {
      type: "message",
      webhookEventId: crypto.randomUUID(),
      replyToken: "reply-soldout-cold",
      source: { type: "group", groupId: "CtestGroup", userId: "U1" },
      message: { type: "text", id: "msg-soldout", text: "/soldout a-13179 11,000 บาท" },
    });
    expect(response.status).toBe(200);
    await runWorkflowBatch(env, batches);

    expect(airtableGets).toBe(2);
    expect(replies).toHaveLength(1);
    const rendered = JSON.stringify(replies[0]);
    expect(rendered).toContain("A-13179");
    expect(rendered).toContain("11,000");
    expect(rendered).not.toContain("ประมวลผลคำสั่งไม่สำเร็จ");
  } finally {
    provider.mockRestore();
  }
});

it("recovers direct /search when the first post-idle Airtable lookup drops transiently", async () => {
  const { env } = makeEnv();
  let airtableGets = 0;
  const replies: Array<{ messages: Array<{ type: string; text?: string; altText?: string }> }> = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "api.airtable.com") {
      airtableGets += 1;
      if (airtableGets === 1) {
        throw new TypeError("fetch failed");
      }
      return Response.json({ records: [productRecord()] });
    }
    if (url.hostname === "api.line.me" && url.pathname === "/v2/bot/message/reply") {
      replies.push(JSON.parse(String(init?.body)));
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  try {
    const { response, tasks } = await sendWebhookEvent(env, {
      type: "message",
      webhookEventId: crypto.randomUUID(),
      replyToken: "reply-search-cold",
      source: { type: "group", groupId: "CtestGroup", userId: "U1" },
      message: { type: "text", id: "msg-search", text: "/search a-13179" },
    });
    expect(response.status).toBe(200);
    await Promise.all(tasks);

    expect(airtableGets).toBe(2);
    expect(replies).toHaveLength(1);
    const rendered = JSON.stringify(replies[0]);
    expect(rendered).toContain("A-13179");
    expect(rendered).not.toContain("ประมวลผลคำสั่งไม่สำเร็จ");
  } finally {
    provider.mockRestore();
  }
});

it("recovers /book overview when the first post-idle Airtable delivery lookup returns 503", async () => {
  const { env, batches } = makeEnv({ airtableMessengerDeliveriesTableId: "tblDeliveries" });
  const nowMs = Date.now();

  let airtableGets = 0;
  const replies: Array<{ messages: Array<{ type: string; text?: string; altText?: string }> }> = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "api.airtable.com") {
      airtableGets += 1;
      if (airtableGets === 1) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return Response.json({ records: [] });
    }
    if (url.hostname === "api.line.me" && url.pathname === "/v2/bot/message/reply") {
      replies.push(JSON.parse(String(init?.body)));
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  try {
    const { response } = await sendWebhookEvent(env, {
      type: "message",
      timestamp: nowMs,
      webhookEventId: crypto.randomUUID(),
      replyToken: "reply-book-cold",
      source: { type: "group", groupId: "CtestGroup", userId: "U1" },
      message: { type: "text", id: "msg-book", text: "/book" },
    });
    expect(response.status).toBe(200);
    await runWorkflowBatch(env, batches);

    expect(airtableGets).toBe(2);
    expect(replies).toHaveLength(1);
    const rendered = JSON.stringify(replies[0]);
    expect(rendered).toContain("0 รายการ");
    expect(rendered).not.toContain("ประมวลผลคำสั่งไม่สำเร็จ");
  } finally {
    provider.mockRestore();
  }
});

it("recovers /book completion postback initial read on transient timeout and sends PATCH at most once", async () => {
  const userId = `U${"1".repeat(32)}`;
  const { env, batches } = makeEnv({
    airtableMessengerDeliveriesTableId: "tblDeliveries",
    messengerCompletionUserIds: [userId],
  });
  const nowIso = new Date().toISOString();
  const deliveryRow = {
    id: "recDelivery1",
    fields: {
      "Delivery ID": "del-1",
      Product: ["recA13179"],
      "Product ID": "A-13179",
      "Scheduled At": nowIso,
      "Registered At": nowIso,
      "Schedule Type": "Immediate",
      "Responsible User ID": userId,
      "Responsible Name": "Tipwan",
      "Source Group ID": "CtestGroup",
      "Source Message ID": "msg-del-1",
      "Source Event ID": "evt-del-1",
      Status: "Pending",
    },
  };
  let completeToken = "";
  let getDeliveryCalls = 0;
  let patchDeliveryCalls = 0;
  const replies: Array<{ messages: Array<{ type: string; text?: string; altText?: string }> }> = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (url.hostname === "api.line.me" && url.pathname.includes("/member/")) {
      return Response.json({ userId, displayName: "Tipwan" });
    }
    if (url.hostname === "api.line.me" && url.pathname.includes("/summary")) {
      return Response.json({ groupName: "Snazzy" });
    }
    if (url.hostname === "api.airtable.com") {
      if (method === "PATCH") {
        patchDeliveryCalls += 1;
        return Response.json({
          ...deliveryRow,
          fields: {
            ...deliveryRow.fields,
            Status: "Done",
            "Completed At": new Date().toISOString(),
            "Completed By User ID": userId,
            "Completed By Name": "Tipwan",
          },
        });
      }
      if (url.pathname.endsWith("/recDelivery1")) {
        getDeliveryCalls += 1;
        if (getDeliveryCalls === 1) {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        }
        return Response.json(deliveryRow);
      }
      return Response.json({
        records: [
          patchDeliveryCalls > 0
            ? { ...deliveryRow, fields: { ...deliveryRow.fields, Status: "Done" } }
            : deliveryRow,
        ],
      });
    }
    if (url.hostname === "api.line.me" && url.pathname === "/v2/bot/message/reply") {
      const payload = JSON.parse(String(init?.body));
      replies.push(payload);
      const match = /messenger=complete&token=([^"\\]+)/.exec(JSON.stringify(payload));
      if (match) completeToken = match[1]!;
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  try {
    await sendWebhookEvent(env, {
      type: "message",
      timestamp: Date.now(),
      webhookEventId: crypto.randomUUID(),
      replyToken: "reply-book-setup",
      source: { type: "group", groupId: "CtestGroup", userId },
      message: { type: "text", id: "msg-book-setup", text: "/book" },
    });
    await runWorkflowBatch(env, batches);
    expect(completeToken).not.toBe("");

    await sendWebhookEvent(env, {
      type: "postback",
      timestamp: Date.now(),
      webhookEventId: crypto.randomUUID(),
      replyToken: "reply-book-complete-cold",
      source: { type: "group", groupId: "CtestGroup", userId },
      postback: { data: `messenger=complete&token=${completeToken}` },
    });
    await runWorkflowBatch(env, batches);

    expect(getDeliveryCalls).toBeGreaterThanOrEqual(2);
    expect(patchDeliveryCalls).toBe(1);
    const rendered = JSON.stringify(replies.at(-1));
    expect(rendered).toContain("เสร็จสิ้น");
    expect(rendered).not.toContain("ประมวลผลคำสั่งไม่สำเร็จ");
    expect(rendered).not.toContain("ยังยืนยันผลการบันทึกไม่ได้");
  } finally {
    provider.mockRestore();
  }
});

it("logs structured diagnostics and clarifies no data changed when a pre-write /soldout lookup exhausts retries", async () => {
  const { env, batches } = makeEnv();
  const replies: Array<{ messages: Array<{ type: string; text?: string }> }> = [];
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "api.line.me" && url.pathname.includes("/member/")) {
      return Response.json({ userId: "U1", displayName: "K" });
    }
    if (url.hostname === "api.airtable.com") {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    if (url.hostname === "api.line.me" && url.pathname === "/v2/bot/message/reply") {
      replies.push(JSON.parse(String(init?.body)));
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  try {
    const { response } = await sendWebhookEvent(env, {
      type: "message",
      webhookEventId: crypto.randomUUID(),
      replyToken: "reply-soldout-exhausted",
      source: { type: "group", groupId: "CtestGroup", userId: "U1" },
      message: { type: "text", id: "msg-soldout-exhausted", text: "/soldout a-13179 11,000 บาท" },
    });
    expect(response.status).toBe(200);
    await runWorkflowBatch(env, batches);

    expect(replies).toHaveLength(1);
    const replyText = replies[0]!.messages[0]!.text ?? "";
    expect(replyText).toContain("ยังไม่มีการแก้ไขข้อมูล");
    expect(replyText).not.toContain("กรุณาตรวจสอบข้อมูล");
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(logged).toContain("api.airtable.com");
    expect(logged).not.toContain("test-airtable-token");
    expect(logged).not.toContain("test-line-token");
  } finally {
    provider.mockRestore();
    errorSpy.mockRestore();
  }
});

it("never retries Airtable PATCH on /soldout approval timeout and keeps conservative check-Airtable wording", async () => {
  const { env, batches } = makeEnv();
  let airtablePatches = 0;
  let approveData = "";
  const replies: Array<{ messages: Array<{ type: string; text?: string; contents?: unknown }> }> = [];
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (url.hostname === "api.line.me" && url.pathname.includes("/member/")) {
      return Response.json({ userId: "U1", displayName: "K" });
    }
    if (url.hostname === "api.airtable.com") {
      if (method === "PATCH") {
        airtablePatches += 1;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return Response.json({ records: [productRecord({ "Product ID": "A-13180" })] });
    }
    if (url.hostname === "api.line.me" && url.pathname === "/v2/bot/message/reply") {
      const payload = JSON.parse(String(init?.body));
      replies.push(payload);
      const serialized = JSON.stringify(payload);
      const match = /action=soldout&decision=approve&token=([^"\\]+)/.exec(serialized);
      if (match) approveData = `action=soldout&decision=approve&token=${match[1]}`;
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  try {
    await sendWebhookEvent(env, {
      type: "message",
      webhookEventId: crypto.randomUUID(),
      replyToken: "reply-soldout-confirm-setup",
      source: { type: "group", groupId: "CtestGroup", userId: "U1" },
      message: { type: "text", id: "msg-setup", text: "/soldout a-13180 11,000 บาท" },
    });
    await runWorkflowBatch(env, batches);
    expect(approveData).toContain("action=soldout&decision=approve&token=");

    await sendWebhookEvent(env, {
      type: "postback",
      webhookEventId: crypto.randomUUID(),
      replyToken: "reply-soldout-approve-timeout",
      source: { type: "group", groupId: "CtestGroup", userId: "U1" },
      postback: { data: approveData },
    });
    await runWorkflowBatch(env, batches);

    expect(airtablePatches).toBe(1);
    const lastReply = replies.at(-1)!.messages[0]!.text ?? "";
    expect(lastReply).toContain("ตรวจสอบ");
    expect(lastReply).not.toContain("ยังไม่มีการแก้ไขข้อมูล");
    expect(errorSpy).toHaveBeenCalled();
  } finally {
    provider.mockRestore();
    errorSpy.mockRestore();
  }
});

it("does not retry permanent 422 Airtable responses on /search", async () => {
  const { env } = makeEnv();
  let airtableGets = 0;
  const replies: Array<{ messages: Array<{ type: string; text?: string }> }> = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "api.airtable.com") {
      airtableGets += 1;
      return Response.json({ error: { type: "INVALID_FILTER_BY_FORMULA" } }, { status: 422 });
    }
    if (url.hostname === "api.line.me" && url.pathname === "/v2/bot/message/reply") {
      replies.push(JSON.parse(String(init?.body)));
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  try {
    const { response, tasks } = await sendWebhookEvent(env, {
      type: "message",
      webhookEventId: crypto.randomUUID(),
      replyToken: "reply-search-422",
      source: { type: "group", groupId: "CtestGroup", userId: "U1" },
      message: { type: "text", id: "msg-search-422", text: "/search a-13179" },
    });
    expect(response.status).toBe(200);
    await Promise.all(tasks);

    expect(airtableGets).toBe(1);
    expect(replies).toHaveLength(1);
    const replyText = replies[0]!.messages[0]!.text ?? "";
    expect(replyText).toContain("ตรวจสอบข้อมูล");
    expect(replyText).not.toContain("ยังไม่มีการแก้ไขข้อมูล");
  } finally {
    provider.mockRestore();
  }
});
