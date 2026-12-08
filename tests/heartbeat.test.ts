import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { beatAgeMinutes, claimStaleAlert, isStale, recordBeat, STALE_MINUTES } from "../src/domain/heartbeat";
import { createTestDb } from "./helpers";

let db: Db;
beforeEach(async () => { db = await createTestDb(); });

describe("heartbeat", () => {
  it("is unknown before the first beat and fresh right after", async () => {
    expect(await beatAgeMinutes(db)).toBeNull();
    expect(isStale(null)).toBe(false); // never ran is not "stopped"
    await recordBeat(db);
    const age = await beatAgeMinutes(db);
    expect(age).not.toBeNull();
    expect(isStale(age)).toBe(false);
  });

  it("goes stale after the limit and recovers on the next beat", async () => {
    await recordBeat(db);
    await db.query(`update heartbeats set beat_at = now() - interval '${STALE_MINUTES + 5} minutes' where name = 'cron'`);
    expect(isStale(await beatAgeMinutes(db))).toBe(true);
    await recordBeat(db);
    expect(isStale(await beatAgeMinutes(db))).toBe(false);
  });

  it("allows the stale alert once per hour, then again after an hour", async () => {
    expect(await claimStaleAlert(db)).toBe(true);
    expect(await claimStaleAlert(db)).toBe(false);
    expect(await claimStaleAlert(db)).toBe(false);
    await db.query("update heartbeats set beat_at = now() - interval '61 minutes' where name = 'cron_stale_alert'");
    expect(await claimStaleAlert(db)).toBe(true);
  });
});
