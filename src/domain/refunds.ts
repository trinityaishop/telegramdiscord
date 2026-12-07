import type { Db } from "../db/client";
import { DomainError } from "../db/client";

// Refund of a DELIVERED order into the buyer's balance. Only ever runs on an explicit
// admin confirmation: the buyer keeps nothing they can still use, because the key is
// voided in the same transaction. Undelivered orders use refund_order instead.

const UUID = /^[0-9a-f-]{36}$/i;

export interface DeliveredRefundInput {
  reason: string;
  /** Must be literally true. The admin UI sends it only when the confirm box is ticked. */
  confirmed: boolean;
}

export async function refundDeliveredOrder(db: Db, orderId: string, input: DeliveredRefundInput): Promise<boolean> {
  if (!UUID.test(orderId)) throw new DomainError("INVALID_INPUT", "order id is not valid");
  if (input.confirmed !== true) throw new DomainError("INVALID_INPUT", "refund needs explicit admin confirmation");
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 200) throw new DomainError("INVALID_INPUT", "reason must be 3–200 characters");
  const [row] = await db.query<{ refunded: boolean }>(
    "select refund_delivered_order($1, $2) as refunded",
    [orderId, reason],
  );
  return row.refunded;
}
