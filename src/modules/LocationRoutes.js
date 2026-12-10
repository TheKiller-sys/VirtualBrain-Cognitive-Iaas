// src/modules/LocationRoutes.js
// V1.0 — Endpoints HTTP para el flujo de consentimiento + ubicación.
//
// Se monta desde server.js con:
//   import { registerLocationRoutes } from './src/modules/LocationRoutes.js';
//   registerLocationRoutes(app);
//
// Endpoints:
//   POST /api/location/consent    { sessionId, grant: bool }
//   POST /api/location/update     { sessionId, lat, lng, accuracy? }
//   POST /api/location/clear      { sessionId, reason? }
//   GET  /api/location/state/:sid — estado de una sesión
//   GET  /api/location/sessions   — todas las sesiones con consentimiento

import { systemCore } from '../core/SystemCore.js';

const SESSION_ID_REGEX = /^[a-zA-Z0-9_\-:. ]{1,128}$/;

function _validateSessionId(sid) {
    if (!sid || typeof sid !== 'string') return null;
    if (!SESSION_ID_REGEX.test(sid)) return null;
    return sid;
}

export function registerLocationRoutes(app, options = {}) {
    const getMod = () => {
        try { return systemCore.modules.get('locationAwareness') || null; }
        catch (_) { return null; }
    };

    const unavailable = (res) => res.status(503).json({
        success: false,
        error: 'LocationAwareness no disponible',
        hint: 'Asegúrate de que src/modules/LocationAwareness.js está importado y registrado.',
    });

    // ------------------------------------------------------------
    // CONSENTIMIENTO
    // ------------------------------------------------------------
    app.post('/api/location/consent', (req, res) => {
        try {
            const mod = getMod();
            if (!mod) return unavailable(res);

            const { sessionId, grant } = req.body || {};
            const sid = _validateSessionId(sessionId);
            if (!sid) {
                return res.status(400).json({ success: false, error: 'sessionId inválido' });
            }
            if (typeof grant !== 'boolean') {
                return res.status(400).json({ success: false, error: 'grant (boolean) requerido' });
            }

            if (grant) {
                mod.grantConsent(sid, { source: 'api' });
            } else {
                mod.revokeConsent(sid, 'api_revoke');
            }

            res.json({
                success: true,
                sessionId: sid,
                consent: mod.getConsent(sid),
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ------------------------------------------------------------
    // ACTUALIZAR UBICACIÓN
    // ------------------------------------------------------------
    app.post('/api/location/update', async (req, res) => {
        try {
            const mod = getMod();
            if (!mod) return unavailable(res);

            const { sessionId, lat, lng, accuracy, source, metadata } = req.body || {};
            const sid = _validateSessionId(sessionId);
            if (!sid) {
                return res.status(400).json({ success: false, error: 'sessionId inválido' });
            }
            if (typeof lat !== 'number' || typeof lng !== 'number') {
                return res.status(400).json({ success: false, error: 'lat y lng numéricos requeridos' });
            }
            if (!mod.hasConsent(sid)) {
                return res.status(403).json({
                    success: false,
                    error: 'sin_consentimiento',
                    hint: 'Llama primero a POST /api/location/consent con { grant: true }',
                });
            }

            const result = await mod.updateLocation(sid, {
                lat, lng,
                accuracy: typeof accuracy === 'number' ? accuracy : null,
                source: source || 'api',
                metadata: metadata || null,
            });

            if (!result.ok) {
                return res.status(400).json({ success: false, error: result.error });
            }

            res.json({
                success: true,
                sessionId: sid,
                location: result.location,
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ------------------------------------------------------------
    // LIMPIAR UBICACIÓN
    // ------------------------------------------------------------
    app.post('/api/location/clear', (req, res) => {
        try {
            const mod = getMod();
            if (!mod) return unavailable(res);
            const { sessionId, reason } = req.body || {};
            const sid = _validateSessionId(sessionId);
            if (!sid) {
                return res.status(400).json({ success: false, error: 'sessionId inválido' });
            }
            const cleared = mod.clearLocation(sid, reason || 'api_clear');
            res.json({ success: true, cleared, timestamp: Date.now() });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ------------------------------------------------------------
    // ESTADO
    // ------------------------------------------------------------
    app.get('/api/location/state/:sessionId', (req, res) => {
        try {
            const mod = getMod();
            if (!mod) return unavailable(res);
            const sid = _validateSessionId(req.params.sessionId);
            if (!sid) {
                return res.status(400).json({ success: false, error: 'sessionId inválido' });
            }
            res.json({
                success: true,
                sessionId: sid,
                consent: mod.getConsent(sid),
                location: mod.getLocation(sid),
                contextSummary: mod.getContextSummary(sid),
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/location/sessions', (req, res) => {
        try {
            const mod = getMod();
            if (!mod) return unavailable(res);
            res.json({
                success: true,
                sessions: mod.getSessionsWithLocation(),
                state: mod.getState(),
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    console.log('📍 LocationRoutes registradas (5 endpoints)');
}

export default registerLocationRoutes;
