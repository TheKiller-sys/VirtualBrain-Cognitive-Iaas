// caas/src/gateway/audit.js
// Registro de auditoría de toda mutación autenticada.
// Escribe en audit_log de forma asíncrona y no bloqueante: si falla el insert,
// la request sigue su curso (auditar no debe tumbar el servicio).
import { query } from '../db/postgres.js';
import { logger } from '../utils/logger.js';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Rutas que no se auditan (ruido o datos sensibles).
const SKIP = [/^\/v1\/auth\/(login|register)$/, /^\/v1\/ping$/, /^\/metrics$/];

function shouldAudit(req) {
  if (!MUTATING.has(req.method)) return false;
  const path = req.originalUrl.split('?')[0];
  if (SKIP.some((re) => re.test(path))) return false;
  return true;
}

// Mapa path → acción legible.
function actionFor(req) {
  const path = req.originalUrl.split('?')[0].replace(/^\/v1\//, '');
  const verb = { POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete' }[req.method];
  return `${verb}.${path.split('/').filter(Boolean).slice(0, 2).join('.')}`;
}

export function auditMiddleware(req, res, next) {
  if (!shouldAudit(req)) return next();

  res.on('finish', () => {
    const tenant = req.tenant;
    if (!tenant) return;

    const entry = {
      tenant_id: tenant.id,
      user_id: tenant.userId || null,
      action: actionFor(req),
      resource: req.originalUrl.split('?')[0],
      method: req.method,
      path: req.originalUrl.split('?')[0],
      status: res.statusCode,
      ip: req.ip || req.socket?.remoteAddress || null,
      metadata: {
        requestId: req.id,
        authMethod: tenant.authMethod,
        role: req.role || null,
        bodyKeys: req.body && typeof req.body === 'object' ? Object.keys(req.body) : [],
      },
    };

    query(
      `INSERT INTO audit_log (tenant_id, user_id, action, resource, method, path, status, ip, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        entry.tenant_id,
        entry.user_id,
        entry.action,
        entry.resource,
        entry.method,
        entry.path,
        entry.status,
        entry.ip,
        JSON.stringify(entry.metadata),
      ]
    ).catch((err) => logger.warn({ err: err.message }, 'audit insert falló'));
  });

  next();
}

/** Consulta paginada del audit log de un tenant. */
export async function listAudit(tenantId, { limit = 50, offset = 0, action } = {}) {
  const params = [tenantId];
  let where = 'tenant_id = $1';
  if (action) {
    params.push(`${action}%`);
    where += ` AND action LIKE $${params.length}`;
  }
  params.push(Math.min(limit, 200), offset);
  const r = await query(
    `SELECT id, user_id, action, resource, method, status, ip, metadata, created_at
       FROM audit_log
      WHERE ${where}
      ORDER BY created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const total = await query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE ${where}`, params.slice(0, action ? 2 : 1));
  return { entries: r.rows, total: total.rows[0].n };
}
