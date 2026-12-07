import { z } from "zod";
import type { Db } from "../db/client";
import { DomainError } from "../db/client";
import { addKeys, listProducts, upsertProduct, type ProductInput } from "../domain/catalog";
import { formatUsd, usdToCents } from "../lib/money";
import { escapeHtml } from "../lib/security";

// Admin command parsing and execution, kept free of grammY so it is unit-testable.

export function parseAddKeys(text: string): { sku: string; keys: string[] } | null {
  const [first, ...rest] = text.split(/\r?\n/);
  const m = /^\/addkeys(?:@\w+)?\s+([\w-]{1,64})\s*$/.exec(first.trim());
  return m ? { sku: m[1], keys: rest } : null;
}

export function parseCredit(text: string): { userId: number; cents: number; paymentId: string | null } | null {
  const m = /^\/credit(?:@\w+)?\s+(\d{1,15})\s+(\d+(?:\.\d{1,2})?)(?:\s+([0-9a-f-]{36}))?\s*$/i.exec(text.trim());
  if (!m) return null;
  const cents = usdToCents(m[2]);
  return cents > 0 ? { userId: Number(m[1]), cents, paymentId: m[3] ?? null } : null;
}

const productSchema = z.object({
  sku: z.string().regex(/^[\w-]{1,64}$/),
  kind: z.enum(["key", "course", "bundle", "file"]),
  title_en: z.string().min(1).max(120),
  title_es: z.string().min(1).max(120),
  description_en: z.string().max(2000).default(""),
  description_es: z.string().max(2000).default(""),
  price_usd: z.number().positive().max(100_000),
  course_chat_id: z.number().int().nullable().default(null),
  image_url: z.string().url().nullable().default(null),
  active: z.boolean().default(true),
  sort: z.number().int().default(0),
  free_sample: z.boolean().default(false),
  watermark: z.boolean().default(false),
  items: z.array(z.object({ sku: z.string().regex(/^[\w-]{1,64}$/), qty: z.number().int().min(1).max(20).default(1) })).max(20).optional(),
})
  .refine((p) => p.kind !== "course" || p.course_chat_id !== null, { message: "course products need course_chat_id" })
  .refine((p) => p.kind !== "bundle" || (p.items?.length ?? 0) > 0, { message: "bundle products need items: [{\"sku\":\"…\",\"qty\":1}]" });

export function parseProduct(text: string): { ok: true; product: ProductInput } | { ok: false; error: string } {
  const json = text.replace(/^\/product(?:@\w+)?\s*/, "");
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, error: "Invalid JSON" };
  }
  const r = productSchema.safeParse(raw);
  if (!r.success) return { ok: false, error: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  const { price_usd, ...rest } = r.data;
  return { ok: true, product: { ...rest, price_cents: usdToCents(price_usd) } };
}

export async function stockReport(db: Db): Promise<string> {
  const products = await listProducts(db, { includeInactive: true });
  if (products.length === 0) return "No products yet. Add one with /product {json}";
  return products
    .map((p) => `${p.active ? "🟢" : "⚪️"} <b>${escapeHtml(p.sku)}</b> ${formatUsd(p.price_cents)} — ${p.available === null ? "course" : `${p.available} keys`}`)
    .join("\n");
}

export async function statsReport(db: Db): Promise<string> {
  const [s] = await db.query<{
    users: number; orders_24h: number; sales_24h: number; topups_24h: number; vip_active: number; review: number; dead_jobs: number;
  }>(`select
      (select count(*)::int from users) as users,
      (select count(*)::int from orders where created_at > now() - interval '24 hours') as orders_24h,
      (select coalesce(sum(price_cents),0)::int from orders where created_at > now() - interval '24 hours') as sales_24h,
      (select coalesce(sum(price_cents),0)::int from payments where credited_at > now() - interval '24 hours') as topups_24h,
      (select count(*)::int from vip_memberships where removed_at is null and expires_at > now()) as vip_active,
      (select count(*)::int from payments where status = 'review') as review,
      (select count(*)::int from jobs where status = 'dead') as dead_jobs`);
  return [
    "📊 <b>Last 24h</b>",
    `Orders: ${s.orders_24h} · Sales: ${formatUsd(s.sales_24h)}`,
    `Top-ups: ${formatUsd(s.topups_24h)}`,
    `Users: ${s.users} · Active VIP: ${s.vip_active}`,
    s.review || s.dead_jobs ? `⚠️ Payments in review: ${s.review} · Dead jobs: ${s.dead_jobs}` : "✅ No payments in review, no dead jobs",
  ].join("\n");
}

export async function runAddKeys(db: Db, encryptionKey: string, sku: string, keys: string[]): Promise<string> {
  return adminTry(async () => {
    const r = await addKeys(db, sku, keys, encryptionKey);
    return `✅ ${escapeHtml(sku)}: added ${r.added}, skipped ${r.skipped} (blank/duplicate)${r.notified ? ` · 🔔 notified ${r.notified} waiting buyers` : ""}`;
  });
}

export async function runCredit(db: Db, c: { userId: number; cents: number; paymentId: string | null }): Promise<string> {
  const [{ admin_credit }] = await db.query<{ admin_credit: number }>("select admin_credit($1, $2, $3)", [c.userId, c.cents, c.paymentId]);
  await db.query("select enqueue_job('admin_credit_notice', $1::jsonb)", [JSON.stringify({ user_id: c.userId, cents: c.cents })]);
  return `✅ Credited ${formatUsd(c.cents)} to ${c.userId}. New balance ${formatUsd(admin_credit)}.`;
}

export async function runProduct(db: Db, text: string): Promise<string> {
  const parsed = parseProduct(text);
  if (!parsed.ok) return `❌ ${escapeHtml(parsed.error)}`;
  return adminTry(async () => {
    const p = await upsertProduct(db, parsed.product);
    return `✅ Saved <b>${escapeHtml(p.sku)}</b> (${p.kind}) at ${formatUsd(p.price_cents)}. ${p.kind === "key" ? `Load keys with /addkeys ${escapeHtml(p.sku)}` : ""}\nPost it: /publish ${escapeHtml(p.sku)} · VIP first: /drop ${escapeHtml(p.sku)}`;
  });
}

/** Turns expected domain errors into a readable reply; unexpected errors still throw (and get logged). */
export async function adminTry(fn: () => Promise<string>): Promise<string> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DomainError) return `❌ ${escapeHtml(err.message)}`;
    throw err;
  }
}

export function parseFlash(text: string): { sku: string; cents: number; hours: number } | null {
  const m = /^\/flash(?:@\w+)?\s+([\w-]{1,64})\s+(\d+(?:\.\d{1,2})?)\s+(\d{1,3})\s*$/.exec(text.trim());
  return m ? { sku: m[1], cents: usdToCents(m[2]), hours: Number(m[3]) } : null;
}

/** /promo add CODE "Name with spaces" PERCENT */
export function parsePromo(text: string): { code: string; name: string; percent: string } | null {
  const m = /^\/promo(?:@\w+)?\s+add\s+(\S+)\s+"([^"]{1,80})"\s+(\d+(?:\.\d+)?)\s*$/.exec(text.trim());
  return m ? { code: m[1], name: m[2], percent: m[3] } : null;
}

export function parseCoupon(text: string): { code: string; percent: number; maxUses?: number; minCents?: number; expiresInDays?: number } | null {
  const m = /^\/coupon(?:@\w+)?\s+([A-Za-z0-9_-]{3,32})\s+(\d{1,2})(?:\s+(\d{1,6}))?(?:\s+(\d+(?:\.\d{1,2})?))?(?:\s+(\d{1,4}))?\s*$/.exec(text.trim());
  if (!m) return null;
  const percent = Number(m[2]);
  if (percent < 1 || percent > 90) return null;
  return {
    code: m[1], percent,
    maxUses: m[3] ? Number(m[3]) : undefined,
    minCents: m[4] ? Math.round(Number(m[4]) * 100) : undefined,
    expiresInDays: m[5] ? Number(m[5]) : undefined,
  };
}

/** /setfile SKU [nowm]  — "nowm" disables the per-buyer watermark. */
export function parseSetFile(caption: string): { sku: string; watermark: boolean } | null {
  const m = /^\/setfile(?:@\w+)?\s+([\w-]{1,64})(\s+nowm)?\s*$/.exec(caption.trim());
  return m ? { sku: m[1], watermark: !m[2] } : null;
}

export function parseDays(arg: string, fallback: number): number {
  const n = Number(arg.trim());
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : fallback;
}

export async function setBanned(db: Db, userId: number, banned: boolean): Promise<boolean> {
  const rows = await db.query("update users set banned = $2 where id = $1 returning id", [userId, banned]);
  return rows.length > 0;
}

export const ADMIN_HELP = [
  "🛠 <b>Admin</b>",
  "/stats — last 24h · /funnel [days] — conversion by source",
  "/stock — products and key counts",
  "/eklas [page] [search] — in-stock Eklas products and supplier costs",
  '/product {"sku":"win11","kind":"key","title_en":"…","title_es":"…","price_usd":19.9}',
  'Bundle: /product {"sku":"pack","kind":"bundle",…,"price_usd":45,"items":[{"sku":"win11","qty":1},{"sku":"office","qty":1}]}',
  "/addkeys SKU + one key per line (or send a .txt with caption /addkeys SKU)",
  "/publish SKU — post to the free channel now",
  "/drop SKU [hours] — VIP-only early access, then public post",
  "/flash SKU PRICE_USD HOURS — flash sale + channel post + nudge viewers",
  "/coupon CODE PCT [maxUses] [minUSD] [days] · /coupons",
  "/setfile SKU — reply/caption on a document to attach a file-product asset (add nowm to skip watermark)",
  '/promo add CODE "Name" PERCENT · /promos [days]',
  "/settings · /settings KEY VALUE",
  "/credit USER_ID AMOUNT_USD [PAYMENT_ID] — manual credit",
  "/ban USER_ID · /unban USER_ID",
].join("\n");
