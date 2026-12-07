import type { Db } from "../db/client";
import { markDelivered } from "../domain/orders";
import type { Lang } from "../domain/types";
import { EklasOrderError, getEklasOrder, placeEklasOrder, type EklasOrder } from "../suppliers/eklas-buyer";
import { encryptSecret, escapeHtml } from "../lib/security";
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

async function loadSuppliedOrder(db: Db, orderId: string): Promise<SuppliedOrderRow | null> {
  const [row] = await db.query<SuppliedOrderRow>(
    `select o.id, o.user_id, o.status, o.created_at,
            p.kind, p.supplier, p.supplier_product_id, p.title_en, p.title_es,
            u.lang, u.platform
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

function titleFor(row: SuppliedOrderRow): string {
  return escapeHtml(row.lang === "es" ? row.title_es : row.title_en);
}

async function refundAndNotify(deps: WorkerDeps, row: SuppliedOrderRow, reason: string): Promise<void> {
  await deps.db.query("select refund_order($1)", [row.id]);
  const title = titleFor(row);
  const message = row.lang === "es"
    ? `No pudimos completar tu pedido de <b>${title}</b>. Tu saldo fue reembolsado.`
    : `We couldn't complete your order for <b>${title}</b>. Your balance has been refunded.`;
  await tolerateBlocked(deps, row.user_id, () => deps.tg.send(row.user_id, message));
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
    await alertAdmins(deps, `supplier order ${row.id} completed upstream with no content — check Eklas order ${order.id} manually`);
    return;
  }

  await deps.db.query(
    `insert into supplier_deliveries(order_id, supplier, supplier_order_id, content_enc)
     values ($1, 'eklas', $2, $3) on conflict (order_id) do nothing`,
    [row.id, order.id, encryptSecret(content, deps.cfg.keysEncryptionKey)],
  );

  if (row.platform !== "telegram") {
    // Discord buyers have no Telegram chat to message. The content is stored; a human
    // hands it over until the Discord adapter delivers supplier content itself.
    await deps.db.query("update orders set status = 'supplier_pending' where id = $1 and status = 'paid'", [row.id]);
    await alertAdmins(deps, `supplier order ${row.id} is ready for a non-Telegram buyer — deliver it manually`);
    return;
  }

  const message = `✅ <b>${titleFor(row)}</b>\n\n<pre>${escapeHtml(content)}</pre>`;
  await tolerateBlocked(deps, row.user_id, () => deps.tg.send(row.user_id, message));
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
    await alertAdmins(deps, `supplier order ${row.id} still pending after 72h — check Eklas order ${order.id}`);
    return;
  }
  await tolerateBlocked(deps, row.user_id, () =>
    deps.tg.send(row.user_id, row.lang === "es"
      ? `⏳ Tu pedido de <b>${titleFor(row)}</b> está en preparación. Te lo enviaremos aquí en cuanto esté listo.`
      : `⏳ Your order for <b>${titleFor(row)}</b> is being prepared. We'll send it here as soon as it's ready.`));
  await enqueuePoll(deps, row.id, POLL_EVERY_MS);
}

export const supplierHandlers: Record<string, JobHandler> = {
  async supplier_order(p, deps) {
    const orderId = str(p.order_id, "order_id");
    const row = await loadSuppliedOrder(deps.db, orderId);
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
    const row = await loadSuppliedOrder(deps.db, orderId);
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
