// caas/src/api/v1/identity.js
import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { getIdentity, upsertIdentity } from '../../runtime/identity-context.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'identity' }));

const identitySchema = z.object({
  name: z.string().max(120).nullable().optional(),
  persona: z.string().max(8000).nullable().optional(),
  values: z.array(z.string().max(120)).max(32).optional(),
  traits: z.record(z.any()).optional(),
  style: z.record(z.any()).optional(),
});

router.get('/', async (req, res, next) => {
  try {
    res.json({ identity: await getIdentity(req.tenant) });
  } catch (err) {
    next(err);
  }
});

router.put('/', async (req, res, next) => {
  try {
    const body = identitySchema.parse(req.body || {});
    res.json({ identity: await upsertIdentity(req.tenant, body) });
  } catch (err) {
    next(err);
  }
});

export default router;
