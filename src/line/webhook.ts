import { renderCommandReply } from "./reply-renderer";
import { isMessengerEvent, prepareMessengerReply, messengerAccessAllowed } from "../messenger/line";
import type { MessengerDeps } from "../messenger/types";
import type { AuditLog } from "../db/audit";
import type { LineCommandErrorRepository } from "../db/line-command-error-repository";
import type { LineRepository } from "../db/line-repository";
import {
  classifyBusinessReplyError,
  isLikelySlashCommand,
  recordLineEventError,
  recordLineRuntimeError,
} from "./command-error";
import type { IdGenerator } from "../shared/ids";
import type { Clock } from "../shared/time";
import type { InventoryClient } from "./airtable-inventory";
import type { LineClient } from "./client";
import { parseErrorText } from "./messages";
import { parseLineCommand } from "./parser";
import { prepareInventoryStatus, resolveInventoryStatus } from "./inventory-status";
import { prepareRevert, resolveRevert } from "./revert";
import { handleReadOnlyCommand, type ReadOnlyDeps } from "./search";
import {
  prepareSoldout,
  resolveSoldout,
  type CommandReply,
  type SoldoutDeps,
} from "./soldout";
import type { LineActor, SupportedLineEvent } from "./types";

export interface WebhookDeps extends ReadOnlyDeps, SoldoutDeps {
  messenger?: MessengerDeps;
  errorRepo?: LineCommandErrorRepository;
  allowedGroupId?: string;
  allowedGroupIds?: string[];
  confirmationEnabled: boolean;
  line: LineClient;
  repo: LineRepository;
  audit: AuditLog;
  inventory: InventoryClient;
  clock: Clock;
  ids: IdGenerator;
}

function parsePostback(data: string): {
  action: "soldout" | "revert" | "inventory-status";
  decision: "approve" | "reject";
  token: string;
} | null {
  const values = new URLSearchParams(data);
  const keys = Array.from(values.keys());
  if (
    keys.length !== 3 ||
    new Set(keys).size !== 3 ||
    !keys.every(
      (key) => key === "action" || key === "decision" || key === "token",
    )
  ) {
    return null;
  }
  const action = values.get("action");
  const decision = values.get("decision");
  const token = values.get("token");
  if (
    (action !== "soldout" && action !== "revert" && action !== "inventory-status") ||
    (decision !== "approve" && decision !== "reject") ||
    token === null ||
    token.length === 0
  ) {
    return null;
  }
  return { action, decision, token };
}

async function actorFor(
  event: SupportedLineEvent,
  line: LineClient,
): Promise<LineActor> {
  const profile = await line.getGroupMemberProfile(
    event.source.groupId,
    event.source.userId,
  );
  return {
    userId: event.source.userId,
    displayName: profile.displayName,
    groupId: event.source.groupId,
  };
}

export async function sendCommandReply(replyToken: string, reply: CommandReply, line: LineClient, publicBaseUrl: string): Promise<void> {
  const messages = renderCommandReply(reply, publicBaseUrl);
  await line.sendReplyMessages(replyToken, messages);
}

export async function prepareLineReply(
  event: SupportedLineEvent,
  deps: WebhookDeps,
  correlationId = event.webhookEventId,
): Promise<CommandReply | null> {
  if (isMessengerEvent(event)) {
    if (!deps.messenger) {
      const text = "⚠️ กรุณาตั้งค่าตารางแมสเซนเจอร์ก่อนใช้คำสั่งนี้";
      await recordLineEventError(
        deps.errorRepo,
        event,
        {
          errorScope: "system",
          errorCategory: "messenger_not_configured",
          errorMessage: text,
        },
        deps.clock,
      );
      return { kind: "text", text };
    }
    return prepareMessengerReply(event, deps.messenger);
  }
  if (event.type === "message") {
    const parsed = parseLineCommand(event.message.text);
    if (!parsed.ok) {
      if (parsed.code === "unknown_command") {
        if (isLikelySlashCommand(event.message.text)) {
          await recordLineEventError(
            deps.errorRepo,
            event,
            {
              errorScope: "user_input",
              errorCategory: "unknown_command",
              errorMessage: parseErrorText(parsed.code),
            },
            deps.clock,
          );
        }
        return null;
      }
      const text = parseErrorText(parsed.code);
      await recordLineEventError(
        deps.errorRepo,
        event,
        {
          errorScope: "user_input",
          errorCategory: parsed.code,
          errorMessage: text,
        },
        deps.clock,
      );
      return { kind: "text", text };
    }
    if (parsed.command.type === "inventory-status") {
      const actor = await actorFor(event, deps.line);
      const reply = await prepareInventoryStatus(parsed.command, actor, event.webhookEventId, deps);
      const business = classifyBusinessReplyError(reply);
      if (business) {
        await recordLineEventError(
          deps.errorRepo,
          event,
          { errorScope: "business", ...business, userDisplayName: actor.displayName },
          deps.clock,
        );
      }
      return reply;
    }
    if (parsed.command.type !== "soldout" && parsed.command.type !== "revert") {
      const rawReply = await handleReadOnlyCommand(parsed.command, deps, event.webhookEventId);
      const reply: CommandReply = typeof rawReply === "string" ? { kind: "text", text: rawReply } : rawReply;
      const business = classifyBusinessReplyError(reply);
      if (business) {
        await recordLineEventError(
          deps.errorRepo,
          event,
          { errorScope: "business", ...business },
          deps.clock,
        );
      }
      return reply;
    }
    const actor = await actorFor(event, deps.line);
    const reply = parsed.command.type === "soldout"
      ? await prepareSoldout(
          parsed.command,
          actor,
          event.webhookEventId,
          deps.confirmationEnabled,
          deps,
        )
      : await prepareRevert(actor, event.webhookEventId, deps);
    const business = classifyBusinessReplyError(reply);
    if (business) {
      await recordLineEventError(
        deps.errorRepo,
        event,
        { errorScope: "business", ...business, userDisplayName: actor.displayName },
        deps.clock,
      );
    }
    return reply;
  }
  const postback = parsePostback(event.postback.data);
  if (postback === null) {
    const text = "คำยืนยันไม่ถูกต้อง";
    await recordLineEventError(
      deps.errorRepo,
      event,
      {
        errorScope: "user_input",
        errorCategory: "invalid_postback",
        errorMessage: text,
      },
      deps.clock,
    );
    return { kind: "text", text };
  }
  const actor = await actorFor(event, deps.line);
  const reply = postback.action === "inventory-status"
    ? await resolveInventoryStatus(postback.decision, postback.token, actor, event.webhookEventId, correlationId, deps)
    : postback.action === "soldout"
      ? await resolveSoldout(
          postback.decision,
          postback.token,
          actor,
          event.webhookEventId,
          correlationId,
          deps,
        )
      : await resolveRevert(
          postback.decision,
          postback.token,
          actor,
          event.webhookEventId,
          correlationId,
          deps,
        );
  const business = classifyBusinessReplyError(reply);
  if (business) {
    await recordLineEventError(
      deps.errorRepo,
      event,
      { errorScope: "business", ...business, userDisplayName: actor.displayName },
      deps.clock,
    );
  }
  return reply;
}

export async function processLineEvents(
  events: SupportedLineEvent[],
  deps: WebhookDeps,
): Promise<void> {
  const failures: unknown[] = [];
  for (const event of events) {
    let claimed = false;
    let dispatchStarted = false;
    try {
      claimed = await deps.repo.claimEvent(
        event.webhookEventId,
        event.source.groupId,
      );
      if (!claimed) continue;
      const correlationId = deps.ids.next();
      if (
        !(deps.allowedGroupIds ?? [deps.allowedGroupId]).includes(
          event.source.groupId,
        )
      ) {
        await deps.audit.record({
          correlationId,
          actor: `line:${event.source.userId}`,
          action: "line_disallowed_group",
          beforeValue: null,
          afterValue: null,
        });
        continue;
      }

      const savedReply = isMessengerEvent(event) ? null : await deps.repo.findEventReply(event.webhookEventId);
      if (savedReply !== null) {
        dispatchStarted = true;
        await sendCommandReply(
          event.replyToken,
          savedReply,
          deps.line,
          deps.publicBaseUrl,
        );
        continue;
      }
      const deliver = async (reply: CommandReply) => {
        if (isMessengerEvent(event) && deps.messenger && !(await messengerAccessAllowed(event, deps.messenger))) {
          const text = "⚠️ สิทธิ์หรือการตั้งค่าเปลี่ยนแล้ว กรุณาขอรายการใหม่";
          await recordLineEventError(
            deps.errorRepo,
            event,
            {
              errorScope: "business",
              errorCategory: "access_or_settings_changed",
              errorMessage: text,
            },
            deps.clock,
          );
          dispatchStarted = true;
          await deps.line.replyText(event.replyToken, text);
          return;
        }
        await deps.repo.saveEventReply(event.webhookEventId, reply);
        dispatchStarted = true;
        await sendCommandReply(
          event.replyToken,
          reply,
          deps.line,
          deps.publicBaseUrl,
        );
      };
      const reply = await prepareLineReply(event, deps, correlationId);
      if (reply !== null) await deliver(reply);
    } catch (error) {
      await recordLineRuntimeError(deps.errorRepo, event, error, deps.clock);
      failures.push(error);
      if (claimed && !dispatchStarted) {
        try {
          await deps.repo.releaseEvent(event.webhookEventId);
        } catch (releaseError) {
          failures.push(releaseError);
        }
      }
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "LINE webhook batch failed");
}
