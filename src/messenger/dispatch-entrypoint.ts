import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";
import { dispatchRecordsQuery } from "./dispatch-records";
import { dispatchStages } from "./dispatch-stage";
import type { Env } from "../env";
import { loadSettingsSnapshot } from "../settings/runtime";
import { todayBangkokDate } from "../shared/time";
import { createDispatchStore } from "./dispatch-store";

const editSchema = z.strictObject({
  version: z.number().int().nonnegative(),
  stage: z.enum(dispatchStages).optional(),
  methodId: z.string().min(1).max(40).optional(),
  scheduledAt: z.iso.datetime({ offset: true }).nullable().optional(),
}).refine(({ stage, methodId, scheduledAt }) =>
  stage !== undefined || methodId !== undefined || scheduledAt !== undefined,
);
const actorSchema = z.strictObject({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
});

function ok<T>(value: T) {
  return { ok: true as const, value };
}

function failure<C extends string>(code: C) {
  return { ok: false as const, code };
}

const clock = { now: () => new Date() };

async function scopeKey(groups: string[]): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([...new Set(groups)].sort()));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class DispatchService extends WorkerEntrypoint<Env> {
  private async scope() {
    const mode = this.env.CONFIGURATION_MODE;
    if (mode !== "d1" && !(mode === "legacy" && this.env.ENVIRONMENT === "local")) return null;
    const store = createDispatchStore(this.env.DB);
    if (!(await store.ready())) return null;
    const { config } = await loadSettingsSnapshot(this.env);
    return { store, groups: config.lineAllowedGroupIds };
  }

  async revision() {
    const scope = await this.scope();
    if (!scope) return failure("dispatch_unavailable");
    return ok({
      revision: await scope.store.version(),
      day: todayBangkokDate(clock),
      scope: await scopeKey(scope.groups),
    });
  }

  async board() {
    const scope = await this.scope();
    if (!scope) return failure("dispatch_unavailable");
    const value = await scope.store.board(todayBangkokDate(clock), scope.groups);
    return ok({ ...value, scope: await scopeKey(scope.groups) });
  }

  async records(input: unknown) {
    const query = dispatchRecordsQuery.safeParse(input);
    if (!query.success) return failure("invalid");
    const scope = await this.scope();
    if (!scope) return failure("dispatch_unavailable");
    const value = await scope.store.records(todayBangkokDate(clock), scope.groups, query.data);
    return ok({ ...value, scope: await scopeKey(scope.groups) });
  }

  async detail(id: string) {
    const scope = await this.scope();
    if (!scope) return failure("dispatch_unavailable");
    const value = await scope.store.detail(id, scope.groups);
    return value ? ok(value) : failure("not_found");
  }

  async edit(id: string, input: unknown, identity: unknown) {
    const parsed = editSchema.safeParse(input);
    const actor = actorSchema.safeParse(identity);
    if (!parsed.success || !actor.success) return failure("invalid");
    const scope = await this.scope();
    if (!scope) return failure("dispatch_unavailable");
    const result = await scope.store.edit(id, scope.groups, parsed.data, actor.data, clock.now().toISOString());
    return result === "updated" ? ok(null) : failure(result);
  }
}
