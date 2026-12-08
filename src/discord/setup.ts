import { LAYOUT, overwritesFor, RULES, ROLES } from "./blueprint";

// Builds the community structure in the Discord server: roles, categories, channels,
// permissions and the pinned rules. Idempotent: anything that already exists (matched by name)
// is left alone, so pressing the button twice is harmless.

type Role = { id: string; name: string };
type Channel = { id: string; name: string; type: number; parent_id: string | null };

export interface SetupResult {
  created: string[];
  existing: string[];
  env: { DISCORD_VIP_ROLE_ID: string; DISCORD_BUYER_ROLE_ID: string; DISCORD_TOP_BUYER_ROLE_ID: string; DISCORD_ANNOUNCE_CHANNEL_ID: string };
}

export async function setupGuild(opts: { token: string; guildId: string; appId: string; fetchImpl?: typeof fetch }): Promise<SetupResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await doFetch(`https://discord.com/api/v10${path}`, {
        ...init,
        headers: { authorization: `Bot ${opts.token}`, "content-type": "application/json" },
      });
      if (res.status === 429) {
        const body = (await res.json().catch(() => ({}))) as { retry_after?: number };
        await new Promise((r) => setTimeout(r, Math.min((body.retry_after ?? 1) * 1000, 5_000)));
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
      return (text ? JSON.parse(text) : {}) as T;
    }
    throw new Error(`rate limited: ${path}`);
  }

  const created: string[] = [];
  const existing: string[] = [];
  const note = (isNew: boolean, label: string) => (isNew ? created : existing).push(label);
  const g = opts.guildId;

  const roles = await api<Role[]>(`/guilds/${g}/roles`);
  const roleId: Record<string, string> = {};
  for (const spec of ROLES) {
    const found = roles.find((r) => r.name === spec.name);
    roleId[spec.key] = found
      ? found.id
      : (await api<Role>(`/guilds/${g}/roles`, { method: "POST", body: JSON.stringify({ name: spec.name, color: spec.color, hoist: spec.hoist }) })).id;
    note(!found, `role ${spec.name}`);
  }

  const channels = await api<Channel[]>(`/guilds/${g}/channels`);
  const ids = { everyone: g, bot: opts.appId, vip: roleId.vip, buyer: roleId.buyer };
  let announceId = "";
  let startHere: { id: string; isNew: boolean } | undefined;

  for (const cat of LAYOUT) {
    let parent = channels.find((c) => c.type === 4 && c.name.toLowerCase() === cat.name.toLowerCase());
    if (!parent) parent = await api<Channel>(`/guilds/${g}/channels`, { method: "POST", body: JSON.stringify({ name: cat.name, type: 4 }) });
    for (const ch of cat.channels) {
      let found = channels.find((c) => c.type === 0 && c.name === ch.name);
      const isNew = !found;
      if (!found) {
        found = await api<Channel>(`/guilds/${g}/channels`, {
          method: "POST",
          body: JSON.stringify({ name: ch.name, type: 0, topic: ch.topic, parent_id: parent.id, permission_overwrites: overwritesFor(ch.access, ids) }),
        });
      }
      note(isNew, `#${ch.name}`);
      if (ch.announce) announceId = found.id;
      if (ch.name === "start-here") startHere = { id: found.id, isNew };
    }
  }

  // Rules go only into a channel created just now, so re-running never duplicates them.
  if (startHere?.isNew) {
    const msg = await api<{ id: string }>(`/channels/${startHere.id}/messages`, { method: "POST", body: JSON.stringify({ content: RULES }) });
    await api(`/channels/${startHere.id}/pins/${msg.id}`, { method: "PUT" }).catch(() => undefined);
  }

  return {
    created, existing,
    env: {
      DISCORD_VIP_ROLE_ID: roleId.vip,
      DISCORD_BUYER_ROLE_ID: roleId.buyer,
      DISCORD_TOP_BUYER_ROLE_ID: roleId.topBuyer,
      DISCORD_ANNOUNCE_CHANNEL_ID: announceId,
    },
  };
}
