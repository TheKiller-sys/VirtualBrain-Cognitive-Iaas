// caas/src/gateway/rbac.js
// Control de acceso por rol. 4 roles: owner > admin > member > viewer.
// Se apoya en req.tenant (auth.js) y resuelve el rol del usuario autenticado.
import { query } from '../db/postgres.js';
import { ApiError } from './errors.js';
import { logger } from '../utils/logger.js';

export const ROLES = ['owner', 'admin', 'member', 'viewer'];

// Jerarquía: un rol incluye los permisos de los que están por debajo.
const RANK = { owner: 4, admin: 3, member: 2, viewer: 1 };

// Acciones sensibles y rol mínimo requerido.
export const PERMISSIONS = {
  'tenant:read': 'viewer',
  'tenant:write': 'admin',
  'tenant:delete': 'owner',
  'keys:read': 'member',
  'keys:write': 'admin',
  'byok:read': 'member',
  'byok:write': 'admin',
  'brain:read': 'viewer',
  'brain:write': 'member',
  'brain:delete': 'admin',
  'users:read': 'admin',
  'users:write': 'admin',
  'users:delete': 'owner',
  'audit:read': 'admin',
  'backup:read': 'admin',
  'backup:run': 'owner',
  'admin:read': 'member',
};

export function rank(role) {
  return RANK[role] || 0;
}

export function hasPermission(role, permission) {
  const need = PERMISSIONS[permission];
  if (!need) return false;
  return rank(role) >= rank(need);
}

/**
 * Resuelve el rol efectivo del request.
 * - JWT: busca el usuario por id (payload.uid) o por email del tenant.
 * - API key: hereda el rol del owner del tenant (las keys son del tenant).
 * El resultado se cachea en req.role para no repetir la query.
 */
export async function resolveRole(req) {
  if (req.role) return req.role;

  const tenant = req.tenant;
  if (!tenant) throw ApiError.unauthorized('Sin tenant');

  if (tenant.authMethod === 'jwt' && tenant.userId) {
    const r = await query('SELECT role FROM users WHERE id = $1 AND tenant_id = $2', [
      tenant.userId,
      tenant.id,
    ]);
    req.role = r.rowCount ? r.rows[0].role : 'viewer';
    return req.role;
  }

  // API key: rol máximo del tenant (owner) — la key representa al tenant.
  req.role = 'owner';
  return req.role;
}

/**
 * Middleware factory: exige un permiso concreto.
 * Devuelve 403 (no 401) cuando el usuario está autenticado pero no autorizado.
 */
export function requirePermission(permission) {
  return async (req, _res, next) => {
    try {
      const role = await resolveRole(req);
      if (!hasPermission(role, permission)) {
        logger.debug({ role, permission, requestId: req.id }, 'rbac denied');
        throw ApiError.forbidden(
          `El rol '${role}' no tiene el permiso '${permission}'`,
          { permission, requiredRole: PERMISSIONS[permission], role }
        );
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Middleware que exige uno de varios roles explícitos. */
export function requireRole(...roles) {
  return async (req, _res, next) => {
    try {
      const role = await resolveRole(req);
      if (!roles.includes(role)) {
        throw ApiError.forbidden(`Se requiere uno de: ${roles.join(', ')}`, { role });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
