import type { Db } from "../db/client";
import type { Logger } from "../lib/log";

// Telegram Stars (XTR) are paid inside Telegram. Amounts are whole Stars, and the
// exchange rate is ours to set (STARS_PER_USD). The payment row keeps the exact
// Stars total expected, so a checkout can't be altered between invoice and payment.

export const STARS_CURRENCY = "XTR";

/** Stars to charge for a USD price. Rounds up so we never sell below the list price. */
export function starsFor(priceCents: number, starsPerUsd: number): number {
  if (!Number.isSafeInteger(priceCents) || priceCents <= 0) throw new Error("price must be a positive whole number of cents");
  if (!(starsPerUsd > 0)) throw new Error("STARS_PER_USD must be positive");
  return Math.max(1, Math.ceil((priceCents / 100) * starsPerUsd));
}

export async function createStarsPurchase(
  db: Db,
  log: Logger,
  input: { userId: number; productId: string; priceCents: number; starsPerUsd: number },
): Promise<{ paymentId: string; stars: number }> {
  const stars = starsFor(input.priceCents, input.starsPerUsd);
  const [row] = await db.query<{ id: string }>(
    `insert into payments(user_id, provider, pay_currency, price_cents, purpose, product_id, status, provider_invoice_id)
     values ($1, 'stars', $2, $3, 'purchase', $4, 'waiting', $5) returning id`,
    [input.userId, STARS_CURRENCY, input.priceCents, input.productId, String(stars)],
  );
  log.info("stars.invoice_created", { paymentId: row.id, stars });
  return { paymentId: row.id, stars };
}

export type CheckoutDecision = { ok: true } | { ok: false; reason: string };

/**
 * Pre-checkout: Telegram asks before taking the Stars. Must answer within 10 seconds,
 * so this is a read-only check. Anything not matching the stored order is refused.
 */
export async function checkStarsCheckout(db: Db, payload: string, totalAmount: number): Promise<CheckoutDecision> {
  if (!/^[0-9a-f-]{36}$/i.test(payload)) return { ok: false, reason: "unknown order" };
  const [row] = await db.query<{
    provider: string; purpose: string; status: string; credited_at: Date | null;
    expected: string | null; active: boolean | null;
  }>(
    `select p.provider, p.purpose, p.status, p.credited_at, p.provider_invoice_id as expected, pr.active
       from payments p left join products pr on pr.id = p.product_id
      where p.id = $1`,
    [payload],
  );
  if (!row || row.provider !== "stars" || row.purpose !== "purchase") return { ok: false, reason: "unknown order" };
  if (row.credited_at || row.status !== "waiting") return { ok: false, reason: "this order is already paid" };
  if (!row.active) return { ok: false, reason: "this product is no longer available" };
  if (Number(row.expected) !== totalAmount) return { ok: false, reason: "the price changed, please start again" };
  return { ok: true };
}

/** Post-payment: Telegram confirmed the Stars. Returns the order id, or null if parked as balance. */
export async function completeStarsPayment(db: Db, paymentId: string, chargeId: string, totalAmount: number): Promise<string | null> {
  const [row] = await db.query<{ order_id: string | null }>(
    "select fulfil_purchase_payment($1, $2, $3) as order_id",
    [paymentId, chargeId, totalAmount],
  );
  return row?.order_id ?? null;
}
