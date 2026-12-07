import type { Db } from "../db/client";

export type RatingResult = "saved" | "duplicate" | "not_found";

/**
 * Only the buyer of a top-level order can rate it, once. 4–5★ ratings are
 * queued for the free channel — real customers, real ratings, nothing else.
 */
export async function recordRating(db: Db, userId: number, orderId: string, rating: number): Promise<RatingResult> {
  if (!/^[0-9a-f-]{36}$/i.test(orderId) || !Number.isInteger(rating) || rating < 1 || rating > 5) return "not_found";
  const [order] = await db.query<{ product_id: string }>(
    "select product_id from orders where id = $1 and user_id = $2 and parent_order_id is null",
    [orderId, userId],
  );
  if (!order) return "not_found";
  const rows = await db.query(
    `insert into reviews(order_id, user_id, product_id, rating) values ($1, $2, $3, $4)
     on conflict (order_id) do nothing returning order_id`,
    [orderId, userId, order.product_id, rating],
  );
  if (rows.length === 0) return "duplicate";
  if (rating >= 4) {
    await db.query("select enqueue_job('channel_post', $1::jsonb, $2)", [
      JSON.stringify({ type: "review", order_id: orderId }), `reviewpost:${orderId}`,
    ]);
  }
  return "saved";
}

/** Attaches a comment to the user's most recent uncommented review (last 24h). */
export async function addReviewComment(db: Db, userId: number, comment: string): Promise<{ product: string; rating: number } | null> {
  const text = comment.trim().slice(0, 1000);
  if (!text) return null;
  const [row] = await db.query<{ sku: string; rating: number }>(
    `update reviews r set comment = $2
       from products p
      where r.order_id = (select order_id from reviews where user_id = $1 and comment is null
                            and created_at > now() - interval '24 hours' order by created_at desc limit 1)
        and p.id = r.product_id
      returning p.sku, r.rating`,
    [userId, text],
  );
  return row ? { product: row.sku, rating: row.rating } : null;
}
