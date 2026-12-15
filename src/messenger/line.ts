import type { SupportedLineEvent } from "../line/types";
import type { CommandReply } from "../line/soldout";
import { classifyBusinessReplyError, recordLineEventError } from "../line/command-error";
import { messengerOverviewCard } from "./card";
import { bangkokDay, messengerCommandName, sanitizeMessengerEvent } from "./parser";
import {
  getOverview,
  handleMessengerAction,
  registerDelivery,
  sameConnection,
} from "./service";
import type { MessengerAction, MessengerDeps, MessengerResult } from "./types";

export function isMessengerEvent(event: SupportedLineEvent): boolean {
  return event.type === "message"
    ? !!event.messenger || messengerCommandName(event.message.text) !== null
    : new URLSearchParams(event.postback.data).has("messenger");
}
export function parseMessengerAction(data: string): MessengerAction | null {
  const values = new URLSearchParams(data),
    keys = Array.from(values.keys());
  const kind = values.get("messenger"),
    token = values.get("token");
  if (
    keys.length !== 2 ||
    new Set(keys).size !== 2 ||
    !keys.every((k) => k === "messenger" || k === "token") ||
    (kind !== "quote" && kind !== "complete") ||
    !token ||
    !/^[-A-Za-z0-9]{1,100}$/.test(token)
  )
    return null;
  return { kind, token };
}
export async function messengerAccessAllowed(
  event: SupportedLineEvent,
  deps: MessengerDeps | undefined,
): Promise<boolean> {
  if (!deps) return false;
  const policy = await deps.currentPolicy();
  if (
    !policy.allowedGroupIds.includes(event.source.groupId) ||
    !sameConnection(deps.connection, policy.connection)
  )
    return false;
  if (
    event.type === "postback" &&
    parseMessengerAction(event.postback.data)?.kind === "complete"
  )
    return policy.completionUserIds.includes(event.source.userId);
  return true;
}
export async function prepareMessengerReply(
  event: SupportedLineEvent,
  deps: MessengerDeps | undefined,
): Promise<CommandReply> {
  if (!deps)
    return {
      kind: "text",
      text: "⚠️ กรุณาตั้งค่าตารางแมสเซนเจอร์ก่อนใช้คำสั่งนี้",
    };
  let result: MessengerResult;
  if (event.type === "postback") {
    const action = parseMessengerAction(event.postback.data);
    if (!action) {
      const text = "⚠️ ปุ่มแมสเซนเจอร์ไม่ถูกต้อง";
      await recordLineEventError(
        deps.errorRepo,
        event,
        {
          errorScope: "user_input",
          errorCategory: "invalid_messenger_postback",
          errorMessage: text,
        },
        deps.clock,
      );
      return { kind: "text", text };
    }
    result = await handleMessengerAction(
      action,
      { groupId: event.source.groupId, userId: event.source.userId },
      deps,
    );
  } else {
    const safe = sanitizeMessengerEvent(event);
    if (safe.type !== "message") throw new Error("Invalid messenger event");
    const parsed = safe.messenger;
    if (!parsed?.ok) {
      const text =
        parsed?.code === "invalid_pickup_command"
          ? "⚠️ ไม่สามารถบันทึกนัดรับได้"
          : parsed?.code === "multiple_pickup_product_ids"
            ? "⚠️ กรุณาระบุสินค้าเพียงรายการเดียว เช่น /pickup A-100"
            : "⚠️ ไม่สามารถบันทึกแมสได้";
      await recordLineEventError(
        deps.errorRepo,
        safe,
        {
          errorScope: "user_input",
          errorCategory: parsed?.code ?? "invalid_messenger_command",
          errorMessage: text,
        },
        deps.clock,
      );
      return { kind: "text", text };
    }
    const c = parsed.command;
    result =
      c.type === "mess-overview"
        ? await getOverview(
            bangkokDay(deps.clock.now().getTime()),
            c.page,
            event.source.groupId,
            deps,
          )
        : await registerDelivery(
            c,
            {
              eventId: event.webhookEventId,
              messageId: event.message.id,
              timestamp: event.timestamp!,
              quoteToken: event.message.quoteToken ?? null,
              groupId: event.source.groupId,
              userId: event.source.userId,
            },
            deps,
          );
  }
  if (result.kind === "quote")
    return {
      kind: "quoted-text",
      text: result.text,
      quoteToken: result.quoteToken,
    };
  if (result.kind === "overview")
    return {
      kind: "flex",
      ...messengerOverviewCard(result.overview, deps.clock.now()),
    };
  if (result.kind === "text") {
    const business = classifyBusinessReplyError(result);
    if (business) {
      await recordLineEventError(
        deps.errorRepo,
        event,
        { errorScope: "business", ...business },
        deps.clock,
      );
    }
  }
  return result;
}
