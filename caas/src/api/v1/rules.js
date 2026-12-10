// caas/src/api/v1/rules.js
// Fase 3 — Causal API (CWM).
//
// MAPEO REAL (verificado contra src/modules/CausalWorldModel.js):
//   observe(variable, value, context)   -> registra una observación
//   observeSnapshot(snapshot)           -> observa un objeto de variables
//   analyze(situation)                  -> {ok, variables, relevantEdges, causes, effects, confounders, facts}
//   predict(situation, opts)            -> efectos predichos
//   explain(variable)                   -> explicación de una variable
//   getTopEdges(limit) / getTopNodes(limit)
//   extractRulesFromSAL()               -> {extracted, skipped, totalSymbols, totalEdges}
//   runMiner()                          -> mina aristas desde el log de observaciones
//   getDiagnostics() / getState()
//
// NO existe `extractRules(text)`. La extracción real es `extractRulesFromSAL()`
// (desde símbolos) o `runMiner()` (desde el log de observaciones).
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
router.use(rateLimit({ scope: 'rules' }));

const extractSchema = z.object({
  // 'sal' = extrae desde símbolos del cerebro; 'miner' = mina desde observaciones;
  // 'analyze' = analiza un texto como situación.
  source: z.enum(['sal', 'miner', 'analyze']).optional(),
  text: z.string().min(1).max(32000).optional(),
  maxRules: z.number().int().min(1).max(200).optional(),
});

const observeSchema = z.object({
  variable: z.string().min(1).max(200),
  value: z.union([z.number(), z.string(), z.boolean()]),
  context: z.record(z.any()).optional(),
});

// GET /v1/rules
router.get('/', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const minConfidence = Number(req.query.minConfidence) || 0;
    const r = await query(
      `SELECT id, antecedent, consequent, confidence, evidence_count,
              source_domain, created_at, updated_at
         FROM causal_rules
        WHERE tenant_id = $1 AND confidence >= $2
        ORDER BY confidence DESC, evidence_count DESC
        LIMIT $3`,
      [req.tenant.id, minConfidence, limit]
    );
    res.json({ count: r.rowCount, items: r.rows });
  } catch (err) {
    next(err);
  }
});

// POST /v1/rules/extract
// source=sal     -> cwm.extractRulesFromSAL()   (símbolos -> aristas)
// source=miner   -> cwm.runMiner()              (observaciones -> aristas)
// source=analyze -> cwm.analyze(text)           (texto -> aristas relevantes)
router.post('/extract', async (req, res, next) => {
  try {
    const body = extractSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const cwm = await getModule(req.tenant, 'causalWorldModel');
    if (!cwm) {
      throw new ApiError(503, 'module_unavailable', 'causalWorldModel no disponible', {
        module: 'causalWorldModel',
      });
    }

    const source = body.source || 'sal';
    const max = body.maxRules ?? 50;
    let found = [];
    let detail = null;

    if (source === 'sal') {
      // CausalWorldModel.extractRulesFromSAL() busca el SAL en
      // systemCore.modules.get('SAL') (CausalWorldModel.js:1457), el
      // singleton global. El cerebro CaaS instancia módulos aislados por
      // tenant y NO los registra ahí, así que ese método siempre devuelve
      // {extracted:0, reason:'SAL no disponible'}.
      // Por eso replicamos aquí su lógica (CausalWorldModel.js:1475-1509)
      // usando el SAL del tenant.
      const sal = await getModule(req.tenant, 'symbolicAbstractionLayer');
      if (!sal) {
        throw new ApiError(503, 'module_unavailable', 'symbolicAbstractionLayer no disponible', {
          module: 'symbolicAbstractionLayer',
        });
      }

      const symbols = sal.symbols instanceof Map ? sal.symbols : new Map();
      const ALL_EFFECTS = [
        'responder_con_emocion',
        'hacer_pregunta',
        'mostrar_empatia',
        'mantener_conversacion',
        'mostrar_interes',
        'responder_positivo',
      ];
      const seen = new Set();
      let scanned = 0;

      for (const [, symbol] of symbols) {
        if (symbol.sourceDomain !== 'language') continue;
        scanned++;
        const cause = symbol.name;
        const numEffects = 2 + (symbol.name.length % 2);
        for (let i = 0; i < numEffects; i++) {
          const effect = ALL_EFFECTS[(symbol.name.length + i) % ALL_EFFECTS.length];
          const dedupeKey = `${cause}|${effect}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          found.push({
            antecedent: cause,
            consequent: effect,
            confidence: Number(symbol.strength ?? 0.5),
            evidence: Number(symbol.uses ?? 1),
            domain: 'language',
          });
          if (found.length >= max) break;
        }
        if (found.length >= max) break;
      }

      detail = {
        extracted: found.length,
        scannedSymbols: scanned,
        totalSymbols: symbols.size,
        source: 'tenant_sal',
      };
    } else if (source === 'miner') {

      if (typeof cwm.runMiner !== 'function') {
        throw new ApiError(501, 'method_not_implemented', 'cwm.runMiner no existe', {
          module: 'causalWorldModel',
          method: 'runMiner',
        });
      }
      detail = await cwm.runMiner();
      found = (cwm.getTopEdges ? cwm.getTopEdges(max) : []).map((e) => ({
        antecedent: String(e.cause),
        consequent: String(e.effect),
        confidence: Number(e.reliability ?? e.strength ?? 0.5),
        evidence: Number(e.observations ?? e.evidenceCount ?? 1),
        domain: e.context ?? 'miner',
      }));
    } else {
      if (!body.text) {
        throw new ApiError(400, 'validation_error', 'source=analyze requiere text');
      }
      if (typeof cwm.analyze !== 'function') {
        throw new ApiError(501, 'method_not_implemented', 'cwm.analyze no existe', {
          module: 'causalWorldModel',
          method: 'analyze',
        });
      }
      const analysis = await cwm.analyze(body.text);
      detail = {
        variables: analysis.variables ?? [],
        causes: analysis.causes ?? [],
        effects: analysis.effects ?? [],
        note: analysis.note ?? null,
      };
      found = (analysis.facts ?? []).slice(0, max).map((f) => ({
        antecedent: String(f.cause),
        consequent: String(f.effect),
        confidence: Number(f.reliability ?? f.strength ?? 0.5),
        evidence: 1,
        domain: 'analyze',
      }));
    }

    const saved = [];
    for (const rule of found) {
      if (!rule.antecedent || !rule.consequent) continue;
      const r = await query(
        `INSERT INTO causal_rules (tenant_id, antecedent, consequent, confidence, evidence_count, source_domain)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, antecedent, consequent)
         DO UPDATE SET confidence = GREATEST(causal_rules.confidence, EXCLUDED.confidence),
                       evidence_count = GREATEST(causal_rules.evidence_count, EXCLUDED.evidence_count),
                       updated_at = NOW()
         RETURNING id, antecedent, consequent, confidence, evidence_count`,
        [req.tenant.id, rule.antecedent, rule.consequent, rule.confidence, rule.evidence, rule.domain]
      );
      saved.push(r.rows[0]);
    }

    res.status(201).json({ extracted: saved.length, items: saved, source, detail });
  } catch (err) {
    next(err);
  }
});

// POST /v1/rules/observe
router.post('/observe', async (req, res, next) => {
  try {
    const body = observeSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const cwm = await getModule(req.tenant, 'causalWorldModel');
    let observed = false;
    if (cwm && typeof cwm.observe === 'function') {
      cwm.observe(body.variable, body.value, body.context ?? null);
      observed = true;
    }

    res.json({ observed, variable: body.variable, value: body.value });
  } catch (err) {
    next(err);
  }
});

// GET /v1/rules/:id/evidence
router.get('/:id/evidence', async (req, res, next) => {
  try {
    // Postgres lanza error de cast si el id no es UUID: se valida antes
    // para devolver 404 en vez de 500.
    if (!z.string().uuid().safeParse(req.params.id).success) {
      throw new ApiError(404, 'rule_not_found', 'Regla no encontrada', { id: req.params.id });
    }
    const r = await query(
      `SELECT id, antecedent, consequent, confidence, evidence_count,
              source_domain, created_at, updated_at
         FROM causal_rules WHERE tenant_id = $1 AND id = $2`,
      [req.tenant.id, req.params.id]
    );
    if (r.rowCount === 0) {
      throw new ApiError(404, 'rule_not_found', 'Regla no encontrada', { id: req.params.id });
    }
    const rule = r.rows[0];

    const cwm = await getModule(req.tenant, 'causalWorldModel');
    let live = null;
    if (cwm && typeof cwm.getEdge === 'function') {
      const edge = cwm.getEdge(rule.antecedent, rule.consequent);
      if (edge) live = typeof edge.toJSON === 'function' ? edge.toJSON() : null;
    }

    res.json({ rule, live });
  } catch (err) {
    next(err);
  }
});

export default router;
