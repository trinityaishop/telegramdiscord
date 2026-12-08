import { pruneAuthData } from "../../../domain/auth";
import { recordBeat } from "../../../domain/heartbeat";
import { runMarketingTick } from "../../../domain/marketing";
import { processVipExpiries } from "../../../domain/vip";
import { runWorker } from "../../../jobs/worker";
import { createLogger } from "../../../lib/log";
import { safeEqual } from "../../../lib/security";
import { container, workerDeps } from "../../../server/container";

export const maxDuration = 60;

// Safety net + scheduled work. Vercel Cron calls this with
// "Authorization: Bearer $CRON_SECRET"; any other caller gets 401.
export async function GET(req: Request) {
  const c = container();
  if (!safeEqual(req.headers.get("authorization") ?? "", `Bearer ${c.cfg.CRON_SECRET}`)) {
    return new Response("unauthorized", { status: 401 });
  }
  const log = createLogger({ source: "cron" });
  const vip = await processVipExpiries(c.db, log);
  const marketing = await runMarketingTick(c.db);
  const worker = await runWorker(workerDeps(log), { deadlineMs: 45_000 });
  await pruneAuthData(c.db);
  const drift = await c.db.query("select * from reconcile_wallets()");
  if (drift.length) log.error("ledger.drift", { users: drift });
  await recordBeat(c.db);
  log.info("cron.tick", { vip, marketing, worker, ledgerDrift: drift.length });
  return Response.json({ vip, marketing, worker, ledgerDrift: drift.length });
}
