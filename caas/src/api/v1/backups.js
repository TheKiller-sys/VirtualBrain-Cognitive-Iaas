// caas/src/api/v1/backups.js
// Gestión de backups: listar y disparar manualmente.
import { Router } from 'express';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { requirePermission } from '../../gateway/rbac.js';
import { runBackup, listBackups } from '../../utils/backup.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'backups' }));

router.get('/', requirePermission('backup:read'), async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    res.json({ backups: await listBackups(limit) });
  } catch (err) {
    next(err);
  }
});

router.post('/', requirePermission('backup:run'), async (req, res, next) => {
  try {
    const result = await runBackup({ triggeredBy: `manual:${req.tenant.id}` });
    res.status(201).json({ backup: result });
  } catch (err) {
    next(err);
  }
});

export default router;
