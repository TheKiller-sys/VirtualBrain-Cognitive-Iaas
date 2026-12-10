// caas/tests/load/chat.js — k6 load test
// Uso: k6 run -e BASE_URL=http://localhost:4100 -e API_KEY=cbk_xxx tests/load/chat.js
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:4100';
const API_KEY = __ENV.API_KEY || '';

const chatLatency = new Trend('chat_latency', true);
const chatErrors = new Rate('chat_errors');

export const options = {
  scenarios: {
    // Rampa: 0 → 50 VUs en 1 min, meseta 3 min, bajada 30s.
    steady_load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: 50 },
        { duration: '3m', target: 50 },
        { duration: '30s', target: 0 },
      ],
      gracefulRampDown: '15s',
    },
  },
  thresholds: {
    // Criterio de aceptación de Fase 6: p95 < 2s.
    http_req_duration: ['p(95)<2000', 'p(99)<5000'],
    chat_latency: ['p(95)<2000'],
    http_req_failed: ['rate<0.05'],
    chat_errors: ['rate<0.05'],
  },
};

const headers = {
  'Content-Type': 'application/json',
  'X-API-Key': API_KEY,
};

export default function () {
  const payload = JSON.stringify({
    message: `Ping de carga ${Date.now()} — responde breve.`,
  });

  const res = http.post(`${BASE_URL}/v1/chat`, payload, {
    headers,
    timeout: '30s',
    tags: { name: 'chat' },
  });

  chatLatency.add(res.timings.duration);

  const ok = check(res, {
    'status 200 o 402 (cuota)': (r) => r.status === 200 || r.status === 402,
    'no 5xx': (r) => r.status < 500,
    'tiene requestId': (r) => Boolean(r.headers['X-Request-Id'] || r.json('error.requestId')),
  });

  chatErrors.add(!ok);
  sleep(Math.random() * 1.5 + 0.5);
}

export function handleSummary(data) {
  return {
    'tests/load/summary.json': JSON.stringify(data, null, 2),
    stdout: `\np95: ${data.metrics.http_req_duration.values['p(95)']?.toFixed(0)}ms\n`,
  };
}
