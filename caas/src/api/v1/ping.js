// caas/src/api/v1/ping.js
import { Router } from 'express';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { getQuotaStatus } from '../../gateway/quotas.js';

const router = Router();

router.get('/', authenticate, rateLimit({ scope: 'ping' }), async (req, res, next) => {
  try {
    const quota = await getQuotaStatus(req.tenant);
    res.json({
      pong: true,
      tenant: { id: req.tenant.id, plan: req.tenant.plan },
      quota,
      ts: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
