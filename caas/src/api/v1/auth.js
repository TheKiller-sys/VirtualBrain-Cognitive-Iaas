// caas/src/api/v1/auth.js
import { Router } from 'express';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { query, withTransaction } from '../../db/postgres.js';
import { generateApiKey, hashApiKey, keyPrefix } from '../../utils/crypto.js';
import { signToken, authenticate } from '../../gateway/auth.js';
import { ApiError } from '../../gateway/errors.js';
import { getPlan } from '../../config/plans.js';

const router = Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'password mínimo 8 caracteres'),
  name: z.string().max(255).optional(),
  plan: z.enum(['free', 'starter', 'pro', 'enterprise']).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

router.post('/register', async (req, res, next) => {
  try {
    const { email, password, name, plan = 'free' } = registerSchema.parse(req.body);

    const exists = await query('SELECT 1 FROM tenants WHERE email = $1', [email]);
    if (exists.rowCount > 0) throw ApiError.conflict('Email ya registrado');

    const passwordHash = await bcrypt.hash(password, 12);
    const apiKey = generateApiKey('cbk');

    const result = await withTransaction(async (client) => {
      const t = await client.query(
        `INSERT INTO tenants (email, password_hash, name, plan)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, plan, created_at`,
        [email, passwordHash, name || null, plan]
      );
      const tenant = t.rows[0];
      await client.query(
        `INSERT INTO api_keys (tenant_id, key_hash, key_prefix, label)
         VALUES ($1, $2, $3, 'default')`,
        [tenant.id, hashApiKey(apiKey), keyPrefix(apiKey)]
      );
      // El creador del tenant es su owner. Sin esta fila no hay RBAC posible:
      // resolveRole() no encuentra usuario y todo cae a 'viewer'.
      await client.query(
        `INSERT INTO users (tenant_id, email, password_hash, role, provider)
         VALUES ($1, $2, $3, 'owner', 'local')`,
        [tenant.id, email, passwordHash]
      );
      return tenant;
    });

    const token = signToken(result);
    res.status(201).json({
      tenant: result,
      apiKey,
      token,
      plan: getPlan(result.plan),
      warning: 'Guarda apiKey: no se volverá a mostrar.',
    });
  } catch (err) {
    next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = loginSchema.parse(req.body);
    const r = await query(
      'SELECT id, email, name, plan, password_hash FROM tenants WHERE email = $1',
      [email]
    );
    if (r.rowCount === 0) throw ApiError.unauthorized('Credenciales inválidas');
    const tenant = r.rows[0];
    const ok = await bcrypt.compare(password, tenant.password_hash);
    if (!ok) throw ApiError.unauthorized('Credenciales inválidas');

    const token = signToken(tenant);
    delete tenant.password_hash;
    res.json({ tenant, token, plan: getPlan(tenant.plan) });
  } catch (err) {
    next(err);
  }
});

router.get('/me', authenticate, (req, res) => {
  res.json({
    tenant: {
      id: req.tenant.id,
      email: req.tenant.email,
      name: req.tenant.name,
      plan: req.tenant.plan,
    },
    plan: req.tenant.planConfig,
    authMethod: req.tenant.authMethod,
  });
});

export default router;
