-- Supabase security advisor fixes. None of these change behaviour for the bot,
-- which connects straight to Postgres as the table owner.
--
-- 1. product_stock ran with its creator's privileges. As a security_invoker view
--    it respects the caller's permissions, which is the safe default.
alter view product_stock set (security_invoker = true);

-- 2. rls_auto_enable is a SECURITY DEFINER helper that was callable through the
--    public REST API by anon and authenticated roles. Nothing in the app uses it.
-- Guarded: rls_auto_enable is a Supabase platform helper, absent in the local test DB.
do $$
begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'public' and p.proname = 'rls_auto_enable') then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end $$;

-- 3. Pin search_path on every public function so a malicious schema object
--    cannot shadow a function name that a SECURITY DEFINER body resolves.
do $$
declare f record;
begin
  for f in
    select p.proname, pg_get_function_identity_arguments(p.oid) as args
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prokind = 'f' and p.proconfig is null
  loop
    execute format('alter function public.%I(%s) set search_path = public, pg_temp', f.proname, f.args);
  end loop;
end $$;
