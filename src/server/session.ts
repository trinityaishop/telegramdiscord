import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { SESSION_COOKIE, SESSION_TTL_SECONDS } from "../domain/auth";
import type { User } from "../domain/types";
import { getUser } from "../domain/users";
import { signSession, verifySession } from "../lib/security";
import { container } from "./container";

export async function currentUser(): Promise<User | null> {
  const c = container();
  const session = verifySession((await cookies()).get(SESSION_COOKIE)?.value, c.cfg.SESSION_SECRET);
  if (!session) return null;
  const user = await getUser(c.db, session.uid);
  return user && !user.banned ? user : null;
}

export async function requireUser(): Promise<User> {
  const user = await currentUser();
  if (!user) redirect("/signin");
  return user;
}

/** Admin = a signed-in Telegram user listed in ADMIN_IDS. Non-admins get a 404, not a hint that the page exists. */
export async function requireAdmin(): Promise<User> {
  const user = await requireUser();
  if (!container().cfg.ADMIN_IDS.includes(user.id)) notFound();
  return user;
}

export async function startSession(userId: number): Promise<void> {
  const token = signSession({ uid: userId, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS }, container().cfg.SESSION_SECRET);
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
}

export async function endSession(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}
