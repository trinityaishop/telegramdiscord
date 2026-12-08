import type { Db } from "../db/client";
import { DomainError } from "../db/client";
import { issueLoginToken, loginUrl } from "../domain/auth";
import { shopProducts } from "../domain/catalog";
import { htmlToMarkdown } from "./format";
import { communityCopy } from "../domain/community-copy";
import { currentGiveaway, enterGiveaway } from "../domain/giveaways";
import { submitRequest, topRequests, voteRequest } from "../domain/requests";
import { quoteCoupon } from "../domain/coupons";
import { listOrders, purchase } from "../domain/orders";
import { recordRating } from "../domain/reviews";
import { claimFreeSample, getFreeSample, hasClaimed } from "../domain/samples";
import { buyVip, getMembership, isVipActive, listPlans } from "../domain/vip";
import { titleOf, type User } from "../domain/types";
import { getBalanceCents } from "../domain/users";
import { errorText, t } from "../i18n";
import type { Logger } from "../lib/log";
import { formatUsd } from "../lib/money";
import { randomUUID } from "node:crypto";
import type { DiscordConfig } from "../server/container";
import { upsertDiscordUser } from "./users";
import { EPHEMERAL, InteractionResponseType } from "./verify";

// Pure interaction router: takes a verified interaction, returns the JSON
// response body Discord expects. No HTTP or signature concerns here (those are
// in the route), so this is fully unit-testable. Discord gives ~3s to respond;
// anything slower (LLM, external calls) must be deferred — we keep every path
// a couple of DB calls at most. Delivery of secrets is ephemeral (only the
// buyer sees it); a DM copy is enqueued as a job.

const ephemeral = (content: string, components?: unknown[]) => ({
  type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
  data: { content, flags: EPHEMERAL, components },
});

interface InteractionUser { id: string; username?: string; global_name?: string; locale?: string }

export interface Interaction {
  type: number;
  data?: { name?: string; custom_id?: string; options?: { name: string; value: string }[] };
  member?: { user: InteractionUser };
  user?: InteractionUser;
  guild_id?: string;
}

export interface Deps {
  db: Db;
  cfg: DiscordConfig;
  botUsername: string;
  appUrl: string;
  log: Logger;
  onQueued: () => void;
}

const btn = (label: string, url: string) => ({ type: 2, style: 5, label: label.slice(0, 80), url });
const row = (...buttons: ReturnType<typeof btn>[]) => ({ type: 1, components: buttons });
const actionBtn = (label: string, customId: string, style = 1) => ({ type: 2, style, label: label.slice(0, 80), custom_id: customId });

function webLink(deps: Deps, user: User, path: string): Promise<string> {
  // Prefer OAuth, but a one-time login link also works and needs no round-trip.
  return issueLoginToken(deps.db, user.id).then((tk) => loginUrl(deps.appUrl, tk, path));
}

const optVal = (i: Interaction, name: string) => i.data?.options?.find((o) => o.name === name)?.value;

export async function handleInteraction(i: Interaction, deps: Deps): Promise<object> {
  const raw = i.member?.user ?? i.user;
  if (!raw) return ephemeral("Could not identify you.");
  const user = await upsertDiscordUser(deps.db, raw);
  if (user.banned) return ephemeral("Your account is suspended.");
  const tx = t(user.lang);

  try {
    if (i.type === 2) return await handleCommand(i, deps, user); // APPLICATION_COMMAND
    if (i.type === 3) return await handleComponent(i, deps, user); // MESSAGE_COMPONENT
    return ephemeral("Unsupported interaction.");
  } catch (err) {
    if (err instanceof DomainError) return ephemeral(errorText(user.lang, err.code));
    deps.log.error("discord.interaction_error", { err, userId: user.id });
    return ephemeral(tx.errors.GENERIC);
  }
}

async function handleCommand(i: Interaction, deps: Deps, user: User): Promise<object> {
  const name = i.data?.name;
  switch (name) {
    case "shop": return shopList(deps, user);
    case "balance": return balance(deps, user);
    case "vip": return vipView(deps, user);
    case "orders": return ordersView(deps, user);
    case "topup": return topupView(deps, user);
    case "free": return freeSample(deps, user);
    case "redeem": return redeem(deps, user, String(optVal(i, "code") ?? ""), String(optVal(i, "product") ?? ""));
    case "buy": return buyByName(deps, user, String(optVal(i, "product") ?? ""), optVal(i, "coupon"));
    case "help": return help(deps, user);
    case "giveaway": return giveaway(deps, user);
    case "request": return request(deps, user, String(optVal(i, "text") ?? ""));
    case "requests": return requestList(deps, user);
    default: return shopList(deps, user);
  }
}

async function handleComponent(i: Interaction, deps: Deps, user: User): Promise<object> {
  const id = i.data?.custom_id ?? "";
  const [action, ...rest] = id.split(":");
  const arg = rest.join(":");
  switch (action) {
    case "buy": return buyById(deps, user, arg);
    case "vipbuy": return vipBuy(deps, user, arg);
    case "claimfree": return freeSample(deps, user);
    case "shop": return shopList(deps, user);
    case "rv": return rate(deps, user, arg);
    case "gw": return ephemeral(communityCopy.entry(user.lang, await enterGiveaway(deps.db, Number(arg), user.id)));
    case "rq": return ephemeral(communityCopy.voted(user.lang, await voteRequest(deps.db, Number(arg), user.id)));
    default: return ephemeral(t(user.lang).errors.GENERIC);
  }
}

// ── Views ──

async function shopList(deps: Deps, user: User): Promise<object> {
  const [products, bal] = await Promise.all([shopProducts(deps.db, user.id), getBalanceCents(deps.db, user.id)]);
  const tx = t(user.lang).web;
  if (products.length === 0) return ephemeral("The shop is empty right now — check back soon.");
  const lines = products.slice(0, 20).map((p) => {
    const stock = p.available === null ? tx.unlimited : p.available > 0 ? tx.inStock(p.available) : tx.soldOut;
    const price = p.on_sale ? `~~${formatUsd(p.base_price_cents)}~~ **${formatUsd(p.price_cents)}**` : `**${formatUsd(p.price_cents)}**`;
    const rating = p.rating_count ? ` · ${p.rating_avg}★` : "";
    return `${p.kind === "course" ? "🎓" : p.kind === "bundle" ? "📦" : p.kind === "file" ? "📄" : "🔑"} **${titleOf(p, user.lang)}** — ${price} · ${stock}${rating}`;
  });
  // Buttons for the first few in-stock products (Discord: ≤5 buttons/row, ≤5 rows).
  const buyable = products.filter((p) => p.available === null || p.available > 0).slice(0, 10);
  const rows = [];
  for (let n = 0; n < buyable.length; n += 5) {
    rows.push({ type: 1, components: buyable.slice(n, n + 5).map((p) => actionBtn(`${titleOf(p, user.lang).slice(0, 20)}`, `buy:${p.id}`, 1)) });
  }
  return ephemeral(`🛍 **${t(user.lang).web.shop}** · 💰 ${formatUsd(bal)}\n\n${lines.join("\n")}`, rows);
}

async function balance(deps: Deps, user: User): Promise<object> {
  const bal = await getBalanceCents(deps.db, user.id);
  const link = await webLink(deps, user, "/wallet");
  return ephemeral(`💰 ${t(user.lang).balance(bal)}`.replace(/<\/?b>/g, "**"), [row(btn(t(user.lang).btnTopup, link))]);
}

async function topupView(deps: Deps, user: User): Promise<object> {
  const link = await webLink(deps, user, "/wallet");
  const tx = t(user.lang);
  return ephemeral(`💳 ${tx.web.topUp} — USDT / BTC. ${tx.web.topupPending}`, [row(btn(tx.btnTopup, link))]);
}

async function ordersView(deps: Deps, user: User): Promise<object> {
  const orders = (await listOrders(deps.db, user.id, 10)).filter((o) => !o.parent_order_id).slice(0, 8);
  const tx = t(user.lang);
  if (orders.length === 0) return ephemeral(tx.ordersEmpty);
  const lines = orders.map((o) => `• ${titleOf(o, user.lang)} — ${formatUsd(o.price_cents)} ${o.status === "delivered" ? "✅" : "⏳"}`);
  const link = await webLink(deps, user, "/orders");
  return ephemeral(`📦 **${tx.web.orders}**\n${lines.join("\n")}`, [row(btn(tx.web.reveal + " / " + tx.ordersAll, link))]);
}

async function vipView(deps: Deps, user: User): Promise<object> {
  const [plans, m] = await Promise.all([listPlans(deps.db), getMembership(deps.db, user.id)]);
  const tx = t(user.lang);
  const active = isVipActive(m);
  const header = active
    ? `👑 **VIP** · ${tx.web.vipActive(m!.expires_at)}`
    : `👑 ${tx.vipInactive}`.replace(/<\/?b>/g, "**");
  const rows = [{ type: 1, components: plans.slice(0, 5).map((p) => actionBtn(`${titleOf(p, user.lang).slice(0, 18)} · ${formatUsd(p.price_cents)}`, `vipbuy:${p.id}`, 3)) }];
  return ephemeral(header, rows);
}

async function help(_deps: Deps, user: User): Promise<object> {
  void user;
  return ephemeral([
    "**Commands**",
    "`/shop` — browse and buy", "`/balance` — your balance", "`/topup` — add funds (USDT/BTC)",
    "`/buy product:<name>` — buy by name", "`/vip` — membership", "`/orders` — your orders & keys",
    "`/redeem code:<code>` — apply a coupon", "`/free` — claim the free sample",
  ].join("\n"));
}

// ── Actions ──

async function confirmation(deps: Deps, user: User, order: { id: string; product_id: string }): Promise<string> {
  // The worker delivers the actual key/file/course to the user's DMs and the
  // web /orders page; secrets are never posted into a channel. This ephemeral
  // line (only the buyer sees it) just confirms and points there.
  const [p] = await deps.db.query<{ kind: string; title_en: string; title_es: string }>(
    "select kind, title_en, title_es from products where id = $1", [order.product_id],
  );
  const title = p ? titleOf(p, user.lang) : "Your order";
  const where = p?.kind === "key" || p?.kind === "file" ? " Check your DMs and `/orders`." : " Check your DMs.";
  return `✅ **${title}** — ${t(user.lang).web.purchased}${where}`;
}

async function buyById(deps: Deps, user: User, arg: string, coupon?: string): Promise<object> {
  // arg is either "<productId>" or "<productId>:<couponCode>" (from the redeem confirm button).
  const [productId, codeFromBtn] = arg.split(":");
  const order = await purchase(deps.db, user.id, productId, `discord:${randomUUID()}`, coupon ?? codeFromBtn ?? null);
  deps.onQueued();
  deps.log.info("discord.purchase", { userId: user.id, orderId: order.id });
  return ephemeral(await confirmation(deps, user, order));
}

async function buyByName(deps: Deps, user: User, name: string, coupon?: string): Promise<object> {
  const p = await findProduct(deps, user, name);
  if (!p) return ephemeral(`No product matches “${name}”. Try \`/shop\`.`);
  if (p.available !== null && p.available <= 0) return ephemeral(t(user.lang).web.soldOut);
  const bal = await getBalanceCents(deps.db, user.id);
  if (bal < p.price_cents) {
    const link = await webLink(deps, user, "/wallet");
    return ephemeral(`${t(user.lang).errors.INSUFFICIENT_FUNDS} (${formatUsd(p.price_cents - bal)} short)`, [row(btn(t(user.lang).btnTopup, link))]);
  }
  return buyById(deps, user, p.id, coupon);
}

async function findProduct(deps: Deps, user: User, name: string) {
  const products = await shopProducts(deps.db, user.id);
  const q = name.trim().toLowerCase();
  return products.find((p) => p.sku.toLowerCase() === q)
    ?? products.find((p) => titleOf(p, user.lang).toLowerCase().includes(q))
    ?? products.find((p) => p.title_en.toLowerCase().includes(q) || p.title_es.toLowerCase().includes(q))
    ?? null;
}

async function redeem(deps: Deps, user: User, code: string, productName: string): Promise<object> {
  if (!code) return ephemeral("Usage: `/redeem code:<CODE> product:<name>`");
  const p = productName ? await findProduct(deps, user, productName) : null;
  if (!p) return ephemeral("Tell me which product: `/redeem code:SAVE10 product:<name>`. See `/shop`.");
  const q = await quoteCoupon(deps.db, code, user.id, p.price_cents);
  const bal = await getBalanceCents(deps.db, user.id);
  if (bal < q.final_cents) {
    const link = await webLink(deps, user, "/wallet");
    return ephemeral(`With **${q.code}** (−${q.percent}%), **${titleOf(p, user.lang)}** is ${formatUsd(q.final_cents)}. You're ${formatUsd(q.final_cents - bal)} short.`, [row(btn(t(user.lang).btnTopup, link))]);
  }
  return ephemeral(
    `**${q.code}**: −${q.percent}% → ${formatUsd(q.final_cents)} for **${titleOf(p, user.lang)}**. Confirm:`,
    [{ type: 1, components: [actionBtn(`${t(user.lang).web.buy} · ${formatUsd(q.final_cents)}`, `buy:${p.id}:${q.code}`, 3)] }],
  );
}

async function vipBuy(deps: Deps, user: User, planId: string): Promise<object> {
  const m = await buyVip(deps.db, user.id, planId, `discord:${randomUUID()}`);
  deps.onQueued();
  deps.log.info("discord.vip", { userId: user.id, planId });
  // The worker grants the Discord role on the vip_activated job.
  return ephemeral(`👑 ${t(user.lang).vipRenewed(m.expires_at)}`.replace(/<\/?b>/g, "**"));
}

/** A star rating from the review DM. The order must belong to the clicker (checked in recordRating). */
async function rate(deps: Deps, user: User, arg: string): Promise<object> {
  const [orderId, n] = arg.split(":");
  const rating = Number(n);
  if (!/^[0-9a-f-]{36}$/i.test(orderId ?? "") || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    return ephemeral(t(user.lang).errors.GENERIC);
  }
  const result = await recordRating(deps.db, user.id, orderId, rating);
  if (result === "not_found") return ephemeral(t(user.lang).errors.GENERIC);
  return ephemeral(t(user.lang).reviewThanks);
}

async function giveaway(deps: Deps, user: User): Promise<object> {
  const g = await currentGiveaway(deps.db);
  if (!g) return ephemeral(communityCopy.noGiveaway(user.lang));
  const button = { type: 2, style: 1, label: "🎁 Enter", custom_id: `gw:${g.id}` };
  return ephemeral(htmlToMarkdown(communityCopy.giveawayAnnounce(g.title, g.prize_cents, g.winners, new Date(g.ends_at))), [{ type: 1, components: [button] }]);
}

async function request(deps: Deps, user: User, text: string): Promise<object> {
  if (!text.trim()) return ephemeral(htmlToMarkdown(communityCopy.requestUsage(user.lang)));
  try {
    await submitRequest(deps.db, user.id, text);
    return ephemeral(communityCopy.requestSaved(user.lang));
  } catch (e) {
    if (e instanceof DomainError && e.code === "RATE_LIMITED") return ephemeral(communityCopy.requestLimit(user.lang));
    if (e instanceof DomainError && e.code === "INVALID_INPUT") return ephemeral(htmlToMarkdown(communityCopy.requestUsage(user.lang)));
    throw e;
  }
}

async function requestList(deps: Deps, user: User): Promise<object> {
  const rows = await topRequests(deps.db);
  if (!rows.length) return ephemeral(communityCopy.requestsEmpty(user.lang));
  const buttons = rows.map((r) => ({ type: 2, style: 2, label: `👍 ${r.votes} · ${r.body}`.slice(0, 80), custom_id: `rq:${r.id}` }));
  const components = [];
  for (let n = 0; n < buttons.length; n += 5) components.push({ type: 1, components: buttons.slice(n, n + 5) });
  return ephemeral(htmlToMarkdown(communityCopy.requestsHeader(user.lang)), components);
}

async function freeSample(deps: Deps, user: User): Promise<object> {
  const tx = t(user.lang);
  const sample = await getFreeSample(deps.db, process.env.FREE_SAMPLE_SKU);
  if (!sample) return ephemeral("No free sample is available right now.");
  if (await hasClaimed(deps.db, user.id, sample.id)) return ephemeral(tx.alreadyClaimed);
  // Gate on server membership — the legit lead magnet.
  const guildId = deps.cfg.guildId;
  if (guildId) {
    const snowflake = user.ext_id!;
    const isMember = await deps.cfg.gateway.isGuildMember(guildId, snowflake).catch(() => false);
    if (!isMember) return ephemeral("Join the server first, then run `/free` again to claim your pack. 🎁");
  }
  await claimFreeSample(deps.db, user.id, sample.id);
  deps.onQueued();
  return ephemeral(tx.sampleReady(titleOf(sample, user.lang)).replace(/<\/?b>/g, "**"));
}

