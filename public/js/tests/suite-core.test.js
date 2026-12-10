// public/js/tests/suite-core.test.js
// V2 — Acepta status 'degraded' y normaliza validación
import { safeGet, pass, fail, skip, isNumber, hasKeys } from './helpers.js';

export const suite = {
    name: 'Core',
    description: 'Tests del núcleo del sistema',
    tests: [
        {
            id: 'core.health.ok',
            name: 'El endpoint /api/health responde',
            severity: 'critical',
            tags: ['core', 'health'],
            fast: true,
            async run({ api }) {
                const h = await safeGet(api, '/api/health');
                if (!h.success) return fail('health no respondió success');
                return pass();
            },
        },
        {
            id: 'core.health.status',
            name: 'Health tiene status válido',
            severity: 'high',
            tags: ['core', 'health'],
            fast: true,
            async run({ api }) {
                const h = await safeGet(api, '/api/health');
                // [FIX] Acepta 'degraded' además de 'operational' y 'emergency'
                const validStatuses = ['operational', 'emergency', 'degraded'];
                if (!h.success) {
                    return fail(`health no respondió success: ${h._error || 'desconocido'}`);
                }
                if (typeof h.status !== 'string') {
                    return fail(`status no es string: ${typeof h.status}`);
                }
                if (!validStatuses.includes(h.status)) {
                    return fail(`status inválido: "${h.status}" (esperado: ${validStatuses.join('|')})`);
                }
                return pass(`status="${h.status}"`);
            },
        },
        {
            id: 'core.health.database',
            name: 'La base de datos está inicializada',
            severity: 'critical',
            tags: ['core', 'health'],
            fast: true,
            async run({ api }) {
                const h = await safeGet(api, '/api/health');
                if (!h.success) {
                    // [FIX] Distinguir entre timeout real y error
                    if (h._error && h._error.includes('timeout')) {
                        return fail(`timeout consultando health (no se pudo verificar DB)`);
                    }
                    return fail('health no respondió success');
                }
                if (!h.database) return fail('database no inicializada');
                return pass();
            },
        },
        {
            id: 'core.state.ok',
            name: '/api/state responde',
            severity: 'critical',
            tags: ['core'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                if (!s.success) return fail('sin success');
                return pass();
            },
        },
        {
            id: 'core.state.system',
            name: 'El estado del sistema está presente',
            severity: 'high',
            tags: ['core'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                if (!s.state?.system) return fail('sin system');
                const sys = s.state.system;
                if (!isNumber(sys.stability) || !isNumber(sys.performance)) {
                    return fail('stability o performance no son números');
                }
                return pass();
            },
        },
        {
            id: 'core.modules.count',
            name: 'Hay al menos 20 módulos registrados',
            severity: 'critical',
            tags: ['core'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                const mods = s.metrics?.modules || [];
                if (mods.length < 20) {
                    return fail(`solo ${mods.length} módulos`);
                }
                return pass();
            },
        },
        {
            id: 'core.modules.required',
            name: 'Los módulos core están presentes',
            severity: 'critical',
            tags: ['core'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                const mods = s.metrics?.modules || [];
                const required = [
                    'biochemical', 'emotional', 'cognitive',
                    'memory', 'motivation', 'sleep', 'motor',
                    'personality', 'environment',
                ];
                const missing = required.filter(m => !mods.includes(m));
                if (missing.length > 0) {
                    return fail(`faltan: ${missing.join(', ')}`);
                }
                return pass();
            },
        },
        {
            id: 'core.metrics.ok',
            name: '/api/metrics responde',
            severity: 'high',
            tags: ['core'],
            fast: true,
            async run({ api }) {
                const m = await safeGet(api, '/api/metrics');
                if (!m.success) return fail('sin success');
                if (!isNumber(m.metrics?.cycles)) {
                    return fail('cycles no es número');
                }
                return pass();
            },
        },
        {
            id: 'core.cycles.positive',
            name: 'Los ciclos son mayores a 0',
            severity: 'medium',
            tags: ['core'],
            fast: true,
            async run({ api }) {
                const m = await safeGet(api, '/api/metrics');
                if ((m.metrics?.cycles || 0) === 0) {
                    return fail('cycleCount es 0 (¿acaba de arrancar?)');
                }
                return pass();
            },
        },
        {
            id: 'core.simtime.advances',
            name: 'El simTime avanza con el tiempo',
            severity: 'high',
            tags: ['core', 'slow'],
            fast: false,
            async run({ api }) {
                const a = await safeGet(api, '/api/metrics');
                await new Promise(r => setTimeout(r, 2000));
                const b = await safeGet(api, '/api/metrics');
                if ((b.metrics?.simTime || 0) <= (a.metrics?.simTime || 0)) {
                    return fail(`simTime no avanza: ${a.metrics?.simTime} → ${b.metrics?.simTime}`);
                }
                return pass();
            },
        },
        {
            id: 'core.api.404',
            name: 'Endpoint inexistente devuelve 404',
            severity: 'low',
            tags: ['core'],
            fast: true,
            async run({ api }) {
                try {
                    await api.get('/api/este-no-existe-' + Date.now());
                    return fail('debería haber fallado');
                } catch (err) {
                    if (!err.message.includes('404')) {
                        return fail(`se esperaba 404, llegó: ${err.message}`);
                    }
                    return pass();
                }
            },
        },
        {
            id: 'core.tuning.accessible',
            name: 'El tuning adaptativo es accesible',
            severity: 'medium',
            tags: ['core'],
            fast: true,
            async run({ api }) {
                const t = await safeGet(api, '/api/selfcore/tuning');
                if (!t.success) return fail('sin success');
                if (!Array.isArray(t.overrides)) {
                    return fail('overrides no es array');
                }
                return pass();
            },
        },
        {
            id: 'core.rate-limit.headers',
            name: 'Los headers de rate limit están presentes',
            severity: 'low',
            tags: ['core'],
            fast: true,
            async run({ api }) {
                const r = await fetch('/api/health');
                const limit = r.headers.get('X-RateLimit-Limit');
                if (!limit) return fail('sin header X-RateLimit-Limit');
                return pass();
            },
        },
    ],
};
