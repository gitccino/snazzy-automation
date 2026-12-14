import { accessIdentity, type AccessEnv, type AccessIdentity } from "./access";
import { api, json, type ApiEnv } from "./api";
import { dispatchApi, type DispatchEnv } from "./dispatch";
export interface Env extends AccessEnv, ApiEnv, DispatchEnv {
  ASSETS: Fetcher;
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    const dispatchPage = ["/dispatch", "/dispatch/", "/dispatch/records", "/dispatch/records/"].includes(path);
    const dispatchEndpoint = path === "/api/dispatch" || path.startsWith("/api/dispatch/");
    let identity: AccessIdentity;
    try {
      identity = await accessIdentity(request, env);
    } catch {
      return json({ ok: false, code: "unauthorized" }, 401);
    }
    if (dispatchEndpoint) return dispatchApi(request, env, identity);
    const sharedAsset = path.startsWith("/assets/") || path.startsWith("/fonts/");
    const admins = env.SETTINGS_ADMIN_SUBJECTS;
    if (!dispatchPage && !sharedAsset && admins !== undefined
      && !admins.split(",").some((id) => id.trim() === identity.id))
      return json({ ok: false, code: "forbidden" }, 403);
    if (path.startsWith("/api/"))
      return api(request, env);
    const asset = await env.ASSETS.fetch(dispatchPage
      ? new Request(new URL("/", request.url), request)
      : request);
    const response = new Response(asset.body, asset);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Referrer-Policy", "same-origin");
    response.headers.set(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    return response;
  },
};
