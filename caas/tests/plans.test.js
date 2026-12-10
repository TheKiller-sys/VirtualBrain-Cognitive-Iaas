// caas/tests/plans.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'test_secret_at_least_16_chars';
process.env.BYOK_MASTER_KEY = 'a'.repeat(64);

const { PLANS, getPlan } = await import('../src/config/plans.js');

test('4 planes definidos', () => {
  assert.deepEqual(Object.keys(PLANS).sort(), ['enterprise', 'free', 'pro', 'starter']);
});

test('getPlan devuelve free por defecto', () => {
  assert.equal(getPlan('inexistente').name, 'free');
});

test('límites crecientes por plan', () => {
  assert.ok(PLANS.free.limit < PLANS.starter.limit);
  assert.ok(PLANS.starter.limit < PLANS.pro.limit);
  assert.ok(PLANS.pro.limit < PLANS.enterprise.limit);
});

test('enterprise es efectivamente ilimitado', () => {
  assert.equal(PLANS.enterprise.limit, Number.MAX_SAFE_INTEGER);
});
