import { randomUUID } from "node:crypto";

// Structured JSON logs (one line per event) so Vercel/Datadog/Axiom can index
// by `event`, `traceId`, `userId`. Metrics are log events with numeric fields
// (durationMs, count) — no separate metrics agent needed at this scale.
type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, unknown>;

const SECRET_KEYS = /token|secret|password|key_plain|authorization|cookie/i;

function redact(fields: Fields): Fields {
  const out: Fields = {};
  for (const [k, v] of Object.entries(fields)) out[k] = SECRET_KEYS.test(k) ? "[redacted]" : v;
  return out;
}

function emit(level: Level, event: string, fields: Fields) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...redact(fields) }, (_k, v) =>
    v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : typeof v === "bigint" ? v.toString() : v,
  );
  if (level === "error" || level === "warn") console.error(line);
  else if (process.env.LOG_LEVEL !== "silent") console.log(line);
}

export interface Logger {
  traceId: string;
  info(event: string, fields?: Fields): void;
  warn(event: string, fields?: Fields): void;
  error(event: string, fields?: Fields): void;
  child(fields: Fields): Logger;
}

export function createLogger(base: Fields = {}, traceId: string = randomUUID()): Logger {
  const ctx = { traceId, ...base };
  return {
    traceId,
    info: (e, f = {}) => emit("info", e, { ...ctx, ...f }),
    warn: (e, f = {}) => emit("warn", e, { ...ctx, ...f }),
    error: (e, f = {}) => emit("error", e, { ...ctx, ...f }),
    child: (f) => createLogger({ ...base, ...f }, traceId),
  };
}

export async function timed<T>(log: Logger, event: string, fn: () => Promise<T>, fields: Fields = {}): Promise<T> {
  const start = performance.now();
  try {
    const result = await fn();
    log.info(event, { ...fields, ok: true, durationMs: Math.round(performance.now() - start) });
    return result;
  } catch (err) {
    log.error(event, { ...fields, ok: false, durationMs: Math.round(performance.now() - start), err });
    throw err;
  }
}
