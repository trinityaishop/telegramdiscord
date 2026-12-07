"use server";

import { after } from "next/server";
import { redirect } from "next/navigation";
import { DomainError } from "../db/client";
import { watchProduct } from "../domain/catalog";
import { purchase, requestRedelivery, revealKey } from "../domain/orders";
import { buyVip, setAutoRenew } from "../domain/vip";
import { createLogger } from "../lib/log";
import { safeNextPath } from "../lib/security";
import { createTopup } from "../payments/topups";
import { container, drainQueue, resolveMethod } from "../server/container";
import { endSession, requireUser } from "../server/session";

// Server actions = the web's only write path. Each one: authenticate →
// call exactly one domain function → kick the queue → redirect with a flash.
// Next.js verifies the Origin header on actions (CSRF protection).

const back = (path: string, params: Record<string, string>) =>
  redirect(`${path}${path.includes("?") ? "&" : "?"}${new URLSearchParams(params)}`);

function code(err: unknown): string {
  if (err instanceof DomainError) return err.code;
  throw err; // unexpected → Next error boundary + logged
}

export async function buyProductAction(form: FormData) {
  const user = await requireUser();
  const productId = String(form.get("productId") ?? "");
  const returnTo = safeNextPath(String(form.get("returnTo") ?? "/"));
  const log = createLogger({ action: "buy", userId: user.id, productId });
  let err: string | null = null;
  try {
    const order = await purchase(container().db, user.id, productId, String(form.get("idem") ?? ""), String(form.get("coupon") ?? ""));
    log.info("order.created", { orderId: order.id, cents: order.price_cents });
    after(() => drainQueue(log));
  } catch (e) {
    err = code(e);
    log.info("order.rejected", { code: err });
  }
  return err ? back(returnTo, { err }) : back("/orders", { ok: "purchased" });
}

export async function startTopupAction(form: FormData) {
  const user = await requireUser();
  const c = container();
  const usd = Number(String(form.get("amount") ?? "").replace(",", "."));
  const cents = Number.isFinite(usd) ? Math.round(usd * 100) : NaN;
  const log = createLogger({ action: "topup", userId: user.id });
  let url: string;
  try {
    const { provider, currency } = resolveMethod(String(form.get("method") ?? ""));
    url = (await createTopup(c.db, provider, c.topupCfg, log, user.id, cents, currency)).invoiceUrl;
  } catch (e) {
    return back("/wallet", { err: code(e) });
  }
  redirect(url);
}

export async function buyVipAction(form: FormData) {
  const user = await requireUser();
  const log = createLogger({ action: "vip", userId: user.id });
  try {
    await buyVip(container().db, user.id, String(form.get("planId") ?? ""), String(form.get("idem") ?? ""));
    after(() => drainQueue(log));
  } catch (e) {
    return back("/vip", { err: code(e) });
  }
  back("/vip", { ok: "vip" });
}

export async function setAutoRenewAction(form: FormData) {
  const user = await requireUser();
  await setAutoRenew(container().db, user.id, form.get("on") === "1");
  redirect("/vip");
}

export async function revealKeyAction(orderId: string): Promise<string | null> {
  const user = await requireUser();
  const c = container();
  const log = createLogger({ action: "reveal", userId: user.id, orderId });
  try {
    const key = await revealKey(c.db, user.id, orderId, c.cfg.KEYS_ENCRYPTION_KEY);
    log.info("key.revealed", { found: key !== null });
    return key;
  } catch (err) {
    // Corrupt ciphertext or wrong KEYS_ENCRYPTION_KEY: alert via logs, don't crash the page.
    log.error("key.decrypt_failed", { err });
    return null;
  }
}

export async function resendOrderAction(form: FormData) {
  const user = await requireUser();
  const ok = await requestRedelivery(container().db, user.id, String(form.get("orderId") ?? ""));
  if (ok) after(() => drainQueue());
  back("/orders", ok ? { ok: "resent" } : { err: "GENERIC" });
}

export async function watchProductAction(form: FormData) {
  const user = await requireUser();
  const productId = String(form.get("productId") ?? "");
  if (/^[0-9a-f-]{36}$/i.test(productId)) await watchProduct(container().db, user.id, productId);
  redirect(safeNextPath(String(form.get("returnTo") ?? "/")));
}

export async function logoutAction() {
  await endSession();
  redirect("/signin");
}
