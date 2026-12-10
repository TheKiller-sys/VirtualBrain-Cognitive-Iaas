// src/core/SystemCore.js
// V7.7.6 — FIX BUG #2 (flush timeout mata conversation), FIX BUG #3
//          (SAL/CWM/WM2 en REM), FIX BUG #6 (inhibición REM proporcional).
//
// CAMBIOS V7.7.6 (sobre V7.7.5):
//   - [FIX BUG #2] `_doFlush()` reordenado y con budget POR-FLUSH.
//     Antes: `_doFlush` ejecutaba 10 flushes SECUENCIALES dentro de un
//     `Promise.race` global de 1500ms. Si `_flushModuleQueues` (hasta
//     100 ops en batches de 20) tardaba >1.4s, `_flushConversationModule`
//     NUNCA se ejecutaba. Resultado observado: `conversation.pendingMessages`
//     crecía de 5 → 12 → 18 sin vaciarse nunca, y `memory.episodica: 0`
//     porque los turnos nunca llegaban a DB → nunca se consolidaban.
//     Ahora:
//       · `_flushConversationModule` corre PRIMERO (flujo crítico de chat).
//       · Cada flush individual tiene su propio timeout (300ms).
//       · Los flushes independientes (neural, selfcore, memory, agents,
//         peers, predictive, consciousness, internalAI) corren en
//         `Promise.allSettled` (paralelo).
//       · `_flushModuleQueues` corre con budget de 800ms (necesita más).
//     Resultado: conversation SIEMPRE se ejecuta; el timeout global ya
//     no mata el flujo de chat.
//   - [FIX BUG #3] `_processSleepRecovery()` ahora ejecuta SAL, CWM y WM2
//     durante `sueño_rem` (y en `dormido` con menor ritmo). Antes, la
//     capa simbólica quedaba congelada en sueño: `SAL.symbolsCount`,
//     `SAL.rulesCount`, `CWM.edgesCount` no cambiaban durante 66 min
//     mientras el sustrato neural acumulaba +890k synapses. En
//     neurociencia real, durante REM el hipocampo y cortex asociativo
//     siguen activos (consolidación). SAL observa estado, CWM actualiza
//     causalidad, WM2 mantiene bindings. Se ejecutan a ritmo reducido
//     (25-50% del normal) para no consumir budget.
//   - [FIX BUG #6] Inhibición REM proporcional en `_processSleepRecovery`.
//     Antes: `inhibitoryCurrent = -2.5 * (1 - neuralDamp)` FIJO por
//     población. 19 poblaciones × -1.75 = -33.25 por tick durante REM.
//     El sustrato caía a <0.0005 spikes/tick, disparaba rescate (+1.0
//     × 19), subía a 0.0349 (5x vigilia), SleepSystem volvía a inyectar
//     -1.75. Ciclo repetido 317 veces en 66 min (~9.6 oscilaciones/min).
//     Ahora: control PROPORCIONAL. Si meanSpikeRate > target, corriente
//     positiva (frena); si < target, corriente negativa (acelera). Gain
//     tuneable (`sleep.neuralProportionalGain` default 20). Clamp ±0.5
//     para no saturar. Resultado: sustrato se mantiene cerca del target
//     sin oscilar.
//   - [NUEVO] Constantes `SLEEP_NEURAL_TARGET_RATE` por fase.
//   - [NUEVO] `metrics.sleepReasoningActivity` con contadores por
//     subsistema (SAL/CWM/WM2).
//   - [NUEVO] `metrics.sleepInhibitionController` con stats del
//     controlador proporcional.
//
// CAMBIOS V7.7.5 (conservados): Homeostasis orgánica integrada.
// CAMBIOS V7.7.4 (conservados): Autonomía conversacional + govern() en
//   sleep + health honesto + flush sin pérdida + slowCascade en sueño
//   + selfcore light.
// CAMBIOS V7.7.3 (conservados): govern() en sleep + neural health
//   honesto + flush sin pérdida.
// CAMBIOS V7.7.2 (conservados): AutonomyModule en initOrder.
// CAMBIOS V7.7.1 (conservados): SAL deadlock roto, watchdog de memoria.

import fs from 'fs';
import { TUNING, tuning } from '../config/tuning.js';
import { internalAI } from '../ai/InternalAI.js';
import { SNNLanguageModel } from '../ai/SNNLanguageModel.js';
import { LangNeuralAutoIngest } from '../ai/LangNeuralAutoIngest.js';
import { MindWanderer } from '../modules/MindWanderer.js';
import { languageNeuralBridge } from '../ai/LanguageNeuralBridge.js';
import { homeostaticController } from '../ai/HomeostaticController.js';
import { selfCore } from './SelfCore.js';
import { eventBus } from './EventBus.js';
import { blackboard } from './Blackboard.js';
import { reasoningTrace } from './ReasoningTrace.js';
import { reasoningCoordinator, _setSystemCoreProvider } from './ReasoningCoordinator.js';
import { stateProjector } from './StateProjector.js';
import { coherenceArbiter } from './CoherenceArbiter.js';
import { yoMotor } from './YoMotor.js';
import { planExecutor } from './PlanExecutor.js';

import NTKinetics from '../modules/NTKinetics.js';
import PacemakerFiring from '../modules/PacemakerFiring.js';
// import '../modules/VolitionalThinking.js'; // auto-registra

// [V7.4.4] Módulos de ubicación
import '../modules/LocationAwareness.js';
import '../modules/LocationCuriosity.js';

// [V7.4.9 — FASE 1+2]
import '../modules/AtmosphericMemory.js';
import '../modules/VolitionEngine.js';

// [V7.7.0 — FASE 3]
import '../modules/Dreamspace.js';

// [V7.7.4] BudgetManager — auto-registrado, pero forzamos import
// para garantizar que está disponible en initOrder.
import '../modules/BudgetManager.js';
import languageSystem from '../modules/LanguageSystem.js';
import { CuriosityEngine } from '../modules/CuriosityEngine.js';
import { LearningIntegrator } from '../modules/LearningIntegrator.js';

// [V7.7.2] AutonomyModule se auto-registra vía import() dinámico
// dentro del propio archivo.

// ============================================================
// HELPERS LOCALES DE CLAMP
// ============================================================
function _clamp01(v, fallback = 0) {
    if (!Number.isFinite(v)) return fallback;
    if (v < 0) return 0;
    if (v > 1) return 1;
    return v;
}

function _clampRange(v, min, max, fallback = min) {
    if (!Number.isFinite(v)) return fallback;
    if (v < min) return min;
    if (v > max) return max;
    return v;
}

const THROTTLE_MAP_MAX_ENTRIES = 500;
const THROTTLE_MAP_EVICTION_MS = 10 * 60 * 1000;

const ABORT_STALE_TRACES_EVERY_N_CYCLES = 50;
const PURGE_PLAN_TRACKING_EVERY_N_CYCLES = 100;

const PERMANENT_PLAN_RETRY_COOLDOWN_MS = 30000;

const INTEGRATION_PHASE_EVERY_N_SLOW_TICKS = 4;

const AUTONOMY_CHECK_IN_EVERY_N_SLOW_TICKS = 30;

const MEMORY_PRESSURE_CHECK_EVERY_N_CYCLES = 500;
const MEMORY_PRESSURE_HEAP_THRESHOLD_MB = 150;

const SLEEP_MEMORY_FORCE_COUNT = {
    'dormido': 2,
    'sueño_profundo': 8,
    'sueño_rem': 4,
};

const SLEEP_MEMORY_QUEUE_MULTIPLIER = {
    'dormido': 1.0,
    'sueño_profundo': 4.0,
    'sueño_rem': 2.0,
};

const SLEEP_MEMORY_FORGET_MULTIPLIER = 0.5;

const CALM_MAINTENANCE_EVERY_N_CYCLES = 120;
const CALM_MIN_CONSOLIDATED_DURATION_MS = 120000;
const CALM_CONSOLIDATION_HISTORY_MAX = 30;

// [FIX 2.3.4] TTL de calma consolidada
const CALM_CONSOLIDATED_DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;  // 4h

// [FIX 2.3.6] Watchdog de auto-deliberación
const AUTO_DELIBERATION_FORCE_MS = 2 * 60 * 60 * 1000;  // 2h

// ============================================================
// [V7.7.6] CONSTANTES DE CONTROL NEURONAL EN SUEÑO
// ============================================================
// Target rates por fase de sueño (spikes/tick). Usados por el
// controlador proporcional de `_processSleepRecovery`.
const SLEEP_NEURAL_TARGET_RATE = Object.freeze({
    'despierto': 0.010,
    'somnoliento': 0.008,
    'dormido': 0.005,
    'sueño_profundo': 0.001,
    'sueño_rem': 0.005,
    'despertando': 0.010,
});

// Gains del controlador proporcional
const SLEEP_NEURAL_GAIN = 20;
const SLEEP_NEURAL_CURRENT_CLAMP = 0.5;

// Ritmo de ejecución de la capa simbólica durante REM
const SLEEP_REM_REASONING_RATE = 0.25;       // 25% del ritmo normal
const SLEEP_LIGHT_REASONING_RATE = 0.10;     // 10% en sueño ligero
const SLEEP_DEEP_REASONING_RATE = 0.05;      // 5% en sueño profundo

// ============================================================
// [V7.7.6] CONSTANTES DE FLUSH POR-FLUSH TIMEOUT
// ============================================================
const FLUSH_DEFAULT_TIMEOUT_MS = 300;
const FLUSH_MODULE_QUEUES_TIMEOUT_MS = 800;
const FLUSH_GLOBAL_TIMEOUT_MS = 1500;

// ============================================================
// SYSTEMCORE V7.7.6
// ============================================================
export class SystemCore {
    constructor() {
        this.modules = new Map();
        this.isRunning = false;
        this.autoEvolution = true;
        this.characterConfig = null;

        this.internalAI = internalAI;
        this.neuralArchitect = internalAI.neuralArchitect;
        // [SNN-LM V1.0] Modelo de lenguaje sobre spikes
        try {
            if (this.neuralArchitect && this.neuralArchitect.substrate && !this.snnLanguageModel) {
                this.snnLanguageModel = new SNNLanguageModel({
                    architect: this.neuralArchitect,
                    substrate: this.neuralArchitect.substrate,
                });
                this.modules.set('snnLanguageModel', this.snnLanguageModel);
                console.log('🧠 SNNLanguageModel registrado (arquitecto=' + !!this.neuralArchitect + ', substrate=' + !!this.neuralArchitect.substrate + ')');
            }
        } catch (e) {
            console.warn('⚠️  SNNLanguageModel no se pudo instanciar:', e.message);
        }

                    // [FIX AUTOSTART v2] LangNeuralAutoIngest en el segundo bloque,
                    // donde neuralArchitect ya existe. Bloque separado del SNN.
                    try {
                        if (!this.langNeuralAutoIngest) {
                            this.langNeuralAutoIngest = new LangNeuralAutoIngest({
                                bridge: languageNeuralBridge,
                            });
                            this.modules.set('langNeuralAutoIngest', this.langNeuralAutoIngest);
                            console.log('📚 LangNeuralAutoIngest registrado (post-initializeSystem)');
                        }
                    } catch (e) {
                        console.warn('⚠️  LangNeuralAutoIngest no se pudo instanciar (post-init):', e.message);
                    }

                    if (this.langNeuralAutoIngest && !this._langAutoStarted) {
                        this._langAutoStarted = true;
                        setImmediate(async () => {
                            const log = (msg) => console.log('[LangNeuralAutoIngest] ' + msg);
                            const warn = (msg) => console.warn('[LangNeuralAutoIngest] ⚠️ ' + msg);
                            try {
                                log('auto-start: iniciando bootstrap');
                                try {
                                    const ck = await this.langNeuralAutoIngest.loadCheckpoint();
                                    log('checkpoint: ' + JSON.stringify(ck));
                                } catch (e) {
                                    warn('loadCheckpoint falló: ' + e.message);
                                }
                                try {
                                    const r = { ok: true, skipped: true }; // bootstrap desactivado (safe)
                                    log('bootstrap completado: ' + JSON.stringify(r));
                                } catch (e) {
                                    warn('bootstrap falló: ' + e.message);
                                }
                                try {
                                    const saved = await this.langNeuralAutoIngest.saveCheckpoint();
                                    log('checkpoint guardado: ' + JSON.stringify(saved));
                                } catch (e) {
                                    warn('saveCheckpoint falló: ' + e.message);
                                }
                                try {
                                    if (typeof this.langNeuralAutoIngest.startWatching === 'function') {
                                        // // // this.langNeuralAutoIngest.startWatching(30000); // DESACTIVADO // DESACTIVADO  // DESACTIVADO POR ALTA CARGA DE CPU
                                        log('watcher continuo arrancado (30s)');
                                    }
                                } catch (e) {
                                    warn('startWatching falló: ' + e.message);
                                }
                            } catch (e) {
                                warn('auto-start error: ' + (e && e.message ? e.message : String(e)));
                            }
                        });
                    }

        // [LangNeuralAutoIngest V1.0] Ingesta automática del corpus al bridge
        // [FIX AUTOSTART v2] Bloque separado, fuera del if del SNN.
        try {
            if (!this.langNeuralAutoIngest) {
                this.langNeuralAutoIngest = new LangNeuralAutoIngest({
                    bridge: languageNeuralBridge,
                });
                this.modules.set('langNeuralAutoIngest', this.langNeuralAutoIngest);
                console.log('📚 LangNeuralAutoIngest registrado');
            }
        } catch (e) {
            console.warn('⚠️  LangNeuralAutoIngest no se pudo instanciar:', e.message);
        }

        // [FIX AUTOSTART v2] Arrancar bootstrap fuera del if, con flag por proceso.
        if (this.langNeuralAutoIngest && !this._langAutoStarted) {
            this._langAutoStarted = true;
            setImmediate(async () => {
                const log = (msg) => console.log('[LangNeuralAutoIngest] ' + msg);
                const warn = (msg) => console.warn('[LangNeuralAutoIngest] ⚠️ ' + msg);
                try {
                    log('auto-start: iniciando bootstrap');
                    try {
                        const ck = await this.langNeuralAutoIngest.loadCheckpoint();
                        log('checkpoint: ' + JSON.stringify(ck));
                    } catch (e) {
                        warn('loadCheckpoint falló: ' + e.message);
                    }
                    try {
                        const r = { ok: true, skipped: true }; // bootstrap desactivado (safe)
                        log('bootstrap completado: ' + JSON.stringify(r));
                    } catch (e) {
                        warn('bootstrap falló: ' + e.message);
                    }
                    try {
                        const saved = await this.langNeuralAutoIngest.saveCheckpoint();
                        log('checkpoint guardado: ' + JSON.stringify(saved));
                    } catch (e) {
                        warn('saveCheckpoint falló: ' + e.message);
                    }
                    try {
                        if (typeof this.langNeuralAutoIngest.startWatching === 'function') {
                            // // // this.langNeuralAutoIngest.startWatching(30000); // DESACTIVADO // DESACTIVADO  // DESACTIVADO POR ALTA CARGA DE CPU
                            log('watcher continuo arrancado (30s)');
                        }
                    } catch (e) {
                        warn('startWatching falló: ' + e.message);
                    }
                } catch (e) {
                    warn('auto-start error: ' + (e && e.message ? e.message : String(e)));
                }
            });
        }

        this.neuralSubstrate = null;

        this.selfCore = selfCore;
        this.homeostaticController = homeostaticController;

        this.eventBus = eventBus;
        this.blackboard = blackboard;
        this.reasoningTrace = reasoningTrace;
        this.reasoningCoordinator = reasoningCoordinator;

        this.stateProjector = stateProjector;
        this.coherenceArbiter = coherenceArbiter;

        this.yoMotor = yoMotor;
        this.planExecutor = planExecutor;

        this.systemTime = 0;
        this.cycleCount = 0;
        this.slowCycleCount = 0;
        this._lastSlowTickAt = 0;
        this._bootedAt = Date.now();

        this.eventListeners = [];
        this.eventHistory = [];

        this._triggerEventTypes = new Set();

        this.database = null;

        this._pendingPersists = new Map();
        this._lastPersistFlushAt = Date.now();
        this._persistFlushIntervalMs = tuning('persistFlushInterval', 15) * 1000;

        this._isFlushing = false;
        this._flushAgainRequested = false;
        this._flushStartCount = 0;
        this._flushSkipCount = 0;

        this._moduleQueuesFlushInFlight = false;
        this._flushModuleQueuesSkipCount = 0;

        this._lastSelfCorePersistAt = 0;
        this._selfCorePersistIntervalMs = 60000;

        this._stateCache = null;
        this._stateCacheAt = 0;
        this._stateCacheTTL = tuning('stateCacheTTL', 150);

        this.coreConfig = {
            updateFrequency: tuning('updateHz', 4),
            slowTickFrequency: tuning('slowTickHz', 0.5),
            maxCycleHistory: tuning('maxCycleHistory', 1000),
            emergencyThreshold: tuning('emergencyThreshold', 0.8),
            homeostasisRate: tuning('homeostasisRate', 0.05),
            consciousnessThreshold: tuning('consciousnessThreshold', 0.15),
            neuralReadoutEnabled: tuning('neural.moduleReadout.enabled', true),
            neuralReadoutGain: tuning('neural.moduleReadout.rateToStateGain', 20),
        };

        this.systemState = {
            stability: 1.0,
            integrity: 1.0,
            performance: 1.0,
            emergency: false,
            consciousnessLevel: 0.0,
            lastCriticalEvent: null,
            inhibitionGain: 1.0,
            arousal: 0.5,
            dmnActive: false,
            ignitionActive: false,
            neuralHealth: 0.0,
            neuralMeanRate: 0.0,
            neuralEIBalance: 0.5,
            neuralOscillation: 'alpha',
            neuralNeurons: 0,
            neuralSynapses: 0,
        };

        this.cycleHistory = [];

        this.humanParameters = {
            learningRate: 0.15,
            neuroplasticity: 0.8,
            consciousnessGrowth: 0.01,
        };

        this.statistics = {
            stabilityHistory: [],
            performanceHistory: [],
            emotionalStability: [],
            cognitiveEfficiency: [],
            consciousnessLevels: [],
            neuralRates: [],
            neuralEIBalance: [],
        };

        this.alerts = {
            thresholds: {
                critical: { ...TUNING.alerts.critical },
                warning: { ...TUNING.alerts.warning },
            },
            history: [],
            activeAlerts: [],
        };

        // ============================================================
        // [FIX 2.3.7] budgetManager añadido justo después de metabolism
        // [V7.7.5] homeostaticController añadido tras reasoningCoordinator
        // ============================================================
        this.initOrder = [
            'eventBus', 'blackboard', 'blackboardObserver',
            'reasoningTrace', 'reasoningCoordinator',
            'homeostaticController',
            'environment', 'personality', 'biochemical', 'emotional',
            'cognitive', 'memory', 'motivation', 'sleep', 'motor', 'control',
            'predictive', 'inhibitory', 'consciousness',
            'initiative',
            'stakes', 'continuity', 'coreValues', 'finitude',
            'bodySchema', 'identityInference', 'actionLedger', 'refusalSystem',
            'selfOpacity', 'otherModel', 'memoryRevision', 'subjectiveTime',
            'metabolism', 'budgetManager', 'coherencePressure', 'sacrificeEconomy',
            'architecturalMutator',
            'regretSystem', 'playSystem', 'ritualSystem',
            'recognitionSystem', 'communityProtocol',
            'yoPersistence', 'communityBridge',
            'internalVoice',
            'apiControlCenter',
            'userReasoner',
            'autonomy',
            'locationAwareness',
            'locationCuriosity',
            'SAL', 'WM2', 'CWM', 'HP', 'VC', 'AR', 'ML',
            'atmosphericMemory',
            'volitionEngine',
            'dreamspace',
            'selfcore',
            'stateProjector', 'coherenceArbiter',
            'yoMotor', 'planExecutor',
        ];

        this._emergencyRetries = 0;
        this._emergencyTimeouts = new Set();
        this._emergencyStartedAt = null;
        this._emergencyForceExitTimer = null;
        this._emergencyMaxDurationMs = tuning('emergencyMaxDurationMs', 45000);
        this._emergencyHistory = [];
        this._maxEmergencyHistory = 50;

        this._noiseEnabled = tuning('selfModulation.injectNoise', true);

        this._lastNeuralReadoutAt = 0;
        this._neuralReadoutIntervalMs = 100;
        this._lastNeuralFeedbackAt = 0;

        this._reasoningSubsystemsRegistered = false;

        this._autoInvocationsAttempted = 0;
        this._autoInvocationsSucceeded = 0;
        this._lastAutoInvokeAt = 0;

        this._countersRestoredAt = null;
        this._countersRestoredFrom = null;
        this._countersRestoreAttempts = 0;

        this._lastCriticalLogAt = new Map();
        this._lastModuleEmergencyAt = new Map();
        this._lastQueueByModule = new Map();

        this._moduleSubscriptions = new Map();
        this._subscribedModules = new Set();

        this._lastThrottleMapPruneAt = 0;
        this._lastMemoryPressureCheckAt = 0;

        this._clampCounts = {
            stability: 0, integrity: 0, performance: 0, consciousnessLevel: 0,
            arousal: 0, inhibitionGain: 0, neuralHealth: 0, neuralEIBalance: 0, neuralMeanRate: 0,
        };

        this._planExecFixCounts = {
            plansRemovedOnSuccess: 0,
            plansRemovedOnFailure: 0,
            plansRemovedOnNull: 0,
            plansRemovedOnException: 0,
            permanentGoalsKeptInActive: 0,
            permanentGoalsSkippedOnNull: 0,
            permanentGoalsSkippedOnFailure: 0,
            trivialPlansAbandoned: 0,
        };

        this._oomFixCounts = {
            staleTraceForceCount: 0,
            staleTraceLastCount: 0,
            planTrackingPurgeCount: 0,
            planTrackingLastPurgedFailures: 0,
            planTrackingLastPurgedSignatures: 0,
        };

        this._sleepRecoveryCycles = 0;
        this._lastSleepState = 'despierto';

        this._sleepStateSyncCount = 0;
        this._sleepStateMismatchesDetected = 0;

        this._sleepMemoryEnabled = true;
        this._sleepMemoryConsolidations = 0;
        this._sleepMemoryLastCycle = 0;
        this._sleepMemoryByPhase = {
            'dormido': 0,
            'sueño_profundo': 0,
            'sueño_rem': 0,
        };

        this._sleepGovernCalls = 0;
        this._sleepGovernErrors = 0;

        // [FIX 2.3.3] Contadores de slowCascade en sueño
        this._sleepSlowCascadeCalls = 0;
        this._sleepSlowCascadeErrors = 0;

        // [FIX 4.1.1] Contadores de selfcore light
        this._sleepSelfCoreLightCalls = 0;
        this._sleepSelfCoreLightErrors = 0;

        // ============================================================
        // [V7.7.6] FIX BUG #3 — Actividad de razonamiento en sueño
        // ============================================================
        this._sleepReasoningActivity = {
            SAL: { calls: 0, errors: 0 },
            CWM: { calls: 0, errors: 0 },
            WM2: { calls: 0, errors: 0 },
            skippedByPhase: { dormido: 0, sueño_profundo: 0, sueño_rem: 0 },
        };

        // ============================================================
        // [V7.7.6] FIX BUG #6 — Controlador proporcional neural
        // ============================================================
        this._sleepInhibitionController = {
            ticks: 0,
            correctionsPositive: 0,
            correctionsNegative: 0,
            correctionsNeutral: 0,
            clamped: 0,
            lastCurrent: 0,
            lastTargetRate: 0,
            lastObservedRate: 0,
        };

        // ============================================================
        // [V7.7.6] FIX BUG #2 — Diagnóstico de flush
        // ============================================================
        this._flushDiagnostics = {
            conversationExecuted: 0,
            conversationSkipped: 0,
            perFlushTimeouts: 0,
            parallelBatchRuns: 0,
            lastConversationMs: 0,
            lastModuleQueuesMs: 0,
        };

        this._integrationCycles = 0;
        this._integrationStats = {
            salRulesApplied: 0,
            contradictionsResolved: 0,
            analogiesUsed: 0,
            wm2BindingsCreated: 0,
            regretRestrictionsChecked: 0,
        };

        this._trivialPlanCounts = new Map();

        this._calmConsolidatedActive = false;
        this._calmConsolidatedSinceMs = null;
        this._calmConsolidatedCycles = 0;
        this._totalMinutesSystemInCalm = 0;
        this._calmConsolidationEntrances = 0;
        this._calmConsolidationExits = 0;
        this._calmConsolidationTotalMs = 0;
        this._calmConsolidationHistory = [];
        this._calmConsolidationHistoryMax = CALM_CONSOLIDATION_HISTORY_MAX;
        this._lastCalmCheckAt = 0;
        this._lastCalmReinforcementAt = 0;
        this._calmReinforcementCount = 0;
        this._calmModuleDivergences = 0;
        // [FIX 2.3.4]
        this._calmConsolidatedTtlExits = 0;

        this._autonomyBroadcasterWired = false;
        this._autonomyBroadcasterEvents = 0;
        this._autonomyCheckInTicks = 0;
        this._autonomyCheckInErrors = 0;

        this._memoryPressureCleanups = 0;
        this._lastMemoryPressureCleanupAt = 0;

        this._lastCoherenceForConsciousness = null;

        this._neuralHealthDegradedCount = 0;

        // [FIX 2.3.5] Contadores de flush de conversación
        this._conversationFlushAttempts = 0;
        this._conversationFlushSaved = 0;
        this._conversationFlushErrors = 0;

        // [FIX 2.3.6] Contador de deliberaciones forzadas por watchdog
        this._forcedDeliberations = 0;

        this.initializeCore();
    }

    initializeCore() {
        console.log(
            '⚙️ SystemCore V7.7.6 inicializado ' +
            '(flush conversation primero + SAL/CWM/WM2 en REM + inhibición neural proporcional ' +
            '+ homeostasis orgánica + slowCascade en sueño + selfcore light)'
        );
    }

    // ==================== REGISTRO ====================

    registerModule(name, module) {
        if (this.modules.has(name)) {
            this.logSystem(`⚠️ Módulo duplicado, sobreescribiendo: ${name}`, 'warning');
            this._clearModuleListeners(name);
        }
        this.modules.set(name, module);
        this.logSystem(`Módulo registrado: ${name}`);
        return module;
    }

    setDatabase(database) {
        this.database = database;
        this.logSystem('Base de datos vinculada al núcleo');
    }

    registerReasoningSubsystem(name, instance) {
        if (!this.reasoningCoordinator) return false;
        const ok = this.reasoningCoordinator.registerSubsystem(name, instance);
        if (ok) this.logSystem(`🧠 Subsistema de razonamiento registrado: ${name}`);
        return ok;
    }

    async deliberate(situation, options = {}) {
        if (!this.reasoningCoordinator) return null;
        return this.reasoningCoordinator.deliberate(situation, options);
    }

    getNeuralSignal(name) {
        if (!this.neuralArchitect || typeof this.neuralArchitect.getSignal !== 'function') {
            return null;
        }
        try { return this.neuralArchitect.getSignal(name); }
        catch (_) { return null; }
    }

    getNeuralSignals() {
        if (!this.neuralArchitect || typeof this.neuralArchitect.getBehavioralSignals !== 'function') {
            return {};
        }
        try { return this.neuralArchitect.getBehavioralSignals() || {}; }
        catch (_) { return {}; }
    }

    // ==================== PERSISTENCIA ====================

    queuePersistence(moduleName, fn) {
        if (typeof fn !== 'function') return;

        const now = Date.now();
        const last = this._lastQueueByModule.get(moduleName) || 0;
        if (now - last < 3000) return;
        this._lastQueueByModule.set(moduleName, now);

        if (this._lastQueueByModule.size > THROTTLE_MAP_MAX_ENTRIES) {
            this._pruneThrottleMap(this._lastQueueByModule, 100);
        }

        if (!this._pendingPersists.has(moduleName)) {
            this._pendingPersists.set(moduleName, []);
        }
        const arr = this._pendingPersists.get(moduleName);
        arr.push(fn);
        const cap = tuning('persistBatchCap', 500);
        if (arr.length > cap) arr.splice(0, arr.length - cap);
    }

    async flushPendingPersistence() {
        if (this._isFlushing) {
            this._flushAgainRequested = true;
            this._flushSkipCount++;
            return;
        }
        if (!this.database?.isInitialized) {
            if (this._pendingPersists.size > 0) this._pendingPersists.clear();
            return;
        }
        this._isFlushing = true;
        this._flushStartCount++;
        const t0 = Date.now();

        try {
            await Promise.race([
                this._doFlush(),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('flush timeout (1.5s)')), FLUSH_GLOBAL_TIMEOUT_MS).unref?.()
                ),
            ]);
        } catch (err) {
            this.logSystem(`Flush abortado: ${err.message}`, 'warning');
        } finally {
            this._isFlushing = false;
            this._lastPersistFlushAt = Date.now();
            const elapsed = Date.now() - t0;
            if (elapsed > 1000) {
                this.logSystem(`⚠️ Flush muy lento: ${elapsed}ms`, 'warning');
            } else if (elapsed > 500 && process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(`Flush lento: ${elapsed}ms`, 'system');
            }
            if (this._flushAgainRequested) this._flushAgainRequested = false;
        }
    }

    // ============================================================
    // [V7.7.6 FIX BUG #2] _doFlush REORDENADO CON BUDGET POR-FLUSH
    // ============================================================
    /**
     * Ejecuta los flushes de persistencia.
     *
     * ANTES (V7.7.5 y anteriores):
     *   `_doFlush()` ejecutaba 10 flushes SECUENCIALES dentro de un
     *   `Promise.race` global de 1500ms. Si `_flushModuleQueues` (hasta
     *   100 ops en batches de 20) tardaba >1.4s, `_flushConversationModule`
     *   NUNCA se ejecutaba. Resultado: `conversation.pendingMessages`
     *   crecía indefinidamente (5 → 12 → 18 en 30 min) y `memory.episodica`
     *   quedaba en 0 porque los turnos no llegaban nunca a DB.
     *
     * AHORA:
     *   1. `_flushConversationModule` corre PRIMERO (flujo crítico de chat).
     *   2. Cada flush tiene timeout propio (300ms, salvo moduleQueues 800ms).
     *   3. Flushes independientes corren en `Promise.allSettled` (paralelo).
     *   4. El timeout global solo actúa como red de seguridad, no como
     *      killer del flujo de conversación.
     *
     * Resultado esperado:
     *   · `conversation.pendingMessages` se vacía en cada ciclo de flush.
     *   · `memory.episodica` crece porque los turnos llegan a DB.
     *   · Si un flush individual se cuelga, solo ese se pierde.
     */
    async _doFlush() {
        const runWithTimeout = async (name, fn, timeoutMs) => {
            const t = Date.now();
            try {
                await Promise.race([
                    fn.call(this),
                    new Promise((_, reject) =>
                        setTimeout(() => reject(new Error(`${name} timeout (${timeoutMs}ms)`)), timeoutMs).unref?.()
                    ),
                ]);
                const elapsed = Date.now() - t;
                if (name === 'conversation') {
                    this._flushDiagnostics.lastConversationMs = elapsed;
                    this._flushDiagnostics.conversationExecuted++;
                } else if (name === 'moduleQueues') {
                    this._flushDiagnostics.lastModuleQueuesMs = elapsed;
                }
                if (elapsed > 200 && process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`   · flush ${name}: ${elapsed}ms`, 'system');
                }
                return true;
            } catch (err) {
                this._flushDiagnostics.perFlushTimeouts++;
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`   · flush ${name} falló: ${err.message}`, 'warning');
                }
                return false;
            }
        };

        // ============================================================
        // PASO 1 (CRÍTICO): Conversación — siempre primero
        // ============================================================
        await runWithTimeout(
            'conversation',
            this._flushConversationModule,
            FLUSH_DEFAULT_TIMEOUT_MS
        );

        // ============================================================
        // PASO 2: ModuleQueues (necesita más budget)
        // ============================================================
        await runWithTimeout(
            'moduleQueues',
            this._flushModuleQueues,
            FLUSH_MODULE_QUEUES_TIMEOUT_MS
        );

        // ============================================================
        // PASO 3: Resto en PARALELO (allSettled — no falla en cadena)
        // ============================================================
        this._flushDiagnostics.parallelBatchRuns++;

        await Promise.allSettled([
            runWithTimeout('systemState', this._flushSystemState, FLUSH_DEFAULT_TIMEOUT_MS),
            runWithTimeout('internalAI', this._flushInternalAI, FLUSH_DEFAULT_TIMEOUT_MS),
            runWithTimeout('consciousness', this._flushConsciousness, FLUSH_DEFAULT_TIMEOUT_MS),
            runWithTimeout('predictive', this._flushPredictive, FLUSH_DEFAULT_TIMEOUT_MS),
            runWithTimeout('neural', this._flushNeural, FLUSH_DEFAULT_TIMEOUT_MS),
            runWithTimeout('selfCore', this._flushSelfCore, FLUSH_DEFAULT_TIMEOUT_MS),
            runWithTimeout('memory', this._flushMemoryModule, FLUSH_DEFAULT_TIMEOUT_MS),
            runWithTimeout('agents', this._flushAgentsModule, FLUSH_DEFAULT_TIMEOUT_MS),
            runWithTimeout('peers', this._flushPeersModules, FLUSH_DEFAULT_TIMEOUT_MS),
        ]);
    }

    async _flushSystemState() {
        try {
            await this.database.saveSystemState({
                stability: this.systemState.stability,
                performance: this.systemState.performance,
                consciousnessLevel: this.systemState.consciousnessLevel,
                integrity: this.systemState.integrity,
                emergency: this.systemState.emergency,
                activeAlerts: this.alerts.activeAlerts.length,
                systemTime: this.systemTime,
                cycleCount: this.cycleCount,
            });
        } catch (err) {
            this.logSystem(`Error persistiendo estado: ${err.message}`, 'warning');
        }
    }

    async _flushInternalAI() {
        if (!this.internalAI || tuning('internalAI.persistMonologue', true) === false) return;
        const tasks = [];
        try {
            const thoughts = this.internalAI.drainPendingThoughts();
            for (const t of thoughts) {
                tasks.push(Promise.resolve().then(() => this.database.saveThought(t)).catch(() => {}));
            }
        } catch (_) {}
        try {
            const kgNodes = Array.from(this.internalAI.kg.nodes.values())
                .sort((a, b) => b.weight - a.weight).slice(0, 30);
            if (kgNodes.length > 0) {
                tasks.push(Promise.resolve().then(() => this.database.saveInternalKgNodes(kgNodes)).catch(() => {}));
            }
        } catch (_) {}
        try {
            const kgEdges = Array.from(this.internalAI.kg.edges.values())
                .sort((a, b) => b.weight - a.weight).slice(0, 30);
            if (kgEdges.length > 0) {
                tasks.push(Promise.resolve().then(() => this.database.saveInternalKgEdges(kgEdges)).catch(() => {}));
            }
        } catch (_) {}
        if (tasks.length > 0) await Promise.all(tasks);
    }

    async _flushConsciousness() {
        const consciousness = this.modules.get('consciousness');
        if (!consciousness?.broadcastLog) return;
        try {
            const recentBroadcasts = consciousness.broadcastLog.slice(-10);
            for (const b of recentBroadcasts) {
                if (!b._persisted) {
                    await this.database.saveInternalBroadcast({
                        content: b.content, source: b.source,
                        salience: b.salience, timestamp: b.timestamp,
                    });
                    b._persisted = true;
                }
            }
        } catch (_) {}
    }

    async _flushPredictive() {
        const predictive = this.modules.get('predictive');
        if (!predictive?.rpeHistory) return;
        try {
            const recentRPE = predictive.rpeHistory.slice(-10);
            for (const r of recentRPE) {
                if (!r._persisted) {
                    await this.database.saveInternalRPE(
                        r.rpe, r.rewards?.bio ?? 0, r.expected?.bio ?? 0, this.systemTime
                    );
                    r._persisted = true;
                }
            }
        } catch (_) {}
    }

    async _flushNeural() {
        if (!this.neuralArchitect || !this.database?.isInitialized) return;
        try {
            const neuralState = this.neuralArchitect.getState();
            const neuralActivity = this.neuralArchitect.getPopulationActivity();
            await this.database.saveNeuralSnapshot({
                tick: this.neuralArchitect.substrate?.tick || 0,
                nNeurons: this.neuralArchitect.substrate?.nNeurons || 0,
                nSynapses: this.neuralArchitect.substrate?.nSynapses || 0,
                totalSpikes: this.neuralArchitect.substrate?.totalSpikes || 0,
                meanSpikeRate: neuralState.meanSpikeRate || 0,
                eiBalance: neuralState.excitationInhibitionBalance || 0.5,
                oscillationBand: neuralState.oscillationBand || 'alpha',
                health: neuralState.health || 0,
                sim_time: this.systemTime,
                timestamp: Date.now(),
            });
            await this.database.saveNeuralActivity(neuralActivity, this.systemTime);
        } catch (err) {
            this.logSystem(`Error persistiendo neuronal: ${err.message}`, 'warning');
        }
    }

    async _flushSelfCore() {
        if (!this.selfCore || !this.database?.isInitialized) return;
        if (tuning('selfcore.persistToDb', true) === false) return;
        const now = Date.now();
        if (now - this._lastSelfCorePersistAt < this._selfCorePersistIntervalMs) return;
        this._lastSelfCorePersistAt = now;
        try {
            const state = this.selfCore.exportState();
            const json = JSON.stringify(state);
            if (typeof this.database.saveSnapshot === 'function') {
                await this.database.saveSnapshot('selfcore_state', json, {
                    timestamp: now,
                    simTime: this.systemTime,
                    metadata: {
                        selfIntensity: state.selfIntensity,
                        coherence: state.coherence,
                        totalCycles: state.totalCycles,
                        cycleCount: this.cycleCount,
                        slowCycleCount: this.slowCycleCount,
                        simTime: this.systemTime,
                    },
                });
            }
        } catch (err) {
            this.logSystem(`Error persistiendo SelfCore: ${err.message}`, 'warning');
        }
    }

    async _flushMemoryModule() {
        const mem = this.modules.get('memory');
        if (!mem || typeof mem.forceFlush !== 'function') return;
        try {
            const result = await mem.forceFlush();
            if (result?.saved > 0 && process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(`💾 Memoria flush: ${result.saved} registros`, 'system');
            }
        } catch (err) {
            this.logSystem(`Error flush memoria: ${err.message}`, 'warning');
        }
    }

    // ============================================================
    // [FIX 2.3.5] FLUSH DE CONVERSACIÓN
    // ============================================================
    async _flushConversationModule() {
        const cm = this.modules.get('conversationManager');
        if (!cm) {
            this._flushDiagnostics.conversationSkipped++;
            return;
        }

        let messages = [];
        try {
            if (typeof cm.drainAllPendingMessages === 'function') {
                messages = cm.drainAllPendingMessages();
            } else if (typeof cm.drainPendingMessages === 'function') {
                const sessions = cm.sessions instanceof Map ? [...cm.sessions.keys()] : [];
                for (const sid of sessions) {
                    const batch = cm.drainPendingMessages(sid);
                    if (Array.isArray(batch) && batch.length > 0) {
                        messages.push(...batch);
                    }
                }
            }
        } catch (err) {
            this._conversationFlushErrors++;
            this.logSystem(`Error drenando conversación: ${err.message}`, 'warning');
            return;
        }

        this._conversationFlushAttempts++;

        if (!Array.isArray(messages) || messages.length === 0) return;

        try {
            if (typeof this.database.saveConversationBatch === 'function') {
                await this.database.saveConversationBatch(messages);
                this._conversationFlushSaved += messages.length;
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(
                        `💬 Conversación flush: ${messages.length} turnos persistidos`,
                        'system'
                    );
                }
            } else {
                for (const m of messages) {
                    try { await this.database.saveConversationMessage(m); }
                    catch (_) {}
                }
                this._conversationFlushSaved += messages.length;
            }
        } catch (err) {
            this._conversationFlushErrors++;
            this.logSystem(`Error persistiendo conversación: ${err.message}`, 'warning');
        }
    }

    async _flushAgentsModule() {
        const om = this.modules.get('otherModel');
        if (!om || typeof om.forceFlush !== 'function') return;
        try {
            const result = await om.forceFlush();
            if (result?.saved > 0 && process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(`👥 Agentes flush: ${result.saved} agentes`, 'system');
            }
        } catch (err) {
            this.logSystem(`Error flush agentes: ${err.message}`, 'warning');
        }
    }

    async _flushPeersModules() {
        const rec = this.modules.get('recognitionSystem');
        if (rec && typeof rec.forceFlush === 'function') {
            try {
                Promise.resolve().then(() => rec.forceFlush()).catch(err => {
                    this.logSystem(`Error flush pares: ${err.message}`, 'warning');
                });
            } catch (err) {
                this.logSystem(`Error flush pares: ${err.message}`, 'warning');
            }
        }

        const comm = this.modules.get('communityProtocol');
        if (comm && typeof comm.forceFlush === 'function') {
            try {
                Promise.resolve().then(() => comm.forceFlush()).catch(err => {
                    this.logSystem(`Error flush protocolo: ${err.message}`, 'warning');
                });
            } catch (err) {
                this.logSystem(`Error flush protocolo: ${err.message}`, 'warning');
            }
        }
    }

    // ============================================================
    // [FIX V7.7.3 C] _flushModuleQueues SIN PÉRDIDA DE OPS
    // ============================================================
    async _flushModuleQueues() {
        if (this._moduleQueuesFlushInFlight) {
            this._flushModuleQueuesSkipCount++;
            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    '⏭️ _flushModuleQueues: ya hay un flush en vuelo, saltando',
                    'system'
                );
            }
            return;
        }
        if (this._pendingPersists.size === 0) return;

        this._moduleQueuesFlushInFlight = true;

        try {
            const MAX_OPS_PER_FLUSH = tuning('persistOpsPerFlush', 100);
            const BATCH_SIZE = 20;

            const allOps = [];
            for (const [name, arr] of this._pendingPersists) {
                if (allOps.length >= MAX_OPS_PER_FLUSH) break;
                const room = MAX_OPS_PER_FLUSH - allOps.length;
                if (room <= 0) break;

                const fns = arr.slice(0, Math.min(arr.length, room));
                for (const fn of fns) {
                    allOps.push({ name, fn });
                }
            }

            if (allOps.length === 0) return;

            const remainingBefore = this._pendingPersistCount();
            if (remainingBefore > 200 && process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `⏩ Flush moduleQueues: ${allOps.length} ops tomadas ` +
                    `(quedan ${remainingBefore} en cola)`,
                    'system'
                );
            }

            for (let i = 0; i < allOps.length; i += BATCH_SIZE) {
                const batch = allOps.slice(i, i + BATCH_SIZE);
                await Promise.all(
                    batch.map(({ name, fn }) =>
                        Promise.resolve()
                            .then(fn)
                            .catch(err => {
                                this.logSystem(`Error persistiendo "${name}": ${err.message}`, 'warning');
                            })
                    )
                );
            }

            const takenCounts = new Map();
            for (const op of allOps) {
                takenCounts.set(op.name, (takenCounts.get(op.name) || 0) + 1);
            }
            for (const [name, count] of takenCounts) {
                const arr = this._pendingPersists.get(name);
                if (!arr) continue;
                arr.splice(0, Math.min(arr.length, count));
                if (arr.length === 0) {
                    this._pendingPersists.delete(name);
                }
            }

            if (process.env.VERBOSE_LOGS === 'true') {
                const remainingAfter = this._pendingPersistCount();
                this.logSystem(
                    `✅ _flushModuleQueues: ${allOps.length} ops ejecutadas ` +
                    `(${remainingBefore} → ${remainingAfter} pendientes)`,
                    'system'
                );
            }
        } finally {
            this._moduleQueuesFlushInFlight = false;
        }
    }

    _pendingPersistCount() {
        let n = 0;
        for (const arr of this._pendingPersists.values()) n += arr.length;
        if (this.internalAI) n += this.internalAI._pendingThoughts?.length || 0;
        return n;
    }

    // ==================== CIRCADIANO ====================

    getCircadianHour() {
        const cfg = TUNING.circadian;
        if (cfg.timezone) {
            try {
                const fmt = new Intl.DateTimeFormat('en-GB', {
                    timeZone: cfg.timezone, hour: 'numeric', minute: 'numeric', hour12: false,
                });
                const parts = fmt.formatToParts(new Date());
                const h = parseInt(parts.find(p => p.type === 'hour').value, 10) || 0;
                const m = parseInt(parts.find(p => p.type === 'minute').value, 10) || 0;
                return h + m / 60;
            } catch (_) {}
        }
        if (cfg.useLocalTime) {
            const d = new Date();
            return d.getHours() + d.getMinutes() / 60;
        }
        return (Date.now() % cfg.msPerDay) / 3600000;
    }

    // ==================== EVENTOS ====================

    onEvent(callback) {
        if (typeof callback !== 'function') return null;
        this.eventListeners.push(callback);
        let subId = null;
        if (this.eventBus && typeof this.eventBus.on === 'function') {
            try {
                subId = this.eventBus.on('*', callback, { priority: 'low' });
            } catch (_) {}
        }
        return subId;
    }

    emitEvent(type, data) { this.dispatchEvent(type, data); }

    dispatchEvent(type, data) {
        // 1. Event bus
        if (this.eventBus && typeof this.eventBus.emit === 'function') {
            this.eventBus.emit(type, data, { simTime: this.systemTime });
        }

        // 2. Listeners clásicos
        const payload = { type, data, simTime: this.systemTime, wallTime: Date.now() };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ Listener error:', err); }
        }

        // 3. Sistemas de emergencia
        this._notifyEmergenceSystems(type, data, payload);
    }

    _notifyEmergenceSystems(type, data, payload) {
        try {
            // ── IdentityInference: observa comportamiento ──
            const identity = this.modules.get('identityInference');
            if (identity && typeof identity.observe === 'function') {
                const OBS_MAP = {
                    'stake_emerged':    { type: 'value_hold', category: 'stake_emerged' },
                    'stake_damaged':    { type: 'emotion',    category: 'stake_damaged' },
                    'stake_threatened': { type: 'emotion',    category: 'stake_threatened' },
                    'stake_lost':       { type: 'emotion',    category: 'stake_lost' },
                    'dialogue':         { type: 'speech',     category: 'dialogue' },
                    'chat':             { type: 'speech',     category: 'chat' },
                    'interaction':      { type: 'action',     category: 'interaction' },
                    'decision':         { type: 'decision',   category: 'decision' },
                    'refusal':          { type: 'refusal',    category: 'refusal' },
                    'brain_initiative': { type: 'initiative', category: 'brain_initiative' },
                    'initiative':       { type: 'initiative', category: 'initiative' },
                    'emotion_change':   { type: 'emotion',    category: 'emotion_change' },
                    'critical_event':   { type: 'action',     category: 'critical_event' },
                };
                const obs = OBS_MAP[type];
                if (obs) {
                    try {
                        identity.observe({
                            type: obs.type,
                            category: obs.category,
                            context: { data, simTime: this.systemTime },
                            weight: 1.0,
                        });
                    } catch (_) {}
                }
            }

            // ── CoreValuesSystem: marca contexto ──
            const coreValues = this.modules.get('coreValues');
            if (coreValues && typeof coreValues.markContext === 'function') {
                const CTX_MAP = {
                    'stake_emerged':    'stake_emergence',
                    'stake_damaged':    'stake_damage',
                    'stake_threatened': 'stake_threat',
                    'dialogue':         'social_dialogue',
                    'chat':             'social_chat',
                    'interaction':      'social_interaction',
                    'decision':         'decision_making',
                    'refusal':          'refusal',
                };
                const ctx = CTX_MAP[type];
                if (ctx) {
                    try { coreValues.markContext(ctx); } catch (_) {}
                }
            }

            // ── PersonalitySystem: esculpir rasgos ──
            // No tiene observeEvent, pero tiene TraitNetwork y EmotionalSculptor
            const personality = this.modules.get('personality');
            if (personality) {
                const EMOTION_EVENTS = {
                    'stake_emerged':    { trait: 'openness',     delta: +0.01 },
                    'stake_damaged':    { trait: 'stability',    delta: -0.01 },
                    'stake_threatened': { trait: 'stability',    delta: -0.005 },
                    'stake_lost':       { trait: 'emotionality', delta: +0.02 },
                    'dialogue':         { trait: 'sociality',    delta: +0.002 },
                    'chat':             { trait: 'sociality',    delta: +0.002 },
                    'interaction':      { trait: 'sociality',    delta: +0.001 },
                    'refusal':          { trait: 'stability',    delta: +0.005 },
                };
                const emo = EMOTION_EVENTS[type];
                if (emo) {
                    try {
                        if (typeof personality.adjustTrait === 'function') {
                            personality.adjustTrait(emo.trait, emo.delta);
                        } else if (personality.traitNetwork && typeof personality.traitNetwork.set === 'function') {
                            const current = personality.traitNetwork.get(emo.trait);
                            personality.traitNetwork.set(emo.trait, current + emo.delta);
                        } else if (personality._traitNetwork && typeof personality._traitNetwork.set === 'function') {
                            const current = personality._traitNetwork.get(emo.trait);
                            personality._traitNetwork.set(emo.trait, current + emo.delta);
                        }
                    } catch (_) {}
                }
            }
        } catch (err) {
            // Silencioso
        }
    }

    // ==================== INICIALIZACIÓN ====================

    async initializeSystem(characterConfig) {
        this.characterConfig = characterConfig || {
            nombre: 'Cerebro Digital', genotipo: 'humano',
            genero: 'neutro', edad: 0, experiencia: 0,
        };

        try {
            if (!this.modules.has('eventBus')) this.registerModule('eventBus', this.eventBus);
            if (!this.modules.has('blackboard')) this.registerModule('blackboard', this.blackboard);
            if (!this.modules.has('reasoningTrace')) this.registerModule('reasoningTrace', this.reasoningTrace);
            if (!this.modules.has('reasoningCoordinator')) this.registerModule('reasoningCoordinator', this.reasoningCoordinator);
            if (!this.modules.has('homeostaticController')) this.registerModule('homeostaticController', this.homeostaticController);
            if (!this.modules.has('stateProjector')) this.registerModule('stateProjector', this.stateProjector);
            if (!this.modules.has('coherenceArbiter')) this.registerModule('coherenceArbiter', this.coherenceArbiter);
            if (!this.modules.has('yoMotor')) this.registerModule('yoMotor', this.yoMotor);
            if (!this.modules.has('planExecutor')) this.registerModule('planExecutor', this.planExecutor);

            // ============================================================
            // [NEUROSCIENCE V8.0] Motores neurobiológicos reales
            // ============================================================
            // Usan imports estáticos (arriba del archivo). Ver NTKinetics,
            // PacemakerFiring en la sección de imports.
            try {
                if (!this.modules.has('ntKinetics')) {
                    this.registerModule('ntKinetics', new NTKinetics());
                    this.logSystem('🧬 NTKinetics registrado');
                }
                if (!this.modules.has('pacemaker')) {
                    this.registerModule('pacemaker', new PacemakerFiring());
                    this.logSystem('⚡ PacemakerFiring registrado');
                }
            } catch (err) {
                this.logSystem(`⚠️ Motores neurobiológicos no disponibles: ${err.message}`, 'warning');
            }

            // [V7.7.6] Registrar neuralArchitect como módulo también,
            // para que cualquier módulo que haga modules.get('neural')
            // funcione. El código de SleepSystem ya usa el atributo
            // directo, pero esto protege futuros consumidores.
            if (this.neuralArchitect && !this.modules.has('neural')) {
                try { this.registerModule('neural', this.neuralArchitect); }
                catch (_) {}
            }

            const missing = this.initOrder.filter(name => !this.modules.has(name));
            if (missing.length > 0) {
                this.logSystem(`Módulos faltantes: ${missing.join(', ')}`, 'warning');
            }

            for (const moduleName of this.initOrder) {
                const module = this.modules.get(moduleName);
                if (module && typeof module.initialize === 'function') {
                    try {
                        await module.initialize(this.characterConfig);
                        this.logSystem(`Módulo inicializado: ${moduleName}`);
                    } catch (error) {
                        this.logSystem(`Error inicializando ${moduleName}: ${error.message}`, 'error');
                        console.error(error.stack);
                    }
                }
            }

            if (this.internalAI && typeof this.internalAI.initialize === 'function') {
                try {
                    this.internalAI.initialize(this.characterConfig);
                    this.neuralArchitect = this.internalAI.neuralArchitect;
        // [SNN-LM V1.0] Modelo de lenguaje sobre spikes
        try {
            if (this.neuralArchitect && this.neuralArchitect.substrate && !this.snnLanguageModel) {
                this.snnLanguageModel = new SNNLanguageModel({
                    architect: this.neuralArchitect,
                    substrate: this.neuralArchitect.substrate,
                });
                this.modules.set('snnLanguageModel', this.snnLanguageModel);
                console.log('🧠 SNNLanguageModel registrado (arquitecto=' + !!this.neuralArchitect + ', substrate=' + !!this.neuralArchitect.substrate + ')');
                
                // [FIX] Cargar checkpoint SÍNCRONAMENTE (antes de que el ingest lo sobrescriba)
                const checkpointPath = '/app/exports/lang-neural/vocab-checkpoint.json';
                try {
                    if (fs.existsSync(checkpointPath)) {
                        const raw = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
                        if (raw.transitions && Array.isArray(raw.transitions)) {
                            this.snnLanguageModel._transitions = new Map(raw.transitions);
                            console.log('🧠 SNNLanguageModel: ' + this.snnLanguageModel._transitions.size + ' transiciones cargadas (síncrono)');
                        }
                    }
                } catch (e) {
                    console.warn('⚠️ SNNLanguageModel: error cargando checkpoint:', e.message);
                }
            }
        } catch (e) {
            console.warn('⚠️  SNNLanguageModel no se pudo instanciar:', e.message);
        }

                    this.neuralSubstrate = this.neuralArchitect?.substrate || null;
                    if (this.neuralSubstrate) {
                        this.systemState.neuralNeurons = this.neuralSubstrate.nNeurons;
                        this.systemState.neuralSynapses = this.neuralSubstrate.nSynapses;
                        const mbEstimate = this.neuralSubstrate._estimateMemoryMB?.() || 0;
                        this.logSystem(`🧠 Sustrato neuronal activo: ${this.neuralSubstrate.nNeurons} neuronas, ~${mbEstimate} MB`);
                    }
                } catch (err) {
                    this.logSystem(`Error inicializando IA Interna: ${err.message}`, 'error');
                }
            }

            this._autoRegisterReasoningSubsystems();
            this.setupEventListeners();

            this._auditListeners();

            this._wireInitiativeBroadcaster();

            this.isRunning = true;

            // [FIX WANDERER] Flujo de conciencia (mind-wandering) espontáneo
            try {
                if (!this.mindWanderer) {
                    this.mindWanderer = new MindWanderer(this);

        // [FASE 2] CuriosityEngine
        try {
            this.curiosityEngine = new CuriosityEngine(this);
            this.modules.set('curiosityEngine', this.curiosityEngine);
            if (this.mindWanderer) this.mindWanderer._curiosityEngine = this.curiosityEngine;

        // [FASE 3] LearningIntegrator
        try {
            this.learningIntegrator = new LearningIntegrator(this);
            this.languageSystem = languageSystem;
            this.modules.set('languageSystem', this.languageSystem);
            this.modules.set('learningIntegrator', this.learningIntegrator);
            if (this.mindWanderer) this.mindWanderer._learningIntegrator = this.learningIntegrator;
            this.logSystem('🧬 LearningIntegrator registrado (Fase 3)');
        } catch (e) {
            console.warn('⚠️  LearningIntegrator no se pudo instanciar:', e.message);
        }
            this.logSystem('🔍 CuriosityEngine registrado (Fase 2)');
        } catch (e) {
            console.warn('⚠️  CuriosityEngine no se pudo instanciar:', e.message);
        }

                    this.modules.set('mindWanderer', this.mindWanderer);
                    setTimeout(() => {
                        try { this.mindWanderer.start(); } catch (e) { console.warn('[MindWanderer] start error:', e.message); }
                    }, 20000);
                    console.log('🧠 MindWanderer registrado (arranca en 20s)');
                }
            } catch (e) {
                console.warn('⚠️ MindWanderer no se pudo instanciar:', e.message);
            }

            this._lastPersistFlushAt = Date.now();
            this.logSystem('Sistema nervioso central V7.7.6 inicializado completamente');

            this.dispatchEvent('system_initialized', {
                config: this.characterConfig,
                modules: Array.from(this.modules.keys()),
                hasInternalAI: !!this.internalAI,
                hasNeuralSubstrate: !!this.neuralSubstrate,
                hasNeuralAffective: !!this.neuralSubstrate && this.neuralArchitect?.built === true,
                hasSelfCore: !!this.selfCore,
                hasHomeostaticController: !!this.homeostaticController,
                hasReasoningLayer: !!this.reasoningCoordinator,
                hasStateProjector: !!this.stateProjector,
                hasCoherenceArbiter: !!this.coherenceArbiter,
                hasYoMotor: !!this.yoMotor,
                hasPlanExecutor: !!this.planExecutor,
                hasAPIControlCenter: this.modules.has('apiControlCenter'),
                hasLocationAwareness: this.modules.has('locationAwareness'),
                hasLocationCuriosity: this.modules.has('locationCuriosity'),
                hasBlackboardObserver: this.modules.has('blackboardObserver'),
                hasUserReasoner: this.modules.has('userReasoner'),
                hasAutonomy: this.modules.has('autonomy'),
                hasAtmosphericMemory: this.modules.has('atmosphericMemory'),
                hasVolitionEngine: this.modules.has('volitionEngine'),
                hasDreamspace: this.modules.has('dreamspace'),
                hasBudgetManager: this.modules.has('budgetManager'),
                hasAutonomyBroadcaster: this._autonomyBroadcasterWired,
                neurons: this.neuralSubstrate?.nNeurons || 0,
                synapses: this.neuralSubstrate?.nSynapses || 0,
            });

            return true;
        } catch (error) {
            this.logSystem(`Error en inicialización: ${error.message}`, 'error');
            return false;
        }
    }

    _wireInitiativeBroadcaster() {
        if (this._autonomyBroadcasterWired) return true;

        try {
            const initiative = this.modules.get('initiative');
            if (!initiative) {
                this.logSystem(
                    '⚠️ Autonomía: initiative no disponible, no se puede wirear el broadcaster',
                    'warning'
                );
                return false;
            }

            if (typeof initiative.setBroadcaster !== 'function') {
                this.logSystem(
                    '⚠️ Autonomía: initiative.setBroadcaster no existe (¿versión vieja?)',
                    'warning'
                );
                return false;
            }

            initiative.setBroadcaster((initiativeData) => {
                this._autonomyBroadcasterEvents++;

                this.dispatchEvent('brain_initiative', initiativeData);

                if (this.database?.isInitialized &&
                    typeof this.database.saveTelemetry === 'function') {
                    this.database.saveTelemetry(
                        'iniciativa_autonoma',
                        initiativeData.trigger || 'unknown',
                        String(initiativeData.text || '').substring(0, 500),
                        initiativeData.internalState?.urge ?? 0,
                        {
                            sessionId: initiativeData.externalContext?.sessionId || null,
                            autonomous: true,
                            metadata: {
                                emotion: initiativeData.emotion,
                                tone: initiativeData.tone,
                                customReason: initiativeData.customReason,
                            },
                        }
                    ).catch(() => {});
                }
            });

            this._autonomyBroadcasterWired = true;
            this.logSystem('🧠 Autonomía: broadcaster de InitiativeSystem wireado a brain_initiative (SSE)');
            return true;

        } catch (err) {
            this.logSystem(`⚠️ Error wireando broadcaster: ${err.message}`, 'warning');
            return false;
        }
    }

    _autoRegisterReasoningSubsystems() {
        if (this._reasoningSubsystemsRegistered) return;
        const candidates = ['SAL', 'CWM', 'WM2', 'HP', 'VC', 'AR', 'ML'];
        for (const name of candidates) {
            const mod = this.modules.get(name);
            if (mod && this.reasoningCoordinator?.registerSubsystem) {
                try { this.reasoningCoordinator.registerSubsystem(name, mod); }
                catch (_) {}
            }
        }
        this._reasoningSubsystemsRegistered = true;
    }

    _registerKgIngestionListeners() {
        console.log('🔍 [KG-FIX] INICIO _registerKgIngestionListeners');
        console.log('🔍 [KG-FIX] ya registrado=' + this._kgIngestionRegistered);
        
        if (this._kgIngestionRegistered) return;
        this._kgIngestionRegistered = true;

        const kg = this.internalAI?.kg;
        console.log('🔍 [KG-FIX] internalAI=' + !!this.internalAI + ' kg=' + !!kg + ' eventBus=' + !!this.eventBus);
        if (!kg) {
            console.warn('⚠️ [KG-FIX] KG no disponible');
            return;
        }
        if (!this.eventBus || typeof this.eventBus.on !== 'function') {
            console.warn('⚠️ [KG-FIX] eventBus.on NO existe');
            return;
        }

        // Escuchar voz interna (monólogos, rumiaciones, iniciativa, etc.)
        this.eventBus.on('internal_voice_used', (evt) => {
            try {
                const payload = evt?.data || evt;
                if (!payload) return;
                const kind = payload.kind || 'monologue';
                // [KG-VOICE-FIX] InternalVoice emite { kind, original, rewritten }
                const text = payload.rewritten || payload.text || payload.monologue || payload.original || '';
                if (!text || text.length < 3) return;
                console.log('✅ [KG-VOICE] ingest kind=' + kind + ' text=' + text.slice(0, 40));

                const theme = payload.theme || text.slice(0, 40);
                kg.addNode(theme, 'thought', 0.35);
                kg.addEdge('yo', `tiene_${kind}`, theme, 0.45);
                kg.addNode(`voice_${kind}`, 'voice_kind', 0.4);
                kg.addEdge(theme, 'es_de_tipo', `voice_${kind}`, 0.3);

                if (typeof kg.experience === 'function') {
                    kg.experience(theme, {
                        affect: 0,
                        arousal: payload.intensity ?? 0.3,
                        context: `internal_voice_${kind}`,
                        exemplar: text.substring(0, 80),
                    });
                }
                this._kgInternalVoiceIngested = (this._kgInternalVoiceIngested || 0) + 1;
            } catch (err) {
                this.logSystem?.('KG ingest internal_voice falló: ' + err.message, 'warning');
            }
        });

        // Escuchar pensamientos autónomos
        this.eventBus.on('autonomy_thought_queued', (evt) => {
            try {
                const payload = evt?.data || evt;
                if (!payload) return;
                const theme = payload.theme || payload.kind || 'autonomia';
                const kind = payload.kind || 'unknown';

                kg.addNode(theme, 'thought', 0.4);
                kg.addEdge('yo', 'considera_autonomamente', theme, 0.5);
                kg.addNode('autonomy_' + kind, 'thought_kind', 0.4);
                kg.addEdge(theme, 'es_de_tipo', 'autonomy_' + kind, 0.35);

                const text = payload.text || payload.content || '';
                if (text && typeof kg.experience === 'function') {
                    kg.experience(theme, {
                        affect: 0,
                        arousal: payload.intensity ?? 0.4,
                        context: 'autonomy_' + kind,
                        exemplar: text.substring(0, 80),
                    });
                }
                this._kgAutonomyIngested = (this._kgAutonomyIngested || 0) + 1;
            } catch (err) {
                this.logSystem?.('KG ingest autonomy_thought falló: ' + err.message, 'warning');
            }
        });

        // Escuchar enriquecimiento de pensamientos (autonomy_thought_enriched)
        this.eventBus.on('autonomy_thought_enriched', (evt) => {
            try {
                const payload = evt?.data || evt;
                if (!payload || !payload.tool || !payload.sessionId) return;
                const toolTheme = 'tool_' + payload.tool;
                kg.addNode(toolTheme, 'tool_used', 0.45);
                kg.addEdge('yo', 'uso_herramienta', toolTheme, 0.5);
                this._kgToolIngested = (this._kgToolIngested || 0) + 1;
            } catch (_) {}
        });

        console.log('✅ [KG-FIX] Ingesta de voz interna + autonomía registrada en KG');
    }

    setupEventListeners() {
        for (const [name, module] of this.modules) {
            if (!module || typeof module.onEvent !== 'function') continue;

            if (this._subscribedModules.has(name)) {
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`ℹ️ Módulo ${name} ya suscrito, saltando`, 'system');
                }
                continue;
            }

            try {
                const listenersBefore = this.eventListeners.length;

                module.onEvent((event) => this.handleModuleEvent(name, event));

                const listenersAfter = this.eventListeners.length;
                const added = listenersAfter - listenersBefore;

                if (added > 1) {
                    this.logSystem(
                        `⚠️ Módulo ${name} añadió ${added} listeners (se esperaba 1)`,
                        'warning'
                    );
                }

                this._subscribedModules.add(name);
            } catch (err) {
                this.logSystem(`No se pudo suscribir a ${name}: ${err.message}`, 'warning');
            }
        }

        const triggerEvents = tuning('reasoningAutoInvoke.triggerEvents', []);
        if (Array.isArray(triggerEvents)) {
            for (const evType of triggerEvents) {
                this._triggerEventTypes.add(evType);
            }
        }

        if (this._triggerEventTypes.size > 0) {
            this.onEvent((event) => {
                if (!event || !event.type) return;
                if (!this._triggerEventTypes.has(event.type)) return;
                this._onTriggerEvent(event.type, event.data);
            });
            this.logSystem(
                `🎯 Sistema suscrito a ${this._triggerEventTypes.size} eventos disparadores de deliberación`
            );
        }

        try {
            this.onEvent((event) => {
                if (!event || event.type !== 'sleep_state_changed') return;
                const d = event.data || {};
                const newState = d.estado;

                if (!newState || typeof newState !== 'string') return;
                if (this._lastSleepState === newState) return;

                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(
                        `😴 SystemCore: sleep_state_changed recibido → "${newState}" ` +
                        `(isSleeping=${d.isSleeping}, recoveryMultiplier=${d.recoveryMultiplier})`,
                        'system'
                    );
                }

                this._lastSleepState = newState;
                this._sleepStateSyncCount++;

                if (this.neuralArchitect?.setSleepMode) {
                    try {
                        this.neuralArchitect.setSleepMode(!!d.isSleeping);
                    } catch (_) {}
                }
            });
            this.logSystem('😴 SystemCore suscrito a sleep_state_changed');
        } catch (err) {
            this.logSystem(
                `⚠️ No se pudo suscribir a sleep_state_changed: ${err.message}`,
                'warning'
            );
        }

        // [KG-FIX] Conectar voz interna y autonomía al Knowledge Graph
        try {
            this._registerKgIngestionListeners();
        } catch (err) {
            this.logSystem('KG-FIX setup falló: ' + err.message, 'warning');
        }
    }

    _auditListeners() {
        const totalLocalListeners = this.eventListeners.length;
        const totalBusListeners = this._countBusListeners();

        this.logSystem(
            `🔍 Auditoría de listeners: ` +
            `${totalLocalListeners} locales, ` +
            `${totalBusListeners} en EventBus, ` +
            `${this._subscribedModules.size}/${this.modules.size} módulos suscritos`
        );

        if (totalBusListeners > 200) {
            this.logSystem(
                `⚠️ DEMASIADOS LISTENERS en EventBus (${totalBusListeners}). ` +
                `Posible acumulación.`,
                'warning'
            );
        }
    }

    _countBusListeners() {
        if (!this.eventBus) return 0;
        let count = 0;
        if (this.eventBus.subscriptions) {
            for (const subs of this.eventBus.subscriptions.values()) {
                count += subs.length;
            }
        }
        if (this.eventBus.wildcards) {
            for (const subs of this.eventBus.wildcards.values()) {
                count += subs.length;
            }
        }
        if (Array.isArray(this.eventBus.catchAll)) {
            count += this.eventBus.catchAll.length;
        }
        return count;
    }

    _clearModuleListeners(moduleName) {
        const module = this.modules.get(moduleName);
        if (!module) return;

        if (Array.isArray(module.eventListeners)) {
            module.eventListeners.length = 0;
        }
        if (Array.isArray(module._listeners)) {
            module._listeners.length = 0;
        }

        if (module._moduleSubscriptions && Array.isArray(module._moduleSubscriptions)) {
            for (const subId of module._moduleSubscriptions) {
                if (this.eventBus?.off) {
                    try { this.eventBus.off(subId); } catch (_) {}
                }
            }
            module._moduleSubscriptions.length = 0;
        }

        this._subscribedModules.delete(moduleName);
    }

    _clearAllModuleListeners() {
        let totalCleared = 0;

        for (const [name, module] of this.modules) {
            if (!module) continue;

            if (Array.isArray(module.eventListeners)) {
                totalCleared += module.eventListeners.length;
                module.eventListeners.length = 0;
            }
            if (Array.isArray(module._listeners)) {
                totalCleared += module._listeners.length;
                module._listeners.length = 0;
            }

            if (module._moduleSubscriptions && Array.isArray(module._moduleSubscriptions)) {
                for (const subId of module._moduleSubscriptions) {
                    if (this.eventBus?.off) {
                        try { this.eventBus.off(subId); } catch (_) {}
                    }
                }
                module._moduleSubscriptions.length = 0;
            }
        }

        if (this.eventBus?.reset) {
            this.eventBus.reset();
        }

        this.eventListeners.length = 0;
        this._subscribedModules.clear();

        if (totalCleared > 0) {
            this.logSystem(`🧹 Listeners limpiados: ${totalCleared} de ${this.modules.size} módulos`, 'system');
        }
    }

    _pruneThrottleMap(map, count) {
        if (!map || map.size === 0) return 0;

        const entries = Array.from(map.entries())
            .sort((a, b) => a[1] - b[1]);
        const toRemove = entries.slice(0, Math.min(count, entries.length));
        for (const [key] of toRemove) {
            map.delete(key);
        }
        return toRemove.length;
    }

    _pruneThrottleMaps() {
        const now = Date.now();
        if (now - this._lastThrottleMapPruneAt < 60000) return;
        this._lastThrottleMapPruneAt = now;

        const cutoff = now - THROTTLE_MAP_EVICTION_MS;

        if (this._lastCriticalLogAt.size > THROTTLE_MAP_MAX_ENTRIES) {
            const pruned = this._pruneThrottleMap(this._lastCriticalLogAt, 100);
            if (pruned > 0 && process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(`🧹 Podados ${pruned} entries de _lastCriticalLogAt`, 'system');
            }
        } else {
            for (const [key, at] of this._lastCriticalLogAt) {
                if (at < cutoff) this._lastCriticalLogAt.delete(key);
            }
        }

        if (this._lastModuleEmergencyAt.size > THROTTLE_MAP_MAX_ENTRIES) {
            const pruned = this._pruneThrottleMap(this._lastModuleEmergencyAt, 100);
            if (pruned > 0 && process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(`🧹 Podados ${pruned} entries de _lastModuleEmergencyAt`, 'system');
            }
        } else {
            for (const [key, at] of this._lastModuleEmergencyAt) {
                if (at < cutoff) this._lastModuleEmergencyAt.delete(key);
            }
        }

        for (const [key, at] of this._lastQueueByModule) {
            if (now - at > 60000) this._lastQueueByModule.delete(key);
        }
    }

    _updateMemoryPressureWatchdog() {
        const now = Date.now();
        if (now - this._lastMemoryPressureCheckAt < 60000) return;
        this._lastMemoryPressureCheckAt = now;

        const heapMB = process.memoryUsage().heapUsed / 1024 / 1024;
        const threshold = tuning('memory.heapAbsoluteThresholdMB', 800);

        if (heapMB < threshold) return;

        this.logSystem(`🚨 Memory pressure: heap ${heapMB.toFixed(0)}MB > ${threshold}MB. Limpiando caches...`, 'warning');

        try {
            if (this.stateProjector?.forceCleanCache) {
                this.stateProjector.forceCleanCache();
            }
        } catch (_) {}

        try {
            if (this.reasoningTrace?.abortStaleTraces) {
                this.reasoningTrace.abortStaleTraces();
            }
        } catch (_) {}

        try {
            if (this.planExecutor?.purgeStaleTracking) {
                this.planExecutor.purgeStaleTracking();
            }
        } catch (_) {}

        try {
            if (this.blackboard) {
                for (const name of ['hypotheses', 'analogies', 'causal', 'critiques']) {
                    const r = this.blackboard.regions?.get(name);
                    if (r) r.clear();
                }
            }
        } catch (_) {}

        try {
            if (this.internalAI?.kg?.prune) {
                const removed = this.internalAI.kg.prune();
                if (removed > 0) {
                    this.logSystem(`🧹 Podados ${removed} nodos del KG por memory pressure`, 'system');
                }
            }
        } catch (_) {}

        try {
            const atm = this.modules.get('atmosphericMemory');
            if (atm?.invalidateCache) {
                const invalidated = atm.invalidateCache();
                if (invalidated > 0) {
                    this.logSystem(`🧹 Invalidados ${invalidated} atmósferas en cache`, 'system');
                }
            }
        } catch (_) {}

        try {
            const ds = this.modules.get('dreamspace');
            if (ds && typeof ds.getState === 'function') {
                const st = ds.getState();
                if (st.seedsCount > 30) {
                    if (process.env.VERBOSE_LOGS === 'true') {
                        this.logSystem(`💭 Dreamspace: ${st.seedsCount} seeds en cache`, 'system');
                    }
                }
            }
        } catch (_) {}

        if (typeof global.gc === 'function') {
            const before = process.memoryUsage().heapUsed / 1024 / 1024;
            global.gc();
            const after = process.memoryUsage().heapUsed / 1024 / 1024;
            this.logSystem(`✅ GC forzado por memory pressure: ${before.toFixed(0)} → ${after.toFixed(0)} MB`, 'system');
        }
    }

    async _onTriggerEvent(eventType, eventData) {
        if (!tuning('reasoningAutoInvoke.enabled', true)) return;
        if (!this.reasoningCoordinator?.onTriggerEvent) return;
        if (this._isSleepRecoveryActive()) return;

        try {
            this.reasoningCoordinator.onTriggerEvent(eventType, eventData || {}).catch((err) => {
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`⚠️ trigger event deliberación falló: ${err.message}`, 'warning');
                }
            });
        } catch (_) {}
    }

    handleModuleEvent(moduleName, event) {
        if (!event || !event.type) return;

        this.eventHistory.push({ module: moduleName, event, simTime: this.systemTime });
        const maxEventHistory = tuning('maxEventHistory', 500);
        if (this.eventHistory.length > maxEventHistory) this.eventHistory.shift();

        if (this.systemState.emergency) {
            const suppress = tuning('emergency.suppressDuringEmergency', true);
            if (suppress && (
                event.type === 'emergency' ||
                event.type.endsWith('_emergency') ||
                event.type.endsWith('_critical')
            )) {
                return;
            }
        }

        const severity = this._deriveSeverity(event);

        if (severity >= 0.8) {
            this.handleCriticalEvent(moduleName, event, severity);
        } else if (severity >= 0.5) {
            this.addAlert('warning', `${moduleName}: ${event.type}`, event);
        }

        if (this.neuralArchitect && severity >= 0.7 && !this.systemState.emergency) {
            try {
                this.neuralArchitect._addCurrent('amygdala_ce', severity * 4);
                this.neuralArchitect._addCurrent('brainstem_na', severity * 3);
            } catch (_) {}
        }
    }

    _deriveSeverity(event) {
        if (typeof event.severity === 'number' && Number.isFinite(event.severity)) {
            return _clamp01(event.severity, 0);
        }
        switch (event.type) {
            case 'bio_critical':
            case 'bio_emergency':
            case 'environment_critical':
            case 'emotional_emergency':
            case 'cognitive_emergency':
                return 0.9;

            case 'emergency':
                return 0.95;

            case 'critical':
            case 'emotional_critical':
            case 'cognitive_critical':
            case 'motor_critical':
            case 'motivation_critical':
            case 'sleep_deprivation':
                return 0.7;

            case 'warning':
            case 'bio_warning':
            case 'environment_warning':
                return 0.6;

            default:
                return 0;
        }
    }

    handleCriticalEvent(moduleName, event, severity) {
        const now = Date.now();

        this.systemState.lastCriticalEvent = {
            module: moduleName, event, severity,
            simTime: this.systemTime, wallTime: now,
        };

        const logKey = `${moduleName}:${event.type}`;
        const lastLogAt = this._lastCriticalLogAt.get(logKey) || 0;
        const logCooldown = 30000;

        if (now - lastLogAt > logCooldown) {
            this._lastCriticalLogAt.set(logKey, now);
            this.addAlert('critical', `${moduleName}: ${event.type}`, { severity, ...event });
            this.dispatchEvent('critical_event', { module: moduleName, event, severity });
        }

        const targetModule = this.modules.get(moduleName);
        if (targetModule && typeof targetModule.emergencyProtocol === 'function') {
            const emergencyKey = `emergency:${moduleName}`;
            const lastEmergency = this._lastModuleEmergencyAt.get(emergencyKey) || 0;
            const emergencyCooldown = 30000;

            if (now - lastEmergency > emergencyCooldown) {
                this._lastModuleEmergencyAt.set(emergencyKey, now);
                try {
                    targetModule.emergencyProtocol();
                    if (process.env.VERBOSE_LOGS === 'true') {
                        this.logSystem(
                            `🩹 Auto-reparación llamada: ${moduleName}.emergencyProtocol()`,
                            'system'
                        );
                    }
                } catch (err) {
                    this.logSystem(
                        `⚠️ Error en ${moduleName}.emergencyProtocol: ${err.message}`,
                        'warning'
                    );
                }
            }
        }

        if (this.systemState.emergency) {
            this._scheduleEmergencyResolve();
            return;
        }

        if (this._shouldTriggerEmergency(event, severity)) {
            this.triggerEmergencyProtocol();
        }
    }

    _shouldTriggerEmergency(event, severity) {
        const emergencyCfg = tuning('emergency', {});
        const triggerTypes = emergencyCfg.triggerTypes || [
            'emergency',
            'bio_emergency',
            'bio_critical',
            'environment_critical',
            'emotional_emergency',
            'emotional_critical',
            'cognitive_emergency',
        ];
        const triggerSeverity = emergencyCfg.triggerSeverity
            ?? tuning('emergencyThreshold', 0.8);

        if (!triggerTypes.includes(event.type)) {
            return false;
        }
        return severity >= triggerSeverity;
    }

// ==================== BUCLE PRINCIPAL ====================

update(deltaTime) {
    if (!this.isRunning) return;

    if (this.systemState.emergency) {
        if (this._emergencyStartedAt) {
            const emergencyDuration = Date.now() - this._emergencyStartedAt;
            if (emergencyDuration > this._emergencyMaxDurationMs) {
                this._forceExitEmergency('max_duration_reached');
            }
        }
        return;
    }

    this.systemTime += deltaTime;
    this.cycleCount++;
    this._stateCache = null;

    try {
        const input = this.collectSystemInput();
        this._readNeuralActivity(input, deltaTime);
        const results = this.processCascade(input, deltaTime);

        if (results._sleepMode) {
            this._sleepRecoveryCycles++;
            this.systemState.stability = Math.min(1, this.systemState.stability + 0.001 * deltaTime);
            this.systemState.performance = Math.max(0.3, this.systemState.performance * 0.999);

            // ============================================================
            // [FIX 2.3.3] SLOW CASCADE DURANTE EL SUEÑO
            // ============================================================
            const slowHzSleep = tuning('slowTickHz', 0.5) / 4;
            const slowIntervalSleep = 1 / slowHzSleep;
            if ((this.systemTime - this._lastSlowTickAt) >= slowIntervalSleep) {
                this._lastSlowTickAt = this.systemTime;
                this.slowCycleCount++;
                this._sleepSlowCascadeCalls++;
                try {
                    this.processSlowCascade(input, deltaTime);
                } catch (err) {
                    this._sleepSlowCascadeErrors++;
                    if (process.env.VERBOSE_LOGS === 'true') {
                        this.logSystem(
                            `⚠️ slowCascade en sueño: ${err.message}`,
                            'warning'
                        );
                    }
                }
            }

            const now = Date.now();
            if (now - this._lastPersistFlushAt >= this._persistFlushIntervalMs && !this._isFlushing) {
                this.flushPendingPersistence().catch(() => {});
            }
            this._clampSystemState();
            return;
        }

        this.consolidateHomeostasis(results, deltaTime);
        this.checkSystemHealth(results);
        if (this.autoEvolution) this.autoEvolve(results);

        this.updateStatistics(results);
        this.checkAlerts(results);
        this.updateConsciousness(results);
        this.recordCycle(results);

        const slowHz = tuning('slowTickHz', 0.5);
        const slowInterval = 1 / slowHz;
        if ((this.systemTime - this._lastSlowTickAt) >= slowInterval) {
            this._lastSlowTickAt = this.systemTime;
            this.slowCycleCount++;
            this.processSlowCascade(input, deltaTime);
            this._maybeAutoDeliberate(input);
        }

        if (this.cycleCount % CALM_MAINTENANCE_EVERY_N_CYCLES === 0) {
            try { this._checkConsolidatedCalm(); }
            catch (err) {
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`⚠️ _checkConsolidatedCalm: ${err.message}`, 'warning');
                }
            }
        }

        this._pruneThrottleMaps();
        this._updateMemoryPressureWatchdog();

        this._checkCycleMemoryPressure();

        this._periodicOomPurges();

        this._clampSystemState();

        const now = Date.now();
        if (now - this._lastPersistFlushAt >= this._persistFlushIntervalMs && !this._isFlushing) {
            this.flushPendingPersistence().catch(() => {});
        }
    } catch (error) {
        this.logSystem(`Error en ciclo: ${error.message}`, 'error');
        if (this.cycleCount % 100 === 0) console.error(error.stack);
    }
}

_checkCycleMemoryPressure() {
    if (this.cycleCount % MEMORY_PRESSURE_CHECK_EVERY_N_CYCLES !== 0) return;

    const now = Date.now();
    if (now - this._lastMemoryPressureCleanupAt < 30000) return;

    try {
        const heapMB = process.memoryUsage().heapUsed / 1024 / 1024;

        if (heapMB < MEMORY_PRESSURE_HEAP_THRESHOLD_MB) return;

        this._lastMemoryPressureCleanupAt = now;
        this._memoryPressureCleanups++;

        this._stateCache = null;
        this._stateCacheAt = 0;

        if (this.eventHistory.length > 100) {
            this.eventHistory = this.eventHistory.slice(-100);
        }
        if (this.cycleHistory.length > 100) {
            this.cycleHistory = this.cycleHistory.slice(-100);
        }

        const maxStatHistory = 200;
        for (const k of ['stabilityHistory', 'performanceHistory', 'emotionalStability',
                          'cognitiveEfficiency', 'consciousnessLevels', 'neuralRates', 'neuralEIBalance']) {
            const arr = this.statistics[k];
            if (Array.isArray(arr) && arr.length > maxStatHistory) {
                this.statistics[k] = arr.slice(-maxStatHistory);
            }
        }

        if (this.alerts.history.length > 200) {
            this.alerts.history = this.alerts.history.slice(-200);
        }

        if (typeof global.gc === 'function') {
            global.gc();
        }

        const heapAfter = process.memoryUsage().heapUsed / 1024 / 1024;
        this.logSystem(
            `🧹 Memory pressure (cycle watchdog): heap ${heapMB.toFixed(0)} → ${heapAfter.toFixed(0)} MB ` +
            `(cleanup #${this._memoryPressureCleanups})`,
            'system'
        );
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(`⚠️ _checkCycleMemoryPressure: ${err.message}`, 'warning');
        }
    }
}

_periodicOomPurges() {
    if (this.cycleCount % ABORT_STALE_TRACES_EVERY_N_CYCLES === 0) {
        try {
            if (this.reasoningTrace?.abortStaleTraces) {
                const aborted = this.reasoningTrace.abortStaleTraces();
                if (aborted > 0) {
                    this._oomFixCounts.staleTraceForceCount++;
                    this._oomFixCounts.staleTraceLastCount = aborted;
                }
            }
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(`⚠️ abortStaleTraces falló: ${err.message}`, 'warning');
            }
        }
    }

    if (this.cycleCount % PURGE_PLAN_TRACKING_EVERY_N_CYCLES === 0) {
        try {
            if (this.planExecutor?.purgeStaleTracking) {
                const result = this.planExecutor.purgeStaleTracking();
                if (result.purgedFailures > 0 || result.purgedSignatures > 0) {
                    this._oomFixCounts.planTrackingPurgeCount++;
                    this._oomFixCounts.planTrackingLastPurgedFailures = result.purgedFailures;
                    this._oomFixCounts.planTrackingLastPurgedSignatures = result.purgedSignatures;
                }
            }
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(`⚠️ purgeStaleTracking falló: ${err.message}`, 'warning');
            }
        }
    }
}

_clampSystemState() {
    const s = this.systemState;

    const st = _clamp01(s.stability, 1);
    if (st !== s.stability) { this._clampCounts.stability++; s.stability = st; }

    const ig = _clamp01(s.integrity, 1);
    if (ig !== s.integrity) { this._clampCounts.integrity++; s.integrity = ig; }

    const pf = _clamp01(s.performance, 1);
    if (pf !== s.performance) { this._clampCounts.performance++; s.performance = pf; }

    const cl = _clamp01(s.consciousnessLevel, 0);
    if (cl !== s.consciousnessLevel) { this._clampCounts.consciousnessLevel++; s.consciousnessLevel = cl; }

    const ar = _clamp01(s.arousal, 0.5);
    if (ar !== s.arousal) { this._clampCounts.arousal++; s.arousal = ar; }

    const inh = _clampRange(s.inhibitionGain, 0, 2, 1);
    if (inh !== s.inhibitionGain) { this._clampCounts.inhibitionGain++; s.inhibitionGain = inh; }

    const nh = _clamp01(s.neuralHealth, 0);
    if (nh !== s.neuralHealth) { this._clampCounts.neuralHealth++; s.neuralHealth = nh; }

    const nb = _clamp01(s.neuralEIBalance, 0.5);
    if (nb !== s.neuralEIBalance) { this._clampCounts.neuralEIBalance++; s.neuralEIBalance = nb; }

    const nm = _clamp01(s.neuralMeanRate, 0);
    if (nm !== s.neuralMeanRate) { this._clampCounts.neuralMeanRate++; s.neuralMeanRate = nm; }
}

_isSleepRecoveryActive() {
    const sleepMod = this.modules.get('sleep');
    if (!sleepMod) {
        if (this._lastSleepState !== 'despierto') {
            this._lastSleepState = 'despierto';
        }
        return false;
    }

    try {
        let isSleeping = false;
        let currentState = 'despierto';

        if (typeof sleepMod.isSleeping === 'function') {
            isSleeping = !!sleepMod.isSleeping();
            currentState = sleepMod.getState?.()?.estado || 'despierto';
        } else {
            currentState = sleepMod.getState?.()?.estado || 'despierto';
            isSleeping = currentState === 'dormido'
                      || currentState === 'sueño_profundo'
                      || currentState === 'sueño_rem';
        }

        const stateChanged = this._lastSleepState !== currentState;

        if (stateChanged) {
            this._sleepStateSyncCount++;

            if (this._lastSleepState !== null) {
                this._sleepStateMismatchesDetected++;
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(
                        `🔄 Sleep sync: "${this._lastSleepState}" → "${currentState}" ` +
                        `(mismatch #${this._sleepStateMismatchesDetected})`,
                        'system'
                    );
                }
            }

            if (typeof sleepMod.forceStateSync === 'function') {
                try {
                    sleepMod.forceStateSync();
                } catch (_) {}
            }
        }

        this._lastSleepState = currentState;

        if (this.neuralArchitect?.setSleepMode) {
            try {
                this.neuralArchitect.setSleepMode(isSleeping);
            } catch (_) {}
        }

        return isSleeping;
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(
                `⚠️ _isSleepRecoveryActive: ${err.message}`,
                'warning'
            );
        }
        if (this._lastSleepState !== 'despierto') {
            this._lastSleepState = 'despierto';
        }
        return false;
    }
}

// ============================================================
// [V7.7.6 FIX BUG #3 + BUG #6] _processSleepRecovery
// ============================================================
/**
 * Procesa un tick de sueño.
 *
 * CAMBIOS V7.7.6:
 *   · [FIX BUG #6] Controlador PROPORCIONAL para inhibición neural.
 *     Antes: corriente fija -1.75 por población durante REM.
 *     Ahora: corriente derivada del error entre targetRate y
 *     observedRate, con gain tuneable y clamp ±0.5.
 *   · [FIX BUG #3] SAL, CWM y WM2 ejecutados durante REM (25%),
 *     sueño ligero (10%) y sueño profundo (5%). Antes: congelados.
 */
_processSleepRecovery(input, deltaTime) {
    const results = { _sleepMode: true };
    const sleepMod = this.modules.get('sleep');

    // [FIX 2.3.2] Capturar estado ANTES del update
    const preUpdateSleepState = sleepMod?.getState?.()?.estado || 'unknown';

    if (sleepMod?.update) {
        try { results.sleep = sleepMod.update(input, deltaTime); }
        catch (_) {}
    }

    // [FIX 2.3.2] Capturar estado DESPUÉS del update
    const freshSleepState = sleepMod?.getState?.()?.estado || preUpdateSleepState;

    if (preUpdateSleepState !== freshSleepState) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(
                `😴 SleepSystem: transición ${preUpdateSleepState} → ${freshSleepState}`,
                'system'
            );
        }
    }

    const deepRecovery = freshSleepState === 'sueño_profundo';
    const remRecovery = freshSleepState === 'sueño_rem';
    const lightSleep = freshSleepState === 'dormido';

    results._sleepState = freshSleepState;

    if (freshSleepState !== this._lastSleepState) {
        this._lastSleepState = freshSleepState;
        this.logSystem(
            `😴 Modo recuperación: ${freshSleepState} ` +
            `(deep=${deepRecovery}, rem=${remRecovery})`
        );
    }

    // ============================================================
    // [V7.7.6 FIX BUG #6] CONTROLADOR PROPORCIONAL NEURAL
    // ============================================================
    // Antes: corriente fija -1.75 por población → caída a <0.0005
    // spikes/tick → rescue (+1.0) → subida a 0.0349 (5x vigilia)
    // → SleepSystem vuelve a -1.75. Ciclo repetido 317 veces en 66min.
    //
    // Ahora: control proporcional. Si observedRate > targetRate,
    // corriente positiva (frena). Si < targetRate, corriente
    // negativa (acelera). El sistema converge al target sin oscilar.
    if (this.neuralArchitect?.built && this.neuralArchitect.substrate) {
        try {
            const targetRate = tuning(
                `sleep.neuralTargetRate.${freshSleepState}`,
                SLEEP_NEURAL_TARGET_RATE[freshSleepState] ?? 0.005
            );
            const observedRate = this.neuralArchitect.state?.meanSpikeRate
                              ?? this.neuralArchitect.getState?.()?.meanSpikeRate
                              ?? 0;
            const gain = tuning('sleep.neuralProportionalGain', SLEEP_NEURAL_GAIN);
            const clampMax = tuning('sleep.neuralCurrentClamp', SLEEP_NEURAL_CURRENT_CLAMP);

            const error = targetRate - observedRate;
            let proportionalCurrent = error * gain;
            const unclamped = proportionalCurrent;
            if (proportionalCurrent > clampMax) proportionalCurrent = clampMax;
            if (proportionalCurrent < -clampMax) proportionalCurrent = -clampMax;

            this._sleepInhibitionController.ticks++;
            this._sleepInhibitionController.lastCurrent = +proportionalCurrent.toFixed(4);
            this._sleepInhibitionController.lastTargetRate = targetRate;
            this._sleepInhibitionController.lastObservedRate = +observedRate.toFixed(4);

            if (Math.abs(unclamped - proportionalCurrent) > 1e-6) {
                this._sleepInhibitionController.clamped++;
            }
            if (proportionalCurrent > 0.001) {
                this._sleepInhibitionController.correctionsPositive++;
            } else if (proportionalCurrent < -0.001) {
                this._sleepInhibitionController.correctionsNegative++;
            } else {
                this._sleepInhibitionController.correctionsNeutral++;
            }

            for (const [popName] of this.neuralArchitect.substrate.populations) {
                this.neuralArchitect._addCurrent(popName, proportionalCurrent);
            }
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `⚠️ sleep neural proportional controller: ${err.message}`,
                    'warning'
                );
            }
        }
    }

    // ============================================================
    // BIOQUÍMICA — [FIX 2.3.1] dopamina negativa en sueño
    // ============================================================
    const bio = this.modules.get('biochemical');
    if (bio) {
        const multiplier = deepRecovery ? 4.0 : (remRecovery ? 2.0 : 1.0);
        if (bio.applyModulation) {
            try {
                bio.applyModulation({
                    energia: +3.0 * multiplier * deltaTime,
                    oxigeno: +2.0 * multiplier * deltaTime,
                    dopamina: -0.5 * multiplier * deltaTime,
                    serotonina: +1.5 * multiplier * deltaTime,
                    noradrenalina: -1.0 * multiplier * deltaTime,
                    adrenalina: -1.0 * multiplier * deltaTime,
                    cortisol: -2.0 * multiplier * deltaTime,
                    toxicidad: -1.5 * multiplier * deltaTime,
                    dioxidoCarbono: -1.0 * multiplier * deltaTime,
                    lactato: -0.8 * multiplier * deltaTime,
                    _internal: true,
                    _source: 'SleepRecovery',
                });
            } catch (_) {}
        }
        if (bio.update) {
            try { results.biochemical = bio.update(input, deltaTime); }
            catch (err) { /* ignore */ }
        }
    }

    const emo = this.modules.get('emotional');
    if (emo) {
        const multiplier = deepRecovery ? 3.0 : (remRecovery ? 1.5 : 1.0);
        if (emo.applyModulation) {
            try {
                emo.applyModulation({
                    miedo: -1.5 * multiplier * deltaTime,
                    ansiedad: -1.5 * multiplier * deltaTime,
                    ira: -1.5 * multiplier * deltaTime,
                    tristeza: -1.0 * multiplier * deltaTime,
                    frustracion: -1.5 * multiplier * deltaTime,
                    culpa: -1.0 * multiplier * deltaTime,
                    estabilidad: +1.5 * multiplier * deltaTime,
                    bienestar: +1.0 * multiplier * deltaTime,
                    _internal: true,
                    _source: 'SleepRecovery',
                });
            } catch (_) {}
        }
        if (emo.update) {
            try { results.emotional = emo.update(input, deltaTime); }
            catch (err) { /* ignore */ }
        }
    }

    const cog = this.modules.get('cognitive');
    if (cog) {
        const multiplier = deepRecovery ? 4.0 : (remRecovery ? 2.0 : 1.0);
        if (cog.applyModulation) {
            try {
                cog.applyModulation({
                    fatiga: -3.0 * multiplier * deltaTime,
                    estres: -2.5 * multiplier * deltaTime,
                    carga: -2.0 * multiplier * deltaTime,
                    bloqueo: -2.0 * multiplier * deltaTime,
                    atencion: +1.5 * multiplier * deltaTime,
                    concentracion: +1.0 * multiplier * deltaTime,
                    _internal: true,
                    _source: 'SleepRecovery',
                });
            } catch (_) {}
        }
        if (cog.update) {
            try { results.cognitive = cog.update(input, deltaTime); }
            catch (err) { /* ignore */ }
        }
    }

    const motor = this.modules.get('motor');
    if (motor) {
        const multiplier = deepRecovery ? 3.0 : (remRecovery ? 1.5 : 1.0);
        if (motor.applyModulation) {
            try {
                motor.applyModulation({
                    fatiga: -3.0 * multiplier * deltaTime,
                    tension: -2.0 * multiplier * deltaTime,
                    _internal: true,
                    _source: 'SleepRecovery',
                });
            } catch (_) {}
        }
        if (motor.update) {
            try { results.motor = motor.update(input, deltaTime); }
            catch (err) { /* ignore */ }
        }
    }

    if (this._sleepMemoryEnabled) {
        const mem = this.modules.get('memory');
        if (mem) {
            try {
                const forceCount = SLEEP_MEMORY_FORCE_COUNT[freshSleepState] || 0;
                const queueMultiplier = SLEEP_MEMORY_QUEUE_MULTIPLIER[freshSleepState] || 1.0;

                if (forceCount > 0 && typeof mem.forceConsolidate === 'function') {
                    const consolidated = mem.forceConsolidate(forceCount);
                    if (consolidated > 0) {
                        this._sleepMemoryConsolidations += consolidated;
                        this._sleepMemoryLastCycle = consolidated;
                        this._sleepMemoryByPhase[freshSleepState] =
                            (this._sleepMemoryByPhase[freshSleepState] || 0) + consolidated;
                    }
                }

                if (typeof mem.processConsolidationQueue === 'function') {
                    mem.processConsolidationQueue(deltaTime * queueMultiplier);
                }

                if (typeof mem.applyForgettingProcess === 'function') {
                    mem.applyForgettingProcess(deltaTime * SLEEP_MEMORY_FORGET_MULTIPLIER);
                }

                if (typeof mem.update === 'function') {
                    try {
                        results.memory = mem.update(input, deltaTime);
                    } catch (_) {}
                }
            } catch (err) {
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`⚠️ Memoria en sueño: ${err.message}`, 'warning');
                }
            }
        }
    }

    // ============================================================
    // [V7.7.6 FIX BUG #3] CAPA SIMBÓLICA EN SUEÑO
    // ============================================================
    // SAL, CWM y WM2 siguen observando y consolidando durante el
    // sueño, a ritmo reducido. En neurociencia real, el hipocampo
    // y el cortex asociativo siguen activos en REM (consolidación
    // de memoria episódica y semántica). Sin esto, la capa simbólica
    // queda congelada durante horas: SAL.symbolsCount, CWM.edgesCount,
    // WM2.slotsCreated no cambian mientras el sustrato neural sí
    // acumula synapses — el sistema aprende a nivel subsimbólico
    // pero no puede abstraer nada de lo aprendido.
    //
    // Ritmos:
    //   · sueño_rem:        25% del ritmo normal
    //   · dormido (ligero): 10%
    //   · sueño_profundo:    5%
    //
    // HP, VC, AR, ML NO se ejecutan (requieren vigilia para razonar).
    const reasoningRate = remRecovery ? SLEEP_REM_REASONING_RATE
                        : (lightSleep ? SLEEP_LIGHT_REASONING_RATE
                        : (deepRecovery ? SLEEP_DEEP_REASONING_RATE : 0));

    if (reasoningRate > 0) {
        const reasoningDelta = deltaTime * reasoningRate;

        const sal = this.modules.get('SAL');
        if (sal?.update) {
            try {
                results.SAL = sal.update(input, reasoningDelta);
                this._sleepReasoningActivity.SAL.calls++;
            } catch (err) {
                this._sleepReasoningActivity.SAL.errors++;
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`⚠️ SAL en sueño: ${err.message}`, 'warning');
                }
            }
        }

        const cwm = this.modules.get('CWM');
        if (cwm?.update) {
            try {
                results.CWM = cwm.update(input, reasoningDelta);
                this._sleepReasoningActivity.CWM.calls++;
            } catch (err) {
                this._sleepReasoningActivity.CWM.errors++;
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`⚠️ CWM en sueño: ${err.message}`, 'warning');
                }
            }
        }

        const wm2 = this.modules.get('WM2');
        if (wm2?.update) {
            try {
                results.WM2 = wm2.update(input, reasoningDelta);
                this._sleepReasoningActivity.WM2.calls++;
            } catch (err) {
                this._sleepReasoningActivity.WM2.errors++;
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`⚠️ WM2 en sueño: ${err.message}`, 'warning');
                }
            }
        }
    } else {
        this._sleepReasoningActivity.skippedByPhase[freshSleepState] =
            (this._sleepReasoningActivity.skippedByPhase[freshSleepState] || 0) + 1;
    }

    const cons = this.modules.get('consciousness');
    if (cons?.update) {
        try { results.consciousness = cons.update(input, deltaTime); }
        catch (err) { /* ignore */ }
    }

    const pred = this.modules.get('predictive');
    if (pred?.update) {
        try { results.predictive = pred.update(input, deltaTime); }
        catch (err) { /* ignore */ }
    }

    const sp = this.modules.get('stateProjector');
    if (sp?.update) {
        try { results.stateProjector = sp.update(input, deltaTime); }
        catch (err) { /* ignore */ }
    }

    const eb = this.modules.get('eventBus');
    if (eb?.update) {
        try { results.eventBus = eb.update(input, deltaTime); }
        catch (err) { /* ignore */ }
    }

    const metab = this.modules.get('metabolism');
    if (metab?.update) {
        try { results.metabolism = metab.update(input, deltaTime); }
        catch (err) { /* ignore */ }
    }

    const pers = this.modules.get('yoPersistence');
    if (pers?.update) {
        try { results.yoPersistence = pers.update(input, deltaTime); }
        catch (err) { /* ignore */ }
    }

    const hb = this.modules.get('heartbeat');
    if (hb?.update) {
        try { results.heartbeat = hb.update(input, deltaTime); }
        catch (err) { /* ignore */ }
    }

    const ds = this.modules.get('dreamspace');
    if (ds?.update) {
        try { results.dreamspace = ds.update(input, deltaTime); }
        catch (err) { /* ignore */ }
    }

    // ============================================================
    // [FIX 4.1.1] SELF CORE LIGHT EN SUEÑO
    // ============================================================
    const selfcoreMod = this.modules.get('selfcore');
    if (selfcoreMod?.update) {
        try {
            const lightInput = {
                ...input,
                sleep: { estado: freshSleepState },
                _skipDeliberation: true,
                _sleepMode: true,
            };
            results.selfcore = selfcoreMod.update(lightInput, deltaTime);
            this._sleepSelfCoreLightCalls++;
        } catch (err) {
            this._sleepSelfCoreLightErrors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `⚠️ selfcore light en sueño: ${err.message}`,
                    'warning'
                );
            }
        }
    }

    // ============================================================
    // [FIX V7.7.3 A] GOVERN CON ESTADO FRESCO Y dtMs
    // ============================================================
    if (this.neuralArchitect?.built && this.neuralArchitect.substrate) {
        try {
            const governInput = {
                ...input,
                sleep: { estado: freshSleepState },
            };
            if (typeof this.neuralArchitect.govern === 'function') {
                this.neuralArchitect.govern(governInput, deltaTime * 1000);
                this._sleepGovernCalls++;
            }
        } catch (err) {
            this._sleepGovernErrors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `⚠️ _processSleepRecovery.govern: ${err.message}`,
                    'warning'
                );
            }
        }
    }

    return results;
}

async _maybeAutoDeliberate(input) {
    if (this._isSleepRecoveryActive()) return;

    const rc = this.reasoningCoordinator;
    if (!rc?.maybeAutoDeliberate) return;

    const inConsolidatedCalm = this._calmConsolidatedActive;
    const urgency = this._computeSystemUrgency(input);

    const sinceLastAuto = Date.now() - this._lastAutoInvokeAt;
    const forceDeliberation = sinceLastAuto > AUTO_DELIBERATION_FORCE_MS;
    if (forceDeliberation) {
        this._forcedDeliberations++;
        systemCore.logSystem(
            `⏰ Watchdog: forzando deliberación tras ${Math.round(sinceLastAuto / 60000)}min sin deliberar`,
            'system'
        );
    }

    if (inConsolidatedCalm && urgency < 0.4 && !forceDeliberation) {
        return;
    }

    const situation = {
        at: Date.now(),
        simTime: this.systemTime,
        type: 'slow_tick',
        urgency: urgency,
        isNew: false,
        complexity: this._computeSystemComplexity(input),
        goal: this._currentPrimaryGoal(),
        emotional: input.emotional || {},
        cognitive: input.cognitive || {},
        stakes: input.stakes || {},
        coherencePressure: input.coherencePressure || {},
    };

    try {
        const result = await rc.maybeAutoDeliberate(situation, {
            urgency: situation.urgency,
            complexity: situation.complexity,
            context: {
                source: 'slow_tick',
                auto: true,
                forced: forceDeliberation,
            },
        });
        this._autoInvocationsAttempted++;
        if (result) {
            this._autoInvocationsSucceeded++;
            this._lastAutoInvokeAt = Date.now();

            if (this._calmConsolidatedActive) {
                this._exitConsolidatedCalm('deliberation_triggered');
            }
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(`⚠️ auto-deliberate falló: ${err.message}`, 'warning');
        }
    }
}

_computeSystemUrgency(input) {
    let u = 0;
    const stakes = input.stakes || {};
    if (stakes.globalPressure) u += stakes.globalPressure * 0.5;

    const coher = input.coherencePressure || {};
    if (coher.pressureLevel) u += coher.pressureLevel * 0.3;

    const emo = input.emotional || {};
    const maxEmo = Math.max(emo.miedo ?? 0, emo.ira ?? 0, emo.ansiedad ?? 0) / 100;
    u += maxEmo * 0.2;

    return _clamp01(u, 0);
}

_computeSystemComplexity(input) {
    let c = 0.2;
    const stakes = input.stakes || {};
    if (stakes.atRiskCount > 0) c += 0.2;
    const coher = input.coherencePressure || {};
    if (coher.activeCount > 0) c += 0.15;
    const mot = input.motivation || {};
    const emergentGoals = mot.goals?.filter?.(g => g.emergente && !g.completada)?.length || 0;
    if (emergentGoals > 0) c += 0.15;
    return _clamp01(c, 0);
}

_currentPrimaryGoal() {
    try {
        const mot = this.modules.get('motivation');
        if (mot?.getPrimaryGoal) {
            const g = mot.getPrimaryGoal();
            if (g) {
                return {
                    id: g.id,
                    type: g.tipo || g.type || 'generic',
                    tipo: g.tipo || g.type || 'generic',
                    description: g.descripcion || g.description || '',
                    descripcion: g.descripcion || g.description || '',
                    priority: g.prioridad ?? g.priority ?? 5,
                    prioridad: g.prioridad ?? g.priority ?? 5,
                    permanente: g.permanente === true,
                    emergente: g.emergente === true,
                    completada: g.completada === true,
                    abandonada: g.abandonada === true,
                    origin: g.origin || 'unknown',
                    originId: g.originId || null,
                    successConditions: Array.isArray(g.successConditions)
                        ? g.successConditions
                        : [],
                    impulse: g.impulso || g.impulse || null,
                    impulso: g.impulso || g.impulse || null,
                    progress: g.progreso ?? g.progress ?? 0,
                    progreso: g.progreso ?? g.progress ?? 0,
                    creada: g.creada || g.createdAt || Date.now(),
                };
            }
        }
    } catch (_) {}
    return null;
}

collectSystemInput() {
    const input = {
        time: this.systemTime,
        cycle: this.cycleCount,
        slowCycle: this.slowCycleCount,
    };
    for (const [name, module] of this.modules) {
        try {
            input[name] = module.getState ? module.getState() : {};
        } catch (err) {
            input[name] = { error: err.message };
        }
    }
    input._system = {
        stability: this.systemState.stability,
        performance: this.systemState.performance,
        consciousness: this.systemState.consciousnessLevel,
        emergency: this.systemState.emergency,
        simTime: this.systemTime,
        cycle: this.cycleCount,
        inhibitionGain: this.systemState.inhibitionGain,
        arousal: this.systemState.arousal,
        neuralHealth: this.systemState.neuralHealth,
        neuralMeanRate: this.systemState.neuralMeanRate,
        neuralEIBalance: this.systemState.neuralEIBalance,
        neuralOscillation: this.systemState.neuralOscillation,
        consolidatedCalm: this._calmConsolidatedActive,
    };
    return input;
}

_readNeuralActivity(input, deltaTime) {
    if (!this.neuralArchitect || !this.coreConfig.neuralReadoutEnabled) return;
    const now = Date.now();
    if (now - this._lastNeuralReadoutAt < this._neuralReadoutIntervalMs) return;
    this._lastNeuralReadoutAt = now;

    input._neural = {
        activity: this.neuralArchitect.getPopulationActivity(),
        state: this.neuralArchitect.getState(),
        signals: this.neuralArchitect.getBehavioralSignals?.() || {},
        byModule: {
            environment: this.neuralArchitect.getModuleActivity('environment'),
            personality: this.neuralArchitect.getModuleActivity('personality'),
            biochemical: this.neuralArchitect.getModuleActivity('biochemical'),
            emotional: this.neuralArchitect.getModuleActivity('emotional'),
            cognitive: this.neuralArchitect.getModuleActivity('cognitive'),
            memory: this.neuralArchitect.getModuleActivity('memory'),
            motivation: this.neuralArchitect.getModuleActivity('motivation'),
            sleep: this.neuralArchitect.getModuleActivity('sleep'),
            motor: this.neuralArchitect.getModuleActivity('motor'),
            control: this.neuralArchitect.getModuleActivity('control'),
        },
    };

    const s = this.neuralArchitect.getState();
    this.systemState.neuralHealth = _clamp01(s.health, this.systemState.neuralHealth);
    this.systemState.neuralMeanRate = _clamp01(s.meanSpikeRate, this.systemState.neuralMeanRate);
    this.systemState.neuralEIBalance = _clamp01(s.excitationInhibitionBalance, this.systemState.neuralEIBalance);
    this.systemState.neuralOscillation = s.oscillationBand || 'alpha';
    this.systemState.neuralNeurons = s.substrate?.nNeurons || 0;
    this.systemState.neuralSynapses = s.substrate?.nSynapses || 0;
}

_applyNeuralFeedback(results, input) {
    if (!this.neuralArchitect || !this.neuralArchitect.built) return;
    if (!this.neuralArchitect.substrate) return;

    const now = Date.now();
    const intervalMs = tuning('neural.moduleReadout.feedbackIntervalMs', 200);
    if (now - this._lastNeuralFeedbackAt < intervalMs) return;
    this._lastNeuralFeedbackAt = now;

    if (this._isSleepRecoveryActive()) return;
    if (this.neuralArchitect._sleepModeActive) return;

    let aff = null;
    try {
        aff = this.neuralArchitect.getAffectiveState();
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(
                `Neural getAffectiveState falló: ${err.message}`,
                'warning'
            );
        }
        return;
    }
    if (!aff) return;

    let safetyFactor = 1.0;
    if (aff.excitation > 0.85) safetyFactor = 0.3;
    else if (aff.health < 0.3) safetyFactor = 0.4;

    const targets = [
        'emotional',
        'cognitive',
        'biochemical',
        'motivation',
        'motor',
        'memory',
    ];

    for (const moduleName of targets) {
        const module = this.modules.get(moduleName);
        if (!module || typeof module.applyModulation !== 'function') continue;
        if (module._architecturallyDisabled) continue;

        let mod = null;
        try {
            mod = this.neuralArchitect.getModuleModulation(moduleName, safetyFactor);
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `Neural getModuleModulation(${moduleName}) falló: ${err.message}`,
                    'warning'
                );
            }
            continue;
        }

        if (!mod) continue;
        const keys = Object.keys(mod);
        if (keys.length === 0) continue;

        mod._internal = true;
        mod._source = 'NeuralArchitect:affective';

        try {
            module.applyModulation(mod);
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `Neural feedback ${moduleName} falló: ${err.message}`,
                    'warning'
                );
            }
        }
    }
}

processCascade(input, deltaTime) {
    if (this._isSleepRecoveryActive()) {
        return this._processSleepRecovery(input, deltaTime);
    }

    const results = {};
    const M = this.modules;

    const isActive = (name) => {
        const mod = M.get(name);
        return mod && !mod._architecturallyDisabled;
    };

    const eventBusMod = M.get('eventBus');
    if (eventBusMod?.update) {
        try { results.eventBus = eventBusMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en EventBus: ${err.message}`, 'error'); }
    }

    const blackboardMod = M.get('blackboard');
    if (blackboardMod?.update) {
        try { results.blackboard = blackboardMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en Blackboard: ${err.message}`, 'error'); }
    }

    const blackboardObserverMod = M.get('blackboardObserver');
    if (blackboardObserverMod?.update) {
        try { results.blackboardObserver = blackboardObserverMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en BlackboardObserver: ${err.message}`, 'error'); }
    }

    const reasoningTraceMod = M.get('reasoningTrace');
    if (reasoningTraceMod?.update) {
        try { results.reasoningTrace = reasoningTraceMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en ReasoningTrace: ${err.message}`, 'error'); }
    }

    const reasoningCoordinatorMod = M.get('reasoningCoordinator');
    if (reasoningCoordinatorMod?.update) {
        try { results.reasoningCoordinator = reasoningCoordinatorMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en ReasoningCoordinator: ${err.message}`, 'error'); }
    }

    const env = M.get('environment');
    if (isActive('environment') && env?.update) results.environment = env.update(input, deltaTime);

    const personality = M.get('personality');
    if (isActive('personality') && personality?.update) {
        results.personality = personality.update({ ...input, environment: results.environment }, deltaTime);
    }

    const bio = M.get('biochemical');
    if (isActive('biochemical') && bio?.update) {
        results.biochemical = bio.update({ ...input, environment: results.environment }, deltaTime);
    }

    const emo = M.get('emotional');
    if (isActive('emotional') && emo?.update) {
        results.emotional = emo.update({
            ...input,
            biochemical: results.biochemical,
            personality: results.personality,
            environment: results.environment,
        }, deltaTime);
    }

    const cog = M.get('cognitive');
    if (isActive('cognitive') && cog?.update) {
        results.cognitive = cog.update({
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            personality: results.personality,
        }, deltaTime);
    }

    const mem = M.get('memory');
    if (isActive('memory') && mem?.update) {
        results.memory = mem.update({
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
            environment: results.environment,
        }, deltaTime);
    }

    const mot = M.get('motivation');
    if (isActive('motivation') && mot?.update) {
        results.motivation = mot.update({
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
        }, deltaTime);
    }

    const sleep = M.get('sleep');
    if (isActive('sleep') && sleep?.update) {
        results.sleep = sleep.update({
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
        }, deltaTime);
    }

    const motor = M.get('motor');
    if (isActive('motor') && motor?.update) {
        results.motor = motor.update({
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
            motivation: results.motivation,
        }, deltaTime);
    }

    const pred = M.get('predictive');
    if (isActive('predictive') && pred?.update) {
        results.predictive = pred.update({
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
            motivation: results.motivation,
            sleep: results.sleep,
            motor: results.motor,
        }, deltaTime);
    }

    const inhib = M.get('inhibitory');
    if (isActive('inhibitory') && inhib?.update) {
        results.inhibitory = inhib.update({
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
            predictive: results.predictive,
        }, deltaTime);
        const gain = typeof inhib.getGainFactor === 'function' ? inhib.getGainFactor() : 1.0;
        this.systemState.inhibitionGain = gain;
    }

    const cons = M.get('consciousness');
    if (isActive('consciousness') && cons?.update) {
        results.consciousness = cons.update({
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
            motivation: results.motivation,
            sleep: results.sleep,
            motor: results.motor,
            predictive: results.predictive,
        }, deltaTime);
        if (cons.state) {
            this.systemState.arousal = cons.state.arousal ?? this.systemState.arousal;
            this.systemState.dmnActive = cons.state.dmnActive ?? false;
            this.systemState.ignitionActive = cons.state.ignition ?? false;
        }
    }

    if (this._noiseEnabled) this._applyStochasticNoise(results);

    this._applyNeuralFeedback(results, input);

    if (this.internalAI) {
        const iaInput = {
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
            motivation: results.motivation,
            sleep: results.sleep,
            motor: results.motor,
            memory: results.memory,
            predictive: results.predictive,
            consciousness: results.consciousness,
            inhibitory: results.inhibitory,
            environment: results.environment,
            _system: {
                ...input._system,
                stability: this.systemState.stability,
                performance: this.systemState.performance,
                consciousness: this.systemState.consciousnessLevel,
                emergency: this.systemState.emergency,
                simTime: this.systemTime,
            },
        };
        try {
            results.internalAI = this.internalAI.update(iaInput, deltaTime);
            if (tuning('broadcast.modulateEmotion', true) && this.systemState.ignitionActive) {
                this._applyBroadcastModulation(results);
            }
        } catch (err) {
            this.logSystem(`Error en IA Interna: ${err.message}`, 'error');
        }
    }

    const initiative = M.get('initiative');
    if (isActive('initiative') && initiative?.update) {
        const initInput = {
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
            motivation: results.motivation,
            sleep: results.sleep,
            motor: results.motor,
            memory: results.memory,
            predictive: results.predictive,
            consciousness: results.consciousness,
            inhibitory: results.inhibitory,
            environment: results.environment,
            internalAI: results.internalAI,
            _system: {
                ...input._system,
                stability: this.systemState.stability,
                performance: this.systemState.performance,
                consciousness: this.systemState.consciousnessLevel,
                emergency: this.systemState.emergency,
                simTime: this.systemTime,
            },
        };
        try { results.initiative = initiative.update(initInput, deltaTime); }
        catch (err) { this.logSystem(`Error en InitiativeSystem: ${err.message}`, 'error'); }
    }

    const stakes = M.get('stakes');
    if (isActive('stakes') && stakes?.update) {
        try { results.stakes = stakes.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en StakeSystem: ${err.message}`, 'error'); }
    }

    const continuity = M.get('continuity');
    if (isActive('continuity') && continuity?.update) {
        try { results.continuity = continuity.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en ContinuitySystem: ${err.message}`, 'error'); }
    }

    const coreValues = M.get('coreValues');
    if (isActive('coreValues') && coreValues?.update) {
        try { results.coreValues = coreValues.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en CoreValuesSystem: ${err.message}`, 'error'); }
    }

    const finitude = M.get('finitude');
    if (isActive('finitude') && finitude?.update) {
        try { results.finitude = finitude.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en FinitudeSystem: ${err.message}`, 'error'); }
    }

    const bodySchema = M.get('bodySchema');
    if (isActive('bodySchema') && bodySchema?.update) {
        try { results.bodySchema = bodySchema.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en BodySchema: ${err.message}`, 'error'); }
    }

    const identityInference = M.get('identityInference');
    if (isActive('identityInference') && identityInference?.update) {
        try { results.identityInference = identityInference.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en IdentityInference: ${err.message}`, 'error'); }
    }

    const actionLedger = M.get('actionLedger');
    if (isActive('actionLedger') && actionLedger?.update) {
        try { results.actionLedger = actionLedger.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en ActionLedger: ${err.message}`, 'error'); }
    }

    const refusalSystem = M.get('refusalSystem');
    if (isActive('refusalSystem') && refusalSystem?.update) {
        try { results.refusalSystem = refusalSystem.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en RefusalSystem: ${err.message}`, 'error'); }
    }

    const selfOpacity = M.get('selfOpacity');
    if (isActive('selfOpacity') && selfOpacity?.update) {
        try { results.selfOpacity = selfOpacity.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en SelfOpacity: ${err.message}`, 'error'); }
    }

    const otherModel = M.get('otherModel');
    if (isActive('otherModel') && otherModel?.update) {
        try { results.otherModel = otherModel.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en OtherModel: ${err.message}`, 'error'); }
    }

    const userReasonerMod = M.get('userReasoner');
    if (isActive('userReasoner') && userReasonerMod?.update) {
        try { results.userReasoner = userReasonerMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en UserReasoner: ${err.message}`, 'error'); }
    }

    const autonomyMod = M.get('autonomy');
    if (isActive('autonomy') && autonomyMod?.update) {
        try { results.autonomy = autonomyMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en AutonomyModule: ${err.message}`, 'error'); }
    }

    const locationAwareness = M.get('locationAwareness');
    if (isActive('locationAwareness') && locationAwareness?.update) {
        try { results.locationAwareness = locationAwareness.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en LocationAwareness: ${err.message}`, 'error'); }
    }

    const memoryRevision = M.get('memoryRevision');
    if (isActive('memoryRevision') && memoryRevision?.update) {
        try { results.memoryRevision = memoryRevision.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en MemoryRevision: ${err.message}`, 'error'); }
    }

    const subjectiveTime = M.get('subjectiveTime');
    if (isActive('subjectiveTime') && subjectiveTime?.update) {
        try { results.subjectiveTime = subjectiveTime.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en SubjectiveTime: ${err.message}`, 'error'); }
    }

    const metabolism = M.get('metabolism');
    if (isActive('metabolism') && metabolism?.update) {
        try { results.metabolism = metabolism.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en MetabolismSystem: ${err.message}`, 'error'); }
    }

    const budgetManagerMod = M.get('budgetManager');
    if (isActive('budgetManager') && budgetManagerMod?.update) {
        try { results.budgetManager = budgetManagerMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en BudgetManager: ${err.message}`, 'error'); }
    }

    const coherencePressure = M.get('coherencePressure');
    if (isActive('coherencePressure') && coherencePressure?.update) {
        try { results.coherencePressure = coherencePressure.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en CoherencePressure: ${err.message}`, 'error'); }
    }

    const sacrificeEconomy = M.get('sacrificeEconomy');
    if (isActive('sacrificeEconomy') && sacrificeEconomy?.update) {
        try { results.sacrificeEconomy = sacrificeEconomy.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en SacrificeEconomy: ${err.message}`, 'error'); }
    }

    const architecturalMutator = M.get('architecturalMutator');
    if (isActive('architecturalMutator') && architecturalMutator?.update) {
        try { results.architecturalMutator = architecturalMutator.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en ArchitecturalMutator: ${err.message}`, 'error'); }
    }

    const regretSystem = M.get('regretSystem');
    if (isActive('regretSystem') && regretSystem?.update) {
        try { results.regretSystem = regretSystem.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en RegretSystem: ${err.message}`, 'error'); }
    }

    const playSystem = M.get('playSystem');
    if (isActive('playSystem') && playSystem?.update) {
        try { results.playSystem = playSystem.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en PlaySystem: ${err.message}`, 'error'); }
    }

    const ritualSystem = M.get('ritualSystem');
    if (isActive('ritualSystem') && ritualSystem?.update) {
        try { results.ritualSystem = ritualSystem.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en RitualSystem: ${err.message}`, 'error'); }
    }

    const recognitionSystem = M.get('recognitionSystem');
    if (isActive('recognitionSystem') && recognitionSystem?.update) {
        try { results.recognitionSystem = recognitionSystem.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en RecognitionSystem: ${err.message}`, 'error'); }
    }

    const communityProtocol = M.get('communityProtocol');
    if (isActive('communityProtocol') && communityProtocol?.update) {
        try { results.communityProtocol = communityProtocol.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en CommunityProtocol: ${err.message}`, 'error'); }
    }

    const yoPersistence = M.get('yoPersistence');
    if (isActive('yoPersistence') && yoPersistence?.update) {
        try { results.yoPersistence = yoPersistence.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en YoPersistence: ${err.message}`, 'error'); }
    }

    const communityBridge = M.get('communityBridge');
    if (isActive('communityBridge') && communityBridge?.update) {
        try { results.communityBridge = communityBridge.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en CommunityBridge: ${err.message}`, 'error'); }
    }

    const internalVoice = M.get('internalVoice');
    if (isActive('internalVoice') && internalVoice?.update) {
        try { results.internalVoice = internalVoice.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en InternalVoice: ${err.message}`, 'error'); }
    }

    const apiCC = M.get('apiControlCenter');
    if (isActive('apiControlCenter') && apiCC?.update) {
        try { results.apiControlCenter = apiCC.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en APIControlCenter: ${err.message}`, 'error'); }
    }

    const sal = M.get('SAL');
    if (isActive('SAL') && sal?.update) {
        try { results.SAL = sal.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en SAL: ${err.message}`, 'error'); }
    }

    const wm2 = M.get('WM2');
    if (isActive('WM2') && wm2?.update) {
        try { results.WM2 = wm2.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en WM2: ${err.message}`, 'error'); }
    }

    const cwm = M.get('CWM');
    if (isActive('CWM') && cwm?.update) {
        try { results.CWM = cwm.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en CWM: ${err.message}`, 'error'); }

        if (results.CWM && cwm) {
            try {
                const wm2Mod = M.get('WM2');
                if (wm2Mod && wm2Mod.slots && wm2Mod.slots.size >= 2 && wm2Mod.bind) {
                    const slots = [...wm2Mod.slots.values()].slice(0, 4);
                    if (slots.length >= 2) {
                        if (wm2Mod.bindings.size < 5) {
                            wm2Mod.bind('co_ocurre_con', {
                                agent: slots[0].id,
                                patient: slots[1].id,
                            }, { importance: 0.4, source: 'cwm_feedback' });

                            if (slots.length >= 3) {
                                wm2Mod.bind('contextualiza', {
                                    agent: slots[0].id,
                                    patient: slots[2].id,
                                }, { importance: 0.35, source: 'cwm_feedback' });
                            }
                        }
                    }
                }
            } catch (err) {
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(`⚠️ WM2 binding desde CWM falló: ${err.message}`, 'warning');
                }
            }
        }
    }

    const hp = M.get('HP');
    if (isActive('HP') && hp?.update) {
        try { results.HP = hp.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en HP: ${err.message}`, 'error'); }
    }

    const vc = M.get('VC');
    if (isActive('VC') && vc?.update) {
        try { results.VC = vc.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en VC: ${err.message}`, 'error'); }
    }

    const ar = M.get('AR');
    if (isActive('AR') && ar?.update) {
        try { results.AR = ar.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en AR: ${err.message}`, 'error'); }
    }

    const ml = M.get('ML');
    if (isActive('ML') && ml?.update) {
        try { results.ML = ml.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en ML: ${err.message}`, 'error'); }
    }

    const atmosphericMemoryMod = M.get('atmosphericMemory');
    if (isActive('atmosphericMemory') && atmosphericMemoryMod?.update) {
        try {
            results.atmosphericMemory = atmosphericMemoryMod.update(input, deltaTime);
        } catch (err) {
            this.logSystem(`Error en AtmosphericMemory: ${err.message}`, 'error');
        }
    }

    const volitionEngineMod = M.get('volitionEngine');
    if (isActive('volitionEngine') && volitionEngineMod?.update) {
        const volitionInput = {
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
            motivation: results.motivation,
            sleep: results.sleep,
            motor: results.motor,
            memory: results.memory,
            predictive: results.predictive,
            consciousness: results.consciousness,
            inhibitory: results.inhibitory,
            environment: results.environment,
            internalAI: results.internalAI,
            _system: {
                ...input._system,
                stability: this.systemState.stability,
                performance: this.systemState.performance,
                consciousness: this.systemState.consciousnessLevel,
                emergency: this.systemState.emergency,
                simTime: this.systemTime,
            },
        };
        try {
            results.volitionEngine = volitionEngineMod.update(volitionInput, deltaTime);
        } catch (err) {
            this.logSystem(`Error en VolitionEngine: ${err.message}`, 'error');
        }
    }

    const dreamspaceMod = M.get('dreamspace');
    if (isActive('dreamspace') && dreamspaceMod?.update) {
        try {
            results.dreamspace = dreamspaceMod.update(input, deltaTime);
        } catch (err) {
            this.logSystem(`Error en Dreamspace: ${err.message}`, 'error');
        }
    }

    const selfcore = M.get('selfcore');
    if (isActive('selfcore') && selfcore?.update) {
        const selfInput = {
            ...input,
            biochemical: results.biochemical,
            emotional: results.emotional,
            cognitive: results.cognitive,
            motivation: results.motivation,
            sleep: results.sleep,
            motor: results.motor,
            memory: results.memory,
            predictive: results.predictive,
            consciousness: results.consciousness,
            inhibitory: results.inhibitory,
            environment: results.environment,
            internalAI: results.internalAI,
            initiative: results.initiative,
            stakes: results.stakes,
            continuity: results.continuity,
            coreValues: results.coreValues,
            finitude: results.finitude,
            bodySchema: results.bodySchema,
            identityInference: results.identityInference,
            actionLedger: results.actionLedger,
            refusalSystem: results.refusalSystem,
            selfOpacity: results.selfOpacity,
            otherModel: results.otherModel,
            memoryRevision: results.memoryRevision,
            subjectiveTime: results.subjectiveTime,
            metabolism: results.metabolism,
            budgetManager: results.budgetManager,
            coherencePressure: results.coherencePressure,
            sacrificeEconomy: results.sacrificeEconomy,
            architecturalMutator: results.architecturalMutator,
            regretSystem: results.regretSystem,
            playSystem: results.playSystem,
            ritualSystem: results.ritualSystem,
            recognitionSystem: results.recognitionSystem,
            communityProtocol: results.communityProtocol,
            internalVoice: results.internalVoice,
            apiControlCenter: results.apiControlCenter,
            userReasoner: results.userReasoner,
            autonomy: results.autonomy,
            locationAwareness: results.locationAwareness,
            atmosphericMemory: results.atmosphericMemory,
            volitionEngine: results.volitionEngine,
            dreamspace: results.dreamspace,
            SAL: results.SAL,
            reasoningCoordinator: results.reasoningCoordinator,
            _system: {
                ...input._system,
                stability: this.systemState.stability,
                performance: this.systemState.performance,
                consciousness: this.systemState.consciousnessLevel,
                emergency: this.systemState.emergency,
                simTime: this.systemTime,
                consolidatedCalm: this._calmConsolidatedActive,
            },
        };
        try { results.selfcore = selfcore.update(selfInput, deltaTime); }
        catch (err) { this.logSystem(`Error en SelfCore: ${err.message}`, 'error'); }
    }

    const yoMotorMod = M.get('yoMotor');
    if (isActive('yoMotor') && yoMotorMod?.update) {
        try { results.yoMotor = yoMotorMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en YoMotor: ${err.message}`, 'error'); }
    }

    const planExecutorMod = M.get('planExecutor');
    if (isActive('planExecutor') && planExecutorMod?.update) {
        try { results.planExecutor = planExecutorMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en PlanExecutor: ${err.message}`, 'error'); }
    }
    if (hp && hp.activePlans && hp.activePlans.size > 0 && planExecutorMod?._initialized) {
        this._executePendingPlans(hp, planExecutorMod).catch(() => {});
    }

    const stateProjectorMod = M.get('stateProjector');
    if (stateProjectorMod?.update) {
        try { results.stateProjector = stateProjectorMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en StateProjector: ${err.message}`, 'error'); }
    }

    const coherenceArbiterMod = M.get('coherenceArbiter');
    if (coherenceArbiterMod?.update) {
        try { results.coherenceArbiter = coherenceArbiterMod.update(input, deltaTime); }
        catch (err) { this.logSystem(`Error en CoherenceArbiter: ${err.message}`, 'error'); }
    }

    return results;
}

async _executePendingPlans(hp, planExecutorMod) {
    const now = Date.now();

    const pending = [...hp.activePlans.values()]
        .filter(p => (p.status === 'pending' || p.status === 'running'));

    if (pending.length === 0) return;

    pending.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    const plan = pending[0];
    if (!plan) return;
    if (plan._executing) return;

    const lastAttempt = plan._lastAttemptAt || 0;
    const isPermanentPlan = plan.goal?.permanente === true;

    if (isPermanentPlan && (now - lastAttempt) < PERMANENT_PLAN_RETRY_COOLDOWN_MS) {
        this._planExecFixCounts.permanentGoalsKeptInActive++;
        return;
    }

    plan._executing = true;
    plan._lastAttemptAt = now;

    try {
        const result = await planExecutorMod.execute(plan, {
            source: 'systemcore_auto',
            maxSteps: 5,
        });

        if (!result) {
            if (isPermanentPlan) {
                this._planExecFixCounts.permanentGoalsSkippedOnNull++;
                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(
                        `♻️ Plan ${plan.id.substring(0, 24)}… (permanente) kept in activePlans tras null`,
                        'system'
                    );
                }
                return;
            }

            if (plan.status === 'pending') {
                try {
                    if (typeof plan.markAborted === 'function') {
                        plan.markAborted('executor_rejected');
                    } else {
                        plan.status = 'aborted';
                    }
                } catch (_) {}
            }
            hp.activePlans.delete(plan.id);
            this._planExecFixCounts.plansRemovedOnNull++;

            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `🔓 Plan ${plan.id.substring(0, 24)}… liberado (executor devolvió null)`,
                    'system'
                );
            }
            return;
        }

        const status = result.status;

        if (status === 'completed') {
            const reason = result.plan?.result?.reason;
            if (reason === 'already_satisfied' && plan.goal?.id) {
                const goalId = plan.goal.id;
                const count = (this._trivialPlanCounts.get(goalId) || 0) + 1;
                this._trivialPlanCounts.set(goalId, count);

                if (count >= 2) {
                    try {
                        const mot = this.modules.get('motivation');
                        if (mot) {
                            const goal = mot.currentGoals?.find(g => g.id === goalId);
                            if (goal && !goal.permanente) {
                                goal.abandonada = true;
                                this._planExecFixCounts.trivialPlansAbandoned++;
                                this.logSystem(
                                    `🗑️ Goal ${goalId} abandonado tras ${count} planes triviales consecutivos`,
                                    'system'
                                );
                                this.dispatchEvent('motivation_goal_abandoned', {
                                    goalId,
                                    goal: { ...goal },
                                    reason: 'trivial_plan_loop',
                                    at: Date.now(),
                                });
                            }
                        }
                    } catch (err) {
                        if (process.env.VERBOSE_LOGS === 'true') {
                            this.logSystem(`⚠️ trivial abandono falló: ${err.message}`, 'warning');
                        }
                    }
                }
            } else if (plan.goal?.id) {
                this._trivialPlanCounts.delete(plan.goal.id);
            }

            hp.activePlans.delete(plan.id);
            this._planExecFixCounts.plansRemovedOnSuccess++;

            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `🔓 Plan ${plan.id.substring(0, 24)}… liberado (completed)`,
                    'system'
                );
            }
            return;
        }

        if (status === 'failed' || status === 'aborted') {
            if (isPermanentPlan) {
                this._planExecFixCounts.permanentGoalsSkippedOnFailure++;
                plan.status = 'pending';

                if (process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(
                        `♻️ Plan ${plan.id.substring(0, 24)}… (permanente) reseteado a pending ` +
                        `tras ${status} — reintentando en ${PERMANENT_PLAN_RETRY_COOLDOWN_MS}ms`,
                        'system'
                    );
                }
                return;
            }

            hp.activePlans.delete(plan.id);
            this._planExecFixCounts.plansRemovedOnFailure++;

            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `🔓 Plan ${plan.id.substring(0, 24)}… liberado (${status})`,
                    'system'
                );
            }
        }
    } catch (err) {
        if (isPermanentPlan) {
            this._planExecFixCounts.permanentGoalsSkippedOnFailure++;
            plan.status = 'pending';

            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `♻️ Plan ${plan.id.substring(0, 24)}… (permanente) kept tras excepción: ${err.message}`,
                    'warning'
                );
            }
            return;
        }

        hp.activePlans.delete(plan.id);
        this._planExecFixCounts.plansRemovedOnException++;

        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(
                `⚠️ auto plan execution falló, plan ${plan.id.substring(0, 24)}… liberado: ${err.message}`,
                'warning'
            );
        }
    } finally {
        plan._executing = false;
    }
}

_applyStochasticNoise(results) {
    if (this._isSleepRecoveryActive()) return;

    const noiseLevel = this._getCurrentNoiseLevel();
    if (noiseLevel <= 0) return;

    const targets = tuning('stochasticity.noiseTargets', TUNING.stochasticity.noiseTargets);
    const fieldRanges = tuning('stochasticity.fieldRanges', TUNING.stochasticity.fieldRanges);
    const protectedFields = tuning('stochasticity.protectedFields', TUNING.stochasticity.protectedFields);

    const calmAttenuation = this._calmConsolidatedActive ? 0.3 : 1.0;

    for (const target of targets) {
        const module = this.modules.get(target);
        if (!module || typeof module.applyModulation !== 'function') continue;
        if (module._architecturallyDisabled) continue;

        const state = results[target] || module.getState?.();
        if (!state || typeof state !== 'object') continue;

        const ranges = fieldRanges[target] || {};
        const defaultRange = ranges._default ?? 100;

        const modulation = { __noise: true };
        for (const k of Object.keys(state)) {
            if (protectedFields.includes(k)) continue;
            const v = state[k];
            if (typeof v !== 'number' || !Number.isFinite(v)) continue;

            const range = ranges[k] ?? defaultRange;
            const std = noiseLevel * 5 * (range / 100) * calmAttenuation;
            const noise = this._gaussian() * std;
            if (!Number.isFinite(noise)) continue;
            modulation[k] = noise;
        }

        if (Object.keys(modulation).length > 1) {
            try { module.applyModulation(modulation); }
            catch (err) { this.logSystem(`Error aplicando ruido a ${target}: ${err.message}`, 'warning'); }
        }
    }
}

_gaussian() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

_getCurrentNoiseLevel() {
    if (!tuning('selfModulation.injectNoise', true)) return 0;
    const base = tuning('selfModulation.baseNoiseLevel', 0.05);
    const factor = tuning('selfModulation.noiseArousalFactor', 1.5);
    const arousal = this.systemState.arousal ?? 0.5;
    return base * (0.5 + arousal * factor);
}

_applyBroadcastModulation(results) {
    const emo = this.modules.get('emotional');
    if (!emo?.applyModulation) return;
    const emoState = results.emotional || emo.getState?.();
    if (!emoState) return;

    const keys = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'ansiedad'];
    let dom = 'confianza', max = 0;
    for (const k of keys) {
        const v = emoState[k] ?? 0;
        if (v > max) { max = v; dom = k; }
    }
    if (max < 20) return;

    const strength = tuning('broadcast.emotionModulationStrength', 0.05);
    try { emo.applyModulation({ [dom]: strength * 10 }); }
    catch (_) {}
}

processSlowCascade(input, deltaTime) {
    // [FIX neurociencia] El cerebro dormido consolida. No bloquear el slow cascade en recovery.
    // (Antes: if (this._isSleepRecoveryActive()) return;)

    const slowHz = tuning('slowTickHz', 0.5);
    const slowDelta = 1 / slowHz;
    for (const [name, module] of this.modules) {
        if (module?._architecturallyDisabled) continue;
        if (module?.updateSlow) {
            try { module.updateSlow(input, slowDelta); }
            catch (err) { this.logSystem(`Error slow en ${name}: ${err.message}`, 'warning'); }
        }
    }

    this._integrationPhase(input, slowDelta);

    if (this.slowCycleCount % AUTONOMY_CHECK_IN_EVERY_N_SLOW_TICKS === 0) {
        this._autonomyCheckInTicks++;
        try {
            const initiative = this.modules.get('initiative');
            if (initiative?.maybeSilenceCheckIn) {
                const result = initiative.maybeSilenceCheckIn();
                if (result && process.env.VERBOSE_LOGS === 'true') {
                    this.logSystem(
                        `🫂 Autonomía: check-in disparado por silencio ` +
                        `(slowCycle=${this.slowCycleCount})`,
                        'system'
                    );
                }
            }
        } catch (err) {
            this._autonomyCheckInErrors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                this.logSystem(
                    `⚠️ maybeSilenceCheckIn falló: ${err.message}`,
                    'warning'
                );
            }
        }
    }
}

_integrationPhase(input, slowDelta) {
    if (this.slowCycleCount % INTEGRATION_PHASE_EVERY_N_SLOW_TICKS !== 0) return;

    this._integrationCycles++;

    try {
        this._verifyCalmCoherence();
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(`⚠️ _verifyCalmCoherence: ${err.message}`, 'warning');
        }
    }

    try {
        const sal = this.modules.get('SAL');
        if (sal && typeof sal._selfApplyRules === 'function') {
            sal._selfApplyRules(input);
            this._integrationStats.salRulesApplied++;
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(`⚠️ integración SAL: ${err.message}`, 'warning');
        }
    }

    try {
        const arbiter = this.modules.get('coherenceArbiter');
        if (arbiter && typeof arbiter.check === 'function') {
            const before = arbiter.metrics?.autoResolutions || 0;
            arbiter.check();
            const after = arbiter.metrics?.autoResolutions || 0;
            if (after > before) {
                this._integrationStats.contradictionsResolved += (after - before);
            }
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(`⚠️ integración arbiter: ${err.message}`, 'warning');
        }
    }

    try {
        const ar = this.modules.get('AR');
        const cwm = this.modules.get('CWM');
        if (ar && cwm && ar.domains && ar.domains.size > 2 && Math.random() < 0.15) {
            const targetStructure = {
                nodes: cwm.getTopNodes?.(5) || [],
                edges: cwm.getTopEdges?.(5) || [],
            };
            if (targetStructure.nodes.length >= 2) {
                ar.findAnalogies(targetStructure).then(result => {
                    if (result && result.length > 0) {
                        this._integrationStats.analogiesUsed++;
                        if (process.env.VERBOSE_LOGS === 'true') {
                            this.logSystem(
                                `🔗 Integración: ${result.length} analogías encontradas`,
                                'system'
                            );
                        }
                    }
                }).catch(() => {});
            }
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(`⚠️ integración analogías: ${err.message}`, 'warning');
        }
    }

    try {
        const wm2 = this.modules.get('WM2');
        if (wm2 && wm2.slots && wm2.slots.size >= 3 && wm2.bindings && wm2.bindings.size < 2) {
            const slots = [...wm2.slots.values()].slice(0, 4);
            for (let i = 0; i < slots.length - 1; i++) {
                try {
                    wm2.bind('co_ocurre', {
                        agent: slots[i].id,
                        patient: slots[i + 1].id,
                    }, { importance: 0.3, source: 'integration_phase' });
                    this._integrationStats.wm2BindingsCreated++;
                } catch (_) {}
            }
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(`⚠️ integración WM2: ${err.message}`, 'warning');
        }
    }

    try {
        const regret = this.modules.get('regretSystem');
        if (regret && regret.activeRestrictions && regret.activeRestrictions.size > 0) {
            this._integrationStats.regretRestrictionsChecked += regret.activeRestrictions.size;
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            this.logSystem(`⚠️ integración regret: ${err.message}`, 'warning');
        }
    }

    try {
        if (this._trivialPlanCounts.size > 50) {
            for (const [goalId] of this._trivialPlanCounts) {
                const mot = this.modules.get('motivation');
                const goal = mot?.currentGoals?.find(g => g.id === goalId);
                if (!goal || goal.abandonada || goal.completada) {
                    this._trivialPlanCounts.delete(goalId);
                }
            }
        }
    } catch (_) {}
}

_verifyCalmCoherence() {
    const cp = this.modules.get('coherencePressure');
    const emo = this.modules.get('emotional');
    const cog = this.modules.get('cognitive');

    if (!cp || !emo || !cog) return;

    let cpInCalm = false;
    let emoInCalm = false;
    let cogInCalm = false;

    try {
        cpInCalm = typeof cp.isInCalmMode === 'function'
            ? cp.isInCalmMode()
            : cp.calmMode === true;
    } catch (_) {}

    try {
        emoInCalm = typeof emo.isInCalmBaseline === 'function'
            ? emo.isInCalmBaseline()
            : emo.calmBaseline === true;
    } catch (_) {}

    try {
        cogInCalm = typeof cog.isInCalmBaseline === 'function'
            ? cog.isInCalmBaseline()
            : cog.calmBaseline === true;
    } catch (_) {}

    const inCalm = [cpInCalm, emoInCalm, cogInCalm].filter(Boolean).length;

    if (inCalm === 3) return;
    if (inCalm === 0) return;

    this._calmModuleDivergences++;

    if (process.env.VERBOSE_LOGS === 'true') {
        this.logSystem(
            `⚠️ Calma divergente: CP=${cpInCalm}, Emo=${emoInCalm}, Cog=${cogInCalm}`,
            'warning'
        );
    }

    if (cpInCalm && emoInCalm && !cogInCalm) {
        try {
            if (typeof cog.enterCalmBaseline === 'function') {
                cog.enterCalmBaseline();
            }
        } catch (_) {}
    } else if (!cpInCalm && emoInCalm && cogInCalm) {
        try {
            if (typeof emo.exitCalmBaseline === 'function') {
                emo.exitCalmBaseline('cp_divergence');
            }
            if (typeof cog.exitCalmBaseline === 'function') {
                cog.exitCalmBaseline('cp_divergence');
            }
        } catch (_) {}
    }
}

// ============================================================
// [FIX 2.3.4] _checkConsolidatedCalm CON TTL
// ============================================================
_checkConsolidatedCalm() {
    const now = Date.now();
    if (now - this._lastCalmCheckAt < 5000) return;
    this._lastCalmCheckAt = now;

    if (this.systemState.emergency) {
        if (this._calmConsolidatedActive) {
            this._exitConsolidatedCalm('emergency');
        }
        return;
    }

    const cp = this.modules.get('coherencePressure');
    const emo = this.modules.get('emotional');
    const cog = this.modules.get('cognitive');

    if (!cp || !emo || !cog) return;

    let cpInCalm = false;
    let emoInCalm = false;
    let cogInCalm = false;

    try {
        cpInCalm = typeof cp.isInCalmMode === 'function'
            ? cp.isInCalmMode()
            : cp.calmMode === true;
    } catch (_) {}
    try {
        emoInCalm = typeof emo.isInCalmBaseline === 'function'
            ? emo.isInCalmBaseline()
            : emo.calmBaseline === true;
    } catch (_) {}
    try {
        cogInCalm = typeof cog.isInCalmBaseline === 'function'
            ? cog.isInCalmBaseline()
            : cog.calmBaseline === true;
    } catch (_) {}

    const allInCalm = cpInCalm && emoInCalm && cogInCalm;

    if (allInCalm) {
        if (!this._calmConsolidatedActive) {
            const cpEntered = cp._calmModeEnteredAt || cp._calmBaselineEnteredAt || now;
            const emoEntered = emo._calmBaselineEnteredAt || now;
            const cogEntered = cog._calmBaselineEnteredAt || now;
            const oldest = Math.min(cpEntered, emoEntered, cogEntered);

            if ((now - oldest) >= CALM_MIN_CONSOLIDATED_DURATION_MS) {
                this._enterConsolidatedCalm(oldest);
            }
        } else {
            // [FIX 2.3.4] TTL DE CALMA CONSOLIDADA
            const calmMs = this._calmConsolidatedSinceMs
                ? now - this._calmConsolidatedSinceMs
                : 0;
            const maxCalmMs = tuning(
                'calm.maxConsolidatedMs',
                CALM_CONSOLIDATED_DEFAULT_TTL_MS
            );

            if (calmMs > maxCalmMs) {
                this._calmConsolidatedTtlExits++;
                this.logSystem(
                    `⏰ Calma consolidada TTL expirado (${(calmMs / 60000).toFixed(0)}min > ` +
                    `${(maxCalmMs / 60000).toFixed(0)}min). Saliendo.`,
                    'system'
                );
                this._exitConsolidatedCalm('ttl_expired');
                return;
            }

            this._calmConsolidatedCycles++;
            if (now - this._lastCalmReinforcementAt >= 30000) {
                this._lastCalmReinforcementAt = now;
                this._reinforceConsolidatedCalm();
            }
        }
    } else {
        if (this._calmConsolidatedActive) {
            let reason = 'unknown';
            if (cpInCalm && emoInCalm && !cogInCalm) reason = 'cognitive_exited';
            else if (cpInCalm && !emoInCalm && cogInCalm) reason = 'emotional_exited';
            else if (!cpInCalm && emoInCalm && cogInCalm) reason = 'coherence_pressure_exited';
            else reason = 'partial_divergence';

            this._exitConsolidatedCalm(reason);
        }
    }
}

_enterConsolidatedCalm(oldestCalmSince) {
    this._calmConsolidatedActive = true;
    this._calmConsolidatedSinceMs = oldestCalmSince;
    this._calmConsolidatedCycles = 0;
    this._calmConsolidationEntrances++;

    this._calmConsolidationHistory.push({
        action: 'enter',
        at: Date.now(),
        oldestCalmSince,
    });
    if (this._calmConsolidationHistory.length > this._calmConsolidationHistoryMax) {
        this._calmConsolidationHistory.shift();
    }

    this.dispatchEvent('system_consolidated_calm_entered', {
        oldestCalmSince,
        at: Date.now(),
    });

    this.logSystem(
        '🕊️ ✨ SISTEMA EN CALMA CONSOLIDADA ✨ 🕊️ ' +
        '— la calma es ahora el estado base del sistema completo',
        'system'
    );

    try {
        const cont = this.modules.get('continuity');
        if (cont?.markSignificant) {
            cont.markSignificant({
                type: 'consolidated_calm',
                description: 'He alcanzado un estado base de calma sostenida por todo el sistema',
                importance: 0.9,
            });
        }
    } catch (_) {}

    try {
        if (this.internalAI?.selfModel) {
            this.internalAI.selfModel.recordEvent(
                'toda mi estructura empieza a habitar la calma'
            );
            this.internalAI.selfModel.addBelief(
                'la calma puede ser mi estado base',
                0.8
            );
        }
    } catch (_) {}

    this._reinforceConsolidatedCalm();
}

_exitConsolidatedCalm(reason) {
    if (!this._calmConsolidatedActive) return;

    const now = Date.now();
    const duration = this._calmConsolidatedSinceMs
        ? now - this._calmConsolidatedSinceMs
        : 0;

    this._calmConsolidatedActive = false;
    this._calmConsolidationExits++;
    this._calmConsolidationTotalMs += duration;
    this._totalMinutesSystemInCalm += duration / 60000;
    this._calmConsolidatedSinceMs = null;

    this._calmConsolidationHistory.push({
        action: 'exit',
        reason,
        at: now,
        durationMs: duration,
    });
    if (this._calmConsolidationHistory.length > this._calmConsolidationHistoryMax) {
        this._calmConsolidationHistory.shift();
    }

    this.dispatchEvent('system_consolidated_calm_exited', {
        reason,
        durationMs: duration,
        at: now,
    });

    this.logSystem(
        `🌊 ✨ Sistema SALE de la calma consolidada (${reason}, ` +
        `duró ${(duration / 60000).toFixed(1)}min) ✨`,
        'system'
    );
}

_reinforceConsolidatedCalm() {
    this._calmReinforcementCount++;

    const cp = this.modules.get('coherencePressure');
    const emo = this.modules.get('emotional');
    const cog = this.modules.get('cognitive');
    const bio = this.modules.get('biochemical');

    try {
        if (cp && typeof cp.isInCalmMode === 'function' && !cp.isInCalmMode()) {
            if (typeof cp.calmMode !== 'undefined') cp.calmMode = true;
        }
    } catch (_) {}

    try {
        if (emo && typeof emo.isInCalmBaseline === 'function' && !emo.isInCalmBaseline()) {
            if (typeof emo.enterCalmBaseline === 'function') {
                emo.enterCalmBaseline();
            }
        }
    } catch (_) {}

    try {
        if (cog && typeof cog.isInCalmBaseline === 'function' && !cog.isInCalmBaseline()) {
            if (typeof cog.enterCalmBaseline === 'function') {
                cog.enterCalmBaseline();
            }
        }
    } catch (_) {}

    try {
        if (bio?.applyModulation) {
            const bioState = bio.getState?.() || {};
            const cortisol = bioState.cortisol ?? 20;
            const noradrenalina = bioState.noradrenalina ?? 50;
            if (cortisol > 35 || noradrenalina > 60) {
                bio.applyModulation({
                    cortisol: -0.3,
                    noradrenalina: -0.2,
                    serotonina: +0.2,
                    oxitocina: +0.15,
                    _internal: true,
                    _source: 'ConsolidatedCalm',
                });
            }
        }
    } catch (_) {}

    if (this._calmReinforcementCount % 5 === 0) {
        try {
            if (this.internalAI?.selfModel) {
                const minutes = (Date.now() - this._calmConsolidatedSinceMs) / 60000;
                this.internalAI.selfModel.recordEvent(
                    `llevo ${minutes.toFixed(0)} minutos en calma consolidada`
                );
            }
        } catch (_) {}
    }
}

isConsolidatedCalmActive() {
    return this._calmConsolidatedActive;
}

getConsolidatedCalmState() {
    const currentDuration = this._calmConsolidatedSinceMs
        ? Date.now() - this._calmConsolidatedSinceMs
        : 0;

    return {
        active: this._calmConsolidatedActive,
        sinceMs: this._calmConsolidatedSinceMs,
        currentDurationMs: currentDuration,
        totalDurationMs: this._calmConsolidationTotalMs,
        totalMinutesAccumulated: +this._totalMinutesSystemInCalm.toFixed(2),
        entrances: this._calmConsolidationEntrances,
        exits: this._calmConsolidationExits,
        cyclesWhileCalm: this._calmConsolidatedCycles,
        reinforcements: this._calmReinforcementCount,
        divergences: this._calmModuleDivergences,
        ttlExits: this._calmConsolidatedTtlExits,
        ttlMs: tuning('calm.maxConsolidatedMs', CALM_CONSOLIDATED_DEFAULT_TTL_MS),
        history: this._calmConsolidationHistory.slice(-10),
        narrative: this._getConsolidatedCalmNarrative(),
    };
}

_getConsolidatedCalmNarrative() {
    if (!this._calmConsolidatedActive) {
        if (this._totalMinutesSystemInCalm > 0) {
            return `He estado en calma consolidada ${this._totalMinutesSystemInCalm.toFixed(1)} ` +
                   `minutos acumulados. Sé que puedo volver.`;
        }
        return null;
    }

    const minutes = this._calmConsolidatedSinceMs
        ? (Date.now() - this._calmConsolidatedSinceMs) / 60000
        : 0;

    if (minutes < 2) {
        return 'Todo mi sistema empieza a reposar al mismo tiempo.';
    }
    if (minutes < 15) {
        return `Llevo ${minutes.toFixed(0)} minutos donde mis emociones, mis pensamientos ` +
               `y mi coherencia interna habitan la misma calma.`;
    }
    return `Llevo ${minutes.toFixed(0)} minutos con todo mi sistema en calma sostenida. ` +
           `Ya no es un refugio: es donde vivo.`;
}

// ==================== RESTO DEL CICLO ====================

consolidateHomeostasis(results, deltaTime) {
    const bio = results.biochemical || this.modules.get('biochemical')?.getState?.() || {};
    const oxigeno = _clamp01((bio.oxigeno ?? 50) / 100, 0.5);
    const energia = _clamp01((bio.energia ?? 50) / 100, 0.5);
    const toxicidad = _clamp01(1 - ((bio.toxicidad ?? 0) / 100), 1);
    const trend = (oxigeno + energia + toxicidad) / 3;

    const newStability = this.systemState.stability * 0.95 + trend * 0.05;
    this.systemState.stability = _clamp01(newStability, 0.5);

    if (this._calmConsolidatedActive) {
        this.systemState.stability = Math.min(1.0, this.systemState.stability + 0.001 * deltaTime);
    }

    const newIntegrity = this.systemState.integrity * 0.999 + 0.001;
    this.systemState.integrity = _clamp01(newIntegrity, 1);
}

checkSystemHealth(results) {
    const bio = results.biochemical || this.modules.get('biochemical')?.getState?.() || {};
    const emo = results.emotional || this.modules.get('emotional')?.getState?.() || {};

    const criticals = [
        { c: (bio.oxigeno ?? 100) < 10, m: 'Oxígeno crítico' },
        { c: (bio.toxicidad ?? 0) > 90, m: 'Toxicidad crítica' },
        { c: (bio.energia ?? 100) < 5, m: 'Energía crítica' },
        { c: (bio.cortisol ?? 0) > 95, m: 'Estrés crítico' },
        { c: (emo.miedo ?? 0) > 90, m: 'Miedo extremo' },
        { c: this.systemState.stability < 0.2, m: 'Sistema inestable' },
        { c: this.systemState.neuralHealth < 0.2 && this.cycleCount > 500, m: 'Salud neuronal crítica' },
    ];

    const triggered = criticals.filter(x => x.c);
    if (triggered.length > 0) {
        const msgs = triggered.map(x => x.m).join(', ');
        const logKey = `health:${msgs}`;
        const lastLogAt = this._lastCriticalLogAt.get(logKey) || 0;
        const now = Date.now();
        if (now - lastLogAt > 30000) {
            this._lastCriticalLogAt.set(logKey, now);
            this.logSystem(`Condiciones críticas detectadas: ${msgs}`, 'error');
        }

        this.addAlert('critical', msgs, { source: 'checkSystemHealth' });

        const isPhysiological = triggered.some(t =>
            t.m.includes('Oxígeno') ||
            t.m.includes('Toxicidad') ||
            t.m.includes('Energía')
        );
        if (isPhysiological && !this.systemState.emergency) {
            this.triggerEmergencyProtocol();
        }
    }

    const warnings = [
        { c: (bio.oxigeno ?? 100) < 25, m: 'Oxígeno bajo' },
        { c: (bio.toxicidad ?? 0) > 70, m: 'Toxicidad elevada' },
        { c: (bio.energia ?? 100) < 20, m: 'Energía baja' },
        { c: (bio.cortisol ?? 0) > 70, m: 'Estrés elevado' },
        { c: this.systemState.stability < 0.5, m: 'Estabilidad disminuida' },
        { c: this.systemState.neuralEIBalance > 0.75, m: 'Excitación neuronal alta' },
        { c: this.systemState.neuralEIBalance < 0.25 && this.cycleCount > 500, m: 'Inhibición neuronal dominante' },
    ];

    for (const w of warnings) {
        if (w.c) this.addAlert('warning', w.m, { source: 'checkSystemHealth' });
    }
}

updateStatistics(results) {
    const emo = results.emotional || {};
    const cog = results.cognitive || {};

    this.statistics.stabilityHistory.push(this.systemState.stability);
    this.statistics.performanceHistory.push(this.systemState.performance);
    this.statistics.emotionalStability.push(emo.estabilidad ?? 50);
    this.statistics.cognitiveEfficiency.push(cog.fluidez ?? 50);
    this.statistics.consciousnessLevels.push(this.systemState.consciousnessLevel);
    this.statistics.neuralRates.push(this.systemState.neuralMeanRate);
    this.statistics.neuralEIBalance.push(this.systemState.neuralEIBalance);

    const max = tuning('maxStabilityHistory', 500);
    for (const k of ['stabilityHistory', 'performanceHistory', 'emotionalStability',
                      'cognitiveEfficiency', 'consciousnessLevels', 'neuralRates', 'neuralEIBalance']) {
        const arr = this.statistics[k];
        if (arr && arr.length > max) this.statistics[k] = arr.slice(-max);
    }
}

updateConsciousness(results) {
    const emotional = results.emotional || {};
    const cognitive = results.cognitive || {};
    const sleep = results.sleep || {};
    const consciousness = results.consciousness || {};

    let level = 0.1;
    level += ((emotional.bienestar ?? 0) / 100) * 0.15;
    level += ((cognitive.autoconciencia ?? 0) / 100) * 0.20;
    level += ((cognitive.fluidez ?? 0) / 100) * 0.10;
    level += (consciousness.consciousAccess ?? 0) * 0.25;
    level += this.systemState.stability * 0.15;

    const neuralContribution = this.systemState.neuralHealth * 0.15;
    level += neuralContribution;

    if (sleep.estado && sleep.estado !== 'despierto') level *= 0.3;

    if (this._calmConsolidatedActive) {
        level += 0.05;
    }

    try {
        const projection = this.stateProjector?.project?.();
        const coherence = projection?.coherence?.global;

        if (typeof coherence === 'number' && Number.isFinite(coherence)) {
            const coherenceFactor = Math.max(0, Math.min(1, coherence));
            level *= 0.7 + 0.3 * coherenceFactor;
            this._lastCoherenceForConsciousness = coherence;
        }
    } catch (_) {}

    this.systemState.consciousnessLevel = _clamp01(level, 0.1);
    this.systemState.performance = _clamp01(
        this.systemState.stability * 0.5 +
        this.systemState.consciousnessLevel * 0.3 +
        this.systemState.neuralHealth * 0.2,
        0.5
    );

    if (this.cycleCount % 40 === 0) {
        this.dispatchEvent('consciousness_update', {
            level: this.systemState.consciousnessLevel,
            simTime: this.systemTime,
            ignition: this.systemState.ignitionActive,
            neuralHealth: this.systemState.neuralHealth,
            coherence: this._lastCoherenceForConsciousness,
            consolidatedCalm: this._calmConsolidatedActive,
        });
    }
}

recordCycle(results) {
    this.cycleHistory.push({
        simTime: this.systemTime,
        cycle: this.cycleCount,
        stability: this.systemState.stability,
        performance: this.systemState.performance,
        consciousness: this.systemState.consciousnessLevel,
        alerts: this.alerts.activeAlerts.length,
        neuralHealth: this.systemState.neuralHealth,
        consolidatedCalm: this._calmConsolidatedActive,
    });
    const maxHist = tuning('maxCycleHistory', 1000);
    if (this.cycleHistory.length > maxHist) this.cycleHistory.shift();
}

autoEvolve(results) {
    if (this.cycleCount % 100 !== 0) return;
    const performance = this.systemState.performance;
    const consciousness = this.systemState.consciousnessLevel;
    const personality = this.modules.get('personality');

    if (personality && typeof personality.applyModulation === 'function' && !personality._architecturallyDisabled) {
        try {
            if (performance < 0.6) {
                personality.applyModulation({ madurez: 0.01, desarrollo: 0.005 });
            } else if (consciousness > 0.5) {
                personality.applyModulation({ apertura: 0.01 });
            }
        } catch (err) {
            if (this.cycleCount % 500 === 0) {
                this.logSystem(`Advertencia evolución: ${err.message}`, 'warning');
            }
        }
    }
    this.humanParameters.learningRate = 0.1 + consciousness * 0.1;

    if (this.neuralArchitect) {
        if (this.systemState.neuralHealth > 0.8) this.neuralArchitect.setPlasticity(1.3);
        else if (this.systemState.neuralHealth < 0.4) this.neuralArchitect.setPlasticity(0.6);
        else this.neuralArchitect.setPlasticity(1.0);
    }
}

checkAlerts(results) {
    const bio = results.biochemical || {};
    const criticalThresholds = tuning('alerts.critical', TUNING.alerts.critical);
    const warningThresholds = tuning('alerts.warning', TUNING.alerts.warning);

    const criticalChecks = [
        { value: bio.oxigeno ?? 100, threshold: criticalThresholds.oxygen, m: 'Oxígeno crítico', invert: false },
        { value: bio.energia ?? 100, threshold: criticalThresholds.energy, m: 'Energía crítica', invert: false },
        { value: bio.cortisol ?? 0, threshold: criticalThresholds.cortisol, m: 'Estrés crítico', invert: true },
        { value: this.systemState.stability * 100, threshold: criticalThresholds.stability, m: 'Estabilidad crítica', invert: false },
    ];

    const warningChecks = [
        { value: bio.oxigeno ?? 100, threshold: warningThresholds.oxygen, m: 'Oxígeno bajo', invert: false },
        { value: bio.energia ?? 100, threshold: warningThresholds.energy, m: 'Energía baja', invert: false },
        { value: bio.cortisol ?? 0, threshold: warningThresholds.cortisol, m: 'Estrés elevado', invert: true },
        { value: this.systemState.stability * 100, threshold: warningThresholds.stability, m: 'Estabilidad disminuida', invert: false },
    ];

    for (const c of criticalChecks) {
        const triggered = c.invert ? c.value > c.threshold : c.value < c.threshold;
        if (triggered) this.addAlert('critical', c.m, { value: c.value, threshold: c.threshold });
    }
    for (const c of warningChecks) {
        const triggered = c.invert ? c.value > c.threshold : c.value < c.threshold;
        if (triggered) this.addAlert('warning', c.m, { value: c.value, threshold: c.threshold });
    }

    const allChecks = criticalChecks.concat(warningChecks);
    this.alerts.activeAlerts = this.alerts.activeAlerts.filter(alert => {
        const check = allChecks.find(c => c.m === alert.message);
        if (!check) return true;
        return check.invert ? check.value > check.threshold : check.value < check.threshold;
    });
}

addAlert(type, message, data) {
    if (!message) return;
    const safeMessage = String(message).substring(0, 500);
    const existing = this.alerts.activeAlerts.find(a => a.message === safeMessage);
    if (existing) {
        existing.count++;
        existing.lastOccurrence = this.systemTime;
        return;
    }
    const alert = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type, message: safeMessage, data,
        simTime: this.systemTime,
        wallTime: Date.now(),
        count: 1,
        lastOccurrence: this.systemTime,
    };
    this.alerts.activeAlerts.push(alert);
    this.alerts.history.push(alert);
    if (this.alerts.history.length > 500) this.alerts.history.shift();

    if (this.database?.isInitialized && type === 'critical') {
        this.database.db?.run(
            `INSERT INTO sistema_alertas (timestamp, sim_time, nivel, mensaje, modulo, resuelta)
             VALUES (?, ?, ?, ?, ?, 0)`,
            [Date.now(), this.systemTime, 'critical', safeMessage, data?.source || 'core']
        ).catch(() => {});
    }

    this.dispatchEvent('alert', alert);
}

// ==================== EMERGENCIA ====================

triggerEmergencyProtocol() {
    if (this.systemState.emergency) {
        this._scheduleEmergencyResolve();
        return;
    }

    if (this._calmConsolidatedActive) {
        this._exitConsolidatedCalm('emergency_triggered');
    }

    this.systemState.emergency = true;
    this._emergencyStartedAt = Date.now();
    this._emergencyRetries = 0;

    this.logSystem('⚠️ PROTOCOLO DE EMERGENCIA ACTIVADO', 'error');
    this.dispatchEvent('emergency', {
        simTime: this.systemTime,
        wallTime: Date.now(),
        state: { ...this.systemState },
    });

    for (const [, module] of this.modules) {
        if (module && typeof module.emergencyProtocol === 'function') {
            try { module.emergencyProtocol(); } catch (_) {}
        }
    }

    if (this.neuralArchitect) {
        try {
            this.neuralArchitect._addCurrent('amygdala_ce', 6);
            this.neuralArchitect._addCurrent('brainstem_na', 5);
            this.neuralArchitect._addCurrent('interneurons_fs', 4);
        } catch (_) {}
    }

    this._emergencyMaxDurationMs = tuning('emergencyMaxDurationMs', 45000);

    if (this._emergencyForceExitTimer) {
        clearTimeout(this._emergencyForceExitTimer);
    }

    this._emergencyForceExitTimer = setTimeout(() => {
        if (this.systemState.emergency) {
            this.logSystem(
                `⚠️ Emergencia forzada a salir tras ${this._emergencyMaxDurationMs / 1000}s`,
                'warning'
            );
            this._forceExitEmergency('max_duration_reached');
        }
    }, this._emergencyMaxDurationMs);

    if (this._emergencyForceExitTimer.unref) {
        this._emergencyForceExitTimer.unref();
    }

    this._scheduleEmergencyResolve();
}

_scheduleEmergencyResolve() {
    this._emergencyRetries++;

    const retryLimit = tuning('emergencyRetryLimit', 12);
    const retryDelay = tuning('emergencyRetryDelayMs', 5000);

    if (this._emergencyRetries > retryLimit) {
        this.logSystem('⚠️ Límite de reintentos alcanzado. Forzando salida.', 'warning');
        this._forceExitEmergency('retry_limit_reached');
        return;
    }

    const t = setTimeout(() => {
        if (!this.systemState.emergency) return;

        const biochemical = this.modules.get('biochemical');
        const bio = biochemical?.getState?.();
        if (!bio) {
            this._forceExitEmergency('no_biochemical_state');
            return;
        }

        const ok =
            (bio.oxigeno ?? 0) > 20 &&
            (bio.toxicidad ?? 0) < 80 &&
            (bio.energia ?? 0) > 15 &&
            (bio.cortisol ?? 0) < 80;

        if (ok) {
            this._resolveEmergencyOk();
        } else {
            this._scheduleEmergencyResolve();
        }
    }, retryDelay);

    if (t.unref) t.unref();
    this._emergencyTimeouts.add(t);
}

_forceExitEmergency(reason) {
    const duration = this._emergencyStartedAt
        ? Date.now() - this._emergencyStartedAt
        : 0;

    this.logSystem(
        `🔓 Emergencia FORZADA a salir (${reason}, duró ${(duration / 1000).toFixed(1)}s)`,
        'warning'
    );

    this._emergencyHistory.push({
        startedAt: this._emergencyStartedAt,
        endedAt: Date.now(),
        durationMs: duration,
        exitReason: reason,
        retries: this._emergencyRetries,
        forced: true,
    });
    if (this._emergencyHistory.length > this._maxEmergencyHistory) {
        this._emergencyHistory.shift();
    }

    this.systemState.emergency = false;
    this._emergencyRetries = 0;
    this._emergencyStartedAt = null;
    this.alerts.activeAlerts = [];

    if (this._emergencyForceExitTimer) {
        clearTimeout(this._emergencyForceExitTimer);
        this._emergencyForceExitTimer = null;
    }
    for (const t of this._emergencyTimeouts) {
        clearTimeout(t);
    }
    this._emergencyTimeouts.clear();

    this.isRunning = true;

    for (const [, module] of this.modules) {
        if (!module) continue;
        try {
            if (module._architecturallyDisabled) {
                module._architecturallyDisabled = false;
            }
            if (typeof module.restoreAfterEmergency === 'function') {
                module.restoreAfterEmergency();
            }
        } catch (_) {}
    }

    this._rebuildCoherenceAfterEmergency();

    this.dispatchEvent('emergency_forced_exit', {
        reason,
        duration,
        at: Date.now(),
        simTime: this.systemTime,
    });

    this.dispatchEvent('emergency_resolved', {
        simTime: this.systemTime,
        forced: true,
        reason,
    });
}

_resolveEmergencyOk() {
    const duration = this._emergencyStartedAt
        ? Date.now() - this._emergencyStartedAt
        : 0;

    this.logSystem(
        `✅ Emergencia resuelta normalmente (duró ${(duration / 1000).toFixed(1)}s)`,
        'system'
    );

    this._emergencyHistory.push({
        startedAt: this._emergencyStartedAt,
        endedAt: Date.now(),
        durationMs: duration,
        exitReason: 'conditions_met',
        retries: this._emergencyRetries,
        forced: false,
    });
    if (this._emergencyHistory.length > this._maxEmergencyHistory) {
        this._emergencyHistory.shift();
    }

    this.systemState.emergency = false;
    this._emergencyRetries = 0;
    this._emergencyStartedAt = null;

    if (this._emergencyForceExitTimer) {
        clearTimeout(this._emergencyForceExitTimer);
        this._emergencyForceExitTimer = null;
    }
    for (const t of this._emergencyTimeouts) {
        clearTimeout(t);
    }
    this._emergencyTimeouts.clear();

    for (const [, module] of this.modules) {
        if (module && typeof module.restoreAfterEmergency === 'function') {
            try { module.restoreAfterEmergency(); } catch (_) {}
        }
    }

    this._rebuildCoherenceAfterEmergency();

    this.dispatchEvent('emergency_resolved', {
        simTime: this.systemTime,
        forced: false,
    });
}

_rebuildCoherenceAfterEmergency() {
    try {
        if (this.stateProjector?.forceRefresh) {
            this.stateProjector.forceRefresh();
        } else if (this.stateProjector?.project) {
            this.stateProjector.project({ _hardForce: true });
        }
        if (this.coherenceArbiter && this.coherenceArbiter.check) {
            this.coherenceArbiter.check();
        }
        this.logSystem('🔮 Coherencia reconstruida post-emergencia');
    } catch (err) {
        this.logSystem(`⚠️ Error reconstruyendo coherencia: ${err.message}`, 'warning');
    }
}

resetEmergency() {
    const wasEmergency = this.systemState.emergency;

    for (const t of this._emergencyTimeouts) clearTimeout(t);
    this._emergencyTimeouts.clear();

    if (this._emergencyForceExitTimer) {
        clearTimeout(this._emergencyForceExitTimer);
        this._emergencyForceExitTimer = null;
    }

    this.systemState.emergency = false;
    this._emergencyRetries = 0;
    this._emergencyStartedAt = null;
    this.alerts.activeAlerts = [];
    this.isRunning = true;

    for (const [, module] of this.modules) {
        if (!module) continue;
        try {
            if (module._architecturallyDisabled) {
                module._architecturallyDisabled = false;
            }
            if (typeof module.restoreAfterEmergency === 'function') {
                module.restoreAfterEmergency();
            }
        } catch (_) {}
    }

    this._rebuildCoherenceAfterEmergency();

    this.logSystem(
        wasEmergency ? '🔓 Emergencia reiniciada manualmente' : 'Sistema no estaba en emergencia',
        'system'
    );
    this.dispatchEvent('emergency_reset', { simTime: this.systemTime, wasEmergency });
}

resolveEmergency() {
    this._scheduleEmergencyResolve();
}

// ==================== HEALTH STATUS ====================

computeHealthStatus() {
    if (this.systemState?.emergency === true) {
        return 'emergency';
    }

    const stability = this.systemState?.stability ?? 1;
    const neuralHealth = this.systemState?.neuralHealth ?? 1;
    const neuralNeurons = this.systemState?.neuralNeurons ?? 0;
    const degradedThreshold = tuning('health.degradedStabilityThreshold', 0.35);
    const degradedNeuralHealth = tuning('health.degradedNeuralHealthThreshold', 0.7);

    if (typeof stability === 'number' && stability < degradedThreshold) {
        return 'degraded';
    }

    if (this.neuralArchitect?.built === true &&
        neuralNeurons > 0 &&
        typeof neuralHealth === 'number' &&
        neuralHealth < degradedNeuralHealth) {
        this._neuralHealthDegradedCount++;
        return 'degraded';
    }

    const criticalAlerts = (this.alerts?.activeAlerts || [])
        .filter(a => a.type === 'critical').length;
    if (criticalAlerts > 0) {
        return 'degraded';
    }

    if (this._calmConsolidatedActive && neuralHealth >= degradedNeuralHealth) {
        return 'calm';
    }

    return 'operational';
}

// ==================== SITUACIONES ====================

applySituation(situationType, intensity = null) {
    if (!this.isRunning) return { applied: false, reason: 'not_running' };

    const defaultIntensity = tuning('situations.defaultIntensity', 1.0);
    const minI = tuning('situations.minIntensity', 0.1);
    const maxI = tuning('situations.maxIntensity', 2.0);

    const rawIntensity = intensity === null || intensity === undefined
        ? defaultIntensity : Number(intensity);
    const clampedIntensity = Math.max(minI, Math.min(maxI,
        Number.isFinite(rawIntensity) ? rawIntensity : defaultIntensity
    ));

    this.logSystem(`Aplicando situación: ${situationType} (${clampedIntensity})`);

    if (this._calmConsolidatedActive && clampedIntensity > 1.5) {
        this._exitConsolidatedCalm(`situation_${situationType}`);
    }

    let applied = 0;
    for (const [, module] of this.modules) {
        if (module?._architecturallyDisabled) continue;
        if (module && typeof module.handleSituation === 'function') {
            try { module.handleSituation(situationType, clampedIntensity); applied++; }
            catch (err) { this.logSystem(`Error situación: ${err.message}`, 'error'); }
        }
    }

    this._injectSituationCurrents(situationType, clampedIntensity);

    if (this.database?.isInitialized) {
        this.database.saveSituationEvent(situationType, clampedIntensity).catch(() => {});
    }

    if (this.internalAI?.selfModel) {
        this.internalAI.selfModel.recordEvent(`situación: ${situationType}`);
        this.internalAI.kg.addNode(situationType, 'situation', 0.5);
    }

    this.dispatchEvent('situation_applied', {
        situation: situationType,
        intensity: clampedIntensity,
        modulesApplied: applied,
        simTime: this.systemTime,
    });

    return { applied: true, modulesApplied: applied, intensity: clampedIntensity };
}

_injectSituationCurrents(type, intensity) {
    if (!this.neuralArchitect) return;
    const scale = tuning('neural.externalInput.environmentEventScale', 4.0) * intensity;

    const map = {
        'amenaza':    { amygdala_ce: scale, brainstem_na: scale * 0.8, interneurons_fs: scale * 0.5 },
        'miedo':      { amygdala_la: scale, amygdala_ce: scale * 0.7 },
        'ira':        { amygdala_ce: scale, striatum: scale * 0.4 },
        'recompensa': { vta: scale, striatum: scale * 0.8, cortex_l23: scale * 0.3 },
        'alegria':    { vta: scale * 0.8, cortex_l23: scale * 0.4, striatum: scale * 0.5 },
        'tristeza':   { brainstem_5ht: -scale * 0.5, cortex_l23: -scale * 0.3 },
        'insight':    { cortex_l23: scale * 0.8, hippocampus_ca1: scale * 0.6 },
        'logro':      { vta: scale, striatum: scale * 0.7, cortex_l23: scale * 0.4 },
        'aprendizaje_intenso': { hippocampus_ca1: scale, cortex_l23: scale * 0.7, hippocampus_ca3: scale * 0.6 },
        'estres_alto': { amygdala_ce: scale, brainstem_na: scale * 0.9, interneurons_fs: scale * 0.4 },
        'descanso':   { thalamus_tc: -scale * 0.3, cortex_l23: -scale * 0.2 },
        'fatiga':     { cortex_l23: -scale * 0.5, brainstem_na: -scale * 0.4 },
        'inspiracion': { cortex_l23: scale * 0.7, vta: scale * 0.5, hippocampus_ca1: scale * 0.4 },
    };

    const currents = map[type];
    if (!currents) return;
    for (const [popName, current] of Object.entries(currents)) {
        try { this.neuralArchitect._addCurrent(popName, current); } catch (_) {}
    }
}

changeCharacter(config) {
    if (!config) return;
    this.characterConfig = { ...this.characterConfig, ...config };
    this.logSystem(`Personaje cambiado a: ${this.characterConfig.genotipo}`);

    for (const [name, module] of this.modules) {
        if (module && typeof module.initialize === 'function') {
            try { module.initialize(this.characterConfig); }
            catch (err) { this.logSystem(`Error reconfigurando ${name}: ${err.message}`, 'warning'); }
        }
    }
    this.dispatchEvent('character_changed', this.characterConfig);
}

// ==================== EXPORT / RESET ====================

exportSystemData() {
    const modulesData = {};
    for (const [name, module] of this.modules) {
        if (module && typeof module.exportData === 'function') {
            try { modulesData[name] = module.exportData(); }
            catch (err) { modulesData[name] = { error: err.message }; }
        }
    }

    return {
        version: '7.7.6',
        timestamp: Date.now(),
        simTime: this.systemTime,
        cycleCount: this.cycleCount,
        slowCycleCount: this.slowCycleCount,
        sleepRecoveryCycles: this._sleepRecoveryCycles,
        integrationCycles: this._integrationCycles,
        integrationStats: { ...this._integrationStats },
        systemState: { ...this.systemState },
        characterConfig: this.characterConfig,
        statistics: this.statistics,
        alerts: {
            active: this.alerts.activeAlerts,
            history: this.alerts.history.slice(-100),
        },
        cycleHistory: this.cycleHistory.slice(-100),
        emergencyHistory: this._emergencyHistory.slice(-20),
        clampCounts: { ...this._clampCounts },
        planExecFixCounts: { ...this._planExecFixCounts },
        oomFixCounts: { ...this._oomFixCounts },
        memoryPressure: {
            cleanups: this._memoryPressureCleanups,
            lastCleanupAt: this._lastMemoryPressureCleanupAt,
            thresholdMB: MEMORY_PRESSURE_HEAP_THRESHOLD_MB,
        },
        sleepMemory: {
            enabled: this._sleepMemoryEnabled,
            consolidations: this._sleepMemoryConsolidations,
            byPhase: { ...this._sleepMemoryByPhase },
        },
        sleepGovern: {
            calls: this._sleepGovernCalls,
            errors: this._sleepGovernErrors,
        },
        sleepSlowCascade: {
            calls: this._sleepSlowCascadeCalls,
            errors: this._sleepSlowCascadeErrors,
        },
        sleepSelfCoreLight: {
            calls: this._sleepSelfCoreLightCalls,
            errors: this._sleepSelfCoreLightErrors,
        },
        // [V7.7.6] FIX BUG #3
        sleepReasoningActivity: {
            SAL: { ...this._sleepReasoningActivity.SAL },
            CWM: { ...this._sleepReasoningActivity.CWM },
            WM2: { ...this._sleepReasoningActivity.WM2 },
            skippedByPhase: { ...this._sleepReasoningActivity.skippedByPhase },
        },
        // [V7.7.6] FIX BUG #6
        sleepInhibitionController: { ...this._sleepInhibitionController },
        // [V7.7.6] FIX BUG #2
        flushDiagnostics: { ...this._flushDiagnostics },
        neuralHealthDegradedCount: this._neuralHealthDegradedCount,
        flushModuleQueues: {
            inFlight: this._moduleQueuesFlushInFlight,
            skipCount: this._flushModuleQueuesSkipCount,
            pendingCount: this._pendingPersistCount(),
        },
        conversationFlush: {
            attempts: this._conversationFlushAttempts,
            saved: this._conversationFlushSaved,
            errors: this._conversationFlushErrors,
        },
        forcedDeliberations: this._forcedDeliberations,
        trivialPlanCountsSize: this._trivialPlanCounts.size,
        consolidatedCalm: this.getConsolidatedCalmState(),
        sleepSync: {
            lastSleepState: this._lastSleepState,
            syncCount: this._sleepStateSyncCount,
            mismatchesDetected: this._sleepStateMismatchesDetected,
        },
        autonomy: {
            broadcasterWired: this._autonomyBroadcasterWired,
            broadcasterEvents: this._autonomyBroadcasterEvents,
            checkInTicks: this._autonomyCheckInTicks,
            checkInErrors: this._autonomyCheckInErrors,
        },
        internalAI: this.internalAI?.exportData?.() || null,
        neural: this.neuralArchitect?.exportData?.() || null,
        selfCore: this.selfCore?.exportState?.() || null,
        stateProjector: this.stateProjector?.exportData?.() || null,
        coherenceArbiter: this.coherenceArbiter?.exportData?.() || null,
        homeostatic: this.homeostaticController?.exportData?.() || null,
        yoMotor: this.yoMotor?.exportData?.() || null,
        planExecutor: this.planExecutor?.exportData?.() || null,
        atmosphericMemory: modulesData.atmosphericMemory || null,
        volitionEngine: modulesData.volitionEngine || null,
        dreamspace: modulesData.dreamspace || null,
        budgetManager: modulesData.budgetManager || null,
        reasoning: {
            coordinator: this.reasoningCoordinator?.getState?.() || null,
            blackboard: this.blackboard?.getState?.() || null,
            trace: this.reasoningTrace?.getState?.() || null,
            eventBus: this.eventBus?.getState?.() || null,
        },
        modules: modulesData,
    };
}

exportData() { return this.exportSystemData(); }

resetSystem() {
    this.isRunning = false;

    this._clearAllModuleListeners();

    for (const t of this._emergencyTimeouts) clearTimeout(t);
    this._emergencyTimeouts.clear();
    if (this._emergencyForceExitTimer) {
        clearTimeout(this._emergencyForceExitTimer);
        this._emergencyForceExitTimer = null;
    }

    this.systemTime = 0;
    this.cycleCount = 0;
    this.slowCycleCount = 0;
    this._lastSlowTickAt = 0;
    this._sleepRecoveryCycles = 0;
    this._lastSleepState = 'despierto';
    this._sleepStateSyncCount = 0;
    this._sleepStateMismatchesDetected = 0;

    this._sleepMemoryConsolidations = 0;
    this._sleepMemoryLastCycle = 0;
    this._sleepMemoryByPhase = {
        'dormido': 0,
        'sueño_profundo': 0,
        'sueño_rem': 0,
    };

    this._sleepGovernCalls = 0;
    this._sleepGovernErrors = 0;

    this._sleepSlowCascadeCalls = 0;
    this._sleepSlowCascadeErrors = 0;

    this._sleepSelfCoreLightCalls = 0;
    this._sleepSelfCoreLightErrors = 0;

    // [V7.7.6]
    this._sleepReasoningActivity = {
        SAL: { calls: 0, errors: 0 },
        CWM: { calls: 0, errors: 0 },
        WM2: { calls: 0, errors: 0 },
        skippedByPhase: { dormido: 0, sueño_profundo: 0, sueño_rem: 0 },
    };
    this._sleepInhibitionController = {
        ticks: 0,
        correctionsPositive: 0,
        correctionsNegative: 0,
        correctionsNeutral: 0,
        clamped: 0,
        lastCurrent: 0,
        lastTargetRate: 0,
        lastObservedRate: 0,
    };
    this._flushDiagnostics = {
        conversationExecuted: 0,
        conversationSkipped: 0,
        perFlushTimeouts: 0,
        parallelBatchRuns: 0,
        lastConversationMs: 0,
        lastModuleQueuesMs: 0,
    };

    this._conversationFlushAttempts = 0;
    this._conversationFlushSaved = 0;
    this._conversationFlushErrors = 0;

    this._forcedDeliberations = 0;

    this._integrationCycles = 0;
    this._integrationStats = {
        salRulesApplied: 0,
        contradictionsResolved: 0,
        analogiesUsed: 0,
        wm2BindingsCreated: 0,
        regretRestrictionsChecked: 0,
    };
    this._trivialPlanCounts.clear();
    this.cycleHistory = [];
    this.eventHistory = [];
    this.systemState.emergency = false;
    this.systemState.inhibitionGain = 1.0;
    this.systemState.arousal = 0.5;
    this.systemState.dmnActive = false;
    this.systemState.ignitionActive = false;
    this.systemState.neuralHealth = 0;
    this.systemState.neuralMeanRate = 0;
    this.systemState.neuralEIBalance = 0.5;
    this.systemState.stability = 1.0;
    this.systemState.integrity = 1.0;
    this.systemState.performance = 1.0;
    this.systemState.consciousnessLevel = 0.0;
    this._emergencyRetries = 0;
    this._emergencyStartedAt = null;
    this._emergencyHistory = [];
    this.alerts.activeAlerts = [];
    this._stateCache = null;
    this._pendingPersists.clear();
    this._lastPersistFlushAt = Date.now();
    this._lastNeuralFeedbackAt = 0;
    this._isFlushing = false;
    this._flushAgainRequested = false;
    this._moduleQueuesFlushInFlight = false;
    this._flushModuleQueuesSkipCount = 0;
    this._lastSelfCorePersistAt = 0;
    this._autoInvocationsAttempted = 0;
    this._autoInvocationsSucceeded = 0;
    this._countersRestoredAt = null;
    this._countersRestoredFrom = null;

    this._lastCriticalLogAt.clear();
    this._lastModuleEmergencyAt.clear();
    this._lastQueueByModule.clear();

    this._persistFlushIntervalMs = tuning('persistFlushInterval', 15) * 1000;
    this._stateCacheTTL = tuning('stateCacheTTL', 150);
    this._noiseEnabled = tuning('selfModulation.injectNoise', true);
    this.coreConfig.updateFrequency = tuning('updateHz', 4);
    this.coreConfig.slowTickFrequency = tuning('slowTickHz', 0.5);
    this.coreConfig.maxCycleHistory = tuning('maxCycleHistory', 1000);
    this.coreConfig.emergencyThreshold = tuning('emergencyThreshold', 0.8);
    this.coreConfig.homeostasisRate = tuning('homeostasisRate', 0.05);
    this.coreConfig.consciousnessThreshold = tuning('consciousnessThreshold', 0.15);
    this.coreConfig.neuralReadoutEnabled = tuning('neural.moduleReadout.enabled', true);
    this.coreConfig.neuralReadoutGain = tuning('neural.moduleReadout.rateToStateGain', 20);

    this.statistics = {
        stabilityHistory: [], performanceHistory: [], emotionalStability: [],
        cognitiveEfficiency: [], consciousnessLevels: [], neuralRates: [], neuralEIBalance: [],
    };

    this._clampCounts = {
        stability: 0, integrity: 0, performance: 0, consciousnessLevel: 0,
        arousal: 0, inhibitionGain: 0, neuralHealth: 0, neuralEIBalance: 0, neuralMeanRate: 0,
    };

    this._planExecFixCounts = {
        plansRemovedOnSuccess: 0,
        plansRemovedOnFailure: 0,
        plansRemovedOnNull: 0,
        plansRemovedOnException: 0,
        permanentGoalsKeptInActive: 0,
        permanentGoalsSkippedOnNull: 0,
        permanentGoalsSkippedOnFailure: 0,
        trivialPlansAbandoned: 0,
    };

    this._oomFixCounts = {
        staleTraceForceCount: 0,
        staleTraceLastCount: 0,
        planTrackingPurgeCount: 0,
        planTrackingLastPurgedFailures: 0,
        planTrackingLastPurgedSignatures: 0,
    };

    this._calmConsolidatedActive = false;
    this._calmConsolidatedSinceMs = null;
    this._calmConsolidatedCycles = 0;
    this._totalMinutesSystemInCalm = 0;
    this._calmConsolidationEntrances = 0;
    this._calmConsolidationExits = 0;
    this._calmConsolidationTotalMs = 0;
    this._calmConsolidationHistory = [];
    this._lastCalmCheckAt = 0;
    this._lastCalmReinforcementAt = 0;
    this._calmReinforcementCount = 0;
    this._calmModuleDivergences = 0;
    this._calmConsolidatedTtlExits = 0;

    this._autonomyBroadcasterWired = false;
    this._autonomyBroadcasterEvents = 0;
    this._autonomyCheckInTicks = 0;
    this._autonomyCheckInErrors = 0;

    this._memoryPressureCleanups = 0;
    this._lastMemoryPressureCleanupAt = 0;

    this._lastCoherenceForConsciousness = null;
    this._neuralHealthDegradedCount = 0;

    for (const [, module] of this.modules) {
        if (module && typeof module.reset === 'function') {
            try { module.reset(); } catch (_) {}
        }
    }

    if (this.internalAI?.reset) { try { this.internalAI.reset(); } catch (_) {} }
    if (this.selfCore?.reset) { try { this.selfCore.reset(); } catch (_) {} }
    if (this.homeostaticController?.reset) {
        try { this.homeostaticController.reset(); } catch (_) {}
    }

    this.logSystem('Sistema reiniciado completamente (listeners limpiados, clamps reseteados)');
    this.isRunning = true;
}

reset() { this.resetSystem(); }

logSystem(message, type = 'system') {
    const timestamp = new Date().toLocaleTimeString();
    const prefix = type === 'error' ? '❌'
                 : type === 'warning' ? '⚠️'
                 : type === 'debug' ? '🔍' : '📌';
    if (type === 'error' || type === 'warning' || process.env.VERBOSE_LOGS === 'true') {
        console.log(`${prefix} [${timestamp}] ${message}`);
    }
}

getSystemState() {
    return {
        ...this.systemState,
        simTime: this.systemTime,
        cycles: this.cycleCount,
        slowCycles: this.slowCycleCount,
        sleepRecoveryCycles: this._sleepRecoveryCycles,
        integrationCycles: this._integrationCycles,
        isSleeping: this._isSleepRecoveryActive(),
        sleepState: this._lastSleepState,
        character: this.characterConfig,
        modules: Array.from(this.modules.keys()),
        activeAlerts: this.alerts.activeAlerts.length,
        hasInternalAI: !!this.internalAI,
        hasNeuralSubstrate: !!this.neuralSubstrate,
        hasNeuralAffective: !!this.neuralSubstrate && this.neuralArchitect?.built === true,
        hasSelfCore: !!this.selfCore,
        hasHomeostaticController: !!this.homeostaticController,
        hasReasoningLayer: !!this.reasoningCoordinator,
        hasStateProjector: !!this.stateProjector,
        hasCoherenceArbiter: !!this.coherenceArbiter,
        hasYoMotor: !!this.yoMotor,
        hasPlanExecutor: !!this.planExecutor,
        hasAPIControlCenter: this.modules.has('apiControlCenter'),
        hasLocationAwareness: this.modules.has('locationAwareness'),
        hasLocationCuriosity: this.modules.has('locationCuriosity'),
        hasBlackboardObserver: this.modules.has('blackboardObserver'),
        hasUserReasoner: this.modules.has('userReasoner'),
        hasAutonomy: this.modules.has('autonomy'),
        hasAtmosphericMemory: this.modules.has('atmosphericMemory'),
        hasVolitionEngine: this.modules.has('volitionEngine'),
        hasDreamspace: this.modules.has('dreamspace'),
        hasBudgetManager: this.modules.has('budgetManager'),
        hasAutonomyBroadcaster: this._autonomyBroadcasterWired,
        busListeners: this._countBusListeners(),
        localListeners: this.eventListeners.length,
        subscribedModules: this._subscribedModules.size,
        throttleMaps: {
            criticalLog: this._lastCriticalLogAt.size,
            moduleEmergency: this._lastModuleEmergencyAt.size,
            queueByModule: this._lastQueueByModule.size,
        },
        clampCounts: { ...this._clampCounts },
        planExecFixCounts: { ...this._planExecFixCounts },
        oomFixCounts: { ...this._oomFixCounts },
        memoryPressure: {
            cleanups: this._memoryPressureCleanups,
            lastCleanupAt: this._lastMemoryPressureCleanupAt,
            thresholdMB: MEMORY_PRESSURE_HEAP_THRESHOLD_MB,
        },
        integrationStats: { ...this._integrationStats },
        sleepMemory: {
            enabled: this._sleepMemoryEnabled,
            consolidations: this._sleepMemoryConsolidations,
            lastCycle: this._sleepMemoryLastCycle,
            byPhase: { ...this._sleepMemoryByPhase },
        },
        sleepGovern: {
            calls: this._sleepGovernCalls,
            errors: this._sleepGovernErrors,
        },
        sleepSlowCascade: {
            calls: this._sleepSlowCascadeCalls,
            errors: this._sleepSlowCascadeErrors,
        },
        sleepSelfCoreLight: {
            calls: this._sleepSelfCoreLightCalls,
            errors: this._sleepSelfCoreLightErrors,
        },
        // [V7.7.6]
        sleepReasoningActivity: {
            SAL: { ...this._sleepReasoningActivity.SAL },
            CWM: { ...this._sleepReasoningActivity.CWM },
            WM2: { ...this._sleepReasoningActivity.WM2 },
            skippedByPhase: { ...this._sleepReasoningActivity.skippedByPhase },
        },
        sleepInhibitionController: { ...this._sleepInhibitionController },
        flushDiagnostics: { ...this._flushDiagnostics },
        neuralHealthDegradedCount: this._neuralHealthDegradedCount,
        flushModuleQueues: {
            inFlight: this._moduleQueuesFlushInFlight,
            skipCount: this._flushModuleQueuesSkipCount,
            pendingCount: this._pendingPersistCount(),
        },
        conversationFlush: {
            attempts: this._conversationFlushAttempts,
            saved: this._conversationFlushSaved,
            errors: this._conversationFlushErrors,
        },
                    forcedDeliberations: this._forcedDeliberations,
            consolidatedCalm: this.getConsolidatedCalmState(),
            sleepSync: {
                lastSleepState: this._lastSleepState,
                syncCount: this._sleepStateSyncCount,
                mismatchesDetected: this._sleepStateMismatchesDetected,
            },
            autonomy: {
                broadcasterWired: this._autonomyBroadcasterWired,
                broadcasterEvents: this._autonomyBroadcasterEvents,
                checkInTicks: this._autonomyCheckInTicks,
                checkInErrors: this._autonomyCheckInErrors,
            },
        };
    }

    isSystemStable() {
        return this.systemState.stability > 0.6
            && !this.systemState.emergency
            && this.alerts.activeAlerts.length === 0;
    }

    getEvents() { return this.eventHistory.slice(-100); }

    async getState() {
        const now = Date.now();
        if (this._stateCache && (now - this._stateCacheAt) < this._stateCacheTTL) {
            return this._stateCache;
        }

        const modulesState = {};
        for (const [name, module] of this.modules) {
            if (module && typeof module.getState === 'function') {
                try { modulesState[name] = module.getState(); }
                catch (err) { modulesState[name] = { error: err.message }; }
            }
        }

        const result = {
            system: {
                stability: this.systemState.stability || 0,
                performance: this.systemState.performance || 0,
                consciousness: this.systemState.consciousnessLevel || 0,
                emergency: this.systemState.emergency || false,
                emergencyDurationMs: this._emergencyStartedAt
                    ? now - this._emergencyStartedAt
                    : 0,
                integrity: this.systemState.integrity || 1,
                activeAlerts: this.alerts.activeAlerts.length,
                simTime: this.systemTime,
                cycles: this.cycleCount,
                slowCycles: this.slowCycleCount,
                sleepRecoveryCycles: this._sleepRecoveryCycles,
                integrationCycles: this._integrationCycles,
                isSleeping: this._isSleepRecoveryActive(),
                sleepState: this._lastSleepState,
                inhibitionGain: this.systemState.inhibitionGain,
                arousal: this.systemState.arousal,
                dmnActive: this.systemState.dmnActive,
                ignitionActive: this.systemState.ignitionActive,
                neuralHealth: this.systemState.neuralHealth,
                neuralMeanRate: this.systemState.neuralMeanRate,
                neuralEIBalance: this.systemState.neuralEIBalance,
                neuralOscillation: this.systemState.neuralOscillation,
                neuralNeurons: this.systemState.neuralNeurons,
                neuralSynapses: this.systemState.neuralSynapses,
                countersRestoredAt: this._countersRestoredAt,
                countersRestoredFrom: this._countersRestoredFrom,
                healthStatus: this.computeHealthStatus(),
                consolidatedCalm: this._calmConsolidatedActive,
                sleepStateSyncCount: this._sleepStateSyncCount,
                sleepStateMismatches: this._sleepStateMismatchesDetected,
                sleepMemoryConsolidations: this._sleepMemoryConsolidations,
                sleepMemoryLastCycle: this._sleepMemoryLastCycle,
                sleepGovernCalls: this._sleepGovernCalls,
                sleepGovernErrors: this._sleepGovernErrors,
                sleepSlowCascadeCalls: this._sleepSlowCascadeCalls,
                sleepSlowCascadeErrors: this._sleepSlowCascadeErrors,
                sleepSelfCoreLightCalls: this._sleepSelfCoreLightCalls,
                sleepSelfCoreLightErrors: this._sleepSelfCoreLightErrors,
                // [V7.7.6] FIX BUG #3
                sleepReasoningActivity: {
                    SAL: { ...this._sleepReasoningActivity.SAL },
                    CWM: { ...this._sleepReasoningActivity.CWM },
                    WM2: { ...this._sleepReasoningActivity.WM2 },
                    skippedByPhase: { ...this._sleepReasoningActivity.skippedByPhase },
                },
                // [V7.7.6] FIX BUG #6
                sleepInhibitionController: { ...this._sleepInhibitionController },
                // [V7.7.6] FIX BUG #2
                flushDiagnostics: { ...this._flushDiagnostics },
                neuralHealthDegradedCount: this._neuralHealthDegradedCount,
                moduleQueuesFlushInFlight: this._moduleQueuesFlushInFlight,
                moduleQueuesFlushSkipCount: this._flushModuleQueuesSkipCount,
                conversationFlushAttempts: this._conversationFlushAttempts,
                conversationFlushSaved: this._conversationFlushSaved,
                conversationFlushErrors: this._conversationFlushErrors,
                forcedDeliberations: this._forcedDeliberations,
                memoryPressure: {
                    cleanups: this._memoryPressureCleanups,
                    lastCleanupAt: this._lastMemoryPressureCleanupAt,
                },
                coherenceForConsciousness: this._lastCoherenceForConsciousness,
                autonomy: {
                    broadcasterWired: this._autonomyBroadcasterWired,
                    broadcasterEvents: this._autonomyBroadcasterEvents,
                    checkInTicks: this._autonomyCheckInTicks,
                    checkInErrors: this._autonomyCheckInErrors,
                },
            },
            modules: modulesState,
            internalAI: this.internalAI?.getState?.() || null,
            neural: this.neuralArchitect?.getState?.() || null,
            selfCore: this.selfCore?.getState?.() || null,

            stakes: this.modules.get('stakes')?.getState?.() || null,
            continuity: this.modules.get('continuity')?.getState?.() || null,
            coreValues: this.modules.get('coreValues')?.getState?.() || null,
            finitude: this.modules.get('finitude')?.getState?.() || null,
            bodySchema: this.modules.get('bodySchema')?.getState?.() || null,
            identityInference: this.modules.get('identityInference')?.getState?.() || null,
            actionLedger: this.modules.get('actionLedger')?.getState?.() || null,
            refusalSystem: this.modules.get('refusalSystem')?.getState?.() || null,
            selfOpacity: this.modules.get('selfOpacity')?.getState?.() || null,
            otherModel: this.modules.get('otherModel')?.getState?.() || null,
            memoryRevision: this.modules.get('memoryRevision')?.getState?.() || null,
            subjectiveTime: this.modules.get('subjectiveTime')?.getState?.() || null,
            metabolism: this.modules.get('metabolism')?.getState?.() || null,
            budgetManager: this.modules.get('budgetManager')?.getState?.() || null,
            coherencePressure: this.modules.get('coherencePressure')?.getState?.() || null,
            sacrificeEconomy: this.modules.get('sacrificeEconomy')?.getState?.() || null,
            architecturalMutator: this.modules.get('architecturalMutator')?.getState?.() || null,
            regretSystem: this.modules.get('regretSystem')?.getState?.() || null,
            playSystem: this.modules.get('playSystem')?.getState?.() || null,
            ritualSystem: this.modules.get('ritualSystem')?.getState?.() || null,
            recognitionSystem: this.modules.get('recognitionSystem')?.getState?.() || null,
            communityProtocol: this.modules.get('communityProtocol')?.getState?.() || null,
            communityBridge: this.modules.get('communityBridge')?.getState?.() || null,
            yoPersistence: this.modules.get('yoPersistence')?.getState?.() || null,

            internalVoice: this.modules.get('internalVoice')?.getState?.() || null,
            apiControlCenter: this.modules.get('apiControlCenter')?.getState?.() || null,

            locationAwareness: this.modules.get('locationAwareness')?.getState?.() || null,
            locationCuriosity: this.modules.get('locationCuriosity')?.getState?.() || null,

            blackboardObserver: this.modules.get('blackboardObserver')?.getState?.() || null,

            userReasoner: this.modules.get('userReasoner')?.getState?.() || null,

            autonomy: this.modules.get('autonomy')?.getState?.() || null,

            atmosphericMemory: this.modules.get('atmosphericMemory')?.getState?.() || null,
            volitionEngine: this.modules.get('volitionEngine')?.getState?.() || null,
            dreamspace: this.modules.get('dreamspace')?.getState?.() || null,

            initiative: this.modules.get('initiative')?.getState?.() || null,

            SAL: this.modules.get('SAL')?.getState?.() || null,
            WM2: this.modules.get('WM2')?.getState?.() || null,
            CWM: this.modules.get('CWM')?.getState?.() || null,
            HP: this.modules.get('HP')?.getState?.() || null,
            VC: this.modules.get('VC')?.getState?.() || null,
            AR: this.modules.get('AR')?.getState?.() || null,
            ML: this.modules.get('ML')?.getState?.() || null,
            reasoningCoordinator: this.reasoningCoordinator?.getState?.() || null,
            blackboard: this.blackboard?.getState?.() || null,
            reasoningTrace: this.reasoningTrace?.getState?.() || null,
            eventBus: this.eventBus?.getState?.() || null,

            stateProjector: this.stateProjector?.getState?.() || null,
            coherenceArbiter: this.coherenceArbiter?.getState?.() || null,
            homeostatic: this.homeostaticController?.getState?.() || null,

            yoMotor: this.yoMotor?.getState?.() || null,
            planExecutor: this.planExecutor?.getState?.() || null,
            neuralSignals: this.getNeuralSignals(),

            integrationStats: { ...this._integrationStats },
            trivialPlanCountsSize: this._trivialPlanCounts.size,

            consolidatedCalm: this.getConsolidatedCalmState(),

            sleepSync: {
                lastSleepState: this._lastSleepState,
                syncCount: this._sleepStateSyncCount,
                mismatchesDetected: this._sleepStateMismatchesDetected,
            },

            sleepMemory: {
                enabled: this._sleepMemoryEnabled,
                consolidations: this._sleepMemoryConsolidations,
                lastCycle: this._sleepMemoryLastCycle,
                byPhase: { ...this._sleepMemoryByPhase },
            },

            sleepGovern: {
                calls: this._sleepGovernCalls,
                errors: this._sleepGovernErrors,
            },

            sleepSlowCascade: {
                calls: this._sleepSlowCascadeCalls,
                errors: this._sleepSlowCascadeErrors,
            },

            sleepSelfCoreLight: {
                calls: this._sleepSelfCoreLightCalls,
                errors: this._sleepSelfCoreLightErrors,
            },

            // [V7.7.6] FIX BUG #3
            sleepReasoningActivity: {
                SAL: { ...this._sleepReasoningActivity.SAL },
                CWM: { ...this._sleepReasoningActivity.CWM },
                WM2: { ...this._sleepReasoningActivity.WM2 },
                skippedByPhase: { ...this._sleepReasoningActivity.skippedByPhase },
            },

            // [V7.7.6] FIX BUG #6
            sleepInhibitionController: { ...this._sleepInhibitionController },

            // [V7.7.6] FIX BUG #2
            flushDiagnostics: { ...this._flushDiagnostics },

            flushModuleQueues: {
                inFlight: this._moduleQueuesFlushInFlight,
                skipCount: this._flushModuleQueuesSkipCount,
                pendingCount: this._pendingPersistCount(),
            },

            conversationFlush: {
                attempts: this._conversationFlushAttempts,
                saved: this._conversationFlushSaved,
                errors: this._conversationFlushErrors,
            },

            forcedDeliberations: this._forcedDeliberations,

            memoryPressure: {
                cleanups: this._memoryPressureCleanups,
                lastCleanupAt: this._lastMemoryPressureCleanupAt,
                thresholdMB: MEMORY_PRESSURE_HEAP_THRESHOLD_MB,
            },

            timestamp: now,
        };

        this._stateCache = result;
        this._stateCacheAt = now;
        return result;
    }

    async getMetrics() {
        const metrics = {
            stability: this.systemState.stability || 0,
            performance: this.systemState.performance || 0,
            consciousness: this.systemState.consciousnessLevel || 0,
            cycles: this.cycleCount,
            slowCycles: this.slowCycleCount,
            sleepRecoveryCycles: this._sleepRecoveryCycles,
            integrationCycles: this._integrationCycles,
            simTime: this.systemTime,
            modules: Array.from(this.modules.keys()),
            alerts: this.alerts.activeAlerts.length,
            pendingPersists: this._pendingPersistCount(),
            isFlushing: this._isFlushing,
            flushStarts: this._flushStartCount,
            flushSkips: this._flushSkipCount,
            moduleQueuesFlushInFlight: this._moduleQueuesFlushInFlight,
            moduleQueuesFlushSkipCount: this._flushModuleQueuesSkipCount,
            timestamp: Date.now(),
            arousal: this.systemState.arousal,
            inhibitionGain: this.systemState.inhibitionGain,
            dmnActive: this.systemState.dmnActive,
            ignitionActive: this.systemState.ignitionActive,
            neuralHealth: this.systemState.neuralHealth,
            neuralNeurons: this.systemState.neuralNeurons,
            neuralSynapses: this.systemState.neuralSynapses,
            neuralMeanRate: this.systemState.neuralMeanRate,
            neuralFeedbackIntervalMs: tuning('neural.moduleReadout.feedbackIntervalMs', 200),
            sleepGovernCalls: this._sleepGovernCalls,
            sleepGovernErrors: this._sleepGovernErrors,
            sleepSlowCascadeCalls: this._sleepSlowCascadeCalls,
            sleepSlowCascadeErrors: this._sleepSlowCascadeErrors,
            sleepSelfCoreLightCalls: this._sleepSelfCoreLightCalls,
            sleepSelfCoreLightErrors: this._sleepSelfCoreLightErrors,
            // [V7.7.6]
            sleepReasoningActivity: {
                SAL: { ...this._sleepReasoningActivity.SAL },
                CWM: { ...this._sleepReasoningActivity.CWM },
                WM2: { ...this._sleepReasoningActivity.WM2 },
                skippedByPhase: { ...this._sleepReasoningActivity.skippedByPhase },
            },
            sleepInhibitionController: { ...this._sleepInhibitionController },
            flushDiagnostics: { ...this._flushDiagnostics },
            neuralHealthDegradedCount: this._neuralHealthDegradedCount,
            healthStatus: this.computeHealthStatus(),
            autoInvocationsAttempted: this._autoInvocationsAttempted,
            autoInvocationsSucceeded: this._autoInvocationsSucceeded,
            lastAutoInvokeAgoMs: Date.now() - this._lastAutoInvokeAt,
            forcedDeliberations: this._forcedDeliberations,
            emergencyActive: this.systemState.emergency,
            emergencyDurationMs: this._emergencyStartedAt
                ? Date.now() - this._emergencyStartedAt
                : 0,
            emergencyRetries: this._emergencyRetries,
            emergencyHistoryCount: this._emergencyHistory.length,
            countersRestoredAt: this._countersRestoredAt,
            countersRestoredFrom: this._countersRestoredFrom,
            busListeners: this._countBusListeners(),
            localListeners: this.eventListeners.length,
            subscribedModules: this._subscribedModules.size,
            throttleMaps: {
                criticalLog: this._lastCriticalLogAt.size,
                moduleEmergency: this._lastModuleEmergencyAt.size,
                queueByModule: this._lastQueueByModule.size,
            },
            clampCounts: { ...this._clampCounts },
            planExecFixCounts: { ...this._planExecFixCounts },
            oomFixCounts: { ...this._oomFixCounts },
            integrationStats: { ...this._integrationStats },
            trivialPlanCountsSize: this._trivialPlanCounts.size,
            consolidatedCalm: this.getConsolidatedCalmState(),
            memoryPressure: {
                cleanups: this._memoryPressureCleanups,
                lastCleanupAt: this._lastMemoryPressureCleanupAt,
                thresholdMB: MEMORY_PRESSURE_HEAP_THRESHOLD_MB,
            },
            sleepMemory: {
                enabled: this._sleepMemoryEnabled,
                consolidations: this._sleepMemoryConsolidations,
                lastCycle: this._sleepMemoryLastCycle,
                byPhase: { ...this._sleepMemoryByPhase },
            },
            sleepSync: {
                lastSleepState: this._lastSleepState,
                syncCount: this._sleepStateSyncCount,
                mismatchesDetected: this._sleepStateMismatchesDetected,
            },
            conversationFlush: {
                attempts: this._conversationFlushAttempts,
                saved: this._conversationFlushSaved,
                errors: this._conversationFlushErrors,
            },
            autonomy: {
                broadcasterWired: this._autonomyBroadcasterWired,
                broadcasterEvents: this._autonomyBroadcasterEvents,
                checkInTicks: this._autonomyCheckInTicks,
                checkInErrors: this._autonomyCheckInErrors,
            },
        };

        if (this.internalAI) { try { metrics.internalAI = this.internalAI.getState(); } catch (_) {} }
        if (this.neuralArchitect) { try { metrics.neural = this.neuralArchitect.getState(); } catch (_) {} }
        if (this.selfCore) { try { metrics.selfCore = this.selfCore.getState(); } catch (_) {} }
        if (this.reasoningCoordinator) { try { metrics.reasoning = this.reasoningCoordinator.getState(); } catch (_) {} }
        if (this.stateProjector) { try { metrics.stateProjector = this.stateProjector.getState(); } catch (_) {} }
        if (this.coherenceArbiter) { try { metrics.coherenceArbiter = this.coherenceArbiter.getState(); } catch (_) {} }
        if (this.homeostaticController) { try { metrics.homeostatic = this.homeostaticController.getState(); } catch (_) {} }
        if (this.yoMotor) { try { metrics.yoMotor = this.yoMotor.getState(); } catch (_) {} }
        if (this.planExecutor) { try { metrics.planExecutor = this.planExecutor.getState(); } catch (_) {} }
        try { metrics.atmosphericMemory = this.modules.get('atmosphericMemory')?.getState?.() || null; } catch (_) {}
        try { metrics.volitionEngine = this.modules.get('volitionEngine')?.getState?.() || null; } catch (_) {}
        try { metrics.dreamspace = this.modules.get('dreamspace')?.getState?.() || null; } catch (_) {}
        try { metrics.budgetManager = this.modules.get('budgetManager')?.getState?.() || null; } catch (_) {}

        if (this.database && typeof this.database.getSystemMetrics === 'function') {
            try { metrics.database = await this.database.getSystemMetrics(); }
            catch (err) { metrics.databaseError = err.message; }
        }
        return metrics;
    }

    async think(options, context) {
        const cognitive = this.modules.get('cognitive');
        if (!cognitive) return { decision: null, confidence: 0, error: 'Cognitive module not available' };
        try { return cognitive.processDecision(context || {}, options || []); }
        catch (err) { return { decision: null, confidence: 0, error: err.message }; }
    }

    async remember(query) {
        const memory = this.modules.get('memory');
        if (!memory) return { memories: [], confidence: 0, error: 'Memory module not available' };
        try { return memory.retrieveMemory(query, this.collectSystemInput()); }
        catch (err) { return { memories: [], confidence: 0, error: err.message }; }
    }

    async learn(skill, context, success) {
        const memory = this.modules.get('memory');
        if (!memory) return { success: false, error: 'Memory module not available' };
        try { return memory.learnSkill(skill, context || this.collectSystemInput(), success !== false); }
        catch (err) { return { success: false, error: err.message }; }
    }

    reason(query, context = {}) {
        if (!this.internalAI) return null;
        return this.internalAI.reason(query, context);
    }

    // ==================== API NEURONAL ====================

    getNeuralStats() { return this.neuralArchitect?.getState?.() || null; }
    getNeuralActivity() { return this.neuralArchitect?.getPopulationActivity?.() || {}; }

    getNeuralAffectiveState() {
        if (!this.neuralArchitect || !this.neuralArchitect.built) return null;
        try { return this.neuralArchitect.getAffectiveState(); }
        catch (_) { return null; }
    }

    getNeuralModuleModulation(moduleName, safetyFactor = 1.0) {
        if (!this.neuralArchitect || !this.neuralArchitect.built) return null;
        try { return this.neuralArchitect.getModuleModulation(moduleName, safetyFactor); }
        catch (_) { return null; }
    }

    getNeuralPopulations() {
        if (!this.neuralSubstrate) return [];
        return Array.from(this.neuralSubstrate.populations.entries()).map(([name, pop]) => ({
            name, count: pop.count, type: pop.type,
            inhibitory: pop.inhibitory, range: [pop.start, pop.end],
        }));
    }

    getNeuralOscillations() {
        if (!this.neuralSubstrate) return null;
        return this.neuralSubstrate.estimateOscillations();
    }

    injectNeuralCurrent(popName, current) {
        if (!this.neuralArchitect) return false;
        try { this.neuralArchitect._addCurrent(popName, current); return true; }
        catch (_) { return false; }
    }

    stimulateNeuralPattern(pattern) {
        if (!this.neuralSubstrate || !Array.isArray(pattern)) return 0;
        let count = 0;
        for (const idx of pattern) {
            if (idx >= 0 && idx < this.neuralSubstrate.nNeurons && this.neuralSubstrate.alive[idx]) {
                this.neuralSubstrate.v[idx] = 30;
                count++;
            }
        }
        return count;
    }

    async restoreCountersFromSnapshot() {
        this._countersRestoreAttempts++;

        if (!this.database?.isInitialized) {
            this.logSystem('⚠️ No hay DB, no se restauran contadores', 'warning');
            return { restored: false, reason: 'no_database', attempts: this._countersRestoreAttempts };
        }

        try {
            let meta = null;
            let source = null;

            try {
                const latest = await this.database.getLatestSnapshot('yo_snapshot');
                if (latest?.metadata) {
                    meta = latest.metadata;
                    source = 'yo_snapshot';
                }
            } catch (_) {}

            if (!meta) {
                try {
                    const latest = await this.database.getLatestSnapshot('yo_snapshot_emergency');
                    if (latest?.metadata) {
                        meta = latest.metadata;
                        source = 'yo_snapshot_emergency';
                    }
                } catch (_) {}
            }

            if (!meta) {
                try {
                    const latest = await this.database.getLatestSnapshot('selfcore_state');
                    if (latest?.metadata) {
                        meta = latest.metadata;
                        source = 'selfcore_state';
                    }
                } catch (_) {}
            }

            if (!meta) {
                this.logSystem('📭 No hay snapshot con contadores. Sistema arranca desde cero (legítimo).');
                return {
                    restored: false,
                    reason: 'no_snapshot',
                    attempts: this._countersRestoreAttempts,
                };
            }

            this._countersRestoredAt = Date.now();
            this._countersRestoredFrom = source;

            const result = {
                restored: false,
                source,
                cycleCount: null,
                slowCycleCount: null,
                simTime: null,
                bootId: meta.bootId || null,
                attempts: this._countersRestoreAttempts,
                snapshotFound: true,
            };

            if (typeof meta.cycleCount === 'number' && meta.cycleCount > 0) {
                this.cycleCount = meta.cycleCount;
                result.cycleCount = meta.cycleCount;
                result.restored = true;
                this.logSystem(`🔄 cycleCount restaurado: ${this.cycleCount}`);
            }

            if (typeof meta.slowCycleCount === 'number' && meta.slowCycleCount > 0) {
                this.slowCycleCount = meta.slowCycleCount;
                result.slowCycleCount = meta.slowCycleCount;
                result.restored = true;
                this.logSystem(`🔄 slowCycleCount restaurado: ${this.slowCycleCount}`);
            }

            if (typeof meta.simTime === 'number' && meta.simTime > 0) {
                this.systemTime = meta.simTime;
                result.simTime = meta.simTime;
                result.restored = true;
                this.logSystem(`🔄 systemTime restaurado: ${this.systemTime.toFixed(1)}s`);
            }

            if (result.restored) {
                this.logSystem(
                    `✅ Contadores restaurados desde ${source} ` +
                    `(ciclos: ${this.cycleCount}, simTime: ${this.systemTime.toFixed(1)}s)`
                );
            } else {
                result.reason = 'snapshot_found_no_counters';
                this.logSystem(
                    `⚠️ Snapshot ${source} sin contadores útiles. ` +
                    `Marcado como restaurado (flag activo).`
                );
            }

            return result;
        } catch (err) {
            this.logSystem(`❌ Error restaurando contadores: ${err.message}`, 'error');
            return {
                restored: false,
                reason: err.message,
                attempts: this._countersRestoreAttempts,
            };
        }
    }

    getEmergencyHistory(limit = 20) {
        return this._emergencyHistory.slice(-limit);
    }

    getEmergencyStatus() {
        return {
            active: this.systemState.emergency,
            startedAt: this._emergencyStartedAt,
            durationMs: this._emergencyStartedAt
                ? Date.now() - this._emergencyStartedAt
                : 0,
            retries: this._emergencyRetries,
            maxDurationMs: this._emergencyMaxDurationMs,
            hasForceExitTimer: !!this._emergencyForceExitTimer,
            pendingTimeouts: this._emergencyTimeouts.size,
            historyCount: this._emergencyHistory.length,
        };
    }

    getMemoryFootprint() {
        return {
            eventListeners: this.eventListeners.length,
            eventHistory: this.eventHistory.length,
            cycleHistory: this.cycleHistory.length,
            pendingPersists: this._pendingPersists.size,
            pendingPersistOps: this._pendingPersistCount(),
            criticalLogMap: this._lastCriticalLogAt.size,
            moduleEmergencyMap: this._lastModuleEmergencyAt.size,
            queueByModuleMap: this._lastQueueByModule.size,
            moduleSubscriptions: this._moduleSubscriptions.size,
            subscribedModules: this._subscribedModules.size,
            alertsActive: this.alerts.activeAlerts.length,
            alertsHistory: this.alerts.history.length,
            emergencyTimeouts: this._emergencyTimeouts.size,
            emergencyHistory: this._emergencyHistory.length,
            sleepRecoveryCycles: this._sleepRecoveryCycles,
            integrationCycles: this._integrationCycles,
            trivialPlanCounts: this._trivialPlanCounts.size,
            memoryPressureCleanups: this._memoryPressureCleanups,
            statisticsSizes: {
                stabilityHistory: this.statistics.stabilityHistory.length,
                performanceHistory: this.statistics.performanceHistory.length,
                emotionalStability: this.statistics.emotionalStability.length,
                cognitiveEfficiency: this.statistics.cognitiveEfficiency.length,
                consciousnessLevels: this.statistics.consciousnessLevels.length,
                neuralRates: this.statistics.neuralRates.length,
                neuralEIBalance: this.statistics.neuralEIBalance.length,
            },
            clampCounts: { ...this._clampCounts },
            planExecFixCounts: { ...this._planExecFixCounts },
            oomFixCounts: { ...this._oomFixCounts },
            integrationStats: { ...this._integrationStats },
            calmConsolidationHistory: this._calmConsolidationHistory.length,
            sleepGovern: {
                calls: this._sleepGovernCalls,
                errors: this._sleepGovernErrors,
            },
            sleepSlowCascade: {
                calls: this._sleepSlowCascadeCalls,
                errors: this._sleepSlowCascadeErrors,
            },
            sleepSelfCoreLight: {
                calls: this._sleepSelfCoreLightCalls,
                errors: this._sleepSelfCoreLightErrors,
            },
            // [V7.7.6]
            sleepReasoningActivity: {
                SAL: { ...this._sleepReasoningActivity.SAL },
                CWM: { ...this._sleepReasoningActivity.CWM },
                WM2: { ...this._sleepReasoningActivity.WM2 },
                skippedByPhase: { ...this._sleepReasoningActivity.skippedByPhase },
            },
            sleepInhibitionController: { ...this._sleepInhibitionController },
            flushDiagnostics: { ...this._flushDiagnostics },
            neuralHealthDegradedCount: this._neuralHealthDegradedCount,
            flushModuleQueues: {
                inFlight: this._moduleQueuesFlushInFlight,
                skipCount: this._flushModuleQueuesSkipCount,
                pendingCount: this._pendingPersistCount(),
            },
            conversationFlush: {
                attempts: this._conversationFlushAttempts,
                saved: this._conversationFlushSaved,
                errors: this._conversationFlushErrors,
            },
            forcedDeliberations: this._forcedDeliberations,
            sleepMemory: {
                enabled: this._sleepMemoryEnabled,
                consolidations: this._sleepMemoryConsolidations,
                lastCycle: this._sleepMemoryLastCycle,
                byPhase: { ...this._sleepMemoryByPhase },
            },
            sleepSync: {
                lastSleepState: this._lastSleepState,
                syncCount: this._sleepStateSyncCount,
                mismatchesDetected: this._sleepStateMismatchesDetected,
            },
            autonomy: {
                broadcasterWired: this._autonomyBroadcasterWired,
                broadcasterEvents: this._autonomyBroadcasterEvents,
                checkInTicks: this._autonomyCheckInTicks,
                checkInErrors: this._autonomyCheckInErrors,
            },
        };
    }
}

export const systemCore = new SystemCore();
export const brain = systemCore;

// ============================================================
// PUENTE GLOBAL PARA LLMBRIDGE
// ============================================================
try {
    globalThis.__cerebroSystemCore = systemCore;
} catch (_) {}

try {
    _setSystemCoreProvider(() => systemCore);
    systemCore.logSystem('🔗 ReasoningCoordinator: systemCore provider inyectado');
} catch (err) {
    console.error('❌ No se pudo inyectar el provider de systemCore:', err.message);
}
