import type { Db } from "../db/client";

// The cron records a beat each tick. A beat older than STALE_MINUTES means the scheduler
// stopped. The alert is throttled to once an hour so a long outage cannot spam admins.

export const STALE_MINUTES = 15;
const ALERT_EVERY = "1 hour";

export async function recordBeat(db: Db, name = "cron"): Promise<void> {
  await db.query(
    "insert into heartbeats (name, beat_at) values ($1, now()) on conflict (name) do update set beat_at = now()", [name],
  );
}

/** Minutes since the last beat, or null when the cron has never run. */
export async function beatAgeMinutes(db: Db, name = "cron"): Promise<number | null> {
  const [row] = await db.query<{ age: number | null }>(
    "select (extract(epoch from now() - beat_at) / 60)::float8 as age from heartbeats where name = $1", [name],
  );
  return row?.age ?? null;
}

export const isStale = (age: number | null) => age !== null && age > STALE_MINUTES;

/** True at most once per hour: the caller that gets true sends the alert. */
export async function claimStaleAlert(db: Db): Promise<boolean> {
  const rows = await db.query(
    `insert into heartbeats (name, beat_at) values ('cron_stale_alert', now())
     on conflict (name) do update set beat_at = now()
       where heartbeats.beat_at < now() - interval '${ALERT_EVERY}'
     returning name`,
  );
  return rows.length > 0;
}
