// caas/src/api/v1/byok.js
import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import {
  saveKey,
  listKeys,
  getKey,
  updateKey,
  setDefault,
  deleteKey,
  validateKey,
} from '../../gateway/byok.js';
import { publicCatalog, PROVIDER_IDS } from '../../config/llm-providers.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'byok' }));

const providerEnum = z.enum(PROVIDER_IDS);

const saveSchema = z.object({
  provider: providerEnum,
  apiKey: z.string().min(8).max(500),
  label: z.string().max(100).optional(),
  model: z.string().max(120).optional(),
  baseUrl: z.string().url().max(300).optional(),
  makeDefault: z.boolean().optional(),
});

const updateSchema = z.object({
  label: z.string().max(100).optional(),
  model: z.string().max(120).optional(),
  baseUrl: z.string().url().max(300).optional(),
  makeDefault: z.boolean().optional(),
});

const idSchema = z.string().uuid();

// Catálogo de proveedores y modelos. Lo consume el dashboard para pintar
// el selector. No requiere datos del tenant, pero sí autenticación.
router.get('/providers', (req, res) => {
  res.json({ providers: publicCatalog() });
});

router.get('/', async (req, res, next) => {
  try {
    res.json({ keys: await listKeys(req.tenant.id) });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    res.json({ key: await getKey(req.tenant.id, id) });
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const body = saveSchema.parse(req.body);
    const saved = await saveKey(req.tenant.id, body);
    res.status(201).json({ key: saved });
  } catch (err) {
    next(err);
  }
});

router.put('/:id', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const body = updateSchema.parse(req.body);
    res.json({ key: await updateKey(req.tenant.id, id, body) });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/default', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    res.json({ key: await setDefault(req.tenant.id, id) });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    res.json(await deleteKey(req.tenant.id, id));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/validate', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const result = await validateKey(req.tenant.id, id);
    res.status(result.valid ? 200 : 422).json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
