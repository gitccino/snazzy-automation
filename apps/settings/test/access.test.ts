// @vitest-environment node
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { expect, it } from "vitest";
import { requireAccess } from "../worker/access";
it("verifies signed Access JWTs and rejects absent, forged, expired, wrong-audience and wrong-issuer tokens", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    kid: "test",
    alg: "RS256",
    use: "sig",
  };
  const env = {
    ACCESS_TEAM_DOMAIN: "snazzy-test.cloudflareaccess.com",
    ACCESS_AUD: "settings-audience",
    SETTINGS_ORIGIN: "https://settings.example",
  };
  const fetcher: typeof fetch = async (input) => {
    expect(String(input)).toBe(
      "https://snazzy-test.cloudflareaccess.com/cdn-cgi/access/certs",
    );
    return Response.json({ keys: [key] });
  };
  const sign = (
    aud = env.ACCESS_AUD,
    iss = `https://${env.ACCESS_TEAM_DOMAIN}`,
    expiration = "1h",
  ) =>
    new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuedAt()
      .setSubject("test-user")
      .setIssuer(iss)
      .setAudience(aud)
      .setExpirationTime(expiration)
      .sign(privateKey);
  const request = (token?: string) =>
    new Request("https://settings.example/api/settings", {
      headers: token ? { "Cf-Access-Jwt-Assertion": token } : {},
    });
  await expect(
    requireAccess(request(await sign()), env, fetcher),
  ).resolves.toBeUndefined();
  for (const token of [
    undefined,
    "forged",
    await sign("old-admin-audience"),
    await sign(env.ACCESS_AUD, "https://wrong.cloudflareaccess.com"),
    await sign(env.ACCESS_AUD, `https://${env.ACCESS_TEAM_DOMAIN}`, "-1h"),
  ])
    await expect(requireAccess(request(token), env, fetcher)).rejects.toThrow();
});

it("rejects signed-out album actions before calling the automation Worker", async () => {
  const { default: worker } = await import("../worker/index");
  const env = {
    ACCESS_TEAM_DOMAIN: "snazzy-test.cloudflareaccess.com",
    ACCESS_AUD: "settings-audience",
    SETTINGS_ORIGIN: "https://settings.example",
  } as Parameters<typeof worker.fetch>[1];
  for (const action of ["inspect", "edit", "switch", "cutoff"]) {
    const res = await worker.fetch(new Request(`https://settings.example/api/settings/icloud-albums/${action}`, {
      method: "POST", headers: { origin: env.SETTINGS_ORIGIN, "content-type": "application/json" }, body: "{}",
    }), env);
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ ok: false, code: "unauthorized" });
  }
});

it("requires the upload allowlist and same-origin writes before forwarding a batch request", async () => {
  const { default: worker } = await import("../worker/index");
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = { ...(await exportJWK(publicKey)), kid: "upload", alg: "RS256" };
  const domain = "synthetic-upload.cloudflareaccess.com";
  const issuer = `https://${domain}`;
  const origin = "https://upload.example";
  const audience = "synthetic-upload";
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "upload" }).setIssuedAt().setExpirationTime("1h")
    .setIssuer(issuer).setAudience(audience).setSubject("upload-editor").sign(privateKey);
  const { vi } = await import("vitest");
  const keys = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    expect(String(input)).toBe(`${issuer}/cdn-cgi/access/certs`);
    return Response.json({ keys: [key] });
  });
  const forward = vi.fn(async (request: Request) => {
    expect(request.headers.get("Cf-Access-Jwt-Assertion")).toBeNull();
    if (request.method === "POST") expect(await request.json()).toEqual({ action: "review" });
    return Response.json({ accepted: true });
  });
  const env = {
    ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: audience, SETTINGS_ORIGIN: origin,
    SETTINGS_ADMIN_SUBJECTS: "settings-admin",
    MANUAL_UPLOAD_SERVICE: { fetch: forward },
  } as unknown as Parameters<typeof worker.fetch>[1];
  const batch = `${origin}/api/upload/12121212-1212-1212-1212-121212121212`;
  const request = (authorized: boolean, writeOrigin?: string) => new Request(batch, {
    method: writeOrigin ? "POST" : "GET",
    ...(writeOrigin ? { body: JSON.stringify({ action: "review" }) } : {}),
    headers: {
      ...(authorized ? { "Cf-Access-Jwt-Assertion": token } : {}),
      ...(writeOrigin ? { Origin: writeOrigin } : {}),
    },
  });
  try {
    expect((await worker.fetch(request(false), env)).status).toBe(401);
    expect((await worker.fetch(request(true), env)).status).toBe(403);
    env.UPLOAD_ALLOWED_SUBJECTS = "upload-editor";
    expect((await worker.fetch(request(true, "https://foreign.example"), env)).status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
    expect((await worker.fetch(request(true), env)).status).toBe(200);
    expect((await worker.fetch(request(true, origin), env)).status).toBe(200);
    env.UPLOAD_ALLOWED_SUBJECTS = "";
    expect((await worker.fetch(request(true), env)).status).toBe(403);
    expect((await worker.fetch(request(true, origin), env)).status).toBe(403);
    expect(forward).toHaveBeenCalledTimes(2);
  } finally {
    keys.mockRestore();
  }
});
