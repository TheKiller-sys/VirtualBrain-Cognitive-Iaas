// src/api/BrainRoutes.js
// V1.0 — Canal SSE por el que el cerebro escribe al usuario SIN que le hablen.
//
// Endpoints:
//   GET  /api/brain/stream?session=X  → SSE con eventos `initiative`
//   GET  /api/brain/stream/clients    → diagnóstico de clientes conectados
//   GET  /api/brain/state             → estado del InitiativeSystem
//   POST /api/brain/force-initiative  → fuerza un mensaje (test manual)

import { systemCore } from '../core/SystemCore.js';

export function registerBrainRoutes(app) {
    const clients = new Set();
    let _lastClientPrune = 0;

    const prune = () => {
        const now = Date.now();
        if (now - _lastClientPrune < 60000) return;
        _lastClientPrune = now;
        for (const c of clients) {
            if (now - c.lastSeenAt > 180000) {
                try { c.res.end(); } catch (_) {}
                clients.delete(c);
            }
        }
    };

    // ============================================================
    // SSE: /api/brain/stream
    // ============================================================
    app.get('/api/brain/stream', (req, res) => {
        const sessionId = req.query.session
            ? String(req.query.session).substring(0, 128)
            : null;

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        const client = {
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            res,
            sessionId,
            connectedAt: Date.now(),
            lastSeenAt: Date.now(),
        };
        clients.add(client);

        try {
            res.write(`event: connected\ndata: ${JSON.stringify({ sessionId, at: Date.now() })}\n\n`);
        } catch (_) {}

        const ping = setInterval(() => {
            client.lastSeenAt = Date.now();
            try { res.write(`: ping\n\n`); }
            catch (_) { clients.delete(client); }
        }, 15000);
        if (ping.unref) ping.unref();

        req.on('close', () => {
            clearInterval(ping);
            clients.delete(client);
        });
    });

    // ============================================================
    // Broadcast interno
    // ============================================================
    const broadcast = (eventName, payload, targetSession = null) => {
        prune();
        for (const client of clients) {
            if (client.sessionId && targetSession && client.sessionId !== targetSession) continue;
            try {
                client.res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
                client.lastSeenAt = Date.now();
            } catch (_) {
                clients.delete(client);
            }
        }
    };

    // ============================================================
    // Puente: `initiative_spoken` → SSE `initiative`
    // ============================================================
    systemCore.onEvent((event) => {
        if (!event || !event.type) return;

        if (event.type === 'initiative_spoken') {
            const d = event.data || {};
            const targetSession = d.externalContext?.sessionId || null;

            broadcast('initiative', {
                id: d.id,
                text: d.text,
                type: d.type,
                trigger: d.trigger,
                emotion: d.emotion,
                emoji: d.emoji,
                tone: d.tone,
                sessionId: targetSession,
                timestamp: d.timestamp || Date.now(),
                autonomous: !['user_message', 'chat_response'].includes(d.trigger),
            }, targetSession);
        }
    });

    // ============================================================
    // Diagnóstico
    // ============================================================
    app.get('/api/brain/stream/clients', (_req, res) => {
        res.json({
            success: true,
            clientsCount: clients.size,
            clients: [...clients].map(c => ({
                id: c.id,
                sessionId: c.sessionId,
                ageMs: Date.now() - c.connectedAt,
                lastSeenAgoMs: Date.now() - c.lastSeenAt,
            })),
        });
    });

    app.get('/api/brain/state', (_req, res) => {
        try {
            const initiative = systemCore.modules.get('initiative');
            if (!initiative) {
                return res.status(503).json({ success: false, error: 'initiative no disponible' });
            }
            res.json({
                success: true,
                state: initiative.getState(),
                sseClients: clients.size,
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ============================================================
    // Test manual: fuerza una iniciativa (bypass de presiones)
    // ============================================================
    app.post('/api/brain/force-initiative', (req, res) => {
        try {
            const initiative = systemCore.modules.get('initiative');
            if (!initiative || typeof initiative.forceMessage !== 'function') {
                return res.status(503).json({
                    success: false,
                    error: 'initiative.forceMessage no disponible',
                });
            }

            const { text, sessionId, trigger, emotion, emoji, priority } = req.body || {};

            const finalText = text || 'Mensaje de prueba del cerebro.';
            const result = initiative.forceMessage({
                text: finalText,
                sessionId: sessionId || null,
                trigger: trigger || 'api_manual',
                priority: priority ?? 0.5,
                customReason: 'api_force',
                emotion: emotion || 'confianza',
                emoji: emoji || '💡',
            });

            res.json({ success: !!result, message: result, timestamp: Date.now() });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    console.log('🧠 BrainRoutes registradas (SSE /api/brain/stream + /force-initiative)');
}

export default registerBrainRoutes;
