import type { LlmClient } from "../assistant/llm";
import type { DiscordConfig } from "../server/container";
import type { Db } from "../db/client";
import type { Lang } from "../domain/types";
import { getUser } from "../domain/users";
import type { Logger } from "../lib/log";
import { PermanentTelegramError, type TelegramGateway } from "../telegram/gateway";
import type { Fetcher } from "../suppliers/eklas-buyer";

export interface WorkerDeps {
  db: Db;
  tg: TelegramGateway;
  log: Logger;
  /** Optional: without it the AI assistant is simply off. */
  llm?: LlmClient;
  /** Optional: Discord delivery/role gateway, present when Discord is configured. */
  discord?: DiscordConfig;
  /** Test seam for the Eklas HTTP client; production uses the global fetch. */
  supplierFetch?: Fetcher;
  cfg: {
    keysEncryptionKey: string;
    vipChannelId: number;
    freeChannelId: number;
    adminIds: number[];
    lowStockThreshold: number;
    appUrl: string;
    botUsername: string;
    /** Upstream supplier key. Absent means supplied products cannot fulfil. */
    eklasApiKey?: string;
  };
}

export type JobHandler = (payload: Record<string, unknown>, deps: WorkerDeps) => Promise<void>;

export const num = (v: unknown, name: string): number => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`payload.${name} is not an integer`);
  return n;
};

export const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v) throw new Error(`payload.${name} is not a string`);
  return v;
};

export async function alertAdmins(deps: WorkerDeps, html: string): Promise<void> {
  // One unreachable admin must not block alerts to the others.
  const results = await Promise.allSettled(deps.cfg.adminIds.map((id) => deps.tg.send(id, `🚨 ${html}`)));
  results.forEach((r, i) => r.status === "rejected" && deps.log.error("admin.alert_failed", { adminId: deps.cfg.adminIds[i], err: r.reason }));
}

export async function langOf(db: Db, userId: number): Promise<Lang> {
  return (await getUser(db, userId))?.lang ?? "en";
}

/** The user blocked the bot: nothing to retry. Delivery stays available on the web. */
export async function tolerateBlocked(deps: WorkerDeps, userId: number, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof PermanentTelegramError)) throw err;
    deps.log.warn("telegram.user_unreachable", { userId, reason: err.message });
  }
}
