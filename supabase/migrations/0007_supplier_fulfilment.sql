-- Supplier fulfilment and held (pre-order) orders.
--
-- kind 'supplied' = we resell an upstream product (Eklas). The buyer is charged
-- from our ledger first; a 'supplier_order' job then buys the item upstream with
-- our order id as the idempotency key. Stock is unlimited here because the
-- upstream supplier decides availability.
--
-- preorder = the order is taken and charged now but nothing is delivered until
-- an admin releases it (release_held_order). Held orders sit in status 'held'.
--
-- Money rule unchanged: every movement goes through post_transfer inside SQL.

-- ───────────────────────── products ─────────────────────────
alter table products drop constraint products_kind_check;
alter table products add constraint products_kind_check check (kind in ('key','course','bundle','file','supplied'));
alter table products
  add column supplier             text check (supplier in ('eklas')),
  add column supplier_product_id  integer check (supplier_product_id > 0),
  add column preorder             boolean not null default false,
  add constraint products_supplier_required check (kind <> 'supplied' or (supplier is not null and supplier_product_id is not null)),
  add constraint products_preorder_not_bundle check (not preorder or kind <> 'bundle');

-- ───────────────────────── orders ─────────────────────────
alter table orders drop constraint orders_status_check;
alter table orders add constraint orders_status_check
  check (status in ('paid','delivered','failed','refunded','supplier_pending','held'));

-- Upstream content, encrypted with the same KEYS_ENCRYPTION_KEY as product keys,
-- so a delivery can be re-sent later without asking the supplier again.
create table supplier_deliveries (
  order_id          uuid primary key references orders(id),
  supplier          text not null,
  supplier_order_id bigint not null,
  content_enc       text not null,
  created_at        timestamptz not null default now()
);
alter table supplier_deliveries enable row level security;

-- ───────────────────────── stock ─────────────────────────
create or replace view product_stock with (security_invoker = true) as
  select p.id as product_id,
         case
           when p.kind in ('course','file','supplied') then null
           when p.kind = 'key' then (select count(*) from product_keys k where k.product_id = p.id and k.status = 'available')
           else (select min((select count(*) from product_keys k where k.product_id = bi.item_id and k.status = 'available') / bi.qty)
                   from bundle_items bi join products ip on ip.id = bi.item_id
                  where bi.bundle_id = p.id and ip.kind = 'key')
         end::bigint as available
  from products p;

-- ───────────────────────── purchase (adds supplied + preorder) ─────────────────────────
-- Same body as 0005 with three additions: a held status for pre-orders, a
-- supplier_order job for supplied products, and no delivery or review nudges
-- until the order is released.
drop function if exists purchase_product(bigint, uuid, text, text);
create function purchase_product(p_user bigint, p_product uuid, p_idem text, p_coupon text default null)
returns orders language plpgsql as $$
declare o orders; p products; v_price integer; v_discount integer := 0; v_code text := null; q record;
        it record; v_child uuid; i integer; v_items integer := 0;
begin
  select * into o from orders where idempotency_key = p_idem;
  if found then
    if o.user_id <> p_user then raise exception 'IDEMPOTENCY_CONFLICT'; end if;
    return o;
  end if;

  if exists (select 1 from users where id = p_user and banned) then raise exception 'USER_BANNED'; end if;
  select * into p from products where id = p_product;
  if not found or not p.active then raise exception 'PRODUCT_UNAVAILABLE'; end if;
  if p.public_at > now() and not is_vip_active(p_user) then raise exception 'VIP_EARLY_ACCESS'; end if;
  v_price := effective_price(p, p_user);

  if p_coupon is not null and length(p_coupon) > 0 then
    select * into q from coupon_quote(p_coupon, p_user, v_price);
    v_discount := q.discount_cents;
    v_code := q.code;
    v_price := q.final_cents;
  end if;

  begin
    insert into orders(id, user_id, product_id, price_cents, idempotency_key, coupon_code, discount_cents, status)
    values (gen_random_uuid(), p_user, p.id, v_price, p_idem, v_code, v_discount, case when p.preorder then 'held' else 'paid' end)
    returning * into o;
  exception when unique_violation then
    select * into o from orders where idempotency_key = p_idem;
    return o;
  end;

  if p.preorder then
    -- Charged now, nothing sent until release_held_order runs.
    null;
  elsif p.kind = 'key' then
    perform claim_key(o.id, p.id);
    select * into o from orders where id = o.id;
    perform enqueue_job('deliver_order', jsonb_build_object('order_id', o.id), 'deliver:' || o.id);
  elsif p.kind = 'supplied' then
    perform enqueue_job('supplier_order', jsonb_build_object('order_id', o.id), 'supplier:' || o.id);
  elsif p.kind in ('course','file') then
    perform enqueue_job('deliver_order', jsonb_build_object('order_id', o.id), 'deliver:' || o.id);
  else
    for it in select ip.id, ip.kind, bi.qty from bundle_items bi join products ip on ip.id = bi.item_id
               where bi.bundle_id = p.id and ip.active order by ip.sku loop
      for i in 1..it.qty loop
        insert into orders(id, user_id, product_id, price_cents, idempotency_key, parent_order_id)
        values (gen_random_uuid(), p_user, it.id, 0, p_idem || ':' || it.id || ':' || i, o.id)
        returning id into v_child;
        if it.kind = 'key' then perform claim_key(v_child, it.id); end if;
        perform enqueue_job('deliver_order', jsonb_build_object('order_id', v_child), 'deliver:' || v_child);
        v_items := v_items + 1;
      end loop;
      if it.kind = 'key' then
        perform enqueue_job('low_stock_check', jsonb_build_object('product_id', it.id),
                            'lowstock:' || it.id || ':' || to_char(now(), 'YYYYMMDDHH24'));
      end if;
    end loop;
    if v_items = 0 then raise exception 'PRODUCT_UNAVAILABLE'; end if;
    update orders set status = 'delivered', delivered_at = now() where id = o.id returning * into o;
  end if;

  if v_code is not null then
    update coupons set uses = uses + 1 where code = v_code;
    insert into coupon_redemptions(code, user_id, order_id, discount_cents) values (v_code, p_user, o.id, v_discount);
  end if;

  perform post_transfer(p_user, -v_price, 'revenue:sales', 'purchase', o.id);
  if p.kind = 'key' and not p.preorder then
    perform enqueue_job('low_stock_check', jsonb_build_object('product_id', p.id),
                        'lowstock:' || p.id || ':' || to_char(now(), 'YYYYMMDDHH24'));
  end if;
  insert into events(user_id, kind, product_id) values (p_user, 'purchase', p.id);
  if not p.preorder then
    perform enqueue_job('review_request', jsonb_build_object('order_id', o.id), 'review:' || o.id, now() + interval '1 day');
    perform enqueue_job('upsell', jsonb_build_object('order_id', o.id), 'upsell:' || o.id, now() + interval '2 minutes');
  end if;
  return o;
end $$;

-- ───────────────────────── refunds ─────────────────────────
-- Returns the buyer's money and marks the order refunded. Idempotent: refunding
-- an already-refunded order is a no-op that returns false. A delivered order
-- can't be refunded here; that's a support decision.
create function refund_order(p_order uuid) returns boolean language plpgsql as $$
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
  return true;
end $$;

-- ───────────────────────── release (pre-orders) ─────────────────────────
-- Moves a held order into normal fulfilment. Idempotent for non-held orders.
-- A key that's now out of stock raises OUT_OF_STOCK and leaves the order held.
create function release_held_order(p_order uuid) returns orders language plpgsql as $$
declare o orders; p products;
begin
  select * into o from orders where id = p_order for update;
  if not found then raise exception 'NOT_FOUND'; end if;
  if o.status <> 'held' then return o; end if;
  select * into p from products where id = o.product_id;
  if p.kind = 'key' then
    perform claim_key(o.id, p.id);
  end if;
  update orders set status = 'paid' where id = o.id returning * into o;
  if p.kind = 'supplied' then
    perform enqueue_job('supplier_order', jsonb_build_object('order_id', o.id), 'supplier:' || o.id);
  else
    perform enqueue_job('deliver_order', jsonb_build_object('order_id', o.id), 'deliver:' || o.id);
  end if;
  return o;
end $$;

create function release_held_for_product(p_product uuid) returns integer language plpgsql as $$
declare r record; n integer := 0;
begin
  for r in select id from orders where product_id = p_product and status = 'held' and parent_order_id is null order by created_at loop
    perform release_held_order(r.id);
    n := n + 1;
  end loop;
  return n;
end $$;

-- Same search_path pinning as 0006 for the functions this migration (re)creates.
alter function purchase_product(bigint, uuid, text, text) set search_path = public, pg_temp;
alter function refund_order(uuid) set search_path = public, pg_temp;
alter function release_held_order(uuid) set search_path = public, pg_temp;
alter function release_held_for_product(uuid) set search_path = public, pg_temp;
