import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  detailSchema,
  recordsSnapshotSchema,
  revisionSchema,
  snapshotSchema,
  type DispatchSnapshot,
  type JobPatch,
} from "./dispatch-model";

const success = <T extends z.ZodType>(schema: T) =>
  z.object({ ok: z.literal(true), value: schema });
export class DispatchFailure extends Error {
  constructor(readonly status: number) {
    super(
      status === 409
        ? "งานนี้มีการเปลี่ยนแปลงแล้ว กรุณาโหลดข้อมูลล่าสุดก่อนแก้ไข"
        : status === 401 || status === 403
          ? "กรุณาเข้าสู่ระบบอีกครั้งเพื่อดูงานจัดส่ง"
          : "ไม่สามารถบันทึกได้ กรุณาลองอีกครั้ง",
    );
  }
}
export function useDispatch(endpoint = "/api/dispatch") {
  const endpointRef = useRef(endpoint);
  endpointRef.current = endpoint;
  const [snapshot, setSnapshot] = useState<DispatchSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");
  const control = useRef({ ready: false, refresh: async (_keepVisible?: boolean) => {} });
  const keepBoardDuringSave = useRef(false);
  useEffect(() => {
    let alive = true;
    let stream: EventSource | null = null;
    let open = false;
    let current: DispatchSnapshot | null = null;
    let expected: z.infer<typeof revisionSchema> | null = null;
    let generation = 0;
    let fetching = false;
    let snapshotRequest: AbortController | null = null;
    let lastContact = Date.now();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const block = () => {
      control.current.ready = false;
      if (alive) setConnected(false);
    };
    const refresh = async (keepVisible = false) => {
      const request = ++generation;
      snapshotRequest?.abort();
      snapshotRequest = new AbortController();
      fetching = true;
      if ((keepVisible || keepBoardDuringSave.current) && open && current) control.current.ready = false;
      else block();
      try {
        const endpoint = endpointRef.current;
        const response = await fetch(endpoint, {
          cache: "no-store",
          credentials: "same-origin",
          signal: snapshotRequest.signal,
        });
        if (!response.ok) throw new DispatchFailure(response.status);
        const schema = endpoint === "/api/dispatch" ? snapshotSchema : recordsSnapshotSchema;
        const { value } = success(schema).parse(await response.json());
        if (!alive || request !== generation || endpoint !== endpointRef.current) return;
        if (
          current &&
          value.scope === current.scope &&
          value.revision < current.revision
        )
          throw new Error("Old snapshot");
        if (
          expected &&
          (value.scope !== expected.scope ||
            value.revision < expected.revision ||
            value.day !== expected.day)
        )
          throw new Error("Snapshot not current");
        current = value;
        setError("");
        control.current.ready =
          open && expected !== null && document.visibilityState !== "hidden";
        if (control.current.ready) {
          const params = new URL(endpoint, window.location.origin).searchParams;
          setSnapshot(endpoint === "/api/dispatch" ? value : {
            ...value,
            recordsWindow: { page: Number(params.get("page") ?? 0), size: Number(params.get("size") ?? 20) },
          });
        }
        setConnected(control.current.ready);
      } catch (cause) {
        if (!alive || request !== generation) return;
        block();
        if (
          cause instanceof DispatchFailure &&
          (cause.status === 401 || cause.status === 403)
        )
          setError(cause.message);
        clearTimeout(retry);
        retry = setTimeout(() => {
          if (alive && open) void refresh();
        }, 2000);
      } finally {
        if (request === generation) fetching = false;
      }
    };
    const reconnect = () => {
      if (!alive) return;
      block();
      ++generation;
      snapshotRequest?.abort();
      fetching = false;
      stream?.close();
      open = false;
      expected = null;
      clearTimeout(retry);
      if (document.visibilityState === "hidden") return;
      const connection = new EventSource("/api/dispatch/events");
      stream = connection;
      stream.onopen = () => {
        if (stream !== connection || !alive) return;
        open = true;
        lastContact = Date.now();
        void refresh();
      };
      const event = (raw: MessageEvent<string>) => {
        if (stream !== connection || !alive) return;
        try {
          const value = revisionSchema.parse(JSON.parse(raw.data));
          lastContact = Date.now();
          if (
            expected &&
            value.scope === expected.scope &&
            (value.revision < expected.revision || value.day < expected.day)
          )
            return;
          const changed =
            !expected ||
            value.scope !== expected.scope ||
            value.revision !== expected.revision ||
            value.day !== expected.day;
          expected = value;
          if (
            (!fetching || changed) &&
            (!current ||
              value.scope !== current.scope ||
              value.revision !== current.revision ||
              value.day !== current.day ||
              !control.current.ready)
          )
            void refresh();
        } catch {
          reconnect();
        }
      };
      stream.addEventListener("revision", event);
      stream.addEventListener("heartbeat", event);
      stream.onerror = () => {
        if (stream !== connection || !alive) return;
        block();
        open = false;
        ++generation;
        snapshotRequest?.abort();
        fetching = false;
        stream?.close();
        clearTimeout(retry);
        retry = setTimeout(reconnect, 2000);
      };
      void refresh();
    };
    control.current.refresh = refresh;
    const visibility = () => reconnect();
    const offline = () => {
      block();
      open = false;
      ++generation;
      snapshotRequest?.abort();
      fetching = false;
      stream?.close();
    };
    window.addEventListener("online", reconnect);
    window.addEventListener("offline", offline);
    window.addEventListener("pageshow", reconnect);
    document.addEventListener("visibilitychange", visibility);
    const watchdog = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      if (open && Date.now() - lastContact > 3_000) reconnect();
    }, 1000);
    reconnect();
    return () => {
      alive = false;
      block();
      ++generation;
      snapshotRequest?.abort();
      fetching = false;
      stream?.close();
      clearTimeout(retry);
      clearInterval(watchdog);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", offline);
      window.removeEventListener("pageshow", reconnect);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  const previousEndpoint = useRef(endpoint);
  useEffect(() => {
    if (previousEndpoint.current === endpoint) return;
    previousEndpoint.current = endpoint;
    void control.current.refresh(true);
  }, [endpoint]);
  const detail = async (id: string) => {
    if (!control.current.ready) throw new DispatchFailure(503);
    const response = await fetch(`/api/dispatch/${encodeURIComponent(id)}`, {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (!response.ok) throw new DispatchFailure(response.status);
    const { value } = success(detailSchema).parse(await response.json());
    if (!control.current.ready) throw new DispatchFailure(503);
    return value;
  };
  const update = async (id: string, patch: JobPatch, keepBoard = false) => {
    if (!control.current.ready) throw new DispatchFailure(503);
    keepBoardDuringSave.current = keepBoard;
    try {
      const response = await fetch(`/api/dispatch/${encodeURIComponent(id)}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!response.ok) {
        void control.current.refresh();
        throw new DispatchFailure(response.status);
      }
      success(z.null()).parse(await response.json());
      await control.current.refresh();
    } finally {
      keepBoardDuringSave.current = false;
    }
  };
  return {
    snapshot,
    connected,
    error,
    detail,
    update,
    isReady: () => control.current.ready,
  };
}
