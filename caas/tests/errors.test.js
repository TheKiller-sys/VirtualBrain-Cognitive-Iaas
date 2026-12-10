// caas/tests/errors.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

const { ApiError } = await import('../src/gateway/errors.js');

test('ApiError expone status y code', () => {
  const e = ApiError.unauthorized('nope');
  assert.equal(e.status, 401);
  assert.equal(e.code, 'unauthorized');
  assert.equal(e.message, 'nope');
});

test('quota es 402', () => {
  assert.equal(ApiError.paymentRequired().status, 402);
});

test('rate limit es 429', () => {
  assert.equal(ApiError.tooMany().status, 429);
});

test('details se preserva', () => {
  const e = new ApiError(402, 'quota_exceeded', 'agotado', { limit: 100 });
  assert.deepEqual(e.details, { limit: 100 });
});
