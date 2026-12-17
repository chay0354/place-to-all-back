-- Operator-only affiliate management. Does not modify ledger balances or transactions.
create table if not exists public.admin_agent_changes (
 id bigint generated always as identity primary key, actor_id uuid not null, target_id uuid not null,
 before_role text, before_parent uuid, after_role text not null, after_parent uuid,
 created_at timestamptz not null default now()
);
alter table public.admin_agent_changes enable row level security;
revoke all on public.admin_agent_changes from public, anon, authenticated;
grant select, insert on public.admin_agent_changes to service_role;
grant usage, select on sequence public.admin_agent_changes_id_seq to service_role;

create or replace function public.protect_affiliate_profile_fields() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
 if current_user in ('authenticated','anon') then
  if tg_op = 'DELETE' then raise exception 'Profile removal is not permitted' using errcode='42501';
  elsif tg_op = 'INSERT' then
   if new.role is distinct from 'regular' or new.referred_by_id is not null or new.affiliate_take_rate is not null then
    raise exception 'Affiliate fields are managed by the server' using errcode='42501';
   end if;
  elsif new.role is distinct from old.role or new.referred_by_id is distinct from old.referred_by_id
  or new.affiliate_take_rate is distinct from old.affiliate_take_rate or new.id is distinct from old.id then
   raise exception 'Affiliate fields are managed by the server' using errcode='42501';
  end if;
 end if;
 if tg_op = 'DELETE' then return old; end if;
 return new;
end;
$$;
create or replace trigger protect_affiliate_profile_fields before insert or update or delete on public.profiles
for each row execute function public.protect_affiliate_profile_fields();

create or replace function public.admin_set_affiliate_profile(
 p_target uuid,p_role text,p_parent uuid,p_actor uuid,p_expected_role text,p_expected_parent uuid,p_display_name text default null
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
 old_profile public.profiles%rowtype;
 parent_role text;
 role_rank integer;
 parent_rank integer;
 old_role text;
begin
 if p_target is null or p_actor is null or p_target=p_actor then
  raise exception 'The operator account cannot be modified here' using errcode='22023';
 end if;
 role_rank := case p_role when 'regular' then 0 when 'agent' then 1 when 'super_agent' then 2 when 'super_super_agent' then 3 else -1 end;
 if role_rank<0 then raise exception 'Invalid role' using errcode='22023'; end if;
 lock table public.profiles in share row exclusive mode;
 select * into old_profile from public.profiles where id=p_target;
 old_role := coalesce(old_profile.role,'regular');
 if old_role='admin' then raise exception 'Admin accounts cannot be changed' using errcode='22023'; end if;
 if old_role is distinct from p_expected_role or old_profile.referred_by_id is distinct from p_expected_parent then
  raise exception 'This account changed. Refresh and try again.' using errcode='40001';
 end if;
 if p_parent is not null then
  if p_parent=p_target then raise exception 'An account cannot manage itself' using errcode='22023'; end if;
  select role into parent_role from public.profiles where id=p_parent;
  parent_rank := case parent_role when 'agent' then 1 when 'super_agent' then 2 when 'super_super_agent' then 3 else -1 end;
  if parent_rank<=role_rank then raise exception 'Choose an existing manager of a higher tier' using errcode='22023'; end if;
  if exists (with recursive ancestors(id,parent) as (
    select id,referred_by_id from public.profiles where id=p_parent
    union select p.id,p.referred_by_id from public.profiles p join ancestors a on p.id=a.parent
  ) select 1 from ancestors where id=p_target) then raise exception 'This assignment would create a referral cycle' using errcode='22023'; end if;
 end if;
 if p_role is distinct from old_role and exists (
  select 1 from public.profiles c where c.referred_by_id=p_target and
  (case c.role when 'regular' then 0 when 'agent' then 1 when 'super_agent' then 2 when 'super_super_agent' then 3 else 99 end)>=role_rank
 ) then raise exception 'Reassign incompatible direct members before changing this role' using errcode='22023'; end if;
 if old_role='agent' and role_rank>1 and exists(select 1 from public.profiles where referred_by_id=p_target) then
  raise exception 'An agent with invited users cannot be promoted. Reassign their direct members first.' using errcode='22023';
 end if;
 insert into public.profiles(id,role,referred_by_id,display_name,updated_at)
 values(p_target,p_role,p_parent,p_display_name,now())
 on conflict(id) do update set role=excluded.role,referred_by_id=excluded.referred_by_id,
 display_name=coalesce(excluded.display_name,profiles.display_name),updated_at=now();
 insert into public.admin_agent_changes(actor_id,target_id,before_role,before_parent,after_role,after_parent)
 values(p_actor,p_target,old_profile.role,old_profile.referred_by_id,p_role,p_parent);
 return jsonb_build_object('id',p_target,'role',p_role,'referred_by_id',p_parent);
end;
$$;
revoke all on function public.admin_set_affiliate_profile(uuid,text,uuid,uuid,text,uuid,text) from public,anon,authenticated;
grant execute on function public.admin_set_affiliate_profile(uuid,text,uuid,uuid,text,uuid,text) to service_role;
