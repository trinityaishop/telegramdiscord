import { after } from "next/server";
import { createLogger } from "../../../../lib/log";
import { handlePaymentWebhook } from "../../../../payments/topups";
import { container, drainQueue } from "../../../../server/container";

const MAX_BODY_BYTES = 64 * 1024;

export async function POST(req: Request) {
  const log = createLogger({ source: "payment_webhook" });
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return new Response("too large", { status: 413 });
  const c = container();
  const provider = c.providers.nowpayments;
  if (!provider) return new Response('not found', { status: 404 });
  try {
    const result = await handlePaymentWebhook(c.db, provider, log, raw, req.headers, { underpayTolerance: c.topupCfg.underpayTolerance });
    if (result.outcome === "credited" || result.outcome === "review") after(() => drainQueue(log));
    return Response.json({ outcome: result.outcome }, { status: result.http });
  } catch (err) {
    // Transient (provider API down, DB blip): 500 makes the provider retry.
    log.error("payment.webhook_error", { err });
    return new Response("retry", { status: 500 });
  }
}
