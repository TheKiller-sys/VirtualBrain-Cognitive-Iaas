// caas/src/gateway/auth.js
// Autenticación por API key (hash SHA-256) y JWT. Inyecta req.tenant.
import jwt from 'jsonwebtoken';
import { query } from '../db/postgres.js';
import { hashApiKey } from '../utils/crypto.js';
import { env } from '../config/env.js';
import { ApiError } from './errors.js';
import { getPlan } from '../config/plans.js';

export function signToken(tenant) {
  return jwt.sign({ sub: tenant.id, email: tenant.email, plan: tenant.plan }, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN,
  });
}

export function verifyToken(token) {
  try {
    return jwt.verify(token, env.JWT_SECRET);
  } catch {
    throw ApiError.unauthorized('Token inválido o expirado');
  }
}

async function loadTenantByApiKey(apiKey) {
  const hash = hashApiKey(apiKey);
  const res = await query(
    `SELECT t.id, t.email, t.name, t.plan, k.id AS key_id, k.rate_limit
       FROM api_keys k
       JOIN tenants t ON t.id = k.tenant_id
      WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
    [hash]
  );
  if (res.rowCount === 0) throw ApiError.unauthorized('API key inválida');
  return res.rows[0];
}

async function loadTenantById(id) {
  const res = await query('SELECT id, email, name, plan FROM tenants WHERE id = $1', [id]);
  if (res.rowCount === 0) throw ApiError.unauthorized('Tenant no existe');
  return res.rows[0];
}

/**
 * Middleware de autenticación. Acepta:
 *   Authorization: Bearer <jwt>          → sesión de dashboard
 *   Authorization: Bearer <api key>      → clientes OpenAI-compatibles (AetherCode, LangChain…)
 *   X-API-Key: <api key>                 → API nativa
 *
 * El Bearer con prefijo de API key (cbk_) se trata como API key, no como JWT.
 * Esto permite que cualquier cliente que hable el protocolo OpenAI use CaaS
 * sin configuración extra de headers.
 */
export async function authenticate(req, _res, next) {
  try {
    const authHeader = req.headers.authorization;
    const apiKeyHeader = req.headers['x-api-key'];

    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();

      // Bearer con API key (no JWT): clientes OpenAI-compatibles
      if (token.startsWith('cbk_')) {
        const row = await loadTenantByApiKey(token);
        req.tenant = {
          id: row.id,
          email: row.email,
          name: row.name,
          plan: row.plan,
          planConfig: getPlan(row.plan),
          keyId: row.key_id,
          authMethod: 'api_key',
        };
        return next();
      }

      // Bearer con JWT: dashboard
      const payload = verifyToken(token);
      const tenant = await loadTenantById(payload.sub);
      req.tenant = { ...tenant, planConfig: getPlan(tenant.plan), authMethod: 'jwt' };
      return next();
    }

    if (apiKeyHeader) {
      const row = await loadTenantByApiKey(apiKeyHeader);
      req.tenant = {
        id: row.id,
        email: row.email,
        name: row.name,
        plan: row.plan,
        planConfig: getPlan(row.plan),
        keyId: row.key_id,
        authMethod: 'api_key',
      };
      return next();
    }

    throw ApiError.unauthorized('Falta Authorization o X-API-Key');
  } catch (err) {
    next(err);
  }
}
