import { beforeEach, describe, expect, it } from "vitest";
import { decideVipJoin } from "../src/bot/join";
import type { Db } from "../src/db/client";
import { addKeys, getProductBySku, upsertProduct } from "../src/domain/catalog";
import { purchase } from "../src/domain/orders";
import { getBalanceCents } from "../src/domain/users";
import { buyVip, getMembership, isVipActive, processVipExpiries } from "../src/domain/vip";
import { runWorker } from "../src/jobs/worker";
import { ADMIN, createTestDb, fakeTelegram, KEY, log, makeUser, VIP_CHANNEL, workerDeps } from "./helpers";

let db: Db;
beforeEach(async () => { db = await createTestDb(); });

const expire = (userId: number) =>
  db.query("update vip_memberships set expires_at = now() - interval '1 minute' where user_id = $1", [userId]);

describe("VIP", () => {
  it("activates, extends from current expiry, and charges once per idempotency key", async () => {
    await makeUser(db, 1, 10_000);
    const m1 = await buyVip(db, 1, "monthly", "vip-key-0001");
    await buyVip(db, 1, "monthly", "vip-key-0001");
    expect(await getBalanceCents(db, 1)).toBe(10_000 - 1900);
    const m2 = await buyVip(db, 1, "monthly", "vip-key-0002");
    const days = (m2.expires_at.getTime() - m1.expires_at.getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(30); // stacked, not reset
  });

  it("auto-renews from balance at expiry", async () => {
    await makeUser(db, 1, 5000);
    await buyVip(db, 1, "monthly", "vip-key-0003");
    await expire(1);
    const r = await processVipExpiries(db, log);
    expect(r).toMatchObject({ renewed: 1, removed: 0 });
    expect(isVipActive(await getMembership(db, 1))).toBe(true);
    expect(await getBalanceCents(db, 1)).toBe(5000 - 2 * 1900);
    // A second tick must not charge again.
    await processVipExpiries(db, log);
    expect(await getBalanceCents(db, 1)).toBe(5000 - 2 * 1900);
  });

  it("removes members who cannot renew, once", async () => {
    await makeUser(db, 1, 1900);
    await buyVip(db, 1, "monthly", "vip-key-0004");
    await expire(1);
    expect((await processVipExpiries(db, log)).removed).toBe(1);
    expect((await processVipExpiries(db, log)).removed).toBe(0);
    const kicks = await db.query("select * from jobs where kind = 'vip_kick'");
    expect(kicks).toHaveLength(1);
  });

  it("respects auto-renew off", async () => {
    await makeUser(db, 1, 10_000);
    await buyVip(db, 1, "monthly", "vip-key-0005");
    await db.query("update vip_memberships set auto_renew = false");
    await expire(1);
    expect((await processVipExpiries(db, log)).removed).toBe(1);
    expect(await getBalanceCents(db, 1)).toBe(10_000 - 1900);
  });

  it("reminds once within 3 days of expiry", async () => {
    await makeUser(db, 1, 5000);
    await buyVip(db, 1, "monthly", "vip-key-0006");
    await db.query("update vip_memberships set expires_at = now() + interval '2 days'");
    expect((await processVipExpiries(db, log)).reminded).toBe(1);
    expect((await processVipExpiries(db, log)).reminded).toBe(0);
  });

  it("join gate approves active members only", async () => {
    const f = fakeTelegram();
    await makeUser(db, 1, 5000);
    await makeUser(db, 2, 0);
    await buyVip(db, 1, "monthly", "vip-key-0007");
    expect(await decideVipJoin(db, f.tg, VIP_CHANNEL, VIP_CHANNEL, 1)).toBe("approved");
    expect(await decideVipJoin(db, f.tg, VIP_CHANNEL, VIP_CHANNEL, 2)).toBe("declined");
    expect(await decideVipJoin(db, f.tg, VIP_CHANNEL, -1, 2)).toBe("ignored");
    expect(f.approved).toEqual([1]);
    expect(f.declined).toEqual([2]);
    expect(f.sent.find((m) => m.chatId === 2)?.html).toMatch(/VIP/);
  });
});

describe("worker", () => {
  it("delivers a key end-to-end and marks the order delivered", async () => {
    const f = fakeTelegram();
    await makeUser(db, 1, 5000);
    await addKeys(db, "demo-key", ["SECRET-<KEY>&1"], KEY);
    const p = (await getProductBySku(db, "demo-key"))!;
    const order = await purchase(db, 1, p.id, "w-idem-0001");
    const stats = await runWorker(workerDeps(db, f.tg), { deadlineMs: 5000 });
    expect(stats.failed).toBe(0);
    const msg = f.sent.find((m) => m.chatId === 1)!;
    expect(msg.html).toContain("SECRET-&lt;KEY&gt;&amp;1"); // HTML-escaped
    const [o] = await db.query<{ status: string }>("select status from orders where id = $1", [order.id]);
    expect(o.status).toBe("delivered");
    // stock 0 ≤ threshold → admin alerted
    expect(f.sent.some((m) => m.chatId === ADMIN && m.html.includes("Low stock"))).toBe(true);
  });

  it("delivers a course as a single-use invite link", async () => {
    const f = fakeTelegram();
    const c = await upsertProduct(db, { sku: "course-x", kind: "course", title_en: "Course X", title_es: "Curso X", description_en: "", description_es: "", price_cents: 1000, course_chat_id: -100555, image_url: null });
    await makeUser(db, 1, 5000);
    await purchase(db, 1, c.id, "w-idem-0002");
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 5000 });
    expect(f.sent.find((m) => m.chatId === 1)?.html).toContain("https://t.me/+invite_-100555_order-");
  });

  it("retries transient failures and succeeds", async () => {
    const f = fakeTelegram({ failSends: 1 });
    await makeUser(db, 1, 5000);
    await buyVip(db, 1, "monthly", "w-idem-0003");
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 2000 });
    const [j] = await db.query<{ status: string; attempts: number }>("select status, attempts from jobs where kind = 'vip_activated'");
    expect(j).toMatchObject({ status: "queued", attempts: 1 });
    await db.query("update jobs set run_at = now() where status = 'queued'"); // skip backoff
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 2000 });
    const [j2] = await db.query<{ status: string }>("select status from jobs where kind = 'vip_activated'");
    expect(j2.status).toBe("done");
    expect(f.sent.some((m) => m.html.includes("invite_-1002222_vip-1"))).toBe(true);
  });

  it("finishes delivery when the buyer blocked the bot (key stays on the web)", async () => {
    const f = fakeTelegram({ blocked: [1] });
    await makeUser(db, 1, 5000);
    await addKeys(db, "demo-key", ["K1", "K2", "K3", "K4"], KEY);
    await purchase(db, 1, (await getProductBySku(db, "demo-key"))!.id, "w-idem-0004");
    const stats = await runWorker(workerDeps(db, f.tg), { deadlineMs: 2000 });
    expect(stats.failed).toBe(0);
  });

  it("dead-letters after max attempts and alerts admins", async () => {
    const f = fakeTelegram();
    await db.query("select enqueue_job('no_such_kind', '{}'::jsonb)");
    await db.query("update jobs set max_attempts = 1");
    const stats = await runWorker(workerDeps(db, f.tg), { deadlineMs: 2000 });
    expect(stats.dead).toBe(1);
    expect(f.sent.some((m) => m.chatId === ADMIN && m.html.includes("no_such_kind"))).toBe(true);
  });

  it("does not kick a member who renewed after the kick was queued", async () => {
    const f = fakeTelegram();
    await makeUser(db, 1, 1900);
    await buyVip(db, 1, "monthly", "w-idem-0005");
    await expire(1);
    await processVipExpiries(db, log); // queues kick
    await db.query("select admin_credit(1, 1900)");
    await buyVip(db, 1, "monthly", "w-idem-0006"); // renews before worker runs
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 2000 });
    expect(f.removed).toEqual([]);
  });

  it("kicks an expired member from the VIP channel", async () => {
    const f = fakeTelegram();
    await makeUser(db, 1, 1900);
    await buyVip(db, 1, "monthly", "w-idem-0007");
    await expire(1);
    await processVipExpiries(db, log);
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 2000 });
    expect(f.removed).toEqual([{ chatId: VIP_CHANNEL, userId: 1 }]);
  });
});
