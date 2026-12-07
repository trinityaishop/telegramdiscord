import { describe, expect, it } from "vitest";
import { EklasOrderError, getEklasOrder, placeEklasOrder, type Fetcher } from "../src/suppliers/eklas-buyer";

const KEY = "tgb_test_key_not_real_0000000000";
const CLIENT_ID = "11111111-2222-3333-4444-555555555555";

const completedOrder = {
  id: 9812,
  status: "completed",
  product_id: 55,
  product_name: "Netflix 1 Month — Private",
  quantity: 2,
  total_price: 9,
  currency: "USDT",
  client_order_id: CLIENT_ID,
  items: ["NFLX-AAAA-1111", "NFLX-BBBB-2222"],
  content: "NFLX-AAAA-1111\nNFLX-BBBB-2222",
  balance: 33.5,
  created_at: "2026-07-18T14:03:22Z",
};

/** A fake fetch that answers once with the given response and records what it was asked. */
function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: Fetcher = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  };
  return { fetchImpl, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const input = { productId: 55, quantity: 2, clientOrderId: CLIENT_ID };

async function errorOf(p: Promise<unknown>): Promise<EklasOrderError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(EklasOrderError);
    return e as EklasOrderError;
  }
  throw new Error("expected an EklasOrderError");
}

describe("placeEklasOrder", () => {
  it("sends our order id as client_order_id and returns delivered items", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { success: true, data: completedOrder }));
    const order = await placeEklasOrder(KEY, input, fetchImpl);

    expect(order.status).toBe("completed");
    expect(order.items).toHaveLength(2);
    expect(calls[0].url).toBe("https://api.eklas.dev/v1/orders");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ product_id: 55, quantity: 2, client_order_id: CLIENT_ID });
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].init.redirect).toBe("error");
  });

  it("returns pending_manual with no items for products a person delivers", async () => {
    const pending = { ...completedOrder, status: "pending_manual", items: [], content: null };
    const { fetchImpl } = fakeFetch(() => json(200, { success: true, data: pending }));
    const order = await placeEklasOrder(KEY, input, fetchImpl);
    expect(order.status).toBe("pending_manual");
    expect(order.items).toEqual([]);
    expect(order.content).toBeNull();
  });

  it("forwards customer_payload for products that require buyer details", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { success: true, data: completedOrder }));
    await placeEklasOrder(KEY, { ...input, customerPayload: { telegram_username: "@ali" } }, fetchImpl);
    expect(JSON.parse(String(calls[0].init.body)).customer_payload).toEqual({ telegram_username: "@ali" });
  });

  it("maps 402 insufficient_balance to a terminal error (shop must refund its buyer)", async () => {
    const { fetchImpl } = fakeFetch(() => json(402, { success: false, error: { code: "insufficient_balance", message: "low", http_status: 402 } }));
    const e = await errorOf(placeEklasOrder(KEY, input, fetchImpl));
    expect(e.code).toBe("insufficient_balance");
    expect(e.retryable).toBe(false);
    expect(e.httpStatus).toBe(402);
  });

  it("maps 409 out_of_stock and 422 validation_error to terminal errors", async () => {
    const oos = fakeFetch(() => json(409, { success: false, error: { code: "out_of_stock" } }));
    expect((await errorOf(placeEklasOrder(KEY, input, oos.fetchImpl))).retryable).toBe(false);
    const val = fakeFetch(() => json(422, { success: false, error: { code: "validation_error" } }));
    expect((await errorOf(placeEklasOrder(KEY, input, val.fetchImpl))).retryable).toBe(false);
  });

  it("maps 502 delivery_failed to a terminal error (Eklas already refunded its wallet)", async () => {
    const { fetchImpl } = fakeFetch(() => json(502, { success: false, error: { code: "delivery_failed" } }));
    const e = await errorOf(placeEklasOrder(KEY, input, fetchImpl));
    expect(e.code).toBe("delivery_failed");
    expect(e.retryable).toBe(false);
  });

  it("treats 429 rate_limited as retryable and reads Retry-After", async () => {
    const { fetchImpl } = fakeFetch(() => json(429, { success: false, error: { code: "rate_limited" } }, { "retry-after": "7" }));
    const e = await errorOf(placeEklasOrder(KEY, input, fetchImpl));
    expect(e.code).toBe("rate_limited");
    expect(e.retryable).toBe(true);
    expect(e.retryAfterSeconds).toBe(7);
  });

  it("treats 503 upstream_unavailable as retryable", async () => {
    const { fetchImpl } = fakeFetch(() => json(503, { success: false, error: { code: "upstream_unavailable" } }));
    expect((await errorOf(placeEklasOrder(KEY, input, fetchImpl))).retryable).toBe(true);
  });

  it("treats a network failure as retryable, because the charge may already have happened", async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    const e = await errorOf(placeEklasOrder(KEY, input, fetchImpl));
    expect(e.code).toBe("connection");
    expect(e.retryable).toBe(true);
  });

  it("rejects a malformed success body instead of trusting it", async () => {
    const { fetchImpl } = fakeFetch(() => json(200, { success: true, data: { id: "nope" } }));
    const e = await errorOf(placeEklasOrder(KEY, input, fetchImpl));
    expect(e.code).toBe("invalid_response");
    expect(e.retryable).toBe(true);
  });

  it("never puts the API key into the error", async () => {
    const { fetchImpl } = fakeFetch(() => json(401, { success: false, error: { code: "invalid_key" } }));
    const e = await errorOf(placeEklasOrder(KEY, input, fetchImpl));
    expect(e.message).not.toContain(KEY);
    expect(e.code).toBe("invalid_key");
    expect(e.retryable).toBe(false);
  });

  it("validates input before any request is sent", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { success: true, data: completedOrder }));
    await errorOf(placeEklasOrder(KEY, { ...input, quantity: 0 }, fetchImpl));
    await errorOf(placeEklasOrder(KEY, { ...input, clientOrderId: "short" }, fetchImpl));
    await errorOf(placeEklasOrder(KEY, { ...input, productId: 1.5 }, fetchImpl));
    expect(calls).toHaveLength(0);
  });
});

describe("getEklasOrder", () => {
  it("looks an order up by our client_order_id", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { success: true, data: { ...completedOrder, status: "completed" } }));
    const order = await getEklasOrder(KEY, CLIENT_ID, fetchImpl);
    expect(order.id).toBe(9812);
    expect(calls[0].url).toBe(`https://api.eklas.dev/v1/orders/${CLIENT_ID}`);
    expect(calls[0].init.method).toBe("GET");
  });
});
