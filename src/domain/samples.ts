import type { Db } from "../db/client";
import { domain, DomainError } from "../db/client";
import type { Order, ProductWithStock } from "./types";
import { buyerView } from "./catalog";

/** The single active free-sample product, if configured (by SKU). */
export async function getFreeSample(db: Db, sku: string | undefined): Promise<ProductWithStock | null> {
  if (!sku) return null;
  const [row] = await db.query<ProductWithStock>(
    `select p.*, null::int as available from products p where p.sku = $1 and p.active and p.free_sample`,
    [sku],
  );
  return row ? (buyerView(row) as ProductWithStock) : null;
}

export async function hasClaimed(db: Db, userId: number, productId: string): Promise<boolean> {
  const [row] = await db.query("select 1 from free_claims where user_id = $1 and product_id = $2", [userId, productId]);
  return !!row;
}

export async function claimFreeSample(db: Db, userId: number, productId: string): Promise<Order> {
  const [order] = await domain(db.query<Order>("select * from claim_free_sample($1, $2)", [userId, productId]));
  if (!order) throw new DomainError("NOT_FOUND", "sample unavailable");
  return order;
}
