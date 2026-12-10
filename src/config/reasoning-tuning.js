// src/config/reasoning-tuning.js
// Configuración de la capa de razonamiento deliberativo.
// Separado de tuning.js para no engordar el archivo principal.

export const REASONING_TUNING = Object.freeze({
    // ============================================================
    // COORDINADOR
    // ============================================================
    coordinator: {
        maxConcurrent: 3,
        minBudgetToDeliberate: 3,
        defaultMode: 'deep',
        budgetCosts: {
            quick: 0.5,
            deep: 2.0,
            analogic: 1.5,
            creative: 3.0,
        },
        timeoutsMs: {
            quick: 500,
            deep: 5000,
            analogic: 3000,
            creative: 8000,
        },
        urgencyThresholds: {
            quickAbove: 0.8,
            deepBelow: 0.4,
        },
    },

    // ============================================================
    // SAL — Capa de Abstracción Simbólica
    // ============================================================
    sal: {
        maxSymbols: 5000,
        maxRules: 2000,
        minOccurrencesForSymbol: 3,
        minOccurrencesForRule: 5,
        minRuleConfidence: 0.55,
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
    },

    // ============================================================
    // CWM — Modelo Causal del Mundo
    // ============================================================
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
    },

    // ============================================================
    // WM2 — Memoria de Trabajo 2.0
    // ============================================================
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
    },

    // ============================================================
    // HP — Planificador Jerárquico
    // ============================================================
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
    },

    // ============================================================
    // VC — Verificador y Crítico
    // ============================================================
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
    },

    // ============================================================
    // AR — Razonador Analógico
    // ============================================================
    ar: {
        maxDomains: 200,
        structureDepth: 4,
        maxAnalogiesPerQuery: 5,
        minStructuralSimilarity: 0.4,
        transferMinConfidence: 0.5,
        maxFailsPerAnalogy: 3,
        domainRefreshIntervalMs: 300000,
    },

    // ============================================================
    // ML — Meta-Aprendiz
    // ============================================================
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
    },

    // ============================================================
    // TRACE
    // ============================================================
    trace: {
        maxRecent: 200,
        maxTracesKept: 500,
        maxDepthReconstruct: 10,
        logToDatabase: true,
        logIntervalMs: 60000,
    },

    // ============================================================
    // BLACKBOARD
    // ============================================================
    blackboard: {
        maxRegions: 20,
        maxEntriesPerRegion: 100,
        maxHistoryPerRegion: 100,
        autoCloseStaleScopesMs: 30000,
    },

    // ============================================================
    // EVENT BUS
    // ============================================================
    eventBus: {
        maxQueue: 1000,
        slowThresholdMs: 50,
        validatePayloads: process.env.NODE_ENV !== 'production',
        errorLogThrottleMs: 10000,
        slowLogThrottleMs: 30000,
    },

    // ============================================================
    // INTEGRACIÓN CON SELFCORE
    // ============================================================
    selfCoreIntegration: {
        deliberationIntervalMs: 60000,
        maxDeliberationsPerMinute: 3,
        deliberationCostThreshold: 0.3,
        deliberationUrgencyThreshold: 0.5,
        deliberationPriorityThreshold: 0.6,
    },
});
