-- Liveness markers. The cron writes 'cron' every tick; a stale beat means scheduled work
-- (posts, deliveries, retries) has stopped. 'cron_stale_alert' throttles the admin alert.
create table heartbeats (
  name    text primary key,
  beat_at timestamptz not null default now()
);
alter table heartbeats enable row level security;
