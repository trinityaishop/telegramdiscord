import { NextResponse } from "next/server";
import { consumeLoginToken } from "../../domain/auth";
import { recordEvent } from "../../domain/marketing";
import { safeNextPath } from "../../lib/security";
import { container } from "../../server/container";
import { startSession } from "../../server/session";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const base = container().cfg.APP_URL;
  const userId = await consumeLoginToken(container().db, url.searchParams.get("t") ?? "");
  if (!userId) return NextResponse.redirect(`${base}/signin?expired=1`);
  await startSession(userId);
  await recordEvent(container().db, userId, "login");
  return NextResponse.redirect(`${base}${safeNextPath(url.searchParams.get("next"))}`);
}
