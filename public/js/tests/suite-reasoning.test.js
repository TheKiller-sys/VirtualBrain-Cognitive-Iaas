// public/js/tests/suite-reasoning.test.js
import { safeGet, pass, fail, isNumber } from './helpers.js';

export const suite = {
    name: 'Razonamiento',
    description: 'Tests de la capa deliberativa',
    tests: [
        {
            id: 'reasoning.capability',
            name: 'ReasoningCoordinator tiene capacidad mínima',
            severity: 'critical',
            tags: ['reasoning'],
            fast: true,
            async run({ api }) {
                const r = await safeGet(api, '/api/reasoning/state');
                if (!r.coordinator) return fail('sin coordinator');
                if (!r.coordinator.hasMinimumCapability) {
                    const missing = r.coordinator.missingSubsystems || [];
                    return fail(`faltan: ${missing.join(', ')}`);
                }
                return pass();
            },
        },
        {
            id: 'reasoning.subsystems.all',
            name: 'Los 7 subsistemas están registrados',
            severity: 'high',
            tags: ['reasoning'],
            fast: true,
            async run({ api }) {
                const r = await safeGet(api, '/api/reasoning/state');
                const required = ['SAL', 'WM2', 'CWM', 'HP', 'VC', 'AR', 'ML'];
                const present = r.coordinator?.subsystems || [];
                const missing = required.filter(x => !present.includes(x));
                if (missing.length > 0) {
                    return fail(`faltan: ${missing.join(', ')}`);
                }
                return pass();
            },
        },
        {
            id: 'reasoning.SAL.ok',
            name: 'SAL está operativo',
            severity: 'high',
            tags: ['reasoning', 'sal'],
            fast: true,
            async run({ api }) {
                const r = await safeGet(api, '/api/reasoning/state');
                if (!r.SAL) return fail('sin SAL');
                if (!isNumber(r.SAL.symbolsCount)) {
                    return fail('symbolsCount inválido');
                }
                return pass();
            },
        },
        {
            id: 'reasoning.CWM.ok',
            name: 'CWM está operativo',
            severity: 'high',
            tags: ['reasoning', 'cwm'],
            fast: true,
            async run({ api }) {
                const r = await safeGet(api, '/api/reasoning/state');
                if (!r.CWM) return fail('sin CWM');
                if (!isNumber(r.CWM.edgesCount)) {
                    return fail('edgesCount inválido');
                }
                return pass();
            },
        },
        {
            id: 'reasoning.WM2.ok',
            name: 'WM2 está operativo',
            severity: 'medium',
            tags: ['reasoning', 'wm2'],
            fast: true,
            async run({ api }) {
                const r = await safeGet(api, '/api/reasoning/state');
                if (!r.WM2) return fail('sin WM2');
                return pass();
            },
        },
        {
            id: 'reasoning.HP.ok',
            name: 'HP está operativo',
            severity: 'high',
            tags: ['reasoning', 'hp'],
            fast: true,
            async run({ api }) {
                const r = await safeGet(api, '/api/reasoning/state');
                if (!r.HP) return fail('sin HP');
                return pass();
            },
        },
        {
            id: 'reasoning.VC.ok',
            name: 'VC está operativo',
            severity: 'high',
            tags: ['reasoning', 'vc'],
            fast: true,
            async run({ api }) {
                const r = await safeGet(api, '/api/reasoning/state');
                if (!r.VC) return fail('sin VC');
                return pass();
            },
        },
        {
            id: 'reasoning.AR.ok',
            name: 'AR está operativo',
            severity: 'medium',
            tags: ['reasoning', 'ar'],
            fast: true,
            async run({ api }) {
                const r = await safeGet(api, '/api/reasoning/state');
                if (!r.AR) return fail('sin AR');
                return pass();
            },
        },
        {
            id: 'reasoning.ML.ok',
            name: 'ML está operativo',
            severity: 'medium',
            tags: ['reasoning', 'ml'],
            fast: true,
            async run({ api }) {
                const r = await safeGet(api, '/api/reasoning/state');
                if (!r.ML) return fail('sin ML');
                return pass();
            },
        },
        {
            id: 'reasoning.blackboard.ok',
            name: 'Blackboard responde',
            severity: 'medium',
            tags: ['reasoning'],
            fast: true,
            async run({ api }) {
                const b = await safeGet(api, '/api/reasoning/blackboard');
                if (!b.success) return fail('sin success');
                if (!b.snapshot) return fail('sin snapshot');
                return pass();
            },
        },
        {
            id: 'reasoning.traces.ok',
            name: 'Las trazas de razonamiento son accesibles',
            severity: 'medium',
            tags: ['reasoning'],
            fast: true,
            async run({ api }) {
                const t = await safeGet(api, '/api/reasoning/traces?limit=5');
                if (!t.success) return fail('sin success');
                if (!Array.isArray(t.traces)) return fail('traces no es array');
                return pass();
            },
        },
        {
            id: 'reasoning.symbols.listable',
            name: 'Los símbolos son listables',
            severity: 'low',
            tags: ['reasoning', 'sal'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/reasoning/symbols?limit=5');
                if (!s.success) return fail('sin success');
                if (!Array.isArray(s.symbols)) return fail('symbols no es array');
                return pass();
            },
        },
        {
            id: 'reasoning.events.ok',
            name: 'El bus de eventos responde',
            severity: 'low',
            tags: ['reasoning'],
            fast: true,
            async run({ api }) {
                const e = await safeGet(api, '/api/reasoning/events');
                if (!e.success) return fail('sin success');
                if (!e.bus) return fail('sin bus');
                return pass();
            },
        },
    ],
};
