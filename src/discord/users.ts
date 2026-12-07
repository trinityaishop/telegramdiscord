import type { Db } from "../db/client";
import type { Lang, User } from "../domain/types";

export function langFromDiscordLocale(locale: string | undefined): Lang {
  return locale?.toLowerCase().startsWith("es") ? "es" : "en";
}

/** Upsert a Discord user by snowflake, returning the internal user row. */
export async function upsertDiscordUser(
  db: Db,
  d: { id: string; username?: string; global_name?: string; locale?: string },
): Promise<User> {
  const [row] = await db.query<User>("select * from upsert_discord_user($1, $2, $3, $4)", [
    d.id,
    d.username ?? null,
    d.global_name ?? d.username ?? null,
    langFromDiscordLocale(d.locale),
  ]);
  return row;
}

export async function getDiscordUserBySnowflake(db: Db, snowflake: string): Promise<User | null> {
  const [row] = await db.query<User>("select * from users where platform = 'discord' and ext_id = $1", [snowflake]);
  return row ?? null;
}

/** The snowflake for an internal Discord user id, needed by the gateway. */
export async function snowflakeOf(db: Db, userId: number): Promise<string | null> {
  const [row] = await db.query<{ ext_id: string | null }>("select ext_id from users where id = $1 and platform = 'discord'", [userId]);
  return row?.ext_id ?? null;
}
