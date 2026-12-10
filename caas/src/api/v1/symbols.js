// caas/src/api/v1/symbols.js
// Fase 3 — Symbolic API (SAL).
//
// MAPEO REAL (verificado contra src/modules/SymbolicAbstractionLayer.js):
//   abstract(experience)        -> {symbols[], relations[], candidates[]}
//        experience = {type, content, ref?}; rechaza dominios de diálogo
//   registerSymbol(name, {definition, grounding, sourceDomain}) -> Symbol|null
//   getTopSymbols(limit)        -> [symbol.toJSON()]
//   getTopRules(limit)          -> [rule.toJSON()]
//   getVocabularyHealth()       -> {totalSymbols, internalSymbols, internalRatio}
//   findSymbol(name) / findSymbolById(id)
//   symbols: Map<id, Symbol> con {id, name, definition, strength, uses, sourceDomain}
//
// NO existe `extractSymbols`. La extracción es `abstract()` + `registerSymbol()`
// para los candidatos que superan minOccurrencesForSymbol.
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
router.use(rateLimit({ scope: 'symbols' }));

const extractSchema = z.object({
  text: z.string().min(1).max(32000),
  maxSymbols: z.number().int().min(1).max(100).optional(),
  domain: z.string().max(60).optional(),
  register: z.boolean().optional(),
});

// GET /v1/symbols
router.get('/', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const minStrength = Number(req.query.minStrength) || 0;
    const r = await query(
      `SELECT id, name, definition, source_domain, strength, reinforced_count,
              created_at, updated_at
         FROM symbols
        WHERE tenant_id = $1 AND strength >= $2
        ORDER BY strength DESC, updated_at DESC
        LIMIT $3`,
      [req.tenant.id, minStrength, limit]
    );
    res.json({ count: r.rowCount, items: r.rows });
  } catch (err) {
    next(err);
  }
});

// POST /v1/symbols/extract
// Por defecto NO registra símbolos nuevos en el cerebro (register:false):
// `abstract()` solo refuerza los ya existentes y devuelve candidatos.
// Con register:true se llama a registerSymbol() para cada candidato.
//
// `domain` importa: CausalWorldModel.extractRulesFromSAL() solo recorre
// símbolos con sourceDomain==='language' (CausalWorldModel.js:1476), así que
// para que CWM vea los símbolos hay que usar domain:'language'. El default
// 'api_text' los mantiene fuera del modelo causal a propósito.
router.post('/extract', async (req, res, next) => {
  try {
    const body = extractSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const sal = await getModule(req.tenant, 'symbolicAbstractionLayer');
    if (!sal) {
      throw new ApiError(503, 'module_unavailable', 'symbolicAbstractionLayer no disponible', {
        module: 'symbolicAbstractionLayer',
      });
    }

    const experience = {
      type: body.domain || 'api_text',
      content: body.text,
      ref: `api_${req.tenant.id}_${Date.now()}`,
    };

    let abstracted = { symbols: [], relations: [], candidates: [] };
    if (typeof sal.abstract === 'function') {
      abstracted = (await sal.abstract(experience)) || abstracted;
    }

    const max = body.maxSymbols ?? 20;
    const reinforced = (abstracted.symbols || []).slice(0, max).map((s) => ({
      name: s.name,
      definition: s.definition ?? null,
      strength: s.strength ?? 0.5,
      source: 'reinforced',
    }));

    const candidates = (abstracted.candidates || []).slice(0, max).map((c) => ({
      name: c.token,
      occurrences: c.occurrences,
      source: 'candidate',
    }));

    let registered = [];
    if (body.register && typeof sal.registerSymbol === 'function') {
      for (const c of candidates) {
        const sym = sal.registerSymbol(c.name, { sourceDomain: experience.type });
        if (sym) {
          registered.push({
            name: sym.name,
            definition: sym.definition ?? null,
            strength: sym.strength ?? 0.5,
            source: 'registered',
          });
        }
      }
    }

    const all = [...reinforced, ...registered];
    const saved = [];
    for (const s of all) {
      const r = await query(
        `INSERT INTO symbols (tenant_id, name, definition, strength)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, name)
         DO UPDATE SET strength = GREATEST(symbols.strength, EXCLUDED.strength),
                       updated_at = NOW()
         RETURNING id, name, definition, strength, reinforced_count`,
        [req.tenant.id, s.name, s.definition, s.strength]
      );
      saved.push({ ...r.rows[0], source: s.source });
    }

    res.status(201).json({
      extracted: saved.length,
      items: saved,
      candidates,
      relations: (abstracted.relations || []).slice(0, max),
      registered: registered.length,
    });
  } catch (err) {
    next(err);
  }
});

// GET /v1/symbols/:id
router.get('/:id', async (req, res, next) => {
  try {
    // Postgres lanza error de cast si el id no es UUID: se valida antes
    // para devolver 404 en vez de 500.
    if (!z.string().uuid().safeParse(req.params.id).success) {
      throw new ApiError(404, 'symbol_not_found', 'Símbolo no encontrado', {
        id: req.params.id,
      });
    }
    const r = await query(
      `SELECT id, name, definition, source_domain, strength, reinforced_count,
              created_at, updated_at
         FROM symbols WHERE tenant_id = $1 AND id = $2`,
      [req.tenant.id, req.params.id]
    );
    if (r.rowCount === 0) {
      throw new ApiError(404, 'symbol_not_found', 'Símbolo no encontrado', {
        id: req.params.id,
      });
    }
    res.json(r.rows[0]);
  } catch (err) {
    next(err);
  }
});

// POST /v1/symbols/:id/reinforce
router.post('/:id/reinforce', async (req, res, next) => {
  try {
    const amount = Math.min(Math.max(Number(req.body?.amount) || 0.1, 0.01), 1);
    const r = await query(
      `UPDATE symbols
          SET strength = LEAST(1.0, strength + $3),
              reinforced_count = reinforced_count + 1,
              updated_at = NOW()
        WHERE tenant_id = $1 AND id = $2
        RETURNING id, name, strength, reinforced_count`,
      [req.tenant.id, req.params.id, amount]
    );
    if (r.rowCount === 0) {
      throw new ApiError(404, 'symbol_not_found', 'Símbolo no encontrado', {
        id: req.params.id,
      });
    }
    res.json(r.rows[0]);
  } catch (err) {
    next(err);
  }
});

export default router;
