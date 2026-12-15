import type { IdGenerator } from "../shared/ids";
import type { Clock } from "../shared/time";
import type { PendingLineCommand, ReversibleLineAction, SaleValues } from "../line/types";
import type { CommandReply } from "../line/soldout";
import { parseContext, serializeContext } from "./execution-context-repository";

export async function hasProcessedLineEvent(db: D1Database, eventId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT event_id FROM line_events WHERE event_id = ?
    UNION ALL SELECT event_id FROM line_event_replies WHERE event_id = ? LIMIT 1`)
    .bind(eventId, eventId).first();
  return row !== null;
}

export interface LineRepository {
  claimEvent(eventId: string, groupId: string): Promise<boolean>;
  releaseEvent(eventId: string): Promise<void>;
  findEventReply(eventId: string): Promise<CommandReply | null>;
  saveEventReply(eventId: string, reply: CommandReply, provenance?: { groupId: string; operation: string; workflowId: string; receivedAt: string }): Promise<void>;
  findPendingBySourceEvent(sourceEventId: string): Promise<PendingLineCommand | null>;
  createPending(command: PendingLineCommand): Promise<PendingLineCommand | null>;
  claimPending(token: string, groupId: string, kind: PendingLineCommand["kind"], eventId: string, nowIso: string, requesterUserId?: string): Promise<PendingLineCommand | null>;
  isDuplicateSoldoutApproval(token: string, groupId: string, eventId: string, recentSince: string): Promise<boolean>;
  setPendingAfter(token: string, eventId: string, after: SaleValues): Promise<void>;
  resetPending(token: string, eventId: string): Promise<void>;
  resolvePending(token: string, eventId: string, status: "rejected" | "expired", resolverActor: string): Promise<void>;
  finalizeAction(input: Omit<ReversibleLineAction, "id" | "createdAt" | "revertedByActionId"> & {
    applyEventId: string;
    targetActionId: string | null;
    recoveryWorkflowId?: string;
  }): Promise<ReversibleLineAction>;
  latestReversible(groupId: string): Promise<ReversibleLineAction | null>;
}

export function parsePending(row: Record<string, unknown>): PendingLineCommand {
  const context = row.settings_context_json == null ? null : parseContext(String(row.settings_context_json));
  return {
    ...(context ? { context } : {}),
    token: String(row.token), sourceEventId: String(row.source_event_id), applyEventId: row.apply_event_id === null ? null : String(row.apply_event_id),
    kind: row.kind as PendingLineCommand["kind"], status: row.status as PendingLineCommand["status"],
    requesterUserId: String(row.requester_user_id), groupId: String(row.group_id), productId: String(row.product_id),
    soldPrice: row.sold_price === null ? null : Number(row.sold_price), before: JSON.parse(String(row.before_json)) as SaleValues,
    after: JSON.parse(String(row.after_json)) as SaleValues, targetActionId: row.target_action_id === null ? null : String(row.target_action_id),
    expiresAt: String(row.expires_at),
  };
}

export function parseAction(row: Record<string, unknown>): ReversibleLineAction {
  return {
    id: String(row.id), pendingToken: String(row.pending_token), groupId: String(row.group_id), productId: String(row.product_id), kind: row.kind as ReversibleLineAction["kind"],
    before: JSON.parse(String(row.before_json)) as SaleValues, after: JSON.parse(String(row.after_json)) as SaleValues,
    actor: String(row.actor), correlationId: String(row.correlation_id), createdAt: String(row.created_at),
    revertedByActionId: row.reverted_by_action_id === null ? null : String(row.reverted_by_action_id),
  };
}

function sameSaleValues(left: SaleValues, right: SaleValues): boolean {
  return left.inventoryStatus === right.inventoryStatus
    && left.soldPrice === right.soldPrice
    && left.soldAt === right.soldAt
    && left.soldBy === right.soldBy;
}

export function createLineRepository(db: D1Database, ids: IdGenerator, clock: Clock): LineRepository {
  return {
    async claimEvent(eventId, groupId) {
      const result = await db.prepare("INSERT OR IGNORE INTO line_events (event_id, group_id, received_at) VALUES (?, ?, ?)")
        .bind(eventId, groupId, clock.now().toISOString()).run();
      return result.meta.changes === 1;
    },
    async releaseEvent(eventId) {
      await db.prepare("DELETE FROM line_events WHERE event_id = ?").bind(eventId).run();
    },
    async findEventReply(eventId) {
      const row = await db.prepare("SELECT reply_json FROM line_event_replies WHERE event_id = ?")
        .bind(eventId).first<{ reply_json: string }>();
      return row ? JSON.parse(row.reply_json) as CommandReply : null;
    },
    async saveEventReply(eventId, reply, provenance) {
      await db.prepare(`INSERT OR IGNORE INTO line_event_replies (event_id, reply_json, provenance)
        VALUES (?, ?, CASE WHEN EXISTS (SELECT 1 FROM line_command_ingress WHERE event_id = ? AND group_id = ? AND operation = ? AND workflow_id = ? AND received_at = ?) THEN 'prepared' ELSE NULL END)`)
        .bind(eventId, JSON.stringify(reply), eventId, provenance?.groupId ?? null, provenance?.operation ?? null, provenance?.workflowId ?? null, provenance?.receivedAt ?? null).run();
    },
    async findPendingBySourceEvent(sourceEventId) {
      const row = await db.prepare("SELECT * FROM pending_line_commands WHERE source_event_id = ?")
        .bind(sourceEventId).first<Record<string, unknown>>();
      return row ? parsePending(row) : null;
    },
    async createPending(command) {
      if (command.context && command.context.replyGroupId !== command.groupId) throw new Error("pending_context_group_mismatch");
      const existing = await db.prepare("SELECT * FROM pending_line_commands WHERE source_event_id = ?")
        .bind(command.sourceEventId).first<Record<string, unknown>>();
      if (existing) return parsePending(existing);
      const nowIso = clock.now().toISOString();
      const [, result] = await db.batch([
        db.prepare(`UPDATE pending_line_commands SET status = 'expired', resolved_at = ?
          WHERE product_id = ? AND status = 'pending' AND expires_at <= ?`)
          .bind(nowIso, command.productId, nowIso),
        db.prepare(`INSERT OR IGNORE INTO pending_line_commands
        (token, source_event_id, apply_event_id, kind, status, requester_user_id, group_id, product_id, sold_price, before_json, after_json, target_action_id, expires_at, created_at, settings_context_json)
        SELECT ?, ?, NULL, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM line_product_control WHERE product_id = ?)`)
        .bind(command.token, command.sourceEventId, command.kind, command.requesterUserId, command.groupId, command.productId, command.soldPrice,
          JSON.stringify(command.before), JSON.stringify(command.after), command.targetActionId, command.expiresAt, nowIso, command.context ? serializeContext(command.context) : null, command.productId),
      ]);
      return result!.meta.changes === 1 ? { ...command, status: "pending", applyEventId: null } : null;
    },
    async claimPending(token, groupId, kind, eventId, nowIso, requesterUserId) {
      const requester = requesterUserId ?? null;
      // A completed mutation may still need its reply persisted/delivered. Only
      // its original apply event can read this result; it must never reopen it.
      const completed = await db.prepare(`SELECT * FROM pending_line_commands
        WHERE token = ? AND group_id = ? AND kind = ?
          AND status = 'approved' AND apply_event_id = ?
          AND (kind != 'inventory-status' OR requester_user_id = ?)`)
        .bind(token, groupId, kind, eventId, requester).first<Record<string, unknown>>();
      if (completed) return parsePending(completed);
      await db.prepare(`UPDATE pending_line_commands SET status = 'expired', resolved_at = ?
        WHERE token = ? AND group_id = ? AND kind = ? AND status = 'pending' AND expires_at <= ?
          AND (kind != 'inventory-status' OR requester_user_id = ?)`)
        .bind(nowIso, token, groupId, kind, nowIso, requester).run();
      const row = await db.prepare(`UPDATE pending_line_commands SET status = 'applying', apply_event_id = ?
        WHERE token = ? AND group_id = ? AND kind = ?
          AND (kind != 'inventory-status' OR requester_user_id = ?)
          AND NOT EXISTS (SELECT 1 FROM line_product_control WHERE product_id = pending_line_commands.product_id)
          AND ((status = 'applying' AND apply_event_id = ?)
            OR (status = 'pending' AND expires_at > ?
              AND (kind != 'revert' OR target_action_id = (
                SELECT id FROM line_actions
                WHERE group_id = ? AND kind = 'soldout'
                  AND reverted_by_action_id IS NULL
                ORDER BY created_at DESC, rowid DESC LIMIT 1
              )))) RETURNING *`)
        .bind(eventId, token, groupId, kind, requester, eventId, nowIso, groupId).first<Record<string, unknown>>();
      return row ? parsePending(row) : null;
    },
    async isDuplicateSoldoutApproval(token, groupId, eventId, recentSince) {
      const row = await db.prepare(`SELECT 1 FROM pending_line_commands
        WHERE token = ? AND group_id = ? AND kind = 'soldout' AND apply_event_id != ?
          AND (status = 'applying' OR (status = 'approved' AND resolved_at >= ?))`)
        .bind(token, groupId, eventId, recentSince).first();
      return row !== null;
    },
    async setPendingAfter(token, eventId, after) {
      await db.prepare("UPDATE pending_line_commands SET after_json = ? WHERE token = ? AND status = 'applying' AND apply_event_id = ?")
        .bind(JSON.stringify(after), token, eventId).run();
    },
    async resetPending(token, eventId) {
      await db.prepare(`UPDATE pending_line_commands AS p
        SET status = 'pending', apply_event_id = NULL,
          workflow_id = CASE WHEN kind = 'inventory-status' THEN NULL ELSE workflow_id END,
          mutation_actor = CASE WHEN kind = 'inventory-status' THEN NULL ELSE mutation_actor END,
          mutation_correlation_id = CASE WHEN kind = 'inventory-status' THEN NULL ELSE mutation_correlation_id END
        WHERE token = ? AND status = 'applying' AND apply_event_id = ?
          AND (kind != 'inventory-status' OR NOT EXISTS (
            SELECT 1 FROM line_mutation_attempts
            WHERE pending_token = p.token AND outcome IN ('unknown','acknowledged')
          ))`).bind(token, eventId).run();
    },
    async resolvePending(token, eventId, status, resolverActor) {
      await db.prepare(`UPDATE pending_line_commands SET status = ?, resolved_at = ?, resolver_actor = ?
        WHERE token = ? AND status = 'applying' AND apply_event_id = ?`)
        .bind(status, clock.now().toISOString(), resolverActor, token, eventId).run();
    },
    async finalizeAction(input) {
      const pendingRow = await db.prepare(
        "SELECT * FROM pending_line_commands WHERE token = ?",
      ).bind(input.pendingToken).first<Record<string, unknown>>();
      if (pendingRow === null) {
        throw new Error("pending command is not owned by this event");
      }
      const pending = parsePending(pendingRow);
      if (pending.applyEventId !== input.applyEventId) {
        throw new Error("pending command is not owned by this event");
      }
      if (pending.groupId !== input.groupId
        || pending.kind !== input.kind
        || pending.productId !== input.productId
        || pending.targetActionId !== input.targetActionId
        || !sameSaleValues(pending.before, input.before)
        || !sameSaleValues(pending.after, input.after)) {
        throw new Error("action input does not match owned pending command");
      }

      const existing = await db.prepare(
        "SELECT * FROM line_actions WHERE pending_token = ?",
      ).bind(input.pendingToken).first<Record<string, unknown>>();
      if (existing) return parseAction(existing);

      if (pending.status !== "applying") {
        throw new Error("pending command is not owned by this event");
      }

      if (pending.targetActionId !== null) {
        const target = await db.prepare(
          `SELECT id FROM line_actions
           WHERE id = ? AND group_id = ?
             AND kind = 'soldout'
             AND product_id = ?
             AND reverted_by_action_id IS NULL`,
        ).bind(
          pending.targetActionId,
          pending.groupId,
          pending.productId,
        ).first();
        if (target === null) {
          throw new Error("revert target is no longer reversible");
        }
      }

      const action: ReversibleLineAction = {
        id: ids.next(),
        pendingToken: pending.token,
        groupId: pending.groupId,
        productId: pending.productId,
        kind: pending.kind,
        before: pending.before,
        after: pending.after,
        actor: input.actor,
        correlationId: input.correlationId,
        createdAt: clock.now().toISOString(),
        revertedByActionId: null,
      };
      const statements = [
        db.prepare(
          `INSERT INTO line_actions
             (id, pending_token, group_id, product_id, kind,
              before_json, after_json, actor, correlation_id,
              created_at, reverted_by_action_id, commit_seq)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL,
             (SELECT COALESCE(MAX(commit_seq),0) + 1 FROM line_actions)
           WHERE EXISTS (SELECT 1 FROM pending_line_commands WHERE token = ? AND status = 'applying' AND apply_event_id = ?)
             AND NOT EXISTS (SELECT 1 FROM line_product_control WHERE product_id = ? AND owner_workflow_id != ?)`,
        ).bind(
          action.id,
          action.pendingToken,
          action.groupId,
          action.productId,
          action.kind,
          JSON.stringify(action.before),
          JSON.stringify(action.after),
          action.actor,
          action.correlationId,
          action.createdAt, action.pendingToken, input.applyEventId, action.productId, input.recoveryWorkflowId ?? "",
        ),
        db.prepare(
          `UPDATE pending_line_commands
           SET status = 'approved', resolved_at = ?, resolver_actor = ?
           WHERE token = ? AND status = 'applying'
             AND apply_event_id = ? AND EXISTS (SELECT 1 FROM line_actions WHERE id = ?)`,
        ).bind(
          action.createdAt,
          action.actor,
          action.pendingToken,
          input.applyEventId, action.id,
        ),
        db.prepare(
          `INSERT INTO audit_events
             (id, correlation_id, actor, action,
              before_value, after_value, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM line_actions WHERE id = ?)`,
        ).bind(
          ids.next(),
          action.correlationId,
          action.actor,
          action.kind === "inventory-status" ? "line_inventory_status" : `line_${action.kind}`,
          JSON.stringify(action.before),
          JSON.stringify(action.after),
          action.createdAt, action.id,
        ),
      ];
      if (pending.targetActionId !== null) {
        statements.splice(
          1,
          0,
          db.prepare(
            `UPDATE line_actions SET reverted_by_action_id = ?
             WHERE id = ? AND group_id = ?
               AND reverted_by_action_id IS NULL AND EXISTS (SELECT 1 FROM line_actions WHERE id = ?)`,
          ).bind(
            action.id,
            pending.targetActionId,
            pending.groupId, action.id,
          ),
        );
      }
      try {
        await db.batch(statements);
      } catch (error) {
        const concurrent = await db.prepare(
          "SELECT * FROM line_actions WHERE pending_token = ?",
        ).bind(input.pendingToken).first<Record<string, unknown>>();
        if (concurrent) return parseAction(concurrent);
        throw error;
      }
      const saved = await db.prepare("SELECT * FROM line_actions WHERE pending_token = ?").bind(input.pendingToken).first<Record<string, unknown>>();
      if (!saved) throw new Error("pending command is not owned by this event");
      return parseAction(saved);
    },
    async latestReversible(groupId) {
      const row = await db.prepare(`SELECT * FROM line_actions WHERE group_id = ? AND kind = 'soldout' AND reverted_by_action_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`)
        .bind(groupId).first<Record<string, unknown>>();
      return row ? parseAction(row) : null;
    },
  };
}
