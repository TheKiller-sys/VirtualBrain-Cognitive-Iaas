// caas/src/api/v1/language.js
// Fase 3 — Language API.
//
// MAPEO REAL (verificado contra src/modules/LanguageSystem.js:1313-2030):
//   understand(text, {source, weight}) -> analysis | null
//   produce({intent, concept, ...})    -> {text, method, concept, confidence, stage} | null
//   getState()                         -> estado completo con métricas
//   getStyleFingerprint()              -> huella de estilo
//   getDevelopmentState()              -> estadio de desarrollo lingüístico
//   exportData()                       -> snapshot serializable
//
// LanguageSystem NO es un LLM: no genera desde un prompt libre. `produce()`
// selecciona una construcción gramatical aprendida y la rellena. Por eso
// /generate expone el contrato real (intent + concept) y no un `prompt`.
import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { consumeQuota } from '../../gateway/quotas.js';
import { getModule } from '../../runtime/module-access.js';
import { query } from '../../db/postgres.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'language' }));

const generateSchema = z.object({
  // `intent` es lo que produce() consume. `prompt` se acepta como alias
  // de intent para no romper clientes que ya lo usaban.
  intent: z.string().min(1).max(120).optional(),
  prompt: z.string().min(1).max(8000).optional(),
  concept: z.string().max(200).optional(),
  maxTokens: z.number().int().min(1).max(2048).optional(),
  temperature: z.number().min(0).max(2).optional(),
  sessionId: z.string().uuid().optional(),
}).refine((b) => b.intent || b.prompt, {
  message: 'intent o prompt es obligatorio',
});

const teachSchema = z.object({
  text: z.string().min(1).max(64000),
  weight: z.number().min(0.1).max(10).optional(),
  source: z.enum(['user', 'llm', 'corpus', 'api']).optional(),
});

async function logEvent(tenant, kind, input, output, tokens, metadata = {}) {
  try {
    await query(
      `INSERT INTO language_events (tenant_id, kind, input, output, tokens, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenant.id, kind, input ?? null, output ?? null, tokens ?? 0, JSON.stringify(metadata)]
    );
  } catch {
    // El log es best-effort: no rompe la respuesta si falla.
  }
}

// POST /v1/language/generate
// Llama a produce({intent, concept}). Si el cerebro aún no aprendió
// construcciones, devuelve text:null con source:'insufficient_data'.
router.post('/generate', async (req, res, next) => {
  try {
    const body = generateSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const ls = await getModule(req.tenant, 'languageSystem');
    let text = null;
    let source = 'unavailable';
    let detail = null;

    if (ls && typeof ls.produce === 'function') {
      const intent = body.intent || body.prompt;
      const out = ls.produce({
        intent,
        concept: body.concept,
        maxTokens: body.maxTokens,
        temperature: body.temperature,
      });
      if (out && out.text) {
        text = out.text;
        source = 'language_system';
        detail = {
          method: out.method ?? null,
          concept: out.concept ?? null,
          confidence: out.confidence ?? null,
          stage: out.stage ?? null,
        };
      } else {
        source = 'insufficient_data';
      }
    }

    await logEvent(req.tenant, 'generate', body.intent || body.prompt, text, 0, {
      source,
      intent: body.intent ?? null,
      concept: body.concept ?? null,
    });
    res.json({ text, source, intent: body.intent ?? body.prompt ?? null, detail });
  } catch (err) {
    next(err);
  }
});

// POST /v1/language/teach
// Llama a understand(text, {source, weight}) — el método real de aprendizaje.
router.post('/teach', async (req, res, next) => {
  try {
    const body = teachSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const ls = await getModule(req.tenant, 'languageSystem');
    let accepted = false;
    let analysis = null;

    if (ls && typeof ls.understand === 'function') {
      const out = ls.understand(body.text, {
        source: body.source || 'api',
        weight: body.weight,
      });
      if (out) {
        accepted = true;
        analysis = {
          tokens: Array.isArray(out.tokens) ? out.tokens.length : null,
          speechAct: out.speechAct ?? null,
          constructionId: out.constructionId ?? null,
          concepts: Array.isArray(out.concepts) ? out.concepts.slice(0, 20) : null,
        };
      }
    }

    await logEvent(req.tenant, 'teach', body.text.slice(0, 500), null, 0, {
      accepted,
      weight: body.weight ?? 1,
      source: body.source ?? 'api',
    });
    res.json({ accepted, analysis });
  } catch (err) {
    next(err);
  }
});

// GET /v1/language/vocabulary
// LanguageSystem expone `lexicon` (objeto Lexicon) con getTopWords(limit).
router.get('/vocabulary', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const ls = await getModule(req.tenant, 'languageSystem');

    let items = [];
    if (ls?.lexicon) {
      const lex = ls.lexicon;
      if (typeof lex.getTopWords === 'function') {
        items = lex.getTopWords(limit);
      } else if (lex.entries instanceof Map) {
        items = [...lex.entries.values()]
          .sort((a, b) => (b.frequency ?? 0) - (a.frequency ?? 0))
          .slice(0, limit)
          .map((e) => ({
            word: e.word,
            category: e.category ?? 'unknown',
            frequency: e.frequency ?? 0,
          }));
      } else if (typeof lex.size === 'number' && lex.entries) {
        items = [...lex.entries.keys()].slice(0, limit).map((w) => ({ word: w }));
      }
    }

    res.json({ count: items.length, items });
  } catch (err) {
    next(err);
  }
});

// GET /v1/language/transitions
// bigrams es un BigramModel con predictNext(prevWord) y sampleNext(prevWord).
router.get('/transitions', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const token = req.query.token || null;
    const ls = await getModule(req.tenant, 'languageSystem');

    let items = [];
    if (ls?.bigrams) {
      const bg = ls.bigrams;
      if (token && typeof bg.predictNext === 'function') {
        const pred = bg.predictNext(token);
        items = pred ? [pred] : [];
      } else if (bg.bigrams instanceof Map) {
        items = [...bg.bigrams.entries()]
          .slice(0, limit)
          .map(([key, v]) => ({
            from: key.split('|')[0] ?? key,
            to: key.split('|')[1] ?? null,
            count: typeof v === 'number' ? v : v?.count ?? null,
          }));
      }
    }

    res.json({ token, count: items.length, items });
  } catch (err) {
    next(err);
  }
});

// GET /v1/language/stats
// getState() es el método real; getStats() no existe en LanguageSystem.
router.get('/stats', async (req, res, next) => {
  try {
    const ls = await getModule(req.tenant, 'languageSystem');
    let state = null;
    let development = null;
    let style = null;

    if (ls) {
      if (typeof ls.getState === 'function') state = ls.getState();
      if (typeof ls.getDevelopmentState === 'function') development = ls.getDevelopmentState();
      if (typeof ls.getStyleFingerprint === 'function') style = ls.getStyleFingerprint();
    }

    const ev = await query(
      `SELECT kind, COUNT(*)::int AS n FROM language_events
        WHERE tenant_id = $1 GROUP BY kind`,
      [req.tenant.id]
    );

    res.json({
      available: !!ls,
      state,
      development,
      style,
      events: Object.fromEntries(ev.rows.map((r) => [r.kind, r.n])),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
