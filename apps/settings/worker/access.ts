import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
export interface AccessEnv {
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  SETTINGS_ADMIN_SUBJECTS?: string;
  SETTINGS_ORIGIN: string;
}
const keysByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export type AccessIdentity = { id: string; name: string; expiresAt: number };

export async function requireAccess(request: Request, env: AccessEnv, fetcher: typeof fetch = fetch): Promise<void> {
  await accessIdentity(request, env, fetcher);
}

export async function accessIdentity(
  request: Request,
  env: AccessEnv,
  fetcher?: typeof fetch,
): Promise<AccessIdentity> {
  const domain = env.ACCESS_TEAM_DOMAIN;
  if (
    !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(domain) ||
    !env.ACCESS_AUD ||
    new URL(request.url).origin !== env.SETTINGS_ORIGIN
  )
    throw new Error("unauthorized");
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) throw new Error("unauthorized");
  const issuer = `https://${domain}`;
  const url = new URL(`${issuer}/cdn-cgi/access/certs`);
  let keys = fetcher ? undefined : keysByIssuer.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(url, { [customFetch]: fetcher ?? fetch });
    if (!fetcher) keysByIssuer.set(issuer, keys);
  }
  const { payload } = await jwtVerify(
    token,
    keys,
    {
      issuer,
      audience: env.ACCESS_AUD,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "sub"],
    },
  );
  if (!payload.sub || typeof payload.exp !== "number") throw new Error("unauthorized");
  const email = typeof payload.email === "string" ? payload.email : "";
  return { id: payload.sub, name: email.split("@")[0] || "Staff", expiresAt: payload.exp * 1000 };
}
