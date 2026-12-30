export const PAYMENT_LINK_ROLES = new Set(['regular','agent','super_agent','super_super_agent','admin']);
const COMMISSION_ROLES = new Set(['agent','super_agent','super_super_agent','admin']);
export const canAccessLinkWorkspace = (scope,role,operator=false) =>
  scope === 'wallet' ? PAYMENT_LINK_ROLES.has(role) : scope === 'office' && (operator || COMMISSION_ROLES.has(role));
export function scopeLinks(query,scope) {
  if(scope==='wallet')return query.is('agent_fee_bps',null);
  if(scope==='office')return query.not('agent_fee_bps','is',null);
  throw new Error('Invalid link workspace');
}
const bad=(message,status=400)=>Object.assign(new Error(message),{status});
export function parseLinkRequest(body={},scope) {
  if(scope!=='wallet'&&scope!=='office')throw bad('Invalid link workspace');
  body=body||{};
  const {currency='USDT',amount,title,agentFeePercent}=body;
  const code=typeof currency==='string'?currency.toUpperCase():'';
  if(!['USDT','USDC','BTC','ETH'].includes(code))throw bad('Unsupported currency');
  if(!['string','number'].includes(typeof amount)||String(amount).trim()===''||!Number.isFinite(Number(amount))||Number(amount)<=0||Number(amount)>=1e18)throw bad('Enter a valid positive amount');
  let agentFeeBps=null;
  if(scope==='wallet'){
    // Never interpret a client-supplied fee as an office request.
    if(Object.prototype.hasOwnProperty.call(body,'agentFeePercent')||Object.prototype.hasOwnProperty.call(body,'commissionCalculation'))throw bad('Personal wallet links cannot include an agent commission. Use Agent Office.',403);
    if(typeof amount==='string'&&!/^\d+(?:\.\d{1,18})?$/.test(amount.trim()))throw bad('Enter a valid amount with up to 18 decimal places');
  }else{
    if(body.commissionCalculation!=='deducted')throw bad('Payment fee calculation has changed. Refresh Agent Office before creating a link.',409);
    if(!['string','number'].includes(typeof agentFeePercent)||!/^\d+(?:\.\d{1,2})?$/.test(String(agentFeePercent))||
      !Number.isFinite(Number(agentFeePercent))||Number(agentFeePercent)<0||Number(agentFeePercent)>6)throw bad('Choose an agent commission from 0 to 6% (up to two decimal places)');
    if(!/^\d+(?:\.\d{1,8})?$/.test(String(amount))||Number(amount)<1e-8||Number(amount)>1e7)throw bad('Amount must be between 0.00000001 and 10000000, with up to eight decimal places');
    agentFeeBps=Math.round(Number(agentFeePercent)*100);
  }
  if(title!=null&&typeof title!=='string')throw bad('Invalid payment title');
  return {code,amount, title:title?.trim().slice(0,120)||null,agentFeeBps};
}
export function moonpayAttemptState(status){
  const normalized=String(status||'').toLowerCase().replace(/[-_]/g,'');
  if(normalized==='completed')return 'completed';
  if(['failed','cancelled','canceled'].includes(normalized))return 'failed';
  if(['pending','waitingpayment','waitingauthorization','waitingauthentication','processing','inprogress'].includes(normalized))return 'processing';
  return null;
}
