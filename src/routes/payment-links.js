import { Router } from 'express';
import { denySimulatedLedger, liveMoonPayConfigured } from '../lib/ledger-mode.js';
import { getFeeRate } from '../lib/fee.js';
import { supabase } from '../db.js';
import { generatePaymentLinkToken, getActivePaymentLinkByToken } from '../lib/payment-link.js';
import { simulatePublicPaymentLinkPay } from '../lib/public-payment-link-pay.js';

export const paymentLinksRouter = Router();

const COMMISSION_ROLES = new Set(['agent', 'super_agent', 'super_super_agent', 'admin']);
const PAYMENT_LINK_OWNER_ROLES = new Set(['regular', 'agent', 'super_agent', 'super_super_agent', 'admin']);

async function assertCanManagePaymentLinks(userId) {
  const { data: profile, error } = await supabase.from('profiles').select('role').eq('id', userId).maybeSingle();
  if (error) throw error;
  const role = profile?.role || 'regular';
  if (!PAYMENT_LINK_OWNER_ROLES.has(role)) {
    throw new Error('Your account type cannot manage payment links');
  }
  return role;
}

/** Guest checkout ledger configuration; provider checkout pricing is separate. */
function guestFeePreview(role) {
  const providerHandlesEcosystemFee = ['true','1'].includes(process.env.MOONPAY_USE_ECOSYSTEM_FEE);
  const platformReceivesMoonPay = ['true','1'].includes(process.env.PLATFORM_RECEIVES_MOONPAY);
  return {
    ledgerFeePercent: providerHandlesEcosystemFee ? 0 : Math.round(getFeeRate() * 1e8) / 1e6,
    providerHandlesEcosystemFee,
    liveCheckoutConfigured: liveMoonPayConfigured() && !platformReceivesMoonPay,
    canSetAgentCommission: COMMISSION_ROLES.has(role),
    maxAgentCommissionPercent: 6,
    additiveSystemFeePercent: 4,
    // Direct-to-wallet MoonPay cannot distribute this invoice's system share.
    additiveLiveCheckoutConfigured: false,
  };
}

/** Authenticated, own-account tools for the two management workspaces. */
paymentLinksRouter.get('/fee-preview', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) return res.status(401).json({ error: 'Missing X-User-Id' });
    const role = await assertCanManagePaymentLinks(userId);
    res.set('Cache-Control', 'private, no-store').json(guestFeePreview(role));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

paymentLinksRouter.get('/history', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) return res.status(401).json({ error: 'Missing X-User-Id' });
    await assertCanManagePaymentLinks(userId);
    const page = req.query.page ?? '0';
    if (typeof page !== 'string' || !/^\d{1,5}$/.test(page)) return res.status(400).json({ error: 'Invalid page' });
    const offset = Number(page) * 50;
    const { data, error, count } = await supabase.from('payment_links')
      .select('id, token, title, currency, amount, active, created_at, agent_fee_bps, system_fee_bps, agent_fee_amount, system_fee_amount, total_amount', { count: 'exact' })
      .eq('agent_user_id', userId).order('created_at', { ascending: false }).order('id', { ascending: false }).range(offset, offset + 49);
    if (error) throw error;
    res.set('Cache-Control', 'no-store').json({ rows: data || [], total: count || 0 });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

paymentLinksRouter.patch('/:id/deactivate', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) return res.status(401).json({ error: 'Missing X-User-Id' });
    await assertCanManagePaymentLinks(userId);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) return res.status(400).json({ error: 'Invalid link' });
    const { data, error } = await supabase.from('payment_links').update({ active: false })
      .eq('agent_user_id', userId).eq('id', req.params.id).select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Payment link not found' });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** POST /api/payment-links — create link */
paymentLinksRouter.post('/', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) return res.status(401).json({ error: 'Missing X-User-Id' });
    const role = await assertCanManagePaymentLinks(userId);

    const { currency = 'USDT', amount, title, agentFeePercent } = req.body || {};
    const code = String(currency || 'USDT').toUpperCase();
    if (!['USDT', 'USDC', 'BTC', 'ETH'].includes(code)) return res.status(400).json({ error: 'Unsupported currency' });
    const token = generatePaymentLinkToken();
    const amountNum = ['number','string'].includes(typeof amount) && String(amount).trim() !== '' ? Number(amount) : null;
    if (amountNum == null || !Number.isFinite(amountNum) || amountNum <= 0) {
      return res.status(400).json({ error: 'Amount is required and must be greater than 0' });
    }

    let agentFeeBps = null;
    if (agentFeePercent !== undefined) {
      if (!COMMISSION_ROLES.has(role)) return res.status(403).json({ error: 'Only agents and higher roles can set a link commission' });
      if (!['string','number'].includes(typeof agentFeePercent) || !/^\d+(?:\.\d{1,2})?$/.test(String(agentFeePercent)) ||
          !Number.isFinite(Number(agentFeePercent)) || Number(agentFeePercent)<0 || Number(agentFeePercent)>6) {
        return res.status(400).json({ error: 'Agent commission must be between 0 and 6% (up to two decimal places)' });
      }
      agentFeeBps = Math.round(Number(agentFeePercent)*100);
      if (amountNum < 1e-8 || amountNum > 1e7 || Number(amountNum.toFixed(8))!==amountNum)
        return res.status(400).json({ error: 'Amount must be between 0.00000001 and 10000000, with up to eight decimal places' });
    }
    const { data: row, error } = await supabase.rpc('create_payment_link_v2', {
      p_owner: userId, p_token: token, p_currency: code, p_amount: amount,
      p_title: title ? String(title).slice(0,120) : null, p_agent_fee_bps: agentFeeBps,
    });
    if (error) throw error;
    res.status(201).json(row);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** GET /api/payment-links — list my links */
paymentLinksRouter.get('/', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) return res.status(401).json({ error: 'Missing X-User-Id' });
    await assertCanManagePaymentLinks(userId);

    const { data, error } = await supabase
      .from('payment_links')
      .select('id, token, title, currency, amount, active, created_at, agent_fee_bps, system_fee_bps, agent_fee_amount, system_fee_amount, total_amount')
      .eq('agent_user_id', userId)
      .eq('active', true)
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json(data || []);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** POST /api/payment-links/public/:token/simulate-pay — no auth; demo pay + deactivate link */
paymentLinksRouter.post('/public/:token/simulate-pay', denySimulatedLedger, async (req, res) => {
  try {
    const result = await simulatePublicPaymentLinkPay(req.params.token, req.body || {});
    res.status(201).json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** GET /api/payment-links/public/:token — no auth; for pay page */
paymentLinksRouter.get('/public/:token', async (req, res) => {
  try {
    const link = await getActivePaymentLinkByToken(req.params.token);
    if (!link) return res.status(404).json({ error: 'Link not found' });

    const { data: cw } = await supabase
      .from('coinbase_wallets')
      .select('default_address, delivery_address')
      .eq('user_id', link.agent_user_id)
      .maybeSingle();

    const depositAddress = cw?.delivery_address || cw?.default_address || null;
    const fees = guestFeePreview();
    const additive = link.agent_fee_bps != null && link.system_fee_bps != null;

    res.json({
      title: link.title,
      currency: link.currency,
      amount: link.amount != null ? Number(link.amount) : null,
      depositAddress,
      agentUserId: link.agent_user_id,
      // Legacy fields contain no private affiliate or manager rates.
      feeBasePercent: additive ? Number(link.system_fee_bps)/100 : fees.ledgerFeePercent,
      earnPercent: additive ? Number(link.agent_fee_bps)/100 : 0,
      ledgerFeePercent: additive ? Number(link.system_fee_bps)/100 : fees.ledgerFeePercent,
      providerHandlesEcosystemFee: !additive && fees.providerHandlesEcosystemFee,
      paymentModel: additive ? 'additive' : 'legacy',
      ...(additive ? {
        agentFeePercent: Number(link.agent_fee_bps)/100, systemFeePercent: Number(link.system_fee_bps)/100,
        agentFeeAmount: Number(link.agent_fee_amount), systemFeeAmount: Number(link.system_fee_amount),
        totalAmount: Number(link.total_amount), liveCheckoutConfigured: false,
      } : { liveCheckoutConfigured: fees.liveCheckoutConfigured }),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
