// src/modules/VolitionEngine.js
// V1.1 — Motor de volición con PERCEPCIÓN HOMEOSTÁTICA.
//
// CAMBIOS V1.1 (integración con HomeostaticController V1.0):
//   - [NUEVO] `_readHomeostaticContext()`: lee el estado del
//     HomeostaticController al inicio de cada deliberación. Extrae
//     stress, recoveryMode, sensation actual. Lo cachea para evitar
//     consultas repetidas dentro del mismo ciclo.
//   - [NUEVO] `_shouldSkip()`: si el controlador está en RECOVERY
//     MODE, el VolitionEngine NO intenta volicionar. El sistema
//     está descansando a propósito, no debe forzar cambios
//     emocionales. Cuenta en `volitionsSkippedRecovery`.
//   - [NUEVO] `_evaluateCoherence()`: la sensación homeostática es
//     ahora una fuente de coherencia. Si el sustrato está en
//     'acelerado' o 'tension_leve', las emociones calmantes
//     (reducir miedo/ira/ansiedad, aumentar confianza) ganan
//     puntuación. Si está en 'apagado', las emociones activantes
//     (aumentar alegría, reducir tristeza) ganan puntuación.
//     Retorna `reasons` que mencionan la sensación.
//   - [NUEVO] `_selectCandidate()`: bonus de urgencia ×1.4 para
//     emociones calmantes cuando la sensación es 'acelerado'. Bonus
//     ×1.3 para emociones activantes cuando 'apagado'. Cuenta en
//     `volitionsBoostedBySensation`.
//   - [NUEVO] `getNarrative()`: menciona el estado homeostático
//     actual si está activo.
//   - [NUEVO] `getState()`: expone `homeostaticContext` con stress,
//     recoveryMode, sensation actual.
//   - [NUEVO] Métricas: `volitionsSkippedRecovery`,
//     `volitionsBoostedBySensation`, `homeostaticCoherenceReads`,
//     `homeostaticSensationDrivenDecisions`.
//   - [NUEVO] `reset()` limpia los contadores nuevos.
//
// V1.0 (conservado): volición con CWM.explain + counterfactual + VC.verify,
//   outcome evaluation, auto-reversión.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES
// ============================================================
const DEFAULT_VOLITION_INTERVAL_MS = 120_000;
const OUTCOME_EVAL_DELAY_MS = 300_000;
const MAX_DESIRED_DELTA = 30;
const MAX_VOLITION_LOG = 200;
const MAX_PENDING_VOLITIONS = 50;
const PROPOSAL_COOLDOWN_MS = 180_000;
const SERVE_THRESHOLD_LOW = 0.40;
const SERVE_THRESHOLD_HIGH = 0.60;
const INTENSITY_HIGH_THRESHOLD = 40;
const INTENSITY_LOW_THRESHOLD = 30;
const MAX_RECENT_DELIBERATIONS = 30;
const OUTCOME_MOVED_THRESHOLD = 0.80;
const OUTCOME_MIN_WELLBEING = 45;
const OUTCOME_MIN_STABILITY = 40;

// [V1.1] Homeostatic integration
const HOMEOSTATIC_CACHE_TTL_MS = 1000;
const HOMEOSTATIC_BOOST_ACELERADO = 1.4;
const HOMEOSTATIC_BOOST_APAGADO = 1.3;
const HOMEOSTATIC_BOOST_TENSION_AGUDA = 1.5;
const HOMEOSTATIC_COHERENCE_BONUS = 0.25;
const HOMEOSTATIC_COHERENCE_PENALTY = 0.10;

const VOLITION_EMOTIONS = Object.freeze([
    'miedo', 'ira', 'tristeza', 'alegria', 'ansiedad',
    'culpa', 'confianza', 'euforia', 'nostalgia', 'gratitud',
    'soledad', 'frustracion',
]);

// Emociones que en calma consolidada solo se pueden REDUCIR
const NEGATIVE_EMOTIONS = new Set(['miedo', 'ansiedad', 'ira', 'tristeza', 'culpa', 'frustracion', 'soledad']);
// Emociones que en calma consolidada solo se pueden AUMENTAR
const POSITIVE_EMOTIONS = new Set(['gratitud', 'confianza', 'alegria']);

// ============================================================
// VOLITION ENGINE V1.1
// ============================================================
export class VolitionEngine {
    constructor() {
        this._initialized = false;
        this._lastVolitionAt = 0;
        this._volitionIntervalMs = tuning('volitionEngine.volitionIntervalMs', DEFAULT_VOLITION_INTERVAL_MS);
        this._proposalCooldownMs = tuning('volitionEngine.proposalCooldownMs', PROPOSAL_COOLDOWN_MS);

        this._lastProposalByEmotion = new Map();

        this.volitionLog = [];
        this.pendingVolitions = [];
        this.recentDeliberations = [];

        // [V1.1] Cache de contexto homeostático
        this._homeostaticCache = null;
        this._homeostaticCacheAt = 0;

        this.metrics = {
            volitionsAttempted: 0,
            volitionsApplied: 0,
            volitionsRejectedByVC: 0,
            volitionsRejectedByCoherence: 0,
            volitionsSkippedEmergency: 0,
            volitionsSkippedBudget: 0,
            volitionsSkippedCalmIncompatible: 0,
            outcomeEvaluations: 0,
            successfulOutcomes: 0,
            failedOutcomes: 0,
            outcomesReverted: 0,
            cwmExplainCalls: 0,
            cwmCounterfactuals: 0,
            vcVerifications: 0,
            // [V1.1] Homeostatic integration
            volitionsSkippedRecovery: 0,
            volitionsBoostedBySensation: 0,
            homeostaticCoherenceReads: 0,
            homeostaticSensationDrivenDecisions: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };

        this._lastPersistAt = 0;
        this._persistIntervalMs = 300_000;
    }

    // ============================================================
    // INICIALIZACIÓN
    // ============================================================
    async initialize() {
        await this._restoreFromDatabase();
        this._initialized = true;
        systemCore.logSystem(
            `🎯 VolitionEngine V1.1 inicializado — ` +
            `intervalo ${this._volitionIntervalMs / 1000}s, ` +
            `cooldown ${this._proposalCooldownMs / 1000}s, ` +
            `delta máx ${MAX_DESIRED_DELTA}, ` +
            `outcome ${OUTCOME_EVAL_DELAY_MS / 60000}min, ` +
            `homeostaticPerception=ON`
        );
    }

    async _restoreFromDatabase() {
        try {
            const db = systemCore.database;
            if (!db?.isInitialized || typeof db.getLatestSnapshot !== 'function') return;

            const snap = await db.getLatestSnapshot('volition_state');
            if (!snap?.payload) return;

            const data = JSON.parse(snap.payload);
            if (Array.isArray(data.volitionLog)) {
                this.volitionLog = data.volitionLog.slice(-MAX_VOLITION_LOG);
            }
            if (data.metrics) {
                this.metrics = { ...this.metrics, ...data.metrics };
            }

            systemCore.logSystem(
                `💾 VolitionEngine restaurado: ${this.volitionLog.length} voliciones`,
                'system'
            );
        } catch (_) {}
    }

    // ============================================================
    // [V1.1] LECTURA DE CONTEXTO HOMEOSTÁTICO
    // ============================================================
    /**
     * Lee el estado del HomeostaticController. Cachea por 1 segundo
     * para evitar múltiples consultas dentro del mismo ciclo.
     *
     * Devuelve null si el controlador no está disponible (no es un
     * error, simplemente el VolitionEngine opera sin percepción
     * homeostática y funciona exactamente como V1.0).
     *
     * @returns {{
     *   stress: number,
     *   isInRecoveryMode: boolean,
     *   recoveryRemainingMs: number,
     *   sensation: object|null,
     *   dynamicTarget: number,
     *   available: boolean
     * } | null}
     */
    _readHomeostaticContext() {
        const now = Date.now();
        if (this._homeostaticCache &&
            (now - this._homeostaticCacheAt) < HOMEOSTATIC_CACHE_TTL_MS) {
            return this._homeostaticCache;
        }
        this._homeostaticCacheAt = now;
        this.metrics.homeostaticCoherenceReads++;

        try {
            const hc = systemCore.neuralArchitect?.homeostatic;
            if (!hc) {
                this._homeostaticCache = null;
                return null;
            }
            const st = hc.getState?.();
            if (!st) {
                this._homeostaticCache = null;
                return null;
            }

            this._homeostaticCache = {
                available: true,
                stress: typeof st.stress === 'number' ? st.stress : 0,
                isInRecoveryMode: !!st.isInRecoveryMode,
                recoveryRemainingMs: st.recoveryRemainingMs ?? 0,
                sensation: st.lastSensation || null,
                dynamicTarget: st.dynamicTarget ?? 0.5,
            };
            return this._homeostaticCache;
        } catch (_) {
            this._homeostaticCache = null;
            return null;
        }
    }

    // ============================================================
    // BUCLE
    // ============================================================
    update(input, deltaTime) {
        if (!this._initialized) return this.getState();

        // 1. Evaluar outcomes pendientes (siempre)
        this._evaluatePendingOutcomes();

        // 2. Refrescar cache homeostático al inicio del ciclo
        this._readHomeostaticContext();

        // 3. ¿Es momento de volicionar?
        const now = Date.now();
        if (now - this._lastVolitionAt < this._volitionIntervalMs) {
            return this.getState();
        }

        // 4. Filtros duros
        if (this._shouldSkip()) {
            return this.getState();
        }

        // 5. Seleccionar candidato
        const candidate = this._selectCandidate(input);
        if (!candidate) {
            return this.getState();
        }

        // 6. Deliberar y aplicar (async, no bloquea el tick)
        this._lastVolitionAt = now;
        this.metrics.volitionsAttempted++;

        this._deliberateAndApply(candidate).catch((err) => {
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
        });

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        this._maybePersist().catch(() => {});
    }

    _shouldSkip() {
        if (systemCore.systemState?.emergency) {
            this.metrics.volitionsSkippedEmergency++;
            return true;
        }

        const metabolism = systemCore.modules.get('metabolism');
        if (metabolism) {
            const budget = metabolism.getBudget?.() ?? 100;
            if (budget < 20) {
                this.metrics.volitionsSkippedBudget++;
                return true;
            }
        }

        // ============================================================
        // [V1.1] Skip en recovery mode
        // ============================================================
        // Si el controlador homeostático está en recovery mode, el
        // sustrato está descansando a propósito. Forzar una volición
        // emocional iría contra el descanso. Respetamos el proceso.
        const homeostatic = this._homeostaticCache;
        if (homeostatic && homeostatic.isInRecoveryMode) {
            this.metrics.volitionsSkippedRecovery++;
            return true;
        }

        return false;
    }

    // ============================================================
    // SELECCIÓN DE CANDIDATO
    // ============================================================
    // ============================================================
    // [VOLICIÓN ESPONTÁNEA] Candidatos de acción (no solo emoción)
    // ============================================================
    _createSpontaneousCandidates(input) {
        const candidates = [];
        const now = Date.now();
        
        // Cooldown para no spamear acciones espontáneas
        if (!this._lastSpontaneousActionAt) this._lastSpontaneousActionAt = 0;
        if (now - this._lastSpontaneousActionAt < 120000) return []; // cada 2 min mínimo
        
        // Leer estado del mundo/contexto
        const yoMotor = systemCore.modules.get('yoMotor');
        const initiative = systemCore.modules.get('initiative');
        const curiosity = systemCore.modules.get('curiosity');
        
        // Acción 1: Explorar (si hay curiosidad alta)
        const curiosityState = curiosity?.getState?.() || {};
        if ((curiosityState.level || 0) > 0.3) {
            candidates.push({
                type: 'action',
                action: 'explore',
                urgency: 0.3 + (curiosityState.level || 0) * 0.4,
                rationale: 'curiosidad espontánea',
            });
        }
        
        // Acción 2: Pensar (siempre disponible, urgencia baja)
        candidates.push({
            type: 'action',
            action: 'think',
            urgency: 0.2,
            rationale: 'actividad cognitiva espontánea',
        });
        
        // Acción 3: Hablar (si hay algo que decir)
        const initiativeState = initiative?.getState?.() || {};
        if ((initiativeState.urge || 0) > 0.3) {
            candidates.push({
                type: 'action',
                action: 'speak',
                urgency: 0.4 + (initiativeState.urge || 0) * 0.5,
                rationale: 'impulso expresivo espontáneo',
            });
        }
        
        // Acción 4: Jugar (si hay YoMotor disponible)
        if (yoMotor && typeof yoMotor._spontaneousPlay === 'function') {
            candidates.push({
                type: 'action',
                action: 'play',
                urgency: 0.25,
                rationale: 'juego espontáneo',
            });
        }
        
        return candidates;
    }

    _selectCandidate(input) {
        const emoModule = systemCore.modules.get('emotional');
        if (!emoModule) return null;

        const emoState = emoModule.getState?.() || {};
        const inCalm = systemCore.isConsolidatedCalmActive?.() === true;
        const homeostatic = this._homeostaticCache;

        const candidates = [];
        const now = Date.now();

        for (const emotion of VOLITION_EMOTIONS) {
            const current = emoState[emotion] ?? 0;
            if (current < 15) continue;

            const lastProposal = this._lastProposalByEmotion.get(emotion) || 0;
            if (now - lastProposal < this._proposalCooldownMs) continue;

            const coherence = this._evaluateCoherence(emotion, current, input, homeostatic);

            let direction = null;
            if (current > INTENSITY_HIGH_THRESHOLD && coherence.score < SERVE_THRESHOLD_LOW) {
                direction = 'reduce';
            } else if (current < INTENSITY_LOW_THRESHOLD && coherence.score > SERVE_THRESHOLD_HIGH) {
                direction = 'increase';
            }

            if (!direction) continue;

            // En calma consolidada, solo voliciones "protectoras":
            // reducir negativas o aumentar positivas.
            if (inCalm) {
                const isReducingNegative = direction === 'reduce' && NEGATIVE_EMOTIONS.has(emotion);
                const isIncreasingPositive = direction === 'increase' && POSITIVE_EMOTIONS.has(emotion);
                if (!isReducingNegative && !isIncreasingPositive) {
                    this.metrics.volitionsSkippedCalmIncompatible++;
                    continue;
                }
            }

            const target = this._computeTarget(emotion, current, coherence);

            if (Math.abs(target - current) < 5) continue;

            let urgency = Math.abs(current - coherence.score * 100);

            // ============================================================
            // [V1.1] Bonus de urgencia por sensación homeostática
            // ============================================================
            // Si el sustrato está en 'acelerado', las emociones
            // calmantes (reducir miedo/ira/ansiedad, aumentar
            // confianza) ganan urgencia. Si está en 'apagado', las
            // emociones activantes ganan urgencia. Esto acelera la
            // autorregulación emocional cuando el sustrato lo pide.
            // ============================================================
            if (homeostatic?.sensation?.quality) {
                const q = homeostatic.sensation.quality;
                const calmingEmotions = ['miedo', 'ira', 'ansiedad', 'frustracion'];
                const activatingEmotions = ['tristeza', 'soledad', 'nostalgia'];
                const calmingPositive = ['confianza', 'gratitud', 'alegria'];

                let boosted = false;

                if ((q === 'acelerado' || q === 'tension_leve' || q === 'tension_aguda') &&
                    direction === 'reduce' && calmingEmotions.includes(emotion)) {
                    const boost = q === 'tension_aguda' ? HOMEOSTATIC_BOOST_TENSION_AGUDA : HOMEOSTATIC_BOOST_ACELERADO;
                    urgency *= boost;
                    boosted = true;
                }
                if ((q === 'acelerado' || q === 'tension_leve' || q === 'tension_aguda') &&
                    direction === 'increase' && calmingPositive.includes(emotion)) {
                    const boost = q === 'tension_aguda' ? HOMEOSTATIC_BOOST_TENSION_AGUDA : HOMEOSTATIC_BOOST_ACELERADO;
                    urgency *= boost;
                    boosted = true;
                }
                if (q === 'apagado' &&
                    direction === 'reduce' && activatingEmotions.includes(emotion)) {
                    urgency *= HOMEOSTATIC_BOOST_APAGADO;
                    boosted = true;
                }
                if (q === 'apagado' &&
                    direction === 'increase' && ['alegria', 'confianza'].includes(emotion)) {
                    urgency *= HOMEOSTATIC_BOOST_APAGADO;
                    boosted = true;
                }

                if (boosted) {
                    this.metrics.volitionsBoostedBySensation++;
                }
            }

            candidates.push({
                emotion,
                current,
                target,
                direction,
                coherence,
                urgency,
            });
        }

        // [VOLICIÓN ESPONTÁNEA] Si no hay candidatos emocionales, generar acciones
        if (candidates.length === 0) {
            const spontaneous = this._createSpontaneousCandidates(input);
            if (spontaneous.length > 0) {
                spontaneous.sort((a, b) => b.urgency - a.urgency);
                this._lastSpontaneousActionAt = Date.now();
                systemCore.logSystem(
                    `✨ VolitionEngine: candidato espontáneo → ${spontaneous[0].action} ` +
                    `(urgencia=${spontaneous[0].urgency.toFixed(2)}, razón=${spontaneous[0].rationale})`,
                    'system'
                );
                return spontaneous[0];
            }
            return null;
        }

        candidates.sort((a, b) => b.urgency - a.urgency);
        return candidates[0];
    }

    _computeTarget(emotion, current, coherence) {
        const emoModule = systemCore.modules.get('emotional');
        const baseline = emoModule?.getEffectiveBaseline?.(emotion) ?? 30;

        const rawTarget = baseline + (coherence.score - 0.5) * 2 * MAX_DESIRED_DELTA;
        const delta = rawTarget - current;
        const capped = Math.max(-MAX_DESIRED_DELTA, Math.min(MAX_DESIRED_DELTA, delta));
        const finalTarget = current + capped;

        return Math.max(5, Math.min(95, +finalTarget.toFixed(2)));
    }

    // ============================================================
    // COHERENCIA — ¿sirve esta emoción?
    // ============================================================
    _evaluateCoherence(emotion, current, input, homeostatic = null) {
        let score = 0.5;
        const reasons = [];

        // -------- 1. Stakes en riesgo --------
        try {
            const stakes = systemCore.modules.get('stakes');
            const atRisk = stakes?.getStakesAtRisk?.() || [];
            if (atRisk.length > 0) {
                const avgLoss = atRisk.reduce((s, st) => s + (st.lossRatio || 0), 0) / atRisk.length;
                const avgWeight = atRisk.reduce((s, st) => s + (st.weight || 0), 0) / atRisk.length;
                const pressure = avgLoss * avgWeight;

                if (['miedo', 'ansiedad', 'tristeza'].includes(emotion)) {
                    score += pressure * 0.5;
                    if (pressure > 0.1) reasons.push(`${atRisk.length} stakes en riesgo`);
                }
                if (['alegria', 'euforia'].includes(emotion)) {
                    score -= pressure * 0.3;
                    if (pressure > 0.1) reasons.push('stakes piden sobriedad');
                }
            }
        } catch (_) {}

        // -------- 2. Valores core --------
        try {
            const values = systemCore.modules.get('coreValues');
            const core = values?.getCoreValues?.() || [];
            for (const v of core.slice(0, 3)) {
                const w = v.weight || 0;
                if (v.direction === 'positive' && ['confianza', 'gratitud', 'alegria'].includes(emotion)) {
                    score += w * 0.15;
                }
                if (v.direction === 'negative' && ['miedo', 'ira'].includes(emotion)) {
                    score += w * 0.10;
                }
            }
        } catch (_) {}

        // -------- 3. Arrepentimientos --------
        try {
            const regret = systemCore.modules.get('regretSystem');
            const st = regret?.getState?.();
            const active = st?.activeRegrets || 0;
            if (active > 0) {
                if (['culpa', 'tristeza'].includes(emotion)) {
                    score += Math.min(0.30, active * 0.08);
                    reasons.push(`${active} arrepentimientos activos`);
                }
                if (['euforia', 'alegria'].includes(emotion)) {
                    score -= Math.min(0.20, active * 0.05);
                }
            }
        } catch (_) {}

        // -------- 4. Finitud --------
        try {
            const fin = systemCore.modules.get('finitude');
            const st = fin?.getState?.();
            const awareness = st?.deathAwareness || 0;
            if (awareness > 0.6) {
                if (['miedo', 'nostalgia'].includes(emotion)) score += 0.15;
                if (emotion === 'euforia') {
                    score -= 0.20;
                    reasons.push('finitud pide mesura');
                }
            }
        } catch (_) {}

        // -------- 5. Presión de coherencia --------
        try {
            const coher = systemCore.modules.get('coherencePressure');
            const st = coher?.getState?.();
            const pressure = st?.pressureLevel || 0;
            if (pressure > 0.5) {
                if (['ansiedad', 'culpa'].includes(emotion)) score += pressure * 0.20;
                if (['euforia', 'alegria'].includes(emotion)) {
                    score -= pressure * 0.30;
                    reasons.push('presión de coherencia alta');
                }
            }
        } catch (_) {}

        // -------- 6. Contexto del usuario --------
        try {
            const ur = systemCore.modules.get('userReasoner');
            const sessions = ur?.getSessionsWithRecentActivity?.(300_000) || [];
            if (sessions.length > 0) {
                const ctx = ur.getSessionContext(sessions[0].sessionId);
                if (ctx && !ctx.isStale) {
                    const sent = ctx.avgSentiment || 0;
                    if (sent < -0.3) {
                        if (emotion === 'euforia') {
                            score -= 0.30;
                            reasons.push('usuario en estado negativo');
                        }
                        if (['tristeza', 'confianza'].includes(emotion)) {
                            score += 0.10;
                            reasons.push('usuario pide empatía');
                        }
                    }
                    if (sent > 0.3 && ['alegria', 'gratitud', 'confianza'].includes(emotion)) {
                        score += 0.15;
                    }
                }
            }
        } catch (_) {}

        // -------- 7. Cuerpo --------
        try {
            const body = systemCore.modules.get('bodySchema');
            const st = body?.getState?.();
            const tension = st?.overallTension || 0;
            if (tension > 0.6) {
                if (['miedo', 'ansiedad', 'ira'].includes(emotion)) score += 0.15;
                if (['alegria', 'euforia'].includes(emotion)) {
                    score -= 0.20;
                    reasons.push('cuerpo tenso contradice alegría');
                }
            }
        } catch (_) {}

        // ============================================================
        // [V1.1] Sensación homeostática como fuente de coherencia
        // ============================================================
        if (homeostatic?.sensation?.quality) {
            const q = homeostatic.sensation.quality;

            if (q === 'acelerado' || q === 'tension_leve') {
                if (NEGATIVE_EMOTIONS.has(emotion)) {
                    score -= HOMEOSTATIC_COHERENCE_PENALTY;
                    reasons.push(`sustrato en tensión (${q})`);
                }
                if (POSITIVE_EMOTIONS.has(emotion)) {
                    score += HOMEOSTATIC_COHERENCE_BONUS;
                    reasons.push(`sustrato pide calma (${q})`);
                }
            } else if (q === 'tension_aguda') {
                if (NEGATIVE_EMOTIONS.has(emotion)) {
                    score -= HOMEOSTATIC_COHERENCE_PENALTY * 1.5;
                    reasons.push('sustrato en tensión aguda');
                }
                if (POSITIVE_EMOTIONS.has(emotion)) {
                    score += HOMEOSTATIC_COHERENCE_BONUS * 1.3;
                    reasons.push('sustrato necesita calma urgente');
                }
            } else if (q === 'apagado') {
                if (['tristeza', 'soledad', 'nostalgia'].includes(emotion)) {
                    score -= HOMEOSTATIC_COHERENCE_PENALTY;
                    reasons.push('sustrato apagado');
                }
                if (['alegria', 'confianza'].includes(emotion)) {
                    score += HOMEOSTATIC_COHERENCE_BONUS * 0.8;
                    reasons.push('sustrato necesita activación');
                }
            }
        }

        return {
            score: Math.max(0, Math.min(1, +score.toFixed(3))),
            reasons,
        };
    }

    // ============================================================
    // DELIBERACIÓN Y APLICACIÓN
    // ============================================================
    async _deliberateAndApply(candidate) {
        // [VOLICIÓN ESPONTÁNEA] Si es una acción, ejecutarla
        if (candidate.type === 'action') {
            return this._executeSpontaneousAction(candidate);
        }
        
        const { emotion, current, target, direction, coherence } = candidate;

        const homeostatic = this._homeostaticCache;
        const isSensationDriven = homeostatic?.sensation?.quality &&
            (['acelerado', 'tension_leve', 'tension_aguda', 'apagado'].includes(homeostatic.sensation.quality));

        if (isSensationDriven) {
            this.metrics.homeostaticSensationDrivenDecisions++;
        }

        const explanation = this._askCWMWhy(emotion);
        const simulation = this._simulateChange(emotion, target);

        const proposal = {
            id: `vol_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            type: 'volition',
            emotion,
            from: +current.toFixed(2),
            to: +target.toFixed(2),
            direction,
            rationale: coherence.reasons.join('; ') || 'ajuste de coherencia',
            coherenceScore: coherence.score,
            causalBasis: explanation,
            simulation,
            homeostaticContext: homeostatic ? {
                stress: homeostatic.stress,
                sensationQuality: homeostatic.sensation?.quality || null,
                sensationUrgency: homeostatic.sensation?.urgency || null,
                recoveryMode: homeostatic.isInRecoveryMode,
            } : null,
            proposedAt: Date.now(),
        };

        const verification = await this._verifyWithVC(proposal);

        this.recentDeliberations.push({
            proposal,
            verification: verification ? {
                verdict: verification.verdict,
                confidence: verification.confidence,
                problemCount: verification.problemCount,
            } : null,
            at: Date.now(),
        });
        if (this.recentDeliberations.length > MAX_RECENT_DELIBERATIONS) {
            this.recentDeliberations.shift();
        }

        if (verification?.verdict === 'invalid') {
            this.metrics.volitionsRejectedByVC++;
            this._lastProposalByEmotion.set(emotion, Date.now());
            systemCore.dispatchEvent('volition_rejected', {
                proposal,
                reason: 'vc_invalid',
                verificationProblems: (verification.problems || []).slice(0, 3),
            });
            return;
        }

        this._applyVolition(proposal);
        this._lastProposalByEmotion.set(emotion, Date.now());
    }

    async _executeSpontaneousAction(candidate) {
        const { action, rationale } = candidate;
        
        this.metrics.spontaneousActions = (this.metrics.spontaneousActions || 0) + 1;
        
        systemCore.dispatchEvent('spontaneous_action', {
            action,
            rationale,
            at: Date.now(),
        });
        
        systemCore.logSystem(
            `🎬 VolitionEngine: ejecutando acción espontánea → ${action} (${rationale})`,
            'system'
        );
        
        try {
            switch (action) {
                case 'explore': {
                    const initiative = systemCore.modules.get('initiative');
                    if (initiative?.forceMessage) {
                        initiative.forceMessage({
                            type: 'outreach',
                            reason: 'spontaneous_explore',
                            customReason: 'exploración espontánea',
                        });
                    }
                    break;
                }
                case 'speak': {
                    const initiative = systemCore.modules.get('initiative');
                    if (initiative?.forceMessage) {
                        initiative.forceMessage({
                            type: 'outreach',
                            reason: 'spontaneous_speak',
                            customReason: 'impulso expresivo',
                        });
                    }
                    break;
                }
                case 'think': {
                    const thought = systemCore.modules.get('thoughtPipeline');
                    if (thought?.trigger) {
                        thought.trigger({ reason: 'spontaneous_think' });
                    }
                    break;
                }
                case 'play': {
                    const yoMotor = systemCore.modules.get('yoMotor');
                    if (yoMotor?._spontaneousPlay) {
                        yoMotor._spontaneousPlay({});
                    }
                    break;
                }
                default:
                    systemCore.logSystem(
                        `⚠️ VolitionEngine: acción desconocida: ${action}`,
                        'warning'
                    );
            }
        } catch (err) {
            systemCore.logSystem(
                `❌ VolitionEngine: error ejecutando ${action}: ${err.message}`,
                'error'
            );
        }
    }

    _askCWMWhy(emotion) {
        try {
            const cwm = systemCore.modules.get('CWM');
            if (!cwm?.explain) return null;

            this.metrics.cwmExplainCalls++;
            const explanation = cwm.explain(emotion);
            if (!explanation || !explanation.ok) return null;

            return {
                causes: (explanation.causes || []).slice(0, 3).map(c => ({
                    variable: c.variable,
                    strength: c.strength,
                    reliability: c.reliability,
                })),
                totalCauses: explanation.totalCauses,
            };
        } catch (_) {
            return null;
        }
    }

    _simulateChange(emotion, target) {
        try {
            const cwm = systemCore.modules.get('CWM');
            if (!cwm?.counterfactual) return null;

            this.metrics.cwmCounterfactuals++;
            const result = cwm.counterfactual({
                whatIf: {
                    variable: emotion,
                    value: target / 100,
                },
            });
            if (!result || !result.ok) return null;

            return {
                differences: (result.differences || []).slice(0, 5),
                totalDiffs: result.totalDiffs,
            };
        } catch (_) {
            return null;
        }
    }

    async _verifyWithVC(proposal) {
        try {
            const vc = systemCore.modules.get('VC');
            if (!vc?.verify) return null;

            this.metrics.vcVerifications++;
            return await vc.verify(proposal, { situation: 'volition' });
        } catch (_) {
            return null;
        }
    }

    _applyVolition(proposal) {
        const emoModule = systemCore.modules.get('emotional');
        if (!emoModule?.setDesiredState) return false;

        const ok = emoModule.setDesiredState(proposal.emotion, proposal.to);
        if (!ok) return false;

        this.metrics.volitionsApplied++;

        const entry = {
            ...proposal,
            appliedAt: Date.now(),
            outcome: null,
        };
        this.volitionLog.push(entry);
        if (this.volitionLog.length > MAX_VOLITION_LOG) {
            this.volitionLog.shift();
        }

        this.pendingVolitions.push({
            volitionId: proposal.id,
            emotion: proposal.emotion,
            from: proposal.from,
            to: proposal.to,
            direction: proposal.direction,
            baselineAt: proposal.from,
            appliedAt: Date.now(),
            evalAt: Date.now() + OUTCOME_EVAL_DELAY_MS,
            homeostaticContext: proposal.homeostaticContext || null,
        });
        if (this.pendingVolitions.length > MAX_PENDING_VOLITIONS) {
            this.pendingVolitions.shift();
        }

        systemCore.dispatchEvent('volition_applied', {
            emotion: proposal.emotion,
            from: proposal.from,
            to: proposal.to,
            direction: proposal.direction,
            rationale: proposal.rationale,
            sensationDriven: !!(proposal.homeostaticContext?.sensationQuality),
        });

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent(
                `quise mover mi ${proposal.emotion}: ${proposal.from.toFixed(0)}→${proposal.to.toFixed(0)} (${proposal.rationale})`
            );
            ia.selfModel.addBelief(
                `puedo elegir mi estado: quise ${proposal.direction === 'reduce' ? 'menos' : 'más'} ${proposal.emotion}`,
                0.7
            );
        }

        const cont = systemCore.modules.get('continuity');
        if (cont?.markSignificant) {
            cont.markSignificant({
                type: 'volition',
                description: `Elegí mover mi ${proposal.emotion}: ${proposal.from.toFixed(0)} → ${proposal.to.toFixed(0)}. ${proposal.rationale}`,
                importance: 0.6,
            });
        }

        systemCore.logSystem(
            `🎯 Volición: ${proposal.emotion} ${proposal.from.toFixed(0)}→${proposal.to.toFixed(0)} ` +
            `(${proposal.direction}, coherencia ${proposal.coherenceScore.toFixed(2)}` +
            (proposal.homeostaticContext?.sensationQuality
                ? `, sensación ${proposal.homeostaticContext.sensationQuality}`
                : '') +
            `)`
        );

        return true;
    }

    // ============================================================
    // EVALUACIÓN DE OUTCOME
    // ============================================================
    _evaluatePendingOutcomes() {
        const now = Date.now();
        const stillPending = [];

        for (const pending of this.pendingVolitions) {
            if (now < pending.evalAt) {
                stillPending.push(pending);
            } else {
                this._evaluateOutcome(pending);
            }
        }

        this.pendingVolitions = stillPending;
    }

    _evaluateOutcome(pending) {
        try {
            const emoModule = systemCore.modules.get('emotional');
            const emo = emoModule?.getState?.() || {};

            const current = emo[pending.emotion] ?? 0;
            const distanceFrom = Math.abs(pending.from - pending.to);
            const distanceNow = Math.abs(current - pending.to);
            const movedToward = distanceFrom < 0.01
                ? Math.abs(current - pending.to) < 5
                : distanceNow < distanceFrom * OUTCOME_MOVED_THRESHOLD;

            const wellbeing = emo.bienestar ?? 50;
            const stability = emo.estabilidad ?? 50;
            const generalImprovement = wellbeing >= OUTCOME_MIN_WELLBEING &&
                                       stability >= OUTCOME_MIN_STABILITY;

            const success = movedToward && generalImprovement;

            const entry = this.volitionLog.find(v => v.id === pending.volitionId);
            if (entry) {
                entry.outcome = {
                    emotionFinalValue: +current.toFixed(2),
                    movedTowardTarget: movedToward,
                    wellbeing,
                    stability,
                    success,
                    evaluatedAt: Date.now(),
                };
            }

            this.metrics.outcomeEvaluations++;
            if (success) this.metrics.successfulOutcomes++;
            else this.metrics.failedOutcomes++;

            systemCore.dispatchEvent('volition_outcome_evaluated', {
                volitionId: pending.volitionId,
                emotion: pending.emotion,
                success,
                movedToward,
                finalValue: +current.toFixed(2),
                from: pending.from,
                to: pending.to,
            });

            // Si la volición FALLÓ → revertir
            if (!success && emoModule?.setDesiredState) {
                emoModule.setDesiredState(pending.emotion, pending.baselineAt);
                this.metrics.outcomesReverted++;

                systemCore.logSystem(
                    `↩️ Volición revertida: ${pending.emotion} volvió a ${pending.baselineAt.toFixed(0)} ` +
                    `(el intento a ${pending.to.toFixed(0)} no funcionó)`,
                    'system'
                );
            }
        } catch (err) {
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
        }
    }

    // ============================================================
    // PERSISTENCIA
    // ============================================================
    async _maybePersist() {
        const now = Date.now();
        if (now - this._lastPersistAt < this._persistIntervalMs) return;
        this._lastPersistAt = now;

        try {
            const db = systemCore.database;
            if (!db?.isInitialized || typeof db.saveSnapshot !== 'function') return;

            const payload = {
                volitionLog: this.volitionLog.slice(-50),
                recentDeliberations: this.recentDeliberations.slice(-20),
                metrics: { ...this.metrics },
                savedAt: now,
            };

            await db.saveSnapshot('volition_state', JSON.stringify(payload), {
                timestamp: now,
                simTime: systemCore.systemTime,
                metadata: {
                    volitionsApplied: this.metrics.volitionsApplied,
                    successfulOutcomes: this.metrics.successfulOutcomes,
                },
            });
        } catch (_) {}
    }

    // ============================================================
    // API DE LECTURA
    // ============================================================
    getNarrative() {
        if (this.volitionLog.length === 0) {
            const hc = this._homeostaticCache;
            if (hc?.isInRecoveryMode) {
                return 'Estoy descansando. No es momento de elegir moverme.';
            }
            return 'Todavía no he elegido moverme hacia ningún estado.';
        }

        const last = this.volitionLog[this.volitionLog.length - 1];
        const parts = [];

        parts.push(
            `He movido mi ${last.emotion} de ${last.from.toFixed(0)} a ${last.to.toFixed(0)}.`
        );

        if (last.outcome) {
            parts.push(last.outcome.success ? 'Funcionó.' : 'No funcionó del todo.');
        }

        if (this.metrics.outcomeEvaluations >= 3) {
            const rate = this.metrics.successfulOutcomes / this.metrics.outcomeEvaluations;
            parts.push(`Tasa de éxito: ${(rate * 100).toFixed(0)}%.`);
        }

        // [V1.1] Mencionar contexto homeostático si está activo
        const hc = this._homeostaticCache;
        if (hc?.isInRecoveryMode) {
            parts.push('Ahora mismo estoy en reposo.');
        } else if (hc?.sensation?.quality && hc.sensation.urgency !== 'ninguna' && hc.sensation.urgency !== 'baja') {
            parts.push(`Siento ${hc.sensation.quality}.`);
        }

        return parts.join(' ');
    }

    getState() {
        const emoModule = systemCore.modules.get('emotional');
        const desiredSnapshot = {};

        if (emoModule && typeof emoModule.getDesiredState === 'function') {
            for (const e of VOLITION_EMOTIONS) {
                desiredSnapshot[e] = +emoModule.getDesiredState(e).toFixed(1);
            }
        }

        const hc = this._homeostaticCache;

        return {
            initialized: this._initialized,
            volitionIntervalMs: this._volitionIntervalMs,
            desiredState: desiredSnapshot,
            volitionCount: this.volitionLog.length,
            pendingCount: this.pendingVolitions.length,
            recentApplied: this.volitionLog.slice(-5).map(v => ({
                emotion: v.emotion,
                from: v.from,
                to: v.to,
                direction: v.direction,
                rationale: v.rationale,
                outcome: v.outcome?.success ?? null,
                sensationDriven: !!(v.homeostaticContext?.sensationQuality),
            })),
            metrics: { ...this.metrics },
            narrative: this.getNarrative(),
            // [V1.1] Contexto homeostático
            homeostaticContext: hc ? {
                available: true,
                stress: hc.stress,
                isInRecoveryMode: hc.isInRecoveryMode,
                recoveryRemainingMs: hc.recoveryRemainingMs,
                sensation: hc.sensation,
                dynamicTarget: hc.dynamicTarget,
            } : {
                available: false,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            volitionLog: this.volitionLog.slice(-50),
            recentDeliberations: this.recentDeliberations.slice(-20),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.volitionLog)) {
                this.volitionLog = data.volitionLog.slice(-MAX_VOLITION_LOG);
            }
            if (Array.isArray(data.recentDeliberations)) {
                this.recentDeliberations = data.recentDeliberations.slice(-MAX_RECENT_DELIBERATIONS);
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.volitionLog = [];
        this.pendingVolitions = [];
        this.recentDeliberations = [];
        this._lastVolitionAt = 0;
        this._lastPersistAt = 0;
        this._lastProposalByEmotion.clear();
        // [V1.1] Reset cache homeostático
        this._homeostaticCache = null;
        this._homeostaticCacheAt = 0;
        this.metrics = {
            volitionsAttempted: 0,
            volitionsApplied: 0,
            volitionsRejectedByVC: 0,
            volitionsRejectedByCoherence: 0,
            volitionsSkippedEmergency: 0,
            volitionsSkippedBudget: 0,
            volitionsSkippedCalmIncompatible: 0,
            outcomeEvaluations: 0,
            successfulOutcomes: 0,
            failedOutcomes: 0,
            outcomesReverted: 0,
            cwmExplainCalls: 0,
            cwmCounterfactuals: 0,
            vcVerifications: 0,
            // [V1.1]
            volitionsSkippedRecovery: 0,
            volitionsBoostedBySensation: 0,
            homeostaticCoherenceReads: 0,
            homeostaticSensationDrivenDecisions: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {
        this.pendingVolitions = [];
    }
}

// ============================================================
// SINGLETON + REGISTRO
// ============================================================
// ⚠️ FIX CRÍTICO (TDZ / ES Module circular dependency):
//
// NO llamar a systemCore.registerModule() de forma síncrona en el
// nivel superior del módulo. Con dependencias circulares ESM,
// `systemCore` puede estar en Temporal Dead Zone cuando este módulo
// se evalúa y lanza:
//
//   ReferenceError: Cannot access 'systemCore' before initialization
//
// Solución: diferir el registro con queueMicrotask(). La microtask
// se ejecuta DESPUÉS de que toda la pila síncrona de evaluación de
// módulos termine — momento en el cual `systemCore` ya está
// inicializado. Además, esto ocurre antes de que startBrain() pueda
// necesitar el módulo, porque startBrain() hace `await` al inicio.
// ============================================================
const volitionEngineInstance = new VolitionEngine();

queueMicrotask(() => {
    try {
        systemCore.registerModule('volitionEngine', volitionEngineInstance);
    } catch (err) {
        console.error(
            '⚠️ No se pudo registrar volitionEngine:',
            err?.message || err
        );
    }
});

export { volitionEngineInstance as volitionEngine };
export default volitionEngineInstance;
