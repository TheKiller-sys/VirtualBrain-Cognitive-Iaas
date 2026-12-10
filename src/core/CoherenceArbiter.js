// src/core/CoherenceArbiter.js
// ============================================================
// COHERENCE ARBITER — Guardián de la coherencia cross-módulo
// ============================================================
// V7.7.0 — Handlers 3 tipos StateProjector + FIX B.4.1 (health_vs_status
//          skip en sueño) + FIX B.4.2 (cooldown por fallos) + FIX BUG #4
//          (notificar al StateProjector cuando una contradicción se
//          resuelve, para evitar acumulación histórica).
//
// CAMBIOS V7.7.0:
//   - [FIX BUG #4] Nuevo método `_notifyProjectorResolved(contradiction,
//     reason)`. Se invoca cada vez que `_tryAutoResolve` marca
//     `resolved = true`. Llama a `stateProjector.resolveContradiction(id,
//     reason)` para eliminar el objeto Contradiction del array interno
//     de StateProjector. Antes: las contradicciones resueltas seguían
//     en `_contradictions` hasta ser desplazadas por el límite de 100,
//     causando `ageMs` de decenas de minutos con datos obsoletos
//     (`drive=seguridad` cuando `dominantDrive` ya era `significado`).
//   - [FIX BUG #4] También se llama en el path de `scarcity.active`
//     cuando no se intenta resolver (para dejar constancia de que se
//     considera resuelta por escasez fisiológica).
//   - [FIX] `getState()` expone `projectorNotifications` para diagnóstico.
//   - [FIX] `reset()` limpia `_projectorNotificationCount`.
//
// CAMBIOS V7.6.1 (conservados):
//   - [FIX B.4.1] health_vs_status skip en sueño.
//   - [FIX B.4.2] cooldown por intentos fallidos + supresión 1h.
//   - [NUEVO] `metrics.newContradictionTypesResolved`.
//   - [NUEVO] `metrics.autoResolutionsSuppressed`.
//
// CAMBIOS V7.5 (conservados): neural_vs_modules con hard reset +
//   `_neuralAttemptCount` + delta 30% + umbral 0.10.

import { systemCore } from './SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES DE CONVERGENCIA NEURAL
// ============================================================
const NEURAL_CONVERGENCE_DELTA_RATIO = 0.30;
const NEURAL_CONVERGENCE_MIN_DIFF = 0.10;
const NEURAL_CONVERGENCE_MAX_DIFF = 1.0;
const NEURAL_CONVERGENCE_HARD_AFTER_ATTEMPTS = 3;
const NEURAL_CONVERGENCE_HARD_RATIO = 0.50;

// [FIX B.4.2] Cooldown por intentos fallidos
const FAILED_RESOLUTION_THRESHOLD = 3;
const FAILED_RESOLUTION_SUPPRESS_MS = 3600000;

export class CoherenceArbiter {
    constructor() {
        this.violations = [];
        this.maxViolationsKept = tuning('coherenceArbiter.maxViolationsKept', 200);
        this._lastCheckAt = 0;
        this._initialized = false;

        this._violationCooldowns = new Map();
        this._defaultCooldownMs = 30000;

        this._violationCounts = new Map();

        this._scarcityBlocks = 0;
        this._scarcityLastTier = -1;

        this._yomotorGraceMs = 15000;

        // V7.5: Tracking de intentos de convergencia neural
        this._neuralAttemptCount = new Map();

        // [FIX B.4.2] Cooldown por tipo de contradicción
        this._failedResolutionCount = new Map();
        this._suppressedResolutionUntil = new Map();

        // [FIX BUG #4] Contador de notificaciones al projector
        this._projectorNotificationCount = 0;

        this.metrics = {
            totalChecks: 0,
            totalViolations: 0,
            autoResolutions: 0,
            blockings: 0,
            scarcityBlocks: 0,
            yoMotorBypasses: 0,
            byType: {},
            adaptiveCooldownReductions: 0,
            neuralConvergenceAttempts: 0,
            neuralConvergenceSuccesses: 0,
            neuralConvergenceSkipped: 0,
            neuralConvergenceBelowThreshold: 0,
            neuralConvergencePartial: 0,
            neuralConvergenceHardResets: 0,
            neuralConvergenceExhausted: 0,
            newContradictionTypesResolved: 0,
            autoResolutionsSuppressed: 0,
            // [FIX BUG #4]
            projectorNotifications: 0,
        };
    }

    async initialize() {
        this._initialized = true;
        systemCore.logSystem(
            '⚖️ CoherenceArbiter V7.7.0 inicializado — auto-resolve + ' +
            'cooldown adaptativo + convergencia acelerada + hard reset + ' +
            'handlers 3 tipos + supresión por fallos + notificación al projector'
        );
    }

    check() {
        if (!this._initialized) return null;

        const now = Date.now();
        const interval = tuning('coherenceArbiter.checkIntervalMs', 30000);
        if (now - this._lastCheckAt < interval) return this._lastViolationSummary();
        this._lastCheckAt = now;
        this.metrics.totalChecks++;

        const projection = systemCore.stateProjector?.project({ force: true });
        if (!projection) return null;

        const contradictions = projection.contradictions || [];

        for (const c of contradictions) {
            const lastAt = this._violationCooldowns.get(c.type) || 0;

            const timesDetected = this._violationCounts.get(c.type) || 0;
            let cooldown = tuning(`coherenceArbiter.cooldowns.${c.type}`, this._defaultCooldownMs);
            if (timesDetected > 3) {
                const oldCooldown = cooldown;
                cooldown = Math.min(cooldown, 10000);
                if (cooldown < oldCooldown) {
                    this.metrics.adaptiveCooldownReductions++;
                }
            }

            if (now - lastAt < cooldown) continue;
            this._violationCooldowns.set(c.type, now);
            this._violationCounts.set(c.type, timesDetected + 1);

            this._handleViolation(c, projection);
        }

        return this._lastViolationSummary();
    }

    _handleViolation(contradiction, projection) {
        this.metrics.totalViolations++;
        this.metrics.byType[contradiction.type] =
            (this.metrics.byType[contradiction.type] || 0) + 1;

        this.violations.push({
            ...contradiction,
            detectedAt: contradiction.detectedAt || Date.now(),
            projectionCoherence: projection?.coherence?.global ?? null,
        });
        if (this.violations.length > this.maxViolationsKept) {
            this.violations = this.violations.slice(-this.maxViolationsKept);
        }

        const suppressUntil = this._suppressedResolutionUntil.get(contradiction.type) || 0;
        if (Date.now() < suppressUntil) {
            this.metrics.autoResolutionsSuppressed++;
            return;
        }

        const scarcity = this._checkScarcity();
        const resolved = scarcity.active
            ? false
            : this._tryAutoResolve(contradiction, projection);

        // [FIX BUG #4] Si la escasez está activa, la contradicción se
        // considera "diferida por escasez". Notificamos igualmente para
        // no acumular objetos históricos obsoletos.
        if (scarcity.active) {
            this._notifyProjectorResolved(
                contradiction,
                `scarcity_tier_${scarcity.tier || 'unknown'}`
            );
        }

        try {
            const level = tuning('coherenceArbiter.logLevel', 'warning');
            systemCore.dispatchEvent('coherence_violation', {
                type: contradiction.type,
                severity: contradiction.severity,
                description: contradiction.description,
                resolved,
                scarcity: scarcity.active ? scarcity.tier : null,
                at: Date.now(),
            });

            if (level === 'warning' && !scarcity.active && !resolved) {
                systemCore.logSystem(
                    `⚖️ Coherencia: ${contradiction.type} — ${contradiction.description} ` +
                    `(severidad ${(contradiction.severity * 100).toFixed(0)}%, sin resolver)`,
                    'warning'
                );
            }
        } catch (_) {}
    }

    // ============================================================
    // [FIX BUG #4] NOTIFICACIÓN AL STATEPROJECTOR
    // ============================================================
    /**
     * Avisa al StateProjector de que una contradicción ha sido
     * resuelta (o diferida por escasez). El projector eliminará el
     * objeto del array interno `_contradictions` y emitirá el evento
     * `state_contradiction_resolved`.
     *
     * Sin esto, el array `_contradictions` del StateProjector acumula
     * objetos con `detectedAt` de hace 30+ minutos que ya no
     * representan el estado real del sistema. Los snapshots muestran
     * `drive_vs_pressure` con `a: "drive=seguridad"` cuando
     * `selfCore.dominantDrive` ya es `"significado"`. Esto es
     * información obsoleta que confunde a los consumidores del
     * projector (dashboard, narrativa, CoherenceArbiter mismo).
     */
    _notifyProjectorResolved(contradiction, reason) {
        if (!contradiction?.id) return;
        try {
            const sp = systemCore.stateProjector;
            if (sp?.resolveContradiction) {
                const ok = sp.resolveContradiction(contradiction.id, reason);
                if (ok) {
                    this._projectorNotificationCount++;
                    this.metrics.projectorNotifications++;
                }
            } else if (sp?.resolveContradictionsByType && contradiction.type) {
                // Fallback: si resolveContradiction no existe (versión
                // vieja del projector), intentar bulk por tipo.
                const count = sp.resolveContradictionsByType(contradiction.type, reason);
                if (count > 0) {
                    this._projectorNotificationCount += count;
                    this.metrics.projectorNotifications += count;
                }
            }
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ CoherenceArbiter._notifyProjectorResolved: ${err.message}`,
                    'warning'
                );
            }
        }
    }

    // ============================================================
    // AUTO-RESOLVE
    // ============================================================
    _tryAutoResolve(contradiction, projection) {
        const autoResolveEnabled = tuning('coherenceArbiter.autoResolveEnabled', true);
        if (!autoResolveEnabled) return false;

        let resolved = false;
        let resolveReason = null;

        switch (contradiction.type) {
            case 'emotion_body_mismatch':
                resolved = false;
                break;

            case 'value_action_mismatch':
                try {
                    const refusal = systemCore.modules.get('refusalSystem');
                    if (refusal?.refuse && contradiction.severity > 0.6) {
                        refusal.refuse({
                            target: 'coherencia_de_valores',
                            type: 'state_change',
                            reason: 'coherence_arbiter_auto',
                            weight: 0.4,
                            requestedBy: 'arbiter',
                        });
                        this.metrics.autoResolutions++;
                        resolved = true;
                        resolveReason = 'refusal_registered';
                    }
                } catch (_) {}
                break;

            case 'coherence_low':
                try {
                    const sc = systemCore;
                    if (sc.selfCore?.proposeAction) {
                        sc.selfCore.proposeAction({
                            type: 'coherence_deliberation',
                            reason: 'arbiter_triggered',
                            priority: Math.round((1 - (projection?.coherence?.global || 0.5)) * 10),
                        });
                    }
                    if (sc.reasoningCoordinator?.onTriggerEvent) {
                        sc.reasoningCoordinator.onTriggerEvent('coherence_low_resolution', {
                            contradiction,
                        }).catch(() => {});
                    }
                    this.metrics.autoResolutions++;
                    resolved = true;
                    resolveReason = 'deliberation_proposed';
                } catch (_) {}
                break;

            case 'neural_vs_modules':
                resolved = this._resolveNeuralMismatch(contradiction);
                if (resolved) resolveReason = 'neural_convergence';
                break;

            case 'health_vs_status':
                try {
                    const sleepMod = systemCore.modules.get('sleep');
                    if (sleepMod?.isSleeping?.() === true) {
                        this.metrics.newContradictionTypesResolved++;
                        if (process.env.VERBOSE_LOGS === 'true') {
                            systemCore.logSystem(
                                `⚖️ health_vs_status ignorado en sueño (fisiológico)`,
                                'system'
                            );
                        }
                        resolved = true;
                        resolveReason = 'sleep_physiological';
                        break;
                    }

                    const sc = systemCore;
                    if (sc.selfCore?.proposeAction) {
                        sc.selfCore.proposeAction({
                            type: 'coherence_deliberation',
                            reason: 'health_vs_status_mismatch',
                            priority: 6,
                            metadata: {
                                detectedHealth: contradiction.a,
                                detectedStatus: contradiction.b,
                            },
                        });
                    }
                    this.metrics.autoResolutions++;
                    this.metrics.newContradictionTypesResolved++;
                    resolved = true;
                    resolveReason = 'health_deliberation';

                    if (process.env.VERBOSE_LOGS === 'true') {
                        systemCore.logSystem(
                            `⚖️ health_vs_status resuelto: deliberación propuesta ` +
                            `(${contradiction.a} vs ${contradiction.b})`,
                            'system'
                        );
                    }
                } catch (_) {}
                break;

            case 'drive_vs_pressure':
                try {
                    const mot = systemCore.modules.get('motivation');
                    if (mot?.recomputeDominantDrive) {
                        mot.recomputeDominantDrive();
                        this.metrics.autoResolutions++;
                        this.metrics.newContradictionTypesResolved++;
                        resolved = true;
                        resolveReason = 'drive_recomputed';

                        if (process.env.VERBOSE_LOGS === 'true') {
                            systemCore.logSystem(
                                `⚖️ drive_vs_pressure resuelto: dominantDrive recalculado ` +
                                `(${contradiction.a})`,
                                'system'
                            );
                        }
                    } else if (process.env.VERBOSE_LOGS === 'true') {
                        systemCore.logSystem(
                            `⚠️ drive_vs_pressure: motivation.recomputeDominantDrive ` +
                            `no disponible (requiere patch de 8 líneas en MotivationSystem.js)`,
                            'warning'
                        );
                    }
                } catch (_) {}
                break;

            case 'surprise_vs_emotion':
                try {
                    const sc = systemCore;
                    let acted = false;

                    if (sc.selfCore?.proposeAction) {
                        try {
                            sc.selfCore.proposeAction({
                                type: 'coherence_deliberation',
                                reason: 'surprise_emotion_mismatch',
                                priority: 5,
                                metadata: {
                                    surprise: contradiction.a,
                                    emotion: contradiction.b,
                                },
                            });
                            acted = true;
                        } catch (_) {}
                    }

                    if (sc.reasoningCoordinator?.onTriggerEvent) {
                        try {
                            sc.reasoningCoordinator.onTriggerEvent('surprise_emotion_mismatch', {
                                surprise: contradiction.a,
                                emotion: contradiction.b,
                            }).catch(() => {});
                            acted = true;
                        } catch (_) {}
                    }

                    if (acted) {
                        this.metrics.autoResolutions++;
                        this.metrics.newContradictionTypesResolved++;
                        resolved = true;
                        resolveReason = 'surprise_deliberation';

                        if (process.env.VERBOSE_LOGS === 'true') {
                            systemCore.logSystem(
                                `⚖️ surprise_vs_emotion resuelto: deliberación + trigger ` +
                                `(${contradiction.a} vs ${contradiction.b})`,
                                'system'
                            );
                        }
                    }
                } catch (_) {}
                break;

            default:
                resolved = false;
        }

        if (!resolved) {
            const n = (this._failedResolutionCount.get(contradiction.type) || 0) + 1;
            this._failedResolutionCount.set(contradiction.type, n);
            if (n >= FAILED_RESOLUTION_THRESHOLD) {
                this._suppressedResolutionUntil.set(
                    contradiction.type,
                    Date.now() + FAILED_RESOLUTION_SUPPRESS_MS
                );
                systemCore.logSystem(
                    `⚖️ ${contradiction.type} suprimido ${FAILED_RESOLUTION_SUPPRESS_MS / 3600000}h ` +
                    `tras ${n} intentos fallidos`,
                    'warning'
                );
                this._failedResolutionCount.delete(contradiction.type);
            }
        } else {
            this._failedResolutionCount.delete(contradiction.type);

            // ============================================================
            // [FIX BUG #4] Notificar al StateProjector de la resolución
            // ============================================================
            // CRÍTICO: esto elimina el objeto Contradiction del array
            // `_contradictions` del projector, evitando que se acumulen
            // contradicciones "zombi" con datos obsoletos.
            this._notifyProjectorResolved(
                contradiction,
                resolveReason || 'auto_resolved'
            );
        }

        return resolved;
    }

    // ============================================================
    // [V7.5] RESOLUCIÓN DE NEURAL_VS_MODULES CON HARD RESET
    // ============================================================
    _resolveNeuralMismatch(contradiction) {
        this.metrics.neuralConvergenceAttempts++;

        try {
            const emo = systemCore.modules.get('emotional');
            const arch = systemCore.neuralArchitect;

            if (!emo?.applyModulation || !emo.getState) {
                this.metrics.neuralConvergenceSkipped++;
                return false;
            }
            if (!arch?.built || typeof arch.getBehavioralSignals !== 'function') {
                this.metrics.neuralConvergenceSkipped++;
                return false;
            }

            const signals = arch.getBehavioralSignals();
            if (!signals || Object.keys(signals).length === 0) {
                this.metrics.neuralConvergenceSkipped++;
                return false;
            }

            const pairKey = contradiction.description || 'neural_vs_modules';
            const attempts = (this._neuralAttemptCount.get(pairKey) || 0) + 1;
            this._neuralAttemptCount.set(pairKey, attempts);

            const useHardReset = attempts >= NEURAL_CONVERGENCE_HARD_AFTER_ATTEMPTS;
            const deltaRatio = useHardReset
                ? NEURAL_CONVERGENCE_HARD_RATIO
                : NEURAL_CONVERGENCE_DELTA_RATIO;

            const emoState = emo.getState();

            const pairs = [
                { signal: 'fear', module: 'miedo' },
                { signal: 'calm', module: 'ansiedad', inverse: true },
                { signal: 'reward', module: 'alegria' },
            ];

            let applied = 0;
            let belowThreshold = 0;
            let hardResets = 0;
            const appliedDetails = [];

            for (const { signal, module: modKey, inverse } of pairs) {
                const substrateValue = signals[signal];
                if (typeof substrateValue !== 'number') continue;

                const substrateNorm = Math.max(0, Math.min(1, substrateValue));
                const moduleValue = (emoState[modKey] ?? 0) / 100;
                const targetModuleValue = inverse
                    ? (1 - substrateNorm)
                    : substrateNorm;

                const diff = targetModuleValue - moduleValue;
                const absDiff = Math.abs(diff);

                if (absDiff < NEURAL_CONVERGENCE_MIN_DIFF) {
                    belowThreshold++;
                    continue;
                }

                const effectiveDiff = Math.min(NEURAL_CONVERGENCE_MAX_DIFF, absDiff);
                const delta = diff * 100 * deltaRatio;

                try {
                    emo.applyModulation({
                        [modKey]: delta,
                        _internal: true,
                        _source: useHardReset
                            ? 'CoherenceArbiter:neural_hard_reset'
                            : 'CoherenceArbiter:neural_convergence',
                    });
                    applied++;
                    if (useHardReset) hardResets++;
                    appliedDetails.push({
                        module: modKey,
                        diff: +diff.toFixed(3),
                        delta: +delta.toFixed(2),
                        from: +(moduleValue * 100).toFixed(1),
                        to: +((moduleValue * 100) + delta).toFixed(1),
                        hardReset: useHardReset,
                    });
                } catch (_) {}
            }

            if (belowThreshold > 0 && applied === 0) {
                this.metrics.neuralConvergenceBelowThreshold++;
            }

            if (applied > 0) {
                this.metrics.autoResolutions++;
                this.metrics.neuralConvergenceSuccesses++;
                if (applied < 3) {
                    this.metrics.neuralConvergencePartial++;
                }
                if (hardResets > 0) {
                    this.metrics.neuralConvergenceHardResets++;
                }

                if (hardResets > 0) {
                    this._neuralAttemptCount.delete(pairKey);
                }

                try {
                    systemCore.dispatchEvent('neural_convergence_applied', {
                        modules: appliedDetails,
                        appliedCount: applied,
                        belowThreshold,
                        hardResets,
                        at: Date.now(),
                    });
                } catch (_) {}

                if (process.env.VERBOSE_LOGS === 'true') {
                    const tag = hardResets > 0 ? '🔨 HARD RESET' : '⚖️ Neural convergence';
                    systemCore.logSystem(
                        `${tag}: ${applied} módulos alineados ` +
                        `(${appliedDetails.map(d =>
                            `${d.module}:${d.delta > 0 ? '+' : ''}${d.delta}${d.hardReset ? '*' : ''}`
                        ).join(', ')})`,
                        'system'
                    );
                }
                return true;
            }

            if (attempts >= NEURAL_CONVERGENCE_HARD_AFTER_ATTEMPTS * 2) {
                this.metrics.neuralConvergenceExhausted++;
                this._neuralAttemptCount.delete(pairKey);
            }
            return false;

        } catch (err) {
            this.metrics.neuralConvergenceSkipped++;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ _resolveNeuralMismatch: ${err.message}`,
                    'warning'
                );
            }
            return false;
        }
    }

    // ============================================================
    // ESCASEZ
    // ============================================================
    _checkScarcity() {
        const metabolism = systemCore.modules.get('metabolism');
        if (!metabolism?.getState) return { active: false, tier: null };

        const state = metabolism.getState();
        const scarcity = state.scarcity;

        if (!scarcity || scarcity.activeTierIndex < 0) {
            this._scarcityLastTier = -1;
            return { active: false, tier: null };
        }

        if (scarcity.activeTierIndex !== this._scarcityLastTier) {
            this._scarcityLastTier = scarcity.activeTierIndex;
        }

        return {
            active: true,
            tier: scarcity.activeTier,
            index: scarcity.activeTierIndex,
        };
    }

    // ============================================================
    // YOMOTOR
    // ============================================================
    _recentYoMotorAction() {
        const yoMotor = systemCore.yoMotor;
        if (!yoMotor?.getState) return false;
        const state = yoMotor.getState();
        const sinceLast = state.sinceLastActionMs ?? Infinity;
        return sinceLast < this._yomotorGraceMs;
    }

    // ============================================================
    // CAN EXECUTE
    // ============================================================
    canExecute(action) {
        if (!action) return { allowed: true, reason: null };

        if (this._recentYoMotorAction()) {
            this.metrics.yoMotorBypasses++;
            return { allowed: true, reason: 'yomotor_grace' };
        }

        const scarcity = this._checkScarcity();
        if (scarcity.active) {
            const actionType = action.type || '';
            const blockedByScarcity = this._isBlockedByScarcity(actionType, scarcity);
            if (blockedByScarcity) {
                this.metrics.scarcityBlocks++;
                this.metrics.blockings++;
                return {
                    allowed: false,
                    reason: `scarcity_blocks:${actionType}`,
                    scarcityTier: scarcity.tier,
                };
            }
        }

        const projection = systemCore.stateProjector?.project();
        if (!projection) return { allowed: true, reason: null };

        const contradictions = projection.contradictions || [];

        const critical = contradictions.find(c =>
            c.severity >= 0.8 &&
            (Date.now() - (c.detectedAt || 0)) < 30000
        );

        if (critical) {
            this.metrics.blockings++;
            return {
                allowed: false,
                reason: `coherence_critical: ${critical.description}`,
                contradiction: critical,
            };
        }

        return { allowed: true, reason: null };
    }

    _isBlockedByScarcity(actionType, scarcity) {
        if (!scarcity.tier) return false;
        const blockList = Array.isArray(scarcity.tier.block) ? scarcity.tier.block : [];

        const categoryMap = {
            'creative': 'creative',
            'analogic': 'reasoning_analogic',
            'deep': 'reasoning_deep',
            'quick': 'reasoning_quick',
            'explore': 'explore',
            'play': 'play',
            'social': 'social',
            'speak': 'initiative',
            'silence': 'initiative',
            'outreach': 'initiative_outreach',
            'modulate': null,
            'tune': null,
            'commit': null,
            'sacrifice': null,
            'coherence_deliberation': 'reasoning_deep',
            'metabolism_desperate': null,
        };

        const category = categoryMap[actionType];

        if (category === undefined) return false;
        if (category === null) return false;

        return blockList.includes(category);
    }

    _lastViolationSummary() {
        const now = Date.now();
        const recent = this.violations.filter(v => (now - v.detectedAt) < 300000);
        const scarcity = this._checkScarcity();

        return {
            total: this.violations.length,
            recent: recent.length,
            byType: recent.reduce((acc, v) => {
                acc[v.type] = (acc[v.type] || 0) + 1;
                return acc;
            }, {}),
            avgSeverity: recent.length > 0
                ? recent.reduce((s, v) => s + v.severity, 0) / recent.length
                : 0,
            lastViolation: this.violations[this.violations.length - 1] || null,
            scarcity: scarcity.active ? {
                active: true,
                tierIndex: scarcity.index,
                tier: scarcity.tier,
            } : { active: false },
        };
    }

    update() { return this.getState(); }

    updateSlow() {
        try { this.check(); }
        catch (err) {
            systemCore.logSystem(`Error en CoherenceArbiter.check: ${err.message}`, 'warning');
        }
    }

    getState() {
        const summary = this._lastViolationSummary();
        return {
            initialized: this._initialized,
            lastCheckAt: this._lastCheckAt,
            totalViolations: this.violations.length,
            recentViolations: summary.recent,
            byType: summary.byType,
            avgSeverity: +summary.avgSeverity.toFixed(3),
            lastViolation: summary.lastViolation,
            scarcity: summary.scarcity,
            metrics: { ...this.metrics },
            violationCountsByType: Object.fromEntries(this._violationCounts),
            neuralAttemptCount: Object.fromEntries(this._neuralAttemptCount),
            failedResolutionCounts: Object.fromEntries(this._failedResolutionCount),
            suppressedUntil: Object.fromEntries(this._suppressedResolutionUntil),
            // [FIX BUG #4] Diagnóstico de notificaciones al projector
            projectorNotifications: this._projectorNotificationCount,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allViolations: this.violations.slice(-50),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.allViolations)) {
                this.violations = data.allViolations.slice(-this.maxViolationsKept);
            }
            if (data.metrics) this.metrics = { ...this.metrics, ...data.metrics };
            if (data.violationCountsByType) {
                this._violationCounts = new Map(Object.entries(data.violationCountsByType));
            }
            if (data.neuralAttemptCount) {
                this._neuralAttemptCount = new Map(Object.entries(data.neuralAttemptCount));
            }
            return true;
        } catch (_) { return false; }
    }

    reset() {
        this.violations = [];
        this._violationCooldowns.clear();
        this._violationCounts.clear();
        this._neuralAttemptCount.clear();
        this._failedResolutionCount.clear();
        this._suppressedResolutionUntil.clear();
        this._projectorNotificationCount = 0;
        this._lastCheckAt = 0;
        this._scarcityBlocks = 0;
        this._scarcityLastTier = -1;
        this.metrics = {
            totalChecks: 0,
            totalViolations: 0,
            autoResolutions: 0,
            blockings: 0,
            scarcityBlocks: 0,
            yoMotorBypasses: 0,
            byType: {},
            adaptiveCooldownReductions: 0,
            neuralConvergenceAttempts: 0,
            neuralConvergenceSuccesses: 0,
            neuralConvergenceSkipped: 0,
            neuralConvergenceBelowThreshold: 0,
            neuralConvergencePartial: 0,
            neuralConvergenceHardResets: 0,
            neuralConvergenceExhausted: 0,
            newContradictionTypesResolved: 0,
            autoResolutionsSuppressed: 0,
            projectorNotifications: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const coherenceArbiter = new CoherenceArbiter();

try {
    if (systemCore?.registerModule) {
        systemCore.registerModule('coherenceArbiter', coherenceArbiter);
    }
} catch (_) {}

export default coherenceArbiter;
