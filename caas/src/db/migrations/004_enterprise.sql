-- caas/src/db/migrations/004_enterprise.sql
-- Fase 6: usuarios/RBAC, SSO, audit log, backups. Idempotente.

-- ── Usuarios del tenant con rol ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email         VARCHAR(255) NOT NULL,
  password_hash VARCHAR(255),
  role          VARCHAR(20) NOT NULL DEFAULT 'member'
                CHECK (role IN ('owner','admin','member','viewer')),
  provider      VARCHAR(30) NOT NULL DEFAULT 'local',
  provider_id   VARCHAR(255),
  last_login_at TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, email)
);
CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_provider
  ON users(provider, provider_id) WHERE provider_id IS NOT NULL;

-- Backfill: cada tenant existente obtiene un owner con el email del tenant.
INSERT INTO users (tenant_id, email, password_hash, role, provider)
SELECT t.id, t.email, t.password_hash, 'owner', 'local'
  FROM tenants t
 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.tenant_id = t.id AND u.email = t.email);

-- ── Audit log ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   UUID REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  action      VARCHAR(100) NOT NULL,
  resource    VARCHAR(120),
  method      VARCHAR(10),
  path        VARCHAR(255),
  status      INT,
  ip          VARCHAR(64),
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_tenant_created
  ON audit_log(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action
  ON audit_log(action, created_at DESC);

-- ── Backups ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS backups (
  id          BIGSERIAL PRIMARY KEY,
  filename    VARCHAR(255) NOT NULL,
  size_bytes  BIGINT NOT NULL DEFAULT 0,
  location    VARCHAR(500) NOT NULL,
  status      VARCHAR(20) NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending','completed','failed')),
  error       TEXT,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_backups_started ON backups(started_at DESC);
