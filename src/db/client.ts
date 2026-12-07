import { getCloudflareContext } from "@opennextjs/cloudflare";
import postgres from "postgres";

// One narrow interface for all data access. Production uses postgres.js;
// tests use PGlite (real Postgres in WASM) through the same interface, so the
// SQL functions are tested for real, not mocked.
export interface Db {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
}

export function createPostgresDb(url: string, maxConnections = 5): Db {
  const requestScoped = process.env.POSTGRES_REQUEST_SCOPED === "true";
  const connect = (connectionString = url, hyperdrive = false) => postgres(connectionString, {
    max: requestScoped ? 1 : maxConnections,
    prepare: hyperdrive, // Supabase's transaction pooler does not support prepared statements.
    idle_timeout: 20,
    connect_timeout: 10,
    // int8 → number. Telegram ids and cent amounts are far below 2^53.
    types: { bigint: { to: 20, from: [20], serialize: (x: number) => String(x), parse: (x: string) => Number(x) } },
  });
  const pool = requestScoped ? undefined : connect();
  return {
    async query<T>(text: string, params: unknown[] = []) {
      const binding = requestScoped
        ? (getCloudflareContext().env as { HYPERDRIVE?: { connectionString: string } }).HYPERDRIVE
        : undefined;
      const sql = pool ?? connect(binding?.connectionString, Boolean(binding));
      try {
        return (await sql.unsafe(text, params as postgres.ParameterOrJSON<never>[])) as unknown as T[];
      } finally {
        if (requestScoped) await sql.end({ timeout: 0 });
      }
    },
  };
}

const KNOWN_CODES = [
  "INSUFFICIENT_FUNDS",
  "OUT_OF_STOCK",
  "PRODUCT_UNAVAILABLE",
  "PLAN_UNAVAILABLE",
  "USER_BANNED",
  "IDEMPOTENCY_CONFLICT",
  "PAYMENT_NOT_FOUND",
  "WALLET_NOT_FOUND",
  "VIP_EARLY_ACCESS",
  "COUPON_INVALID",
  "COUPON_EXPIRED",
  "COUPON_EXHAUSTED",
  "COUPON_MIN_NOT_MET",
  "COUPON_ALREADY_USED",
] as const;
export type DomainCode = (typeof KNOWN_CODES)[number];

export class DomainError extends Error {
  constructor(public readonly code: DomainCode | "INVALID_INPUT" | "RATE_LIMITED" | "NOT_FOUND", message?: string) {
    super(message ?? code);
    this.name = "DomainError";
  }
}

/** Converts a RAISE from a SQL function into a typed DomainError; rethrows anything else. */
export async function domain<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = KNOWN_CODES.find((c) => msg.includes(c));
    if (code) throw new DomainError(code);
    throw err;
  }
}

