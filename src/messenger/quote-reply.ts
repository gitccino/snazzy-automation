import { createLineReplyRepository } from "../db/line-reply-repository";
import type { Env } from "../env";
import { LineReplyError } from "../line/client";
import { recordLineRuntimeError } from "../line/command-error";
import { renderCommandReply } from "../line/reply-renderer";
import { retryReplyPersistence } from "../line/reply-delivery";
import type { LineIngressEvent } from "../line/types";
import { createWebhookDeps } from "../routes/line";
import { loadSettingsSnapshot } from "../settings/runtime";
import type { CommandReply } from "../line/soldout";
import type { OperationContext } from "../settings/schema";
import {
  messengerAccessAllowed,
  parseMessengerAction,
  prepareMessengerReply,
} from "./line";

export function isDirectMessengerQuote(event: LineIngressEvent): boolean {
  return (
    event.type === "postback" &&
    parseMessengerAction(event.postback.data)?.kind === "quote"
  );
}

// Both the bounded ingress attempt and its durable Workflow handoff use this
// exact dispatch owner. No provider retry is allowed after the CAS succeeds.
export async function replyMessengerQuote(
  env: Env,
  event: LineIngressEvent,
  receivedAt: string,
  context: OperationContext,
  path: "webhook" | "workflow" = "workflow",
): Promise<void> {
  if (event.type !== "postback" || !isDirectMessengerQuote(event))
    throw new Error("invalid_direct_quote");
  const owner = `direct-quote:${event.webhookEventId}`;
  const deps = await createWebhookDeps(env, owner, context);
  const repo = createLineReplyRepository(env.DB, deps.clock);
  const fresh = (at: string) =>
    Number.isFinite(Date.parse(at)) &&
    deps.clock.now().getTime() - Date.parse(at) <= 45_000;
  if (!event.replyToken.trim() || !fresh(receivedAt)) return;
  const failureReply: CommandReply = {
    kind: "text",
    text: "⚠️ ประมวลผลคำสั่งไม่สำเร็จ กรุณาตรวจสอบข้อมูลก่อนส่งคำสั่งซ้ำ",
  };
  // Persist first receipt before any provider read. A terminated preparation can
  // then be adopted on redelivery without refreshing the reply-token lifetime.
  const input = {
    eventId: event.webhookEventId,
    groupId: event.source.groupId,
    workflowId: owner,
    receivedAt,
    messages: renderCommandReply(failureReply, deps.publicBaseUrl),
  };
  const originalReceipt = (await repo.prepareStandaloneReply(input))?.receivedAt;
  if (!originalReceipt || !fresh(originalReceipt)) return;
  let reply: CommandReply;
  try {
    reply = await prepareMessengerReply(event, deps.messenger);
  } catch (error) {
    await recordLineRuntimeError(deps.errorRepo, event, error, deps.clock);
    reply = failureReply;
  }
  const messages = renderCommandReply(reply, deps.publicBaseUrl);
  // The delivery may have been read under a now-revoked connection or group.
  // Withhold the entire prepared response, including fallback information.
  const allowed = deps.messenger
    ? await messengerAccessAllowed(event, deps.messenger)
    : await (async () => {
        const current = (await loadSettingsSnapshot(env)).config;
        return (
          current.lineAllowedGroupIds.includes(event.source.groupId) &&
          !current.airtableMessengerDeliveriesTableId
        );
      })();
  if (!allowed || !fresh(originalReceipt)) return;
  if (
    !(await repo.beginStandaloneReply({
      ...input,
      receivedAt: originalReceipt,
      messages,
    }))
  )
    return;
  console.info("messenger_quote_dispatch", {
    eventId: event.webhookEventId,
    path,
    receiptToDispatchMs:
      deps.clock.now().getTime() - Date.parse(originalReceipt),
  });
  let receipt: { requestId: string | null };
  try {
    receipt = await deps.line.sendReplyMessages(event.replyToken, messages);
  } catch (error) {
    if (
      error instanceof LineReplyError &&
      error.classification === "definite_rejection"
    ) {
      await retryReplyPersistence(() =>
        repo.reject(event.webhookEventId, error.disposition, {
          status: error.status,
          requestId: error.requestId,
        }),
      );
    } else {
      await retryReplyPersistence(() =>
        repo.markUncertain(
          event.webhookEventId,
          error instanceof LineReplyError
            ? { status: error.status, requestId: error.requestId }
            : undefined,
        ),
      );
    }
    return;
  }
  await retryReplyPersistence(() =>
    repo.accept(event.webhookEventId, receipt.requestId),
  );
}
