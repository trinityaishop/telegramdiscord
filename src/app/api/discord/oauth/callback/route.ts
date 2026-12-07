import { NextResponse } from "next/server";
import { exchangeCode, OAUTH_STATE_COOKIE, verifyState } from "../../../../../discord/oauth";
import { upsertDiscordUser } from "../../../../../discord/users";
import { createLogger } from "../../../../../lib/log";
import { container } from "../../../../../server/container";
import { startSession } from "../../../../../server/session";

export async function GET(req: Request) {
  const c = container();
  const base = c.cfg.APP_URL;
  if (!c.discord?.clientSecret) return new Response("discord login disabled", { status: 404 });
  const url = new URL(req.url);
  const cookie = req.headers.get("cookie")?.match(new RegExp(`${OAUTH_STATE_COOKIE}=([^;]+)`))?.[1];
  const verified = verifyState(c.cfg.SESSION_SECRET, url.searchParams.get("state") ?? undefined, cookie);
  const code = url.searchParams.get("code");
  if (!verified || !code) return NextResponse.redirect(`${base}/signin?expired=1`);
  try {
    const profile = await exchangeCode(c.discord.appId, c.discord.clientSecret, code, `${base}/api/discord/oauth/callback`, fetch);
    const user = await upsertDiscordUser(c.db, profile);
    await startSession(user.id);
    const res = NextResponse.redirect(`${base}${verified.next}`);
    res.cookies.delete(OAUTH_STATE_COOKIE);
    return res;
  } catch (err) {
    createLogger({ source: "discord_oauth" }).error("oauth.failed", { err });
    return NextResponse.redirect(`${base}/signin?error=1`);
  }
}
