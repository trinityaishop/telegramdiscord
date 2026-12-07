import { AnthropicClient, type LlmClient } from "../assistant/llm";
import { createPostgresDb, type Db } from "../db/client";
import { env } from "../config/env";
import type { WorkerDeps } from "../jobs/common";
import { runWorker } from "../jobs/worker";
import { createLogger, type Logger } from "../lib/log";
import { CryptoBotProvider } from "../payments/cryptobot";
import { NowPaymentsProvider } from "../payments/nowpayments";
import type { PaymentProvider } from "../payments/provider";
import { DomainError } from "../db/client";
import { isPaymentMethod, PAYMENT_METHODS, type PaymentMethodId } from "../domain/types";
import type { TopupConfig } from "../payments/topups";
import { createTelegramGateway, type TelegramGateway } from "../telegram/gateway";

// Composition root: the ONLY place that reads env and constructs concrete
// implementations. Everything else receives its dependencies explicitly.
export interface Container {
  db: Db;
  tg: TelegramGateway;
  payments: PaymentProvider;                     // default provider (NOWPayments)
  providers: Record<string, PaymentProvider>;    // keyed by provider name
  llm?: LlmClient;
  topupCfg: TopupConfig;
  workerCfg: WorkerDeps["cfg"];
  cfg: ReturnType<typeof env>;
}

let instance: Container | undefined;

export function container(): Container {
  if (instance) return instance;
  const cfg = env();
  const nowpayments = new NowPaymentsProvider({
    apiKey: cfg.NOWPAYMENTS_API_KEY,
    ipnSecret: cfg.NOWPAYMENTS_IPN_SECRET,
    apiUrl: cfg.NOWPAYMENTS_API_URL,
  });
  const providers: Record<string, PaymentProvider> = { nowpayments };
  if (cfg.CRYPTOBOT_API_TOKEN) {
    providers.cryptobot = new CryptoBotProvider({ apiToken: cfg.CRYPTOBOT_API_TOKEN, apiUrl: cfg.CRYPTOBOT_API_URL });
  }
  instance = {
    cfg,
    db: createPostgresDb(cfg.DATABASE_URL, cfg.DB_POOL_MAX),
    tg: createTelegramGateway(cfg.TELEGRAM_BOT_TOKEN),
    payments: nowpayments,
    providers,
    llm: cfg.ANTHROPIC_API_KEY ? new AnthropicClient({ apiKey: cfg.ANTHROPIC_API_KEY, model: cfg.AI_MODEL }) : undefined,
    topupCfg: {
      appUrl: cfg.APP_URL,
      minCents: cfg.MIN_TOPUP_CENTS,
      maxCents: cfg.MAX_TOPUP_CENTS,
      maxOpenInvoices: cfg.MAX_OPEN_INVOICES,
      cooldownSecs: cfg.TOPUP_COOLDOWN_SECS,
      dailyCapCents: cfg.TOPUP_DAILY_CAP_CENTS,
      underpayTolerance: cfg.UNDERPAY_TOLERANCE,
    },
    workerCfg: {
      keysEncryptionKey: cfg.KEYS_ENCRYPTION_KEY,
      vipChannelId: cfg.VIP_CHANNEL_ID,
      freeChannelId: cfg.FREE_CHANNEL_ID,
      adminIds: cfg.ADMIN_IDS,
      lowStockThreshold: cfg.LOW_STOCK_THRESHOLD,
      appUrl: cfg.APP_URL,
      botUsername: cfg.TELEGRAM_BOT_USERNAME,
    },
  };
  return instance;
}

/** Methods actually available this session (CryptoBot only if its token is set). */
export function enabledMethods(): { id: PaymentMethodId; currency: string; label: string; network: string }[] {
  const c = container();
  return (Object.entries(PAYMENT_METHODS) as [PaymentMethodId, (typeof PAYMENT_METHODS)[PaymentMethodId]][])
    .filter(([, m]) => !m.needsToken || c.providers[m.provider])
    .map(([id, m]) => ({ id, currency: m.currency, label: m.label, network: m.network }));
}

export function resolveMethod(methodId: string): { provider: PaymentProvider; currency: string } {
  if (!isPaymentMethod(methodId)) throw new DomainError("INVALID_INPUT", "unknown payment method");
  const m = PAYMENT_METHODS[methodId];
  const provider = container().providers[m.provider];
  if (!provider) throw new DomainError("INVALID_INPUT", "payment method not available");
  return { provider, currency: m.currency };
}

export function workerDeps(log: Logger): WorkerDeps {
  const c = container();
  return { db: c.db, tg: c.tg, log, llm: c.llm, cfg: c.workerCfg };
}

/**
 * Drain the queue right after a state change (purchase, top-up, VIP) so the
 * buyer gets their key in ~1s instead of waiting for the next cron tick.
 * Failures here are harmless: cron picks up whatever is left.
 */
export async function drainQueue(log: Logger = createLogger({ source: "inline" })): Promise<void> {
  try {
    await runWorker(workerDeps(log), { deadlineMs: 8_000 });
  } catch (err) {
    log.error("worker.inline_failed", { err });
  }
}
