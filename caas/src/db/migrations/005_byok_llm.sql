-- caas/src/db/migrations/005_byok_llm.sql
-- Fase 8: BYOK configurable desde la UI.
-- Añade modelo, estado de validación y key por defecto por tenant.

ALTER TABLE byok_keys ADD COLUMN IF NOT EXISTS model VARCHAR(120);
ALTER TABLE byok_keys ADD COLUMN IF NOT EXISTS base_url TEXT;
ALTER TABLE byok_keys ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE byok_keys ADD COLUMN IF NOT EXISTS last_validated_at TIMESTAMPTZ;
ALTER TABLE byok_keys ADD COLUMN IF NOT EXISTS is_valid BOOLEAN;
ALTER TABLE byok_keys ADD COLUMN IF NOT EXISTS validation_error TEXT;

-- Un solo default por tenant. Índice parcial: solo una fila is_default=true.
CREATE UNIQUE INDEX IF NOT EXISTS idx_byok_one_default_per_tenant
  ON byok_keys(tenant_id) WHERE is_default = TRUE;

-- Backfill: la key más antigua de cada tenant pasa a ser default si no hay ninguna.
UPDATE byok_keys b
   SET is_default = TRUE
 WHERE b.id IN (
   SELECT DISTINCT ON (tenant_id) id
     FROM byok_keys
    ORDER BY tenant_id, created_at ASC
 )
   AND NOT EXISTS (
     SELECT 1 FROM byok_keys d
      WHERE d.tenant_id = b.tenant_id AND d.is_default = TRUE
   );
