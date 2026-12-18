-- Extend the operator's existing audited account mutation atomically.
ALTER TABLE public.admin_agent_changes
  ADD COLUMN IF NOT EXISTS before_affiliate_take_rate numeric,
  ADD COLUMN IF NOT EXISTS after_affiliate_take_rate numeric,
  ADD COLUMN IF NOT EXISTS affiliate_rate_changed boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.admin_set_affiliate_profile_with_rate(
  p_target uuid, p_role text, p_parent uuid, p_actor uuid,
  p_expected_role text, p_expected_parent uuid, p_display_name text,
  p_rate numeric, p_expected_rate numeric
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO ''
AS $function$
DECLARE
  old_rate numeric;
  result jsonb;
BEGIN
  IF p_role NOT IN ('agent','super_agent','super_super_agent') OR p_role IS NULL THEN
    RAISE EXCEPTION 'Commission settings require an agent account' USING errcode='22023';
  END IF;
  IF p_rate IS NOT NULL AND
    (p_rate NOT BETWEEN 0 AND 0.06 OR p_rate <> round(p_rate,4)) THEN
    RAISE EXCEPTION 'Commission must be between 0 and 6%%, with up to two decimal places' USING errcode='22023';
  END IF;
  -- Same lock as the existing role/hierarchy RPC. Its validation and audit run
  -- in this transaction; a concurrent profile/rate update cannot be overwritten.
  LOCK TABLE public.profiles IN SHARE ROW EXCLUSIVE MODE;
  SELECT affiliate_take_rate INTO old_rate FROM public.profiles WHERE id=p_target;
  IF old_rate IS DISTINCT FROM p_expected_rate THEN
    RAISE EXCEPTION 'Commission changed. Refresh the directory and try again.' USING errcode='40001';
  END IF;
  result := public.admin_set_affiliate_profile(
    p_target,p_role,p_parent,p_actor,p_expected_role,p_expected_parent,p_display_name
  );
  UPDATE public.profiles SET affiliate_take_rate=p_rate, updated_at=now() WHERE id=p_target;
  UPDATE public.admin_agent_changes SET
    before_affiliate_take_rate=old_rate,
    after_affiliate_take_rate=p_rate,
    affiliate_rate_changed=(old_rate IS DISTINCT FROM p_rate)
  WHERE id=(
    SELECT id FROM public.admin_agent_changes
    WHERE actor_id=p_actor AND target_id=p_target ORDER BY id DESC LIMIT 1
  );
  RETURN result || jsonb_build_object('affiliateTakePercent',p_rate*100);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_set_affiliate_profile_with_rate(uuid,text,uuid,uuid,text,uuid,text,numeric,numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_affiliate_profile_with_rate(uuid,text,uuid,uuid,text,uuid,text,numeric,numeric)
  TO service_role;
