import { getOrderForDelivery, markDelivered } from "../domain/orders";
import { communityCopy } from "../domain/community-copy";
import { titleOf, type Payment } from "../domain/types";
import { getBalanceCents } from "../domain/users";
import { getMembership, isVipActive } from "../domain/vip";
import { snowflakeOf } from "../discord/users";
import { DiscordUnreachableError, linkButtons, type DiscordButton, type DiscordGateway } from "../discord/rest";
import type { DiscordConfig } from "../server/container";
import { issueLoginToken, loginUrl } from "../domain/auth";
import { shopProducts } from "../domain/catalog";
import { alsoBought } from "../domain/catalog";
import { t } from "../i18n";
import { formatUsd } from "../lib/money";
import { decryptSecret } from "../lib/security";
import { watermarkPdf } from "../lib/watermark";
import { htmlToMarkdown } from "../discord/format";
import { langOf, num, str, type JobHandler, type WorkerDeps } from "./common";

// Discord delivery/notify/VIP handlers — the Discord counterparts of the
// Telegram handlers. Selected per job by the user's platform (see dispatch.ts).
// Markdown here, not HTML; VIP is a role grant/revoke, not a channel.

type DiscordDeps = WorkerDeps & { discord: DiscordConfig };

function requireDiscord(deps: WorkerDeps): DiscordDeps {
  if (!deps.discord) throw new Error("discord not configured but a discord job was dispatched");
  return deps as DiscordDeps;
}

/** A DM to a user who closed DMs or left every shared server: nothing to retry. */
async function tolerateDm(deps: WorkerDeps, userId: number, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof DiscordUnreachableError)) throw err;
    deps.log.warn("discord.user_unreachable", { userId, reason: err.message });
  }
}

async function webLink(deps: WorkerDeps, userId: number, path: string): Promise<string> {
  return loginUrl(deps.cfg.appUrl, await issueLoginToken(deps.db, userId), path);
}


// Buyers earn visible status in the server. Best effort on purpose: a role failure (missing
// permission, role above the bot) must never undo or retry a delivery that already succeeded.
export const TOP_BUYER_ORDERS = 5;
async function grantBuyerRoles(deps: DiscordDeps, userId: number, snowflake: string): Promise<void> {
  const { guildId, buyerRoleId, topBuyerRoleId, gateway } = deps.discord;
  if (!guildId || (!buyerRoleId && !topBuyerRoleId)) return;
  try {
    const [{ n }] = await deps.db.query<{ n: number }>(
      "select count(*)::int as n from orders where user_id = $1 and status = 'delivered' and parent_order_id is null", [userId]);
    if (buyerRoleId) await gateway.grantRole(guildId, snowflake, buyerRoleId);
    if (topBuyerRoleId && n >= TOP_BUYER_ORDERS) await gateway.grantRole(guildId, snowflake, topBuyerRoleId);
  } catch (err) {
    deps.log.warn("discord.buyer_role_failed", { userId, err: String(err) });
  }
}

export const discordHandlers: Record<string, JobHandler> = {
  async admin_credit_notice(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const userId = num(p.user_id, "user_id");
    const snowflake = await snowflakeOf(deps.db, userId);
    if (!snowflake) return;
    const lang = await langOf(deps.db, userId);
    const balance = await getBalanceCents(deps.db, userId);
    await tolerateDm(deps, userId, () => deps.discord.gateway.dm(snowflake, htmlToMarkdown(t(lang).topupCredited(num(p.cents, "cents"), balance))));
  },

  async referral_reward(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const userId = num(p.user_id, "user_id");
    const snowflake = await snowflakeOf(deps.db, userId);
    if (!snowflake) return;
    const lang = await langOf(deps.db, userId);
    await tolerateDm(deps, userId, () => deps.discord.gateway.dm(snowflake, htmlToMarkdown(t(lang).referralReward(num(p.cents, "cents")))));
  },

  async vip_reminder(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const userId = num(p.user_id, "user_id");
    const snowflake = await snowflakeOf(deps.db, userId);
    if (!snowflake) return;
    const lang = await langOf(deps.db, userId);
    const body = htmlToMarkdown(t(lang).vipReminder(new Date(str(p.expires_at, "expires_at")), Boolean(p.auto_renew)));
    await tolerateDm(deps, userId, () => deps.discord.gateway.dm(snowflake, `${body}\n${t(lang).vipManage}: \`/vip\``));
  },

  /** Rating buttons go out as a DM; clicks come back as component interactions "rv:<orderId>:<n>". */
  async review_request(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const orderId = str(p.order_id, "order_id");
    const [row] = await deps.db.query<{ user_id: number; title_en: string; title_es: string; reviewed: boolean }>(
      `select o.user_id, pr.title_en, pr.title_es,
              exists (select 1 from reviews r where r.order_id = o.id) as reviewed
         from orders o join products pr on pr.id = o.product_id where o.id = $1`,
      [orderId],
    );
    if (!row || row.reviewed) return;
    const snowflake = await snowflakeOf(deps.db, row.user_id);
    if (!snowflake) return;
    const lang = await langOf(deps.db, row.user_id);
    const title = titleOf(row, lang);
    const buttons: DiscordButton[] = [1, 2, 3, 4, 5].map((n) => ({ type: 2, style: 1, label: `${n}⭐`, custom_id: `rv:${orderId}:${n}` }));
    await tolerateDm(deps, row.user_id, () =>
      deps.discord.gateway.dm(snowflake, htmlToMarkdown(t(lang).reviewAsk(title)), [{ type: 1, components: buttons }]),
    );
  },

  async deliver_order(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const g: DiscordGateway = deps.discord.gateway;
    const order = await getOrderForDelivery(deps.db, str(p.order_id, "order_id"));
    if (!order) return;
    if (order.status === "delivered" && !p.redelivery) return;
    if (order.kind === "bundle") {
      await deps.db.query(
        `select enqueue_job('deliver_order', jsonb_build_object('order_id', id, 'redelivery', true),
                            'redeliver:' || id || ':' || to_char(now(), 'YYYYMMDDHH24MI'))
           from orders where parent_order_id = $1`,
        [order.id],
      );
      return;
    }
    const snowflake = order.ext_id;
    if (!snowflake) throw new Error(`discord user ${order.user_id} has no snowflake`);
    const tx = t(order.lang);
    const title = titleOf(order, order.lang);

    await tolerateDm(deps, order.user_id, async () => {
      if (order.kind === "key") {
        if (!order.secret_enc) throw new Error(`order ${order.id} has no key`);
        const key = decryptSecret(order.secret_enc, deps.cfg.keysEncryptionKey);
        await g.dm(snowflake, `✅ **${title}**\n\`\`\`\n${key}\n\`\`\`\nSaved in \`/orders\`.`);
      } else if (order.kind === "file") {
        if (!order.asset_file_id) throw new Error(`file product ${order.sku} has no asset`);
        // We hold the master as a Telegram file_id; fetch via the Telegram gateway
        // (same backend), watermark if PDF, and deliver as a Discord DM attachment.
        const name = order.asset_name || `${order.sku}.file`;
        const raw = await deps.tg.downloadBinary(order.asset_file_id, 25 * 1024 * 1024);
        const bytes = order.is_pdf && order.watermark
          ? await watermarkPdf(raw, `@${order.username ?? "user"} · id${order.user_id} · not for redistribution`)
          : raw;
        await g.dmFile(snowflake, name, bytes, `✅ **${title}** — ${htmlToMarkdown(tx.fileDeliveredPlain(""))}`);
      } else {
        // course: Discord has no channel-invite equivalent here; point to the web.
        const link = await webLink(deps, order.user_id, "/orders");
        await g.dm(snowflake, `✅ **${title}** — open your course access from the shop.`, linkButtons([{ label: "Open", url: link }]));
      }
    });
    await markDelivered(deps.db, order.id);
    await grantBuyerRoles(deps, order.user_id, snowflake);
    deps.log.info("discord.deliver_done", { orderId: order.id, userId: order.user_id, kind: order.kind });
  },

  async notify_topup(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const [pay] = await deps.db.query<Payment>("select * from payments where id = $1", [str(p.payment_id, "payment_id")]);
    if (!pay) return;
    const snowflake = await snowflakeOf(deps.db, pay.user_id);
    if (!snowflake) return;
    const [{ lang }] = await deps.db.query<{ lang: "en" | "es" }>("select lang from users where id = $1", [pay.user_id]);
    const balance = await getBalanceCents(deps.db, pay.user_id);
    const bonus = Number(p.bonus_cents ?? 0);
    await tolerateDm(deps, pay.user_id, () => deps.discord.gateway.dm(snowflake, htmlToMarkdown(t(lang).topupCredited(pay.price_cents, balance, bonus))));
  },

  async giveaway_win(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const userId = num(p.user_id, "user_id");
    const snowflake = await snowflakeOf(deps.db, userId);
    if (!snowflake) return;
    const lang = await langOf(deps.db, userId);
    await tolerateDm(deps, userId, () => deps.discord.gateway.dm(snowflake, htmlToMarkdown(communityCopy.giveawayWin(lang, str(p.title, "title"), num(p.prize_cents, "prize_cents")))));
  },

  async request_done(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const userId = num(p.user_id, "user_id");
    const snowflake = await snowflakeOf(deps.db, userId);
    if (!snowflake) return;
    const lang = await langOf(deps.db, userId);
    await tolerateDm(deps, userId, () => deps.discord.gateway.dm(snowflake, htmlToMarkdown(communityCopy.requestDone(lang, str(p.body, "body")))));
  },

  async vip_activated(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const userId = num(p.user_id, "user_id");
    const snowflake = await snowflakeOf(deps.db, userId);
    if (!snowflake) return;
    const [{ lang }] = await deps.db.query<{ lang: "en" | "es" }>("select lang from users where id = $1", [userId]);
    const until = new Date(str(p.expires_at, "expires_at"));
    // Grant the VIP role (idempotent on Discord's side).
    if (deps.discord.guildId && deps.discord.vipRoleId) {
      await deps.discord.gateway.grantRole(deps.discord.guildId, snowflake, deps.discord.vipRoleId).catch((err: unknown) => {
        deps.log.error("discord.grant_role_failed", { userId, err });
        throw err; // retry via the worker
      });
    }
    await tolerateDm(deps, userId, () => deps.discord.gateway.dm(snowflake, htmlToMarkdown(p.renewal ? t(lang).vipRenewed(until) : t(lang).vipWelcome(until, ""))));
  },

  async vip_kick(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const userId = num(p.user_id, "user_id");
    if (isVipActive(await getMembership(deps.db, userId))) return; // renewed meanwhile
    const snowflake = await snowflakeOf(deps.db, userId);
    if (!snowflake) return;
    if (deps.discord.guildId && deps.discord.vipRoleId) {
      await deps.discord.gateway.revokeRole(deps.discord.guildId, snowflake, deps.discord.vipRoleId);
    }
    const [{ lang }] = await deps.db.query<{ lang: "en" | "es" }>("select lang from users where id = $1", [userId]);
    await tolerateDm(deps, userId, () => deps.discord.gateway.dm(snowflake, htmlToMarkdown(t(lang).vipExpired)));
    deps.log.info("discord.vip_removed", { userId });
  },

  async upsell(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const [order] = await deps.db.query<{ user_id: number; product_id: string; parent_order_id: string | null }>(
      "select user_id, product_id, parent_order_id from orders where id = $1", [str(p.order_id, "order_id")]);
    if (!order || order.parent_order_id) return;
    const [u] = await deps.db.query<{ marketing_opt_out: boolean; banned: boolean; lang: "en" | "es" }>(
      "select marketing_opt_out, banned, lang from users where id = $1", [order.user_id]);
    if (!u || u.banned || u.marketing_opt_out) return;
    const snowflake = await snowflakeOf(deps.db, order.user_id);
    if (!snowflake) return;
    const related = await alsoBought(deps.db, order.user_id, order.product_id, 2);
    if (related.length === 0) return;
    const buttons: { label: string; url: string }[] = [];
    for (const prod of related) buttons.push({ label: `${titleOf(prod, u.lang).slice(0, 30)} · ${formatUsd(prod.price_cents)}`, url: await webLink(deps, order.user_id, `/product/${encodeURIComponent(prod.sku)}`) });
    await tolerateDm(deps, order.user_id, () => deps.discord.gateway.dm(snowflake, htmlToMarkdown(t(u.lang).upsellHeader), linkButtons(buttons)));
  },

  async nudge(p, baseDeps) {
    const deps = requireDiscord(baseDeps);
    const userId = num(p.user_id, "user_id");
    const kind = str(p.kind, "kind");
    const [u] = await deps.db.query<{ marketing_opt_out: boolean; banned: boolean; lang: "en" | "es" }>(
      "select marketing_opt_out, banned, lang from users where id = $1", [userId]);
    if (!u || u.banned || (u.marketing_opt_out && kind !== "restock")) return;
    const snowflake = await snowflakeOf(deps.db, userId);
    if (!snowflake) return;
    const tx = t(u.lang);
    let text: string;
    const buttons: { label: string; url: string }[] = [];
    if (kind === "winback") {
      const [{ next_topup_bonus_percent: pct }] = await deps.db.query<{ next_topup_bonus_percent: number }>("select next_topup_bonus_percent from users where id = $1", [userId]);
      if (pct <= 0) return;
      text = tx.nudgeWinback(pct);
      buttons.push({ label: tx.btnTopupNow, url: await webLink(deps, userId, "/wallet") });
    } else {
      const product = (await shopProducts(deps.db, userId)).find((x) => x.id === str(p.product_id, "product_id"));
      if (!product || (product.available !== null && product.available <= 0)) return;
      const title = titleOf(product, u.lang);
      text = kind === "restock" ? tx.nudgeRestock(title)
        : kind === "flash" ? tx.nudgeFlash(title, formatUsd(product.price_cents), "")
        : tx.nudgeViewedReady(title, formatUsd(product.price_cents));
      buttons.push({ label: tx.btnBuyNow, url: await webLink(deps, userId, `/product/${encodeURIComponent(product.sku)}`) });
    }
    await tolerateDm(deps, userId, () => deps.discord.gateway.dm(snowflake, htmlToMarkdown(text), buttons.length ? linkButtons(buttons) : undefined));
  },
};
