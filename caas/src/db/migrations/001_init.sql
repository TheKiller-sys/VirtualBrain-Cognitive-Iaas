-- caas/src/db/migrations/001_init.sql
-- Fase 0+1: tenants, api_keys, byok_keys, usage, quota_events.
-- Idempotente: usa IF NOT EXISTS en todo.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS tenants (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  name          VARCHAR(255),
  plan          VARCHAR(50) NOT NULL DEFAULT 'free',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key_hash   VARCHAR(64) UNIQUE NOT NULL,
  key_prefix VARCHAR(20) NOT NULL,
  label      VARCHAR(100),
  rate_limit INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON api_keys(tenant_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_hash_active ON api_keys(key_hash) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS byok_keys (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider      VARCHAR(50) NOT NULL,
  encrypted_key TEXT NOT NULL,
  label         VARCHAR(100),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at  TIMESTAMPTZ,
  UNIQUE (tenant_id, provider, label)
);
CREATE INDEX IF NOT EXISTS idx_byok_tenant ON byok_keys(tenant_id);

CREATE TABLE IF NOT EXISTS usage (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  endpoint    VARCHAR(120) NOT NULL,
  method      VARCHAR(10) NOT NULL,
  status      INT NOT NULL,
  tokens_in   INT NOT NULL DEFAULT 0,
  tokens_out  INT NOT NULL DEFAULT 0,
  latency_ms  INT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_usage_tenant_created ON usage(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS quota_events (
  id         BIGSERIAL PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan       VARCHAR(50) NOT NULL,
  window_key VARCHAR(20) NOT NULL,
  count      INT NOT NULL DEFAULT 0,
  reset_at   TIMESTAMPTZ NOT NULL,
  UNIQUE (tenant_id, window_key)
);
CREATE INDEX IF NOT EXISTS idx_quota_tenant ON quota_events(tenant_id);
