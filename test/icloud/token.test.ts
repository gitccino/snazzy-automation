import { describe, expect, it } from "vitest";
import { discoverHost } from "../../src/icloud/token";
import { createScriptedFetcher } from "../helpers/fakes";

describe("discoverHost", () => {
  it("uses the default host when the first response succeeds directly", async () => {
    const { fetcher, calls } = createScriptedFetcher([{ status: 200, body: '{"photos":[]}' }]);
    const result = await discoverHost("TOKEN-ABC", fetcher);
    expect(result.host).toBe("p01-sharedstreams.icloud.com");
    expect(result.attempts).toBe(1);
    expect(result.response.bodyUsed).toBe(false);
    expect(await result.response.json()).toEqual({ photos: [] });
    expect(calls).toEqual([{
      input: "https://p01-sharedstreams.icloud.com/TOKEN-ABC/sharedstreams/webstream",
      init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ streamCtag: null }) },
    }]);
  });

  it("retries once against the host named by X-Apple-MMe-Host when redirected", async () => {
    const { fetcher, calls } = createScriptedFetcher([
      { status: 330, headers: { "x-apple-mme-host": "p07-sharedstreams.icloud.com" } },
      { status: 200, body: '{"photos":[]}' },
    ]);
    const result = await discoverHost("TOKEN-ABC", fetcher);
    expect(result.host).toBe("p07-sharedstreams.icloud.com");
    expect(result.attempts).toBe(2);
    expect(result.response.bodyUsed).toBe(false);
    expect(await result.response.json()).toEqual({ photos: [] });
    expect(calls).toEqual([
      {
        input: "https://p01-sharedstreams.icloud.com/TOKEN-ABC/sharedstreams/webstream",
        init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ streamCtag: null }) },
      },
      {
        input: "https://p07-sharedstreams.icloud.com/TOKEN-ABC/sharedstreams/webstream",
        init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ streamCtag: null }) },
      },
    ]);
  });

  it("throws a non-retryable OperationalError when redirected without a target host", async () => {
    const { fetcher } = createScriptedFetcher([{ status: 330, headers: {} }]);
    await expect(discoverHost("TOKEN-ABC", fetcher)).rejects.toMatchObject({
      code: "ICLOUD_HOST_DISCOVERY_FAILED",
      retryable: false,
    });
  });

  it.each([
    { status: 404, code: "HTTP_4XX", retryable: false },
    { status: 429, code: "HTTP_429", retryable: true },
    { status: 500, code: "HTTP_5XX", retryable: true },
  ])("preserves $code classification and redaction on both host paths", async ({ status, code, retryable }) => {
    for (const redirect of [false, true]) {
      const { fetcher, calls } = createScriptedFetcher([
        redirect
          ? { status: 330, headers: { "x-apple-mme-host": "p07-sharedstreams.icloud.com" } }
          : { status },
        { status },
      ]);

      await expect(discoverHost("SUPER-SECRET-TOKEN", fetcher)).rejects.toMatchObject({
        code,
        retryable,
        message: expect.not.stringContaining("SUPER-SECRET-TOKEN"),
      });
      expect(calls.map(({ input }) => input)).toEqual([
        "https://p01-sharedstreams.icloud.com/SUPER-SECRET-TOKEN/sharedstreams/webstream",
        `https://${redirect ? "p07" : "p01"}-sharedstreams.icloud.com/SUPER-SECRET-TOKEN/sharedstreams/webstream`,
      ]);
      expect(calls[1]!.init).toEqual(redirect
        ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ streamCtag: null }) }
        : { method: "POST" });
    }
  });
});
