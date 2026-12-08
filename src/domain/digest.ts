import type { Db } from "../db/client";
import { formatUsd } from "../lib/money";
import { escapeHtml } from "./../lib/security";

// Morning summary for admins: what happened in the last 24 hours and what needs attention.
// Read-only; every number comes from one query set so the digest cannot disagree with itself.

export interface Digest {
  newUsers: number;
  orders: number;
  salesCents: number;
  topupsCents: number;
  channelJoins: number;
  waitingDelivery: number;
  paymentsInReview: number;
  deadJobs: number;
  lowStock: { sku: string; available: number }[];
  topProduct: { sku: string; sold: number } | null;
}

export async function buildDigest(db: Db, lowStockThreshold: number): Promise<Digest> {
  const [c] = await db.query<Omit<Digest, "lowStock" | "topProduct">>(
    `select
       (select count(*)::int from users where created_at > now() - interval '24 hours') as "newUsers",
       (select count(*)::int from orders where created_at > now() - interval '24 hours' and parent_order_id is null and status <> 'refunded') as orders,
       (select coalesce(sum(price_cents),0)::int from orders where created_at > now() - interval '24 hours' and parent_order_id is null and status <> 'refunded') as "salesCents",
       (select coalesce(sum(price_cents),0)::int from payments where credited_at > now() - interval '24 hours' and purpose = 'topup') as "topupsCents",
       (select count(*)::int from channel_joins where joined_at > now() - interval '24 hours') as "channelJoins",
       (select count(*)::int from orders where status in ('supplier_pending','held')) as "waitingDelivery",
       (select count(*)::int from payments where status = 'review') as "paymentsInReview",
       (select count(*)::int from jobs where status = 'dead') as "deadJobs"`,
  );
  const lowStock = await db.query<{ sku: string; available: number }>(
    `select p.sku, s.available::int as available
       from products p join product_stock s on s.product_id = p.id
      where p.active and s.available is not null and s.available <= $1
      order by s.available, p.sku limit 5`,
    [lowStockThreshold],
  );
  const [top] = await db.query<{ sku: string; sold: number }>(
    `select p.sku, count(*)::int as sold
       from orders o join products p on p.id = o.product_id
      where o.created_at > now() - interval '24 hours' and o.parent_order_id is null and o.status <> 'refunded'
      group by p.sku order by sold desc, p.sku limit 1`,
  );
  return { ...c, lowStock, topProduct: top ?? null };
}

export function formatDigest(d: Digest): string {
  const attention: string[] = [];
  if (d.waitingDelivery) attention.push(`⏳ ${d.waitingDelivery} order(s) waiting on delivery`);
  if (d.paymentsInReview) attention.push(`🔎 ${d.paymentsInReview} payment(s) in review`);
  if (d.deadJobs) attention.push(`💀 ${d.deadJobs} dead job(s)`);
  for (const s of d.lowStock) attention.push(`📉 Low stock: ${escapeHtml(s.sku)} (${s.available} left)`);
  return [
    "☀️ <b>Daily digest · last 24h</b>",
    `Sales: ${formatUsd(d.salesCents)} · Orders: ${d.orders}`,
    `Top-ups: ${formatUsd(d.topupsCents)}`,
    `New users: ${d.newUsers} · Channel joins: ${d.channelJoins}`,
    d.topProduct ? `🏆 Best seller: ${escapeHtml(d.topProduct.sku)} (${d.topProduct.sold})` : "No sales yet in this window.",
    attention.length ? `\n⚠️ <b>Needs attention</b>\n${attention.join("\n")}` : "\n✅ Nothing needs attention.",
  ].join("\n");
}
