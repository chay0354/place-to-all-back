import { Router } from 'express';
import { supabase } from '../db.js';
import { liveMoonPayConfigured } from '../lib/ledger-mode.js';
import { getFeeRate } from '../lib/fee.js';
import { generatePaymentLinkToken } from '../lib/payment-link.js';
import { canAccessLinkWorkspace,scopeLinks,parseLinkRequest } from '../lib/payment-link-workspaces.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function guestFeePreview(scope='wallet') {
  const providerHandlesEcosystemFee=['true','1'].includes(process.env.MOONPAY_USE_ECOSYSTEM_FEE);
  const platformReceivesMoonPay=['true','1'].includes(process.env.PLATFORM_RECEIVES_MOONPAY);
  return {
    ledgerFeePercent:providerHandlesEcosystemFee?0:Math.round(getFeeRate()*1e8)/1e6,
    providerHandlesEcosystemFee,
    liveCheckoutConfigured:liveMoonPayConfigured()&&!platformReceivesMoonPay,
    canSetAgentCommission:scope==='office',
    ...(scope==='office'?{maxAgentCommissionPercent:6,commissionCalculation:'deducted',commissionSystemFeePercent:4,commissionLiveCheckoutConfigured:false,additiveSystemFeePercent:4,additiveLiveCheckoutConfigured:false}:{})
  };
}

/**
 * Scope is chosen by the mounted server route, never by a browser flag.
 * The wallet uses req.authUser; only the system-admin router can supply req.admin.
 */
export function createPaymentLinkWorkspaceRouter({scope,operator=false,historyAtRoot=false}) {
  const router=Router();
  const wrap=handler=>async(req,res)=>{
    res.set('Cache-Control','private, no-store');
    const user=operator?req.admin:req.authUser;
    if(!user?.id)return res.status(401).json({error:'Authentication required'});
    try{
      const {data,error}=await supabase.from('profiles').select('role').eq('id',user.id).maybeSingle();
      if(error)throw error;
      if(!canAccessLinkWorkspace(scope,data?.role||'regular',operator))return res.status(403).json({error:'Agent office access required'});
      return await handler(req,res,user.id);
    }catch(e){
      const status=e.status||(e.code==='42501'?403:e.code==='22023'?400:500);
      if(status>=500)console.error('[payment-links]',e.message);
      return res.status(status).json({error:status>=500?'Unable to manage payment links. Please try again.':e.message});
    }
  };
  router.get('/fee-preview',wrap(async(req,res)=>res.json(guestFeePreview(scope))));
  const history=wrap(async(req,res,owner)=>{
    const page=req.query.page??'0';
    if(typeof page!=='string'||!/^\d{1,5}$/.test(page))return res.status(400).json({error:'Invalid page'});
    const {data,error}=await supabase.rpc('payment_link_history_scoped',{p_owner:owner,p_scope:scope,p_page:Number(page)});
    if(error)throw error;
    return res.json(data);
  });
  router.get('/history',history);
  router.get('/',historyAtRoot?history:wrap(async(req,res,owner)=>{
    const {data,error}=await scopeLinks(supabase.from('payment_links')
      .select('id,token,title,currency,amount,active,created_at,agent_fee_bps,system_fee_bps,agent_fee_amount,system_fee_amount,total_amount,commission_mode,recipient_amount')
      .eq('agent_user_id',owner).eq('active',true),scope).order('created_at',{ascending:false});
    if(error)throw error;
    return res.json(data||[]);
  }));
  router.post('/',wrap(async(req,res,owner)=>{
    const {code,amount,title,agentFeeBps}=parseLinkRequest(req.body||{},scope);
    // Keep the wallet's existing fee logic. Only new office requests use deductible fee snapshots.
    const rpc=scope==='office'?'create_payment_link_deducted':'create_payment_link_scoped';
    const {data,error}=await supabase.rpc(rpc,{
      p_owner:owner,p_token:generatePaymentLinkToken(),p_currency:code,p_amount:amount,p_title:title,
      ...(scope==='wallet'?{p_scope:scope}:{}),p_agent_fee_bps:agentFeeBps,p_operator:operator,
    });
    if(error)throw error;
    return res.status(201).json({...data,payment_status:scope==='wallet'?'waiting':'unavailable'});
  }));
  router.patch('/:id/deactivate',wrap(async(req,res,owner)=>{
    if(!UUID.test(req.params.id))return res.status(400).json({error:'Invalid link'});
    const {data,error}=await scopeLinks(supabase.from('payment_links')
      .update({active:false,closed_reason:'cancelled'}).eq('id',req.params.id).eq('agent_user_id',owner).eq('active',true),scope)
      .select('id').maybeSingle();
    if(error)throw error;
    if(!data)return res.status(404).json({error:'Active payment link not found in this workspace'});
    return res.json({ok:true});
  }));
  return router;
}
