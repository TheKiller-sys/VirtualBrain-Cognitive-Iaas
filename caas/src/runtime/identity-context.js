// caas/src/runtime/identity-context.js
// Identidad por tenant: nombre, persona, valores, rasgos y estilo.
import { query } from '../db/postgres.js';
import { ApiError } from '../gateway/errors.js';

const DEFAULTS = {
  name: null,
  persona: null,
  values: [],
  traits: {},
  style: {},
};

export async function getIdentity(tenant) {
  const res = await query(
    `SELECT name, persona, values, traits, style, updated_at
       FROM identities WHERE tenant_id = $1`,
    [tenant.id]
  );
  if (res.rowCount === 0) return { ...DEFAULTS, updated_at: null, isDefault: true };
  return { ...res.rows[0], isDefault: false };
}

export async function upsertIdentity(tenant, patch) {
  const current = await getIdentity(tenant);
  const next = {
    name: patch.name !== undefined ? patch.name : current.name,
    persona: patch.persona !== undefined ? patch.persona : current.persona,
    values: patch.values !== undefined ? patch.values : current.values,
    traits: patch.traits !== undefined ? patch.traits : current.traits,
    style: patch.style !== undefined ? patch.style : current.style,
  };

  if (next.name && String(next.name).length > 120) throw ApiError.badRequest('name demasiado largo');
  if (next.persona && String(next.persona).length > 8000) throw ApiError.badRequest('persona demasiado larga');
  if (!Array.isArray(next.values)) throw ApiError.badRequest('values debe ser array');
  if (next.values.length > 32) throw ApiError.badRequest('máximo 32 valores');

  const res = await query(
    `INSERT INTO identities (tenant_id, name, persona, values, traits, style, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,NOW())
     ON CONFLICT (tenant_id) DO UPDATE SET
       name = EXCLUDED.name,
       persona = EXCLUDED.persona,
       values = EXCLUDED.values,
       traits = EXCLUDED.traits,
       style = EXCLUDED.style,
       updated_at = NOW()
     RETURNING name, persona, values, traits, style, updated_at`,
    [
      tenant.id,
      next.name,
      next.persona,
      JSON.stringify(next.values),
      JSON.stringify(next.traits),
      JSON.stringify(next.style),
    ]
  );
  return { ...res.rows[0], isDefault: false };
}

/**
 * Bloque de identidad para el prompt. Vacío si el tenant no configuró nada.
 */
export async function buildIdentityContext(tenant) {
  const id = await getIdentity(tenant);
  if (id.isDefault && !id.name && !id.persona) return { text: '', identity: id };

  const parts = [];
  if (id.name) parts.push(`Te llamas ${id.name}.`);
  if (id.persona) parts.push(id.persona);
  if (Array.isArray(id.values) && id.values.length) {
    parts.push(`Tus valores: ${id.values.join(', ')}.`);
  }
  const traits = id.traits || {};
  const traitKeys = Object.keys(traits);
  if (traitKeys.length) {
    parts.push(`Rasgos: ${traitKeys.map((k) => `${k}=${traits[k]}`).join(', ')}.`);
  }
  const style = id.style || {};
  if (style.tone) parts.push(`Tono: ${style.tone}.`);
  if (style.language) parts.push(`Idioma preferido: ${style.language}.`);

  return { text: parts.join(' '), identity: id };
}
