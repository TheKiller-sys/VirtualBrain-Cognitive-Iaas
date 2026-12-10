// public/js/tests/suite-chat.test.js
import { safeGet, pass, fail, randomSessionId, sleep } from './helpers.js';

export const suite = {
    name: 'Chat',
    description: 'Tests del sistema de conversación',
    tests: [
        {
            id: 'chat.session.create',
            name: 'Se puede crear una sesión',
            severity: 'critical',
            tags: ['chat'],
            fast: true,
            async run({ api }) {
                const s = await api.post('/api/session', {});
                if (!s.success) return fail('sin success');
                if (!s.sessionId) return fail('sin sessionId');
                if (!/^sess_/.test(s.sessionId)) {
                    return fail(`sessionId formato raro: ${s.sessionId}`);
                }
                return pass();
            },
        },
        {
            id: 'chat.session.info',
            name: 'La info de sesión es recuperable',
            severity: 'high',
            tags: ['chat'],
            fast: true,
            async run({ api }) {
                const s = await api.post('/api/session', {});
                const info = await api.get(`/api/session/${s.sessionId}/info`);
                if (!info.success) return fail('sin success');
                if (!info.info?.exists) return fail('sesión no existe');
                return pass();
            },
        },
        {
            id: 'chat.session.404',
            name: 'Una sesión inexistente devuelve 404',
            severity: 'low',
            tags: ['chat'],
            fast: true,
            async run({ api }) {
                try {
                    await api.get('/api/session/sess_inexistente_' + Date.now() + '/info');
                    return fail('debería haber devuelto 404');
                } catch (err) {
                    if (!err.message.includes('404')) {
                        return fail(`esperaba 404, llegó ${err.message}`);
                    }
                    return pass();
                }
            },
        },
        {
            id: 'chat.message.reject-empty',
            name: 'Se rechaza un mensaje vacío',
            severity: 'medium',
            tags: ['chat'],
            fast: true,
            async run({ api }) {
                try {
                    await api.post('/api/chat', { message: '' });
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
            id: 'chat.message.reject-too-long',
            name: 'Se rechaza un mensaje demasiado largo',
            severity: 'low',
            tags: ['chat'],
            fast: true,
            async run({ api }) {
                const huge = 'a'.repeat(60000);
                try {
                    await api.post('/api/chat', { message: huge });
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
            id: 'chat.simple-message',
            name: 'Un mensaje simple recibe respuesta',
            severity: 'critical',
            tags: ['chat', 'slow'],
            fast: false,
            async run({ api }) {
                const s = await api.post('/api/session', {});
                const r = await api.post('/api/chat', {
                    message: 'hola',
                }, {
                    headers: { 'X-Session-Id': s.sessionId },
                });
                if (!r.success) return fail(`chat falló: ${r.error || 'desconocido'}`);
                if (!r.message || r.message.length === 0) {
                    return fail('respuesta vacía');
                }
                return pass();
            },
        },
        {
            id: 'chat.roundtrip.persistence',
            name: 'Un mensaje persiste y se recupera',
            severity: 'critical',
            tags: ['chat', 'slow'],
            fast: false,
            async run({ api }) {
                const s = await api.post('/api/session', {});
                const msg = 'TEST_PERSIST_' + Date.now();

                await api.post('/api/chat', { message: msg }, {
                    headers: { 'X-Session-Id': s.sessionId },
                });

                await sleep(500);

                const hist = await api.get(`/api/session/${s.sessionId}?limit=20`);
                const found = (hist.turns || []).some(t =>
                    t.content && t.content.includes(msg)
                );

                if (!found) return fail('el mensaje no se recuperó');
                return pass();
            },
        },
        {
            id: 'chat.response.emotion',
            name: 'La respuesta incluye emoción',
            severity: 'medium',
            tags: ['chat', 'slow'],
            fast: false,
            async run({ api }) {
                const s = await api.post('/api/session', {});
                const r = await api.post('/api/chat', {
                    message: 'estoy muy feliz hoy',
                }, {
                    headers: { 'X-Session-Id': s.sessionId },
                });
                if (!r.success) return fail('chat falló');
                if (!r.emotion) return fail('sin emoción en respuesta');
                return pass();
            },
        },
        {
            id: 'chat.analysis.intent',
            name: 'El análisis de intent está presente',
            severity: 'medium',
            tags: ['chat', 'slow'],
            fast: false,
            async run({ api }) {
                const s = await api.post('/api/session', {});
                const r = await api.post('/api/chat', {
                    message: 'hola, ¿cómo estás?',
                }, {
                    headers: { 'X-Session-Id': s.sessionId },
                });
                if (!r.analysis?.intent) return fail('sin intent');
                return pass();
            },
        },
        {
            id: 'chat.session.list',
            name: 'La lista de sesiones es accesible',
            severity: 'low',
            tags: ['chat'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/session/list');
                if (!s.success) return fail('sin success');
                if (!Array.isArray(s.sessions)) return fail('sessions no es array');
                return pass();
            },
        },
        {
            id: 'chat.history.retrieval',
            name: 'El historial de conversación es recuperable',
            severity: 'medium',
            tags: ['chat'],
            fast: true,
            async run({ api }) {
                const h = await safeGet(api, '/api/conversation/history?limit=10');
                if (!h.success) return fail('sin success');
                if (!Array.isArray(h.turns)) return fail('turns no es array');
                return pass();
            },
        },
        {
            id: 'chat.conversation.stats',
            name: 'Las stats de conversación responden',
            severity: 'low',
            tags: ['chat'],
            fast: true,
            async run({ api }) {
                const s = await safeGet(api, '/api/conversation/stats');
                if (!s.success) return fail('sin success');
                if (!s.global) return fail('sin global');
                return pass();
            },
        },
    ],
};
