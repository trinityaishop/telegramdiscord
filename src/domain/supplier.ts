import { DomainError, type Db } from "../db/client";

// Admin-side supplier operations. Each one is a single SQL function call so the
// state change and its ledger/job side effects commit atomically.

/** Releases every pre-order held for a product into normal fulfilment. Returns how many were released. */
export async function releasePreorders(db: Db, sku: string): Promise<number> {
  const [product] = await db.query<{ id: string }>("select id from products where sku = $1", [sku]);
  if (!product) throw new DomainError("NOT_FOUND", `unknown sku ${sku}`);
  const [row] = await db.query<{ n: number }>("select release_held_for_product($1) as n", [product.id]);
  return Number(row.n);
}
