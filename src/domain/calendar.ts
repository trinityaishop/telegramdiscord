import type { Db } from "../db/client";
import { DomainError } from "../db/client";
import { schedulePost, validatePost, type Channel } from "./channel-posts";

// Bulk content calendar. One post per line:
//   YYYY-MM-DD HH:mm | free|vip | text
// Times are Bogotá time (UTC−5, no DST). Each line is validated on its own, so one bad
// line never blocks the others; the admin sees exactly which lines were skipped and why.

export const MAX_CALENDAR_LINES = 50;
const BOGOTA_OFFSET_HOURS = 5;
const WHEN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;

export interface CalendarEntry {
  line: number;
  channel: Channel;
  bodyHtml: string;
  sendAt: Date;
}

export interface CalendarParse {
  entries: CalendarEntry[];
  errors: { line: number; message: string }[];
}

export function parseCalendar(text: string, now: Date): CalendarParse {
  const lines = text.split(/\r?\n/).map((raw, i) => ({ raw: raw.trim(), line: i + 1 })).filter((l) => l.raw !== "");
  if (lines.length > MAX_CALENDAR_LINES) throw new DomainError("INVALID_INPUT", `at most ${MAX_CALENDAR_LINES} posts per import`);

  const entries: CalendarEntry[] = [];
  const errors: { line: number; message: string }[] = [];
  for (const { raw, line } of lines) {
    const fail = (message: string) => errors.push({ line, message });
    const parts = raw.split("|");
    if (parts.length < 3) {
      fail("format is: YYYY-MM-DD HH:mm | free or vip | text");
      continue;
    }
    // Only the first two separators are structural; the rest of the line is the post, untouched.
    const when = parts[0].trim();
    const channel = parts[1].trim();
    const m = WHEN.exec(when);
    if (!m) {
      fail(`bad date/time "${when}" (use YYYY-MM-DD HH:mm, Bogotá time)`);
      continue;
    }
    // Bogotá wall-clock → UTC. Date.UTC normalises overflowing hours, so 20:00 + 5h lands on the next day correctly.
    const sendAt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] + BOGOTA_OFFSET_HOURS, +m[5]));
    const bodyHtml = parts.slice(2).join("|").trim();
    try {
      const v = validatePost({ channel, bodyHtml, imageUrl: null, sendAt }, now);
      entries.push({ line, channel: v.channel, bodyHtml: v.bodyHtml, sendAt: v.sendAt });
    } catch (err) {
      fail(err instanceof DomainError ? err.message : String(err));
    }
  }
  return { entries, errors };
}

/** Schedules every valid entry. Returns how many were scheduled. */
export async function scheduleCalendar(db: Db, entries: CalendarEntry[], now: Date = new Date()): Promise<number> {
  for (const e of entries) {
    await schedulePost(db, { channel: e.channel, bodyHtml: e.bodyHtml, imageUrl: null, sendAt: e.sendAt }, now);
  }
  return entries.length;
}
