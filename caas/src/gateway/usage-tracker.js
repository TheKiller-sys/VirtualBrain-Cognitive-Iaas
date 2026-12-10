// caas/src/gateway/usage-tracker.js
// Registra cada request autenticada en la tabla usage.
import { query } from '../db/postgres.js';
import { logger } from '../utils/logger.js';

export function usageTracker(req, res, next) {
  const start = Date.now();

  res.on('finish', () => {
    if (!req.tenant) return;
    const latency = Date.now() - start;
    query(
      `INSERT INTO usage (tenant_id, endpoint, method, status, latency_ms)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.tenant.id, req.baseUrl + req.path, req.method, res.statusCode, latency]
    ).catch((err) => logger.warn({ err }, 'usage tracking falló'));
  });

  next();
}
