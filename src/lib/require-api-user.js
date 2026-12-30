/** Public API paths are an explicit allowlist. All other API routes require a verified user. */
export function publicApiRequest(method, rawPath) {
  const m = String(method).toUpperCase();
  const p = String(rawPath).toLowerCase().replace(/\/+$/, '');
  const read = m === 'GET' || m === 'HEAD';
  if (read && [
    '/api/coinbase/price', '/api/coinbase/quote/buy', '/api/coinbase/quote/sell',
    '/api/coinbase/currencies', '/api/coinbase/currencies/buy', '/api/coinbase/market-overview',
    '/api/auth/referral-preview', '/api/moonpay/payment-link-url',
  ].includes(p)) return true;
  if (read && /^\/api\/payment-links\/public\/[^/]+$/.test(p)) return true;
  if (m === 'POST' && [
    '/api/auth/agent-application', '/api/auth/confirm-email',
    '/api/moonpay/webhook', '/api/cards/webhook/reap', '/api/rapyd/webhook',
  ].includes(p)) return true;
  if (m === 'POST' && /^\/api\/payment-links\/public\/[^/]+\/simulate-pay$/.test(p)) return true;
  // Separate operator and system-secret guards protect these routers.
  if (/^\/api\/(?:admin|system)(?:\/|$)/.test(p)) return true;
  return false;
}

export function createRequireApiUser(auth, verifyMfa) {
  return async function requireApiUser(req, res, next) {
    if (!/^\/api(?:\/|$)/i.test(req.path) || publicApiRequest(req.method, req.path)) return next();
    res.set('Cache-Control', 'private, no-store');
    const token = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '')?.[1];
    if (!token) return res.status(401).json({ error: 'Authentication required' });
    try {
      const { data, error } = await auth.getUser(token);
      const user = data?.user;
      if (error || !user?.id) return res.status(401).json({ error: 'Invalid or expired session' });
      const claimedId = req.get('x-user-id');
      if (claimedId && claimedId !== user.id) return res.status(403).json({ error: 'Session does not match request' });
      // Legacy handlers consume X-User-Id. Only a verified identity may reach them.
      req.headers['x-user-id'] = user.id;
      req.authUser = user;
      req.authToken = token;
      if (verifyMfa && !(await verifyMfa(req, token, user))) {
        return res.status(403).json({ error: 'Email verification required', code: 'EMAIL_MFA_REQUIRED' });
      }
      next();
    } catch {
      res.status(503).json({ error: 'Unable to verify session' });
    }
  };
}

