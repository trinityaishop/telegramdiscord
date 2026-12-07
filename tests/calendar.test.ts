import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { DomainError } from "../src/db/client";
import { parseCalendar, MAX_CALENDAR_LINES, scheduleCalendar } from "../src/domain/calendar";
import { createTestDb } from "./helpers";

let db: Db;
beforeEach(async () => { db = await createTestDb(); });

const NOW = new Date("2026-12-07T12:00:00Z");

describe("parseCalendar", () => {
  it("reads Bogotá wall-clock time as UTC-5 and keeps pipes inside the text", () => {
    const r = parseCalendar("2026-12-08 10:00 | free | <b>Tip:</b> a | b", NOW);
    expect(r.errors).toEqual([]);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].channel).toBe("free");
    expect(r.entries[0].bodyHtml).toBe("<b>Tip:</b> a | b");
    expect(r.entries[0].sendAt.toISOString()).toBe("2026-12-08T15:00:00.000Z");
  });

  it("rolls an evening time over to the next UTC day", () => {
    const r = parseCalendar("2026-12-08 20:30 | vip | Late drop", NOW);
    expect(r.entries[0].sendAt.toISOString()).toBe("2026-12-09T01:30:00.000Z");
  });

  it("skips blank lines and reports each bad line with its real line number", () => {
    const text = [
      "2026-12-08 10:00 | free | Good",
      "",
      "not a date | free | Bad date",
      "2026-12-08 11:00 | public | Bad channel",
      "2026-12-08 12:00 | free",
      "2026-12-07 06:00 | free | Already past",
    ].join("\n");
    const r = parseCalendar(text, NOW);
    expect(r.entries.map((e) => e.line)).toEqual([1]);
    expect(r.errors.map((e) => e.line)).toEqual([3, 4, 5, 6]);
    expect(r.errors[3].message).toMatch(/future/);
  });

  it("rejects an import over the line limit", () => {
    const text = Array.from({ length: MAX_CALENDAR_LINES + 1 }, () => "2026-12-08 10:00 | free | x").join("\n");
    expect(() => parseCalendar(text, NOW)).toThrow(DomainError);
  });
});

describe("scheduleCalendar", () => {
  it("schedules every valid entry as a post with a matching send job", async () => {
    const r = parseCalendar("2026-12-08 10:00 | free | One\n2026-12-08 18:00 | vip | Two", NOW);
    expect(await scheduleCalendar(db, r.entries, NOW)).toBe(2);
    const posts = await db.query<{ channel: string; status: string }>("select channel, status from channel_posts order by channel");
    expect(posts.map((p) => p.channel)).toEqual(["free", "vip"]);
    expect(posts.every((p) => p.status === "scheduled")).toBe(true);
    const jobs = await db.query<{ run_at: Date }>("select run_at from jobs where kind = 'channel_custom' order by run_at");
    expect(jobs.map((j) => new Date(j.run_at).toISOString())).toEqual(["2026-12-08T15:00:00.000Z", "2026-12-08T23:00:00.000Z"]);
  });
});
