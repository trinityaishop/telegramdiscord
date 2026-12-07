import type { Db } from "../db/client";
import { domain, DomainError } from "../db/client";
import type { Logger } from "../lib/log";
import type { VipMembership, VipPlan } from "./types";

export async function listPlans(db: Db): Promise<VipPlan[]> {
  return db.query<VipPlan>("select * from vip_plans where active order by sort, days");
}

export async function getMembership(db: Db, userId: number): Promise<VipMembership | null> {
  const [row] = await db.query<VipMembership>("select * from vip_memberships where user_id = $1", [userId]);
  return row ?? null;
}

export function isVipActive(m: VipMembership | null, now = new Date()): boolean {
  return !!m && m.removed_at === null && m.expires_at.getTime() > now.getTime();
}

export async function buyVip(db: Db, userId: number, planId: string, idempotencyKey: string): Promise<VipMembership> {
  if (!/^[\w:-]{8,100}$/.test(idempotencyKey)) throw new DomainError("INVALID_INPUT", "bad idempotency key");
  const [m] = await domain(db.query<VipMembership>("select * from buy_vip($1, $2, $3)", [userId, planId, idempotencyKey]));
  return m;
}

export async function setAutoRenew(db: Db, userId: number, on: boolean): Promise<void> {
  await db.query("update vip_memberships set auto_renew = $2, updated_at = now() where user_id = $1", [userId, on]);
}

/**
 * Runs on the cron tick. Order matters:
 *  1. remind members expiring within 3 days (once per term),
 *  2. auto-renew expired members from their balance,
 *  3. remove whoever could not renew (kick job enqueued atomically).
 */
export async function processVipExpiries(db: Db, log: Logger): Promise<{ reminded: number; renewed: number; removed: number }> {
  const [{ remind_expiring_vips: reminded }] = await db.query<{ remind_expiring_vips: number }>(
    "select remind_expiring_vips(interval '3 days')",
  );

  const expired = await db.query<VipMembership>(
    `select * from vip_memberships where removed_at is null and expires_at <= now() order by expires_at limit 500`,
  );
  let renewed = 0;
  let removed = 0;
  for (const m of expired) {
    if (m.auto_renew) {
      try {
        // Key derived from the term being renewed: retries of this tick can never double-charge.
        await buyVip(db, m.user_id, m.plan_id, `renew:${m.user_id}:${Math.floor(m.expires_at.getTime() / 1000)}`);
        renewed++;
        continue;
      } catch (err) {
        if (!(err instanceof DomainError)) throw err;
        log.info("vip.renew_failed", { userId: m.user_id, code: err.code });
      }
    }
    const [{ expire_vip }] = await db.query<{ expire_vip: boolean }>("select expire_vip($1)", [m.user_id]);
    if (expire_vip) removed++;
  }
  log.info("vip.expiry_tick", { reminded, renewed, removed });
  return { reminded, renewed, removed };
}
