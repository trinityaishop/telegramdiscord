import { z } from "zod";

// Buyer side of the Eklas REST API (docs: https://docs.eklas.dev). The shop uses
// it to fulfil orders it has already been paid for. Every purchase sends OUR order
// id as client_order_id, so a retry after a timeout returns the same Eklas order
// instead of charging the shop twice. Money never moves here: the shop's own
// ledger has already charged the buyer before this module is called.

export const EKLAS_BASE_URL = "https://api.eklas.dev/v1";
const REQUEST_TIMEOUT_MS = 10_000;

export type EklasOrderStatus = "completed" | "pending_manual" | "failed" | "cancelled";

const orderSchema = z.object({
  id: z.number().int().positive(),
  status: z.enum(["completed", "pending_manual", "failed", "cancelled"]),
  product_id: z.number().int().positive(),
  quantity: z.number().int().positive(),
  total_price: z.number().nonnegative(),
  currency: z.string(),
  client_order_id: z.string().nullable(),
  items: z.array(z.string()).default([]),
  content: z.string().nullable().default(null),
  balance: z.number().nullable().default(null),
  created_at: z.string(),
});
export type EklasOrder = z.infer<typeof orderSchema>;

const orderEnvelope = z.object({ success: z.literal(true), data: orderSchema });

/** Errors the caller can act on. `retryable` says whether a later attempt with the same client_order_id is safe. */
export class EklasOrderError extends Error {
  readonly code: string;
  readonly httpStatus: number | null;
  readonly retryable: boolean;
  /** Seconds to wait before retrying, from a 429 Retry-After header. */
  readonly retryAfterSeconds: number | null;

  constructor(code: string, opts: { httpStatus?: number | null; retryable: boolean; retryAfterSeconds?: number | null }) {
    super(code);
    this.name = "EklasOrderError";
    this.code = code;
    this.httpStatus = opts.httpStatus ?? null;
    this.retryable = opts.retryable;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
  }
}

// Codes that will never succeed on retry. Insufficient balance and delivery_failed
// are terminal for the Eklas order; the shop must refund its buyer in both cases.
const TERMINAL = new Set(["insufficient_balance", "out_of_stock", "validation_error", "bad_request", "not_found", "delivery_failed", "forbidden_product", "purchases_disabled", "banned", "invalid_key", "missing_key", "ip_not_allowed", "api_paused", "api_disabled", "forbidden"]);
// Codes that mean "try again later with the same client_order_id".
const TRANSIENT = new Set(["rate_limited", "upstream_unavailable"]);

export interface PlaceOrderInput {
  productId: number;
  quantity: number;
  /** Our order id. Required: it is what makes retries safe. */
  clientOrderId: string;
  /** Extra fields the product requires, e.g. { telegram_username: "@ali" }. */
  customerPayload?: Record<string, unknown>;
}

export type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>;

function headers(key: string, withBody: boolean): HeadersInit {
  const h: Record<string, string> = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  if (withBody) h["Content-Type"] = "application/json";
  return h;
}

/** Turns any non-2xx Eklas response into an EklasOrderError. Never includes the key. */
async function failure(response: Response): Promise<EklasOrderError> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = z.object({ success: z.literal(false), error: z.object({ code: z.string() }) }).safeParse(body);
  const code = parsed.success ? parsed.data.error.code : response.status === 429 ? "rate_limited" : "unknown";
  const retryAfterHeader = Number(response.headers.get("retry-after"));
  const retryAfterSeconds = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : null;
  const retryable = TRANSIENT.has(code) || (!TERMINAL.has(code) && response.status >= 500);
  return new EklasOrderError(code, { httpStatus: response.status, retryable, retryAfterSeconds });
}

async function call(fetchImpl: Fetcher, url: string, init: RequestInit): Promise<EklasOrder> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    // Network failure or timeout: we don't know whether Eklas charged us, so the
    // caller must retry with the same client_order_id rather than give up.
    const timeout = error instanceof Error && error.name === "TimeoutError";
    throw new EklasOrderError(timeout ? "timeout" : "connection", { retryable: true });
  }
  if (!response.ok) throw await failure(response);
  const body: unknown = await response.json().catch(() => null);
  const parsed = orderEnvelope.safeParse(body);
  if (!parsed.success) throw new EklasOrderError("invalid_response", { httpStatus: response.status, retryable: true });
  return parsed.data.data;
}

/** Places a buy order. A `completed` result already carries the delivered items. */
export async function placeEklasOrder(key: string, input: PlaceOrderInput, fetchImpl: Fetcher = fetch): Promise<EklasOrder> {
  if (!Number.isSafeInteger(input.productId) || input.productId <= 0) throw new EklasOrderError("validation_error", { retryable: false });
  if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0) throw new EklasOrderError("validation_error", { retryable: false });
  if (input.clientOrderId.length < 8 || input.clientOrderId.length > 120) throw new EklasOrderError("validation_error", { retryable: false });

  const body: Record<string, unknown> = {
    product_id: input.productId,
    quantity: input.quantity,
    client_order_id: input.clientOrderId,
  };
  if (input.customerPayload) body.customer_payload = input.customerPayload;

  return call(fetchImpl, `${EKLAS_BASE_URL}/orders`, {
    method: "POST",
    headers: headers(key, true),
    body: JSON.stringify(body),
  });
}

/** Fetches an order by our client_order_id. Used to collect pending_manual deliveries. */
export async function getEklasOrder(key: string, clientOrderId: string, fetchImpl: Fetcher = fetch): Promise<EklasOrder> {
  return call(fetchImpl, `${EKLAS_BASE_URL}/orders/${encodeURIComponent(clientOrderId)}`, {
    method: "GET",
    headers: headers(key, false),
  });
}

/**
 * Confirms the API key is accepted (GET /v1/me). Used by the admin "Test Eklas key"
 * button, which only reports pass or fail so the key is never echoed back.
 */
export async function checkEklasAccount(key: string, fetchImpl: Fetcher = fetch): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(`${EKLAS_BASE_URL}/me`, {
      method: "GET",
      headers: headers(key, false),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new EklasOrderError("connection", { retryable: true });
  }
  if (!response.ok) throw await failure(response);
}
