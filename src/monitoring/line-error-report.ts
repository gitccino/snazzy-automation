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
const MAX_REPORT_MESSAGES = 5;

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
  events: LineCommandErrorRecord[];
}

export interface DailyLineErrorSummary {
  bangkokDate: string;
  totalErrors: number;
  systemErrors: number;
  userInputErrors: number;
  businessErrors: number;
  groups: AggregatedCommandErrorGroup[];
}

export interface DailyLineErrorReportResult {
  bangkokDate: string;
  totalErrors: number;
  systemErrors: number;
  userInputErrors: number;
  businessErrors: number;
  targetGroupId: string | null;
  emptyDayMode: EmptyDayReportMode;
  sent: boolean;
  reason?: "empty_day_silent" | "no_destination_configured" | "dry_run";
  text: string;
  messages: string[];
  prunedCount: number;
}

const SCOPE_ORDER: Record<LineCommandErrorScope, number> = {
  system: 0,
  user_input: 1,
  business: 2,
};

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
      events: LineCommandErrorRecord[];
    }
  >();

  let systemErrors = 0;
  let userInputErrors = 0;
  let businessErrors = 0;

  for (const err of errors) {
    if (err.errorScope === "system") systemErrors += 1;
    else if (err.errorScope === "user_input") userInputErrors += 1;
    else businessErrors += 1;

    const key = `${err.errorScope}::${err.commandName}::${err.errorCategory}`;
    const existing = buckets.get(key);
    const timeStr = formatBangkokTime(err.occurredAt);
    if (existing) {
      existing.count += 1;
      existing.groups.add(err.groupId);
      existing.occurredTimesBangkok.push(timeStr);
      existing.events.push(err);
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
        events: [err],
      });
    }
  }

  const groups: AggregatedCommandErrorGroup[] = Array.from(buckets.values())
    .sort((a, b) => {
      if (a.errorScope !== b.errorScope) {
        return SCOPE_ORDER[a.errorScope] - SCOPE_ORDER[b.errorScope];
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
      events: bucket.events,
    }));

  return {
    bangkokDate,
    totalErrors: errors.length,
    systemErrors,
    userInputErrors,
    businessErrors,
    groups,
  };
}

function formatActorLabel(record: LineCommandErrorRecord): string {
  if (record.userDisplayName) {
    return `${record.userDisplayName} (${record.userId})`;
  }
  return record.userId;
}

function formatGroupLabel(record: LineCommandErrorRecord): string {
  if (record.groupName) {
    return `${record.groupName} (${record.groupId})`;
  }
  return record.groupId;
}

function formatDetailedEventBlock(record: LineCommandErrorRecord, index: number): string {
  const lines = [
    `${index}. [${formatBangkokTime(record.occurredAt)}] ${record.commandName} — ${record.errorCategory}`,
    `   กลุ่ม: ${formatGroupLabel(record)}`,
    `   ผู้ส่ง: ${formatActorLabel(record)}`,
  ];
  if (record.rawInput) {
    lines.push(`   ข้อความดิบ: ${record.rawInput}`);
  }
  lines.push(`   รายละเอียด: ${record.errorMessage}`);
  return lines.join("\n");
}

function chunkBlocks(blocks: string[]): string[] {
  const chunks: string[] = [];
  let current = "";
  let omitted = 0;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!.slice(0, LINE_MAX_TEXT_LENGTH - 120);
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= LINE_MAX_TEXT_LENGTH - 80) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      if (chunks.length >= MAX_REPORT_MESSAGES) {
        omitted = blocks.length - i;
        break;
      }
      current = block;
    } else {
      chunks.push(block);
      if (chunks.length >= MAX_REPORT_MESSAGES) {
        omitted = blocks.length - i - 1;
        break;
      }
    }
  }

  if (current && chunks.length < MAX_REPORT_MESSAGES) {
    chunks.push(current);
  } else if (current) {
    omitted += 1;
  }

  if (omitted > 0 && chunks.length > 0) {
    const lastIdx = chunks.length - 1;
    const suffix = `\n\n...และอีก ${omitted} รายการ (เกินขีดจำกัดข้อความ LINE)`;
    chunks[lastIdx] = `${chunks[lastIdx]!.slice(0, LINE_MAX_TEXT_LENGTH - suffix.length)}${suffix}`;
  }

  return chunks;
}

export function formatDailyLineErrorReportMessages(
  summary: DailyLineErrorSummary,
  options?: { environment?: string },
): string[] {
  const dateLabel = formatBangkokDateDisplay(summary.bangkokDate);
  const envTag = options?.environment ? ` [${options.environment}]` : "";

  if (summary.totalErrors === 0) {
    return [
      [
        `📊 รายงาน Error คำสั่ง LINE ประจำวัน (${dateLabel})${envTag}`,
        "✅ ไม่พบ Error จากการใช้คำสั่งในกลุ่ม LINE ตลอดทั้งวันนี้",
      ].join("\n"),
    ];
  }

  const header = [
    `🚨 รายงาน Error คำสั่ง LINE ประจำวัน (${dateLabel})${envTag}`,
    `รวมทั้งหมด ${summary.totalErrors} ครั้ง (ระบบ: ${summary.systemErrors} | พิมพ์คำสั่ง: ${summary.userInputErrors} | สถานะ/เงื่อนไข: ${summary.businessErrors})`,
  ].join("\n");

  const summaryLines = [
    "📌 สรุปแยกตามคำสั่งและประเภท:",
    ...summary.groups.map(
      (g) => `• [${g.errorScope}] ${g.commandName} — ${g.errorCategory} (${g.count} ครั้ง)`,
    ),
  ];

  const blocks: string[] = [header, summaryLines.join("\n")];

  const appendScopeDetails = (
    title: string,
    scope: LineCommandErrorScope,
  ) => {
    const scopeGroups = summary.groups.filter((g) => g.errorScope === scope);
    if (!scopeGroups.length) return;
    const events = scopeGroups.flatMap((g) => g.events).sort((a, b) =>
      a.occurredAt.localeCompare(b.occurredAt),
    );
    blocks.push(title);
    events.forEach((event, idx) => {
      blocks.push(formatDetailedEventBlock(event, idx + 1));
    });
  };

  appendScopeDetails(`🔧 System / Runtime Errors (${summary.systemErrors})`, "system");
  appendScopeDetails(`📝 User Input / Parsing Errors (${summary.userInputErrors})`, "user_input");
  appendScopeDetails(`📋 Business / State Errors (${summary.businessErrors})`, "business");

  return chunkBlocks(blocks);
}

export function formatDailyLineErrorReport(
  summary: DailyLineErrorSummary,
  options?: { environment?: string },
): string {
  return formatDailyLineErrorReportMessages(summary, options).join("\n\n");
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

async function enrichNamesBestEffort(
  errors: LineCommandErrorRecord[],
  env: Env & { __lineClientOverride?: LineClient },
  line: LineClient,
): Promise<LineCommandErrorRecord[]> {
  if (!errors.length || env.__lineClientOverride) return errors;

  const groupNames = new Map<string, string | null>();
  const userNames = new Map<string, string | null>();

  for (const err of errors) {
    if (err.groupName) groupNames.set(err.groupId, err.groupName);
    if (err.userDisplayName) userNames.set(`${err.groupId}:${err.userId}`, err.userDisplayName);
  }

  const missingGroups = [...new Set(errors.map((e) => e.groupId))].filter(
    (g) => !groupNames.has(g) && /^C[0-9a-f]{32}$/i.test(g),
  );
  await Promise.all(
    missingGroups.map(async (groupId) => {
      try {
        const res = await fetchForLineCommand(
          `https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/summary`,
          {
            headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
            signal: AbortSignal.timeout(1500),
          },
        );
        if (!res.ok) return;
        const body = (await res.json()) as { groupName?: unknown };
        if (typeof body.groupName === "string" && body.groupName.trim()) {
          groupNames.set(groupId, body.groupName.trim());
        }
      } catch {
        // Best-effort only.
      }
    }),
  );

  const missingUsers = [
    ...new Map(
      errors
        .filter((e) => !userNames.has(`${e.groupId}:${e.userId}`) && /^C[0-9a-f]{32}$/i.test(e.groupId) && /^U[0-9a-f]{32}$/i.test(e.userId))
        .map((e) => [`${e.groupId}:${e.userId}`, { groupId: e.groupId, userId: e.userId }]),
    ).values(),
  ];
  await Promise.all(
    missingUsers.map(async ({ groupId, userId }) => {
      try {
        const profile = await line.getGroupMemberProfile(groupId, userId);
        if (profile.displayName.trim()) {
          userNames.set(`${groupId}:${userId}`, profile.displayName.trim());
        }
      } catch {
        // Best-effort only.
      }
    }),
  );

  return errors.map((err) => ({
    ...err,
    groupName: err.groupName ?? groupNames.get(err.groupId) ?? null,
    userDisplayName: err.userDisplayName ?? userNames.get(`${err.groupId}:${err.userId}`) ?? null,
  }));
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

  const line =
    env.__lineClientOverride ??
    createLineClient({
      channelAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN,
      fetch: fetchForLineCommand,
    });

  const rawErrors = await repo.listByBangkokDate(bangkokDate);
  const errors = await enrichNamesBestEffort(rawErrors, env, line);
  const summary = aggregateLineCommandErrors(bangkokDate, errors);
  const messages = formatDailyLineErrorReportMessages(summary, {
    environment: env.ENVIRONMENT,
  });
  const text = messages.join("\n\n");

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
      businessErrors: 0,
      targetGroupId,
      emptyDayMode,
      sent: false,
      reason: "empty_day_silent",
      text,
      messages,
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
      businessErrors: summary.businessErrors,
      targetGroupId: null,
      emptyDayMode,
      sent: false,
      reason: "no_destination_configured",
      text,
      messages,
      prunedCount,
    };
  }

  if (options?.dryRun) {
    return {
      bangkokDate,
      totalErrors: summary.totalErrors,
      systemErrors: summary.systemErrors,
      userInputErrors: summary.userInputErrors,
      businessErrors: summary.businessErrors,
      targetGroupId,
      emptyDayMode,
      sent: false,
      reason: "dry_run",
      text,
      messages,
      prunedCount,
    };
  }

  for (const chunk of messages) {
    await line.pushMessage(targetGroupId, chunk);
  }

  return {
    bangkokDate,
    totalErrors: summary.totalErrors,
    systemErrors: summary.systemErrors,
    userInputErrors: summary.userInputErrors,
    businessErrors: summary.businessErrors,
    targetGroupId,
    emptyDayMode,
    sent: true,
    text,
    messages,
    prunedCount,
  };
}
