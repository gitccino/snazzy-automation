import { z } from "zod";
import { bangkokDay, validDay } from "./parser";
import type { DispatchRecordsQuery } from "./dispatch-records";
import { dispatchStages, type DispatchStage } from "./dispatch-stage";
import type { Completion, CreateDelivery, Delivery } from "./types";

export type DispatchJob = {
  id: string;
  productId: string;
  methodId: string;
  stage: DispatchStage;
  submitter: string;
  scheduledAt: string | null;
  recordedAt: string;
  claimedBy: string | null;
  version: number;
};
export type DispatchEdit = {
  version: number;
  stage?: DispatchStage;
  methodId?: string;
  scheduledAt?: string | null;
};
const jobRowSchema = z.object({
  id: z.string(), legacy_record_id: z.string().nullable(), product_record_id: z.string(),
  product_id: z.string(), method_id: z.string(), stage: z.enum(dispatchStages), delivery_day: z.string(),
  scheduled_at: z.string().nullable(), schedule_type: z.enum(["Immediate", "Scheduled", "Unscheduled"]),
  registered_at: z.string(), submitter_user_id: z.string(), submitter_name: z.string(),
  source_group_id: z.string(), source_message_id: z.string(), source_event_id: z.string(),
  quote_token: z.string().nullable(), original_text: z.string().nullable(), claimed_by: z.string().nullable(),
  claimed_by_name: z.string().nullable(), completed_at: z.string().nullable(),
  completed_by_user_id: z.string().nullable(), completed_by_name: z.string().nullable(), version: z.number().int().positive(),
});
type JobRow = z.infer<typeof jobRowSchema>;
const boardJob = (r: JobRow): DispatchJob => ({
  id: r.id, productId: r.product_id, methodId: r.method_id, stage: r.stage,
  submitter: r.submitter_name, scheduledAt: r.scheduled_at, recordedAt: r.registered_at,
  claimedBy: r.claimed_by_name ?? r.claimed_by, version: r.version,
});
const lineDelivery = (r: JobRow): Delivery & { version: number } => ({
  version: r.version, id: r.id, recordId: r.legacy_record_id ?? r.id, productRecordId: r.product_record_id,
  productId: r.product_id, scheduledAt: r.scheduled_at ?? r.registered_at,
  registeredAt: r.registered_at, scheduleType: r.schedule_type === "Scheduled" ? "Scheduled" : "Immediate",
  responsibleUserId: r.submitter_user_id, responsibleName: r.submitter_name,
  sourceGroupId: r.source_group_id, sourceMessageId: r.source_message_id,
  sourceEventId: r.source_event_id, quoteToken: r.quote_token,
  status: r.stage === "sent" ? "Done" : "Pending", completedAt: r.completed_at,
  completedByUserId: r.completed_by_user_id, completedByName: r.completed_by_name,
});
const placeholders = (values: string[]) => values.map(() => "?").join(",");
export function createDispatchStore(db: D1Database) {
  async function ready() {
    return (await db.prepare("SELECT active FROM dispatch_meta WHERE id=1").first<{ active: number }>())?.active === 1;
  }
  async function version() {
    return (await db.prepare("SELECT revision FROM dispatch_meta WHERE id=1").first<{ revision: number }>())?.revision ?? 0;
  }
  async function row(id: string, groups: string[]) {
    if (!groups.length) return null;
    return db.prepare(`SELECT * FROM dispatch_jobs WHERE id=? AND source_group_id IN (${placeholders(groups)})`)
      .bind(id, ...groups).first<JobRow>();
  }
  async function get(recordId: string) {
    const result = await db.prepare(`SELECT j.*, json_extract(i.payload_json, '$.eventId') AS completion_event_id
      FROM dispatch_jobs j LEFT JOIN messenger_write_intents i
        ON j.stage='sent' AND i.business_key=json_array('dispatch-complete',j.id,j.version-1)
      WHERE j.id=? OR j.legacy_record_id=?`)
      .bind(recordId, recordId).first<JobRow & { completion_event_id: string | null }>();
    if (!result) return null;
    return {
      ...lineDelivery(result),
      ...(result.completion_event_id ? { completionEventId: result.completion_event_id } : {}),
    };
  }
  return {
    ready, version,
    async board(day: string, allowedGroupIds: string[]) {
      if (!validDay(day)) throw new Error("invalid_dispatch_day");
      const scope = allowedGroupIds.length
        ? `source_group_id IN (${placeholders(allowedGroupIds)})` : "0";
      // D1 batch executes as a single transaction: the cursor describes these rows.
      const [meta, methods, jobs] = await db.batch<Record<string, unknown>>([
        db.prepare("SELECT revision FROM dispatch_meta WHERE id=1"),
        db.prepare("SELECT id,label FROM dispatch_methods ORDER BY CASE id WHEN 'messenger' THEN 0 WHEN 'jt' THEN 1 ELSE 2 END,id"),
        db.prepare(`SELECT * FROM dispatch_jobs WHERE ${scope}
          AND (stage!='sent' OR date(completed_at, '+7 hours')=?)
          ORDER BY CASE WHEN delivery_day=? THEN 0 WHEN delivery_day<? THEN 1 ELSE 2 END,
          delivery_day, COALESCE(scheduled_at,registered_at), product_id,id`)
          .bind(...allowedGroupIds, day, day, day),
      ]);
      return {
        revision: Number(meta?.results[0]?.revision ?? 0), day,
        methods: (methods?.results ?? []).map(m => ({ id: String(m.id), label: String(m.label) })),
        jobs: (jobs?.results ?? []).map(r => boardJob(jobRowSchema.parse(r))),
      };
    },
    async records(day: string, groups: string[], query: DispatchRecordsQuery) {
      const clauses = [groups.length ? `source_group_id IN (${placeholders(groups)})` : "0"];
      const values = [...groups];
      if (query.search) {
        clauses.push("instr(lower(product_id), lower(?)) > 0");
        values.push(query.search);
      }
      if (query.day) {
        clauses.push("delivery_day = ?");
        values.push(query.day);
      }
      if (query.methods.length) {
        clauses.push(`method_id IN (${placeholders(query.methods)})`);
        values.push(...query.methods);
      }
      if (query.stages.length) {
        clauses.push(`stage IN (${placeholders(query.stages)})`);
        values.push(...query.stages);
      }
      const order = {
        productId: "product_id COLLATE NOCASE",
        methodId: "method_id",
        stage: "stage",
        scheduledAt: "scheduled_at",
        claimedBy: "COALESCE(claimed_by_name, claimed_by)",
        completedAt: "completed_at",
        recordedAt: "registered_at",
      }[query.sort];
      const direction = query.direction === "asc" ? "ASC" : "DESC";
      const where = clauses.join(" AND ");
      const [meta, methods, count, jobs] = await db.batch<Record<string, unknown>>([
        db.prepare("SELECT revision FROM dispatch_meta WHERE id=1"),
        db.prepare("SELECT id,label FROM dispatch_methods ORDER BY CASE id WHEN 'messenger' THEN 0 WHEN 'jt' THEN 1 ELSE 2 END,id"),
        db.prepare(`SELECT count(*) AS total FROM dispatch_jobs WHERE ${where}`).bind(...values),
        db.prepare(`SELECT * FROM dispatch_jobs WHERE ${where}
          ORDER BY ${order} ${direction} NULLS LAST, id DESC LIMIT ? OFFSET ?`)
          .bind(...values, query.size, query.page * query.size),
      ]);
      return {
        revision: Number(meta?.results[0]?.revision ?? 0), day,
        total: Number(count?.results[0]?.total ?? 0),
        methods: (methods?.results ?? []).map(m => ({ id: String(m.id), label: String(m.label) })),
        jobs: (jobs?.results ?? []).map(raw => {
          const row = jobRowSchema.parse(raw);
          return { ...boardJob(row), completedAt: row.completed_at };
        }),
      };
    },
    async detail(id: string, groups: string[]) {
      const result = await row(id, groups);
      return result ? { ...boardJob(result), originalText: result.original_text } : null;
    },
    async edit(id: string, groups: string[], input: DispatchEdit, actor: { id: string; name: string }, now: string): Promise<"updated" | "conflict" | "not_found" | "invalid"> {
      if (input.stage === undefined && input.methodId === undefined && input.scheduledAt === undefined) return "invalid";
      if (!actor.id.trim() || !actor.name.trim() || !Number.isSafeInteger(input.version) || input.version < 1 || !Number.isFinite(Date.parse(now))) return "invalid";
      const existing = await row(id, groups);
      if (!existing) return "not_found";
      if (existing.version !== input.version) return "conflict";
      if (input.stage === existing.stage) return "invalid";
      if (existing.stage === "sent" && input.stage === undefined) return "invalid";
      const method = input.methodId ?? existing.method_id;
      if (!(await db.prepare("SELECT id FROM dispatch_methods WHERE id=?").bind(method).first())) return "invalid";
      const scheduled = input.scheduledAt === undefined ? existing.scheduled_at : input.scheduledAt;
      if (scheduled !== null && (!z.iso.datetime({offset: true}).safeParse(scheduled).success || !Number.isFinite(Date.parse(scheduled)))) return "invalid";
      if (method === "messenger" && scheduled === null) return "invalid";
      const stage = input.stage ?? existing.stage;
      const canonical = scheduled === null ? null : new Date(scheduled).toISOString();
      const day = bangkokDay(Date.parse(canonical ?? existing.registered_at));
      if (day !== existing.delivery_day) {
        const duplicate = await db.prepare("SELECT id FROM dispatch_jobs WHERE source_group_id=? AND delivery_day=? AND product_id=? AND id!=?")
          .bind(existing.source_group_id, day, existing.product_id, id).first();
        if (duplicate) return "invalid";
      }
      const takeClaim = input.stage !== undefined && existing.claimed_by === null;
      const claimedBy = stage === "waiting" ? null : takeClaim ? actor.id : existing.claimed_by;
      const claimedByName = stage === "waiting" ? null : takeClaim ? actor.name : existing.claimed_by_name;
      const completed = stage === "sent";
      const result = await db.prepare(`UPDATE dispatch_jobs SET method_id=?,stage=?,scheduled_at=?,delivery_day=?,
        schedule_type=?,claimed_by=?,claimed_by_name=?,completed_at=?,completed_by_user_id=?,completed_by_name=?,version=version+1
        WHERE id=? AND version=? AND stage=? AND source_group_id IN (${placeholders(groups)})
        AND EXISTS(SELECT 1 FROM dispatch_meta WHERE id=1 AND active=1)
        AND NOT EXISTS(SELECT 1 FROM dispatch_jobs AS other WHERE other.source_group_id=dispatch_jobs.source_group_id
          AND other.product_id=dispatch_jobs.product_id AND other.delivery_day=? AND other.id!=dispatch_jobs.id) RETURNING id`)
        .bind(method, stage, canonical, day, input.scheduledAt === undefined ? existing.schedule_type : canonical === null ? "Unscheduled" : "Scheduled",
          claimedBy, claimedByName, completed ? now : null, completed ? actor.id : null,
          completed ? actor.name : null, id, input.version, existing.stage, ...groups, day).first<{id: string}>();
      return result !== null ? "updated" : "conflict";
    },
    async methodForAlias(alias: string) {
      return (await db.prepare("SELECT method_id FROM dispatch_method_aliases WHERE alias=?")
        .bind(alias.trim().toLowerCase()).first<{ method_id: string }>())?.method_id ?? null;
    },
    async methodForEvent(eventId: string) {
      const original = await db.prepare("SELECT original_text FROM dispatch_ingress WHERE event_id=?")
        .bind(eventId).first<{original_text: string}>();
      if (!original) return null;
      const aliases = await db.prepare("SELECT alias,method_id FROM dispatch_method_aliases").all<{alias: string; method_id: string}>();
      const methods = new Set<string>();
      for (const alias of aliases.results) {
        const escaped = alias.alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(original.original_text)) methods.add(alias.method_id);
      }
      return methods.size === 1 ? [...methods][0]! : null;
    },
    async capture(event: { eventId: string; groupId: string; messageId: string; text: string }) {
      // Retain first receipt through normal retries; expire orphaned private captures
      // after seven days, at most 100 per new ingress, without reading their text.
      await db.prepare(`DELETE FROM dispatch_ingress WHERE event_id IN (
        SELECT event_id FROM dispatch_ingress WHERE captured_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')
        ORDER BY captured_at,event_id LIMIT 100)`).run();
      await db.prepare(`INSERT OR IGNORE INTO dispatch_ingress(event_id,group_id,message_id,original_text)
        SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM dispatch_jobs WHERE source_event_id=?)`)
        .bind(event.eventId, event.groupId, event.messageId, event.text, event.eventId).run();
      const saved = await db.prepare("SELECT group_id,message_id FROM dispatch_ingress WHERE event_id=?")
        .bind(event.eventId).first<{group_id: string; message_id: string}>();
      if (saved && (saved.group_id !== event.groupId || saved.message_id !== event.messageId)) throw new Error("dispatch_ingress_identity_mismatch");
    },
    async discardCapture(eventId: string) {
      await db.prepare("DELETE FROM dispatch_ingress WHERE event_id=?").bind(eventId).run();
    },
    async register(delivery: CreateDelivery, methodId: string, scheduledAt: string | null) {
      const day = bangkokDay(Date.parse(scheduledAt ?? delivery.registeredAt));
      const statements = [db.prepare(`INSERT OR IGNORE INTO dispatch_jobs
        (id,product_record_id,product_id,method_id,delivery_day,scheduled_at,schedule_type,registered_at,
        submitter_user_id,submitter_name,source_group_id,source_message_id,source_event_id,quote_token,original_text)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,original_text FROM dispatch_ingress WHERE event_id=? AND group_id=? AND message_id=?
        AND EXISTS(SELECT 1 FROM dispatch_meta WHERE id=1 AND active=1)`)
        .bind(delivery.id, delivery.productRecordId, delivery.productId, methodId, day, scheduledAt,
          scheduledAt === null ? "Unscheduled" : delivery.scheduleType, delivery.registeredAt,
          delivery.responsibleUserId, delivery.responsibleName, delivery.sourceGroupId,
          delivery.sourceMessageId, delivery.sourceEventId, delivery.quoteToken,
          delivery.sourceEventId, delivery.sourceGroupId, delivery.sourceMessageId),
        db.prepare("DELETE FROM dispatch_ingress WHERE event_id=? AND EXISTS(SELECT 1 FROM dispatch_jobs WHERE source_group_id=? AND delivery_day=? AND product_id=?)")
          .bind(delivery.sourceEventId, delivery.sourceGroupId, day, delivery.productId),
        db.prepare("SELECT * FROM dispatch_jobs WHERE source_group_id=? AND delivery_day=? AND product_id=?")
          .bind(delivery.sourceGroupId, day, delivery.productId)];
      const result = await db.batch(statements);
      const saved = result[2]?.results[0];
      if (!saved) throw new Error("dispatch_original_message_unavailable");
      return lineDelivery(jobRowSchema.parse(saved));
    },
    get,
    async findBySourceEvent(eventId: string) {
      const result = await db.prepare("SELECT * FROM dispatch_jobs WHERE source_event_id=?").bind(eventId).first<JobRow>();
      return result ? lineDelivery(result) : null;
    },
    async findDuplicate(group: string, day: string, product: string) {
      const result = await db.prepare("SELECT * FROM dispatch_jobs WHERE source_group_id=? AND delivery_day=? AND product_id=?")
        .bind(group, day, product).first<JobRow>();
      return result ? lineDelivery(result) : null;
    },
    async listOverview(groups: string[], day: string) {
      if (!groups.length) return [];
      const result = await db.prepare(`SELECT * FROM dispatch_jobs WHERE source_group_id IN (${placeholders(groups)}) AND method_id='messenger' AND (delivery_day=? OR stage!='sent')`)
        .bind(...groups, day).all<JobRow>();
      return result.results.map(lineDelivery);
    },
    async complete(recordId: string, c: Completion, expectedVersion?: number, eventId?: string) {
      const job = await get(recordId);
      if (!job || (expectedVersion !== undefined && job.version !== expectedVersion)) {
        return eventId && job?.status === "Done" ? job : null;
      }
      if (job.status === "Done") return job;
      const intentId = eventId ? JSON.stringify(["dispatch-complete", eventId]) : null;
      const businessKey = JSON.stringify(["dispatch-complete", job.id, job.version]);
      const eligible = "id=? AND version=? AND stage!='sent' AND EXISTS(SELECT 1 FROM dispatch_meta WHERE id=1 AND active=1)";
      const update = db.prepare(`UPDATE dispatch_jobs
        SET stage='sent',completed_at=?,completed_by_user_id=?,completed_by_name=?,version=version+1
        WHERE ${eligible}
          AND (? IS NULL OR EXISTS(SELECT 1 FROM messenger_write_intents WHERE id=? AND business_key=?))`)
        .bind(c.at, c.userId, c.name, job.id, job.version, intentId, intentId, businessKey);
      if (intentId) {
        await db.batch([
          db.prepare(`INSERT INTO messenger_write_intents (id,kind,business_key,payload_json,phase,record_id)
            SELECT ?,'completion',?,?,'observed',? FROM dispatch_jobs WHERE ${eligible}
            ON CONFLICT DO NOTHING`)
            .bind(intentId, businessKey, JSON.stringify({ eventId, completion: c }), recordId, job.id, job.version),
          update,
        ]);
      } else {
        await update.run();
      }
      return get(recordId);
    },

  };
}
