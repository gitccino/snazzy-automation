import {
  OperationalError,
  ProviderFailure,
  type ProviderFailureCause,
  type ProviderFailureFacts,
  type ProviderHost,
  type ProviderRequestEffect,
} from "../shared/errors";
import { createLogger, type LogFields } from "../shared/logger";

export const PREPARATION_BUDGET_MS = 38_000;
export const MUTATION_HARD_BUDGET_MS = 42_000;
export const AIRTABLE_READ_ATTEMPT_MS = 20_000;
export const LINE_READ_ATTEMPT_MS = 6_000;
export const MUTATION_ATTEMPT_MS = 18_000;
export const REPLY_SEND_ATTEMPT_MS = 15_000;
export const ONE_SHOT_ATTEMPT_MS = 15_000;
export const MIN_RETRY_RUNWAY_MS = 2_000;
export const FAST_FAILURE_THRESHOLD_MS = 2_000;

const AIRTABLE_429_COOLDOWN_MS = 30_000;
const RETRY_DELAYS_MS = [200, 400] as const;
const MAX_EXTRA_READS_PER_HOST = 2;
const MAX_JSON_INSPECT_BYTES = 16_384;

export interface CommandHttpContext {
  readonly receivedAt: string;
  readonly requestId: string;
  readonly commandType: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

const logger = createLogger({ component: "line_provider_http" });

function parseTargetUrl(input: RequestInfo | URL): URL | null {
  try {
    return new URL(input instanceof Request ? input.url : String(input));
  } catch {
    return null;
  }
}

function classifyHost(url: URL | null): ProviderHost {
  if (url?.origin === "https://api.airtable.com") return "api.airtable.com";
  if (url?.origin === "https://api.line.me") return "api.line.me";
  return "other";
}

function isLineReplySend(url: URL | null, method: string): boolean {
  return (
    url?.origin === "https://api.line.me" &&
    url.pathname === "/v2/bot/message/reply" &&
    method === "POST"
  );
}

function isReadMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

function parseRetryAfterMs(header: string | null, nowMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return null;
  return Math.max(0, parsedDate - nowMs);
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function collectCallerSignals(
  contextSignal: AbortSignal | undefined,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): AbortSignal[] {
  const signals: AbortSignal[] = [];
  if (contextSignal) signals.push(contextSignal);
  if (input instanceof Request && input.signal) signals.push(input.signal);
  if (init?.signal) signals.push(init.signal);
  return signals;
}

function anyAborted(signals: readonly AbortSignal[]): boolean {
  return signals.some((signal) => signal.aborted);
}

async function readBytesWithSignal(
  response: Response,
  signal: AbortSignal,
  maxBytes?: number,
): Promise<Uint8Array> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw new DOMException("Aborted", "AbortError");
  }
  if (maxBytes === undefined) {
    const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const onAbort = () => {
        void response.body?.cancel().catch(() => {});
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      response.arrayBuffer().then(
        (data) => {
          signal.removeEventListener("abort", onAbort);
          resolve(data);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
    return new Uint8Array(buffer);
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (total < maxBytes) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (total >= maxBytes) break;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function isAirtableBillingLimit429(
  response: Response,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const bytes = await readBytesWithSignal(response, signal, MAX_JSON_INSPECT_BYTES);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      error?: { type?: unknown };
    };
    return parsed?.error?.type === "PUBLIC_API_BILLING_LIMIT_EXCEEDED";
  } catch {
    return false;
  }
}

function rebuildBufferedResponse(response: Response, bytes: Uint8Array): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("etag");
  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function sleepAbortable(ms: number, signals: readonly AbortSignal[]): Promise<boolean> {
  if (anyAborted(signals)) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      for (const signal of signals) signal.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, ms);
    for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function buildFetchCall(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  method: string,
  enforceNoRedirect: boolean,
  signal: AbortSignal,
): [RequestInfo | URL, RequestInit | undefined] {
  // workerd rejects redirect:"error"; use "manual" and block 3xx responses explicitly.
  const redirect: RequestInit["redirect"] =
    enforceNoRedirect && init?.redirect === undefined ? "manual" : init?.redirect;
  if (!(input instanceof Request)) {
    return [
      input,
      {
        ...init,
        ...(redirect !== undefined ? { redirect } : {}),
        signal,
      },
    ];
  }
  if (isReadMethod(method)) {
    const headers =
      init?.headers !== undefined ? new Headers(init.headers) : new Headers(input.headers);
    return [
      input.url,
      {
        ...init,
        method,
        headers,
        ...(redirect !== undefined ? { redirect } : {}),
        signal,
      },
    ];
  }
  return [
    new Request(input, {
      ...init,
      ...(redirect !== undefined ? { redirect } : {}),
      signal,
    }),
    undefined,
  ];
}

function logFields(
  facts: ProviderFailureFacts,
  requestId: string,
  commandType: string,
  extra: LogFields = {},
): LogFields {
  return {
    requestId,
    commandType,
    host: facts.host,
    method: facts.method,
    effect: facts.effect,
    causeKind: facts.cause.kind,
    status: facts.cause.kind === "http" ? facts.cause.status : null,
    quotaExhausted: facts.cause.kind === "http" ? facts.cause.quotaExhausted : false,
    attempts: facts.attempts,
    elapsedMs: facts.elapsedMs,
    priorWriteInRun: facts.priorWriteInRun,
    ...extra,
  };
}

function classifyThrownError(
  error: unknown,
  abortReason: "caller" | "timeout" | null,
  callerSignals: readonly AbortSignal[],
): ProviderFailureCause {
  if (abortReason === "caller" || anyAborted(callerSignals)) {
    return { kind: "caller_abort" };
  }
  if (abortReason === "timeout" || (error instanceof Error && error.name === "TimeoutError")) {
    return { kind: "attempt_timeout" };
  }
  return { kind: "network" };
}

export function createLineCommandFetch(
  context: CommandHttpContext,
  rawFetch?: typeof fetch,
): typeof fetch {
  const now = context.now ?? (() => Date.now());
  const receiptMs = Date.parse(context.receivedAt);
  const validReceipt = Number.isFinite(receiptMs);
  const extraReadsLeft: Record<ProviderHost, number> = {
    "api.airtable.com": MAX_EXTRA_READS_PER_HOST,
    "api.line.me": MAX_EXTRA_READS_PER_HOST,
    other: 0,
  };
  let writeDispatched = false;

  return async (input, init) => {
    const startMs = now();
    const url = parseTargetUrl(input);
    const host = classifyHost(url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const read = isReadMethod(method);
    const lineReply = isLineReplySend(url, method);
    const allowlistedRead = read && host !== "other";
    const enforceNoRedirect = host !== "other";
    const callerSignals = collectCallerSignals(context.signal, input, init);
    const preSendEffect: ProviderRequestEffect = read ? "read" : "write_not_sent";

    if (!validReceipt) {
      const facts: ProviderFailureFacts = {
        host,
        method,
        effect: preSendEffect,
        cause: { kind: "command_deadline" },
        attempts: 0,
        elapsedMs: 0,
        priorWriteInRun: writeDispatched,
      };
      logger.error("Provider request refused: invalid receivedAt", logFields(facts, context.requestId, context.commandType));
      throw new ProviderFailure(facts);
    }

    if (anyAborted(callerSignals)) {
      const facts: ProviderFailureFacts = {
        host,
        method,
        effect: preSendEffect,
        cause: { kind: "caller_abort" },
        attempts: 0,
        elapsedMs: 0,
        priorWriteInRun: writeDispatched,
      };
      throw new ProviderFailure(facts);
    }

    if (!allowlistedRead) {
      let attemptTimeoutMs: number;
      if (lineReply) {
        attemptTimeoutMs = REPLY_SEND_ATTEMPT_MS;
      } else {
        const prepRemaining = receiptMs + PREPARATION_BUDGET_MS - now();
        if (prepRemaining <= 0) {
          const facts: ProviderFailureFacts = {
            host,
            method,
            effect: preSendEffect,
            cause: { kind: "command_deadline" },
            attempts: 0,
            elapsedMs: Math.max(0, now() - startMs),
            priorWriteInRun: writeDispatched,
          };
          logger.error("Provider request skipped: preparation budget expired", logFields(facts, context.requestId, context.commandType));
          throw new ProviderFailure(facts);
        }
        const hardRemaining = receiptMs + MUTATION_HARD_BUDGET_MS - now();
        attemptTimeoutMs = read
          ? Math.min(ONE_SHOT_ATTEMPT_MS, prepRemaining)
          : Math.min(MUTATION_ATTEMPT_MS, Math.max(1, hardRemaining));
      }

      if (!read && !lineReply) {
        writeDispatched = true;
      }

      const attemptController = new AbortController();
      let abortReason: "caller" | "timeout" | null = null;
      const onCallerAbort = () => {
        if (abortReason === null) abortReason = "caller";
        attemptController.abort();
      };
      for (const signal of callerSignals) {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      const timer = setTimeout(() => {
        if (abortReason === null) abortReason = "timeout";
        attemptController.abort();
      }, Math.max(1, attemptTimeoutMs));

      try {
        const [reqInput, reqInit] = buildFetchCall(
          input,
          init,
          method,
          enforceNoRedirect,
          attemptController.signal,
        );
        const response = await (rawFetch ? rawFetch(reqInput, reqInit) : fetch(reqInput, reqInit));
        if (enforceNoRedirect && isRedirectStatus(response.status)) {
          void response.body?.cancel().catch(() => {});
          logger.error("Provider redirect blocked", {
            requestId: context.requestId,
            commandType: context.commandType,
            host,
            method,
            status: response.status,
          });
          throw new OperationalError("provider_redirect_blocked", "Provider redirect blocked", false);
        }
        if (response.ok && !lineReply && host === "api.airtable.com" && response.status !== 204) {
          const bytes = await readBytesWithSignal(response, attemptController.signal);
          return rebuildBufferedResponse(response, bytes);
        }
        return response;
      } catch (error) {
        if (error instanceof OperationalError && error.code === "provider_redirect_blocked") {
          throw error;
        }
        const facts: ProviderFailureFacts = {
          host,
          method,
          effect: read ? "read" : "write_possible",
          cause: classifyThrownError(error, abortReason, callerSignals),
          attempts: 1,
          elapsedMs: Math.max(0, now() - startMs),
          priorWriteInRun: writeDispatched,
        };
        if (facts.cause.kind !== "caller_abort") {
          logger.error("Provider single-attempt request failed", logFields(facts, context.requestId, context.commandType));
        }
        throw new ProviderFailure(facts, { cause: error });
      } finally {
        clearTimeout(timer);
        for (const signal of callerSignals) {
          signal.removeEventListener("abort", onCallerAbort);
        }
      }
    }

    const hostCapMs = host === "api.airtable.com" ? AIRTABLE_READ_ATTEMPT_MS : LINE_READ_ATTEMPT_MS;
    let attempt = 0;
    let allPriorAttemptsFast = true;

    while (true) {
      if (anyAborted(callerSignals)) {
        throw new ProviderFailure({
          host,
          method,
          effect: "read",
          cause: { kind: "caller_abort" },
          attempts: attempt,
          elapsedMs: Math.max(0, now() - startMs),
          priorWriteInRun: writeDispatched,
        });
      }

      const prepRemaining = receiptMs + PREPARATION_BUDGET_MS - now();
      if (prepRemaining <= 0) {
        const facts: ProviderFailureFacts = {
          host,
          method,
          effect: "read",
          cause: { kind: "command_deadline" },
          attempts: attempt,
          elapsedMs: Math.max(0, now() - startMs),
          priorWriteInRun: writeDispatched,
        };
        logger.error("Provider read skipped: preparation budget expired", logFields(facts, context.requestId, context.commandType));
        throw new ProviderFailure(facts);
      }

      attempt += 1;
      const attemptStartMs = now();
      const attemptTimeoutMs = Math.min(hostCapMs, prepRemaining);
      const attemptController = new AbortController();
      let abortReason: "caller" | "timeout" | null = null;
      const onCallerAbort = () => {
        if (abortReason === null) abortReason = "caller";
        attemptController.abort();
      };
      for (const signal of callerSignals) {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      const timer = setTimeout(() => {
        if (abortReason === null) abortReason = "timeout";
        attemptController.abort();
      }, Math.max(1, attemptTimeoutMs));

      let failureCause: ProviderFailureCause;
      let retryWaitMs: number | null = null;
      let thrownCause: unknown;

      try {
        const [reqInput, reqInit] = buildFetchCall(
          input,
          init,
          method,
          enforceNoRedirect,
          attemptController.signal,
        );
        const response = await (rawFetch ? rawFetch(reqInput, reqInit) : fetch(reqInput, reqInit));

        if (enforceNoRedirect && isRedirectStatus(response.status)) {
          void response.body?.cancel().catch(() => {});
          logger.error("Provider redirect blocked", {
            requestId: context.requestId,
            commandType: context.commandType,
            host,
            method,
            status: response.status,
          });
          throw new OperationalError("provider_redirect_blocked", "Provider redirect blocked", false);
        }

        if (response.ok) {
          if (method === "HEAD" || response.status === 204) return response;
          const bytes = await readBytesWithSignal(response, attemptController.signal);
          return rebuildBufferedResponse(response, bytes);
        }

        if (response.status !== 429 && response.status < 500) {
          return response;
        }

        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), now());
        if (response.status === 429) {
          if (host === "api.airtable.com") {
            const quotaExhausted = await isAirtableBillingLimit429(response, attemptController.signal);
            failureCause = { kind: "http", status: 429, retryAfterMs, quotaExhausted };
            // Airtable imposes a 30s rate-limit penalty window; shorter waits burn Free-tier quota and re-fail.
            retryWaitMs = quotaExhausted ? null : Math.max(AIRTABLE_429_COOLDOWN_MS, retryAfterMs ?? 0);
          } else {
            void response.body?.cancel().catch(() => {});
            failureCause = { kind: "http", status: 429, retryAfterMs, quotaExhausted: false };
            retryWaitMs = retryAfterMs;
          }
        } else {
          void response.body?.cancel().catch(() => {});
          failureCause = { kind: "http", status: response.status, retryAfterMs, quotaExhausted: false };
          const defaultDelay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]!;
          retryWaitMs = retryAfterMs !== null ? Math.max(defaultDelay, retryAfterMs) : defaultDelay;
        }
      } catch (error) {
        if (error instanceof OperationalError && error.code === "provider_redirect_blocked") {
          throw error;
        }
        thrownCause = error;
        failureCause = classifyThrownError(error, abortReason, callerSignals);
        if (failureCause.kind === "attempt_timeout" || failureCause.kind === "network") {
          retryWaitMs = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]!;
        }
      } finally {
        clearTimeout(timer);
        for (const signal of callerSignals) {
          signal.removeEventListener("abort", onCallerAbort);
        }
      }

      const attemptElapsedMs = Math.max(0, now() - attemptStartMs);
      if (attemptElapsedMs >= FAST_FAILURE_THRESHOLD_MS) {
        allPriorAttemptsFast = false;
      }
      const maxAttempts = allPriorAttemptsFast ? 3 : 2;
      const remainingAfterAttempt = receiptMs + PREPARATION_BUDGET_MS - now();
      const canRetry =
        retryWaitMs !== null &&
        failureCause.kind !== "caller_abort" &&
        failureCause.kind !== "command_deadline" &&
        attempt < maxAttempts &&
        extraReadsLeft[host] > 0 &&
        retryWaitMs + MIN_RETRY_RUNWAY_MS <= remainingAfterAttempt;

      if (!canRetry || retryWaitMs === null) {
        const facts: ProviderFailureFacts = {
          host,
          method,
          effect: "read",
          cause: failureCause,
          attempts: attempt,
          elapsedMs: Math.max(0, now() - startMs),
          priorWriteInRun: writeDispatched,
        };
        if (facts.cause.kind !== "caller_abort") {
          logger.error("Provider read failed", logFields(facts, context.requestId, context.commandType));
        }
        throw new ProviderFailure(facts, thrownCause !== undefined ? { cause: thrownCause } : undefined);
      }

      extraReadsLeft[host] -= 1;
      logger.warn("Retrying transient provider read", {
        requestId: context.requestId,
        commandType: context.commandType,
        host,
        method,
        causeKind: failureCause.kind,
        status: failureCause.kind === "http" ? failureCause.status : null,
        attempt,
        attemptElapsedMs,
        retryWaitMs,
      });

      const slept = await sleepAbortable(retryWaitMs, callerSignals);
      if (!slept) {
        throw new ProviderFailure({
          host,
          method,
          effect: "read",
          cause: { kind: "caller_abort" },
          attempts: attempt,
          elapsedMs: Math.max(0, now() - startMs),
          priorWriteInRun: writeDispatched,
        });
      }
    }
  };
}

export function createOneShotProviderFetch(
  rawFetch?: typeof fetch,
  timeoutMs = ONE_SHOT_ATTEMPT_MS,
): typeof fetch {
  return async (input, init) => {
    const startMs = Date.now();
    const url = parseTargetUrl(input);
    const host = classifyHost(url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const read = isReadMethod(method);
    const enforceNoRedirect = host !== "other";
    const callerSignals = collectCallerSignals(undefined, input, init);

    if (anyAborted(callerSignals)) {
      throw new ProviderFailure({
        host,
        method,
        effect: read ? "read" : "write_not_sent",
        cause: { kind: "caller_abort" },
        attempts: 0,
        elapsedMs: 0,
        priorWriteInRun: false,
      });
    }

    const attemptController = new AbortController();
    let abortReason: "caller" | "timeout" | null = null;
    const onCallerAbort = () => {
      if (abortReason === null) abortReason = "caller";
      attemptController.abort();
    };
    for (const signal of callerSignals) {
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => {
      if (abortReason === null) abortReason = "timeout";
      attemptController.abort();
    }, Math.max(1, timeoutMs));

    try {
      const [reqInput, reqInit] = buildFetchCall(
        input,
        init,
        method,
        enforceNoRedirect,
        attemptController.signal,
      );
      const response = await (rawFetch ? rawFetch(reqInput, reqInit) : fetch(reqInput, reqInit));
      if (enforceNoRedirect && isRedirectStatus(response.status)) {
        void response.body?.cancel().catch(() => {});
        throw new OperationalError("provider_redirect_blocked", "Provider redirect blocked", false);
      }
      return response;
    } catch (error) {
      if (error instanceof OperationalError && error.code === "provider_redirect_blocked") {
        throw error;
      }
      const facts: ProviderFailureFacts = {
        host,
        method,
        effect: read ? "read" : "write_possible",
        cause: classifyThrownError(error, abortReason, callerSignals),
        attempts: 1,
        elapsedMs: Math.max(0, Date.now() - startMs),
        priorWriteInRun: !read,
      };
      if (facts.cause.kind !== "caller_abort") {
        logger.error("One-shot provider request failed", logFields(facts, "one-shot", "one-shot"));
      }
      throw new ProviderFailure(facts, { cause: error });
    } finally {
      clearTimeout(timer);
      for (const signal of callerSignals) {
        signal.removeEventListener("abort", onCallerAbort);
      }
    }
  };
}
