// caas/src/api/v1/admin.js
import { Router } from 'express';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { getQuotaStatus } from '../../gateway/quotas.js';
import { query } from '../../db/postgres.js';
import { PLANS } from '../../config/plans.js';
import { deepHealth, healthStatusToHttp } from '../../utils/health.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'admin' }));

router.get('/quota', async (req, res, next) => {
  try {
    res.json(await getQuotaStatus(req.tenant));
  } catch (err) {
    next(err);
  }
});

router.get('/usage', async (req, res, next) => {
  try {
    const days = Math.min(Number(req.query.days) || 7, 90);
    const r = await query(
      `SELECT endpoint, method, COUNT(*)::int AS calls,
              AVG(latency_ms)::int AS avg_latency_ms,
              MAX(status) AS max_status
         FROM usage
        WHERE tenant_id = $1 AND created_at > NOW() - ($2 || ' days')::interval
        GROUP BY endpoint, method
        ORDER BY calls DESC
        LIMIT 100`,
      [req.tenant.id, String(days)]
    );
    const total = await query(
      `SELECT COUNT(*)::int AS total FROM usage
        WHERE tenant_id = $1 AND created_at > NOW() - ($2 || ' days')::interval`,
      [req.tenant.id, String(days)]
    );
    res.json({ days, totalCalls: total.rows[0].total, breakdown: r.rows });
  } catch (err) {
    next(err);
  }
});

// Health profundo: Postgres, Redis, disco y brain pool.
// status='down' → 503. 'degraded' → 200 (sigue sirviendo).
router.get('/health', async (_req, res) => {
  const health = await deepHealth();
  res.status(healthStatusToHttp(health.status)).json(health);
});

router.get('/plans', (_req, res) => {
  res.json({ plans: PLANS });
});

router.get('/keys', async (req, res, next) => {
  try {
    const r = await query(
      `SELECT id, key_prefix, label, rate_limit, created_at, revoked_at
         FROM api_keys WHERE tenant_id = $1 ORDER BY created_at DESC`,
      [req.tenant.id]
    );
    res.json({ keys: r.rows });
  } catch (err) {
    next(err);
  }
});

export default router;
