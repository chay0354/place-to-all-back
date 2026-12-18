import crypto from 'node:crypto';

/** MoonPay V2 signs the timestamp, a dot, and the original request bytes. */
export function verifyMoonPaySignature(raw, header, secret) {
  if (!Buffer.isBuffer(raw) || typeof header !== 'string' || !secret) return false;
  const parts = Object.fromEntries(header.split(',').map(part => part.trim().split('=')));
  if (!/^\d{10,13}$/.test(parts.t || '') || !/^[a-f0-9]{64}$/i.test(parts.s || '')) return false;
  const expected = crypto.createHmac('sha256', secret).update(parts.t + '.').update(raw).digest();
  return crypto.timingSafeEqual(Buffer.from(parts.s,'hex'), expected);
}

export function matchesWebhookSecret(header, secret) {
  if (typeof header !== 'string' || typeof secret !== 'string' || !secret) return false;
  const a = Buffer.from(header), b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a,b);
}
