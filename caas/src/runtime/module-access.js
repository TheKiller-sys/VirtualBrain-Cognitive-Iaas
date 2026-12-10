// caas/src/runtime/module-access.js
// Acceso seguro a los módulos del cerebro de un tenant.
//
// Regla de diseño: el runtime NUNCA asume que un módulo existe o que expone
// un método concreto. Cada acceso pasa por aquí, que devuelve null si el
// módulo falta o si el método no está. Así un cerebro incompleto degrada
// en un 503 controlado en lugar de tirar el proceso.
import { brainPool } from './brain-pool.js';
import { ApiError } from '../gateway/errors.js';

/**
 * Devuelve el módulo pedido del cerebro del tenant, o null si no está.
 * @param {object} tenant
 * @param {string} name clave en brain.modules (p.ej. 'causalWorldModel')
 */
export async function getModule(tenant, name) {
  const brain = await brainPool.acquire(tenant.id);
  return brain?.modules?.get(name) ?? null;
}

/**
 * Igual que getModule pero lanza 503 si el módulo no está disponible.
 * Úsalo cuando el endpoint no tiene sentido sin ese módulo.
 */
export async function requireModule(tenant, name) {
  const mod = await getModule(tenant, name);
  if (!mod) {
    throw new ApiError(
      503,
      'module_unavailable',
      `El módulo '${name}' no está disponible para este cerebro`,
      { module: name }
    );
  }
  return mod;
}

/**
 * Invoca un método del módulo si existe. Si no existe, lanza 501 con el
 * nombre exacto del método que falta — nunca un TypeError opaco.
 */
export async function callModule(tenant, moduleName, methodName, ...args) {
  const mod = await requireModule(tenant, moduleName);
  const fn = mod[methodName];
  if (typeof fn !== 'function') {
    throw new ApiError(
      501,
      'method_not_implemented',
      `El módulo '${moduleName}' no implementa '${methodName}'`,
      { module: moduleName, method: methodName }
    );
  }
  return await fn.apply(mod, args);
}

/**
 * Estado de disponibilidad de todos los módulos del cerebro de un tenant.
 * Útil para /v1/admin/health y para que el cliente sepa qué puede llamar.
 */
export async function moduleStatus(tenant) {
  const brain = await brainPool.acquire(tenant.id);
  const available = [];
  const missing = [];
  if (brain?.modules) {
    for (const [key, mod] of brain.modules) {
      if (mod) available.push(key);
      else missing.push(key);
    }
  }
  return {
    tenantId: tenant.id,
    healthy: brain?.healthy ?? false,
    modules: available,
    missing,
    shared: brain?.shared ? [...brain.shared] : [],
    degraded: brain?.degraded ?? [],
    loadMs: brain?.loadMs ?? null,
  };
}

export default { getModule, requireModule, callModule, moduleStatus };
