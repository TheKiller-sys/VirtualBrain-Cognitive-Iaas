// caas/src/gateway/byok.js
// BYOK manager: guarda API keys de proveedores cifradas con AES-256-GCM.
// NUNCA devuelve la key descifrada por API.
//
// Fase 8: soporta modelo por key, base_url para proveedores custom,
// validación real contra el proveedor y una key marcada como default por tenant.
import { query } from '../db/postgres.js';
import { encrypt, decrypt } from '../utils/crypto.js';
import { ApiError } from './errors.js';
import { logger } from '../utils/logger.js';
import { PROVIDERS, getProvider, isKnownProvider, defaultModelFor } from '../config/llm-providers.js';

export const ALLOWED_PROVIDERS = new Set(Object.keys(PROVIDERS));

export function assertProvider(provider) {
  if (!isKnownProvider(provider)) {
    throw ApiError.badRequest(
      `Provider no soportado: ${provider}. Válidos: ${[...ALLOWED_PROVIDERS].join(', ')}`
    );
  }
}

function normalizeLabel(label) {
  const l = (label || 'default').trim();
  if (!l) return 'default';
  if (l.length > 100) throw ApiError.badRequest('label supera 100 caracteres');
  return l;
}

// El modelo es libre: los catálogos de proveedores se quedan obsoletos en
// semanas. Solo validamos forma (no vacío, longitud razonable, sin espacios).
// Si el usuario deja el campo vacío, se usa el default del proveedor.
function normalizeModel(provider, model) {
  const p = getProvider(provider);
  if (!model || !String(model).trim()) return p?.defaultModel || null;
  const m = String(model).trim();
  if (m.length > 120) throw ApiError.badRequest('model supera 120 caracteres');
  if (/\s/.test(m)) throw ApiError.badRequest('model no puede contener espacios');
  return m;
}


function normalizeBaseUrl(provider, baseUrl) {
  const p = getProvider(provider);
  if (p?.baseUrl) return p.baseUrl;
  // Solo 'custom' llega aquí sin baseUrl propio.
  if (!baseUrl || !/^https?:\/\//.test(baseUrl)) {
    throw ApiError.badRequest(`El proveedor ${provider} requiere baseUrl http(s)`);
  }
  return baseUrl.replace(/\/+$/, '');
}

/** Metadata pública de una key. Nunca incluye encrypted_key ni la key en claro. */
function toPublic(row) {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    model: row.model,
    base_url: row.base_url,
    is_default: row.is_default,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    last_validated_at: row.last_validated_at,
    is_valid: row.is_valid,
    validation_error: row.validation_error,
    key_hint: row.key_hint || null,
  };
}

const SELECT_PUBLIC = `
  SELECT id, provider, label, model, base_url, is_default, created_at,
         last_used_at, last_validated_at, is_valid, validation_error,
         CASE WHEN encrypted_key IS NULL THEN NULL ELSE '••••' END AS key_hint
    FROM byok_keys`;

export async function saveKey(tenantId, { provider, apiKey, label, model, baseUrl, makeDefault }) {
  assertProvider(provider);
  if (!apiKey || apiKey.length < 8) throw ApiError.badRequest('apiKey inválida');

  const lbl = normalizeLabel(label);
  const mdl = normalizeModel(provider, model);
  const url = normalizeBaseUrl(provider, baseUrl);
  const encrypted = encrypt(apiKey);

  // Si es la primera key del tenant, es default automáticamente.
  const count = await query(`SELECT COUNT(*)::int AS n FROM byok_keys WHERE tenant_id = $1`, [tenantId]);
  const isFirst = count.rows[0].n === 0;
  const wantDefault = Boolean(makeDefault) || isFirst;

  if (wantDefault) {
    await query(`UPDATE byok_keys SET is_default = FALSE WHERE tenant_id = $1 AND is_default = TRUE`, [
      tenantId,
    ]);
  }

  const res = await query(
    `INSERT INTO byok_keys (tenant_id, provider, encrypted_key, label, model, base_url, is_default)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (tenant_id, provider, label)
     DO UPDATE SET encrypted_key = EXCLUDED.encrypted_key,
                   model = EXCLUDED.model,
                   base_url = EXCLUDED.base_url,
                   is_default = byok_keys.is_default OR EXCLUDED.is_default,
                   is_valid = NULL,
                   validation_error = NULL,
                   last_validated_at = NULL,
                   created_at = NOW()
     RETURNING id`,
    [tenantId, provider, encrypted, lbl, mdl, url, wantDefault]
  );

  const row = await query(`${SELECT_PUBLIC} WHERE id = $1`, [res.rows[0].id]);
  return toPublic(row.rows[0]);
}

export async function listKeys(tenantId) {
  const res = await query(
    `${SELECT_PUBLIC} WHERE tenant_id = $1 ORDER BY is_default DESC, created_at DESC`,
    [tenantId]
  );
  return res.rows.map(toPublic);
}

export async function getKey(tenantId, id) {
  const res = await query(`${SELECT_PUBLIC} WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
  if (res.rowCount === 0) throw ApiError.notFound('BYOK key no encontrada');
  return toPublic(res.rows[0]);
}

export async function updateKey(tenantId, id, { label, model, baseUrl, makeDefault }) {
  const current = await query(
    `SELECT provider, label FROM byok_keys WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id]
  );
  if (current.rowCount === 0) throw ApiError.notFound('BYOK key no encontrada');
  const { provider } = current.rows[0];

  const sets = [];
  const vals = [];
  let i = 1;

  if (label !== undefined) {
    sets.push(`label = $${i++}`);
    vals.push(normalizeLabel(label));
  }
  if (model !== undefined) {
    sets.push(`model = $${i++}`);
    vals.push(normalizeModel(provider, model));
  }
  if (baseUrl !== undefined) {
    sets.push(`base_url = $${i++}`);
    vals.push(normalizeBaseUrl(provider, baseUrl));
  }
  if (sets.length === 0 && !makeDefault) throw ApiError.badRequest('Nada que actualizar');

  if (makeDefault) {
    await query(`UPDATE byok_keys SET is_default = FALSE WHERE tenant_id = $1 AND is_default = TRUE`, [
      tenantId,
    ]);
    sets.push(`is_default = TRUE`);
  }

  if (sets.length > 0) {
    vals.push(tenantId, id);
    await query(
      `UPDATE byok_keys SET ${sets.join(', ')} WHERE tenant_id = $${i++} AND id = $${i}`,
      vals
    );
  }

  return getKey(tenantId, id);
}

export async function setDefault(tenantId, id) {
  return updateKey(tenantId, id, { makeDefault: true });
}

export async function deleteKey(tenantId, id) {
  const res = await query(
    `DELETE FROM byok_keys WHERE tenant_id = $1 AND id = $2 RETURNING id, is_default`,
    [tenantId, id]
  );
  if (res.rowCount === 0) throw ApiError.notFound('BYOK key no encontrada');

  // Si borramos la default, promovemos la más antigua que quede.
  if (res.rows[0].is_default) {
    await query(
      `UPDATE byok_keys SET is_default = TRUE
        WHERE id = (SELECT id FROM byok_keys WHERE tenant_id = $1 ORDER BY created_at ASC LIMIT 1)`,
      [tenantId]
    );
  }
  return { deleted: true, id };
}

/**
 * Uso interno del runtime: descifra la key para llamar al proveedor.
 * NO exponer esto en ningún endpoint.
 *
 * Resolución: si se pasa provider, busca esa key (default o la primera).
 * Si no, usa la key marcada is_default del tenant.
 */
export async function getDecryptedKey(tenantId, provider = null, label = null) {
  let sql;
  let params;

  if (provider && label) {
    sql = `SELECT id, encrypted_key, provider, model, base_url FROM byok_keys
            WHERE tenant_id = $1 AND provider = $2 AND label = $3`;
    params = [tenantId, provider, label];
  } else if (provider) {
    sql = `SELECT id, encrypted_key, provider, model, base_url FROM byok_keys
            WHERE tenant_id = $1 AND provider = $2
            ORDER BY is_default DESC, created_at ASC LIMIT 1`;
    params = [tenantId, provider];
  } else {
    sql = `SELECT id, encrypted_key, provider, model, base_url FROM byok_keys
            WHERE tenant_id = $1 AND is_default = TRUE LIMIT 1`;
    params = [tenantId];
  }

  const res = await query(sql, params);
  if (res.rowCount === 0) {
    throw ApiError.notFound(
      provider ? `No hay BYOK para ${provider}` : 'No hay BYOK configurada para este tenant'
    );
  }

  const row = res.rows[0];
  const plaintext = decrypt(row.encrypted_key);
  await query(`UPDATE byok_keys SET last_used_at = NOW() WHERE id = $1`, [row.id]);
  return {
    apiKey: plaintext,
    provider: row.provider,
    model: row.model,
    baseUrl: row.base_url,
    id: row.id,
  };
}

/**
 * Validación REAL contra el proveedor: hace una llamada mínima y comprueba
 * que responde 2xx. Persiste el resultado en la fila.
 */
export async function validateKey(tenantId, id) {
  const res = await query(
    `SELECT provider, encrypted_key, model, base_url FROM byok_keys WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id]
  );
  if (res.rowCount === 0) throw ApiError.notFound('BYOK key no encontrada');

  const { provider, encrypted_key, model, base_url } = res.rows[0];
  const apiKey = decrypt(encrypted_key);
  const p = getProvider(provider);

  let valid = false;
  let error = null;
  let latencyMs = null;

  const started = Date.now();
  try {
    const result = await pingProvider({ provider, apiKey, model: model || p?.defaultModel, baseUrl: base_url });
    valid = result.ok;
    error = result.error;
  } catch (err) {
    valid = false;
    error = err.message?.slice(0, 300) || 'error desconocido';
    logger.warn({ err, provider }, 'byok: validación falló');
  }
  latencyMs = Date.now() - started;

  await query(
    `UPDATE byok_keys
        SET is_valid = $1, validation_error = $2, last_validated_at = NOW()
      WHERE tenant_id = $3 AND id = $4`,
    [valid, error, tenantId, id]
  );

  return { valid, provider, model: model || p?.defaultModel, error, latencyMs };
}

const PING_TIMEOUT_MS = 15000;

async function pingProvider({ provider, apiKey, model, baseUrl }) {
  const p = getProvider(provider);
  const mode = p?.mode || 'openai';
  const base = baseUrl || p?.baseUrl;
  if (!base) return { ok: false, error: 'baseUrl no configurada' };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PING_TIMEOUT_MS);

  try {
    if (mode === 'anthropic') {
      // /models es la llamada más barata de Anthropic.
      const r = await fetch(`${base}/models?limit=1`, {
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        signal: ctrl.signal,
      });
      if (r.ok) return { ok: true };
      return { ok: false, error: await describeFailure(r) };
    }

    if (mode === 'google') {
      const r = await fetch(`${base}/models?key=${encodeURIComponent(apiKey)}&pageSize=1`, {
        signal: ctrl.signal,
      });
      if (r.ok) return { ok: true };
      return { ok: false, error: await describeFailure(r) };
    }

    if (mode === 'cohere') {
      const r = await fetch(`${base}/models?page_size=1`, {
        headers: { authorization: `Bearer ${apiKey}` },
        signal: ctrl.signal,
      });
      if (r.ok) return { ok: true };
      return { ok: false, error: await describeFailure(r) };
    }

    // OpenAI-compatible: GET /models es barato y valida la key.
    const r = await fetch(`${base}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: ctrl.signal,
    });
    if (r.ok) return { ok: true };
    return { ok: false, error: await describeFailure(r) };
  } catch (err) {
    if (err.name === 'AbortError') return { ok: false, error: `timeout ${PING_TIMEOUT_MS}ms` };
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function describeFailure(res) {
  let body = '';
  try {
    body = (await res.text()).slice(0, 200);
  } catch {
    /* ignore */
  }
  if (res.status === 401) return 'API key rechazada (401)';
  if (res.status === 403) return 'API key sin permisos (403)';
  if (res.status === 429) return 'Rate limit del proveedor (429) — la key parece válida';
  return `HTTP ${res.status}${body ? `: ${body}` : ''}`;
}

export { defaultModelFor };
