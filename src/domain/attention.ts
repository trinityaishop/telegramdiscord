import type { Db } from "../db/client";

// Everything that waits on the owner, in one query. Shown at the top of the web admin and by the
// bot's /admin command, so "what do I need to do today?" has exactly one answer.

export interface Attention {
  openTickets: number;
  waitingOrders: number; // pre-orders to release + supplier orders still pending
  openRequests: number;
  openGiveaways: number;
}

export async function attention(db: Db): Promise<Attention> {
  const [r] = await db.query<{ tickets: number; orders: number; requests: number; giveaways: number }>(
    `select (select count(*)::int from support_tickets where status = 'open') as tickets,
            (select count(*)::int from orders where status in ('held','supplier_pending') and parent_order_id is null) as orders,
            (select count(*)::int from product_requests where status = 'open') as requests,
            (select count(*)::int from giveaways where status = 'open') as giveaways`);
  return { openTickets: r.tickets, waitingOrders: r.orders, openRequests: r.requests, openGiveaways: r.giveaways };
}

export function formatAttention(a: Attention): string {
  const lines = [
    a.openTickets ? `🆘 ${a.openTickets} support ticket(s) — /tickets` : "",
    a.waitingOrders ? `⏳ ${a.waitingOrders} order(s) waiting on you or the supplier` : "",
    a.openRequests ? `🗳 ${a.openRequests} product request(s) to review` : "",
    a.openGiveaways ? `🎁 ${a.openGiveaways} giveaway(s) running` : "",
  ].filter(Boolean);
  return lines.length ? lines.join("\n") : "✅ Nothing needs your attention.";
}
