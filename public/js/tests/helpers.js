// public/js/tests/helpers.js
// ============================================================
// Utilidades para escribir tests
// V2 — Añade helpers de entorno y skip condicional
// ============================================================

/**
 * Espera N milisegundos.
 */
export function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Espera hasta que fn() devuelva truthy, o timeout.
 */
export async function waitFor(fn, timeoutMs = 10000, intervalMs = 250) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const v = await fn();
            if (v) return v;
        } catch (_) {}
        await sleep(intervalMs);
    }
    return null;
}

/**
 * Genera un session ID aleatorio para tests.
 */
export function randomSessionId() {
    return 'test_' + Date.now().toString(36) + '_' +
           Math.random().toString(36).slice(2, 8);
}

/**
 * Assert simple. Lanza error si falla.
 */
export function assert(condition, message = 'assert falló') {
    if (!condition) {
        throw new Error(message);
    }
}

/**
 * Verifica que un valor sea un número válido.
 */
export function isNumber(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Llama a un endpoint con manejo de errores.
 */
export async function safeGet(api, path) {
    try {
        return await api.get(path);
    } catch (err) {
        return { success: false, _error: err.message };
    }
}

/**
 * Retorna un resultado de test estándar.
 */
export function pass(reason = null) {
    return { ok: true, reason };
}

export function fail(reason) {
    return { ok: false, reason };
}

export function skip(reason) {
    return { ok: true, skipped: true, reason };
}

/**
 * Verifica si un valor está dentro de un rango.
 */
export function inRange(v, min, max) {
    return isNumber(v) && v >= min && v <= max;
}

/**
 * Verifica que un objeto tenga las claves requeridas.
 */
export function hasKeys(obj, keys) {
    if (!obj || typeof obj !== 'object') return false;
    return keys.every(k => k in obj);
}

/**
 * [V2] Skip condicional: si la condición es false, devuelve skip.
 * Útil para tests que dependen de configuración del entorno.
 *
 *   if (!hasNodeFlag('--expose-gc')) {
 *       return skip('requiere --expose-gc');
 *   }
 */
export function conditionalSkip(condition, reason) {
    if (!condition) return skip(reason);
    return null;
}

/**
 * [V2] Verifica si el proceso node actual tiene un flag en execArgv.
 * Útil para tests que dependen de --expose-gc, etc.
 */
export function hasNodeFlag(flag) {
    if (!flag) return false;
    try {
        if (typeof process !== 'undefined' && Array.isArray(process.execArgv)) {
            return process.execArgv.includes(flag);
        }
    } catch (_) {}
    return false;
}

/**
 * [V2] Verifica si el servidor tiene GC global disponible.
 * Lee directamente del endpoint /api/life (que ya lo reporta).
 */
export async function serverHasGC(api) {
    try {
        const l = await safeGet(api, '/api/life');
        return !!l.health?.hasGC;
    } catch (_) {
        return false;
    }
}
