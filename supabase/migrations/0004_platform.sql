-- Multi-platform identity. The shop now serves Telegram and Discord from one
-- backend: same products, keys, coupons, ledger and payments.
--
-- users.id is the INTERNAL id used by every foreign key. For Telegram it is the
-- Telegram user id (as before). For Discord it is a surrogate drawn from a high
-- sequence, because a Discord snowflake (~2^63) exceeds JavaScript's safe
-- integer range and cannot be a JS number. The real snowflake is kept as text
-- in `ext_id` and used only at the Discord edge (DMs, roles, OAuth). The
-- surrogate range starts at 7e15 — comfortably above every real Telegram id and
-- below 2^53 — so all internal ids stay exact JS integers and never collide.
alter table users
  add column platform text not null default 'telegram' check (platform in ('telegram','discord')),
  add column ext_id text;                       -- external id as text (Discord snowflake); null ⇒ ext_id = id
create unique index users_platform_ext_idx on users(platform, ext_id) where ext_id is not null;
create index users_platform_idx on users(platform);

create sequence discord_user_seq start 7000000000000000;

-- Telegram upsert: unchanged behaviour, now stamps platform='telegram'.
drop function if exists upsert_user(bigint, text, text, text);
create function upsert_user(p_id bigint, p_username text, p_first_name text, p_lang text)
returns users language plpgsql as $$
declare u users;
begin
  insert into users(id, username, first_name, lang, platform)
  values (p_id, p_username, p_first_name, case when p_lang in ('en','es') then p_lang else 'en' end, 'telegram')
  on conflict (id) do update set username = excluded.username, first_name = excluded.first_name, last_seen_at = now()
  returning * into u;
  insert into wallets(user_id) values (p_id) on conflict do nothing;
  return u;
end $$;

-- Discord upsert: keyed by the snowflake string, mints a surrogate internal id
-- on first contact. Returns the internal user row.
create function upsert_discord_user(p_snowflake text, p_username text, p_first_name text, p_lang text)
returns users language plpgsql as $$
declare u users; v_id bigint;
begin
  select id into v_id from users where platform = 'discord' and ext_id = p_snowflake;
  if v_id is null then
    v_id := nextval('discord_user_seq');
    insert into users(id, username, first_name, lang, platform, ext_id)
    values (v_id, p_username, p_first_name, case when p_lang in ('en','es') then p_lang else 'en' end, 'discord', p_snowflake)
    on conflict (id) do nothing;
    insert into wallets(user_id) values (v_id) on conflict do nothing;
  else
    update users set username = p_username, first_name = p_first_name, last_seen_at = now() where id = v_id;
  end if;
  select * into u from users where id = v_id;
  return u;
end $$;

-- The external handle a platform gateway needs to reach a user: the Discord
-- snowflake, or the Telegram id as text.
create function ext_id_of(p_user bigint) returns text language sql stable as $$
  select coalesce(ext_id, id::text) from users where id = p_user;
$$;
