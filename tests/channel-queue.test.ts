import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { DomainError } from "../src/db/client";
import { cancelPost, listPosts, schedulePost, validatePost } from "../src/domain/channel-posts";
import { runWorker } from "../src/jobs/worker";
import { PermanentTelegramError, type TelegramGateway } from "../src/telegram/gateway";
import { createTestDb, fakeTelegram, FREE_CHANNEL, VIP_CHANNEL, workerDeps } from "./helpers";

const HOUR = 3_600_000;
let db: Db;

// Make every queued channel job due now, the way the cron would after send_at passes.
async function makeDue() {
  await db.query("update jobs set run_at = now() where kind = 'channel_custom' and status = 'queued'");
}

beforeEach(async () => {
  db = await createTestDb();
});

describe("validatePost", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const base = { channel: "free", bodyHtml: "Hello", imageUrl: null, sendAt: new Date(now.getTime() + HOUR) };

  it("accepts a valid future post and trims text", () => {
    const v = validatePost({ ...base, bodyHtml: "  Hi  " }, now);
    expect(v.bodyHtml).toBe("Hi");
    expect(v.channel).toBe("free");
  });

  it.each([
    ["unknown channel", { ...base, channel: "public" }],
    ["empty text", { ...base, bodyHtml: "   " }],
    ["past send time", { ...base, sendAt: new Date(now.getTime() - 1) }],
    ["invalid date", { ...base, sendAt: new Date("nope") }],
    ["non-https image", { ...base, imageUrl: "http://example.com/a.png" }],
    ["caption over 1024 with image", { ...base, bodyHtml: "x".repeat(1025), imageUrl: "https://example.com/a.png" }],
    ["text over 4096", { ...base, bodyHtml: "x".repeat(4097) }],
  ])("rejects %s", (_name, input) => {
    expect(() => validatePost(input, now)).toThrow(DomainError);
  });

  it("allows up to 1024 characters as a caption and up to 4096 as plain text", () => {
    expect(() => validatePost({ ...base, bodyHtml: "x".repeat(1024), imageUrl: "https://example.com/a.png" }, now)).not.toThrow();
    expect(() => validatePost({ ...base, bodyHtml: "x".repeat(4096) }, now)).not.toThrow();
  });
});

describe("channel posts", () => {
  it("does not publish before send_at, then publishes once due, to the free channel", async () => {
    const id = await schedulePost(db, { channel: "free", bodyHtml: "<b>Drop</b> today", imageUrl: null, sendAt: new Date(Date.now() + HOUR) });
    const early = fakeTelegram();
    await runWorker(workerDeps(db, early.tg), { deadlineMs: 3000 });
    expect(early.posts).toHaveLength(0);

    await makeDue();
    const later = fakeTelegram();
    await runWorker(workerDeps(db, later.tg), { deadlineMs: 3000 });
    expect(later.posts).toEqual([{ chatId: FREE_CHANNEL, html: "<b>Drop</b> today", imageUrl: null }]);
    const [row] = await db.query<{ status: string; sent_at: Date | null }>("select status, sent_at from channel_posts where id = $1", [id]);
    expect(row.status).toBe("sent");
    expect(row.sent_at).not.toBeNull();
  });

  it("routes VIP posts to the VIP channel with their image", async () => {
    await schedulePost(db, { channel: "vip", bodyHtml: "Early access", imageUrl: "https://cdn.example.com/p.png", sendAt: new Date(Date.now() + HOUR) });
    await makeDue();
    const fake = fakeTelegram();
    await runWorker(workerDeps(db, fake.tg), { deadlineMs: 3000 });
    expect(fake.posts).toEqual([{ chatId: VIP_CHANNEL, html: "Early access", imageUrl: "https://cdn.example.com/p.png" }]);
  });

  it("never publishes a cancelled post, even when it is due", async () => {
    const id = await schedulePost(db, { channel: "free", bodyHtml: "Oops", imageUrl: null, sendAt: new Date(Date.now() + HOUR) });
    expect(await cancelPost(db, id)).toBe(true);
    expect(await cancelPost(db, id)).toBe(false); // already cancelled
    await makeDue();
    const fake = fakeTelegram();
    await runWorker(workerDeps(db, fake.tg), { deadlineMs: 3000 });
    expect(fake.posts).toHaveLength(0);
    const [row] = await db.query<{ status: string }>("select status from channel_posts where id = $1", [id]);
    expect(row.status).toBe("cancelled");
  });

  it("marks a post failed when Telegram refuses it for good, and alerts admins without retrying", async () => {
    const id = await schedulePost(db, { channel: "free", bodyHtml: "Bad", imageUrl: null, sendAt: new Date(Date.now() + HOUR) });
    await makeDue();
    const fake = fakeTelegram();
    const refusing: TelegramGateway = {
      ...fake.tg,
      async post() { throw new PermanentTelegramError("Bad Request: chat not found"); },
    };
    await runWorker(workerDeps(db, refusing), { deadlineMs: 3000 });
    const [row] = await db.query<{ status: string; last_error: string }>("select status, last_error from channel_posts where id = $1", [id]);
    expect(row.status).toBe("failed");
    expect(row.last_error).toContain("chat not found");
    expect(fake.sent.some((m) => m.html.includes("Scheduled channel post"))).toBe(true);
    const [job] = await db.query<{ status: string }>("select status from jobs where kind = 'channel_custom'");
    expect(job.status).toBe("done");
  });

  it("retries a transient Telegram error instead of marking the post failed", async () => {
    const id = await schedulePost(db, { channel: "free", bodyHtml: "Retry me", imageUrl: null, sendAt: new Date(Date.now() + HOUR) });
    await makeDue();
    const fake = fakeTelegram();
    const flaky: TelegramGateway = {
      ...fake.tg,
      async post() { throw new Error("ETIMEDOUT"); },
    };
    await runWorker(workerDeps(db, flaky), { deadlineMs: 3000 });
    const [row] = await db.query<{ status: string }>("select status from channel_posts where id = $1", [id]);
    expect(row.status).toBe("scheduled");
  });

  it("never re-sends a post stuck in sending (a crashed attempt may already have posted)", async () => {
    const id = await schedulePost(db, { channel: "free", bodyHtml: "Maybe sent", imageUrl: null, sendAt: new Date(Date.now() + HOUR) });
    await db.query("update channel_posts set status = 'sending' where id = $1", [id]);
    await makeDue();
    const fake = fakeTelegram();
    await runWorker(workerDeps(db, fake.tg), { deadlineMs: 3000 });
    expect(fake.posts).toHaveLength(0);
    const [row] = await db.query<{ status: string }>("select status from channel_posts where id = $1", [id]);
    expect(row.status).toBe("sending");
  });

  it("lists scheduled posts first, soonest first", async () => {
    const soon = await schedulePost(db, { channel: "free", bodyHtml: "soon", imageUrl: null, sendAt: new Date(Date.now() + HOUR) });
    const later = await schedulePost(db, { channel: "free", bodyHtml: "later", imageUrl: null, sendAt: new Date(Date.now() + 5 * HOUR) });
    await cancelPost(db, later);
    const rows = await listPosts(db);
    expect(rows[0].id).toBe(soon);
    expect(rows.map((r) => r.id)).toContain(later);
  });
});
