-- Growth engine: referrals, promoter attribution, funnel events, top-up
-- bonuses, VIP pricing + early access, bundles, flash sales, restock watch,
-- marketing nudges with caps/opt-out, reviews, scheduled channel posts and
-- the AI assistant's conversation memory.
--
-- Same rule as 0001: pricing and every balance change live in SQL functions,
-- so the web, the bot and the worker can never disagree about a price.

-- ───────────────────────────── Settings ─────────────────────────────
-- One row. Tuned live from the bot with /settings; read by SQL functions.
create table marketing_settings (
  id                      boolean primary key default true check (id),
  referral_percent        integer not null default 10  check (referral_percent between 0 and 50),
  referral_days           integer not null default 180 check (referral_days between 1 and 3650),
  topup_bonus             jsonb   not null default '[{"min_cents":5000,"percent":5},{"min_cents":10000,"percent":10}]',
  vip_discount_percent    integer not null default 10  check (vip_discount_percent between 0 and 90),
  early_access_hours      integer not null default 24  check (early_access_hours between 0 and 720),
  winback_days            integer not null default 30  check (winback_days between 7 and 365),
  winback_bonus_percent   integer not null default 10  check (winback_bonus_percent between 0 and 50),
  marketing_cap_hours     integer not null default 24  check (marketing_cap_hours between 1 and 720),
  daily_post_hour_utc     integer not null default 23  check (daily_post_hour_utc between 0 and 23),
  assistant_daily_limit   integer not null default 30  check (assistant_daily_limit between 0 and 1000)
);
insert into marketing_settings default values;
alter table marketing_settings enable row level security;

-- ───────────────────────────── Users: attribution + marketing state ─────────────────────────────
alter table users
  add column referred_by               bigint references users(id),
  add column source                    text,            -- first touch: 'ref' | 'promo:<code>' | 'src:<x>' | 'channel' | 'direct'
  add column marketing_opt_out         boolean not null default false,
  add column last_marketing_at         timestamptz,
  add column next_topup_bonus_percent  integer not null default 0 check (next_topup_bonus_percent between 0 and 50);
create index users_referred_by_idx on users(referred_by) where referred_by is not null;
create index users_source_idx on users(source);

create table promoters (
  code                text primary key check (code ~ '^[a-z0-9_]{2,32}$'),
  name                text not null,
  commission_percent  numeric(5,2) not null check (commission_percent between 0 and 90),
  active              boolean not null default true,
  created_at          timestamptz not null default now()
);
alter table promoters enable row level security;

-- Funnel + behaviour events. Append-only; drives /funnel and the nudges.
create table events (
  id          bigserial primary key,
  user_id     bigint not null references users(id),
  kind        text not null check (kind in ('start','login','view','topup_created','topup_paid','purchase','assistant')),
  product_id  uuid references products(id),
  created_at  timestamptz not null default now()
);
create index events_kind_time_idx on events(kind, created_at);
create index events_user_kind_idx on events(user_id, kind, created_at desc);
alter table events enable row level security;

-- ───────────────────────────── Catalog: bundles, sales, early access ─────────────────────────────
alter table products drop constraint products_kind_check;
alter table products add constraint products_kind_check check (kind in ('key','course','bundle'));
alter table products
  add column sale_price_cents  integer check (sale_price_cents > 0),
  add column sale_ends_at      timestamptz,
  add column public_at         timestamptz not null default now(),  -- before this: VIP-only (early access)
  add column last_featured_at  timestamptz;

create table bundle_items (
  bundle_id  uuid not null references products(id) on delete cascade,
  item_id    uuid not null references products(id),
  qty        integer not null default 1 check (qty between 1 and 20),
  primary key (bundle_id, item_id),
  check (bundle_id <> item_id)
);
alter table bundle_items enable row level security;

-- A bundle's stock is its scarcest key item. Courses are unlimited (null).
create or replace view product_stock as
  select p.id as product_id,
         case
           when p.kind = 'course' then null
           when p.kind = 'key' then (select count(*) from product_keys k where k.product_id = p.id and k.status = 'available')
           else (select min((select count(*) from product_keys k where k.product_id = bi.item_id and k.status = 'available') / bi.qty)
                   from bundle_items bi join products ip on ip.id = bi.item_id
                  where bi.bundle_id = p.id and ip.kind = 'key')
         end::bigint as available
  from products p;

alter table orders add column parent_order_id uuid references orders(id);
create index orders_parent_idx on orders(parent_order_id) where parent_order_id is not null;
create index orders_product_idx on orders(product_id, user_id);

create table stock_watch (
  user_id      bigint not null references users(id),
  product_id   uuid not null references products(id),
  created_at   timestamptz not null default now(),
  notified_at  timestamptz,
  primary key (user_id, product_id)
);
alter table stock_watch enable row level security;

create table reviews (
  order_id    uuid primary key references orders(id),
  user_id     bigint not null references users(id),
  product_id  uuid not null references products(id),
  rating      integer not null check (rating between 1 and 5),
  comment     text check (length(comment) <= 1000),
  created_at  timestamptz not null default now()
);
create index reviews_product_idx on reviews(product_id);
alter table reviews enable row level security;

-- Dedupe ledger for every marketing message: (user, kind, ref) is sent at most once.
create table marketing_log (
  id          bigserial primary key,
  user_id     bigint not null references users(id),
  kind        text not null,
  ref         text not null,
  created_at  timestamptz not null default now(),
  unique (user_id, kind, ref)
);
alter table marketing_log enable row level security;

create table assistant_messages (
  id          bigserial primary key,
  user_id     bigint not null references users(id),
  role        text not null check (role in ('user','assistant')),
  content     text not null check (length(content) <= 4000),
  created_at  timestamptz not null default now()
);
create index assistant_messages_user_idx on assistant_messages(user_id, created_at desc);
alter table assistant_messages enable row level security;

-- ═════════════════════════════ Pricing (single source of truth) ═════════════════════════════

create function is_vip_active(p_user bigint) returns boolean language sql stable as $$
  select exists (select 1 from vip_memberships where user_id = p_user and removed_at is null and expires_at > now());
$$;

-- Sale price (if running) then VIP discount on top. Integer math rounds in the buyer's favour.
create function price_for(p products, p_vip boolean) returns integer language sql stable as $$
  select greatest(1, (
           (case when p.sale_price_cents is not null and p.sale_ends_at > now() then p.sale_price_cents else p.price_cents end)::bigint
           * (100 - case when p_vip then (select vip_discount_percent from marketing_settings) else 0 end) / 100
         ))::integer;
$$;

create function effective_price(p products, p_user bigint) returns integer language sql stable as $$
  select price_for(p, is_vip_active(p_user));
$$;

-- Everything a storefront needs for one viewer, in one query.
-- p_as_vip lets the worker render VIP-channel posts (VIP price + early items)
-- without impersonating a real member.
create function shop_products(p_user bigint, p_as_vip boolean default false)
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
   where p.active and (p.public_at <= now() or v.vip)
   order by p.sort, p.created_at;
$$;

-- ═════════════════════════════ Purchase (replaces 0001 version) ═════════════════════════════

create function claim_key(p_order uuid, p_product uuid) returns void language plpgsql as $$
declare v_key uuid;
begin
  select id into v_key from product_keys
   where product_id = p_product and status = 'available'
   order by created_at limit 1 for update skip locked;
  if v_key is null then raise exception 'OUT_OF_STOCK'; end if;
  update product_keys set status = 'sold', order_id = p_order, sold_at = now() where id = v_key;
  update orders set key_id = v_key where id = p_order;
end $$;

create or replace function purchase_product(p_user bigint, p_product uuid, p_idem text)
returns orders language plpgsql as $$
declare o orders; p products; v_price integer; it record; v_child uuid; i integer; v_items integer := 0;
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

  begin
    insert into orders(id, user_id, product_id, price_cents, idempotency_key)
    values (gen_random_uuid(), p_user, p.id, v_price, p_idem)
    returning * into o;
  exception when unique_violation then
    select * into o from orders where idempotency_key = p_idem;
    return o;
  end;

  if p.kind = 'key' then
    perform claim_key(o.id, p.id);
    select * into o from orders where id = o.id;  -- pick up key_id set by claim_key
    perform enqueue_job('deliver_order', jsonb_build_object('order_id', o.id), 'deliver:' || o.id);
  elsif p.kind = 'course' then
    perform enqueue_job('deliver_order', jsonb_build_object('order_id', o.id), 'deliver:' || o.id);
  else
    -- Bundle: one child order per unit, each delivered independently. The
    -- parent carries the price; children are 0 so revenue is counted once.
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

  perform post_transfer(p_user, -v_price, 'revenue:sales', 'purchase', o.id);
  if p.kind = 'key' then
    perform enqueue_job('low_stock_check', jsonb_build_object('product_id', p.id),
                        'lowstock:' || p.id || ':' || to_char(now(), 'YYYYMMDDHH24'));
  end if;
  insert into events(user_id, kind, product_id) values (p_user, 'purchase', p.id);
  perform enqueue_job('review_request', jsonb_build_object('order_id', o.id), 'review:' || o.id, now() + interval '1 day');
  return o;
end $$;

-- ═════════════════════════════ Top-up credit (replaces 0001 version) ═════════════════════════════
-- Adds: tier bonus or personal (win-back) bonus, whichever is higher, and
-- the referrer's reward — all in the same transaction as the credit.
create or replace function credit_topup(p_payment uuid, p_provider_payment_id text, p_actually_paid numeric)
returns boolean language plpgsql as $$
declare pay payments; s marketing_settings; u users; v_tier integer; v_pct integer; v_bonus bigint := 0; v_ref bigint;
begin
  select * into pay from payments where id = p_payment for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND'; end if;
  if pay.credited_at is not null then return false; end if;

  update payments set status = 'finished', credited_at = now(),
         provider_payment_id = coalesce(p_provider_payment_id, provider_payment_id),
         actually_paid = p_actually_paid, updated_at = now()
   where id = p_payment;
  perform post_transfer(pay.user_id, pay.price_cents, 'external:crypto', 'topup', pay.id);

  select * into s from marketing_settings;
  select * into u from users where id = pay.user_id for update;

  select coalesce(max((t->>'percent')::int), 0) into v_tier
    from jsonb_array_elements(s.topup_bonus) t where (t->>'min_cents')::int <= pay.price_cents;
  v_pct := greatest(v_tier, u.next_topup_bonus_percent);
  if v_pct > 0 then
    v_bonus := pay.price_cents::bigint * v_pct / 100;
    if v_bonus > 0 then perform post_transfer(pay.user_id, v_bonus, 'marketing:bonus', 'bonus', pay.id); end if;
  end if;
  if u.next_topup_bonus_percent > 0 then update users set next_topup_bonus_percent = 0 where id = u.id; end if;

  if u.referred_by is not null and s.referral_percent > 0
     and u.created_at > now() - make_interval(days => s.referral_days) then
    v_ref := pay.price_cents::bigint * s.referral_percent / 100;
    if v_ref > 0 then
      perform post_transfer(u.referred_by, v_ref, 'marketing:referral', 'referral', pay.id);
      perform enqueue_job('referral_reward', jsonb_build_object('user_id', u.referred_by, 'cents', v_ref), 'refreward:' || pay.id);
    end if;
  end if;

  insert into events(user_id, kind) values (pay.user_id, 'topup_paid');
  perform enqueue_job('notify_topup', jsonb_build_object('payment_id', pay.id, 'bonus_cents', v_bonus), 'topup:' || pay.id);
  return true;
end $$;

-- ═════════════════════════════ Attribution ═════════════════════════════
-- First touch wins, and only brand-new users can be attributed: an existing
-- customer clicking a friend's link must not start paying that friend.
create function set_attribution(p_user bigint, p_payload text) returns text language plpgsql as $$
declare u users; v_ref bigint; v_code text; v_source text := 'direct';
begin
  select * into u from users where id = p_user for update;
  if not found then return null; end if;
  if u.source is not null then return u.source; end if;

  if u.created_at > now() - interval '1 hour'
     and not exists (select 1 from orders where user_id = p_user)
     and not exists (select 1 from payments where user_id = p_user) then
    if p_payload ~ '^r_[0-9]{1,15}$' then
      v_ref := substr(p_payload, 3)::bigint;
      if v_ref <> p_user and exists (select 1 from users where id = v_ref and not banned) then
        update users set referred_by = v_ref where id = p_user;
        v_source := 'ref';
      end if;
    elsif p_payload ~ '^c_[A-Za-z0-9_]{2,32}$' then
      v_code := lower(substr(p_payload, 3));
      if exists (select 1 from promoters where code = v_code and active) then v_source := 'promo:' || v_code; end if;
    elsif p_payload ~ '^src_[a-z0-9_]{1,32}$' then
      v_source := 'src:' || substr(p_payload, 5);
    elsif p_payload ~ '^p_' then
      v_source := 'channel';
    end if;
  end if;

  update users set source = v_source where id = p_user;
  return v_source;
end $$;

-- ═════════════════════════════ Nudges ═════════════════════════════
-- Sends at most one marketing message per user per cap window, never to
-- opted-out or banned users, and never the same (kind, ref) twice.
-- Priority: unpaid invoice > viewed-not-bought > win-back.
create function enqueue_nudges() returns integer language plpgsql as $$
declare s marketing_settings; r record; u users; v_id bigint; n integer := 0;
begin
  select * into s from marketing_settings;
  for r in
    select 1 as prio, p.user_id, 'invoice'::text as kind, p.id::text as ref, jsonb_build_object('payment_id', p.id) as data
      from payments p
     where p.status = 'waiting' and p.credited_at is null
       and p.created_at between now() - interval '24 hours' and now() - interval '1 hour'
    union all
    select 2, e.user_id, 'viewed', e.product_id::text || ':' || to_char(now(), 'IYYY-IW'), jsonb_build_object('product_id', e.product_id)
      from (select distinct user_id, product_id from events
             where kind = 'view' and created_at between now() - interval '24 hours' and now() - interval '2 hours') e
      join products pr on pr.id = e.product_id and pr.active and pr.public_at <= now()
     where not exists (select 1 from orders o where o.user_id = e.user_id and o.product_id = e.product_id
                         and o.created_at > now() - interval '3 days')
    union all
    select 3, u2.id, 'winback', (extract(epoch from now())::bigint / (s.winback_days * 86400))::text, '{}'::jsonb
      from users u2
     where exists (select 1 from orders o where o.user_id = u2.id and o.parent_order_id is null)
       and not exists (select 1 from orders o where o.user_id = u2.id and o.created_at > now() - make_interval(days => s.winback_days))
       and u2.last_seen_at < now() - make_interval(days => s.winback_days)
    order by 1
  loop
    select * into u from users where id = r.user_id;
    if u.marketing_opt_out or u.banned
       or (u.last_marketing_at is not null and u.last_marketing_at > now() - make_interval(hours => s.marketing_cap_hours)) then
      continue;
    end if;
    v_id := null;
    insert into marketing_log(user_id, kind, ref) values (r.user_id, r.kind, r.ref)
    on conflict do nothing returning id into v_id;
    if v_id is null then continue; end if;
    update users set last_marketing_at = now(),
           next_topup_bonus_percent = case when r.kind = 'winback'
                                           then greatest(next_topup_bonus_percent, s.winback_bonus_percent)
                                           else next_topup_bonus_percent end
     where id = r.user_id;
    perform enqueue_job('nudge', r.data || jsonb_build_object('user_id', r.user_id, 'kind', r.kind), 'nudge:' || v_id);
    n := n + 1;
  end loop;
  return n;
end $$;

-- Flash sale broadcast: everyone who viewed the product in the last 30 days, same caps.
create function enqueue_flash_nudges(p_product uuid) returns integer language plpgsql as $$
declare s marketing_settings; p products; r record; u users; v_id bigint; n integer := 0;
begin
  select * into s from marketing_settings;
  select * into p from products where id = p_product;
  if p.sale_price_cents is null or p.sale_ends_at <= now() then return 0; end if;
  for r in select distinct user_id from events where kind = 'view' and product_id = p_product and created_at > now() - interval '30 days' loop
    select * into u from users where id = r.user_id;
    if u.marketing_opt_out or u.banned
       or (u.last_marketing_at is not null and u.last_marketing_at > now() - make_interval(hours => s.marketing_cap_hours)) then
      continue;
    end if;
    v_id := null;
    insert into marketing_log(user_id, kind, ref) values (r.user_id, 'flash', p_product || ':' || extract(epoch from p.sale_ends_at)::bigint)
    on conflict do nothing returning id into v_id;
    if v_id is null then continue; end if;
    update users set last_marketing_at = now() where id = r.user_id;
    perform enqueue_job('nudge', jsonb_build_object('user_id', r.user_id, 'kind', 'flash', 'product_id', p_product), 'nudge:' || v_id);
    n := n + 1;
  end loop;
  return n;
end $$;

-- "Notify me" is a request, not marketing: no cap, but each watch fires once.
create function notify_restock(p_product uuid) returns integer language plpgsql as $$
declare n integer;
begin
  with due as (
    update stock_watch set notified_at = now()
     where product_id = p_product and notified_at is null
    returning user_id)
  insert into jobs(kind, payload, dedupe_key)
  select 'nudge', jsonb_build_object('user_id', user_id, 'kind', 'restock', 'product_id', p_product),
         'restock:' || user_id || ':' || p_product || ':' || extract(epoch from now())::bigint
    from due
  on conflict (dedupe_key) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- One "deal of the day" post per UTC day at the configured hour.
create function schedule_daily_post() returns void language plpgsql as $$
declare s marketing_settings; v_day timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
begin
  select * into s from marketing_settings;
  perform enqueue_job('channel_post', '{"type":"daily"}'::jsonb,
                      'daily:' || to_char(now() at time zone 'utc', 'YYYYMMDD'),
                      v_day + make_interval(hours => s.daily_post_hour_utc));
end $$;
