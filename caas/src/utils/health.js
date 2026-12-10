// caas/src/utils/health.js
// Health check profundo: comprueba Postgres, Redis, brain pool y disco.
// Cada check tiene timeout propio para que un servicio colgado no bloquee
// la respuesta completa.
import { healthCheck as pgHealth } from '../db/postgres.js';
import { healthCheck as redisHealth } from '../db/redis.js';
import brainPool from '../runtime/brain-pool.js';
import { HEALTH_CHECK_TIMEOUT_MS } from '../config/limits.js';
import { logger } from './logger.js';

const VERSION = process.env.npm_package_version || '0.1.0';

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

async function checkDisk() {
  try {
    const { statfs } = await import('node:fs/promises');
    const s = await statfs(process.cwd());
    const totalBytes = s.blocks * s.bsize;
    const freeBytes = s.bavail * s.bsize;
    const usedPct = totalBytes > 0 ? ((totalBytes - freeBytes) / totalBytes) * 100 : 0;
    return { ok: usedPct < 95, usedPct: Number(usedPct.toFixed(1)), freeBytes };
  } catch {
    // statfs no existe en todas las plataformas; no es crítico.
    return { ok: true, usedPct: null, freeBytes: null };
  }
}

/**
 * @returns {Promise<{status:'ok'|'degraded'|'down', degraded:boolean, services:object, uptime:number, version:string, ts:string}>}
 */
export async function deepHealth() {
  const [pg, redis, disk] = await Promise.all([
    withTimeout(pgHealth().catch(() => false), HEALTH_CHECK_TIMEOUT_MS, false),
    withTimeout(redisHealth().catch(() => false), HEALTH_CHECK_TIMEOUT_MS, false),
    withTimeout(checkDisk(), HEALTH_CHECK_TIMEOUT_MS, { ok: true, usedPct: null, freeBytes: null }),
  ]);

  let pool = { size: 0, max: 0, tenants: [] };
  try {
    pool = brainPool.describe();
  } catch (err) {
    logger.debug({ err }, 'health: brain pool stats no disponibles');
  }

  // Postgres caído = down. Redis caído = degraded (rate limit abierto).
  const status = !pg ? 'down' : !redis || !disk.ok ? 'degraded' : 'ok';

  return {
    status,
    degraded: status !== 'ok',
    services: {
      postgres: pg,
      redis,
      disk: disk.ok,
      brainPool: pool.size > 0 || pool.max > 0,
    },
    details: {
      brainPool: { size: pool.size, max: pool.max, tenants: pool.tenants?.length ?? 0 },
      diskUsedPct: disk.usedPct,
      diskFreeBytes: disk.freeBytes,
    },
    uptime: Math.floor(process.uptime()),
    version: VERSION,
    ts: new Date().toISOString(),
  };
}

/** Código HTTP coherente con el estado. */
export function healthStatusToHttp(status) {
  if (status === 'ok') return 200;
  if (status === 'degraded') return 200; // sigue sirviendo
  return 503;
}
