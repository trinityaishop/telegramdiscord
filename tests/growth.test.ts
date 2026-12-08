import { beforeEach, describe, expect, it } from "vitest";
import { buildSystemPrompt, parseAnswer } from "../src/assistant/assistant";
import type { LlmClient } from "../src/assistant/llm";
import type { Db } from "../src/db/client";
import { addKeys, getProductBySku, scheduleDrop, shopProduct, shopProducts, startFlashSale, upsertProduct, watchProduct } from "../src/domain/catalog";
import {
  addPromoter, funnelReport, getSettings, parseBonusTiers, promoterReport, recordEvent, runMarketingTick, setAttribution, setOptOut, updateSetting,
} from "../src/domain/marketing";
import { listOrders, purchase } from "../src/domain/orders";
import { addReviewComment, recordRating } from "../src/domain/reviews";
import { getBalanceCents, getUser } from "../src/domain/users";
import { buyVip } from "../src/domain/vip";
import { runWorker } from "../src/jobs/worker";
import { createTopup, handlePaymentWebhook } from "../src/payments/topups";
import type { ProviderPayment } from "../src/payments/provider";
import { createTestDb, fakeProvider, fakeTelegram, FREE_CHANNEL, KEY, log, makeUser, signedWebhook, VIP_CHANNEL, workerDeps, TOPUP_CFG } from "./helpers";

let db: Db;
beforeEach(async () => { db = await createTestDb(); });

const product = async (sku: string, price: number, kind: "key" | "course" = "key") =>
  upsertProduct(db, { sku, kind, title_en: sku, title_es: sku, description_en: "", description_es: "", price_cents: price, course_chat_id: kind === "course" ? -100 : null, image_url: null });

const jobs = (kind: string) => db.query<{ payload: Record<string, unknown>; run_at: Date }>("select payload, run_at from jobs where kind = $1 order by id", [kind]);

/** Simulates a paid top-up through the real webhook path. */
async function paidTopup(userId: number, cents: number) {
  const remote = new Map<string, ProviderPayment>();
  const provider = fakeProvider(remote);
  const { paymentId } = await createTopup(db, provider, TOPUP_CFG, log, userId, cents, "btc");
  const pid = String(Math.floor(Math.random() * 1e9));
  remote.set(pid, { orderId: paymentId, providerPaymentId: pid, status: "finished", priceCents: cents, priceCurrency: "usd", actuallyPaid: "1", payCurrency: "btc" });
  const w = signedWebhook({ payment_id: Number(pid), order_id: paymentId });
  await handlePaymentWebhook(db, provider, log, w.raw, w.headers);
  return paymentId;
}

describe("pricing: sales, VIP discount, early access", () => {
  it("applies sale price, then VIP discount on top", async () => {
    const p = await product("win", 2000);
    await addKeys(db, "win", ["a", "b", "c"], KEY);
    await makeUser(db, 1, 10_000);
    expect((await shopProduct(db, 1, "win"))!.price_cents).toBe(2000);
    await startFlashSale(db, "win", 1500, 2);
    expect((await shopProduct(db, 1, "win"))!).toMatchObject({ price_cents: 1500, base_price_cents: 2000, on_sale: true });
    await buyVip(db, 1, "monthly", "vip-pricing-1"); // 10% default
    expect((await shopProduct(db, 1, "win"))!).toMatchObject({ price_cents: 1350, vip_priced: true });
    const o = await purchase(db, 1, p.id, "price-idem-1");
    expect(o.price_cents).toBe(1350);
  });

  it("reverts to the regular price when the sale ends", async () => {
    await product("w2", 2000);
    await startFlashSale(db, "w2", 1000, 1);
    await db.query("update products set sale_ends_at = now() - interval '1 second'");
    await makeUser(db, 1);
    expect((await shopProduct(db, 1, "w2"))!.price_cents).toBe(2000);
  });

  it("rejects a flash price that isn't a discount", async () => {
    await product("w3", 2000);
    await expect(startFlashSale(db, "w3", 2500, 2)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("hides early-access drops from non-VIPs and blocks their purchase", async () => {
    const p = await product("drop1", 1000, "course");
    await scheduleDrop(db, "drop1", 24);
    await makeUser(db, 1, 5000);
    await makeUser(db, 2, 5000);
    await buyVip(db, 2, "monthly", "vip-early-0001");
    expect(await shopProduct(db, 1, "drop1")).toBeNull();
    await expect(purchase(db, 1, p.id, "early-idem-1")).rejects.toMatchObject({ code: "VIP_EARLY_ACCESS" });
    expect((await shopProduct(db, 2, "drop1"))!.early_access).toBe(true);
    await expect(purchase(db, 2, p.id, "early-idem-2")).resolves.toBeTruthy();
    const posts = await jobs("channel_post");
    expect(posts.map((j) => j.payload.type)).toEqual(["vip_drop", "new_drop"]);
    expect(posts[1].run_at.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000); // public post at drop time
  });
});

describe("bundles", () => {
  async function setupBundle() {
    await product("k1", 1000);
    await product("k2", 1500);
    await product("c1", 3000, "course");
    await addKeys(db, "k1", ["K1-A", "K1-B", "K1-C"], KEY);
    await addKeys(db, "k2", ["K2-A"], KEY);
    return upsertProduct(db, {
      sku: "pack", kind: "bundle", title_en: "Pack", title_es: "Pack", description_en: "", description_es: "",
      price_cents: 4500, course_chat_id: null, image_url: null, items: [{ sku: "k1", qty: 2 }, { sku: "k2", qty: 1 }, { sku: "c1", qty: 1 }],
    });
  }

  it("stock is the scarcest item; purchase creates one child per unit, charged once", async () => {
    const b = await setupBundle();
    await makeUser(db, 1, 10_000);
    expect((await shopProduct(db, 1, "pack"))!.available).toBe(1); // k2 has 1, k1 has 3/2=1
    const o = await purchase(db, 1, b.id, "bundle-idem-1");
    expect(o.status).toBe("delivered");
    const all = await listOrders(db, 1);
    const children = all.filter((x) => x.parent_order_id === o.id);
    expect(children.map((c) => c.sku).sort()).toEqual(["c1", "k1", "k1", "k2"]);
    expect(children.every((c) => c.price_cents === 0)).toBe(true);
    expect(children.filter((c) => c.kind === "key").every((c) => c.key_id)).toBe(true);
    expect(await getBalanceCents(db, 1)).toBe(5500);
    expect((await jobs("deliver_order")).length).toBe(4);
  });

  it("rolls back entirely when any item is out of stock", async () => {
    const b = await setupBundle();
    await makeUser(db, 1, 20_000);
    await purchase(db, 1, b.id, "bundle-idem-2");
    await expect(purchase(db, 1, b.id, "bundle-idem-3")).rejects.toMatchObject({ code: "OUT_OF_STOCK" });
    const [{ n }] = await db.query<{ n: number }>("select count(*)::int as n from product_keys where status = 'available'");
    expect(n).toBe(1); // K1-C untouched by the failed attempt
    expect(await getBalanceCents(db, 1)).toBe(15_500);
  });

  it("refuses bundles of bundles", async () => {
    await setupBundle();
    await expect(upsertProduct(db, { sku: "meta", kind: "bundle", title_en: "m", title_es: "m", description_en: "", description_es: "", price_cents: 1, course_chat_id: null, image_url: null, items: [{ sku: "pack", qty: 1 }] }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("top-up bonuses and referrals", () => {
  it("adds the tier bonus (default +5% from $50, +10% from $100)", async () => {
    await makeUser(db, 1);
    await paidTopup(1, 4000);
    expect(await getBalanceCents(db, 1)).toBe(4000);
    await paidTopup(1, 5000);
    expect(await getBalanceCents(db, 1)).toBe(4000 + 5250);
    await paidTopup(1, 10_000);
    expect(await getBalanceCents(db, 1)).toBe(4000 + 5250 + 11_000);
    expect(await db.query("select * from reconcile_wallets()")).toEqual([]);
  });

  it("personal win-back bonus beats the tier once, then resets", async () => {
    await makeUser(db, 1);
    await db.query("update users set next_topup_bonus_percent = 20 where id = 1");
    await paidTopup(1, 5000);
    expect(await getBalanceCents(db, 1)).toBe(6000);
    expect((await getUser(db, 1))!.next_topup_bonus_percent).toBe(0);
  });

  it("pays 10% of the first confirmed referral top-up, caps it, and ignores later top-ups", async () => {
    await makeUser(db, 1);
    await makeUser(db, 2);
    expect(await setAttribution(db, 2, "r_1")).toBe("ref");
    await paidTopup(2, 2000);
    expect(await getBalanceCents(db, 1)).toBe(200);
    expect((await jobs("referral_reward"))[0].payload).toMatchObject({ user_id: 1, cents: 200 });
    await paidTopup(2, 10_000);
    expect(await getBalanceCents(db, 1)).toBe(200);
    await makeUser(db, 3);
    await setAttribution(db, 3, "r_1");
    await paidTopup(3, 10_000);
    expect(await getBalanceCents(db, 1)).toBe(700);
    expect(await jobs("referral_reward")).toHaveLength(2);
  });

  it("stops referral rewards after referral_days", async () => {
    await makeUser(db, 1);
    await makeUser(db, 2);
    await setAttribution(db, 2, "r_1");
    await db.query("update users set created_at = now() - interval '200 days' where id = 2");
    await paidTopup(2, 2000);
    expect(await getBalanceCents(db, 1)).toBe(0);
  });
});

describe("attribution", () => {
  it("ignores self-referrals and unknown referrers", async () => {
    await makeUser(db, 1);
    expect(await setAttribution(db, 1, "r_1")).toBe("direct");
    await makeUser(db, 3);
    expect(await setAttribution(db, 3, "r_999")).toBe("direct");
  });

  it("does not attribute existing customers (no stealing referrals)", async () => {
    await makeUser(db, 1);
    await makeUser(db, 2);
    await db.query("update users set created_at = now() - interval '2 days' where id = 2");
    expect(await setAttribution(db, 2, "r_1")).toBe("direct");
    expect((await getUser(db, 2))!.referred_by).toBeNull();
  });

  it("first touch sticks; promoter codes and sources are recorded", async () => {
    await addPromoter(db, "Maria", "Maria TikTok", "15");
    await makeUser(db, 5);
    expect(await setAttribution(db, 5, "c_MARIA")).toBe("promo:maria");
    expect(await setAttribution(db, 5, "src_youtube")).toBe("promo:maria");
    await makeUser(db, 6);
    expect(await setAttribution(db, 6, "src_youtube")).toBe("src:youtube");
    await makeUser(db, 7);
    expect(await setAttribution(db, 7, "c_nobody")).toBe("direct");
  });

  it("promoter report sums attributed revenue and commission base", async () => {
    await addPromoter(db, "maria", "Maria", "20");
    const p = await product("pp", 1000, "course");
    await makeUser(db, 5, 5000);
    await setAttribution(db, 5, "c_maria");
    await purchase(db, 5, p.id, "promo-idem-1");
    const [row] = await promoterReport(db, 30);
    expect(row).toMatchObject({ code: "maria", users: 1, buyers: 1 });
    expect(Number(row.revenue)).toBe(1000);
  });

  it("funnel counts each stage by source", async () => {
    const p = await product("fp", 1000, "course");
    await makeUser(db, 8, 5000);
    await setAttribution(db, 8, "src_tiktok");
    await recordEvent(db, 8, "login");
    await purchase(db, 8, p.id, "funnel-idem-1");
    const rows = await funnelReport(db, 7);
    expect(rows.find((r) => r.source === "src:tiktok")).toMatchObject({ users: 1, logged_in: 1, purchased: 1 });
  });
});

describe("nudges", () => {
  it("unpaid invoice → one nudge after 1h; cap blocks a second message; dedupe across ticks", async () => {
    await makeUser(db, 1);
    const provider = fakeProvider(new Map());
    await createTopup(db, provider, { ...TOPUP_CFG, maxCents: 100_000, maxOpenInvoices: 5 }, log, 1, 2000, "btc");
    await db.query("update payments set created_at = now() - interval '2 hours'");
    await recordEvent(db, 1, "view", (await product("v1", 999, "course")).id);
    await db.query("update events set created_at = now() - interval '3 hours' where kind = 'view'");
    expect((await runMarketingTick(db)).nudges).toBe(1); // invoice wins, viewed blocked by cap
    expect((await jobs("nudge"))[0].payload.kind).toBe("invoice");
    await db.query("update users set last_marketing_at = now() - interval '25 hours'");
    expect((await runMarketingTick(db)).nudges).toBe(1);
    expect((await jobs("nudge"))[1].payload.kind).toBe("viewed");
    await db.query("update users set last_marketing_at = now() - interval '25 hours'");
    expect((await runMarketingTick(db)).nudges).toBe(0); // both already sent
  });

  it("respects opt-out", async () => {
    await makeUser(db, 1);
    await setOptOut(db, 1, true);
    await recordEvent(db, 1, "view", (await product("v2", 999, "course")).id);
    await db.query("update events set created_at = now() - interval '3 hours'");
    expect((await runMarketingTick(db)).nudges).toBe(0);
  });

  it("win-back grants the personal bonus to lapsed buyers", async () => {
    const p = await product("wb", 500, "course");
    await makeUser(db, 1, 5000);
    await purchase(db, 1, p.id, "winback-idem-1");
    await db.query("update orders set created_at = now() - interval '40 days'");
    await db.query("update users set last_seen_at = now() - interval '40 days'");
    await runMarketingTick(db);
    expect((await jobs("nudge")).map((j) => j.payload.kind)).toContain("winback");
    expect((await getUser(db, 1))!.next_topup_bonus_percent).toBe(10);
  });

  it("restock: 'notify me' fires once when keys arrive, plus a channel post", async () => {
    const p = await product("rs", 1000);
    await makeUser(db, 1);
    await watchProduct(db, 1, p.id);
    expect((await shopProduct(db, 1, "rs"))!.watching).toBe(true);
    const r = await addKeys(db, "rs", ["X1"], KEY);
    expect(r.notified).toBe(1);
    expect((await jobs("nudge"))[0].payload).toMatchObject({ kind: "restock", user_id: 1 });
    expect((await jobs("channel_post")).map((j) => j.payload.type)).toContain("restock");
    await addKeys(db, "rs", ["X2"], KEY);
    expect((await jobs("nudge")).length).toBe(1);
  });

  it("flash sale nudges recent viewers only", async () => {
    const p = await product("fs", 2000, "course");
    await makeUser(db, 1);
    await makeUser(db, 2);
    await recordEvent(db, 1, "view", p.id);
    const r = await startFlashSale(db, "fs", 1500, 3);
    expect(r.nudged).toBe(1);
  });

  it("schedules exactly one daily post per day", async () => {
    await runMarketingTick(db);
    await runMarketingTick(db);
    expect((await jobs("channel_post")).filter((j) => j.payload.type === "daily")).toHaveLength(1);
  });
});

describe("reviews", () => {
  it("only the buyer can rate, once; 4-5★ queue a channel post; comments attach", async () => {
    const p = await product("rv", 1000, "course");
    await makeUser(db, 1, 5000);
    await makeUser(db, 2);
    const o = await purchase(db, 1, p.id, "review-idem-1");
    expect((await jobs("review_request"))[0].run_at.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect(await recordRating(db, 2, o.id, 5)).toBe("not_found");
    expect(await recordRating(db, 1, o.id, 5)).toBe("saved");
    expect(await recordRating(db, 1, o.id, 1)).toBe("duplicate");
    expect((await jobs("channel_post")).map((j) => j.payload.type)).toContain("review");
    expect(await addReviewComment(db, 1, "  Great, instant!  ")).toEqual({ product: "rv", rating: 5 });
    expect((await shopProduct(db, 1, "rv"))!).toMatchObject({ rating_count: 1 });
  });

  it("low ratings are stored but not posted", async () => {
    const p = await product("rv2", 1000, "course");
    await makeUser(db, 1, 5000);
    const o = await purchase(db, 1, p.id, "review-idem-2");
    await recordRating(db, 1, o.id, 2);
    expect((await jobs("channel_post")).filter((j) => j.payload.type === "review")).toHaveLength(0);
  });
});

describe("worker: growth jobs end-to-end", () => {
  it("sends nudges with buy + opt-out buttons, and skips users who opted out meanwhile", async () => {
    const f = fakeTelegram();
    const p = await product("nb", 1000, "course");
    await makeUser(db, 1, 5000);
    await makeUser(db, 2, 0);
    await db.query("select enqueue_job('nudge', $1::jsonb)", [JSON.stringify({ user_id: 1, kind: "viewed", product_id: p.id })]);
    await db.query("select enqueue_job('nudge', $1::jsonb)", [JSON.stringify({ user_id: 2, kind: "viewed", product_id: p.id })]);
    await setOptOut(db, 2, true);
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 3000 });
    expect(f.sent.filter((m) => m.chatId === 1)).toHaveLength(1);
    expect(f.sent[0].html).toMatch(/already have the balance/);
    expect(f.sent.filter((m) => m.chatId === 2)).toHaveLength(0);
  });

  it("posts the daily deal, reviews and VIP drops to the right channels", async () => {
    const f = fakeTelegram();
    const p = await product("dd", 1990, "course");
    await makeUser(db, 1, 5000);
    const o = await purchase(db, 1, p.id, "daily-idem-1");
    await recordRating(db, 1, o.id, 5);
    await product("vd", 990, "course");
    await scheduleDrop(db, "vd", 12);
    await db.query("select enqueue_job('channel_post', '{\"type\":\"daily\"}'::jsonb)");
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 5000 });
    const free = f.posts.filter((x) => x.chatId === FREE_CHANNEL).map((x) => x.html);
    const vip = f.posts.filter((x) => x.chatId === VIP_CHANNEL).map((x) => x.html);
    expect(free.some((h) => h.includes("⭐⭐⭐⭐⭐") && h.includes("Verified purchase"))).toBe(true);
    expect(free.some((h) => h.includes("Deal of the day") && h.includes("dd"))).toBe(true);
    expect(vip.some((h) => h.includes("VIP early access") && h.includes("$8.91"))).toBe(true); // 990 − 10%
    expect(free.some((h) => h.includes("vd"))).toBe(false); // not public yet
  });

  it("assistant replies with only real catalog products as buttons", async () => {
    const f = fakeTelegram();
    await product("win11", 1990);
    await addKeys(db, "win11", ["W"], KEY);
    await makeUser(db, 1, 0);
    let seenSystem = "";
    const llm: LlmClient = {
      async complete(system) {
        seenSystem = system;
        return 'Sure! {"reply":"Windows 11 Pro is perfect for you.","skus":["win11","made-up-sku"]}';
      },
    };
    await db.query("select enqueue_job('assistant_reply', $1::jsonb)", [JSON.stringify({ user_id: 1, text: "need windows" })]);
    await runWorker({ ...workerDeps(db, f.tg), llm }, { deadlineMs: 3000 });
    expect(seenSystem).toContain("sku=win11");
    expect(f.sent[0].html).toBe("Windows 11 Pro is perfect for you.");
    const [{ n }] = await db.query<{ n: number }>("select count(*)::int as n from assistant_messages where user_id = 1");
    expect(n).toBe(2);
  });

  it("assistant failures produce one apology, never a retry storm", async () => {
    const f = fakeTelegram();
    await makeUser(db, 1);
    const llm: LlmClient = { async complete() { throw new Error("overloaded"); } };
    await db.query("select enqueue_job('assistant_reply', $1::jsonb)", [JSON.stringify({ user_id: 1, text: "hi" })]);
    const stats = await runWorker({ ...workerDeps(db, f.tg), llm }, { deadlineMs: 3000 });
    expect(stats.failed).toBe(0);
    expect(f.sent).toHaveLength(1);
  });
});

describe("settings + assistant parsing", () => {
  it("validates settings against ranges and whitelist", async () => {
    await updateSetting(db, "referral_percent", "15");
    expect((await getSettings(db)).referral_percent).toBe(15);
    await expect(updateSetting(db, "referral_percent", "80")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(updateSetting(db, "id; drop table users", "1")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await updateSetting(db, "topup_bonus", "100:10, 25:3");
    expect((await getSettings(db)).topup_bonus).toEqual([{ min_cents: 2500, percent: 3 }, { min_cents: 10000, percent: 10 }]);
    expect(parseBonusTiers("off")).toEqual([]);
    expect(() => parseBonusTiers("50:99")).toThrow();
  });

  it("parses model output defensively", () => {
    expect(parseAnswer('{"reply":"hi","skus":["a",3]}')).toEqual({ reply: "hi", skus: ["a"] });
    expect(parseAnswer("just text")).toEqual({ reply: "just text", skus: [] });
    expect(parseAnswer('{"broken": ')).toEqual({ reply: '{"broken":', skus: [] });
  });

  it("system prompt shows the viewer's own price and stock", async () => {
    await product("sp", 2000);
    await makeUser(db, 1, 0);
    const products = await shopProducts(db, 1);
    const prompt = buildSystemPrompt(products, "es", 1234);
    expect(prompt).toContain("Spanish");
    expect(prompt).toContain("sku=sp");
    expect(prompt).toContain("SOLD OUT");
    expect(prompt).toContain("$12.34");
  });
});

// Sanity: the base seed product is still purchasable through the new purchase path.
it("legacy key purchase still works after the growth migration", async () => {
  await makeUser(db, 1, 5000);
  await addKeys(db, "demo-key", ["Z"], KEY);
  const o = await purchase(db, 1, (await getProductBySku(db, "demo-key"))!.id, "legacy-idem-1");
  expect(o.key_id).toBeTruthy();
});
