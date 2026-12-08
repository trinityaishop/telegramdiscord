// Sets the bot's command menu, descriptions and menu button, in English and Spanish.
// Usage: npm run set-profile   (reads TELEGRAM_BOT_TOKEN)
import { PROFILE, validateProfile } from "../src/bot/profile.ts";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required");
const problems = validateProfile(PROFILE);
if (problems.length) throw new Error(`profile invalid: ${problems.join("; ")}`);

async function call(method: string, body: Record<string, unknown>) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; description?: string };
  console.log(`${json.ok ? "ok  " : "FAIL"} ${method}${json.ok ? "" : ` - ${json.description}`}`);
  return json.ok;
}

let ok = true;
// No language_code = the default shown to everyone without a language-specific entry (English).
for (const p of [{ ...PROFILE[0], code: undefined }, ...PROFILE]) {
  const lang = p.code ? { language_code: p.code } : {};
  ok = (await call("setMyCommands", { commands: p.commands, ...lang })) && ok;
  ok = (await call("setMyShortDescription", { short_description: p.shortDescription, ...lang })) && ok;
  ok = (await call("setMyDescription", { description: p.description, ...lang })) && ok;
}
ok = (await call("setChatMenuButton", { menu_button: { type: "commands" } })) && ok;
process.exit(ok ? 0 : 1);
