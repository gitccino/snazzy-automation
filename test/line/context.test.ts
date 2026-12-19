import { afterEach, expect, it, vi } from "vitest";
import { createTestEnv, testEnv } from "../helpers/env";
import {
  captureLineContext,
  draftSourcesValid,
  readLineContext,
} from "../../src/line/context";
import { handleScheduled } from "../../src/scheduled";
import { handleLineRoute } from "../../src/routes/line";

const group = "CtestGroup";
const hour = 3600000;
const source = { type: "group", groupId: group, userId: "U1" };
const message = (id: string, timestamp: number, type = "text") => ({
  type: "message",
  webhookEventId: "event-" + id,
  replyToken: "token",
  timestamp,
  source,
  message: type === "text" ? { type, id, text: "สวัสดี" } : { type, id },
});
const unsend = (messageId: string) => ({
  type: "unsend",
  timestamp: Date.now(),
  source,
  unsend: { messageId },
});
function setup() {
  const createBatch = vi.fn(async () => []);
  const env = {
    ...testEnv(),
    ...createTestEnv(),
    LINE_CHANNEL_SECRET: "secret",
    LINE_COMMAND_WORKFLOW: { createBatch } as unknown as ReturnType<
      typeof testEnv
    >["LINE_COMMAND_WORKFLOW"],
  };
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => tasks.push(p),
  } as unknown as ExecutionContext;
  const capture = (...events: unknown[]) =>
    captureLineContext(env, { events }, [group], ctx);
  return { env, ctx, createBatch, capture, finish: () => Promise.all(tasks) };
}
afterEach(async () => {
  vi.unstubAllGlobals();
  const { DB, LINE_CONTEXT_BUCKET } = testEnv();
  await DB.prepare("DELETE FROM line_context").run();
  const { objects } = await LINE_CONTEXT_BUCKET.list();
  if (objects.length)
    await LINE_CONTEXT_BUCKET.delete(objects.map((o) => o.key));
});

it("captures a signed batch once, preserving private bytes and queue triggers beyond five images", async () => {
  const { env, ctx, createBatch, finish } = setup();
  const bytes = new Uint8Array([255, 216, 0, 1, 255, 217]);
  const fetchImage = vi.fn(
    async () =>
      new Response(bytes, { headers: { "content-type": "image/jpeg" } }),
  );
  vi.stubGlobal("fetch", fetchImage);
  const now = Date.now();
  const mention = {
    mentionees: [{ index: 0, length: 4, type: "user", isSelf: true }],
  };
  const body = JSON.stringify({
    events: [
      {
        ...message("text", now),
        message: {
          type: "text",
          id: "text",
          text: "@bot",
          mention,
          quotedMessageId: "0",
        },
      },
      ...Array.from({ length: 6 }, (_, i) => message(String(i), now, "image")),
      {
        ...message("other", now, "image"),
        source: { ...source, groupId: "other" },
      },
    ],
  });
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode("secret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = btoa(
    String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.sign("HMAC", key, encoder.encode(body)),
      ),
    ),
  );
  const send = (sig: string) =>
    handleLineRoute(
      new Request("https://example.org/line/webhook", {
        method: "POST",
        body,
        headers: { "x-line-signature": sig },
      }),
      env,
      ctx,
    );
  expect((await send("bad")).status).toBe(401);
  expect(await readLineContext(env.DB, group)).toEqual([]);
  for (let i = 0; i < 2; i++) expect((await send(signature)).status).toBe(200);
  await finish();
  expect(createBatch).toHaveBeenCalledWith(
    expect.arrayContaining([
      expect.objectContaining({
        params: expect.objectContaining({
          event: expect.objectContaining({ type: "queue-trigger" }),
        }),
      }),
    ]),
  );
  expect(fetchImage).toHaveBeenCalledTimes(6);
  expect(fetchImage).toHaveBeenCalledWith(
    "https://api-data.line.me/v2/bot/message/0/content",
    expect.objectContaining({ redirect: "manual" }),
  );
  const rows = await readLineContext(env.DB, group);
  expect(rows).toHaveLength(7);
  expect(rows).toContainEqual(
    expect.objectContaining({
      mention,
      userId: "U1",
      quotedMessageId: "0",
      text: "@bot",
    }),
  );
  expect(await readLineContext(env.DB, "other")).toEqual([]);
  expect((await env.LINE_CONTEXT_BUCKET.list()).objects).toHaveLength(6);
  for (const row of rows.filter((r) => r.type === "image")) {
    expect(
      await (await env.LINE_CONTEXT_BUCKET.get(row.imageKey!))!.arrayBuffer(),
    ).toEqual(bytes.buffer);
    expect(await env.IMAGES_BUCKET.get(row.imageKey!)).toBeNull();
  }
  await handleScheduled(env, "* * * * *", {
    now: () => new Date(now + 24 * hour),
  });
  expect((await env.LINE_CONTEXT_BUCKET.list()).objects).toHaveLength(0);
  expect(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM line_context").first("n"),
  ).toBe(0);
});

it("limits recent history, isolates quotes and expires from original time even on redelivery", async () => {
  const { env, capture } = setup();
  const now = Date.now();
  const old = now - 23 * hour;
  await capture(
    message("old", old),
    message("old", now),
    message("edge", now - 2 * hour),
    message("outside", now - 2 * hour - 1),
  );
  expect(
    (await readLineContext(env.DB, group, undefined, now)).map((r) => r.id),
  ).toEqual(["edge"]);
  expect(await readLineContext(env.DB, "other", "old", now)).toEqual([]);
  await capture(
    ...Array.from({ length: 32 }, (_, i) => message(String(i), now - 32 + i)),
  );
  const recent = await readLineContext(env.DB, group, "31", now);
  expect(recent).toHaveLength(30);
  expect(recent[0]?.id).toBe("2");
  expect(
    await readLineContext(env.DB, group, "old", now + hour - 1),
  ).toHaveLength(31);
  expect(await readLineContext(env.DB, group, "old", now + hour)).toHaveLength(
    30,
  );
  expect(await draftSourcesValid(env.DB, group, ["old"], now + hour)).toBe(
    false,
  );
});

it("invalidates dependent drafts immediately and blocks late downloads and replays", async () => {
  const { env, capture, finish } = setup();
  let release!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fetchImage = vi.fn(() => pending);
  vi.stubGlobal("fetch", fetchImage);
  const image = message("photo", Date.now(), "image");
  await capture(image, message("keep", Date.now()));
  await vi.waitFor(() => expect(fetchImage).toHaveBeenCalledOnce());
  expect(await draftSourcesValid(env.DB, group, ["photo", "keep"])).toBe(true);
  await capture(unsend("photo"), unsend("future"));
  expect(await draftSourcesValid(env.DB, group, ["photo", "keep"])).toBe(false);
  expect(await draftSourcesValid(env.DB, group, ["keep"])).toBe(true);
  release(new Response("late"));
  await finish();
  await capture(image, message("future", Date.now(), "image"));
  await finish();
  expect(fetchImage).toHaveBeenCalledOnce();
  expect((await env.LINE_CONTEXT_BUCKET.list()).objects).toHaveLength(0);
  expect(
    (await readLineContext(env.DB, group, "photo")).map((r) => r.id),
  ).toEqual(["keep"]);
});

it("retries transient failures on schedule and removes a completed image on unsend", async () => {
  const { env, capture, finish } = setup();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response("ok")),
  );
  await capture(message("retry", Date.now(), "image"));
  await finish();
  expect((await readLineContext(env.DB, group))[0]?.imageKey).toBeNull();
  await handleScheduled(env, "* * * * *", {
    now: () => new Date(Date.now() + 180000),
  });
  expect((await env.LINE_CONTEXT_BUCKET.list()).objects).toHaveLength(1);
  await capture(unsend("retry"));
  expect((await env.LINE_CONTEXT_BUCKET.list()).objects).toHaveLength(0);
});

it("deletes an object when unsend wins during the R2 write", async () => {
  const { env, capture, finish } = setup();
  const bucket = env.LINE_CONTEXT_BUCKET;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("late")),
  );
  env.LINE_CONTEXT_BUCKET = {
    async put(key: string, value: ReadableStream) {
      await capture(unsend("writing"));
      return bucket.put(key, value);
    },
    delete: bucket.delete.bind(bucket),
  } as R2Bucket;
  await capture(message("writing", Date.now(), "image"));
  await finish();
  expect((await bucket.list()).objects).toHaveLength(0);
  expect(await readLineContext(env.DB, group)).toEqual([]);
});

it("does not retry a missing original or expose an empty object", async () => {
  const { env, capture, finish } = setup();
  const missing = vi.fn(async () => new Response(null, { status: 410 }));
  vi.stubGlobal("fetch", missing);
  await capture(message("gone", Date.now(), "image"));
  await finish();
  await handleScheduled(env, "* * * * *", {
    now: () => new Date(Date.now() + 180000),
  });
  expect(missing).toHaveBeenCalledOnce();
  expect((await readLineContext(env.DB, group))[0]?.imageKey).toBeNull();
});
