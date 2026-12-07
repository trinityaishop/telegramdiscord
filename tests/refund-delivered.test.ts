import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { DomainError } from "../src/db/client";
import { addKeys, getProductBySku } from "../src/domain/catalog";
import { markDelivered, purchase, revealKey } from "../src/domain/orders";
import { refundDeliveredOrder } from "../src/domain/refunds";
import { getBalanceCents } from "../src/domain/users";
import { createTestDb, KEY, makeUser } from "./helpers";

let db: Db;
let productId: string;
const PRICE = 990; // demo-key is $9.90

beforeEach(async () => {
  db = await createTestDb();
  productId = (await getProductBySku(db, "demo-key"))!.id;
  await addKeys(db, "demo-key", ["KEY-AAA", "KEY-BBB"], KEY);
});

async function deliveredOrder(userId: number, idem: string) {
  await makeUser(db, userId, 2000);
  const order = await purchase(db, userId, productId, idem);
  await markDelivered(db, order.id);
  return order;
}

describe("refundDeliveredOrder", () => {
  it("refuses to run without explicit confirmation and changes nothing", async () => {
    const order = await deliveredOrder(1, "dr-order-0001");
    await expect(refundDeliveredOrder(db, order.id, { reason: "bad key", confirmed: false })).rejects.toBeInstanceOf(DomainError);
    const [row] = await db.query<{ status: string }>("select status from orders where id = $1", [order.id]);
    expect(row.status).toBe("delivered");
    expect(await getBalanceCents(db, 1)).toBe(2000 - PRICE);
  });

  it("refunds to balance, voids the key, hides it from the buyer, and notifies them", async () => {
    const order = await deliveredOrder(1, "dr-order-0002");
    expect(await getBalanceCents(db, 1)).toBe(2000 - PRICE);
    expect(await revealKey(db, 1, order.id, KEY)).toBe("KEY-AAA");

    const refunded = await refundDeliveredOrder(db, order.id, { reason: "key did not activate", confirmed: true });
    expect(refunded).toBe(true);
    expect(await getBalanceCents(db, 1)).toBe(2000);

    const [o] = await db.query<{ status: string; refund_reason: string }>("select status, refund_reason from orders where id = $1", [order.id]);
    expect(o.status).toBe("refunded");
    expect(o.refund_reason).toBe("key did not activate");

    const [k] = await db.query<{ status: string }>("select status from product_keys where id = $1", [order.key_id]);
    expect(k.status).toBe("void");
    expect(await revealKey(db, 1, order.id, KEY)).toBeNull();

    const jobs = await db.query<{ payload: { delivered?: boolean } }>("select payload from jobs where kind = 'refund_notice'");
    expect(jobs.some((j) => j.payload.delivered === true)).toBe(true);
  });

  it("a second refund of the same order returns false and does not credit twice", async () => {
    const order = await deliveredOrder(1, "dr-order-0003");
    await refundDeliveredOrder(db, order.id, { reason: "first review", confirmed: true });
    expect(await refundDeliveredOrder(db, order.id, { reason: "again", confirmed: true })).toBe(false);
    expect(await getBalanceCents(db, 1)).toBe(2000);
  });

  it("rejects orders that were never delivered (those use the undelivered refund path)", async () => {
    await makeUser(db, 2, 2000);
    const order = await purchase(db, 2, productId, "dr-order-0004");
    await expect(refundDeliveredOrder(db, order.id, { reason: "not yet", confirmed: true })).rejects.toThrow(/NOT_DELIVERED/);
    expect(await getBalanceCents(db, 2)).toBe(2000 - PRICE);
  });

  it("validates the id and the reason length", async () => {
    const order = await deliveredOrder(3, "dr-order-0005");
    await expect(refundDeliveredOrder(db, "not-a-uuid", { reason: "valid reason", confirmed: true })).rejects.toBeInstanceOf(DomainError);
    await expect(refundDeliveredOrder(db, order.id, { reason: "ok", confirmed: true })).rejects.toBeInstanceOf(DomainError);
    await expect(refundDeliveredOrder(db, order.id, { reason: "x".repeat(201), confirmed: true })).rejects.toBeInstanceOf(DomainError);
  });
});
