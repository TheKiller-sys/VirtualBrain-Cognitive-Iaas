// caas/src/runtime/session-manager.js
// CRUD de sesiones y mensajes, siempre acotado a tenant_id.
import { query, withTransaction } from '../db/postgres.js';
import { ApiError } from '../gateway/errors.js';
import { getPlan } from '../config/plans.js';

export async function createSession(tenant, { title = null, metadata = {} } = {}) {
  const plan = getPlan(tenant.plan);
  const count = await query(
    `SELECT COUNT(*)::int AS n FROM sessions WHERE tenant_id = $1 AND closed_at IS NULL`,
    [tenant.id]
  );
  if (count.rows[0].n >= plan.maxSessions) {
    throw new ApiError(
      402,
      'session_limit',
      `Plan ${plan.name} permite ${plan.maxSessions} sesiones abiertas`,
      { limit: plan.maxSessions }
    );
  }
  const res = await query(
    `INSERT INTO sessions (tenant_id, title, metadata)
     VALUES ($1, $2, $3)
     RETURNING id, tenant_id, title, metadata, created_at, updated_at`,
    [tenant.id, title, JSON.stringify(metadata)]
  );
  return res.rows[0];
}

export async function listSessions(tenant, { limit = 50, includeClosed = false } = {}) {
  const res = await query(
    `SELECT s.id, s.title, s.metadata, s.created_at, s.updated_at, s.closed_at,
            (SELECT COUNT(*)::int FROM messages m WHERE m.session_id = s.id) AS message_count
       FROM sessions s
      WHERE s.tenant_id = $1
        AND ($2::bool OR s.closed_at IS NULL)
      ORDER BY s.updated_at DESC
      LIMIT $3`,
    [tenant.id, includeClosed, Math.min(limit, 200)]
  );
  return res.rows;
}

export async function getSession(tenant, sessionId) {
  const res = await query(
    `SELECT id, tenant_id, title, metadata, created_at, updated_at, closed_at
       FROM sessions WHERE id = $1 AND tenant_id = $2`,
    [sessionId, tenant.id]
  );
  if (res.rowCount === 0) throw ApiError.notFound('Sesión no encontrada');
  return res.rows[0];
}

export async function closeSession(tenant, sessionId) {
  const res = await query(
    `UPDATE sessions SET closed_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND closed_at IS NULL
      RETURNING id, closed_at`,
    [sessionId, tenant.id]
  );
  if (res.rowCount === 0) throw ApiError.notFound('Sesión no encontrada o ya cerrada');
  return res.rows[0];
}

export async function deleteSession(tenant, sessionId) {
  const res = await query(`DELETE FROM sessions WHERE id = $1 AND tenant_id = $2 RETURNING id`, [
    sessionId,
    tenant.id,
  ]);
  if (res.rowCount === 0) throw ApiError.notFound('Sesión no encontrada');
  return { deleted: true, id: sessionId };
}

export async function appendMessage(tenant, sessionId, msg) {
  const {
    role,
    content,
    intent = null,
    tokensIn = 0,
    tokensOut = 0,
    latencyMs = 0,
    metadata = {},
  } = msg;

  return withTransaction(async (client) => {
    const s = await client.query(
      `SELECT id FROM sessions WHERE id = $1 AND tenant_id = $2`,
      [sessionId, tenant.id]
    );
    if (s.rowCount === 0) throw ApiError.notFound('Sesión no encontrada');

    const r = await client.query(
      `INSERT INTO messages
         (session_id, tenant_id, role, content, intent, tokens_in, tokens_out, latency_ms, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id, role, content, intent, created_at`,
      [
        sessionId,
        tenant.id,
        role,
        content,
        intent,
        tokensIn,
        tokensOut,
        latencyMs,
        JSON.stringify(metadata),
      ]
    );
    await client.query(`UPDATE sessions SET updated_at = NOW() WHERE id = $1`, [sessionId]);
    return r.rows[0];
  });
}

export async function getHistory(tenant, sessionId, { limit = 40 } = {}) {
  await getSession(tenant, sessionId); // valida pertenencia
  const res = await query(
    `SELECT role, content, intent, created_at
       FROM messages
      WHERE session_id = $1 AND tenant_id = $2
      ORDER BY created_at DESC
      LIMIT $3`,
    [sessionId, tenant.id, Math.min(limit, 200)]
  );
  return res.rows.reverse();
}

/**
 * Resuelve la sesión a usar: la indicada, o la más reciente abierta,
 * o una nueva. Nunca cruza tenants.
 */
export async function resolveSession(tenant, sessionId) {
  if (sessionId) return getSession(tenant, sessionId);
  const res = await query(
    `SELECT id, tenant_id, title, metadata, created_at, updated_at, closed_at
       FROM sessions WHERE tenant_id = $1 AND closed_at IS NULL
      ORDER BY updated_at DESC LIMIT 1`,
    [tenant.id]
  );
  if (res.rowCount > 0) return res.rows[0];
  return createSession(tenant, { title: 'Sesión automática' });
}
