// caas/src/api/v1/memory.js
import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import {
  storeMemory,
  searchMemory,
  deleteMemory,
  memoryStats,
} from '../../runtime/memory-context.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'memory' }));

const storeSchema = z.object({
  content: z.string().min(1).max(20000),
  kind: z.enum(['episodic', 'semantic', 'procedural', 'identity']).optional(),
  importance: z.number().min(0).max(1).optional(),
  sessionId: z.string().uuid().optional(),
  metadata: z.record(z.any()).optional(),
});

router.get('/stats', async (req, res, next) => {
  try {
    res.json(await memoryStats(req.tenant));
  } catch (err) {
    next(err);
  }
});

router.get('/search', async (req, res, next) => {
  try {
    const q = req.query.q || '';
    const items = await searchMemory(req.tenant, q, {
      limit: Number(req.query.limit) || 10,
      kind: req.query.kind || null,
    });
    res.json({ query: q, count: items.length, items });
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const body = storeSchema.parse(req.body);
    const saved = await storeMemory(req.tenant, body);
    res.status(201).json({ memory: saved });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    res.json(await deleteMemory(req.tenant, req.params.id));
  } catch (err) {
    next(err);
  }
});

export default router;
