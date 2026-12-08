import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { addKeys, getProductBySku } from "../src/domain/catalog";
import { buildDigest, formatDigest } from "../src/domain/digest";
import { runMarketingTick } from "../src/domain/marketing";
import { markDelivered, purchase } from "../src/domain/orders";
import { refundDeliveredOrder } from "../src/domain/refunds";
import { runWorker } from "../src/jobs/worker";
import { ADMIN, createTestDb, fakeTelegram, KEY, makeUser, workerDeps } from "./helpers";

let db: Db;
let productId: string;
beforeEach(async () => {
  db = await createTestDb();
  productId = (await getProductBySku(db, "demo-key"))!.id; // $9.90
  await addKeys(db, "demo-key", ["D-1", "D-2", "D-3"], KEY);
});

describe("daily digest", () => {
  it("counts sales and orders, excluding refunded orders", async () => {
    await makeUser(db, 1, 5000);
    const a = await purchase(db, 1, productId, "digest-order-1");
    const b = await purchase(db, 1, productId, "digest-order-2");
    await markDelivered(db, a.id);
    await markDelivered(db, b.id);
    await refundDeliveredOrder(db, b.id, { reason: "bad key", confirmed: true });
    const d = await buildDigest(db, 5);
    expect(d.orders).toBe(1);
    expect(d.salesCents).toBe(990);
    expect(d.topProduct).toEqual({ sku: "demo-key", sold: 1 });
  });

  it("flags low stock and orders waiting on delivery", async () => {
    const d = await buildDigest(db, 5);
    expect(d.lowStock).toEqual([{ sku: "demo-key", available: 3 }]);
    const text = formatDigest(d);
    expect(text).toContain("Low stock: demo-key (3 left)");
  });

  it("says nothing needs attention when everything is healthy", async () => {
    const text = formatDigest({
      newUsers: 0, orders: 0, salesCents: 0, topupsCents: 0, channelJoins: 0,
      waitingDelivery: 0, paymentsInReview: 0, deadJobs: 0, lowStock: [], topProduct: null,
    });
    expect(text).toContain("Nothing needs attention");
    expect(text).toContain("No sales yet");
  });

  it("is queued once per day no matter how often the cron ticks, and reaches the admin", async () => {
    await runMarketingTick(db);
    await runMarketingTick(db);
    await runMarketingTick(db);
    const jobs = await db.query("select 1 from jobs where kind = 'admin_digest'");
    expect(jobs).toHaveLength(1);
    await db.query("update jobs set run_at = now() where kind = 'admin_digest'");
    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg), { deadlineMs: 3000 });
    const msgs = tg.sent.filter((m) => m.chatId === ADMIN && m.html.includes("Daily digest"));
    expect(msgs).toHaveLength(1);
  });
});
