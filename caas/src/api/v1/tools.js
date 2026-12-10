// caas/src/api/v1/tools.js
// Fase 3 — Tools API.
// ToolDispatcher.dispatch devuelve {used, ok, pending, actionId, preview}.
// Registramos cada invocación en tool_invocations para auditoría.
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
router.use(rateLimit({ scope: 'tools' }));

const executeSchema = z.object({
  tool: z.string().min(1).max(120),
  args: z.record(z.any()).optional(),
});

// GET /v1/tools
router.get('/', async (req, res, next) => {
  try {
    const dispatcher = await getModule(req.tenant, 'toolDispatcher');
    let tools = [];

    if (dispatcher) {
      if (typeof dispatcher.listTools === 'function') {
        const out = await dispatcher.listTools();
        tools = Array.isArray(out) ? out : out?.tools ?? [];
      } else if (dispatcher.tools) {
        tools = [...(dispatcher.tools.keys?.() ?? [])];
      }
    }

    // Fallback: si el cerebro no expone el dispatcher, devolvemos las tools
    // que el tenant ya usó (histórico) para que el cliente sepa qué existe.
    if (tools.length === 0) {
      const r = await query(
        `SELECT DISTINCT tool FROM tool_invocations WHERE tenant_id = $1 ORDER BY tool`,
        [req.tenant.id]
      );
      tools = r.rows.map((row) => ({ name: row.tool, source: 'history' }));
    }

    res.json({ count: tools.length, tools });
  } catch (err) {
    next(err);
  }
});

// POST /v1/tools/execute
router.post('/execute', async (req, res, next) => {
  try {
    const body = executeSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const dispatcher = await getModule(req.tenant, 'toolDispatcher');
    if (!dispatcher) {
      throw new ApiError(503, 'module_unavailable', 'toolDispatcher no disponible', {
        module: 'toolDispatcher',
      });
    }
    // ToolDispatcher real solo expone tryDispatch(text, analysis, ctx), donde
    // analysis.toolHints es la lista de tools candidatas. No hay dispatch()
    // ni execute() directos: el dispatcher resuelve slots desde texto libre.
    const started = Date.now();
    let result = null;
    let error = null;
    try {
      if (typeof dispatcher.tryDispatch === 'function') {
        const text = typeof body.args?.text === 'string' ? body.args.text : body.tool;
        const analysis = {
          toolHints: [body.tool],
          intent: body.args?.intent ?? 'explicit',
          ...(body.args ?? {}),
        };
        result = await dispatcher.tryDispatch(text, analysis, {});
      } else if (typeof dispatcher.execute === 'function') {
        result = await dispatcher.execute(body.tool, body.args ?? {});
      } else {
        throw new ApiError(
          501,
          'method_not_implemented',
          'toolDispatcher no expone tryDispatch/execute'
        );
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      error = err.message;
    }
    const latency = Date.now() - started;

    await query(
      `INSERT INTO tool_invocations (tenant_id, tool, ok, pending, latency_ms, error)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [req.tenant.id, body.tool, !!result?.ok, !!result?.pending, latency, error]
    ).catch(() => {});

    if (error) {
      throw new ApiError(502, 'tool_failed', `Tool '${body.tool}' falló: ${error}`, { tool: body.tool });
    }

    if (result?.pending) {
      return res.status(202).json({
        pending: true,
        actionId: result.actionId ?? null,
        preview: result.preview ?? null,
        tool: body.tool,
        latencyMs: latency,
      });
    }

    res.json({
      ok: result?.ok ?? false,
      used: result?.used ?? false,
      tool: body.tool,
      result,
      latencyMs: latency,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
