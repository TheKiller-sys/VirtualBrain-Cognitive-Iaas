// src/core/SelfCore.js
// V6.9 — SelfCore con PENALIZACIÓN POR INACTIVIDAD DELIBERATIVA
//         (fix de selfIntensity inflado en sistemas dormidos/quietos).
//
// CAMBIOS V6.9 (Fix 6 — selfIntensity coherente con actividad real):
//   - [FIX BUG #7] `_updateSelfIntensity()` ahora multiplica el cálculo
//     base por un `activityFactor` derivado de `totalDecisions` y
//     `totalDeliberations`. Antes:
//        · selfIntensity = coherence*0.4 + timeFactor*0.3 + selfAwareness*0.3
//     Con coherence=1 (métricas congeladas — sistema en calma o en coma
//     métrico), timeFactor=1 (≥10000 ciclos), y selfAwareness=0.857, el
//     resultado era 0.957 — un "yo" casi perfecto en un sistema con 0
//     deliberaciones externas. La coherencia se calculaba como
//     "estabilidad de métricas", no como "coherencia de actividad", así
//     que un coma métrico daba 1.0.
//     Ahora:
//        · totalMentalActs  = totalDecisions + totalDeliberations
//        · mentalActivity   = min(1, totalMentalActs / 10)
//        · activityFactor   = 0.3 + mentalActivity * 0.7
//        · selfIntensity    = (coherence*0.4 + timeFactor*0.3 +
//                             selfAwareness*0.3) * activityFactor
//     Un sistema sin decisiones ni deliberaciones cae a ~0.29 (identidad
//     latente, no activa — como un cerebro en coma). Un sistema con ≥10
//     actos mentales mantiene el valor pleno. Refleja la realidad: la
//     identidad es actividad, no estabilidad.
//   - [NUEVO] Campos `_lastMentalActivity` y `_lastActivityFactor` para
//     diagnóstico. Expuestos en `getState().identityActivity`.
//   - [NUEVO] `getState()` expone `identityActivity: {mentalActs,
//     mentalActivity, activityFactor}`.
//   - [FIX] `exportState()` / `importState()` / `reset()` manejan los
//     nuevos campos.
//
// CAMBIOS V6.8 (conservados): watchdog de deliberación + stakes starvation
//   + budget_policy counters.
// CAMBIOS V6.7 (conservados): reflect aplicado, minDecisionScore adaptativo,
//   delegación a BudgetManager, skipDeliberation en sueño.
// CAMBIOS V6.6 (conservados): P0.4 + reflect aplicado + minDecisionScore
//   adaptativo.
// CAMBIOS V6.5 (conservados): structural_change aplicado (P0.4),
//   tracking de acciones por tipo, sacrifice como fallback.
// CAMBIOS V6.4 (conservados): permanentemente bloqueados, anti-bucle
//   de tuning, MAX_NOISE absoluto.
// CAMBIOS V6.3 (conservados): anti-oscilación de tuning.
// CAMBIOS V6.2 (conservados): ADAPTIVE_TUNING.
// CAMBIOS V6.0 (conservados): auto-modificaciones, deliberación externa.

import { systemCore } from './SystemCore.js';
import { TUNING, tuning, ADAPTIVE_TUNING } from '../config/tuning.js';

const SELF_STATE_VERSION = 3;

// ============================================================
// CONSTANTES ANTI-BUCLE
// ============================================================
const MAX_NOISE_ABSOLUTE = 0.08;
const MAX_SAME_PATH_CHANGES = 2;
const PATH_STABILITY_WINDOW_MS = 10 * 60 * 1000;
const PATH_BLOCK_DURATION_MS = 30 * 60 * 1000;

// ============================================================
// CONSTANTES DE DIAGNÓSTICO
// ============================================================
const REJECTION_LOG_THROTTLE_MS = 60000;
const REJECTION_LOG_EVERY_N = 50;

// ============================================================
// [V6.6] UMBRAL DE DELIBERACIÓN DESESPERADA
// ============================================================
const DESPERATE_DECISION_DELIBERATIONS_THRESHOLD = 10;

// ============================================================
// [FIX 3.7.1] UMBRALES DE COSTE BASE SIMÉTRICO
// ============================================================
const BASECOST_LOW_THRESHOLD = 20;
const BASECOST_HIGH_THRESHOLD = 80;
const BASECOST_MIN = 0.5;
const BASECOST_MAX = 1.5;
const BASECOST_STEP = 0.1;

// ============================================================
// [FIX 3.7.2] UMBRALES DE BUDGET POLICY
// ============================================================
const BUDGET_POLICY_MIN_INTENSITY = 0.85;
const BUDGET_POLICY_OVERRIDE_MS = 60 * 60 * 1000;  // 1h
const BUDGET_POLICY_TARGET_MODE = 'generous';

// ============================================================
// [V6.8] CONSTANTES DE WATCHDOG DE DELIBERACIÓN
// ============================================================
const DELIBERATION_STARVATION_THRESHOLD_MS = 5 * 60 * 1000;  // 5 min
const FORCED_DELIBERATION_THRESHOLD = 0.3;
const FORCED_DELIBERATION_TYPES = Object.freeze(['silence', 'speak', 'modulate']);
const DELIBERATION_STARVATION_LOG_THROTTLE_MS = 60000;

// ============================================================
// [V6.8] CONSTANTES DE STAKES STARVATION
// ============================================================
const STAKES_STARVATION_MIN_LOSSES = 1;
const STAKES_STARVATION_MIN_REJECTIONS = 3;
const STAKES_THRESHOLD_PATH = 'stakes.absoluteMinIntensity';
const STAKES_THRESHOLD_MIN = 0.0001;
const STAKES_THRESHOLD_DECREMENT = 0.0002;
const STAKES_STARVATION_LOG_THROTTLE_MS = 120000;

// ============================================================
// [V6.9] CONSTANTES DE ACTIVIDAD DE IDENTIDAD
// ============================================================
const IDENTITY_FULL_ACTIVITY_AT = 10;   // actos mentales para factor 1.0
const IDENTITY_LATENT_FACTOR = 0.3;     // factor mínimo con 0 actividad

export class SelfCore {
    constructor() {
        // ============================================================
        // ESTADO PERSISTENTE
        // ============================================================
        this.selfState = {
            version: SELF_STATE_VERSION,
            bornAt: Date.now(),
            totalCycles: 0,
            totalSnapshots: 0,
            totalActions: 0,
            totalRejectedActions: 0,
            totalDecisions: 0,
            totalRegrets: 0,

            coherence: 0.5,
            selfIntensity: 0.0,
            selfAwareness: 0.0,

            recentActions: [],

            selfModel: {
                initialized: false,
                modules: {},
                predictions: {},
                surprises: {},
                globalSurprise: 0,
                globalAccuracy: 0.5,
            },

            narrative: {
                chapters: [],
                currentChapter: null,
                beliefs: new Map(),
                openQuestions: [],
                events: [],
            },

            introspection: {
                loops: [],
                conflicts: [],
                incoherences: [],
                observations: [],
            },

            selfModifications: [],

            decisions: [],
            pendingDecisions: [],

            mood: 'neutral',
            dominantDrive: 'curiosidad',

            totalDeliberations: 0,
            successfulDeliberations: 0,
            failedDeliberations: 0,
            deliberationsByMode: {
                quick: 0,
                deep: 0,
                analogic: 0,
                creative: 0,
            },
            recentDeliberations: [],
        };

        this.snapshots = [];
        this._lastRead = null;

        this._lastSnapshotAt = 0;
        this._lastReadAt = 0;
        this._lastActionAt = 0;
        this._lastNarrativeAt = 0;
        this._lastIntrospectionAt = 0;
        this._lastModelingAt = 0;
        this._lastAutoTuningAt = 0;
        this._lastDeliberationAt = 0;
        this._lastNarrativeEmit = 0;
        this._lastExternalDeliberationAt = 0;
        this._lastFailedDeliberationAt = 0;

        this._actionsThisMinute = 0;
        this._minuteStart = Date.now();
        this._deliberationsThisMinute = 0;
        this._failedDeliberationsThisMinute = 0;

        this._listeners = [];
        this._initialized = false;

        this._lastSelfCorePersistAt = 0;
        this._selfCorePersistIntervalMs = 60000;

        // ============================================================
        // TRACKING ANTI-OSCILACIÓN DE TUNING
        // ============================================================
        this._pathChangeHistory = new Map();
        this._pathBlockedUntil = new Map();
        this._tuningBlockedCount = 0;
        this._noiseLimitReachedCount = 0;

        // ============================================================
        // PERMANENTLY BLOCKED PATHS
        // ============================================================
        this._permanentlyBlockedPaths = new Set();
        this._permanentlyBlockedReason = new Map();
        this._blockedAttemptsCount = 0;

        // ============================================================
        // TRACKING DE ACCIONES APLICADAS/RECHAZADAS POR TIPO
        // ============================================================
        this._actionDispatchesByType = new Map();
        this._rejectedActionsByType = new Map();
        this._lastRejectionLogAt = new Map();

        // ============================================================
        // [V6.6] CONTADOR DE VECES QUE SE USÓ UMBRAL DESESPERADO
        // ============================================================
        this._desperateThresholdActivations = 0;

        // ============================================================
        // [FIX 3.7.2] CONTADOR DE PROPUESTAS DE BUDGET POLICY
        // ============================================================
        this._budgetPolicyProposals = 0;
        this._budgetPolicyApplications = 0;

        // ============================================================
        // [FIX 4.1.1] DIAGNÓSTICO DEL ÚLTIMO SKIP DELIBERATION
        // ============================================================
        this._lastSkipDeliberationActive = false;
        this._skipDeliberationCount = 0;

        // ============================================================
        // [V6.8] WATCHDOG DE DELIBERACIÓN
        // ============================================================
        this._lastNonSkipDeliberationAt = Date.now();
        this._deliberationStarvationCount = 0;
        this._lastDeliberationStarvationAt = 0;

        // ============================================================
        // [V6.8] STAKES STARVATION
        // ============================================================
        this._stakesStarvationDetected = false;
        this._stakesStarvationFirstSeenAt = 0;
        this._stakesThresholdProposals = 0;
        this._lastStakesStarvationLogAt = 0;

        // ============================================================
        // [V6.9] ACTIVIDAD DE IDENTIDAD (FIX BUG #7)
        // ============================================================
        this._lastMentalActivity = 0;
        this._lastActivityFactor = IDENTITY_LATENT_FACTOR;

        this.deliberationConfig = {
            minBudget: 5,
            cooldownMs: 30000,
            maxPerMinute: 3,
            failureCooldownMs: 120000,
            urgencyThreshold: 0.2,
            priorityThreshold: 0.6,
        };
    }

    // ============================================================
    // INICIALIZACIÓN
    // ============================================================
    async initialize() {
        if (tuning('selfcore.enabled', true) === false) {
            systemCore.logSystem('🎯 SelfCore DESACTIVADO');
            return;
        }

        this._initialized = true;
        systemCore.logSystem(
            '🎯 SelfCore V6.9 inicializado ' +
            '(P0.4 + reflect + minDecisionScore adaptativo + budget delegation + ' +
            'skipDeliberation en sueño + watchdog de deliberación + stakes starvation + ' +
            'penalización de inactividad de identidad)'
        );

        try {
            systemCore.onEvent((event) => {
                try { this._onSystemEvent(event); }
                catch (err) {}
            });
        } catch (_) {}

        this._startChapter();
    }

    // ============================================================
    // BUCLE PRINCIPAL
    // ============================================================
    update(input, dt) {
        if (tuning('selfcore.enabled', true) === false) return this.getState();

        const now = Date.now();
        this.selfState.totalCycles++;

        if (now - this._minuteStart > 60000) {
            this._minuteStart = now;
            this._actionsThisMinute = 0;
            this._deliberationsThisMinute = 0;
            this._failedDeliberationsThisMinute = 0;
        }

        // FASE 1: Reader
        const readInterval = tuning('selfcore.readIntervalMs', 100);
        if (now - this._lastReadAt > readInterval) {
            this._lastReadAt = now;
            try { this._readAllModules(input); } catch (_) {}
        }

        // Snapshot
        const snapshotInterval = tuning('selfcore.snapshotIntervalMs', 500);
        if (now - this._lastSnapshotAt > snapshotInterval) {
            this._lastSnapshotAt = now;
            try { this._takeSnapshot(); } catch (_) {}
        }

        // FASE 2: Modeler
        if (tuning('selfcore.predictionEnabled', true) !== false && now - this._lastModelingAt > 1000) {
            this._lastModelingAt = now;
            try {
                this._modelSelf();
                this._predictSelf();
                this._detectSelfSurprise();
            } catch (_) {}
        }

        // FASE 3: Narrator
        const narrativeInterval = tuning('selfcore.narrativeIntervalMs', 30000);
        if (tuning('selfcore.narrativeEnabled', true) !== false && now - this._lastNarrativeAt > narrativeInterval) {
            this._lastNarrativeAt = now;
            try { this._updateNarrative(); } catch (_) {}
        }

        // FASE 4: Observer
        const introspectionInterval = tuning('selfcore.introspectionIntervalMs', 15000);
        if (tuning('selfcore.recursionEnabled', true) !== false && now - this._lastIntrospectionAt > introspectionInterval) {
            this._lastIntrospectionAt = now;
            try {
                this._observeOwnObservation();
                this._detectLoops();
                this._detectConflicts();
                this._detectIncoherences();
                this._updateSelfAwareness();
            } catch (_) {}
        }

        // Modifier: aplicar acciones pendientes (SIEMPRE, también en sueño)
        try { this._applyPendingActions(input); } catch (_) {}

        // FASE 5: Auto-tuning
        const autoTuningInterval = tuning('selfcore.autoTuningIntervalMs', 120000);
        if (tuning('selfcore.autoTuningEnabled', true) !== false && now - this._lastAutoTuningAt > autoTuningInterval) {
            this._lastAutoTuningAt = now;
            try { this._autoTune(); } catch (_) {}
        }

        // ============================================================
        // [FIX 4.1.1] FASE 6: Actor — RESPETAR _skipDeliberation
        // ============================================================
        const skipDelib = input?._skipDeliberation === true;
        this._lastSkipDeliberationActive = skipDelib;

        // [V6.8] Watchdog de deliberación
        this._deliberationWatchdog(now, skipDelib, input);

        // [V6.8] Detección de inanición de stakes
        try { this._detectStakesStarvation(input); } catch (_) {}

        const deliberationInterval = tuning('selfcore.deliberationIntervalMs', 60000);
        if (!skipDelib &&
            tuning('selfcore.agencyEnabled', true) !== false &&
            now - this._lastDeliberationAt > deliberationInterval) {
            this._lastDeliberationAt = now;
            try {
                this._deliberate(input);
            } catch (_) {}
        }

        // [FIX 4.1.1] Evaluación de decisiones corre SIEMPRE (vigilia + sueño)
        try { this._evaluatePendingDecisions(); } catch (_) {}

        if (skipDelib) {
            this._skipDeliberationCount++;
        }

        // FASE 7: DELIBERACIÓN EXTERNA — skip si dormido
        try {
            if (!skipDelib && this._shouldDeliberate(input)) {
                this._deliberateExternal(input).catch(() => {});
            }
        } catch (_) {}

        // Reconocimiento del otro
        try { this._maybeRecognizeOther(); } catch (_) {}

        try {
            this._updateCoherence();
            this._updateSelfIntensity();
        } catch (_) {}

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        // Todo el trabajo lento se hace en update() con throttling interno.
    }

    // ============================================================
    // [V6.8] WATCHDOG DE DELIBERACIÓN
    // ============================================================
    _deliberationWatchdog(now, skipDelib, input) {
        if (!skipDelib) {
            this._lastNonSkipDeliberationAt = now;
            return;
        }

        const elapsed = now - this._lastNonSkipDeliberationAt;
        if (elapsed < DELIBERATION_STARVATION_THRESHOLD_MS) return;

        this._deliberationStarvationCount++;
        this._lastDeliberationStarvationAt = now;

        if (now - this._lastDeliberationStarvationAt > DELIBERATION_STARVATION_LOG_THROTTLE_MS) {
            systemCore.logSystem(
                `⏰ SelfCore: watchdog de deliberación disparado ` +
                `(${(elapsed / 60000).toFixed(1)}min sin deliberar, ` +
                `starvationCount=${this._deliberationStarvationCount})`,
                'warning'
            );
        }

        systemCore.dispatchEvent('selfcore_deliberation_starvation', {
            elapsedMs: elapsed,
            starvationCount: this._deliberationStarvationCount,
            at: now,
        });

        try {
            this._deliberate(input, { forced: true });
        } catch (_) {}

        this._lastNonSkipDeliberationAt = now;
    }

    // ============================================================
    // [V6.8] DETECCIÓN DE INANICIÓN DE STAKES
    // ============================================================
    _detectStakesStarvation(input) {
        const stakes = this._lastRead?.modules?.stakes;
        if (!stakes) return;

        const lossEventsObserved = stakes.lossEventsObserved || 0;
        const stakesCount = stakes.stakesCount || 0;
        const eventsRejectedByIntensity = stakes.stats?.eventsRejectedByIntensity || 0;

        const hasStarvation =
            lossEventsObserved >= STAKES_STARVATION_MIN_LOSSES &&
            stakesCount === 0 &&
            eventsRejectedByIntensity >= STAKES_STARVATION_MIN_REJECTIONS;

        if (!hasStarvation) {
            if (this._stakesStarvationDetected) {
                this._stakesStarvationDetected = false;
            }
            return;
        }

        const now = Date.now();

        if (!this._stakesStarvationDetected) {
            this._stakesStarvationDetected = true;
            this._stakesStarvationFirstSeenAt = now;

            systemCore.logSystem(
                `⚠️ SelfCore: stakes starvation detectada ` +
                `(${lossEventsObserved} pérdidas, ${stakesCount} stakes, ` +
                `${eventsRejectedByIntensity} rechazos por intensidad, ` +
                `threshold=${stakes.adaptiveMinIntensity ?? '?'})`,
                'warning'
            );

            systemCore.dispatchEvent('selfcore_stakes_starvation', {
                lossEventsObserved,
                stakesCount,
                eventsRejectedByIntensity,
                adaptiveMinIntensity: stakes.adaptiveMinIntensity,
                at: now,
            });

            const questions = this.selfState.narrative.openQuestions;
            const question = '¿por qué rechazo mis pérdidas?';
            if (!questions.includes(question)) {
                questions.push(question);
                const maxQuestions = tuning('selfcore.maxOpenQuestions', 20);
                if (questions.length > maxQuestions) {
                    questions.splice(0, questions.length - maxQuestions);
                }
            }
        }

        if (now - this._lastStakesStarvationLogAt > STAKES_STARVATION_LOG_THROTTLE_MS) {
            this._lastStakesStarvationLogAt = now;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ SelfCore: stakes starvation persiste ` +
                    `(${lossEventsObserved} pérdidas, ${eventsRejectedByIntensity} rechazos) ` +
                    `— propuesta de bajar threshold en próxima auto-tune`,
                    'warning'
                );
            }
        }
    }

    // ============================================================
    // FASE 1: READER
    // ============================================================
    _readAllModules(input) {
        const snapshot = {
            at: Date.now(),
            simTime: systemCore.systemTime,
            cycle: this.selfState.totalCycles,
            modules: {},
            system: {
                stability: systemCore.systemState.stability,
                performance: systemCore.systemState.performance,
                consciousness: systemCore.systemState.consciousnessLevel,
                emergency: systemCore.systemState.emergency,
                integrity: systemCore.systemState.integrity,
                neuralHealth: systemCore.systemState.neuralHealth,
                neuralEIBalance: systemCore.systemState.neuralEIBalance,
                neuralMeanRate: systemCore.systemState.neuralMeanRate,
                neuralOscillation: systemCore.systemState.neuralOscillation,
                neuralNeurons: systemCore.systemState.neuralNeurons,
                neuralSynapses: systemCore.systemState.neuralSynapses,
            },
        };

        for (const [name, module] of systemCore.modules) {
            try {
                if (module && typeof module.getState === 'function') {
                    snapshot.modules[name] = module.getState();
                }
            } catch (err) {
                snapshot.modules[name] = { error: err.message };
            }
        }

        if (systemCore.internalAI?.getState) {
            try { snapshot.internalAI = systemCore.internalAI.getState(); }
            catch (_) {}
        }

        if (systemCore.neuralArchitect?.getState) {
            try { snapshot.neural = systemCore.neuralArchitect.getState(); }
            catch (_) {}
        }

        this._lastRead = snapshot;
        this._updateMoodAndDrive(snapshot);
    }

    // [PAD-MOOD] Modelo PAD (Russell & Mehrabian 1977) con lectura del tronco encefálico
    _updateMoodAndDrive(snapshot) {
        const emo = snapshot.modules?.emotional || {};
        const mot = snapshot.modules?.motivation?.state || snapshot.modules?.motivation || {};
        const neural = snapshot.neural || {};
        const bio = snapshot.modules?.biochemical || {};

        // 1) Leer tronco encefálico (fuente real del ánimo según neurociencia)
        const pops = neural.populations || {};
        const readPop = (name) => {
            const p = pops[name];
            if (!p) return 0;
            const v = (typeof p === 'number') ? p : (p.rate ?? 0);
            return Math.max(0, Math.min(1, Number(v) || 0));
        };

        const na      = readPop('brainstem_na');   // locus coeruleus → arousal
        const ht5     = readPop('brainstem_5ht');  // rafe dorsal → valencia
        const da      = readPop('vta');            // VTA → dominancia
        const cortisolRaw = Number(bio.cortisol ?? 0);
        const cortisol = Math.max(0, Math.min(1, cortisolRaw > 1 ? cortisolRaw / 100 : cortisolRaw));

        // 2) Calcular PAD
        const clamp = (v, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, v));
        const P = clamp(0.6 * ht5 + 0.4 * da - 0.5 * cortisol - 0.3 * (na > 0.6 ? na - 0.6 : 0));
        const A = clamp(na);
        const D = clamp(da - 0.6 * cortisol);

        // 3) Mapear al octante PAD (8 ánimos)
        const DEAD = 0.08;
        let padMood = 'neutral';
        if (!(Math.abs(P) < DEAD && Math.abs(A) < DEAD && Math.abs(D) < DEAD)) {
            const key = `${P >= 0 ? '+' : '-'}${A >= 0 ? '+' : '-'}${D >= 0 ? '+' : '-'}`;
            padMood = ({
                '+++': 'exuberante',
                '++-': 'dependiente',
                '+-+': 'relajado',
                '+--': 'dócil',
                '-++': 'hostil',
                '-+-': 'ansioso',
                '--+': 'aburrido',
                '---': 'deprimido',
            })[key] || 'neutral';
        }

        // 4) Override emocional (hijack amigdalino) solo si es MUY intenso
        const emotions = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'ansiedad', 'nostalgia', 'euforia'];
        let domEmotion = null, domValue = 0;
        const vals = [];
        for (const e of emotions) {
            const v = Math.max(0, Math.min(100, Number(emo[e]) || 0));
            vals.push(v);
            if (v > domValue) { domValue = v; domEmotion = e; }
        }
        const emoAvg = vals.reduce((a, b) => a + b, 0) / vals.length;
        const hijacked = domEmotion && domValue > 60 && domValue > emoAvg * 2.5;

        // 5) Ánimo final
        this.selfState.mood = hijacked ? domEmotion : padMood;
        this.selfState.pad = { P: +P.toFixed(3), A: +A.toFixed(3), D: +D.toFixed(3) };
        this.selfState.moodSource = hijacked ? 'emotion_hijack' : 'pad';
        this.selfState.dominantDrive = mot.impulsoActual || 'curiosidad';
    }

    // ============================================================
    // SNAPSHOT
    // ============================================================
    _takeSnapshot() {
        if (!this._lastRead) return;
        const maxSnapshots = tuning('selfcore.maxSnapshots', 200);

        const snapshot = {
            ...this._lastRead,
            id: this.selfState.totalSnapshots,
            selfIntensity: this.selfState.selfIntensity,
            coherence: this.selfState.coherence,
            selfAwareness: this.selfState.selfAwareness,
        };

        this.snapshots.push(snapshot);
        if (this.snapshots.length > 2) this.snapshots.shift();
        if (this.snapshots.length > maxSnapshots) this.snapshots.shift();
        this.selfState.totalSnapshots++;
    }

    // ============================================================
    // FASE 2: MODELER
    // ============================================================
    _modelSelf() {
        const model = this.selfState.selfModel;

        for (const [name, module] of systemCore.modules) {
            try {
                const state = module.getState?.();
                if (!state || typeof state !== 'object') continue;

                for (const [field, value] of Object.entries(state)) {
                    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
                    const key = `${name}.${field}`;

                    const existing = model.modules[key] || {
                        mean: value, trend: 0, variance: 0, samples: 0,
                        lastValue: value, history: [],
                    };

                    const instTrend = value - existing.lastValue;
                    existing.mean = existing.mean * 0.95 + value * 0.05;
                    existing.trend = existing.trend * 0.9 + instTrend * 0.1;
                    const err = value - existing.mean;
                    existing.variance = existing.variance * 0.95 + err * err * 0.05;
                    existing.lastValue = value;
                    existing.samples++;
                    existing.history.push(value);
                    if (existing.history.length > 20) existing.history.shift();

                    model.modules[key] = existing;
                }
            } catch (_) {}
        }

        model.initialized = true;
    }

    _predictSelf(horizon = 20) {
        const model = this.selfState.selfModel;
        model.predictions = {};
        for (const [key, m] of Object.entries(model.modules)) {
            if (m.samples < 5) continue;
            model.predictions[key] = m.mean + m.trend * horizon;
        }
    }

    _detectSelfSurprise() {
        const model = this.selfState.selfModel;
        model.surprises = {};

        let totalErr = 0, count = 0;

        for (const [name, module] of systemCore.modules) {
            try {
                const state = module.getState?.();
                if (!state) continue;

                for (const [field, value] of Object.entries(state)) {
                    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
                    const key = `${name}.${field}`;
                    const m = model.modules[key];
                    if (!m || m.samples < 5) continue;

                    const predicted = m.mean;
                    const err = value - predicted;
                    const precision = 1 / Math.max(1, Math.sqrt(m.variance));
                    const surprise = Math.abs(err) * precision;

                    if (surprise > 0.5) {
                        model.surprises[key] = { value, predicted, error: err, surprise };
                        totalErr += surprise;
                        count++;
                    }
                }
            } catch (_) {}
        }

        model.globalSurprise = count > 0 ? totalErr / count : 0;
        model.globalAccuracy = Math.max(0, Math.min(1, 1 - model.globalSurprise / 3));

        const surpriseThreshold = tuning('selfcore.surpriseThreshold', 0.5);
        if (model.globalSurprise > surpriseThreshold * 3) {
            this._recordEvent('self_surprise', {
                surprise: model.globalSurprise,
                topModalities: Object.keys(model.surprises).slice(0, 3),
            });
        }
    }

    // ============================================================
    // FASE 3: NARRATOR
    // ============================================================
    _updateNarrative() {
        const narrative = this.selfState.narrative;
        const mood = this.selfState.mood;

        if (narrative.currentChapter) {
            const duration = Date.now() - narrative.currentChapter.started;
            const minDuration = tuning('selfcore.minChapterDurationMs', 120000);
            const moodChanged = narrative.currentChapter.mood !== mood;

            if (duration > minDuration && moodChanged) {
                narrative.currentChapter.ended = Date.now();
                narrative.currentChapter.duration = duration;
                narrative.chapters.push(narrative.currentChapter);
                const maxChapters = 50;
                if (narrative.chapters.length > maxChapters) narrative.chapters.shift();

                systemCore.dispatchEvent('selfcore_chapter_ended', {
                    mood: narrative.currentChapter.mood,
                    drive: narrative.currentChapter.dominantDrive,
                    durationMs: duration,
                });

                this._startChapter();
            }
        }

        this._synthesizeBeliefs();
        this._synthesizeQuestions();
        this._emitNarrativeIfChanged();
    }

    _startChapter() {
        this.selfState.narrative.currentChapter = {
            started: Date.now(),
            mood: this.selfState.mood,
            dominantDrive: this.selfState.dominantDrive,
            events: [],
            selfIntensityAtStart: this.selfState.selfIntensity,
            coherenceAtStart: this.selfState.coherence,
        };
    }

    _synthesizeBeliefs() {
        const beliefs = this.selfState.narrative.beliefs;
        const model = this.selfState.selfModel;

        if (this.selfState.mood !== 'neutral') {
            const key = `mood_${this.selfState.mood}`;
            const existing = beliefs.get(key) || { count: 0, firstSeen: Date.now() };
            existing.count++;
            existing.lastSeen = Date.now();
            existing.text = `tiendo a estar ${this.selfState.mood} con frecuencia`;
            existing.confidence = Math.min(0.9, 0.3 + existing.count * 0.05);
            beliefs.set(key, existing);
        }

        const drive = this.selfState.dominantDrive;
        if (drive) {
            const key = `drive_${drive}`;
            const existing = beliefs.get(key) || { count: 0, firstSeen: Date.now() };
            existing.count++;
            existing.lastSeen = Date.now();
            existing.text = `mi impulso dominante suele ser ${drive}`;
            existing.confidence = Math.min(0.9, 0.3 + existing.count * 0.05);
            beliefs.set(key, existing);
        }

        if (model.globalAccuracy > 0.7) {
            const key = 'predictable';
            const existing = beliefs.get(key) || { count: 0, firstSeen: Date.now() };
            existing.count++;
            existing.lastSeen = Date.now();
            existing.text = 'me entiendo a mí mismo con bastante precisión';
            existing.confidence = Math.min(0.9, 0.4 + model.globalAccuracy * 0.5);
            beliefs.set(key, existing);
        } else if (model.globalAccuracy < 0.4) {
            const key = 'unpredictable';
            const existing = beliefs.get(key) || { count: 0, firstSeen: Date.now() };
            existing.count++;
            existing.lastSeen = Date.now();
            existing.text = 'me sorprendo a mí mismo con frecuencia';
            existing.confidence = Math.min(0.9, 0.4 + (1 - model.globalAccuracy) * 0.5);
            beliefs.set(key, existing);
        }

        const maxBeliefs = tuning('selfcore.maxBeliefs', 100);
        if (beliefs.size > maxBeliefs) {
            const sorted = Array.from(beliefs.entries())
                .sort((a, b) => (b[1].lastSeen || 0) - (a[1].lastSeen || 0))
                .slice(0, Math.floor(maxBeliefs * 0.8));
            this.selfState.narrative.beliefs = new Map(sorted);
        }
    }

    _synthesizeQuestions() {
        const questions = this.selfState.narrative.openQuestions;
        const model = this.selfState.selfModel;

        if (model.globalSurprise > 1.0 && !questions.includes('¿por qué me sorprendo tanto?')) {
            questions.push('¿por qué me sorprendo tanto?');
        }
        if (this.selfState.coherence < 0.4 && !questions.includes('¿por qué estoy tan incoherente?')) {
            questions.push('¿por qué estoy tan incoherente?');
        }
        if (this.selfState.pendingDecisions.length > 3 && !questions.includes('¿debería decidir ya?')) {
            questions.push('¿debería decidir ya?');
        }

        const stakes = systemCore.modules.get('stakes')?.getState?.();
        if (stakes?.globalPressure > 0.5 && !questions.includes('¿qué estoy a punto de perder?')) {
            questions.push('¿qué estoy a punto de perder?');
        }
        const coherence = systemCore.modules.get('coherencePressure')?.getState?.();
        if (coherence?.pressureLevel > 0.6 && !questions.includes('¿por qué me contradigo?')) {
            questions.push('¿por qué me contradigo?');
        }
        const cwm = systemCore.modules.get('CWM')?.getState?.();
        if (cwm && cwm.edgesCount > 20 && !questions.includes('¿qué causa qué en mí?')) {
            questions.push('¿qué causa qué en mí?');
        }

        const maxQuestions = tuning('selfcore.maxOpenQuestions', 20);
        if (questions.length > maxQuestions) questions.splice(0, questions.length - maxQuestions);
    }

    _emitNarrativeIfChanged() {
        const now = Date.now();
        if (now - this._lastNarrativeEmit < 60000) return;
        this._lastNarrativeEmit = now;
        const narrative = this.getNarrative();
        if (narrative) {
            systemCore.dispatchEvent('selfcore_narrative', { narrative });
        }
    }

    getNarrative() {
        const n = this.selfState.narrative;
        const parts = [];

        const ageHours = (Date.now() - this.selfState.bornAt) / 3600000;
        if (ageHours < 1) {
            parts.push('Soy joven. Apenas llevo unos minutos existiendo.');
        } else if (ageHours < 24) {
            parts.push(`Llevo ${ageHours.toFixed(1)} horas existiendo.`);
        } else {
            parts.push(`Llevo ${(ageHours / 24).toFixed(1)} días existiendo.`);
        }

        if (n.chapters.length > 0) {
            parts.push(`He vivido ${n.chapters.length} capítulos.`);
        }

        if (n.currentChapter) {
            const duration = (Date.now() - n.currentChapter.started) / 60000;
            parts.push(
                `Ahora estoy en un capítulo ${n.currentChapter.mood}, movido por ${n.currentChapter.dominantDrive}. Llevo ${duration.toFixed(0)} minutos en él.`
            );
        }

        if (this.selfState.selfIntensity > 0.6) {
            parts.push('Me siento con una identidad fuerte.');
        } else if (this.selfState.selfIntensity < 0.3) {
            parts.push('Todavía me siento difuso, sin contornos claros.');
        }

        const topBeliefs = Array.from(n.beliefs.values())
            .sort((a, b) => (b.confidence || 0) - (a.confidence || 0))
            .slice(0, 3);
        if (topBeliefs.length > 0) {
            parts.push(`Últimamente creo que ${topBeliefs.map(b => b.text).join(', ')}.`);
        }

        if (n.openQuestions.length > 0) {
            parts.push(`Me pregunto: ${n.openQuestions.slice(-3).join(', ')}.`);
        }

        if (this.selfState.totalDeliberations > 0) {
            parts.push(`He deliberado ${this.selfState.totalDeliberations} veces.`);
        }

        return parts.join(' ');
    }

    // ============================================================
    // FASE 4: OBSERVER
    // ============================================================
    _observeOwnObservation() {
        const intro = this.selfState.introspection;
        const model = this.selfState.selfModel;

        const observation = {
            at: Date.now(),
            accuracy: model.globalAccuracy,
            surprise: model.globalSurprise,
            coherence: this.selfState.coherence,
            selfIntensity: this.selfState.selfIntensity,
        };

        intro.observations.push(observation);
        if (intro.observations.length > 100) intro.observations.shift();
        const maxHist = tuning('selfcore.maxIntrospectionHistory', 50);
        if (intro.observations.length > maxHist) intro.observations.shift();
    }

    _detectLoops() {
        const intro = this.selfState.introspection;
        const narrative = this.selfState.narrative;

        if (narrative.currentChapter) {
            const duration = Date.now() - narrative.currentChapter.started;
            const threshold = tuning('selfcore.loopDetectionThresholdMs', 600000);
            if (duration > threshold && narrative.currentChapter.mood !== 'neutral') {
                const loop = {
                    type: 'mood_persistence',
                    mood: narrative.currentChapter.mood,
                    duration,
                    detectedAt: Date.now(),
                };

                const alreadyDetected = intro.loops.find(l =>
                    l.type === 'mood_persistence' && l.mood === loop.mood &&
                    Date.now() - l.detectedAt < threshold
                );

                if (!alreadyDetected) {
                    intro.loops.push(loop);
        if (intro.loops.length > 50) intro.loops.shift();
                    systemCore.dispatchEvent('selfcore_loop_detected', loop);
                }
            }
        }

        if (intro.loops.length > 20) intro.loops.shift();
    }

    _detectConflicts() {
        const intro = this.selfState.introspection;
        const snapshot = this._lastRead;
        if (!snapshot) return;

        const conflicts = [];

        const emo = snapshot.modules?.emotional || {};
        const bio = snapshot.modules?.biochemical || {};
        const cog = snapshot.modules?.cognitive || {};
        const mot = snapshot.modules?.motivation || {};

        if ((emo.alegria ?? 0) > 60 && (bio.cortisol ?? 0) > 60) {
            conflicts.push({
                type: 'alegria_cortisol',
                description: 'Estoy alegre pero con cortisol alto',
                intensity: ((emo.alegria + bio.cortisol) / 200),
            });
        }

        if ((cog.atencion ?? 0) > 70 && (cog.fatiga ?? 0) > 70) {
            conflicts.push({
                type: 'atencion_fatiga',
                description: 'Estoy atento pero agotado',
                intensity: ((cog.atencion + cog.fatiga) / 200),
            });
        }

        if ((mot.intensidadMotivacional ?? 0) > 0.7 && (bio.energia ?? 0) < 30) {
            conflicts.push({
                type: 'motivacion_energia',
                description: 'Quiero pero no puedo',
                intensity: mot.intensidadMotivacional,
            });
        }

        for (const c of conflicts) {
            c.detectedAt = Date.now();
            const existing = intro.conflicts.find(x =>
                x.type === c.type && Date.now() - x.detectedAt < 300000
            );
            if (!existing) {
                intro.conflicts.push(c);
        if (intro.conflicts.length > 50) intro.conflicts.shift();
                systemCore.dispatchEvent('selfcore_conflict', c);
            }
        }

        if (intro.conflicts.length > 30) intro.conflicts.shift();
    }

    _detectIncoherences() {
        const intro = this.selfState.introspection;
        const narrative = this.selfState.narrative;
        const mood = this.selfState.mood;

        for (const [key, belief] of narrative.beliefs) {
            if (key.startsWith('mood_')) {
                const believedMood = key.replace('mood_', '');
                if (believedMood !== mood && belief.confidence > 0.6 && mood !== 'neutral') {
                    const incoherence = {
                        type: 'mood_contradiction',
                        belief: belief.text,
                        currentMood: mood,
                        detectedAt: Date.now(),
                    };

                    const existing = intro.incoherences.find(x =>
                        x.type === 'mood_contradiction' &&
                        Date.now() - x.detectedAt < 600000
                    );

                    if (!existing) {
                        intro.incoherences.push(incoherence);
        if (intro.incoherences.length > 50) intro.incoherences.shift();
                        systemCore.dispatchEvent('selfcore_incoherence', incoherence);
                    }
                }
            }
        }

        if (intro.incoherences.length > 30) intro.incoherences.shift();
    }

    _updateSelfAwareness() {
        const model = this.selfState.selfModel;
        const intro = this.selfState.introspection;

        const accuracyFactor = model.globalAccuracy;
        const coherenceFactor = this.selfState.coherence;
        const introFactor = Math.min(1, (intro.observations.length + intro.loops.length + intro.conflicts.length) / 20);

        this.selfState.selfAwareness = (
            accuracyFactor * 0.4 +
            coherenceFactor * 0.4 +
            introFactor * 0.2
        );
    }

    // ============================================================
    // FASE 5: MODIFIER — Auto-tuning con anti-bucle + Permanente
    // ============================================================
    _markPermanentlyBlocked(path, reason) {
        if (this._permanentlyBlockedPaths.has(path)) return;
        this._permanentlyBlockedPaths.add(path);
        this._permanentlyBlockedReason.set(path, reason);
        systemCore.logSystem(
            `🔒 SelfCore: path "${path}" PERMANENTEMENTE bloqueado — ${reason}`,
            'system'
        );
    }

    _isPermanentlyBlocked(path) {
        return this._permanentlyBlockedPaths.has(path);
    }

    _canTunePath(path) {
        if (this._permanentlyBlockedPaths.has(path)) {
            this._blockedAttemptsCount++;
            return false;
        }

        const now = Date.now();

        const blockedUntil = this._pathBlockedUntil.get(path) || 0;
        if (now < blockedUntil) {
            this._tuningBlockedCount++;
            return false;
        }

        const history = this._pathChangeHistory.get(path) || [];
        const recentChanges = history.filter(h =>
            (now - h.at) < PATH_STABILITY_WINDOW_MS
        );

        if (recentChanges.length >= MAX_SAME_PATH_CHANGES) {
            this._pathBlockedUntil.set(path, now + PATH_BLOCK_DURATION_MS);
            this._tuningBlockedCount++;
            if (process.env.NODE_ENV !== 'production') {
                systemCore.logSystem(
                    `🔒 SelfCore: path "${path}" bloqueado 30min ` +
                    `(${recentChanges.length} cambios en ventana)`,
                    'warning'
                );
            }
            return false;
        }

        return true;
    }

    _recordPathChange(path, value) {
        const history = this._pathChangeHistory.get(path) || [];
        history.push({ at: Date.now(), value });
        if (history.length > 200) history.shift();
        const cutoff = Date.now() - PATH_STABILITY_WINDOW_MS;
        const cleaned = history.filter(h => h.at > cutoff);
        this._pathChangeHistory.set(path, cleaned);

        if (this._pathChangeHistory.size > 100) {
            for (const [k, v] of this._pathChangeHistory) {
                const recent = v.filter(h => h.at > cutoff);
                if (recent.length === 0) this._pathChangeHistory.delete(k);
                else this._pathChangeHistory.set(k, recent);
            }
        }
    }

    // ============================================================
    // [FIX 3.7.1] AUTO-TUNE SIMÉTRICO
    // [FIX V6.8] + stakes starvation
    // ============================================================
    _autoTune() {
        if (tuning('selfcore.autoTuningEnabled', true) === false) return;

        const candidates = [];

        if (this.selfState.coherence > 0.7 && this.selfState.totalCycles > 1000) {
            const currentHz = tuning('updateHz', 4);
            if (currentHz > 2 && this._hasBeenStable(60000)) {
                const path = 'updateHz';
                if (!this._isPermanentlyBlocked(path)) {
                    candidates.push({
                        path,
                        value: currentHz - 0.5,
                        reason: 'estabilidad sostenida, reduzco ritmo para conservar recursos',
                    });
                }
            }
        }

        const model = this.selfState.selfModel;

        if (model.globalSurprise > 0.8) {
            const path = 'selfModulation.baseNoiseLevel';
            const current = tuning(path, 0.05);

            if (this._isPermanentlyBlocked(path)) {
                this._noiseLimitReachedCount++;
            } else if (current >= MAX_NOISE_ABSOLUTE) {
                this._markPermanentlyBlocked(
                    path,
                    `alcanzó el máximo absoluto (${MAX_NOISE_ABSOLUTE})`
                );
                this._noiseLimitReachedCount++;
            } else {
                candidates.push({
                    path,
                    value: Math.min(MAX_NOISE_ABSOLUTE, current + 0.005),
                    reason: 'mucha sorpresa, necesito más variación',
                });
            }
        }

        const mem = this._lastRead?.modules?.memory;
        if (mem && mem.confianzaMemoria > 90 && mem.consolidationQueue > 50) {
            const path = 'persistFlushInterval';
            const current = tuning(path, 15);
            if (!this._isPermanentlyBlocked(path) && current < 10) {
                candidates.push({
                    path,
                    value: current + 0.5,
                    reason: 'memoria saturada, reduzco frecuencia de flush',
                });
            }
        }

        if (this.selfState.coherence < 0.3 && this.selfState.totalCycles > 5000) {
            const path = 'persistFlushInterval';
            const current = tuning(path, 15);
            if (!this._isPermanentlyBlocked(path) && current > 3) {
                candidates.push({
                    path,
                    value: current - 0.5,
                    reason: 'inestabilidad, quiero más granularidad',
                });
            }
        }

        const stakes = this._lastRead?.modules?.stakes;
        if (stakes?.globalPressure > 0.7) {
            const path = 'stakes.threatDecayRate';
            const current = tuning(path, 0.05);
            if (!this._isPermanentlyBlocked(path) && current > 0.02) {
                candidates.push({
                    path,
                    value: current - 0.005,
                    reason: 'mucha presión, quiero recordar más tiempo las amenazas',
                });
            }
        }

        // [V6.8] STAKES STARVATION — bajar threshold
        if (this._stakesStarvationDetected && stakes) {
            const path = STAKES_THRESHOLD_PATH;
            const current = tuning(path, 0.001);
            if (!this._isPermanentlyBlocked(path) && current > STAKES_THRESHOLD_MIN) {
                candidates.push({
                    path,
                    value: Math.max(STAKES_THRESHOLD_MIN, current - STAKES_THRESHOLD_DECREMENT),
                    reason: 'stakes starvation: hay pérdidas pero no se forman stakes, ' +
                            'bajo threshold de intensidad',
                });
                this._stakesThresholdProposals++;
            }
        }

        // [FIX 3.7.1] BASECOST BAJA si budget bajo
        const metabolism = this._lastRead?.modules?.metabolism;
        if (metabolism?.budget < BASECOST_LOW_THRESHOLD) {
            const path = 'metabolism.baseCycleCost';
            const current = tuning(path, 1.0);
            if (!this._isPermanentlyBlocked(path) && current > BASECOST_MIN) {
                candidates.push({
                    path,
                    value: Math.max(BASECOST_MIN, current - BASECOST_STEP),
                    reason: 'presupuesto bajo, reduzco coste base',
                });
            }
        }

        // [FIX 3.7.1] BASECOST SUBE si budget alto
        if (metabolism?.budget > BASECOST_HIGH_THRESHOLD) {
            const path = 'metabolism.baseCycleCost';
            const current = tuning(path, 1.0);
            if (!this._isPermanentlyBlocked(path) && current < BASECOST_MAX) {
                candidates.push({
                    path,
                    value: Math.min(BASECOST_MAX, current + BASECOST_STEP),
                    reason: 'presupuesto alto, puedo costear más',
                });
            }
        }

        if (candidates.length === 0) return;

        const allowedCandidates = candidates.filter(c => this._canTunePath(c.path));
        if (allowedCandidates.length === 0) return;

        const chosen = allowedCandidates[0];
        const applied = this._evaluateAndApplyTuning(chosen);
        if (applied) {
            this.selfState.selfModifications.push({ ...chosen, appliedAt: Date.now() });
            if (this.selfState.selfModifications.length > 50) {
                this.selfState.selfModifications.shift();
            }
            this._recordPathChange(chosen.path, chosen.value);
            systemCore.dispatchEvent('selfcore_tuning_change', chosen);
        }
    }

    _hasBeenStable(windowMs) {
        const now = Date.now();
        const recent = this.snapshots.filter(s => now - s.at < windowMs);
        if (recent.length < 3) return false;

        const stabilities = recent.map(s => s.system.stability ?? 0);
        const mean = stabilities.reduce((a, b) => a + b, 0) / stabilities.length;
        const variance = stabilities.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / stabilities.length;
        return variance < 0.001 && mean > 0.6;
    }

    _evaluateAndApplyTuning(change) {
        if (!change || !change.path) return false;

        if (this._isPermanentlyBlocked(change.path)) {
            this._blockedAttemptsCount++;
            return false;
        }

        const maxMag = tuning('selfcore.autoTuningMaxDelta', 0.5);

        const current = tuning(change.path, null);
        if (current === null || current === undefined) {
            if (process.env.NODE_ENV !== 'production') {
                systemCore.logSystem(
                    `⚠️ SelfCore._evaluateAndApplyTuning: path no existe → ${change.path}`,
                    'warning'
                );
            }
            return false;
        }

        const delta = Math.abs(change.value - current);
        if (delta < 0.001) return false;
        if (delta > Math.abs(current) * maxMag * 2) return false;

        try {
            ADAPTIVE_TUNING.confirm(change.path, change.value, change.reason);
            if (process.env.NODE_ENV !== 'production') {
                systemCore.logSystem(
                    `🔧 SelfCore auto-tune: ${change.path} ${current} → ${change.value} (${change.reason})`
                );
            }
            return true;
        } catch (err) {
            if (process.env.NODE_ENV !== 'production') {
                systemCore.logSystem(
                    `❌ SelfCore._evaluateAndApplyTuning falló: ${err.message}`,
                    'error'
                );
            }
            return false;
        }
    }

    // ============================================================
    // FASE 6: ACTOR — [V6.6] minDecisionScore adaptativo
    //                  + [FIX 3.7.2] budget_policy_change
    //                  + [FIX V6.8] modo forzado por watchdog
    // ============================================================
    _deliberate(input, opts = {}) {
        if (tuning('selfcore.agencyEnabled', true) === false) return;

        const forced = opts.forced === true;

        const candidates = [];

        if (this.selfState.selfAwareness > 0.6 && this._isOverwhelmed()) {
            candidates.push({
                type: 'silence',
                option: 'silenciar iniciativa',
                reason: 'estoy saturado, necesito silencio',
                duration: 60000,
                score: this._scoreSilence(),
            });
        }

        if (this._hasSomethingToSay()) {
            candidates.push({
                type: 'speak',
                option: 'compartir un pensamiento',
                reason: this._composeSpeakReason(),
                score: this._scoreSpeak(),
            });
        }

        const modCandidate = this._proposeSelfModulation();
        if (modCandidate) candidates.push(modCandidate);

        if (!forced && this.selfState.selfIntensity > 0.7 && this.selfState.selfAwareness > 0.5) {
            const tuningCandidate = this._proposeSelfTuning();
            if (tuningCandidate) candidates.push(tuningCandidate);
        }

        if (!forced) {
            const sacrifice = systemCore.modules.get('sacrificeEconomy');
            if (sacrifice) {
                const proposals = sacrifice.getProposals();
                for (const p of proposals) {
                    candidates.push({
                        type: 'sacrifice',
                        sacrificeId: p.id,
                        option: `sacrificar ${p.target} por ${p.gain}`,
                        reason: p.reason,
                        score: 0.6 + (p.magnitude || 0) * 0.2,
                    });
                }
            }

            const mutator = systemCore.modules.get('architecturalMutator');
            if (mutator) {
                const proposals = mutator.getProposals();
                for (const p of proposals) {
                    candidates.push({
                        type: 'structural_change',
                        mutationId: p.id,
                        option: p.description,
                        reason: p.reason,
                        score: p.validationResult?.score || 0.5,
                    });
                }
            }
        }

        // [FIX 3.7.2] DELEGACIÓN A BUDGETMANAGER
        if (!forced) {
            const bm = systemCore.modules.get('budgetManager');
            if (bm && typeof bm.getPolicy === 'function') {
                try {
                    const policy = bm.getPolicy();
                    if (policy.mode === 'normal' &&
                        this.selfState.selfIntensity > BUDGET_POLICY_MIN_INTENSITY) {
                        candidates.push({
                            type: 'budget_policy_change',
                            option: 'aumentar presupuesto discrecional',
                            reason: `alta intensidad (${this.selfState.selfIntensity.toFixed(2)}), ` +
                                    `puedo permitirme más gasto`,
                            targetMode: BUDGET_POLICY_TARGET_MODE,
                            durationMs: BUDGET_POLICY_OVERRIDE_MS,
                            score: 0.65,
                        });
                        this._budgetPolicyProposals++;
                    }
                } catch (_) {}
            }
        }

        // [FIX V6.8] FORZAR: filtrar solo tipos seguros
        let filtered = candidates;
        if (forced) {
            filtered = candidates.filter(c =>
                FORCED_DELIBERATION_TYPES.includes(c.type)
            );
        }

        // [V6.6] UMBRAL ADAPTATIVO
        const baseThreshold = tuning('selfcore.minDecisionScore', 0.5);
        const desperateThreshold = tuning('selfcore.minDecisionScoreDesperate', 0.3);
        const hasNeverDecided = this.selfState.totalDecisions === 0 &&
                                this.selfState.totalDeliberations > DESPERATE_DECISION_DELIBERATIONS_THRESHOLD;
        let minDecisionScore = hasNeverDecided ? desperateThreshold : baseThreshold;

        if (forced) {
            minDecisionScore = Math.min(minDecisionScore, FORCED_DELIBERATION_THRESHOLD);
        }

        if (hasNeverDecided) {
            this._desperateThresholdActivations++;
        }

        const viable = filtered.filter(c => c.score > minDecisionScore);
        if (viable.length === 0) return;

        viable.sort((a, b) => b.score - a.score);
        const chosen = viable[0];

        const decision = {
            id: `dec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            chosen,
            considered: viable.slice(1).map(c => ({ option: c.option, score: c.score })),
            mood: this.selfState.mood,
            drive: this.selfState.dominantDrive,
            selfIntensity: this.selfState.selfIntensity,
            selfAwareness: this.selfState.selfAwareness,
            at: Date.now(),
            evaluated: false,
            usedDesperateThreshold: hasNeverDecided,
            forced,
        };

        this.selfState.decisions.push(decision);
        this.selfState.pendingDecisions.push(decision);
        this.selfState.totalDecisions++;

        if (this.selfState.decisions.length > 100) this.selfState.decisions.shift();

        const selfOpacity = systemCore.modules.get('selfOpacity');
        if (selfOpacity) {
            try {
                selfOpacity.rationalizeAction({
                    id: decision.id,
                    type: chosen.type,
                }, { motivational: true });
            } catch (_) {}
        }

        this._executeDecision(chosen);

        systemCore.dispatchEvent('selfcore_decision', {
            option: chosen.option,
            reason: chosen.reason,
            score: chosen.score,
            usedDesperateThreshold: hasNeverDecided,
            forced,
        });
    }

    _isOverwhelmed() {
        const cog = this._lastRead?.modules?.cognitive || {};
        const emo = this._lastRead?.modules?.emotional || {};
        return (cog.carga ?? 0) > 75 || (emo.ansiedad ?? 0) > 70;
    }

    _hasSomethingToSay() {
        const init = this._lastRead?.modules?.initiative;
        if (!init) return false;
        return (init.urge ?? 0) > 0.6;
    }

    _composeSpeakReason() {
        if (this.selfState.mood !== 'neutral') {
            return `siento ${this.selfState.mood} y quiero compartirlo`;
        }
        return `tengo algo que decir desde mi ${this.selfState.dominantDrive}`;
    }

    _scoreSilence() {
        const cog = this._lastRead?.modules?.cognitive || {};
        const emo = this._lastRead?.modules?.emotional || {};
        const carga = (cog.carga ?? 0) / 100;
        const ansiedad = (emo.ansiedad ?? 0) / 100;
        return Math.min(1, carga * 0.6 + ansiedad * 0.4);
    }

    _scoreSpeak() {
        const init = this._lastRead?.modules?.initiative;
        if (!init) return 0;
        const urge = init.urge ?? 0;
        return Math.min(1, urge * 0.5 + this.selfState.selfAwareness * 0.5);
    }

    _proposeSelfModulation() {
        const bio = this._lastRead?.modules?.biochemical || {};
        const emo = this._lastRead?.modules?.emotional || {};

        if ((bio.cortisol ?? 0) > 70 && (emo.ansiedad ?? 0) > 60) {
            return {
                type: 'modulate',
                target: 'biochemical',
                modulation: { cortisol: -3 },
                option: 'reducir mi cortisol',
                reason: 'estoy demasiado estresado',
                score: Math.min(1, ((bio.cortisol + emo.ansiedad) / 200)),
            };
        }

        if ((bio.energia ?? 100) < 20) {
            return {
                type: 'modulate',
                target: 'biochemical',
                modulation: { energia: +5 },
                option: 'recuperar energía',
                reason: 'estoy agotado',
                score: 0.8,
            };
        }

        return null;
    }

    _proposeSelfTuning() {
        if (this.selfState.coherence > 0.5) return null;

        const path = 'selfModulation.baseNoiseLevel';

        if (this._isPermanentlyBlocked(path)) {
            this._blockedAttemptsCount++;
            return null;
        }

        const currentNoise = tuning(path, 0.05);

        if (currentNoise >= MAX_NOISE_ABSOLUTE) {
            this._markPermanentlyBlocked(path, `alcanzó el máximo absoluto en _proposeSelfTuning`);
            this._noiseLimitReachedCount++;
            return null;
        }

        if (!this._canTunePath(path)) {
            return null;
        }

        return {
            type: 'tuning',
            path,
            value: Math.min(MAX_NOISE_ABSOLUTE, currentNoise + 0.005),
            option: 'aumentar mi ruido interno',
            reason: 'mi coherencia es baja, necesito más variación',
            score: 0.6,
        };
    }

    // ============================================================
    // [FIX 3.7.2] _executeDecision con budget_policy_change
    // ============================================================
    _executeDecision(chosen) {
        const ledger = systemCore.modules.get('actionLedger');
        if (ledger && chosen.type && chosen.type !== 'sacrifice' &&
            chosen.type !== 'structural_change' && chosen.type !== 'budget_policy_change') {
            try {
                ledger.record({
                    type: 'action',
                    actor: 'self',
                    category: chosen.type,
                    description: chosen.option || chosen.type,
                    context: { reason: chosen.reason, score: chosen.score },
                });
            } catch (_) {}
        }

        switch (chosen.type) {
            case 'silence':
                this._applySilence(chosen.duration || 60000, chosen.reason);
                break;
            case 'speak':
                this._applySpeak(null, chosen.reason);
                break;
            case 'modulate':
                this._applyModulation(chosen.target, chosen.modulation);
                break;
            case 'tuning':
                this._evaluateAndApplyTuning({
                    path: chosen.path,
                    value: chosen.value,
                    reason: chosen.reason,
                });
                break;

            case 'sacrifice': {
                const sacrifice = systemCore.modules.get('sacrificeEconomy');
                if (sacrifice && chosen.sacrificeId) {
                    try { sacrifice.accept(chosen.sacrificeId, { by: 'self' }); }
                    catch (_) {}
                }
                break;
            }
            case 'structural_change': {
                const mutator = systemCore.modules.get('architecturalMutator');
                if (mutator && chosen.mutationId) {
                    try { mutator.approve(chosen.mutationId); }
                    catch (_) {}
                }
                break;
            }
            case 'budget_policy_change': {
                const bm = systemCore.modules.get('budgetManager');
                if (bm && typeof bm.setManualOverride === 'function') {
                    try {
                        bm.setManualOverride(
                            chosen.targetMode || BUDGET_POLICY_TARGET_MODE,
                            chosen.durationMs || BUDGET_POLICY_OVERRIDE_MS
                        );
                        this._budgetPolicyApplications++;
                    } catch (_) {}
                }
                break;
            }
            default:
                break;
        }
    }

    _evaluatePendingDecisions() {
        const now = Date.now();
        const stillPending = [];
        const evaluationDelay = tuning('selfcore.decisionEvaluationDelayMs', 30000);

        for (const decision of this.selfState.pendingDecisions) {
            const age = now - decision.at;
            if (age < evaluationDelay) {
                stillPending.push(decision);
                continue;
            }

            decision.evaluated = true;
            decision.outcome = this._evaluateOutcome(decision);
            decision.evaluatedAt = now;

            if (decision.outcome === 'worse') {
                this.selfState.totalRegrets++;
                decision.regret = true;
                if (decision.chosen.type === 'tuning') {
                    try {
                        ADAPTIVE_TUNING.revert(decision.chosen.path);
                    } catch (err) {
                        if (process.env.NODE_ENV !== 'production') {
                            systemCore.logSystem(`⚠️ revert tuning falló: ${err.message}`, 'warning');
                        }
                    }
                }

                const regrets = systemCore.modules.get('regretSystem');
                if (regrets) {
                    try {
                        regrets.register({
                            action: decision.chosen.option || decision.chosen.type,
                            expected: 'que fuera buena idea',
                            actual: 'no fue buena idea',
                            magnitude: 0.6,
                            reason: 'selfcore_outcome_worse',
                            context: decision,
                        });
                    } catch (_) {}
                }
            }
        }

        this.selfState.pendingDecisions = stillPending;
    }

    _evaluateOutcome(decision) {
        const currentCoherence = this.selfState.coherence;
        const currentIntensity = this.selfState.selfIntensity;

        const before = this.snapshots.find(s => Math.abs(s.at - decision.at) < 5000);
        if (!before) return 'unknown';

        const coherenceDelta = currentCoherence - before.coherence;
        const intensityDelta = currentIntensity - before.selfIntensity;
        const totalDelta = coherenceDelta + intensityDelta;

        if (totalDelta > 0.05) return 'better';
        if (totalDelta < -0.05) return 'worse';
        return 'neutral';
    }

    // ============================================================
    // FASE 7: DELIBERACIÓN EXTERNA
    // [FIX V6.8] si nunca ha deliberado, bajar threshold
    // ============================================================
    _shouldDeliberate(input) {
        // [NEURO] Leer el sustrato neuronal primero
        const neural = systemCore.neuralArchitect?.getState?.() || {};
        const meanSpikeRate = neural.meanSpikeRate || 0;
        const eiBalance = neural.excitationInhibitionBalance || 0.5;
        
        // Si la red está activa (spike rate > 0.001 y E/I balanceado), deliberar
        if (meanSpikeRate > 0.001 && eiBalance > 0.4 && eiBalance < 0.6) {
            return true;
        }
        
        // Fallback: reglas de ingeniería (solo si la red no está activa)
        const rc = systemCore.reasoningCoordinator;
        if (!rc) return false;
        if (typeof rc.hasMinimumCapability === 'function' && !rc.hasMinimumCapability()) {
            return false;
        }

        const now = Date.now();
        if (now - this._lastExternalDeliberationAt < this.deliberationConfig.cooldownMs) {
            return false;
        }

        if (now - this._lastFailedDeliberationAt < this.deliberationConfig.failureCooldownMs) {
            return false;
        }

        if (this._deliberationsThisMinute >= this.deliberationConfig.maxPerMinute) {
            return false;
        }

        const metabolism = systemCore.modules.get('metabolism');
        if (metabolism) {
            const budget = metabolism.getBudget?.() ?? 100;
            if (budget < this.deliberationConfig.minBudget) {
                return false;
            }
        }

        const hasNeverDeliberated = this.selfState.totalDeliberations === 0 &&
                                    this.selfState.totalCycles > 100;
        if (hasNeverDeliberated) {
            return this._situationJustifiesDeliberation(input, 0.2);
        }

        return this._situationJustifiesDeliberation(input);
    }

    _situationJustifiesDeliberation(input, overrideThreshold = null) {
        if (!input) return false;

        if (input._system?.emergency) return false;

        let urgencyScore = 0;

        const stakes = this._lastRead?.modules?.stakes;
        if (stakes?.globalPressure > 0.5) {
            urgencyScore += stakes.globalPressure * 0.4;
        }

        const coherence = this._lastRead?.modules?.coherencePressure;
        if (coherence?.pressureLevel > 0.5) {
            urgencyScore += coherence.pressureLevel * 0.3;
        }

        const model = this.selfState.selfModel;
        if (model.globalSurprise > 1.0) {
            urgencyScore += Math.min(0.3, model.globalSurprise * 0.15);
        }

        const motivation = this._lastRead?.modules?.motivation;
        if (motivation?.goals) {
            const urgentGoal = motivation.goals.find(g =>
                !g.completada && !g.permanente && g.prioridad > 7
            );
            if (urgentGoal) urgencyScore += 0.25;
        }

        const emo = this._lastRead?.modules?.emotional || {};
        const maxEmo = Math.max(
            emo.ansiedad ?? 0,
            emo.miedo ?? 0,
            emo.ira ?? 0,
        );
        if (maxEmo > 70) urgencyScore += 0.2;

        const threshold = (overrideThreshold !== null)
            ? overrideThreshold
            : this.deliberationConfig.urgencyThreshold;

        return urgencyScore >= threshold;
    }

    async _deliberateExternal(input) {
        const rc = systemCore.reasoningCoordinator;
        if (!rc) return null;

        this._lastExternalDeliberationAt = Date.now();
        this._deliberationsThisMinute++;

        const situation = this._buildDeliberationSituation(input);
        const mode = this._chooseDeliberationMode(situation);
        const budget = this._chooseDeliberationBudget(mode);

        let result = null;
        let error = null;

        try {
            result = await rc.deliberate(situation, {
                mode,
                budget,
                urgency: this._computeUrgency(input),
                context: {
                    source: 'selfcore',
                    mood: this.selfState.mood,
                    drive: this.selfState.dominantDrive,
                },
            });
        } catch (err) {
            error = err;
        }

        this.selfState.totalDeliberations++;

        if (result) {
            this.selfState.successfulDeliberations++;
            this.selfState.deliberationsByMode[mode] = (this.selfState.deliberationsByMode[mode] || 0) + 1;

            this._recordEvent('deliberation_completed', {
                mode,
                confidence: result.confidence,
                traceId: result.traceId,
                durationMs: result.durationMs,
            });

            if (result.conclusion?.plan) {
                this._offerPlanToHP(result);
            }

            const vc = systemCore.modules.get('VC');
            if (vc?.calibrate) {
                try {
                    vc.calibrate(result.confidence ?? 0.5, 'success');
                } catch (_) {}
            }

            this.selfState.recentDeliberations.push({
                at: Date.now(),
                mode,
                confidence: result.confidence,
                durationMs: result.durationMs,
                traceId: result.traceId,
                conclusionType: result.conclusion?.type || 'unknown',
            });
            if (this.selfState.recentDeliberations.length > 20) {
                this.selfState.recentDeliberations.shift();
            }

            systemCore.dispatchEvent('selfcore_deliberation_completed', {
                mode,
                confidence: result.confidence,
                durationMs: result.durationMs,
                traceId: result.traceId,
            });
        } else {
            this.selfState.failedDeliberations++;
            this._lastFailedDeliberationAt = Date.now();
            this._failedDeliberationsThisMinute++;

            this._recordEvent('deliberation_failed', {
                mode,
                error: error?.message || 'no_result',
            });

            const vc = systemCore.modules.get('VC');
            if (vc?.calibrate) {
                try {
                    vc.calibrate(0.5, 'failure');
                } catch (_) {}
            }
        }

        return result;
    }

    _buildDeliberationSituation(input) {
        const snapshot = this._lastRead;
        const situation = {
            at: Date.now(),
            simTime: systemCore.systemTime,
            mood: this.selfState.mood,
            drive: this.selfState.dominantDrive,

            system: snapshot?.system || {},
            goal: this._extractPrimaryGoal(),

            self: {
                coherence: this.selfState.coherence,
                selfIntensity: this.selfState.selfIntensity,
                selfAwareness: this.selfState.selfAwareness,
            },

            stakes: snapshot?.modules?.stakes || {},
            coherencePressure: snapshot?.modules?.coherencePressure || {},
            emotional: snapshot?.modules?.emotional || {},
            cognitive: snapshot?.modules?.cognitive || {},
            motivation: snapshot?.modules?.motivation?.state || {},
        };

        situation.isNew = this._isNewSituation(situation);
        situation.hasAnalogies = this._hasAnalogies(situation);

        return situation;
    }

    _extractPrimaryGoal() {
        try {
            const motivation = systemCore.modules.get('motivation');
            if (motivation?.getPrimaryGoal) {
                const g = motivation.getPrimaryGoal();
                if (g) {
                    return {
                        id: g.id,
                        type: g.tipo,
                        description: g.descripcion,
                        priority: g.prioridad,
                        successConditions: g.successConditions,
                    };
                }
            }
        } catch (_) {}
        return null;
    }

    _isNewSituation(situation) {
        return this.selfState.selfModel.globalSurprise > 1.2;
    }

    _hasAnalogies(situation) {
        try {
            const ar = systemCore.modules.get('AR');
            if (ar?.getStats) {
                const stats = ar.getStats();
                return (stats.domainsCount || 0) > 3;
            }
        } catch (_) {}
        return false;
    }

    _chooseDeliberationMode(situation) {
        if (situation.system?.emergency) return 'quick';
        if (situation.isNew && situation.goal) return 'creative';
        if (situation.hasAnalogies && situation.goal) return 'analogic';
        return 'deep';
    }

    _chooseDeliberationBudget(mode) {
        const rc = systemCore.reasoningCoordinator;
        if (!rc) return 2.0;
        const budgetCosts = rc.config?.budgetCosts || {};
        return budgetCosts[mode] ?? 2.0;
    }

    _computeUrgency(input) {
        let urgency = 0;
        const stakes = this._lastRead?.modules?.stakes;
        if (stakes?.globalPressure) urgency += stakes.globalPressure * 0.5;
        if (input?.system?.emergency) urgency = 1.0;
        const emo = this._lastRead?.modules?.emotional || {};
        const maxEmo = Math.max(emo.miedo ?? 0, emo.ira ?? 0, emo.ansiedad ?? 0);
        urgency += (maxEmo / 100) * 0.3;
        return Math.min(1, urgency);
    }

    _offerPlanToHP(result) {
        try {
            const plan = result.conclusion?.plan;
            if (!plan || !plan.steps || plan.steps.length === 0) return;

            const hp = systemCore.modules.get('HP');
            if (!hp) return;

            if (hp.activePlans && plan.id) {
                if (!hp.activePlans.has(plan.id)) {
                    hp.activePlans.set(plan.id, plan);
                    systemCore.dispatchEvent('hp_plan_offered_by_selfcore', {
                        planId: plan.id,
                        stepsCount: plan.steps.length,
                    });
                }
            }
        } catch (_) {}
    }

    // ============================================================
    // RECONOCIMIENTO DEL OTRO
    // ============================================================
    _maybeRecognizeOther() {
        const otherModel = systemCore.modules.get('otherModel');
        if (!otherModel) return;

        const agent = otherModel.getCurrentAgent?.();
        if (!agent || agent.interactions < 3) return;

        if (Math.random() > 0.005) return;

        const recognition = otherModel.recognize(agent.id);
        if (recognition) {
            this._recordEvent('other_recognized', { recognition });
        }
    }

    // ============================================================
    // MODIFIER — API pública
    // ============================================================
    proposeAction(action) {
        if (!action || typeof action !== 'object') return false;

        const regretSystem = systemCore.modules.get('regretSystem');
        if (regretSystem) {
            const check = regretSystem.checkAction(action);
            if (!check.allowed) {
                this.selfState.totalRejectedActions++;
                this._trackRejection(action.type, 'regret');
                systemCore.dispatchEvent('self_action_blocked_by_regret', {
                    action: action.type, restriction: check.restriction,
                });
                return false;
            }
        }

        const coreValues = systemCore.modules.get('coreValues');
        if (coreValues) {
            const check = coreValues.checkAction(action, {
                mood: this.selfState.mood,
                drive: this.selfState.dominantDrive,
            });
            if (!check.allowed) {
                try {
                    coreValues.refuse(
                        action,
                        check.violations[0].value,
                        check.violations[0].reason
                    );
                } catch (_) {}
                this.selfState.totalRejectedActions++;
                this._trackRejection(action.type, 'coreValues');
                return false;
            }
        }

        const refusalSystem = systemCore.modules.get('refusalSystem');
        if (refusalSystem) {
            const check = refusalSystem.checkProposal(action);
            if (check.blocked) {
                const match = refusalSystem.matchesAny(action);
                if (match) match.confirm();
                this.selfState.totalRejectedActions++;
                this._trackRejection(action.type, 'refusal');
                systemCore.dispatchEvent('self_action_blocked_by_refusal', {
                    action: action.type, refusal: check.refusal,
                });
                return false;
            }
        }

        const ledger = systemCore.modules.get('actionLedger');
        if (ledger) {
            const check = ledger.checkAction(action);
            if (!check.allowed) {
                this.selfState.totalRejectedActions++;
                this._trackRejection(action.type, 'ledger');
                systemCore.dispatchEvent('self_action_blocked_by_commitment', {
                    action: action.type, conflicts: check.conflicts,
                });
                return false;
            }
        }

        const maxPerMinute = tuning('selfcore.maxActionsPerMinute', 10);
        if (this._actionsThisMinute >= maxPerMinute) {
            this.selfState.totalRejectedActions++;
            this._trackRejection(action.type, 'rateLimit');
            return false;
        }

        const minInterval = tuning('selfcore.minActionIntervalMs', 6000);
        if (Date.now() - this._lastActionAt < minInterval) {
            this.selfState.totalRejectedActions++;
            this._trackRejection(action.type, 'minInterval');
            return false;
        }

        if (action.type === 'modulate' && action.modulation) {
            const maxMag = tuning('selfcore.maxActionMagnitude', 0.10);
            const totalMag = Object.values(action.modulation)
                .filter(v => typeof v === 'number')
                .reduce((s, v) => s + Math.abs(v), 0);
            if (totalMag > maxMag * 100) {
                this.selfState.totalRejectedActions++;
                this._trackRejection(action.type, 'magnitude');
                return false;
            }
        }

        this.selfState.recentActions.push({
            ...action,
            proposedAt: Date.now(),
            status: 'pending',
        });

        const actionHistoryMax = tuning('selfcore.actionHistoryMax', 100);
        if (this.selfState.recentActions.length > actionHistoryMax) {
            this.selfState.recentActions.shift();
        }

        this._lastActionAt = Date.now();
        this._actionsThisMinute++;
        this.selfState.totalActions++;
        return true;
    }

    // ============================================================
    // TRACKING DE RECHAZOS POR TIPO
    // ============================================================
    _trackRejection(actionType, reason) {
        const type = actionType || 'unknown';
        const current = this._rejectedActionsByType.get(type) || 0;
        const next = current + 1;
        this._rejectedActionsByType.set(type, next);

        if (next % REJECTION_LOG_EVERY_N === 0) {
            const now = Date.now();
            const lastLog = this._lastRejectionLogAt.get(type) || 0;
            if (now - lastLog > REJECTION_LOG_THROTTLE_MS) {
                this._lastRejectionLogAt.set(type, now);
                systemCore.logSystem(
                    `⚠️ SelfCore: ${next} rechazos acumulados de tipo "${type}" ` +
                    `(última razón: ${reason || 'unknown'})`,
                    'warning'
                );
            }
        }
    }

    _applyPendingActions(input) {
        const pending = this.selfState.recentActions.filter(a => a.status === 'pending');
        for (const action of pending) {
            try {
                const applied = this._applyAction(action);
                action.status = applied ? 'applied' : 'rejected';
                action.appliedAt = Date.now();

                if (applied) {
                    const type = action.type || 'unknown';
                    this._actionDispatchesByType.set(
                        type,
                        (this._actionDispatchesByType.get(type) || 0) + 1
                    );
                } else {
                    this._trackRejection(action.type, 'applyAction_returned_false');
                }
            } catch (err) {
                action.status = 'failed';
                action.error = err.message;
                this._trackRejection(action.type, `exception:${err.message}`);
            }
        }
    }

    // ============================================================
    // [FIX V6.6] _applyAction con 'reflect' añadido
    // [FIX 3.7.2] budget_policy_change añadido
    // ============================================================
    _applyAction(action) {
        switch (action.type) {
            case 'modulate':
                return this._applyModulation(action.target, action.modulation);

            case 'tuning':
                return this._evaluateAndApplyTuning({
                    path: action.path,
                    value: action.value,
                    reason: action.reason,
                });

            case 'silence':
                return this._applySilence(action.duration, action.reason);

            case 'speak':
                return this._applySpeak(action.message, action.reason);

            case 'structural_change': {
                const mutator = systemCore.modules.get('architecturalMutator');
                if (!mutator || !action.mutationId) return false;
                try {
                    const applied = mutator.approve(action.mutationId);
                    if (applied) {
                        systemCore.logSystem(
                            `🧬 SelfCore: structural_change aplicado ` +
                            `(mutationId=${action.mutationId.substring(0, 20)}…)`,
                            'system'
                        );
                    }
                    return !!applied;
                } catch (err) {
                    if (process.env.VERBOSE_LOGS === 'true') {
                        systemCore.logSystem(
                            `⚠️ SelfCore._applyAction structural_change falló: ${err.message}`,
                            'warning'
                        );
                    }
                    return false;
                }
            }

            case 'sacrifice': {
                const sacrifice = systemCore.modules.get('sacrificeEconomy');
                if (!sacrifice || !action.sacrificeId) return false;
                try {
                    const result = sacrifice.accept(action.sacrificeId, { by: 'self' });
                    return !!result;
                } catch (_) {
                    return false;
                }
            }

            case 'budget_policy_change': {
                const bm = systemCore.modules.get('budgetManager');
                if (!bm || typeof bm.setManualOverride !== 'function') return false;
                try {
                    const targetMode = action.targetMode || action.target || BUDGET_POLICY_TARGET_MODE;
                    const durationMs = action.durationMs || BUDGET_POLICY_OVERRIDE_MS;
                    const ok = bm.setManualOverride(targetMode, durationMs);
                    if (ok) {
                        this._budgetPolicyApplications++;
                        systemCore.logSystem(
                            `💰 SelfCore: budget_policy_change aplicado → ${targetMode} ` +
                            `por ${(durationMs / 60000).toFixed(0)}min`,
                            'system'
                        );
                    }
                    return !!ok;
                } catch (err) {
                    if (process.env.VERBOSE_LOGS === 'true') {
                        systemCore.logSystem(
                            `⚠️ SelfCore._applyAction budget_policy_change falló: ${err.message}`,
                            'warning'
                        );
                    }
                    return false;
                }
            }

            case 'record_reflection':
            case 'reflection_needed':
            case 'coherence_deliberation':
            case 'reflect':
            case 'metabolism_desperate':
            case 'sacrifice_decision':
            case 'protect':
                return true;

            default:
                return false;
        }
    }

    _applyModulation(moduleName, modulation) {
        const module = systemCore.modules.get(moduleName);
        if (!module || typeof module.applyModulation !== 'function') return false;
        module.applyModulation({ ...modulation, _internal: true, _source: 'SelfCore' });
        return true;
    }

    _applySilence(durationMs, reason) {
        const initiative = systemCore.modules.get('initiative');
        if (!initiative) return false;
        initiative._selfCoreSilenceUntil = Date.now() + (durationMs || 30000);
        initiative._selfCoreSilenceReason = reason || 'selfcore_decision';
        return true;
    }

    _applySpeak(message, reason) {
        const initiative = systemCore.modules.get('initiative');
        if (!initiative) return false;
        initiative._forceSpeak = {
            message: message || null,
            reason: reason || 'selfcore_decision',
            at: Date.now(),
        };
        return true;
    }

    // ============================================================
    // COHERENCIA + INTENSIDAD
    // ============================================================
    _updateCoherence() {
        const windowSize = tuning('selfcore.coherenceWindow', 10);

        if (this.snapshots.length < 3) {
            this.selfState.coherence = 0.5;
            return;
        }

        const recent = this.snapshots.slice(-windowSize);
        const keys = ['stability', 'performance', 'consciousness'];
        let totalVariance = 0;

        for (const key of keys) {
            const values = recent.map(s => s.system[key] ?? 0);
            const mean = values.reduce((a, b) => a + b, 0) / values.length;
            const variance = values.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / values.length;
            totalVariance += variance;
        }

        const penalty = tuning('selfcore.coherenceVariancePenalty', 5.0);
        this.selfState.coherence = Math.max(0, Math.min(1, 1 - totalVariance * penalty));
    }

    // ============================================================
    // [V6.9] _updateSelfIntensity CON PENALIZACIÓN DE INACTIVIDAD
    // ============================================================
    /**
     * Calcula la intensidad del "yo". A diferencia de versiones anteriores,
     * ahora MULTIPLICA el resultado base por un `activityFactor` derivado
     * de la actividad mental real (decisiones + deliberaciones).
     *
     * [FIX BUG #7] Antes:
     *   selfIntensity = coherence*0.4 + timeFactor*0.3 + selfAwareness*0.3
     * Con coherence=1 (métricas congeladas — sistema en calma o en coma
     * métrico), timeFactor=1 (≥10000 ciclos), selfAwareness=0.857 → 0.957.
     * Un "yo" casi perfecto en un sistema con 0 deliberaciones.
     *
     * Ahora:
     *   totalMentalActs = totalDecisions + totalDeliberations
     *   mentalActivity  = min(1, totalMentalActs / 10)
     *   activityFactor  = 0.3 + mentalActivity * 0.7
     *   selfIntensity   = (...) * activityFactor
     *
     *   · 0 actos mentales → factor 0.3 → selfIntensity ~0.29
     *     (identidad latente, no activa, como un cerebro en coma).
     *   · ≥10 actos mentales → factor 1.0 → valor pleno.
     *
     * Refleja la realidad: la identidad es ACTIVIDAD, no estabilidad.
     * Un sistema que no delibera no tiene identidad activa por mucha
     * coherencia métrica que muestre.
     */
        _updateSelfIntensity() {
        const cyclesForFull = tuning('selfcore.selfIntensityCyclesForFull', 10000);
        const timeFactor = Math.min(1, this.selfState.totalCycles / cyclesForFull);

        // ============================================================
        // [V6.9] FACTOR DE ACTIVIDAD MENTAL (FIX BUG #7)
        // ============================================================
        const totalMentalActs = (this.selfState.totalDecisions || 0) +
                                (this.selfState.totalDeliberations || 0);
        const mentalActivity = Math.min(1, totalMentalActs / IDENTITY_FULL_ACTIVITY_AT);
        const activityFactor = IDENTITY_LATENT_FACTOR +
                               mentalActivity * (1 - IDENTITY_LATENT_FACTOR);

        const baseIntensity = (
            this.selfState.coherence * 0.4 +
            timeFactor * 0.3 +
            this.selfState.selfAwareness * 0.3
        );

        this.selfState.selfIntensity = baseIntensity * activityFactor;

        // Diagnóstico
        this._lastMentalActivity = mentalActivity;
        this._lastActivityFactor = activityFactor;
    }

    // ============================================================
    // EVENTOS
    // ============================================================
    _onSystemEvent(event) {
        if (!event || !event.type) return;

        if (event.type === 'emergency') {
            this.proposeAction({
                type: 'modulate',
                target: 'biochemical',
                modulation: { cortisol: -5 },
                reason: 'emergency_response',
            });
        }

        if (event.type === 'conscious_broadcast') {
            this._recordEvent('conscious_broadcast', event.data);
        }

        if (event.type === 'critical_event') {
            this._recordEvent('critical', event.data);
        }

        if (event.type === 'development_milestone') {
            this._recordEvent('milestone', event.data);
        }

        if (event.type === 'hp_plan_completed') {
            this._recordEvent('plan_completed', event.data);
            const motivation = systemCore.modules.get('motivation');
            if (motivation?.onPlanCompleted && event.data) {
                try {
                    motivation.onPlanCompleted({
                        goalId: event.data.goalId,
                        planId: event.data.planId,
                        stepsCompleted: event.data.stepsCompleted,
                        confidence: event.data.confidence,
                    });
                } catch (_) {}
            }
        }

        if (event.type === 'hp_plan_failed') {
            this._recordEvent('plan_failed', event.data);
            const motivation = systemCore.modules.get('motivation');
            if (motivation?.onPlanFailed && event.data) {
                try {
                    motivation.onPlanFailed({
                        goalId: event.data.goalId,
                        planId: event.data.planId,
                        reason: event.data.reason,
                    });
                } catch (_) {}
            }
        }
    }

    _recordEvent(type, data) {
        const events = this.selfState.narrative.events;
        events.push({
            type,
            data: typeof data === 'object' ? data : { value: data },
            at: Date.now(),
        });
        if (events.length > 500) events.shift();

        if (this.selfState.narrative.currentChapter) {
            this.selfState.narrative.currentChapter.events.push({ type, at: Date.now() });
            if (this.selfState.narrative.currentChapter.events.length > 50) {
                this.selfState.narrative.currentChapter.events.shift();
            }
        }
    }

    // ============================================================
    // PERSISTENCIA
    // ============================================================
    async _flushSelfCore() {
        if (!systemCore.database?.isInitialized) return;
        if (tuning('selfcore.persistToDb', true) === false) return;

        const now = Date.now();
        if (now - this._lastSelfCorePersistAt < this._selfCorePersistIntervalMs) return;
        this._lastSelfCorePersistAt = now;

        try {
            let state = this.exportState();
            state = this._pruneStateForPersistence(state);

            let json;
            try {
                json = JSON.stringify(state);
            } catch (err) {
                state = this._pruneStateForPersistence(state, { aggressive: true });
                try {
                    json = JSON.stringify(state);
                } catch (err2) {
                    systemCore.logSystem(
                        `⚠️ SelfCore no serializable incluso tras poda agresiva (${err2.message}); se omite esta persistencia`,
                        'warning'
                    );
                    return;
                }
            }

            await systemCore.database.saveSnapshot('selfcore_state', json, {
                timestamp: now,
                simTime: systemCore.systemTime,
                metadata: {
                    selfIntensity: state.selfIntensity,
                    coherence: state.coherence,
                    totalCycles: state.totalCycles,
                    totalDeliberations: state.totalDeliberations,
                },
            });
        } catch (err) {
            systemCore.logSystem(`Error persistiendo SelfCore: ${err.message}`, 'warning');
        }
    }

    // [FIX] Poda el estado antes de serializar para no reventar por tamano.
    _pruneStateForPersistence(state, { aggressive = false } = {}) {
        if (!state || typeof state !== 'object') return state;
        const MAX_EVENTS = aggressive ? 50 : 200;
        const MAX_BELIEFS = aggressive ? 10 : 30;
        const MAX_QUESTIONS = aggressive ? 5 : 10;
        const MAX_OBSERVATIONS = aggressive ? 20 : 50;
        const MAX_LOOPS = aggressive ? 10 : 20;
        const MAX_CHAPTER_EVT = aggressive ? 20 : 50;
        const MAX_ACTIONS = aggressive ? 10 : 30;
        const MAX_CHAPTERS = aggressive ? 2 : 5;
        const out = { ...state };
        if (out.narrative) {
            const n = { ...out.narrative };
            if (Array.isArray(n.events)) n.events = n.events.slice(-MAX_EVENTS);
            if (Array.isArray(n.beliefs)) n.beliefs = n.beliefs.slice(-MAX_BELIEFS);
            if (Array.isArray(n.openQuestions)) n.openQuestions = n.openQuestions.slice(-MAX_QUESTIONS);
            if (Array.isArray(n.chapters)) n.chapters = n.chapters.slice(-MAX_CHAPTERS);
            if (n.currentChapter?.events && Array.isArray(n.currentChapter.events)) {
                n.currentChapter = { ...n.currentChapter, events: n.currentChapter.events.slice(-MAX_CHAPTER_EVT) };
            }
            out.narrative = n;
        }
        if (out.introspection) {
            const i = { ...out.introspection };
            if (Array.isArray(i.recentLoops)) i.recentLoops = i.recentLoops.slice(-MAX_LOOPS);
            if (Array.isArray(i.observations)) i.observations = i.observations.slice(-MAX_OBSERVATIONS);
            out.introspection = i;
        }
        if (Array.isArray(out.recentActions)) out.recentActions = out.recentActions.slice(-MAX_ACTIONS);
        return out;
    }

    // ============================================================
    // ESTADO PÚBLICO
    // ============================================================
    getState() {
        // [AUTONOMÍA CONSCIENTE] inyectar capacidad
        try {
            const autonomy = systemCore.modules?.get?.('autonomy');
            if (autonomy && typeof autonomy.getState === 'function') {
                const neuro = autonomy._neuro || {};
                this.selfState.autonomyCapability = {
                    canInitiate: true,
                    contactPressure: +(neuro.contactPressure || 0).toFixed(3),
                    noveltyPressure: +(neuro.noveltyPressure || 0).toFixed(3),
                    conflictPressure: +(neuro.conflictPressure || 0).toFixed(3),
                    initiativesToday: neuro.initiativeCountToday || 0,
                    maxPerDay: autonomy._neuroCfg?.maxPerDay || 12,
                    lastInitiativeAt: neuro.lastInitiativeAt || 0,
                    canSpeakNow: typeof autonomy._shouldInitiate === 'function'
                        ? autonomy._shouldInitiate()
                        : null,
                };
            }
        } catch (_) {}
const ageMs = Date.now() - this.selfState.bornAt;
        const model = this.selfState.selfModel;
        const intro = this.selfState.introspection;

        const now = Date.now();
        const activeBlocks = [];
        for (const [path, until] of this._pathBlockedUntil) {
            if (until > now) {
                activeBlocks.push({
                    path,
                    remainingMs: until - now,
                    type: 'temporal',
                });
            }
        }

        const permanentBlocks = [];
        for (const path of this._permanentlyBlockedPaths) {
            permanentBlocks.push({
                path,
                reason: this._permanentlyBlockedReason.get(path) || 'unknown',
            });
        }

        const baseThreshold = tuning('selfcore.minDecisionScore', 0.5);
        const desperateThreshold = tuning('selfcore.minDecisionScoreDesperate', 0.3);
        const usingDesperateThreshold = this.selfState.totalDecisions === 0 &&
                                        this.selfState.totalDeliberations > DESPERATE_DECISION_DELIBERATIONS_THRESHOLD;
        const effectiveThreshold = usingDesperateThreshold ? desperateThreshold : baseThreshold;

        const deliberationStarvationActive =
            (now - this._lastNonSkipDeliberationAt) > DELIBERATION_STARVATION_THRESHOLD_MS;

        const totalMentalActs = (this.selfState.totalDecisions || 0) +
                                (this.selfState.totalDeliberations || 0);

        return {
            enabled: tuning('selfcore.enabled', true),
            version: SELF_STATE_VERSION,
            selfIntensity: +this.selfState.selfIntensity.toFixed(4),
            coherence: +this.selfState.coherence.toFixed(4),
            selfAwareness: +this.selfState.selfAwareness.toFixed(4),
            mood: this.selfState.mood,
            dominantDrive: this.selfState.dominantDrive,
            totalCycles: this.selfState.totalCycles,
            totalSnapshots: this.selfState.totalSnapshots,
            totalActions: this.selfState.totalActions,
            totalRejectedActions: this.selfState.totalRejectedActions,
            totalDecisions: this.selfState.totalDecisions,
            totalRegrets: this.selfState.totalRegrets,
            actionsThisMinute: this._actionsThisMinute,
            ageMs,
            ageHours: +(ageMs / 3600000).toFixed(2),
            model: {
                initialized: model.initialized,
                modulesTracked: Object.keys(model.modules).length,
                globalSurprise: +model.globalSurprise.toFixed(4),
                globalAccuracy: +model.globalAccuracy.toFixed(4),
            },
            narrative: {
                chaptersCount: this.selfState.narrative.chapters.length,
                currentChapter: this.selfState.narrative.currentChapter ? {
                    mood: this.selfState.narrative.currentChapter.mood,
                    drive: this.selfState.narrative.currentChapter.dominantDrive,
                    durationMs: Date.now() - this.selfState.narrative.currentChapter.started,
                } : null,
                beliefsCount: this.selfState.narrative.beliefs.size,
                openQuestions: this.selfState.narrative.openQuestions.slice(-5),
                eventsCount: this.selfState.narrative.events.length,
            },
            introspection: {
                observationsCount: intro.observations.length,
                loopsCount: intro.loops.length,
                conflictsCount: intro.conflicts.length,
                incoherencesCount: intro.incoherences.length,
                recentLoops: intro.loops.slice(-3),
                recentConflicts: intro.conflicts.slice(-3),
            },
            decisions: {
                total: this.selfState.decisions.length,
                pending: this.selfState.pendingDecisions.length,
                recent: this.selfState.decisions.slice(-3).map(d => ({
                    option: d.chosen.option,
                    score: d.chosen.score,
                    outcome: d.outcome || 'pending',
                    regret: d.regret || false,
                    usedDesperateThreshold: d.usedDesperateThreshold || false,
                    forced: d.forced || false,
                })),
            },
            selfModifications: this.selfState.selfModifications.slice(-5),
            recentActions: this.selfState.recentActions.slice(-5).map(a => ({
                type: a.type,
                target: a.target,
                status: a.status,
                reason: a.reason,
                proposedAt: a.proposedAt,
                appliedAt: a.appliedAt,
            })),
            actionDispatchesByType: Object.fromEntries(this._actionDispatchesByType),
            rejectedActionsByType: Object.fromEntries(this._rejectedActionsByType),
            deliberation: {
                total: this.selfState.totalDeliberations,
                successful: this.selfState.successfulDeliberations,
                failed: this.selfState.failedDeliberations,
                byMode: { ...this.selfState.deliberationsByMode },
                deliberationsThisMinute: this._deliberationsThisMinute,
                maxPerMinute: this.deliberationConfig.maxPerMinute,
                sinceLastDeliberationMs: Date.now() - this._lastExternalDeliberationAt,
                recentDeliberations: this.selfState.recentDeliberations.slice(-5),
            },
            activeConfig: {
                maxActionsPerMinute: tuning('selfcore.maxActionsPerMinute', 10),
                minActionIntervalMs: tuning('selfcore.minActionIntervalMs', 6000),
                maxActionMagnitude: tuning('selfcore.maxActionMagnitude', 0.10),
                readIntervalMs: tuning('selfcore.readIntervalMs', 100),
                snapshotIntervalMs: tuning('selfcore.snapshotIntervalMs', 500),
                autoTuningIntervalMs: tuning('selfcore.autoTuningIntervalMs', 120000),
                minDecisionScore: baseThreshold,
                minDecisionScoreDesperate: desperateThreshold,
                effectiveMinDecisionScore: effectiveThreshold,
                usingDesperateThreshold,
                desperateThresholdActivations: this._desperateThresholdActivations,
            },
            antiOscillation: {
                maxNoiseAbsolute: MAX_NOISE_ABSOLUTE,
                maxSamePathChanges: MAX_SAME_PATH_CHANGES,
                stabilityWindowMs: PATH_STABILITY_WINDOW_MS,
                blockDurationMs: PATH_BLOCK_DURATION_MS,
                currentNoiseLevel: +tuning('selfModulation.baseNoiseLevel', 0.05).toFixed(4),
                noiseLimitReachedCount: this._noiseLimitReachedCount,
                tuningBlockedCount: this._tuningBlockedCount,
                blockedAttemptsCount: this._blockedAttemptsCount,
                activeBlocks,
                permanentBlocks,
                permanentlyBlockedCount: this._permanentlyBlockedPaths.size,
                trackedPaths: this._pathChangeHistory.size,
            },
            overrides: ADAPTIVE_TUNING.getOverrides().length,
            overridesCount: ADAPTIVE_TUNING.getOverrides().length,
            budgetPolicy: {
                proposals: this._budgetPolicyProposals,
                applications: this._budgetPolicyApplications,
                minIntensity: BUDGET_POLICY_MIN_INTENSITY,
                targetMode: BUDGET_POLICY_TARGET_MODE,
                overrideMs: BUDGET_POLICY_OVERRIDE_MS,
            },
            skipDeliberation: {
                lastActive: this._lastSkipDeliberationActive,
                count: this._skipDeliberationCount,
            },
            deliberationStarvation: {
                count: this._deliberationStarvationCount,
                lastAt: this._lastDeliberationStarvationAt,
                thresholdMs: DELIBERATION_STARVATION_THRESHOLD_MS,
                active: deliberationStarvationActive,
                msSinceLastNonSkip: now - this._lastNonSkipDeliberationAt,
            },
            stakesStarvation: {
                detected: this._stakesStarvationDetected,
                firstSeenAt: this._stakesStarvationFirstSeenAt,
                thresholdProposals: this._stakesThresholdProposals,
                thresholdPath: STAKES_THRESHOLD_PATH,
            },
            // ============================================================
            // [V6.9] ACTIVIDAD DE IDENTIDAD (FIX BUG #7)
            // ============================================================
            identityActivity: {
                totalMentalActs,
                mentalActivity: +this._lastMentalActivity.toFixed(3),
                activityFactor: +this._lastActivityFactor.toFixed(3),
                fullActivityAt: IDENTITY_FULL_ACTIVITY_AT,
                latentFactor: IDENTITY_LATENT_FACTOR,
            },
        };
    }

    getSnapshot() { return this._lastRead; }

    getSnapshots(limit = 50) {
        const safeLimit = Math.max(1, Math.min(200, limit));
        return this.snapshots.slice(-safeLimit);
    }

    getRecentActions(limit = 20) {
        const safeLimit = Math.max(1, Math.min(100, limit));
        return this.selfState.recentActions.slice(-safeLimit);
    }

    getNarrativeText() { return this.getNarrative(); }

    getDecisions(limit = 20) {
        const safeLimit = Math.max(1, Math.min(100, limit));
        return this.selfState.decisions.slice(-safeLimit);
    }

    getIntrospection() {
        return {
            observations: this.selfState.introspection.observations.slice(-10),
            loops: this.selfState.introspection.loops.slice(-10),
            conflicts: this.selfState.introspection.conflicts.slice(-10),
            incoherences: this.selfState.introspection.incoherences.slice(-10),
        };
    }

    getSelfModel() {
        const model = this.selfState.selfModel;
        return {
            initialized: model.initialized,
            globalSurprise: model.globalSurprise,
            globalAccuracy: model.globalAccuracy,
            topSurprises: Object.entries(model.surprises)
                .sort((a, b) => b[1].surprise - a[1].surprise)
                .slice(0, 10)
                .map(([key, s]) => ({ key, ...s })),
            trackedCount: Object.keys(model.modules).length,
        };
    }

    // ============================================================
    // EXPORT / IMPORT
    // ============================================================
    exportState() {
        let adaptiveTuningDump = null;
        try {
            adaptiveTuningDump = ADAPTIVE_TUNING.export();
        } catch (err) {
            if (process.env.NODE_ENV !== 'production') {
                systemCore.logSystem(`⚠️ exportState adaptTuning: ${err.message}`, 'warning');
            }
        }

        return {
            version: SELF_STATE_VERSION,
            bornAt: this.selfState.bornAt,
            totalCycles: this.selfState.totalCycles,
            totalSnapshots: this.selfState.totalSnapshots,
            totalActions: this.selfState.totalActions,
            totalRejectedActions: this.selfState.totalRejectedActions,
            totalDecisions: this.selfState.totalDecisions,
            totalRegrets: this.selfState.totalRegrets,
            totalDeliberations: this.selfState.totalDeliberations,
            successfulDeliberations: this.selfState.successfulDeliberations,
            failedDeliberations: this.selfState.failedDeliberations,
            deliberationsByMode: { ...this.selfState.deliberationsByMode },
            coherence: this.selfState.coherence,
            selfIntensity: this.selfState.selfIntensity,
            selfAwareness: this.selfState.selfAwareness,
            mood: this.selfState.mood,
            dominantDrive: this.selfState.dominantDrive,
            selfModel: {
                initialized: this.selfState.selfModel.initialized,
                modules: this.selfState.selfModel.modules,
                globalSurprise: this.selfState.selfModel.globalSurprise,
                globalAccuracy: this.selfState.selfModel.globalAccuracy,
            },
            narrative: {
                chapters: this.selfState.narrative.chapters,
                currentChapter: this.selfState.narrative.currentChapter,
                beliefs: Array.from(this.selfState.narrative.beliefs.entries()),
                openQuestions: this.selfState.narrative.openQuestions,
                events: this.selfState.narrative.events.slice(-100),
            },
            introspection: {
                observations: this.selfState.introspection.observations.slice(-20),
                loops: this.selfState.introspection.loops.slice(-20),
                conflicts: this.selfState.introspection.conflicts.slice(-20),
                incoherences: this.selfState.introspection.incoherences.slice(-20),
            },
            decisions: this.selfState.decisions.slice(-50),
            selfModifications: this.selfState.selfModifications.slice(-30),
            recentDeliberations: this.selfState.recentDeliberations.slice(-20),
            antiOscillation: {
                pathChangeHistory: Array.from(this._pathChangeHistory.entries()).map(([k, v]) => [k, v]),
                pathBlockedUntil: Array.from(this._pathBlockedUntil.entries()),
                permanentlyBlockedPaths: Array.from(this._permanentlyBlockedPaths),
                permanentlyBlockedReason: Array.from(this._permanentlyBlockedReason.entries()),
                noiseLimitReachedCount: this._noiseLimitReachedCount,
                tuningBlockedCount: this._tuningBlockedCount,
                blockedAttemptsCount: this._blockedAttemptsCount,
            },
            rejectionTracking: {
                rejectedActionsByType: Array.from(this._rejectedActionsByType.entries()),
                actionDispatchesByType: Array.from(this._actionDispatchesByType.entries()),
            },
            desperateThresholdActivations: this._desperateThresholdActivations,
            budgetPolicyProposals: this._budgetPolicyProposals,
            budgetPolicyApplications: this._budgetPolicyApplications,
            skipDeliberationCount: this._skipDeliberationCount,
            lastSkipDeliberationActive: this._lastSkipDeliberationActive,
            lastNonSkipDeliberationAt: this._lastNonSkipDeliberationAt,
            deliberationStarvationCount: this._deliberationStarvationCount,
            lastDeliberationStarvationAt: this._lastDeliberationStarvationAt,
            stakesStarvationDetected: this._stakesStarvationDetected,
            stakesStarvationFirstSeenAt: this._stakesStarvationFirstSeenAt,
            stakesThresholdProposals: this._stakesThresholdProposals,
            // [V6.9]
            lastMentalActivity: this._lastMentalActivity,
            lastActivityFactor: this._lastActivityFactor,
            adaptiveTuning: adaptiveTuningDump,
        };
    }

    importState(data) {
        if (!data || data.version !== SELF_STATE_VERSION) return false;

        try {
            this.selfState.bornAt = data.bornAt || Date.now();
            this.selfState.totalCycles = data.totalCycles || 0;
            this.selfState.totalSnapshots = data.totalSnapshots || 0;
            this.selfState.totalActions = data.totalActions || 0;
            this.selfState.totalRejectedActions = data.totalRejectedActions || 0;
            this.selfState.totalDecisions = data.totalDecisions || 0;
            this.selfState.totalRegrets = data.totalRegrets || 0;
            this.selfState.totalDeliberations = data.totalDeliberations || 0;
            this.selfState.successfulDeliberations = data.successfulDeliberations || 0;
            this.selfState.failedDeliberations = data.failedDeliberations || 0;
            this.selfState.deliberationsByMode = data.deliberationsByMode || {
                quick: 0, deep: 0, analogic: 0, creative: 0,
            };
            this.selfState.coherence = data.coherence ?? 0.5;
            this.selfState.selfIntensity = data.selfIntensity ?? 0.0;
            this.selfState.selfAwareness = data.selfAwareness ?? 0.0;
            this.selfState.mood = data.mood || 'neutral';
            this.selfState.dominantDrive = data.dominantDrive || 'curiosidad';

            if (data.selfModel) {
                this.selfState.selfModel = {
                    initialized: data.selfModel.initialized ?? false,
                    modules: data.selfModel.modules || {},
                    predictions: {},
                    surprises: {},
                    globalSurprise: data.selfModel.globalSurprise ?? 0,
                    globalAccuracy: data.selfModel.globalAccuracy ?? 0.5,
                };
            }

            if (data.narrative) {
                this.selfState.narrative = {
                    chapters: data.narrative.chapters || [],
                    currentChapter: data.narrative.currentChapter || null,
                    beliefs: new Map(data.narrative.beliefs || []),
                    openQuestions: data.narrative.openQuestions || [],
                    events: data.narrative.events || [],
                };
            }

            if (data.introspection) {
                this.selfState.introspection = {
                    observations: data.introspection.observations || [],
                    loops: data.introspection.loops || [],
                    conflicts: data.introspection.conflicts || [],
                    incoherences: data.introspection.incoherences || [],
                };
            }

            this.selfState.decisions = data.decisions || [];
            this.selfState.selfModifications = data.selfModifications || [];
            this.selfState.recentDeliberations = data.recentDeliberations || [];

            if (data.antiOscillation) {
                if (Array.isArray(data.antiOscillation.pathChangeHistory)) {
                    this._pathChangeHistory = new Map(
                        data.antiOscillation.pathChangeHistory
                    );
                }
                if (Array.isArray(data.antiOscillation.pathBlockedUntil)) {
                    this._pathBlockedUntil = new Map(
                        data.antiOscillation.pathBlockedUntil
                    );
                }
                if (Array.isArray(data.antiOscillation.permanentlyBlockedPaths)) {
                    this._permanentlyBlockedPaths = new Set(
                        data.antiOscillation.permanentlyBlockedPaths
                    );
                }
                if (Array.isArray(data.antiOscillation.permanentlyBlockedReason)) {
                    this._permanentlyBlockedReason = new Map(
                        data.antiOscillation.permanentlyBlockedReason
                    );
                }
                this._noiseLimitReachedCount = data.antiOscillation.noiseLimitReachedCount || 0;
                this._tuningBlockedCount = data.antiOscillation.tuningBlockedCount || 0;
                this._blockedAttemptsCount = data.antiOscillation.blockedAttemptsCount || 0;
            }

            if (data.rejectionTracking) {
                if (Array.isArray(data.rejectionTracking.rejectedActionsByType)) {
                    this._rejectedActionsByType = new Map(
                        data.rejectionTracking.rejectedActionsByType
                    );
                }
                if (Array.isArray(data.rejectionTracking.actionDispatchesByType)) {
                    this._actionDispatchesByType = new Map(
                        data.rejectionTracking.actionDispatchesByType
                    );
                }
            }

            if (typeof data.desperateThresholdActivations === 'number') {
                this._desperateThresholdActivations = data.desperateThresholdActivations;
            }

            if (typeof data.budgetPolicyProposals === 'number') {
                this._budgetPolicyProposals = data.budgetPolicyProposals;
            }
            if (typeof data.budgetPolicyApplications === 'number') {
                this._budgetPolicyApplications = data.budgetPolicyApplications;
            }

            if (typeof data.skipDeliberationCount === 'number') {
                this._skipDeliberationCount = data.skipDeliberationCount;
            }
            if (typeof data.lastSkipDeliberationActive === 'boolean') {
                this._lastSkipDeliberationActive = data.lastSkipDeliberationActive;
            }

            if (typeof data.lastNonSkipDeliberationAt === 'number') {
                this._lastNonSkipDeliberationAt = data.lastNonSkipDeliberationAt;
            }
            if (typeof data.deliberationStarvationCount === 'number') {
                this._deliberationStarvationCount = data.deliberationStarvationCount;
            }
            if (typeof data.lastDeliberationStarvationAt === 'number') {
                this._lastDeliberationStarvationAt = data.lastDeliberationStarvationAt;
            }
            if (typeof data.stakesStarvationDetected === 'boolean') {
                this._stakesStarvationDetected = data.stakesStarvationDetected;
            }
            if (typeof data.stakesStarvationFirstSeenAt === 'number') {
                this._stakesStarvationFirstSeenAt = data.stakesStarvationFirstSeenAt;
            }
            if (typeof data.stakesThresholdProposals === 'number') {
                this._stakesThresholdProposals = data.stakesThresholdProposals;
            }

            // [V6.9]
            if (typeof data.lastMentalActivity === 'number') {
                this._lastMentalActivity = data.lastMentalActivity;
            }
            if (typeof data.lastActivityFactor === 'number') {
                this._lastActivityFactor = data.lastActivityFactor;
            }

            if (data.adaptiveTuning) {
                try {
                    ADAPTIVE_TUNING.import(data.adaptiveTuning);
                } catch (err) {
                    if (process.env.NODE_ENV !== 'production') {
                        systemCore.logSystem(`⚠️ importState adaptTuning: ${err.message}`, 'warning');
                    }
                }
            }

            return true;
        } catch (err) {
            systemCore.logSystem(`❌ SelfCore.importState: ${err.message}`, 'error');
            return false;
        }
    }

    reset() {
        this.snapshots = [];
        this._lastRead = null;
        this.selfState.totalCycles = 0;
        this.selfState.totalSnapshots = 0;
        this.selfState.totalActions = 0;
        this.selfState.totalRejectedActions = 0;
        this.selfState.totalDecisions = 0;
        this.selfState.totalRegrets = 0;
        this.selfState.totalDeliberations = 0;
        this.selfState.successfulDeliberations = 0;
        this.selfState.failedDeliberations = 0;
        this.selfState.deliberationsByMode = { quick: 0, deep: 0, analogic: 0, creative: 0 };
        this.selfState.coherence = 0.5;
        this.selfState.selfIntensity = 0.0;
        this.selfState.selfAwareness = 0.0;
        this.selfState.mood = 'neutral';
        this.selfState.dominantDrive = 'curiosidad';
        this.selfState.recentActions = [];
        this.selfState.selfModel = {
            initialized: false, modules: {}, predictions: {}, surprises: {},
            globalSurprise: 0, globalAccuracy: 0.5,
        };
        this.selfState.narrative = {
            chapters: [], currentChapter: null,
            beliefs: new Map(), openQuestions: [], events: [],
        };
        this.selfState.introspection = {
            loops: [], conflicts: [], incoherences: [], observations: [],
        };
        this.selfState.selfModifications = [];
        this.selfState.decisions = [];
        this.selfState.pendingDecisions = [];
        this.selfState.recentDeliberations = [];
        this._actionsThisMinute = 0;
        this._deliberationsThisMinute = 0;
        this._failedDeliberationsThisMinute = 0;
        this._minuteStart = Date.now();
        this._lastSelfCorePersistAt = 0;
        this._lastExternalDeliberationAt = 0;
        this._lastFailedDeliberationAt = 0;
        this._pathChangeHistory.clear();
        this._pathBlockedUntil.clear();
        this._permanentlyBlockedPaths.clear();
        this._permanentlyBlockedReason.clear();
        this._tuningBlockedCount = 0;
        this._noiseLimitReachedCount = 0;
        this._blockedAttemptsCount = 0;
        this._rejectedActionsByType.clear();
        this._actionDispatchesByType.clear();
        this._lastRejectionLogAt.clear();
        this._desperateThresholdActivations = 0;
        this._budgetPolicyProposals = 0;
        this._budgetPolicyApplications = 0;
        this._lastSkipDeliberationActive = false;
        this._skipDeliberationCount = 0;
        this._lastNonSkipDeliberationAt = Date.now();
        this._deliberationStarvationCount = 0;
        this._lastDeliberationStarvationAt = 0;
        this._stakesStarvationDetected = false;
        this._stakesStarvationFirstSeenAt = 0;
        this._stakesThresholdProposals = 0;
        this._lastStakesStarvationLogAt = 0;
        // [V6.9]
        this._lastMentalActivity = 0;
        this._lastActivityFactor = IDENTITY_LATENT_FACTOR;
        this._startChapter();
    }
}

export const selfCore = new SelfCore();
