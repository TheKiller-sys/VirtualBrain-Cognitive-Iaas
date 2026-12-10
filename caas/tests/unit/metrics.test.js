// caas/tests/unit/metrics.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRoute, registry, httpRequestsTotal } from '../../src/utils/metrics.js';

test('normalizeRoute colapsa UUIDs', () => {
  const req = {
    originalUrl: '/v1/sessions/3f2b8c1a-9d4e-4a5b-8c6d-1e2f3a4b5c6d/messages?limit=10',
    path: '/v1/sessions/x/messages',
  };
  assert.equal(normalizeRoute(req), '/v1/sessions/:id/messages');
});

test('normalizeRoute colapsa números', () => {
  const req = { originalUrl: '/v1/users/42/keys/7', path: '/v1/users/42/keys/7' };
  assert.equal(normalizeRoute(req), '/v1/users/:n/keys/:n');
});

test('normalizeRoute usa route.path cuando existe', () => {
  const req = { route: { path: '/:id' }, baseUrl: '/v1/sessions', originalUrl: '/v1/sessions/abc' };
  assert.equal(normalizeRoute(req), '/v1/sessions/:id');
});

test('registry expone métricas en formato prometheus', async () => {
  httpRequestsTotal.inc({ method: 'GET', route: '/test', status: '200' });
  const text = await registry.metrics();
  assert.match(text, /cerebro_http_requests_total/);
  assert.match(text, /service="cerebro-caas"/);
});
