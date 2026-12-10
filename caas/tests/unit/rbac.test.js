// caas/tests/unit/rbac.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasPermission, rank, PERMISSIONS, ROLES } from '../../src/gateway/rbac.js';

test('jerarquía de roles es estricta', () => {
  assert.ok(rank('owner') > rank('admin'));
  assert.ok(rank('admin') > rank('member'));
  assert.ok(rank('member') > rank('viewer'));
  assert.equal(rank('inexistente'), 0);
});

test('owner tiene todos los permisos', () => {
  for (const perm of Object.keys(PERMISSIONS)) {
    assert.equal(hasPermission('owner', perm), true, `owner debería tener ${perm}`);
  }
});

test('viewer solo lee', () => {
  assert.equal(hasPermission('viewer', 'brain:read'), true);
  assert.equal(hasPermission('viewer', 'brain:write'), false);
  assert.equal(hasPermission('viewer', 'users:read'), false);
  assert.equal(hasPermission('viewer', 'backup:run'), false);
});

test('member escribe cerebro pero no gestiona usuarios', () => {
  assert.equal(hasPermission('member', 'brain:write'), true);
  assert.equal(hasPermission('member', 'keys:read'), true);
  assert.equal(hasPermission('member', 'users:write'), false);
  assert.equal(hasPermission('member', 'audit:read'), false);
});

test('admin gestiona usuarios pero no borra el tenant ni lanza backups', () => {
  assert.equal(hasPermission('admin', 'users:write'), true);
  assert.equal(hasPermission('admin', 'audit:read'), true);
  assert.equal(hasPermission('admin', 'backup:run'), false);
  assert.equal(hasPermission('admin', 'tenant:delete'), false);
});

test('permiso desconocido se deniega siempre', () => {
  assert.equal(hasPermission('owner', 'permiso:inventado'), false);
});

test('ROLES contiene exactamente los 4 roles', () => {
  assert.deepEqual(ROLES, ['owner', 'admin', 'member', 'viewer']);
});
