import { expect, it, vi } from "vitest";
import staff from "../../apps/settings/worker/index";
import { DispatchService } from "../../src/messenger/dispatch-entrypoint";
import type { Env } from "../../src/env";
import { createTestEnv, testEnv } from "../helpers/env";

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
async function accessToken() {
  const keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in keys)) throw new Error("Expected an RSA key pair");
  const encoder = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const header = encode(encoder.encode(JSON.stringify({ alg: "RS256", kid: "fixture" })));
  const claims = encode(encoder.encode(JSON.stringify({
    iss: "https://dispatch-fixture.cloudflareaccess.com", aud: "dispatch-audience",
    iat: now, exp: now + 120, sub: "staff-id", email: "dispatch.fixture@example.invalid",
  })));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, encoder.encode(`${header}.${claims}`));
  const jwk = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
  return { token: `${header}.${claims}.${encode(new Uint8Array(signature))}`, jwk };
}

it("serves the live D1 board and protected job details through the staff Worker", async () => {
  const { token, jwk } = await accessToken();
  const external = vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
    expect(String(request)).toBe("https://dispatch-fixture.cloudflareaccess.com/cdn-cgi/access/certs");
    return Response.json({ keys: [jwk] });
  });
  try {
    const automation = { ...testEnv(), ...createTestEnv(), CONFIGURATION_MODE: "legacy", ENVIRONMENT: "local" } as Env;
    const dispatch = Object.assign(Object.create(DispatchService.prototype), { env: automation }) as DispatchService;
    const origin = "https://staff.example.invalid";
    const env = {
      ACCESS_TEAM_DOMAIN: "dispatch-fixture.cloudflareaccess.com",
      ACCESS_AUD: "dispatch-audience",
      SETTINGS_ORIGIN: origin,
      DISPATCH_SERVICE: dispatch,
      SETTINGS_ADMIN_SUBJECTS: "another-user",
      ASSETS: { fetch(request: Request) {
        expect(new URL(request.url).pathname).toBe("/");
        return Promise.resolve(new Response("dispatch shell", { headers: { "Content-Type": "text/html" } }));
      } },
    } as unknown as Parameters<typeof staff.fetch>[1];
    const request = (path = "", init: RequestInit = {}, authorized = true) => {
      const headers = new Headers(init.headers);
      if (authorized) headers.set("Cf-Access-Jwt-Assertion", token);
      return staff.fetch(new Request(origin + "/api/dispatch" + path, { ...init, headers }), env);
    };
    await automation.DB.prepare("UPDATE dispatch_meta SET active = 1 WHERE id = 1").run();
    for (const [id, group] of [["public-job", "CtestGroup"], ["other-job", "Cother"]]) {
      await automation.DB.prepare(`INSERT INTO dispatch_jobs (
         id,product_record_id,product_id,method_id,delivery_day,schedule_type,registered_at,
         submitter_user_id,submitter_name,source_group_id,source_message_id,source_event_id,original_text
         ) VALUES (?, 'test-product','A-120','jt', '2026-12-04', 'Unscheduled', '2026-12-04T15:00:00Z', 'Utest', 'Synthetic submitter', ?, ?, ?, 'synthetic private address')`)
        .bind(id, group, "message-" + id, "event-" + id).run();
    }
    expect((await request("", {}, false)).status).toBe(401);
    for (const path of ["/", "/api/settings", "/api/settings/export", "/api/settings/sections/line"]) {
      const restricted = new Request(origin + path, { headers: { "Cf-Access-Jwt-Assertion": token } });
      expect((await staff.fetch(restricted, env)).status).toBe(403);
    }
    for (const path of ["/dispatch", "/dispatch/", "/dispatch/records", "/dispatch/records/"]) {
      const page = await staff.fetch(new Request(origin + path, { headers: { "Cf-Access-Jwt-Assertion": token } }), env);
      expect(page.status).toBe(200);
      expect(await page.text()).toBe("dispatch shell");
    }
    const maintenance = Object.assign(Object.create(DispatchService.prototype), {
      env: { ...automation, CONFIGURATION_MODE: "maintenance" },
    }) as DispatchService;
    expect(await maintenance.board()).toEqual({ ok: false, code: "dispatch_unavailable" });
    const board = await request();
    expect(board.status).toBe(200);
    expect(board.headers.get("cache-control")).toBe("no-store");
    const overview = await board.json<{ value: { revision: number; jobs: { id: string }[] } }>();
    expect(overview.value.jobs.map((job) => job.id)).toEqual(["public-job"]);
    expect(JSON.stringify(overview)).not.toContain("synthetic private address");
    await automation.DB.prepare(`INSERT INTO dispatch_jobs (
         id,product_record_id,product_id,method_id,stage,delivery_day,schedule_type,registered_at,
         submitter_user_id,submitter_name,source_group_id,source_message_id,source_event_id,completed_at
         ) VALUES ('historic-job','historical-product','A-019','ems','sent','2020-01-02',
           'Unscheduled','2020-01-02T10:00:00Z','Utest','Synthetic submitter','CtestGroup',
           'historical-message','historical-event','2020-01-02T12:00:00Z')`).run();
    expect((await request("/records", {}, false)).status).toBe(401);
    expect((await request("/records?sort=original_text")).status).toBe(400);
    expect((await request("/records?day=2026-02-30")).status).toBe(400);
    expect(await (await request("/records?size=1")).json()).toMatchObject({
      value: { total: 2, jobs: [{ id: "public-job" }] },
    });
    expect(await (await request("/records?size=1&page=1")).json()).toMatchObject({
      value: { total: 2, jobs: [{ id: "historic-job", completedAt: "2020-01-02T12:00:00Z" }] },
    });
    expect(await (await request("/records?size=1&q=a-019&stage=sent&day=2020-01-02&method=ems")).json()).toMatchObject({
      value: { total: 1, jobs: [{ id: "historic-job" }] },
    });
    expect(await (await request("/records?method=jt&stage=sent")).json()).toMatchObject({
      value: { total: 0, jobs: [] },
    });
    expect(await (await request("/records?q=%25")).json()).toMatchObject({
      value: { total: 0, jobs: [] },
    });
    expect(await (await request("/records?size=1&sort=recordedAt&direction=asc")).json()).toMatchObject({
      value: { total: 2, jobs: [{ id: "historic-job" }] },
    });
    const currentRevision = (await (await request()).json<{ value: { revision: number } }>()).value.revision;
    expect((await request("/other-job")).status).toBe(404);
    expect(await (await request("/public-job")).json()).toMatchObject({
      value: { originalText: "synthetic private address", stage: "waiting" },
    });
    const patch = { method: "PATCH", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ version: 1, stage: "preparing" }) };
    expect((await request("/public-job", { ...patch, headers: { ...patch.headers, Origin: "https://untrusted.invalid" } })).status).toBe(403);
    const stream = await request("/events");
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toContain(`"revision":${currentRevision}`);
    const claims = await Promise.all([request("/public-job", patch), request("/public-job", patch)]);
    expect(claims.map((response) => response.status).sort()).toEqual([200, 409]);
    let signal = "";
    for (let attempt = 0; attempt < 3 && !signal.includes(`"revision":${currentRevision + 1}`); attempt++) {
      signal += decoder.decode((await reader.read()).value);
    }
    await reader.cancel();
    expect(signal).toContain(`"revision":${currentRevision + 1}`);
    expect(await (await request("/public-job")).json()).toMatchObject({
      value: { stage: "preparing", claimedBy: "dispatch.fixture", version: 2 },
    });
    const move = (version: number, stage: string) => request("/public-job", {
      ...patch, body: JSON.stringify({ version, stage }),
    });
    expect((await move(2, "waiting")).status).toBe(200);
    expect((await move(2, "waiting")).status).toBe(409);
    expect(await (await request("/public-job")).json()).toMatchObject({
      value: { stage: "waiting", claimedBy: null, version: 3 },
    });
    expect((await move(3, "unknown")).status).toBe(400);
    expect((await move(3, "waiting")).status).toBe(400);
    expect((await move(3, "sent")).status).toBe(200);
    expect(await (await request("/public-job")).json()).toMatchObject({
      value: { stage: "sent", claimedBy: "dispatch.fixture", version: 4 },
    });
    const completion = () => automation.DB.prepare(`SELECT stage, completed_at, completed_by_user_id, completed_by_name
      FROM dispatch_jobs WHERE id='public-job'`).first();
    expect(await completion()).toMatchObject({ stage: "sent", completed_by_user_id: "staff-id" });
    expect((await move(4, "preparing")).status).toBe(200);
    expect(await completion()).toEqual({
      stage: "preparing", completed_at: null, completed_by_user_id: null, completed_by_name: null,
    });
    expect(await (await request("/public-job")).json()).toMatchObject({
      value: { stage: "preparing", claimedBy: "dispatch.fixture", version: 5 },
    });
  } finally {
    external.mockRestore();
  }
}, 12000);
