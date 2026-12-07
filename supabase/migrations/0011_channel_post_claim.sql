-- A post is claimed ('sending') before Telegram is called. If the Worker dies between the
-- Telegram call and the status update, the post stays 'sending' and is never re-sent
-- automatically: a possible duplicate in a public channel is worse than a visible stuck row.
alter table channel_posts drop constraint channel_posts_status_check;
alter table channel_posts add constraint channel_posts_status_check
  check (status in ('scheduled','sending','sent','cancelled','failed'));
