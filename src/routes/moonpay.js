/**
 * MoonPay: get signed buy URL and webhook to credit user ledger when payment completes.
 */

import { verifyMoonPaySignature } from '../lib/webhook-verification.js';
import { allowSimulatedLedger, liveMoonPayConfigured } from '../lib/ledger-mode.js';
import { Router } from 'express';
import { getSignedMoonPayUrl, isEvmCurrency, getMoonPayFixedWalletForCurrency } from '../lib/moonpay.js';
import { applyFee, resolveAdminFeeRecipientUserId } from '../lib/fee.js';
import { splitAndSendEth } from '../lib/send-eth.js';
import { supabase } from '../db.js';
import { getActivePaymentLinkByToken, getPaymentLinkByToken } from '../lib/payment-link.js';
import { getPublicFrontendOrigin } from '../lib/public-frontend-url.js';
import { moonpayAttemptState } from '../lib/payment-link-workspaces.js';

const platformReceivesMoonPay = () =>
  process.env.PLATFORM_RECEIVES_MOONPAY === 'true' || process.env.PLATFORM_RECEIVES_MOONPAY === '1';

/** Marks a MoonPay checkout as belonging to a payment link so the webhook can close that link. */
const PAYMENT_LINK_REF_PREFIX = 'paylink:';

export const moonpayRouter = Router();

/**
 * GET /api/moonpay/url?currencyCode=eth&baseCurrencyCode=usd&baseCurrencyAmount=50&quoteCurrencyAmount=0.01&lockAmount
 * Returns signed MoonPay URL. Pass quoteCurrencyAmount (crypto from your Amount field) and baseCurrencyAmount (USD);
 * lockAmount=true (default) maps to MoonPay’s lockAmount so the fiat amount cannot be changed in the widget.
 */
moonpayRouter.get('/url', async (req, res) => {
  try {
    if (!allowSimulatedLedger() && (!liveMoonPayConfigured() || platformReceivesMoonPay())) return res.status(503).json({ error: 'Live MoonPay checkout is not configured. No payment was initiated.' });
    const userId = req.headers['x-user-id'];
    if (!userId) return res.status(401).json({ error: 'Missing X-User-Id' });

    const currencyCode = (req.query.currencyCode || req.query.currency || 'eth').toString().toLowerCase();
    const fixedWallet = getMoonPayFixedWalletForCurrency(currencyCode);

    const { data: row } = await supabase
      .from('coinbase_wallets')
      .select('wallet_id, default_address, delivery_address')
      .eq('user_id', userId)
      .maybeSingle();

    const userAddress = row?.delivery_address || row?.default_address || row?.wallet_id;
    if (isEvmCurrency(currencyCode) && !fixedWallet) {
      if (!userAddress || !String(userAddress).startsWith('0x')) {
        return res.status(400).json({
          error: 'No wallet address. Create a wallet first (e.g. visit dashboard or POST /api/coinbase/wallet).',
        });
      }
    }

    const redirectUrl = `${getPublicFrontendOrigin(req)}/dashboard?moonpay=success`;

    const baseCurrencyAmount = req.query.baseCurrencyAmount != null ? Number(req.query.baseCurrencyAmount) : null;
    const quoteCurrencyAmount = req.query.quoteCurrencyAmount != null ? Number(req.query.quoteCurrencyAmount) : null;
    const amountLocked = req.query.lockAmount !== 'false' && req.query.lockAmount !== '0';

    if (!(quoteCurrencyAmount > 0) || !(baseCurrencyAmount > 0)) {
      return res.status(400).json({
        error: 'Enter an Amount on the buy page (greater than 0) so MoonPay can use your crypto quantity and USD estimate.',
      });
    }

    const platformWallet = process.env.PLATFORM_WALLET_ADDRESS;
    const evmRecipient =
      isEvmCurrency(currencyCode) && userAddress && String(userAddress).startsWith('0x') ? userAddress : undefined;
    const walletAddress =
      fixedWallet ||
      (platformReceivesMoonPay() && platformWallet && String(platformWallet).startsWith('0x') ? platformWallet : undefined) ||
      evmRecipient;

    const url = getSignedMoonPayUrl({
      walletAddress,
      currencyCode: (req.query.currencyCode || req.query.currency || 'eth').toString().toLowerCase(),
      baseCurrencyCode: (req.query.baseCurrencyCode || 'usd').toString().toLowerCase(),
      baseCurrencyAmount,
      quoteCurrencyAmount,
      lockAmount: amountLocked,
      redirectUrl,
      externalCustomerId: userId,
    });

    res.json({ url });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * GET /api/moonpay/payment-link-url?token=...&baseCurrencyAmount=50
 * Public (no auth). Opens MoonPay so the payer can buy crypto sent to the **recipient’s** wallet;
 * externalCustomerId is the link owner so the webhook credits the correct ledger user.
 */
moonpayRouter.get('/payment-link-url', async (req, res) => {
  try {
    if (!allowSimulatedLedger() && (!liveMoonPayConfigured() || platformReceivesMoonPay())) return res.status(503).json({ error: 'Live MoonPay checkout is not configured. No payment was initiated.' });
    const linkToken = (req.query.token || '').toString().trim();
    if (!linkToken) return res.status(400).json({ error: 'Missing payment link token' });

    const link = await getActivePaymentLinkByToken(linkToken);
    if (!link) return res.status(404).json({ error: 'Payment link not found or already used' });
    if (link.agent_fee_bps != null) return res.status(503).json({ error: 'Live commission payment settlement is not configured. No payment was initiated.' });

    const currencyRaw = String(link.currency || 'usdt').toLowerCase();
    const fixedWallet = getMoonPayFixedWalletForCurrency(currencyRaw);

    const { data: row } = await supabase
      .from('coinbase_wallets')
      .select('wallet_id, default_address, delivery_address')
      .eq('user_id', link.agent_user_id)
      .maybeSingle();

    const recipientAddress = row?.delivery_address || row?.default_address || row?.wallet_id;
    if (isEvmCurrency(currencyRaw) && !fixedWallet) {
      if (!recipientAddress || !String(recipientAddress).startsWith('0x')) {
        return res.status(400).json({
          error:
            'The recipient has no on-chain wallet yet. They need to create a wallet in the app (or set a delivery address) before MoonPay can send EVM assets here.',
        });
      }
    }

    const redirectUrl = `${getPublicFrontendOrigin(req)}/pay/${encodeURIComponent(linkToken)}?moonpay=return`;

    const baseCurrencyAmount = req.query.baseCurrencyAmount != null ? Number(req.query.baseCurrencyAmount) : null;
    const quoteCurrencyAmount = req.query.quoteCurrencyAmount != null ? Number(req.query.quoteCurrencyAmount) : null;
    const amountLocked = req.query.lockAmount !== 'false' && req.query.lockAmount !== '0';

    if (!(quoteCurrencyAmount > 0) || !(baseCurrencyAmount > 0)) {
      return res.status(400).json({
        error: 'Enter a valid payment amount so MoonPay can lock the crypto quantity and USD estimate.',
      });
    }

    // Fixed requests must use their stored crypto amount; do not sign an editable amount.
    if (link.amount != null && Number(link.amount) > 0 &&
        (!amountLocked || Math.abs(quoteCurrencyAmount-Number(link.amount)) > Math.max(1e-12,Number(link.amount)*1e-12))) {
      return res.status(400).json({error:'The checkout amount must match this payment request.'});
    }

    const platformWallet = process.env.PLATFORM_WALLET_ADDRESS;
    const evmRecipient =
      isEvmCurrency(currencyRaw) && recipientAddress && String(recipientAddress).startsWith('0x')
        ? recipientAddress
        : undefined;
    const walletAddress =
      fixedWallet ||
      (platformReceivesMoonPay() && platformWallet && String(platformWallet).startsWith('0x') ? platformWallet : undefined) ||
      evmRecipient;

    const url = getSignedMoonPayUrl({
      walletAddress,
      currencyCode: currencyRaw,
      baseCurrencyCode: 'usd',
      baseCurrencyAmount,
      quoteCurrencyAmount,
      lockAmount: amountLocked,
      redirectUrl,
      externalCustomerId: link.agent_user_id,
      externalTransactionId: `${PAYMENT_LINK_REF_PREFIX}${link.token}`,
    });

    // A created checkout URL is not proof of payment. Record it separately from provider events.
    if (liveMoonPayConfigured() && !platformReceivesMoonPay()) {
      const {error:trackingError}=await supabase.from('payment_links').update({checkout_started_at:new Date().toISOString()}).eq('id',link.id).eq('active',true);
      if(trackingError)console.error('[payment-link] checkout tracking unavailable',trackingError.code);
    }
    res.set('Cache-Control','no-store');
    res.json({ url });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * POST /api/moonpay/webhook
 * MoonPay calls this when a buy transaction is updated. When status is "completed", we credit the user's ledger
 * so the dashboard portfolio shows the balance. Configure this URL in MoonPay Dashboard > Webhooks.
 */
moonpayRouter.post('/webhook', async (req, res) => {
  try {
    const webhookKey = process.env.MOONPAY_WEBHOOK_KEY;
    if (!webhookKey) return res.status(503).json({ error: 'Webhook verification is not configured' });
    if (!verifyMoonPaySignature(req.rawBody, req.headers['moonpay-signature-v2'], webhookKey)) {
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }
    if (!allowSimulatedLedger() && (!liveMoonPayConfigured() || platformReceivesMoonPay())) {
      return res.status(503).json({ error: 'Live payment settlement is not configured' });
    }
    const { type, data, externalCustomerId } = req.body || {};
    if (!allowSimulatedLedger() && (data?.isTest === true || data?.isSandbox === true)) {
      return res.status(400).json({ error: 'Sandbox payment cannot credit the production ledger' });
    }
    const userId = externalCustomerId || data?.externalCustomerId;
    if (!userId) {
      return res.status(400).json({ error: 'Missing externalCustomerId' });
    }

    if (type !== 'transaction_updated' && type !== 'transaction_created') {
      return res.status(200).json({ received: true });
    }

    const rawCode = (data?.currency?.code || '').toUpperCase();
    const currencyCode = rawCode.replace(/_BASE$/, '') || rawCode;
    const amount = Number(data?.quoteCurrencyAmount);
    const moonpayTxId = data?.id;

    const externalRef = String(data?.externalTransactionId || req.body?.externalTransactionId || '');
    const paymentLinkToken = externalRef.startsWith(PAYMENT_LINK_REF_PREFIX)
      ? externalRef.slice(PAYMENT_LINK_REF_PREFIX.length)
      : '';
    const storedPaymentLink = paymentLinkToken ? await getPaymentLinkByToken(paymentLinkToken) : null;
    if (paymentLinkToken && (!storedPaymentLink || storedPaymentLink.agent_user_id !== userId)) return res.status(400).json({ error: 'Invalid payment link recipient' });
    // An additive invoice must never fall through to legacy direct-wallet settlement.
    if (storedPaymentLink?.agent_fee_bps != null) return res.status(503).json({ error: 'Commission payment settlement is not configured; no ledger credit issued' });
    // Keep the original link reference even if the creator closed or replaced it after checkout.
    const paymentLink = storedPaymentLink;
    const attemptState=moonpayAttemptState(data?.status);
    if (paymentLink && attemptState && typeof moonpayTxId==='string' && moonpayTxId.length<=200 &&
        liveMoonPayConfigured() && !platformReceivesMoonPay() && data?.isTest!==true && data?.isSandbox!==true &&
        (attemptState!=='completed' || (currencyCode && Number.isFinite(amount) && amount>0))) {
      try {
        const {error:trackingError}=await supabase.rpc('record_payment_link_moonpay_event',{
          p_link:paymentLink.id,p_transaction:moonpayTxId,p_state:attemptState,
          p_quote_amount:Number.isFinite(amount)&&amount>0?amount:null,p_currency:currencyCode||null,
        });
        if(trackingError)console.error('[payment-link] provider event tracking unavailable',trackingError.code);
      }catch(e){console.error('[payment-link] provider event tracking failed');}
    }
    // Noncompleted callbacks only update progress. No ledger settlement is performed.
    if (data?.status !== 'completed') return res.status(200).json({received:true});


    if (!currencyCode || !(amount > 0) || !moonpayTxId) {
      return res.status(400).json({ error: 'Missing currency, amount, or transaction id' });
    }

    const { data: dupRows } = await supabase
      .from('transactions')
      .select('id')
      .eq('type', 'buy')
      .contains('metadata', { moonpay_transaction_id: moonpayTxId })
      .limit(1);

    if (dupRows?.length > 0) {
      return res.status(200).json({ received: true, duplicate: true });
    }

    const useMoonPayEcosystemFee = process.env.MOONPAY_USE_ECOSYSTEM_FEE === 'true' || process.env.MOONPAY_USE_ECOSYSTEM_FEE === '1';
    const { netAmount, feeAmount } = useMoonPayEcosystemFee ? { netAmount: amount, feeAmount: 0 } : applyFee(amount);

    const feeCollectionAddress = process.env.FEE_COLLECTION_ADDRESS;
    const isEth = (currencyCode || '').toUpperCase() === 'ETH';
    if (platformReceivesMoonPay() && isEth && feeCollectionAddress && String(feeCollectionAddress).startsWith('0x')) {
      const { data: coinbaseRow } = await supabase
        .from('coinbase_wallets')
        .select('delivery_address, default_address, wallet_id')
        .eq('user_id', userId)
        .maybeSingle();
      const userAddress = coinbaseRow?.delivery_address || coinbaseRow?.default_address || coinbaseRow?.wallet_id;
      if (userAddress && String(userAddress).startsWith('0x')) {
        const sendResult = await splitAndSendEth(userAddress, feeCollectionAddress, amount);
        if (!sendResult.ok) throw new Error('On-chain settlement failed; no ledger credit was issued');
      }
    }

    const { data: authUser, error: authError } = await supabase.auth.admin.getUserById(userId);
    if (authError || !authUser?.user) return res.status(400).json({ error: 'Payment recipient not found' });
    const feeUserId = feeAmount > 0 ? await resolveAdminFeeRecipientUserId() : null;
    const { data: settlement, error: settlementError } = await supabase.rpc('settle_verified_moonpay', {
      p_transaction_id: String(moonpayTxId),
      p_user_id: userId,
      p_currency: currencyCode,
      p_net: netAmount,
      p_fee: feeAmount,
      p_fee_user: feeUserId,
      p_link_id: paymentLink?.id || null,
    });
    if (settlementError) throw settlementError;
    if (settlement?.duplicate) return res.status(200).json({ received: true, duplicate: true });
    if (!settlement?.credited) throw new Error('Payment was not settled');

    console.log('[MoonPay webhook] Credited', netAmount, currencyCode, feeAmount ? `(fee ${feeAmount})` : '', 'for user', userId);
    res.status(200).json({ received: true, credited: true });
  } catch (e) {
    console.error('[MoonPay webhook]', e);
    res.status(500).json({ error: e.message });
  }
});

