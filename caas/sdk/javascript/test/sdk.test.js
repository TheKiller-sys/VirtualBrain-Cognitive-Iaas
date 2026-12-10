// Test del SDK JS: verifica contrato HTTP contra un servidor mock.
// No requiere backend real: usa un http server local.
import { test } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { Cerebro, CerebroError } from '../src/index.js';

function mockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        handler(req, res, body ? JSON.parse(body) : null);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('chat.send construye la petición correcta', async () => {
  let captured = null;
  const { server, baseUrl } = await mockServer((req, res, body) => {
    captured = { method: req.method, url: req.url, headers: req.headers, body };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reply: 'hola', sessionId: 's1' }));
  });

  try {
    const brain = new Cerebro({ apiKey: 'cbk_test', baseUrl });
    const r = await brain.chat.send('Hola', { sessionId: 's1' });
    assert.equal(r.reply, 'hola');
    assert.equal(captured.method, 'POST');
    assert.equal(captured.url, '/v1/chat');
    assert.equal(captured.headers['x-api-key'], 'cbk_test');
    assert.equal(captured.headers['authorization'], 'Bearer cbk_test');
    assert.equal(captured.body.message, 'Hola');
    assert.equal(captured.body.sessionId, 's1');
  } finally {
    server.close();
  }
});

test('error 401 se convierte en CerebroError', async () => {
  const { server, baseUrl } = await mockServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ error: { code: 'unauthorized', message: 'API key inválida', requestId: 'r1' } })
    );
  });

  try {
    const brain = new Cerebro({ apiKey: 'bad', baseUrl, maxRetries: 0 });
    await assert.rejects(
      () => brain.chat.send('x'),
      (e) => {
        assert.ok(e instanceof CerebroError);
        assert.equal(e.status, 401);
        assert.equal(e.code, 'unauthorized');
        assert.equal(e.requestId, 'r1');
        assert.equal(e.retryable, false);
        return true;
      }
    );
  } finally {
    server.close();
  }
});

test('429 se reintenta y respeta Retry-After', async () => {
  let calls = 0;
  const { server, baseUrl } = await mockServer((req, res) => {
    calls++;
    if (calls === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
      res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } }));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reply: 'ok' }));
    }
  });

  try {
    const brain = new Cerebro({ apiKey: 'k', baseUrl, maxRetries: 2 });
    const r = await brain.chat.send('x');
    assert.equal(r.reply, 'ok');
    assert.equal(calls, 2);
  } finally {
    server.close();
  }
});

test('memory.search serializa query params', async () => {
  let captured = null;
  const { server, baseUrl } = await mockServer((req, res) => {
    captured = req.url;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ items: [] }));
  });

  try {
    const brain = new Cerebro({ apiKey: 'k', baseUrl });
    await brain.memory.search('hola mundo', { limit: 5, kind: 'semantic' });
    assert.ok(captured.startsWith('/v1/memory/search?'));
    assert.ok(captured.includes('q=hola+mundo') || captured.includes('q=hola%20mundo'));
    assert.ok(captured.includes('limit=5'));
    assert.ok(captured.includes('kind=semantic'));
  } finally {
    server.close();
  }
});

test('stream emite eventos SSE parseados', async () => {
  const { server, baseUrl } = await mockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: start\ndata: {"ts":"2026"}\n\n');
    res.write('event: message\ndata: {"reply":"hola"}\n\n');
    res.write('event: done\ndata: {"sessionId":"s1"}\n\n');
    res.end();
  });

  try {
    const brain = new Cerebro({ apiKey: 'k', baseUrl });
    const events = [];
    for await (const ev of brain.chat.stream('x')) events.push(ev);
    assert.equal(events.length, 3);
    assert.equal(events[0].event, 'start');
    assert.equal(events[1].data.reply, 'hola');
    assert.equal(events[2].event, 'done');
  } finally {
    server.close();
  }
});

test('apiKey vacía lanza invalid_config', () => {
  assert.throws(
    () => new Cerebro({ apiKey: '' }),
    (e) => e instanceof CerebroError && e.code === 'invalid_config'
  );
});
