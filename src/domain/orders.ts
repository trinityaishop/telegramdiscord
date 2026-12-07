import type { Db } from "../db/client";
import { domain, DomainError } from "../db/client";
import { decryptSecret } from "../lib/security";
import type { Order, ProductKind } from "./types";

export async function purchase(
  db: Db,
  userId: number,
  productId: string,
  idempotencyKey: string,
  couponCode: string | null = null,
): Promise<Order> {
  if (!/^[\w:-]{8,100}$/.test(idempotencyKey)) throw new DomainError("INVALID_INPUT", "bad idempotency key");
  const coupon = couponCode && couponCode.trim() ? couponCode.trim() : null;
  const [order] = await domain(
    db.query<Order>("select * from purchase_product($1, $2, $3, $4)", [userId, productId, idempotencyKey, coupon]),
  );
  return order;
}

export interface OrderView extends Order {
  parent_order_id: string | null;
  sku: string;
  kind: ProductKind;
  title_en: string;
  title_es: string;
}

export async function listOrders(db: Db, userId: number, limit = 50): Promise<OrderView[]> {
  // Bundle children sort right after their parent.
  return db.query<OrderView>(
    `select o.*, p.sku, p.kind, p.title_en, p.title_es
       from orders o join products p on p.id = o.product_id
       left join orders parent on parent.id = o.parent_order_id
      where o.user_id = $1
      order by coalesce(parent.created_at, o.created_at) desc, o.parent_order_id nulls first, p.sku
      limit $2`,
    [userId, limit],
  );
}

export interface DeliveryRow extends OrderView {
  platform: "telegram" | "discord";
  ext_id: string | null;
  course_chat_id: number | null;
  secret_enc: string | null;
  asset_file_id: string | null;
  asset_name: string | null;
  is_pdf: boolean;
  watermark: boolean;
  lang: "en" | "es";
  username: string | null;
}

export async function getOrderForDelivery(db: Db, orderId: string): Promise<DeliveryRow | null> {
  const [row] = await db.query<DeliveryRow>(
    `select o.*, p.sku, p.kind, p.title_en, p.title_es, p.course_chat_id,
            p.asset_file_id, p.asset_name, p.is_pdf, p.watermark,
            k.secret_enc, u.lang, u.username, u.platform, u.ext_id
       from orders o
       join products p on p.id = o.product_id
       join users u on u.id = o.user_id
       left join product_keys k on k.id = o.key_id
      where o.id = $1`,
    [orderId],
  );
  return row ?? null;
}

/** Owner-only key reveal. The ownership check is in the WHERE clause, not in app logic after the fetch. */
export async function revealKey(db: Db, userId: number, orderId: string, encryptionKey: string): Promise<string | null> {
  const [row] = await db.query<{ secret_enc: string }>(
    `select k.secret_enc from orders o join product_keys k on k.id = o.key_id
      where o.id = $1 and o.user_id = $2 and o.status <> 'refunded'`,
    [orderId, userId],
  );
  return row ? decryptSecret(row.secret_enc, encryptionKey) : null;
}

export async function markDelivered(db: Db, orderId: string): Promise<void> {
  await db.query("update orders set status = 'delivered', delivered_at = now() where id = $1", [orderId]);
}

/** Lets a buyer re-trigger delivery (e.g. after unblocking the bot). Dedupe per minute prevents spam. */
export async function requestRedelivery(db: Db, userId: number, orderId: string): Promise<boolean> {
  const rows = await db.query(
    `select enqueue_job('deliver_order', jsonb_build_object('order_id', o.id, 'redelivery', true),
                        'redeliver:' || o.id || ':' || to_char(now(), 'YYYYMMDDHH24MI'))
       from orders o where o.id = $1 and o.user_id = $2`,
    [orderId, userId],
  );
  return rows.length > 0;
}
