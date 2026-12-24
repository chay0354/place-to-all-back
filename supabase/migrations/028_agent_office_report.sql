-- Restricted to the verified API service. No changes to balances or payouts.
-- Network traffic is isolated from commission credits; only the actor's own
-- affiliate receipts are returned, even when filtering a subordinate branch.
CREATE OR REPLACE FUNCTION public.agent_office_report(
  p_actor uuid, p_from timestamptz, p_to timestamptz, p_member uuid, p_offset integer
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO '' AS $$
DECLARE
  actor_role text;
  result jsonb;
BEGIN
  SELECT role INTO actor_role FROM public.profiles WHERE id = p_actor;
  IF actor_role IS NULL OR actor_role NOT IN ('agent','super_agent','super_super_agent') THEN
    RAISE EXCEPTION 'Agent access required' USING errcode = '42501';
  END IF;
  IF p_to IS NULL OR (p_from IS NOT NULL AND p_from >= p_to) OR p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'Invalid report parameters' USING errcode = '22023';
  END IF;

  WITH RECURSIVE network AS (
    SELECT p.id,p.role,p.display_name,p.username,p.created_at,p.referred_by_id,
      CASE p.role WHEN 'super_super_agent' THEN 3 WHEN 'super_agent' THEN 2 WHEN 'agent' THEN 1 WHEN 'regular' THEN 0 ELSE -1 END AS rank,
      ARRAY[p.id]::uuid[] AS ancestry
    FROM public.profiles p WHERE p.id=p_actor
    UNION ALL
    SELECT p.id,p.role,p.display_name,p.username,p.created_at,p.referred_by_id,
      CASE p.role WHEN 'super_agent' THEN 2 WHEN 'agent' THEN 1 ELSE 0 END,
      n.ancestry || p.id
    FROM public.profiles p JOIN network n ON p.referred_by_id=n.id
    WHERE p.role IN ('regular','agent','super_agent')
      AND (CASE p.role WHEN 'super_agent' THEN 2 WHEN 'agent' THEN 1 ELSE 0 END)<n.rank
      AND NOT p.id=ANY(n.ancestry)
  ), members AS MATERIALIZED (
    SELECT id,role,display_name,username,created_at,referred_by_id,ancestry FROM network WHERE id<>p_actor
  ), selected AS MATERIALIZED (
    SELECT id FROM members WHERE p_member IS NULL OR p_member=ANY(ancestry)
  ), member_wallets AS MATERIALIZED (
    SELECT w.id,w.user_id FROM public.wallets w JOIN selected s ON s.id=w.user_id
  ), traffic AS MATERIALIZED (
    SELECT t.id,t.type,t.created_at,t.amount::text AS amount,
      coalesce(nullif(upper(tw.currency),''),nullif(upper(fw.currency),''),nullif(upper(t.metadata->>'currency'),''),'UNKNOWN') AS currency,
      CASE WHEN f.id IS NOT NULL THEN fw.user_id END AS from_member,
      CASE WHEN g.id IS NOT NULL THEN tw.user_id END AS to_member,
      (coalesce(t.metadata ? 'seed',false) OR coalesce(t.metadata->>'instant_test'='true',false)
        OR coalesce(t.metadata->>'source' IN ('instant_test','demo','simulated','seed'),false)) AS known_test
    FROM public.transactions t
    LEFT JOIN member_wallets f ON f.id=t.from_wallet_id
    LEFT JOIN member_wallets g ON g.id=t.to_wallet_id
    LEFT JOIN public.wallets fw ON fw.id=t.from_wallet_id
    LEFT JOIN public.wallets tw ON tw.id=t.to_wallet_id
    WHERE t.type IN ('buy','sell','transfer')
      AND (f.id IS NOT NULL OR g.id IS NOT NULL)
      AND (p_from IS NULL OR t.created_at>=p_from) AND t.created_at<p_to
  ), own_commissions AS MATERIALIZED (
    SELECT t.id,t.created_at,t.amount::text AS amount,upper(w.currency) AS currency,
      (coalesce(t.metadata ? 'seed',false) OR coalesce(t.metadata->>'instant_test'='true',false)
        OR coalesce(t.metadata->>'source' IN ('instant_test','demo','simulated','seed'),false)) AS known_test
    FROM public.transactions t JOIN public.wallets w ON w.id=t.to_wallet_id
    WHERE w.user_id=p_actor AND t.type='affiliate'
      AND (p_from IS NULL OR t.created_at>=p_from) AND t.created_at<p_to
  ), traffic_currency AS (
    SELECT currency,count(*) AS count,coalesce(sum(amount::numeric) FILTER(WHERE type='buy'),0)::text AS buy,
      coalesce(sum(amount::numeric) FILTER(WHERE type='sell'),0)::text AS sell,
      coalesce(sum(amount::numeric) FILTER(WHERE type='transfer'),0)::text AS transfer
    FROM traffic GROUP BY currency
  ), commission_currency AS (
    SELECT currency,count(*) AS count,coalesce(sum(amount::numeric),0)::text AS amount FROM own_commissions GROUP BY currency
  ), trend AS (
    SELECT (created_at AT TIME ZONE 'UTC')::date AS day,count(*) AS count FROM traffic GROUP BY 1 ORDER BY 1 DESC LIMIT 30
  ), per_member AS (
    SELECT member_id,count(*) AS count FROM (
      SELECT id,from_member AS member_id FROM traffic WHERE from_member IS NOT NULL
      UNION SELECT id,to_member AS member_id FROM traffic WHERE to_member IS NOT NULL
    ) u GROUP BY member_id
  ), member_rows AS (
    SELECT m.id,m.role,m.display_name,m.username,m.created_at,m.referred_by_id,
      coalesce(pm.count,0) AS traffic_count,
      (SELECT count(*) FROM members child WHERE m.id=ANY(child.ancestry) AND child.id<>m.id) AS descendants
    FROM members m LEFT JOIN per_member pm ON pm.member_id=m.id
  ), traffic_page AS (
    SELECT * FROM traffic ORDER BY created_at DESC,id DESC OFFSET p_offset LIMIT 50
  ), commission_page AS (
    SELECT * FROM own_commissions ORDER BY created_at DESC,id DESC OFFSET p_offset LIMIT 50
  ), own_wallets AS (
    SELECT upper(currency) AS currency,coalesce(sum(balance),0)::text AS balance FROM public.wallets WHERE user_id=p_actor GROUP BY 1
  )
  SELECT jsonb_build_object(
    'valid_member',p_member IS NULL OR EXISTS(SELECT 1 FROM members WHERE id=p_member),
    'role',actor_role,
    'network_count',(SELECT count(*) FROM members),
    'direct_count',(SELECT count(*) FROM members WHERE referred_by_id=p_actor),
    'customer_count',(SELECT count(*) FROM members WHERE role='regular'),
    'agent_count',(SELECT count(*) FROM members WHERE role IN ('agent','super_agent')),
    'traffic_count',(SELECT count(*) FROM traffic),
    'test_count',(SELECT count(*) FROM traffic WHERE known_test),
    'commission_count',(SELECT count(*) FROM own_commissions),
    'commission_test_count',(SELECT count(*) FROM own_commissions WHERE known_test),
    'members',coalesce((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.created_at DESC,m.id) FROM member_rows m),'[]'::jsonb),
    'traffic_currencies',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.currency) FROM traffic_currency c),'[]'::jsonb),
    'commissions',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.currency) FROM commission_currency c),'[]'::jsonb),
    'trend',coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.day) FROM trend d),'[]'::jsonb),
    'traffic',coalesce((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.created_at DESC,t.id DESC) FROM traffic_page t),'[]'::jsonb),
    'commission_entries',coalesce((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.created_at DESC,t.id DESC) FROM commission_page t),'[]'::jsonb),
    'wallets',coalesce((SELECT jsonb_agg(to_jsonb(w) ORDER BY w.currency) FROM own_wallets w),'[]'::jsonb)
  ) INTO result;
  IF NOT (result->>'valid_member')::boolean THEN
    RAISE EXCEPTION 'Member not in your network' USING errcode='42501';
  END IF;
  RETURN result - 'valid_member';
END;
$$;
REVOKE ALL ON FUNCTION public.agent_office_report(uuid,timestamptz,timestamptz,uuid,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.agent_office_report(uuid,timestamptz,timestamptz,uuid,integer) TO service_role;
