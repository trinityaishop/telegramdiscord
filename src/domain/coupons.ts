import type { Db } from "../db/client";
import { DomainError, type DomainCode } from "../db/client";

export interface CouponQuote {
  code: string;
  percent: number;
  discount_cents: number;
  final_cents: number;
}

/** Read-only preview for the storefront. The authoritative redemption happens
 *  inside purchase_product, so what the buyer sees always matches the charge. */
export async function quoteCoupon(db: Db, code: string, userId: number, priceCents: number): Promise<CouponQuote> {
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(code)) throw new DomainError("COUPON_INVALID", "bad code");
  try {
    const [q] = await db.query<CouponQuote>("select * from coupon_quote($1, $2, $3)", [code, userId, priceCents]);
    return q;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const m = msg.match(/COUPON_[A-Z_]+/);
    if (m) throw new DomainError(m[0] as DomainCode, m[0]);
    throw err;
  }
}

export interface CouponInput {
  code: string;
  percent: number;
  maxUses?: number;
  perUser?: boolean;
  minCents?: number;
  expiresInDays?: number;
}

export async function upsertCoupon(db: Db, c: CouponInput): Promise<void> {
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(c.code)) throw new DomainError("INVALID_INPUT", "code 3–32 chars A–Z0–9_-");
  if (!Number.isInteger(c.percent) || c.percent < 1 || c.percent > 90) throw new DomainError("INVALID_INPUT", "percent 1–90");
  await db.query(
    `insert into coupons(code, percent, max_uses, per_user, min_cents, expires_at)
     values (upper($1), $2, $3, $4, $5, case when $6::int is null then null else now() + make_interval(days => $6) end)
     on conflict (code) do update set percent = excluded.percent, max_uses = excluded.max_uses,
       per_user = excluded.per_user, min_cents = excluded.min_cents, expires_at = excluded.expires_at, active = true`,
    [c.code, c.percent, c.maxUses ?? 0, c.perUser ?? true, c.minCents ?? 0, c.expiresInDays ?? null],
  );
}

export async function couponReport(db: Db): Promise<{ code: string; percent: number; uses: number; max_uses: number; active: boolean }[]> {
  return db.query("select code, percent, uses, max_uses, active from coupons order by created_at desc limit 50");
}
