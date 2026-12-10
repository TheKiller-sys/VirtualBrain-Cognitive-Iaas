// caas/src/utils/metrics.js
// Métricas Prometheus con prom-client. Registro aislado para no chocar con
// el registry global si el proceso importa la librería dos veces.
import { Registry, Counter, Histogram, Gauge, collectDefaultMetrics } from 'prom-client';

export const registry = new Registry();
registry.setDefaultLabels({ service: 'cerebro-caas' });
collectDefaultMetrics({ register: registry, prefix: 'cerebro_' });

export const httpRequestsTotal = new Counter({
  name: 'cerebro_http_requests_total',
  help: 'Requests HTTP por método, ruta y status',
  labelNames: ['method', 'route', 'status'],
  registers: [registry],
});

export const httpRequestDuration = new Histogram({
  name: 'cerebro_http_request_duration_seconds',
  help: 'Duración de requests HTTP en segundos',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const llmCallsTotal = new Counter({
  name: 'cerebro_llm_calls_total',
  help: 'Llamadas a LLM por provider y resultado',
  labelNames: ['provider', 'result'],
  registers: [registry],
});

export const llmTokensTotal = new Counter({
  name: 'cerebro_llm_tokens_total',
  help: 'Tokens consumidos por dirección',
  labelNames: ['direction'],
  registers: [registry],
});

export const brainPoolSize = new Gauge({
  name: 'cerebro_brain_pool_size',
  help: 'Instancias de cerebro vivas en el pool',
  registers: [registry],
});

export const brainPoolEvictions = new Counter({
  name: 'cerebro_brain_pool_evictions_total',
  help: 'Evictions del pool por LRU o inactividad',
  labelNames: ['reason'],
  registers: [registry],
});

export const quotaExceededTotal = new Counter({
  name: 'cerebro_quota_exceeded_total',
  help: 'Requests rechazadas por cuota agotada',
  labelNames: ['plan'],
  registers: [registry],
});

export const rateLimitedTotal = new Counter({
  name: 'cerebro_rate_limited_total',
  help: 'Requests rechazadas por rate limit',
  labelNames: ['scope'],
  registers: [registry],
});

export const auditEventsTotal = new Counter({
  name: 'cerebro_audit_events_total',
  help: 'Eventos de auditoría registrados',
  labelNames: ['action'],
  registers: [registry],
});

export const backupRunsTotal = new Counter({
  name: 'cerebro_backup_runs_total',
  help: 'Ejecuciones de backup por resultado',
  labelNames: ['status'],
  registers: [registry],
});

/**
 * Normaliza la ruta para evitar cardinalidad infinita:
 * /v1/sessions/abc-123/messages → /v1/sessions/:id/messages
 */
export function normalizeRoute(req) {
  if (req.route?.path) {
    const base = req.baseUrl || '';
    return `${base}${req.route.path}`.replace(/\/+/g, '/');
  }
  return (req.originalUrl || req.path || 'unknown').split('?')[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/\d+/g, '/:n');
}

/** Middleware de instrumentación HTTP. */
export function metricsMiddleware(req, res, next) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    const route = normalizeRoute(req);
    const labels = { method: req.method, route, status: String(res.statusCode) };
    httpRequestsTotal.inc(labels);
    httpRequestDuration.observe(labels, seconds);
  });
  next();
}

/** Handler del endpoint /metrics. */
export async function metricsHandler(_req, res) {
  res.setHeader('Content-Type', registry.contentType);
  res.send(await registry.metrics());
}
