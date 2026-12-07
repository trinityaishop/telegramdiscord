import type { Db } from "../db/client";
import { markDelivered } from "../domain/orders";
import type { Lang } from "../domain/types";
import { EklasOrderError, getEklasOrder, placeEklasOrder, type EklasOrder } from "../suppliers/eklas-buyer";
import { encryptSecret, escapeHtml } from "../lib/security";
import { formatUsd } from "../lib/money";
import { DiscordUnreachableError } from "../discord/rest";
import { alertAdmins, str, tolerateBlocked, type JobHandler, type WorkerDeps } from "./common";

// Fulfilment of "supplied" products: we resell an upstream product (Eklas), so the
// buyer is charged from our ledger first and this job buys the item upstream.
//
// Rules this file enforces:
//  - Our order id is the upstream client_order_id, so every retry is idempotent upstream.
//  - Retryable upstream errors are rethrown; the worker reschedules the job.
//  - Terminal upstream errors refund the buyer through refund_order (SQL, ledgered).
//  - Content from upstream is encrypted at rest before it is stored or sent.

const POLL_EVERY_MS = 30 * 60_000;
// Upstream can hold a pending_manual order for a long time. After this we stop polling
// and hand it to a human instead of polling forever.
const STALE_AFTER_MS = 72 * 3600_000;

interface SuppliedOrderRow {
  id: string;
  user_id: number;
  ext_id: string | null;
  status: string;
  created_at: Date | string;
  kind: string;
  supplier: string | null;
  supplier_product_id: number | null;
  title_en: string;
  title_es: string;
  lang: Lang;
  platform: string;
}

/** Order plus the product and buyer fields every fulfilment and notice job needs. */
async function loadOrderRow(db: Db, orderId: string): Promise<SuppliedOrderRow | null> {
  const [row] = await db.query<SuppliedOrderRow>(
    `select o.id, o.user_id, o.status, o.created_at,
            p.kind, p.supplier, p.supplier_product_id, p.title_en, p.title_es,
            u.lang, u.platform, u.ext_id
       from orders o
       join products p on p.id = o.product_id
       join users u on u.id = o.user_id
      where o.id = $1`,
    [orderId],
  );
  return row ?? null;
}

function requireEklasKey(deps: WorkerDeps): string {
  // Missing config throws (not refund): it's an operator problem and the job is retried
  // until the key is set, so a buyer is never refunded because of our misconfiguration.
  if (!deps.cfg.eklasApiKey) throw new Error("EKLAS_API_KEY is not configured");
  return deps.cfg.eklasApiKey;
}

/** Discord messages are Markdown; our notices are HTML. Only the tags we actually send are converted. */
function htmlToMarkdown(html: string): string {
  return html
    .replace(/<pre>([\s\S]*?)<\/pre>/g, "```\n$1\n```")
    .replace(/<b>([\s\S]*?)<\/b>/g, "**$1**")
    .replace(/<s>([\s\S]*?)<\/s>/g, "~~$1~~")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * Messages a buyer on their own platform: a Telegram chat, or a Discord DM. A buyer
 * who blocked us or closed DMs is tolerated, because there is nothing to retry.
 */
async function messageBuyer(deps: WorkerDeps, buyer: { user_id: number; platform: string; ext_id: string | null }, html: string): Promise<void> {
  if (buyer.platform === "discord") {
    if (!deps.discord || !buyer.ext_id) return deps.log.warn("supplier.discord_unconfigured", { userId: buyer.user_id });
    try {
      await deps.discord.gateway.dm(buyer.ext_id, htmlToMarkdown(html));
    } catch (err) {
      if (!(err instanceof DiscordUnreachableError)) throw err;
      deps.log.warn("supplier.discord_unreachable", { userId: buyer.user_id });
    }
    return;
  }
  await tolerateBlocked(deps, buyer.user_id, () => deps.tg.send(buyer.user_id, html));
}

function titleFor(row: SuppliedOrderRow): string {
  return escapeHtml(row.lang === "es" ? row.title_es : row.title_en);
}

/**
 * Refunds into the buyer's balance. refund_order queues the buyer notice itself, so
 * the message is sent exactly once, by the refund_notice job.
 */
async function refundAndNotify(deps: WorkerDeps, row: SuppliedOrderRow, reason: string): Promise<void> {
  await deps.db.query("select refund_order($1)", [row.id]);
  await alertAdmins(deps, `supplier order ${row.id} refunded: ${escapeHtml(reason)}`);
  deps.log.warn("supplier.refunded", { orderId: row.id, reason });
}

/** Retryable errors go back to the worker. Terminal ones refund the buyer and tell the admins. */
async function handleUpstreamError(deps: WorkerDeps, row: SuppliedOrderRow, err: unknown): Promise<void> {
  if (!(err instanceof EklasOrderError)) throw err;
  if (err.retryable) throw err;
  await refundAndNotify(deps, row, `upstream ${err.code}${err.httpStatus ? ` (HTTP ${err.httpStatus})` : ""}`);
}

async function enqueuePoll(deps: WorkerDeps, orderId: string, delayMs: number): Promise<void> {
  await deps.db.query(
    "select enqueue_job('supplier_poll', $1::jsonb, $2, $3)",
    [JSON.stringify({ order_id: orderId }), `supplier-poll:${orderId}:${Date.now()}`, new Date(Date.now() + delayMs)],
  );
}

/** Stores and sends the upstream content. Content is encrypted before it touches the database. */
async function deliverContent(deps: WorkerDeps, row: SuppliedOrderRow, order: EklasOrder): Promise<void> {
  const content = (order.items.length > 0 ? order.items.join("\n") : order.content ?? "").trim();
  if (!content) {
    // Upstream said "completed" with nothing in it. Don't guess; a human checks it.
    await deps.db.query("update orders set status = 'supplier_pending' where id = $1 and status = 'paid'", [row.id]);
    await alertAdmins(deps, `supplier order ${row.id} completed upstream with no content — check upstream order ${order.id} manually`);
    return;
  }

  await deps.db.query(
    `insert into supplier_deliveries(order_id, supplier, supplier_order_id, content_enc)
     values ($1, 'eklas', $2, $3) on conflict (order_id) do nothing`,
    [row.id, order.id, encryptSecret(content, deps.cfg.keysEncryptionKey)],
  );

  const message = `✅ <b>${titleFor(row)}</b>\n\n<pre>${escapeHtml(content)}</pre>`;
  await messageBuyer(deps, row, message);
  await markDelivered(deps.db, row.id);
  deps.log.info("supplier.delivered", { orderId: row.id, supplierOrderId: order.id });
}

/** Applies an upstream order's state to our order. Shared by the first attempt and by polling. */
async function settle(deps: WorkerDeps, row: SuppliedOrderRow, order: EklasOrder): Promise<void> {
  if (order.status === "completed") return deliverContent(deps, row, order);
  if (order.status === "failed" || order.status === "cancelled") {
    return refundAndNotify(deps, row, `upstream order ${order.id} ${order.status}`);
  }

  // pending_manual: upstream will fulfil it later by hand. Keep the buyer's money held
  // in our ledger and poll until it completes, or hand it to a human once it goes stale.
  const ageMs = Date.now() - new Date(row.created_at).getTime();
  await deps.db.query("update orders set status = 'supplier_pending' where id = $1 and status = 'paid'", [row.id]);
  if (ageMs > STALE_AFTER_MS) {
    await alertAdmins(deps, `supplier order ${row.id} still pending after 72h — check upstream order ${order.id}`);
    return;
  }
  await messageBuyer(deps, row, row.lang === "es"
      ? `⏳ Tu pedido de <b>${titleFor(row)}</b> está en preparación. Te lo enviaremos aquí en cuanto esté listo.`
      : `⏳ Your order for <b>${titleFor(row)}</b> is being prepared. We'll send it here as soon as it's ready.`);
  await enqueuePoll(deps, row.id, POLL_EVERY_MS);
}

export const supplierHandlers: Record<string, JobHandler> = {
  /** Tells the buyer their money went back to their balance. Used by automatic and admin refunds. */
  async refund_notice(p, deps) {
    const orderId = str(p.order_id, "order_id");
    const row = await loadOrderRow(deps.db, orderId);
    if (!row || row.status !== "refunded") return;
    const title = titleFor(row);
    // Delivered-order refunds are admin decisions, so the wording differs from undelivered ones.
    const delivered = p.delivered === true;
    const message = delivered
      ? row.lang === "es"
        ? `Tu pedido de <b>${title}</b> fue reembolsado a tu saldo tras una revisión. La clave entregada ya no es válida.`
        : `Your order for <b>${title}</b> was refunded to your balance after a review. The key you received is no longer valid.`
      : row.lang === "es"
        ? `No pudimos completar tu pedido de <b>${title}</b>. Tu saldo fue reembolsado.`
        : `We couldn't complete your order for <b>${title}</b>. Your balance has been refunded.`;
    await messageBuyer(deps, row, message);
  },

  /**
   * A payment succeeded but the product could not be bought (sold out, hidden, or the
   * price moved). The money is already in the buyer's balance, so they are told that,
   * and the admins are alerted to fulfil or refund it.
   */
  async purchase_unfulfilled(p, deps) {
    const paymentId = str(p.payment_id, "payment_id");
    const [pay] = await deps.db.query<{ user_id: number; lang: Lang; balance: number; platform: string; ext_id: string | null }>(
      `select pay.user_id, u.lang, u.platform, u.ext_id, w.balance_cents::int as balance
         from payments pay join users u on u.id = pay.user_id join wallets w on w.user_id = pay.user_id
        where pay.id = $1`,
      [paymentId],
    );
    if (!pay) return deps.log.warn("purchase_unfulfilled.payment_missing", { paymentId });
    const message = pay.lang === "es"
      ? `Recibimos tu pago. El producto no está disponible en este momento, así que el importe quedó en tu saldo (${formatUsd(pay.balance)}). Úsalo cuando quieras.`
      : `We received your payment. The product isn't available right now, so the amount is in your balance (${formatUsd(pay.balance)}). Use it whenever you like.`;
    await messageBuyer(deps, { user_id: pay.user_id, platform: pay.platform, ext_id: pay.ext_id }, message);
    await alertAdmins(deps, `payment ${paymentId} received but the purchase could not complete: ${escapeHtml(String(p.reason ?? "unknown"))}`);
  },

  async supplier_order(p, deps) {
    const orderId = str(p.order_id, "order_id");
    const row = await loadOrderRow(deps.db, orderId);
    if (!row) return deps.log.warn("supplier.order_missing", { orderId });
    if (row.status === "delivered" || row.status === "refunded") return;
    if (row.kind !== "supplied" || row.supplier !== "eklas" || !row.supplier_product_id) {
      throw new Error(`order ${orderId} is not a supplied Eklas product`);
    }

    const key = requireEklasKey(deps);
    let order: EklasOrder;
    try {
      order = await placeEklasOrder(key, {
        productId: row.supplier_product_id,
        quantity: 1,
        clientOrderId: row.id,
      }, deps.supplierFetch);
    } catch (err) {
      return handleUpstreamError(deps, row, err);
    }
    await settle(deps, row, order);
  },

  async supplier_poll(p, deps) {
    const orderId = str(p.order_id, "order_id");
    const row = await loadOrderRow(deps.db, orderId);
    if (!row || row.status !== "supplier_pending") return;

    const key = requireEklasKey(deps);
    let order: EklasOrder;
    try {
      order = await getEklasOrder(key, row.id, deps.supplierFetch);
    } catch (err) {
      return handleUpstreamError(deps, row, err);
    }
    await settle(deps, row, order);
  },
};
