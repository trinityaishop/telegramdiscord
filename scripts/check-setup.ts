// Verifies the live setup end to end and prints PASS/FAIL per item. Never prints a secret value.
// Usage: npm run check-setup   (export the same variables the Worker uses, then run it)
// Exits 1 if any required item fails, so it can gate a deploy.

type Check = { name: string; ok: boolean; required: boolean; detail: string };
const checks: Check[] = [];
const env = (k: string) => (process.env[k] ?? "").trim();
const add = (name: string, ok: boolean, detail: string, required = true) => checks.push({ name, ok, required, detail });

async function call(url: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: { description: (err as Error).message } };
  }
}

const APP = env("APP_URL").replace(/\/$/, "");

// 1. Required variables present
for (const k of ["APP_URL", "DATABASE_URL", "TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_USERNAME", "TELEGRAM_WEBHOOK_SECRET",
  "ADMIN_IDS", "FREE_CHANNEL_ID", "FREE_CHANNEL_URL", "VIP_CHANNEL_ID", "SESSION_SECRET", "KEYS_ENCRYPTION_KEY", "CRON_SECRET"]) {
  add(`set ${k}`, env(k) !== "", env(k) !== "" ? "set" : "MISSING");
}
add("KEYS_ENCRYPTION_KEY is 32 bytes base64", Buffer.from(env("KEYS_ENCRYPTION_KEY"), "base64").length === 32, "must decode to 32 bytes");
add("SESSION_SECRET length >= 32", env("SESSION_SECRET").length >= 32, "length check");

// 2. Telegram
const tg = env("TELEGRAM_BOT_TOKEN");
if (tg) {
  const me = await call(`https://api.telegram.org/bot${tg}/getMe`);
  add("telegram token valid", me.body.ok === true, me.body.ok ? `bot @${me.body.result.username}` : "getMe failed: token wrong or revoked");
  if (me.body.ok) {
    add("telegram username matches", me.body.result.username.toLowerCase() === env("TELEGRAM_BOT_USERNAME").replace(/^@/, "").toLowerCase(), "TELEGRAM_BOT_USERNAME must equal the bot's username");

    const wh = await call(`https://api.telegram.org/bot${tg}/getWebhookInfo`);
    const info = wh.body.result ?? {};
    const want = `${APP}/api/telegram`;
    add("telegram webhook url", info.url === want, info.url ? `currently ${info.url}` : `not set; expected ${want}`);
    const updates: string[] = info.allowed_updates ?? [];
    add("telegram webhook includes pre_checkout_query", updates.length === 0 || updates.includes("pre_checkout_query"),
      updates.length === 0 ? "all updates delivered" : "Stars checkout needs pre_checkout_query");
    add("telegram webhook includes chat_member", updates.length === 0 || updates.includes("chat_member"),
      "campaign attribution and welcome messages need chat_member");
    add("telegram webhook has no recent errors", !info.last_error_message, info.last_error_message ?? "clean", false);

    for (const [label, id] of [["free", env("FREE_CHANNEL_ID")], ["VIP", env("VIP_CHANNEL_ID")]] as const) {
      const m = await call(`https://api.telegram.org/bot${tg}/getChatMember`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: id, user_id: me.body.result.id }),
      });
      const r = m.body.result ?? {};
      const canPost = r.status === "creator" || (r.status === "administrator" && r.can_post_messages === true);
      add(`bot can post to ${label} channel`, canPost, m.body.ok ? `status ${r.status}` : (m.body.description ?? "bot not in channel"));
    }
  }
} else add("telegram token", false, "TELEGRAM_BOT_TOKEN missing; skipped Telegram checks");

// 3. Worker routes
if (APP) {
  const hook = await call(`${APP}/api/telegram`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  add("worker telegram route rejects unsigned calls", hook.status === 401 || hook.status === 403, `HTTP ${hook.status}`);
  const cron = await call(`${APP}/api/cron`);
  add("worker cron rejects calls without secret", cron.status === 401, `HTTP ${cron.status}`);
} else add("APP_URL", false, "missing; skipped Worker checks");

// 4. Discord (optional: skipped when no bot token is set)
const dc = env("DISCORD_BOT_TOKEN");
if (dc) {
  const H = { authorization: `Bot ${dc}` };
  const me = await call("https://discord.com/api/v10/users/@me", { headers: H });
  add("discord bot token valid", me.status === 200, me.status === 200 ? `bot ${me.body.username}` : `HTTP ${me.status}`);

  const app = await call("https://discord.com/api/v10/applications/@me", { headers: H });
  if (app.status === 200) {
    add("discord app id matches", app.body.id === env("DISCORD_APP_ID"), "DISCORD_APP_ID must equal the application id");
    const want = `${APP}/api/discord/interactions`;
    add("discord interactions URL", app.body.interactions_endpoint_url === want, app.body.interactions_endpoint_url ?? `not set; expected ${want}`);
  }

  const cmds = await call(`https://discord.com/api/v10/applications/${env("DISCORD_APP_ID")}/commands`, { headers: H });
  const names: string[] = Array.isArray(cmds.body) ? cmds.body.map((c: { name: string }) => c.name) : [];
  const wanted = ["shop", "balance", "topup", "vip", "orders", "free", "help", "buy", "redeem"];
  const missingCmds = wanted.filter((n) => !names.includes(n));
  add("discord slash commands registered", missingCmds.length === 0, missingCmds.length ? `missing: ${missingCmds.join(", ")}; run npm run discord:register` : "all 9 present");

  const guild = env("DISCORD_GUILD_ID");
  const roles = await call(`https://discord.com/api/v10/guilds/${guild}/roles`, { headers: H });
  if (roles.status === 200 && Array.isArray(roles.body)) {
    add("bot is in the shop server", true, "guild roles readable");
    const vip = roles.body.find((r: { id: string }) => r.id === env("DISCORD_VIP_ROLE_ID"));
    add("discord VIP role exists in server", !!vip, vip ? `role "${vip.name}"` : "DISCORD_VIP_ROLE_ID not found in this server");

    const member = await call(`https://discord.com/api/v10/guilds/${guild}/members/${me.body.id}`, { headers: H });
    const mine: string[] = member.body.roles ?? [];
    const botRoles = roles.body.filter((r: { id: string; position: number }) => mine.includes(r.id));
    const everyone = roles.body.find((r: { name: string }) => r.name === "@everyone");
    const canManage = [...botRoles, everyone].some((r: { permissions: string }) => r && (
      (BigInt(r.permissions) & 0x8n) !== 0n || (BigInt(r.permissions) & 0x10000000n) !== 0n));
    add("bot has Manage Roles", canManage, canManage ? "permission present" : "give the bot the Manage Roles permission");
    const botTop = Math.max(0, ...botRoles.map((r: { position: number }) => r.position));
    add("bot role sits above the VIP role", !!vip && botTop > vip.position, "Discord only lets a bot grant roles below its own highest role");

    const announce = env("DISCORD_ANNOUNCE_CHANNEL_ID");
    if (announce) {
      const ch = await call(`https://discord.com/api/v10/channels/${announce}`, { headers: H });
      add("discord announce channel reachable", ch.status === 200, ch.status === 200 ? "readable" : `HTTP ${ch.status}`, false);
    }
  } else add("bot is in the shop server", false, `HTTP ${roles.status}: invite the bot with the guild id in DISCORD_GUILD_ID`);

  add("discord OAuth client secret set", env("DISCORD_CLIENT_SECRET") !== "", "needed for VIP linking; the redirect URL must be added in the Discord developer portal", true);
} else add("discord", true, "DISCORD_BOT_TOKEN not set: Discord disabled (skipped)", false);

// Report
let failedRequired = 0;
for (const c of checks) {
  const mark = c.ok ? "PASS" : c.required ? "FAIL" : "WARN";
  if (!c.ok && c.required) failedRequired++;
  console.log(`${mark}  ${c.name}  -  ${c.detail}`);
}
console.log(`\n${checks.length - failedRequired}/${checks.length} passed, ${failedRequired} required failing.`);
process.exit(failedRequired > 0 ? 1 : 0);
export {};
