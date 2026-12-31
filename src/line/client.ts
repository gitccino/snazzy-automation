import { renderButtons } from './reply-renderer';
import type { LineReplyMessage, RejectionDisposition } from './reply-types';
import { z } from "zod";
import type { Fetcher } from "../env";
import { OperationalError } from "../shared/errors";

const LineProfileSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1),
});

export interface LineButton {
  label: string;
  data: string;
  style?: "primary" | "secondary";
}

export class LineReplyError extends OperationalError {
  readonly rejectedFirstMessageOnly: boolean;

  constructor(public classification: 'definite_rejection' | 'unknown_outcome', public status: number | null, public disposition: RejectionDisposition = 'blocked_payload', public requestId: string | null = null, options?: ErrorOptions & { rejectedFirstMessageOnly?: boolean }) {
    super('line_reply_failed', `LINE reply ${classification} (status ${status ?? 'unknown'})`, false, options);
    this.rejectedFirstMessageOnly = options?.rejectedFirstMessageOnly ?? false;
  }
}
export function validateReplyMessages(messages: LineReplyMessage[]): void {
  if (!messages.length || messages.length > 5) throw new OperationalError('line_invalid_reply_bundle', 'Reply needs 1–5 messages', false);
  for (const m of messages) {
    if (m.type === 'text' && typeof m.text === 'string' && m.text.length > 0 && m.text.length <= 5000) continue;
    if ((m.type === 'flex' || m.type === 'template') && typeof m.altText === 'string' && m.altText.length > 0 && m.altText.length <= (m.type === 'flex' ? 1500 : 400) && typeof m[m.type === 'flex' ? 'contents' : 'template'] === 'object' && m[m.type === 'flex' ? 'contents' : 'template'] !== null) continue;
    throw new OperationalError('line_invalid_reply_bundle', 'Invalid reply message', false);
  }
}
type ReplyReceipt = { requestId: string | null; readFirstSentMessageId?: () => Promise<string | undefined> };
type ReplyReceiptOptions = { readFirstSentMessageId: boolean };
const firstSentMessage = z.object({ sentMessages: z.array(z.object({ id: z.string().min(1) })).min(1) });

const replyErrorBody = z.strictObject({ message: z.string(), details: z.unknown().optional() });
const indexedReplyDetails = z.array(z.strictObject({
  message: z.string().trim().min(1),
  property: z.enum(["messages[0]", "messages[0].text", "messages[0].type"]),
})).min(1);

function rejectsOnlyFirstMessage(body: z.infer<typeof replyErrorBody>) {
  const details = indexedReplyDetails.safeParse(body.details).data;
  return !!details && body.message === `The request body has ${details.length} error(s)`;
}

export interface LineClient {
  sendReplyMessages(replyToken: string, messages: LineReplyMessage[], options?: ReplyReceiptOptions): Promise<ReplyReceipt>;
  pushMessage(toGroupId: string, text: string, contents?: Record<string, unknown>): Promise<void>;
  replyFlex(replyToken: string, altText: string, contents: Record<string, unknown>): Promise<void>;
  replyQuotedText(replyToken: string, text: string, quoteToken: string): Promise<void>;
  replyText(replyToken: string, text: string): Promise<void>;
  replyButtons(replyToken: string, altText: string, text: string, buttons: LineButton[]): Promise<void>;
  getGroupMemberProfile(groupId: string, userId: string): Promise<{ userId: string; displayName: string }>;
}

export function createLineClient(config: {
  channelAccessToken: string;
  fetch: Fetcher;
  pushReplies?: { groupId: string; retryKey: string };
}): LineClient {
  const headers = {
    Authorization: `Bearer ${config.channelAccessToken}`,
    "content-type": "application/json",
  };

  async function send(url: string, body: unknown, code: string): Promise<void> {
    if (config.pushReplies && url.endsWith("/reply")) {
      url = "https://api.line.me/v2/bot/message/push";
      body = { to: config.pushReplies.groupId, messages: (body as { messages: unknown }).messages };
    }
    const retryKey = config.pushReplies?.retryKey;
    const response = await config.fetch(url, {
      method: "POST",
      headers: retryKey ? { ...headers, "X-Line-Retry-Key": retryKey } : headers,
      body: JSON.stringify(body),
    });
    if (retryKey && response.status === 409 && response.headers.has("x-line-accepted-request-id")) return;
    if (!response.ok) {
      throw new OperationalError(
        code,
        `LINE API failed with status ${response.status}`,
        response.status === 429 || response.status >= 500,
      );
    }
  }

  async function sendReplyMessages(replyToken: string, messages: LineReplyMessage[], options?: ReplyReceiptOptions): Promise<ReplyReceipt> {
    validateReplyMessages(messages);
    if (!replyToken.trim()) throw new OperationalError('line_invalid_reply_token', 'Missing reply token', false);
    let response: Response;
    try {
      response = await config.fetch('https://api.line.me/v2/bot/message/reply', { method:'POST', headers, body:JSON.stringify({replyToken,messages}) });
    } catch (error) { throw new LineReplyError('unknown_outcome', null, 'blocked_payload', null, { cause: error }); }
    const requestId = response.headers.get('x-line-request-id');
    if (response.ok) {
      if (!options?.readFirstSentMessageId) return { requestId };
      return { requestId, readFirstSentMessageId: async () => {
        const body = await response.json().catch(() => undefined);
        return firstSentMessage.safeParse(body).data?.sentMessages[0]?.id;
      } };
    }
    if (response.status >= 500) throw new LineReplyError('unknown_outcome',response.status,'blocked_payload',requestId);
    const body = replyErrorBody.safeParse(await response.json().catch(() => undefined)).data;
    const tokenError = response.status === 400 && !!body
      && /^(?:invalid|expired) reply token\.?$/i.test(body.message)
      && (body.details === undefined || (Array.isArray(body.details) && body.details.length === 0));
    const disposition = response.status === 429 || tokenError ? 'retry_on_new_event'
      : [401, 403].includes(response.status) ? 'blocked_configuration' : 'blocked_payload';
    throw new LineReplyError('definite_rejection', response.status, disposition, requestId, {
      rejectedFirstMessageOnly: response.status === 400 && !!body && rejectsOnlyFirstMessage(body),
    });
  }
  async function reply(replyToken:string, messages:LineReplyMessage[]):Promise<void> {
    if (config.pushReplies) return send('https://api.line.me/v2/bot/message/reply',{replyToken,messages},'line_reply_failed');
    await sendReplyMessages(replyToken,messages);
  }
  return {
    sendReplyMessages,
    pushMessage(toGroupId, text, contents) {
      return send(
        "https://api.line.me/v2/bot/message/push",
        { to: toGroupId, messages: [contents
          ? { type: "flex", altText: text.slice(0, 1500).replace(/[\uD800-\uDBFF]$/, ""), contents }
          : { type: "text", text }] },
        "line_push_failed",
      );
    },

    replyFlex(replyToken, altText, contents) { return reply(replyToken,[{type:'flex',altText:altText.slice(0,1500).replace(/[\uD800-\uDBFF]$/, ''),contents}]); },
    replyQuotedText(replyToken,text,quoteToken) { return reply(replyToken,[{type:'text',text,quoteToken}]); },
    replyText(replyToken,text) { return reply(replyToken,[{type:'text',text}]); },
    async replyButtons(replyToken,altText,text,buttons) { return reply(replyToken,renderButtons(altText,text,buttons)); },

    async getGroupMemberProfile(groupId, userId) {
      const response = await config.fetch(
        `https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/member/${encodeURIComponent(userId)}`,
        { headers },
      );
      if (!response.ok) {
        throw new OperationalError(
          "line_profile_failed",
          `LINE profile failed with status ${response.status}`,
          response.status === 429 || response.status >= 500,
        );
      }

      let body: z.infer<typeof LineProfileSchema>;
      try {
        body = LineProfileSchema.parse(await response.json());
      } catch {
        throw new OperationalError(
          "line_invalid_profile_response",
          "LINE returned a malformed member profile",
          false,
        );
      }

      return { userId: body.userId, displayName: body.displayName };
    },
  };
}
