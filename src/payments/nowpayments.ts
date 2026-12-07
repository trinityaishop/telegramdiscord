import { usdToCents, centsToUsd } from "../lib/money";
import { hmacHex, safeEqual } from "../lib/security";
import type { PaymentStatus } from "../domain/types";
import type { CreateInvoiceInput, PaymentProvider, ProviderPayment, WebhookNotice } from "./provider";

const STATUSES: ReadonlySet<PaymentStatus> = new Set([
  "waiting", "confirming", "confirmed", "sending", "partially_paid", "finished", "failed", "expired", "refunded",
]);

/** NOWPayments signs the JSON body with keys sorted alphabetically at every depth. */
export function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as object).sort().map((k) => [k, sortDeep((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

export function signNowPayments(body: unknown, ipnSecret: string): string {
  return hmacHex(ipnSecret, JSON.stringify(sortDeep(body)), "sha512");
}

export class ProviderError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "ProviderError";
  }
}

export class NowPaymentsProvider implements PaymentProvider {
  readonly name = "nowpayments";

  constructor(
    private readonly cfg: { apiKey: string; ipnSecret: string; apiUrl: string; timeoutMs?: number },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.cfg.apiUrl}${path}`, {
      ...init,
      headers: { "x-api-key": this.cfg.apiKey, "content-type": "application/json", ...init.headers },
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 10_000),
    });
    const text = await res.text();
    if (!res.ok) throw new ProviderError(`nowpayments ${path} ${res.status}: ${text.slice(0, 300)}`, res.status);
    return JSON.parse(text) as T;
  }

  async createInvoice(i: CreateInvoiceInput) {
    const res = await this.call<{ id: string | number; invoice_url: string }>("/invoice", {
      method: "POST",
      body: JSON.stringify({
        price_amount: centsToUsd(i.priceCents),
        price_currency: "usd",
        pay_currency: i.payCurrency,
        order_id: i.paymentId,
        order_description: i.description,
        ipn_callback_url: i.callbackUrl,
        success_url: i.successUrl,
        cancel_url: i.cancelUrl,
      }),
    });
    if (!res.invoice_url) throw new ProviderError("invoice_url missing in response");
    return { invoiceId: String(res.id), invoiceUrl: res.invoice_url };
  }

  parseWebhook(rawBody: string, headers: Headers): WebhookNotice | null {
    const sig = headers.get("x-nowpayments-sig");
    if (!sig) return null;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return null;
    }
    if (!safeEqual(sig.toLowerCase(), signNowPayments(body, this.cfg.ipnSecret))) return null;
    if (body.payment_id == null || typeof body.order_id !== "string") return null;
    return { providerPaymentId: String(body.payment_id), orderId: body.order_id };
  }

  async fetchPayment(providerPaymentId: string): Promise<ProviderPayment> {
    if (!/^\d{1,30}$/.test(providerPaymentId)) throw new ProviderError("invalid payment id");
    const p = await this.call<{
      payment_id: number | string;
      payment_status: string;
      order_id: string;
      price_amount: number | string;
      price_currency: string;
      actually_paid: number | string | null;
      pay_currency: string;
    }>(`/payment/${providerPaymentId}`);
    if (!STATUSES.has(p.payment_status as PaymentStatus)) {
      throw new ProviderError(`unknown payment_status ${p.payment_status}`);
    }
    return {
      orderId: p.order_id,
      providerPaymentId: String(p.payment_id),
      status: p.payment_status as PaymentStatus,
      priceCents: usdToCents(p.price_amount),
      priceCurrency: String(p.price_currency).toLowerCase(),
      actuallyPaid: p.actually_paid == null ? null : String(p.actually_paid),
      payCurrency: String(p.pay_currency).toLowerCase(),
    };
  }
}
