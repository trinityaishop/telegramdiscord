import type { Db } from "../db/client";
import { DomainError } from "../db/client";
import type { Logger } from "../lib/log";
import { formatUsd } from "../lib/money";
import { type Payment, PAYMENT_METHODS, STABLECOINS } from "../domain/types";
import type { PaymentProvider } from "./provider";

export interface TopupConfig {
  appUrl: string;
  minCents: number;
  maxCents: number;
  maxOpenInvoices: number;
  cooldownSecs: number;
  dailyCapCents: number;
  underpayTolerance: number;
}

const KNOWN_CURRENCIES = new Set<string>(Object.values(PAYMENT_METHODS).map((m) => m.currency));

/**
 * Opens a crypto invoice. Without `purchase` it tops up the wallet. With it, the
 * payment buys that product once confirmed (see fulfil_purchase_payment). Purchases
 * skip the top-up limits, since a buyer paying the exact price isn't a top-up.
 */
export async function createTopup(
  db: Db,
  provider: PaymentProvider,
  cfg: TopupConfig,
  log: Logger,
  userId: number,
  cents: number,
  currency: string,
  purchase?: { productId: string; title: string },
): Promise<{ paymentId: string; invoiceUrl: string }> {
  if (purchase) {
    if (!Number.isSafeInteger(cents) || cents <= 0 || cents > 10_000_000) throw new DomainError("INVALID_INPUT", "bad purchase amount");
  } else if (!Number.isSafeInteger(cents) || cents < cfg.minCents || cents > cfg.maxCents) {
    throw new DomainError("INVALID_INPUT", `amount must be ${formatUsd(cfg.minCents)}–${formatUsd(cfg.maxCents)}`);
  }
  if (!KNOWN_CURRENCIES.has(currency)) throw new DomainError("INVALID_INPUT", "unsupported currency");

  // Cooldown: blocks button-mashing while an invoice is still being created.
  if (cfg.cooldownSecs > 0) {
    const [{ recent }] = await db.query<{ recent: number }>(
      `select count(*)::int as recent from payments
        where user_id = $1 and created_at > now() - make_interval(secs => $2)`,
      [userId, cfg.cooldownSecs],
    );
    if (recent > 0) throw new DomainError("RATE_LIMITED", "one moment — a top-up is already in progress");
  }

  // Daily cap: sum of today's non-failed top-up requests, defends against both
  // abuse and a compromised account draining through deposits.
  if (!purchase) {
    const [{ today }] = await db.query<{ today: number }>(
      `select coalesce(sum(price_cents), 0)::int as today from payments
        where user_id = $1 and purpose = 'topup' and created_at >= date_trunc('day', now())
          and status not in ('failed','expired')`,
      [userId],
    );
    if (today + cents > cfg.dailyCapCents) {
      throw new DomainError("RATE_LIMITED", `daily top-up limit is ${formatUsd(cfg.dailyCapCents)}`);
    }
  }

  // Caps abandoned-invoice spam (each one costs a provider API call).
  const [{ open }] = await db.query<{ open: number }>(
    `select count(*)::int as open from payments
      where user_id = $1 and status in ('created','waiting') and created_at > now() - interval '1 hour'`,
    [userId],
  );
  if (open >= cfg.maxOpenInvoices) throw new DomainError("RATE_LIMITED", "too many open invoices");

  const [payment] = await db.query<Payment>(
    `insert into payments(user_id, provider, pay_currency, price_cents, purpose, product_id)
     values ($1, $2, $3, $4, $5, $6) returning *`,
    [userId, provider.name, currency, cents, purchase ? "purchase" : "topup", purchase?.productId ?? null],
  );

  try {
    const inv = await provider.createInvoice({
      paymentId: payment.id,
      priceCents: cents,
      payCurrency: currency,
      description: purchase ? `${purchase.title} · ${formatUsd(cents)}` : `Balance top-up ${formatUsd(cents)}`,
      callbackUrl: `${cfg.appUrl}/api/payments/webhook`,
      successUrl: `${cfg.appUrl}/wallet?topup=${payment.id}`,
      cancelUrl: `${cfg.appUrl}/wallet`,
    });
    await db.query(
      `update payments set provider_invoice_id = $2, invoice_url = $3, status = 'waiting', updated_at = now() where id = $1`,
      [payment.id, inv.invoiceId, inv.invoiceUrl],
    );
    if (!purchase) await db.query("insert into events(user_id, kind) values ($1, 'topup_created')", [userId]);
    log.info("topup.created", { userId, paymentId: payment.id, cents, currency });
    return { paymentId: payment.id, invoiceUrl: inv.invoiceUrl };
  } catch (err) {
    await db.query(`update payments set status = 'failed', updated_at = now() where id = $1`, [payment.id]);
    throw err;
  }
}

/**
 * Routes a confirmed payment to its effect: a wallet credit for a top-up, or the
 * product purchase it was made for. Both are idempotent per payment id.
 */
export async function creditPaid(db: Db, payment: Payment, providerPaymentId: string | null, actuallyPaid: string | null): Promise<boolean> {
  if (payment.purpose === "purchase") {
    await db.query("select fulfil_purchase_payment($1, $2, $3)", [payment.id, providerPaymentId, actuallyPaid]);
    return true;
  }
  const [{ credit_topup }] = await db.query<{ credit_topup: boolean }>("select credit_topup($1, $2, $3)", [
    payment.id, providerPaymentId, actuallyPaid,
  ]);
  return credit_topup;
}

export type WebhookResult =
  | { http: 200; outcome: "credited" | "duplicate" | "status_updated" | "review" | "ignored" }
  | { http: 401; outcome: "bad_signature" }
  | { http: 400; outcome: "mismatch" };

/**
 * Webhook → authoritative API re-check → state transition.
 * Returns 200 for anything authenticated (so the provider stops retrying)
 * and throws on transient failures (→ 500, provider retries later).
 */
export async function handlePaymentWebhook(
  db: Db,
  provider: PaymentProvider,
  log: Logger,
  rawBody: string,
  headers: Headers,
  opts: { underpayTolerance?: number } = {},
): Promise<WebhookResult> {
  const underpayTolerance = opts.underpayTolerance ?? 1;
  const notice = provider.parseWebhook(rawBody, headers);
  if (!notice) {
    log.warn("payment.webhook_bad_signature");
    return { http: 401, outcome: "bad_signature" };
  }

  const verified = await provider.fetchPayment(notice.providerPaymentId);
  if (verified.orderId !== notice.orderId || !/^[0-9a-f-]{36}$/i.test(verified.orderId)) {
    log.warn("payment.webhook_order_mismatch", { notice, verifiedOrder: verified.orderId });
    return { http: 400, outcome: "mismatch" };
  }

  const [payment] = await db.query<Payment>("select * from payments where id = $1", [verified.orderId]);
  if (!payment) {
    log.warn("payment.unknown_order", { orderId: verified.orderId });
    return { http: 200, outcome: "ignored" };
  }
  const plog = log.child({ paymentId: payment.id, userId: payment.user_id, providerStatus: verified.status });

  const review = async (reason: string) => {
    await db.query(`update payments set status = 'review', updated_at = now() where id = $1 and credited_at is null`, [payment.id]);
    await db.query("select enqueue_job('payment_review', $1::jsonb, $2)", [
      JSON.stringify({ payment_id: payment.id, provider_payment_id: verified.providerPaymentId, reason, actually_paid: verified.actuallyPaid, pay_currency: verified.payCurrency }),
      `review:${verified.providerPaymentId}:${verified.status}`,
    ]);
    plog.warn("payment.review", { reason });
    return { http: 200 as const, outcome: "review" as const };
  };

  if (payment.credited_at) {
    // A second, different on-chain payment against an already-credited invoice
    // is real money from the customer: never drop it silently.
    if (verified.status === "finished" && payment.provider_payment_id !== verified.providerPaymentId) {
      return review("second payment on credited invoice");
    }
    return { http: 200, outcome: "duplicate" };
  }

  if (verified.priceCurrency !== "usd" || verified.priceCents !== payment.price_cents) {
    return review(`amount mismatch: provider ${verified.priceCents} ${verified.priceCurrency}, expected ${payment.price_cents} usd`);
  }

  if (verified.status === "finished") {
    const credited = await creditPaid(db, payment, verified.providerPaymentId, verified.actuallyPaid);
    plog.info("payment.credited", { cents: payment.price_cents, purpose: payment.purpose });
    return { http: 200, outcome: credited ? "credited" : "duplicate" };
  }

  if (verified.status === "partially_paid") {
    // Auto-accept a near-full stablecoin payment (USDT ≈ $1): credit the FULL
    // invoice. Anything short of the tolerance, or a volatile coin we can't
    // value here, goes to manual review.
    const paid = Number(verified.actuallyPaid);
    const stable = STABLECOINS.test(verified.payCurrency);
    if (stable && Number.isFinite(paid) && paid * 100 >= payment.price_cents * underpayTolerance) {
      const credited = await creditPaid(db, payment, verified.providerPaymentId, verified.actuallyPaid);
      plog.info("payment.credited_underpay", { cents: payment.price_cents, paidUsdt: paid });
      return { http: 200, outcome: credited ? "credited" : "duplicate" };
    }
    return review("partially paid");
  }

  await db.query(
    `update payments set status = $2, provider_payment_id = coalesce(provider_payment_id, $3),
            actually_paid = $4, updated_at = now()
      where id = $1 and credited_at is null`,
    [payment.id, verified.status, verified.providerPaymentId, verified.actuallyPaid],
  );
  plog.info("payment.status_updated");
  return { http: 200, outcome: "status_updated" };
}

export async function listPayments(db: Db, userId: number, limit = 20): Promise<Payment[]> {
  return db.query<Payment>("select * from payments where user_id = $1 order by created_at desc limit $2", [userId, limit]);
}
