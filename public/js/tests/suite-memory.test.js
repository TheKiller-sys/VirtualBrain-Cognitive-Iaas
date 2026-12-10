// public/js/tests/suite-memory.test.js
import { safeGet, pass, fail, isNumber } from './helpers.js';

export const suite = {
    name: 'Memoria',
    description: 'Tests del sistema de memoria',
    tests: [
        {
            id: 'memory.stats.ok',
            name: '/api/memory/stats responde',
            severity: 'high',
            tags: ['memory'],
            fast: true,
            async run({ api }) {
                const m = await safeGet(api, '/api/memory/stats');
                if (!m.success) return fail('sin success');
                if (!m.counts) return fail('sin counts');
                return pass();
            },
        },
        {
            id: 'memory.episodic.positive',
            name: 'Hay memorias episódicas',
            severity: 'medium',
            tags: ['memory'],
            fast: true,
            async run({ api }) {
                const m = await safeGet(api, '/api/memory/stats');
                const n = m.counts?.episodica || 0;
                if (n < 1) return fail('0 memorias episódicas');
                return pass();
            },
        },
        {
            id: 'memory.graph.nodes',
            name: 'El grafo de memoria tiene nodos',
            severity: 'low',
            tags: ['memory'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                const mem = s.state?.modules?.memory || {};
                if (!isNumber(mem.graphNodes)) {
                    return fail('graphNodes no presente');
                }
                return pass();
            },
        },
        {
            id: 'memory.search.empty',
            name: 'La búsqueda con query vacía no explota',
            severity: 'low',
            tags: ['memory'],
            fast: true,
            async run({ api }) {
                try {
                    await api.post('/api/memories/search', { query: '' });
                    return fail('debería haber rechazado');
                } catch (err) {
                    if (!err.message.includes('400')) {
                        return fail(`esperaba 400, llegó ${err.message}`);
                    }
                    return pass();
                }
            },
        },
        {
            id: 'memory.search.works',
            name: 'La búsqueda de memorias devuelve resultados',
            severity: 'medium',
            tags: ['memory'],
            fast: true,
            async run({ api }) {
                const r = await api.post('/api/memories/search', {
                    query: 'conversación',
                    limit: 10,
                });
                if (!r.success) return fail('sin success');
                if (!Array.isArray(r.memories)) return fail('memories no es array');
                return pass();
            },
        },
        {
            id: 'memory.strongest.listable',
            name: 'Las memorias más fuertes son listables',
            severity: 'low',
            tags: ['memory'],
            fast: true,
            async run({ api }) {
                const m = await safeGet(api, '/api/memories/important?limit=5');
                if (!m.success) return fail('sin success');
                if (!Array.isArray(m.memories)) return fail('memories no es array');
                return pass();
            },
        },
        {
            id: 'memory.forgetting.context',
            name: 'El contexto de olvido es accesible',
            severity: 'low',
            tags: ['memory'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                const mem = s.state?.modules?.memory || {};
                if (mem.forgottenCount === undefined) {
                    return fail('forgottenCount ausente');
                }
                return pass();
            },
        },
        {
            id: 'memory.revision.present',
            name: 'El sistema de revisión de memoria responde',
            severity: 'low',
            tags: ['memory'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/state');
                const mr = s.state?.modules?.memoryRevision;
                if (!mr) return fail('sin memoryRevision');
                return pass();
            },
        },
    ],
};
