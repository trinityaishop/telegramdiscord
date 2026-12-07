import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { handleInteraction, type Interaction } from "../src/discord/interactions";
import { schedulePost } from "../src/domain/channel-posts";
import { addKeys, getProductBySku } from "../src/domain/catalog";
import { markDelivered, purchase } from "../src/domain/orders";
import { t } from "../src/i18n";
import { runWorker } from "../src/jobs/worker";
import { createTestDb, fakeDiscord, fakeTelegram, KEY, log, makeDiscordUser, workerDeps } from "./helpers";

// Discord parity: every notice a Telegram buyer gets reaches a Discord buyer too, the
// review rating buttons work end to end, and free-channel posts reach the announce channel.

const SNOW = "900000000000000777";
const OTHER = "900000000000000888";
const ANNOUNCE = "300000000000000003";
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  await addKeys(db, "demo-key", ["KEY-PAR-1", "KEY-PAR-2"], KEY);
});

async function enqueue(kind: string, payload: object) {
  await db.query("select enqueue_job($1, $2::jsonb, null, now())", [kind, JSON.stringify(payload)]);
}

async function runJobs(dc: ReturnType<typeof fakeDiscord>) {
  await runWorker(workerDeps(db, fakeTelegram().tg, dc.cfg), { deadlineMs: 3000 });
}

const component = (over: Partial<Interaction>): Interaction => ({
  type: 3,
  member: { user: { id: SNOW, username: "wild", global_name: "Wild" } },
  guild_id: "g",
  ...over,
});

describe("Discord buyers get the same notices as Telegram buyers", () => {
  it("DMs a top-up credit notice", async () => {
    const uid = await makeDiscordUser(db, SNOW, 1000);
    await enqueue("admin_credit_notice", { user_id: uid, cents: 500 });
    const dc = fakeDiscord();
    await runJobs(dc);
    expect(dc.dms).toHaveLength(1);
    expect(dc.dms[0].snowflake).toBe(SNOW);
    expect(dc.dms[0].content).toMatch(/\$5\.00/);
    expect(dc.dms[0].content).not.toContain("<b>");
  });

  it("DMs a referral reward", async () => {
    const uid = await makeDiscordUser(db, SNOW, 0);
    await enqueue("referral_reward", { user_id: uid, cents: 250 });
    const dc = fakeDiscord();
    await runJobs(dc);
    expect(dc.dms).toHaveLength(1);
    expect(dc.dms[0].content).toContain("earned");
    expect(dc.dms[0].content).toMatch(/\$2\.50/);
  });

  it("DMs a VIP renewal reminder that points to /vip", async () => {
    const uid = await makeDiscordUser(db, SNOW, 0);
    await enqueue("vip_reminder", { user_id: uid, expires_at: new Date(Date.now() + 2 * 86_400_000).toISOString(), auto_renew: false });
    const dc = fakeDiscord();
    await runJobs(dc);
    expect(dc.dms).toHaveLength(1);
    expect(dc.dms[0].content).toContain("`/vip`");
  });

  it("DMs a review request with five rating buttons tied to the order", async () => {
    const uid = await makeDiscordUser(db, SNOW, 2000);
    const productId = (await getProductBySku(db, "demo-key"))!.id;
    const order = await purchase(db, uid, productId, "parity-order-1");
    await markDelivered(db, order.id);
    await enqueue("review_request", { order_id: order.id });
    const dc = fakeDiscord();
    await runJobs(dc);
    expect(dc.dms).toHaveLength(1);
    const rows = dc.dms[0].components as { components: { custom_id: string }[] }[];
    expect(rows[0].components.map((b) => b.custom_id)).toEqual([1, 2, 3, 4, 5].map((n) => `rv:${order.id}:${n}`));
  });

  it("does not ask for a review of an order that is already rated", async () => {
    const uid = await makeDiscordUser(db, SNOW, 2000);
    const productId = (await getProductBySku(db, "demo-key"))!.id;
    const order = await purchase(db, uid, productId, "parity-order-2");
    await markDelivered(db, order.id);
    await db.query("insert into reviews (user_id, order_id, product_id, rating) values ($1, $2, $3, 5)", [uid, order.id, productId]);
    await enqueue("review_request", { order_id: order.id });
    const dc = fakeDiscord();
    await runJobs(dc);
    expect(dc.dms).toHaveLength(0);
  });
});

describe("review rating buttons", () => {
  it("records the rating for the clicker's own order", async () => {
    const uid = await makeDiscordUser(db, SNOW, 2000);
    const productId = (await getProductBySku(db, "demo-key"))!.id;
    const order = await purchase(db, uid, productId, "parity-order-3");
    await markDelivered(db, order.id);
    const dc = fakeDiscord();
    const deps = { db, cfg: dc.cfg as never, botUsername: "ShopBot", appUrl: "https://shop.test", log, onQueued: () => {} };
    const res = await handleInteraction(component({ data: { custom_id: `rv:${order.id}:4` } }), deps);
    expect((res as { data: { content: string } }).data.content).toBe(t("en").reviewThanks);
    const [row] = await db.query<{ rating: number }>("select rating from reviews where order_id = $1", [order.id]);
    expect(row.rating).toBe(4);
  });

  it("refuses to rate someone else's order and records nothing", async () => {
    const owner = await makeDiscordUser(db, SNOW, 2000);
    await makeDiscordUser(db, OTHER, 0);
    const productId = (await getProductBySku(db, "demo-key"))!.id;
    const order = await purchase(db, owner, productId, "parity-order-4");
    await markDelivered(db, order.id);
    const dc = fakeDiscord();
    const deps = { db, cfg: dc.cfg as never, botUsername: "ShopBot", appUrl: "https://shop.test", log, onQueued: () => {} };
    const res = await handleInteraction(component({ member: { user: { id: OTHER, username: "x" } }, data: { custom_id: `rv:${order.id}:5` } }), deps);
    expect((res as { data: { content: string } }).data.content).not.toBe(t("en").reviewThanks);
    const rows = await db.query("select 1 from reviews where order_id = $1", [order.id]);
    expect(rows).toHaveLength(0);
  });

  it("rejects malformed ratings", async () => {
    const dc = fakeDiscord();
    const deps = { db, cfg: dc.cfg as never, botUsername: "ShopBot", appUrl: "https://shop.test", log, onQueued: () => {} };
    const res = await handleInteraction(component({ data: { custom_id: "rv:not-a-uuid:9" } }), deps);
    expect((res as { data: { content: string } }).data.content).not.toBe(t("en").reviewThanks);
  });
});

describe("free-channel posts reach Discord", () => {
  it("mirrors a scheduled free-channel post to the announce channel", async () => {
    await schedulePost(db, { channel: "free", bodyHtml: "<b>Flash</b> sale", imageUrl: null, sendAt: new Date(Date.now() + 3_600_000) });
    await db.query("update jobs set run_at = now() where kind = 'channel_custom'");
    const dc = fakeDiscord();
    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg, dc.cfg), { deadlineMs: 3000 });
    // Stocking keys in beforeEach also queues a new-drop post, so filter to this post's text.
    expect(tg.posts.filter((p) => p.html.includes("Flash"))).toHaveLength(1);
    expect(dc.announces.filter((a) => a.content.includes("Flash"))).toEqual([{ channelId: ANNOUNCE, content: "**Flash** sale" }]);
  });

  it("a Discord failure does not repeat or fail the Telegram post", async () => {
    await schedulePost(db, { channel: "free", bodyHtml: "Hello", imageUrl: null, sendAt: new Date(Date.now() + 3_600_000) });
    await db.query("update jobs set run_at = now() where kind = 'channel_custom'");
    const dc = fakeDiscord();
    (dc.gateway as unknown as { announce: (c: string, t: string) => Promise<void> }).announce = async () => { throw new Error("discord down"); };
    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg, dc.cfg), { deadlineMs: 3000 });
    expect(tg.posts.filter((p) => p.html === "Hello")).toHaveLength(1);
    const [row] = await db.query<{ status: string }>("select status from channel_posts where body_html = 'Hello'");
    expect(row.status).toBe("sent");
  });

  it("VIP-channel posts are never mirrored to Discord", async () => {
    await schedulePost(db, { channel: "vip", bodyHtml: "Members only", imageUrl: null, sendAt: new Date(Date.now() + 3_600_000) });
    await db.query("update jobs set run_at = now() where kind = 'channel_custom'");
    const dc = fakeDiscord();
    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg, dc.cfg), { deadlineMs: 3000 });
    expect(tg.posts.filter((p) => p.html === "Members only")).toHaveLength(1);
    expect(dc.announces.filter((a) => a.content.includes("Members only"))).toHaveLength(0);
  });
});
