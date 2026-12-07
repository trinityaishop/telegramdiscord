import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { upsertProduct, getProductBySku } from "../src/domain/catalog";
import { purchase } from "../src/domain/orders";
import { releasePreorders } from "../src/domain/supplier";
import { getBalanceCents } from "../src/domain/users";
import { supplierHandlers } from "../src/jobs/supplier";
import type { WorkerDeps } from "../src/jobs/common";
import { decryptSecret } from "../src/lib/security";
import { createTestDb, fakeTelegram, KEY, log, makeUser } from "./helpers";

const ADMIN = 999;
const PRICE = 1500;
const UPSTREAM_ID = 42;

let db: Db;
let productId: string;

function envelope(data: unknown, status = 200) {
  return new Response(JSON.stringify({ success: true, data }), { status, headers: { "content-type": "application/json" } });
}
function upstreamOrder(status: string, extra: Record<string, unknown> = {}) {
  return {
    id: 9001, status, product_id: UPSTREAM_ID, quantity: 1, total_price: 15, currency: "USD",
    client_order_id: null, items: [], content: null, balance: null, created_at: "2026-12-07T00:00:00Z", ...extra,
  };
}
function errorResponse(status: number, code: string) {
  return new Response(JSON.stringify({ success: false, error: { code } }), { status, headers: { "content-type": "application/json" } });
}

/** Scripted upstream: each call returns the next queued response and records what was sent. */
function scriptedEklas(...responses: Response[]) {
  const calls: { url: string; method: string; body: Record<string, unknown> | null }[] = [];
  const fetchImpl = async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    const next = responses.shift();
    if (!next) throw new Error("unexpected upstream call");
    return next;
  };
  return { fetchImpl, calls };
}

function depsFor(tg: ReturnType<typeof fakeTelegram>["tg"], supplierFetch?: typeof fetch, eklasApiKey: string | null = "test-eklas-key"): WorkerDeps {
  return {
    db, tg, log, supplierFetch,
    cfg: {
      keysEncryptionKey: KEY, vipChannelId: -100, freeChannelId: -101, adminIds: [ADMIN],
      lowStockThreshold: 1, appUrl: "https://shop.test", botUsername: "shopbot", eklasApiKey: eklasApiKey ?? undefined,
    },
  };
}

async function orderOf(userId: number) {
  const [o] = await db.query<{ id: string; status: string }>("select id, status from orders where user_id = $1 order by created_at desc limit 1", [userId]);
  return o;
}

beforeEach(async () => {
  db = await createTestDb();
  const p = await upsertProduct(db, {
    sku: "eklas-win", kind: "supplied", title_en: "Windows key", title_es: "Clave Windows",
    description_en: "d", description_es: "d", price_cents: PRICE, course_chat_id: null, image_url: null,
    free_sample: false, watermark: false, supplier: "eklas", supplier_product_id: UPSTREAM_ID, preorder: false,
  });
  productId = p.id;
  await makeUser(db, 1, 5000);
});

describe("supplied purchase routing", () => {
  it("charges the buyer and queues a supplier_order job, not a local delivery", async () => {
    const order = await purchase(db, 1, productId, "sup-idem-1");
    expect(order.status).toBe("paid");
    expect(await getBalanceCents(db, 1)).toBe(5000 - PRICE);
    const kinds = (await db.query<{ kind: string }>("select kind from jobs")).map((j) => j.kind);
    expect(kinds).toContain("supplier_order");
    expect(kinds).not.toContain("deliver_order");
  });

  it("rejects a supplied product that has no supplier attached", async () => {
    await expect(upsertProduct(db, {
      sku: "bad-sup", kind: "supplied", title_en: "x", title_es: "x", description_en: "x", description_es: "x",
      price_cents: 100, course_chat_id: null, image_url: null, free_sample: false, watermark: false,
      supplier: null, supplier_product_id: null, preorder: false,
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("supplier_order", () => {
  it("completed upstream: stores encrypted content, delivers it, marks delivered", async () => {
    await purchase(db, 1, productId, "sup-ok-1");
    const order = await orderOf(1);
    const { fetchImpl, calls } = scriptedEklas(envelope(upstreamOrder("completed", { items: ["WIN-AAAA-BBBB"] })));
    const telegram = fakeTelegram();

    await supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, fetchImpl as typeof fetch));

    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toMatchObject({ product_id: UPSTREAM_ID, quantity: 1, client_order_id: order.id });
    const [row] = await db.query<{ content_enc: string }>("select content_enc from supplier_deliveries where order_id = $1", [order.id]);
    expect(row.content_enc).not.toContain("WIN-AAAA-BBBB");
    expect(decryptSecret(row.content_enc, KEY)).toBe("WIN-AAAA-BBBB");
    expect(telegram.sent.find((m) => m.chatId === 1)?.html).toContain("WIN-AAAA-BBBB");
    expect((await orderOf(1)).status).toBe("delivered");
  });

  it("is idempotent: a second run on a delivered order makes no upstream call", async () => {
    await purchase(db, 1, productId, "sup-idem-2");
    const order = await orderOf(1);
    const { fetchImpl, calls } = scriptedEklas(envelope(upstreamOrder("completed", { items: ["K"] })));
    const telegram = fakeTelegram();
    await supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, fetchImpl as typeof fetch));
    await supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, fetchImpl as typeof fetch));
    expect(calls).toHaveLength(1);
  });

  it("pending_manual: holds the order as supplier_pending and schedules a poll", async () => {
    await purchase(db, 1, productId, "sup-pend-1");
    const order = await orderOf(1);
    const { fetchImpl } = scriptedEklas(envelope(upstreamOrder("pending_manual")));
    const telegram = fakeTelegram();
    await supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, fetchImpl as typeof fetch));
    expect((await orderOf(1)).status).toBe("supplier_pending");
    const polls = await db.query<{ kind: string }>("select kind from jobs where kind = 'supplier_poll'");
    expect(polls).toHaveLength(1);
    expect(await getBalanceCents(db, 1)).toBe(5000 - PRICE); // money stays held, not refunded
  });

  it("poll collects a later completion and delivers", async () => {
    await purchase(db, 1, productId, "sup-poll-1");
    const order = await orderOf(1);
    const telegram = fakeTelegram();
    const first = scriptedEklas(envelope(upstreamOrder("pending_manual")));
    await supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, first.fetchImpl as typeof fetch));

    const later = scriptedEklas(envelope(upstreamOrder("completed", { items: ["LATER-KEY"] })));
    await supplierHandlers.supplier_poll({ order_id: order.id }, depsFor(telegram.tg, later.fetchImpl as typeof fetch));
    expect(later.calls[0].method).toBe("GET");
    expect((await orderOf(1)).status).toBe("delivered");
    expect(telegram.sent.some((m) => m.html.includes("LATER-KEY"))).toBe(true);
  });

  it("terminal upstream error (insufficient_balance): refunds the buyer and alerts admins", async () => {
    await purchase(db, 1, productId, "sup-refund-1");
    const order = await orderOf(1);
    const { fetchImpl } = scriptedEklas(errorResponse(402, "insufficient_balance"));
    const telegram = fakeTelegram();
    await supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, fetchImpl as typeof fetch));
    expect((await orderOf(1)).status).toBe("refunded");
    expect(await getBalanceCents(db, 1)).toBe(5000);
    // The buyer message is a queued job: run it, then check it went out exactly once.
    await supplierHandlers.refund_notice({ order_id: order.id }, depsFor(telegram.tg));
    expect(telegram.sent.filter((m) => m.chatId === 1 && m.html.includes("refunded"))).toHaveLength(1);
    expect(telegram.sent.some((m) => m.chatId === ADMIN)).toBe(true);
  });

  it("upstream says failed on a poll: refunds", async () => {
    await purchase(db, 1, productId, "sup-failpoll-1");
    const order = await orderOf(1);
    const telegram = fakeTelegram();
    await supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, scriptedEklas(envelope(upstreamOrder("pending_manual"))).fetchImpl as typeof fetch));
    await supplierHandlers.supplier_poll({ order_id: order.id }, depsFor(telegram.tg, scriptedEklas(envelope(upstreamOrder("failed"))).fetchImpl as typeof fetch));
    expect((await orderOf(1)).status).toBe("refunded");
    expect(await getBalanceCents(db, 1)).toBe(5000);
  });

  it("retryable upstream error (503): rethrows for the worker and does not refund", async () => {
    await purchase(db, 1, productId, "sup-retry-1");
    const order = await orderOf(1);
    const { fetchImpl } = scriptedEklas(errorResponse(503, "upstream_unavailable"));
    const telegram = fakeTelegram();
    await expect(supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, fetchImpl as typeof fetch))).rejects.toMatchObject({ retryable: true });
    expect((await orderOf(1)).status).toBe("paid");
    expect(await getBalanceCents(db, 1)).toBe(5000 - PRICE);
  });

  it("missing EKLAS_API_KEY throws instead of refunding the buyer", async () => {
    await purchase(db, 1, productId, "sup-nokey-1");
    const order = await orderOf(1);
    const telegram = fakeTelegram();
    await expect(supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, undefined, null))).rejects.toThrow("EKLAS_API_KEY");
    expect((await orderOf(1)).status).toBe("paid");
  });

  it("completed with no content: holds for a human and alerts admins, delivers nothing", async () => {
    await purchase(db, 1, productId, "sup-empty-1");
    const order = await orderOf(1);
    const { fetchImpl } = scriptedEklas(envelope(upstreamOrder("completed", { items: [], content: null })));
    const telegram = fakeTelegram();
    await supplierHandlers.supplier_order({ order_id: order.id }, depsFor(telegram.tg, fetchImpl as typeof fetch));
    expect((await orderOf(1)).status).toBe("supplier_pending");
    expect(await db.query("select 1 from supplier_deliveries")).toHaveLength(0);
    expect(telegram.sent.some((m) => m.chatId === ADMIN)).toBe(true);
  });
});

describe("pre-orders", () => {
  it("holds the order with no fulfilment jobs until released", async () => {
    await upsertProduct(db, {
      sku: "eklas-preorder", kind: "supplied", title_en: "Pre", title_es: "Pre", description_en: "d", description_es: "d",
      price_cents: PRICE, course_chat_id: null, image_url: null, free_sample: false, watermark: false,
      supplier: "eklas", supplier_product_id: 77, preorder: true,
    });
    const pre = await getProductBySku(db, "eklas-preorder");
    const order = await purchase(db, 1, pre!.id, "pre-idem-1");
    expect(order.status).toBe("held");
    expect(await getBalanceCents(db, 1)).toBe(5000 - PRICE);
    expect(await db.query("select 1 from jobs where kind in ('supplier_order','deliver_order')")).toHaveLength(0);
  });

  it("release moves held orders into fulfilment and returns the count", async () => {
    await upsertProduct(db, {
      sku: "eklas-preorder", kind: "supplied", title_en: "Pre", title_es: "Pre", description_en: "d", description_es: "d",
      price_cents: PRICE, course_chat_id: null, image_url: null, free_sample: false, watermark: false,
      supplier: "eklas", supplier_product_id: 77, preorder: true,
    });
    const pre = await getProductBySku(db, "eklas-preorder");
    await purchase(db, 1, pre!.id, "pre-idem-2");
    expect(await releasePreorders(db, "eklas-preorder")).toBe(1);
    expect((await orderOf(1)).status).toBe("paid");
    const kinds = (await db.query<{ kind: string }>("select kind from jobs")).map((j) => j.kind);
    expect(kinds).toContain("supplier_order");
    expect(await releasePreorders(db, "eklas-preorder")).toBe(0);
  });

  it("refuses preorder on bundles", async () => {
    await expect(upsertProduct(db, {
      sku: "bad-bundle", kind: "bundle", title_en: "b", title_es: "b", description_en: "b", description_es: "b",
      price_cents: 100, course_chat_id: null, image_url: null, free_sample: false, watermark: false,
      supplier: null, supplier_product_id: null, preorder: true, items: [],
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
