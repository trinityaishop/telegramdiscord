import { InlineKeyboard } from "grammy/web";
import { answerQuestion } from "../assistant/assistant";
import { issueLoginToken, loginUrl } from "../domain/auth";
import { alsoBought, shopProducts } from "../domain/catalog";
import { descriptionOf, titleOf, type Lang, type Payment, type ShopProduct } from "../domain/types";
import { getBalanceCents, getUser } from "../domain/users";
import { t } from "../i18n";
import { formatUsd } from "../lib/money";
import { escapeHtml } from "../lib/security";
import { htmlToMarkdown } from "../discord/format";
import { buildDigest, formatDigest } from "../domain/digest";
import { communityCopy } from "../domain/community-copy";
import { linkButtons } from "../discord/rest";
import { PermanentTelegramError } from "../telegram/gateway";
import { alertAdmins, langOf, num, str, tolerateBlocked, type JobHandler, type WorkerDeps } from "./common";

// Growth jobs: nudges, referral rewards, review requests, channel posts, AI replies.

const PUBLIC_VIEWER = 0; // no such user → public prices and visibility

async function link(deps: WorkerDeps, userId: number, path: string): Promise<string> {
  return loginUrl(deps.cfg.appUrl, await issueLoginToken(deps.db, userId), path);
}

const productPath = (p: { sku: string }) => `/product/${encodeURIComponent(p.sku)}`;
const deepLink = (deps: WorkerDeps, sku: string) => `https://t.me/${deps.cfg.botUsername}?start=p_${sku}`;

async function viewerProduct(deps: WorkerDeps, userId: number, productId: string): Promise<ShopProduct | null> {
  return (await shopProducts(deps.db, userId)).find((p) => p.id === productId) ?? null;
}

const fmtEnds = (d: Date, lang: Lang) =>
  d.toLocaleString(lang === "es" ? "es-CO" : "en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: "America/Bogota" });

const stars = (n: number) => "⭐".repeat(n);

/**
 * Free-channel posts also go to the Discord announce channel (plain Markdown, one link button).
 * Runs after the Telegram post succeeded, and a Discord failure never retries the Telegram post,
 * so a flaky Discord API can't cause duplicate Telegram posts.
 */
async function mirrorToDiscord(deps: WorkerDeps, html: string, url?: string | null): Promise<void> {
  const d = deps.discord;
  if (!d?.announceChannelId) return;
  const components = url ? linkButtons([{ label: "Open · Abrir", url }]) : undefined;
  try {
    await d.gateway.announce(d.announceChannelId, htmlToMarkdown(html), components);
  } catch (err) {
    deps.log.warn("discord.announce_failed", { err: String(err) });
  }
}

/** Bilingual product card for channels (the audience is mixed). */
function productCaption(p: ShopProduct, header: { es: string; en: string }, extra: { es?: string; en?: string } = {}): string {
  const price = p.on_sale
    ? `<s>${formatUsd(p.base_price_cents)}</s> <b>${formatUsd(p.price_cents)}</b>`
    : `<b>${formatUsd(p.price_cents)}</b>`;
  const proof = [
    p.rating_count ? `${p.rating_avg}★ (${p.rating_count})` : "",
    p.sold_week ? `🔥 ${p.sold_week}` : "",
  ].filter(Boolean).join(" · ");
  return [
    `${header.es} · ${header.en}`,
    "",
    `🇪🇸 <b>${escapeHtml(p.title_es)}</b>\n${escapeHtml(descriptionOf(p, "es"))}${extra.es ? `\n${extra.es}` : ""}`,
    "",
    `🇺🇸 <b>${escapeHtml(p.title_en)}</b>\n${escapeHtml(descriptionOf(p, "en"))}${extra.en ? `\n${extra.en}` : ""}`,
    "",
    `💵 ${price}${proof ? `   ${proof}` : ""}`,
  ].join("\n");
}

export const growthHandlers: Record<string, JobHandler> = {
  async referral_reward(p, deps) {
    const userId = num(p.user_id, "user_id");
    const lang = await langOf(deps.db, userId);
    await tolerateBlocked(deps, userId, () => deps.tg.send(userId, t(lang).referralReward(num(p.cents, "cents"))));
  },

  async nudge(p, deps) {
    const userId = num(p.user_id, "user_id");
    const kind = str(p.kind, "kind");
    const user = await getUser(deps.db, userId);
    if (!user || user.banned) return;
    // Re-checked at send time: they may have opted out after the job was queued.
    // Restock is the exception — the user explicitly asked for it.
    if (user.marketing_opt_out && kind !== "restock") return;
    const tx = t(user.lang);
    const kb = new InlineKeyboard();
    let text: string;

    if (kind === "invoice") {
      const [pay] = await deps.db.query<Payment>("select * from payments where id = $1", [str(p.payment_id, "payment_id")]);
      if (!pay || pay.status !== "waiting" || !pay.invoice_url) return;
      text = tx.nudgeInvoice;
      kb.url(`💳 ${formatUsd(pay.price_cents)}`, pay.invoice_url);
    } else if (kind === "winback") {
      const [{ next_topup_bonus_percent: pct }] = await deps.db.query<{ next_topup_bonus_percent: number }>(
        "select next_topup_bonus_percent from users where id = $1", [userId],
      );
      if (pct <= 0) return;
      text = tx.nudgeWinback(pct);
      kb.url(tx.btnTopupNow, await link(deps, userId, "/wallet"));
    } else {
      const product = await viewerProduct(deps, userId, str(p.product_id, "product_id"));
      if (!product || (product.available !== null && product.available <= 0)) return;
      const title = escapeHtml(titleOf(product, user.lang));
      if (kind === "restock") {
        text = tx.nudgeRestock(title);
      } else if (kind === "flash") {
        if (!product.on_sale || !product.sale_ends_at) return;
        text = tx.nudgeFlash(title, formatUsd(product.price_cents), fmtEnds(product.sale_ends_at, user.lang));
      } else if (kind === "viewed") {
        const balance = await getBalanceCents(deps.db, userId);
        text = balance >= product.price_cents
          ? tx.nudgeViewedReady(title, formatUsd(product.price_cents))
          : tx.nudgeViewedShort(title, formatUsd(product.price_cents - balance));
      } else {
        throw new Error(`unknown nudge kind ${kind}`);
      }
      kb.url(tx.btnBuyNow, await link(deps, userId, productPath(product)));
    }
    if (kind !== "restock") kb.row().text(tx.btnStopOffers, "optout");
    await tolerateBlocked(deps, userId, () => deps.tg.send(userId, text, kb));
    deps.log.info("nudge.sent", { userId, kind });
  },

  async review_request(p, deps) {
    const orderId = str(p.order_id, "order_id");
    const [row] = await deps.db.query<{ user_id: number; title_en: string; title_es: string; lang: Lang; reviewed: boolean }>(
      `select o.user_id, pr.title_en, pr.title_es, u.lang,
              exists (select 1 from reviews r where r.order_id = o.id) as reviewed
         from orders o join products pr on pr.id = o.product_id join users u on u.id = o.user_id
        where o.id = $1`,
      [orderId],
    );
    if (!row || row.reviewed) return;
    const kb = new InlineKeyboard();
    for (let n = 1; n <= 5; n++) kb.text(`${n}⭐`, `rv:${orderId}:${n}`);
    await tolerateBlocked(deps, row.user_id, () =>
      deps.tg.send(row.user_id, t(row.lang).reviewAsk(escapeHtml(titleOf(row, row.lang))), kb),
    );
  },

  /** Announces a giveaway in the free channel (deep link into the bot) and on Discord (an Enter button). */
  async giveaway_announce(p, deps) {
    const id = num(p.giveaway_id, "giveaway_id");
    const [g] = await deps.db.query<{ title: string; prize_cents: number; winners: number; ends_at: Date; status: string }>(
      "select title, prize_cents, winners, ends_at, status from giveaways where id = $1", [id]);
    if (!g || g.status !== "open") return;
    const html = communityCopy.giveawayAnnounce(escapeHtml(g.title), g.prize_cents, g.winners, new Date(g.ends_at));
    await deps.tg.post(deps.cfg.freeChannelId, html, {
      keyboard: new InlineKeyboard().url("🎁 Enter · Participar", `https://t.me/${deps.cfg.botUsername}?start=gw_${id}`),
    });
    const d = deps.discord;
    if (d?.announceChannelId) {
      const button = { type: 2 as const, style: 1 as const, label: "🎁 Enter", custom_id: `gw:${id}` };
      await d.gateway.announce(d.announceChannelId, htmlToMarkdown(html), [{ type: 1, components: [button] }])
        .catch((err: unknown) => deps.log.warn("discord.announce_failed", { err: String(err) }));
    }
  },

  async giveaway_win(p, deps) {
    const userId = num(p.user_id, "user_id");
    const lang = await langOf(deps.db, userId);
    await tolerateBlocked(deps, userId, () => deps.tg.send(userId, communityCopy.giveawayWin(lang, escapeHtml(str(p.title, "title")), num(p.prize_cents, "prize_cents"))));
  },

  async request_done(p, deps) {
    const userId = num(p.user_id, "user_id");
    const lang = await langOf(deps.db, userId);
    await tolerateBlocked(deps, userId, () => deps.tg.send(userId, communityCopy.requestDone(lang, escapeHtml(str(p.body, "body")))));
  },

  /** A new ticket goes to every admin with the exact command to answer it. */
  async ticket_notice(p, deps) {
    const id = num(p.ticket_id, "ticket_id");
    const [row] = await deps.db.query<{ user_id: number; message: string; first_name: string | null }>(
      "select s.user_id, s.message, u.first_name from support_tickets s join users u on u.id = s.user_id where s.id = $1", [id],
    );
    if (!row) return;
    const text = `🆘 <b>Ticket #${id}</b> · ${escapeHtml(row.first_name ?? "user")} (${row.user_id})\n${escapeHtml(row.message)}\n\nAnswer: <code>/reply ${id} your answer</code>`;
    const results = await Promise.allSettled(deps.cfg.adminIds.map((a) => deps.tg.send(a, text)));
    results.forEach((r, i) => r.status === "rejected" && deps.log.error("ticket.notice_failed", { adminId: deps.cfg.adminIds[i], err: r.reason }));
  },

  /** The admin's answer, delivered to the person who opened the ticket. */
  async ticket_reply(p, deps) {
    const id = num(p.ticket_id, "ticket_id");
    const [row] = await deps.db.query<{ user_id: number; reply: string; lang: Lang }>(
      "select s.user_id, s.reply, u.lang from support_tickets s join users u on u.id = s.user_id where s.id = $1 and s.status = 'answered'", [id],
    );
    if (!row) return;
    const head = row.lang === "es" ? `💬 <b>Respuesta a tu ticket #${id}</b>` : `💬 <b>Reply to your ticket #${id}</b>`;
    await tolerateBlocked(deps, row.user_id, () => deps.tg.send(row.user_id, `${head}\n\n${escapeHtml(row.reply)}`));
  },

  /** Morning summary to every admin. Sent via alertAdmins' per-admin tolerance, without the alarm prefix. */
  async admin_digest(_p, deps) {
    const text = formatDigest(await buildDigest(deps.db, deps.cfg.lowStockThreshold));
    const results = await Promise.allSettled(deps.cfg.adminIds.map((id) => deps.tg.send(id, text)));
    results.forEach((r, i) => r.status === "rejected" && deps.log.error("admin.digest_failed", { adminId: deps.cfg.adminIds[i], err: r.reason }));
  },

  /** One welcome per person who joins the free channel. Telegram only lets the bot DM people who already started it. */
  async channel_welcome(p, deps) {
    const userId = num(p.user_id, "user_id");
    const user = await getUser(deps.db, userId);
    if (!user || user.banned) return;
    const text = user.lang === "es"
      ? "🎉 ¡Bienvenido al canal gratis! Toca para tu muestra gratis y la tienda."
      : "🎉 Welcome to the free channel! Tap for your free sample and the shop.";
    const kb = new InlineKeyboard().url(user.lang === "es" ? "🎁 Muestra gratis" : "🎁 Free sample", `https://t.me/${deps.cfg.botUsername}`);
    await tolerateBlocked(deps, userId, () => deps.tg.send(userId, text, kb));
  },

  /** Publishes one admin-scheduled post. Skips it unless it is still scheduled (cancel wins). */
  async channel_custom(p, deps) {
    const postId = str(p.post_id, "post_id");
    // Claim first: only one attempt may move a post from scheduled to sending (see migration 0011).
    const [row] = await deps.db.query<{ channel: "free" | "vip"; body_html: string; image_url: string | null }>(
      "update channel_posts set status = 'sending' where id = $1 and status = 'scheduled' returning channel, body_html, image_url",
      [postId],
    );
    if (!row) return;
    const chatId = row.channel === "vip" ? deps.cfg.vipChannelId : deps.cfg.freeChannelId;
    try {
      await deps.tg.post(chatId, row.body_html, { imageUrl: row.image_url });
    } catch (err) {
      if (err instanceof PermanentTelegramError) {
        // Telegram refused for good (bot removed from channel, bad markup): retrying cannot help.
        await deps.db.query("update channel_posts set status = 'failed', last_error = $2 where id = $1", [postId, err.message.slice(0, 500)]);
        await alertAdmins(deps, `Scheduled channel post ${escapeHtml(postId)} failed: ${escapeHtml(err.message)}`);
        return;
      }
      // Transient: release the claim so the retry can send it.
      await deps.db.query("update channel_posts set status = 'scheduled' where id = $1", [postId]);
      throw err;
    }
    await deps.db.query("update channel_posts set status = 'sent', sent_at = now() where id = $1", [postId]);
    if (row.channel === "free") await mirrorToDiscord(deps, row.body_html);
    deps.log.info("channel_post.sent", { postId, channel: row.channel });
  },

  async channel_post(p, deps) {
    const type = str(p.type, "type");
    const free = deps.cfg.freeChannelId;

    if (type === "review") {
      const [r] = await deps.db.query<{ rating: number; title_en: string; title_es: string; first_name: string | null; product_id: string }>(
        `select r.rating, pr.title_en, pr.title_es, u.first_name, r.product_id
           from reviews r join products pr on pr.id = r.product_id join users u on u.id = r.user_id where r.order_id = $1`,
        [str(p.order_id, "order_id")],
      );
      if (!r) return;
      const product = (await shopProducts(deps.db, PUBLIC_VIEWER)).find((x) => x.id === r.product_id);
      // First name + initial only: social proof without exposing customers.
      const who = r.first_name ? `${escapeHtml(r.first_name.split(" ")[0].slice(0, 20))}.` : "★";
      const html = `${stars(r.rating)}\n<b>${escapeHtml(r.title_es)}</b> · ${escapeHtml(r.title_en)}\n— ${who} ✅ Compra verificada · Verified purchase`;
      const kb = product ? new InlineKeyboard().url(`🛒 ${formatUsd(product.price_cents)}`, deepLink(deps, product.sku)) : undefined;
      await deps.tg.post(free, html, { keyboard: kb });
      await mirrorToDiscord(deps, html);
      return;
    }

    if (type === "daily") {
      // Rotate: least recently featured, in stock, best sellers first.
      const candidates = (await shopProducts(deps.db, PUBLIC_VIEWER)).filter((x) => x.available === null || x.available > 0);
      if (!candidates.length) return;
      const [pick] = await deps.db.query<{ id: string }>(
        `select id from products where id = any($1::uuid[]) order by last_featured_at nulls first, random() limit 1`,
        [candidates.map((c) => c.id)],
      );
      const product = candidates.find((c) => c.id === pick.id)!;
      await deps.db.query("update products set last_featured_at = now() where id = $1", [product.id]);
      const [{ week }] = await deps.db.query<{ week: number }>(
        "select count(*)::int as week from orders where parent_order_id is null and created_at > now() - interval '7 days'",
      );
      const caption = productCaption(product, { es: "🔥 <b>Oferta del día</b>", en: "<b>Deal of the day</b>" },
        week > 0 ? { es: `📦 ${week} pedidos esta semana`, en: `📦 ${week} orders this week` } : {});
      await deps.tg.post(free, caption, {
        keyboard: new InlineKeyboard().url(`🛒 ${formatUsd(product.price_cents)}`, deepLink(deps, product.sku)),
        imageUrl: product.image_url,
      });
      await mirrorToDiscord(deps, caption, `${deps.cfg.appUrl}${productPath(product)}`);
      return;
    }

    // Product-specific posts. The VIP drop renders the product as a VIP sees it (VIP price, not yet public).
    const productId = str(p.product_id, "product_id");
    const [raw] = await deps.db.query<{ public_at: Date; active: boolean }>("select public_at, active from products where id = $1", [productId]);
    if (!raw?.active) return;
    if (type === "vip_drop") {
      const product = (await shopProducts(deps.db, PUBLIC_VIEWER, { asVip: true })).find((x) => x.id === productId);
      if (!product) return;
      const hours = Math.max(0, Math.round((new Date(raw.public_at).getTime() - Date.now()) / 3_600_000));
      const caption = productCaption(product, { es: "👑 <b>Acceso anticipado VIP</b>", en: "<b>VIP early access</b>" },
        { es: `⏳ Público en ${hours}h — compra antes que nadie.`, en: `⏳ Public in ${hours}h — buy before everyone else.` });
      await deps.tg.post(deps.cfg.vipChannelId, caption, {
        keyboard: new InlineKeyboard().url("🛒 Comprar · Buy", deepLink(deps, product.sku)),
        imageUrl: product.image_url,
      });
      return;
    }

    const product = (await shopProducts(deps.db, PUBLIC_VIEWER)).find((x) => x.id === productId);
    if (!product) return; // not public yet (re-scheduled drop) or inactive
    const headers: Record<string, { es: string; en: string }> = {
      new_drop: { es: "🆕 <b>Nuevo lanzamiento</b>", en: "<b>New drop</b>" },
      restock: { es: "🔔 <b>De vuelta en stock</b>", en: "<b>Back in stock</b>" },
      flash: { es: "⚡ <b>Oferta relámpago</b>", en: "<b>Flash sale</b>" },
    };
    const header = headers[type];
    if (!header) throw new Error(`unknown channel_post type ${type}`);
    if (type === "flash" && !product.on_sale) return;
    const extra = type === "flash" && product.sale_ends_at
      ? { es: `⏰ Termina ${fmtEnds(product.sale_ends_at, "es")}`, en: `⏰ Ends ${fmtEnds(product.sale_ends_at, "en")}` }
      : {};
    await deps.tg.post(free, productCaption(product, header, extra), {
      keyboard: new InlineKeyboard().url(`🛒 ${formatUsd(product.price_cents)}`, deepLink(deps, product.sku)),
      imageUrl: product.image_url,
    });
    await mirrorToDiscord(deps, productCaption(product, header, extra), `${deps.cfg.appUrl}${productPath(product)}`);
  },

  async assistant_reply(p, deps) {
    const userId = num(p.user_id, "user_id");
    const lang = await langOf(deps.db, userId);
    const tx = t(lang);
    if (!deps.llm) return;
    try {
      const answer = await answerQuestion(deps.db, deps.llm, userId, lang, str(p.text, "text"));
      const kb = new InlineKeyboard();
      for (const prod of answer.products) {
        kb.url(`🛒 ${titleOf(prod, lang).slice(0, 40)} · ${formatUsd(prod.price_cents)}`, await link(deps, userId, productPath(prod))).row();
      }
      await tolerateBlocked(deps, userId, () => deps.tg.send(userId, escapeHtml(answer.reply), answer.products.length ? kb : undefined));
      deps.log.info("assistant.answered", { userId, recommended: answer.products.map((x) => x.sku) });
    } catch (err) {
      // Chat replies are not retried: a late duplicate answer is worse than an apology now.
      deps.log.error("assistant.failed", { userId, err });
      await tolerateBlocked(deps, userId, () => deps.tg.send(userId, tx.assistantError));
    }
  },

  async upsell(p, deps) {
    // A couple of minutes after a purchase, suggest a complementary product —
    // the moment of highest intent. Respects opt-out and the marketing cap.
    const orderId = str(p.order_id, "order_id");
    const [order] = await deps.db.query<{ user_id: number; product_id: string; parent_order_id: string | null }>(
      "select user_id, product_id, parent_order_id from orders where id = $1",
      [orderId],
    );
    if (!order || order.parent_order_id) return; // skip bundle children
    const user = await getUser(deps.db, order.user_id);
    if (!user || user.banned || user.marketing_opt_out) return;
    const related = await alsoBought(deps.db, order.user_id, order.product_id, 2);
    if (related.length === 0) return;
    const tx = t(user.lang);
    const kb = new InlineKeyboard();
    for (const prod of related) {
      kb.url(`🛒 ${titleOf(prod, user.lang).slice(0, 36)} · ${formatUsd(prod.price_cents)}`, await link(deps, order.user_id, productPath(prod))).row();
    }
    kb.text(tx.btnStopOffers, "optout");
    await tolerateBlocked(deps, order.user_id, () => deps.tg.send(order.user_id, tx.upsellHeader, kb));
    deps.log.info("upsell.sent", { userId: order.user_id, recommended: related.map((x) => x.sku) });
  },

  async review_comment_notice(p, deps) {
    await alertAdmins(deps, `💬 Review comment (${num(p.rating, "rating")}⭐ ${escapeHtml(str(p.sku, "sku"))}) from <code>${num(p.user_id, "user_id")}</code>:\n${escapeHtml(str(p.comment, "comment"))}`);
  },
};
