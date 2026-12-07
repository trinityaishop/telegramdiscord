import { after } from "next/server";
import { webhookCallback } from "grammy/web";
import { createBot } from "../../../bot/bot";
import { createLogger } from "../../../lib/log";
import { container, drainQueue } from "../../../server/container";

let handler: ((req: Request) => Promise<Response>) | undefined;

// Built once per warm instance. grammY verifies X-Telegram-Bot-Api-Secret-Token
// (set when registering the webhook), so forged updates are rejected with 401.
function getHandler() {
  if (handler) return handler;
  const c = container();
  const log = createLogger({ source: "bot" });
  const bot = createBot({
    db: c.db,
    tg: c.tg,
    log,
    onQueued: () => after(() => drainQueue(log)),
    cfg: {
      token: c.cfg.TELEGRAM_BOT_TOKEN,
      appUrl: c.cfg.APP_URL,
      botUsername: c.cfg.TELEGRAM_BOT_USERNAME,
      adminIds: c.cfg.ADMIN_IDS,
      freeChannelId: c.cfg.FREE_CHANNEL_ID,
      freeChannelUrl: c.cfg.FREE_CHANNEL_URL,
      vipChannelId: c.cfg.VIP_CHANNEL_ID,
      supportUsername: c.cfg.SUPPORT_USERNAME,
      keysEncryptionKey: c.cfg.KEYS_ENCRYPTION_KEY,
      assistantEnabled: !!c.llm,
      freeSampleSku: c.cfg.FREE_SAMPLE_SKU,
    },
    payments: { cryptobot: c.providers.cryptobot, topup: c.topupCfg, starsPerUsd: c.cfg.STARS_PER_USD },
  });
  handler = webhookCallback(bot, "std/http", { secretToken: c.cfg.TELEGRAM_WEBHOOK_SECRET, timeoutMilliseconds: 9_000 });
  return handler;
}

export async function POST(req: Request) {
  return getHandler()(req);
}
