import type { DispatchService } from "../../../src/messenger/dispatch-entrypoint";
import type { AccessIdentity } from "./access";
import { json } from "./api";

export interface DispatchEnv {
  DISPATCH_SERVICE: Pick<DispatchService, "board" | "revision" | "detail" | "edit" | "records">;
  SETTINGS_ORIGIN: string;
}

const statuses: Record<string, number> = {
  conflict: 409,
  not_found: 404,
  invalid: 400,
  dispatch_unavailable: 503,
};

function result(value: { ok: boolean; code?: string }) {
  return json(value, value.ok ? 200 : (statuses[value.code ?? ""] ?? 500));
}

function revisionStream(service: DispatchEnv["DISPATCH_SERVICE"], expiresAt: number) {
  // Read only the D1 revision; the browser fetches cards after a change or reconnect.
  const encoder = new TextEncoder();
  let previous: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tick: (() => void) | undefined;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (previous !== undefined) {
        await new Promise<void>((resolve) => {
          tick = resolve;
          timer = setTimeout(resolve, 850);
        });
      }
      if (cancelled) return;
      if (Date.now() >= expiresAt) {
        controller.close();
        return;
      }
      try {
        const response = await service.revision();
        if (cancelled) return;
        if (!response.ok || Date.now() >= expiresAt) {
          controller.close();
          return;
        }
        const payload = JSON.stringify(response.value);
        const type = payload === previous ? "heartbeat" : "revision";
        previous = payload;
        controller.enqueue(encoder.encode(`event: ${type}\ndata: ${payload}\n\n`));
      } catch {
        if (!cancelled) controller.close();
      }
    },
    cancel() {
      cancelled = true;
      clearTimeout(timer);
      tick?.();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function readEdit(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("missing body");
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(body + decoder.decode());
    size += value.byteLength;
    if (size > 8192) {
      await reader.cancel();
      throw new Error("body limit");
    }
    body += decoder.decode(value, { stream: true });
  }
}

export async function dispatchApi(request: Request, env: DispatchEnv, identity: AccessIdentity) {
  const { pathname: path, searchParams } = new URL(request.url);
  const service = env.DISPATCH_SERVICE;
  try {
    if (request.method === "GET" && path === "/api/dispatch/events")
      return revisionStream(service, identity.expiresAt);
    if (request.method === "GET" && path === "/api/dispatch")
      return result(await service.board());
    if (request.method === "GET" && path === "/api/dispatch/records")
      return result(await service.records({
        search: searchParams.get("q") ?? undefined,
        day: searchParams.get("day") ?? undefined,
        methods: searchParams.getAll("method"),
        stages: searchParams.getAll("stage"),
        sort: searchParams.get("sort") ?? undefined,
        direction: searchParams.get("direction") ?? undefined,
        page: searchParams.get("page") ?? undefined,
        size: searchParams.get("size") ?? undefined,
      }));
    const match = /^\/api\/dispatch\/([A-Za-z0-9_-]{1,150})$/.exec(path);
    if (!match) return result({ ok: false, code: "not_found" });
    const id = match[1]!;
    if (request.method === "GET") return result(await service.detail(id));
    if (request.method !== "PATCH") return result({ ok: false, code: "not_found" });
    if (request.headers.get("Origin") !== env.SETTINGS_ORIGIN)
      return json({ ok: false, code: "forbidden" }, 403);
    if (request.headers.get("Content-Type")?.split(";")[0]?.trim() !== "application/json")
      return result({ ok: false, code: "invalid" });
    const input = await readEdit(request).catch(() => undefined);
    if (input === undefined) return result({ ok: false, code: "invalid" });
    return result(await service.edit(id, input, { id: identity.id, name: identity.name }));
  } catch {
    return result({ ok: false, code: "dispatch_unavailable" });
  }
}
