-- Operator-only read models. No writes to payment, card, or ledger balances.
CREATE OR REPLACE FUNCTION public.admin_platform_overview(p_from timestamptz,p_to timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO '' AS $$
WITH ledger AS MATERIALIZED (
 SELECT t.id,t.type,t.amount,t.created_at,fw.user_id AS from_user,tw.user_id AS to_user,
  coalesce(nullif(upper(tw.currency),''),nullif(upper(fw.currency),''),nullif(upper(t.metadata->>'currency'),''),'UNKNOWN') AS currency,
  (coalesce(t.metadata ? 'seed',false) OR coalesce(t.metadata->>'instant_test'='true',false)
    OR coalesce(t.metadata->>'source' IN ('instant_test','demo','simulated','seed'),false)) AS known_test
 FROM public.transactions t
 LEFT JOIN public.wallets fw ON fw.id=t.from_wallet_id
 LEFT JOIN public.wallets tw ON tw.id=t.to_wallet_id
 WHERE (p_from IS NULL OR t.created_at>=p_from) AND t.created_at<p_to
), by_type AS (
 SELECT type,currency,count(*) AS count,coalesce(sum(amount),0)::text AS amount FROM ledger GROUP BY type,currency
), wallet_totals AS (
 SELECT upper(currency) AS currency,count(*) AS count,count(*) FILTER (WHERE balance<>0) AS funded_count,
 coalesce(sum(balance),0)::text AS balance FROM public.wallets GROUP BY upper(currency)
), days AS (
 SELECT (created_at AT TIME ZONE 'UTC')::date AS day,
 count(*) FILTER(WHERE type IN ('buy','sell','transfer')) AS traffic,
 count(*) FILTER(WHERE type IN ('affiliate','fee')) AS fees,
 count(*) AS entries FROM ledger GROUP BY 1 ORDER BY 1 DESC LIMIT 30
), card_status AS (
 SELECT coalesce(status,'unknown') AS status,count(*) AS count FROM public.user_cards GROUP BY 1
), checkout_status AS (
 SELECT coalesce(status,'unknown') AS status,upper(fiat_currency) AS currency,count(*) AS count,coalesce(sum(fiat_amount),0)::text AS amount
 FROM public.rapyd_checkouts WHERE (p_from IS NULL OR created_at>=p_from) AND created_at<p_to GROUP BY 1,2
), link_totals AS (
 SELECT upper(currency) AS currency,count(*) AS count,count(*) FILTER(WHERE active) AS active,
 count(*) FILTER(WHERE amount IS NULL) AS variable_amount FROM public.payment_links GROUP BY 1
), events AS (
 SELECT event_type,count(*) AS count,coalesce(sum(amount_usdt),0)::text AS amount_usdt
 FROM public.card_events WHERE (p_from IS NULL OR created_at>=p_from) AND created_at<p_to GROUP BY 1
)
SELECT jsonb_build_object(
 'from',p_from,'to',p_to,
 'transactions',(SELECT count(*) FROM ledger),
 'traffic',(SELECT count(*) FROM ledger WHERE type IN ('buy','sell','transfer')),
 'active_accounts',(SELECT count(DISTINCT id) FROM (SELECT from_user AS id FROM ledger WHERE type IN ('buy','sell','transfer') UNION SELECT to_user FROM ledger WHERE type IN ('buy','sell','transfer')) ids WHERE id IS NOT NULL),
 'test_entries',(SELECT count(*) FROM ledger WHERE known_test),
 'by_type',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY currency,type) FROM by_type c),'[]'::jsonb),
 'wallets',coalesce((SELECT jsonb_agg(to_jsonb(w) ORDER BY currency) FROM wallet_totals w),'[]'::jsonb),
 'days',coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY day) FROM days d),'[]'::jsonb),
 'card_status',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY status) FROM card_status c),'[]'::jsonb),
 'card_events',coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY event_type) FROM events e),'[]'::jsonb),
 'card_balance_usdt',(SELECT coalesce(sum(available_balance_usdt),0)::text FROM public.user_cards),
 'card_funded_usdt',(SELECT coalesce(sum(lifetime_funded_usdt),0)::text FROM public.user_cards),
 'payment_links',coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY currency) FROM link_totals l),'[]'::jsonb),
 'checkouts',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY currency,status) FROM checkout_status c),'[]'::jsonb),
 'processed_rapyd_payments',(SELECT count(*) FROM public.processed_rapyd_payments WHERE (p_from IS NULL OR created_at>=p_from) AND created_at<p_to),
 'provider_wallets',(SELECT count(*) FROM public.coinbase_wallets),
 'profiles_with_document',(SELECT count(*) FROM public.profiles WHERE id_document_uploaded_at IS NOT NULL),
 'audit_changes',(SELECT count(*) FROM public.admin_agent_changes WHERE (p_from IS NULL OR created_at>=p_from) AND created_at<p_to)
);
$$;
REVOKE ALL ON FUNCTION public.admin_platform_overview(timestamptz,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.admin_platform_overview(timestamptz,timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_platform_transactions(p_from timestamptz,p_to timestamptz,p_type text,p_currency text,p_user uuid,p_id uuid,p_offset integer,p_limit integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO '' AS $$
WITH ledger AS MATERIALIZED (
 SELECT t.id,t.type,t.amount::text AS amount,t.created_at,
  fw.user_id AS from_user,tw.user_id AS to_user,
  coalesce(nullif(upper(tw.currency),''),nullif(upper(fw.currency),''),nullif(upper(t.metadata->>'currency'),''),'UNKNOWN') AS currency,
  (coalesce(t.metadata ? 'seed',false) OR coalesce(t.metadata->>'instant_test'='true',false)
    OR coalesce(t.metadata->>'source' IN ('instant_test','demo','simulated','seed'),false)) AS known_test
 FROM public.transactions t LEFT JOIN public.wallets fw ON fw.id=t.from_wallet_id LEFT JOIN public.wallets tw ON tw.id=t.to_wallet_id
 WHERE (p_from IS NULL OR t.created_at>=p_from) AND t.created_at<p_to
 AND (p_type IS NULL OR t.type=p_type)
 AND (p_user IS NULL OR fw.user_id=p_user OR tw.user_id=p_user OR t.metadata->>'user_id'=p_user::text OR t.metadata->>'payer_user_id'=p_user::text)
 AND (p_id IS NULL OR t.id=p_id)
), filtered AS MATERIALIZED (
 SELECT * FROM ledger WHERE p_currency IS NULL OR currency=p_currency
), results AS (
 SELECT * FROM filtered ORDER BY created_at DESC,id DESC OFFSET greatest(p_offset,0) LIMIT least(greatest(p_limit,1),100)
)
SELECT jsonb_build_object('total',(SELECT count(*) FROM filtered),'rows',coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY created_at DESC,id DESC) FROM results r),'[]'::jsonb));
$$;
REVOKE ALL ON FUNCTION public.admin_platform_transactions(timestamptz,timestamptz,text,text,uuid,uuid,integer,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.admin_platform_transactions(timestamptz,timestamptz,text,text,uuid,uuid,integer,integer) TO service_role;
