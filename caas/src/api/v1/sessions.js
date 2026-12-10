// caas/src/api/v1/sessions.js
import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import {
  createSession,
  listSessions,
  getSession,
  closeSession,
  deleteSession,
  getHistory,
} from '../../runtime/session-manager.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'sessions' }));

const createSchema = z.object({
  title: z.string().max(255).optional(),
  metadata: z.record(z.any()).optional(),
});

router.get('/', async (req, res, next) => {
  try {
    const sessions = await listSessions(req.tenant, {
      limit: Number(req.query.limit) || 50,
      includeClosed: req.query.includeClosed === 'true',
    });
    res.json({ sessions });
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const body = createSchema.parse(req.body || {});
    res.status(201).json({ session: await createSession(req.tenant, body) });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    res.json({ session: await getSession(req.tenant, req.params.id) });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/messages', async (req, res, next) => {
  try {
    const messages = await getHistory(req.tenant, req.params.id, {
      limit: Number(req.query.limit) || 40,
    });
    res.json({ messages });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/close', async (req, res, next) => {
  try {
    res.json({ session: await closeSession(req.tenant, req.params.id) });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    res.json(await deleteSession(req.tenant, req.params.id));
  } catch (err) {
    next(err);
  }
});

export default router;
