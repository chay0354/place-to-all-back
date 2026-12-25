-- Agent-owned invoice amounts and fee snapshots. Existing links remain unchanged.
ALTER TABLE public.payment_links
  ADD COLUMN agent_fee_bps integer,
  ADD COLUMN system_fee_bps integer,
  ADD COLUMN agent_fee_amount numeric(36,18) GENERATED ALWAYS AS (
    CASE WHEN agent_fee_bps IS NOT NULL THEN round(amount * agent_fee_bps / 10000, 8) END
  ) STORED,
  ADD COLUMN system_fee_amount numeric(36,18) GENERATED ALWAYS AS (
    CASE WHEN system_fee_bps IS NOT NULL THEN round(amount * system_fee_bps / 10000, 8) END
  ) STORED,
  ADD COLUMN total_amount numeric(36,18) GENERATED ALWAYS AS (
    CASE WHEN agent_fee_bps IS NOT NULL AND system_fee_bps IS NOT NULL THEN
      amount + round(amount * agent_fee_bps / 10000, 8) + round(amount * system_fee_bps / 10000, 8) END
  ) STORED,
  ADD CONSTRAINT payment_links_commission_snapshot_check CHECK (
    (agent_fee_bps IS NULL AND system_fee_bps IS NULL)
    OR (agent_fee_bps IS NOT NULL AND agent_fee_bps BETWEEN 0 AND 600
      AND system_fee_bps IS NOT NULL AND system_fee_bps = 400
      AND amount IS NOT NULL AND amount BETWEEN 0.00000001 AND 10000000
      AND amount = round(amount,8))
  );

-- Serialize replacement and insertion for each owner, so failure cannot disable their old link.
-- NULL rate is the pre-existing legacy flow. Zero is a deliberate additive invoice rate.
CREATE OR REPLACE FUNCTION public.create_payment_link_v2(
  p_owner uuid, p_token text, p_currency text, p_amount numeric, p_title text,
  p_agent_fee_bps integer DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE v_role text; v_link public.payment_links%ROWTYPE;
BEGIN
  IF p_owner IS NULL OR p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{24}$'
    OR p_currency IS NULL OR p_currency NOT IN ('USDT','USDC','BTC','ETH')
    OR p_amount IS NULL OR p_amount <= 0 OR p_amount > 999999999999999999
    OR p_amount::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Invalid payment link' USING ERRCODE='22023';
  END IF;
  SELECT role INTO v_role FROM public.profiles WHERE id=p_owner FOR SHARE;
  v_role := coalesce(v_role,'regular');
  IF v_role NOT IN ('regular','agent','super_agent','super_super_agent','admin') THEN
    RAISE EXCEPTION 'Account type cannot manage payment links' USING ERRCODE='42501';
  END IF;
  IF p_agent_fee_bps IS NOT NULL THEN
    IF v_role NOT IN ('agent','super_agent','super_super_agent','admin') THEN
      RAISE EXCEPTION 'Only agents and higher roles can set a link commission' USING ERRCODE='42501';
    END IF;
    IF p_agent_fee_bps NOT BETWEEN 0 AND 600 OR p_amount NOT BETWEEN 0.00000001 AND 10000000
      OR p_amount <> round(p_amount,8) THEN
      RAISE EXCEPTION 'Commission must be 0–6%% and amount must have at most 8 decimals' USING ERRCODE='22023';
    END IF;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('payment-link:'||p_owner::text,0));
  UPDATE public.payment_links SET active=false WHERE agent_user_id=p_owner AND active;
  INSERT INTO public.payment_links(token,agent_user_id,currency,amount,title,agent_fee_bps,system_fee_bps)
    VALUES(p_token,p_owner,p_currency,p_amount,left(nullif(p_title,''),120),p_agent_fee_bps,
      CASE WHEN p_agent_fee_bps IS NOT NULL THEN 400 ELSE NULL END)
    RETURNING * INTO v_link;
  RETURN to_jsonb(v_link);
END;
$$;
REVOKE ALL ON FUNCTION public.create_payment_link_v2(uuid,text,text,numeric,text,integer) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_payment_link_v2(uuid,text,text,numeric,text,integer) TO service_role;

-- LOCAL simulated checkout only: never route real payments here. Receipt metadata is marked test.
-- The public API's hosted-ledger guard rejects simulations before this function can be called.
CREATE OR REPLACE FUNCTION public.simulate_additive_payment_link(
  p_link_id uuid,p_fee_user uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE v_link public.payment_links%ROWTYPE; v_wallet uuid; v_fee_wallet uuid;
  v_tx public.transactions%ROWTYPE; v_meta jsonb; v_balance numeric;
BEGIN
  SELECT * INTO v_link FROM public.payment_links WHERE id=p_link_id FOR UPDATE;
  IF NOT FOUND OR NOT v_link.active OR v_link.agent_fee_bps IS NULL OR p_fee_user IS NULL THEN
    RAISE EXCEPTION 'Payment link unavailable' USING ERRCODE='22023';
  END IF;
  v_meta := jsonb_build_object('currency',v_link.currency,'guest_payment_link',true,
    'payment_link_id',v_link.id,'instant_test',true,'source','simulated',
    'payment_model','additive','principal',v_link.amount,'agent_fee_bps',v_link.agent_fee_bps,
    'system_fee_bps',v_link.system_fee_bps,'gross_amount',v_link.total_amount);
  INSERT INTO public.wallets(user_id,currency,balance)
    VALUES(v_link.agent_user_id,v_link.currency,v_link.amount+v_link.agent_fee_amount)
    ON CONFLICT(user_id,currency) DO UPDATE SET balance=wallets.balance+excluded.balance,updated_at=now()
    RETURNING id,balance INTO v_wallet,v_balance;
  INSERT INTO public.transactions(from_wallet_id,to_wallet_id,amount,type,metadata)
    VALUES(NULL,v_wallet,v_link.amount,'buy',v_meta) RETURNING * INTO v_tx;
  IF v_link.agent_fee_amount>0 THEN
    INSERT INTO public.transactions(from_wallet_id,to_wallet_id,amount,type,metadata)
      VALUES(NULL,v_wallet,v_link.agent_fee_amount,'affiliate',v_meta);
  END IF;
  IF v_link.system_fee_amount>0 THEN
    INSERT INTO public.wallets(user_id,currency,balance)
      VALUES(p_fee_user,v_link.currency,v_link.system_fee_amount)
      ON CONFLICT(user_id,currency) DO UPDATE SET balance=wallets.balance+excluded.balance,updated_at=now()
      RETURNING id INTO v_fee_wallet;
    INSERT INTO public.transactions(from_wallet_id,to_wallet_id,amount,type,metadata)
      VALUES(NULL,v_fee_wallet,v_link.system_fee_amount,'fee',v_meta);
  END IF;
  UPDATE public.payment_links SET active=false WHERE id=v_link.id;
  RETURN jsonb_build_object('success',true,'transaction',to_jsonb(v_tx),'new_balance',v_balance);
END;
$$;
REVOKE ALL ON FUNCTION public.simulate_additive_payment_link(uuid,uuid) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.simulate_additive_payment_link(uuid,uuid) TO service_role;
