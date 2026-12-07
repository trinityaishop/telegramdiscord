import { Bot, Context, InlineKeyboard } from "grammy/web";
import type { Db } from "../db/client";
import { issueLoginToken, loginUrl } from "../domain/auth";
import { publishNow, scheduleDrop, setProductAsset, shopProduct, startFlashSale } from "../domain/catalog";
import {
  addPromoter, countEventsToday, formatFunnel, formatPromoterReport, formatSettings, funnelReport, getSettings,
  promoterReport, recordEvent, referralLink, referralStats, setAttribution, setOptOut, updateSetting,
} from "../domain/marketing";
import { listOrders } from "../domain/orders";
import { couponReport, upsertCoupon } from "../domain/coupons";
import { addReviewComment, recordRating } from "../domain/reviews";
import { claimFreeSample, getFreeSample, hasClaimed } from "../domain/samples";
import { descriptionOf, titleOf, type User } from "../domain/types";
import { getBalanceCents, setLang, upsertUser } from "../domain/users";
import { getMembership, isVipActive } from "../domain/vip";
import { t } from "../i18n";
import type { Logger } from "../lib/log";
import { formatUsd } from "../lib/money";
import { escapeHtml } from "../lib/security";
import { EKLAS_PAGE_SIZE, EklasCatalogError, eklasRetailStars, listEklasProducts } from "../suppliers/eklas";
import type { TelegramGateway } from "../telegram/gateway";
import {
  ADMIN_HELP, adminTry, parseAddKeys, parseCredit, parseCoupon, parseDays, parseFlash, parsePromo, parseSetFile,
  runAddKeys, runCredit, runProduct, setBanned, statsReport, stockReport,
} from "./admin";
import { decideVipJoin } from "./join";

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
  eklasApiKey?: string;
}

export interface BotDeps {
  db: Db;
  tg: TelegramGateway;
  log: Logger;
  cfg: BotConfig;
  /** Called after anything that enqueues jobs, so they run immediately. */
  onQueued: () => void;
}

type Ctx = Context & { user?: User };

const MAX_KEY_FILE_BYTES = 2 * 1024 * 1024;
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
      .url(tx.btnShop, await link(user.id, "/")).row()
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
    const kb = new InlineKeyboard().url(active ? tx.vipManage : tx.vipJoin, await link(user.id, "/vip")).row().text("⬅️", "home");
    await ctx.reply(active ? tx.vipActive(m!.expires_at, m!.auto_renew) : tx.vipInactive, { parse_mode: "HTML", reply_markup: kb });
  }

  async function showOrders(ctx: Ctx) {
    const user = ctx.user!;
    const tx = t(user.lang);
    const orders = (await listOrders(db, user.id, 10)).filter((o) => !o.parent_order_id).slice(0, 5);
    const body = orders.length
      ? `${tx.ordersHeader}\n\n${orders.map((o) => `• ${escapeHtml(titleOf(o, user.lang))} — ${formatUsd(o.price_cents)} ${o.status === "delivered" ? "✅" : "⏳"}`).join("\n")}`
      : tx.ordersEmpty;
    const kb = new InlineKeyboard().url(tx.ordersAll, await link(user.id, "/orders")).row().text("⬅️", "home");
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

  async function showProduct(ctx: Ctx, sku: string) {
    const user = ctx.user!;
    const p = await shopProduct(db, user.id, sku); // personalised price; hidden if VIP-only and user isn't VIP
    if (!p) return showHome(ctx);
    const tx = t(user.lang);
    const price = p.on_sale ? `<s>${formatUsd(p.base_price_cents)}</s> <b>${formatUsd(p.price_cents)}</b>` : `<b>${formatUsd(p.price_cents)}</b>`;
    const proof = p.rating_count ? `\n${p.rating_avg}★ (${p.rating_count})` : "";
    const kb = new InlineKeyboard().url(`${tx.btnViewProduct} · ${formatUsd(p.price_cents)}`, await link(user.id, `/product/${encodeURIComponent(p.sku)}`));
    await ctx.reply(`<b>${escapeHtml(titleOf(p, user.lang))}</b>\n\n${escapeHtml(descriptionOf(p, user.lang))}\n\n${price}${proof}`, { parse_mode: "HTML", reply_markup: kb });
  }

  const priv = bot.chatType("private");

  // Deep links: r_<id> referral · c_<code> promoter · src_<x> traffic source ·
  // p_<sku> product (from channel posts) · vip · topup
  priv.command("start", async (ctx) => {
    const payload = ctx.match?.trim() ?? "";
    await setAttribution(db, ctx.user!.id, payload);
    await recordEvent(db, ctx.user!.id, "start");
    if (payload.startsWith("p_")) return showProduct(ctx, payload.slice(2));
    if (payload === "vip") return showVip(ctx);
    if (payload === "topup") return showBalance(ctx);
    if (payload === "free") return showFreeSample(ctx);
    await showHome(ctx);
  });
  priv.command(["shop", "menu"], (ctx) => showHome(ctx));
  priv.command("balance", (ctx) => showBalance(ctx));
  priv.command("vip", (ctx) => showVip(ctx));
  priv.command("orders", (ctx) => showOrders(ctx));
  priv.command("invite", (ctx) => showInvite(ctx));
  priv.command("free", (ctx) => showFreeSample(ctx));
  priv.command("stop", async (ctx) => { await setOptOut(db, ctx.user!.id, true); await ctx.reply(t(ctx.user!.lang).optedOut); });
  priv.command("offers", async (ctx) => { await setOptOut(db, ctx.user!.id, false); await ctx.reply(t(ctx.user!.lang).optedIn); });

  bot.callbackQuery("home", async (ctx) => { await ctx.answerCallbackQuery(); await showHome(ctx, true); });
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

  // ── Admin ──
  const admin = priv.filter(isAdmin);
  const html = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
  admin.command("admin", (ctx) => ctx.reply(ADMIN_HELP, html));
  admin.command("eklas", async (ctx) => {
    if (!cfg.eklasApiKey) return ctx.reply("Eklas is not connected. Set EKLAS_API_KEY as a Cloudflare Worker secret.");
    const [first, ...rest] = ctx.match.trim().split(/\s+/);
    const hasPage = /^\d+$/.test(first);
    const page = hasPage ? Number(first) : 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
      return ctx.reply("Usage: /eklas [page] [search]");
    }
    const search = (hasPage ? rest.join(" ") : ctx.match.trim()).slice(0, 100);
    try {
      const { data, meta } = await listEklasProducts(cfg.eklasApiKey, page, search);
      if (data.length === 0) return ctx.reply("No in-stock products on this page.");
      const lines = data.map((item) => {
        const currency = item.currency.slice(0, 12);
        const cost = item.price.toFixed(2);
        const target = currency === "USDT"
          ? ` → ${eklasRetailStars(item.price)} Stars retail`
          : "";
        return `#${item.id} · ${item.name.slice(0, 120)} · ${cost} ${currency}${target} · ${item.delivery}`;
      });
      const pages = Math.max(1, Math.ceil(meta.total / EKLAS_PAGE_SIZE));
      const next = page < pages ? `
Next: /eklas ${page + 1}${search ? " " + search : ""}` : "";
      return ctx.reply(`Eklas supplier catalog · page ${page}/${pages}\nSupplier costs and 5× retail prices in Stars\n\n${lines.join("\n")}${next}`);
    } catch (error) {
      const reason = error instanceof EklasCatalogError ? error.reason : "unexpected";
      const status = error instanceof EklasCatalogError ? error.status : undefined;
      log.warn("eklas.catalog_failed", { reason, status });
      if (status === 401 || status === 403) {
        return ctx.reply(`Eklas denied catalog access (HTTP ${status}). Check the key and its access restrictions.`);
      }
      const detail = status ? `HTTP ${status}` : reason.replace("_", " ");
      return ctx.reply(`Eklas catalog unavailable (${detail}). Please try again shortly.`);
    }
  });
  admin.command("stats", async (ctx) => ctx.reply(await statsReport(db), html));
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
