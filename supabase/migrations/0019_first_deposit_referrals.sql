-- One reward per referred customer, capped at 500 cents.
create or replace function credit_topup(p_payment uuid, p_provider_payment_id text, p_actually_paid numeric)
returns boolean language plpgsql set search_path = public, pg_temp as $$
declare pay payments; s marketing_settings; u users; v_tier integer; v_pct integer; v_bonus bigint := 0; v_ref bigint;
begin
  select * into pay from payments where id = p_payment for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND'; end if;
  if pay.credited_at is not null then return false; end if;

  update payments set status = 'finished', credited_at = now(),
         provider_payment_id = coalesce(p_provider_payment_id, provider_payment_id),
         actually_paid = p_actually_paid, updated_at = now()
   where id = p_payment;
  perform post_transfer(pay.user_id, pay.price_cents, 'external:crypto', 'topup', pay.id);

  select * into s from marketing_settings;
  select * into u from users where id = pay.user_id for update;

  select coalesce(max((t->>'percent')::int), 0) into v_tier
    from jsonb_array_elements(s.topup_bonus) t where (t->>'min_cents')::int <= pay.price_cents;
  v_pct := greatest(v_tier, u.next_topup_bonus_percent);
  if v_pct > 0 then
    v_bonus := pay.price_cents::bigint * v_pct / 100;
    if v_bonus > 0 then perform post_transfer(pay.user_id, v_bonus, 'marketing:bonus', 'bonus', pay.id); end if;
  end if;
  if u.next_topup_bonus_percent > 0 then update users set next_topup_bonus_percent = 0 where id = u.id; end if;

  if u.referred_by is not null and s.referral_percent > 0
     and u.created_at > now() - make_interval(days => s.referral_days)
     and not exists (
       select 1 from payments prior
        where prior.user_id = pay.user_id and prior.id <> pay.id
          and prior.purpose = 'topup' and prior.credited_at is not null
     ) then
    v_ref := least(500, pay.price_cents::bigint * s.referral_percent / 100);
    if v_ref > 0 then
      perform post_transfer(u.referred_by, v_ref, 'marketing:referral', 'referral', pay.id);
      perform enqueue_job('referral_reward', jsonb_build_object('user_id', u.referred_by, 'cents', v_ref), 'refreward:' || pay.id);
    end if;
  end if;

  insert into events(user_id, kind) values (pay.user_id, 'topup_paid');
  perform enqueue_job('notify_topup', jsonb_build_object('payment_id', pay.id, 'bonus_cents', v_bonus), 'topup:' || pay.id);
  return true;
end $$;
