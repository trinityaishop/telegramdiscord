import { createBot, type BotDeps } from "../src/bot/bot";
import type { Db } from "../src/db/client";
import { ADMIN, FREE_CHANNEL, KEY, log, TOPUP_CFG, VIP_CHANNEL, fakeTelegram } from "./helpers";

// Drives the real bot with a fake Telegram HTTP layer: every API call the bot makes is
// recorded and answered with a minimal success, so handlers run exactly as in production.

export interface ApiCall { method: string; payload: Record<string, any> }

let nextUpdate = 1000;
let nextMessage = 1;

export async function makeBot(db: Db, opts: { starsPerUsd?: number } = {}) {
  const calls: ApiCall[] = [];
  const deps: BotDeps = {
    db, tg: fakeTelegram().tg, log, onQueued: () => {},
    payments: { topup: TOPUP_CFG, starsPerUsd: opts.starsPerUsd ?? 0 },
    cfg: {
      token: "123456:TESTTOKENTESTTOKENTESTTOKENTESTTOKEN", appUrl: "https://shop.test", botUsername: "ShopBot",
      adminIds: [ADMIN], freeChannelId: FREE_CHANNEL, freeChannelUrl: "https://t.me/free", vipChannelId: VIP_CHANNEL,
      supportUsername: "", keysEncryptionKey: KEY, assistantEnabled: false,
    },
  };
  const bot = createBot(deps);
  bot.botInfo = { id: 1, is_bot: true, first_name: "Shop", username: "ShopBot", can_join_groups: false, can_read_all_group_messages: false,
    supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, any> });
    return { ok: true, result: { message_id: nextMessage++, date: 0, chat: { id: 1, type: "private" } } } as never;
  });
  await bot.init();

  const from = (id: number) => ({ id, is_bot: false, first_name: `User${id}`, language_code: "en" });
  return {
    calls,
    say: (userId: number, text: string) => {
      const entities = text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0].length }] : undefined;
      return bot.handleUpdate({
        update_id: nextUpdate++,
        message: { message_id: nextMessage++, date: 0, chat: { id: userId, type: "private" }, from: from(userId), text, entities },
      } as never);
    },
    tap: (userId: number, data: string) => bot.handleUpdate({
      update_id: nextUpdate++,
      callback_query: {
        id: String(nextUpdate), from: from(userId), chat_instance: "x", data,
        message: { message_id: nextMessage++, date: 0, chat: { id: userId, type: "private" } },
      },
    } as never),
    sent: () => calls.filter((c) => c.method === "sendMessage" || c.method === "sendPhoto"),
  };
}
