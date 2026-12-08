// Builds the community structure in your Discord server (also available as a button in /admin).
// Usage: DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... DISCORD_APP_ID=... npm run discord:setup
import { setupGuild } from "../src/discord/setup.ts";

const token = process.env.DISCORD_BOT_TOKEN;
const guildId = process.env.DISCORD_GUILD_ID;
const appId = process.env.DISCORD_APP_ID;
if (!token || !guildId || !appId) throw new Error("DISCORD_BOT_TOKEN, DISCORD_GUILD_ID and DISCORD_APP_ID are required");

const r = await setupGuild({ token, guildId, appId });
for (const c of r.created) console.log(`created ${c}`);
for (const e of r.existing) console.log(`found   ${e}`);
console.log("\nSet these in Cloudflare (then redeploy):");
for (const [k, v] of Object.entries(r.env)) console.log(`${k}=${v}`);
