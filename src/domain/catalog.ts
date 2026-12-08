import type { Db } from "../db/client";
import { DomainError } from "../db/client";
import { encryptSecret, hmacHex } from "../lib/security";
import type { Product, ProductWithStock, ShopProduct } from "./types";

const WITH_STOCK = `select p.*, s.available::int as available
                     from products p join product_stock s on s.product_id = p.id`;

// ── Admin / internal views (raw prices, all products) ──

export async function listProducts(db: Db, opts: { includeInactive?: boolean } = {}): Promise<ProductWithStock[]> {
  return db.query<ProductWithStock>(
    `${WITH_STOCK} ${opts.includeInactive ? "" : "where p.active"} order by p.sort, p.created_at`,
  );
}

export async function getProduct(db: Db, id: string): Promise<ProductWithStock | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await db.query<ProductWithStock>(`${WITH_STOCK} where p.id = $1`, [id]);
  return row ?? null;
}

export async function getProductBySku(db: Db, sku: string): Promise<ProductWithStock | null> {
  const [row] = await db.query<ProductWithStock>(`${WITH_STOCK} where p.sku = $1`, [sku]);
  return row ?? null;
}

// ── Storefront views (personalised price, visibility, social proof) ──

/**
 * Every buyer-facing row passes through here. Supplier columns are removed in the
 * domain layer, so no page, bot message or client component can reveal the upstream
 * provider, even if a caller forwards the whole row.
 */
export function buyerView<T extends object>(row: T): Omit<T, "supplier" | "supplier_product_id"> {
  const { supplier: _supplier, supplier_product_id: _supplierId, ...visible } = row as T & { supplier?: unknown; supplier_product_id?: unknown };
  return visible;
}

export async function shopProducts(db: Db, userId: number, opts: { asVip?: boolean } = {}): Promise<ShopProduct[]> {
  const rows = await db.query<ShopProduct>("select sp.*, p.preorder, p.delivery_note_en, p.delivery_note_es from shop_products($1, $2) sp join products p on p.id = sp.id", [userId, opts.asVip ?? false]);
  return rows.map(buyerView) as ShopProduct[];
}

export async function shopProductById(db: Db, userId: number, productId: string): Promise<ShopProduct | null> {
  if (!/^[0-9a-f-]{36}$/i.test(productId)) return null;
  const [row] = await db.query<ShopProduct>("select sp.*, p.preorder, p.delivery_note_en, p.delivery_note_es from shop_products($1) sp join products p on p.id = sp.id where sp.id = $2", [userId, productId]);
  return row ? (buyerView(row) as ShopProduct) : null;
}

export async function shopProduct(db: Db, userId: number, sku: string): Promise<ShopProduct | null> {
  const [row] = await db.query<ShopProduct>("select sp.*, p.preorder, p.delivery_note_en, p.delivery_note_es from shop_products($1) sp join products p on p.id = sp.id where sp.sku = $2", [userId, sku]);
  return row ? (buyerView(row) as ShopProduct) : null;
}

/** "Customers who bought X also bought": co-purchase count, excluding what the viewer already owns. */
export async function alsoBought(db: Db, userId: number, productId: string, limit = 3): Promise<ShopProduct[]> {
  const rows = await db.query<ShopProduct>(
    `with buyers as (select distinct user_id from orders where product_id = $2 and parent_order_id is null),
          ranked as (
            select o.product_id, count(distinct o.user_id) as n
              from orders o join buyers b on b.user_id = o.user_id
             where o.product_id <> $2 and o.parent_order_id is null
             group by o.product_id)
     select sp.*, p.preorder, p.delivery_note_en, p.delivery_note_es from shop_products($1) sp
       join products p on p.id = sp.id
       left join ranked r on r.product_id = sp.id
      where sp.id <> $2
        and not exists (select 1 from orders mine where mine.user_id = $1 and mine.product_id = sp.id)
        and (sp.available is null or sp.available > 0)
      order by coalesce(r.n, 0) desc, sp.sold_week desc, sp.sort
      limit $3`,
    [userId, productId, limit],
  );
  return rows.map(buyerView) as ShopProduct[];
}

export async function watchProduct(db: Db, userId: number, productId: string): Promise<void> {
  await db.query(
    `insert into stock_watch(user_id, product_id) values ($1, $2)
     on conflict (user_id, product_id) do update set notified_at = null, created_at = now()`,
    [userId, productId],
  );
}

// ── Stock ──

/**
 * Bulk-loads license keys. Blank lines are skipped and duplicates (in the
 * batch or already stored, via keyed HMAC) ignored, so re-pasting a file is
 * safe. A restock wakes "notify me" watchers and, if the product was sold
 * out, announces it in the free channel.
 */
export async function addKeys(
  db: Db,
  sku: string,
  rawKeys: string[],
  encryptionKey: string,
): Promise<{ added: number; skipped: number; notified: number }> {
  const product = await getProductBySku(db, sku);
  if (!product) throw new DomainError("NOT_FOUND", `unknown sku ${sku}`);
  if (product.kind !== "key") throw new DomainError("INVALID_INPUT", `${sku} is not a key product`);
  const wasSoldOut = (product.available ?? 0) === 0;

  const keys = [...new Set(rawKeys.map((k) => k.trim()).filter((k) => k.length > 0 && k.length <= 2000))];
  let added = 0;
  for (const key of keys) {
    const rows = await db.query(
      `insert into product_keys(product_id, secret_enc, secret_hash) values ($1, $2, $3)
       on conflict (secret_hash) do nothing returning id`,
      // Keyed hash scoped to the product: equal keys for different products are allowed.
      [product.id, encryptSecret(key, encryptionKey), hmacHex(encryptionKey, `${product.id}:${key}`)],
    );
    added += rows.length;
  }

  let notified = 0;
  if (added > 0) {
    // Bundles containing this item may be back in stock too.
    const affected = await db.query<{ id: string }>(
      "select $1::uuid as id union select bundle_id from bundle_items where item_id = $1",
      [product.id],
    );
    for (const { id } of affected) {
      const [{ notify_restock }] = await db.query<{ notify_restock: number }>("select notify_restock($1)", [id]);
      notified += notify_restock;
    }
    if (wasSoldOut && product.active) {
      await db.query("select enqueue_job('channel_post', $1::jsonb, $2)", [
        JSON.stringify({ type: "restock", product_id: product.id }),
        `restockpost:${product.id}:${new Date().toISOString().slice(0, 13)}`,
      ]);
    }
  }
  return { added, skipped: rawKeys.length - added, notified };
}

// ── Catalog management ──

export type ProductInput = Omit<Product, "id" | "active" | "sort" | "supplier" | "supplier_product_id" | "preorder" | "delivery_note_en" | "delivery_note_es"> & {
  delivery_note_en?: string | null;
  delivery_note_es?: string | null;
  active?: boolean;
  sort?: number;
  /** Ordinary products omit these; only kind "supplied" sets them. */
  supplier?: Product["supplier"];
  supplier_product_id?: number | null;
  preorder?: boolean;
  free_sample?: boolean;
  watermark?: boolean;
  items?: { sku: string; qty: number }[]; // bundles only
};

export async function upsertProduct(db: Db, p: ProductInput): Promise<Product> {
  if (p.kind === "bundle" && !p.items?.length) throw new DomainError("INVALID_INPUT", "bundle needs items");
  const supplier = p.supplier ?? null;
  const supplierProductId = p.supplier_product_id ?? null;
  const preorder = p.preorder ?? false;
  if ((p.kind === "supplied") !== (supplier !== null)) throw new DomainError("INVALID_INPUT", "supplied products need a supplier, and only they may have one");
  if (preorder && p.kind === "bundle") throw new DomainError("INVALID_INPUT", "a bundle cannot be a pre-order");
  const [row] = await db.query<Product>(
    `insert into products(sku, kind, title_en, title_es, description_en, description_es, price_cents,
                          course_chat_id, image_url, active, sort, free_sample, watermark,
                          supplier, supplier_product_id, preorder, delivery_note_en, delivery_note_es)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     on conflict (sku) do update set kind = excluded.kind, title_en = excluded.title_en, title_es = excluded.title_es,
       description_en = excluded.description_en, description_es = excluded.description_es,
       price_cents = excluded.price_cents, course_chat_id = excluded.course_chat_id,
       image_url = excluded.image_url, active = excluded.active, sort = excluded.sort,
       free_sample = excluded.free_sample, watermark = excluded.watermark,
       supplier = excluded.supplier, supplier_product_id = excluded.supplier_product_id,
       preorder = excluded.preorder, delivery_note_en = excluded.delivery_note_en,
       delivery_note_es = excluded.delivery_note_es
     returning *`,
    [p.sku, p.kind, p.title_en, p.title_es, p.description_en, p.description_es, p.price_cents,
     p.course_chat_id, p.image_url, p.active ?? true, p.sort ?? 0, p.free_sample ?? false, p.watermark ?? false,
     supplier, supplierProductId, preorder, p.delivery_note_en ?? null, p.delivery_note_es ?? null],
  );
  if (p.kind === "bundle") {
    await db.query("delete from bundle_items where bundle_id = $1", [row.id]);
    for (const item of p.items!) {
      const target = await getProductBySku(db, item.sku);
      if (!target || target.kind === "bundle") throw new DomainError("INVALID_INPUT", `bundle item ${item.sku} must be an existing key or course`);
      await db.query("insert into bundle_items(bundle_id, item_id, qty) values ($1, $2, $3)", [row.id, target.id, item.qty]);
    }
  }
  return row;
}

/** Hide or show a product in the storefront without deleting it (orders and keys stay intact). */
export async function setProductActive(db: Db, sku: string, active: boolean): Promise<void> {
  const rows = await db.query<{ id: string }>("update products set active = $2 where sku = $1 returning id", [sku, active]);
  if (rows.length === 0) throw new DomainError("NOT_FOUND", `unknown sku ${sku}`);
}

/** Flash sale: temporary price, announced in the free channel and to recent viewers. */
export async function startFlashSale(db: Db, sku: string, priceCents: number, hours: number): Promise<{ product: Product; nudged: number }> {
  if (!Number.isSafeInteger(priceCents) || priceCents <= 0 || !(hours > 0 && hours <= 168)) {
    throw new DomainError("INVALID_INPUT", "price must be > 0 and hours 1–168");
  }
  const [product] = await db.query<Product>(
    `update products set sale_price_cents = $2, sale_ends_at = now() + make_interval(hours => $3)
      where sku = $1 and active and price_cents > $2 returning *`,
    [sku, priceCents, hours],
  );
  if (!product) throw new DomainError("INVALID_INPUT", "unknown/inactive sku, or sale price not below the regular price");
  await db.query("select enqueue_job('channel_post', $1::jsonb, $2)", [
    JSON.stringify({ type: "flash", product_id: product.id }), `flashpost:${product.id}:${Date.now()}`,
  ]);
  const [{ enqueue_flash_nudges: nudged }] = await db.query<{ enqueue_flash_nudges: number }>(
    "select enqueue_flash_nudges($1)", [product.id],
  );
  return { product, nudged };
}

/** Early-access drop: VIP channel now, free channel when it goes public. */
export async function scheduleDrop(db: Db, sku: string, hours: number): Promise<Product> {
  if (!(hours >= 0 && hours <= 720)) throw new DomainError("INVALID_INPUT", "hours must be 0–720");
  const [product] = await db.query<Product & { public_at: Date }>(
    `update products set public_at = now() + make_interval(hours => $2) where sku = $1 and active returning *`,
    [sku, hours],
  );
  if (!product) throw new DomainError("NOT_FOUND", "unknown or inactive sku");
  if (hours > 0) {
    await db.query("select enqueue_job('channel_post', $1::jsonb, $2)", [
      JSON.stringify({ type: "vip_drop", product_id: product.id }), `vipdrop:${product.id}:${Date.now()}`,
    ]);
  }
  await db.query("select enqueue_job('channel_post', $1::jsonb, $2, $3)", [
    JSON.stringify({ type: "new_drop", product_id: product.id }), `drop:${product.id}:${Date.now()}`, product.public_at,
  ]);
  return product;
}

export async function publishNow(db: Db, sku: string): Promise<boolean> {
  const product = await getProductBySku(db, sku);
  if (!product || !product.active) return false;
  await db.query("select enqueue_job('channel_post', $1::jsonb, $2)", [
    JSON.stringify({ type: "new_drop", product_id: product.id }), `publish:${product.id}:${Date.now()}`,
  ]);
  return true;
}

/** Attaches an uploaded asset to a file product (admin sends the master to the bot). */
export async function setProductAsset(
  db: Db,
  sku: string,
  fileId: string,
  fileName: string,
  isPdf: boolean,
  watermark: boolean,
): Promise<boolean> {
  const rows = await db.query(
    `update products set asset_file_id = $2, asset_name = $3, is_pdf = $4, watermark = $5
      where sku = $1 and kind = 'file' returning id`,
    [sku, fileId, fileName.slice(0, 200), isPdf, isPdf && watermark],
  );
  return rows.length > 0;
}
