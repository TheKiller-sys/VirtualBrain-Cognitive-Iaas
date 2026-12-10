// caas/tests/e2e-openai-compat.mjs
// Verifica el adaptador OpenAI-compatible contra el backend vivo en :5000.
const BASE = 'http://localhost:5000/v1';
let pass = 0;
let fail = 0;

function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`ok   ${name}${extra ? ' — ' + extra : ''}`);
  } else {
    fail++;
    console.log(`FAIL ${name}${extra ? ' — ' + extra : ''}`);
  }
}

async function json(path, opts = {}) {
  const res = await fetch(BASE + path, opts);
  let body = null;
  const text = await res.text();
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

const email = `compat_${Date.now()}@test.local`;
const reg = await json('/auth/register', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, password: 'compat_pass_12345', name: 'Compat Test' }),
});
ok('register 201', reg.status === 201, `status=${reg.status}`);
const key = reg.body?.apiKey;
ok('apiKey presente', typeof key === 'string' && key.startsWith('cbk_'), key?.slice(0, 12));

const H = { 'content-type': 'application/json', 'x-api-key': key };

// --- GET /v1/models ---
const models = await json('/models', { headers: H });
ok('GET /models 200', models.status === 200, `status=${models.status}`);
ok('GET /models formato OpenAI', models.body?.object === 'list' && Array.isArray(models.body.data));
ok('GET /models incluye cerebro-caas', models.body?.data?.[0]?.id === 'cerebro-caas');

// --- POST /v1/chat/completions (no streaming) ---
const comp = await json('/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({
    model: 'gpt-4o-mini',
    messages: [
      { role: 'system', content: 'Eres un asistente de pruebas.' },
      { role: 'user', content: 'Hola, ¿quién eres?' },
    ],
    user: 'aethercode-session-1',
  }),
});
ok('POST /chat/completions 200', comp.status === 200, `status=${comp.status}`);
ok('respuesta tiene object=chat.completion', comp.body?.object === 'chat.completion');
ok('choices[0].message.role=assistant', comp.body?.choices?.[0]?.message?.role === 'assistant');
ok(
  'choices[0].message.content es string no vacío',
  typeof comp.body?.choices?.[0]?.message?.content === 'string' &&
    comp.body.choices[0].message.content.length > 0,
  `len=${comp.body?.choices?.[0]?.message?.content?.length}`
);
ok('model se devuelve tal cual', comp.body?.model === 'gpt-4o-mini');
ok('usage presente', typeof comp.body?.usage?.total_tokens === 'number');
ok('finish_reason=stop', comp.body?.choices?.[0]?.finish_reason === 'stop');
ok('metadatos cerebro presentes', typeof comp.body?.cerebro?.session_id === 'string');
ok('cerebro.degraded es boolean', typeof comp.body?.cerebro?.degraded === 'boolean', `degraded=${comp.body?.cerebro?.degraded}`);

// --- Continuidad de sesión con el mismo `user` ---
const comp2 = await json('/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({
    messages: [{ role: 'user', content: 'Segundo turno' }],
    user: 'aethercode-session-1',
  }),
});
ok('segundo turno 200', comp2.status === 200, `status=${comp2.status}`);
ok(
  'misma sesión por user estable',
  comp2.body?.cerebro?.session_id === comp.body?.cerebro?.session_id,
  `${comp.body?.cerebro?.session_id} vs ${comp2.body?.cerebro?.session_id}`
);

// --- Sesión distinta con otro `user` ---
const comp3 = await json('/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({
    messages: [{ role: 'user', content: 'Otro cliente' }],
    user: 'aethercode-session-2',
  }),
});
ok(
  'user distinto crea otra sesión',
  comp3.body?.cerebro?.session_id !== comp.body?.cerebro?.session_id
);

// --- Sesión derivada del system prompt (sin user) ---
const comp4 = await json('/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({
    messages: [
      { role: 'system', content: 'Proyecto Alpha' },
      { role: 'user', content: 'Hola' },
    ],
  }),
});
const comp5 = await json('/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({
    messages: [
      { role: 'system', content: 'Proyecto Alpha' },
      { role: 'user', content: 'Otra cosa' },
    ],
  }),
});
ok(
  'system prompt estable deriva la misma sesión',
  comp4.body?.cerebro?.session_id === comp5.body?.cerebro?.session_id
);

const comp6 = await json('/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({
    messages: [
      { role: 'system', content: 'Proyecto Beta' },
      { role: 'user', content: 'Hola' },
    ],
  }),
});
ok(
  'system prompt distinto crea otra sesión',
  comp6.body?.cerebro?.session_id !== comp4.body?.cerebro?.session_id
);

// --- Streaming SSE ---
const streamRes = await fetch(BASE + '/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({
    stream: true,
    messages: [{ role: 'user', content: 'Streaming test' }],
    user: 'aethercode-stream',
  }),
});
ok('stream 200', streamRes.status === 200, `status=${streamRes.status}`);
ok(
  'stream content-type SSE',
  (streamRes.headers.get('content-type') || '').includes('text/event-stream')
);
const raw = await streamRes.text();
const lines = raw.split('\n').filter((l) => l.startsWith('data: '));
ok('stream tiene varios data:', lines.length >= 3, `lines=${lines.length}`);
ok('stream termina con [DONE]', raw.includes('data: [DONE]'));
const firstChunk = JSON.parse(lines[0].slice(6));
ok('chunk tiene object=chat.completion.chunk', firstChunk.object === 'chat.completion.chunk');
ok('chunk tiene choices[0].delta', !!firstChunk.choices?.[0]?.delta);
const contentChunk = lines
  .map((l) => {
    try {
      return JSON.parse(l.slice(6));
    } catch {
      return null;
    }
  })
  .find((c) => c?.choices?.[0]?.delta?.content);
ok('stream incluye contenido', !!contentChunk, contentChunk?.choices?.[0]?.delta?.content?.slice(0, 40));

// --- Errores ---
const noAuth = await json('/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }),
});
ok('sin auth 401', noAuth.status === 401, `status=${noAuth.status}`);

const noUser = await json('/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ messages: [{ role: 'system', content: 'solo system' }] }),
});
ok('sin mensaje user 400', noUser.status === 400, `status=${noUser.status}`);
ok('error en formato OpenAI', noUser.body?.error?.type === 'invalid_request_error');

const badBody = await json('/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ messages: [] }),
});
ok('messages vacío 400', badBody.status === 400, `status=${badBody.status}`);

// --- Content como array de partes (formato OpenAI multimodal) ---
// El plan free limita a 20 req/min por scope 'chat'. Esperamos a que la
// ventana se reinicie para no medir el rate limit en vez del adaptador.
const waitForRateLimit = async () => {
  for (let i = 0; i < 90; i++) {
    const probe = await fetch(BASE + '/chat/completions', {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'probe' }] }),
    });
    if (probe.status !== 429) {
      const retry = probe.headers.get('retry-after');
      return { ok: true, retryAfter: retry };
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { ok: false };
};
const rate = await waitForRateLimit();
ok('ventana de rate limit liberada', rate.ok, rate.retryAfter ? `retry-after=${rate.retryAfter}` : '');

const parts = await json('/chat/completions', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Hola desde' },
          { type: 'text', text: 'un array de partes' },
        ],
      },
    ],
    user: 'aethercode-parts',
  }),
});
ok('content array de partes aceptado', parts.status === 200, `status=${parts.status}`);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
