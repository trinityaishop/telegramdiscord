import { after } from "next/server";
import { handleInteraction, type Interaction } from "../../../../discord/interactions";
import { InteractionResponseType, InteractionType, verifyInteractionSignature } from "../../../../discord/verify";
import { createLogger } from "../../../../lib/log";
import { container, drainQueue } from "../../../../server/container";

export const dynamic = "force-dynamic";

// Discord posts every slash command / button here. We MUST verify the Ed25519
// signature (unsigned or bad-signature requests get 401, as Discord requires)
// and answer PING with PONG. Responses go back within Discord's ~3s window;
// delivery jobs run right after via the queue drain.
export async function POST(req: Request) {
  const c = container();
  if (!c.discord) return new Response("discord disabled", { status: 404 });
  const sig = req.headers.get("x-signature-ed25519") ?? "";
  const ts = req.headers.get("x-signature-timestamp") ?? "";
  const raw = await req.text();
  if (!verifyInteractionSignature(raw, sig, ts, c.discord.publicKey)) {
    return new Response("invalid request signature", { status: 401 });
  }

  const interaction = JSON.parse(raw) as Interaction;
  if (interaction.type === InteractionType.PING) {
    return Response.json({ type: InteractionResponseType.PONG });
  }

  const log = createLogger({ source: "discord" });
  const body = await handleInteraction(interaction, {
    db: c.db,
    cfg: c.discord,
    botUsername: c.cfg.TELEGRAM_BOT_USERNAME,
    appUrl: c.cfg.APP_URL,
    log,
    onQueued: () => after(() => drainQueue(log)),
  });
  return Response.json(body);
}
