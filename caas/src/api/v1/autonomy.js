// caas/src/api/v1/autonomy.js
// Fase 3 — Autonomy API.
// AutonomyModule expone getState(), listSessions(), getPendingThoughts(sessionId),
// consumeMostRelevantThought(sessionId). La autonomía es de solo lectura +
// trigger explícito: el cerebro nunca actúa sin que el cliente lo pida.
import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { consumeQuota } from '../../gateway/quotas.js';
import { getModule } from '../../runtime/module-access.js';
import { query } from '../../db/postgres.js';
import { ApiError } from '../../gateway/errors.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'autonomy' }));

const triggerSchema = z.object({
  sessionId: z.string().uuid().optional(),
  kind: z.enum(['thought', 'initiative', 'reflection']).optional(),
});

// GET /v1/autonomy
router.get('/', async (req, res, next) => {
  try {
    const mod = await getModule(req.tenant, 'autonomyModule');
    let state = null;
    let sessions = [];

    if (mod) {
      if (typeof mod.getState === 'function') state = await mod.getState();
      if (typeof mod.listSessions === 'function') {
        const out = await mod.listSessions();
        sessions = Array.isArray(out) ? out : [];
      }
    }

    const ev = await query(
      `SELECT event, COUNT(*)::int AS n FROM autonomy_events
        WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '7 days'
        GROUP BY event`,
      [req.tenant.id]
    );

    res.json({
      available: !!mod,
      state,
      sessions,
      recentEvents: Object.fromEntries(ev.rows.map((r) => [r.event, r.n])),
    });
  } catch (err) {
    next(err);
  }
});

// POST /v1/autonomy/trigger
router.post('/trigger', async (req, res, next) => {
  try {
    const body = triggerSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const mod = await getModule(req.tenant, 'autonomyModule');
    if (!mod) {
      throw new ApiError(503, 'module_unavailable', 'autonomyModule no disponible', {
        module: 'autonomyModule',
      });
    }

    // El trigger NO fuerza al cerebro a hablar: pide el pensamiento pendiente
    // más relevante de la sesión. Si no hay, devuelve null. Esto respeta el
    // diseño del cerebro (la autonomía decide cuándo hablar, no el cliente).
    let thought = null;
    if (body.sessionId && typeof mod.consumeMostRelevantThought === 'function') {
      thought = await mod.consumeMostRelevantThought(body.sessionId);
    } else if (typeof mod.getPendingThoughts === 'function' && body.sessionId) {
      const pending = await mod.getPendingThoughts(body.sessionId);
      thought = Array.isArray(pending) && pending.length > 0 ? pending[0] : null;
    }

    await query(
      `INSERT INTO autonomy_events (tenant_id, session_id, event, payload)
       VALUES ($1, $2, $3, $4)`,
      [req.tenant.id, body.sessionId ?? null, 'trigger', JSON.stringify({ kind: body.kind, found: !!thought })]
    ).catch(() => {});

    res.json({ triggered: true, thought });
  } catch (err) {
    next(err);
  }
});

// GET /v1/autonomy/sessions
router.get('/sessions', async (req, res, next) => {
  try {
    const mod = await getModule(req.tenant, 'autonomyModule');
    let sessions = [];
    if (mod && typeof mod.listSessions === 'function') {
      const out = await mod.listSessions();
      sessions = Array.isArray(out) ? out : [];
    }
    res.json({ count: sessions.length, sessions });
  } catch (err) {
    next(err);
  }
});

export default router;
