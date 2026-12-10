// caas/tests/e2e-phase2.mjs
// E2E de Fase 2 contra el servidor real. Requiere docker compose up -d.
// Uso: node tests/e2e-phase2.mjs
const BASE = process.env.BASE_URL || 'http://localhost:5000';
let pass = 0;
let fail = 0;

function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name} ${extra}`);
  }
}

async function req(method, path, { token, apiKey, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (apiKey) headers['x-api-key'] = apiKey;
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
  return { status: res.status, json };
}

async function main() {
  console.log(`\n=== E2E Fase 2 contra ${BASE} ===\n`);

  const email = `p2_${Date.now()}@test.dev`;
  const reg = await req('POST', '/v1/auth/register', {
    body: { email, password: 'password123', name: 'Phase2', plan: 'pro' },
  });
  ok('register 201', reg.status === 201, `got ${reg.status}`);
  const token = reg.json?.token;
  const apiKey = reg.json?.apiKey;
  ok('register devuelve token y apiKey', !!token && !!apiKey);

  // --- Identidad ---
  const idGet0 = await req('GET', '/v1/identity', { token });
  ok('GET /identity 200', idGet0.status === 200);
  ok('identidad por defecto isDefault', idGet0.json?.identity?.isDefault === true);

  const idPut = await req('PUT', '/v1/identity', {
    token,
    body: { name: 'Nova', persona: 'Asistente técnico conciso.', values: ['honestidad'], style: { tone: 'directo' } },
  });
  ok('PUT /identity 200', idPut.status === 200, JSON.stringify(idPut.json));
  ok('identidad guarda name', idPut.json?.identity?.name === 'Nova');

  const idGet1 = await req('GET', '/v1/identity', { token });
  ok('identidad persiste', idGet1.json?.identity?.name === 'Nova');
  ok('identidad isDefault=false', idGet1.json?.identity?.isDefault === false);

  // --- Sesiones ---
  const sCreate = await req('POST', '/v1/sessions', { token, body: { title: 'Prueba' } });
  ok('POST /sessions 201', sCreate.status === 201, JSON.stringify(sCreate.json));
  const sessionId = sCreate.json?.session?.id;
  ok('sesión tiene id', !!sessionId);

  const sList = await req('GET', '/v1/sessions', { token });
  ok('GET /sessions lista', sList.status === 200 && sList.json.sessions.length >= 1);

  const sGet = await req('GET', `/v1/sessions/${sessionId}`, { token });
  ok('GET /sessions/:id 200', sGet.status === 200);

  // --- Memoria ---
  const mStore = await req('POST', '/v1/memory', {
    token,
    body: { content: 'El cliente prefiere respuestas en español neutro', kind: 'semantic', importance: 0.9 },
  });
  ok('POST /memory 201', mStore.status === 201, JSON.stringify(mStore.json));
  const memId = mStore.json?.memory?.id;

  const mSearch = await req('GET', '/v1/memory/search?q=español', { token });
  ok('GET /memory/search encuentra', mSearch.status === 200 && mSearch.json.count >= 1);

  const mStats = await req('GET', '/v1/memory/stats', { token });
  ok('GET /memory/stats total>=1', mStats.json?.total >= 1);

  // --- Chat sin BYOK: modo degradado, no 500 ---
  const chat1 = await req('POST', '/v1/chat', {
    token,
    body: { message: 'Hola, ¿quién eres?', sessionId },
  });
  ok('POST /chat 200 sin BYOK', chat1.status === 200, JSON.stringify(chat1.json));
  ok('chat degradado marcado', chat1.json?.degraded === true);
  ok('chat devuelve reply', typeof chat1.json?.reply === 'string' && chat1.json.reply.length > 0);
  ok('chat detecta intent greeting', chat1.json?.intent === 'greeting', chat1.json?.intent);
  ok('chat usa memoria', chat1.json?.memoryUsed >= 0);

  // --- Chat con intent de razonamiento ---
  const chat2 = await req('POST', '/v1/chat', {
    token,
    body: { message: '¿Por qué se cae el servidor cuando hay mucha carga?', sessionId },
  });
  ok('chat razonamiento 200', chat2.status === 200, JSON.stringify(chat2.json));
  ok('chat intent reasoning', chat2.json?.intent === 'reasoning', chat2.json?.intent);

  // --- Historial ---
  const hist = await req('GET', `/v1/sessions/${sessionId}/messages`, { token });
  ok('historial tiene 4 mensajes', hist.json?.messages?.length === 4, String(hist.json?.messages?.length));
  ok(
    'historial alterna user/assistant',
    hist.json.messages[0].role === 'user' && hist.json.messages[1].role === 'assistant'
  );

  // --- Memoria escrita por chat ---
  const chat3 = await req('POST', '/v1/chat', {
    token,
    body: { message: 'Recuerda que el deploy es los viernes', sessionId },
  });
  ok('chat memory_write 200', chat3.status === 200);
  ok('chat intent memory_write', chat3.json?.intent === 'memory_write', chat3.json?.intent);

  const mSearch2 = await req('GET', '/v1/memory/search?q=deploy', { token });
  ok('memoria escrita por chat recuperable', mSearch2.json?.count >= 1, JSON.stringify(mSearch2.json));

  // --- Aislamiento entre tenants ---
  const reg2 = await req('POST', '/v1/auth/register', {
    body: { email: `p2b_${Date.now()}@test.dev`, password: 'password123', plan: 'free' },
  });
  const token2 = reg2.json?.token;
  const cross = await req('GET', `/v1/sessions/${sessionId}`, { token: token2 });
  ok('tenant B no ve sesión de tenant A (404)', cross.status === 404, `got ${cross.status}`);

  const crossMem = await req('GET', '/v1/memory/search?q=español', { token: token2 });
  ok('tenant B no ve memoria de tenant A', crossMem.json?.count === 0, JSON.stringify(crossMem.json));

  const crossId = await req('GET', '/v1/identity', { token: token2 });
  ok('tenant B tiene identidad propia', crossId.json?.identity?.isDefault === true);

  // --- Cierre de sesión ---
  const sClose = await req('POST', `/v1/sessions/${sessionId}/close`, { token });
  ok('POST /sessions/:id/close 200', sClose.status === 200);

  const sCloseAgain = await req('POST', `/v1/sessions/${sessionId}/close`, { token });
  ok('cerrar dos veces da 404', sCloseAgain.status === 404);

  // --- Auth en endpoints nuevos ---
  const noAuth = await req('POST', '/v1/chat', { body: { message: 'hola' } });
  ok('chat sin auth 401', noAuth.status === 401);

  const badSession = await req('POST', '/v1/chat', {
    token,
    body: { message: 'hola', sessionId: '00000000-0000-0000-0000-000000000000' },
  });
  ok('chat con sesión inexistente 404', badSession.status === 404, `got ${badSession.status}`);

  // --- Validación ---
  const emptyMsg = await req('POST', '/v1/chat', { token, body: { message: '' } });
  ok('chat mensaje vacío 400', emptyMsg.status === 400, `got ${emptyMsg.status}`);

  const badKind = await req('POST', '/v1/memory', { token, body: { content: 'x', kind: 'nope' } });
  ok('memory kind inválido 400', badKind.status === 400, `got ${badKind.status}`);

  // --- BYOK con key falsa: el chat NO debe romper, debe dar 502 ---
  await req('POST', '/v1/byok', { token, body: { provider: 'openai', apiKey: 'sk-fake-key-1234567890' } });
  const chatByok = await req('POST', '/v1/chat', { token, body: { message: 'hola', sessionId: undefined } });
  ok('chat con BYOK inválido devuelve 502', chatByok.status === 502, `got ${chatByok.status}`);

  console.log(`\n=== ${pass} pass / ${fail} fail ===\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('E2E falló:', err);
  process.exit(1);
});
