-- Same hardening as 0006 for the community functions: pinned search_path, and no direct API
-- access. They run as invoker and RLS already blocks anon, but a prize payout function should
-- not be callable from the public API at all.
alter function public.create_giveaway(text, integer, integer, timestamptz, integer) set search_path = public, pg_temp;
alter function public.draw_giveaway(bigint) set search_path = public, pg_temp;
alter function public.draw_due_giveaways() set search_path = public, pg_temp;

-- Guarded: the anon/authenticated roles are Supabase platform roles, absent in the local test DB.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function public.create_giveaway(text, integer, integer, timestamptz, integer) from public, anon, authenticated;
    revoke execute on function public.draw_giveaway(bigint) from public, anon, authenticated;
    revoke execute on function public.draw_due_giveaways() from public, anon, authenticated;
  end if;
end $$;
