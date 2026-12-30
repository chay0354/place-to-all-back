import test from 'node:test';
import assert from 'node:assert/strict';
import {canAccessLinkWorkspace,parseLinkRequest,scopeLinks,moonpayAttemptState} from '../src/lib/payment-link-workspaces.js';
test('wallet is available to every account role; office is limited to agents and system operators',()=>{
  for(const role of ['regular','agent','super_agent','super_super_agent','admin']) assert.equal(canAccessLinkWorkspace('wallet',role),true);
  assert.equal(canAccessLinkWorkspace('office','regular'),false);
  for(const role of ['agent','super_agent','super_super_agent','admin']) assert.equal(canAccessLinkWorkspace('office',role),true);
  assert.equal(canAccessLinkWorkspace('office','regular',true),true);
  assert.equal(canAccessLinkWorkspace('bogus','admin',true),false);
});
test('wallet rejects commission override even at zero',()=>{
  const req={amount:'100',currency:'usdt',title:' invoice '};
  assert.deepEqual(parseLinkRequest(req,'wallet'),{code:'USDT',amount:'100',title:'invoice',agentFeeBps:null});
  for(const agentFeePercent of [0,null,'0',6,undefined])assert.throws(()=>parseLinkRequest({...req,agentFeePercent},'wallet'),{status:403});
});
test('office requires explicit commission, including zero',()=>{
  for(const [agentFeePercent,bps] of [['0',0],[0,0],['2.35',235],[6,600]])assert.equal(parseLinkRequest({amount:'100',agentFeePercent,commissionCalculation:'deducted'},'office').agentFeeBps,bps);
  for(const v of [undefined,null,'',-1,6.01,1.001,'NaN',{},false])assert.throws(()=>parseLinkRequest({amount:'100',agentFeePercent:v,commissionCalculation:'deducted'},'office'));
});
test('amount, currency and title are checked',()=>{
  for(const amount of [undefined,null,'',-1,0,'Infinity','foo',true])assert.throws(()=>parseLinkRequest({amount},'wallet'));
  for(const amount of ['0.000000001','10000001','1.222222222'])assert.throws(()=>parseLinkRequest({amount,agentFeePercent:1,commissionCalculation:'deducted'},'office'));
  assert.throws(()=>parseLinkRequest({amount:'1',currency:'XYZ'},'wallet'));
  assert.throws(()=>parseLinkRequest({amount:'1',title:1},'wallet'));
});
test('scope filtering treats 0 as an office fee, not a wallet link',()=>{
  const query={is:(...args)=>args,not:(...args)=>args};
  assert.deepEqual(scopeLinks(query,'wallet'),['agent_fee_bps',null]);
  assert.deepEqual(scopeLinks(query,'office'),['agent_fee_bps','is',null]);
  assert.throws(()=>scopeLinks(query,'all'));
});
test('provider statuses never infer completion from pending or unknown events',()=>{
  for(const state of ['pending','waitingPayment','waiting_authorization','processing','in-progress'])assert.equal(moonpayAttemptState(state),'processing');
  for(const state of ['cancelled','failed','canceled'])assert.equal(moonpayAttemptState(state),'failed');
  assert.equal(moonpayAttemptState('completed'),'completed');
  assert.equal(moonpayAttemptState('unknown'),null);
});

test('stale additive clients cannot create a deducted link or request fee mode in wallet',()=>{
  for(const mode of [undefined,'additive','other'])assert.throws(()=>parseLinkRequest({amount:'100',agentFeePercent:4,commissionCalculation:mode},'office'),{status:409});
  assert.throws(()=>parseLinkRequest({amount:'100',commissionCalculation:'deducted'},'wallet'),{status:403});
  assert.equal(parseLinkRequest({amount:'100',agentFeePercent:4,commissionCalculation:'deducted'},'office').agentFeeBps,400);
});
