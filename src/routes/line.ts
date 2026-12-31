import { captureLineContext } from "../line/context";
import { inferenceMessageIds } from "../line/inference";
import { isDispatchComplete, reserveDispatchComplete, replyDispatchComplete } from "../messenger/dispatch-complete-reply";
import { createDispatchStore } from "../messenger/dispatch-store";
import { isDirectMessengerQuote, replyMessengerQuote } from "../messenger/quote-reply";
import { productFieldFetch, productFields } from '../shared/product-field-map';
import { lookupProductAlbum } from "../db/album-lookup";
import { z } from "zod";
import { sanitizeMessengerEvent } from "../messenger/parser";
import { createMessengerAirtable } from "../messenger/airtable";
import { createMessengerRepository } from "../messenger/repository";
import { loadSettingsSnapshot } from "../settings/runtime";
import { captureICloudImportSource } from "../settings/icloud-source";
import { importSourceSchema } from "../settings/schema";
import { createLineMutationRepository } from "../db/line-mutation-repository";
import {
  createMutationCoordinator,
  registerMutationFollowup,
  executionStatus,
  lineCommandWorkflowId,
} from "../line/mutation-recovery";
import { captureOperationContext } from "../settings/runtime";
import { readPendingContext } from "../db/execution-context-repository";
import type { OperationContext } from "../settings/schema";
import { createAuditLog } from "../db/audit";
import { createLineRepository, hasProcessedLineEvent } from "../db/line-repository";
import { createLineReplyRepository } from "../db/line-reply-repository";
import type { Env } from "../env";
import { createInventoryClient } from "../line/airtable-inventory";
import { createLineClient } from "../line/client";
import { commandFailureReply } from "../line/messages";
import { createLineCommandFetch, createOneShotProviderFetch } from "../line/provider-fetch";
import { deliverEventReply } from "../line/reply-delivery";
import type { DocsTriggerResult, UploadTriggerResult } from "../line/search";
import { parseLineCommand } from "../line/parser";
import { verifyLineSignature } from "../line/signature";
import {
  parseLineIngressEvents,
  type LineIngressEvent,
  type LineTextEvent,
} from "../line/types";
import { prepareLineReply, type WebhookDeps } from "../line/webhook";
import { OperationalError } from "../shared/errors";
import {
  handleDocsTrigger,
  type DocsTriggerResult as PublicationDocsTriggerResult,
} from "../publication/trigger";
import { handleUploadTrigger } from "./upload";

const ImportTriggerResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("started"), importRunId: z.string().min(1) }),
  z.object({ status: z.literal("preparing_manual"), importRunId: z.string().min(1) }),
  z.object({ status: z.literal("already_running") }),
  z.object({ status: z.literal("busy") }),
  z.object({ status: z.literal("owner_review"), importRunId: z.string().min(1) }),
  z.object({ status: z.literal("checking"), importRunId: z.string().min(1) }),
  z.object({ status: z.literal("completed"), importRunId: z.string().min(1) }),
  z.object({ status: z.literal("partial"), importRunId: z.string().min(1) }),
  z.object({ status: z.literal("sequence_not_bootstrapped") }),
  z.object({ status: z.literal("workflow_start_failed") }),
  z.object({ status: z.literal("import_trigger_failed") }),
]);

export function parseUploadTriggerResponse(
  value: unknown,
): UploadTriggerResult {
  return ImportTriggerResponseSchema.parse(value);
}

export function toLineDocsTriggerResult(
  result: PublicationDocsTriggerResult,
): DocsTriggerResult {
  return result;
}

export interface LineRouteOverride {
  process(events: LineIngressEvent[]): Promise<void>;
}

export async function handleLineRoute(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  override?: LineRouteOverride,
): Promise<Response> {
  const receiptTime = Date.now();
  const rawBody = await request.arrayBuffer();
  const signature = request.headers.get("x-line-signature") ?? "";
  if (
    !(await verifyLineSignature(rawBody, signature, env.LINE_CHANNEL_SECRET))
  ) {
    return new Response("unauthorized", { status: 401 });
  }
  if (env.CONFIGURATION_MODE === "maintenance")
    return new Response("maintenance", {
      status: 503,
      headers: { "Retry-After": "60" },
    });

  let payload: unknown;
  let events: LineIngressEvent[];
  try {
    payload = JSON.parse(new TextDecoder().decode(rawBody));
    events = parseLineIngressEvents(payload);
  } catch {
    return new Response("invalid payload", { status: 400 });
  }

  const receivedAt = new Date(receiptTime).toISOString();

  if (override !== undefined) {
    ctx.waitUntil(override.process(events.map(event => event.type === "queue-trigger" ? event : sanitizeMessengerEvent(event))));
    return new Response("ok");
  }

  try {
    const context = await captureOperationContext(env, null);
    const config = context.settings.config;
    await captureLineContext(env, payload, config.lineAllowedGroupIds, ctx);
    const accepted = events.filter((event) =>
      config.lineAllowedGroupIds.includes(event.source.groupId),
    );
    const workflowEvents: LineIngressEvent[] = [];
    const pendingNoticesByGroup = new Map<string, boolean>();
    for (const event of accepted) {
      const parsed = event.type === "message" && parseLineCommand(event.message.text);
      if (event.type !== "message" || !parsed || !parsed.ok || parsed.command.type !== "search") {
        workflowEvents.push(event);
        continue;
      }
      const groupId = event.source.groupId;
      const pendingNotices = pendingNoticesByGroup.get(groupId)
        ?? await hasPendingNotices(env.DB, groupId);
      pendingNoticesByGroup.set(groupId, pendingNotices);
      if (pendingNotices) {
        workflowEvents.push(event);
        continue;
      }
      ctx.waitUntil(replyToSearch(env, event, receivedAt, { ...context, replyGroupId: groupId })
        .catch(error => console.error("LINE search reply interrupted", {
          eventId: event.webhookEventId, error,
        })));
    }
    if (!workflowEvents.length) return new Response("ok");

    const dispatch = createDispatchStore(env.DB);
    const dispatchActive = await dispatch.ready();
    for (const event of workflowEvents) {
      if (dispatchActive && event.type === "message") {
        const sanitized = sanitizeMessengerEvent(event);
        const parsed = sanitized.type === "message" ? sanitized.messenger : undefined;
        if (parsed?.ok && (parsed.command.type === "mess-register" || parsed.command.type === "delivery-register")) {
          await dispatch.capture({eventId: event.webhookEventId, groupId: event.source.groupId,
            messageId: event.message.id, text: event.message.text});
        }
      }
    }
    const safe = workflowEvents.map(event => event.type === "queue-trigger" ? event : sanitizeMessengerEvent(event));
    const ordinary: typeof accepted = [];
    const quotes = safe.filter(isDirectMessengerQuote);
    // One shared receipt-based budget leaves time for durable handoff before
    // LINE's acknowledgement deadline. Other events enqueue while reads run.
    const outcomes: (boolean | undefined)[] = quotes.map(() => undefined);
    const attempts = quotes.map((event, i) =>
      replyMessengerQuote(
        env,
        event,
        receivedAt,
        { ...context, replyGroupId: event.source.groupId },
        "webhook",
      ).then(
        () => {
          outcomes[i] = true;
        },
        () => {
          outcomes[i] = false;
        },
      ),
    );
    for (const attempt of attempts) ctx.waitUntil(attempt);
    const settleQuotes = async () => {
      if (!quotes.length) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = Promise.all(attempts);
      await Promise.race([
        settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(
            resolve,
            Math.max(0, receiptTime + 1_000 - Date.now()),
          );
        }),
      ]);
      clearTimeout(timer);
      const fallback = await Promise.all(
        quotes
          .filter((_, i) => outcomes[i] !== true)
          .map(async (event) => ({
            id: await lineCommandWorkflowId(event.webhookEventId),
            params: {
              event,
              receivedAt,
              context: { ...context, replyGroupId: event.source.groupId },
              directMessengerQuote: true,
            },
          })),
      );
      for (let offset = 0; offset < fallback.length; offset += 100) {
        const batch = fallback.slice(offset, offset + 100);
        try {
          await env.LINE_COMMAND_WORKFLOW.createBatch(batch);
        } catch {
          await Promise.all(
            batch.map(async ({ id }) =>
              (await env.LINE_COMMAND_WORKFLOW.get(id)).status(),
            ),
          );
        }
      }
    };
    for (const event of safe) {
      if (isDirectMessengerQuote(event)) continue;
      if (dispatchActive && isDispatchComplete(event)) {
        const reservation = await reserveDispatchComplete(env, event, receivedAt);
        if (!reservation) continue;
        const { receivedAt: originalReceipt, inserted } = reservation;
        const id = await lineCommandWorkflowId(event.webhookEventId);
        const replyContext = { ...context, replyGroupId: event.source.groupId };
        try {
          await env.LINE_COMMAND_WORKFLOW.createBatch([{ id, params: {
            event, receivedAt: originalReceipt, context: replyContext, directDispatchComplete: true,
          } }]);
        } catch {
          await (await env.LINE_COMMAND_WORKFLOW.get(id)).status();
        }
        if (inserted) {
          ctx.waitUntil(replyDispatchComplete(env, event, originalReceipt, replyContext, "webhook")
            .catch(error => console.error("Direct Dispatch completion interrupted", error)));
        }
        continue;
      }
      const parsed = event.type === "message" ? parseLineCommand(event.message.text) : null;
      if (!parsed?.ok || (parsed.command.type !== "docs" && parsed.command.type !== "upload")) {
        ordinary.push(event);
        continue;
      }
      const id = await lineCommandWorkflowId(event.webhookEventId);
      const operation = JSON.stringify(parsed.command);
      const readIngress = () => env.DB.prepare(
        "SELECT group_id, operation, workflow_id, received_at, import_source_json FROM line_command_ingress WHERE event_id=?",
      ).bind(event.webhookEventId).first<{
        group_id: string; operation: string; workflow_id: string; received_at: string; import_source_json: string | null;
      }>();
      let saved = await readIngress();
      if (!saved) {
        const source = parsed.command.type === "upload" ? await captureICloudImportSource(env, config) : null;
        await env.DB.prepare(`INSERT OR IGNORE INTO line_command_ingress
          (event_id, group_id, operation, workflow_id, received_at, import_source_json)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .bind(event.webhookEventId, event.source.groupId, operation, id, receivedAt, source ? JSON.stringify(source) : null).run();
        saved = await readIngress();
      }
      if (!saved || saved.group_id !== event.source.groupId || saved.operation !== operation || saved.workflow_id !== id)
        throw new Error('ingress_identity_mismatch');
      const importSource = saved.import_source_json ? importSourceSchema.parse(JSON.parse(saved.import_source_json)) : undefined;
      try {
        await env.LINE_COMMAND_WORKFLOW.createBatch([{ id, params: {
          event, receivedAt: saved.received_at, context: {
            ...context, replyGroupId: event.source.groupId, ...(importSource ? { importSource } : {}),
          },
        } }]);
      } catch {
        // A successful lookup proves the deterministic instance already exists.
        await (await env.LINE_COMMAND_WORKFLOW.get(id)).status();
      }
    }
    const inferenceRefs = inferenceMessageIds(env, payload, config.lineAllowedGroupIds);
    for (let offset = 0; offset < ordinary.length; offset += 100) {
      const batch = await Promise.all(ordinary.slice(offset, offset + 100).map(async (event) => {
        const inferenceMessageId = event.type === "queue-trigger" ? inferenceRefs.get(event.webhookEventId) : undefined;
        return {
          id: await lineCommandWorkflowId(event.webhookEventId),
          params: { event, receivedAt, context: { ...context, replyGroupId: event.source.groupId },
            ...(inferenceMessageId ? { inferenceMessageId } : {}) },
        };
      }));
      await env.LINE_COMMAND_WORKFLOW.createBatch(batch);
    }
    await settleQuotes();
  } catch (error) {
    // Discover setup groups only before initialization; never authorize them here.
    if (env.CONFIGURATION_MODE === "d1" && error instanceof Error && error.message === "settings_unavailable") {
      try {
        if (!(await env.DB.prepare("SELECT id FROM app_settings WHERE id = 1").first())) {
          for (const event of events) {
            if (!/^C[0-9a-f]{32}$/.test(event.source.groupId)) continue;
            await env.DB.prepare(`INSERT OR IGNORE INTO audit_events
              (id, correlation_id, actor, action, before_value, after_value, created_at)
              VALUES (?, ?, 'line_webhook', 'line_setup_group_observed', NULL, ?, ?)`)
              .bind(`line-setup:${event.webhookEventId}`, event.webhookEventId, event.source.groupId, receivedAt).run();
          }
          return new Response("ok");
        }
      } catch {
        // Keep delivery retryable when setup storage is unavailable.
      }
    }
    return new Response("command persistence failed", { status: 503 });
  }
  return new Response("ok");
}

async function hasPendingNotices(db: D1Database, groupId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT
    COALESCE((SELECT o.state = 'pending' FROM line_result_outbox o
      WHERE o.group_id = ? AND o.state != 'accepted'
        AND NOT EXISTS (SELECT 1 FROM line_reply_owner_dispositions d WHERE d.sequence = o.sequence)
      ORDER BY o.sequence LIMIT 1), 0)
    OR EXISTS (SELECT 1 FROM workflow_feedback_results WHERE group_id = ? AND materialized = 0) AS pending`)
    .bind(groupId, groupId).first<{ pending: number }>();
  return row?.pending === 1;
}

async function replyToSearch(
  env: Env,
  event: LineTextEvent,
  receivedAt: string,
  context: OperationContext,
): Promise<void> {
  if (await hasProcessedLineEvent(env.DB, event.webhookEventId)) return;

  const workflowId = `direct-search:${event.webhookEventId}`;
  const providerFetch = createLineCommandFetch({
    receivedAt,
    requestId: workflowId,
    commandType: "search",
  });
  const deps = await createWebhookDeps(env, workflowId, context, providerFetch);
  const commandReply = await prepareLineReply(event, deps).catch(error =>
    commandFailureReply(error, { requestId: workflowId, commandType: "search" }),
  );

  // Workflow owns queued notices. A direct search only fences its own reply.
  await deliverEventReply({
    eventId: event.webhookEventId,
    groupId: event.source.groupId,
    workflowId,
    receivedAt,
    replyToken: event.replyToken,
    commandReply,
    drainQueue: false,
    publicBaseUrl: deps.publicBaseUrl,
  }, {
    repo: createLineReplyRepository(env.DB, deps.clock),
    line: deps.line,
    clock: deps.clock,
    isGroupAllowed: async groupId =>
      (await loadSettingsSnapshot(env)).config.lineAllowedGroupIds.includes(groupId),
  });
}

export const fetchForLineCommand: typeof fetch = createOneShotProviderFetch();

export async function createWebhookDeps(
  env: Env,
  requestId?: string,
  context?: OperationContext,
  providerFetch: typeof fetch = fetchForLineCommand,
): Promise<WebhookDeps> {
  context ??= await captureOperationContext(env, null);
  const operationContext = context;
  const config = context.settings.config;
  const clock = { now: () => new Date() };
  const ids = { next: () => crypto.randomUUID() };
  const fetcher = productFieldFetch(providerFetch,config);
  const line = createLineClient({
    channelAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN,
    fetch: fetcher,
  });
  const repo = createLineRepository(env.DB, ids, clock);
  const inventory = createInventoryClient({
    baseId: config.airtableBaseId,
    tableId: config.airtableProductsTableId,
    fieldMap:config.airtableProductFieldMap,
    token: env.AIRTABLE_TOKEN,
    fetch: fetcher,
    now: clock.now,
  });
  const mutationRepo = createLineMutationRepository(env.DB, clock);
  const mutation = createMutationCoordinator(
    requestId ?? "legacy-no-workflow",
    {
      repo,
      inventory,
      ids,
      mutationRepo,
      async inventoryForToken(token) {
        const saved = await readPendingContext(env.DB, token);
        if (!saved && env.CONFIGURATION_MODE === "d1")
          throw new Error("legacy_context_requires_operator_resolution");
        const selected = saved?.settings.config ?? config;
        return createInventoryClient({
          baseId: selected.airtableBaseId,
          tableId: selected.airtableProductsTableId,
          fieldMap:selected.airtableProductFieldMap,
          token: env.AIRTABLE_TOKEN,
          fetch: productFieldFetch(providerFetch, selected),
          now: clock.now,
        });
      },
      async sameConnection(first, second) {
        const a = await readPendingContext(env.DB, first),
          b = await readPendingContext(env.DB, second);
        if (!a || !b) return env.CONFIGURATION_MODE !== "d1";
        return (
          a.settings.config.airtableBaseId ===
            b.settings.config.airtableBaseId &&
          a.settings.config.airtableProductsTableId ===
            b.settings.config.airtableProductsTableId &&
          productFields.every(field => (a.settings.config.airtableProductFieldMap?.[field] ?? field) === (b.settings.config.airtableProductFieldMap?.[field] ?? field))
        );
      },
      async status(id) {
        if (id === "legacy-no-workflow") return "unknown";
        try {
          return executionStatus(
            (await (await env.LINE_COMMAND_WORKFLOW.get(id)).status()).status,
          );
        } catch {
          try {
            return executionStatus(
              (
                await (
                  await env.LINE_MUTATION_FOLLOWUP_WORKFLOW.get(id)
                ).status()
              ).status,
            );
          } catch {
            return "unknown";
          }
        }
      },
      async registerFollowup(params) {
        const savedContext = await readPendingContext(
          env.DB,
          params.pendingToken,
        );
        if (!savedContext && env.CONFIGURATION_MODE === "d1")
          throw new Error("legacy_context_requires_operator_resolution");
        await registerMutationFollowup(
          { ...params, context: savedContext ?? operationContext },
          {
            mutationRepo,
            ids,
            now: () => clock.now().getTime(),
            async status(id) {
              try {
                return executionStatus(
                  (
                    await (
                      await env.LINE_MUTATION_FOLLOWUP_WORKFLOW.get(id)
                    ).status()
                  ).status,
                );
              } catch {
                return "unknown";
              }
            },
            create: (id, params) =>
              env.LINE_MUTATION_FOLLOWUP_WORKFLOW.createBatch([{ id, params }]),
          },
        );
      },
    },
  );
  const dispatch = createDispatchStore(env.DB);
  const dispatchActive = await dispatch.ready().catch(error => {
    // A legacy installation without Messenger can still serve unrelated commands
    // when a read-only D1 adjunct is unavailable; never fall back to Airtable delivery writes.
    if (env.CONFIGURATION_MODE !== "d1" && !config.airtableMessengerDeliveriesTableId) return false;
    throw error;
  });
  type RuntimeConfig = typeof config;
  function deliveryConnection(current: RuntimeConfig, active: boolean) {
    const deliveriesTableId = active ? "dispatch-d1" : current.airtableMessengerDeliveriesTableId;
    return deliveriesTableId ? {
      baseId: current.airtableBaseId,
      productsTableId: current.airtableProductsTableId,
      deliveriesTableId,
    } : null;
  }
  const connection = deliveryConnection(config, dispatchActive);
  const legacyConnection = dispatchActive ? deliveryConnection(config, false) : null;
  return {
    ...(connection ? {
      messenger: {
        ...(dispatchActive ? { dispatch } : {}),
        ...(legacyConnection ? { legacyConnection } : {}),
        connection,
        airtable: createMessengerAirtable({ connection, token: env.AIRTABLE_TOKEN, fetch: fetcher }),
        repo: createMessengerRepository(env.DB),
        clock,
        ids,
        profile: (groupId: string, userId: string) => line.getGroupMemberProfile(groupId, userId),
        async groupName(groupId: string) {
          const response = await fetcher(
            `https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/summary`,
            {
              headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
              signal: AbortSignal.timeout(1500),
            },
          );
          if (!response.ok) throw new Error("LINE group summary unavailable");
          const body = await response.json() as { groupName?: unknown };
          if (typeof body.groupName !== "string" || !body.groupName.trim())
            throw new Error("LINE group summary invalid");
          return body.groupName;
        },
        async currentPolicy() {
          const current = (await loadSettingsSnapshot(env)).config;
          return {
            allowedGroupIds: current.lineAllowedGroupIds,
            completionUserIds: current.messengerCompletionUserIds,
            connection: deliveryConnection(current, await dispatch.ready()),
          };
        },
      },
    } : {}),
    mutation,
    context: operationContext,
    publicBaseUrl: config.publicBaseUrl,
    allowedGroupIds: config.lineAllowedGroupIds,
    confirmationEnabled: config.soldoutConfirmationEnabled,
    line,
    clock,
    ids,
    repo,
    audit: createAuditLog(env.DB, ids, clock),
    inventory,
    lookupAlbum: product => lookupProductAlbum(env.DB, {
      baseId: config.airtableBaseId, tableId: config.airtableProductsTableId,
    }, product, config.icloudAlbums ?? []),
    async triggerUpload(trustedEventId) {
      const response = await handleUploadTrigger(
        env,
        "line",
        requestId,
        operationContext,
        trustedEventId,
      );
      return parseUploadTriggerResponse(await response.json());
    },
    triggerDocs(publicationDate, trustedEventId) {
      return handleDocsTrigger(
        env,
        "line",
        clock,
        publicationDate,
        fetcher,
        operationContext,
        trustedEventId,
      );
    },
  };
}
