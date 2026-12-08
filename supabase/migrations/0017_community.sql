-- Community engagement: buyer giveaways (prize paid to in-bot balance) and product requests with votes.
-- Money moves only inside draw_giveaway(), through post_transfer, in the same transaction that closes
-- the giveaway, so a prize can never be paid twice.

create table giveaways (
  id          bigserial primary key,
  title       text not null check (char_length(title) between 3 and 80),
  prize_cents integer not null check (prize_cents > 0),
  winners     integer not null default 1 check (winners between 1 and 20),
  ends_at     timestamptz not null,
  repeat_days integer check (repeat_days between 1 and 90),   -- non-null = start the next one automatically
  status      text not null default 'open' check (status in ('open','drawn','cancelled')),
  created_at  timestamptz not null default now(),
  drawn_at    timestamptz
);
create index giveaways_open_idx on giveaways (ends_at) where status = 'open';

create table giveaway_entries (
  giveaway_id bigint not null references giveaways(id),
  user_id     bigint not null references users(id),
  created_at  timestamptz not null default now(),
  primary key (giveaway_id, user_id)
);
create index giveaway_entries_user_idx on giveaway_entries (user_id);

create table giveaway_winners (
  giveaway_id bigint not null references giveaways(id),
  user_id     bigint not null references users(id),
  primary key (giveaway_id, user_id)
);
create index giveaway_winners_user_idx on giveaway_winners (user_id);

create table product_requests (
  id         bigserial primary key,
  user_id    bigint not null references users(id),
  body       text not null check (char_length(body) between 3 and 120),
  status     text not null default 'open' check (status in ('open','added','declined')),
  created_at timestamptz not null default now()
);
create index product_requests_user_idx on product_requests (user_id, status);
create index product_requests_status_idx on product_requests (status, created_at);

create table request_votes (
  request_id bigint not null references product_requests(id),
  user_id    bigint not null references users(id),
  created_at timestamptz not null default now(),
  primary key (request_id, user_id)
);
create index request_votes_user_idx on request_votes (user_id);

alter table giveaways enable row level security;
alter table giveaway_entries enable row level security;
alter table giveaway_winners enable row level security;
alter table product_requests enable row level security;
alter table request_votes enable row level security;

-- Creates a giveaway and queues its announcement (deduped per giveaway).
create function create_giveaway(p_title text, p_prize_cents integer, p_winners integer, p_ends_at timestamptz, p_repeat_days integer)
returns bigint language plpgsql as $$
declare v_id bigint;
begin
  insert into giveaways (title, prize_cents, winners, ends_at, repeat_days)
  values (p_title, p_prize_cents, p_winners, p_ends_at, p_repeat_days) returning id into v_id;
  perform enqueue_job('giveaway_announce', jsonb_build_object('giveaway_id', v_id), 'giveaway-announce:' || v_id);
  return v_id;
end $$;

-- Picks winners among entrants who are not banned, pays each prize to their balance, closes the
-- giveaway, and starts the next one when it repeats. Returns the number of winners (0 = nothing to do).
create function draw_giveaway(p_id bigint)
returns integer language plpgsql as $$
declare g giveaways; w record; v_count integer := 0;
begin
  select * into g from giveaways where id = p_id for update;
  if not found or g.status <> 'open' then return 0; end if;

  for w in
    select e.user_id from giveaway_entries e join users u on u.id = e.user_id
     where e.giveaway_id = p_id and not u.banned
     order by random() limit g.winners
  loop
    insert into giveaway_winners (giveaway_id, user_id) values (p_id, w.user_id);
    perform post_transfer(w.user_id, g.prize_cents, 'marketing:giveaway', 'giveaway', null);
    perform enqueue_job('giveaway_win',
      jsonb_build_object('user_id', w.user_id, 'giveaway_id', p_id, 'title', g.title, 'prize_cents', g.prize_cents),
      'giveaway-win:' || p_id || ':' || w.user_id);
    v_count := v_count + 1;
  end loop;

  update giveaways set status = 'drawn', drawn_at = now() where id = p_id;

  if g.repeat_days is not null then
    perform create_giveaway(g.title, g.prize_cents, g.winners,
      greatest(g.ends_at, now()) + make_interval(days => g.repeat_days), g.repeat_days);
  end if;
  return v_count;
end $$;

create function draw_due_giveaways()
returns integer language plpgsql as $$
declare r record; n integer := 0;
begin
  for r in select id from giveaways where status = 'open' and ends_at <= now() order by ends_at loop
    perform draw_giveaway(r.id);
    n := n + 1;
  end loop;
  return n;
end $$;
