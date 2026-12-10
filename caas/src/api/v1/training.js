// caas/src/api/v1/training.js
// Fase 3 — Training API.
//
// MAPEO REAL (verificado contra src/modules/LanguageSystem.js):
//   understand(text, {source, weight}) -> analysis | null   (aprendizaje real)
//   produce({intent, concept})         -> utter | null
//   getState()                         -> métricas de desarrollo
//
// NO existe ingestCorpus/ingestSequences/learnFromText. El entrenamiento se
// hace llamando a understand() una vez por línea del corpus: es el método
// que realmente actualiza léxico, bigramas y construcciones.
import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { consumeQuota } from '../../gateway/quotas.js';
import { getModule } from '../../runtime/module-access.js';
import { query } from '../../db/postgres.js';
import { ApiError } from '../../gateway/errors.js';
import { logger } from '../../utils/logger.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'training' }));

const corpusSchema = z.object({
  corpus: z.string().min(1).max(500000),
  format: z.enum(['text', 'lines', 'json']).optional(),
  weight: z.number().min(0.1).max(10).optional(),
});

const sequenceSchema = z.object({
  sequences: z.array(z.array(z.string().min(1)).min(2).max(200)).min(1).max(1000),
});

// Divide el corpus en unidades de aprendizaje.
function splitCorpus(corpus, format) {
  if (format === 'json') {
    try {
      const parsed = JSON.parse(corpus);
      const arr = Array.isArray(parsed) ? parsed : parsed.lines ?? parsed.items ?? [];
      return arr.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)));
    } catch {
      return corpus.split(/\r?\n/);
    }
  }
  if (format === 'text') {
    // Párrafos para 'text', líneas para 'lines'.
    return corpus.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  }
  return corpus.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

// POST /v1/train/corpus
router.post('/corpus', async (req, res, next) => {
  try {
    const body = corpusSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const job = await query(
      `INSERT INTO training_jobs (tenant_id, status, corpus_size, started_at)
       VALUES ($1, 'running', $2, NOW()) RETURNING id`,
      [req.tenant.id, body.corpus.length]
    );
    const jobId = job.rows[0].id;

    const ls = await getModule(req.tenant, 'languageSystem');
    let ingested = 0;
    let error = null;

    try {
      if (!ls) throw new Error('languageSystem no disponible');
      if (typeof ls.understand !== 'function') {
        throw new Error('languageSystem no expone understand()');
      }

      const units = splitCorpus(body.corpus, body.format || 'lines');
      for (const unit of units) {
        const out = ls.understand(unit, { source: 'corpus', weight: body.weight ?? 1 });
        if (out) ingested++;
      }
    } catch (err) {
      error = err.message;
      logger.warn({ err, tenantId: req.tenant.id }, 'training/corpus falló');
    }

    await query(
      `UPDATE training_jobs
          SET status = $2, sequences_ingested = $3, error = $4, finished_at = NOW()
        WHERE id = $1`,
      [jobId, error ? 'failed' : 'completed', ingested, error]
    );

    if (error) {
      throw new ApiError(502, 'training_failed', `Entrenamiento falló: ${error}`, { jobId });
    }
    res.status(201).json({ jobId, status: 'completed', sequencesIngested: ingested });
  } catch (err) {
    next(err);
  }
});

// POST /v1/train/sequence
// Cada secuencia se une en una frase y se pasa a understand(). Así el
// BigramModel aprende las transiciones reales entre tokens.
router.post('/sequence', async (req, res, next) => {
  try {
    const body = sequenceSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const ls = await getModule(req.tenant, 'languageSystem');
    let ingested = 0;

    if (ls && typeof ls.understand === 'function') {
      for (const seq of body.sequences) {
        const out = ls.understand(seq.join(' '), { source: 'sequence', weight: 1 });
        if (out) ingested++;
      }
    }

    res.status(201).json({ status: 'completed', sequencesIngested: ingested });
  } catch (err) {
    next(err);
  }
});

// GET /v1/train/status
router.get('/status', async (req, res, next) => {
  try {
    const r = await query(
      `SELECT id, status, corpus_size, sequences_ingested, error, started_at, finished_at, created_at
         FROM training_jobs WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [req.tenant.id]
    );
    const agg = await query(
      `SELECT COUNT(*)::int AS total,
              COALESCE(SUM(sequences_ingested), 0)::int AS sequences,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
         FROM training_jobs WHERE tenant_id = $1`,
      [req.tenant.id]
    );

    const ls = await getModule(req.tenant, 'languageSystem');
    const development = ls && typeof ls.getDevelopmentState === 'function'
      ? ls.getDevelopmentState()
      : null;

    res.json({ summary: agg.rows[0], jobs: r.rows, development });
  } catch (err) {
    next(err);
  }
});

export default router;
