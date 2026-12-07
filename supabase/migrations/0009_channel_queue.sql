-- Scheduled channel posts written by the admin. Publication runs through the jobs
-- outbox (kind channel_custom, run_at = send_at), so the cron worker publishes them
-- with the same retry and dead-letter handling as every other job.
create table channel_posts (
  id          uuid primary key default gen_random_uuid(),
  channel     text not null check (channel in ('free','vip')),
  body_html   text not null check (char_length(body_html) between 1 and 4096),
  image_url   text check (image_url is null or (char_length(image_url) <= 2048 and image_url like 'https://%')),
  send_at     timestamptz not null,
  status      text not null default 'scheduled' check (status in ('scheduled','sent','cancelled','failed')),
  sent_at     timestamptz,
  last_error  text,
  created_at  timestamptz not null default now()
);

create index channel_posts_status_send on channel_posts (status, send_at);

-- Only the server (service role through the Worker) may read or write this table.
alter table channel_posts enable row level security;
