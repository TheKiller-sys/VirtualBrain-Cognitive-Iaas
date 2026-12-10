-- caas/src/db/migrations/002_runtime.sql
-- Fase 2: sesiones, mensajes y memoria por tenant. Idempotente.

CREATE TABLE IF NOT EXISTS sessions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brain_id    UUID,
  title       VARCHAR(255),
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sessions_tenant_updated
  ON sessions(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_tenant_open
  ON sessions(tenant_id) WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS messages (
  id          BIGSERIAL PRIMARY KEY,
  session_id  UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  role        VARCHAR(20) NOT NULL CHECK (role IN ('user','assistant','system','tool')),
  content     TEXT NOT NULL,
  intent      VARCHAR(80),
  tokens_in   INT NOT NULL DEFAULT 0,
  tokens_out  INT NOT NULL DEFAULT 0,
  latency_ms  INT NOT NULL DEFAULT 0,
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_messages_session_created
  ON messages(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_tenant_created
  ON messages(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS memories (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id  UUID REFERENCES sessions(id) ON DELETE SET NULL,
  kind        VARCHAR(30) NOT NULL DEFAULT 'episodic'
              CHECK (kind IN ('episodic','semantic','procedural','identity')),
  content     TEXT NOT NULL,
  importance  REAL NOT NULL DEFAULT 0.5,
  embedding   JSONB,
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  access_count INT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_memories_tenant_kind
  ON memories(tenant_id, kind, created_at DESC);
-- Búsqueda full-text en español sin depender de embeddings externos.
CREATE INDEX IF NOT EXISTS idx_memories_fts
  ON memories USING GIN (to_tsvector('spanish', content));

CREATE TABLE IF NOT EXISTS identities (
  tenant_id   UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  name        VARCHAR(120),
  persona     TEXT,
  values      JSONB NOT NULL DEFAULT '[]'::jsonb,
  traits      JSONB NOT NULL DEFAULT '{}'::jsonb,
  style       JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS brain_checkpoints (
  tenant_id   UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  state       JSONB NOT NULL DEFAULT '{}'::jsonb,
  version     INT NOT NULL DEFAULT 1,
  saved_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
