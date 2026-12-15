import { todayBangkokDate, type Clock } from "../shared/time";

export type LineCommandErrorEventType = "message" | "postback" | "followup";
export type LineCommandErrorScope = "system" | "user_input" | "business";

export interface LineCommandErrorInput {
  id?: string;
  eventId: string;
  occurredAt?: string;
  bangkokDate?: string;
  groupId: string;
  groupName?: string | null;
  userId: string;
  userDisplayName?: string | null;
  eventType: LineCommandErrorEventType;
  commandName: string;
  rawInput?: string | null;
  errorScope: LineCommandErrorScope;
  errorCategory: string;
  errorMessage: string;
}

export interface LineCommandErrorRecord {
  id: string;
  eventId: string;
  occurredAt: string;
  bangkokDate: string;
  groupId: string;
  groupName: string | null;
  userId: string;
  userDisplayName: string | null;
  eventType: LineCommandErrorEventType;
  commandName: string;
  rawInput: string | null;
  errorScope: LineCommandErrorScope;
  errorCategory: string;
  errorMessage: string;
  createdAt: string;
}

export interface LineCommandErrorRepository {
  record(input: LineCommandErrorInput): Promise<void>;
  listByBangkokDate(bangkokDate: string): Promise<LineCommandErrorRecord[]>;
  pruneOlderThan(cutoffIso: string): Promise<number>;
}

const MAX_RAW_INPUT_LENGTH = 1000;
const MAX_ERROR_MESSAGE_LENGTH = 1000;

function truncate(value: string, maxLength: number): string {
  const normalized = value.trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1)}…`;
}

function bangkokDateForIso(iso: string): string {
  const parsed = new Date(iso);
  if (!Number.isFinite(parsed.getTime())) {
    return todayBangkokDate({ now: () => new Date() });
  }
  return todayBangkokDate({ now: () => parsed });
}

interface LineCommandErrorRow {
  id: string;
  event_id: string;
  occurred_at: string;
  bangkok_date: string;
  group_id: string;
  group_name: string | null;
  user_id: string;
  user_display_name: string | null;
  event_type: LineCommandErrorEventType;
  command_name: string;
  raw_input: string | null;
  error_scope: LineCommandErrorScope;
  error_category: string;
  error_message: string;
  created_at: string;
}

export function createLineCommandErrorRepository(
  db: D1Database,
  clock: Clock = { now: () => new Date() },
): LineCommandErrorRepository {
  return {
    async record(input) {
      const nowIso = clock.now().toISOString();
      const occurredAt = input.occurredAt ?? nowIso;
      const bangkokDate = input.bangkokDate ?? bangkokDateForIso(occurredAt);
      const id = input.id ?? `${input.eventId}:${input.errorCategory}`;
      const rawInput =
        input.rawInput === undefined || input.rawInput === null
          ? null
          : truncate(input.rawInput, MAX_RAW_INPUT_LENGTH);
      const errorMessage = truncate(
        input.errorMessage || input.errorCategory,
        MAX_ERROR_MESSAGE_LENGTH,
      );
      const groupName = input.groupName?.trim() || null;
      const userDisplayName = input.userDisplayName?.trim() || null;

      await db
        .prepare(
          `INSERT OR IGNORE INTO line_command_errors (
            id, event_id, occurred_at, bangkok_date, group_id, group_name,
            user_id, user_display_name, event_type, command_name, raw_input,
            error_scope, error_category, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          input.eventId,
          occurredAt,
          bangkokDate,
          input.groupId,
          groupName,
          input.userId,
          userDisplayName,
          input.eventType,
          input.commandName,
          rawInput,
          input.errorScope,
          input.errorCategory,
          errorMessage,
          nowIso,
        )
        .run();
    },

    async listByBangkokDate(bangkokDate) {
      const rows = await db
        .prepare(
          `SELECT id, event_id, occurred_at, bangkok_date, group_id, group_name,
                  user_id, user_display_name, event_type, command_name, raw_input,
                  error_scope, error_category, error_message, created_at
           FROM line_command_errors
           WHERE bangkok_date = ?
           ORDER BY occurred_at ASC, id ASC`,
        )
        .bind(bangkokDate)
        .all<LineCommandErrorRow>();

      return (rows.results ?? []).map((row) => ({
        id: row.id,
        eventId: row.event_id,
        occurredAt: row.occurred_at,
        bangkokDate: row.bangkok_date,
        groupId: row.group_id,
        groupName: row.group_name ?? null,
        userId: row.user_id,
        userDisplayName: row.user_display_name ?? null,
        eventType: row.event_type,
        commandName: row.command_name,
        rawInput: row.raw_input,
        errorScope: row.error_scope,
        errorCategory: row.error_category,
        errorMessage: row.error_message,
        createdAt: row.created_at,
      }));
    },

    async pruneOlderThan(cutoffIso) {
      const result = await db
        .prepare(`DELETE FROM line_command_errors WHERE created_at < ?`)
        .bind(cutoffIso)
        .run();
      return result.meta?.changes ?? 0;
    },
  };
}

export async function safeRecordCommandError(
  repo: LineCommandErrorRepository | undefined,
  input: LineCommandErrorInput,
): Promise<void> {
  if (!repo) return;
  try {
    await repo.record(input);
  } catch (error) {
    console.error("Failed to record LINE command error", {
      eventId: input.eventId,
      commandName: input.commandName,
      errorCategory: input.errorCategory,
      error,
    });
  }
}
