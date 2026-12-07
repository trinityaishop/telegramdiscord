-- Telegram Shop — initial schema.
-- Design rule: every money movement and every stock change happens inside a
-- SQL function, in one transaction. Application code never does
-- "read balance, then write balance" — that pattern races under load.

-- ───────────────────────────── Users ─────────────────────────────
create table users (
  id            bigint primary key,            -- Telegram user id
  username      text,
  first_name    text,
  lang          text not null default 'en' check (lang in ('en','es')),
  banned        boolean not null default false,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now()
);

-- Cached balance. The CHECK constraint is the overspend guard: two concurrent
-- purchases cannot both succeed when only one is affordable.
create table wallets (
  user_id        bigint primary key references users(id),
  balance_cents  bigint not null default 0 check (balance_cents >= 0),
  updated_at     timestamptz not null default now()
);

-- Double-entry ledger: every transfer writes two legs that sum to zero.
-- wallets.balance_cents must always equal the sum of the user's legs
-- (verified by reconcile_wallets()).
create table ledger_entries (
  id            bigserial primary key,
  txn_id        uuid not null,
  account       text not null,                 -- 'wallet' | 'external:crypto' | 'revenue:sales' | 'revenue:vip'
  user_id       bigint not null references users(id),
  amount_cents  bigint not null check (amount_cents <> 0),
  kind          text not null,                 -- 'topup' | 'purchase' | 'vip' | 'adjustment'
  ref_id        uuid,
  created_at    timestamptz not null default now()
);
create index ledger_entries_user_idx on ledger_entries(user_id, created_at desc);
create index ledger_entries_txn_idx on ledger_entries(txn_id);

-- ───────────────────────────── Catalog ─────────────────────────────
create table products (
  id              uuid primary key default gen_random_uuid(),
  sku             text not null unique,
  kind            text not null check (kind in ('key','course')),
  title_en        text not null,
  title_es        text not null,
  description_en  text not null default '',
  description_es  text not null default '',
  price_cents     integer not null check (price_cents > 0),
  course_chat_id  bigint,                      -- private channel/group a course buyer is invited to
  image_url       text,
  active          boolean not null default true,
  sort            integer not null default 0,
  created_at      timestamptz not null default now(),
  check (kind <> 'course' or course_chat_id is not null)
);

create table orders (
  id               uuid primary key,
  user_id          bigint not null references users(id),
  product_id       uuid not null references products(id),
  price_cents      integer not null,
  status           text not null default 'paid' check (status in ('paid','delivered','failed')),
  key_id           uuid,
  idempotency_key  text not null unique,
  delivered_at     timestamptz,
  created_at       timestamptz not null default now()
);
create index orders_user_idx on orders(user_id, created_at desc);

-- Keys are stored AES-256-GCM encrypted by the app (KEYS_ENCRYPTION_KEY);
-- the database never sees plaintext. secret_hash (HMAC) blocks duplicate uploads.
create table product_keys (
  id           uuid primary key default gen_random_uuid(),
  product_id   uuid not null references products(id),
  secret_enc   text not null,
  secret_hash  text not null unique,
  status       text not null default 'available' check (status in ('available','sold')),
  order_id     uuid references orders(id),
  created_at   timestamptz not null default now(),
  sold_at      timestamptz
);
create index product_keys_available_idx on product_keys(product_id, created_at) where status = 'available';
alter table orders add constraint orders_key_fk foreign key (key_id) references product_keys(id);

create view product_stock as
  select p.id as product_id,
         case when p.kind = 'course' then null
              else (select count(*) from product_keys k where k.product_id = p.id and k.status = 'available')
         end as available
  from products p;

-- ───────────────────────────── Payments ─────────────────────────────
create table payments (
  id                   uuid primary key default gen_random_uuid(),
  user_id              bigint not null references users(id),
  provider             text not null,
  provider_invoice_id  text,
  provider_payment_id  text unique,
  pay_currency         text not null,
  price_cents          integer not null check (price_cents > 0),
  status               text not null default 'created' check (status in
                         ('created','waiting','confirming','confirmed','sending','partially_paid',
                          'finished','failed','expired','refunded','review')),
  actually_paid        numeric,
  invoice_url          text,
  credited_at          timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index payments_user_idx on payments(user_id, created_at desc);

-- ───────────────────────────── VIP ─────────────────────────────
create table vip_plans (
  id           text primary key,               -- 'monthly', 'quarterly', ...
  days         integer not null check (days > 0),
  price_cents  integer not null check (price_cents > 0),
  title_en     text not null,
  title_es     text not null,
  active       boolean not null default true,
  sort         integer not null default 0
);

create table vip_memberships (
  user_id      bigint primary key references users(id),
  plan_id      text not null references vip_plans(id),
  expires_at   timestamptz not null,
  auto_renew   boolean not null default true,
  reminded_at  timestamptz,
  removed_at   timestamptz,                    -- set when kicked from the VIP channel
  updated_at   timestamptz not null default now()
);
create index vip_memberships_expiry_idx on vip_memberships(expires_at) where removed_at is null;

create table vip_purchases (
  id               uuid primary key default gen_random_uuid(),
  user_id          bigint not null references users(id),
  plan_id          text not null references vip_plans(id),
  price_cents      integer not null,
  idempotency_key  text not null unique,
  new_expires_at   timestamptz not null,
  created_at       timestamptz not null default now()
);

-- ───────────────────────────── Jobs (outbox) ─────────────────────────────
-- Side effects (Telegram messages, invites, kicks) are enqueued in the same
-- transaction as the state change, then executed by the worker with retries.
-- A crash can delay delivery but never lose it.
create table jobs (
  id            bigserial primary key,
  kind          text not null,
  payload       jsonb not null,
  status        text not null default 'queued' check (status in ('queued','running','done','dead')),
  run_at        timestamptz not null default now(),
  attempts      integer not null default 0,
  max_attempts  integer not null default 8,
  locked_until  timestamptz,
  last_error    text,
  dedupe_key    text unique,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index jobs_ready_idx on jobs(run_at) where status in ('queued','running');

-- ───────────────────────────── Auth + dedupe ─────────────────────────────
create table login_tokens (
  token_hash  text primary key,                -- sha256 of the token; raw token never stored
  user_id     bigint not null references users(id),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create table telegram_updates (
  update_id    bigint primary key,
  received_at  timestamptz not null default now()
);

-- Server-only access. The app connects with the database owner role; RLS with
-- no policies means Supabase's public anon/authenticated keys can read nothing.
alter table users enable row level security;
alter table wallets enable row level security;
alter table ledger_entries enable row level security;
alter table products enable row level security;
alter table orders enable row level security;
alter table product_keys enable row level security;
alter table payments enable row level security;
alter table vip_plans enable row level security;
alter table vip_memberships enable row level security;
alter table vip_purchases enable row level security;
alter table jobs enable row level security;
alter table login_tokens enable row level security;
alter table telegram_updates enable row level security;

-- ═════════════════════════════ Functions ═════════════════════════════

create function enqueue_job(p_kind text, p_payload jsonb, p_dedupe text default null, p_run_at timestamptz default now())
returns void language plpgsql as $$
begin
  insert into jobs(kind, payload, dedupe_key, run_at) values (p_kind, p_payload, p_dedupe, p_run_at)
  on conflict (dedupe_key) do nothing;
end $$;

create function upsert_user(p_id bigint, p_username text, p_first_name text, p_lang text)
returns users language plpgsql as $$
declare u users;
begin
  insert into users(id, username, first_name, lang)
  values (p_id, p_username, p_first_name, case when p_lang in ('en','es') then p_lang else 'en' end)
  on conflict (id) do update set username = excluded.username,
                                 first_name = excluded.first_name,
                                 last_seen_at = now()
  returning * into u;
  insert into wallets(user_id) values (p_id) on conflict do nothing;
  return u;
end $$;

-- The single path through which a wallet balance changes.
create function post_transfer(p_user bigint, p_delta bigint, p_counter text, p_kind text, p_ref uuid)
returns bigint language plpgsql as $$
declare v_txn uuid := gen_random_uuid(); v_balance bigint;
begin
  if p_delta = 0 then raise exception 'ZERO_TRANSFER'; end if;
  begin
    update wallets set balance_cents = balance_cents + p_delta, updated_at = now()
     where user_id = p_user returning balance_cents into v_balance;
  exception when check_violation then
    raise exception 'INSUFFICIENT_FUNDS';
  end;
  if v_balance is null then raise exception 'WALLET_NOT_FOUND'; end if;
  insert into ledger_entries(txn_id, account, user_id, amount_cents, kind, ref_id)
  values (v_txn, 'wallet', p_user, p_delta, p_kind, p_ref),
         (v_txn, p_counter, p_user, -p_delta, p_kind, p_ref);
  return v_balance;
end $$;

-- Idempotent: the same idempotency key always returns the same order and
-- charges once, even if the buyer double-clicks or the request is retried.
create function purchase_product(p_user bigint, p_product uuid, p_idem text)
returns orders language plpgsql as $$
declare o orders; p products; v_key uuid;
begin
  select * into o from orders where idempotency_key = p_idem;
  if found then
    if o.user_id <> p_user then raise exception 'IDEMPOTENCY_CONFLICT'; end if;
    return o;
  end if;

  if exists (select 1 from users where id = p_user and banned) then raise exception 'USER_BANNED'; end if;
  select * into p from products where id = p_product;
  if not found or not p.active then raise exception 'PRODUCT_UNAVAILABLE'; end if;

  begin
    insert into orders(id, user_id, product_id, price_cents, idempotency_key)
    values (gen_random_uuid(), p_user, p.id, p.price_cents, p_idem)
    returning * into o;
  exception when unique_violation then
    -- Concurrent request with the same key won the race; return its order.
    select * into o from orders where idempotency_key = p_idem;
    return o;
  end;

  if p.kind = 'key' then
    -- SKIP LOCKED: concurrent buyers each grab a different key instead of
    -- queueing on the same row; when none is left, OUT_OF_STOCK.
    select id into v_key from product_keys
     where product_id = p.id and status = 'available'
     order by created_at limit 1 for update skip locked;
    if v_key is null then raise exception 'OUT_OF_STOCK'; end if;
    update product_keys set status = 'sold', order_id = o.id, sold_at = now() where id = v_key;
    update orders set key_id = v_key where id = o.id returning * into o;
  end if;

  perform post_transfer(p_user, -p.price_cents, 'revenue:sales', 'purchase', o.id);
  perform enqueue_job('deliver_order', jsonb_build_object('order_id', o.id), 'deliver:' || o.id);
  perform enqueue_job('low_stock_check', jsonb_build_object('product_id', p.id),
                      'lowstock:' || p.id || ':' || to_char(now(), 'YYYYMMDDHH24'));
  return o;
end $$;

-- Credits a confirmed top-up exactly once, no matter how many times the
-- payment provider re-sends its webhook.
create function credit_topup(p_payment uuid, p_provider_payment_id text, p_actually_paid numeric)
returns boolean language plpgsql as $$
declare pay payments;
begin
  select * into pay from payments where id = p_payment for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND'; end if;
  if pay.credited_at is not null then return false; end if;

  update payments set status = 'finished', credited_at = now(),
         provider_payment_id = coalesce(p_provider_payment_id, provider_payment_id),
         actually_paid = p_actually_paid, updated_at = now()
   where id = p_payment;
  perform post_transfer(pay.user_id, pay.price_cents, 'external:crypto', 'topup', pay.id);
  perform enqueue_job('notify_topup', jsonb_build_object('payment_id', pay.id), 'topup:' || pay.id);
  return true;
end $$;

create function buy_vip(p_user bigint, p_plan text, p_idem text)
returns vip_memberships language plpgsql as $$
declare m vip_memberships; pl vip_plans; v_was_active boolean; v_new timestamptz; v_purchase uuid;
begin
  if exists (select 1 from vip_purchases where idempotency_key = p_idem) then
    select * into m from vip_memberships where user_id = p_user;
    return m;
  end if;
  select * into pl from vip_plans where id = p_plan and active;
  if not found then raise exception 'PLAN_UNAVAILABLE'; end if;
  if exists (select 1 from users where id = p_user and banned) then raise exception 'USER_BANNED'; end if;

  select * into m from vip_memberships where user_id = p_user for update;
  v_was_active := found and m.expires_at > now() and m.removed_at is null;
  v_new := greatest(coalesce(m.expires_at, now()), now()) + make_interval(days => pl.days);

  v_purchase := gen_random_uuid();
  insert into vip_purchases(id, user_id, plan_id, price_cents, idempotency_key, new_expires_at)
  values (v_purchase, p_user, pl.id, pl.price_cents, p_idem, v_new);
  perform post_transfer(p_user, -pl.price_cents, 'revenue:vip', 'vip', v_purchase);

  insert into vip_memberships(user_id, plan_id, expires_at)
  values (p_user, pl.id, v_new)
  on conflict (user_id) do update set plan_id = excluded.plan_id, expires_at = excluded.expires_at,
       reminded_at = null, removed_at = null, updated_at = now()
  returning * into m;

  perform enqueue_job('vip_activated',
    jsonb_build_object('user_id', p_user, 'renewal', v_was_active, 'expires_at', v_new),
    'vip:' || v_purchase);
  return m;
end $$;

create function claim_jobs(p_limit integer, p_lease_seconds integer)
returns setof jobs language plpgsql as $$
begin
  return query
  update jobs set status = 'running', attempts = attempts + 1,
         locked_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
   where id in (
     select id from jobs
      where (status = 'queued' and run_at <= now())
         or (status = 'running' and locked_until < now())   -- worker died mid-job: reclaim
      order by run_at
      limit p_limit
      for update skip locked)
  returning *;
end $$;

create function complete_job(p_id bigint) returns void language sql as $$
  update jobs set status = 'done', locked_until = null, updated_at = now() where id = p_id;
$$;

-- Exponential backoff capped at 1h; after max_attempts the job is 'dead' and
-- the worker raises an admin alert instead of retrying forever.
create function fail_job(p_id bigint, p_error text) returns text language plpgsql as $$
declare j jobs;
begin
  update jobs set
    status = case when attempts >= max_attempts then 'dead' else 'queued' end,
    run_at = now() + make_interval(secs => least(power(2, attempts)::int * 5, 3600)),
    last_error = left(p_error, 2000), locked_until = null, updated_at = now()
  where id = p_id returning * into j;
  return j.status;
end $$;

-- Marks memberships expiring within the window as reminded and enqueues the
-- reminder in one statement, so each user is reminded once per term.
create function remind_expiring_vips(p_window interval) returns integer language plpgsql as $$
declare n integer;
begin
  with due as (
    update vip_memberships set reminded_at = now(), updated_at = now()
     where removed_at is null and reminded_at is null
       and expires_at > now() and expires_at <= now() + p_window
    returning user_id, expires_at, auto_renew)
  insert into jobs(kind, payload, dedupe_key)
  select 'vip_reminder',
         jsonb_build_object('user_id', user_id, 'expires_at', expires_at, 'auto_renew', auto_renew),
         'remind:' || user_id || ':' || extract(epoch from expires_at)::bigint
    from due
  on conflict (dedupe_key) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- Removes an expired member atomically: flag + kick job together, and only if
-- the membership is still expired (a renewal that landed first wins).
create function expire_vip(p_user bigint) returns boolean language plpgsql as $$
declare m vip_memberships;
begin
  update vip_memberships set removed_at = now(), updated_at = now()
   where user_id = p_user and removed_at is null and expires_at <= now()
  returning * into m;
  if not found then return false; end if;
  perform enqueue_job('vip_kick', jsonb_build_object('user_id', p_user),
                      'kick:' || p_user || ':' || extract(epoch from m.expires_at)::bigint);
  return true;
end $$;

-- Returns users whose cached balance disagrees with the ledger. Must be empty.
create function reconcile_wallets()
returns table(user_id bigint, cached bigint, ledger bigint) language sql as $$
  select w.user_id, w.balance_cents,
         coalesce((select sum(amount_cents) from ledger_entries e
                    where e.user_id = w.user_id and e.account = 'wallet'), 0)::bigint
    from wallets w
   where w.balance_cents <> coalesce((select sum(amount_cents) from ledger_entries e
                                       where e.user_id = w.user_id and e.account = 'wallet'), 0);
$$;

-- Manual admin credit (e.g. resolving a partially-paid or duplicate payment).
-- If a payment id is given and it is not yet credited, it is marked credited
-- in the same transaction so the webhook can never credit it a second time.
create function admin_credit(p_user bigint, p_cents bigint, p_payment uuid default null)
returns bigint language plpgsql as $$
declare v_balance bigint;
begin
  if p_cents <= 0 then raise exception 'INVALID_AMOUNT'; end if;
  if p_payment is not null then
    update payments set status = 'finished', credited_at = now(), updated_at = now()
     where id = p_payment and user_id = p_user and credited_at is null;
  end if;
  v_balance := post_transfer(p_user, p_cents, 'external:crypto', 'adjustment', p_payment);
  return v_balance;
end $$;
