-- caas/src/db/migrations/003_core.sql
-- Fase 3: estado propio de los endpoints core (language, symbols, causal,
-- training, tools, autonomy). El cerebro guarda su estado profundo en su
-- propia DB; aquí persistimos lo que el cliente CaaS necesita consultar.

CREATE TABLE IF NOT EXISTS language_events (
    id BIGSERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    session_id UUID,
    kind VARCHAR(32) NOT NULL,
    input TEXT,
    output TEXT,
    tokens INT DEFAULT 0,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_language_events_tenant
    ON language_events (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS symbols (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    definition TEXT,
    source_domain VARCHAR(64) DEFAULT 'internal',
    strength DOUBLE PRECISION DEFAULT 0.5,
    grounding JSONB DEFAULT '[]'::jsonb,
    reinforced_count INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (tenant_id, name)
);
CREATE INDEX IF NOT EXISTS idx_symbols_tenant_strength
    ON symbols (tenant_id, strength DESC);

CREATE TABLE IF NOT EXISTS causal_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    antecedent TEXT NOT NULL,
    consequent TEXT NOT NULL,
    confidence DOUBLE PRECISION DEFAULT 0.5,
    evidence_count INT DEFAULT 0,
    source_domain VARCHAR(64) DEFAULT 'unknown',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (tenant_id, antecedent, consequent)
);
CREATE INDEX IF NOT EXISTS idx_causal_rules_tenant_conf
    ON causal_rules (tenant_id, confidence DESC);

CREATE TABLE IF NOT EXISTS training_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    status VARCHAR(20) DEFAULT 'queued',
    corpus_size INT DEFAULT 0,
    sequences_ingested INT DEFAULT 0,
    error TEXT,
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_training_jobs_tenant
    ON training_jobs (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tool_invocations (
    id BIGSERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    tool VARCHAR(120) NOT NULL,
    ok BOOLEAN DEFAULT false,
    pending BOOLEAN DEFAULT false,
    latency_ms INT DEFAULT 0,
    error TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tool_invocations_tenant
    ON tool_invocations (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS autonomy_events (
    id BIGSERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    session_id UUID,
    event VARCHAR(64) NOT NULL,
    payload JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_autonomy_events_tenant
    ON autonomy_events (tenant_id, created_at DESC);
