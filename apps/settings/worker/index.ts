import { accessIdentity, type AccessEnv, type AccessIdentity } from "./access";
import { api, json, type ApiEnv } from "./api";
import { dispatchApi, type DispatchEnv } from "./dispatch";
export interface Env extends AccessEnv, ApiEnv, DispatchEnv {
  ASSETS: Fetcher;
  MANUAL_UPLOAD_SERVICE?: Fetcher;
  UPLOAD_ALLOWED_SUBJECTS?: string;
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    const dispatchPage = ["/dispatch", "/dispatch/", "/dispatch/records", "/dispatch/records/"].includes(path);
    const dispatchEndpoint = path === "/api/dispatch" || path.startsWith("/api/dispatch/");
    const uploadPage = /^\/upload\/[a-f0-9-]{36}\/?$/.test(path);
    const uploadEndpoint = path === "/api/upload" || path.startsWith("/api/upload/");
    let identity: AccessIdentity;
    try {
      identity = await accessIdentity(request, env);
    } catch {
      return json({ ok: false, code: "unauthorized" }, 401);
    }
    if (uploadPage || uploadEndpoint) {
      if (!env.UPLOAD_ALLOWED_SUBJECTS?.split(",").some(subject => subject.trim() === identity.id))
        return json({ error: "forbidden" }, 403);
      if (uploadEndpoint) {
        if (request.method !== "GET" && request.headers.get("Origin") !== env.SETTINGS_ORIGIN)
          return json({ error: "forbidden" }, 403);
        if (!env.MANUAL_UPLOAD_SERVICE) return json({ error: "unavailable" }, 503);
        const headers = new Headers();
        for (const name of ["Origin", "Content-Type"]) {
          const value = request.headers.get(name);
          if (value) headers.set(name, value);
        }
        return env.MANUAL_UPLOAD_SERVICE.fetch(new Request(request, { headers }));
      }
    }
    if (dispatchEndpoint) return dispatchApi(request, env, identity);
    const sharedAsset = path.startsWith("/assets/") || path.startsWith("/fonts/");
    const admins = env.SETTINGS_ADMIN_SUBJECTS;
    if (!dispatchPage && !uploadPage && !sharedAsset && admins !== undefined
      && !admins.split(",").some((id) => id.trim() === identity.id))
      return json({ ok: false, code: "forbidden" }, 403);
    if (path.startsWith("/api/"))
      return api(request, env);
    const asset = await env.ASSETS.fetch(dispatchPage || uploadPage
      ? new Request(new URL("/", request.url), request)
      : request);
    const response = new Response(asset.body, asset);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Referrer-Policy", "same-origin");
    response.headers.set(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:${uploadPage ? ' https://*.airtableusercontent.com' : ''}; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    return response;
  },
};
