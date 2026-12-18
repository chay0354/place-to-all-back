/** Hosted builds must never credit via demo endpoints. Local development remains available. */
export function allowSimulatedLedger(env = process.env) {
  return env.NODE_ENV !== 'production' && env.VERCEL !== '1' && !env.VERCEL_ENV;
}
export function denySimulatedLedger(req, res, next) {
  if (allowSimulatedLedger()) return next();
  return res.status(403).json({ error: 'Simulated ledger transactions are disabled. Use a verified payment provider.' });
}

export function liveMoonPayConfigured(env = process.env) {
  const key = env.MOONPAY_PUBLISHABLE_KEY || env.MOONPAY_API_KEY || '';
  return !['true','1'].includes(String(env.MOONPAY_SANDBOX).toLowerCase()) &&
    !!key && !/^pk_test_/i.test(key) && !!env.MOONPAY_SECRET_KEY && !/^sk_test_/i.test(env.MOONPAY_SECRET_KEY) && !!env.MOONPAY_WEBHOOK_KEY;
}
export function liveRapydConfigured(env = process.env) {
  return ['false','0'].includes(String(env.RAPYD_SANDBOX).toLowerCase()) &&
    !!env.RAPYD_ACCESS_KEY && !!env.RAPYD_SECRET_KEY && !!env.RAPYD_WEBHOOK_URL && !['true','1'].includes(String(env.COINBASE_SANDBOX).toLowerCase());
}
