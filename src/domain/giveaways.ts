import type { Db } from "../db/client";
import { DomainError } from "../db/client";

// Buyer giveaways. Only people with at least one delivered order may enter, which rewards real
// customers and makes fake accounts pointless. Prizes go to in-bot balance (see draw_giveaway).

export interface Giveaway {
  id: number;
  title: string;
  prize_cents: number;
  winners: number;
  ends_at: Date;
  repeat_days: number | null;
  status: "open" | "drawn" | "cancelled";
  entries: number;
}

export type EntryResult = "entered" | "already" | "closed" | "not_buyer";

export interface GiveawayInput {
  title: string;
  prize_cents: number;
  winners: number;
  days: number;
  repeat: boolean;
}

export function validateGiveaway(i: GiveawayInput): GiveawayInput {
  const title = i.title.trim();
  if (title.length < 3 || title.length > 80) throw new DomainError("INVALID_INPUT", "title must be 3–80 characters");
  if (!Number.isSafeInteger(i.prize_cents) || i.prize_cents < 100 || i.prize_cents > 100_000) throw new DomainError("INVALID_INPUT", "prize must be between $1 and $1,000");
  if (!Number.isInteger(i.winners) || i.winners < 1 || i.winners > 20) throw new DomainError("INVALID_INPUT", "winners must be 1–20");
  if (!Number.isInteger(i.days) || i.days < 1 || i.days > 90) throw new DomainError("INVALID_INPUT", "length must be 1–90 days");
  return { ...i, title };
}

export async function createGiveaway(db: Db, raw: GiveawayInput, now = new Date()): Promise<number> {
  const i = validateGiveaway(raw);
  const endsAt = new Date(now.getTime() + i.days * 86_400_000);
  const [row] = await db.query<{ id: string }>(
    "select create_giveaway($1, $2, $3, $4, $5) as id",
    [i.title, i.prize_cents, i.winners, endsAt.toISOString(), i.repeat ? i.days : null],
  );
  return Number(row.id);
}

export async function enterGiveaway(db: Db, giveawayId: number, userId: number): Promise<EntryResult> {
  const [g] = await db.query<{ status: string; ends_at: Date }>("select status, ends_at from giveaways where id = $1", [giveawayId]);
  if (!g || g.status !== "open" || new Date(g.ends_at).getTime() <= Date.now()) return "closed";
  const [buyer] = await db.query(
    "select 1 from orders where user_id = $1 and status = 'delivered' and parent_order_id is null limit 1", [userId]);
  if (!buyer) return "not_buyer";
  const rows = await db.query(
    "insert into giveaway_entries (giveaway_id, user_id) values ($1, $2) on conflict do nothing returning 1", [giveawayId, userId]);
  return rows.length ? "entered" : "already";
}

const SELECT = `select g.id, g.title, g.prize_cents, g.winners, g.ends_at, g.repeat_days, g.status,
                       (select count(*)::int from giveaway_entries e where e.giveaway_id = g.id) as entries
                  from giveaways g`;

/** The giveaway people can enter right now (soonest to end). */
export async function currentGiveaway(db: Db): Promise<Giveaway | null> {
  const [row] = await db.query<Giveaway>(`${SELECT} where g.status = 'open' and g.ends_at > now() order by g.ends_at limit 1`);
  return row ?? null;
}

export async function listGiveaways(db: Db, limit = 10): Promise<Giveaway[]> {
  return db.query<Giveaway>(`${SELECT} order by g.created_at desc limit $1`, [limit]);
}

/** Stops a giveaway (and its repeating) without paying anyone. */
export async function cancelGiveaway(db: Db, id: number): Promise<boolean> {
  const rows = await db.query("update giveaways set status = 'cancelled', repeat_days = null where id = $1 and status = 'open' returning 1", [id]);
  return rows.length > 0;
}

export async function drawDueGiveaways(db: Db): Promise<number> {
  const [r] = await db.query<{ n: number }>("select draw_due_giveaways() as n");
  return r.n;
}
