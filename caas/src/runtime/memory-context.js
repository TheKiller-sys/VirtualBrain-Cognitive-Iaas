// caas/src/runtime/memory-context.js
// Memoria persistente por tenant: store, búsqueda full-text y construcción
// del bloque de contexto que se inyecta en el prompt.
import { query } from '../db/postgres.js';
import { ApiError } from '../gateway/errors.js';

const MAX_CONTEXT_ITEMS = 8;
const MAX_CONTEXT_CHARS = 2400;

export async function storeMemory(tenant, { content, kind = 'episodic', importance = 0.5, sessionId = null, metadata = {} }) {
  if (!content || content.trim().length === 0) throw ApiError.badRequest('content vacío');
  const res = await query(
    `INSERT INTO memories (tenant_id, session_id, kind, content, importance, metadata)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING id, kind, content, importance, created_at`,
    [tenant.id, sessionId, kind, content.trim(), importance, JSON.stringify(metadata)]
  );
  return res.rows[0];
}

/**
 * Búsqueda híbrida: full-text (ts_rank) + recencia + importancia.
 * Sin embeddings externos: funciona offline y sin coste por token.
 */
export async function searchMemory(tenant, queryText, { limit = 10, kind = null } = {}) {
  const q = (queryText || '').trim();
  if (!q) {
    const res = await query(
      `SELECT id, kind, content, importance, created_at
         FROM memories WHERE tenant_id = $1 AND ($2::text IS NULL OR kind = $2)
        ORDER BY created_at DESC LIMIT $3`,
      [tenant.id, kind, Math.min(limit, 100)]
    );
    return res.rows;
  }

  const res = await query(
    `SELECT id, kind, content, importance, created_at,
            ts_rank(to_tsvector('spanish', content), plainto_tsquery('spanish', $2)) AS rank
       FROM memories
      WHERE tenant_id = $1
        AND ($3::text IS NULL OR kind = $3)
        AND to_tsvector('spanish', content) @@ plainto_tsquery('spanish', $2)
      ORDER BY rank DESC, importance DESC, created_at DESC
      LIMIT $4`,
    [tenant.id, q, kind, Math.min(limit, 100)]
  );

  if (res.rowCount === 0) {
    // Fallback ILIKE si el stemming español no matchea (nombres propios, siglas).
    const like = await query(
      `SELECT id, kind, content, importance, created_at, 0.1::real AS rank
         FROM memories
        WHERE tenant_id = $1 AND ($3::text IS NULL OR kind = $3) AND content ILIKE '%' || $2 || '%'
        ORDER BY created_at DESC LIMIT $4`,
      [tenant.id, q, kind, Math.min(limit, 100)]
    );
    return like.rows;
  }
  return res.rows;
}

export async function touchMemory(tenant, ids) {
  if (!ids?.length) return;
  await query(
    `UPDATE memories SET accessed_at = NOW(), access_count = access_count + 1
      WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
    [tenant.id, ids]
  );
}

export async function deleteMemory(tenant, id) {
  const res = await query(`DELETE FROM memories WHERE tenant_id = $1 AND id = $2 RETURNING id`, [
    tenant.id,
    id,
  ]);
  if (res.rowCount === 0) throw ApiError.notFound('Memoria no encontrada');
  return { deleted: true, id };
}

export async function memoryStats(tenant) {
  const res = await query(
    `SELECT kind, COUNT(*)::int AS n, AVG(importance)::real AS avg_importance
       FROM memories WHERE tenant_id = $1 GROUP BY kind`,
    [tenant.id]
  );
  const total = res.rows.reduce((a, r) => a + r.n, 0);
  return { total, byKind: res.rows };
}

/**
 * Construye el bloque de contexto para el prompt.
 * Devuelve string vacío si no hay memorias relevantes.
 */
export async function buildMemoryContext(tenant, queryText) {
  const items = await searchMemory(tenant, queryText, { limit: MAX_CONTEXT_ITEMS });
  if (items.length === 0) return { text: '', items: [] };

  await touchMemory(tenant, items.map((i) => i.id)).catch(() => {});

  const lines = [];
  let chars = 0;
  for (const item of items) {
    const line = `- [${item.kind}] ${item.content}`;
    if (chars + line.length > MAX_CONTEXT_CHARS) break;
    lines.push(line);
    chars += line.length;
  }
  return {
    text: lines.length ? `Memoria relevante del tenant:\n${lines.join('\n')}` : '',
    items,
  };
}
