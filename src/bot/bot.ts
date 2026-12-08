import { Bot, Context, InlineKeyboard } from "grammy/web";
import type { Db } from "../db/client";
import { issueLoginToken, loginUrl } from "../domain/auth";
import { attention, formatAttention } from "../domain/attention";
import { communityCopy } from "../domain/community-copy";
import { currentGiveaway, enterGiveaway } from "../domain/giveaways";
import { submitRequest, topRequests, voteRequest } from "../domain/requests";
import { alsoBought, publishNow, scheduleDrop, setProductAsset, shopProduct, shopProductById, shopProducts, startFlashSale } from "../domain/catalog";
import {
  addPromoter, countEventsToday, formatFunnel, formatPromoterReport, formatSettings, funnelReport, getSettings,
  promoterReport, recordEvent, referralLink, referralStats, setAttribution, setOptOut, updateSetting,
} from "../domain/marketing";
import { listOrders, purchase } from "../domain/orders";
import { couponReport, upsertCoupon } from "../domain/coupons";
import { addReviewComment, recordRating } from "../domain/reviews";
import { claimFreeSample, getFreeSample, hasClaimed } from "../domain/samples";
import { DomainError } from "../db/client";
import { descriptionOf, titleOf, type ShopProduct, type User } from "../domain/types";
import { getBalanceCents, setLang, upsertUser } from "../domain/users";
import { buyVip, getMembership, isVipActive, listPlans } from "../domain/vip";
import { t } from "../i18n";
import type { Logger } from "../lib/log";
import { formatUsd } from "../lib/money";
import { escapeHtml } from "../lib/security";
import { createTopup, type TopupConfig } from "../payments/topups";
import { checkStarsCheckout, completeStarsPayment, createStarsPurchase, starsFor } from "../payments/stars";
import type { PaymentProvider } from "../payments/provider";
import type { TelegramGateway } from "../telegram/gateway";
import {
  ADMIN_HELP, adminTry, parseAddKeys, parseCredit, parseCoupon, parseDays, parseFlash, parsePromo, parseSetFile,
  runAddKeys, runCredit, runProduct, setBanned, statsReport, stockReport,
} from "./admin";
import { decideVipJoin } from "./join";
import { onFreeChannelJoin } from "../domain/channel-growth";
import { openTicket, openTickets, replyTicket } from "../domain/support";

export interface BotConfig {
  token: string;
  appUrl: string;
  botUsername: string;
  adminIds: number[];
  freeChannelId: number;
  freeChannelUrl: string;
  vipChannelId: number;
  supportUsername: string;
  keysEncryptionKey: string;
  assistantEnabled: boolean;
  freeSampleSku?: string;
}

export interface BotDeps {
  db: Db;
  tg: TelegramGateway;
  log: Logger;
  cfg: BotConfig;
  /** Called after anything that enqueues jobs, so they run immediately. */
  onQueued: () => void;
  /** In-bot payments. cryptobot is absent when its token isn't configured. */
  payments: { cryptobot?: PaymentProvider; topup: TopupConfig; starsPerUsd: number };
}

type Ctx = Context & { user?: User };

const MAX_KEY_FILE_BYTES = 2 * 1024 * 1024;

// Copy for buying inside the chat. Kept beside the handlers that use it.
const BUY = {
  en: {
    catalogHeader: "🛍 Shop", catalogEmpty: "Nothing is for sale right now. Check back soon.",
    balance: "💰 Pay from balance", stars: "⭐ Pay with Stars", crypto: "💳 Pay with crypto", cryptoOpen: "Open invoice",
    payNow: "Tap below to pay in crypto. Your order is delivered here as soon as the payment confirms.",
    placed: "✅ Order placed. It will be delivered here.",
    preorderPlaced: "🕒 Pre-order placed. You're charged now, and it's delivered as soon as it's released.",
    starsBalance: "✅ Payment received. The amount is in your balance; use it on any product.",
    insufficient: "Your balance is too low for this. Top up and try again.", topup: "💳 Top up balance",
    instant: "📦 Delivered here in this chat after payment", related: "👥 Customers also bought",
    unavailable: "This product isn't available right now.", preorderNote: "🕒 Pre-order: you're charged now and it's delivered when it's released.",
    starsDescription: (title: string) => `${title} · delivered here after payment`,
    back: "⬅️",
  },
  es: {
    catalogHeader: "🛍 Tienda", catalogEmpty: "No hay nada a la venta ahora mismo. Vuelve pronto.",
    balance: "💰 Pagar con saldo", stars: "⭐ Pagar con Stars", crypto: "💳 Pagar con cripto", cryptoOpen: "Abrir factura",
    payNow: "Toca abajo para pagar en cripto. Tu pedido se entrega aquí en cuanto se confirme el pago.",
    placed: "✅ Pedido realizado. Se entregará aquí.",
    preorderPlaced: "🕒 Pedido anticipado realizado. Pagas ahora y se entrega cuando se libere.",
    starsBalance: "✅ Pago recibido. El importe está en tu saldo; úsalo en cualquier producto.",
    insufficient: "Tu saldo no alcanza para esto. Recarga e inténtalo de nuevo.", topup: "💳 Recargar saldo",
    instant: "📦 Se entrega aquí en este chat después del pago", related: "👥 Otros clientes también compraron",
    unavailable: "Este producto no está disponible ahora mismo.", preorderNote: "🕒 Pedido anticipado: pagas ahora y se entrega al liberarse.",
    starsDescription: (title: string) => `${title} · se entrega aquí tras el pago`,
    back: "⬅️",
  },
} as const;
const COMMENT_PROMPTS = [t("en").reviewCommentPrompt, t("es").reviewCommentPrompt];

export function createBot(deps: BotDeps): Bot<Ctx> {
  const { db, cfg, log } = deps;
  const bot = new Bot<Ctx>(cfg.token);
  const isAdmin = (ctx: Ctx) => !!ctx.from && cfg.adminIds.includes(ctx.from.id);
  const enqueue = async (kind: string, payload: object) => {
    await db.query("select enqueue_job($1, $2::jsonb)", [kind, JSON.stringify(payload)]);
    deps.onQueued();
  };

  // 1. Telegram retries webhooks on timeout: drop updates we've already handled.
  bot.use(async (ctx, next) => {
    const rows = await db.query(
      "insert into telegram_updates(update_id) values ($1) on conflict do nothing returning update_id",
      [ctx.update.update_id],
    );
    if (rows.length === 0) return log.info("bot.duplicate_update", { updateId: ctx.update.update_id });
    await next();
  });

  // 2. Every private interaction registers/refreshes the user and creates a wallet.
  bot.use(async (ctx, next) => {
    if (ctx.from && !ctx.from.is_bot && ctx.chat?.type === "private") {
      ctx.user = await upsertUser(db, ctx.from);
      if (ctx.user.banned && !isAdmin(ctx)) return;
    }
    await next();
  });

  const link = async (userId: number, path: string) => loginUrl(cfg.appUrl, await issueLoginToken(db, userId), path);

  async function homeKeyboard(user: User): Promise<InlineKeyboard> {
    const tx = t(user.lang);
    const kb = new InlineKeyboard()
      .text(tx.btnShop, "shop").row()
      .text(tx.btnBalance, "bal").text(tx.btnVip, "vip").row()
      .text(tx.btnOrders, "orders").text(tx.btnInvite, "inv").row()
      .url(tx.btnFree, cfg.freeChannelUrl).text(tx.btnLang, "lang");
    if (cfg.freeSampleSku) kb.row().text(tx.btnFreePack ?? "🎁", "free");
    if (cfg.supportUsername) kb.row().url(tx.btnSupport, `https://t.me/${cfg.supportUsername}`);
    return kb;
  }

  async function showHome(ctx: Ctx, edit = false) {
    const user = ctx.user!;
    const text = t(user.lang).welcome(escapeHtml(user.first_name ?? ""));
    const opts = { parse_mode: "HTML" as const, reply_markup: await homeKeyboard(user) };
    if (edit) await ctx.editMessageText(text, opts).catch(() => ctx.reply(text, opts));
    else await ctx.reply(text, opts);
  }

  async function showBalance(ctx: Ctx) {
    const user = ctx.user!;
    const tx = t(user.lang);
    const kb = new InlineKeyboard().url(tx.btnTopup, await link(user.id, "/wallet")).row().text("⬅️", "home");
    await ctx.reply(tx.balance(await getBalanceCents(db, user.id)), { parse_mode: "HTML", reply_markup: kb });
  }

  async function showVip(ctx: Ctx) {
    const user = ctx.user!;
    const tx = t(user.lang);
    const m = await getMembership(db, user.id);
    const active = isVipActive(m);
    const kb = new InlineKeyboard();
    if (!active) {
      for (const plan of await listPlans(db)) {
        kb.text(`${user.lang === "es" ? plan.title_es : plan.title_en} · ${formatUsd(plan.price_cents)}`, `vipbuy:${plan.id}`).row();
      }
    }
    kb.text(BUY[user.lang].back, "home");
    await ctx.reply(active ? tx.vipActive(m!.expires_at, m!.auto_renew) : tx.vipInactive, { parse_mode: "HTML", reply_markup: kb });
  }

  async function showOrders(ctx: Ctx) {
    const user = ctx.user!;
    const tx = t(user.lang);
    const orders = (await listOrders(db, user.id, 10)).filter((o) => !o.parent_order_id).slice(0, 5);
    const body = orders.length
      ? `${tx.ordersHeader}\n\n${orders.map((o) => `• ${escapeHtml(titleOf(o, user.lang))} — ${formatUsd(o.price_cents)} ${o.status === "delivered" ? "✅" : "⏳"}`).join("\n")}`
      : tx.ordersEmpty;
    const kb = new InlineKeyboard().text(BUY[user.lang].back, "home");
    await ctx.reply(body, { parse_mode: "HTML", reply_markup: kb });
  }

  // Free-sample lead magnet: deliver once, but only to channel members. The
  // gate is checked live here, so the freebie is a real reason to join.
  async function showFreeSample(ctx: Ctx) {
    const user = ctx.user!;
    const tx = t(user.lang);
    const sample = await getFreeSample(db, cfg.freeSampleSku);
    if (!sample) return showHome(ctx);
    if (await hasClaimed(db, user.id, sample.id)) return ctx.reply(tx.alreadyClaimed);
    const status = await deps.tg.memberStatus(cfg.freeChannelId, user.id).catch(() => "left");
    const isMember = ["member", "administrator", "creator", "restricted"].includes(status);
    if (!isMember) {
      const kb = new InlineKeyboard()
        .url(tx.joinBtn, cfg.freeChannelUrl).row()
        .text(tx.joinedBtn, "claimfree");
      return ctx.reply(tx.joinToClaim, { reply_markup: kb });
    }
    await claimFreeSample(db, user.id, sample.id);
    deps.onQueued();
    await ctx.reply(tx.sampleReady(escapeHtml(titleOf(sample, user.lang))));
  }

  async function showInvite(ctx: Ctx) {
    const user = ctx.user!;
    const tx = t(user.lang);
    const [stats, settings] = await Promise.all([referralStats(db, user.id), getSettings(db)]);
    const url = referralLink(cfg.botUsername, user.id);
    const share = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(tx.shareText)}`;
    const kb = new InlineKeyboard().url(tx.btnShare, share).row().text("⬅️", "home");
    await ctx.reply(tx.inviteText(url, settings.referral_percent, stats.invited, stats.earnedCents), { parse_mode: "HTML", reply_markup: kb });
  }

  async function showProductBySku(ctx: Ctx, sku: string) {
    const p = await shopProduct(db, ctx.user!.id, sku); // personalised price; hidden if VIP-only and user isn't VIP
    if (!p) return showHome(ctx);
    await showProduct(ctx, p);
  }

  async function productKeyboard(user: User, p: ShopProduct): Promise<InlineKeyboard> {
    const b = BUY[user.lang];
    const kb = new InlineKeyboard().text(`${b.balance} · ${formatUsd(p.price_cents)}`, `buybal:${p.id}`).row();
    // Cross-sell: what past buyers of this product also bought (only products this person may see).
    const related = (await alsoBought(db, user.id, p.id, 2)).filter((r) => r.available !== 0);
    for (const r of related) kb.text(`${b.related}: ${titleOf(r, user.lang)}`.slice(0, 60), `p:${r.id}`).row();
    if (deps.payments.starsPerUsd > 0) {
      kb.text(`${b.stars} · ${starsFor(p.price_cents, deps.payments.starsPerUsd)} ⭐`, `stars:${p.id}`).row();
    }
    if (deps.payments.cryptobot) kb.text(`${b.crypto} · ${formatUsd(p.price_cents)}`, `crypto:${p.id}`).row();
    kb.text(b.back, "shop");
    return kb;
  }

  async function showProduct(ctx: Ctx, p: ShopProduct) {
    const user = ctx.user!;
    const b = BUY[user.lang];
    const price = p.on_sale ? `<s>${formatUsd(p.base_price_cents)}</s> <b>${formatUsd(p.price_cents)}</b>` : `<b>${formatUsd(p.price_cents)}</b>`;
    const proof = p.rating_count ? `\n${p.rating_avg}★ (${p.rating_count})` : "";
    // Pre-orders are released by hand, so only ready products promise instant delivery.
    // A custom delivery time from the admin overrides the generic promise.
    const custom = user.lang === "es" ? p.delivery_note_es : p.delivery_note_en;
    const note = p.preorder ? `\n\n${b.preorderNote}` : custom ? `\n\n⏱ ${escapeHtml(custom)}` : `\n\n${b.instant}`;
    const body = `<b>${escapeHtml(titleOf(p, user.lang))}</b>\n\n${escapeHtml(descriptionOf(p, user.lang))}\n\n${price}${proof}${note}`;
    if (p.available === 0) return ctx.reply(`${body}\n\n${b.unavailable}`, { parse_mode: "HTML", reply_markup: new InlineKeyboard().text(b.back, "shop") });
    const reply_markup = await productKeyboard(user, p);
    // A photo caption is capped at 1024 characters; longer pages fall back to plain text.
    if (p.image_url && body.length <= 1024) {
      try {
        return void (await ctx.replyWithPhoto(p.image_url, { caption: body, parse_mode: "HTML", reply_markup }));
      } catch (err) {
        log.warn("product.photo_failed", { sku: p.sku, err: String(err) }); // bad image link must not block a sale
      }
    }
    await ctx.reply(body, { parse_mode: "HTML", reply_markup });
  }

  async function showCatalog(ctx: Ctx, edit = false) {
    const user = ctx.user!;
    const b = BUY[user.lang];
    const items = (await shopProducts(db, user.id)).filter((p) => p.available !== 0);
    const kb = new InlineKeyboard();
    for (const p of items.slice(0, 30)) kb.text(`${titleOf(p, user.lang)} · ${formatUsd(p.price_cents)}`.slice(0, 60), `p:${p.id}`).row();
    kb.text(b.back, "home");
    const text = items.length ? `<b>${b.catalogHeader}</b>` : b.catalogEmpty;
    const opts = { parse_mode: "HTML" as const, reply_markup: kb };
    if (edit) await ctx.editMessageText(text, opts).catch(() => ctx.reply(text, opts));
    else await ctx.reply(text, opts);
  }

  /** Maps a purchase failure to a clear chat reply; anything unexpected is rethrown for logging. */
  async function replyPurchaseError(ctx: Ctx, user: User, err: unknown): Promise<void> {
    const b = BUY[user.lang];
    if (err instanceof DomainError && err.code === "INSUFFICIENT_FUNDS") {
      const kb = new InlineKeyboard().url(b.topup, await link(user.id, "/wallet")).row().text(b.back, "shop");
      return void (await ctx.reply(b.insufficient, { reply_markup: kb }));
    }
    if (err instanceof DomainError && (err.code === "OUT_OF_STOCK" || err.code === "PRODUCT_UNAVAILABLE")) {
      return void (await ctx.reply(b.unavailable));
    }
    throw err;
  }

  const priv = bot.chatType("private");

  // Deep links: r_<id> referral · c_<code> promoter · src_<x> traffic source ·
  // p_<sku> product (from channel posts) · vip · topup
  priv.command("start", async (ctx) => {
    const payload = ctx.match?.trim() ?? "";
    await setAttribution(db, ctx.user!.id, payload);
    await recordEvent(db, ctx.user!.id, "start");
    if (payload.startsWith("p_")) return showProductBySku(ctx, payload.slice(2));
    if (payload === "vip") return showVip(ctx);
    if (payload === "topup") return showBalance(ctx);
    if (payload === "free") return showFreeSample(ctx);
    if (/^gw_\d+$/.test(payload)) return enterAndReply(ctx, Number(payload.slice(3)));
    await showHome(ctx);
  });
  priv.command("shop", (ctx) => showCatalog(ctx));

  async function enterAndReply(ctx: Ctx, giveawayId: number) {
    const result = await enterGiveaway(db, giveawayId, ctx.user!.id);
    await ctx.reply(communityCopy.entry(ctx.user!.lang, result));
  }
  priv.command("giveaway", async (ctx) => {
    const g = await currentGiveaway(db);
    if (!g) return ctx.reply(communityCopy.noGiveaway(ctx.user!.lang));
    await ctx.reply(communityCopy.giveawayAnnounce(escapeHtml(g.title), g.prize_cents, g.winners, new Date(g.ends_at)), {
      parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🎁 Enter · Participar", `gw:${g.id}`),
    });
  });
  bot.callbackQuery(/^gw:(\d+)$/, async (ctx) => {
    const result = await enterGiveaway(db, Number(ctx.match[1]), ctx.user!.id);
    await ctx.answerCallbackQuery({ text: communityCopy.entry(ctx.user!.lang, result), show_alert: result === "not_buyer" });
  });

  priv.command("request", async (ctx) => {
    const lang = ctx.user!.lang;
    const text = ctx.match?.trim() ?? "";
    if (!text) return ctx.reply(communityCopy.requestUsage(lang));
    try {
      await submitRequest(db, ctx.user!.id, text);
      await ctx.reply(communityCopy.requestSaved(lang));
    } catch (e) {
      if (e instanceof DomainError && e.code === "RATE_LIMITED") return ctx.reply(communityCopy.requestLimit(lang));
      if (e instanceof DomainError && e.code === "INVALID_INPUT") return ctx.reply(communityCopy.requestUsage(lang));
      throw e;
    }
  });
  priv.command("requests", async (ctx) => {
    const lang = ctx.user!.lang;
    const rows = await topRequests(db);
    if (!rows.length) return ctx.reply(communityCopy.requestsEmpty(lang));
    const kb = new InlineKeyboard();
    for (const r of rows) kb.text(`👍 ${r.votes} · ${r.body.slice(0, 40)}`, `rq:${r.id}`).row();
    await ctx.reply(communityCopy.requestsHeader(lang), { parse_mode: "HTML", reply_markup: kb });
  });
  bot.callbackQuery(/^rq:(\d+)$/, async (ctx) => {
    const ok = await voteRequest(db, Number(ctx.match[1]), ctx.user!.id);
    await ctx.answerCallbackQuery({ text: communityCopy.voted(ctx.user!.lang, ok) });
  });
  priv.command(["menu", "help"], (ctx) => showHome(ctx));
  priv.command("terms", (ctx) => ctx.reply(
    ctx.user!.lang === "es" ? `📄 Términos y política de reembolso:\n${cfg.appUrl}/terms` : `📄 Terms and refund policy:\n${cfg.appUrl}/terms`,
  ));
  priv.command("support", async (ctx) => {
    const lang = ctx.user!.lang;
    const text = ctx.match?.trim() ?? "";
    if (!text) {
      return ctx.reply(lang === "es" ? "Escribe tu consulta así: /support tu mensaje" : "Write your question like this: /support your message");
    }
    try {
      const id = await openTicket(db, ctx.user!.id, text);
      deps.onQueued();
      await ctx.reply(lang === "es" ? `✅ Ticket #${id} recibido. Te responderemos aquí.` : `✅ Ticket #${id} received. We will answer here.`);
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      const tooMany = err.code === "RATE_LIMITED";
      await ctx.reply(tooMany
        ? (lang === "es" ? "Ya tienes 3 tickets abiertos. Espera nuestra respuesta." : "You already have 3 open tickets. Please wait for our reply.")
        : (lang === "es" ? "El mensaje debe tener entre 3 y 1000 caracteres." : "Your message must be 3–1000 characters."));
    }
  });
  priv.command("balance", (ctx) => showBalance(ctx));
  priv.command("vip", (ctx) => showVip(ctx));
  priv.command("orders", (ctx) => showOrders(ctx));
  priv.command("invite", (ctx) => showInvite(ctx));
  priv.command("free", (ctx) => showFreeSample(ctx));
  priv.command("stop", async (ctx) => { await setOptOut(db, ctx.user!.id, true); await ctx.reply(t(ctx.user!.lang).optedOut); });
  priv.command("offers", async (ctx) => { await setOptOut(db, ctx.user!.id, false); await ctx.reply(t(ctx.user!.lang).optedIn); });

  bot.callbackQuery("home", async (ctx) => { await ctx.answerCallbackQuery(); await showHome(ctx, true); });
  bot.callbackQuery("shop", async (ctx) => { await ctx.answerCallbackQuery(); await showCatalog(ctx, true); });
  bot.callbackQuery(/^p:([0-9a-f-]{36})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    const p = await shopProductById(db, ctx.user!.id, ctx.match[1]);
    if (!p) return showCatalog(ctx, true);
    await showProduct(ctx, p);
  });

  // Pay from wallet balance. The callback id is the idempotency key: a double tap is one purchase.
  bot.callbackQuery(/^buybal:([0-9a-f-]{36})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    const user = ctx.user!;
    try {
      const order = await purchase(db, user.id, ctx.match[1], `bal:${ctx.callbackQuery.id}`);
      deps.onQueued();
      await ctx.reply(order.status === "held" ? BUY[user.lang].preorderPlaced : BUY[user.lang].placed);
    } catch (err) {
      await replyPurchaseError(ctx, user, err);
    }
  });

  // Crypto: opens a Crypto Pay invoice for the exact product price. The invoice is the paying step.
  bot.callbackQuery(/^crypto:([0-9a-f-]{36})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    const user = ctx.user!;
    const provider = deps.payments.cryptobot;
    const p = await shopProductById(db, user.id, ctx.match[1]);
    if (!provider || !p || p.available === 0) return ctx.reply(BUY[user.lang].unavailable);
    try {
      const { invoiceUrl } = await createTopup(db, provider, deps.payments.topup, log, user.id, p.price_cents, "usdt", {
        productId: p.id, title: titleOf(p, user.lang),
      });
      await ctx.reply(BUY[user.lang].payNow, { reply_markup: new InlineKeyboard().url(BUY[user.lang].cryptoOpen, invoiceUrl) });
    } catch (err) {
      if (err instanceof DomainError) return void (await ctx.reply(err.message));
      throw err;
    }
  });

  // Telegram Stars: an in-chat invoice. Telegram then asks us to confirm (pre_checkout) and reports the payment.
  bot.callbackQuery(/^stars:([0-9a-f-]{36})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    const user = ctx.user!;
    const b = BUY[user.lang];
    const p = await shopProductById(db, user.id, ctx.match[1]);
    if (!p || p.available === 0 || deps.payments.starsPerUsd <= 0) return ctx.reply(b.unavailable);
    const { paymentId, stars } = await createStarsPurchase(db, log, {
      userId: user.id, productId: p.id, priceCents: p.price_cents, starsPerUsd: deps.payments.starsPerUsd,
    });
    const title = titleOf(p, user.lang).slice(0, 32);
    await ctx.replyWithInvoice(title, b.starsDescription(title).slice(0, 255), paymentId, "XTR", [{ label: title, amount: stars }]);
  });

  bot.callbackQuery(/^vipbuy:([a-z0-9_-]{1,32})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const user = ctx.user!;
    try {
      await buyVip(db, user.id, ctx.match[1], `vip:${ctx.callbackQuery.id}`);
      deps.onQueued();
      await ctx.reply(BUY[user.lang].placed);
    } catch (err) {
      await replyPurchaseError(ctx, user, err);
    }
  });

  // Stars checkout. Telegram waits for this answer (about 10 s), so it's a read-only check.
  bot.on("pre_checkout_query", async (ctx) => {
    const q = ctx.preCheckoutQuery;
    const decision = await checkStarsCheckout(db, q.invoice_payload, q.total_amount);
    if (decision.ok) return ctx.answerPreCheckoutQuery(true);
    await ctx.answerPreCheckoutQuery(false, decision.reason);
  });

  // Stars paid. Fulfilment is idempotent per payment, so a repeated update changes nothing.
  bot.on("message:successful_payment", async (ctx) => {
    const user = ctx.user!;
    const sp = ctx.message.successful_payment;
    const orderId = await completeStarsPayment(db, sp.invoice_payload, sp.telegram_payment_charge_id, sp.total_amount);
    deps.onQueued();
    await ctx.reply(orderId ? BUY[user.lang].placed : BUY[user.lang].starsBalance);
  });
  bot.callbackQuery("bal", async (ctx) => { await ctx.answerCallbackQuery(); await showBalance(ctx); });
  bot.callbackQuery("vip", async (ctx) => { await ctx.answerCallbackQuery(); await showVip(ctx); });
  bot.callbackQuery("orders", async (ctx) => { await ctx.answerCallbackQuery(); await showOrders(ctx); });
  bot.callbackQuery("inv", async (ctx) => { await ctx.answerCallbackQuery(); await showInvite(ctx); });
  bot.callbackQuery("free", async (ctx) => { await ctx.answerCallbackQuery(); await showFreeSample(ctx); });
  bot.callbackQuery("claimfree", async (ctx) => { await ctx.answerCallbackQuery(); await showFreeSample(ctx); });
  bot.callbackQuery("optout", async (ctx) => {
    await setOptOut(db, ctx.user!.id, true);
    await ctx.answerCallbackQuery();
    await ctx.reply(t(ctx.user!.lang).optedOut);
  });
  bot.callbackQuery("lang", async (ctx) => {
    const next = ctx.user!.lang === "es" ? "en" : "es";
    await setLang(db, ctx.user!.id, next);
    ctx.user = { ...ctx.user!, lang: next };
    await ctx.answerCallbackQuery({ text: t(next).langSet });
    await showHome(ctx, true);
  });

  // Ratings: rv:<orderId>:<1-5>. Ownership is enforced in recordRating.
  bot.callbackQuery(/^rv:([0-9a-f-]{36}):([1-5])$/, async (ctx) => {
    const tx = t(ctx.user!.lang);
    const result = await recordRating(db, ctx.user!.id, ctx.match[1], Number(ctx.match[2]));
    await ctx.answerCallbackQuery({ text: result === "saved" ? tx.reviewThanks : undefined });
    await ctx.editMessageReplyMarkup().catch(() => undefined);
    if (result === "saved") {
      deps.onQueued();
      await ctx.reply(tx.reviewCommentPrompt, { reply_markup: { force_reply: true, selective: true } });
    }
  });

  // VIP gate — see decideVipJoin.
  bot.on("chat_join_request", async (ctx) => {
    const r = ctx.chatJoinRequest;
    const decision = await decideVipJoin(db, deps.tg, cfg.vipChannelId, r.chat.id, r.from.id);
    log.info("vip.join_request", { userId: r.from.id, chatId: r.chat.id, decision });
  });

  // Free-channel joins: attributed to the campaign link used, and the first join queues a welcome.
  bot.on("chat_member", async (ctx) => {
    const m = ctx.chatMember;
    const outcome = await onFreeChannelJoin(db, cfg.freeChannelId, {
      chatId: m.chat.id,
      userId: m.new_chat_member.user.id,
      oldStatus: m.old_chat_member.status,
      newStatus: m.new_chat_member.status,
      inviteLink: m.invite_link?.invite_link ?? null,
    });
    if (outcome === "joined") deps.onQueued();
    log.info("channel.member", { chatId: m.chat.id, userId: m.new_chat_member.user.id, outcome });
  });

  // ── Admin ──
  const admin = priv.filter(isAdmin);
  const html = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
  admin.command("admin", async (ctx) => {
    const panel = loginUrl(cfg.appUrl, await issueLoginToken(db, ctx.user!.id), "/admin");
    await ctx.reply(`${formatAttention(await attention(db))}\n\n${ADMIN_HELP}`, {
      ...html, reply_markup: new InlineKeyboard().url("🛠 Open admin panel", panel),
    });
  });
  admin.command("stats", async (ctx) => ctx.reply(await statsReport(db), html));
  admin.command("tickets", async (ctx) => {
    const rows = await openTickets(db);
    await ctx.reply(rows.length
      ? rows.map((r) => `#${r.id} · ${r.user_id}\n${escapeHtml(r.message.slice(0, 200))}`).join("\n\n")
      : "No open tickets.", html);
  });
  admin.command("reply", async (ctx) => {
    const m = /^(\d+)\s+([\s\S]+)$/.exec(ctx.match?.trim() ?? "");
    if (!m) return ctx.reply("Usage: /reply TICKET_NUMBER your answer");
    try {
      const sent = await replyTicket(db, Number(m[1]), m[2]);
      if (sent) deps.onQueued();
      await ctx.reply(sent ? `✅ Answered ticket #${m[1]}.` : `Ticket #${m[1]} was already answered.`);
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      await ctx.reply(`❌ ${escapeHtml(err.message)}`, html);
    }
  });
  admin.command("stock", async (ctx) => ctx.reply(await stockReport(db), html));
  admin.command("product", async (ctx) => ctx.reply(await runProduct(db, ctx.message.text), html));
  admin.command("funnel", async (ctx) => {
    const days = parseDays(ctx.match, 30);
    await ctx.reply(formatFunnel(await funnelReport(db, days), days), html);
  });
  admin.command("coupon", async (ctx) => {
    const c = parseCoupon(ctx.message.text);
    if (!c) return ctx.reply('Usage: /coupon CODE PCT [maxUses] [minUSD] [days]');
    await ctx.reply(await adminTry(async () => {
      await upsertCoupon(db, c);
      return `✅ Coupon <b>${escapeHtml(c.code.toUpperCase())}</b>: ${c.percent}% off` +
        (c.maxUses ? ` · ${c.maxUses} uses` : "") + (c.minCents ? ` · min ${(c.minCents / 100).toFixed(2)}` : "");
    }), html);
  });
  admin.command("coupons", async (ctx) => {
    const rows = await couponReport(db);
    await ctx.reply(rows.length
      ? "🎟 <b>Coupons</b>\n" + rows.map((r) => `${r.active ? "🟢" : "⚪️"} <b>${escapeHtml(r.code)}</b> ${r.percent}% · ${r.uses}${r.max_uses ? "/" + r.max_uses : ""} used`).join("\n")
      : "No coupons yet. /coupon CODE PCT", html);
  });
  admin.command("promos", async (ctx) => {
    const days = parseDays(ctx.match, 30);
    await ctx.reply(formatPromoterReport(await promoterReport(db, days), cfg.botUsername, days), html);
  });
  admin.command("promo", async (ctx) => {
    const p = parsePromo(ctx.message.text);
    if (!p) return ctx.reply('Usage: /promo add CODE "Name" PERCENT');
    await ctx.reply(await adminTry(async () => {
      const code = await addPromoter(db, p.code, p.name, p.percent);
      return `✅ Promoter <b>${escapeHtml(code)}</b> saved.\nTheir link: <code>https://t.me/${cfg.botUsername}?start=c_${code}</code>`;
    }), html);
  });
  admin.command("settings", async (ctx) => {
    const [key, ...rest] = ctx.match.trim().split(/\s+/);
    if (key) {
      const reply = await adminTry(async () => { await updateSetting(db, key, rest.join(" ")); return `✅ ${escapeHtml(key)} updated`; });
      await ctx.reply(reply, html);
    }
    await ctx.reply(formatSettings(await getSettings(db)), html);
  });
  admin.command("publish", async (ctx) => {
    const ok = await publishNow(db, ctx.match.trim());
    if (ok) deps.onQueued();
    await ctx.reply(ok ? "✅ Posting to the free channel" : "Unknown or inactive SKU");
  });
  admin.command("drop", async (ctx) => {
    const [sku, hoursArg] = ctx.match.trim().split(/\s+/);
    if (!sku) return ctx.reply("Usage: /drop SKU [hours]");
    const hours = hoursArg ? Number(hoursArg) : (await getSettings(db)).early_access_hours;
    await ctx.reply(await adminTry(async () => {
      const p = await scheduleDrop(db, sku, hours);
      deps.onQueued();
      return `✅ <b>${escapeHtml(p.sku)}</b>: VIP-only for ${hours}h (VIP channel notified), public post scheduled.`;
    }), html);
  });
  admin.command("flash", async (ctx) => {
    const f = parseFlash(ctx.message.text);
    if (!f) return ctx.reply("Usage: /flash SKU PRICE_USD HOURS");
    await ctx.reply(await adminTry(async () => {
      const r = await startFlashSale(db, f.sku, f.cents, f.hours);
      deps.onQueued();
      return `⚡ Flash sale on <b>${escapeHtml(r.product.sku)}</b>: ${formatUsd(f.cents)} for ${f.hours}h. Channel post queued, ${r.nudged} recent viewers notified.`;
    }), html);
  });

  admin.command("addkeys", async (ctx) => {
    const parsed = parseAddKeys(ctx.message.text);
    if (!parsed) return ctx.reply("Usage: /addkeys SKU then one key per line");
    await ctx.reply(await runAddKeys(db, cfg.keysEncryptionKey, parsed.sku, parsed.keys));
    deps.onQueued();
    // Keys are secrets: remove them from the admin chat history.
    await ctx.deleteMessage().catch(() => undefined);
  });

  admin.on("message:document", async (ctx) => {
    const caption = ctx.message.caption ?? "";
    const doc = ctx.message.document;
    const setfile = parseSetFile(caption);
    if (setfile) {
      const name = doc.file_name ?? `${setfile.sku}.file`;
      const isPdf = (doc.mime_type === "application/pdf") || name.toLowerCase().endsWith(".pdf");
      const ok = await setProductAsset(db, setfile.sku, doc.file_id, name, isPdf, setfile.watermark);
      return ctx.reply(ok
        ? `✅ Asset attached to <b>${escapeHtml(setfile.sku)}</b> (${isPdf ? (setfile.watermark ? "PDF, watermarked per buyer" : "PDF") : "file"}).`
        : `❌ No file product with SKU ${escapeHtml(setfile.sku)} — create it first with /product {"kind":"file",…}`, html);
    }
    const parsed = parseAddKeys(caption);
    if (!parsed) return ctx.reply("Send a .txt with caption /addkeys SKU, or an asset with /setfile SKU [nowm]");
    const content = await deps.tg.downloadFile(doc.file_id, MAX_KEY_FILE_BYTES);
    await ctx.reply(await runAddKeys(db, cfg.keysEncryptionKey, parsed.sku, content.split(/\r?\n/)));
    deps.onQueued();
    await ctx.deleteMessage().catch(() => undefined);
  });

  admin.command("credit", async (ctx) => {
    const c = parseCredit(ctx.message.text);
    if (!c) return ctx.reply("Usage: /credit USER_ID AMOUNT_USD [PAYMENT_ID]");
    await ctx.reply(await runCredit(db, c));
    deps.onQueued();
  });

  admin.command(["ban", "unban"], async (ctx) => {
    const id = Number(ctx.match);
    if (!Number.isSafeInteger(id)) return ctx.reply("Usage: /ban USER_ID");
    const ok = await setBanned(db, id, ctx.message.text.startsWith("/ban"));
    await ctx.reply(ok ? "✅ Done" : "User not found");
  });

  // ── Free text: review comments, then the AI assistant ──
  priv.on("message:text", async (ctx, next) => {
    const repliedTo = ctx.message.reply_to_message;
    if (!repliedTo?.from?.is_bot || !COMMENT_PROMPTS.includes(repliedTo.text ?? "")) return next();
    const user = ctx.user!;
    const saved = await addReviewComment(db, user.id, ctx.message.text);
    if (saved) {
      await enqueue("review_comment_notice", { user_id: user.id, sku: saved.product, rating: saved.rating, comment: ctx.message.text.slice(0, 1000) });
      await ctx.reply(t(user.lang).reviewCommentThanks);
    }
  });

  priv.on("message:text", async (ctx, next) => {
    if (!cfg.assistantEnabled || ctx.message.text.startsWith("/")) return next();
    const user = ctx.user!;
    const { assistant_daily_limit } = await getSettings(db);
    if ((await countEventsToday(db, user.id, "assistant")) >= assistant_daily_limit) {
      await ctx.reply(t(user.lang).assistantLimit, { reply_markup: await homeKeyboard(user) });
      return;
    }
    await recordEvent(db, user.id, "assistant");
    await ctx.replyWithChatAction("typing").catch(() => undefined);
    // Answered by the worker: LLM latency must not hold the Telegram webhook open.
    await enqueue("assistant_reply", { user_id: user.id, text: ctx.message.text.slice(0, 800) });
  });

  priv.on("message", (ctx) => showHome(ctx));

  bot.catch((err) => log.error("bot.error", { err: err.error, updateId: err.ctx.update.update_id }));
  return bot;
}
