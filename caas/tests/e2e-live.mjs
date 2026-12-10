// caas/tests/e2e-live.mjs
// Test E2E contra el servidor REAL en localhost:3000.
// Requiere: docker compose up -d && npm run db:migrate && npm start

const BASE = process.env.BASE_URL || 'http://localhost:3000';
let pass = 0;
let fail = 0;

function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name} ${detail}`);
  }
}

async function req(method, path, { body, apiKey, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

const stamp = Date.now();
const email = `e2e-${stamp}@cerebro.dev`;
const password = 'e2e-password-123';
let apiKey;
let token;
let tenantId;

console.log(`\n=== E2E LIVE contra ${BASE} ===\n`);

// --- Health ---
console.log('[health]');
{
  const r = await req('GET', '/health');
  ok('GET /health = 200', r.status === 200);
  ok('status ok', r.json?.status === 'ok');
}

// --- Register ---
console.log('\n[register]');
{
  const r = await req('POST', '/v1/auth/register', {
    body: { email, password, name: 'E2E Tenant' },
  });
  ok('POST /v1/auth/register = 201', r.status === 201, `got ${r.status}`);
  ok('devuelve apiKey', typeof r.json?.apiKey === 'string' && r.json.apiKey.startsWith('cbk_'));
  ok('devuelve token', typeof r.json?.token === 'string');
  ok('plan = free', r.json?.plan?.name === 'free');
  ok('warning sobre apiKey', typeof r.json?.warning === 'string');
  apiKey = r.json?.apiKey;
  token = r.json?.token;
  tenantId = r.json?.tenant?.id;
}

// --- Register duplicado ---
console.log('\n[register duplicado]');
{
  const r = await req('POST', '/v1/auth/register', {
    body: { email, password, name: 'Dup' },
  });
  ok('email duplicado = 409', r.status === 409, `got ${r.status}`);
}

// --- Register validación ---
console.log('\n[register validación]');
{
  const r = await req('POST', '/v1/auth/register', {
    body: { email: 'no-es-email', password: '123' },
  });
  ok('payload inválido = 400', r.status === 400, `got ${r.status}`);
  ok('error tiene code', typeof r.json?.error?.code === 'string');
}

// --- Login ---
console.log('\n[login]');
{
  const r = await req('POST', '/v1/auth/login', { body: { email, password } });
  ok('login correcto = 200', r.status === 200, `got ${r.status}`);
  ok('devuelve token', typeof r.json?.token === 'string');
}
{
  const r = await req('POST', '/v1/auth/login', {
    body: { email, password: 'password-incorrecta' },
  });
  ok('password incorrecta = 401', r.status === 401, `got ${r.status}`);
}

// --- Auth middleware ---
console.log('\n[auth middleware]');
{
  const r = await req('GET', '/v1/ping');
  ok('sin API key = 401', r.status === 401, `got ${r.status}`);
}
{
  const r = await req('GET', '/v1/ping', { apiKey: 'cbk_invalida_xxxxx' });
  ok('API key inválida = 401', r.status === 401, `got ${r.status}`);
}
{
  const r = await req('GET', '/v1/ping', { token });
  ok('JWT válido = 200', r.status === 200, `got ${r.status}`);
}

// --- Ping + quota ---
console.log('\n[ping + quota]');
{
  const r = await req('GET', '/v1/ping', { apiKey });
  ok('ping con API key = 200', r.status === 200, `got ${r.status}`);
  ok('pong = true', r.json?.pong === true);
  ok('quota.limit = 100', r.json?.quota?.limit === 100);
  ok('quota.remaining <= 100', r.json?.quota?.remaining <= 100);
  ok('quota.resetAt presente', typeof r.json?.quota?.resetAt === 'string');
}

// --- BYOK ---
console.log('\n[byok]');
let byokId;
{
  const r = await req('POST', '/v1/byok', {
    apiKey,
    body: { provider: 'openai', apiKey: 'sk-e2e-secret-key-abcdef123456' },
  });
  ok('POST /v1/byok = 201', r.status === 201, `got ${r.status}`);
  ok('devuelve id', typeof r.json?.key?.id === 'string');
  ok('NO devuelve la key en claro', !JSON.stringify(r.json).includes('sk-e2e-secret'));
  byokId = r.json?.key?.id;
}
{
  const r = await req('GET', '/v1/byok', { apiKey });
  ok('GET /v1/byok = 200', r.status === 200, `got ${r.status}`);
  ok('lista tiene 1 key', r.json?.keys?.length === 1);
  const raw = JSON.stringify(r.json);
  ok('listado NO expone la key', !raw.includes('sk-e2e-secret'));
  ok('listado NO expone encrypted_key', !raw.includes('encrypted_key'));
}
{
  const r = await req('POST', '/v1/byok', {
    apiKey,
    body: { provider: 'anthropic', apiKey: 'sk-ant-secret-999' },
  });
  ok('segunda key = 201', r.status === 201, `got ${r.status}`);
}
{
  const r = await req('DELETE', `/v1/byok/${byokId}`, { apiKey });
  ok('DELETE /v1/byok/:id = 200', r.status === 200, `got ${r.status}`);
}
{
  const r = await req('GET', '/v1/byok', { apiKey });
  ok('queda 1 key tras delete', r.json?.keys?.length === 1);
}

// --- Admin ---
console.log('\n[admin]');
{
  const r = await req('GET', '/v1/admin/usage', { apiKey });
  ok('GET /v1/admin/usage = 200', r.status === 200, `got ${r.status}`);
  ok('totalCalls > 0', r.json?.totalCalls > 0);
  ok('breakdown es array', Array.isArray(r.json?.breakdown));
}
{
  const r = await req('GET', '/v1/admin/plans', { apiKey });
  ok('GET /v1/admin/plans = 200', r.status === 200, `got ${r.status}`);
  ok('4 planes', Object.keys(r.json?.plans || {}).length === 4);
}
{
  const r = await req('GET', '/v1/admin/health', { apiKey });
  ok('GET /v1/admin/health = 200', r.status === 200, `got ${r.status}`);
  ok('postgres ok', r.json?.postgres !== false);
}

// --- Rate limit (20/min en free) ---
console.log('\n[rate limit]');
{
  let got429 = 0;
  let lastRemaining = null;
  for (let i = 0; i < 30; i++) {
    const r = await req('GET', '/v1/ping', { apiKey });
    if (r.status === 429) {
      got429++;
      if (!lastRemaining && r.headers.get('retry-after')) {
        lastRemaining = r.headers.get('retry-after');
      }
    }
  }
  ok('rate limit dispara 429', got429 > 0, `429s=${got429}/30`);
  ok('429 trae Retry-After', lastRemaining !== null);
}

// --- 404 ---
console.log('\n[404]');
{
  const r = await req('GET', '/v1/ruta-inexistente', { apiKey });
  ok('ruta inexistente = 404', r.status === 404, `got ${r.status}`);
  ok('error.code = not_found', r.json?.error?.code === 'not_found');
  ok('error trae requestId', typeof r.json?.error?.requestId === 'string');
}

// --- Resumen ---
console.log(`\n=== RESULTADO: ${pass} pass, ${fail} fail ===\n`);
process.exit(fail === 0 ? 0 : 1);
