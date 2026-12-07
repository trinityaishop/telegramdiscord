import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { shopProduct, shopProducts, shopProductById, upsertProduct, getProductBySku, setProductActive } from "../src/domain/catalog";
import { listPendingOrders, releaseOrder, refundOrder } from "../src/domain/supplier";
import { getBalanceCents } from "../src/domain/users";
import { supplierHandlers } from "../src/jobs/supplier";
import type { WorkerDeps } from "../src/jobs/common";
import { createTopup, creditPaid, type TopupConfig } from "../src/payments/topups";
import { handlePaymentWebhook } from "../src/payments/topups";
import type { PaymentProvider, ProviderPayment } from "../src/payments/provider";
import { checkStarsCheckout, completeStarsPayment, createStarsPurchase, starsFor } from "../src/payments/stars";
import { createTestDb, fakeTelegram, KEY, log, makeUser } from "./helpers";

let db: Db;
let fileProductId: string;
const CFG: TopupConfig = {
  appUrl: "https://shop.test", minCents: 500, maxCents: 200_000, maxOpenInvoices: 3,
  cooldownSecs: 0, dailyCapCents: 100_000, underpayTolerance: 0.98,
};

/** A fake CryptoBot: creates invoices and reports them paid on demand. */
function fakeCryptoBot() {
  const provider: PaymentProvider = {
    name: "cryptobot",
    async createInvoice(input) { return { invoiceId: `inv-${input.paymentId.slice(0, 8)}`, invoiceUrl: `https://pay.test/${input.paymentId}` }; },
    parseWebhook(rawBody) {
      const v = JSON.parse(rawBody) as { orderId: string; providerPaymentId: string };
      return { orderId: v.orderId, providerPaymentId: v.providerPaymentId };
    },
    async fetchPayment(providerPaymentId): Promise<ProviderPayment> {
      return { orderId: paidOrderId, providerPaymentId, status: "finished", priceCents: paidCents, priceCurrency: "usd", actuallyPaid: "15", payCurrency: "usdt" };
    },
  };
  let paidOrderId = "";
  let paidCents = 0;
  return { provider, setPaid(orderId: string, cents: number) { paidOrderId = orderId; paidCents = cents; } };
}

function depsFor(tg: ReturnType<typeof fakeTelegram>["tg"]): WorkerDeps {
  return {
    db, tg, log,
    cfg: { keysEncryptionKey: KEY, vipChannelId: -100, freeChannelId: -101, adminIds: [999], lowStockThreshold: 1, appUrl: "https://shop.test", botUsername: "shopbot" },
  };
}

beforeEach(async () => {
  db = await createTestDb();
  fileProductId = (await upsertProduct(db, {
    sku: "guide-pdf", kind: "file", title_en: "Guide", title_es: "Guía", description_en: "d", description_es: "d",
    price_cents: 1500, course_chat_id: null, image_url: null, free_sample: false, watermark: false,
    supplier: null, supplier_product_id: null, preorder: false,
  })).id;
});

describe("crypto purchase", () => {
  it("a confirmed invoice credits the wallet and buys the product in one step", async () => {
    await makeUser(db, 1, 0);
    const bot = fakeCryptoBot();
    const { paymentId } = { paymentId: (await createTopup(db, bot.provider, CFG, log, 1, 1500, "usdt", { productId: fileProductId, title: "Guide" })).paymentId };
    bot.setPaid(paymentId, 1500);
    const body = JSON.stringify({ orderId: paymentId, providerPaymentId: "cb-1" });
    const result = await handlePaymentWebhook(db, bot.provider, log, body, new Headers(), { underpayTolerance: 0.98 });
    expect(result.outcome).toBe("credited");
    const orders = await db.query<{ status: string; idempotency_key: string }>("select status, idempotency_key from orders where user_id = 1");
    expect(orders).toHaveLength(1);
    expect(orders[0].idempotency_key).toBe(`pay:${paymentId}`);
    expect(await getBalanceCents(db, 1)).toBe(0); // money in, then spent on the item
    expect(await db.query("select 1 from ledger_entries where kind = 'topup' and ref_id = $1", [paymentId])).toHaveLength(2);
  });

  it("a repeated webhook for the same invoice does not buy twice", async () => {
    await makeUser(db, 1, 0);
    const bot = fakeCryptoBot();
    const { paymentId } = await createTopup(db, bot.provider, CFG, log, 1, 1500, "usdt", { productId: fileProductId, title: "Guide" });
    bot.setPaid(paymentId, 1500);
    const body = JSON.stringify({ orderId: paymentId, providerPaymentId: "cb-2" });
    await handlePaymentWebhook(db, bot.provider, log, body, new Headers(), { underpayTolerance: 0.98 });
    await handlePaymentWebhook(db, bot.provider, log, body, new Headers(), { underpayTolerance: 0.98 });
    expect(await db.query("select 1 from orders where user_id = 1")).toHaveLength(1);
  });

  it("a plain top-up still only credits the wallet", async () => {
    await makeUser(db, 1, 0);
    const bot = fakeCryptoBot();
    const { paymentId } = await createTopup(db, bot.provider, CFG, log, 1, 2000, "usdt");
    bot.setPaid(paymentId, 2000);
    await handlePaymentWebhook(db, bot.provider, log, JSON.stringify({ orderId: paymentId, providerPaymentId: "cb-3" }), new Headers(), { underpayTolerance: 0.98 });
    expect(await getBalanceCents(db, 1)).toBe(2000);
    expect(await db.query("select 1 from orders where user_id = 1")).toHaveLength(0);
  });

  it("when the item can't be bought the money stays as balance and the buyer is told", async () => {
    await makeUser(db, 1, 0);
    const bot = fakeCryptoBot();
    const { paymentId } = await createTopup(db, bot.provider, CFG, log, 1, 1500, "usdt", { productId: fileProductId, title: "Guide" });
    await setProductActive(db, "guide-pdf", false);
    bot.setPaid(paymentId, 1500);
    await handlePaymentWebhook(db, bot.provider, log, JSON.stringify({ orderId: paymentId, providerPaymentId: "cb-4" }), new Headers(), { underpayTolerance: 0.98 });
    expect(await getBalanceCents(db, 1)).toBe(1500);
    const tg = fakeTelegram();
    await supplierHandlers.purchase_unfulfilled({ payment_id: paymentId, reason: "PRODUCT_UNAVAILABLE" }, depsFor(tg.tg));
    expect(tg.sent.some((m) => m.chatId === 1 && m.html.includes("balance"))).toBe(true);
  });
});

describe("Telegram Stars purchase", () => {
  it("prices in whole Stars, rounding up", () => {
    expect(starsFor(1500, 80)).toBe(1200); // $15 at 80 Stars per USD
    expect(starsFor(1, 80)).toBe(1);
    expect(() => starsFor(0, 80)).toThrow();
  });

  it("checkout is accepted only for the exact stored amount", async () => {
    await makeUser(db, 1, 0);
    const { paymentId, stars } = await createStarsPurchase(db, log, { userId: 1, productId: fileProductId, priceCents: 1500, starsPerUsd: 80 });
    expect(await checkStarsCheckout(db, paymentId, stars)).toEqual({ ok: true });
    expect((await checkStarsCheckout(db, paymentId, stars + 1)).ok).toBe(false);
    expect((await checkStarsCheckout(db, "not-a-uuid", stars)).ok).toBe(false);
  });

  it("payment buys the product once, and a repeated confirmation returns the same order", async () => {
    await makeUser(db, 1, 0);
    const { paymentId, stars } = await createStarsPurchase(db, log, { userId: 1, productId: fileProductId, priceCents: 1500, starsPerUsd: 80 });
    const first = await completeStarsPayment(db, paymentId, "charge-1", stars);
    const second = await completeStarsPayment(db, paymentId, "charge-1", stars);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(await db.query("select 1 from orders where user_id = 1")).toHaveLength(1);
    expect(await getBalanceCents(db, 1)).toBe(0);
    expect((await checkStarsCheckout(db, paymentId, stars)).ok).toBe(false); // already paid
  });

  it("a product sold out between checkout and payment leaves the Stars as balance", async () => {
    await makeUser(db, 1, 0);
    const { paymentId, stars } = await createStarsPurchase(db, log, { userId: 1, productId: fileProductId, priceCents: 1500, starsPerUsd: 80 });
    await setProductActive(db, "guide-pdf", false);
    expect(await completeStarsPayment(db, paymentId, "charge-2", stars)).toBeNull();
    expect(await getBalanceCents(db, 1)).toBe(1500);
  });
});

describe("storefront never exposes the supplier", () => {
  it("buyer-facing product rows carry no supplier fields", async () => {
    await upsertProduct(db, {
      sku: "supplied-win", kind: "supplied", title_en: "Win", title_es: "Win", description_en: "d", description_es: "d",
      price_cents: 1500, course_chat_id: null, image_url: null, free_sample: false, watermark: false,
      supplier: "eklas", supplier_product_id: 42, preorder: false,
    });
    await makeUser(db, 1, 0);
    const one = await shopProduct(db, 1, "supplied-win");
    const byId = await shopProductById(db, 1, (await getProductBySku(db, "supplied-win"))!.id);
    const all = await shopProducts(db, 1);
    for (const row of [one, byId, ...all]) {
      expect(row).toBeTruthy();
      expect(Object.keys(row!)).not.toContain("supplier");
      expect(Object.keys(row!)).not.toContain("supplier_product_id");
      expect(JSON.stringify(row)).not.toMatch(/eklas/i);
    }
  });
});

describe("deliveries that are not immediate (admin tools)", () => {
  it("lists pending orders, releases a pre-order, and refunds on request", async () => {
    await upsertProduct(db, {
      sku: "pre-guide", kind: "file", title_en: "Pre", title_es: "Pre", description_en: "d", description_es: "d",
      price_cents: 1500, course_chat_id: null, image_url: null, free_sample: false, watermark: false,
      supplier: null, supplier_product_id: null, preorder: true,
    });
    await makeUser(db, 1, 5000);
    const { purchase } = await import("../src/domain/orders");
    const pre = await getProductBySku(db, "pre-guide");
    const order = await purchase(db, 1, pre!.id, "pending-idem-1");
    expect((await listPendingOrders(db)).map((o) => o.id)).toContain(order.id);

    await releaseOrder(db, order.id);
    expect((await listPendingOrders(db)).map((o) => o.id)).not.toContain(order.id);

    const second = await purchase(db, 1, pre!.id, "pending-idem-2");
    expect(await refundOrder(db, second.id)).toBe(true);
    expect(await refundOrder(db, second.id)).toBe(false); // idempotent
    expect(await getBalanceCents(db, 1)).toBe(5000 - 1500); // the first pre-order is still charged
  });

  it("creditPaid routes a top-up to the wallet only", async () => {
    await makeUser(db, 1, 0);
    const bot = fakeCryptoBot();
    const { paymentId } = await createTopup(db, bot.provider, CFG, log, 1, 700, "usdt");
    const [pay] = await db.query<{ id: string; user_id: number; purpose: "topup" | "purchase"; product_id: string | null; provider: string; price_cents: number; pay_currency: string; pay_status: string; status: string; provider_invoice_id: string | null; provider_payment_id: string | null; actually_paid: string | null; invoice_url: string | null; credited_at: Date | null; created_at: Date; }>("select * from payments where id = $1", [paymentId]);
    expect(await creditPaid(db, pay as never, "cb-5", "7")).toBe(true);
    expect(await getBalanceCents(db, 1)).toBe(700);
  });
});
