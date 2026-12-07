-- Store features pulled from the uploaded projects, legitimate subset only:
--   • coupons (percent-off codes, usage-limited, atomic redemption)
--   • file products (downloadable assets) with optional per-buyer PDF watermark
--   • free sample lead magnet (one claim per user, gated on channel join)
--   • timed post-purchase upsell
-- Same invariants as before: money and stock move only inside SQL functions.

-- ───────────────────────────── File products ─────────────────────────────
-- 'file' = a downloadable asset delivered through Telegram. The master is held
-- as a Telegram file_id (admin uploads it once); watermarked PDFs are rendered
-- per buyer at delivery time.
alter table products drop constraint products_kind_check;
alter table products add constraint products_kind_check check (kind in ('key','course','bundle','file'));
alter table products
  add column asset_file_id   text,              -- Telegram file_id of the master asset
  add column asset_name      text,              -- filename shown to the buyer
  add column is_pdf          boolean not null default false,
  add column watermark       boolean not null default false,
  add column free_sample     boolean not null default false;  -- claimable free via the lead magnet

-- A file product is unlimited stock (like a course) and needs an asset before it can be bought.
create or replace view product_stock as
  select p.id as product_id,
         case
           when p.kind in ('course','file') then null
           when p.kind = 'key' then (select count(*) from product_keys k where k.product_id = p.id and k.status = 'available')
           else (select min((select count(*) from product_keys k where k.product_id = bi.item_id and k.status = 'available') / bi.qty)
                   from bundle_items bi join products ip on ip.id = bi.item_id
                  where bi.bundle_id = p.id and ip.kind = 'key')
         end::bigint as available
  from products p;

-- ───────────────────────────── Coupons ─────────────────────────────
create table coupons (
  code         text primary key check (code ~ '^[A-Z0-9_-]{3,32}$'),
  percent      integer not null check (percent between 1 and 90),
  max_uses     integer not null default 0 check (max_uses >= 0),   -- 0 = unlimited
  uses         integer not null default 0 check (uses >= 0),
  per_user     boolean not null default true,                      -- at most one redemption per user
  min_cents    integer not null default 0 check (min_cents >= 0),
  expires_at   timestamptz,
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);

create table coupon_redemptions (
  id          bigserial primary key,
  code        text not null references coupons(code),
  user_id     bigint not null references users(id),
  order_id    uuid references orders(id),
  discount_cents integer not null,
  created_at  timestamptz not null default now()
);
create index coupon_redemptions_code_user_idx on coupon_redemptions(code, user_id);

alter table orders
  add column coupon_code    text references coupons(code),
  add column discount_cents integer not null default 0 check (discount_cents >= 0);

alter table coupons enable row level security;
alter table coupon_redemptions enable row level security;

-- ───────────────────────────── Free sample claims ─────────────────────────────
-- One claim per (user, product). The channel-join check happens in the bot;
-- this table makes the claim idempotent.
create table free_claims (
  user_id     bigint not null references users(id),
  product_id  uuid not null references products(id),
  order_id    uuid references orders(id),
  created_at  timestamptz not null default now(),
  primary key (user_id, product_id)
);
alter table free_claims enable row level security;

-- Hide free samples from the paid catalog (claimed via the lead magnet instead).
create or replace function shop_products(p_user bigint, p_as_vip boolean default false)
returns table (
  id uuid, sku text, kind text, title_en text, title_es text, description_en text, description_es text,
  price_cents integer, base_price_cents integer, course_chat_id bigint, image_url text, active boolean, sort integer,
  available integer, on_sale boolean, sale_ends_at timestamptz, vip_priced boolean, early_access boolean,
  public_at timestamptz, rating_avg numeric, rating_count integer, sold_week integer, watching boolean, bundle_skus text[]
) language sql stable as $$
  with viewer as (select p_as_vip or is_vip_active(p_user) as vip)
  select p.id, p.sku, p.kind, p.title_en, p.title_es, p.description_en, p.description_es,
         price_for(p, v.vip), p.price_cents, p.course_chat_id, p.image_url, p.active, p.sort,
         s.available::int,
         (p.sale_price_cents is not null and p.sale_ends_at > now()),
         case when p.sale_price_cents is not null and p.sale_ends_at > now() then p.sale_ends_at end,
         v.vip and (select vip_discount_percent from marketing_settings) > 0,
         p.public_at > now(),
         p.public_at,
         (select round(avg(r.rating)::numeric, 1) from reviews r where r.product_id = p.id),
         (select count(*)::int from reviews r where r.product_id = p.id),
         (select count(*)::int from orders o where o.product_id = p.id and o.parent_order_id is null and o.created_at > now() - interval '7 days'),
         exists (select 1 from stock_watch w where w.user_id = p_user and w.product_id = p.id and w.notified_at is null),
         case when p.kind = 'bundle'
              then array(select ip.sku || case when bi.qty > 1 then ' ×' || bi.qty else '' end
                           from bundle_items bi join products ip on ip.id = bi.item_id where bi.bundle_id = p.id order by ip.sku)
         end
    from products p join product_stock s on s.product_id = p.id cross join viewer v
   where p.active and not p.free_sample and (p.public_at <= now() or v.vip)
   order by p.sort, p.created_at;
$$;

-- ═════════════════════════════ Coupon validation ═════════════════════════════
-- Returns the discounted price for a product+coupon for a user, or raises.
-- Pure/read-only: the storefront calls this to preview; the real redemption is
-- inside purchase_product so validation and charge can't drift.
create function coupon_quote(p_code text, p_user bigint, p_price integer)
returns table (code text, percent integer, discount_cents integer, final_cents integer)
language plpgsql stable as $$
declare c coupons;
begin
  select * into c from coupons where coupons.code = upper(p_code);
  if not found or not c.active then raise exception 'COUPON_INVALID'; end if;
  if c.expires_at is not null and c.expires_at <= now() then raise exception 'COUPON_EXPIRED'; end if;
  if c.max_uses > 0 and c.uses >= c.max_uses then raise exception 'COUPON_EXHAUSTED'; end if;
  if p_price < c.min_cents then raise exception 'COUPON_MIN_NOT_MET'; end if;
  if c.per_user and exists (select 1 from coupon_redemptions r where r.code = c.code and r.user_id = p_user) then
    raise exception 'COUPON_ALREADY_USED';
  end if;
  code := c.code;
  percent := c.percent;
  discount_cents := least(p_price - 1, p_price * c.percent / 100);  -- never discount below 1 cent
  final_cents := p_price - discount_cents;
  return next;
end $$;

-- ═════════════════════════════ Purchase (coupon + file aware) ═════════════════════════════
create or replace function purchase_product(p_user bigint, p_product uuid, p_idem text, p_coupon text default null)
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

  -- Coupon: validated and the discount locked here, redemption recorded below,
  -- all in this one transaction so the charge always matches the quote.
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

-- ═════════════════════════════ Free sample claim ═════════════════════════════
-- Idempotent: a second claim returns the first order. The channel-membership
-- gate is enforced by the caller (bot) before this runs.
create function claim_free_sample(p_user bigint, p_product uuid)
returns orders language plpgsql as $$
declare o orders; p products; v_existing uuid;
begin
  if exists (select 1 from users where id = p_user and banned) then raise exception 'USER_BANNED'; end if;
  select order_id into v_existing from free_claims where user_id = p_user and product_id = p_product;
  if v_existing is not null then
    select * into o from orders where id = v_existing; return o;
  end if;
  select * into p from products where id = p_product;
  if not found or not p.active or not p.free_sample then raise exception 'PRODUCT_UNAVAILABLE'; end if;

  insert into orders(id, user_id, product_id, price_cents, idempotency_key)
  values (gen_random_uuid(), p_user, p.id, 0, 'free:' || p_user || ':' || p.id)
  returning * into o;

  insert into free_claims(user_id, product_id, order_id) values (p_user, p.id, o.id)
  on conflict (user_id, product_id) do nothing;
  -- If a concurrent claim won, use its order and discard ours.
  select order_id into v_existing from free_claims where user_id = p_user and product_id = p_product;
  if v_existing <> o.id then
    delete from orders where id = o.id;
    select * into o from orders where id = v_existing;
    return o;
  end if;

  insert into events(user_id, kind, product_id) values (p_user, 'purchase', p.id);
  perform enqueue_job('deliver_order', jsonb_build_object('order_id', o.id), 'deliver:' || o.id);
  return o;
end $$;
