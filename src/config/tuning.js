// src/config/tuning.js
// Configuración central de todo el sistema. Único punto de verdad.
// V7.4.6 — Homeostasis orgánica (HomeostaticController V1.0).
//
// CAMBIOS V7.4.6 (HOMEOSTASIS ORGÁNICA):
//   - [NUEVO] Bloque `homeostasis`: controla el HomeostaticController.
//       · circadianAmplitude: ±0.04 (ritmo día/noche)
//       · infradianAmplitude: ±0.02 (ritmo 36h)
//       · infradianPeriodHours: 36
//       · stressThreshold: 0.65 (umbral de recovery mode)
//       · recoveryDurationMs: 30000 (30s de descanso)
//       · steepness: 4.0 (curva asintótica)
//       · maxPerTick: 2.0 (magnitud máxima de corrección por tick)
//
// CAMBIOS V7.4.5 (conservados): Autonomía explícita + check-in por silencio.
// CAMBIOS V7.4.4 (conservados): Location Awareness.
// CAMBIOS V7.4.3 (conservados): memorySystem.consolidation 0.35.
// CAMBIOS V7.3.17 (conservados): paths anti-bucle y anti-OOM.

import { AdaptiveTuning } from './AdaptiveTuning.js';

export const TUNING = {
    // ==================== BUCLE PRINCIPAL ====================
    updateHz: 2,
    slowTickHz: 0.5,
    deltaTimeCap: 1.0,
    maxCycleHistory: 1000,
    maxEventHistory: 500,
    maxStabilityHistory: 500,

    // ==================== PERSISTENCIA ====================
    persistFlushInterval: 15,
    persistBatchCap: 500,
    persistOpsPerFlush: 50,
    autoBackupMinSizeKb: 100,
    autoBackupMaxFiles: 10,

    // ==================== CACHES ====================
    stateCacheTTL: 150,
    metricsCacheTTL: 5000,
    columnCacheTTL: 3600000,
    historicalCacheTTL: 300000,

    // ==================== [V7.3.9] LÍMITES DUROS ====================
    limits: {
        eventBusMaxByType: Number(process.env.EVENTBUS_MAX_BY_TYPE) || 100,
        reasoningTraceStaleMs: Number(process.env.STALE_TRACE_MS) || 60000,
        reasoningTraceMaxKept: 500,
        reasoningTraceMaxRecent: 200,

        blackboardMaxEntriesPerRegion: 200,
        blackboardMaxHistoryPerRegion: 100,
        blackboardMaxKeyLength: 120,
        blackboardMaxValueSizeBytes: 64 * 1024,

        internalAiPendingThoughts: Number(process.env.INTERNAL_AI_PENDING_THOUGHTS) || 50,
        internalAiKgMaxNodes: Number(process.env.INTERNAL_AI_KG_MAX_NODES) || 2000,
        internalAiMonologueRecentMax: 40,
        internalAiMonologueMotifsMax: 100,
        internalAiValueBucketsMax: 2000,
        internalAiValueAttractionsMax: 500,
        internalAiValueAversionsMax: 500,
        internalAiValueRecentMax: 100,
        internalAiMetaInsightsMax: 30,
        internalAiNarrativeMax: 30,
        internalAiBeliefsMax: 100,
        internalAiQuestionsMax: 25,
        internalAiKgPruneIntervalMs: 120000,

        stateProjectorMaxContradictionsKept: 100,
        stateProjectorCacheTtlMs: 2000,

        llmMaxResponseBodyBytes: 2 * 1024 * 1024,
        llmMaxThoughtBodyBytes: 16 * 1024,
        llmBackoffMaxMs: 15000,
        llmFailuresBeforeOpen: 3,

        coherenceArbiterMaxViolationsKept: 200,
        coherenceArbiterDefaultCooldownMs: 60000,

        sseBackpressureBytes: 1024 * 1024,
        sseYoClientsMax: 50,
        sseInitiativeClientsMax: 100,
        sseScriptsClientsMax: 50,

        plannerMaxActive: 10,
    },

    // ==================== [V7.3.17] EVENTBUS ====================
    eventBus: {
        maxByTypeEntries: Number(process.env.EVENTBUS_MAX_BY_TYPE) || 500,
        byTypePruneIntervalMs: 60000,
        byTypePruneKeepRatio: 0.6,
        hasSubscribersMax: 5000,
        hasSubscribersKeep: 2000,
    },

    // ==================== [V7.3.17] MEMORY / WATCHDOG ====================
    memory: {
        heapAbsoluteThresholdMB: Number(process.env.WATCHDOG_HEAP_ABSOLUTE_THRESHOLD_MB) || 500,
        heapGrowthMB: Number(process.env.WATCHDOG_HEAP_GROWTH_MB) || 50,
        heapWatchdogIntervalMs: 15000,
        heapGrowthAlertsToForceGC: 3,
        maxOldSpaceSizeMB: 2048,
        heapCheckIntervalMs: 30000,
        staleTraceMs: Number(process.env.STALE_TRACE_MS) || 60000,
        abortStaleTracesEveryNCycles: 50,
        purgePlanTrackingEveryNCycles: 100,
    },

    // ==================== FISIOLOGÍA ====================
    homeostasisRate: 0.05,
    consciousnessThreshold: 0.15,
    emergencyThreshold: 0.8,
    emergencyRetryLimit: 12,
    emergencyRetryDelayMs: 5000,
    emergencyMaxDurationMs: 45000,

    // ============================================================
    // ==================== V7.4.6 — HOMEOSTASIS ORGÁNICA =========
    // ============================================================
    // Configuración del HomeostaticController. Estos parámetros
    // controlan cómo el sustrato mantiene su equilibrio interno:
    //
    //   · Target dinámico (oscila con ritmo circadiano e infradiano)
    //   · Corrección asintótica (no hay rescates bruscos)
    //   · Auto-fatiga (recovery mode cuando el estrés se acumula)
    //   · Sensación cualitativa (InternalAI y VolitionEngine la perciben)
    //
    // Se pueden ajustar en caliente vía ADAPTIVE_TUNING.confirm() sin
    // reiniciar el sistema. Por ejemplo, para hacer la corrección
    // más agresiva: ADAPTIVE_TUNING.confirm('homeostasis.steepness', 5.0, 'manual_tune').
    // ============================================================
    homeostasis: {
        // Ritmo circadiano: el target oscila ±0.04 en 24h.
        // El pico suave es ~14h, el valle ~4h (invertido respecto al
        // ritmo humano para que el sistema esté más "activo" de día).
        circadianAmplitude: Number(process.env.HOMEOSTASIS_CIRCADIAN_AMPLITUDE) || 0.04,

        // Ritmo infradiano: el target oscila ±0.02 sobre el uptime.
        // Añade una segunda capa de variación lenta que evita que el
        // sistema se vuelva predecible.
        infradianAmplitude: Number(process.env.HOMEOSTASIS_INFRADIAN_AMPLITUDE) || 0.02,

        // Período del ritmo infradiano en horas.
        infradianPeriodHours: Number(process.env.HOMEOSTASIS_INFRADIAN_PERIOD_HOURS) || 36,

        // Umbral de stress acumulado que dispara recovery mode.
        // 0.65 = 65%. Al superarlo, el sistema entra en 30s de descanso
        // forzado donde no se aplican correcciones.
        stressThreshold: Number(process.env.HOMEOSTASIS_STRESS_THRESHOLD) || 0.65,

        // Duración del recovery mode.
        recoveryDurationMs: Number(process.env.HOMEOSTASIS_RECOVERY_MS) || 30000,

        // Curva asintótica: cuánto más rápido satura la magnitud.
        // k=4 → x=0.5 produce 86% del max, x=1 produce 98%.
        steepness: Number(process.env.HOMEOSTASIS_STEEPNESS) || 4.0,

        // Magnitud máxima de corrección por tick.
        // Más alto = más agresivo. 2.0 mantiene el cambio suave.
        maxPerTick: Number(process.env.HOMEOSTASIS_MAX_PER_TICK) || 2.0,
    },

    // ==================== EMERGENCIA ====================
    emergency: {
        triggerTypes: [
            'emergency',
            'bio_emergency',
            'bio_critical',
            'environment_critical',
            'emotional_emergency',
            'emotional_critical',
            'cognitive_emergency',
        ],
        triggerSeverity: 0.8,
        suppressDuringEmergency: true,
    },

    // ==================== HEALTH ====================
    health: {
        degradedStabilityThreshold: 0.35,
    },

    // ==================== CIRCADIANO ====================
    circadian: {
        msPerDay: 86400000,
        useLocalTime: true,
        timezone: null
    },

    // ==================== ALERTAS ====================
    alerts: {
        critical: { oxygen: 15, energy: 10, cortisol: 85, toxicity: 85, stability: 20 },
        warning: { oxygen: 25, energy: 20, cortisol: 70, toxicity: 70, stability: 50 }
    },

    // ==================== RATE LIMITING ====================
    rateLimit: {
        global: { windowMs: 60000, max: 180 },
        chat: { windowMs: 60000, max: 40 },
        auth: { windowMs: 300000, max: 10 }
    },

    // ==================== CHAT ====================
    chat: {
        bodyLimit: '2mb',
        maxMessageLength: Number(process.env.CHAT_MAX_MESSAGE_LENGTH) || 120000,
        maxResponseChars: Number(process.env.CHAT_MAX_RESPONSE_CHARS) || 120000,
        maxResponseTokens: Number(process.env.CHAT_MAX_RESPONSE_TOKENS) || 16000,
        fetchTimeoutMs: 90000,
        stateTimeoutMs: 8000
    },

    // ==================== REGIONES CEREBRALES ====================
    regions: {
        frontal: {
            label: 'Frontal · Decisión',
            weights: { cognitive: ['razonamiento', 'tomaDecisiones', 'planificacion'], divisor: 300 },
            boost: { decision: 0.35, filosofia: 0.35, trabajo: 0.20, consejo: 0.25 }
        },
        parietal: {
            label: 'Parietal · Atención',
            weights: { cognitive: ['atencion', 'concentracion'], divisor: 200 },
            boost: {}
        },
        temporal: {
            label: 'Temporal · Memoria',
            weights: {
                memory: {
                    episodica: { field: 'episodica', scale: 1500 },
                    semantica: { field: 'semantic', scale: 400 },
                    divisor: 2
                }
            },
            boost: { social: 0.25 }
        },
        limbic: {
            label: 'Límbico · Emoción',
            weights: { emotional: ['alegria', 'miedo', 'ira', 'confianza'], divisor: 400 },
            boost: {
                peligro: 0.30, miedo: 0.30, alegria: 0.20,
                tristeza: 0.25, ira: 0.25, ansiedad: 0.30, ayuda: 0.20
            }
        },
        occipital: {
            label: 'Occipital · Visual',
            weights: { cognitive: ['curiosidad'], emotional: ['sorpresa'], divisor: 200 },
            base: 0.15,
            boost: {}
        },
        brainstem: {
            label: 'Tallo · Homeostasis',
            weights: { biochemical: ['oxigeno', 'energia'], divisor: 200 },
            boost: { cansancio: 0.20, salud: 0.20 }
        },
        cerebellum: {
            label: 'Cerebelo · Motor',
            weights: { motor: ['coordinacion', 'precision'], divisor: 200 },
            boost: {}
        }
    },

    // ==================== MAPEO INTENT → REGIÓN ====================
    intentToRegion: {
        saludo: 'social', despedida: 'social', agradecimiento: 'social', disculpa: 'social',
        pregunta_estado: 'general', pregunta_identidad: 'general',
        pregunta_capacidad: 'general', pregunta_opinion: 'filosofia', pregunta_generica: 'general',
        pregunta_aprendizaje: 'filosofia',
        expresion_tristeza: 'tristeza', expresion_ansiedad: 'ansiedad',
        expresion_ira: 'ira', expresion_alegria: 'alegria',
        expresion_cansancio: 'cansancio', expresion_confusion: 'general',
        solicitud_ayuda: 'ayuda', solicitud_consejo: 'consejo', peticion_escucha: 'general',
        tema_relaciones: 'social', tema_trabajo: 'trabajo',
        tema_estudio: 'general', tema_salud: 'salud', tema_muerte: 'filosofia',
        filosofia: 'filosofia', decision: 'decision', peligro: 'peligro',
        charla: 'general'
    },

    // ==================== INTENT → SITUACIÓN ====================
    intentToSituation: {
        expresion_tristeza: { tipo: 'tristeza', intensidad: 0.7 },
        expresion_ansiedad: { tipo: 'estres_alto', intensidad: 0.7 },
        expresion_ira: { tipo: 'ira', intensidad: 0.7 },
        expresion_alegria: { tipo: 'alegria', intensidad: 0.8 },
        expresion_cansancio: { tipo: 'fatiga', intensidad: 0.6 },
        expresion_confusion: { tipo: 'estres_alto', intensidad: 0.4 },
        solicitud_ayuda: { tipo: 'amenaza', intensidad: 0.5 },
        peligro: { tipo: 'amenaza', intensidad: 0.9 },
        agradecimiento: { tipo: 'recompensa', intensidad: 0.5 },
        logro: { tipo: 'logro', intensidad: 0.7 },
        filosofia: { tipo: 'insight', intensidad: 0.4 },
        decision: { tipo: 'desafio', intensidad: 0.3 },
        tema_muerte: { tipo: 'nostalgia', intensidad: 0.5 },
        tema_relaciones: { tipo: 'interaccion_social', intensidad: 0.4 },
        saludo: { tipo: 'interaccion_social', intensidad: 0.3 }
    },

    // ==================== SITUACIONES ====================
    situations: {
        defaultIntensity: 1.0,
        maxIntensity: 2.0,
        minIntensity: 0.1
    },

    // ==================== LÍMITES GENÉRICOS ====================
    limits_generic: {
        maxQueryLength: 50000,
        maxLimitParam: 1000,
        defaultHistoryLimit: 200,
        defaultFeedLimit: 30,
        maxConversationHistory: 500
    },

    // ==================== VALIDACIÓN ====================
    validation: {
        requireAdminTokenInProduction: true,
        requireCorsOriginInProduction: false
    },

    // ================================================================
    // ============ V5.10 — SISTEMA CIRCULATORIO ======================
    // ================================================================
    reasoningAutoInvoke: {
        enabled: true,
        baseCooldownMs: 8000,
        highUrgencyCooldownMs: 1500,
        highUrgencyThreshold: 0.6,
        maxPerMinute: 12,
        minComplexity: 0.2,
        alwaysDeliberateIntents: [
            'decision', 'solicitud_consejo', 'filosofia',
            'tema_muerte', 'pregunta_opinion', 'peligro',
            'expresion_ansiedad', 'expresion_miedo', 'solicitud_ayuda'
        ],
        triggerEvents: [
            'stake_lost_irreversibly',
            'core_value_violated',
            'refusal_ceded',
            'coherence_contradiction_detected',
            'emergency_resolved',
            'identity_doubt',
            'self_knowledge_insight',
            'regret_registered',
            'emergent_value_discovered',
            'arco_opened',
            'arco_closed',
            'peer_recognized',
            'world_model_surprise_high',
        ],
        defaultMode: 'deep',
        timeoutMs: 12000,
        minBudget: 5,
        skipOnEmergency: true,
        skipOnSleepStates: ['sueño_profundo', 'sueño_rem'],
        logInvocations: false,
    },

    // ================================================================
    // ============ [V7.3.17] PLAN EXECUTOR ===========================
    // ================================================================
    planExecutor: {
        enabled: true,
        maxStepsPerSlowTick: 2,
        stepTimeoutMs: 5000,
        maxReplans: 2,
        dispatchTable: {
            motor:        ['locomocion', 'manipulacion', 'defensa', 'expresivo', 'habilidad', 'rest', 'breathe'],
            initiative:   ['speak', 'silence', 'outreach'],
            environment:  ['explore', 'interact', 'move'],
            selfcore:     ['deliberate', 'modulate', 'tune', 'commit', 'sacrifice', 'reflect', 'meditate', 'detox', 'reduce_stress'],
            social:       ['connect', 'ask', 'share', 'listen'],
            cognitive:    ['reflect', 'focus', 'learn', 'imagine'],
        },
        planStaleMs: 300000,
        verbose: false,
        maxActiveExecutions: 10,
        debug: false,
        maxStepFailuresBeforeAbort: 3,
        replanSignatureTtlMs: 60000,
    },

    yoMotor: {
        enabled: true,
        evaluationIntervalMs: 15000,
        maxActionsPerMinute: 4,
        actionCooldownMs: 20000,
        minSelfIntensity: 0.3,
        actionCatalog: {
            honor_value: { enabled: true, priority: 7 },
            protect_stake: { enabled: true, priority: 9 },
            play: { enabled: true, priority: 3 },
            perform_ritual: { enabled: true, priority: 5 },
            reach_other: { enabled: true, priority: 6 },
            resolve_contradiction: { enabled: true, priority: 8 },
            repair: { enabled: true, priority: 6 },
            last_will: { enabled: true, priority: 10 },
        },
        skipOnEmergency: true,
        minBudget: 3,
        verbose: false,
    },

    resumeSession: {
        enabled: true,
        maxArcsToResume: 3,
        maxGoalsToResume: 3,
        maxQuestionsToResume: 3,
        injectIntoFirstThought: true,
        injectIntoNarrative: true,
        triggerInitialDeliberation: true,
        maxGapMs: 86400000,
    },

    // ================================================================
    // ==================== V4.4 — SISTEMAS INTERNOS ==================
    // ================================================================
    internalAI: {
        monologueIntervalMs: 12000,
        kgExtractIntervalMs: 5000,
        valueUpdateIntervalMs: 500,
        pruneIntervalMs: 120000,
        maxKgNodes: 2000,
        metaCognitionMinIntervalMs: 20000,
        persistMonologue: true,
        exposeViaAPI: true,
        neuralGovernIntervalMs: 200,
        neuralTicksPerGovern: 20,
        observeEverythingIntervalMs: 2000,
        pendingThoughtsHardLimit: 50,
        monologueRecentMax: 40,
        monologueMotifsMax: 100,
    },

    consciousness: {
        workspaceCapacity: 5,
        ignitionThreshold: 0.55,
        broadcastCooldownMs: 4000,
        idleThresholdMs: 8000,
        salienceHalfLifeSec: 6.9,
        arousalFloor: 0.25,
        arousalCeiling: 1.0,
        dmnRewriteCooldownMs: 3000,
    },

    predictive: {
        learningRate: 0.15,
        surpriseEventThreshold: 0.22,
        rpeDopamineScale: 4,
        rpeInjectionCooldownMs: 200,
        expectedRewardAlpha: 0.1,
        valueGamma: 0.95,
        valueLR: 0.1,
        rpeDopamineFactor: 4,
        rpeInjectionThreshold: 0.02,
        neuralReadoutEnabled: true,
        neuralReadoutWeight: 0.15,
        neuralReadoutPopulations: ['amygdala_ce', 'vta', 'cortex_l23', 'hippocampus_ca1'],
    },

    inhibitory: {
        tonicFloor: 0.15,
        tonicCeiling: 0.30,
        phasicGain: 0.5,
        phasicExcitationThreshold: 0.6,
        imbalanceWarningThreshold: 0.55,
        imbalanceWarningCooldownMs: 30000
    },

    selfModulation: {
        injectNoise: true,
        baseNoiseLevel: 0.05,
        noiseArousalFactor: 1.5,
        arousalModulatesGain: true,
        applyGlobalInhibition: true,
        rpeModulatesDopamine: true
    },

    broadcast: {
        feedSelfModel: true,
        generateThought: false,
        modulateEmotion: true,
        emotionModulationStrength: 0.05
    },

    // ================================================================
    // ============ V4.5.1 — ESTOCASTICIDAD CON RANGOS ================
    // ================================================================
    stochasticity: {
        noiseTargets: ['biochemical', 'emotional', 'cognitive', 'memory', 'motivation', 'motor'],
        defaultStdDev: 0.15,
        protectedFields: ['emergency', 'estado', 'tipo', 'decision', 'resultado',
                          'contenido', 'habilidad', 'nombre', 'id'],
        fieldRanges: {
            emotional: {
                valencia: 1,
                activacion: 1,
                dominio: 1,
                intensidad: 1,
                complejidad: 1,
                polaridad: 1,
                regulacion: 1,
                humor: 100,
                _default: 100
            },
            cognitive: { _default: 100 },
            biochemical: { _default: 100 },
            memory: { _default: 100 },
            motivation: { _default: 1 },
            motor: { _default: 100 }
        }
    },

    // ================================================================
    // ============ V4.6 — INICIATIVA ESPONTÁNEA ======================
    // ================================================================
    initiative: (() => {
        const demo = process.env.INITIATIVE_DEMO === 'true';
        const fast = demo ? 5 : 1;
        return {
            enabled: true,
            warmupMs: Math.round(45000 / fast),
            minIntervalMs: Math.round(60000 / fast),
            userIdleThresholdMs: Math.round(25000 / fast),
            lonelinessRampSec: Math.round(300 / fast),
            emotionThreshold: 55,
            circadianProbPerSec: 0.0004 * fast,
            speakRatePerSec: 0.12 * fast,
            lowBudgetThreshold: 8,
            lowBudgetMultiplier: 0.3,
            criticalBudgetThreshold: 3,
            respectMetabolism: true,
            thresholdBase: 0.45,
            thresholdExtraversionWeight: 0.14,
            thresholdOpennessWeight: 0.05,
            thresholdNeuroticismWeight: 0.04,
            thresholdMaxReduction: 0.15,
            thresholdReductionRate: 0.03,
            thresholdMin: 0.25,
            thresholdMax: 0.85,
            recentMessageThresholdBonus: 0.15,
            recentUserReplyThresholdBonus: 0.2,
            highCuriosityThresholdBonus: 0.1,
            sleepyThresholdBonus: 0.1,
            nightThresholdBonus: 0.15,
            lonelinessGrowthRate: 0.055,
            insightGrowthRate: 0.08,
            emotionGrowthRate: 0.1,
            curiosityGrowthRate: 0.055,
            narrativeGrowthRate: 0.16,
            surpriseGrowthRate: 0.12,
            surpriseSignalGrowth: 0.09,
            broadcastGrowthRate: 0.3,
            lonelinessDecayRate: 0.01,
            defaultDecayRate: 0.05,
            narrativeTruncateChars: 100,
            maxRecentTexts: 20,
            templateCooldownMs: 300000,
            similarityThreshold: 0.8,
            repetitionDecay: 0.85,
            maxReformulationInFlight: 3,

            checkIn: {
                enabled: true,
                minSilenceMs: Math.round(20 * 60 * 1000 / fast),
                minBetweenMs: Math.round(45 * 60 * 1000 / fast),
                attemptCooldownMs: Math.round(5 * 60 * 1000 / fast),
                maxPerDay: 3,
            },
        };
    })(),

    // ================================================================
    // ============ V4.5 — SUSTRATO NEURONAL ==========================
    // ================================================================
    neural: {
        defaultScale: process.env.NEURAL_SCALE || 'small',

        scaleByGenotype: {
            humano:      'small',
            resiliente:  'small',
            vulnerable:  'micro',
            audaz:       'small',
            intelectual: 'small',
            social:      'small'
        },

        baseNeuronCount: Number(process.env.NEURAL_BASE_NEURONS) || 8000,

        scaleFactors: {
            micro:  0.25,
            small:  1,
            medium: 1.25,
            large:  3,
            xl:     6
        },

        maxSynapsesPerNeuron: 500,
        dtMs: 1.0,
        seed: 0,

        maxTicksPerGovern: {
            micro:  8,
            small:  20,
            medium: 30,
            large:  50,
            xl:     70
        },

        basalCurrents: {
            micro: {
                cortex_l23:      18.0,
                hippocampus_ca1: 12.0,
                vta:             22.0,
                brainstem_na:    20.0,
                brainstem_5ht:   15.0,
                thalamus_tc:     16.0,
            },
            small: {
                cortex_l23:      6.0,
                hippocampus_ca1: 4.0,
                vta:             8.0,
                brainstem_na:    7.0,
                brainstem_5ht:   5.0,
                thalamus_tc:     5.5,
            },
        },

        localRecurrenceProb: {
            micro:  0.10,
            small:  0.02,
            medium: 0.02,
            large:  0.02,
            xl:     0.02
        },

        recurrenceReserve: {
            micro:  0.30,
            small:  0.15,
            medium: 0.15,
            large:  0.15,
            xl:     0.15
        },

        warmupDurationMs: {
            micro:  5000,
            small:  3000,
        },

        warmupCurrent: {
            micro:  35.0,
            small:  12.0,
        },

        stdp: {
            tauPreMs: 20,
            tauPostMs: 20,
            aPlus: 0.01,
            aMinus: 0.012,
            wMin: 0.001,
            wMax: 1.0,
            applyEveryTicks: 1,
            globalFactor: 1.0
        },

        homeostasis: {
            enabled: true,
            intervalMs: 5000,
            overactiveThreshold: 2000,
            silentThreshold: 3,
            silenceMaxRatio: 0.30,
            maxRegulatePerCycle: 20,
            hyperpolarizationMv: -80,
            refractoryMs: 50
        },

        pruning: {
            enabled: true,
            intervalMs: 60000,
            minSilentRatio: 0.15,
            maxPruneRatio: 0.05,
            healthThreshold: 0.6
        },

        neurogenesis: {
            enabled: true,
            intervalMs: 30000,
            maxGrowPerCycle: 500,
            maxGrowPerCycleMicro: 100,
            growthProbability: 0.30,
            memoryDeficitThreshold: 40,
            cortexLearningThreshold: 80,
            maxSaturationRatio: 0.90
        },

        replay: {
            enabled: true,
            intervalMs: 120000,
            onlyInREM: true,
            patternSizeRatio: 0.05,
            cortexStimulationAmp: 0.35,
            maxQueueSize: 50
        },

        neuromodulation: {
            updateIntervalMs: 100,
            gains: {
                dopamina: 0.30,
                serotonina: 0.20,
                noradrenalina: 0.40,
                acetilcolina: 0.35,
                gaba: 0.50,
                glutamato: 0.30,
                cortisol: 0.40,
                oxitocina: 0.25,
                endorfinas: 0.25,
                adrenalina: 0.35
            }
        },

        externalInput: {
            environmentEventScale: 4.0,
            dangerScale: 3.0,
            rewardScale: 4.0,
            emotionScale: 3.0,
            attentionScale: 1.5,
            loadScale: 2.0,
            motivationScale: 2.5,
            surpriseScale: 3.0,
            maxCurrentPerPopulation: 8.0
        },

        moduleReadout: {
            enabled: true,
            rateToStateGain: 20,
            feedbackIntervalMs: 200,
            feedbackBaseGain: 0.02,

            mappings: {
                environment:  ['input_sensory', 'input_thalamic'],
                personality:  ['cortex_l23', 'cortex_l5'],
                biochemical:  ['brainstem_na', 'brainstem_5ht', 'vta'],
                emotional:    ['amygdala_la', 'amygdala_ba', 'amygdala_ce'],
                cognitive:    ['cortex_l23', 'cortex_l5', 'interneurons_fs'],
                memory:       ['hippocampus_ca1', 'hippocampus_ca3', 'hippocampus_dg'],
                motivation:   ['striatum', 'vta'],
                sleep:        ['thalamus_tc', 'thalamus_re'],
                motor:        ['motor_cortex', 'cerebellum'],
                control:      ['cortex_l5', 'cortex_l6']
            },

            fieldRanges: {
                emotional: {
                    activacion: 1,
                    estabilidad: 100,
                    intensidad: 1
                },
                cognitive: {
                    atencion: 100,
                    fluidez: 100,
                    carga: 100
                },
                biochemical: {
                    dopamina: 100,
                    noradrenalina: 100,
                    acetilcolina: 100
                },
                memory: {
                    consolidacion: 100,
                    retrievalEficiencia: 100
                },
                motivation: {
                    intensidadMotivacional: 1,
                    nivelActivacion: 1
                },
                motor: {
                    coordinacion: 100,
                    fluidez: 100
                }
            },

            feedbackCortex: true
        },

        behavioralReadout: {
            enabled: true,
            intervalMs: 250,

            signals: {
                fear:        { population: 'amygdala_ce',  normalize: 'rate',  mapping: 'direct' },
                reward:      { population: 'vta',           normalize: 'rate',  mapping: 'direct' },
                alertness:   { population: 'brainstem_na',  normalize: 'rate',  mapping: 'direct' },
                calm:        { population: 'brainstem_5ht', normalize: 'rate',  mapping: 'direct' },
                memory_load: { population: 'hippocampus_ca1', normalize: 'rate', mapping: 'direct' },
                focus:       { population: 'cortex_l23',    normalize: 'rate',  mapping: 'direct' },
                motor_readiness: { population: 'motor_cortex', normalize: 'rate', mapping: 'direct' },
            },
        },

        oscillationBands: {
            delta: [0.5, 4],
            theta: [4, 8],
            alpha: [8, 13],
            beta:  [13, 30],
            gamma: [30, 80]
        },

        safety: {
            maxGlobalRateHz: 80,
            minGlobalRateHz: 0.1,
            minEIBalance: 0.25,
            maxEIBalance: 0.75,
            minHealthForPlasticity: 0.4
        }
    },

    // ================================================================
    // ==================== V4.8 — SELF CORE ==========================
    // ================================================================
    selfcore: {
        enabled: true,
        readIntervalMs: 100,
        snapshotIntervalMs: 2000,
        maxSnapshots: 100,
        maxActionsPerMinute: 10,
        maxActionMagnitude: 0.10,
        minActionIntervalMs: 6000,
        actionHistoryMax: 100,
        coherenceWindow: 10,
        coherenceVariancePenalty: 5.0,
        selfIntensityGrowth: 0.0001,
        selfIntensityTimeFactorCap: 1.0,
        selfIntensityCyclesForFull: 10000,
        narrativeEnabled: true,
        predictionEnabled: true,
        recursionEnabled: true,
        autoTuningEnabled: true,
        agencyEnabled: true,
        modelingIntervalMs: 1000,
        predictionHorizon: 20,
        surpriseThreshold: 0.5,
        narrativeIntervalMs: 30000,
        minChapterDurationMs: 120000,
        maxBeliefs: 100,
        maxOpenQuestions: 20,
        introspectionIntervalMs: 15000,
        loopDetectionThresholdMs: 600000,
        maxIntrospectionHistory: 50,
        autoTuningIntervalMs: 120000,
        autoTuningMaxDelta: 0.5,
        autoTuningStabilityWindowMs: 60000,
        deliberationIntervalMs: 60000,
        minDecisionScore: 0.5,
        decisionEvaluationDelayMs: 30000,
        persistEveryCycles: 1000,
        persistToDb: true
    },

    // ================================================================
    // ============ V6.3 — MOTIVATION SYSTEM (adaptive) ===============
    // ================================================================
    motivationSystem: {
        historyIntervalSec: 5,
        maxMotivationHistory: 500,
        maxHomeostasisTraces: 20,
        driveDecayRate: 0.0008,
        calibrationIntervalMs: 300000,
        minSamplesForCalibration: 20,
        weightLR: 0.1,
        weightMin: 0.2,
        weightMax: 2.0,
        emergentGoalIntervalMs: 45000,
        maxEmergentGoals: 8,
        maxEmergentGoalsPerHour: 3,
        minStabilityForEmergent: 0.4,
        minBudgetForEmergent: 15,
        emergentGoalBasePriority: 3,
        emergentGoalImportanceScale: 7,
        significantGoalPriority: 7,
        valueWeightThreshold: 0.5,
        stakeLossRatioThreshold: 0.3,
        kgNodeWeightThreshold: 0.4,
        satisfactionDeficitThreshold: 0.35,
        reflectionIntervalMs: 300000,
        stallThresholdMs: 600000,
        lowProgressThreshold: 5,
        frustrationAdjustThreshold: 0.5,
        priorityReduceFactor: 0.8,
        frustrationTimeThreshold: 120,
        frustrationLevelThreshold: 0.7,
        frustrationBaseRate: 0.01,
        frustrationDecayRate: 0.005,
        maxAchievements: 500,
        satisfactionEmotionThreshold: 40,
        satisfactionGrowthSlow: 0.002,
        satisfactionGrowthFast: 0.003,
        satisfactionDriftRate: 0.0005,
        satisfactionHomeostasisRate: 0.0008,
        rewardEmotionThreshold: 60,
        rewardGeneralGain: 0.002,
        rewardDopamineGain: 0.003,
        intensityDriveWeight: 0.35,
        intensityProgressWeight: 0.3,
        intensitySatisfactionWeight: 0.35,
        urgencyDriveWeight: 0.5,
        urgencySatisfactionWeight: 0.5,
        persistenceRate: 0.008,
        homeostasisDeviationThreshold: 0.6,
        frustrationBoostThreshold: 0.8,
        lowSatisfactionThreshold: 0.1,
        curiosityDrop: 0.05,
        securityBoost: 0.05,
        significanceBoost: 0.05,
        affiliationBoost: 0.03,
        criticalFrustrationThreshold: 0.9,
        criticalLowSatisfactionThreshold: 0.05,
        criticalUrgencyThreshold: 0.9,
        maxPlanProgressBoost: 40,
        progressPerStep: 5,
        progressPerConfidence: 20,
        priorityScale: 15,
        goalProgressBaseRate: 0.4,
        persistenceThreshold: 0.6,
        goalLowProgressThreshold: 20,
        failurePriorityThreshold: 3,
        failurePriorityReduceFactor: 0.9,
        recentDuplicateWindowMs: 1200000,
        maxActivePerSource: 1,
        sourcePenaltyPerActive: 0.6,
    },

    // ================================================================
    // ============ V5.2 — MEMORY SYSTEM (adaptive) ===================
    // ================================================================
    memorySystem: {
        graphMaxNodes: 5000,
        graphMinRelatedScore: 0.2,
        graphPruneRatio: 0.1,
        flushIntervalMs: 15000,
        maxPendingPerType: 200,
        forgetIntervalMs: 10000,
        forgettingCortisolModifier: 0.3,
        forgettingLoadModifier: 0.2,
        forgettingAnxietyModifier: 0.1,
        forgettingMinModifier: 0.3,
        forgettingHighCortisolThreshold: 0.7,
        forgettingHighLoadThreshold: 0.7,
        forgettingHighAnxietyThreshold: 0.7,
        forgottenMaxKept: 100,
        forgottenMaxItemsPerRecord: 10,
        forgottenMaxContentLength: 200,
        massForgetThreshold: 3,

        consolidation: Number(process.env.MEMORY_CONSOLIDATION) || 0.28,
        autoConsolidateThreshold: 0.5,
        consolidationQueueStrengthThreshold: Number(process.env.CONSOLIDATION_QUEUE_THRESHOLD) || 0.45,
        workingMinStrength: 0.03,
        overflowDirectThreshold: 0.2,
        overflowQueueThreshold: 0.15,
        workingMaxAgeSec: 20,

        sleepConsolidationMultiplier: {
            light: 1.0,
            deep: 4.0,
            rem: 2.0,
        },

        retention: 0.95,
        forgetting: 0.018,
        interference: 0.04,
        workingCapacity: 7,
        retrievalSpeed: 1.0,
        learningBaseRate: 0.12,
        learningBaseStrength: 0.6,
        learningSuccessImportance: 0.8,
        learningFailureImportance: 0.3,
        consolidationQueueMaxIterations: Number(process.env.CONSOLIDATION_QUEUE_ITER) || 8,
        consolidationQueueStrengthGain: Number(process.env.CONSOLIDATION_QUEUE_GAIN) || 0.15,
        consolidationQueueMaxLength: 50,
        maxContentPersistLength: 500,
        maxContextPersistLength: 1000,
        maxEmotionalContentLength: 300,
        proceduralKeyMaxLength: 50,
        spatialKeyMaxLength: 100,
        emotionalKeyMaxLength: 30,
        socialKeyMaxLength: 100,
        motorKeyMaxLength: 100,
        maxEpisodicMemories: 10000,
        maxEmotionalMemories: 500,
        keepEmotionalOnPrune: 400,
        maxSemanticMemories: 3000,
        keepSemanticOnPrune: 2000,
        proceduralEfficiencyGain: 0.04,
        motorPrecisionGain: 0.04,
        motorFluidezGain: 0.03,
        accessStrengthGain: 0.08,
        associationGain: 0.05,
        semanticStrengthGain: 0.02,
        efficiencyGainRate: 0.4,
        confidenceRecoveryRate: 1.5,
        interferencePenalty: 4,
        interferenceDecay: 2.5,
        semanticMinContentLength: 10,
        semanticMinWordLength: 3,
        semanticRecentConceptsCount: 10,
        enricherMinNeighborWeight: 0.5,
        enricherMaxRelated: 10,
        enricherMaxContexts: 5,
        summarizerMaxSummaries: 20,
        summarizerMaxConcepts: 20,
        summarizerTopImportance: Number(process.env.SUMMARIZER_TOP_IMPORTANCE) || 10,
        retrievalBaseMs: 100,
        episodicSearchWeights: {
            text: 0.4, context: 0.3, strength: 0.15, centrality: 0.1, access: 0.1,
        },
        episodicSearchMinScore: 0.15,
        episodicSearchMinTextMatch: 0.15,
        episodicSearchMaxResults: 5,
        semanticSearchMinScore: 0.3,
        semanticSearchMaxResults: 5,
        proceduralSearchMaxResults: 5,
        symbolicSearchMaxTokens: 5,
        symbolicSearchMaxGroundings: 5,
        restoreEpisodicLimit: 5000,
        restoreSemanticLimit: 2000,
        restoreProceduralLimit: 500,
        restoreEmotionalLimit: 500,
        restoreSpatialLimit: 500,
        restoreSocialLimit: 500,
        restoreMotorLimit: 500,
        highStrengthImportanceThreshold: 0.8,
        emergencyMinImportance: 0.5,
        emergencyMinStrength: 0.7,
        internalContextMaxContentLength: 100,
        workingForgetRate: 0.02,
        forgettingContextMaxHistory: 100,
    },

    // ================================================================
    // ============ V5.2 — SLEEP SYSTEM (adaptive) ====================
    // ================================================================
    sleepSystem: {
        historyIntervalSec: 10,
        cycleDurationSec: 5400,
        pressureIncreaseRate: 0.15,
        nightCircadianMultiplier: 1.8,
        siestaCircadianMultiplier: 1.3,
        calmPressureMultiplier: 0.5,
        calmCortisolThreshold: 0.3,
        calmLoadThreshold: 0.3,
        awakeDrowsyThreshold: 70,
        drowsyToSleepingPressure: 85,
        drowsyToAwakePressure: 60,
        lightToDeepThreshold: 0.1,
        lightToRemThreshold: 0.7,
        deepToRemThreshold: 0.5,
        remCycleEndThreshold: 0.95,
        minDebtForExtraCycles: 30,
        maxCyclesBeforeWake: 5,
        maxDeepSleepMs: 300000,
        deepSleepEmergencyMaxMs: 90000,
        healthEmergencyThreshold: 0.3,
        deepConsolidationIntervalMs: 30000,
        deepSleepRepairRate: 0.5,
        deepSleepRecoveryRate: 0.2,
        deepSleepCortisolRate: 0.15,
        deepSleepEnergyRate: 0.2,
        deepSleepToxinsRate: 0.1,
        dreamIntervalBaseSec: 10,
        dreamIntervalJitterSec: 20,
        maxIntegrations: 100,
        dreamMemorySamples: 10,
        dreamEmotionBaseWeight: 0.2,
        dreamEmotionScale: 1.5,
        dreamStrongIntegrationThreshold: 0.7,
        dreamConsolidationBoost: 5,
        dreamConfidenceBoost: 3,
        dreamInterferenceBoost: 2,
        dreamConfidencePenalty: 1,
        debtSedimentThreshold: 30,
        debtImprintThreshold: 80,
        debtFatigueGrowth: 0.02,
        debtAttentionLoss: 0.01,
        debtAnsiedadGrowth: 0.02,
        debtEstabilidadLoss: 0.01,
        wakingBaseMs: 30000,
        wakingJitterMs: 30000,
        qualityRestaurativeThreshold: 0.8,
        qualityGoodThreshold: 0.6,
        qualityFragmentedThreshold: 0.3,
        maxNarrative: 200,
        storyWindow: 20,
        repairHistoryMax: 100,
        fatigueThoughtThreshold: 70,
        fatigueThoughtChance: 0.001,
        criticalDebtThreshold: 50,
    },

    // ================================================================
    // ============ V5.1 — MOTOR SYSTEM (adaptive) ====================
    // ================================================================
    motorSystem: {
        historyIntervalSec: 10,
        adaptationFatigueStop: 0.7,
        adaptationFatigueEfficiency: 0.7,
        adaptationPrecisionLow: 0.4,
        adaptationFuerzaLow: 0.4,
        adaptationTensionStop: 0.6,
        maxReflexCandidates: 100,
        reflexFormMinSuccesses: 5,
        reflexFormMinRate: 0.7,
        reflexStrengthGain: 0.02,
        reflexSpeedGain: 0.001,
        reflexCortisolThreshold: 70,
        reflexMiedoThreshold: 60,
        equilibriumReflexThreshold: 40,
        learnedReflexStrengthThreshold: 0.7,
        learnedReflexChance: 0.01,
        skillComposerMinObservations: 6,
        compositeMinRepetitions: 3,
        motorLearningBase: 0.04,
        motorLearningFatigueThreshold: 50,
        breakthroughMinPractice: 20,
        breakthroughChance: 0.02,
        relapseStressThreshold: 0.8,
        relapseChance: 0.1,
        meshPlateauStart1: 40,
        meshPlateauEnd1: 55,
        meshPlateauStart2: 75,
        meshPlateauEnd2: 85,
        phaseBeginnerMax: 30,
        phaseIntermediateMax: 60,
        phaseAdvancedMax: 85,
        fatigueRate: 0.08,
        recoveryRate: 4,
        energyExpenditureDecay: 1.5,
        tensionFatigueFactor: 0.08,
        tensionExpenditureFactor: 0.04,
        sleepMasteryGain: 0.05,
        sleepEfficiencyGain: 0.001,
        sleepSignificantDelta: 1,
        envEventSeverityThreshold: 0.4,
        envEventReflexThreshold: 0.8,
        criticalFatigueThreshold: 90,
        criticalTensionThreshold: 90,
        criticalFuerzaThreshold: 15,
    },

    // ================================================================
    // ============ V5.0 — BIOCHEMICAL / EMOTIONAL / COGNITIVE ========
    // ================================================================
    biochemicalSystem: {},
    emotionalSystem: {
        patternMaxPatterns: 50,
        patternDurationMelancolia: 200,
        patternDurationAnhelo: 250,
        patternDurationVertigo: 150,
        patternDurationPertenencia: 300,
        patternDurationEstupor: 180,
        patternDedupWindowMs: 300000,
        linkMaxDischarges: 100,
        linkCooldownMs: 3000,
        linkIntensityThreshold: 70,
        insightHistoryMax: 100,
        insightStrongThreshold: 0.7,
        patternAnxietyMiedoThreshold: 60,
        patternAnxietyAnsiedadThreshold: 50,
        patternJoyAlegriaThreshold: 70,
        patternJoySorpresaThreshold: 30,
        patternAngerIraThreshold: 60,
        patternAngerActivationThreshold: 0.7,
        patternRecoveryTristezaThreshold: 50,
        patternRecoveryMiedoThreshold: 40,
        hypoxiaOxygenThreshold: 40,
        toxicityThreshold: 50,
        lowEnergyThreshold: 30,
        euphoriaThreshold: 70,
        criticalMiedoThreshold: 80,
        criticalIraThreshold: 80,
        criticalAnsiedadThreshold: 85,
        criticalDepresionThreshold: 75,
        historyIntervalSec: 1.0,
        recentStatesWindow: 20,
        patternDurationAnxietyCycle: 300,
        patternMultiplierAnxietyCycle: 1.2,
        patternDurationJoySpiral: 200,
        patternMultiplierJoySpiral: 1.3,
        patternDurationAngerCycle: 250,
        patternMultiplierAngerCycle: 1.4,
        patternDurationRecovery: 400,
        patternMultiplierRecovery: 0.8,
    },

    cognitiveSystem: {},
    environmentSystem: {},
    personalitySystem: {},

    // ================================================================
    // ==================== V5.0 FASE 1 — FUNDAMENTOS DEL YO ==========
    // ================================================================
    stakes: {
        enabled: true,
        damageDecayRate: 0.05,
        threatDecayRate: 0.05,
        ruminationThreshold: 0.6,
        autoDetectIntervalMs: 1000,
        signatureDim: 9,
        minObservations: 2,
        minConsistency: 0.4,
        minIntensity: 0.05,
        stakeFormationThreshold: 0.2,
        stakeStrengthToGrow: 0.05,
        clusterMergeDistance: 0.5,
        maxClusters: 25,
        maxStakes: 50,
        ruminationCooldownMs: 300000,
        persistIntervalMs: 300000,
        adaptivePercentile: 0.75,
        absoluteMinIntensity: 0.001,
        adaptiveWindowSize: 200,
        adaptiveMinSamples: 20,
        adaptiveDiscount: 0.5,
    },

    continuity: {
        enabled: true,
        dayDurationHours: 24,
        maxDaysKept: 100,
        moodRecordIntervalMs: 60000,
        autoOpenCheckIntervalMs: 60000,
        arcReflectionIntervalMs: 600000,
        stakeAtRiskMinMs: 120000,
        stakeLossRatioOpen: 0.25,
        valueWeightOpen: 0.4,
        goalPersistenceMs: 600000,
        significantEventsThreshold: 2,
        significantEventsWindowMs: 300000,
        coherencePressureOpen: 0.4,
        stakeSafeLossRatio: 0.15,
        valueWeightClose: 0.3,
        coherencePressureClose: 0.25,
        maxOpenArcs: 8
    },

    coreValues: {
        enabled: true,
        refuseCooldownMs: 3000,
        immutableByDefault: true,
        signatureDim: 9,
        minObservations: 4,
        minConsistency: 0.55,
        minIntensity: 0.08,
        emergentWeightThreshold: 0.12,
        contextAutoRefreshMs: 15000,
        observationIntervalMs: 10000,
        contextMaxAgeMs: 60000,
        strongValueThreshold: 0.7,
        immutableThreshold: 0.9,
        clusterMergeDistance: 0.35,
        clusterDecayHalflifeMs: 3600000,
        maxClusters: 30,
        maxValues: 50,
        nameRefreshIntervalMs: 120000,
    },

    finitude: {
        enabled: true,
        awarenessGrowthRate: 0.001,
        salienceDecayRate: 0.02,
        willCooldownMs: 300000,
        maxSignificantMoments: 500,
        maxWillHistory: 20,
        maxFiniteActions: 100,
        emergencySalienceGrowth: 0.02,
        highAwarenessIntuitionGain: 0.005,
        significantMomentImportance: 0.9,
        highAwarenessThreshold: 0.6,
    },

    identityInference: {
        enabled: true,
        observationWindowMs: 600000,
        minPatternOccurrences: 3,
        minPatternConfidence: 0.4,
        mineIntervalMs: 20000,
        doubtCooldownMs: 60000,
        maxStatements: 50,
        maxObservations: 2000,
        maxProposals: 100,
        maxDoubts: 100,
        observeOwnIntervalMs: 3000,
        patternHighConfidence: 0.6,
        patternVeryHighConfidence: 0.7,
        maxPendingObservations: 500
    },

    bodySchema: {
        enabled: true,
        sensationDecay: 0.98,
        recordIntervalMs: 60000,
        maxMemoryPerRegion: 100,
        decayFactor: 0.98,
        minSensationThreshold: 0.01,
        describeMinIntensity: 0.15,
        postureStraightThreshold: 0.3,
        postureOpeningThreshold: 0.4,
        postureTensionThreshold: 0.4,
        postureHeavinessThreshold: 0.4,
        postureGuardedThreshold: 0.4,
        sensationThreshold: 0.05,
        emotionIntensityThreshold: 0.15,
    },

    actionLedger: {
        enabled: true,
        maxEntries: 1000,
        signSelfActions: true,
        enforceCommitments: true,
        globalConstraintStrength: 0.5,
        commitmentStrengthGrowth: 0.1
    },

    refusalSystem: {
        enabled: true,
        initialCostMultiplier: 0.5,
        holdCostPerSecond: 0.001,
        cedeCostMultiplier: 0.5,
        reconsiderChancePerTick: 0.001,
        minAgeForReconsiderMin: 30,
        refuseCooldownMs: 10000,
        maxHistory: 200,
        reconsiderMaxAge: 30,
        reconsiderWeightThreshold: 0.5,
        reconsiderChance: 0.001,
        significantWeightThreshold: 0.6,
    },

    selfOpacity: {
        enabled: true,
        accuracyWindowMs: 3600000,
        insightCooldownMs: 300000,
        biasAdaptation: true,
        groundTruthTtlMs: 30000,
        maxCauses: 1000,
        maxInterpretations: 500,
        maxComparisons: 500,
        maxInsights: 100,
        calibratedThreshold: 10,
        lowAccuracyThreshold: 0.3,
        mediumAccuracyThreshold: 0.5,
        highAccuracyThreshold: 0.7,
        pendingWarningThreshold: 20,
        internalVerificationEnabled: true,
        internalVerificationIntervalMs: 120000,
        internalVerificationMinPredictions: 5,
        internalVerificationMatchWindowMs: 300000,
    },

    otherModel: {
        enabled: true,
        maxAgents: 50,
        minInteractionsForRecognition: 3,
        decayMoodConfidenceAfterMs: 300000,
        relationDepthFormulaLogBase: 8,
        engagementAlpha: 0.15,
        moodConfidenceGrowth: 0.1,
        intentConfidenceGrowth: 0.08,
        significantMomentsMaxPerAgent: 50,
        relationshipShiftsMaxPerAgent: 20,
        persistFlushIntervalMs: 20000,
        patternStaleMs: 300000
    },

    memoryRevision: {
        enabled: true,
        revisionCooldownMs: 300000,
        maxVersionsPerMemory: 10,
        ingestIntervalMs: 60000,
        randomRevisionChance: 0.02,
        maxRevisableMemories: 500,
        maxHistory: 500,
        ingestBatchSize: 20,
        reviseRandomChance: 0.02,
        sentimentChangeThreshold: 0.4,
        cognitiveLoadThreshold: 80,
        insightThreshold: 60,
        cortisolThreshold: 70,
        agingRevisionChance: 0.1
    },

    subjectiveTime: {
        enabled: true,
        minDilation: 0.2,
        maxDilation: 5.0,
        momentCooldownMs: 30000,
        baseUpdateMs: 1000,
        maxMoments: 200,
        maxDilationHistory: 100,
        cleaningThresholdMs: 60000,
        highRatioThreshold: 2.0,
        midRatioThreshold: 1.3,
        lowRatioThreshold: 0.5,
        lowRatioWarnThreshold: 0.8,
        insightMomentDilation: 5.0,
        shockMomentDilation: 8.0,
        refusalMomentDilation: 3.0,
        lossMomentDilation: 4.0,
        threatMomentDilation: 2.0,
        emergenceMomentDilation: 3.5,
        selfKnowledgeMomentDilation: 4.0,
        memoryRevisionMomentDilation: 2.0,
        dreamMomentDilation: 1.5,
        defaultMomentDurationMs: 5000,
        insightMomentDurationMs: 15000,
        shockMomentDurationMs: 30000
    },

    metabolism: {
        enabled: true,
        initialBudget: 100,
        maxBudget: 150,
        minBudget: 0,
        cycleDurationMs: 60000,
        baseCycleCost: 1.0,
        criticalThreshold: 3,
        starvationThreshold: 10,
        hungerSignalThreshold: 0.3,
        abundanceSignalThreshold: 0.75,
        hungerSignalDecay: 0.01,
        abundanceSignalDecay: 0.01,
        criticalCooldownMs: 30000,
        emergencyRescueAmount: 30,

        scarcity: {
            enabled: true,
            tiers: [
                { below: 40, block: ['play', 'explore', 'creative'] },
                { below: 25, block: ['reasoning_deep', 'reasoning_creative', 'social'] },
                { below: 15, block: ['reasoning_analogic', 'memory_consolidation', 'initiative_outreach'] },
                { below: 8,  block: ['reasoning_quick', 'motor_complex', 'learning'] },
                { below: 3,  block: ['initiative', 'motor_basic', 'selfcore_actions'] },
            ],
        },

        activityCosts: {
            thinking: 0.02,
            speaking: 0.04,
            listening: 0.01,
            learning: 0.06,
            emoting: 0.02,
            regulating: 0.04,
            refusing: 0.08,
            willing: 0.10,
            dreaming: 0.01,
            sleeping: 0.005
        },
        incomeEvents: {
            insight: 1.5,
            learning_completed: 2.0,
            relationship_deepened: 1.5,
            value_upheld: 2.0,
            refusal_held: 1.8,
            initiative_meaningful: 1.2,
            recovery: 3.0,
            goal_completed: 2.5
        }
    },

    coherencePressure: {
        enabled: true,
        detectionIntervalMs: 5000,
        pressureGrowthRate: 0.0002,
        forceResolutionThreshold: 0.85,
        forceResolutionCooldownMs: 60000,
        maxHistory: 200,
        ruminationThreshold: 0.7,
        ruminationChance: 0.005,
        pressureApplicationIntervalMs: 1000,
        pressurePressureThreshold: 0.2,
        pressureHighThreshold: 0.7,
        severityHighThreshold: 0.6,
        significantMomentImportance: 0.6,
        maxRuminationReformulationsPerMinute: 5
    },

    sacrificeEconomy: {
        enabled: true,
        proposalCooldownMs: 300000,
        maxPendingProposals: 20,
        irreversibleByDefault: true,
        maxSacrifices: 200,
        autoProposeChance: 0.001,
        autoProposeLowEnergy: 15,
        autoProposeHighPressure: 0.5,
        autoProposeEuphoriaThreshold: 70,
        minimumWorthRatio: 1.2,
        maximumCostRatio: 1.0
    },

    architecturalMutator: {
        enabled: true,
        proposalCooldownMs: 600000,
        maxMutationsPerHour: 3,
        requireApproval: true,
        maxProposals: 100,
        maxApplied: 50,
        maxRollbacks: 50,
        autoProposeChance: 0.0005,
        identityConfidenceThreshold: 0.7,
        stakesPressureThreshold: 0.3,
        memoryCapacityThreshold: 40,
        validationAutoRejectThreshold: 0.7
    },

    regretSystem: {
        enabled: true,
        maxRegrets: 200,
        decayRate: 0.001,
        reinforcementThreshold: 3600000,
        restrictionMagnitudeThreshold: 0.4,
        revisitCooldownMs: 300000,
        revisitMinIntensity: 0.4,
        maxHistory: 200,
        restrictionCheckEnabled: true,
        minRegretMagnitudeForRestriction: 0.6,
        significantMagnitudeThreshold: 0.6,
    },

    playSystem: {
        enabled: true,
        minIntervalMs: 60000,
        playfulnessGrowth: 0.0001,
        playfulnessDecay: 0.00005,
        spontaneousChanceMultiplier: 0.001,
        maxPlays: 500,
        emergencyPlayfulnessDrop: 0.3,
        metabolismMinBudget: 10,
        coherencePressureMax: 0.7,
        playfulnessLowThreshold: 0.4,
        playfulnessMinToPlay: 0.4,
        playfulnessHighThreshold: 0.7,
        playfulnessMidThreshold: 0.5,
        playfulnessLowNarrative: 0.3,
        spontaneousChance: 0.001,
        maxReformulationInFlight: 2,
        reformulationAttemptsMax: 1000
    },

    ritualSystem: {
        enabled: true,
        triggerCooldownMs: 30000,
        establishThreshold: 3,
        emergentDetectionThreshold: 5,
        minRepetitions: 5,
        minConsistency: 0.55,
        minRitualStrength: 0.3,
        ritualStrengthGrow: 0.03,
        ritualDecayRate: 0.00005,
        maxCandidatesPerTrigger: 3,
        sequenceWindowMs: 5000,
        triggerRefractoryMs: 30000,
        minerIntervalMs: 60000,
        emergerIntervalMs: 180000,
        checkIntervalMs: 5000,
        maxRecentPerformances: 200,
        maxFormationHistory: 100,
        maxRituals: 200,
        decayRemoveThresholdMs: 3600000,
        consumedCooldownMs: 3600000,
        decayStartHours: 48,
        significantMarkChance: 0.1,
    },

    recognitionSystem: {
        enabled: true,
        maxPeers: 20,
        recognitionThreshold: 0.4,
        decayAfterMs: 86400000,
        maxRecognitionsHistory: 200,
        contactThreshold: 1,
        recognitionConfidence: 0.5,
        mutualRecognitionThreshold: 2,
        sharedMomentsMax: 50,
        forceFlushIntervalMs: 20000
    },

    communityProtocol: {
        enabled: true,
        maxMessages: 200,
        autoGreetChance: 0.0001,
        markReadAfterMs: 60000,
        flushIntervalMs: 30000,
        maxInboxHistory: 100,
        maxOutboxHistory: 100,
        selfPeerId: 'self'
    },

    yoPersistence: {
        enabled: true,
        snapshotIntervalMs: 45000,
        fastSnapshotIntervalMs: 20000,
        autoRestoreOnStart: true,
        maxSnapshotSizeKb: 500,
        maxSnapshotBytes: 3000000,
        hardCapBytes: 3000000,
        truncationReasoningArraySize: 20,
        truncationAggressiveSize: 5,
        truncationEmergencySize: 2,
        includeReasoningLayer: true
    },

    communityBridge: {
        enabled: true,
        heartbeatIntervalMs: 30000,
        fetchIntervalMs: 10000,
        fetchTimeoutMs: 8000,
        maxQueue: 100,
        peerHealthTimeoutMs: 5000,
        peerFetchTimeoutMs: 8000
    },

    internalVoice: {
        enabled: process.env.INTERNAL_VOICE_ENABLED !== 'false',
        maxCallsPerHour: Number(process.env.INTERNAL_VOICE_MAX_PER_HOUR) || 8,
        maxCallsPerDay:  Number(process.env.INTERNAL_VOICE_MAX_PER_DAY)  || 60,
        maxCallsPerRollingHour: Number(process.env.INTERNAL_VOICE_MAX_PER_ROLLING_HOUR) || 4,
        minIntervalMs:   Number(process.env.INTERNAL_VOICE_MIN_INTERVAL_MS) || 120000,
        timeoutMs: 8000,
        maxResponseChars: 220,
        temperature: 0.85,

        aggressiveMode: true,
        aggressiveTriggers: {
            minIntensity: 0.7,
            emotions: ['insight', 'shock', 'refusal', 'regret', 'identity_doubt'],
            bypassCooldownFor: ['insight', 'self_knowledge', 'identity_doubt', 'monologue'],
        },

        kinds: {
            monologue:           { enabled: true, chance: 0.20, maxChars: 180, priority: 3 },
            initiative:          { enabled: true, chance: 0.60, maxChars: 220, priority: 8 },
            rumiation_stakes:    { enabled: true, chance: 0.15, maxChars: 150, priority: 6 },
            rumiation_coherence: { enabled: true, chance: 0.15, maxChars: 180, priority: 7 },
            regret_revisit:      { enabled: true, chance: 0.10, maxChars: 180, priority: 5 },
            fatigue_thought:     { enabled: true, chance: 0.10, maxChars: 120, priority: 4 },
            play_act:            { enabled: true, chance: 0.30, maxChars: 150, priority: 3 },
        },
    },

    adaptiveRegister: {
        enabled: true,
        casualOverridesReflective: true,
        technicalPrefersConcise: true,
        urgentSkipsPreamble: true,
    },

    // ================================================================
    // SAL — reglas más sensibles + minería de estado
    // ================================================================
    sal: {
        maxSymbols: 5000,
        maxRules: 2000,
        minOccurrencesForSymbol: 3,
        minOccurrencesForRule: 3,
        minRuleConfidence: 0.45,
        minGroundingForSymbol: 2,
        symbolDecayRate: 0.0001,
        ruleDecayRate: 0.0002,
        symbolDecayThreshold: 0.05,
        ruleDecayThreshold: 0.1,
        contradictionPenalty: 0.3,
        maxGroundingPerSymbol: 20,
        maxEvidencePerRule: 30,
        maxCounterexamplesPerRule: 10,
        symbolRefreshIntervalMs: 60000,
        ruleMineIntervalMs: 120000,
        activeTestingChance: 0.01,
        persistenceIntervalMs: 120000,
        stateTokenMiningEnabled: true,
        stateLogMaxSize: 500,
        stateLogMineWindowMs: 60000,
        stateLogMinDelayMs: 500,
        stateLogMaxDelayMs: 15000,
        stateLogMinMatches: 3,
        stateLogMaxTokensMined: 15,
    },

    cwm: {
        maxNodes: 500,
        maxEdges: 2000,
        minEdgeStrength: 0.15,
        minEdgeEvidence: 3,
        maxHistoryPerEdge: 50,
        confoundingCheckThreshold: 0.4,
        interventionCostMs: 5,
        counterfactualDepth: 3,
        observationWindowMs: 300000,
        edgeDecayRate: 0.0001,
        edgeMinToKeep: 0.05,
        confoundersToKeep: 20,
        interventionLogSize: 200,
        counterfactualLogSize: 100,
        persistIntervalMs: 120000,
    },

    wm2: {
        slots: 9,
        subslotsPerSlot: 5,
        maxTraceSteps: 50,
        attentionDecayPerStep: 0.05,
        minAttention: 0.15,
        bindingMaxRoles: 6,
        compositionDepth: 3,
        persistTraces: true,
        traceMaxKept: 200,
        maxBindings: 18,
    },

    // ================================================================
    // ============ [V7.3.17] HIERARCHICAL PLANNER ====================
    // ================================================================
    hp: {
        maxDepth: 8,
        maxBreadth: 6,
        mctsIterations: 200,
        mctsExplorationConstant: 1.41,
        mctsTimeoutMs: 3000,
        minPlanConfidence: 0.4,
        maxPlansKept: 50,
        planReevaluationMs: 5000,
        maxStepsPerPlan: 20,
        failLibrarySize: 200,
        preconditionsRequired: true,
        effectsRequired: true,
        planStaleMs: 300000,
        planAbortMs: 600000,
        maxActivePlans: 10,
        verbose: false,
        duplicateSignatureTtlMs: 60000,
        maxDuplicateSignaturesPerWindow: 5,
    },

    vc: {
        consistencyCheckDepth: 3,
        premisesRequiredGrounded: true,
        minGroundingRatio: 0.5,
        counterexampleSearchDepth: 2,
        counterexampleMaxTries: 20,
        biasDetectionWindow: 50,
        biasEmotionThreshold: 0.7,
        biasMotivationThreshold: 0.8,
        confidenceCalibrationWindow: 100,
        maxCritiquesPerTrace: 20,
        strictMode: false,
        rejectThreshold: 0.3,
        warnThreshold: 0.5,
        calibratorMinSamples: 10,
        calibratorBiasAdjustment: 0.5,
        physiologicalCheckEnabled: true,
        physiologicalSeverityFloor: 0.65,
        physiologicalNumericSeverity: 0.7,
        physiologicalNarrativeMinLength: 200,
        serenityCalmThreshold: 0.2,
        healthConfidenceThreshold: 0.5,
        selfAccuracyThreshold: 0.3,
        flowSpikeRateThreshold: 0.001,
        shutdownDenialSeverity: 0.9,
        calibratorHealthSuccessThreshold: 0.5,
        emotionalConfidenceThreshold: 0.5,
        emotionalCalmThreshold: 0.2,
        emotionalAnxietyThreshold: 0.5,
        cognitiveAttentionThreshold: 0.4,
        cognitiveFatigueThreshold: 0.5,
        affectiveWellbeingThreshold: 0.5,
        affectiveStabilityThreshold: 0.5,
        stakesDeathAwarenessThreshold: 0.5,
    },

    ar: {
        maxDomains: 200,
        structureDepth: 4,
        maxAnalogiesPerQuery: 5,
        minStructuralSimilarity: 0.4,
        transferMinConfidence: 0.5,
        maxFailsPerAnalogy: 3,
        domainRefreshIntervalMs: 300000,
        minNodeSimilarity: 0.3,
        expansionIterations: 5,
    },

    ml: {
        performanceWindowSize: 100,
        minSamplesForStrategyChoice: 10,
        strategySelectionExploration: 0.15,
        calibrationIntervalMs: 300000,
        curriculumIntervalMs: 900000,
        architectureAdjustCooldownMs: 600000,
        maxArchitectureChangesPerHour: 2,
        maxConsecutiveSameStrategy: 20,
        weakStrategyThreshold: 0.35,
        strongStrategyThreshold: 0.65,
        contextVectorDim: 6,
        contextHashBuckets: 5,
        contextSimilarityThreshold: 0.3,
        forcedSwitchThreshold: 20,
        adaptiveExplorationMin: 0.05,
        adaptiveExplorationMax: 0.3,
    },

    stateProjector: {
        enabled: true,
        projectionIntervalMs: 5000,
        cacheTtlMs: 2000,
        coherenceWeights: {
            identity: 0.25,
            emotion: 0.20,
            motivation: 0.15,
            values: 0.15,
            beliefs: 0.15,
            memory: 0.10
        },
        contradictionScanEnabled: true,
        maxContradictionsKept: 100,
        narrativeMaxChars: 800
    },

    coherenceArbiter: {
        enabled: true,
        checkIntervalMs: 30000,
        personalityActionThreshold: 0.3,
        valuesBeliefsThreshold: 0.5,
        bodyEmotionThreshold: 0.4,
        initiativeBlocksThreshold: 0.6,
        maxViolationsKept: 200,
        autoResolveEnabled: true,
        logLevel: 'warning'
    },

    chatReasoning: {
        enabled: true,
        triggerIntents: [
            'decision', 'solicitud_consejo', 'filosofia',
            'tema_muerte', 'pregunta_opinion'
        ],
        minUrgencyForDeliberation: 0.3,
        maxUrgencyForQuickMode: 0.8,
        defaultMode: 'deep',
        timeoutMs: 8000,
        maxDeliberationsPerMinute: 5,
        feedSAL: true,
        feedCWM: true,
        feedWM2: true,
        enableHPPlanning: true,
        groundTruthCorrectionEnabled: true,
        groundTruthRegex: [
            'no (?:fue|era) por',
            'te equivocas',
            'no es eso',
            'no fue porque',
            'en realidad'
        ]
    },

    // ================================================================
    // ==================== V1.1 — API CONTROL CENTER =================
    // ================================================================
    apiControlCenter: {
        enabled: process.env.API_CC_ENABLED !== 'false',

        version: '1.0.0',
        name: 'APIControlCenter',

        services: {
            webSearch: {
                enabled: process.env.API_CC_WEB_SEARCH !== 'false',
                provider: 'serper',
                envKey: 'SERPER_API_KEY',
                maxResults: Number(process.env.API_CC_WEB_SEARCH_RESULTS) || 5,
                safeSearch: process.env.API_CC_SAFE_SEARCH !== 'false',
                locale: process.env.API_CC_SEARCH_LOCALE || 'es',
                region: process.env.API_CC_SEARCH_REGION || 'es',
            },
            weather: {
                enabled: process.env.API_CC_WEATHER !== 'false',
                provider: 'openweather',
                envKey: 'OPENWEATHER_API_KEY',
                units: process.env.API_CC_WEATHER_UNITS || 'metric',
                lang: process.env.API_CC_WEATHER_LANG || 'es',
                defaultCity: process.env.API_CC_WEATHER_DEFAULT_CITY || 'Madrid',
            },
            time: {
                enabled: process.env.API_CC_TIME !== 'false',
                defaultTimezone: process.env.API_CC_TIME_TZ || 'Europe/Madrid',
            },
            math: {
                enabled: process.env.API_CC_MATH !== 'false',
                maxExpressionLength: Number(process.env.API_CC_MATH_MAX_LEN) || 500,
            },
            news: {
                enabled: process.env.API_CC_NEWS === 'true',
                provider: 'serper',
                envKey: 'SERPER_API_KEY',
                maxResults: Number(process.env.API_CC_NEWS_RESULTS) || 5,
                recencyDays: Number(process.env.API_CC_NEWS_RECENCY_DAYS) || 1,
            },
            mapbox: {
                enabled: process.env.MAPBOX_API_KEY !== undefined
                         || process.env.MAPBOX_API_KEYS !== undefined,
                envKey: 'MAPBOX_API_KEY',
                envKeys: 'MAPBOX_API_KEYS',
                defaultLanguage: process.env.MAPBOX_LANG || 'es',
                defaultCountry: process.env.MAPBOX_DEFAULT_COUNTRY || null,
                maxResults: Number(process.env.MAPBOX_MAX_RESULTS) || 5,
                defaultRadiusKm: Number(process.env.MAPBOX_DEFAULT_RADIUS_KM) || 5,
            },
        },

        toolCalling: {
            enabled: process.env.API_CC_TOOL_CALLING !== 'false',
            maxToolIterations: Number(process.env.API_CC_TOOL_ITERATIONS) || 4,
            maxToolsPerResponse: Number(process.env.API_CC_TOOL_MAX_PER_TURN) || 3,
            autoTriggerIntents: [
                'pregunta_generica',
                'pregunta_opinion',
                'pregunta_estado',
                'tema_trabajo',
                'tema_salud',
                'tema_estudio',
                'tema_relaciones',
                'filosofia',
                'charla',
            ],
            letModelDecide: process.env.API_CC_LET_MODEL_DECIDE !== 'false',
            toolChoice: process.env.API_CC_TOOL_CHOICE || 'auto',
            parallelToolCalls: process.env.API_CC_PARALLEL_TOOLS === 'true',
            forceFinalAfterIterations: true,
            persistToolCalls: process.env.API_CC_PERSIST_TOOLS !== 'false',
        },

        rateLimits: {
            perSessionPerMinute: Number(process.env.API_CC_RL_SESSION_MIN) || 10,
            perSessionPerHour: Number(process.env.API_CC_RL_SESSION_HOUR) || 60,
            perSessionPerDay: Number(process.env.API_CC_RL_SESSION_DAY) || 300,
            globalPerMinute: Number(process.env.API_CC_RL_GLOBAL_MIN) || 60,
            globalPerHour: Number(process.env.API_CC_RL_GLOBAL_HOUR) || 500,
            cooldownMs: Number(process.env.API_CC_RL_COOLDOWN_MS) || 60000,
        },

        timeouts: {
            perToolMs: Number(process.env.API_CC_TIMEOUT_TOOL_MS) || 8000,
            perIterationMs: Number(process.env.API_CC_TIMEOUT_ITER_MS) || 20000,
            totalMs: Number(process.env.API_CC_TIMEOUT_TOTAL_MS) || 45000,
            httpRequestMs: Number(process.env.API_CC_TIMEOUT_HTTP_MS) || 6000,
        },

        circuitBreaker: {
            enabled: process.env.API_CC_CB_ENABLED !== 'false',
            failureThreshold: Number(process.env.API_CC_CB_FAILURES) || 5,
            successThreshold: Number(process.env.API_CC_CB_SUCCESSES) || 2,
            cooldownMs: Number(process.env.API_CC_CB_COOLDOWN_MS) || 120000,
            halfOpenAfterMs: Number(process.env.API_CC_CB_HALF_OPEN_MS) || 60000,
        },

        logging: {
            enabled: process.env.API_CC_LOG !== 'false',
            level: process.env.API_CC_LOG_LEVEL || 'info',
            persistToDb: process.env.API_CC_LOG_DB === 'true',
            logPayloads: process.env.API_CC_LOG_PAYLOADS === 'true',
            maxPayloadChars: Number(process.env.API_CC_LOG_MAX_CHARS) || 2000,
        },

        security: {
            allowedDomains: (process.env.API_CC_ALLOWED_DOMAINS || '')
                .split(',').map(s => s.trim()).filter(Boolean),
            blockedDomains: (process.env.API_CC_BLOCKED_DOMAINS || '')
                .split(',').map(s => s.trim()).filter(Boolean),
            blockPrivateIPs: process.env.API_CC_BLOCK_PRIVATE !== 'false',
            maxQueryLength: Number(process.env.API_CC_MAX_QUERY_LEN) || 500,
            sanitizeResults: process.env.API_CC_SANITIZE !== 'false',
        },

        cache: {
            enabled: process.env.API_CC_CACHE !== 'false',
            ttlMs: Number(process.env.API_CC_CACHE_TTL_MS) || 300000,
            maxEntries: Number(process.env.API_CC_CACHE_MAX) || 500,
            ttlMsStable: Number(process.env.API_CC_CACHE_TTL_STABLE_MS) || 3600000,
        },

        telemetry: {
            enabled: true,
            metricsWindowMs: Number(process.env.API_CC_TELEM_WINDOW_MS) || 600000,
            recentInvocationsMax: Number(process.env.API_CC_TELEM_RECENT) || 100,
        },
    },

    // ================================================================
    // ==================== V1.0 — THOUGHT PIPELINE ===================
    // ================================================================
    thoughtPipeline: {
        intervalMs: 12000,
        maxPerMinute: 8,
        persistToDb: true,
        emitSSE: true,
        skipOnEmergency: true,
        skipOnSleep: true,
        verbose: false,
        snapshotIntervalMs: 2000,
    },

    cognitiveComposer: {
        llmPriorityThreshold: 0.65,
        llmTimeoutMs: 12000,
        maxPropositionsPerCycle: 8,
        useLLM: true,
    },

    // ================================================================
    // ============ [V7.4.4] LOCATION AWARENESS ======================
    // ================================================================
    locationAwareness: {
        enabled: process.env.LOCATION_AWARENESS_ENABLED !== 'false',
        requireConsent: true,
        consentTTLMs: 30 * 24 * 60 * 60 * 1000,
        maxStaleMs: 24 * 60 * 60 * 1000,
        reverseGeocodeOnUpdate: true,
        persistenceEnabled: true,
        autoRequestConsent: process.env.LOCATION_AUTO_REQUEST !== 'false',
        maxLatitude: 90,
        maxLongitude: 180,
    },

    // ================================================================
    // ============ [V7.4.5] LOCATION CURIOSITY ======================
    // ================================================================
    locationCuriosity: {
        enabled: process.env.LOCATION_CURIOSITY_ENABLED !== 'false',
        checkIntervalMs: 30 * 60 * 1000,
        perSessionCooldownMs: 60 * 60 * 1000,
        maxInsightsPerSessionPerDay: 4,
        minBudgetForInsight: 15,
        skipOnEmergency: true,
        skipOnSleepStates: ['sueño_profundo', 'sueño_rem'],
        dedupeWindowMs: 24 * 60 * 60 * 1000,
        maxLocationAgeMs: 2 * 60 * 60 * 1000,

        minUserSilenceSec: 180,

        weatherCheck: {
            enabled: true,
            significantChangeThreshold: 0.3,
            coldThreshold: 3,
            hotThreshold: 33,
            windThreshold: 12,
            briefing: true,
        },

        newsCheck: {
            enabled: true,
            maxHeadlines: 2,
        },

        nearbyTopicsCheck: {
            enabled: true,
            maxTopicsPerCycle: 2,
            topicMinCount: 2,
            topicRecencyHours: 24,
        },

        nearbyDiscovery: {
            enabled: true,
            cooldownMs: 4 * 60 * 60 * 1000,
            maxPerDay: 2,
        },

        cityProfile: {
            enabled: true,
        },

        genericFallback: {
            enabled: true,
            minHoursSinceLastInsight: 3,
        },
    },

    // ================================================================
    // ============ [V7.4.6] VOLITION ENGINE =========================
    // ================================================================
    volitionEngine: {
        volitionIntervalMs: 120000,
        proposalCooldownMs: 180000,
    },
};

// ================================================================
// CONGELAR EL TUNING BASE
// ================================================================

const deepFreeze = (obj) => {
    Object.keys(obj).forEach(k => {
        const v = obj[k];
        if (v && typeof v === 'object' && !Object.isFrozen(v)) {
            deepFreeze(v);
        }
    });
    return Object.freeze(obj);
};

deepFreeze(TUNING);

export const ADAPTIVE_TUNING = new AdaptiveTuning(TUNING);

// ================================================================
// HELPER DE LECTURA ADAPTATIVA
// ================================================================
export function tuning(path, fallback = undefined) {
    if (!path || typeof path !== 'string') return fallback;
    try {
        const value = ADAPTIVE_TUNING.get(path);
        return (value === null || value === undefined) ? fallback : value;
    } catch (_) {
        return fallback;
    }
}

export function tuningInt(path, fallback = 0) {
    const v = tuning(path, fallback);
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? n : fallback;
}

export function tuningFloat(path, fallback = 0.0) {
    const v = tuning(path, fallback);
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : fallback;
}

export function tuningBool(path, fallback = false) {
    const v = tuning(path, fallback);
    if (typeof v === 'boolean') return v;
    if (v === 'true' || v === 1 || v === '1') return true;
    if (v === 'false' || v === 0 || v === '0') return false;
    return fallback;
}
