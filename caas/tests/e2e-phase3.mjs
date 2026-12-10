// caas/tests/e2e-phase3.mjs
// E2E de Fase 3: language, symbols, rules, training, tools, autonomy.
// Requiere Postgres + Redis arriba y el servidor escuchando en BASE_URL.
//
// Los asserts comprueban la forma REAL de la respuesta (mapeada contra los
// módulos del cerebro), no una forma supuesta. El test NO importa el pool de
// Postgres: caas/src/config/env.js:36-37 hace process.exit(1) si falta
// BYOK_MASTER_KEY, y eso mataría el proceso de test.
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ❌ ${name} ${extra}`);
  }
}

async function req(method, path, { key, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['X-API-Key'] = key;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  const text = await res.text();
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json, headers: res.headers };
}

async function main() {
  console.log(`\n🧪 E2E Fase 3 — ${BASE}\n`);

  const email = `p3_${Date.now()}@test.local`;
  const reg = await req('POST', '/v1/auth/register', {
    body: { email, password: 'Passw0rd!123', name: 'Phase3 Tenant' },
  });
  ok('register 201', reg.status === 201, `got ${reg.status}`);
  const key = reg.body?.apiKey;
  ok('register devuelve apiKey', typeof key === 'string' && key.startsWith('cbk_'), String(key).slice(0, 12));

  // ── LANGUAGE ────────────────────────────────────────────────
  console.log('\n📚 Language');
  // teach primero: understand() es el método real de aprendizaje.
  const teach = await req('POST', '/v1/language/teach', {
    key,
    body: { text: 'El gato duerme sobre la alfombra roja y el perro ladra fuerte.' },
  });
  ok('POST /language/teach 200', teach.status === 200, `got ${teach.status}`);
  ok('teach accepted=true (understand existe)', teach.body?.accepted === true, JSON.stringify(teach.body));
  ok('teach devuelve analysis con tokens', typeof teach.body?.analysis?.tokens === 'number');

  await req('POST', '/v1/language/teach', {
    key,
    body: { text: 'La memoria guarda los recuerdos y el tiempo los ordena.' },
  });

  const gen = await req('POST', '/v1/language/generate', {
    key,
    body: { intent: 'share_thought', concept: 'gato' },
  });
  ok('POST /language/generate 200', gen.status === 200, `got ${gen.status}`);
  ok('generate devuelve text (null si no hay construcciones)', 'text' in (gen.body ?? {}));
  ok(
    'generate source es language_system o insufficient_data',
    ['language_system', 'insufficient_data'].includes(gen.body?.source),
    String(gen.body?.source)
  );

  const genBad = await req('POST', '/v1/language/generate', { key, body: {} });
  ok('generate sin intent ni prompt → 400', genBad.status === 400, `got ${genBad.status}`);

  const vocab = await req('GET', '/v1/language/vocabulary?limit=10', { key });
  ok('GET /language/vocabulary 200', vocab.status === 200, `got ${vocab.status}`);
  ok('vocabulary devuelve array', Array.isArray(vocab.body?.items));
  ok('vocabulary tiene palabras tras teach', (vocab.body?.count ?? 0) > 0, `count=${vocab.body?.count}`);

  const trans = await req('GET', '/v1/language/transitions?limit=10', { key });
  ok('GET /language/transitions 200', trans.status === 200, `got ${trans.status}`);
  ok('transitions devuelve array', Array.isArray(trans.body?.items));

  const lstats = await req('GET', '/v1/language/stats', { key });
  ok('GET /language/stats 200', lstats.status === 200, `got ${lstats.status}`);
  ok('stats available=true', lstats.body?.available === true);
  ok('stats trae state del LanguageSystem', lstats.body?.state !== null && lstats.body?.state !== undefined);
  ok('stats trae style fingerprint', lstats.body?.style !== null && lstats.body?.style !== undefined);
  ok('stats cuenta eventos teach', (lstats.body?.events?.teach ?? 0) >= 1);

  // ── SYMBOLS ─────────────────────────────────────────────────
  console.log('\n🔣 Symbols');
  // SAL solo propone un candidato cuando el token aparece en
  // >= SAL_CFG.minOccurrencesForSymbol (3) OBSERVACIONES PREVIAS
  // (src/modules/SymbolicAbstractionLayer.js:1028-1036). Por eso se envían
  // 4 observaciones con el mismo texto antes de extraer.
  //
  // domain:'language' es necesario para que CausalWorldModel los vea:
  // extractRulesFromSAL() filtra sourceDomain==='language'
  // (CausalWorldModel.js:1476).
  const symText = 'memoria episodica identidad lenguaje recuerdo';
  for (let i = 0; i < 4; i++) {
    await req('POST', '/v1/symbols/extract', {
      key,
      body: { text: symText, domain: 'language' },
    });
  }

  const ext = await req('POST', '/v1/symbols/extract', {
    key,
    body: { text: symText, register: true, domain: 'language' },
  });
  ok('POST /symbols/extract 201', ext.status === 201, `got ${ext.status}`);
  ok('extract devuelve items array', Array.isArray(ext.body?.items));
  ok('extract devuelve candidates array', Array.isArray(ext.body?.candidates));
  ok('extract devuelve relations array', Array.isArray(ext.body?.relations));
  ok(
    'extract encuentra candidatos tras 4 observaciones',
    (ext.body?.candidates?.length ?? 0) > 0,
    `candidates=${ext.body?.candidates?.length}`
  );
  ok(
    'extract con register:true registra símbolos',
    (ext.body?.registered ?? 0) > 0,
    `registered=${ext.body?.registered}`
  );

  const created = ext.body?.items?.find((s) => s.name === 'memoria');
  const symId = created?.id;
  ok('extract devuelve un símbolo con id', typeof symId === 'string', `symId=${symId}`);

  const list = await req('GET', '/v1/symbols?limit=50', { key });
  ok('GET /symbols 200', list.status === 200, `got ${list.status}`);
  ok('symbols lista el símbolo creado', list.body?.items?.some((s) => s.name === 'memoria'));

  const getOne = await req('GET', `/v1/symbols/${symId}`, { key });
  ok('GET /symbols/:id 200', getOne.status === 200, `got ${getOne.status}`);
  ok('symbol trae name correcto', getOne.body?.name === 'memoria');

  const reinf = await req('POST', `/v1/symbols/${symId}/reinforce`, { key, body: { amount: 0.2 } });
  ok('POST /symbols/:id/reinforce 200', reinf.status === 200, `got ${reinf.status}`);
  ok('reinforce sube strength', (reinf.body?.strength ?? 0) > 0);
  ok('reinforce incrementa reinforced_count', (reinf.body?.reinforced_count ?? 0) >= 1);

  const get404 = await req('GET', '/v1/symbols/00000000-0000-0000-0000-000000000000', { key });
  ok('GET /symbols/:id inexistente → 404', get404.status === 404, `got ${get404.status}`);

  const getBad = await req('GET', '/v1/symbols/no-es-uuid', { key });
  ok('GET /symbols/:id no-UUID → 404 (no 500)', getBad.status === 404, `got ${getBad.status}`);

  // ── RULES ───────────────────────────────────────────────────
  console.log('\n🔗 Causal rules');
  const rulesList = await req('GET', '/v1/rules?limit=10', { key });
  ok('GET /rules 200', rulesList.status === 200, `got ${rulesList.status}`);

  const obs = await req('POST', '/v1/rules/observe', { key, body: { variable: 'temperatura', value: 22 } });
  ok('POST /rules/observe 200', obs.status === 200, `got ${obs.status}`);
  ok('observe devuelve variable', obs.body?.variable === 'temperatura');
  ok('observe observed=true (cwm.observe existe)', obs.body?.observed === true);

  const extRules = await req('POST', '/v1/rules/extract', { key, body: { source: 'sal' } });
  ok('POST /rules/extract (sal) 201', extRules.status === 201, `got ${extRules.status}`);
  ok('rules/extract devuelve items array', Array.isArray(extRules.body?.items));
  ok('rules/extract devuelve detail', extRules.body?.detail !== undefined);

  const extMiner = await req('POST', '/v1/rules/extract', { key, body: { source: 'miner' } });
  ok('POST /rules/extract (miner) 201', extMiner.status === 201, `got ${extMiner.status}`);

  const extAnalyze = await req('POST', '/v1/rules/extract', {
    key,
    body: { source: 'analyze', text: 'temperatura' },
  });
  ok('POST /rules/extract (analyze) 201', extAnalyze.status === 201, `got ${extAnalyze.status}`);

  // La regla se toma de la respuesta de extract para no importar el pool.
  const ruleFromApi = extRules.body?.items?.find((r) => r.antecedent);
  const ruleId = ruleFromApi?.id;
  ok('rules/extract crea una regla con id', typeof ruleId === 'string', `ruleId=${ruleId}`);

  const rulesList2 = await req('GET', '/v1/rules?limit=50', { key });
  ok('rules lista reglas del tenant', (rulesList2.body?.count ?? 0) > 0, `count=${rulesList2.body?.count}`);

  if (ruleId) {
    const ev = await req('GET', `/v1/rules/${ruleId}/evidence`, { key });
    ok('GET /rules/:id/evidence 200', ev.status === 200, `got ${ev.status}`);
    ok('evidence trae la regla', ev.body?.rule?.id === ruleId);
  } else {
    ok('GET /rules/:id/evidence 200', false, 'sin ruleId');
    ok('evidence trae la regla', false, 'sin ruleId');
  }

  const r404 = await req('GET', '/v1/rules/00000000-0000-0000-0000-000000000000/evidence', { key });
  ok('GET /rules/:id/evidence inexistente → 404', r404.status === 404, `got ${r404.status}`);

  const rBad = await req('GET', '/v1/rules/no-es-uuid/evidence', { key });
  ok('GET /rules/:id no-UUID → 404 (no 500)', rBad.status === 404, `got ${rBad.status}`);

  // ── TRAINING ────────────────────────────────────────────────
  console.log('\n🎓 Training');
  const train = await req('POST', '/v1/train/corpus', {
    key,
    body: {
      corpus: 'Primera frase de entrenamiento.\nSegunda frase del corpus.\nTercera frase final.',
      format: 'lines',
    },
  });
  ok('POST /train/corpus 201', train.status === 201, `got ${train.status} ${JSON.stringify(train.body)}`);
  ok(
    'train/corpus ingesta >0 unidades',
    (train.body?.sequencesIngested ?? 0) > 0,
    `ingested=${train.body?.sequencesIngested}`
  );

  const seq = await req('POST', '/v1/train/sequence', {
    key,
    body: { sequences: [['el', 'gato', 'duerme'], ['la', 'memoria', 'guarda']] },
  });
  ok('POST /train/sequence 201', seq.status === 201, `got ${seq.status}`);
  ok('train/sequence ingesta 2 secuencias', seq.body?.sequencesIngested === 2, `got ${seq.body?.sequencesIngested}`);

  const tstatus = await req('GET', '/v1/train/status', { key });
  ok('GET /train/status 200', tstatus.status === 200, `got ${tstatus.status}`);
  ok('train/status devuelve summary', typeof tstatus.body?.summary?.total === 'number');
  ok('train/status registra el job', tstatus.body?.summary?.total >= 1);
  ok('train/status trae development del LanguageSystem', tstatus.body?.development !== null);

  // ── TOOLS ───────────────────────────────────────────────────
  console.log('\n🛠️ Tools');
  const toolsList = await req('GET', '/v1/tools', { key });
  ok('GET /tools 200', toolsList.status === 200, `got ${toolsList.status}`);
  ok('tools devuelve array', Array.isArray(toolsList.body?.tools));

  const exec = await req('POST', '/v1/tools/execute', {
    key,
    body: { tool: 'web_search', args: { text: 'busca algo', q: 'test' } },
  });
  ok('POST /tools/execute responde controlado', [200, 202, 502, 503].includes(exec.status), `got ${exec.status}`);
  ok('tools/execute nunca devuelve 500', exec.status !== 500);

  // ── AUTONOMY ────────────────────────────────────────────────
  console.log('\n🧠 Autonomy');
  const auto = await req('GET', '/v1/autonomy', { key });
  ok('GET /autonomy 200', auto.status === 200, `got ${auto.status}`);
  ok('autonomy devuelve available booleano', typeof auto.body?.available === 'boolean');
  ok('autonomy devuelve sessions array', Array.isArray(auto.body?.sessions));
  ok('autonomy available=true (AutonomyModule existe)', auto.body?.available === true);

  const autoSessions = await req('GET', '/v1/autonomy/sessions', { key });
  ok('GET /autonomy/sessions 200', autoSessions.status === 200, `got ${autoSessions.status}`);

  const trigger = await req('POST', '/v1/autonomy/trigger', { key, body: { kind: 'thought' } });
  ok('POST /autonomy/trigger responde controlado', [200, 503].includes(trigger.status), `got ${trigger.status}`);
  ok('autonomy/trigger nunca devuelve 500', trigger.status !== 500);

  // ── AISLAMIENTO ─────────────────────────────────────────────
  console.log('\n🔒 Aislamiento entre tenants');
  const email2 = `p3b_${Date.now()}@test.local`;
  const reg2 = await req('POST', '/v1/auth/register', {
    body: { email: email2, password: 'Passw0rd!123', name: 'Tenant B' },
  });
  const key2 = reg2.body?.apiKey;
  ok('tenant B registrado', typeof key2 === 'string' && key2.startsWith('cbk_'));

  const symB = await req('GET', `/v1/symbols/${symId}`, { key: key2 });
  ok('tenant B no ve símbolo de tenant A (404)', symB.status === 404, `got ${symB.status}`);

  if (ruleId) {
    const ruleB = await req('GET', `/v1/rules/${ruleId}/evidence`, { key: key2 });
    ok('tenant B no ve regla de tenant A (404)', ruleB.status === 404, `got ${ruleB.status}`);
  } else {
    ok('tenant B no ve regla de tenant A (404)', false, 'sin ruleId');
  }

  const listB = await req('GET', '/v1/symbols', { key: key2 });
  ok('tenant B tiene lista de símbolos vacía', listB.body?.count === 0, `count=${listB.body?.count}`);

  const rulesB = await req('GET', '/v1/rules', { key: key2 });
  ok('tenant B tiene lista de reglas vacía', rulesB.body?.count === 0, `count=${rulesB.body?.count}`);

  // ── AUTH en endpoints nuevos ────────────────────────────────
  console.log('\n🔑 Auth en endpoints de Fase 3');
  for (const path of [
    '/v1/language/stats',
    '/v1/symbols',
    '/v1/rules',
    '/v1/tools',
    '/v1/autonomy',
    '/v1/train/status',
  ]) {
    const r = await req('GET', path);
    ok(`${path} sin auth → 401`, r.status === 401, `got ${r.status}`);
  }

  console.log(`\n${'─'.repeat(50)}`);
  console.log(`Resultado: ${pass} pass, ${fail} fail`);
  if (fail > 0) {
    console.log('Fallos:', failures.join(', '));
    process.exit(1);
  }
  console.log('✅ Fase 3 E2E OK\n');
  process.exit(0);
}

main().catch((err) => {
  console.error('E2E crash:', err);
  process.exit(1);
});
