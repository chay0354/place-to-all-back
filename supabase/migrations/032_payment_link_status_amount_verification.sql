-- A successful provider transaction is not necessarily the full requested amount.
BEGIN;
CREATE OR REPLACE FUNCTION public.payment_link_history_scoped(p_owner uuid,p_scope text,p_page integer DEFAULT 0)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
WITH eligible AS (
  SELECT l.* FROM public.payment_links l
  WHERE l.agent_user_id=p_owner AND p_scope IN ('wallet','office')
    AND (l.agent_fee_bps IS NULL)=(p_scope='wallet')
), page AS (
  SELECT * FROM eligible ORDER BY created_at DESC,id DESC LIMIT 50 OFFSET greatest(0,least(coalesce(p_page,0),99999))*50
), assessed AS (
  SELECT l.*,
    CASE
      WHEN (coalesce(e.rapyd_paid,false) OR coalesce(e.moonpay_paid,false)) AND (l.amount IS NULL OR e.moonpay_total+e.rapyd_total>=l.amount) THEN 'paid'
      WHEN coalesce(e.rapyd_paid,false) OR coalesce(e.moonpay_paid,false) THEN 'partial_payment'
      WHEN coalesce(e.recorded,false) THEN 'recorded'
      WHEN EXISTS(SELECT 1 FROM public.payment_link_moonpay_attempts a WHERE a.payment_link_id=l.id AND a.state IN ('processing','completed'))
        OR EXISTS(SELECT 1 FROM public.rapyd_checkouts r WHERE r.payment_link_token=l.token AND r.beneficiary_user_id=l.agent_user_id AND r.status IN ('pending','completed')) THEN 'processing'
      WHEN coalesce(e.test_payment,false) THEN 'test_payment'
      WHEN NOT l.active THEN coalesce(l.closed_reason,'closed')
      WHEN EXISTS(SELECT 1 FROM public.payment_link_moonpay_attempts a WHERE a.payment_link_id=l.id AND a.state='failed')
        OR EXISTS(SELECT 1 FROM public.rapyd_checkouts r WHERE r.payment_link_token=l.token AND r.beneficiary_user_id=l.agent_user_id AND r.status='failed') THEN 'failed'
      WHEN l.checkout_started_at IS NOT NULL THEN 'checkout_opened'
      WHEN l.agent_fee_bps IS NOT NULL THEN 'unavailable'
      ELSE 'waiting'
    END AS payment_status,
    e.last_payment_at
  FROM page l
  LEFT JOIN LATERAL (
    SELECT
      bool_or(m.transaction_id IS NOT NULL AND m.currency=l.currency AND m.quote_amount>0 AND NOT t.is_test) AS moonpay_paid,
      coalesce(sum(m.quote_amount) FILTER(WHERE m.transaction_id IS NOT NULL AND m.currency=l.currency AND m.quote_amount>0 AND NOT t.is_test),0) AS moonpay_total,
      bool_or(r.id IS NOT NULL AND NOT t.is_test) AS rapyd_paid,
      coalesce(sum(CASE WHEN t.metadata->>'gross_crypto_amount' ~ '^([0-9]+)(\.[0-9]+)?$'
        THEN (t.metadata->>'gross_crypto_amount')::numeric ELSE t.amount END)
        FILTER(WHERE r.id IS NOT NULL AND NOT t.is_test),0) AS rapyd_total,
      bool_or(NOT t.is_test) AS recorded,
      bool_or(t.is_test) AS test_payment,
      max(t.created_at) FILTER(WHERE NOT t.is_test) AS last_payment_at
    FROM (
      SELECT tx.*, (coalesce(tx.metadata->>'instant_test','false')='true'
        OR coalesce(tx.metadata->>'source','') IN ('simulated','test')
        OR coalesce(tx.metadata->>'isTest','false')='true'
        OR coalesce(tx.metadata->>'isSandbox','false')='true') AS is_test
      FROM public.transactions tx
      JOIN public.wallets w ON w.id=tx.to_wallet_id AND w.user_id=l.agent_user_id AND w.currency=l.currency
      WHERE tx.type='buy' AND tx.metadata->>'payment_link_id'=l.id::text
    ) t
    LEFT JOIN public.payment_link_moonpay_attempts m ON m.payment_link_id=l.id AND m.state='completed'
      AND t.metadata->>'source'='moonpay' AND m.transaction_id=t.metadata->>'moonpay_transaction_id'
    LEFT JOIN public.rapyd_checkouts r ON r.id::text=t.metadata->>'rapyd_checkout_id'
      AND r.status='completed' AND r.payment_link_token=l.token AND r.beneficiary_user_id=l.agent_user_id
      AND t.metadata->>'source'='rapyd' AND t.metadata->>'payment_link_provider_verified'='true'
  ) e ON true
)
SELECT jsonb_build_object('rows',coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at DESC,a.id DESC) FROM assessed a),'[]'::jsonb),
  'total',(SELECT count(*) FROM eligible));
$$;
COMMIT;
