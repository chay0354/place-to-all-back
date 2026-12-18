// The existing affiliate model uses a decimal rate: 4% = 0.04.
export const DEFAULT_AFFILIATE_PERCENT = 4;
export const MAX_AFFILIATE_PERCENT = 6;

export function parseAffiliatePercent(value) {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) ||
      value < 0 || value > MAX_AFFILIATE_PERCENT ||
      Math.abs(value * 100 - Math.round(value * 100)) > 1e-8) {
    throw Object.assign(new Error('Commission must be between 0 and 6%, with up to two decimal places'), { status: 400 });
  }
  return Math.round(value * 100) / 10000;
}

export function parseExpectedRate(value) {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 0.06) {
    throw Object.assign(new Error('Refresh the directory before changing the commission'), { status: 400 });
  }
  return value;
}

// Preserve a zero rate rather than treating it as an unset default.
export function normalizeTierRate(value, fallback = 0.04) {
  const n = value == null || value === '' ? fallback : Number(value);
  return Math.min(0.06, Math.max(0, Number.isFinite(n) ? n : fallback));
}
