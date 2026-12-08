import type { Db } from "../db/client";
import { DomainError } from "../db/client";

// Support tickets. Rules: 3–1000 characters, at most 3 open tickets per person (stops spam),
// and a reply can only be sent once per ticket so two admins cannot answer the same one.

export const MAX_OPEN_TICKETS = 3;

export async function openTicket(db: Db, userId: number, raw: string): Promise<number> {
  const message = raw.trim();
  if (message.length < 3 || message.length > 1000) throw new DomainError("INVALID_INPUT", "message must be 3–1000 characters");
  const [{ open }] = await db.query<{ open: number }>(
    "select count(*)::int as open from support_tickets where user_id = $1 and status = 'open'", [userId],
  );
  if (open >= MAX_OPEN_TICKETS) throw new DomainError("RATE_LIMITED", "too many open tickets");
  const [row] = await db.query<{ id: number }>(
    "insert into support_tickets (user_id, message) values ($1, $2) returning id", [userId, message],
  );
  await db.query("select enqueue_job('ticket_notice', $1::jsonb, $2)", [JSON.stringify({ ticket_id: row.id }), `ticket-notice:${row.id}`]);
  return row.id;
}

/** Answers an open ticket. Returns false when it was already answered or closed. */
export async function replyTicket(db: Db, ticketId: number, raw: string): Promise<boolean> {
  const reply = raw.trim();
  if (!Number.isSafeInteger(ticketId) || ticketId < 1) throw new DomainError("INVALID_INPUT", "ticket number is not valid");
  if (reply.length < 1 || reply.length > 2000) throw new DomainError("INVALID_INPUT", "reply must be 1–2000 characters");
  const [row] = await db.query<{ id: number }>(
    "update support_tickets set status = 'answered', reply = $2, answered_at = now() where id = $1 and status = 'open' returning id",
    [ticketId, reply],
  );
  if (!row) {
    const [exists] = await db.query("select 1 from support_tickets where id = $1", [ticketId]);
    if (!exists) throw new DomainError("NOT_FOUND", "no such ticket");
    return false;
  }
  await db.query("select enqueue_job('ticket_reply', $1::jsonb, $2)", [JSON.stringify({ ticket_id: ticketId }), `ticket-reply:${ticketId}`]);
  return true;
}

export async function openTickets(db: Db, limit = 10): Promise<{ id: number; user_id: number; message: string; created_at: Date }[]> {
  return db.query("select id, user_id, message, created_at from support_tickets where status = 'open' order by created_at limit $1", [limit]);
}
