import { PDFDocument } from "pdf-lib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/client";
import { getProductBySku, setProductAsset, upsertProduct } from "../src/domain/catalog";
import { quoteCoupon, upsertCoupon } from "../src/domain/coupons";
import { purchase } from "../src/domain/orders";
import { claimFreeSample, getFreeSample, hasClaimed } from "../src/domain/samples";
import { getBalanceCents } from "../src/domain/users";
import { setOptOut } from "../src/domain/marketing";
import { CryptoBotProvider, cryptoBotSignature } from "../src/payments/cryptobot";
import { createTopup } from "../src/payments/topups";
import { runWorker } from "../src/jobs/worker";
import { watermarkPdf } from "../src/lib/watermark";
import { createTestDb, fakeProvider, fakeTelegram, log, makeUser, TOPUP_CFG, workerDeps } from "./helpers";

let db: Db;
beforeEach(async () => { db = await createTestDb(); });

const keyProduct = async (sku: string, price: number) => {
  const p = await upsertProduct(db, { sku, kind: "key", title_en: sku, title_es: sku, description_en: "", description_es: "", price_cents: price, course_chat_id: null, image_url: null });
  await db.query("insert into product_keys(product_id, secret_enc, secret_hash) values ($1,'x',$2),($1,'y',$3)", [p.id, sku + "1", sku + "2"]);
  return p;
};

describe("coupons", () => {
  beforeEach(async () => {
    await makeUser(db, 1, 100_000);
    await keyProduct("win", 2000);
    await upsertCoupon(db, { code: "save25", percent: 25, maxUses: 2, perUser: true, minCents: 1000 });
  });

  it("quotes a discount (preview matches charge)", async () => {
    const q = await quoteCoupon(db, "SAVE25", 1, 2000);
    expect(q).toMatchObject({ code: "SAVE25", percent: 25, discount_cents: 500, final_cents: 1500 });
  });

  it("applies the discount at purchase, records redemption, charges the net", async () => {
    const p = (await getProductBySku(db, "win"))!;
    const o = await purchase(db, 1, p.id, "coupon-idem-1", "save25");
    expect(o).toMatchObject({ price_cents: 1500, discount_cents: 500, coupon_code: "SAVE25" });
    expect(await getBalanceCents(db, 1)).toBe(100_000 - 1500);
    const [r] = await db.query<{ discount_cents: number; uses: number }>(
      "select cr.discount_cents, c.uses from coupon_redemptions cr join coupons c on c.code = cr.code where cr.user_id = 1");
    expect(r).toMatchObject({ discount_cents: 500, uses: 1 });
  });

  it("blocks reuse by the same user, honours min, expiry and exhaustion", async () => {
    const p = (await getProductBySku(db, "win"))!;
    await purchase(db, 1, p.id, "coupon-idem-2", "SAVE25");
    await expect(purchase(db, 1, p.id, "coupon-idem-3", "SAVE25")).rejects.toMatchObject({ code: "COUPON_ALREADY_USED" });
    await expect(quoteCoupon(db, "SAVE25", 1, 500)).rejects.toMatchObject({ code: "COUPON_MIN_NOT_MET" });
    await expect(quoteCoupon(db, "NOPE", 1, 2000)).rejects.toMatchObject({ code: "COUPON_INVALID" });
    await db.query("update coupons set expires_at = now() - interval '1 day' where code = 'SAVE25'");
    await expect(quoteCoupon(db, "SAVE25", 2, 2000)).rejects.toMatchObject({ code: "COUPON_EXPIRED" });
  });

  it("stacks on sale + VIP price (discount applies to the already-reduced price)", async () => {
    await db.query("update products set sale_price_cents = 1000, sale_ends_at = now() + interval '1 hour' where sku = 'win'");
    const p = (await getProductBySku(db, "win"))!;
    const o = await purchase(db, 1, p.id, "coupon-idem-4", "save25");
    expect(o.price_cents).toBe(750); // 1000 sale → 25% off
  });

  it("purchases still work with no coupon", async () => {
    const p = (await getProductBySku(db, "win"))!;
    const o = await purchase(db, 1, p.id, "coupon-idem-5");
    expect(o).toMatchObject({ price_cents: 2000, discount_cents: 0, coupon_code: null });
  });
});

describe("file products + watermark", () => {
  async function samplePdf(): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]).drawText("hello");
    doc.addPage([400, 600]);
    return doc.save();
  }

  it("watermark stamps every page and survives a non-PDF gracefully", async () => {
    const pdf = await samplePdf();
    const out = await watermarkPdf(pdf, "@wild · id42");
    const parsed = await PDFDocument.load(out);
    expect(parsed.getPageCount()).toBe(2);
    expect(await watermarkPdf(new Uint8Array([1, 2, 3]), "x")).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("delivers a watermarked PDF as a document", async () => {
    const pdf = await samplePdf();
    const f = fakeTelegram({ assetBytes: pdf });
    const p = await upsertProduct(db, { sku: "guide", kind: "file", title_en: "Guide", title_es: "Guía", description_en: "", description_es: "", price_cents: 1500, course_chat_id: null, image_url: null, watermark: true });
    await setProductAsset(db, "guide", "FILEID", "guide.pdf", true, true);
    await makeUser(db, 42, 5000);
    await purchase(db, 42, p.id, "file-idem-1");
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 3000 });
    expect(f.docs).toHaveLength(1);
    expect(f.docs[0]).toMatchObject({ chatId: 42, filename: "guide.pdf" });
    expect(await PDFDocument.load(f.docs[0].bytes!)).toBeTruthy(); // valid PDF out
    const [o] = await db.query<{ status: string }>("select status from orders where user_id = 42");
    expect(o.status).toBe("delivered");
  });

  it("re-sends a non-watermarked asset by file_id", async () => {
    const f = fakeTelegram();
    const p = await upsertProduct(db, { sku: "zip", kind: "file", title_en: "Zip", title_es: "Zip", description_en: "", description_es: "", price_cents: 1000, course_chat_id: null, image_url: null });
    await setProductAsset(db, "zip", "ZIPID", "pack.zip", false, false);
    await makeUser(db, 1, 5000);
    await purchase(db, 1, p.id, "file-idem-2");
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 3000 });
    expect(f.docs[0]).toMatchObject({ chatId: 1, fileId: "ZIPID" });
  });
});

describe("free sample lead magnet", () => {
  async function sample() {
    const p = await upsertProduct(db, { sku: "freebie", kind: "file", title_en: "Starter pack", title_es: "Pack inicial", description_en: "", description_es: "", price_cents: 1, course_chat_id: null, image_url: null, free_sample: true });
    await setProductAsset(db, "freebie", "FID", "starter.pdf", true, false);
    return p;
  }

  it("claims once, is idempotent, costs nothing, and delivers", async () => {
    const f = fakeTelegram({ assetBytes: new Uint8Array([1]) });
    const p = await sample();
    await makeUser(db, 1, 0);
    expect(await getFreeSample(db, "freebie")).toBeTruthy();
    const o1 = await claimFreeSample(db, 1, p.id);
    expect(o1.price_cents).toBe(0);
    expect(await hasClaimed(db, 1, p.id)).toBe(true);
    const o2 = await claimFreeSample(db, 1, p.id);
    expect(o2.id).toBe(o1.id); // idempotent
    expect(await getBalanceCents(db, 1)).toBe(0);
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 3000 });
    expect(f.docs).toHaveLength(1); // delivered exactly once
  });

  it("is hidden from the paid catalog", async () => {
    await sample();
    await makeUser(db, 1, 0);
    const [{ n }] = await db.query<{ n: number }>("select count(*)::int n from shop_products(1) where sku = 'freebie'");
    expect(n).toBe(0);
  });

  it("getFreeSample returns null when unconfigured", async () => {
    expect(await getFreeSample(db, undefined)).toBeNull();
  });
});

describe("post-purchase upsell", () => {
  it("suggests a related product once, skips opted-out users and bundle children", async () => {
    const f = fakeTelegram();
    const a = await keyProduct("a", 1000);
    const b = await keyProduct("b", 1000);
    // user 2 bought both → co-purchase signal linking a↔b
    await makeUser(db, 2, 100_000);
    await purchase(db, 2, a.id, "up-seed-1");
    await purchase(db, 2, b.id, "up-seed-2");
    await makeUser(db, 1, 100_000);
    await purchase(db, 1, a.id, "up-idem-1");
    // run the queued upsell (dedupe/jitter aside, force it ready)
    await db.query("update jobs set run_at = now() where kind = 'upsell'");
    await runWorker(workerDeps(db, f.tg), { deadlineMs: 3000 });
    const upsell = f.sent.find((m) => m.chatId === 1 && m.html.includes("also like"));
    expect(upsell).toBeTruthy();

    await setOptOut(db, 1, true);
    const f2 = fakeTelegram();
    await purchase(db, 1, b.id, "up-idem-2");
    await db.query("update jobs set run_at = now() where kind = 'upsell' and status = 'queued'");
    await runWorker(workerDeps(db, f2.tg), { deadlineMs: 3000 });
    expect(f2.sent.some((m) => m.html.includes("also like"))).toBe(false);
  });
});

describe("CryptoBot provider", () => {
  const cfg = { apiToken: "123:TESTTOKEN", apiUrl: "https://pay.test/api" };

  it("signs and verifies its own webhooks (HMAC of body, key = sha256(token))", () => {
    const provider = new CryptoBotProvider(cfg);
    const body = JSON.stringify({ update_type: "invoice_paid", payload: { invoice_id: 7, payload: "order-uuid", status: "paid" } });
    const sig = cryptoBotSignature(body, cfg.apiToken);
    expect(provider.parseWebhook(body, new Headers({ "crypto-pay-api-signature": sig }))).toEqual({ providerPaymentId: "7", orderId: "order-uuid" });
    expect(provider.parseWebhook(body, new Headers({ "crypto-pay-api-signature": "bad" }))).toBeNull();
    expect(provider.parseWebhook("not json", new Headers({ "crypto-pay-api-signature": sig }))).toBeNull();
  });

  it("creates a fiat-USD invoice and returns its pay url", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { invoice_id: 55, bot_invoice_url: "https://t.me/CryptoBot?start=IV55" } })));
    const provider = new CryptoBotProvider(cfg, fetchMock);
    const inv = await provider.createInvoice({ paymentId: "pay-1", priceCents: 2500, payCurrency: "usdt", description: "d", callbackUrl: "c", successUrl: "s", cancelUrl: "x" });
    expect(inv).toEqual({ invoiceId: "55", invoiceUrl: "https://t.me/CryptoBot?start=IV55" });
    const sentBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sentBody).toMatchObject({ currency_type: "fiat", fiat: "USD", amount: "25.00", payload: "pay-1" });
    expect(fetchMock.mock.calls[0][1].headers["Crypto-Pay-API-Token"]).toBe(cfg.apiToken);
  });

  it("maps getInvoices status/amount back to our model", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { items: [{ invoice_id: 55, status: "paid", amount: "25.00", payload: "pay-1", paid_asset: "USDT", paid_amount: "25.0" }] } })));
    const provider = new CryptoBotProvider(cfg, fetchMock);
    const p = await provider.fetchPayment("55");
    expect(p).toMatchObject({ orderId: "pay-1", status: "finished", priceCents: 2500, priceCurrency: "usd", payCurrency: "usdt" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://pay.test/api/getInvoices?invoice_ids=55");
  });

  it("surfaces API errors", async () => {
    const provider = new CryptoBotProvider(cfg, vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false, error: { code: 400 } }))));
    await expect(provider.fetchPayment("55")).rejects.toThrow("cryptobot");
  });

  it("works end-to-end through createTopup like any provider", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { invoice_id: 90, bot_invoice_url: "https://t.me/CryptoBot?start=IV90" } })));
    const provider = new CryptoBotProvider(cfg, fetchMock);
    await makeUser(db, 1);
    const r = await createTopup(db, provider, TOPUP_CFG, log, 1, 5000, "usdt");
    expect(r.invoiceUrl).toContain("t.me/CryptoBot");
    const [p] = await db.query<{ provider: string; status: string }>("select provider, status from payments where id = $1", [r.paymentId]);
    expect(p).toMatchObject({ provider: "cryptobot", status: "waiting" });
  });
});

describe("deposit guards", () => {
  it("enforces a cooldown and a daily cap", async () => {
    await makeUser(db, 1);
    const provider = fakeProvider(new Map());
    const cfg = { ...TOPUP_CFG, cooldownSecs: 60, dailyCapCents: 10_000 };
    await createTopup(db, provider, cfg, log, 1, 5000, "usdttrc20");
    await expect(createTopup(db, provider, cfg, log, 1, 1000, "usdttrc20")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    // clear cooldown, now hit the daily cap ($50 already requested, cap $100, ask $60)
    await db.query("update payments set created_at = now() - interval '2 minutes'");
    await expect(createTopup(db, provider, { ...cfg, dailyCapCents: 10_000 }, log, 1, 6000, "usdttrc20")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await db.query("update payments set created_at = now() - interval '2 minutes'");
    await expect(createTopup(db, provider, { ...cfg, dailyCapCents: 10_000 }, log, 1, 4000, "usdttrc20")).resolves.toBeTruthy();
  });
});
