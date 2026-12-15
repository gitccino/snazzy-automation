export class OperationalError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = "OperationalError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function isRetryable(error: unknown): boolean {
  return error instanceof OperationalError && error.retryable;
}

export type ProviderHost = "api.airtable.com" | "api.line.me" | "other";

export type ProviderFailureCause =
  | { kind: "attempt_timeout" }
  | { kind: "network" }
  | { kind: "caller_abort" }
  | { kind: "command_deadline" }
  | { kind: "http"; status: number; retryAfterMs: number | null; quotaExhausted: boolean };

/** Describes the failed request only, never whether the whole command wrote anything. */
export type ProviderRequestEffect = "read" | "write_not_sent" | "write_possible";

export interface ProviderFailureFacts {
  readonly host: ProviderHost;
  readonly method: string;
  readonly effect: ProviderRequestEffect;
  readonly cause: ProviderFailureCause;
  readonly attempts: number;
  readonly elapsedMs: number;
  readonly priorWriteInRun: boolean;
}

function transientCause(cause: ProviderFailureCause): boolean {
  switch (cause.kind) {
    case "attempt_timeout":
    case "network":
      return true;
    case "http":
      return (cause.status === 429 && !cause.quotaExhausted) || cause.status >= 500;
    case "caller_abort":
    case "command_deadline":
      return false;
  }
}

/** `retryable` describes the provider condition; it never authorizes replaying a write. */
export class ProviderFailure extends OperationalError {
  readonly facts: ProviderFailureFacts;

  constructor(facts: ProviderFailureFacts, options?: ErrorOptions) {
    const status = facts.cause.kind === "http" ? ` ${facts.cause.status}` : "";
    super(
      "provider_request_failed",
      `Provider ${facts.method} ${facts.host} failed: ${facts.cause.kind}${status}`,
      transientCause(facts.cause),
      options,
    );
    this.name = "ProviderFailure";
    this.facts = facts;
  }
}

export type CommandFailureGuidance = "repeat_read" | "check_write";

export class CommandPreparationFailure extends OperationalError {
  readonly guidance: CommandFailureGuidance;

  constructor(guidance: CommandFailureGuidance, underlying: unknown) {
    super(`command_${guidance}`, `Command preparation failed (${guidance})`, false, { cause: underlying });
    this.name = "CommandPreparationFailure";
    this.guidance = guidance;
  }
}

export function findProviderFailure(error: unknown): ProviderFailure | undefined {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    if (current instanceof ProviderFailure) return current;
    current = current.cause;
  }
  return undefined;
}

const possibleWriteErrors = new WeakSet<object>();

export function isPossibleWriteFailure(error: unknown): boolean {
  return (
    (error instanceof CommandPreparationFailure && error.guidance === "check_write") ||
    (typeof error === "object" && error !== null && possibleWriteErrors.has(error))
  );
}

/**
 * Only call where the domain owner knows no write or recovery write can precede
 * the failure. Anything but a transient provider read stays conservative.
 */
export function prewriteFailure(error: unknown): unknown {
  if (error instanceof CommandPreparationFailure || isPossibleWriteFailure(error)) return error;
  const failure = findProviderFailure(error);
  if (
    !failure ||
    !failure.retryable ||
    failure.facts.effect !== "read" ||
    failure.facts.priorWriteInRun ||
    failure.facts.cause.kind === "caller_abort" ||
    failure.facts.cause.kind === "command_deadline"
  ) return error;
  return new CommandPreparationFailure("repeat_read", error);
}

export function possibleWriteFailure<T>(error: T): T {
  if (error instanceof CommandPreparationFailure) {
    return (
      error.guidance === "check_write"
        ? error
        : new CommandPreparationFailure("check_write", error.cause)
    ) as unknown as T;
  }
  if (typeof error === "object" && error !== null) {
    possibleWriteErrors.add(error);
  }
  return error;
}

export function workflowFailureMessage(code: string, reason: string): string {
  const safeCode = /^[a-z][a-z0-9_]{0,99}$/.test(code) ? code : 'workflow_stage_failed';
  return `workflow-failure-v1:${JSON.stringify({code:safeCode,reason})}`;
}

export function workflowFailureCode(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message.replace(/^NonRetryableError: (?=workflow-failure-v1:)/, '') : '';
  if (!message.startsWith('workflow-failure-v1:')) return undefined;
  try {
    const fact: unknown = JSON.parse(message.slice('workflow-failure-v1:'.length));
    if (typeof fact === 'object' && fact !== null && Object.keys(fact).sort().join(',') === 'code,reason' &&
        typeof (fact as {code?:unknown}).code === 'string' && /^[a-z][a-z0-9_]{0,99}$/.test((fact as {code:string}).code) &&
        typeof (fact as {reason?:unknown}).reason === 'string') return (fact as {code:string}).code;
  } catch { /* Invalid envelopes have no trusted code. */ }
  return undefined;
}
