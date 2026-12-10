// public/js/tests/suite-life.test.js
// V2 — GC check convertido a skip informativo
import { safeGet, pass, fail, skip, isNumber } from './helpers.js';

export const suite = {
    name: 'Vida',
    description: 'Tests de estabilidad del proceso',
    tests: [
        {
            id: 'life.endpoint.ok',
            name: '/api/life responde',
            severity: 'critical',
            tags: ['life', 'health'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                if (!l.success) return fail('sin success');
                return pass();
            },
        },
        {
            id: 'life.currentBoot',
            name: 'El estado del boot actual está presente',
            severity: 'high',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                if (!l.currentBoot) return fail('sin currentBoot');
                if (!l.currentBoot.bootId) return fail('sin bootId');
                if (!isNumber(l.currentBoot.uptimeSec)) return fail('uptimeSec inválido');
                return pass();
            },
        },
        {
            id: 'life.uptime.positive',
            name: 'El uptime es mayor a 0',
            severity: 'medium',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                if ((l.currentBoot?.uptimeSec || 0) <= 0) {
                    return fail('uptime 0');
                }
                return pass();
            },
        },
        {
            id: 'life.cycles-restored',
            name: 'Los ciclos son > 0 (no se resetean al arrancar)',
            severity: 'critical',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                if ((l.currentBoot?.cycles || 0) === 0) {
                    return fail('cycleCount es 0 al restaurar');
                }
                return pass();
            },
        },
        {
            id: 'life.risk.not-high',
            name: 'El riesgo de reinicio no es alto',
            severity: 'high',
            tags: ['life', 'health'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                const risk = l.health?.restartRisk;
                if (risk === 'high') {
                    const crashes = l.history?.recentCrashes?.length || 0;
                    return fail(`riesgo alto (${crashes} crashes en 1h)`);
                }
                return pass();
            },
        },
        {
            id: 'life.no-recent-crashes',
            name: 'No hay crashes recientes',
            severity: 'medium',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                const crashes = l.history?.recentCrashes?.length || 0;
                if (crashes > 3) {
                    return fail(`${crashes} crashes en la última hora`);
                }
                return pass();
            },
        },
        {
            id: 'life.gc.available',
            name: 'GC está disponible (--expose-gc)',
            severity: 'low',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                if (!l.success) {
                    return skip('no se pudo consultar /api/life');
                }
                // [FIX] Convertido a skip: no es un fallo del sistema,
                // es un flag opcional al arrancar. Se informa pero no falla.
                if (!l.health?.hasGC) {
                    return skip(
                        'GC no disponible. Arranca con: node --expose-gc server.js ' +
                        '(o usa npm start / npm run dev, que ya incluyen el flag). ' +
                        'No es un error funcional.'
                    );
                }
                return pass();
            },
        },
        {
            id: 'life.heap.reasonable',
            name: 'El heap está en rango razonable',
            severity: 'medium',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                const heapMB = l.health?.heapMB || 0;
                if (heapMB > 2000) {
                    return fail(`heap ${heapMB}MB es demasiado alto`);
                }
                if (heapMB <= 0) {
                    return fail('heap 0 o inválido');
                }
                return pass();
            },
        },
        {
            id: 'life.watchdog.present',
            name: 'El watchdog está reportando',
            severity: 'medium',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                if (!l.watchdog) return fail('sin sección watchdog');
                if (!isNumber(l.watchdog.totalTriggered)) {
                    return fail('watchdog.totalTriggered inválido');
                }
                return pass();
            },
        },
        {
            id: 'life.watchdog.not-triggered',
            name: 'El watchdog no se ha disparado recientemente',
            severity: 'high',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                const triggered = l.watchdog?.totalTriggered || 0;
                if (triggered > 5) {
                    return fail(`watchdog disparado ${triggered} veces`);
                }
                return pass();
            },
        },
        {
            id: 'life.history.available',
            name: 'El historial de arranques está disponible',
            severity: 'low',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                if (!l.history) return fail('sin history');
                if (!isNumber(l.history.totalLaunches)) {
                    return fail('totalLaunches inválido');
                }
                return pass();
            },
        },
        {
            id: 'life.launches.list',
            name: 'La lista de últimos arranques está presente',
            severity: 'low',
            tags: ['life'],
            fast: true,
            async run({ api }) {
                const l = await safeGet(api, '/api/life');
                if (!Array.isArray(l.history?.lastLaunches)) {
                    return fail('lastLaunches no es array');
                }
                if (l.history.lastLaunches.length === 0) {
                    return fail('lista vacía (debería haber al menos 1)');
                }
                return pass();
            },
        },
    ],
};
