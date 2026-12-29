import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmailMfaService, emailMfaStatus, trustedHash, isEmailMfaEndpoint, validatedSessionClaims } from '../src/lib/email-mfa.js';
import { createRequireApiUser } from '../src/lib/require-api-user.js';
const user={id:'11111111-1111-4111-8111-111111111111',email:'test@example.com',email_confirmed_at:'2026-01-01'};
const sid='22222222-2222-4222-8222-222222222222';
const token=(method='password',uid=user.id,session=sid)=>'header.'+Buffer.from(JSON.stringify({sub:uid,session_id:session,amr:[{method}]})).toString('base64url')+'.signature';
const challenge='33333333-3333-4333-8333-333333333333';
function fixture({required=true,verified=false,begin='send',attempt=challenge,sendError=false,invalidCode=false,finish=true}={}) {
  const calls=[];let sends=0,verifies=0,signouts=0;
  const db={async rpc(n,args){
    calls.push({n,args});
    const data={
      email_mfa_server_status:{required,verified},
      email_mfa_begin:begin,email_mfa_send_failed:null,email_mfa_attempt:attempt,email_mfa_finish:finish
    }[n];return {data};
  }};
  const svc=createEmailMfaService({db,newOtpClient:()=>({auth:{
    async signInWithOtp(params){sends++;assert.equal(params.email,user.email);assert.equal(params.options.shouldCreateUser,false);return {error:sendError?new Error('delivery failed'):null};},
    async verifyOtp(params){verifies++;assert.equal(params.type,'email');assert.equal(params.email,user.email);return invalidCode?{error:new Error('bad code')}:{data:{user,session:{access_token:'otp-session-test'}}};},
    async signOut(params){signouts++;assert.equal(params.scope,'local');}
  }})});
  return {svc,db,calls,counts:()=>({sends,verifies,signouts})};
}
test('only password session claims can authorize an enrolled session',async()=>{
  const f=fixture({verified:true});
  assert.equal((await emailMfaStatus(f.db,token(),user)).verified,true);
  assert.equal((await emailMfaStatus(f.db,token('otp'),user)).verified,false);
  assert.equal(validatedSessionClaims(token('password','other'),user).sessionId,null);
});
test('staged flag leaves existing users unaffected; no code sent',async()=>{
  const f=fixture({required:false});
  assert.deepEqual((await f.svc.start(user,token(),null)).body,{verified:true});
  assert.equal(f.counts().sends,0);
});
test('password-only session sends OTP to stored email; OTP-only session cannot start',async()=>{
  const f=fixture();
  const failed=await f.svc.start(user,token('otp'),null);
  assert.equal(failed.body.code,'PASSWORD_REQUIRED');
  const r=await f.svc.start(user,token(),null);
  assert.equal(r.body.verified,false);assert.equal(r.body.email,'te•••@example.com');
  assert.equal(f.counts().sends,1);
});
test('failed email delivery does not complete challenge',async()=>{
  const f=fixture({sendError:true});
  const r=await f.svc.start(user,token(),null);
  assert.equal(r.status,503);assert.equal(f.calls.at(-1).n,'email_mfa_send_failed');
});
test('trusted browser still needs password, only hash supplied to database',async()=>{
  const f=fixture({begin:'verified'});
  const secret='A'.repeat(43);
  assert.equal((await f.svc.start(user,token(),secret)).body.verified,true);
  assert.equal(f.calls.at(-1).args.p_trusted_hash,trustedHash(secret));
  assert.equal(f.counts().sends,0);
  assert.equal((await f.svc.start(user,token('otp'),secret)).status,401);
});
test('server rejects incorrect code and never unlocks or remembers browser',async()=>{
  const f=fixture({invalidCode:true});
  const r=await f.svc.verify(user,token(),'123456',true);
  assert.equal(r.status,400);assert.equal(f.calls.some(c=>c.n==='email_mfa_finish'),false);
  assert.equal(r.body.trustedToken,undefined);
});
test('verified OTP consumes original password challenge and remembers browser only with consent',async()=>{
  for(const remember of [false,true]){
    const f=fixture();const r=await f.svc.verify(user,token(),'123456',remember);
    assert.equal(r.body.verified,true);assert.equal(f.counts().signouts,1);
    const completion=f.calls.at(-1);assert.equal(completion.n,'email_mfa_finish');
    assert.equal(completion.args.p_user,user.id);assert.equal(completion.args.p_session,sid);
    assert.equal(completion.args.p_challenge,challenge);
    if(remember){assert.ok(r.body.trustedToken);assert.equal(completion.args.p_trusted_hash,trustedHash(r.body.trustedToken));}
    else{assert.equal(r.body.trustedToken,undefined);assert.equal(completion.args.p_trusted_hash,null);}
  }
});
test('expired/rate-limited challenge never invokes OTP validation',async()=>{
  const f=fixture({attempt:null,begin:'rate_limited'});
  assert.equal((await f.svc.start(user,token(),null)).status,429);
  assert.equal((await f.svc.verify(user,token(),'123456',false)).status,429);
  assert.equal(f.counts().verifies,0);
});
test('only exact MFA endpoints bypass gate; other APIs are denied',async()=>{
  assert.equal(isEmailMfaEndpoint('POST','/api/auth/email-mfa/start'),true);
  for(const [m,p] of [['GET','/api/auth/email-mfa/start'],['POST','/api/auth/email-mfa/start/extra'],['POST','/api/transfer']])assert.equal(isEmailMfaEndpoint(m,p),false);
  const guard=createRequireApiUser({async getUser(){return {data:{user}}}},async(req)=>isEmailMfaEndpoint(req.method,req.path));
  const req={method:'POST',path:'/api/transfer',headers:{authorization:'Bearer '+token()},get(k){return this.headers[k]}};
  let continued=false;const res={set(){},status(n){this.code=n;return this},json(b){this.body=b;return this}};
  await guard(req,res,()=>{continued=true});assert.equal(continued,false);assert.equal(res.code,403);
});
