// caas/tests/runtime.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyIntent } from '../src/runtime/runtime.js';
import { shouldReason } from '../src/runtime/reasoning-context.js';
import { verifyResponse } from '../src/runtime/verifier.js';
import { providerDefaults } from '../src/runtime/llm-context.js';

test('classifyIntent detecta intenciones conocidas', () => {
  assert.equal(classifyIntent('Hola, buenas'), 'greeting');
  assert.equal(classifyIntent('¿Por qué falla el deploy?'), 'reasoning');
  assert.equal(classifyIntent('Recuerda que mi stack es Node'), 'memory_write');
  assert.equal(classifyIntent('¿Qué recuerdas sobre mí?'), 'memory_read');
  assert.equal(classifyIntent('Dame un plan de 3 pasos'), 'planning');
  assert.equal(classifyIntent('Me gusta el café'), 'chat');
  assert.equal(classifyIntent(''), 'chat');
});

test('shouldReason solo activa con intents o patrones deliberativos', () => {
  assert.equal(shouldReason('reasoning', 'hola'), true);
  assert.equal(shouldReason('chat', '¿por qué se cae el servidor?'), true);
  assert.equal(shouldReason('chat', 'hola'), false);
  assert.equal(shouldReason(null, 'ok'), false);
});

test('verifyResponse redacta credenciales filtradas', () => {
  const r = verifyResponse('tu key es sk-abcdefghijklmnopqrstuvwx y ya está');
  assert.equal(r.ok, false);
  assert.ok(r.issues.includes('posible fuga de credencial'));
  assert.ok(!r.text.includes('sk-abcdefghijklmnopqrstuvwx'));
  assert.ok(r.text.includes('[REDACTED]'));
});

test('verifyResponse detecta identidad inconsistente', () => {
  const r = verifyResponse('Hola, soy Marte y vengo a ayudar', { identity: { name: 'Nova' } });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.startsWith('identidad inconsistente')));
});

test('verifyResponse acepta identidad correcta', () => {
  const r = verifyResponse('Hola, soy Nova.', { identity: { name: 'Nova' } });
  assert.equal(r.ok, true);
});

test('verifyResponse marca respuesta vacía', () => {
  const r = verifyResponse('   ');
  assert.equal(r.ok, false);
  assert.ok(r.issues.includes('respuesta vacía'));
});

test('verifyResponse trunca respuestas gigantes', () => {
  const r = verifyResponse('x'.repeat(20000));
  assert.ok(r.text.length < 20000);
  assert.ok(r.issues.includes('respuesta truncada'));
});

test('providerDefaults conoce los proveedores del gateway', () => {
  assert.equal(providerDefaults('openai').mode, 'openai');
  assert.equal(providerDefaults('anthropic').mode, 'anthropic');
  assert.equal(providerDefaults('groq').baseUrl, 'https://api.groq.com/openai/v1');
  assert.equal(providerDefaults('desconocido').baseUrl, null);
});
