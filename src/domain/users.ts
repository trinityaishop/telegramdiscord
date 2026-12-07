import type { Db } from "../db/client";
import type { Lang, User } from "./types";

export function langFromTelegram(code: string | undefined): Lang {
  return code?.toLowerCase().startsWith("es") ? "es" : "en";
}

export async function upsertUser(
  db: Db,
  u: { id: number; username?: string; first_name?: string; language_code?: string },
): Promise<User> {
  const [row] = await db.query<User>("select * from upsert_user($1, $2, $3, $4)", [
    u.id,
    u.username ?? null,
    u.first_name ?? null,
    langFromTelegram(u.language_code),
  ]);
  return row;
}

export async function getUser(db: Db, id: number): Promise<User | null> {
  const [row] = await db.query<User>("select * from users where id = $1", [id]);
  return row ?? null;
}

export async function setLang(db: Db, id: number, lang: Lang): Promise<void> {
  await db.query("update users set lang = $2 where id = $1", [id, lang]);
}

export async function getBalanceCents(db: Db, userId: number): Promise<number> {
  const [row] = await db.query<{ balance_cents: number }>("select balance_cents from wallets where user_id = $1", [userId]);
  return row?.balance_cents ?? 0;
}

export interface LedgerLine {
  amount_cents: number;
  kind: string;
  created_at: Date;
}

export async function walletHistory(db: Db, userId: number, limit = 20): Promise<LedgerLine[]> {
  return db.query<LedgerLine>(
    `select amount_cents, kind, created_at from ledger_entries
      where user_id = $1 and account = 'wallet' order by created_at desc, id desc limit $2`,
    [userId, limit],
  );
}
