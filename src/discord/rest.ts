// Discord REST gateway. No gateway websocket — everything the shop needs
// (DMs, file delivery, role grant/revoke, membership, announcements) is REST,
// which fits the serverless deploy. Rate limits are respected: a 429 is
// retried once after the API's `retry_after`, and the caller's job retry/backoff
// covers anything beyond that.

const API = "https://discord.com/api/v10";

export class DiscordError extends Error {
  constructor(message: string, public readonly status?: number, public readonly code?: number) {
    super(message);
    this.name = "DiscordError";
  }
}

/** A DM to a user who shares no server, or has DMs closed — never retryable. */
export class DiscordUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscordUnreachableError";
  }
}

/** Action row of buttons: link buttons open a URL; custom-id buttons send an interaction back to us. */
export type DiscordButton =
  | { type: 2; style: 5; label: string; url: string }
  | { type: 2; style: 1 | 2 | 3; label: string; custom_id: string };

export interface DiscordComponent {
  type: 1; // action row
  components: DiscordButton[];
}

export function linkButtons(buttons: { label: string; url: string }[]): DiscordComponent[] {
  // Discord allows ≤5 buttons per row.
  const rows: DiscordComponent[] = [];
  for (let i = 0; i < buttons.length; i += 5) {
    rows.push({ type: 1, components: buttons.slice(i, i + 5).map((b) => ({ type: 2, style: 5, label: b.label.slice(0, 80), url: b.url })) });
  }
  return rows;
}

export interface DiscordGateway {
  dm(snowflake: string, content: string, components?: DiscordComponent[]): Promise<void>;
  dmFile(snowflake: string, filename: string, bytes: Uint8Array, content?: string): Promise<void>;
  announce(channelId: string, content: string, components?: DiscordComponent[]): Promise<void>;
  grantRole(guildId: string, snowflake: string, roleId: string): Promise<void>;
  revokeRole(guildId: string, snowflake: string, roleId: string): Promise<void>;
  isGuildMember(guildId: string, snowflake: string): Promise<boolean>;
}

export function createDiscordGateway(botToken: string, fetchImpl: typeof fetch = fetch): DiscordGateway {
  async function call(path: string, init: RequestInit = {}, retryOn429 = true): Promise<Response> {
    const res = await fetchImpl(`${API}${path}`, {
      ...init,
      headers: { authorization: `Bot ${botToken}`, ...init.headers },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 429 && retryOn429) {
      const body = (await res.json().catch(() => ({}))) as { retry_after?: number };
      const waitMs = Math.min((body.retry_after ?? 1) * 1000, 5_000);
      await new Promise((r) => setTimeout(r, waitMs));
      return call(path, init, false);
    }
    return res;
  }

  async function json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await call(path, { ...init, headers: { "content-type": "application/json", ...init.headers } });
    const text = await res.text();
    if (!res.ok) {
      const code = (() => { try { return (JSON.parse(text) as { code?: number }).code; } catch { return undefined; } })();
      throw new DiscordError(`discord ${path} ${res.status}: ${text.slice(0, 200)}`, res.status, code);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  // Opening a DM can fail with 403 (cannot send to this user) — treat as unreachable.
  async function dmChannel(snowflake: string): Promise<string> {
    try {
      const ch = await json<{ id: string }>("/users/@me/channels", { method: "POST", body: JSON.stringify({ recipient_id: snowflake }) });
      return ch.id;
    } catch (err) {
      if (err instanceof DiscordError && err.status === 403) throw new DiscordUnreachableError(err.message);
      throw err;
    }
  }

  async function sendToChannel(channelId: string, content: string, components?: DiscordComponent[], file?: { name: string; bytes: Uint8Array }) {
    if (file) {
      const form = new FormData();
      form.append("payload_json", JSON.stringify({ content: content.slice(0, 2000), components }));
      form.append("files[0]", new Blob([file.bytes.slice().buffer as ArrayBuffer]), file.name);
      const res = await call(`/channels/${channelId}/messages`, { method: "POST", body: form });
      if (!res.ok) throw new DiscordError(`discord send file ${res.status}: ${(await res.text()).slice(0, 200)}`, res.status);
      return;
    }
    await json(`/channels/${channelId}/messages`, { method: "POST", body: JSON.stringify({ content: content.slice(0, 2000), components }) });
  }

  function wrapDm<T>(p: Promise<T>): Promise<T> {
    return p.catch((err) => {
      if (err instanceof DiscordError && err.status === 403) throw new DiscordUnreachableError(err.message);
      throw err;
    });
  }

  return {
    async dm(snowflake, content, components) {
      const ch = await dmChannel(snowflake);
      await wrapDm(sendToChannel(ch, content, components));
    },
    async dmFile(snowflake, filename, bytes, content = "") {
      const ch = await dmChannel(snowflake);
      await wrapDm(sendToChannel(ch, content, undefined, { name: filename, bytes }));
    },
    async announce(channelId, content, components) {
      await sendToChannel(channelId, content, components);
    },
    async grantRole(guildId, snowflake, roleId) {
      await json(`/guilds/${guildId}/members/${snowflake}/roles/${roleId}`, { method: "PUT" });
    },
    async revokeRole(guildId, snowflake, roleId) {
      // 404 = already gone; ignore.
      try {
        await json(`/guilds/${guildId}/members/${snowflake}/roles/${roleId}`, { method: "DELETE" });
      } catch (err) {
        if (!(err instanceof DiscordError) || err.status !== 404) throw err;
      }
    },
    async isGuildMember(guildId, snowflake) {
      const res = await call(`/guilds/${guildId}/members/${snowflake}`);
      if (res.status === 404) return false;
      if (!res.ok) throw new DiscordError(`discord member ${res.status}`, res.status);
      return true;
    },
  };
}
