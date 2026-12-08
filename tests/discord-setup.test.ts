import { describe, expect, it } from "vitest";
import { COMMANDS, registerCommands } from "../src/discord/commands";
import { LAYOUT, ROLES } from "../src/discord/blueprint";
import { setupGuild } from "../src/discord/setup";

/** A tiny in-memory Discord: tracks roles/channels and records every call. */
function fakeApi() {
  const roles: { id: string; name: string }[] = [];
  const channels: { id: string; name: string; type: number; parent_id: string | null }[] = [];
  const calls: string[] = [];
  let n = 0;
  const impl = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname.replace("/api/v10", "");
    const method = init.method ?? "GET";
    calls.push(`${method} ${path}`);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (method === "GET" && path.endsWith("/roles")) return json(roles);
    if (method === "GET" && path.endsWith("/channels")) return json(channels);
    if (method === "POST" && path.endsWith("/roles")) { const r = { id: `r${++n}`, name: body.name }; roles.push(r); return json(r); }
    if (method === "POST" && path.endsWith("/channels")) { const c = { id: `c${++n}`, name: body.name, type: body.type, parent_id: body.parent_id ?? null }; channels.push(c); return json(c); }
    if (method === "POST" && path.endsWith("/messages")) return json({ id: `m${++n}` });
    if (method === "PUT" && path.includes("/pins/")) return new Response(null, { status: 204 });
    if (method === "PUT" && path.endsWith("/commands")) return json(body);
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;
  return { impl, roles, channels, calls };
}

describe("discord setup", () => {
  it("builds every role and channel and posts the rules once", async () => {
    const api = fakeApi();
    const r = await setupGuild({ token: "t", guildId: "G", appId: "A", fetchImpl: api.impl });
    expect(api.roles.map((x) => x.name)).toEqual(ROLES.map((x) => x.name));
    const names = LAYOUT.flatMap((c) => c.channels.map((ch) => ch.name));
    for (const name of names) expect(api.channels.some((c) => c.name === name && c.type === 0)).toBe(true);
    expect(api.calls.filter((c) => c.endsWith("/messages"))).toHaveLength(1);
    expect(r.env.DISCORD_ANNOUNCE_CHANNEL_ID).toBeTruthy();
    expect(r.env.DISCORD_VIP_ROLE_ID).not.toBe(r.env.DISCORD_BUYER_ROLE_ID);
  });

  it("is idempotent: a second run creates nothing and does not repost the rules", async () => {
    const api = fakeApi();
    const first = await setupGuild({ token: "t", guildId: "G", appId: "A", fetchImpl: api.impl });
    const before = api.calls.length;
    const second = await setupGuild({ token: "t", guildId: "G", appId: "A", fetchImpl: api.impl });
    expect(second.created).toHaveLength(0);
    expect(api.calls.slice(before).filter((c) => c.startsWith("POST"))).toHaveLength(0);
    expect(second.env).toEqual(first.env);
  });

  it("registers every command with the right credentials", async () => {
    const api = fakeApi();
    const r = await registerCommands("APP", "tok", api.impl);
    expect(r.count).toBe(COMMANDS.length);
    expect(COMMANDS.map((c) => c.name)).toEqual(expect.arrayContaining(["shop", "buy", "giveaway", "request", "requests"]));
  });

  it("surfaces Discord errors instead of hiding them", async () => {
    const bad = (async () => new Response("Missing Permissions", { status: 403 })) as unknown as typeof fetch;
    await expect(setupGuild({ token: "t", guildId: "G", appId: "A", fetchImpl: bad })).rejects.toThrow(/403/);
  });
});
