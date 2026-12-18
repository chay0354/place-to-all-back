import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAffiliatePercent, parseExpectedRate, normalizeTierRate } from '../src/lib/admin-commission.js';

test('commission percentage is stored as canonical decimal, including zero and default', () => {
  for (const [percent, expected] of [[0,0],[4,0.04],[2.75,0.0275],[6,0.06],[null,null]]) {
    assert.equal(parseAffiliatePercent(percent),expected);
  }
});
test('reject invalid, nonnumeric and overprecision values', () => {
  for (const percent of [-1,6.01,3.001,NaN,Infinity,'4','',false,undefined,{}]) {
    assert.throws(()=>parseAffiliatePercent(percent),{status:400});
  }
});
test('expected raw rate is validated, default and zero remain distinct', () => {
  assert.equal(parseExpectedRate(null),null);
  assert.equal(parseExpectedRate(0),0);
  assert.equal(parseExpectedRate(0.03455),0.03455);
  for (const rate of [undefined,'0.04',-1,0.07]) assert.throws(()=>parseExpectedRate(rate),{status:400});
});
test('commission calculation preserves zero, custom decimals and bounds', () => {
  assert.equal(normalizeTierRate(0),0);
  assert.equal(normalizeTierRate('0'),0);
  assert.equal(normalizeTierRate(0.0275),0.0275);
  assert.equal(normalizeTierRate(null),0.04);
  assert.equal(normalizeTierRate(0.2),0.06);
});
