import { usdToCents, centsToUsd } from "../lib/money";
import { createHash, createHmac } from "node:crypto";
import { safeEqual } from "../lib/security";
import type { PaymentStatus } from "../domain/types";
import type { CreateInvoiceInput, PaymentProvider, ProviderPayment, WebhookNotice } from "./provider";

// Crypto Pay (the @CryptoBot / @CryptoTestnetBot API). Invoices are denominated
// in fiat USD; the customer pays the equivalent in USDT/TON/BTC inside Telegram.
// We keep our ledger in USD cents, so 1 invoice-USD = 100 cents exactly.
//
// Webhook auth (per Crypto Pay docs): HMAC-SHA256 of the raw body, keyed by
// SHA256(api_token), hex, in header `crypto-pay-api-signature`.

export class CryptoBotError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "CryptoBotError";
  }
}

const STATUS_MAP: Record<string, PaymentStatus> = {
  active: "waiting",
  paid: "finished",
  expired: "expired",
};

export function cryptoBotSignature(rawBody: string, apiToken: string): string {
  const secret = createHash("sha256").update(apiToken).digest();
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

interface CbInvoice {
  invoice_id: number | string;
  status: string;
  amount: string;
  currency_type?: string;
  fiat?: string;
  asset?: string;
  payload?: string;
  paid_asset?: string;
  paid_amount?: string;
  bot_invoice_url?: string;
}

export class CryptoBotProvider implements PaymentProvider {
  readonly name = "cryptobot";

  constructor(
    private readonly cfg: { apiToken: string; apiUrl: string; timeoutMs?: number },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.cfg.apiUrl}${path}`, {
      ...init,
      headers: { "Crypto-Pay-API-Token": this.cfg.apiToken, "content-type": "application/json", ...init.headers },
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 10_000),
    });
    const text = await res.text();
    if (!res.ok) throw new CryptoBotError(`cryptobot ${path} ${res.status}: ${text.slice(0, 300)}`, res.status);
    const json = JSON.parse(text) as { ok: boolean; result?: T; error?: unknown };
    if (!json.ok) throw new CryptoBotError(`cryptobot ${path}: ${JSON.stringify(json.error).slice(0, 300)}`);
    return json.result as T;
  }

  async createInvoice(i: CreateInvoiceInput) {
    // payload carries our payment id, echoed back on the webhook and getInvoices.
    const result = await this.call<CbInvoice>("/createInvoice", {
      method: "POST",
      body: JSON.stringify({
        currency_type: "fiat",
        fiat: "USD",
        amount: centsToUsd(i.priceCents).toFixed(2),
        description: i.description.slice(0, 1024),
        payload: i.paymentId,
        paid_btn_name: "callback",
        paid_btn_url: i.successUrl,
        expires_in: 1800,
        allow_comments: false,
        allow_anonymous: false,
      }),
    });
    if (!result.bot_invoice_url) throw new CryptoBotError("bot_invoice_url missing");
    return { invoiceId: String(result.invoice_id), invoiceUrl: result.bot_invoice_url };
  }

  parseWebhook(rawBody: string, headers: Headers): WebhookNotice | null {
    const sig = headers.get("crypto-pay-api-signature");
    if (!sig) return null;
    if (!safeEqual(sig, cryptoBotSignature(rawBody, this.cfg.apiToken))) return null;
    let body: { update_type?: string; payload?: CbInvoice };
    try {
      body = JSON.parse(rawBody);
    } catch {
      return null;
    }
    const inv = body.payload;
    if (body.update_type !== "invoice_paid" || !inv || typeof inv.payload !== "string") return null;
    return { providerPaymentId: String(inv.invoice_id), orderId: inv.payload };
  }

  async fetchPayment(providerPaymentId: string): Promise<ProviderPayment> {
    if (!/^\d{1,30}$/.test(providerPaymentId)) throw new CryptoBotError("invalid invoice id");
    const result = await this.call<{ items: CbInvoice[] }>(`/getInvoices?invoice_ids=${providerPaymentId}`);
    const inv = result.items?.[0];
    if (!inv) throw new CryptoBotError("invoice not found");
    const status = STATUS_MAP[inv.status];
    if (!status) throw new CryptoBotError(`unknown status ${inv.status}`);
    return {
      orderId: String(inv.payload ?? ""),
      providerPaymentId: String(inv.invoice_id),
      status,
      priceCents: usdToCents(inv.amount),
      priceCurrency: "usd", // fiat-denominated invoice
      actuallyPaid: inv.paid_amount ?? null,
      payCurrency: (inv.paid_asset ?? inv.asset ?? "usdt").toLowerCase(),
    };
  }
}
