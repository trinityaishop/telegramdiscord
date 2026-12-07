-- Repairs a live database where 0003's purchase_product replacement was not
-- applied cleanly: an older 3-arg overload and a 4-arg version without the
-- default coupon argument could coexist. Calls then become ambiguous. This
-- migration leaves exactly one purchase_product, the 0003 body with a default
-- p_coupon, so every 3-arg and 4-arg call resolves to the same function.
drop function if exists purchase_product(bigint, uuid, text);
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
    insert into orders(id, user_id, product_id, price_cents, idempotency_key, coupon_code, discount_cents)
    values (gen_random_uuid(), p_user, p.id, v_price, p_idem, v_code, v_discount)
    returning * into o;
  exception when unique_violation then
    select * into o from orders where idempotency_key = p_idem;
    return o;
  end;

  if p.kind = 'key' then
    perform claim_key(o.id, p.id);
    select * into o from orders where id = o.id;
    perform enqueue_job('deliver_order', jsonb_build_object('order_id', o.id), 'deliver:' || o.id);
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
  if p.kind = 'key' then
    perform enqueue_job('low_stock_check', jsonb_build_object('product_id', p.id),
                        'lowstock:' || p.id || ':' || to_char(now(), 'YYYYMMDDHH24'));
  end if;
  insert into events(user_id, kind, product_id) values (p_user, 'purchase', p.id);
  perform enqueue_job('review_request', jsonb_build_object('order_id', o.id), 'review:' || o.id, now() + interval '1 day');
  perform enqueue_job('upsell', jsonb_build_object('order_id', o.id), 'upsell:' || o.id, now() + interval '2 minutes');
  return o;
end $$;
