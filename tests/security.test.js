import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequireApiUser, publicApiRequest } from '../src/lib/require-api-user.js';
import { allowSimulatedLedger, denySimulatedLedger, liveMoonPayConfigured, liveRapydConfigured } from '../src/lib/ledger-mode.js';
import { verifyMoonPaySignature, matchesWebhookSecret } from '../src/lib/webhook-verification.js';

function response() {
  return { code:0, set(){}, status(code){this.code=code;return this;}, json(body){this.body=body;return this;} };
}
const userId='11111111-1111-4111-8111-111111111111';
const guard=createRequireApiUser({
  async getUser(token) { return token==='valid' ? {data:{user:{id:userId}}} : {error:new Error('bad token')}; }
});
async function call(path,method='GET',headers={}) {
  const req={path,method,headers,get(key){return this.headers[key];}};
  const res=response(); let forwarded=false;
  await guard(req,res,()=>{forwarded=true;});
  return {req,res,forwarded};
}
test('private routes reject an unverified identity',async()=>{
  for(const [m,p] of [['GET','/api/wallets'],['GET','/api/profile/affiliation-team'],['GET','/api/profile/affiliation-fees'],['GET','/api/transactions'],['POST','/api/transfer'],['POST','/api/buy'],['POST','/api/cards/fund'],['GET','/api/payment-links']]){
    const r=await call(p,m,{'x-user-id':userId});
    assert.equal(r.res.code,401,p);assert.equal(r.forwarded,false,p);
  }
});
test('expired token and cross-account spoofing rejected',async()=>{
  assert.equal((await call('/api/wallets','GET',{authorization:'Bearer invalid'})).res.code,401);
  assert.equal((await call('/api/wallets','GET',{authorization:'Bearer valid','x-user-id':'other'})).res.code,403);
});
test('valid token establishes identity',async()=>{
  const r=await call('/api/wallets','GET',{authorization:'Bearer valid'});
  assert.equal(r.forwarded,true);assert.equal(r.req.headers['x-user-id'],userId);
});
test('only explicitly public reads and provider callbacks are exempt',()=>{
  assert.equal(publicApiRequest('GET','/api/coinbase/price'),true);
  assert.equal(publicApiRequest('GET','/api/coinbase/wallet'),false);
  assert.equal(publicApiRequest('GET','/api/payment-links/public/token'),true);
  assert.equal(publicApiRequest('GET','/api/payment-links/public/token/extra'),false);
  assert.equal(publicApiRequest('POST','/api/moonpay/webhook'),true);
});
test('demo transactions denied in all hosted environments',()=>{
  for(const env of [{NODE_ENV:'production'},{NODE_ENV:'development',VERCEL:'1'},{VERCEL_ENV:'production'},{VERCEL_ENV:'preview'}])assert.equal(allowSimulatedLedger(env),false);
  assert.equal(allowSimulatedLedger({NODE_ENV:'development'}),true);
  const old=process.env.NODE_ENV;process.env.NODE_ENV='production';
  try{const res=response();denySimulatedLedger({},res,()=>assert.fail('demo passed'));assert.equal(res.code,403);}
  finally{if(old===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=old;}
});
test('sandbox provider configurations cannot settle live',()=>{
  const moon={MOONPAY_PUBLISHABLE_KEY:'pk_live_example',MOONPAY_SECRET_KEY:'sk_live_example',MOONPAY_WEBHOOK_KEY:'webhook_secret'};
  assert.equal(liveMoonPayConfigured(moon),true);assert.equal(liveMoonPayConfigured({...moon,MOONPAY_SANDBOX:'true'}),false);
  assert.equal(liveMoonPayConfigured({...moon,MOONPAY_PUBLISHABLE_KEY:'pk_test_example'}),false);
  assert.equal(liveMoonPayConfigured({...moon,MOONPAY_WEBHOOK_KEY:''}),false);
  const rapyd={RAPYD_SANDBOX:'false',RAPYD_ACCESS_KEY:'test-fixture',RAPYD_SECRET_KEY:'test-fixture',RAPYD_WEBHOOK_URL:'https://example.com/webhook'};
  assert.equal(liveRapydConfigured(rapyd),true);assert.equal(liveRapydConfigured({...rapyd,RAPYD_SANDBOX:'true'}),false);assert.equal(liveRapydConfigured({...rapyd,RAPYD_WEBHOOK_URL:''}),false);
});
test('MoonPay signature requires exact original bytes and a valid key',()=>{
  const t='1797521301',raw=Buffer.from('{"test": true}'),secret='test-key';
  const sig=crypto.createHmac('sha256',secret).update(t+'.').update(raw).digest('hex');
  const header='t='+t+',s='+sig;
  assert.equal(verifyMoonPaySignature(raw,header,secret),true);
  assert.equal(verifyMoonPaySignature(Buffer.from('{"test":true}'),header,secret),false);
  assert.equal(verifyMoonPaySignature(raw,'',secret),false);
  assert.equal(verifyMoonPaySignature(raw,header,''),false);
  assert.equal(verifyMoonPaySignature(raw,header,'other'),false);
  assert.equal(matchesWebhookSecret('value','value'),true);
  assert.equal(matchesWebhookSecret('value',''),false);
});
