// Verifica que el modelo de BYOK es libre: acepta cualquier nombre válido
// y solo rechaza formas inválidas (vacío con espacios, >120 chars).
const BASE = process.env.BASE || 'http://localhost:5000';
let pass = 0, fail = 0;

function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

async function req(method, path, { key, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { 'X-API-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* noop */ }
  return { status: res.status, json, text };
}

const email = `modelfree_${Date.now()}@test.local`;
const reg = await req('POST', '/v1/auth/register', {
  body: { email, password: 'model_free_pass_123', name: 'Model Free' },
});
ok('register 201', reg.status === 201, reg.text.slice(0, 200));
const key = reg.json?.apiKey;
ok('apiKey presente', typeof key === 'string' && key.startsWith('cbk_'));

// 1. Modelo inventado (futuro) — debe aceptarse
const future = await req('POST', '/v1/byok', {
  key,
  body: {
    provider: 'deepseek',
    apiKey: 'sk-fake-fake-fake-fake',
    label: 'futuro',
    model: 'deepseek-v9-ultra-2030',
    makeDefault: true,
  },
});
ok('modelo inventado aceptado (201)', future.status === 201, future.text.slice(0, 300));
ok('modelo persistido tal cual', future.json?.key?.model === 'deepseek-v9-ultra-2030', JSON.stringify(future.json?.key?.model));

// 2. Modelo con espacios — debe rechazarse 400
const spaces = await req('POST', '/v1/byok', {
  key,
  body: { provider: 'openai', apiKey: 'sk-fake-fake-fake-fake', label: 'sp', model: 'gpt 4o mini' },
});
ok('modelo con espacios rechazado (400)', spaces.status === 400, spaces.text.slice(0, 200));

// 3. Modelo >120 chars — debe rechazarse 400
const long = await req('POST', '/v1/byok', {
  key,
  body: { provider: 'openai', apiKey: 'sk-fake-fake-fake-fake', label: 'long', model: 'm'.repeat(130) },
});
ok('modelo >120 rechazado (400)', long.status === 400, long.text.slice(0, 200));

// 4. Sin modelo — usa el default del proveedor
const noModel = await req('POST', '/v1/byok', {
  key,
  body: { provider: 'openai', apiKey: 'sk-fake-fake-fake-fake', label: 'nodel' },
});
ok('sin modelo → 201', noModel.status === 201, noModel.text.slice(0, 200));
ok('sin modelo usa default del proveedor', noModel.json?.key?.model === 'gpt-4o-mini', String(noModel.json?.key?.model));

// 5. Actualizar a un modelo inventado por PUT
const upd = await req('PUT', `/v1/byok/${future.json.key.id}`, {
  key,
  body: { model: 'deepseek-v10-experimental' },
});
ok('PUT con modelo inventado (200)', upd.status === 200, upd.text.slice(0, 200));
ok('PUT persiste el modelo nuevo', upd.json?.key?.model === 'deepseek-v10-experimental', String(upd.json?.key?.model));

// 6. La key sigue sin exponerse
const list = await req('GET', '/v1/byok', { key });
const raw = JSON.stringify(list.json);
ok('listado no expone encrypted_key', !raw.includes('encrypted_key'));
ok('listado no expone la apiKey', !raw.includes('sk-fake-fake-fake-fake'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
