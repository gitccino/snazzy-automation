import { createLineReplyRepository } from "../db/line-reply-repository";
import type { Env } from "../env";
import { createLineClient, LineReplyError } from "../line/client";
import { recordLineEventError, recordLineRuntimeError } from "../line/command-error";
import { retryReplyPersistence } from "../line/reply-delivery";
import { renderCommandReply } from "../line/reply-renderer";
import type { CommandReply } from "../line/soldout";
import type { LineIngressEvent, LinePostbackEvent } from "../line/types";
import { createWebhookDeps, fetchForLineCommand } from "../routes/line";
import type { OperationContext } from "../settings/schema";
import { messengerAccessAllowed, parseMessengerAction, prepareMessengerReply } from "./line";
import { sameConnection } from "./service";

const directBudgetMs = 5_000;
const replyLifetimeMs = 45_000;
export const dispatchCompleteRecoveryDelayMs = 8_000;

export function isDispatchComplete(event: LineIngressEvent): event is LinePostbackEvent {
  return event.type === "postback" && parseMessengerAction(event.postback.data)?.kind === "complete";
}

function replyIdentity(event: LinePostbackEvent, receivedAt: string) {
  return {
    eventId: event.webhookEventId,
    groupId: event.source.groupId,
    workflowId: `direct-dispatch-complete:${event.webhookEventId}`,
    receivedAt,
  };
}

export async function reserveDispatchComplete(env: Env, event: LinePostbackEvent, receivedAt: string) {
  if (!event.replyToken.trim()) return null;
  const repo = createLineReplyRepository(env.DB, { now: () => new Date() });
  return repo.prepareStandaloneReply({
    ...replyIdentity(event, receivedAt),
    messages: [{ type: "text", text: "⚠️ ยังยืนยันผลการทำรายการไม่ได้ กรุณาตรวจสอบข้อมูลก่อนส่งคำสั่งซ้ำ" }],
  });
}

export async function replyDispatchComplete(
  env: Env,
  event: LinePostbackEvent,
  receivedAt: string,
  context: OperationContext,
  path: "webhook" | "workflow",
) {
  if (env.CONFIGURATION_MODE === "maintenance") return;
  const receiptTime = Date.parse(receivedAt);
  const deadline = receiptTime + (path === "webhook" ? directBudgetMs : replyLifetimeMs);
  if (!Number.isFinite(deadline) || Date.now() >= deadline) return;
  if (path === "workflow") {
    const reservation = await reserveDispatchComplete(env, event, receivedAt);
    if (reservation?.receivedAt !== receivedAt) return;
  }

  const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  const fetcher: typeof fetch = (input, init) => fetchForLineCommand(input, {
    ...init,
    signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
  });
  const identity = replyIdentity(event, receivedAt);
  const deps = await createWebhookDeps(env, identity.workflowId, context, fetcher);
  const messenger = deps.messenger;
  if (!messenger?.dispatch || signal.aborted) return;
  const accessChanged: CommandReply = { kind: "text", text: "⚠️ สิทธิ์หรือการตั้งค่าเปลี่ยนแล้ว กรุณาขอรายการใหม่" };
  let reply: CommandReply;
  try {
    if (await messengerAccessAllowed(event, messenger)) {
      reply = await prepareMessengerReply(event, messenger);
    } else {
      await recordLineEventError(
        deps.errorRepo,
        event,
        {
          errorScope: "business",
          errorCategory: "access_or_settings_changed",
          errorMessage: accessChanged.text,
        },
        deps.clock,
      );
      reply = accessChanged;
    }
  } catch (error) {
    await recordLineRuntimeError(deps.errorRepo, event, error, deps.clock);
    throw error;
  }
  const current = await messenger.currentPolicy();
  if (!current.allowedGroupIds.includes(event.source.groupId) || Date.now() >= deadline) return;
  const response = current.completionUserIds.includes(event.source.userId) &&
    sameConnection(messenger.connection, current.connection) ? reply : accessChanged;

  const repo = createLineReplyRepository(env.DB, deps.clock);
  const messages = renderCommandReply(response, deps.publicBaseUrl);
  // Dispatch versions fence repeated job updates. The reply row owns the one LINE send.
  if (!await repo.beginStandaloneReply({ ...identity, messages })) return;
  const line = createLineClient({ channelAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN, fetch: fetchForLineCommand });
  let receipt: { requestId: string | null };
  try {
    receipt = await line.sendReplyMessages(event.replyToken, messages);
  } catch (error) {
    if (error instanceof LineReplyError && error.classification === "definite_rejection") {
      await retryReplyPersistence(() => repo.reject(event.webhookEventId, error.disposition, {
        status: error.status, requestId: error.requestId,
      }));
    } else {
      await retryReplyPersistence(() => repo.markUncertain(event.webhookEventId,
        error instanceof LineReplyError ? { status: error.status, requestId: error.requestId } : undefined));
    }
    return;
  }
  await retryReplyPersistence(() => repo.accept(event.webhookEventId, receipt.requestId));
}
