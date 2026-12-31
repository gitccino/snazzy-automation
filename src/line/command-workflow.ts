import { prepareLineInference } from "./inference";
import { hasProcessedLineEvent } from "../db/line-repository";
import { dispatchCompleteRecoveryDelayMs, isDispatchComplete, replyDispatchComplete } from "../messenger/dispatch-complete-reply";
import { replyMessengerQuote, isDirectMessengerQuote } from "../messenger/quote-reply";
import { selectPendingVerification } from '../db/pending-verification';
import { createWorkflowFeedbackRepository } from '../db/workflow-feedback';
import { createLineReplyRepository } from '../db/line-reply-repository';
import { deliverEventReply } from './reply-delivery';
import { renderCommandReply } from './reply-renderer';
import { loadSettingsSnapshot } from '../settings/runtime';
import { isMessengerEvent, messengerAccessAllowed, parseMessengerAction } from "../messenger/line";
import { messengerCommandName } from "../messenger/parser";
import { captureOperationContext } from "../settings/runtime";
import { readPendingContext } from "../db/execution-context-repository";
import type { OperationContext } from "../settings/schema";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { Env } from "../env";
import { createWebhookDeps } from "../routes/line";
import { isRetryable } from "../shared/errors";
import type { CommandReply } from "./soldout";
import type { LineIngressEvent } from "./types";
import { commandFailureReply } from "./messages";
import { createLineCommandFetch } from "./provider-fetch";
import { prepareLineReply } from "./webhook";
import { parseLineCommand } from "./parser";

function commandLabel(event: LineIngressEvent): string {
  if (event.type === "queue-trigger") return "queue-trigger";
  if (event.type === "postback") {
    if (isMessengerEvent(event)) {
      const action = parseMessengerAction(event.postback.data);
      return action ? `messenger-${action.kind}` : "messenger-postback";
    }
    const action = new URLSearchParams(event.postback.data).get("action");
    return action === "soldout" || action === "revert" || action === "inventory-status"
      ? `postback-${action}`
      : "postback";
  }
  if (isMessengerEvent(event)) {
    return messengerCommandName(event.message.text) ?? (event.messenger?.ok ? event.messenger.command.type : "messenger");
  }
  const parsed = parseLineCommand(event.message.text);
  return parsed.ok ? parsed.command.type : parsed.code;
}

const attemptOptions = {
  retries: { limit: 0, delay: "1 second" },
  timeout: "1 minute",
} as const;
const waits = ["30 seconds", "1 minute"] as const;

interface RecoveryOperations {
  prepare(): Promise<CommandReply | null>;
  deliver(reply: CommandReply, retryKey: string): Promise<void>;
  notify(text: string, retryKey: string): Promise<void>;
}

export async function runLineCommandRecovery(
  step: Pick<WorkflowStep, "do" | "sleep">,
  operations: RecoveryOperations,
) {
  const keys = await step.do("notification-keys", async () => ({
    result: crypto.randomUUID(),
    status: [crypto.randomUUID(), crypto.randomUUID()],
    final: crypto.randomUUID(),
  }));
  let reply: CommandReply | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (reply === null) {
      const prepared = await step
        .do(`prepare-${attempt}`, attemptOptions, async () => {
          try {
            return { ok: true as const, reply: await operations.prepare() };
          } catch (error) {
            console.error("LINE command preparation failed", error);
            return { ok: false as const, retryable: isRetryable(error) };
          }
        })
        .catch((error) => {
          // Errors escaping the callback are Workflow interruptions, not command validation failures.
          console.error("LINE preparation step interrupted", error);
          return { ok: false as const, retryable: true };
        });
      if (prepared.ok) {
        if (prepared.reply === null) return { status: "ignored" as const };
        reply = prepared.reply;
      } else if (!prepared.retryable) break;
    }
    if (reply !== null) {
      const delivered = await step
        .do(`deliver-${attempt}`, attemptOptions, async () => {
          try {
            await operations.deliver(reply!, keys.result);
            return { ok: true, retryable: false };
          } catch (error) {
            console.error("LINE command delivery failed", error);
            return { ok: false, retryable: isRetryable(error) };
          }
        })
        .catch((error) => {
          console.error("LINE delivery step interrupted", error);
          return { ok: false, retryable: true };
        });
      if (delivered.ok) return { status: "completed" as const };
      if (!delivered.retryable) break;
    }
    if (attempt === 2) break;
    const duration = attempt === 0 ? "30 วินาที" : "1 นาที";
    await step
      .do(`retry-notice-${attempt}`, attemptOptions, async () => {
        try {
          await operations.notify(
            `⚠️ ระบบขัดข้องชั่วคราว กำลังลองใหม่อัตโนมัติใน ${duration} ไม่ต้องส่งคำสั่งซ้ำ`,
            keys.status[attempt]!,
          );
        } catch (error) {
          // A LINE outage must not prevent recovery of the command itself.
          console.error("LINE retry notice failed", error);
        }
      })
      .catch((error) => {
        console.error("LINE retry notice step interrupted", error);
      });
    await step.sleep(`retry-wait-${attempt}`, waits[attempt]!);
  }
  await step.do("failure-notice", attemptOptions, () =>
    operations.notify(
      reply === null
        ? "⚠️ ประมวลผลคำสั่งไม่สำเร็จ ระบบหยุดลองใหม่แล้ว กรุณาตรวจสอบข้อมูลก่อนส่งคำสั่งซ้ำ"
        : "⚠️ ประมวลผลคำสั่งแล้ว แต่ส่งผลลัพธ์ไม่สำเร็จ ระบบหยุดลองใหม่แล้ว กรุณาตรวจสอบข้อมูลก่อนส่งคำสั่งซ้ำ",
      keys.final,
    ),
  );
  return { status: "failed" as const };
}

export interface LineCommandWorkflowParams {
  event: LineIngressEvent;
  context?: OperationContext;
  receivedAt?: string;
  directMessengerQuote?: boolean;
  directDispatchComplete?: boolean;
  inferenceMessageId?: string;
}

export class LineCommandWorkflow extends WorkflowEntrypoint<Env, LineCommandWorkflowParams> {
  async run(input: WorkflowEvent<LineCommandWorkflowParams>, step: WorkflowStep) {
    const {event,receivedAt}=input.payload;
    // Legacy persisted events may already have pushed; never adopt them into reply delivery.
    if(!receivedAt)return {status:'ignored' as const};
    const context=await step.do('settings-context',attemptOptions,async()=>{
      if(event.type==='postback' && !isMessengerEvent(event)) {
        const token=new URLSearchParams(event.postback.data).get('token');
        if(token) {
          const saved=await readPendingContext(this.env.DB,token);
          if(saved) { if(saved.replyGroupId!==event.source.groupId)throw new Error('confirmation_group_mismatch'); return saved; }
          if(this.env.CONFIGURATION_MODE==='d1')throw new Error('legacy_context_requires_operator_resolution');
        }
      }
      if(!input.payload.context && this.env.CONFIGURATION_MODE==='d1')throw new Error('legacy_context_requires_operator_resolution');
      return input.payload.context ?? await captureOperationContext(this.env,event.source.groupId);
    });
    if (input.payload.directDispatchComplete && isDispatchComplete(event)) {
      await step.sleepUntil("dispatch-complete-handoff",
        new Date(Date.parse(receivedAt) + dispatchCompleteRecoveryDelayMs));
      await step.do("recover-dispatch-complete", {
        retries: { limit: 2, delay: "2 seconds" },
        timeout: "30 seconds",
      }, () => replyDispatchComplete(this.env, event, receivedAt, context, "workflow"));
      return { status: "settled" as const };
    }
    if (input.payload.directMessengerQuote && isDirectMessengerQuote(event)) {
      await step.do('direct-messenger-quote', attemptOptions, () =>
        replyMessengerQuote(this.env, event, receivedAt, context),
      );
      return { status: 'settled' as const };
    }
    const allowed=async(groupId:string)=>(await loadSettingsSnapshot(this.env)).config.lineAllowedGroupIds.includes(groupId);
    if(!await allowed(event.source.groupId))return {status:'ignored' as const};
    const parsed = event.type === 'message' ? parseLineCommand(event.message.text) : null;
    const provenance = parsed?.ok && (parsed.command.type === 'docs' || parsed.command.type === 'upload')
      ? { groupId: event.source.groupId, operation: JSON.stringify(parsed.command), workflowId: input.instanceId, receivedAt } : undefined;
    const queueStartFailure = async (reply: CommandReply | null, clock: import('../shared/time').Clock, publicBaseUrl: string, save = false) => {
      if (!provenance || !reply) return false;
      const binding = await this.env.DB.prepare(`SELECT e.publication_run_id, e.generation, e.notification_cycle FROM publication_regeneration_events e
        JOIN line_command_ingress i ON i.event_id=e.event_id
        WHERE e.event_id=? AND e.handoff_status='failed_to_start' AND e.group_id=? AND e.ingress_operation=i.operation
          AND i.group_id=? AND i.operation=? AND i.workflow_id=? AND i.received_at=?`)
        .bind(event.webhookEventId, provenance.groupId, provenance.groupId, provenance.operation, provenance.workflowId, provenance.receivedAt)
        .first<{publication_run_id:string;generation:number;notification_cycle:number}>();
      if (!binding) return false;
      const messages = renderCommandReply(reply, publicBaseUrl);
      const resultKey=JSON.stringify(['publication-start-failure',event.webhookEventId]);
      const result={schemaVersion:1 as const,kind:'publication' as const,runId:binding.publication_run_id,generation:binding.generation,notificationCycle:binding.notification_cycle,outcome:'failed' as const,messages};
      if (save) await this.env.DB.batch([
        this.env.DB.prepare(`INSERT OR IGNORE INTO line_event_replies(event_id,reply_json,provenance)
          SELECT ?,?,'prepared' WHERE EXISTS (SELECT 1 FROM line_command_ingress WHERE event_id=? AND group_id=? AND operation=? AND workflow_id=? AND received_at=?)`)
          .bind(event.webhookEventId,JSON.stringify(reply),event.webhookEventId,provenance.groupId,provenance.operation,provenance.workflowId,provenance.receivedAt),
        this.env.DB.prepare(`INSERT INTO line_result_outbox(result_key,group_id,result_json,created_at)
          SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM line_event_replies WHERE event_id=? AND provenance='prepared' AND reply_json=?) ON CONFLICT(result_key) DO NOTHING`)
          .bind(resultKey,provenance.groupId,JSON.stringify(result),clock.now().toISOString(),event.webhookEventId,JSON.stringify(reply)),
      ]);
      const saved=await this.env.DB.prepare("SELECT 1 FROM line_event_replies WHERE event_id=? AND provenance='prepared' AND reply_json=?").bind(event.webhookEventId,JSON.stringify(reply)).first();
      if (!saved) throw new Error('publication_start_reply_mismatch');
      await createLineReplyRepository(this.env.DB,clock).enqueueResult({resultKey,groupId:provenance.groupId,result});
      return true;
    };
    const completed=await step.do('already-processed',()=>hasProcessedLineEvent(this.env.DB,event.webhookEventId));
    if(completed) {
      const saved = provenance && await this.env.DB.prepare(`SELECT r.reply_json FROM line_event_replies r
        JOIN line_command_ingress i ON i.event_id = r.event_id
        WHERE r.event_id = ? AND r.provenance = 'prepared' AND i.group_id = ? AND i.operation = ? AND i.workflow_id = ? AND i.received_at = ?`)
        .bind(event.webhookEventId, provenance.groupId, provenance.operation, provenance.workflowId, provenance.receivedAt).first<{reply_json:string}>();
      if (!saved) return {status:'duplicate' as const};
      const deps = await createWebhookDeps(this.env,input.instanceId,context);
      const savedReply=JSON.parse(saved.reply_json) as CommandReply;
      const queued=await queueStartFailure(savedReply,deps.clock,deps.publicBaseUrl);
      const status = await step.do('reply-once',attemptOptions,()=>deliverEventReply({eventId:event.webhookEventId,groupId:event.source.groupId,workflowId:input.instanceId,receivedAt,replyToken:event.replyToken,commandReply:queued ? null : savedReply,drainQueue:true,publicBaseUrl:deps.publicBaseUrl},{repo:createLineReplyRepository(this.env.DB,deps.clock),line:deps.line,clock:deps.clock,isGroupAllowed:allowed,feedback:createWorkflowFeedbackRepository(this.env.DB)}));
      return {status};
    }
    const commandType = commandLabel(event);
    const providerFetch = createLineCommandFetch({
      receivedAt,
      requestId: input.instanceId,
      commandType,
    });
    const deps=await createWebhookDeps(this.env,input.instanceId,context,providerFetch);
    let reply=await step.do('prepare-reply',attemptOptions,async():Promise<CommandReply|null>=>{
      if(event.type==='queue-trigger')return null;
      try { return await prepareLineReply(event,deps); }
      catch (error) { return commandFailureReply(error, { requestId: input.instanceId, commandType }); }
    });
    if(event.type!=='queue-trigger' && isMessengerEvent(event) && deps.messenger && !await messengerAccessAllowed(event,deps.messenger))
      reply={kind:'text',text:'⚠️ สิทธิ์หรือการตั้งค่าเปลี่ยนแล้ว กรุณาขอรายการใหม่'};
    let queued=false;
    await step.do('record-command-completion',attemptOptions,async()=>{
      queued=await queueStartFailure(reply,deps.clock,deps.publicBaseUrl,true);
      if(reply && !queued)await deps.repo.saveEventReply(event.webhookEventId,reply,provenance);
      await deps.repo.claimEvent(event.webhookEventId,event.source.groupId);
    });
    queued=await queueStartFailure(reply,deps.clock,deps.publicBaseUrl);
    const inferenceMessageId = input.payload.inferenceMessageId;
    const inferenceRef = event.type === 'queue-trigger' && inferenceMessageId && event.timestamp !== undefined
      ? { groupId: event.source.groupId, messageId: inferenceMessageId, timestamp: event.timestamp }
      : undefined;
    const status = await step.do('reply-once', attemptOptions, () => deliverEventReply({
      eventId: event.webhookEventId, groupId: event.source.groupId, workflowId: input.instanceId,
      receivedAt, replyToken: event.replyToken, commandReply: queued ? null : reply,
      drainQueue: event.type !== 'postback', publicBaseUrl: deps.publicBaseUrl,
      preparePrivateReply: inferenceRef ? () => prepareLineInference(this.env, inferenceRef) : undefined,
    }, {
      repo: createLineReplyRepository(this.env.DB, deps.clock), line: deps.line, clock: deps.clock,
      isGroupAllowed: allowed, feedback: createWorkflowFeedbackRepository(this.env.DB),
    }));
    if (event.type === 'message' && parsed && !parsed.ok && parsed.code === 'unknown_command') {
      await step.do('dispatch-pending-verification', attemptOptions, async () => {
        try {
          if (!await allowed(event.source.groupId)) return;
          const claim = await selectPendingVerification(this.env.DB, event.source.groupId);
          if (!claim) return;
          const workflow = claim.kind === 'import' ? this.env.IMPORT_WORKFLOW : this.env.PUBLICATION_WORKFLOW;
          const origin = (await (await workflow.get(claim.originWorkflowId)).status()).status;
          if (!['complete', 'errored', 'terminated'].includes(origin)) return;
          try {
            await (await workflow.get(claim.verifierId)).status();
            return;
          } catch (error) {
            if (!(error instanceof Error && error.message.includes('instance.not_found'))) return;
          }
          if (claim.kind === 'import') {
            await this.env.IMPORT_WORKFLOW.create({id: claim.verifierId, params: {kind:'verification', importRunId:claim.runId}});
          } else {
            await this.env.PUBLICATION_WORKFLOW.create({id: claim.verifierId, params: {kind:'verification', publicationRunId:claim.runId, generation:claim.generation, notificationCycle:claim.notificationCycle, groupId:claim.groupId, verifierId:claim.verifierId}});
          }
        } catch (error) {
          console.error('Pending verification dispatch failed', error);
        }
      }).catch(error => console.error('Pending verification step interrupted', error));
    }
    return {status};
  }
}
