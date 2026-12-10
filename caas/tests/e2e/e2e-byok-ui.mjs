// caas/tests/e2e/e2e-byok-ui.mjs
// Verifica el flujo BYOK configurable desde la UI:
// catálogo de proveedores, guardar con modelo, default único,
// edición, validación real (falla con key falsa) y borrado.
const BASE = process.env.API_BASE || 'http://localhost:3000';

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  \u2714 ${name}`);
  } else {
    fail++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  \u2718 ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function req(method, path, { body, apiKey, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (apiKey) headers['X-API-Key'] = apiKey;
  const res = await fetch(`${BASE}/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

const email = `byok_${Date.now()}@test.local`;
const password = 'test_password_12345';

console.log('\n=== E2E BYOK configurable desde la UI ===\n');

// --- Registro ---
const reg = await req('POST', '/auth/register', { body: { email, password, name: 'BYOK Test' } });
check('register 201', reg.status === 201, `status=${reg.status}`);
const key = reg.data?.apiKey;
check('register devuelve apiKey', typeof key === 'string' && key.length > 10);

// --- Catálogo de proveedores ---
const cat = await req('GET', '/byok/providers', { apiKey: key });
check('GET /byok/providers 200', cat.status === 200, `status=${cat.status}`);
const providers = cat.data?.providers || [];
check('catálogo tiene >= 8 proveedores', providers.length >= 8, `n=${providers.length}`);
const openai = providers.find((p) => p.id === 'openai');
check('openai expone modelos', Array.isArray(openai?.models) && openai.models.length > 0);
check('openai tiene defaultModel', typeof openai?.defaultModel === 'string');
check('openai tiene docsUrl', typeof openai?.docsUrl === 'string');
const custom = providers.find((p) => p.id === 'custom');
check('custom requiere baseUrl', custom?.requiresBaseUrl === true);
check('catálogo no expone baseUrl de proveedores', !openai?.baseUrl);

// --- Lista vacía ---
const empty = await req('GET', '/byok', { apiKey: key });
check('lista inicial vacía', empty.status === 200 && empty.data.keys.length === 0);

// --- Guardar key openai con modelo explícito ---
const save1 = await req('POST', '/byok', {
  apiKey: key,
  body: { provider: 'openai', apiKey: 'sk-fake-openai-key-1234567890', model: 'gpt-4o', label: 'default' },
});
check('POST /byok 201', save1.status === 201, `status=${save1.status} ${JSON.stringify(save1.data)}`);
const k1 = save1.data?.key;
check('key guardada tiene model gpt-4o', k1?.model === 'gpt-4o', `model=${k1?.model}`);
check('primera key es default automáticamente', k1?.is_default === true);
check('is_valid null tras guardar', k1?.is_valid === null);
check('no devuelve la apiKey', !JSON.stringify(k1 || {}).includes('sk-fake-openai-key'));
check('no devuelve encrypted_key', !('encrypted_key' in (k1 || {})));

// --- Modelo inválido rechazado ---
const badModel = await req('POST', '/byok', {
  apiKey: key,
  body: { provider: 'openai', apiKey: 'sk-fake-1234567890', model: 'gpt-99-ultra' },
});
check('modelo inválido → 400', badModel.status === 400, `status=${badModel.status}`);
check('error menciona modelo', /modelo/i.test(badModel.data?.error?.message || ''));

// --- Provider inválido rechazado ---
const badProv = await req('POST', '/byok', {
  apiKey: key,
  body: { provider: 'skynet', apiKey: 'sk-fake-1234567890' },
});
check('provider inválido → 400', badProv.status === 400);

// --- Custom sin baseUrl rechazado ---
const noUrl = await req('POST', '/byok', {
  apiKey: key,
  body: { provider: 'custom', apiKey: 'sk-fake-1234567890' },
});
check('custom sin baseUrl → 400', noUrl.status === 400, `status=${noUrl.status}`);

// --- Custom con baseUrl aceptado ---
const customSave = await req('POST', '/byok', {
  apiKey: key,
  body: {
    provider: 'custom',
    apiKey: 'sk-custom-key-1234567890',
    baseUrl: 'https://mi-llm.local/v1',
    model: 'default',
    label: 'local',
  },
});
check('custom con baseUrl → 201', customSave.status === 201, `status=${customSave.status}`);
check('custom guarda base_url', customSave.data?.key?.base_url === 'https://mi-llm.local/v1');

// --- Segunda key anthropic, marcada default ---
const save2 = await req('POST', '/byok', {
  apiKey: key,
  body: {
    provider: 'anthropic',
    apiKey: 'sk-ant-fake-1234567890',
    model: 'claude-3-5-haiku-latest',
    label: 'default',
    makeDefault: true,
  },
});
check('segunda key 201', save2.status === 201);
check('anthropic es default', save2.data?.key?.is_default === true);

// --- Solo un default ---
const list = await req('GET', '/byok', { apiKey: key });
check('lista tiene 3 keys', list.data?.keys?.length === 3, `n=${list.data?.keys?.length}`);
const defaults = (list.data?.keys || []).filter((k) => k.is_default);
check('exactamente una default', defaults.length === 1, `n=${defaults.length}`);
check('la default es anthropic', defaults[0]?.provider === 'anthropic');
check('lista ordena default primero', list.data?.keys?.[0]?.is_default === true);

// --- Cambiar default a openai ---
const openaiKey = (list.data?.keys || []).find((k) => k.provider === 'openai');
const setDef = await req('POST', `/byok/${openaiKey.id}/default`, { apiKey: key });
check('POST /:id/default 200', setDef.status === 200, `status=${setDef.status}`);
check('openai pasa a default', setDef.data?.key?.is_default === true);

const list2 = await req('GET', '/byok', { apiKey: key });
const defs2 = (list2.data?.keys || []).filter((k) => k.is_default);
check('sigue habiendo una sola default', defs2.length === 1);
check('ahora es openai', defs2[0]?.provider === 'openai');

// --- Editar modelo ---
const upd = await req('PUT', `/byok/${openaiKey.id}`, {
  apiKey: key,
  body: { model: 'gpt-4o-mini', label: 'principal' },
});
check('PUT /byok/:id 200', upd.status === 200, `status=${upd.status}`);
check('modelo actualizado', upd.data?.key?.model === 'gpt-4o-mini');
check('label actualizado', upd.data?.key?.label === 'principal');

// --- Validación real: key falsa debe fallar ---
const val = await req('POST', `/byok/${openaiKey.id}/validate`, { apiKey: key });
check('validate con key falsa → 422', val.status === 422, `status=${val.status}`);
check('validate devuelve valid=false', val.data?.valid === false);
check('validate reporta error', typeof val.data?.error === 'string' && val.data.error.length > 0);
check('validate mide latencia', typeof val.data?.latencyMs === 'number');

// --- El estado persiste ---
const afterVal = await req('GET', `/byok/${openaiKey.id}`, { apiKey: key });
check('is_valid persistido como false', afterVal.data?.key?.is_valid === false);
check('last_validated_at persistido', Boolean(afterVal.data?.key?.last_validated_at));
check('validation_error persistido', Boolean(afterVal.data?.key?.validation_error));

// --- UUID inválido ---
const badId = await req('GET', '/byok/no-es-uuid', { apiKey: key });
check('id no-UUID → 400', badId.status === 400, `status=${badId.status}`);

// --- Key de otro tenant no accesible ---
const email2 = `byok2_${Date.now()}@test.local`;
const reg2 = await req('POST', '/auth/register', {
  body: { email: email2, password, name: 'Other' },
});
const key2 = reg2.data?.apiKey;
const cross = await req('GET', `/byok/${openaiKey.id}`, { apiKey: key2 });
check('otro tenant → 404', cross.status === 404, `status=${cross.status}`);

// --- Borrar default promueve otra ---
const del = await req('DELETE', `/byok/${openaiKey.id}`, { apiKey: key });
check('DELETE 200', del.status === 200);
const list3 = await req('GET', '/byok', { apiKey: key });
check('quedan 2 keys', list3.data?.keys?.length === 2, `n=${list3.data?.keys?.length}`);
const defs3 = (list3.data?.keys || []).filter((k) => k.is_default);
check('se promovió otra default', defs3.length === 1, `n=${defs3.length}`);

// --- Sin auth ---
const noAuth = await req('GET', '/byok');
check('sin auth → 401', noAuth.status === 401);

// --- Chat usa la default (degradado si no hay key válida) ---
const chat = await req('POST', '/chat', {
  apiKey: key,
  body: { message: 'Hola' },
});
check('chat responde (no 500)', chat.status === 200 || chat.status === 502, `status=${chat.status}`);

console.log(`\n=== ${pass} pass, ${fail} fail ===`);
if (failures.length) {
  console.log('\nFallos:');
  for (const f of failures) console.log(`  - ${f}`);
}
process.exit(fail === 0 ? 0 : 1);
