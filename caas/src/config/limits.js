// caas/src/config/limits.js
// Límites operativos centralizados. Un solo sitio para timeouts, tamaños y
// concurrencia. Si algo hay que ajustar en producción, se ajusta aquí.

function num(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export const HTTP_BODY_LIMIT = process.env.HTTP_BODY_LIMIT || '1mb';
export const HTTP_REQUEST_TIMEOUT_MS = num('HTTP_REQUEST_TIMEOUT_MS', 60000);
export const HTTP_HEADERS_TIMEOUT_MS = num('HTTP_HEADERS_TIMEOUT_MS', 66000);
export const HTTP_KEEPALIVE_TIMEOUT_MS = num('HTTP_KEEPALIVE_TIMEOUT_MS', 65000);

export const LLM_TIMEOUT_MS = num('LLM_TIMEOUT_MS', 45000);
export const LLM_MAX_TOKENS = num('LLM_MAX_TOKENS', 800);

export const DB_POOL_MAX = num('DB_POOL_MAX', 20);
export const DB_IDLE_TIMEOUT_MS = num('DB_IDLE_TIMEOUT_MS', 30000);
export const DB_CONNECTION_TIMEOUT_MS = num('DB_CONNECTION_TIMEOUT_MS', 5000);

export const REDIS_CONNECT_TIMEOUT_MS = num('REDIS_CONNECT_TIMEOUT_MS', 5000);

export const BRAIN_POOL_MAX = num('BRAIN_POOL_MAX', 10);
export const BRAIN_IDLE_EVICT_MS = num('BRAIN_IDLE_EVICT_MS', 30 * 60 * 1000);

export const SHUTDOWN_GRACE_MS = num('SHUTDOWN_GRACE_MS', 30000);

export const HEALTH_CHECK_TIMEOUT_MS = num('HEALTH_CHECK_TIMEOUT_MS', 2000);

export const MAX_MESSAGE_CHARS = num('MAX_MESSAGE_CHARS', 32000);
export const MAX_MEMORY_CONTENT_CHARS = num('MAX_MEMORY_CONTENT_CHARS', 16000);
export const MAX_SESSIONS_PER_TENANT = num('MAX_SESSIONS_PER_TENANT', 200);

export const SSE_HEARTBEAT_MS = num('SSE_HEARTBEAT_MS', 15000);

export default {
  HTTP_BODY_LIMIT,
  HTTP_REQUEST_TIMEOUT_MS,
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEPALIVE_TIMEOUT_MS,
  LLM_TIMEOUT_MS,
  LLM_MAX_TOKENS,
  DB_POOL_MAX,
  DB_IDLE_TIMEOUT_MS,
  DB_CONNECTION_TIMEOUT_MS,
  REDIS_CONNECT_TIMEOUT_MS,
  BRAIN_POOL_MAX,
  BRAIN_IDLE_EVICT_MS,
  SHUTDOWN_GRACE_MS,
  HEALTH_CHECK_TIMEOUT_MS,
  MAX_MESSAGE_CHARS,
  MAX_MEMORY_CONTENT_CHARS,
  MAX_SESSIONS_PER_TENANT,
  SSE_HEARTBEAT_MS,
};
