import { NextResponse } from "next/server";
import { authorizeUrl, makeState, OAUTH_STATE_COOKIE } from "../../../../../discord/oauth";
import { safeNextPath } from "../../../../../lib/security";
import { container } from "../../../../../server/container";

export async function GET(req: Request) {
  const c = container();
  if (!c.discord?.clientSecret) return new Response("discord login disabled", { status: 404 });
  const url = new URL(req.url);
  const next = safeNextPath(url.searchParams.get("next"));
  const { state, cookie } = makeState(c.cfg.SESSION_SECRET, next);
  const redirectUri = `${c.cfg.APP_URL}/api/discord/oauth/callback`;
  const res = NextResponse.redirect(authorizeUrl(c.discord.appId, redirectUri, state));
  res.cookies.set(OAUTH_STATE_COOKIE, cookie, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 600 });
  return res;
}
