import { hmacHex, randomToken, safeEqual, sha256Hex } from "../lib/security";

// Discord OAuth2 (authorization code). We only need `identify` to learn the
// user's snowflake and name, then we start the same web session the Telegram
// login uses. State is a signed, single-use nonce carried in a cookie.

export const OAUTH_STATE_COOKIE = "disc_oauth";

export function authorizeUrl(appId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "identify",
    state,
    prompt: "none",
  });
  return `https://discord.com/oauth2/authorize?${q}`;
}

export function makeState(secret: string, next: string): { state: string; cookie: string } {
  const nonce = randomToken(16);
  const payload = `${nonce}.${Buffer.from(next).toString("base64url")}`;
  const state = `${payload}.${hmacHex(secret, payload)}`;
  return { state, cookie: sha256Hex(nonce) };
}

export function verifyState(secret: string, state: string | undefined, cookie: string | undefined): { next: string } | null {
  if (!state || !cookie) return null;
  const parts = state.split(".");
  if (parts.length !== 3) return null;
  const [nonce, nextB64, mac] = parts;
  if (!safeEqual(mac, hmacHex(secret, `${nonce}.${nextB64}`))) return null;
  if (!safeEqual(cookie, sha256Hex(nonce))) return null;
  try {
    const next = Buffer.from(nextB64, "base64url").toString();
    return { next: next.startsWith("/") && !next.startsWith("//") ? next : "/" };
  } catch {
    return null;
  }
}

export interface DiscordTokenUser {
  id: string;
  username: string;
  global_name?: string;
  locale?: string;
}

export async function exchangeCode(
  appId: string,
  clientSecret: string,
  code: string,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DiscordTokenUser> {
  const tokenRes = await fetchImpl("https://discord.com/api/v10/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: appId, client_secret: clientSecret, grant_type: "authorization_code", code, redirect_uri: redirectUri }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!tokenRes.ok) throw new Error(`discord token ${tokenRes.status}: ${(await tokenRes.text()).slice(0, 200)}`);
  const token = (await tokenRes.json()) as { access_token: string; token_type: string };

  const meRes = await fetchImpl("https://discord.com/api/v10/users/@me", {
    headers: { authorization: `${token.token_type} ${token.access_token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!meRes.ok) throw new Error(`discord @me ${meRes.status}`);
  return (await meRes.json()) as DiscordTokenUser;
}
