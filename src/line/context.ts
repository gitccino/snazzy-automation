import { z } from "zod";
import type { Env } from "../env";

const hour = 3_600_000;
const day = 24 * hour;
const id = z.string().min(1);
const base = z.object({
  source: z.object({
    type: z.literal("group"),
    groupId: id,
    userId: id.optional(),
  }),
  timestamp: z.number().int().nonnegative(),
});
const contextEvent = z.discriminatedUnion("type", [
  base.extend({
    type: z.literal("message"),
    message: z.object({
      id,
      type: z.enum([
        "text",
        "image",
        "audio",
        "video",
        "file",
        "location",
        "sticker",
      ]),
      text: z.string().optional(),
      quotedMessageId: id.optional(),
      mention: z
        .object({
          mentionees: z.array(
            z.object({
              index: z.number(),
              length: z.number(),
              type: z.string(),
              userId: id.optional(),
              isSelf: z.boolean().optional(),
            }),
          ),
        })
        .optional(),
      imageSet: z
        .object({ id, index: z.number(), total: z.number() })
        .optional(),
    }),
  }),
  base.extend({
    type: z.literal("unsend"),
    unsend: z.object({ messageId: id }),
  }),
]);

type LineContextMessage = Extract<
  z.infer<typeof contextEvent>,
  { type: "message" }
>["message"];
export type RetainedLineMessage = LineContextMessage & { userId?: string; timestamp: number; imageKey: string | null };
type Stored = {
  message_id: string;
  group_id: string;
  image_key: string | null;
};
type Row = Stored & {
  sent_at: number;
  payload: string;
  retry_at: number | null;
};

export async function captureLineContext(
  env: Env,
  body: unknown,
  allowed: readonly string[],
  ctx: ExecutionContext,
) {
  const { events } = z.object({ events: z.array(z.unknown()) }).parse(body);
  const now = Date.now();
  const writes: D1PreparedStatement[] = [];
  for (const raw of events) {
    const event = contextEvent.safeParse(raw).data;
    if (!event || !allowed.includes(event.source.groupId)) continue;
    const { groupId, userId } = event.source;
    if (event.type === "unsend") {
      // An unseen original must stay blocked for its entire possible lifetime.
      writes.push(
        env.DB.prepare(
          `INSERT INTO line_context
        (group_id,message_id,sent_at,expires_at) VALUES (?,?,?,?)
        ON CONFLICT(group_id,message_id) DO UPDATE SET payload=NULL, retry_at=NULL
        RETURNING group_id,message_id,image_key,payload IS NULL AS removed`,
        ).bind(
          groupId,
          event.unsend.messageId,
          event.timestamp,
          event.timestamp + day,
        ),
      );
      continue;
    }
    if (event.timestamp + day <= now) continue;
    const image = event.message.type === "image";
    writes.push(
      env.DB.prepare(
        `INSERT INTO line_context
      (group_id,message_id,sent_at,expires_at,payload,image_key,retry_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(group_id,message_id) DO NOTHING
      RETURNING group_id,message_id,image_key,payload IS NULL AS removed`,
      ).bind(
        groupId,
        event.message.id,
        event.timestamp,
        event.timestamp + day,
        JSON.stringify({ ...event.message, userId }),
        image ? crypto.randomUUID() : null,
        image ? now : null,
      ),
    );
  }
  if (!writes.length) return;
  const results = await env.DB.batch<Stored & { removed: number }>(writes);
  for (const { results: rows } of results) {
    for (const row of rows) {
      if (!row.image_key) continue;
      if (row.removed) await removeImages(env, [row]);
      else ctx.waitUntil(download(env, row, now));
    }
  }
}

async function download(env: Env, row: Stored, now: number) {
  const key = row.image_key!;
  // The scheduled worker can reclaim abandoned downloads after the lease.
  const claim = await env.DB.prepare(
    `UPDATE line_context SET retry_at=?
    WHERE group_id=? AND message_id=? AND payload IS NOT NULL
      AND retry_at<=? AND expires_at>? RETURNING message_id`,
  )
    .bind(now + 120_000, row.group_id, row.message_id, now, now)
    .first();
  if (!claim) return;
  const response = await fetch(
    `https://api-data.line.me/v2/bot/message/${encodeURIComponent(row.message_id)}/content`,
    {
      headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
      // Reject redirects below without forwarding the channel token.
      redirect: "manual",
    },
  );
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    // A missing original cannot be fetched again. Keep only its metadata.
    if (response.status === 404 || response.status === 410) {
      await env.DB.prepare(
        `UPDATE line_context SET retry_at=expires_at
         WHERE group_id=? AND message_id=? AND payload IS NOT NULL AND retry_at IS NOT NULL`,
      )
        .bind(row.group_id, row.message_id)
        .run();
    }
    return;
  }
  const active = await env.DB.prepare(
    `SELECT 1 FROM line_context
    WHERE group_id=? AND message_id=? AND payload IS NOT NULL AND expires_at>?`,
  )
    .bind(row.group_id, row.message_id, Date.now())
    .first();
  if (!active) {
    await response.body.cancel();
    return;
  }
  await env.LINE_CONTEXT_BUCKET.put(key, response.body, {
    httpMetadata: {
      contentType:
        response.headers.get("content-type") ?? "application/octet-stream",
    },
  });
  // Unsend or expiry may have won while LINE or R2 was in flight.
  const live = await env.DB.prepare(
    `UPDATE line_context SET retry_at=NULL
    WHERE group_id=? AND message_id=? AND image_key=? AND payload IS NOT NULL
      AND expires_at>? RETURNING message_id`,
  )
    .bind(row.group_id, row.message_id, key, Date.now())
    .first();
  if (!live) await env.LINE_CONTEXT_BUCKET.delete(key);
}

async function removeImages(env: Env, rows: Stored[]) {
  const keys = rows.flatMap((row) => (row.image_key ? [row.image_key] : []));
  if (!keys.length) return;
  await env.LINE_CONTEXT_BUCKET.delete(keys);
  await env.DB.prepare(
    `UPDATE line_context SET image_key=NULL
    WHERE payload IS NULL AND image_key IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(keys))
    .run();
}

export async function maintainLineContext(env: Env, now: number) {
  // Clear the content first. Keep deletion keys until R2 confirms success.
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM line_context WHERE expires_at<=? AND image_key IS NULL",
    ).bind(now),
    env.DB.prepare(
      `UPDATE line_context SET payload=NULL, retry_at=NULL
      WHERE expires_at<=? AND payload IS NOT NULL`,
    ).bind(now),
  ]);
  const expired = await env.DB.prepare(
    `SELECT group_id,message_id,image_key FROM line_context
    WHERE payload IS NULL AND image_key IS NOT NULL LIMIT 100`,
  ).all<Stored>();
  await removeImages(env, expired.results);
  if (expired.results.length) {
    await env.DB.prepare(
      "DELETE FROM line_context WHERE expires_at<=? AND image_key IS NULL",
    )
      .bind(now)
      .run();
  }
  const pending = await env.DB.prepare(
    `SELECT group_id,message_id,image_key FROM line_context
    WHERE retry_at<=? AND expires_at>? ORDER BY retry_at LIMIT 10`,
  )
    .bind(now, now)
    .all<Stored>();
  await Promise.all(pending.results.map((row) => download(env, row, now)));
}

export async function readLineContext(
  db: D1Database,
  group: string,
  quote?: string,
  now = Date.now(),
  asOf = now,
) {
  const rows = await db
    .prepare(
      `WITH recent AS (
    SELECT rowid AS sequence, * FROM line_context WHERE group_id=? AND payload IS NOT NULL AND sent_at>=?
      AND sent_at<=? AND expires_at>? AND json_extract(payload, '$.type') != 'inference-preview'
      ORDER BY sent_at DESC, rowid DESC LIMIT 30
    ) SELECT * FROM recent UNION SELECT rowid AS sequence, * FROM line_context
      WHERE group_id=? AND message_id=? AND payload IS NOT NULL AND expires_at>? AND sent_at<=?
        AND json_extract(payload, '$.type') != 'inference-preview'
      ORDER BY sent_at ASC, sequence ASC`,
    )
    .bind(group, asOf - 2 * hour, asOf, now, group, quote ?? null, now, asOf)
    .all<Row>();
  return rows.results.map((row): RetainedLineMessage => ({
    ...(JSON.parse(row.payload) as LineContextMessage & { userId?: string }),
    timestamp: row.sent_at,
    imageKey: row.retry_at === null ? row.image_key : null,
  }));
}

// Drafts reference source IDs. Revalidate at use time, including before confirmation.
export async function draftSourcesValid(
  db: D1Database,
  group: string,
  ids: string[],
  now = Date.now(),
) {
  if (!ids.length) return false;
  const count = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM line_context
    WHERE group_id=? AND payload IS NOT NULL AND expires_at>?
      AND message_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(group, now, JSON.stringify(ids))
    .first<number>("n");
  return count === new Set(ids).size;
}
