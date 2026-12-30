import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { supabase } from '../db.js';
import { emailMfaStatus } from '../lib/email-mfa.js';
import { createPaymentLinkWorkspaceRouter } from './payment-link-workspaces.js';
import { parseAffiliatePercent, parseExpectedRate } from '../lib/admin-commission.js';

export const adminRouter = Router();
const OPERATOR_EMAIL = (process.env.ADMIN_OPERATOR_EMAIL || 'admin@admin.com').toLowerCase().trim();
const ROLES = ['regular', 'agent', 'super_agent', 'super_super_agent'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emailOf = (user) => String(user?.email || '').trim().toLowerCase();

async function requireAppAdmin(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  try {
    const token = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '')?.[1];
    if (!token) return res.status(401).json({ error: 'Sign in as the operator to continue' });
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return res.status(401).json({ error: 'Session expired. Sign in again.' });
    if (emailOf(data.user) !== OPERATOR_EMAIL || !data.user.email_confirmed_at) {
      return res.status(403).json({ error: 'Admin access required' });
    }
    if (req.get('x-user-id') && req.get('x-user-id') !== data.user.id) {
      return res.status(403).json({ error: 'Session does not match request' });
    }
    const mfa = await emailMfaStatus(supabase,token,data.user);
    if (mfa.required && !mfa.verified) return res.status(403).json({error:'Email verification required',code:'EMAIL_MFA_REQUIRED'});
    req.admin = data.user;
    next();
  } catch {
    res.status(503).json({ error: 'Unable to verify admin session' });
  }
}
adminRouter.use(requireAppAdmin);
// Only the verified operator creates their own office payment requests.
adminRouter.use('/payment-links',createPaymentLinkWorkspaceRouter({scope:'office',operator:true,historyAtRoot:true}));

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
function sendError(res, error) {
  const status = error.status || (error.code === '22023' ? 400 : error.code === '40001' ? 409 : 500);
  if (status >= 500) console.error('[admin]', error.message);
  return res.status(status).json({ error: status >= 500 ? 'Admin operation failed. Please retry or contact support.' : error.message });
}
function roleInput(body) {
  const role = body?.role;
  const parent = body?.parentId ?? null;
  if (!ROLES.includes(role)) throw fail('Choose a valid account role');
  if (parent !== null && (typeof parent !== 'string' || !UUID.test(parent))) throw fail('Choose a valid manager');
  if (role === 'super_super_agent' && parent) throw fail('Super super agents must be at the top level');
  return { role, parent };
}
async function listAuthUsers() {
  const all = [];
  for (let page = 1; ; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const batch = data?.users || [];
    all.push(...batch);
    if (batch.length < 200) return all;
  }
}
async function listProfiles() {
  const rows = [];
  for (let offset = 0; ; offset += 200) {
    const { data, error } = await supabase.from('profiles')
      .select('id, username, display_name, referred_by_id, created_at, role, affiliate_take_rate')
      .order('id').range(offset, offset + 199);
    if (error) throw error;
    rows.push(...(data || []));
    if ((data || []).length < 200) return rows;
  }
}
async function walletSummaries(ids) {
  const map = {};
  for (let i = 0; i < ids.length; i += 100) {
    for (let from = 0; ; from += 500) {
      const { data, error } = await supabase.from('wallets')
        .select('user_id, currency, balance').in('user_id', ids.slice(i, i + 100))
        .order('id').range(from, from + 499);
      if (error) throw error;
      for (const w of data || []) {
        (map[w.user_id] ||= []).push({ currency: w.currency.toUpperCase(), balance: Number(w.balance) || 0 });
      }
      if ((data || []).length < 500) break;
    }
  }
  return map;
}
async function directory() {
  const [accounts, profiles] = await Promise.all([listAuthUsers(), listProfiles()]);
  const profileMap = new Map(profiles.map(p => [p.id, p]));
  const counts = {};
  for (const p of profiles) if (p.referred_by_id) counts[p.referred_by_id] = (counts[p.referred_by_id] || 0) + 1;
  const walletMap = await walletSummaries(accounts.map(u => u.id));
  const rows = accounts.map(u => {
    const p = profileMap.get(u.id);
    return {
      id: u.id, email: u.email || null, role: p?.role || 'regular',
      username: p?.username || null, display_name: p?.display_name || null,
      created_at: p?.created_at || u.created_at, referred_by_id: p?.referred_by_id || null,
      affiliateTakeRate: p?.affiliate_take_rate == null ? null : Number(p.affiliate_take_rate),
      affiliateTakePercent: p?.affiliate_take_rate == null ? null : Math.round(Number(p.affiliate_take_rate) * 10000) / 100,
      invitedCount: counts[u.id] || 0, wallets: walletMap[u.id] || [],
      email_confirmed: Boolean(u.email_confirmed_at), profile_exists: Boolean(p),
      is_operator: emailOf(u) === OPERATOR_EMAIL,
    };
  });
  const byId = new Map(rows.map(u => [u.id, u]));
  return rows.map(u => {
    const p = byId.get(u.referred_by_id);
    return { ...u, parent_email: p?.email || null, parent_role: p?.role || null,
      parent_display_name: p?.display_name || p?.username || null };
  }).sort((a,b) => String(b.created_at).localeCompare(String(a.created_at)));
}
adminRouter.get('/users', async (req, res) => {
  try { const users = await directory(); res.json({ users, total: users.length }); }
  catch(e) { sendError(res,e); }
});
// Operator-only ledger analytics. The database aggregates the full requested
// period, not a capped page of transactions, and never sums different currencies.
adminRouter.get('/analytics', async (req,res) => {
  try {
    const agent = req.query.agentId || null;
    const period = req.query.period || '30';
    if (agent !== null && (typeof agent !== 'string' || !UUID.test(agent))) throw fail('Select a valid agent');
    if (!['7','30','90','all'].includes(period)) throw fail('Select a valid analytics period');
    const now = new Date();
    const from = period === 'all' ? null : new Date(now.getTime() - Number(period)*86400000).toISOString();
    const {data,error} = await supabase.rpc('admin_affiliate_analytics', {
      p_actor:req.admin.id, p_agent:agent, p_from:from, p_to:now.toISOString(),
    });
    if (error) throw error;
    res.json(data);
  } catch(e) { sendError(res,e); }
});

// Platform-wide read models are only reachable through the operator guard above.
function platformPeriod(query) {
  const period = query.period ?? 'all';
  if (!['7','30','90','all'].includes(period)) throw fail('Select a valid period');
  const now = new Date();
  return {p_from:period==='all'?null:new Date(now.getTime()-Number(period)*86400000).toISOString(),p_to:now.toISOString()};
}
function pageOffset(value) {
  if (value == null) return 0;
  if (typeof value !== 'string' || !/^\d{1,7}$/.test(value)) throw fail('Invalid page');
  return Number(value);
}
function optionalFilter(value, regex) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !regex.test(value)) throw fail('Invalid filter');
  return value;
}
adminRouter.get('/overview', async (req,res) => {
  try {
    const {data,error}=await supabase.rpc('admin_platform_overview',platformPeriod(req.query));
    if(error) throw error;
    res.json(data);
  } catch(e) {sendError(res,e);}
});
adminRouter.get('/transactions', async (req,res) => {
  try {
    const {data,error}=await supabase.rpc('admin_platform_transactions',{
      ...platformPeriod(req.query),p_type:optionalFilter(req.query.type,/^[a-zA-Z0-9_-]{1,60}$/),
      p_currency:optionalFilter(req.query.currency,/^[A-Z0-9_-]{1,30}$/),
      p_user:optionalFilter(req.query.userId,UUID),p_id:optionalFilter(req.query.id,UUID),
      p_offset:pageOffset(req.query.offset),p_limit:50,
    });
    if(error) throw error;
    res.json(data);
  } catch(e) {sendError(res,e);}
});
adminRouter.get('/audit', async (req,res) => {
  try {
    const range=platformPeriod(req.query),offset=pageOffset(req.query.offset);
    let query=supabase.from('admin_agent_changes')
      .select('id,actor_id,target_id,before_role,after_role,before_parent,after_parent,before_affiliate_take_rate,after_affiliate_take_rate,affiliate_rate_changed,created_at',{count:'exact'})
      .lt('created_at',range.p_to);
    if(range.p_from) query=query.gte('created_at',range.p_from);
    const target=optionalFilter(req.query.userId,UUID);
    if(target) query=query.eq('target_id',target);
    const {data,error,count}=await query.order('created_at',{ascending:false}).order('id',{ascending:false}).range(offset,offset+49);
    if(error) throw error;
    res.json({rows:data,total:count});
  } catch(e) {sendError(res,e);}
});

adminRouter.get('/agents', async (req,res) => {
  try { res.json((await directory()).filter(u => ROLES.slice(1).includes(u.role))); }
  catch(e) { sendError(res,e); }
});
adminRouter.get('/regular-users', async (req,res) => {
  try { res.json((await directory()).filter(u => u.role === 'regular' && !u.is_operator)); }
  catch(e) { sendError(res,e); }
});
adminRouter.get('/invites/:referrerId', async (req,res) => {
  try {
    if (!UUID.test(req.params.referrerId)) throw fail('Invalid referrer');
    res.json({ referrerId:req.params.referrerId, invites:(await directory()).filter(u=>u.referred_by_id===req.params.referrerId) });
  } catch(e) { sendError(res,e); }
});

async function setProfile({ target, role, parent, actor, expectedRole, expectedParent, name = null, rate, expectedRate = null }) {
  const params = {
    p_target: target, p_role: role, p_parent: parent, p_actor: actor,
    p_expected_role: expectedRole, p_expected_parent: expectedParent, p_display_name: name,
  };
  // Keep older clients working; only mutate commission if explicitly requested.
  const { data, error } = rate === undefined
    ? await supabase.rpc('admin_set_affiliate_profile', params)
    : await supabase.rpc('admin_set_affiliate_profile_with_rate', {
        ...params, p_rate: rate, p_expected_rate: expectedRate,
      });
  if (error) throw error;
  return data;
}
async function readTarget(id) {
  if (!UUID.test(id || '')) throw fail('Invalid account ID');
  const { data, error } = await supabase.auth.admin.getUserById(id);
  if (error || !data?.user) throw fail('Account not found',404);
  if (emailOf(data.user) === OPERATOR_EMAIL) throw fail('The operator account cannot be modified');
  return data.user;
}
async function validateParent(role,parent) {
  if (!parent) return;
  const {data,error} = await supabase.from('profiles').select('role').eq('id',parent).maybeSingle();
  if (error) throw error;
  if (!data || ROLES.indexOf(data.role) <= ROLES.indexOf(role)) throw fail('Choose an existing manager of a higher tier');
}

/** Create a new real login and its affiliate profile. Existing accounts must be edited instead. */
adminRouter.post('/users', async (req,res) => {
  let newId;
  try {
    const {role,parent} = roleInput(req.body);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const name = String(req.body?.name || '').trim();
    if (role === 'regular') throw fail('Choose an agent tier for a new agent');
    const rate = req.body.affiliateTakePercent === undefined ? undefined : parseAffiliatePercent(req.body.affiliateTakePercent);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw fail('Enter a valid email address');
    if (email === OPERATOR_EMAIL) throw fail('The operator account cannot be created here');
    if (name.length < 2 || name.length > 100) throw fail('Enter a name (2–100 characters)');
    if (req.body.approved !== true) throw fail('Confirm that the company and account are approved');
    const supplied = req.body.password;
    if (supplied != null && typeof supplied !== 'string') throw fail('Invalid password');
    if (supplied && (supplied.length < 12 || Buffer.byteLength(supplied) > 72)) throw fail('Use a password of at least 12 characters and no more than 72 bytes');
    await validateParent(role,parent);
    const {data,error} = await supabase.auth.admin.createUser({
      email, password: supplied || randomBytes(32).toString('base64url') + '!Aa1',
      email_confirm: true, app_metadata: {admin_provisioned:true}, user_metadata:{display_name:name},
    });
    if (error) {
      if (error.code === 'email_exists' || error.code === 'user_already_exists' || /already (registered|exists)/i.test(error.message)) {
        throw fail('An account with this email already exists. Find it in the directory and edit its role.',409);
      }
      throw error;
    }
    newId = data?.user?.id;
    if (!newId) throw new Error('Auth did not return an account ID');
    const profile = await setProfile({target:newId,role,parent,actor:req.admin.id,expectedRole:'regular',expectedParent:null,name,rate});
    res.status(201).json({ok:true,...profile,email,requiresPasswordReset:!supplied});
  } catch(e) {
    if (newId) {
      // Do not remove an account if the SQL request succeeded but its response was lost.
      const {data:profile,error:readError} = await supabase.from('profiles').select('id').eq('id',newId).maybeSingle();
      if (!readError && !profile) {
        const {error:cleanupError} = await supabase.auth.admin.deleteUser(newId);
        if (cleanupError) console.error('[admin] new account cleanup failed',newId);
      }
    }
    sendError(res,e);
  }
});

adminRouter.patch('/users/:id', async (req,res) => {
  try {
    const {role,parent} = roleInput(req.body);
    const id = req.params.id;
    await readTarget(id);
    const expectedRole = req.body?.expectedRole;
    const expectedParent = req.body?.expectedParent ?? null;
    if (!ROLES.includes(expectedRole) || (expectedParent !== null && !UUID.test(expectedParent))) throw fail('Refresh the directory and try again');
    let rate, expectedRate;
    if (Object.prototype.hasOwnProperty.call(req.body, 'affiliateTakePercent')) {
      if (role === 'regular') throw fail('Commission settings require an agent account');
      rate = parseAffiliatePercent(req.body.affiliateTakePercent);
      expectedRate = parseExpectedRate(req.body.expectedAffiliateTakeRate);
    }
    const profile = await setProfile({target:id,role,parent,actor:req.admin.id,expectedRole,expectedParent,rate,expectedRate});
    res.json({ok:true,...profile});
  } catch(e) { sendError(res,e); }
});

// Maintain older clients while applying the same validation as the new editor.
function promote(from,to) {
  return async (req,res) => {
    try {
      const id = req.body?.targetUserId;
      await readTarget(id);
      const {data,error} = await supabase.from('profiles').select('role,referred_by_id').eq('id',id).maybeSingle();
      if (error) throw error;
      if (data?.role !== from) throw fail('Account has a different role');
      res.json({ok:true,...await setProfile({target:id,role:to,parent:data.referred_by_id,actor:req.admin.id,expectedRole:from,expectedParent:data.referred_by_id})});
    } catch(e) { sendError(res,e); }
  };
}
adminRouter.post('/promote-to-super-agent', promote('agent','super_agent'));
adminRouter.post('/promote-to-super-super-agent', promote('super_agent','super_super_agent'));


