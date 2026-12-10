// caas/src/gateway/tenant-router.js
// Resuelve tenant → brain instance. En Fase 1 solo valida el tenant;
// la instancia real de cerebro se cablea en Fase 2 (brain-pool).
import { ApiError } from './errors.js';

const registry = new Map();

export function registerBrain(tenantId, brain) {
  registry.set(tenantId, brain);
}

export function getBrain(tenantId) {
  return registry.get(tenantId) || null;
}

export function unregisterBrain(tenantId) {
  registry.delete(tenantId);
}

export function listBrains() {
  return [...registry.keys()];
}

/**
 * Middleware: garantiza que req.tenant existe y adjunta req.brain (puede ser null en Fase 1).
 */
export function tenantRouter(req, _res, next) {
  if (!req.tenant) return next(ApiError.unauthorized());
  req.brain = getBrain(req.tenant.id);
  next();
}
