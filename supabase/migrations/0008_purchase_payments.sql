-- Buy inside the bot: a payment (crypto invoice or Telegram Stars) can now be
-- for a product, not only for a wallet top-up.
--
-- Money rule kept: every movement is a post_transfer. A paid purchase is two
-- ledger movements in one transaction: the external money enters the buyer's
-- wallet, then purchase_product spends it. If the purchase itself cannot complete
-- (sold out, product hidden meanwhile, price changed), the money stays in the
-- buyer's wallet and a notice is queued. The buyer is never charged for nothing.

alter table payments
  add column product_id uuid references products(id),
  add column purpose    text not null default 'topup' check (purpose in ('topup','purchase'));

alter table payments add constraint payments_purchase_has_product
  check (purpose <> 'purchase' or product_id is not null);

create index payments_product_idx on payments(product_id) where product_id is not null;

-- Fulfils a confirmed purchase payment. Idempotent: a second call for the same
-- payment returns the order it already created (or null if it was parked as balance).
-- Returns the order id, or null when the item could not be bought and the money
-- was kept as wallet balance.
create function fulfil_purchase_payment(p_payment uuid, p_provider_payment_id text, p_actually_paid numeric)
returns uuid language plpgsql set search_path = public, pg_temp as $$
declare pay payments; o orders; v_existing uuid;
begin
  select * into pay from payments where id = p_payment for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND'; end if;
  if pay.purpose <> 'purchase' then raise exception 'NOT_A_PURCHASE'; end if;

  if pay.credited_at is not null then
    select id into v_existing from orders where idempotency_key = 'pay:' || pay.id;
    return v_existing;
  end if;

  update payments set status = 'finished', credited_at = now(),
         provider_payment_id = coalesce(p_provider_payment_id, provider_payment_id),
         actually_paid = p_actually_paid, updated_at = now()
   where id = p_payment;
  perform post_transfer(pay.user_id, pay.price_cents, 'external:' || pay.provider, 'topup', pay.id);

  begin
    o := purchase_product(pay.user_id, pay.product_id, 'pay:' || pay.id, null);
    return o.id;
  exception when others then
    perform enqueue_job('purchase_unfulfilled',
      jsonb_build_object('payment_id', pay.id, 'reason', sqlerrm),
      'unfulfilled:' || pay.id);
    return null;
  end;
end $$;

-- Admin side of deliveries that are not immediate. Refunds are idempotent, and the
-- buyer is told through a queued job, never by the SQL itself.
create or replace function refund_order(p_order uuid) returns boolean language plpgsql set search_path = public, pg_temp as $$
declare o orders;
begin
  select * into o from orders where id = p_order for update;
  if not found then raise exception 'NOT_FOUND'; end if;
  if o.status = 'refunded' then return false; end if;
  if o.status = 'delivered' then raise exception 'ALREADY_DELIVERED'; end if;
  update orders set status = 'refunded' where id = o.id;
  if o.price_cents > 0 then
    perform post_transfer(o.user_id, o.price_cents, 'revenue:sales', 'refund', o.id);
  end if;
  perform enqueue_job('refund_notice', jsonb_build_object('order_id', o.id), 'refund-notice:' || o.id);
  return true;
end $$;
