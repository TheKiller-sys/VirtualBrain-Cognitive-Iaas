// public/js/tests/suite-yo.test.js
import { safeGet, pass, fail, isNumber } from './helpers.js';

export const suite = {
    name: 'Yo',
    description: 'Tests del Yo y sus subsistemas',
    tests: [
        {
            id: 'yo.state.ok',
            name: '/api/yo/state responde',
            severity: 'critical',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.success) return fail('sin success');
                if (!y.yo) return fail('sin campo yo');
                return pass();
            },
        },
        {
            id: 'yo.synthesis.present',
            name: 'La síntesis del Yo está presente',
            severity: 'high',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.synthesis) return fail('sin synthesis');
                return pass();
            },
        },
        {
            id: 'yo.identity.present',
            name: 'La identidad inferida está presente',
            severity: 'medium',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.identity) return fail('sin identity');
                return pass();
            },
        },
        {
            id: 'yo.stakes.present',
            name: 'El sistema de stakes responde',
            severity: 'medium',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.stakes) return fail('sin stakes');
                if (!isNumber(y.yo.stakes.threatLevel)) {
                    return fail('threatLevel no es número');
                }
                return pass();
            },
        },
        {
            id: 'yo.values.present',
            name: 'El sistema de valores responde',
            severity: 'medium',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.coreValues) return fail('sin coreValues');
                if (!isNumber(y.yo.coreValues.valuesCount)) {
                    return fail('valuesCount no es número');
                }
                return pass();
            },
        },
        {
            id: 'yo.body.present',
            name: 'El esquema corporal responde',
            severity: 'low',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.bodySchema) return fail('sin bodySchema');
                return pass();
            },
        },
        {
            id: 'yo.finitude.present',
            name: 'El sistema de finitud responde',
            severity: 'low',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.finitude) return fail('sin finitude');
                if (!isNumber(y.yo.finitude.deathAwareness)) {
                    return fail('deathAwareness no es número');
                }
                return pass();
            },
        },
        {
            id: 'yo.refusal.present',
            name: 'El sistema de negativas responde',
            severity: 'medium',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.refusalSystem) return fail('sin refusalSystem');
                return pass();
            },
        },
        {
            id: 'yo.regret.present',
            name: 'El sistema de arrepentimientos responde',
            severity: 'medium',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.regretSystem) return fail('sin regretSystem');
                return pass();
            },
        },
        {
            id: 'yo.continuity.present',
            name: 'La continuidad responde',
            severity: 'medium',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.continuity) return fail('sin continuity');
                if (!isNumber(y.yo.continuity.daysLived)) {
                    return fail('daysLived no es número');
                }
                return pass();
            },
        },
        {
            id: 'yo.subjectiveTime.present',
            name: 'El tiempo subjetivo responde',
            severity: 'low',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.subjectiveTime) return fail('sin subjectiveTime');
                return pass();
            },
        },
        {
            id: 'yo.selfOpacity.present',
            name: 'La auto-opacidad responde',
            severity: 'low',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.selfOpacity) return fail('sin selfOpacity');
                return pass();
            },
        },
        {
            id: 'yo.metabolism.present',
            name: 'El metabolismo responde',
            severity: 'medium',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                if (!y.yo?.metabolism) return fail('sin metabolism');
                if (!isNumber(y.yo.metabolism.budget)) {
                    return fail('budget no es número');
                }
                return pass();
            },
        },
        {
            id: 'yo.budget.not-critical',
            name: 'El budget no está en estado crítico',
            severity: 'high',
            tags: ['yo'],
            fast: true,
            async run({ api }) {
                const y = await safeGet(api, '/api/yo/state');
                const budget = y.yo?.metabolism?.budget;
                if (isNumber(budget) && budget < 5) {
                    return fail(`budget crítico: ${budget}`);
                }
                return pass();
            },
        },
    ],
};
