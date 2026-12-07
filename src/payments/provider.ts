import type { PaymentStatus } from "../domain/types";

// The shop depends on this interface only. Swapping NOWPayments for a
// self-hosted BTCPay + TRC-20 watcher means writing one new class.
export interface CreateInvoiceInput {
  paymentId: string; // our payments.id, echoed back by the provider as order_id
  priceCents: number;
  payCurrency: string;
  description: string;
  callbackUrl: string;
  successUrl: string;
  cancelUrl: string;
}

export interface ProviderPayment {
  orderId: string; // our payments.id
  providerPaymentId: string;
  status: PaymentStatus;
  priceCents: number;
  priceCurrency: string;
  actuallyPaid: string | null;
  payCurrency: string;
}

export interface WebhookNotice {
  providerPaymentId: string;
  orderId: string;
}

export interface PaymentProvider {
  readonly name: string;
  createInvoice(input: CreateInvoiceInput): Promise<{ invoiceId: string; invoiceUrl: string }>;
  /** Authenticates and parses a webhook. Returns null if the signature is invalid. */
  parseWebhook(rawBody: string, headers: Headers): WebhookNotice | null;
  /**
   * Authoritative status, fetched from the provider's API. Webhook bodies are
   * treated as hints only: even a validly signed webhook is re-checked here.
   */
  fetchPayment(providerPaymentId: string): Promise<ProviderPayment>;
}
