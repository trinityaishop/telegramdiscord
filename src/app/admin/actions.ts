"use server";

import { redirect } from "next/navigation";
import { DomainError } from "../../db/client";
import { addKeys, setProductActive, upsertProduct } from "../../domain/catalog";
import { cancelPost, schedulePost } from "../../domain/channel-posts";
import { refundDeliveredOrder } from "../../domain/refunds";
import { registerCommands } from "../../discord/commands";
import { setupGuild } from "../../discord/setup";
import { cancelGiveaway, createGiveaway } from "../../domain/giveaways";
import { resolveRequest } from "../../domain/requests";
import { parseUsdToCents } from "../../domain/product-form";
import { createCampaign } from "../../domain/channel-growth";
import { parseCalendar, scheduleCalendar } from "../../domain/calendar";
import { checkOrderNow, refundOrder, releaseOrder, releasePreorders } from "../../domain/supplier";
import { parseKeyLines, parseProductForm } from "../../domain/product-form";
import { createLogger } from "../../lib/log";
import { checkEklasAccount, EklasOrderError } from "../../suppliers/eklas-buyer";
import { container } from "../../server/container";
import { requireAdmin } from "../../server/session";

// Admin writes. Same rule as the storefront actions: authenticate → validate →
// call one domain function → redirect with a flash. Only requireAdmin() gates
// these, so a non-admin POST cannot reach the domain layer.

// Explicit `never` so TypeScript knows control stops here in the catch blocks.
function back(params: Record<string, string>): never {
  return redirect(`/admin?${new URLSearchParams(params)}`);
}

function fields(form: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (typeof v === "string") out[k] = v;
  return out;
}

function failureCode(err: unknown): string {
  if (err instanceof DomainError) return err.code;
  throw err; // unexpected → Next error boundary, logged there
}

export async function saveProductAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.saveProduct", userId: admin.id });
  try {
    const input = parseProductForm(fields(form));
    const product = await upsertProduct(container().db, input);
    log.info("product.saved", { sku: product.sku, kind: product.kind, cents: product.price_cents });
  } catch (e) {
    back({ err: failureCode(e) });
  }
  back({ ok: "saved" });
}

export async function addKeysAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.addKeys", userId: admin.id });
  const sku = String(form.get("sku") ?? "").trim();
  let result: { added: number; skipped: number };
  try {
    const keys = parseKeyLines(String(form.get("keys") ?? ""));
    result = await addKeys(container().db, sku, keys, container().cfg.KEYS_ENCRYPTION_KEY);
  } catch (e) {
    back({ err: failureCode(e) });
  }
  log.info("keys.loaded", { sku, added: result.added, skipped: result.skipped });
  back({ ok: "keys", added: String(result.added), skipped: String(result.skipped) });
}

export async function toggleProductAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.toggleProduct", userId: admin.id });
  const sku = String(form.get("sku") ?? "").trim();
  const active = form.get("active") === "true";
  try {
    await setProductActive(container().db, sku, active);
  } catch (e) {
    back({ err: failureCode(e) });
  }
  log.info("product.toggled", { sku, active });
  back({ ok: active ? "shown" : "hidden" });
}

export async function releasePreordersAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.releasePreorders", userId: admin.id });
  const sku = String(form.get("sku") ?? "").trim();
  let released: number;
  try {
    released = await releasePreorders(container().db, sku);
  } catch (e) {
    back({ err: failureCode(e) });
  }
  log.info("preorders.released", { sku, released });
  back({ ok: "released", released: String(released) });
}

/**
 * Admin-only live check of the Eklas key from the Worker. The result is pass or fail
 * only: the key and the upstream error body are never shown or stored in the URL.
 */
export async function testEklasAction() {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.testEklas", userId: admin.id });
  const key = container().cfg.EKLAS_API_KEY;
  if (!key) {
    log.warn("eklas.check_failed", { reason: "not_configured" });
    back({ eklas: "fail" });
  }
  try {
    await checkEklasAccount(key);
  } catch (e) {
    log.warn("eklas.check_failed", { reason: e instanceof EklasOrderError ? e.code : "unknown" });
    back({ eklas: "fail" });
  }
  log.info("eklas.check_passed", {});
  back({ eklas: "pass" });
}

/** One pending order, handled by an admin: release a pre-order, re-check upstream, or refund. */
export async function pendingOrderAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.pendingOrder", userId: admin.id });
  const orderId = String(form.get("order_id") ?? "").trim();
  const op = String(form.get("op") ?? "");
  try {
    if (op === "release") await releaseOrder(container().db, orderId);
    else if (op === "check") await checkOrderNow(container().db, orderId);
    else if (op === "refund") {
      const refunded = await refundOrder(container().db, orderId);
      log.info("order.refunded", { orderId, refunded });
    } else back({ err: "INVALID_INPUT" });
  } catch (e) {
    back({ err: failureCode(e) });
  }
  log.info("order.handled", { orderId, op });
  back({ ok: "order" });
}

/** Schedules a channel post. The send time comes from the admin's Bogotá wall-clock input (UTC−5, no DST). */
export async function scheduleChannelPostAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.scheduleChannelPost", userId: admin.id });
  const when = String(form.get("send_at") ?? "").trim();
  const sendAt = new Date(`${when}:00-05:00`);
  try {
    const id = await schedulePost(container().db, {
      channel: String(form.get("channel") ?? ""),
      bodyHtml: String(form.get("body") ?? ""),
      imageUrl: String(form.get("image_url") ?? "").trim() || null,
      sendAt,
    });
    log.info("channel_post.scheduled", { postId: id, sendAt: sendAt.toISOString() });
  } catch (e) {
    back({ err: failureCode(e) });
  }
  back({ ok: "scheduled" });
}

export async function cancelChannelPostAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.cancelChannelPost", userId: admin.id });
  const postId = String(form.get("post_id") ?? "").trim();
  try {
    const cancelled = await cancelPost(container().db, postId);
    log.info("channel_post.cancel", { postId, cancelled });
  } catch (e) {
    back({ err: failureCode(e) });
  }
  back({ ok: "cancelled" });
}

/** Refunds a delivered order to the buyer's balance. Runs only when the admin ticked the confirm box. */
export async function refundDeliveredAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.refundDelivered", userId: admin.id });
  const orderId = String(form.get("order_id") ?? "").trim();
  const reason = String(form.get("reason") ?? "");
  const confirmed = form.get("confirm") === "yes";
  let refunded: boolean;
  try {
    refunded = await refundDeliveredOrder(container().db, orderId, { reason, confirmed });
  } catch (e) {
    back({ err: failureCode(e) });
  }
  log.info("order.refunded_delivered", { orderId, refunded, reason: reason.trim().slice(0, 200) });
  back({ ok: refunded ? "refunded" : "already_refunded" });
}

/** Creates a named, unlimited invite link for the free channel. Joins through it are attributed to this campaign. */
export async function createCampaignAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.createCampaign", userId: admin.id });
  const c = container();
  try {
    const campaign = await createCampaign(c.db, c.tg, c.cfg.FREE_CHANNEL_ID, String(form.get("name") ?? ""));
    log.info("campaign.created", { campaignId: campaign.id, name: campaign.name });
  } catch (e) {
    back({ err: failureCode(e) });
  }
  back({ ok: "campaign" });
}

/** Schedules every valid line of the calendar; invalid lines are reported, never silently dropped. */
export async function scheduleCalendarAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.scheduleCalendar", userId: admin.id });
  let scheduled: number;
  let skipped: { line: number; message: string }[];
  try {
    const parsed = parseCalendar(String(form.get("calendar") ?? ""), new Date());
    scheduled = await scheduleCalendar(container().db, parsed.entries);
    skipped = parsed.errors;
  } catch (e) {
    back({ err: failureCode(e) });
  }
  log.info("calendar.scheduled", { scheduled, skipped: skipped.length });
  const detail = skipped.slice(0, 3).map((x) => `line ${x.line}: ${x.message}`).join("; ").slice(0, 400);
  back({ ok: "calendar", n: String(scheduled), bad: String(skipped.length), detail });
}

/** Starts a buyer giveaway. "Repeat" makes it run again every time it ends, with no further work. */
export async function createGiveawayAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.createGiveaway", userId: admin.id });
  try {
    const id = await createGiveaway(container().db, {
      title: String(form.get("title") ?? ""),
      prize_cents: parseUsdToCents(String(form.get("prize_usd") ?? "")),
      winners: Number(form.get("winners") ?? 1),
      days: Number(form.get("days") ?? 7),
      repeat: form.get("repeat") === "on",
    });
    log.info("giveaway.created", { giveawayId: id });
  } catch (e) {
    back({ err: failureCode(e) });
  }
  back({ ok: "giveaway" });
}

export async function cancelGiveawayAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.cancelGiveaway", userId: admin.id });
  const id = Number(form.get("giveaway_id"));
  try {
    if (!Number.isSafeInteger(id) || id < 1) back({ err: "INVALID_INPUT" });
    log.info("giveaway.cancel", { giveawayId: id, cancelled: await cancelGiveaway(container().db, id) });
  } catch (e) {
    back({ err: failureCode(e) });
  }
  back({ ok: "giveaway_cancelled" });
}

/** Marks a product request as added (voters get told) or declined. */
export async function resolveRequestAction(form: FormData) {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.resolveRequest", userId: admin.id });
  const id = Number(form.get("request_id"));
  const op = String(form.get("op") ?? "");
  try {
    if (!Number.isSafeInteger(id) || id < 1 || (op !== "added" && op !== "declined")) back({ err: "INVALID_INPUT" });
    log.info("request.resolved", { requestId: id, op, changed: await resolveRequest(container().db, id, op as "added" | "declined") });
  } catch (e) {
    back({ err: failureCode(e) });
  }
  back({ ok: "request" });
}

/**
 * One-click Discord setup: registers the slash commands and builds the roles/channels/rules.
 * Safe to press again (existing items are skipped). The role and channel ids it returns are shown
 * on the page so they can be pasted into Cloudflare, which needs them for Buyer roles and announcements.
 */
export async function setupDiscordAction() {
  const admin = await requireAdmin();
  const log = createLogger({ action: "admin.setupDiscord", userId: admin.id });
  const { DISCORD_BOT_TOKEN: token, DISCORD_APP_ID: appId, DISCORD_GUILD_ID: guildId } = container().cfg;
  if (!token || !appId || !guildId) back({ err: "DISCORD_NOT_CONFIGURED" });
  let params: Record<string, string>;
  try {
    await registerCommands(appId!, token!);
    const r = await setupGuild({ token: token!, guildId: guildId!, appId: appId! });
    log.info("discord.setup_done", { created: r.created.length, existing: r.existing.length });
    params = {
      ok: "discord", made: String(r.created.length), had: String(r.existing.length),
      vip: r.env.DISCORD_VIP_ROLE_ID, buyer: r.env.DISCORD_BUYER_ROLE_ID, top: r.env.DISCORD_TOP_BUYER_ROLE_ID, announce: r.env.DISCORD_ANNOUNCE_CHANNEL_ID,
    };
  } catch (e) {
    log.error("discord.setup_failed", { err: String(e) });
    params = { err: "DISCORD_SETUP_FAILED", detail: String(e).replace(/Bot\s+\S+/g, "").slice(0, 160) };
  }
  back(params);
}
