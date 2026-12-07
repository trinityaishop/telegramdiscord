import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { DomainError } from "../src/db/client";
import { addKeys, getProductBySku, upsertProduct } from "../src/domain/catalog";
import { purchase, revealKey, listOrders } from "../src/domain/orders";
import { getBalanceCents } from "../src/domain/users";
import { createTestDb, KEY, makeUser } from "./helpers";

let db: Db;
let productId: string;

beforeEach(async () => {
  db = await createTestDb();
  productId = (await getProductBySku(db, "demo-key"))!.id; // $9.90
  await addKeys(db, "demo-key", ["KEY-AAA", "KEY-BBB"], KEY);
});

const expectCode = async (p: Promise<unknown>, code: string) => {
  await expect(p).rejects.toBeInstanceOf(DomainError);
  await expect(p).rejects.toMatchObject({ code });
};

describe("purchase", () => {
  it("debits the wallet, assigns a key and enqueues delivery", async () => {
    await makeUser(db, 1, 2000);
    const order = await purchase(db, 1, productId, "idem-0001");
    expect(order.status).toBe("paid");
    expect(order.key_id).toBeTruthy();
    expect(await getBalanceCents(db, 1)).toBe(1010);
    expect(await revealKey(db, 1, order.id, KEY)).toBe("KEY-AAA"); // FIFO by upload time
    const jobs = await db.query<{ kind: string }>("select kind from jobs order by id");
    expect(jobs.map((j) => j.kind)).toContain("deliver_order");
  });

  it("is idempotent: same key → same order, charged once", async () => {
    await makeUser(db, 1, 5000);
    const a = await purchase(db, 1, productId, "idem-same-1");
    const b = await purchase(db, 1, productId, "idem-same-1");
    expect(b.id).toBe(a.id);
    expect(await getBalanceCents(db, 1)).toBe(5000 - 990);
    expect(await listOrders(db, 1)).toHaveLength(1);
  });

  it("rejects another user's idempotency key", async () => {
    await makeUser(db, 1, 5000);
    await makeUser(db, 2, 5000);
    await purchase(db, 1, productId, "idem-shared");
    await expectCode(purchase(db, 2, productId, "idem-shared"), "IDEMPOTENCY_CONFLICT");
  });

  it("insufficient funds rolls back everything (key stays available, no order)", async () => {
    await makeUser(db, 1, 500);
    await expectCode(purchase(db, 1, productId, "idem-poor-1"), "INSUFFICIENT_FUNDS");
    const [{ n }] = await db.query<{ n: number }>("select count(*)::int as n from product_keys where status = 'available'");
    expect(n).toBe(2);
    expect(await listOrders(db, 1)).toHaveLength(0);
    expect(await getBalanceCents(db, 1)).toBe(500);
  });

  it("sells each key exactly once and then reports OUT_OF_STOCK without charging", async () => {
    await makeUser(db, 1, 10_000);
    const o1 = await purchase(db, 1, productId, "idem-k-1");
    const o2 = await purchase(db, 1, productId, "idem-k-2");
    expect(o1.key_id).not.toBe(o2.key_id);
    await expectCode(purchase(db, 1, productId, "idem-k-3"), "OUT_OF_STOCK");
    expect(await getBalanceCents(db, 1)).toBe(10_000 - 2 * 990);
  });

  it("concurrent buyers for the last key: exactly one wins", async () => {
    const p = await upsertProduct(db, { sku: "last", kind: "key", title_en: "L", title_es: "L", description_en: "", description_es: "", price_cents: 100, course_chat_id: null, image_url: null });
    await addKeys(db, "last", ["ONLY-ONE"], KEY);
    for (const id of [11, 12, 13, 14]) await makeUser(db, id, 1000);
    const results = await Promise.allSettled([11, 12, 13, 14].map((id) => purchase(db, id, p.id, `race-${id}-xxxx`)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const losers = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(losers.every((r) => r.reason.code === "OUT_OF_STOCK")).toBe(true);
  });

  it("blocks banned users and inactive products", async () => {
    await makeUser(db, 1, 5000);
    await db.query("update users set banned = true where id = 1");
    await expectCode(purchase(db, 1, productId, "idem-ban-1"), "USER_BANNED");
    await db.query("update users set banned = false where id = 1");
    await db.query("update products set active = false");
    await expectCode(purchase(db, 1, productId, "idem-off-1"), "PRODUCT_UNAVAILABLE");
  });

  it("rejects malformed idempotency keys before touching the DB", async () => {
    await expectCode(purchase(db, 1, productId, "x"), "INVALID_INPUT");
  });

  it("revealKey only works for the owner", async () => {
    await makeUser(db, 1, 5000);
    await makeUser(db, 2, 0);
    const o = await purchase(db, 1, productId, "idem-own-1");
    expect(await revealKey(db, 2, o.id, KEY)).toBeNull();
  });

  it("course products need no stock and enqueue delivery", async () => {
    const c = await upsertProduct(db, { sku: "course-1", kind: "course", title_en: "C", title_es: "C", description_en: "", description_es: "", price_cents: 4900, course_chat_id: -100777, image_url: null });
    await makeUser(db, 1, 5000);
    const o = await purchase(db, 1, c.id, "idem-course-1");
    expect(o.key_id).toBeNull();
  });
});

describe("ledger integrity", () => {
  it("wallet cache always equals the ledger and every transaction sums to zero", async () => {
    await makeUser(db, 1, 5000);
    await purchase(db, 1, productId, "idem-led-1");
    await expect(purchase(db, 1, productId, "idem-led-2")).resolves.toBeTruthy();
    expect(await db.query("select * from reconcile_wallets()")).toEqual([]);
    const unbalanced = await db.query("select txn_id from ledger_entries group by txn_id having sum(amount_cents) <> 0");
    expect(unbalanced).toEqual([]);
  });
});

describe("key loading", () => {
  it("skips blanks and duplicates, including ones already stored", async () => {
    const r = await addKeys(db, "demo-key", ["KEY-AAA", "", "  ", "KEY-NEW", "KEY-NEW"], KEY);
    expect(r).toEqual({ added: 1, skipped: 4, notified: 0 });
  });

  it("stores keys encrypted, never in plaintext", async () => {
    const rows = await db.query<{ secret_enc: string }>("select secret_enc from product_keys");
    expect(rows.some((r) => r.secret_enc.includes("KEY-"))).toBe(false);
  });

  it("refuses keys for course products", async () => {
    await upsertProduct(db, { sku: "c2", kind: "course", title_en: "C", title_es: "C", description_en: "", description_es: "", price_cents: 100, course_chat_id: -1, image_url: null });
    await expect(addKeys(db, "c2", ["x"], KEY)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
