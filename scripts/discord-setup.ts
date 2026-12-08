// Builds the community structure in your Discord server: roles, categories, channels,
// permissions and the welcome/rules post. Safe to re-run: anything that already exists
// (matched by name) is left alone. Prints the env values to set afterwards.
// Usage: DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... DISCORD_APP_ID=... npm run discord:setup
// The bot needs Manage Roles and Manage Channels, and its role must be above the roles it manages.
import { LAYOUT, overwritesFor, RULES, ROLES } from "../src/discord/blueprint.ts";

const token = process.env.DISCORD_BOT_TOKEN;
const guild = process.env.DISCORD_GUILD_ID;
const appId = process.env.DISCORD_APP_ID;
if (!token || !guild || !appId) throw new Error("DISCORD_BOT_TOKEN, DISCORD_GUILD_ID and DISCORD_APP_ID are required");

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://discord.com/api/v10${path}`, {
      ...init,
      headers: { authorization: `Bot ${token}`, "content-type": "application/json" },
    });
    if (res.status === 429) {
      const body = (await res.json().catch(() => ({}))) as { retry_after?: number };
      await new Promise((r) => setTimeout(r, Math.min((body.retry_after ?? 1) * 1000, 10_000)));
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }
  throw new Error(`rate limited: ${path}`);
}

type Role = { id: string; name: string };
type Channel = { id: string; name: string; type: number; parent_id: string | null };

const roles = await api<Role[]>(`/guilds/${guild}/roles`);
const roleId: Record<string, string> = {};
for (const spec of ROLES) {
  const found = roles.find((r) => r.name === spec.name);
  roleId[spec.key] = found
    ? found.id
    : (await api<Role>(`/guilds/${guild}/roles`, { method: "POST", body: JSON.stringify({ name: spec.name, color: spec.color, hoist: spec.hoist }) })).id;
  console.log(`${found ? "found  " : "created"} role ${spec.name}`);
}

const channels = await api<Channel[]>(`/guilds/${guild}/channels`);
const ids = { everyone: guild, bot: appId, vip: roleId.vip, buyer: roleId.buyer };
let announceId = "";
let startHereId = "";
let startHereNew = false;

for (const cat of LAYOUT) {
  let parent = channels.find((c) => c.type === 4 && c.name.toLowerCase() === cat.name.toLowerCase());
  if (!parent) parent = await api<Channel>(`/guilds/${guild}/channels`, { method: "POST", body: JSON.stringify({ name: cat.name, type: 4 }) });
  for (const ch of cat.channels) {
    let found = channels.find((c) => c.type === 0 && c.name === ch.name);
    const isNew = !found;
    if (!found) {
      found = await api<Channel>(`/guilds/${guild}/channels`, {
        method: "POST",
        body: JSON.stringify({ name: ch.name, type: 0, topic: ch.topic, parent_id: parent.id, permission_overwrites: overwritesFor(ch.access, ids) }),
      });
    }
    console.log(`${isNew ? "created" : "found  "} #${ch.name}`);
    if (ch.announce) announceId = found.id;
    if (ch.name === "start-here") { startHereId = found.id; startHereNew = isNew; }
  }
}

// Post the rules only into a channel we just created, so re-running never duplicates them.
if (startHereId && startHereNew) {
  const msg = await api<{ id: string }>(`/channels/${startHereId}/messages`, { method: "POST", body: JSON.stringify({ content: RULES }) });
  await api(`/channels/${startHereId}/pins/${msg.id}`, { method: "PUT" }).catch(() => undefined);
  console.log("posted and pinned the rules");
}

console.log("\nSet these in Cloudflare (then redeploy):");
console.log(`DISCORD_VIP_ROLE_ID=${roleId.vip}`);
console.log(`DISCORD_BUYER_ROLE_ID=${roleId.buyer}`);
console.log(`DISCORD_TOP_BUYER_ROLE_ID=${roleId.topBuyer}`);
console.log(`DISCORD_ANNOUNCE_CHANNEL_ID=${announceId}`);
export {};
