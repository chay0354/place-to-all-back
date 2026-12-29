-- Staged rollout: no login changes until an operator enables the flag or a pilot user.
begin;
create schema pta_email_mfa;
revoke all on schema pta_email_mfa from public, anon, authenticated;
create table pta_email_mfa.email_mfa_config (
  singleton boolean primary key default true check (singleton),
  required boolean not null default false
);
insert into pta_email_mfa.email_mfa_config(singleton) values(true);
create table pta_email_mfa.email_mfa_pilots (
  user_id uuid primary key references auth.users(id) on delete cascade
);
create table pta_email_mfa.email_mfa_verified_sessions (
  session_id uuid primary key references auth.sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  verified_at timestamptz not null default now()
);
create index email_mfa_sessions_user_idx on pta_email_mfa.email_mfa_verified_sessions(user_id);
create table pta_email_mfa.email_mfa_trusted_browsers (
  token_hash text primary key check (token_hash ~ '^[a-f0-9]{64}$'),
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null
);
create index email_mfa_browsers_user_idx on pta_email_mfa.email_mfa_trusted_browsers(user_id);
create table pta_email_mfa.email_mfa_challenges (
  user_id uuid primary key references auth.users(id) on delete cascade,
  session_id uuid not null,
  challenge_id uuid not null,
  sent_at timestamptz not null,
  window_start timestamptz not null,
  sends integer not null,
  attempts integer not null default 0,
  expires_at timestamptz not null,
  completed boolean not null default false
);
alter table pta_email_mfa.email_mfa_config enable row level security;
alter table pta_email_mfa.email_mfa_pilots enable row level security;
alter table pta_email_mfa.email_mfa_verified_sessions enable row level security;
alter table pta_email_mfa.email_mfa_trusted_browsers enable row level security;
alter table pta_email_mfa.email_mfa_challenges enable row level security;

create function pta_email_mfa.email_mfa_status_for(p_user uuid,p_session uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'required', coalesce((select required from pta_email_mfa.email_mfa_config where singleton),true)
      or exists(select 1 from pta_email_mfa.email_mfa_pilots where user_id=p_user),
    'verified', exists (
      select 1 from pta_email_mfa.email_mfa_verified_sessions v join auth.sessions s on s.id=v.session_id
      where v.session_id=p_session and v.user_id=p_user and s.user_id=p_user
    )
  );
$$;

create function public.email_mfa_status()
returns jsonb language sql stable security definer set search_path='' as $$
  select pta_email_mfa.email_mfa_status_for(auth.uid(),nullif(auth.jwt()->>'session_id','')::uuid);
$$;
revoke all on function public.email_mfa_status() from public,anon,authenticated;
grant execute on function public.email_mfa_status() to authenticated;

create function public.email_mfa_server_status(p_user uuid,p_session uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select pta_email_mfa.email_mfa_status_for(p_user,p_session);
$$;
revoke all on function public.email_mfa_server_status(uuid,uuid) from public,anon,authenticated;
grant execute on function public.email_mfa_server_status(uuid,uuid) to service_role;

-- Restrictive policies are ANDed with existing RLS ownership checks.
create function public.email_mfa_data_allowed()
returns boolean language sql stable security definer set search_path='' as $$
  select not (v->>'required')::boolean or (v->>'verified')::boolean
  from (select pta_email_mfa.email_mfa_status_for(auth.uid(),nullif(auth.jwt()->>'session_id','')::uuid) v) s;
$$;
revoke all on function public.email_mfa_data_allowed() from public,anon,authenticated;
grant execute on function public.email_mfa_data_allowed() to authenticated;
do $$
declare t text;
begin
  foreach t in array array['profiles','wallets','transactions','coinbase_wallets','processed_rapyd_payments','rapyd_checkouts','admin_agent_changes','affiliation_team_settings','card_events','payment_links','user_cards'] loop
    execute format('create policy email_mfa_required on public.%I as restrictive for all to authenticated using ((select public.email_mfa_data_allowed())) with check ((select public.email_mfa_data_allowed()))',t);
  end loop;
end $$;
create policy email_mfa_required on storage.objects as restrictive for all to authenticated
  using ((select public.email_mfa_data_allowed())) with check ((select public.email_mfa_data_allowed()));

-- Password/email changes revoke remembered browsers and email-verified sessions.
create function pta_email_mfa.email_mfa_revoke_on_account_change()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if old.email is distinct from new.email or old.encrypted_password is distinct from new.encrypted_password then
    delete from pta_email_mfa.email_mfa_trusted_browsers where user_id=new.id;
    delete from pta_email_mfa.email_mfa_verified_sessions where user_id=new.id;
    delete from pta_email_mfa.email_mfa_challenges where user_id=new.id;
  end if;
  return new;
end;
$$;
create trigger email_mfa_revoke_on_account_change after update of email,encrypted_password on auth.users
for each row execute function pta_email_mfa.email_mfa_revoke_on_account_change();

-- Serialized per user, across requests/instances. A token is never stored in plaintext.
create function public.email_mfa_begin(p_user uuid,p_session uuid,p_challenge uuid,p_trusted_hash text)
returns text language plpgsql security definer set search_path='' as $$
declare c pta_email_mfa.email_mfa_challenges%rowtype; ts timestamptz:=clock_timestamp();
begin
  if not exists(select 1 from auth.sessions where id=p_session and user_id=p_user) then return 'invalid_session'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user::text,311));
  -- A verified device is still usable only after the password step.
  if p_trusted_hash is not null and exists(select 1 from pta_email_mfa.email_mfa_trusted_browsers where token_hash=p_trusted_hash and user_id=p_user and expires_at>ts) then
    insert into pta_email_mfa.email_mfa_verified_sessions(session_id,user_id) values(p_session,p_user) on conflict do nothing;
    return 'verified';
  end if;
  if exists(select 1 from pta_email_mfa.email_mfa_verified_sessions where session_id=p_session and user_id=p_user) then return 'verified'; end if;
  select * into c from pta_email_mfa.email_mfa_challenges where user_id=p_user for update;
  if found then
    if c.sent_at>ts-interval '60 seconds' then
      if c.session_id=p_session and not c.completed and c.expires_at>ts and c.attempts<5 then return 'already_sent'; end if;
      return 'rate_limited';
    end if;
    if c.window_start>ts-interval '1 hour' and c.sends>=5 then return 'rate_limited'; end if;
  end if;
  insert into pta_email_mfa.email_mfa_challenges(user_id,session_id,challenge_id,sent_at,window_start,sends,attempts,expires_at,completed)
    values(p_user,p_session,p_challenge,ts,
      case when c.window_start>ts-interval '1 hour' then c.window_start else ts end,
      case when c.window_start>ts-interval '1 hour' then c.sends+1 else 1 end,0,ts+interval '10 minutes',false)
    on conflict(user_id) do update set session_id=excluded.session_id,challenge_id=excluded.challenge_id,sent_at=excluded.sent_at,
      window_start=excluded.window_start,sends=excluded.sends,attempts=0,expires_at=excluded.expires_at,completed=false;
  return 'send';
end;
$$;
create function public.email_mfa_send_failed(p_user uuid,p_session uuid,p_challenge uuid)
returns void language sql security definer set search_path='' as $$
  update pta_email_mfa.email_mfa_challenges set completed=true
    where user_id=p_user and session_id=p_session and challenge_id=p_challenge;
$$;
create function public.email_mfa_attempt(p_user uuid,p_session uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare cid uuid;
begin
  update pta_email_mfa.email_mfa_challenges set attempts=attempts+1
    where user_id=p_user and session_id=p_session and not completed and expires_at>clock_timestamp() and attempts<5
    returning challenge_id into cid;
  return cid;
end;
$$;
create function public.email_mfa_finish(p_user uuid,p_session uuid,p_challenge uuid,p_trusted_hash text)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user::text,311));
  if not exists(select 1 from auth.sessions where id=p_session and user_id=p_user) then return false; end if;
  update pta_email_mfa.email_mfa_challenges set completed=true
    where user_id=p_user and session_id=p_session and challenge_id=p_challenge and not completed and expires_at>clock_timestamp() and attempts between 1 and 5;
  if not found then return false; end if;
  insert into pta_email_mfa.email_mfa_verified_sessions(session_id,user_id) values(p_session,p_user) on conflict do nothing;
  if p_trusted_hash is not null then
    delete from pta_email_mfa.email_mfa_trusted_browsers where user_id=p_user and expires_at<=clock_timestamp();
    insert into pta_email_mfa.email_mfa_trusted_browsers(token_hash,user_id,expires_at) values(p_trusted_hash,p_user,clock_timestamp()+interval '30 days');
  end if;
  return true;
end;
$$;
revoke all on function public.email_mfa_begin(uuid,uuid,uuid,text),public.email_mfa_send_failed(uuid,uuid,uuid),public.email_mfa_attempt(uuid,uuid),public.email_mfa_finish(uuid,uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.email_mfa_begin(uuid,uuid,uuid,text),public.email_mfa_send_failed(uuid,uuid,uuid),public.email_mfa_attempt(uuid,uuid),public.email_mfa_finish(uuid,uuid,uuid,text) to service_role;
revoke all on all functions in schema pta_email_mfa from public,anon,authenticated;
commit;
