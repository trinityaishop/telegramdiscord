import { after } from "next/server";
import { createLogger } from "../../../../lib/log";
import { handlePaymentWebhook } from "../../../../payments/topups";
import { container, drainQueue } from "../../../../server/container";

const MAX_BODY_BYTES = 64 * 1024;

// Crypto Pay (@CryptoBot) deposit webhook. Separate route so each provider is
// verified with its own signature scheme, but both share the same settlement
// logic in handlePaymentWebhook.
export async function POST(req: Request) {
  const log = createLogger({ source: "cryptobot_webhook" });
  const c = container();
  const provider = c.providers.cryptobot;
  if (!provider) return new Response("cryptobot disabled", { status: 404 });
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return new Response("too large", { status: 413 });
  try {
    const result = await handlePaymentWebhook(c.db, provider, log, raw, req.headers, { underpayTolerance: c.topupCfg.underpayTolerance });
    if (result.outcome === "credited" || result.outcome === "review") after(() => drainQueue(log));
    return Response.json({ outcome: result.outcome }, { status: result.http });
  } catch (err) {
    log.error("cryptobot.webhook_error", { err });
    return new Response("retry", { status: 500 });
  }
}
