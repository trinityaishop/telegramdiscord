import { z } from "zod";

// Validated once, lazily: `next build` must not require production secrets,
// but the first real request fails loudly if any are missing or malformed.
const schema = z.object({
  DATABASE_URL: z.string().url(),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  APP_URL: z.string().url().transform((u) => u.replace(/\/$/, "")),

  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[\w-]{30,}$/, "invalid bot token"),
  TELEGRAM_BOT_USERNAME: z.string().min(3),
  TELEGRAM_WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/),
  ADMIN_IDS: z.string().transform((s) => s.split(",").map((x) => Number(x.trim())).filter(Number.isSafeInteger)),

  FREE_CHANNEL_ID: z.coerce.number().int(),
  FREE_CHANNEL_URL: z.string().url(),
  VIP_CHANNEL_ID: z.coerce.number().int(),
  SUPPORT_USERNAME: z.string().default(""),

  SESSION_SECRET: z.string().min(32),
  KEYS_ENCRYPTION_KEY: z
    .string()
    .refine((k) => Buffer.from(k, "base64").length === 32, "must be 32 bytes, base64"),

  NOWPAYMENTS_API_KEY: z.string().min(10).optional(),
  NOWPAYMENTS_IPN_SECRET: z.string().min(10).optional(),
  NOWPAYMENTS_API_URL: z.string().url().default("https://api.nowpayments.io/v1"),

  // Crypto Pay (@CryptoBot). Optional: unset = the CryptoBot option is hidden.
  CRYPTOBOT_API_TOKEN: z.string().min(10).optional(),
  CRYPTOBOT_API_URL: z.string().url().default("https://pay.crypt.bot/api"),

  // Supplier key for "supplied" products. Server-side only; never shown to buyers.
  EKLAS_API_KEY: z.string().trim().optional(),

  // Telegram Stars price: Stars charged per USD of list price. Ours to tune.
  STARS_PER_USD: z.coerce.number().positive().default(80),

  CRON_SECRET: z.string().min(16),

  // Optional: AI shopping assistant in the bot. Unset = assistant off.
  ANTHROPIC_API_KEY: z.string().min(10).optional(),
  AI_MODEL: z.string().default("claude-haiku-5-5"),

  LOW_STOCK_THRESHOLD: z.coerce.number().int().min(0).default(5),
  MIN_TOPUP_CENTS: z.coerce.number().int().positive().default(500),
  MAX_TOPUP_CENTS: z.coerce.number().int().positive().default(200_000),
  MAX_OPEN_INVOICES: z.coerce.number().int().positive().default(3),
  TOPUP_COOLDOWN_SECS: z.coerce.number().int().min(0).default(45),
  TOPUP_DAILY_CAP_CENTS: z.coerce.number().int().positive().default(100_000),
  UNDERPAY_TOLERANCE: z.coerce.number().min(0.5).max(1).default(0.98),

  // Lead magnet + file delivery
  FREE_SAMPLE_SKU: z.string().optional(),

  // ── Discord (optional; enabled when bot token + public key + app id are set) ──
  DISCORD_BOT_TOKEN: z.string().min(10).optional(),
  DISCORD_PUBLIC_KEY: z.string().regex(/^[0-9a-f]{64}$/i).optional(),  // Ed25519 public key (interactions)
  DISCORD_APP_ID: z.string().regex(/^\d{15,25}$/).optional(),          // also the OAuth client id
  DISCORD_CLIENT_SECRET: z.string().min(10).optional(),
  DISCORD_GUILD_ID: z.string().regex(/^\d{15,25}$/).optional(),
  DISCORD_VIP_ROLE_ID: z.string().regex(/^\d{15,25}$/).optional(),
  DISCORD_BUYER_ROLE_ID: z.string().regex(/^\d{15,25}$/).optional(),      // granted after the first delivered order
  DISCORD_TOP_BUYER_ROLE_ID: z.string().regex(/^\d{15,25}$/).optional(),  // granted after TOP_BUYER_ORDERS delivered orders
  DISCORD_ANNOUNCE_CHANNEL_ID: z.string().regex(/^\d{15,25}$/).optional(),
}).refine(
  (e) => !e.DISCORD_BOT_TOKEN || (e.DISCORD_PUBLIC_KEY && e.DISCORD_APP_ID),
  { message: "DISCORD_BOT_TOKEN requires DISCORD_PUBLIC_KEY and DISCORD_APP_ID" },
);

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function env(): Env {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      throw new Error(`Invalid environment: ${issues}`);
    }
    cached = parsed.data;
  }
  return cached;
}
