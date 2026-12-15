import {
  safeRecordCommandError,
  type LineCommandErrorEventType,
  type LineCommandErrorRepository,
  type LineCommandErrorScope,
} from "../db/line-command-error-repository";
import { OperationalError } from "../shared/errors";
import type { Clock } from "../shared/time";
import type { CommandReply } from "./soldout";
import type { SupportedLineEvent } from "./types";

const SLASH_COMMAND_TOKEN = /^\/[a-zA-Z0-9ก-๙_-]+/;

export function isLikelySlashCommand(text: string): boolean {
  return SLASH_COMMAND_TOKEN.test(text.trim());
}

export function extractCommandName(event: SupportedLineEvent): string {
  if (event.type === "message") {
    const trimmed = event.message.text.trim();
    const match = SLASH_COMMAND_TOKEN.exec(trimmed);
    if (match) return match[0].toLowerCase();
    return "message";
  }

  const values = new URLSearchParams(event.postback.data);
  const messenger = values.get("messenger");
  if (messenger) return `postback:messenger:${messenger}`;
  const action = values.get("action");
  if (action) return `postback:${action}`;
  return "postback";
}

export function extractRawInput(event: SupportedLineEvent): string {
  if (event.type === "message") return event.message.text;
  return event.postback.data;
}

export function classifyRuntimeError(error: unknown): {
  errorCategory: string;
  errorMessage: string;
} {
  if (error instanceof OperationalError) {
    return {
      errorCategory: error.code,
      errorMessage: error.message || error.code,
    };
  }
  if (error instanceof Error) {
    return {
      errorCategory: "runtime_error",
      errorMessage: error.message || error.name || "Unknown error",
    };
  }
  return {
    errorCategory: "runtime_error",
    errorMessage: String(error),
  };
}

export function classifyBusinessReplyError(
  reply: CommandReply | null,
): { errorCategory: string; errorMessage: string } | null {
  if (!reply || reply.kind !== "text") return null;
  const text = reply.text.trim();
  if (!text) return null;

  if (text.startsWith("⚠️ ไม่พบสินค้า")) {
    return { errorCategory: "product_not_found", errorMessage: text };
  }
  if (/เป็น\s+Out\s+อยู่แล้ว/.test(text)) {
    return { errorCategory: "already_out", errorMessage: text };
  }
  if (text.includes("คำยืนยันหมดอายุหรือถูกใช้แล้ว")) {
    return { errorCategory: "confirmation_expired", errorMessage: text };
  }
  if (text.includes("ข้อมูลสินค้าเปลี่ยนแล้ว")) {
    return { errorCategory: "product_changed", errorMessage: text };
  }
  if (text.includes("ที่รอยืนยันหรือกำลังดำเนินการอยู่")) {
    return { errorCategory: "command_pending", errorMessage: text };
  }
  if (text.includes("สิทธิ์หรือการตั้งค่าเปลี่ยนแล้ว")) {
    return { errorCategory: "access_or_settings_changed", errorMessage: text };
  }
  if (text.includes("คำยืนยันราคาไม่ถูกต้อง")) {
    return { errorCategory: "invalid_confirmation_price", errorMessage: text };
  }
  if (text.includes("ไม่สามารถเริ่ม") || text.includes("ล้มเหลว")) {
    return { errorCategory: "workflow_action_failed", errorMessage: text };
  }
  if (text.startsWith("⚠️ ยกเลิกการขาย")) {
    return null; // User intentionally clicked Reject/Cancel.
  }
  if (text.startsWith("⚠️")) {
    return { errorCategory: "business_warning", errorMessage: text };
  }
  return null;
}

export async function recordLineEventError(
  repo: LineCommandErrorRepository | undefined,
  event: SupportedLineEvent,
  details: {
    errorScope: LineCommandErrorScope;
    errorCategory: string;
    errorMessage: string;
    commandName?: string;
    rawInput?: string | null;
    eventType?: LineCommandErrorEventType;
    userDisplayName?: string | null;
    groupName?: string | null;
  },
  clock?: Clock,
): Promise<void> {
  if (!repo) return;
  const occurredAt =
    event.type === "message" &&
    typeof event.timestamp === "number" &&
    Number.isFinite(event.timestamp)
      ? new Date(event.timestamp).toISOString()
      : (clock ?? { now: () => new Date() }).now().toISOString();

  await safeRecordCommandError(repo, {
    eventId: event.webhookEventId,
    occurredAt,
    groupId: event.source.groupId,
    groupName: details.groupName,
    userId: event.source.userId,
    userDisplayName: details.userDisplayName,
    eventType: details.eventType ?? event.type,
    commandName: details.commandName ?? extractCommandName(event),
    rawInput:
      details.rawInput !== undefined ? details.rawInput : extractRawInput(event),
    errorScope: details.errorScope,
    errorCategory: details.errorCategory,
    errorMessage: details.errorMessage,
  });
}

export async function recordLineRuntimeError(
  repo: LineCommandErrorRepository | undefined,
  event: SupportedLineEvent,
  error: unknown,
  clock?: Clock,
  names?: { userDisplayName?: string | null; groupName?: string | null },
): Promise<void> {
  const { errorCategory, errorMessage } = classifyRuntimeError(error);
  await recordLineEventError(
    repo,
    event,
    {
      errorScope: "system",
      errorCategory,
      errorMessage,
      userDisplayName: names?.userDisplayName,
      groupName: names?.groupName,
    },
    clock,
  );
}
