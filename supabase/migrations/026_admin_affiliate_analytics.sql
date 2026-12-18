-- Read-only operator analytics. Every movement is counted once within the
-- current referral scope. Amounts remain separated by currency.
CREATE OR REPLACE FUNCTION public.admin_affiliate_analytics(
  p_actor uuid, p_agent uuid, p_from timestamptz, p_to timestamptz
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO ''
AS $function$
DECLARE result jsonb;
BEGIN
  IF p_actor IS NULL OR p_to IS NULL OR (p_from IS NOT NULL AND p_from >= p_to) THEN
    RAISE EXCEPTION 'Invalid analytics range' USING errcode='22023';
  END IF;
  IF p_agent IS NOT NULL AND (p_agent=p_actor OR NOT EXISTS(
    SELECT 1 FROM public.profiles WHERE id=p_agent AND role IN ('agent','super_agent','super_super_agent')
  )) THEN
    RAISE EXCEPTION 'Select an existing agent' USING errcode='22023';
  END IF;
  WITH RECURSIVE scope(id,role) AS (
    SELECT p.id,p.role FROM public.profiles p
    WHERE p.id<>p_actor AND p.role IN ('agent','super_agent','super_super_agent')
      AND (p_agent IS NULL OR p.id=p_agent)
    UNION
    SELECT p.id,p.role FROM public.profiles p JOIN scope s ON p.referred_by_id=s.id
    WHERE p.id<>p_actor
  ), agents AS (
    SELECT id FROM scope WHERE role IN ('agent','super_agent','super_super_agent')
  ), ledger AS MATERIALIZED (
    SELECT t.id,t.created_at,t.type,t.amount,fw.user_id AS from_user,tw.user_id AS to_user,
      coalesce(nullif(upper(tw.currency),''),nullif(upper(fw.currency),''),nullif(upper(t.metadata->>'currency'),''),'UNKNOWN') AS currency,
      (coalesce(t.metadata ? 'seed',false) OR coalesce(t.metadata->>'instant_test'='true',false)
        OR coalesce(t.metadata->>'source' IN ('instant_test','demo','simulated','seed'),false)) AS known_test,
      (t.type='affiliate' AND (p_agent IS NULL OR tw.user_id=p_agent)) AS selected_commission
    FROM public.transactions t
    LEFT JOIN public.wallets fw ON fw.id=t.from_wallet_id
    LEFT JOIN public.wallets tw ON tw.id=t.to_wallet_id
    WHERE (p_from IS NULL OR t.created_at>=p_from) AND t.created_at<p_to
      AND (
        (t.type IN ('buy','sell','transfer') AND (
          fw.user_id IN (SELECT id FROM scope) OR tw.user_id IN (SELECT id FROM scope)
          OR t.metadata->>'user_id' IN (SELECT id::text FROM scope)
          OR t.metadata->>'payer_user_id' IN (SELECT id::text FROM scope)
        ))
        OR (t.type='affiliate' AND tw.user_id IN (SELECT id FROM agents))
      )
  ), currencies AS (
    SELECT currency,
      count(*) FILTER (WHERE type IN ('buy','sell','transfer')) AS traffic_count,
      coalesce(sum(amount) FILTER (WHERE type IN ('buy','sell','transfer')),0)::text AS traffic_volume,
      coalesce(sum(amount) FILTER (WHERE type='buy'),0)::text AS buy_volume,
      coalesce(sum(amount) FILTER (WHERE type='sell'),0)::text AS sell_volume,
      coalesce(sum(amount) FILTER (WHERE type='transfer'),0)::text AS transfer_volume,
      coalesce(sum(amount) FILTER (WHERE selected_commission),0)::text AS commission,
      coalesce(sum(amount) FILTER (WHERE type='affiliate'),0)::text AS team_commission,
      count(*) FILTER (WHERE selected_commission) AS commission_count
    FROM ledger GROUP BY currency
  ), days AS (
    SELECT (created_at AT TIME ZONE 'UTC')::date AS day,
      count(*) FILTER (WHERE type IN ('buy','sell','transfer')) AS traffic_count,
      count(*) FILTER (WHERE selected_commission) AS commission_count
    FROM ledger GROUP BY 1 ORDER BY 1 DESC LIMIT 30
  ), events AS (
    SELECT id,created_at,type,amount::text AS amount,currency,from_user,to_user,known_test,selected_commission
    FROM ledger ORDER BY created_at DESC,id DESC LIMIT 50
  )
  SELECT jsonb_build_object(
    'agentId',p_agent,'from',p_from,'to',p_to,
    'summary',jsonb_build_object(
      'agentCount',(SELECT count(*) FROM agents),
      'customerCount',(SELECT count(*) FROM scope WHERE role='regular'),
      'trafficCount',(SELECT count(*) FROM ledger WHERE type IN ('buy','sell','transfer')),
      'buyCount',(SELECT count(*) FROM ledger WHERE type='buy'),
      'sellCount',(SELECT count(*) FROM ledger WHERE type='sell'),
      'transferCount',(SELECT count(*) FROM ledger WHERE type='transfer'),
      'commissionCount',(SELECT count(*) FROM ledger WHERE selected_commission),
      'teamCommissionCount',(SELECT count(*) FROM ledger WHERE type='affiliate'),
      'knownTestCount',(SELECT count(*) FROM ledger WHERE known_test)
    ),
    'currencies',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.currency) FROM currencies c),'[]'::jsonb),
    'daily',coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.day) FROM days d),'[]'::jsonb),
    'recent',coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.created_at DESC,e.id DESC) FROM events e),'[]'::jsonb)
  ) INTO result;
  RETURN result;
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_affiliate_analytics(uuid,uuid,timestamptz,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.admin_affiliate_analytics(uuid,uuid,timestamptz,timestamptz) TO service_role;
