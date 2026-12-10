// caas/tests/crypto.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BYOK_MASTER_KEY = 'a'.repeat(64);
process.env.JWT_SECRET = 'test_secret_at_least_16_chars';

const { encrypt, decrypt, hashApiKey, generateApiKey, keyPrefix } = await import(
  '../src/utils/crypto.js'
);

test('encrypt/decrypt roundtrip', () => {
  const plain = 'sk-test-1234567890abcdef';
  const enc = encrypt(plain);
  assert.notEqual(enc, plain);
  assert.equal(decrypt(enc), plain);
});

test('encrypt produce ciphertext distinto cada vez (IV aleatorio)', () => {
  const a = encrypt('mismo texto');
  const b = encrypt('mismo texto');
  assert.notEqual(a, b);
  assert.equal(decrypt(a), decrypt(b));
});

test('decrypt falla con payload corrupto', () => {
  assert.throws(() => decrypt('no-es-base64-valido'));
});

test('decrypt falla si se altera el ciphertext (auth tag)', () => {
  const enc = encrypt('secreto');
  const buf = Buffer.from(enc, 'base64');
  buf[buf.length - 1] ^= 0xff;
  assert.throws(() => decrypt(buf.toString('base64')));
});

test('hashApiKey es determinista y 64 hex', () => {
  const h1 = hashApiKey('cbk_abc');
  const h2 = hashApiKey('cbk_abc');
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
});

test('generateApiKey tiene prefijo y longitud razonable', () => {
  const k = generateApiKey('cbk');
  assert.ok(k.startsWith('cbk_'));
  assert.ok(k.length > 20);
  assert.equal(keyPrefix(k), k.slice(0, 12));
});
