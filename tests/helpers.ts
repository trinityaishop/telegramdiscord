import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../src/db/client";
import type { WorkerDeps } from "../src/jobs/common";
import { createLogger } from "../src/lib/log";
import { signNowPayments } from "../src/payments/nowpayments";
import type { PaymentProvider, ProviderPayment } from "../src/payments/provider";
import { PermanentTelegramError, type TelegramGateway } from "../src/telegram/gateway";

const root = join(import.meta.dirname, "..");

/** Real Postgres (WASM) with the production migrations + seed applied. */
export async function createTestDb(): Promise<Db & { pg: PGlite }> {
  const pg = new PGlite();
  const dir = join(root, "supabase", "migrations");
  for (const f of readdirSync(dir).sort()) await pg.exec(readFileSync(join(dir, f), "utf8"));
  await pg.exec(readFileSync(join(root, "supabase", "seed.sql"), "utf8"));
  return {
    pg,
    async query<T>(text: string, params: unknown[] = []) {
      return (await pg.query<T>(text, params as unknown[])).rows;
    },
  };
}

export const KEY = Buffer.alloc(32, 7).toString("base64");
export const log = createLogger({ test: true });

export interface SentMessage { chatId: number; html: string }

export function fakeTelegram(opts: { blocked?: number[]; failSends?: number; channelMembers?: number[]; assetBytes?: Uint8Array } = {}) {
  const sent: SentMessage[] = [];
  const posts: { chatId: number; html: string; imageUrl?: string | null }[] = [];
  const docs: { chatId: number; filename?: string; fileId?: string; bytes?: Uint8Array; caption?: string }[] = [];
  const removed: { chatId: number; userId: number }[] = [];
  const approved: number[] = [];
  const declined: number[] = [];
  let failures = opts.failSends ?? 0;
  const tg: TelegramGateway = {
    async send(chatId, html) {
      if (opts.blocked?.includes(chatId)) throw new PermanentTelegramError("Forbidden: bot was blocked by the user");
      if (failures > 0) { failures--; throw new Error("ETIMEDOUT"); }
      sent.push({ chatId, html });
    },
    async post(chatId, html, o = {}) { posts.push({ chatId, html, imageUrl: o.imageUrl }); },
    async createInviteLink(chatId, o) { return `https://t.me/+invite_${chatId}_${o.name}`; },
    async removeFromChat(chatId, userId) { removed.push({ chatId, userId }); },
    async approveJoin(_c, userId) { approved.push(userId); },
    async declineJoin(_c, userId) { declined.push(userId); },
    async downloadFile() { return ""; },
    async downloadBinary() { return opts.assetBytes ?? new Uint8Array(); },
    async sendDocument(chatId, filename, bytes, caption) { docs.push({ chatId, filename, bytes, caption }); },
    async sendDocumentById(chatId, fileId, caption) { docs.push({ chatId, fileId, caption }); },
    async memberStatus(_c, userId) { return (opts.channelMembers ?? []).includes(userId) ? "member" : "left"; },
  };
  return { tg, sent, posts, docs, removed, approved, declined };
}

export const VIP_CHANNEL = -1002222;
export const FREE_CHANNEL = -1001111;
export const ADMIN = 999;

export function workerDeps(db: Db, tg: TelegramGateway): WorkerDeps {
  return {
    db, tg, log,
    cfg: { keysEncryptionKey: KEY, vipChannelId: VIP_CHANNEL, freeChannelId: FREE_CHANNEL, adminIds: [ADMIN], lowStockThreshold: 2, appUrl: "https://shop.test", botUsername: "ShopBot" },
  };
}

export async function makeUser(db: Db, id: number, cents = 0): Promise<void> {
  await db.query("select upsert_user($1, 'u', 'User', 'en')", [id]);
  if (cents > 0) await db.query("select admin_credit($1, $2)", [id, cents]);
}

export const IPN_SECRET = "ipn-secret-for-tests";

export const TOPUP_CFG = {
  appUrl: "https://shop.test", minCents: 500, maxCents: 1_000_000, maxOpenInvoices: 50,
  cooldownSecs: 0, dailyCapCents: 10_000_000, underpayTolerance: 0.98,
};

/** In-memory provider double that still exercises real signature checking. */
export function fakeProvider(payments: Map<string, ProviderPayment>): PaymentProvider & { invoices: string[] } {
  const invoices: string[] = [];
  return {
    name: "nowpayments",
    invoices,
    async createInvoice(i) {
      invoices.push(i.paymentId);
      return { invoiceId: `inv-${invoices.length}`, invoiceUrl: `https://nowpayments.io/payment/?iid=${invoices.length}` };
    },
    parseWebhook(raw, headers) {
      const body = JSON.parse(raw);
      if (headers.get("x-nowpayments-sig") !== signNowPayments(body, IPN_SECRET)) return null;
      return { providerPaymentId: String(body.payment_id), orderId: body.order_id };
    },
    async fetchPayment(id) {
      const p = payments.get(id);
      if (!p) throw new Error("not found");
      return p;
    },
  };
}

export function signedWebhook(body: Record<string, unknown>): { raw: string; headers: Headers } {
  return { raw: JSON.stringify(body), headers: new Headers({ "x-nowpayments-sig": signNowPayments(body, IPN_SECRET) }) };
}
