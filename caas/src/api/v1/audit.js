// caas/src/api/v1/audit.js
// Consulta del audit log del tenant.
import { Router } from 'express';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { requirePermission } from '../../gateway/rbac.js';
import { listAudit } from '../../gateway/audit.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'audit' }));

router.get('/', requirePermission('audit:read'), async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const action = req.query.action ? String(req.query.action) : undefined;
    const data = await listAudit(req.tenant.id, { limit, offset, action });
    res.json({ ...data, limit, offset });
  } catch (err) {
    next(err);
  }
});

export default router;
