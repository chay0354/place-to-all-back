-- New office requests use fee deduction; legacy links keep their original fee snapshot.
BEGIN;
ALTER TABLE public.payment_links
  ADD COLUMN commission_mode text NOT NULL DEFAULT 'additive'
    CHECK (commission_mode IN ('additive','deducted')
      AND (commission_mode='additive' OR agent_fee_bps IS NOT NULL));
ALTER TABLE public.payment_links ALTER COLUMN total_amount SET EXPRESSION AS (
  CASE WHEN agent_fee_bps IS NOT NULL AND system_fee_bps IS NOT NULL
    THEN CASE WHEN commission_mode='deducted' THEN amount
      ELSE amount+round(amount*agent_fee_bps::numeric/10000,8)+round(amount*system_fee_bps::numeric/10000,8)
    END
    ELSE NULL::numeric
  END
);
ALTER TABLE public.payment_links ADD COLUMN recipient_amount numeric GENERATED ALWAYS AS (
  CASE WHEN agent_fee_bps IS NOT NULL AND system_fee_bps IS NOT NULL
    THEN CASE WHEN commission_mode='deducted'
      THEN amount-round(amount*agent_fee_bps::numeric/10000,8)-round(amount*system_fee_bps::numeric/10000,8)
      ELSE amount
    END
    ELSE NULL::numeric
  END
) STORED;
-- Reuse the role check, validation and scoped replacement of the existing privileged creation RPC.
-- Conversion to the new snapshot is part of the same database transaction.
CREATE FUNCTION public.create_payment_link_deducted(
  p_owner uuid,p_token text,p_currency text,p_amount numeric,p_title text,
  p_agent_fee_bps integer,p_operator boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE v_created jsonb; v_link public.payment_links%ROWTYPE;
BEGIN
  v_created:=public.create_payment_link_scoped(p_owner,p_token,p_currency,p_amount,p_title,'office',p_agent_fee_bps,p_operator);
  UPDATE public.payment_links SET commission_mode='deducted'
    WHERE id=(v_created->>'id')::uuid AND agent_user_id=p_owner AND agent_fee_bps IS NOT NULL
    RETURNING * INTO v_link;
  IF NOT FOUND THEN RAISE EXCEPTION 'Could not save deducted fee terms' USING ERRCODE='22023'; END IF;
  RETURN to_jsonb(v_link);
END;
$$;
REVOKE ALL ON FUNCTION public.create_payment_link_deducted(uuid,text,text,numeric,text,integer,boolean) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_payment_link_deducted(uuid,text,text,numeric,text,integer,boolean) TO service_role;

-- Old additive-only simulation must never be used for deducted requests.
CREATE OR REPLACE FUNCTION public.simulate_additive_payment_link(p_link_id uuid, p_fee_user uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE v_link public.payment_links%ROWTYPE; v_wallet uuid; v_fee_wallet uuid;
  v_tx public.transactions%ROWTYPE; v_meta jsonb; v_balance numeric;
BEGIN
  SELECT * INTO v_link FROM public.payment_links WHERE id=p_link_id FOR UPDATE;
  IF NOT FOUND OR NOT v_link.active OR v_link.agent_fee_bps IS NULL OR v_link.commission_mode <> 'additive' OR p_fee_user IS NULL THEN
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
$function$;
REVOKE ALL ON FUNCTION public.simulate_additive_payment_link(uuid,uuid) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.simulate_additive_payment_link(uuid,uuid) TO service_role;
COMMIT;
