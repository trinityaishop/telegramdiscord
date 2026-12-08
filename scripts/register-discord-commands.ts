// Registers the shop's slash commands with Discord (also available as a button in /admin).
// Usage: DISCORD_APP_ID=... DISCORD_BOT_TOKEN=... npm run discord:register
import { registerCommands } from "../src/discord/commands.ts";

const appId = process.env.DISCORD_APP_ID;
const token = process.env.DISCORD_BOT_TOKEN;
if (!appId || !token) throw new Error("DISCORD_APP_ID and DISCORD_BOT_TOKEN are required");
const r = await registerCommands(appId, token);
console.log(`registered ${r.count} commands (${r.status})`);
