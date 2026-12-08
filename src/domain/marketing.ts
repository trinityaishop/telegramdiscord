import { z } from "zod";
import type { Db } from "../db/client";
import { DomainError } from "../db/client";
import { formatUsd } from "../lib/money";
import { escapeHtml } from "../lib/security";

export interface MarketingSettings {
  referral_percent: number;
  referral_days: number;
  topup_bonus: { min_cents: number; percent: number }[];
  vip_discount_percent: number;
  early_access_hours: number;
  winback_days: number;
  winback_bonus_percent: number;
  marketing_cap_hours: number;
  daily_post_hour_utc: number;
  assistant_daily_limit: number;
}

export async function getSettings(db: Db): Promise<MarketingSettings> {
  const [s] = await db.query<MarketingSettings>("select * from marketing_settings");
  return s;
}

// Whitelist + per-key validation. Ranges mirror the CHECK constraints so the
// admin gets a readable error instead of a database exception.
const INT_SETTINGS: Record<string, [number, number]> = {
  referral_percent: [0, 50], referral_days: [1, 3650], vip_discount_percent: [0, 90],
  early_access_hours: [0, 720], winback_days: [7, 365], winback_bonus_percent: [0, 50],
  marketing_cap_hours: [1, 720], daily_post_hour_utc: [0, 23], assistant_daily_limit: [0, 1000],
};

/** `topup_bonus` format: "50:5,100:10" = +5% from $50, +10% from $100. Empty string disables. */
export function parseBonusTiers(v: string): { min_cents: number; percent: number }[] {
  if (v.trim() === "" || v.trim() === "off") return [];
  return v.split(",").map((pair) => {
    const m = /^\s*(\d+(?:\.\d{1,2})?)\s*:\s*(\d{1,2})\s*$/.exec(pair);
    if (!m) throw new DomainError("INVALID_INPUT", `bad tier "${pair}" — use USD:PERCENT, e.g. 50:5`);
    const tier = { min_cents: Math.round(Number(m[1]) * 100), percent: Number(m[2]) };
    if (tier.percent < 1 || tier.percent > 30) throw new DomainError("INVALID_INPUT", "tier percent must be 1–30");
    return tier;
  }).sort((a, b) => a.min_cents - b.min_cents);
}

export async function updateSetting(db: Db, key: string, value: string): Promise<void> {
  if (key === "topup_bonus") {
    await db.query("update marketing_settings set topup_bonus = $1::jsonb", [JSON.stringify(parseBonusTiers(value))]);
    return;
  }
  const range = INT_SETTINGS[key];
  if (!range) throw new DomainError("INVALID_INPUT", `unknown setting ${key}`);
  const n = Number(value);
  if (!Number.isInteger(n) || n < range[0] || n > range[1]) {
    throw new DomainError("INVALID_INPUT", `${key} must be an integer ${range[0]}–${range[1]}`);
  }
  // Safe: key is from the whitelist above, never user-controlled SQL.
  await db.query(`update marketing_settings set ${key} = $1`, [n]);
}

export function formatSettings(s: MarketingSettings): string {
  const tiers = s.topup_bonus.length ? s.topup_bonus.map((t) => `${formatUsd(t.min_cents)}→+${t.percent}%`).join(", ") : "off";
  return [
    "⚙️ <b>Growth settings</b>",
    `referral_percent: ${s.referral_percent}% (for ${s.referral_days} days → referral_days)`,
    `topup_bonus: ${tiers}  (set: /settings topup_bonus 50:5,100:10)`,
    `vip_discount_percent: ${s.vip_discount_percent}%`,
    `early_access_hours: ${s.early_access_hours}`,
    `winback_days: ${s.winback_days} · winback_bonus_percent: ${s.winback_bonus_percent}%`,
    `marketing_cap_hours: ${s.marketing_cap_hours} (max 1 promo message per window)`,
    `daily_post_hour_utc: ${s.daily_post_hour_utc} (Bogotá = UTC−5)`,
    `assistant_daily_limit: ${s.assistant_daily_limit} questions/user/day`,
  ].join("\n");
}

// ── Attribution + events ──

export async function setAttribution(db: Db, userId: number, payload: string): Promise<string | null> {
  const [{ set_attribution }] = await db.query<{ set_attribution: string | null }>("select set_attribution($1, $2)", [userId, payload]);
  return set_attribution;
}

export type EventKind = "start" | "login" | "view" | "topup_created" | "topup_paid" | "purchase" | "assistant";

export async function recordEvent(db: Db, userId: number, kind: EventKind, productId: string | null = null): Promise<void> {
  await db.query("insert into events(user_id, kind, product_id) values ($1, $2, $3)", [userId, kind, productId]);
}

/** Counts today's (UTC) events of a kind — used as a cheap per-user rate limit. */
export async function countEventsToday(db: Db, userId: number, kind: EventKind): Promise<number> {
  const [{ n }] = await db.query<{ n: number }>(
    "select count(*)::int as n from events where user_id = $1 and kind = $2 and created_at >= date_trunc('day', now())",
    [userId, kind],
  );
  return n;
}

export async function setOptOut(db: Db, userId: number, optOut: boolean): Promise<void> {
  await db.query("update users set marketing_opt_out = $2 where id = $1", [userId, optOut]);
}

// ── Referrals ──

export const referralLink = (botUsername: string, userId: number) => `https://t.me/${botUsername}?start=r_${userId}`;

export async function referralStats(db: Db, userId: number): Promise<{ invited: number; buyers: number; earnedCents: number }> {
  const [s] = await db.query<{ invited: number; buyers: number; earned: number }>(
    `select (select count(*)::int from users where referred_by = $1) as invited,
            (select count(distinct p.user_id)::int from payments p join users u on u.id = p.user_id
              where u.referred_by = $1 and p.credited_at is not null) as buyers,
            (select coalesce(sum(amount_cents), 0)::bigint from ledger_entries
              where user_id = $1 and account = 'wallet' and kind = 'referral') as earned`,
    [userId],
  );
  return { invited: s.invited, buyers: s.buyers, earnedCents: Number(s.earned) };
}

// ── Promoters ──

const promoterSchema = z.object({
  code: z.string().regex(/^[A-Za-z0-9_]{2,32}$/).transform((c) => c.toLowerCase()),
  name: z.string().min(1).max(80),
  percent: z.coerce.number().min(0).max(90),
});

export async function addPromoter(db: Db, code: string, name: string, percent: string): Promise<string> {
  const p = promoterSchema.safeParse({ code, name, percent });
  if (!p.success) throw new DomainError("INVALID_INPUT", p.error.issues.map((i) => `${i.path}: ${i.message}`).join("; "));
  await db.query(
    `insert into promoters(code, name, commission_percent) values ($1, $2, $3)
     on conflict (code) do update set name = excluded.name, commission_percent = excluded.commission_percent, active = true`,
    [p.data.code, p.data.name, p.data.percent],
  );
  return p.data.code;
}

export interface PromoterRow { code: string; name: string; commission_percent: string; users: number; buyers: number; revenue: number }

/** Revenue = purchases by users first attributed to the code. Commission is computed, paid out by you. */
export async function promoterReport(db: Db, days: number): Promise<PromoterRow[]> {
  return db.query<PromoterRow>(
    `select pr.code, pr.name, pr.commission_percent,
            count(distinct u.id)::int as users,
            count(distinct o.user_id)::int as buyers,
            coalesce(sum(o.price_cents), 0)::bigint as revenue
       from promoters pr
       left join users u on u.source = 'promo:' || pr.code
       left join orders o on o.user_id = u.id and o.parent_order_id is null and o.created_at > now() - make_interval(days => $1)
      group by pr.code order by revenue desc`,
    [days],
  );
}

export function formatPromoterReport(rows: PromoterRow[], botUsername: string, days: number): string {
  if (!rows.length) return 'No promoters yet. Add one: /promo add CODE "Name" PERCENT';
  return [`🤝 <b>Promoters · last ${days}d</b>`, ...rows.map((r) => {
    const revenue = Number(r.revenue);
    const commission = Math.round((revenue * Number(r.commission_percent)) / 100);
    return `<b>${escapeHtml(r.code)}</b> (${escapeHtml(r.name)}) — ${r.users} users · ${r.buyers} buyers · ${formatUsd(revenue)} → owe ${formatUsd(commission)} (${r.commission_percent}%)\n<code>https://t.me/${botUsername}?start=c_${r.code}</code>`;
  })].join("\n\n");
}

// ── Funnel ──

export interface FunnelRow { source: string; users: number; logged_in: number; topped_up: number; purchased: number; revenue: number }

export async function funnelReport(db: Db, days: number): Promise<FunnelRow[]> {
  return db.query<FunnelRow>(
    `with cohort as (select id, coalesce(source, 'direct') as source from users where created_at > now() - make_interval(days => $1))
     select c.source,
            count(*)::int as users,
            count(*) filter (where exists (select 1 from events e where e.user_id = c.id and e.kind = 'login'))::int as logged_in,
            count(*) filter (where exists (select 1 from events e where e.user_id = c.id and e.kind = 'topup_paid'))::int as topped_up,
            count(*) filter (where exists (select 1 from orders o where o.user_id = c.id))::int as purchased,
            coalesce((select sum(o.price_cents) from orders o join cohort c2 on c2.id = o.user_id
                       where c2.source = c.source and o.parent_order_id is null), 0)::bigint as revenue
       from cohort c group by c.source order by users desc`,
    [days],
  );
}

export function formatFunnel(rows: FunnelRow[], days: number): string {
  if (!rows.length) return `No new users in the last ${days} days.`;
  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");
  return [`📈 <b>Funnel · new users, last ${days}d</b>`, "<i>started → logged in → topped up → bought</i>", ...rows.map((r) =>
    `<b>${escapeHtml(r.source)}</b>: ${r.users} → ${r.logged_in} (${pct(r.logged_in, r.users)}) → ${r.topped_up} (${pct(r.topped_up, r.users)}) → ${r.purchased} (${pct(r.purchased, r.users)}) · ${formatUsd(Number(r.revenue))}`,
  )].join("\n");
}

// ── Scheduled work (cron) ──

export async function runMarketingTick(db: Db): Promise<{ nudges: number }> {
  await db.query("select schedule_daily_post()");
  // 13:00 UTC = 08:00 Bogotá. Deduped per UTC day, so the 5-minute cron can call this freely.
  await db.query(
    `select enqueue_job('admin_digest', '{}'::jsonb, 'digest:' || to_char(now() at time zone 'utc', 'YYYYMMDD'),
            date_trunc('day', now() at time zone 'utc') at time zone 'utc' + interval '13 hours')`,
  );
  await db.query("select draw_due_giveaways()"); // pays prizes and starts repeating ones; idempotent per giveaway
  const [{ enqueue_nudges }] = await db.query<{ enqueue_nudges: number }>("select enqueue_nudges()");
  return { nudges: enqueue_nudges };
}
