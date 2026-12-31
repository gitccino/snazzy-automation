import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../env";
import { manualUploadApi } from "./manual-api";

export class ManualUploadService extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    try {
      return await manualUploadApi(this.env, request);
    } catch {
      return Response.json({ error: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
    }
  }
}
