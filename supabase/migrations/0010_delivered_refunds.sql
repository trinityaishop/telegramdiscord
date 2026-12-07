-- Admin-confirmed refund of a DELIVERED key order, credited to the buyer's balance.
-- Separate from refund_order (undelivered only) so the "never refund delivered goods"
-- guard stays intact for every other caller. The key is voided so it can't be used
-- after the refund; the reason is kept on the order as the audit trail.

alter table product_keys drop constraint product_keys_status_check;
alter table product_keys add constraint product_keys_status_check check (status in ('available','sold','void'));

alter table orders add column refund_reason text;

create or replace function refund_delivered_order(p_order uuid, p_reason text) returns boolean
language plpgsql set search_path = public, pg_temp as $$
declare o orders;
begin
  select * into o from orders where id = p_order for update;
  if not found then raise exception 'NOT_FOUND'; end if;
  if o.status = 'refunded' then return false; end if;
  if o.status <> 'delivered' then raise exception 'NOT_DELIVERED'; end if;
  update orders set status = 'refunded', refund_reason = p_reason where id = o.id;
  if o.key_id is not null then
    update product_keys set status = 'void' where id = o.key_id;
  end if;
  if o.price_cents > 0 then
    perform post_transfer(o.user_id, o.price_cents, 'revenue:sales', 'refund', o.id);
  end if;
  perform enqueue_job('refund_notice', jsonb_build_object('order_id', o.id, 'delivered', true), 'refund-notice:' || o.id);
  return true;
end $$;
