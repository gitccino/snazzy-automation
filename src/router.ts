import { handleLineIcon } from "./line/icons";
import type { Env } from "./env";
import { handleGetAsset } from "./routes/assets";
import { handleDocsRoute } from "./routes/docs";
import { handleLineRoute } from "./routes/line";
import { handleHealth } from "./routes/health";
import { handleBootstrapSequence, handleSetup } from "./routes/setup";
import { handleSettingsBootstrap } from "./routes/settings-bootstrap";
import { handleUploadTrigger } from "./routes/upload";
import { handleAdminLineErrorReport } from "./routes/admin-error-report";
import { handleImportOwnerResolution } from "./routes/import-owner-resolution";
import { handleUsage } from "./routes/usage";
import { verifyAdminBearer } from "./shared/admin-auth";

export async function routeRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (env.CONFIGURATION_MODE === "maintenance" && request.method === "POST" && (url.pathname === "/upload" || url.pathname === "/docs")) {
    if (!(await verifyAdminBearer(request, env.ADMIN_ROUTE_TOKEN))) return Response.json({ error: "unauthorized" }, { status: 401 });
    return Response.json({ error: "maintenance" }, { status: 503, headers: { "Retry-After": "60" } });
  }
  if (request.method === "GET" && url.pathname.startsWith("/line/icons/")) {
    return handleLineIcon(url.pathname);
  }
  if (request.method === "GET" && url.pathname.startsWith("/assets/")) {
    return handleGetAsset(request, env, { now: () => new Date() });
  }
  if (request.method === "POST" && url.pathname === "/upload") {
    if (!(await verifyAdminBearer(request, env.ADMIN_ROUTE_TOKEN))) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    return handleUploadTrigger(env, "admin");
  }
  if (request.method === "POST" && url.pathname === "/admin/import-owner-resolution") {
    return handleImportOwnerResolution(request, env);
  }
  if (request.method === "POST" && url.pathname === "/admin/line-error-report") {
    return handleAdminLineErrorReport(request, env);
  }
  if (request.method === "POST" && url.pathname === "/docs") {
    return handleDocsRoute(request, env);
  }
  if (request.method === "POST" && url.pathname === "/line/webhook") {
    return handleLineRoute(request, env, ctx);
  }
  if (request.method === "GET" && url.pathname === "/health") {
    return handleHealth(env);
  }
  if (request.method === "GET" && url.pathname === "/usage") {
    return handleUsage(request, env);
  }
  if (request.method === "GET" && url.pathname === "/setup") {
    return handleSetup(request, env);
  }
  if (request.method === "POST" && url.pathname === "/setup/bootstrap-sequence") {
    return handleBootstrapSequence(request, env);
  }
  if (request.method === "POST" && url.pathname === "/setup/settings-bootstrap") {
    return handleSettingsBootstrap(request, env);
  }
  return Response.json({ error: "not_found" }, { status: 404 });
}
