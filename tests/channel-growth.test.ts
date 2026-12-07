import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { DomainError } from "../src/db/client";
import { campaignReport, createCampaign, onFreeChannelJoin, validateCampaignName } from "../src/domain/channel-growth";
import { runWorker } from "../src/jobs/worker";
import { createTestDb, fakeTelegram, FREE_CHANNEL, makeUser, workerDeps } from "./helpers";

let db: Db;
beforeEach(async () => { db = await createTestDb(); });

const join = (userId: number, inviteLink: string | null) => ({
  chatId: FREE_CHANNEL, userId, oldStatus: "left", newStatus: "member", inviteLink,
});

describe("validateCampaignName", () => {
  it("accepts letters, numbers, spaces, underscores and dashes, trimmed", () => {
    expect(validateCampaignName("  Instagram bio_2-x ")).toBe("Instagram bio_2-x");
  });

  it.each(["", "   ", "x".repeat(33), "tik<tok>", "a/b"])("rejects %j", (name) => {
    expect(() => validateCampaignName(name)).toThrow(DomainError);
  });
});

describe("campaign links and attribution", () => {
  it("creates a campaign link and attributes a join through it", async () => {
    const tg = fakeTelegram();
    const c = await createCampaign(db, tg.tg, FREE_CHANNEL, "tiktok");
    expect(c.inviteLink).toContain("tiktok");
    expect(await onFreeChannelJoin(db, FREE_CHANNEL, join(701, c.inviteLink))).toBe("joined");

    const report = await campaignReport(db);
    expect(report.campaigns[0]).toMatchObject({ name: "tiktok", joins: 1 });
    expect(report.untracked).toBe(0);
  });

  it("counts a join without a campaign link as untracked", async () => {
    expect(await onFreeChannelJoin(db, FREE_CHANNEL, join(702, null))).toBe("joined");
    const report = await campaignReport(db);
    expect(report.untracked).toBe(1);
  });

  it("ignores leaving, kicks, re-announcements and other chats", async () => {
    const base = { chatId: FREE_CHANNEL, userId: 703, inviteLink: null };
    expect(await onFreeChannelJoin(db, FREE_CHANNEL, { ...base, oldStatus: "member", newStatus: "left" })).toBe("ignored");
    expect(await onFreeChannelJoin(db, FREE_CHANNEL, { ...base, oldStatus: "member", newStatus: "kicked" })).toBe("ignored");
    expect(await onFreeChannelJoin(db, FREE_CHANNEL, { ...base, oldStatus: "member", newStatus: "administrator" })).toBe("ignored");
    expect(await onFreeChannelJoin(db, FREE_CHANNEL, { ...base, chatId: -100999, oldStatus: "left", newStatus: "member" })).toBe("ignored");
    const rows = await db.query("select 1 from channel_joins");
    expect(rows).toHaveLength(0);
  });

  it("welcomes a person once, even after leaving and rejoining", async () => {
    await makeUser(db, 704, 0);
    expect(await onFreeChannelJoin(db, FREE_CHANNEL, join(704, null))).toBe("joined");
    expect(await onFreeChannelJoin(db, FREE_CHANNEL, join(704, null))).toBe("joined");

    const jobs = await db.query("select 1 from jobs where kind = 'channel_welcome'");
    expect(jobs).toHaveLength(1);

    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg), { deadlineMs: 3000 });
    const welcomes = tg.sent.filter((m) => m.chatId === 704);
    expect(welcomes).toHaveLength(1);
    expect(welcomes[0].html).toContain("Welcome");
  });

  it("sends no welcome to a banned member", async () => {
    await makeUser(db, 705, 0);
    await db.query("update users set banned = true where id = 705");
    await onFreeChannelJoin(db, FREE_CHANNEL, join(705, null));
    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg), { deadlineMs: 3000 });
    expect(tg.sent.filter((m) => m.chatId === 705)).toHaveLength(0);
  });
});
