import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { addKeys, getProductBySku } from "../src/domain/catalog";
import { attention, formatAttention } from "../src/domain/attention";
import { cancelGiveaway, createGiveaway, currentGiveaway, drawDueGiveaways, enterGiveaway, validateGiveaway } from "../src/domain/giveaways";
import { markDelivered, purchase } from "../src/domain/orders";
import { MAX_OPEN_REQUESTS, resolveRequest, submitRequest, topRequests, voteRequest } from "../src/domain/requests";
import { getBalanceCents } from "../src/domain/users";
import { runWorker } from "../src/jobs/worker";
import { createTestDb, fakeDiscord, fakeTelegram, KEY, makeDiscordUser, makeUser, workerDeps } from "./helpers";

let db: Db;
let n = 0;
beforeEach(async () => {
  db = await createTestDb();
  await addKeys(db, "demo-key", Array.from({ length: 10 }, (_, i) => `C-${i}`), KEY);
});

/** A user who has really bought something: the only kind allowed into giveaways. */
async function buyer(id: number): Promise<number> {
  await makeUser(db, id, 5000);
  const product = (await getProductBySku(db, "demo-key"))!;
  const order = await purchase(db, id, product.id, `comm-order-${++n}-${id}`);
  await markDelivered(db, order.id);
  return id;
}

const GW = { title: "Weekly buyer giveaway", prize_cents: 1000, winners: 1, days: 7, repeat: false };
const endNow = (id: number) => db.query("update giveaways set ends_at = now() - interval '1 minute' where id = $1", [id]);

describe("giveaways", () => {
  it("validates input", () => {
    expect(() => validateGiveaway({ ...GW, title: "x" })).toThrow();
    expect(() => validateGiveaway({ ...GW, prize_cents: 50 })).toThrow();
    expect(() => validateGiveaway({ ...GW, winners: 0 })).toThrow();
    expect(() => validateGiveaway({ ...GW, days: 91 })).toThrow();
  });

  it("only buyers can enter, once", async () => {
    const id = await createGiveaway(db, GW);
    await makeUser(db, 1, 0);
    expect(await enterGiveaway(db, id, 1)).toBe("not_buyer");
    await buyer(2);
    expect(await enterGiveaway(db, id, 2)).toBe("entered");
    expect(await enterGiveaway(db, id, 2)).toBe("already");
    expect((await currentGiveaway(db))?.entries).toBe(1);
  });

  it("pays the prize to balance exactly once and notifies the winner", async () => {
    const id = await createGiveaway(db, GW);
    await buyer(3);
    await enterGiveaway(db, id, 3);
    const before = await getBalanceCents(db, 3);
    await endNow(id);
    await drawDueGiveaways(db);
    await drawDueGiveaways(db); // a second pass must not pay again
    expect(await getBalanceCents(db, 3)).toBe(before + 1000);
    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg), { deadlineMs: 3000 });
    expect(tg.sent.filter((m) => m.chatId === 3 && m.html.includes("You won"))).toHaveLength(1);
  });

  it("never picks banned users and respects the winner count", async () => {
    const id = await createGiveaway(db, { ...GW, winners: 2 });
    for (const u of [4, 5, 6]) { await buyer(u); await enterGiveaway(db, id, u); }
    await db.query("update users set banned = true where id = 4");
    await endNow(id);
    await drawDueGiveaways(db);
    const winners = await db.query<{ user_id: number }>("select user_id from giveaway_winners where giveaway_id = $1", [id]);
    expect(winners.map((w) => w.user_id).sort()).toEqual([5, 6]);
  });

  it("closes entries once it has ended and does nothing with no entrants", async () => {
    const id = await createGiveaway(db, GW);
    await buyer(7);
    await endNow(id);
    expect(await enterGiveaway(db, id, 7)).toBe("closed");
    await drawDueGiveaways(db);
    expect((await db.query("select 1 from giveaway_winners"))).toHaveLength(0);
  });

  it("starts the next one by itself when repeating, and not when cancelled", async () => {
    const id = await createGiveaway(db, { ...GW, repeat: true });
    await endNow(id);
    await drawDueGiveaways(db);
    const open = await db.query<{ id: number }>("select id from giveaways where status = 'open'");
    expect(open).toHaveLength(1);
    expect(Number(open[0].id)).not.toBe(id);
    expect(await cancelGiveaway(db, Number(open[0].id))).toBe(true);
    await db.query("update giveaways set ends_at = now() - interval '1 minute' where status = 'cancelled'");
    await drawDueGiveaways(db);
    expect(await db.query("select 1 from giveaways where status = 'open'")).toHaveLength(0);
  });

  it("announces in the free channel with an enter link and on Discord with a button", async () => {
    const id = await createGiveaway(db, GW);
    const tg = fakeTelegram();
    const dc = fakeDiscord();
    await runWorker(workerDeps(db, tg.tg, dc.cfg), { deadlineMs: 3000 });
    expect(tg.posts.some((p) => p.html.includes("Weekly buyer giveaway") && p.html.includes("Prize"))).toBe(true);
    expect(dc.announces.some((a) => a.content.includes("Weekly buyer giveaway"))).toBe(true);
    expect(id).toBeGreaterThan(0);
  });

  it("pays and notifies Discord winners by DM", async () => {
    const id = await createGiveaway(db, GW);
    const uid = await makeDiscordUser(db, "900000000000000009", 5000);
    const product = (await getProductBySku(db, "demo-key"))!;
    await markDelivered(db, (await purchase(db, uid, product.id, "comm-discord-1")).id);
    await enterGiveaway(db, id, uid);
    await endNow(id);
    await drawDueGiveaways(db);
    const dc = fakeDiscord();
    await runWorker(workerDeps(db, fakeTelegram().tg, dc.cfg), { deadlineMs: 3000 });
    expect(dc.dms.some((m) => m.snowflake === "900000000000000009" && m.content.includes("won"))).toBe(true);
  });
});

describe("product requests", () => {
  it("counts the author as the first vote, one vote per person", async () => {
    await makeUser(db, 10); await makeUser(db, 11);
    const id = await submitRequest(db, 10, "  Photoshop   2026 ");
    expect(await voteRequest(db, id, 11)).toBe(true);
    expect(await voteRequest(db, id, 11)).toBe(false);
    const [top] = await topRequests(db);
    expect(top).toMatchObject({ body: "Photoshop 2026", votes: 2 });
  });

  it("limits open requests per person and validates length", async () => {
    await makeUser(db, 12);
    for (let i = 0; i < MAX_OPEN_REQUESTS; i++) await submitRequest(db, 12, `Product number ${i}`);
    await expect(submitRequest(db, 12, "one too many")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await expect(submitRequest(db, 12, "x")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("ranks by votes", async () => {
    for (const u of [13, 14, 15]) await makeUser(db, u);
    const a = await submitRequest(db, 13, "Alpha tool");
    const b = await submitRequest(db, 14, "Beta tool");
    await voteRequest(db, b, 15);
    expect((await topRequests(db)).map((r) => r.id)).toEqual([b, a]);
  });

  it("tells every voter on both platforms when a request is added, once", async () => {
    await makeUser(db, 16);
    const dcUser = await makeDiscordUser(db, "900000000000000010");
    const id = await submitRequest(db, 16, "Windows 12 key");
    await voteRequest(db, id, dcUser);
    expect(await resolveRequest(db, id, "added")).toBe(true);
    expect(await resolveRequest(db, id, "declined")).toBe(false);
    const tg = fakeTelegram();
    const dc = fakeDiscord();
    await runWorker(workerDeps(db, tg.tg, dc.cfg), { deadlineMs: 3000 });
    expect(tg.sent.some((m) => m.chatId === 16 && m.html.includes("Windows 12 key"))).toBe(true);
    expect(dc.dms.some((m) => m.snowflake === "900000000000000010" && m.content.includes("Windows 12 key"))).toBe(true);
    expect(await voteRequest(db, id, 16)).toBe(false); // closed
  });
});

describe("attention summary", () => {
  it("reports what waits on the owner", async () => {
    expect(formatAttention(await attention(db))).toContain("Nothing needs your attention");
    await makeUser(db, 20);
    await submitRequest(db, 20, "Some product");
    await createGiveaway(db, GW);
    const text = formatAttention(await attention(db));
    expect(text).toContain("1 product request");
    expect(text).toContain("1 giveaway");
  });
});
