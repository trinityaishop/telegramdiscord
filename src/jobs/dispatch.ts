import type { Db } from "../db/client";
import { discordHandlers } from "./discord";
import { growthHandlers } from "./growth";
import { coreHandlers } from "./handlers";
import { supplierHandlers } from "./supplier";
import type { JobHandler, WorkerDeps } from "./common";

// One registry, platform-aware. Jobs that message a specific user are routed to
// that user's platform (Telegram → existing handlers, Discord → discord.ts);
// platform-neutral jobs (stock checks, payment review, Telegram channel posts)
// always run on the core handlers.

// Platform-neutral supplier jobs check each buyer's platform inside the handler.
const modules: Record<string, JobHandler>[] = [coreHandlers, growthHandlers, supplierHandlers];
const seen = new Set<string>();
for (const m of modules) for (const kind of Object.keys(m)) {
  if (seen.has(kind)) throw new Error(`duplicate job handlers: ${kind}`);
  seen.add(kind);
}
const telegramHandlers: Record<string, JobHandler> = Object.assign({}, ...modules);

// Jobs targeting one user. Value = how to find that user's platform from the payload.
type Locator = (db: Db, payload: Record<string, unknown>) => Promise<"telegram" | "discord" | null>;

const byUserId: Locator = async (db, p) => {
  const [r] = await db.query<{ platform: "telegram" | "discord" }>("select platform from users where id = $1", [p.user_id]);
  return r?.platform ?? null;
};
const byOrder: Locator = async (db, p) => {
  const [r] = await db.query<{ platform: "telegram" | "discord" }>(
    "select u.platform from orders o join users u on u.id = o.user_id where o.id = $1", [p.order_id]);
  return r?.platform ?? null;
};
const byPayment: Locator = async (db, p) => {
  const [r] = await db.query<{ platform: "telegram" | "discord" }>(
    "select u.platform from payments pm join users u on u.id = pm.user_id where pm.id = $1", [p.payment_id]);
  return r?.platform ?? null;
};

const PER_USER: Record<string, Locator> = {
  deliver_order: byOrder,
  notify_topup: byPayment,
  vip_activated: byUserId,
  vip_kick: byUserId,
  vip_reminder: byUserId,
  nudge: byUserId,
  upsell: byOrder,
  referral_reward: byUserId,
  admin_credit_notice: byUserId,
  review_request: byOrder,
  assistant_reply: byUserId,
  giveaway_win: byUserId,
  request_done: byUserId,
};

export function buildHandlers(): Record<string, JobHandler> {
  const out: Record<string, JobHandler> = { ...telegramHandlers };
  for (const [kind, locate] of Object.entries(PER_USER)) {
    const telegram = telegramHandlers[kind];
    out[kind] = async (payload, deps: WorkerDeps) => {
      const platform = await locate(deps.db, payload);
      if (platform === "discord") {
        if (!deps.discord) return deps.log.warn("job.discord_unconfigured", { kind });
        const handler = discordHandlers[kind];
        if (!handler) return deps.log.info("job.no_discord_handler", { kind }); // nothing to do for Discord
        return handler(payload, deps);
      }
      if (telegram) return telegram(payload, deps);
      throw new Error(`no handler for job kind "${kind}"`);
    };
  }
  return out;
}

export const handlers = buildHandlers();
