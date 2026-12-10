// caas/src/runtime/brain-pool.js
// Pool LRU de instancias de cerebro, una por tenant.
// Límite duro configurable (por defecto 10). Eviction por inactividad + LRU.
import { createBrain, snapshotBrain } from './brain-loader.js';
import { query } from '../db/postgres.js';
import { logger } from '../utils/logger.js';

const MAX_INSTANCES = Number(process.env.BRAIN_POOL_MAX || 10);
const IDLE_EVICT_MS = Number(process.env.BRAIN_IDLE_EVICT_MS || 30 * 60 * 1000);

class BrainPool {
  constructor() {
    /** @type {Map<string, {brain:any, lastUsed:number, loading:Promise<any>|null}>} */
    this.entries = new Map();
    this.stats = { created: 0, evicted: 0, hits: 0, misses: 0, checkpoints: 0 };
  }

  get size() {
    return this.entries.size;
  }

  /**
   * Devuelve el cerebro del tenant, creándolo si no está en el pool.
   * Serializa cargas concurrentes del mismo tenant con una promesa compartida.
   */
  async acquire(tenantId) {
    const existing = this.entries.get(tenantId);
    if (existing) {
      if (existing.loading) return existing.loading;
      existing.lastUsed = Date.now();
      this.stats.hits++;
      return existing.brain;
    }

    this.stats.misses++;
    await this._ensureCapacity();

    const entry = { brain: null, lastUsed: Date.now(), loading: null };
    entry.loading = (async () => {
      const brain = await createBrain(tenantId);
      entry.brain = brain;
      entry.loading = null;
      entry.lastUsed = Date.now();
      this.stats.created++;
      return brain;
    })();

    this.entries.set(tenantId, entry);
    return entry.loading;
  }

  async _ensureCapacity() {
    if (this.entries.size < MAX_INSTANCES) return;
    // Evicta el más antiguo que no esté cargando.
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [key, entry] of this.entries) {
      if (entry.loading) continue;
      if (entry.lastUsed < oldestTs) {
        oldestTs = entry.lastUsed;
        oldestKey = key;
      }
    }
    if (oldestKey) await this.release(oldestKey, 'lru');
  }

  /**
   * Guarda checkpoint y saca el cerebro del pool.
   */
  async release(tenantId, reason = 'manual') {
    const entry = this.entries.get(tenantId);
    if (!entry) return false;
    if (entry.loading) await entry.loading.catch(() => {});
    if (entry.brain) {
      await this._checkpoint(entry.brain).catch((err) =>
        logger.warn({ err, tenantId }, 'brain-pool: checkpoint falló')
      );
    }
    this.entries.delete(tenantId);
    this.stats.evicted++;
    logger.info({ tenantId, reason, poolSize: this.entries.size }, 'brain-pool: instancia liberada');
    return true;
  }

  async _checkpoint(brain) {
    const state = snapshotBrain(brain);
    await query(
      `INSERT INTO brain_checkpoints (tenant_id, state, version, saved_at)
       VALUES ($1, $2, 1, NOW())
       ON CONFLICT (tenant_id)
       DO UPDATE SET state = EXCLUDED.state, version = brain_checkpoints.version + 1, saved_at = NOW()`,
      [brain.tenantId, JSON.stringify(state)]
    );
    this.stats.checkpoints++;
  }

  /**
   * Barrido de instancias inactivas. Llamado por un interval en server.js.
   */
  async sweepIdle(now = Date.now()) {
    const toEvict = [];
    for (const [tenantId, entry] of this.entries) {
      if (entry.loading) continue;
      if (now - entry.lastUsed > IDLE_EVICT_MS) toEvict.push(tenantId);
    }
    for (const tenantId of toEvict) await this.release(tenantId, 'idle');
    return toEvict.length;
  }

  async drain() {
    const keys = [...this.entries.keys()];
    for (const key of keys) await this.release(key, 'shutdown');
    return keys.length;
  }

  describe() {
    return {
      size: this.entries.size,
      max: MAX_INSTANCES,
      idleEvictMs: IDLE_EVICT_MS,
      tenants: [...this.entries.keys()],
      stats: { ...this.stats },
    };
  }
}

export const brainPool = new BrainPool();
export default brainPool;
