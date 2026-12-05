import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { todayBangkokDate } from "../src/shared/time";

const text = z.string().min(1);
const datetime = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());
const row = z.object({
  id: text,
  fields: z.object({
    "Delivery ID": text,
    Product: z.tuple([text]),
    "Product ID": z.string().regex(/^A-[1-9]\d*$/),
    "Schedule Type": z.enum(["Immediate", "Scheduled"]),
    "Scheduled At": datetime,
    "Registered At": datetime,
    Status: z.enum(["Pending", "Done"]),
    "Responsible User ID": text,
    "Responsible Name": text,
    "Source Group ID": text,
    "Source Message ID": text,
    "Source Event ID": text,
    "Source Quote Token": text.nullish(),
    "Completed At": datetime.nullish(),
    "Completed By User ID": text.nullish(),
    "Completed By Name": text.nullish(),
  }),
});
const source = z.object({ records: z.array(row), offset: z.never().optional() });
const columns = [
  "id", "legacy_record_id", "product_record_id", "product_id", "method_id", "stage",
  "delivery_day", "scheduled_at", "schedule_type", "registered_at", "submitter_user_id",
  "submitter_name", "source_group_id", "source_message_id", "source_event_id",
  "quote_token", "original_text", "claimed_by", "claimed_by_name", "completed_at",
  "completed_by_user_id", "completed_by_name",
] as const;
type ImportedJob = Record<(typeof columns)[number], string | null>;

export function normalizeAirtableExport(input: unknown): ImportedJob[] {
  const records = source.parse(input).records;
  const jobs = records.map(({ id, fields: f }): ImportedJob => {
    const day = todayBangkokDate({ now: () => new Date(f["Scheduled At"]) });
    return {
      id: f["Delivery ID"], legacy_record_id: id, product_record_id: f.Product[0],
      product_id: f["Product ID"], method_id: "messenger",
      stage: f.Status === "Done" ? "sent" : "waiting", delivery_day: day,
      scheduled_at: f["Scheduled At"], schedule_type: f["Schedule Type"],
      registered_at: f["Registered At"], submitter_user_id: f["Responsible User ID"],
      submitter_name: f["Responsible Name"], source_group_id: f["Source Group ID"],
      source_message_id: f["Source Message ID"], source_event_id: f["Source Event ID"],
      quote_token: f["Source Quote Token"] ?? null, original_text: null,
      claimed_by: null, claimed_by_name: null, completed_at: f["Completed At"] ?? null,
      completed_by_user_id: f["Completed By User ID"] ?? null,
      completed_by_name: f["Completed By Name"] ?? null,
    };
  });
  const keys = [
    (job: ImportedJob) => job.id,
    (job: ImportedJob) => job.legacy_record_id,
    (job: ImportedJob) => job.source_event_id,
    (job: ImportedJob) => JSON.stringify([job.source_group_id, job.delivery_day, job.product_id]),
  ];
  if (keys.some((key) => new Set(jobs.map(key)).size !== jobs.length))
    throw new Error("duplicate source delivery identity");
  return jobs;
}

function sqlValue(value: string | null) {
  if (value === null) return "NULL";
  return `CAST(X'${Buffer.from(value).toString("hex")}' AS TEXT)`;
}

export function buildImportSql(jobs: ImportedJob[]) {
  const identity = ["legacy_record_id", "source_event_id", "source_group_id", "source_message_id"];
  const mutable = columns.filter((column) => column !== "id" && !identity.includes(column));
  const sameSource = identity.map((column) => `dispatch_jobs.${column} = excluded.${column}`).join(" AND ");
  const hasChanges = mutable.map((column) => `dispatch_jobs.${column} IS NOT excluded.${column}`).join(" OR ");
  const changes = mutable.map((column) => `${column} = excluded.${column}`).join(", ");
  const inserts = jobs.map((job) => `INSERT INTO dispatch_jobs (${columns.join(", ")})
SELECT ${columns.map((column) => sqlValue(job[column])).join(", ")}
WHERE (SELECT active FROM dispatch_meta WHERE id = 1) = 0
ON CONFLICT(id) DO UPDATE SET ${changes}
WHERE ${sameSource} AND (${hasChanges});`);
  return ["-- Verified by dispatch-import verify before enabling D1 dispatch.", ...inserts].join("\n");
}

const d1Export = z.array(z.object({ results: z.array(z.record(z.string(), z.unknown())) })).length(1);

export function reconcileDispatchImport(jobs: ImportedJob[], input: unknown) {
  const actual = d1Export.parse(input)[0]!.results;
  const byId = new Map(actual.map((job) => [job.id, job]));
  const mismatches = jobs.filter((job) => columns.some((column) => byId.get(job.id)?.[column] !== job[column]));
  const expectedIds = new Set(jobs.map((job) => job.id));
  const extra = actual.filter((job) => !expectedIds.has(typeof job.id === "string" ? job.id : null));
  return { expected: jobs.length, actual: actual.length, missingOrChanged: mismatches.length, extra: extra.length };
}

function main() {
  const [action, input, output] = process.argv.slice(2);
  if (!input || (action !== "sql" && action !== "verify") || (action === "verify" && !output)) {
    throw new Error("usage: dispatch-import.ts sql AIRTABLE.json | verify AIRTABLE.json D1.json");
  }
  const jobs = normalizeAirtableExport(JSON.parse(readFileSync(input, "utf8")));
  if (action === "sql") {
    process.stdout.write(buildImportSql(jobs) + "\n");
    return;
  }
  const result = reconcileDispatchImport(jobs, JSON.parse(readFileSync(output!, "utf8")));
  process.stdout.write(JSON.stringify(result) + "\n");
  if (result.missingOrChanged || result.extra) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    const knownMessage = error instanceof Error && /^(usage: |duplicate source delivery identity$)/.test(error.message);
    process.stderr.write((knownMessage ? (error as Error).message : "Dispatch import failed. Check export format and required Airtable fields.") + "\n");
    process.exitCode = 1;
  }
}
