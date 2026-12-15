import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AIRTABLE_READ_ATTEMPT_MS,
  createLineCommandFetch,
  createOneShotProviderFetch,
  PREPARATION_BUDGET_MS,
} from "../../src/line/provider-fetch";
import { commandFailureReply, commandProcessingFailureText, commandTransientReadFailureText } from "../../src/line/messages";
import {
  CommandPreparationFailure,
  OperationalError,
  ProviderFailure,
  possibleWriteFailure,
  prewriteFailure,
} from "../../src/shared/errors";

const AIRTABLE_URL = "https://api.airtable.com/v0/appTest/tblProducts?filterByFormula=%7BProduct%20ID%7D%3D%22A-13179%22";
const LINE_PROFILE_URL = "https://api.line.me/v2/bot/group/Cgroup/member/Uuser";
const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createLineCommandFetch", () => {
  it("completes a slow 18s post-idle Airtable GET in one attempt without timing out at 15s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
    let calls = 0;
    const rawFetch: typeof fetch = (_input, init) => {
      calls += 1;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ records: [] })), 18_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    };

    const scoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-slow-cold", commandType: "search" },
      rawFetch,
    );

    const promise = scoped(AIRTABLE_URL);
    await vi.advanceTimersByTimeAsync(18_000);
    const response = await promise;
    expect(calls).toBe(1);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ records: [] });
  });

  it("aborts a hung Airtable GET at 20s and recovers on the warm retry inside the 38s budget", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:04.000Z"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const rawFetch: typeof fetch = (_input, init) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return new Promise((resolve) => {
        setTimeout(() => resolve(Response.json({ records: [{ id: "rec1" }] })), 1_000);
      });
    };

    const scoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-hung-cold", commandType: "soldout" },
      rawFetch,
    );

    const promise = scoped(AIRTABLE_URL);
    await vi.advanceTimersByTimeAsync(AIRTABLE_READ_ATTEMPT_MS + 200 + 1_000);
    const response = await promise;
    expect(calls).toBe(2);
    await expect(response.json()).resolves.toEqual({ records: [{ id: "rec1" }] });
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it("allows a 3rd attempt after two fast 503 failures and caps slow timeouts at 2 attempts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    let fastCalls = 0;
    const fastFetch: typeof fetch = async () => {
      fastCalls += 1;
      if (fastCalls <= 2) return new Response("unavailable", { status: 503 });
      return Response.json({ ok: true });
    };
    const fastScoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-fast-503", commandType: "search" },
      fastFetch,
    );
    const fastPromise = fastScoped(AIRTABLE_URL);
    await vi.advanceTimersByTimeAsync(700);
    const fastResponse = await fastPromise;
    expect(fastCalls).toBe(3);
    expect(fastResponse.status).toBe(200);

    let slowCalls = 0;
    const slowFetch: typeof fetch = (_input, init) => {
      slowCalls += 1;
      return new Promise((_resolve, reject) => {
        const failTimer = setTimeout(() => reject(new TypeError("slow reset")), 3_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(failTimer);
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    };
    const slowScoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-slow-fail", commandType: "search" },
      slowFetch,
    );
    const slowPromise = slowScoped(AIRTABLE_URL).catch((err) => err);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await slowPromise;
    expect(slowCalls).toBe(2);
    expect(err).toBeInstanceOf(ProviderFailure);
    expect((err as ProviderFailure).facts.attempts).toBe(2);
  });

  it("retries when HTTP 200 headers arrive but the response body stalls until attempt timeout", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const rawFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "application/json", "content-length": "999" },
        });
      }
      return Response.json({ records: [{ id: "recRecovered" }] });
    };

    const scoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-body-stall", commandType: "search" },
      rawFetch,
    );
    const promise = scoped(AIRTABLE_URL);
    await vi.advanceTimersByTimeAsync(AIRTABLE_READ_ATTEMPT_MS + 300);
    const response = await promise;
    expect(calls).toBe(2);
    expect(response.headers.has("content-length")).toBe(false);
    await expect(response.json()).resolves.toEqual({ records: [{ id: "recRecovered" }] });
  });

  it("treats Airtable 429 PUBLIC_API_BILLING_LIMIT_EXCEEDED as permanent and respects 30s cooldown otherwise", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:01.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    let billingCalls = 0;
    const billingScoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-429-billing", commandType: "search" },
      async () => {
        billingCalls += 1;
        return Response.json({ error: { type: "PUBLIC_API_BILLING_LIMIT_EXCEEDED" } }, { status: 429 });
      },
    );
    const billingError = await billingScoped(AIRTABLE_URL).catch((err) => err);
    expect(billingCalls).toBe(1);
    expect(billingError).toBeInstanceOf(ProviderFailure);
    expect((billingError as ProviderFailure).retryable).toBe(false);
    expect((billingError as ProviderFailure).facts.cause).toMatchObject({
      kind: "http",
      status: 429,
      quotaExhausted: true,
    });

    let rateLimitCalls = 0;
    const rateScoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-429-rate", commandType: "search" },
      async () => {
        rateLimitCalls += 1;
        if (rateLimitCalls === 1) return Response.json({ error: { type: "RATE_LIMIT_REACHED" } }, { status: 429 });
        return Response.json({ records: [] });
      },
    );
    const ratePromise = rateScoped(AIRTABLE_URL);
    await vi.advanceTimersByTimeAsync(29_900);
    expect(rateLimitCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    const ok = await ratePromise;
    expect(rateLimitCalls).toBe(2);
    expect(ok.status).toBe(200);

    vi.setSystemTime(new Date("2026-12-15T12:00:15.000Z"));
    let lateCalls = 0;
    const lateScoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-429-late", commandType: "search" },
      async () => {
        lateCalls += 1;
        return Response.json({ error: { type: "RATE_LIMIT_REACHED" } }, { status: 429 });
      },
    );
    const lateError = await lateScoped(AIRTABLE_URL).catch((err) => err);
    expect(lateCalls).toBe(1);
    expect(lateError).toBeInstanceOf(ProviderFailure);
    expect((lateError as ProviderFailure).facts.cause).toMatchObject({ kind: "http", status: 429, quotaExhausted: false });
  });

  it("honors caller AbortSignal immediately including during backoff sleep", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const caller = new AbortController();
    let calls = 0;
    const scoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-abort", commandType: "mess-overview" },
      async () => {
        calls += 1;
        return new Response("bad gateway", { status: 502 });
      },
    );
    const promise = scoped(LINE_PROFILE_URL, { signal: caller.signal }).catch((err) => err);
    await vi.advanceTimersByTimeAsync(50);
    caller.abort();
    const err = await promise;
    expect(calls).toBe(1);
    expect(err).toBeInstanceOf(ProviderFailure);
    expect((err as ProviderFailure).facts.cause).toEqual({ kind: "caller_abort" });
    expect((err as ProviderFailure).retryable).toBe(false);
  });

  it("fails closed on invalid receivedAt without calling rawFetch", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const rawFetch = vi.fn<typeof fetch>();
    const scoped = createLineCommandFetch(
      { receivedAt: "not-a-timestamp", requestId: "req-bad-ts", commandType: "search" },
      rawFetch,
    );
    const err = await scoped(AIRTABLE_URL).catch((e) => e);
    expect(rawFetch).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(ProviderFailure);
    expect((err as ProviderFailure).facts.cause).toEqual({ kind: "command_deadline" });
  });

  it("sends PATCH/POST at most once, blocks redirects, and sets priorWriteInRun on subsequent failures", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let patchCalls = 0;
    let seenRedirect: RequestInit["redirect"];
    const rawFetch: typeof fetch = async (input, init) => {
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      seenRedirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
      if (method === "PATCH") {
        patchCalls += 1;
        return Response.json({ id: "rec1" });
      }
      throw new TypeError("connection dropped");
    };

    const scoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-write-guard", commandType: "postback-soldout" },
      rawFetch,
    );

    const patchRes = await scoped(AIRTABLE_URL, { method: "PATCH", body: JSON.stringify({ fields: {} }) });
    expect(patchRes.status).toBe(200);
    expect(patchCalls).toBe(1);
    expect(seenRedirect).toBe("manual");

    const readAfterWritePromise = scoped(AIRTABLE_URL).catch((err) => err);
    await vi.advanceTimersByTimeAsync(1_000);
    const readAfterWriteErr = await readAfterWritePromise;
    expect(readAfterWriteErr).toBeInstanceOf(ProviderFailure);
    expect((readAfterWriteErr as ProviderFailure).facts.priorWriteInRun).toBe(true);
    expect(prewriteFailure(readAfterWriteErr)).toBe(readAfterWriteErr);
  });

  it("does not clip LINE reply POST by the 38s preparation deadline and isolates LINE vs Airtable retry budgets", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    let lineCalls = 0;
    let airtableCalls = 0;
    const rawFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "api.line.me" && url.pathname.includes("/member/")) {
        lineCalls += 1;
        if (lineCalls <= 2) return new Response("error", { status: 502 });
        return Response.json({ userId: "U1", displayName: "K" });
      }
      if (url.hostname === "api.airtable.com") {
        airtableCalls += 1;
        if (airtableCalls === 1) return new Response("error", { status: 503 });
        return Response.json({ records: [] });
      }
      if (url.pathname === "/v2/bot/message/reply") {
        expect(init?.redirect).toBe("manual");
        return Response.json({});
      }
      throw new Error("unexpected");
    };

    const scoped = createLineCommandFetch(
      { receivedAt: "2026-12-15T12:00:00.000Z", requestId: "req-iso", commandType: "soldout" },
      rawFetch,
    );

    const profilePromise = scoped(LINE_PROFILE_URL);
    await vi.advanceTimersByTimeAsync(700);
    expect((await profilePromise).status).toBe(200);
    expect(lineCalls).toBe(3);

    const airtablePromise = scoped(AIRTABLE_URL);
    await vi.advanceTimersByTimeAsync(300);
    expect((await airtablePromise).status).toBe(200);
    expect(airtableCalls).toBe(2);

    vi.setSystemTime(new Date(Date.parse("2026-12-15T12:00:00.000Z") + PREPARATION_BUDGET_MS + 1_000));
    const replyRes = await scoped(LINE_REPLY_URL, { method: "POST", body: JSON.stringify({ replyToken: "t", messages: [] }) });
    expect(replyRes.status).toBe(200);
  });

  it("blocks 3xx redirects without retrying, uses workerd-valid RequestInit, and keeps logs free of tokens and URLs", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    const scoped = createLineCommandFetch(
      { receivedAt: new Date().toISOString(), requestId: "req-redirect", commandType: "search" },
      async (input, init) => {
        // Construct a real workerd Request to catch invalid RequestInit options like redirect:"error".
        const validated = new Request(input, init);
        expect(validated.redirect).toBe("manual");
        calls += 1;
        return new Response(null, {
          status: 307,
          headers: { location: "https://evil.example/steal?token=patSecret1234567890.abc" },
        });
      },
    );
    const err = await scoped(AIRTABLE_URL, { headers: { Authorization: "Bearer patSecret1234567890.abc" } }).catch((e) => e);
    expect(calls).toBe(1);
    expect(err).toBeInstanceOf(OperationalError);
    expect((err as OperationalError).code).toBe("provider_redirect_blocked");
    expect((err as OperationalError).retryable).toBe(false);
    const logged = errorSpy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(logged).not.toContain("patSecret");
    expect(logged).not.toContain("filterByFormula");
    expect(logged).not.toContain("evil.example");
  });

  it("keeps createOneShotProviderFetch single-attempt and maps guidance safely in commandFailureReply", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    const oneShot = createOneShotProviderFetch(async () => {
      calls += 1;
      throw new TypeError("socket closed");
    });
    const err = await oneShot(AIRTABLE_URL).catch((e) => e);
    expect(calls).toBe(1);
    expect(err).toBeInstanceOf(ProviderFailure);

    const nakedReply = commandFailureReply(err, { requestId: "req-1", commandType: "postback-soldout" });
    expect(nakedReply.text).toBe(commandProcessingFailureText);

    const prewrite = prewriteFailure(err);
    expect(prewrite).toBeInstanceOf(CommandPreparationFailure);
    const prewriteReply = commandFailureReply(prewrite, { requestId: "req-2", commandType: "search" });
    expect(prewriteReply.text).toBe(commandTransientReadFailureText);

    const downgraded = possibleWriteFailure(prewrite);
    expect(downgraded).toBeInstanceOf(CommandPreparationFailure);
    expect((downgraded as CommandPreparationFailure).guidance).toBe("check_write");
    const writeReply = commandFailureReply(downgraded, { requestId: "req-3", commandType: "postback-soldout" });
    expect(writeReply.text).toBe(commandProcessingFailureText);

    const preserved = possibleWriteFailure(err);
    expect(preserved).toBe(err);
    expect(prewriteFailure(preserved)).toBe(err);
    expect(commandFailureReply(preserved, { requestId: "req-4", commandType: "postback-soldout" }).text).toBe(
      commandProcessingFailureText,
    );
    expect(errorSpy).toHaveBeenCalled();
  });
});
