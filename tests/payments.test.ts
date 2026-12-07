import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/client";
import { getBalanceCents } from "../src/domain/users";
import { NowPaymentsProvider, signNowPayments, sortDeep } from "../src/payments/nowpayments";
import type { ProviderPayment } from "../src/payments/provider";
import { createTopup, handlePaymentWebhook } from "../src/payments/topups";
import { createTestDb, fakeProvider, IPN_SECRET, log, makeUser, signedWebhook, TOPUP_CFG } from "./helpers";

const cfg = { ...TOPUP_CFG, maxCents: 200_000, maxOpenInvoices: 3 };

let db: Db;
let remote: Map<string, ProviderPayment>;
let provider: ReturnType<typeof fakeProvider>;

beforeEach(async () => {
  db = await createTestDb();
  remote = new Map();
  provider = fakeProvider(remote);
  await makeUser(db, 1);
});

async function topup(cents = 2500) {
  return createTopup(db, provider, cfg, log, 1, cents, "usdttrc20");
}

function settle(paymentId: string, providerId: string, status: ProviderPayment["status"], cents = 2500) {
  remote.set(providerId, { orderId: paymentId, providerPaymentId: providerId, status, priceCents: cents, priceCurrency: "usd", actuallyPaid: "25", payCurrency: "usdttrc20" });
  return signedWebhook({ payment_id: Number(providerId), order_id: paymentId, payment_status: status });
}

describe("createTopup", () => {
  it("validates amount and currency", async () => {
    await expect(createTopup(db, provider, cfg, log, 1, 100, "btc")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(createTopup(db, provider, cfg, log, 1, 1000, "doge")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(createTopup(db, provider, cfg, log, 1, NaN, "btc")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("creates a waiting payment with an invoice url", async () => {
    const r = await topup();
    expect(r.invoiceUrl).toMatch(/^https:\/\/nowpayments\.io/);
    const [p] = await db.query<{ status: string }>("select status from payments where id = $1", [r.paymentId]);
    expect(p.status).toBe("waiting");
  });

  it("rate-limits open invoices", async () => {
    await topup(); await topup(); await topup();
    await expect(topup()).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("marks the payment failed if the provider errors", async () => {
    provider.createInvoice = vi.fn().mockRejectedValue(new Error("provider down"));
    await expect(topup()).rejects.toThrow("provider down");
    const [p] = await db.query<{ status: string }>("select status from payments");
    expect(p.status).toBe("failed");
  });
});

describe("payment webhook", () => {
  it("credits a finished payment exactly once across webhook retries", async () => {
    const { paymentId } = await topup();
    const w = settle(paymentId, "5001", "finished");
    expect((await handlePaymentWebhook(db, provider, log, w.raw, w.headers)).outcome).toBe("credited");
    expect((await handlePaymentWebhook(db, provider, log, w.raw, w.headers)).outcome).toBe("duplicate");
    expect(await getBalanceCents(db, 1)).toBe(2500);
    const jobs = await db.query<{ kind: string }>("select kind from jobs where kind = 'notify_topup'");
    expect(jobs).toHaveLength(1);
  });

  it("rejects a bad signature", async () => {
    const { paymentId } = await topup();
    settle(paymentId, "5002", "finished");
    const forged = { raw: JSON.stringify({ payment_id: 5002, order_id: paymentId }), headers: new Headers({ "x-nowpayments-sig": "00" }) };
    expect((await handlePaymentWebhook(db, provider, log, forged.raw, forged.headers)).http).toBe(401);
    expect(await getBalanceCents(db, 1)).toBe(0);
  });

  it("trusts the provider API, not the webhook body (status spoof)", async () => {
    const { paymentId } = await topup();
    settle(paymentId, "5003", "confirming"); // API truth: still confirming
    const lying = signedWebhook({ payment_id: 5003, order_id: paymentId, payment_status: "finished" });
    expect((await handlePaymentWebhook(db, provider, log, lying.raw, lying.headers)).outcome).toBe("status_updated");
    expect(await getBalanceCents(db, 1)).toBe(0);
  });

  it("rejects when the webhook order id does not match the provider's", async () => {
    const a = await topup();
    const b = await topup();
    settle(a.paymentId, "5004", "finished");
    const w = signedWebhook({ payment_id: 5004, order_id: b.paymentId });
    expect((await handlePaymentWebhook(db, provider, log, w.raw, w.headers)).outcome).toBe("mismatch");
  });

  it("sends amount mismatches to review, never credits", async () => {
    const a = await topup();
    const w1 = settle(a.paymentId, "5005", "finished", 100);
    expect((await handlePaymentWebhook(db, provider, log, w1.raw, w1.headers)).outcome).toBe("review");
    expect(await getBalanceCents(db, 1)).toBe(0);
    expect(await db.query("select * from jobs where kind = 'payment_review'")).toHaveLength(1);
  });

  it("auto-credits a near-full stablecoin underpayment (tolerance), full invoice amount", async () => {
    const a = await topup(2500);
    // $25 invoice, 24.60 USDT arrived = 98.4% ≥ 98% tolerance → credit the full $25.
    remote.set("5101", { orderId: a.paymentId, providerPaymentId: "5101", status: "partially_paid", priceCents: 2500, priceCurrency: "usd", actuallyPaid: "24.60", payCurrency: "usdttrc20" });
    const w = signedWebhook({ payment_id: 5101, order_id: a.paymentId });
    expect((await handlePaymentWebhook(db, provider, log, w.raw, w.headers, { underpayTolerance: 0.98 })).outcome).toBe("credited");
    expect(await getBalanceCents(db, 1)).toBe(2500);
  });

  it("reviews an underpayment below tolerance, and any non-stablecoin partial", async () => {
    const a = await topup(2500);
    remote.set("5102", { orderId: a.paymentId, providerPaymentId: "5102", status: "partially_paid", priceCents: 2500, priceCurrency: "usd", actuallyPaid: "20", payCurrency: "usdttrc20" });
    const w1 = signedWebhook({ payment_id: 5102, order_id: a.paymentId });
    expect((await handlePaymentWebhook(db, provider, log, w1.raw, w1.headers, { underpayTolerance: 0.98 })).outcome).toBe("review");
    const b = await topup(2500);
    remote.set("5103", { orderId: b.paymentId, providerPaymentId: "5103", status: "partially_paid", priceCents: 2500, priceCurrency: "usd", actuallyPaid: "0.0004", payCurrency: "btc" });
    const w2 = signedWebhook({ payment_id: 5103, order_id: b.paymentId });
    expect((await handlePaymentWebhook(db, provider, log, w2.raw, w2.headers, { underpayTolerance: 0.98 })).outcome).toBe("review");
    expect(await getBalanceCents(db, 1)).toBe(0);
  });

  it("flags a second on-chain payment against an already credited invoice", async () => {
    const { paymentId } = await topup();
    const w1 = settle(paymentId, "6001", "finished");
    await handlePaymentWebhook(db, provider, log, w1.raw, w1.headers);
    const w2 = settle(paymentId, "6002", "finished");
    expect((await handlePaymentWebhook(db, provider, log, w2.raw, w2.headers)).outcome).toBe("review");
    expect(await getBalanceCents(db, 1)).toBe(2500);
  });

  it("propagates transient provider errors so the webhook is retried", async () => {
    const { paymentId } = await topup();
    const w = signedWebhook({ payment_id: 7001, order_id: paymentId }); // not in remote → fetch throws
    await expect(handlePaymentWebhook(db, provider, log, w.raw, w.headers)).rejects.toThrow();
  });

  it("admin credit resolves a review payment and prevents a later double credit", async () => {
    const { paymentId } = await topup();
    await db.query("select admin_credit(1, 2500, $1)", [paymentId]);
    const w = settle(paymentId, "8001", "finished");
    await handlePaymentWebhook(db, provider, log, w.raw, w.headers);
    expect(await getBalanceCents(db, 1)).toBe(2500);
  });
});

describe("NOWPayments adapter", () => {
  it("signs with deep-sorted keys (HMAC-SHA512)", () => {
    expect(JSON.stringify(sortDeep({ b: 1, a: { d: 1, c: [{ z: 1, y: 2 }] } }))).toBe('{"a":{"c":[{"y":2,"z":1}],"d":1},"b":1}');
    expect(signNowPayments({ b: 1, a: 2 }, "s")).toBe(signNowPayments({ a: 2, b: 1 }, "s"));
  });

  it("parses a correctly signed webhook and rejects a tampered one", () => {
    const np = new NowPaymentsProvider({ apiKey: "k".repeat(12), ipnSecret: IPN_SECRET, apiUrl: "https://x" });
    const body = { payment_id: 1, order_id: "abc", payment_status: "finished", fee: { currency: "btc", depositFee: 0 } };
    const raw = JSON.stringify(body);
    const sig = signNowPayments(body, IPN_SECRET);
    expect(np.parseWebhook(raw, new Headers({ "x-nowpayments-sig": sig }))).toEqual({ providerPaymentId: "1", orderId: "abc" });
    expect(np.parseWebhook(raw.replace("abc", "abd"), new Headers({ "x-nowpayments-sig": sig }))).toBeNull();
    expect(np.parseWebhook("not json", new Headers({ "x-nowpayments-sig": sig }))).toBeNull();
  });

  it("maps the payment API response and sends the api key", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      payment_id: 42, payment_status: "finished", order_id: "o1", price_amount: 25.5, price_currency: "USD", actually_paid: 25.6, pay_currency: "USDTTRC20",
    })));
    const np = new NowPaymentsProvider({ apiKey: "secret-key-123", ipnSecret: IPN_SECRET, apiUrl: "https://api.test/v1" }, fetchMock);
    const p = await np.fetchPayment("42");
    expect(p).toMatchObject({ orderId: "o1", status: "finished", priceCents: 2550, priceCurrency: "usd", payCurrency: "usdttrc20" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.test/v1/payment/42");
    expect(fetchMock.mock.calls[0][1].headers["x-api-key"]).toBe("secret-key-123");
    await expect(np.fetchPayment("../admin")).rejects.toThrow("invalid payment id");
  });

  it("surfaces HTTP errors as ProviderError", async () => {
    const np = new NowPaymentsProvider({ apiKey: "k".repeat(12), ipnSecret: IPN_SECRET, apiUrl: "https://x" },
      vi.fn().mockResolvedValue(new Response("nope", { status: 503 })));
    await expect(np.createInvoice({ paymentId: "p", priceCents: 1000, payCurrency: "btc", description: "d", callbackUrl: "c", successUrl: "s", cancelUrl: "x" }))
      .rejects.toMatchObject({ name: "ProviderError", status: 503 });
  });
});
