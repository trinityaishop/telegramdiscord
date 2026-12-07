import { DomainError, type Db } from "../db/client";

// Admin-side delivery operations. Each one is a single SQL function call so the
// state change and its ledger/job side effects commit atomically.

export interface PendingOrder {
  id: string;
  status: "held" | "supplier_pending";
  created_at: Date;
  user_id: number;
  price_cents: number;
  sku: string;
  title_en: string;
}

/** Orders that are paid for but not yet delivered: pre-orders and supplier orders in progress. */
export async function listPendingOrders(db: Db): Promise<PendingOrder[]> {
  return db.query<PendingOrder>(
    `select o.id, o.status, o.created_at, o.user_id, o.price_cents, p.sku, p.title_en
       from orders o join products p on p.id = o.product_id
      where o.status in ('held','supplier_pending') and o.parent_order_id is null
      order by o.created_at
      limit 200`,
  );
}

function orderIdOrThrow(orderId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new DomainError("INVALID_INPUT", "bad order id");
  return orderId;
}

/** Releases a held pre-order into fulfilment. A no-op for orders that aren't held. */
export async function releaseOrder(db: Db, orderId: string): Promise<void> {
  await db.query("select release_held_order($1)", [orderIdOrThrow(orderId)]);
}

/** Refunds an undelivered order into the buyer's balance. Returns false if it was already refunded. */
export async function refundOrder(db: Db, orderId: string): Promise<boolean> {
  const [row] = await db.query<{ refunded: boolean }>("select refund_order($1) as refunded", [orderIdOrThrow(orderId)]);
  return row.refunded;
}

/** Asks the upstream supplier about a pending order now, instead of waiting for the next poll. */
export async function checkOrderNow(db: Db, orderId: string): Promise<void> {
  const id = orderIdOrThrow(orderId);
  await db.query(
    "select enqueue_job('supplier_poll', $1::jsonb, $2)",
    [JSON.stringify({ order_id: id }), `supplier-poll:${id}:manual:${Date.now()}`],
  );
}

/** Releases every pre-order held for a product into normal fulfilment. Returns how many were released. */
export async function releasePreorders(db: Db, sku: string): Promise<number> {
  const [product] = await db.query<{ id: string }>("select id from products where sku = $1", [sku]);
  if (!product) throw new DomainError("NOT_FOUND", `unknown sku ${sku}`);
  const [row] = await db.query<{ n: number }>("select release_held_for_product($1) as n", [product.id]);
  return Number(row.n);
}
