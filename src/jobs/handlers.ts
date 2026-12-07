import { InlineKeyboard } from "grammy/web";
import { getOrderForDelivery, markDelivered } from "../domain/orders";
import { titleOf, type Payment } from "../domain/types";
import { getBalanceCents } from "../domain/users";
import { getMembership, isVipActive } from "../domain/vip";
import { t } from "../i18n";
import { formatUsd } from "../lib/money";
import { decryptSecret, escapeHtml } from "../lib/security";
import { watermarkPdf } from "../lib/watermark";
import { PermanentTelegramError } from "../telegram/gateway";
import { alertAdmins, langOf, num, str, tolerateBlocked, type JobHandler } from "./common";

// Core commerce jobs: delivery, receipts, VIP lifecycle, stock and payment alerts.

export const coreHandlers: Record<string, JobHandler> = {
  async deliver_order(p, deps) {
    const order = await getOrderForDelivery(deps.db, str(p.order_id, "order_id"));
    if (!order) return deps.log.warn("deliver.order_missing", { orderId: p.order_id });
    if (order.status === "delivered" && !p.redelivery) return;
    if (order.kind === "bundle") {
      // A bundle parent has nothing to send itself; re-deliver its children.
      await deps.db.query(
        `select enqueue_job('deliver_order', jsonb_build_object('order_id', id, 'redelivery', true),
                            'redeliver:' || id || ':' || to_char(now(), 'YYYYMMDDHH24MI'))
           from orders where parent_order_id = $1`,
        [order.id],
      );
      return;
    }
    const tx = t(order.lang);
    const title = escapeHtml(titleOf(order, order.lang));

    if (order.kind === "file") {
      // Downloadable asset. PDFs are watermarked per buyer before sending so a
      // leaked copy is traceable; everything else is re-sent by its file_id.
      if (!order.asset_file_id) throw new Error(`file product ${order.sku} has no asset`);
      const name = order.asset_name || `${order.sku}.file`;
      await tolerateBlocked(deps, order.user_id, async () => {
        if (order.is_pdf && order.watermark) {
          const raw = await deps.tg.downloadBinary(order.asset_file_id!, 25 * 1024 * 1024);
          const label = `@${order.username ?? "user"} · id${order.user_id} · not for redistribution`;
          const stamped = await watermarkPdf(raw, label);
          await deps.tg.sendDocument(order.user_id, name, stamped, tx.fileDelivered(title));
        } else {
          await deps.tg.sendDocumentById(order.user_id, order.asset_file_id!, tx.fileDeliveredPlain(title));
        }
      });
      await markDelivered(deps.db, order.id);
      deps.log.info("deliver.done", { orderId: order.id, userId: order.user_id, kind: "file" });
      return;
    }

    let message: string;
    if (order.kind === "key") {
      if (!order.secret_enc) throw new Error(`order ${order.id} has no key attached`);
      message = tx.keyDelivered(title, escapeHtml(decryptSecret(order.secret_enc, deps.cfg.keysEncryptionKey)));
    } else {
      if (!order.course_chat_id) throw new Error(`course product ${order.sku} has no course_chat_id`);
      // Single-use link: a forwarded link is worthless after the buyer joins.
      const link = await deps.tg.createInviteLink(order.course_chat_id, {
        name: `order-${order.id.slice(0, 8)}`, memberLimit: 1, expiresInSec: 86_400,
      });
      message = tx.courseDelivered(title, link);
    }
    await tolerateBlocked(deps, order.user_id, () => deps.tg.send(order.user_id, message));
    await markDelivered(deps.db, order.id);
    deps.log.info("deliver.done", { orderId: order.id, userId: order.user_id, kind: order.kind });
  },

  async notify_topup(p, deps) {
    const [pay] = await deps.db.query<Payment>("select * from payments where id = $1", [str(p.payment_id, "payment_id")]);
    if (!pay) return;
    const lang = await langOf(deps.db, pay.user_id);
    const balance = await getBalanceCents(deps.db, pay.user_id);
    const bonus = Number(p.bonus_cents ?? 0);
    await tolerateBlocked(deps, pay.user_id, () => deps.tg.send(pay.user_id, t(lang).topupCredited(pay.price_cents, balance, bonus)));
  },

  async admin_credit_notice(p, deps) {
    const userId = num(p.user_id, "user_id");
    const lang = await langOf(deps.db, userId);
    const balance = await getBalanceCents(deps.db, userId);
    await tolerateBlocked(deps, userId, () => deps.tg.send(userId, t(lang).topupCredited(num(p.cents, "cents"), balance)));
  },

  async vip_activated(p, deps) {
    const userId = num(p.user_id, "user_id");
    const until = new Date(str(p.expires_at, "expires_at"));
    const lang = await langOf(deps.db, userId);
    if (p.renewal) {
      return tolerateBlocked(deps, userId, () => deps.tg.send(userId, t(lang).vipRenewed(until)));
    }
    // Join-request link: even if forwarded, only active members get approved (see bot join handler).
    const link = await deps.tg.createInviteLink(deps.cfg.vipChannelId, {
      name: `vip-${userId}`, joinRequest: true, expiresInSec: 7 * 86_400,
    });
    await tolerateBlocked(deps, userId, () => deps.tg.send(userId, t(lang).vipWelcome(until, link)));
  },

  async vip_reminder(p, deps) {
    const userId = num(p.user_id, "user_id");
    const lang = await langOf(deps.db, userId);
    const kb = new InlineKeyboard().url(t(lang).vipManage, `https://t.me/${deps.cfg.botUsername}?start=vip`);
    await tolerateBlocked(deps, userId, () =>
      deps.tg.send(userId, t(lang).vipReminder(new Date(str(p.expires_at, "expires_at")), Boolean(p.auto_renew)), kb),
    );
  },

  async vip_kick(p, deps) {
    const userId = num(p.user_id, "user_id");
    // A renewal may have landed between enqueue and execution — never kick an active member.
    if (isVipActive(await getMembership(deps.db, userId))) return;
    try {
      await deps.tg.removeFromChat(deps.cfg.vipChannelId, userId);
    } catch (err) {
      if (!(err instanceof PermanentTelegramError)) throw err; // not a member anymore: fine
    }
    const lang = await langOf(deps.db, userId);
    await tolerateBlocked(deps, userId, () => deps.tg.send(userId, t(lang).vipExpired));
    deps.log.info("vip.removed", { userId });
  },

  async low_stock_check(p, deps) {
    const [row] = await deps.db.query<{ sku: string; available: number }>(
      `select p.sku, s.available::int as available from products p join product_stock s on s.product_id = p.id
        where p.id = $1 and p.kind = 'key'`,
      [str(p.product_id, "product_id")],
    );
    if (row && row.available <= deps.cfg.lowStockThreshold) {
      await alertAdmins(deps, `Low stock: <b>${escapeHtml(row.sku)}</b> — ${row.available} keys left.\nRestock: <code>/addkeys ${escapeHtml(row.sku)}</code>`);
    }
  },

  async payment_review(p, deps) {
    const [pay] = await deps.db.query<Payment>("select * from payments where id = $1", [str(p.payment_id, "payment_id")]);
    await alertAdmins(
      deps,
      `Payment needs review: ${escapeHtml(String(p.reason))}\n` +
        `payment <code>${escapeHtml(String(p.payment_id))}</code> · provider <code>${escapeHtml(String(p.provider_payment_id))}</code>\n` +
        `user <code>${pay?.user_id}</code> · invoice ${pay ? formatUsd(pay.price_cents) : "?"} · paid ${escapeHtml(String(p.actually_paid))} ${escapeHtml(String(p.pay_currency))}\n` +
        `Resolve: <code>/credit ${pay?.user_id ?? "USER"} AMOUNT_USD ${escapeHtml(String(p.payment_id))}</code>`,
    );
  },
};
