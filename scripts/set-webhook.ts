// Registers the Telegram webhook with the secret token and the update types we handle.
// Usage: npm run set-webhook   (reads TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, APP_URL)
const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret, APP_URL: app } = process.env;
if (!token || !secret || !app) throw new Error("TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and APP_URL are required");

const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    url: `${app.replace(/\/$/, "")}/api/telegram`,
    secret_token: secret,
    allowed_updates: ["message", "callback_query", "chat_join_request", "chat_member", "pre_checkout_query"],
    max_connections: 40,
  }),
});
console.log(await res.json());
export {};
