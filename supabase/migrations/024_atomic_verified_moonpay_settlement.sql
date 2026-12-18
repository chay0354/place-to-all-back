-- Verified MoonPay deliveries are settled exactly once in one transaction.
create or replace function public.settle_verified_moonpay(
 p_transaction_id text, p_user_id uuid, p_currency text, p_net numeric,
 p_fee numeric, p_fee_user uuid, p_link_id uuid default null
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
 v_wallet uuid;
 v_fee_wallet uuid;
 v_meta jsonb;
begin
 if p_transaction_id is null or length(p_transaction_id) not between 1 and 200
 or p_user_id is null or p_currency is null or p_currency !~ '^[A-Z0-9_]{1,20}$'
 or p_net is null or p_net <= 0 or p_net = 'NaN'::numeric
 or p_fee is null or p_fee < 0 or p_fee = 'NaN'::numeric
 or (p_fee > 0 and p_fee_user is null) then
  raise exception 'Invalid settlement data' using errcode='22023';
 end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('moonpay:'||p_transaction_id,0));
 if exists (select 1 from public.transactions where type='buy' and metadata->>'moonpay_transaction_id'=p_transaction_id) then
  return jsonb_build_object('duplicate',true);
 end if;
 v_meta:=jsonb_build_object('moonpay_transaction_id',p_transaction_id,'source','moonpay','currency',p_currency);
 if p_link_id is not null then
  if not exists(select 1 from public.payment_links where id=p_link_id and agent_user_id=p_user_id) then
   raise exception 'Payment link recipient does not match settlement' using errcode='22023';
  end if;
  v_meta:=v_meta||jsonb_build_object('payment_link_id',p_link_id,'guest_payment_link',true);
 end if;
 insert into public.wallets(user_id,currency,balance) values(p_user_id,p_currency,p_net)
 on conflict(user_id,currency) do update set balance=wallets.balance+excluded.balance,updated_at=now()
 returning id into v_wallet;
 insert into public.transactions(from_wallet_id,to_wallet_id,amount,type,metadata)
 values(null,v_wallet,p_net,'buy',v_meta);
 if p_fee>0 then
  insert into public.wallets(user_id,currency,balance) values(p_fee_user,p_currency,p_fee)
  on conflict(user_id,currency) do update set balance=wallets.balance+excluded.balance,updated_at=now()
  returning id into v_fee_wallet;
  insert into public.transactions(from_wallet_id,to_wallet_id,amount,type,metadata)
  values(null,v_fee_wallet,p_fee,'fee',v_meta);
 end if;
 if p_link_id is not null then update public.payment_links set active=false where id=p_link_id; end if;
 return jsonb_build_object('credited',true);
end;
$$;
revoke all on function public.settle_verified_moonpay(text,uuid,text,numeric,numeric,uuid,uuid) from public,anon,authenticated;
grant execute on function public.settle_verified_moonpay(text,uuid,text,numeric,numeric,uuid,uuid) to service_role;
