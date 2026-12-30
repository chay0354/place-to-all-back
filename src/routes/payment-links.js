import { Router } from 'express';
import { denySimulatedLedger } from '../lib/ledger-mode.js';
import { createPaymentLinkWorkspaceRouter,guestFeePreview } from './payment-link-workspaces.js';
import { supabase } from '../db.js';
import { getActivePaymentLinkByToken } from '../lib/payment-link.js';
import { simulatePublicPaymentLinkPay } from '../lib/public-payment-link-pay.js';

export const paymentLinksRouter = Router();

// Personal wallet endpoints never accept a configurable commission. Public guest checkout remains separate.
paymentLinksRouter.use(createPaymentLinkWorkspaceRouter({scope:'wallet'}));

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
    const commissionLink = link.agent_fee_bps != null && link.system_fee_bps != null;
    const deducted = commissionLink && link.commission_mode === 'deducted';

    res.json({
      title: link.title,
      currency: link.currency,
      amount: link.amount != null ? Number(link.amount) : null,
      depositAddress,
      agentUserId: link.agent_user_id,
      // Legacy fields contain no private affiliate or manager rates.
      feeBasePercent: commissionLink ? Number(link.system_fee_bps)/100 : fees.ledgerFeePercent,
      earnPercent: commissionLink ? Number(link.agent_fee_bps)/100 : 0,
      ledgerFeePercent: commissionLink ? Number(link.system_fee_bps)/100 : fees.ledgerFeePercent,
      providerHandlesEcosystemFee: !commissionLink && fees.providerHandlesEcosystemFee,
      paymentModel: commissionLink ? (deducted ? 'deducted' : 'additive') : 'legacy',
      ...(commissionLink ? {
        agentFeePercent: Number(link.agent_fee_bps)/100, systemFeePercent: Number(link.system_fee_bps)/100,
        agentFeeAmount: Number(link.agent_fee_amount), systemFeeAmount: Number(link.system_fee_amount),
        totalAmount: Number(link.total_amount), recipientAmount: Number(link.recipient_amount ?? link.amount), liveCheckoutConfigured: false,
      } : { liveCheckoutConfigured: fees.liveCheckoutConfigured }),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

