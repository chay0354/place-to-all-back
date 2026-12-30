-- Preserve all existing tokens, amounts, and fee snapshots.
-- A null agent fee identifies a personal wallet link; zero is a valid office commission.
BEGIN;
ALTER TABLE public.payment_links
  ADD COLUMN IF NOT EXISTS checkout_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS closed_reason text CHECK (closed_reason IN ('cancelled','replaced'));

CREATE TABLE public.payment_link_moonpay_attempts (
  transaction_id text PRIMARY KEY CHECK (length(transaction_id) BETWEEN 1 AND 200),
  payment_link_id uuid NOT NULL REFERENCES public.payment_links(id) ON DELETE CASCADE,
  state text NOT NULL CHECK (state IN ('processing','failed','completed')),
  quote_amount numeric(36,18),
  currency text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.payment_link_moonpay_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_link_moonpay_attempts FROM public,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.payment_link_moonpay_attempts TO service_role;
CREATE INDEX payment_link_moonpay_attempts_link_idx ON public.payment_link_moonpay_attempts(payment_link_id);
CREATE INDEX IF NOT EXISTS payment_link_ledger_lookup_idx ON public.transactions((metadata->>'payment_link_id')) WHERE type='buy';
CREATE INDEX IF NOT EXISTS rapyd_payment_link_token_idx ON public.rapyd_checkouts(payment_link_token) WHERE payment_link_token IS NOT NULL;

CREATE FUNCTION public.create_payment_link_scoped(
  p_owner uuid,p_token text,p_currency text,p_amount numeric,p_title text,
  p_scope text,p_agent_fee_bps integer DEFAULT NULL,p_operator boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE v_role text; v_link public.payment_links%ROWTYPE;
BEGIN
  IF p_scope IS NULL OR p_scope NOT IN ('wallet','office')
     OR p_owner IS NULL OR p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{24}$'
     OR p_currency IS NULL OR p_currency NOT IN ('USDT','USDC','BTC','ETH')
     OR p_amount IS NULL OR p_amount <= 0 OR p_amount > 999999999999999999
     OR p_amount::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Invalid payment link' USING ERRCODE='22023';
  END IF;
  SELECT role INTO v_role FROM public.profiles WHERE id=p_owner FOR SHARE;
  v_role:=coalesce(v_role,'regular');
  IF NOT coalesce(p_operator,false) AND v_role NOT IN ('regular','agent','super_agent','super_super_agent','admin') THEN
    RAISE EXCEPTION 'Account type cannot manage payment links' USING ERRCODE='42501';
  END IF;
  IF p_scope='wallet' THEN
    IF p_agent_fee_bps IS NOT NULL THEN
      RAISE EXCEPTION 'Wallet links do not accept an agent commission' USING ERRCODE='42501';
    END IF;
    IF p_amount<>round(p_amount,18) THEN RAISE EXCEPTION 'Invalid precision' USING ERRCODE='22023'; END IF;
  ELSE
    -- p_operator is true only in the separate, authenticated system-admin router.
    IF NOT coalesce(p_operator,false) AND v_role NOT IN ('agent','super_agent','super_super_agent','admin') THEN
      RAISE EXCEPTION 'Agent office access is required' USING ERRCODE='42501';
    END IF;
    IF p_agent_fee_bps IS NULL OR p_agent_fee_bps NOT BETWEEN 0 AND 600 OR p_amount NOT BETWEEN 0.00000001 AND 10000000 OR p_amount<>round(p_amount,8) THEN
      RAISE EXCEPTION 'Office commission must be 0–6%% and amount must have at most 8 decimals' USING ERRCODE='22023';
    END IF;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('payment-link:'||p_owner::text,0));
  UPDATE public.payment_links SET active=false,closed_reason='replaced'
    WHERE agent_user_id=p_owner AND active AND (agent_fee_bps IS NULL)=(p_scope='wallet');
  INSERT INTO public.payment_links(token,agent_user_id,currency,amount,title,agent_fee_bps,system_fee_bps)
    VALUES(p_token,p_owner,p_currency,p_amount,left(nullif(p_title,''),120),p_agent_fee_bps,
      CASE WHEN p_scope='office' THEN 400 ELSE NULL END)
    RETURNING * INTO v_link;
  RETURN to_jsonb(v_link);
END;
$$;
REVOKE ALL ON FUNCTION public.create_payment_link_scoped(uuid,text,text,numeric,text,text,integer,boolean) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_payment_link_scoped(uuid,text,text,numeric,text,text,integer,boolean) TO service_role;

-- The previous API remains compatible during deployment, while replacement becomes scope-safe.
CREATE OR REPLACE FUNCTION public.create_payment_link_v2(
  p_owner uuid,p_token text,p_currency text,p_amount numeric,p_title text,
  p_agent_fee_bps integer DEFAULT NULL
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT public.create_payment_link_scoped(p_owner,p_token,p_currency,p_amount,p_title,
    CASE WHEN p_agent_fee_bps IS NULL THEN 'wallet' ELSE 'office' END,p_agent_fee_bps,false);
$$;
REVOKE ALL ON FUNCTION public.create_payment_link_v2(uuid,text,text,numeric,text,integer) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_payment_link_v2(uuid,text,text,numeric,text,integer) TO service_role;

-- Signed live provider events only. Terminal events cannot be downgraded by older webhooks.
CREATE FUNCTION public.record_payment_link_moonpay_event(p_link uuid,p_transaction text,p_state text,p_quote_amount numeric,p_currency text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF p_state NOT IN ('processing','failed','completed') OR p_transaction IS NULL OR length(p_transaction) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Invalid provider event' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.payment_link_moonpay_attempts(transaction_id,payment_link_id,state,quote_amount,currency)
    VALUES(p_transaction,p_link,p_state,p_quote_amount,p_currency)
    ON CONFLICT(transaction_id) DO UPDATE SET
      state=excluded.state,quote_amount=coalesce(excluded.quote_amount,payment_link_moonpay_attempts.quote_amount),
      currency=coalesce(excluded.currency,payment_link_moonpay_attempts.currency),updated_at=now()
    WHERE payment_link_moonpay_attempts.payment_link_id=excluded.payment_link_id
      AND (payment_link_moonpay_attempts.state='processing'
          OR (payment_link_moonpay_attempts.state='failed' AND excluded.state='completed'));
  IF EXISTS (SELECT 1 FROM public.payment_link_moonpay_attempts WHERE transaction_id=p_transaction AND payment_link_id<>p_link) THEN
    RAISE EXCEPTION 'Provider transaction already belongs to another payment link' USING ERRCODE='22023';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.record_payment_link_moonpay_event(uuid,text,text,numeric,text) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.record_payment_link_moonpay_event(uuid,text,text,numeric,text) TO service_role;

-- Read-only status calculation. An inactive link alone is never proof of payment.
-- Only a live signed MoonPay completion plus the corresponding wallet ledger entry
-- (or verified Rapyd fulfillment plus matched checkout) is counted as paid.
CREATE FUNCTION public.payment_link_history_scoped(p_owner uuid,p_scope text,p_page integer DEFAULT 0)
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
      WHEN coalesce(e.rapyd_paid,false) OR (e.moonpay_paid AND (l.amount IS NULL OR e.moonpay_total>=l.amount)) THEN 'paid'
      WHEN e.moonpay_paid THEN 'partial_payment'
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
REVOKE ALL ON FUNCTION public.payment_link_history_scoped(uuid,text,integer) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.payment_link_history_scoped(uuid,text,integer) TO service_role;
COMMIT;
