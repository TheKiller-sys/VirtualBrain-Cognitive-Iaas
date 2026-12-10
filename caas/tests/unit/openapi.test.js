// caas/tests/unit/openapi.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSpec } from '../../src/api/v1/openapi.js';

test('spec es OpenAPI 3.0.3 válido en lo esencial', () => {
  const spec = buildSpec();
  assert.equal(spec.openapi, '3.0.3');
  assert.ok(spec.info.title);
  assert.ok(spec.paths);
  assert.ok(spec.components.securitySchemes.bearerAuth);
  assert.ok(spec.components.securitySchemes.apiKeyAuth);
});

test('documenta los endpoints de todas las fases', () => {
  const paths = Object.keys(buildSpec().paths);
  const required = [
    '/auth/register',
    '/auth/login',
    '/chat',
    '/sessions',
    '/memory',
    '/identity',
    '/language/generate',
    '/symbols/extract',
    '/rules/extract',
    '/train/corpus',
    '/tools/execute',
    '/autonomy',
    '/byok',
    '/admin/usage',
    '/users',
    '/audit',
    '/backups',
  ];
  for (const p of required) {
    assert.ok(paths.includes(p), `falta documentar ${p}`);
  }
  assert.ok(paths.length >= 40, `esperaba 40+ paths, hay ${paths.length}`);
});

test('cada operación tiene summary y tags', () => {
  for (const [path, ops] of Object.entries(buildSpec().paths)) {
    for (const [method, operation] of Object.entries(ops)) {
      assert.ok(operation.summary, `${method} ${path} sin summary`);
      assert.ok(Array.isArray(operation.tags) && operation.tags.length, `${method} ${path} sin tags`);
    }
  }
});

test('rutas públicas no exigen seguridad', () => {
  const spec = buildSpec();
  assert.equal(spec.paths['/auth/register'].post.security, undefined);
  assert.equal(spec.paths['/auth/login'].post.security, undefined);
  assert.ok(Array.isArray(spec.paths['/chat'].post.security));
});
