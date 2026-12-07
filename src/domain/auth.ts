import type { Db } from "../db/client";
import { randomToken, sha256Hex } from "../lib/security";

// Login = one-time link issued by the bot. Telegram already proved who the
// user is; the link carries that identity to the browser. Single use, 10 min,
// only the hash is stored (a DB leak does not leak live tokens).
export const LOGIN_TTL_SECONDS = 600;
export const SESSION_TTL_SECONDS = 7 * 24 * 3600;
export const SESSION_COOKIE = "tshop_session";

export async function issueLoginToken(db: Db, userId: number): Promise<string> {
  const token = randomToken(32);
  await db.query(
    `insert into login_tokens(token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(secs => $3))`,
    [sha256Hex(token), userId, LOGIN_TTL_SECONDS],
  );
  return token;
}

export function loginUrl(appUrl: string, token: string, next = "/"): string {
  return `${appUrl}/auth?t=${encodeURIComponent(token)}&next=${encodeURIComponent(next)}`;
}

/** Atomic consume: the UPDATE … WHERE used_at IS NULL makes replay impossible even under concurrency. */
export async function consumeLoginToken(db: Db, token: string): Promise<number | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const [row] = await db.query<{ user_id: number }>(
    `update login_tokens set used_at = now()
      where token_hash = $1 and used_at is null and expires_at > now()
      returning user_id`,
    [sha256Hex(token)],
  );
  return row?.user_id ?? null;
}

export async function pruneAuthData(db: Db): Promise<void> {
  await db.query("delete from login_tokens where expires_at < now() - interval '1 day'");
  await db.query("delete from telegram_updates where received_at < now() - interval '3 days'");
}
