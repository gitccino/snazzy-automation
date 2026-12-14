import { z } from "zod";

import { dispatchStages, type DispatchStage } from "../../../src/messenger/dispatch-stage";

export const stages = dispatchStages;
export const stageLabels = {
  waiting: "รอเตรียม",
  preparing: "กำลังเตรียม",
  ready: "พร้อมส่ง",
  sent: "ส่งแล้ว",
} satisfies Record<Stage, string>;
export type Stage = DispatchStage;
const timestamp = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)));
export const jobSchema = z.object({
  id: z.string(),
  productId: z.string(),
  methodId: z.string(),
  stage: z.enum(stages),
  submitter: z.string(),
  scheduledAt: timestamp.nullable(),
  recordedAt: timestamp,
  claimedBy: z.string().nullable(),
  completedAt: timestamp.nullable().optional(),
  version: z.number().int().nonnegative(),
});
export const snapshotSchema = z.object({
  scope: z.string(),
  revision: z.number().int().nonnegative(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  methods: z.array(z.object({ id: z.string(), label: z.string() })),
  jobs: z.array(jobSchema),
  total: z.number().int().nonnegative().optional(),
});
export const recordsSnapshotSchema = snapshotSchema.extend({
  jobs: z.array(jobSchema.required({ completedAt: true })),
  total: z.number().int().nonnegative(),
});
export const detailSchema = jobSchema.extend({
  originalText: z.string().nullable(),
});
export const revisionSchema = snapshotSchema.pick({
  scope: true,
  revision: true,
  day: true,
});
export type DispatchJob = z.infer<typeof jobSchema>;
export type DispatchSnapshot = z.infer<typeof snapshotSchema> & {
  recordsWindow?: { page: number; size: number };
};
export type DispatchDetail = z.infer<typeof detailSchema>;
export type JobPatch = {
  version: number;
  stage?: Stage;
  methodId?: string;
  scheduledAt?: string | null;
};
export function bangkokDay(date: Date | string = new Date()): string {
  return new Date(new Date(date).getTime() + 7 * 3_600_000)
    .toISOString()
    .slice(0, 10);
}
export function jobIsFuture(job: DispatchJob, day: string): boolean {
  return job.stage !== "sent" && job.scheduledAt !== null && bangkokDay(job.scheduledAt) > day;
}
export function jobTimestamp(job: DispatchJob): string {
  return job.scheduledAt ?? job.recordedAt;
}
type WaitingDateBucket = "today" | "yesterday" | "older";
type WaitingDateGroup = {
  id: WaitingDateBucket;
  label: string;
  jobs: DispatchJob[];
};
export function groupWaitingJobs(jobs: DispatchJob[], day: string): {
  current: WaitingDateGroup[];
  tomorrow: DispatchJob[];
  later: DispatchJob[];
} {
  const previousDay = new Date(Date.parse(`${day}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const nextDay = new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const today: WaitingDateGroup = { id: "today", label: "วันนี้", jobs: [] };
  const yesterday: WaitingDateGroup = { id: "yesterday", label: "เมื่อวาน", jobs: [] };
  const older: WaitingDateGroup = { id: "older", label: "ค้างจากวันก่อน", jobs: [] };
  const tomorrow: DispatchJob[] = [];
  const later: DispatchJob[] = [];
  for (const job of jobs) {
    const jobDay = bangkokDay(jobTimestamp(job));
    if (jobDay === day) today.jobs.push(job);
    else if (jobDay === previousDay) yesterday.jobs.push(job);
    else if (jobDay < day) older.jobs.push(job);
    else if (jobDay === nextDay) tomorrow.push(job);
    else later.push(job);
  }
  return { current: [today, yesterday, older], tomorrow, later };
}
export function jobDateTimeLabel(job: DispatchJob): string {
  const value = jobTimestamp(job);
  const date = new Intl.DateTimeFormat("th-TH", {
    timeZone: "Asia/Bangkok",
    day: "numeric",
    month: "short",
  }).format(new Date(value));
  return `${date} · ${clockTime(value)}`;
}
export function clockTime(value: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Bangkok",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}
export function dateLabel(day: string): string {
  const date = new Date(`${day}T12:00:00+07:00`);
  const weekday = new Intl.DateTimeFormat("th-TH", {
    timeZone: "Asia/Bangkok",
    weekday: "long",
  })
    .format(date)
    .replace(/^วัน/, "");
  return `${weekday} ${new Intl.DateTimeFormat("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "long", year: "numeric" }).format(date)}`;
}
