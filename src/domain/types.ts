export type Lang = "en" | "es";

export interface User {
  id: number;
  platform: "telegram" | "discord";
  /** Discord snowflake for Discord users; null for Telegram users (their id is the chat id). */
  ext_id: string | null;
  username: string | null;
  first_name: string | null;
  lang: Lang;
  banned: boolean;
  referred_by: number | null;
  source: string | null;
  marketing_opt_out: boolean;
  next_topup_bonus_percent: number;
}

export type ProductKind = "key" | "course" | "bundle" | "file" | "supplied";

export interface Product {
  id: string;
  sku: string;
  kind: ProductKind;
  title_en: string;
  title_es: string;
  description_en: string;
  description_es: string;
  price_cents: number;
  course_chat_id: number | null;
  image_url: string | null;
  active: boolean;
  sort: number;
  /** Upstream seller for kind "supplied"; null for everything we hold ourselves. */
  supplier: "eklas" | null;
  supplier_product_id: number | null;
  /** Taken and charged now, fulfilled only when an admin releases it. */
  preorder: boolean;
  /** Delivery promise shown before payment, e.g. "Within 1 hour". Null = default wording. */
  delivery_note_en: string | null;
  delivery_note_es: string | null;
}

export interface ProductWithStock extends Product {
  available: number | null; // null = unlimited (course)
}

/** A product as one specific viewer sees it: personalised price, social proof, flags. */
export interface ShopProduct extends Omit<Product, "sort" | "supplier" | "supplier_product_id"> {
  sort: number;
  available: number | null;
  base_price_cents: number;
  on_sale: boolean;
  sale_ends_at: Date | null;
  vip_priced: boolean;
  early_access: boolean;
  public_at: Date;
  rating_avg: string | null; // numeric
  rating_count: number;
  sold_week: number;
  watching: boolean;
  bundle_skus: string[] | null;
}

export interface Order {
  id: string;
  user_id: number;
  product_id: string;
  price_cents: number;
  status: "paid" | "delivered" | "failed" | "held" | "supplier_pending" | "refunded";
  key_id: string | null;
  idempotency_key: string;
  coupon_code: string | null;
  discount_cents: number;
  delivered_at: Date | null;
  created_at: Date;
}

export type PaymentStatus =
  | "created" | "waiting" | "confirming" | "confirmed" | "sending"
  | "partially_paid" | "finished" | "failed" | "expired" | "refunded" | "review";

export interface Payment {
  id: string;
  user_id: number;
  provider: string;
  provider_invoice_id: string | null;
  provider_payment_id: string | null;
  pay_currency: string;
  price_cents: number;
  status: PaymentStatus;
  actually_paid: string | null;
  invoice_url: string | null;
  credited_at: Date | null;
  created_at: Date;
  /** "purchase" payments buy a product on success; "topup" payments only fund the wallet. */
  purpose: "topup" | "purchase";
  product_id: string | null;
}

export interface VipPlan {
  id: string;
  days: number;
  price_cents: number;
  title_en: string;
  title_es: string;
  active: boolean;
  sort: number;
}

export interface VipMembership {
  user_id: number;
  plan_id: string;
  expires_at: Date;
  auto_renew: boolean;
  reminded_at: Date | null;
  removed_at: Date | null;
}

export interface Job {
  id: number;
  kind: string;
  payload: Record<string, unknown>;
  status: "queued" | "running" | "done" | "dead";
  attempts: number;
  max_attempts: number;
}

export const titleOf = (p: Pick<Product, "title_en" | "title_es">, lang: Lang) => (lang === "es" ? p.title_es : p.title_en);
export const descriptionOf = (p: Pick<Product, "description_en" | "description_es">, lang: Lang) =>
  lang === "es" ? p.description_es : p.description_en;

/**
 * Deposit methods shown at checkout. Each maps to a payment provider and a
 * currency ticker. One list drives the UI, validation and provider routing.
 * `cryptobot` entries are only offered when CRYPTOBOT_API_TOKEN is configured.
 */
export const PAYMENT_METHODS = {
  cb_usdt: { provider: "cryptobot", currency: "usdt", label: "USDT", network: "Crypto Bot · instant", needsToken: true },
  np_usdt: { provider: "nowpayments", currency: "usdttrc20", label: "USDT", network: "TRC-20", needsToken: false },
  np_btc: { provider: "nowpayments", currency: "btc", label: "BTC", network: "Bitcoin", needsToken: false },
} as const;
export type PaymentMethodId = keyof typeof PAYMENT_METHODS;
export const isPaymentMethod = (m: string): m is PaymentMethodId => m in PAYMENT_METHODS;
export const STABLECOINS = /^(usdt|usdc|busd|dai)/i; // ≈ 1 USD per unit, used for underpay tolerance
