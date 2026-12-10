// src/modules/APIControlCenterRoutes.js
// ============================================================
// Endpoints HTTP del APIControlCenter
// ============================================================
// Se monta desde server.js con:
//   import { registerAPIControlCenterRoutes } from './src/modules/APIControlCenterRoutes.js';
//   registerAPIControlCenterRoutes(app, { requireAdmin });
//
// Endpoints:
//   GET    /api/apicc/state                       — estado del módulo
//   GET    /api/apicc/tools                       — lista tools
//   GET    /api/apicc/keys                        — estado de claves (admin)
//   GET    /api/apicc/pending                     — lista acciones pendientes
//   POST   /api/apicc/confirm/:id                 — confirma y ejecuta
//   POST   /api/apicc/reject/:id                  — rechaza y descarta
//   POST   /api/apicc/exec                        — ejecuta tool directo (admin)
//   POST   /api/apicc/reset-keys                  — resetea cooldowns de keys (admin)

import { systemCore } from '../core/SystemCore.js';

const ACTION_ID_REGEX = /^act_[a-zA-Z0-9_]+$/;

export function registerAPIControlCenterRoutes(app, options = {}) {
    const requireAdmin = typeof options.requireAdmin === 'function'
        ? options.requireAdmin
        : (req, res, next) => next();

    const getModule = () => {
        try {
            return systemCore.modules.get('apiControlCenter') || null;
        } catch (_) {
            return null;
        }
    };

    const moduleUnavailable = (res) => res.status(503).json({
        success: false,
        error: 'APIControlCenter no disponible',
        hint: 'Verifica que src/modules/APIControlCenter.js esté importado en server.js antes de startBrain().',
    });

    // ============================================================
    // Estado del módulo
    // ============================================================
    app.get('/api/apicc/state', (req, res) => {
        try {
            const mod = getModule();
            if (!mod) return moduleUnavailable(res);
            res.json({
                success: true,
                state: mod.getState(),
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ============================================================
    // Lista de tools
    // ============================================================
    app.get('/api/apicc/tools', (req, res) => {
        try {
            const mod = getModule();
            if (!mod) return moduleUnavailable(res);
            res.json({
                success: true,
                tools: mod.listAvailableTools(),
                toolSchemas: mod.getToolSchemas(),
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ============================================================
    // [TOOLS-DETERMINISTIC v1.0] Auditoría del ToolDispatcher
    // ============================================================
    app.get('/api/tools/recent', async (_req, res) => {
        try {
            const { toolDispatcher } = await import('../core/tools/ToolDispatcher.js');
            res.json({
                success: true,
                recent: toolDispatcher.getRecent(50),
                state: toolDispatcher.getState(),
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ============================================================
    // Estado de claves
    // ============================================================
    app.get('/api/apicc/keys', requireAdmin, (req, res) => {
        try {
            const mod = getModule();
            if (!mod) return moduleUnavailable(res);
            const state = mod.getState();
            res.json({
                success: true,
                keyStatus: state.keyStatus || {},
                metrics: {
                    keysRotated: state.metrics?.keysRotated || 0,
                    rateLimited: state.metrics?.rateLimited || 0,
                    circuitOpen: state.metrics?.circuitOpen || 0,
                },
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ============================================================
    // Acciones pendientes
    // ============================================================
    app.get('/api/apicc/pending', (req, res) => {
        try {
            const mod = getModule();
            if (!mod) return moduleUnavailable(res);

            const sessionId = req.headers['x-session-id']
                || req.query.session
                || null;

            const actions = mod.listPendingActions(sessionId);

            res.json({
                success: true,
                sessionId,
                count: actions.length,
                actions,
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ============================================================
    // Confirmar acción pendiente
    // ============================================================
    app.post('/api/apicc/confirm/:id', async (req, res) => {
        try {
            const mod = getModule();
            if (!mod) return moduleUnavailable(res);

            const actionId = String(req.params.id || '');
            if (!ACTION_ID_REGEX.test(actionId)) {
                return res.status(400).json({
                    success: false,
                    error: 'actionId inválido (formato esperado: act_xxx)',
                });
            }

            const result = await mod.confirmAction(actionId);

            if (!result.ok) {
                const status = result.error === 'pending_action_not_found' ? 404
                             : result.error === 'pending_action_expired' ? 410
                             : 500;
                return res.status(status).json({
                    success: false,
                    error: result.error,
                    message: result.message || null,
                    result,
                });
            }

            res.json({
                success: true,
                result,
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ============================================================
    // Rechazar acción pendiente
    // ============================================================
    app.post('/api/apicc/reject/:id', (req, res) => {
        try {
            const mod = getModule();
            if (!mod) return moduleUnavailable(res);

            const actionId = String(req.params.id || '');
            if (!ACTION_ID_REGEX.test(actionId)) {
                return res.status(400).json({
                    success: false,
                    error: 'actionId inválido',
                });
            }

            const reason = (req.body && req.body.reason)
                ? String(req.body.reason).substring(0, 200)
                : 'user_rejected_via_api';

            const result = mod.rejectAction(actionId, reason);

            if (!result.ok) {
                return res.status(404).json({
                    success: false,
                    error: result.error,
                });
            }

            res.json({
                success: true,
                result,
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ============================================================
    // Ejecución directa (admin, para testing/debug)
    // ============================================================
    app.post('/api/apicc/exec', requireAdmin, async (req, res) => {
        try {
            const mod = getModule();
            if (!mod) return moduleUnavailable(res);

            const { tool, params, sessionId, confirmed, skipCache } = req.body || {};
            if (!tool || typeof tool !== 'string') {
                return res.status(400).json({ success: false, error: 'tool requerido (string)' });
            }

            const result = await mod.execute(tool, params || {}, {
                sessionId: sessionId || null,
                _confirmed: confirmed === true,
                skipCache: skipCache === true,
            });

            res.json({
                success: result.ok,
                result,
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ============================================================
    // Reset de cooldowns de keys
    // ============================================================
    app.post('/api/apicc/reset-keys', requireAdmin, (req, res) => {
        try {
            const mod = getModule();
            if (!mod) return moduleUnavailable(res);

            let resetCount = 0;
            try {
                for (const pool of mod.keyPools.values()) {
                    resetCount += pool.exhaustedUntil.size;
                    pool.exhaustedUntil.clear();
                    pool.current = 0;
                }
            } catch (_) {}

            res.json({
                success: true,
                resetCount,
                message: 'Cooldowns limpiados en todas las keys',
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    console.log('🔌 APIControlCenterRoutes registradas (8 endpoints)');
}

export default registerAPIControlCenterRoutes;
