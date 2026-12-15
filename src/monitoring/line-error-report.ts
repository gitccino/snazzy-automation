import {
  createLineCommandErrorRepository,
  type LineCommandErrorRecord,
  type LineCommandErrorScope,
} from "../db/line-command-error-repository";
import type { Env } from "../env";
import { createLineClient, type LineClient } from "../line/client";
import { fetchForLineCommand } from "../routes/line";
import { loadSettingsSnapshot } from "../settings/runtime";
import { todayBangkokDate, type Clock } from "../shared/time";

export const DAILY_LINE_ERROR_REPORT_CRON = "0 14 * * *";
export const DEFAULT_LINE_ERROR_RETENTION_DAYS = 30;
const LINE_MAX_TEXT_LENGTH = 5000;

export type EmptyDayReportMode = "send" | "silent";

export interface AggregatedCommandErrorGroup {
  errorScope: LineCommandErrorScope;
  commandName: string;
  errorCategory: string;
  count: number;
  distinctGroups: number;
  sampleMessage: string;
  sampleInput: string | null;
  occurredTimesBangkok: string[];
}

export interface DailyLineErrorSummary {
  bangkokDate: string;
  totalErrors: number;
  systemErrors: number;
  userInputErrors: number;
  groups: AggregatedCommandErrorGroup[];
}

export interface DailyLineErrorReportResult {
  bangkokDate: string;
  totalErrors: number;
  systemErrors: number;
  userInputErrors: number;
  targetGroupId: string | null;
  emptyDayMode: EmptyDayReportMode;
  sent: boolean;
  reason?: "empty_day_silent" | "no_destination_configured" | "dry_run";
  text: string;
  prunedCount: number;
}

function formatBangkokDateDisplay(bangkokDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(bangkokDate);
  if (!match) return bangkokDate;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function formatBangkokTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "--:--";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Bangkok",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function singleLinePreview(value: string, maxLength = 120): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1)}…`;
}

export function aggregateLineCommandErrors(
  bangkokDate: string,
  errors: LineCommandErrorRecord[],
): DailyLineErrorSummary {
  const buckets = new Map<
    string,
    {
      errorScope: LineCommandErrorScope;
      commandName: string;
      errorCategory: string;
      count: number;
      groups: Set<string>;
      sampleMessage: string;
      sampleInput: string | null;
      occurredTimesBangkok: string[];
    }
  >();

  let systemErrors = 0;
  let userInputErrors = 0;

  for (const err of errors) {
    if (err.errorScope === "system") systemErrors += 1;
    else userInputErrors += 1;

    const key = `${err.errorScope}::${err.commandName}::${err.errorCategory}`;
    const existing = buckets.get(key);
    const timeStr = formatBangkokTime(err.occurredAt);
    if (existing) {
      existing.count += 1;
      existing.groups.add(err.groupId);
      if (existing.occurredTimesBangkok.length < 5) {
        existing.occurredTimesBangkok.push(timeStr);
      }
      if (!existing.sampleInput && err.rawInput) {
        existing.sampleInput = err.rawInput;
      }
    } else {
      buckets.set(key, {
        errorScope: err.errorScope,
        commandName: err.commandName,
        errorCategory: err.errorCategory,
        count: 1,
        groups: new Set([err.groupId]),
        sampleMessage: err.errorMessage,
        sampleInput: err.rawInput,
        occurredTimesBangkok: [timeStr],
      });
    }
  }

  const groups: AggregatedCommandErrorGroup[] = Array.from(buckets.values())
    .sort((a, b) => {
      if (a.errorScope !== b.errorScope) {
        return a.errorScope === "system" ? -1 : 1;
      }
      if (b.count !== a.count) return b.count - a.count;
      const byCommand = a.commandName.localeCompare(b.commandName);
      if (byCommand !== 0) return byCommand;
      return a.errorCategory.localeCompare(b.errorCategory);
    })
    .map((bucket) => ({
      errorScope: bucket.errorScope,
      commandName: bucket.commandName,
      errorCategory: bucket.errorCategory,
      count: bucket.count,
      distinctGroups: bucket.groups.size,
      sampleMessage: bucket.sampleMessage,
      sampleInput: bucket.sampleInput,
      occurredTimesBangkok: bucket.occurredTimesBangkok,
    }));

  return {
    bangkokDate,
    totalErrors: errors.length,
    systemErrors,
    userInputErrors,
    groups,
  };
}

function formatGroupEntry(group: AggregatedCommandErrorGroup): string {
  const lines = [`• ${group.commandName} — ${group.errorCategory} (${group.count} ครั้ง)`];
  if (group.errorScope === "user_input" && group.sampleInput) {
    lines.push(`  ตัวอย่างคำสั่ง: ${singleLinePreview(group.sampleInput)}`);
  }
  lines.push(`  รายละเอียด: ${singleLinePreview(group.sampleMessage)}`);
  const times = group.occurredTimesBangkok.join(", ");
  const extra = group.count > group.occurredTimesBangkok.length ? ` (+${group.count - group.occurredTimesBangkok.length})` : "";
  lines.push(`  เวลา: ${times}${extra}`);
  return lines.join("\n");
}

export function formatDailyLineErrorReport(
  summary: DailyLineErrorSummary,
  options?: { environment?: string },
): string {
  const dateLabel = formatBangkokDateDisplay(summary.bangkokDate);
  const envTag = options?.environment ? ` [${options.environment}]` : "";

  if (summary.totalErrors === 0) {
    return [
      `📊 รายงาน Error คำสั่ง LINE ประจำวัน (${dateLabel})${envTag}`,
      "✅ ไม่พบ Error จากการใช้คำสั่งในกลุ่ม LINE ตลอดทั้งวันนี้",
    ].join("\n");
  }

  const header = [
    `🚨 รายงาน Error คำสั่ง LINE ประจำวัน (${dateLabel})${envTag}`,
    `รวมทั้งหมด ${summary.totalErrors} ครั้ง (ระบบ: ${summary.systemErrors} | การพิมพ์คำสั่ง: ${summary.userInputErrors})`,
  ].join("\n");

  const systemGroups = summary.groups.filter((g) => g.errorScope === "system");
  const userGroups = summary.groups.filter((g) => g.errorScope === "user_input");

  const sections: string[] = [header];
  let omitted = 0;

  const appendSection = (title: string, items: AggregatedCommandErrorGroup[]) => {
    if (!items.length) return;
    const sectionLines = [title];
    for (let i = 0; i < items.length; i++) {
      const entry = formatGroupEntry(items[i]!);
      const candidate = [...sections, [...sectionLines, entry].join("\n")].join("\n\n");
      if (candidate.length > LINE_MAX_TEXT_LENGTH - 80) {
        omitted += items.length - i;
        break;
      }
      sectionLines.push(entry);
    }
    if (sectionLines.length > 1) {
      sections.push(sectionLines.join("\n"));
    }
  };

  appendSection(`🔧 System / Runtime Errors (${summary.systemErrors})`, systemGroups);
  appendSection(`📝 User Input / Parsing Errors (${summary.userInputErrors})`, userGroups);

  if (omitted > 0) {
    sections.push(`...และอีก ${omitted} กลุ่ม error`);
  }

  return sections.join("\n\n").slice(0, LINE_MAX_TEXT_LENGTH);
}

export function resolveEmptyDayMode(
  env: Pick<Env, "LINE_ERROR_REPORT_EMPTY_DAY_MODE">,
  override?: EmptyDayReportMode,
): EmptyDayReportMode {
  if (override === "send" || override === "silent") return override;
  if (env.LINE_ERROR_REPORT_EMPTY_DAY_MODE === "silent") return "silent";
  return "send";
}

export async function resolveErrorReportGroupId(
  env: Env,
): Promise<string | null> {
  try {
    const snapshot = await loadSettingsSnapshot(env);
    const fromSettings = snapshot.config.lineErrorReportGroupId?.trim();
    if (fromSettings) return fromSettings;
  } catch {
    // Fall back to explicit env var if settings are unavailable.
  }
  const fromEnv = env.LINE_ERROR_REPORT_GROUP_ID?.trim();
  return fromEnv ? fromEnv : null;
}

export async function runDailyLineErrorReport(
  env: Env & { __lineClientOverride?: LineClient },
  options?: {
    clock?: Clock;
    bangkokDate?: string;
    emptyDayMode?: EmptyDayReportMode;
    dryRun?: boolean;
    retentionDays?: number;
  },
): Promise<DailyLineErrorReportResult> {
  const clock = options?.clock ?? { now: () => new Date() };
  const bangkokDate = options?.bangkokDate ?? todayBangkokDate(clock);
  const emptyDayMode = resolveEmptyDayMode(env, options?.emptyDayMode);
  const repo = createLineCommandErrorRepository(env.DB, clock);

  const errors = await repo.listByBangkokDate(bangkokDate);
  const summary = aggregateLineCommandErrors(bangkokDate, errors);
  const text = formatDailyLineErrorReport(summary, {
    environment: env.ENVIRONMENT,
  });

  let prunedCount = 0;
  try {
    const retentionDays = options?.retentionDays ?? DEFAULT_LINE_ERROR_RETENTION_DAYS;
    const cutoff = new Date(clock.now().getTime() - retentionDays * 86_400_000).toISOString();
    prunedCount = await repo.pruneOlderThan(cutoff);
  } catch (error) {
    console.error("Failed to prune old LINE command errors", error);
  }

  const targetGroupId = await resolveErrorReportGroupId(env);

  if (summary.totalErrors === 0 && emptyDayMode === "silent") {
    return {
      bangkokDate,
      totalErrors: 0,
      systemErrors: 0,
      userInputErrors: 0,
      targetGroupId,
      emptyDayMode,
      sent: false,
      reason: "empty_day_silent",
      text,
      prunedCount,
    };
  }

  if (!targetGroupId) {
    console.warn("Skipping daily LINE error report: LINE_ERROR_REPORT_GROUP_ID is not configured");
    return {
      bangkokDate,
      totalErrors: summary.totalErrors,
      systemErrors: summary.systemErrors,
      userInputErrors: summary.userInputErrors,
      targetGroupId: null,
      emptyDayMode,
      sent: false,
      reason: "no_destination_configured",
      text,
      prunedCount,
    };
  }

  if (options?.dryRun) {
    return {
      bangkokDate,
      totalErrors: summary.totalErrors,
      systemErrors: summary.systemErrors,
      userInputErrors: summary.userInputErrors,
      targetGroupId,
      emptyDayMode,
      sent: false,
      reason: "dry_run",
      text,
      prunedCount,
    };
  }

  const line =
    env.__lineClientOverride ??
    createLineClient({
      channelAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN,
      fetch: fetchForLineCommand,
    });

  await line.pushMessage(targetGroupId, text);

  return {
    bangkokDate,
    totalErrors: summary.totalErrors,
    systemErrors: summary.systemErrors,
    userInputErrors: summary.userInputErrors,
    targetGroupId,
    emptyDayMode,
    sent: true,
    text,
    prunedCount,
  };
}
