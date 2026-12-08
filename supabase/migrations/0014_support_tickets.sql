-- Support tickets opened with /support. One row per ticket; admins answer with /reply.
create table support_tickets (
  id          bigserial primary key,
  user_id     bigint not null references users(id),
  message     text not null check (char_length(message) between 3 and 1000),
  status      text not null default 'open' check (status in ('open','answered','closed')),
  reply       text check (reply is null or char_length(reply) <= 2000),
  created_at  timestamptz not null default now(),
  answered_at timestamptz
);
create index support_tickets_user_idx on support_tickets (user_id, status);
create index support_tickets_status_idx on support_tickets (status, created_at);
alter table support_tickets enable row level security;
