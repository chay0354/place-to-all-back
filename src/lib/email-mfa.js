import { createHash, randomBytes, randomUUID } from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRUST_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const TRUST_DAYS = 30;

/** Decode claims only AFTER the Supabase Auth server has validated the JWT and user. */
export function validatedSessionClaims(token, user) {
  try {
    const c = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    if (c.sub !== user.id || !UUID.test(c.session_id || '')) return { sessionId: null, password: false };
    return { sessionId: c.session_id, password: Array.isArray(c.amr) && c.amr.some(x => x?.method === 'password') };
  } catch { return { sessionId: null, password: false }; }
}
export function trustedHash(token) {
  return typeof token === 'string' && TRUST_TOKEN.test(token) ? createHash('sha256').update(token).digest('hex') : null;
}

async function rpc(db, name, args) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error('Email verification service unavailable');
  return data;
}
export async function emailMfaStatus(db, token, user) {
  const claims = validatedSessionClaims(token, user);
  const status = await rpc(db, 'email_mfa_server_status', {p_user:user.id,p_session:claims.sessionId});
  if (typeof status?.required !== 'boolean' || typeof status?.verified !== 'boolean') throw new Error('Invalid verification status');
  return { ...claims, required: status.required, verified: status.verified && claims.password };
}
export function isEmailMfaEndpoint(method,path) {
  return method.toUpperCase() === 'POST' && /^\/api\/auth\/email-mfa\/(start|verify)\/?$/i.test(path);
}
export function maskEmail(email) {
  const [local,domain] = String(email || '').split('@');
  if (!domain) return '';
  return local.slice(0,2) + '•••@' + domain;
}
function fail(message,status=400,code) { return {status,body:{error:message,...(code ? {code} : {})}}; }
const ok = body => ({status:200,body});

/** The email proof is collected through Supabase Auth's OTP, never used as the app session. */
export function createEmailMfaService({ db, newOtpClient }) {
  const args = (user,s) => ({p_user:user.id,p_session:s.sessionId});
  return {
    async start(user,token,trustedToken) {
      const s = await emailMfaStatus(db,token,user);
      if (!s.required || s.verified) return ok({verified:true});
      if (!s.password || !s.sessionId || !user.email || !user.email_confirmed_at) return fail('Sign in with your password again.',401,'PASSWORD_REQUIRED');
      const p_challenge = randomUUID();
      const base = args(user,s);
      const result = await rpc(db,'email_mfa_begin',{...base,p_challenge,p_trusted_hash:trustedHash(trustedToken)});
      if (result === 'verified') return ok({verified:true});
      if (result === 'rate_limited') return fail('Please wait before requesting another code.',429,'RATE_LIMITED');
      if (result === 'already_sent') return ok({verified:false,email:maskEmail(user.email)});
      if (result !== 'send') return fail('Sign in again to verify your email.',401,'PASSWORD_REQUIRED');
      let sent = false;
      try {
        const { error } = await newOtpClient().auth.signInWithOtp({email:user.email,options:{shouldCreateUser:false}});
        sent = !error;
      } catch { /* Do not mark a failed delivery as successful. */ }
      if (!sent) {
        await rpc(db,'email_mfa_send_failed',{...base,p_challenge});
        return fail('Unable to send your verification code. Try again in a minute or contact support.',503,'EMAIL_UNAVAILABLE');
      }
      return ok({verified:false,email:maskEmail(user.email)});
    },
    async verify(user,token,code,remember) {
      const s = await emailMfaStatus(db,token,user);
      if (!s.required || s.verified) return ok({verified:true});
      if (!s.password || !s.sessionId || !user.email || !user.email_confirmed_at) return fail('Sign in with your password again.',401,'PASSWORD_REQUIRED');
      if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return fail('Enter the 6-digit verification code.');
      const base = args(user,s);
      const challenge = await rpc(db,'email_mfa_attempt',base);
      if (!challenge) return fail('Code expired or too many attempts. Request a new code.',429,'CHALLENGE_EXPIRED');
      const otp = newOtpClient();
      const { data,error } = await otp.auth.verifyOtp({email:user.email,token:code,type:'email'});
      if (error || data?.user?.id !== user.id || !data?.session?.access_token) return fail('Incorrect or expired code.',400,'INVALID_CODE');
      // This separate OTP-only session is never returned to the browser. Revoke it locally.
      try { await otp.auth.signOut({scope:'local'}); } catch {}
      const trustedToken = remember === true ? randomBytes(32).toString('base64url') : null;
      const finished = await rpc(db,'email_mfa_finish',{...base,p_challenge:challenge,p_trusted_hash:trustedHash(trustedToken)});
      if (!finished) return fail('Verification expired. Request a new code.',409,'CHALLENGE_EXPIRED');
      return ok({verified:true,...(trustedToken ? {trustedToken} : {})});
    }
  };
}
