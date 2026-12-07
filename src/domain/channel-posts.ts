import type { Db } from "../db/client";
import { DomainError } from "../db/client";

// Admin-written channel posts. Validation mirrors the table's CHECK constraints so
// the admin gets a readable error instead of a database exception. The caption limit
// (1024) applies only with an image, because Telegram caps photo captions there.

export type Channel = "free" | "vip";

export interface SchedulePostInput {
  channel: string;
  bodyHtml: string;
  imageUrl: string | null;
  sendAt: Date;
}

export interface ValidPost {
  channel: Channel;
  bodyHtml: string;
  imageUrl: string | null;
  sendAt: Date;
}

const CHANNELS: readonly Channel[] = ["free", "vip"];
const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
const MAX_URL = 2048;

export function validatePost(input: SchedulePostInput, now: Date): ValidPost {
  if (!CHANNELS.includes(input.channel as Channel)) throw new DomainError("INVALID_INPUT", "channel must be free or vip");
  const bodyHtml = input.bodyHtml.trim();
  if (bodyHtml.length === 0) throw new DomainError("INVALID_INPUT", "post text is required");
  const imageUrl = input.imageUrl?.trim() || null;
  if (imageUrl !== null) {
    if (!imageUrl.startsWith("https://") || imageUrl.length > MAX_URL) throw new DomainError("INVALID_INPUT", "image must be an https:// link");
  }
  const limit = imageUrl ? MAX_CAPTION : MAX_TEXT;
  if (bodyHtml.length > limit) {
    throw new DomainError("INVALID_INPUT", imageUrl ? "with an image the text must be 1024 characters or fewer" : "text must be 4096 characters or fewer");
  }
  if (!(input.sendAt instanceof Date) || Number.isNaN(input.sendAt.getTime())) throw new DomainError("INVALID_INPUT", "send time is not a valid date");
  if (input.sendAt.getTime() <= now.getTime()) throw new DomainError("INVALID_INPUT", "send time must be in the future");
  return { channel: input.channel as Channel, bodyHtml, imageUrl, sendAt: input.sendAt };
}

/** Stores the post and enqueues its publish job. The job dedupe key is the post id, so re-enqueueing is a no-op. */
export async function schedulePost(db: Db, input: SchedulePostInput, now: Date = new Date()): Promise<string> {
  const post = validatePost(input, now);
  const [row] = await db.query<{ id: string }>(
    "insert into channel_posts (channel, body_html, image_url, send_at) values ($1, $2, $3, $4) returning id",
    [post.channel, post.bodyHtml, post.imageUrl, post.sendAt],
  );
  await db.query("select enqueue_job('channel_custom', $1::jsonb, $2, $3)", [
    JSON.stringify({ post_id: row.id }),
    `chanpost:${row.id}`,
    post.sendAt.toISOString(),
  ]);
  return row.id;
}

/** Cancels a post that has not been sent. The queued job still runs later but sees the status and does nothing. */
export async function cancelPost(db: Db, postId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(postId)) throw new DomainError("INVALID_INPUT", "unknown post");
  const [row] = await db.query<{ id: string }>(
    "update channel_posts set status = 'cancelled' where id = $1 and status = 'scheduled' returning id",
    [postId],
  );
  return row !== undefined;
}

export interface ChannelPostRow {
  id: string;
  channel: Channel;
  body_html: string;
  image_url: string | null;
  send_at: Date;
  status: "scheduled" | "sending" | "sent" | "cancelled" | "failed";
  sent_at: Date | null;
  last_error: string | null;
}

/** Scheduled posts first (soonest first), then the most recent finished ones. */
export async function listPosts(db: Db, limit = 30): Promise<ChannelPostRow[]> {
  return db.query<ChannelPostRow>(
    `select id, channel, body_html, image_url, send_at, status, sent_at, last_error
       from channel_posts
      order by (status = 'scheduled') desc, case when status = 'scheduled' then send_at end asc, send_at desc
      limit $1`,
    [limit],
  );
}
