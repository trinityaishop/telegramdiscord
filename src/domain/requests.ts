import type { Db } from "../db/client";
import { DomainError } from "../db/client";

// "What should we add next?" Anyone can ask; everyone can vote once per request. The ranking is
// what the owner reads when choosing products, and voters are told when their pick arrives.

export const MAX_OPEN_REQUESTS = 3;
const MAX_NOTIFY = 500; // bound the fan-out when one request is very popular

export interface ProductRequest { id: number; body: string; votes: number; status: "open" | "added" | "declined"; user_id: number }

export async function submitRequest(db: Db, userId: number, raw: string): Promise<number> {
  const body = raw.trim().replace(/\s+/g, " ");
  if (body.length < 3 || body.length > 120) throw new DomainError("INVALID_INPUT", "request must be 3–120 characters");
  const [{ open }] = await db.query<{ open: number }>(
    "select count(*)::int as open from product_requests where user_id = $1 and status = 'open'", [userId]);
  if (open >= MAX_OPEN_REQUESTS) throw new DomainError("RATE_LIMITED", "too many open requests");
  const [row] = await db.query<{ id: string }>("insert into product_requests (user_id, body) values ($1, $2) returning id", [userId, body]);
  const id = Number(row.id);
  await db.query("insert into request_votes (request_id, user_id) values ($1, $2)", [id, userId]); // asking counts as a vote
  return id;
}

/** True when this was a new vote; false when the person had already voted or the request is closed. */
export async function voteRequest(db: Db, requestId: number, userId: number): Promise<boolean> {
  const rows = await db.query(
    `insert into request_votes (request_id, user_id)
     select r.id, $2 from product_requests r where r.id = $1 and r.status = 'open'
     on conflict do nothing returning 1`, [requestId, userId]);
  return rows.length > 0;
}

export async function topRequests(db: Db, opts: { limit?: number; status?: ProductRequest["status"] } = {}): Promise<ProductRequest[]> {
  return db.query<ProductRequest>(
    `select r.id, r.body, r.status, r.user_id, (select count(*)::int from request_votes v where v.request_id = r.id) as votes
       from product_requests r where r.status = $1 order by votes desc, r.created_at limit $2`,
    [opts.status ?? "open", opts.limit ?? 5]);
}

/** Admin decision. "added" notifies everyone who voted. Returns false if it was already decided. */
export async function resolveRequest(db: Db, id: number, status: "added" | "declined"): Promise<boolean> {
  const rows = await db.query<{ body: string }>(
    "update product_requests set status = $2 where id = $1 and status = 'open' returning body", [id, status]);
  if (!rows.length) return false;
  if (status === "added") {
    const voters = await db.query<{ user_id: number }>("select user_id from request_votes where request_id = $1 limit $2", [id, MAX_NOTIFY]);
    for (const v of voters) {
      await db.query("select enqueue_job('request_done', $1::jsonb, $2)",
        [JSON.stringify({ user_id: v.user_id, request_id: id, body: rows[0].body }), `request-done:${id}:${v.user_id}`]);
    }
  }
  return true;
}
