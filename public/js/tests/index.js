// public/js/tests/index.js
// ============================================================
// Registro central de todas las suites de tests
// ============================================================
//
// Para añadir una suite nueva:
//   1. Crea el archivo `suite-mia.test.js`
//   2. Exporta `export const suite = { name, tests: [...] }`
//   3. Impórtalo aquí y añádelo al array ALL_SUITES
//
// Para añadir un test a una suite existente:
//   1. Abre el archivo `suite-XXX.test.js`
//   2. Añade un objeto al array `tests`
//
// El objeto test debe tener:
//   - id: string único (ej: 'mi-suite.mi-test')
//   - name: string legible (ej: 'El sistema responde bien')
//   - severity: 'critical' | 'high' | 'medium' | 'low'
//   - tags: array de strings (ej: ['core', 'health'])
//   - fast: true si tarda < 3s, false si es lento
//   - run: async función que devuelve { ok, reason?, skipped? }
//
// Ejemplo mínimo:
//   {
//       id: 'custom.test-1',
//       name: 'Mi test custom',
//       severity: 'medium',
//       tags: ['custom'],
//       fast: true,
//       async run({ api }) {
//           const r = await api.get('/api/mi-endpoint');
//           if (!r.success) return { ok: false, reason: 'falló' };
//           return { ok: true };
//       },
//   }
// ============================================================

import { suite as coreSuite } from './suite-core.test.js';
import { suite as lifeSuite } from './suite-life.test.js';
import { suite as yoSuite } from './suite-yo.test.js';
import { suite as reasoningSuite } from './suite-reasoning.test.js';
import { suite as memorySuite } from './suite-memory.test.js';
import { suite as chatSuite } from './suite-chat.test.js';
import { suite as emergenceSuite } from './suite-emergence.test.js';
import { suite as stabilitySuite } from './suite-stability.test.js';

export const ALL_SUITES = [
    coreSuite,
    lifeSuite,
    stabilitySuite,
    yoSuite,
    reasoningSuite,
    memorySuite,
    chatSuite,
    emergenceSuite,
];

// Exportar también para poder importarlos individualmente
export {
    coreSuite,
    lifeSuite,
    yoSuite,
    reasoningSuite,
    memorySuite,
    chatSuite,
    emergenceSuite,
    stabilitySuite,
};

/**
 * Devuelve el número total de tests en todas las suites.
 */
export function countTests() {
    return ALL_SUITES.reduce((s, suite) => s + suite.tests.length, 0);
}

/**
 * Devuelve todas las tags únicas.
 */
export function getAllTags() {
    const tags = new Set();
    for (const suite of ALL_SUITES) {
        for (const test of suite.tests) {
            for (const tag of (test.tags || [])) {
                tags.add(tag);
            }
        }
    }
    return Array.from(tags).sort();
}
