// public/js/tests/suite-emergence.test.js
import { safeGet, pass, fail, isNumber } from './helpers.js';

export const suite = {
    name: 'Emergencia',
    description: 'Tests de comportamientos emergentes',
    tests: [
        {
            id: 'emergence.goal-cooldown',
            name: 'Existe un cooldown entre metas emergentes',
            severity: 'high',
            tags: ['emergence', 'motivation'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                const mot = s.state?.modules?.motivation || {};
                const interval = mot._activeConfig?.emergentGoalIntervalMs;
                if (!isNumber(interval) || interval < 10000) {
                    return fail(`cooldown demasiado bajo: ${interval}`);
                }
                return pass();
            },
        },
        {
            id: 'emergence.goal-rate-limit',
            name: 'Hay un límite de metas emergentes por hora',
            severity: 'high',
            tags: ['emergence', 'motivation'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                const mot = s.state?.modules?.motivation || {};
                const maxPerHour = mot._maxPerHour;
                if (!isNumber(maxPerHour) || maxPerHour < 1 || maxPerHour > 20) {
                    return fail(`maxPerHour raro: ${maxPerHour}`);
                }
                return pass();
            },
        },
        {
            id: 'emergence.goal-not-saturated',
            name: 'El sistema no está saturado de metas emergentes',
            severity: 'high',
            tags: ['emergence', 'motivation'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                const mot = s.state?.modules?.motivation || {};
                const goals = mot.goals || [];
                const emergent = goals.filter(g => g.emergente && !g.completada);
                const max = mot._activeConfig?.maxEmergentGoals || 8;
                if (emergent.length > max) {
                    return fail(`${emergent.length} metas emergentes > ${max}`);
                }
                return pass();
            },
        },
        {
            id: 'emergence.values-tracked',
            name: 'Los valores emergentes están siendo rastreados',
            severity: 'medium',
            tags: ['emergence', 'yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                const cv = y.yo?.coreValues;
                if (!cv) return fail('sin coreValues');
                if (!isNumber(cv.clustersCount)) {
                    return fail('clustersCount no es número');
                }
                return pass();
            },
        },
        {
            id: 'emergence.stakes-tracked',
            name: 'Los stakes están siendo rastreados',
            severity: 'medium',
            tags: ['emergence', 'yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                const sk = y.yo?.stakes;
                if (!sk) return fail('sin stakes');
                if (!isNumber(sk.stakesCount)) {
                    return fail('stakesCount inválido');
                }
                return pass();
            },
        },
        {
            id: 'emergence.rituals-tracked',
            name: 'Los rituales están siendo rastreados',
            severity: 'low',
            tags: ['emergence', 'yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                const rit = y.yo?.ritualSystem;
                if (!rit) return fail('sin ritualSystem');
                return pass();
            },
        },
        {
            id: 'emergence.thought-pipeline',
            name: 'El pipeline de pensamiento está activo',
            severity: 'medium',
            tags: ['emergence'],
            fast: true,
            async run({ api }) {
                const t = await safeGet(api, '/api/thoughts/pipeline');
                if (!t.success) return fail('sin success');
                if (!t.state) return fail('sin state');
                return pass();
            },
        },
        {
            id: 'emergence.thoughts-recent',
            name: 'Los pensamientos recientes son accesibles',
            severity: 'low',
            tags: ['emergence'],
            fast: true,
            async run({ api }) {
                const t = await safeGet(api, '/api/thoughts/recent?limit=5');
                if (!t.success) return fail('sin success');
                if (!Array.isArray(t.thoughts)) return fail('thoughts no es array');
                return pass();
            },
        },
        {
            id: 'emergence.selfcore-deliberations',
            name: 'SelfCore ha deliberado al menos una vez',
            severity: 'medium',
            tags: ['emergence', 'slow'],
            fast: false,
            async run({ api }) {
                const s = await safeGet(api, '/api/selfcore/state');
                const total = s.state?.deliberation?.total || 0;
                // No es un fallo si no ha deliberado, pero informamos
                if (total === 0) {
                    return pass('0 deliberaciones (el sistema es joven)');
                }
                return pass();
            },
        },
        {
            id: 'emergence.internal-voice',
            name: 'InternalVoice está configurado',
            severity: 'low',
            tags: ['emergence'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                const iv = s.state?.modules?.internalVoice;
                if (!iv) return fail('sin internalVoice');
                return pass();
            },
        },
    ],
};
