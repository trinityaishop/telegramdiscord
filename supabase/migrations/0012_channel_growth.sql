-- Named invite links for the free channel, and every free-channel join, attributed to the
-- campaign whose link was used (null when the join came from a plain link).
create table campaign_links (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 32),
  invite_link text not null unique,
  created_at  timestamptz not null default now()
);

create table channel_joins (
  id          bigserial primary key,
  user_id     bigint not null,
  campaign_id uuid references campaign_links(id),
  joined_at   timestamptz not null default now()
);

create index channel_joins_campaign_idx on channel_joins (campaign_id);
create index channel_joins_user_idx on channel_joins (user_id);

alter table campaign_links enable row level security;
alter table channel_joins enable row level security;
