// src/reasoning/ThoughtPipeline.js
// ============================================================
// THOUGHT PIPELINE — Orquestador del ciclo de pensamiento
// ============================================================
//
// V1.1 — Hook de TrainingCorpus.
//
// CAMBIOS V1.1:
//   - [TRAINING] _integrateThought() ahora registra cada pensamiento
//     compuesto en TrainingCorpus. Fire-and-forget. Nunca bloquea.
//
// Ciclo (por defecto cada 12s):
//   1. Verifica que el sistema esté despierto y no en emergencia
//   2. Verifica budget LLM (si está agotado, fuerza plantilla)
//   3. Llama a cognitiveComposer.think(input)
//   4. Persiste el pensamiento en cognitivo_pensamientos
//   5. Registra en SelfModel
//   6. Registra en TrainingCorpus  ← [NUEVO]
//   7. Emite eventos (thought_composed + subtipo)
//   8. Publica por SSE si hay clientes

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';
import { cognitiveComposer } from './CognitiveComposer.js';

const DEFAULT_INTERVAL_MS = 12000;
const MIN_INTERVAL_MS = 3000;
const MAX_INTERVAL_MS = 120000;

const DEFAULT_MAX_PER_MINUTE = 8;

function _safeGet(moduleName) {
    try { return systemCore.modules.get(moduleName) || null; }
    catch (_) { return null; }
}

export class ThoughtPipeline {
    constructor() {
        this._interval = null;
        this._running = false;
        this._paused = false;

        this._lastThinkAt = 0;
        this._lastResult = null;

        // Rate limiting
        this._thoughtsThisMinute = 0;
        this._minuteStartAt = Date.now();

        // Inyección de dependencia del LLM
        this._llmBridge = null;
        this._llmInjectionAttempts = 0;
        this._llmInjectionDeadline = 0;

        // Configuración
        this.config = {
            intervalMs: this._clampInterval(
                tuning('thoughtPipeline.intervalMs', DEFAULT_INTERVAL_MS)
            ),
            maxPerMinute: tuning(
                'thoughtPipeline.maxPerMinute',
                DEFAULT_MAX_PER_MINUTE
            ),
            persistToDb: tuning(
                'thoughtPipeline.persistToDb',
                true
            ),
            emitSSE: tuning(
                'thoughtPipeline.emitSSE',
                true
            ),
            skipOnEmergency: tuning(
                'thoughtPipeline.skipOnEmergency',
                true
            ),
            skipOnSleep: tuning(
                'thoughtPipeline.skipOnSleep',
                true
            ),
            verbose: tuning(
                'thoughtPipeline.verbose',
                false
            ),
        };

        // Métricas
        this.metrics = {
            totalCycles: 0,
            totalThoughts: 0,
            thoughtsViaLLM: 0,
            thoughtsViaTemplate: 0,
            thoughtsViaFallback: 0,
            skippedEmergency: 0,
            skippedSleep: 0,
            skippedRateLimit: 0,
            skippedNoProposition: 0,
            persistErrors: 0,
            llmBridgeInjected: false,
            startedAt: null,
            // [TRAINING]
            trainingRecorded: 0,
            trainingSkipped: 0,
            trainingErrors: 0,
        };

                // [COMPRENSIÓN REAL] Estado del bucle predictivo semántico
        this._pendingSemanticPrediction = null;
        this._lastContextTokens = [];
        this._comprehensionMetrics = {
            predictionsMade: 0,
            predictionsVerified: 0,
            predictionsCorrect: 0,
            conceptsCreated: 0,
            associationsLearned: 0,
            accuracyAvg: 0.5,
        };

                // [VOLICIÓN] Intent pendiente de pensar
        this._pendingThinkingIntent = null;
        this._volitionMetrics = {
            intentsReceived: 0,
            intentsApplied: 0,
            intentsExpired: 0,
        };

        this._initialized = false;
    }

    _clampInterval(ms) {
        if (!Number.isFinite(ms)) return DEFAULT_INTERVAL_MS;
        return Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, ms));
    }

    // ============================================================
    // INICIALIZACIÓN
    // ============================================================

    async initialize() {
        if (this._initialized) return;

        await cognitiveComposer.initialize();

        // Intento inmediato de inyectar LLM (puede fallar si no está listo aún)
        this._tryInjectLLM();

        // Si falló, reintentar cada 3s durante 30s
        if (!this._llmBridge) {
            this._llmInjectionDeadline = Date.now() + 30000;
            const reinject = setInterval(() => {
                if (this._llmBridge) {
                    clearInterval(reinject);
                    return;
                }
                this._tryInjectLLM();
                if (Date.now() > this._llmInjectionDeadline) {
                    clearInterval(reinject);
                    if (!this._llmBridge) {
                        systemCore.logSystem(
                            '⚠️ ThoughtPipeline: LLMBridge no disponible tras 30s. Modo plantilla forzado.',
                            'warning'
                        );
                    }
                }
            }, 3000);
            if (reinject.unref) reinject.unref();
        }

        this._initialized = true;
        systemCore.logSystem(
            `🧠 ThoughtPipeline V1.1 inicializado · intervalo ${this.config.intervalMs}ms · max ${this.config.maxPerMinute}/min · LLM ${this._llmBridge ? 'OK' : 'pendiente'}`
        );
    }

    /**
     * Busca el LLMBridge y lo inyecta en el composer.
     * El LLMBridge vive en responseGenerator.llm.
     */
    _tryInjectLLM() {
        this._llmInjectionAttempts++;
        try {
            const rg = systemCore.__responseGenerator || null;
            const bridge = rg?.llm || null;

            if (bridge && typeof bridge.generateThought === 'function') {
                this._llmBridge = bridge;
                cognitiveComposer._llmBridge = bridge;

                systemCore.__llmBridge = bridge;

                this.metrics.llmBridgeInjected = true;
                systemCore.logSystem('🔗 ThoughtPipeline: LLMBridge inyectado en CognitiveComposer');
                return true;
            }
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn('⚠️ _tryInjectLLM:', err.message);
            }
        }
        return false;
    }

    /**
     * Permite inyectar el bridge manualmente (desde server.js).
     */
    setLLMBridge(bridge) {
        if (!bridge || typeof bridge.generateThought !== 'function') {
            return false;
        }
        this._llmBridge = bridge;
        cognitiveComposer._llmBridge = bridge;
        systemCore.__llmBridge = bridge;
        this.metrics.llmBridgeInjected = true;
        systemCore.logSystem('🔗 ThoughtPipeline: LLMBridge inyectado manualmente');
        return true;
    }

    // ============================================================
    // CICLO
    // ============================================================

    start() {
        // [VOLICIÓN] Escuchar intents de pensamiento
        try {
            const eb = systemCore.eventBus;
            if (eb?.on) {
                this._thinkingIntentSub = eb.on('thinking_intent', (evt) => {
                    this._pendingThinkingIntent = {
                        topic: evt.topic,
                        reason: evt.reason,
                        at: evt.at || Date.now(),
                    };
                    this._volitionMetrics.intentsReceived++;
                    if (evt.topic) {
                        console.log(`🧠 Intent de pensamiento: "${evt.topic}" (${evt.reason})`);
                    }
                });
            }
        } catch (err) {
            console.warn('⚠️ ThoughtPipeline: no se pudo suscribir a thinking_intent');
        }

        if (this._running) return;
        if (!this._initialized) {
            console.warn('⚠️ ThoughtPipeline.start() llamado sin inicializar');
            return;
        }

        this._running = true;
        this._paused = false;
        this.metrics.startedAt = Date.now();

        const tick = async () => {
            if (!this._running || this._paused) return;
            try {
                await this._tick();
            } catch (err) {
                console.error('❌ ThoughtPipeline._tick error:', err.message);
            }
        };

        this._interval = setInterval(tick, this.config.intervalMs);
        if (this._interval.unref) this._interval.unref();

        systemCore.logSystem(
            `🔄 ThoughtPipeline: ciclo arrancado (${this.config.intervalMs}ms)`
        );
    }

    stop() {
        if (!this._running) return;
        this._running = false;
        if (this._interval) {
            clearInterval(this._interval);
            this._interval = null;
        }
        systemCore.logSystem('⏸️ ThoughtPipeline: ciclo detenido');
    }

    pause() {
        this._paused = true;
        systemCore.logSystem('⏸️ ThoughtPipeline: pausado');
    }

    resume() {
        this._paused = false;
        systemCore.logSystem('▶️ ThoughtPipeline: reanudado');
    }

    isRunning() { return this._running; }
    isPaused() { return this._paused; }

    // ============================================================
    // TICK
    // ============================================================

    async _tick() {
        this.metrics.totalCycles++;

        // 1. Emergency / sleep checks
        if (this.config.skipOnEmergency && systemCore.systemState?.emergency) {
            this.metrics.skippedEmergency++;
            return;
        }

        if (this.config.skipOnSleep) {
            const sleepState = _safeGet('sleep')?.getState?.()?.estado;
            if (sleepState && sleepState !== 'despierto') {
                this.metrics.skippedSleep++;
                return;
            }
        }

        // 2. Rate limiting por minuto
        this._resetMinuteCounterIfNeeded();
        if (this._thoughtsThisMinute >= this.config.maxPerMinute) {
            this.metrics.skippedRateLimit++;
            return;
        }

        // 3. Reintentar inyección LLM si aún no está (cada tick)
        if (!this._llmBridge && this._llmInjectionAttempts < 20) {
            this._tryInjectLLM();
        }

        // 4. Presupuesto LLM → si está agotado, forzar modo plantilla en este ciclo
        const llmAllowed = this._isLLMBudgetAvailable();
        const originalUseLLM = cognitiveComposer.config.useLLM;
        if (!llmAllowed) {
            cognitiveComposer.config.useLLM = false;
        }

        try {
            // 5. [VOLICIÓN] Pensar con o sin tema forzado
            let thinkInput = null;
            if (this._pendingThinkingIntent && this._pendingThinkingIntent.topic) {
                thinkInput = { _volitionTopic: this._pendingThinkingIntent.topic };
                this._volitionMetrics.intentsApplied++;
                this._pendingThinkingIntent = null;
            } else {
                // Intent expirado (más de 5 min sin usar)
                if (this._pendingThinkingIntent &&
                    Date.now() - this._pendingThinkingIntent.at > 300000) {
                    this._volitionMetrics.intentsExpired++;
                    this._pendingThinkingIntent = null;
                }
            }
            const result = await cognitiveComposer.think(thinkInput);

            // 6. Restaurar config
            cognitiveComposer.config.useLLM = originalUseLLM;

            if (!result) {
                this.metrics.skippedNoProposition++;
                return;
            }

            // 7. Éxito
            this._thoughtsThisMinute++;
            this._lastThinkAt = Date.now();
            this._lastResult = result;
            this.metrics.totalThoughts++;

            if (result.source === 'llm') this.metrics.thoughtsViaLLM++;
            else if (result.source === 'template') this.metrics.thoughtsViaTemplate++;
            else if (result.source === 'template_fallback') this.metrics.thoughtsViaFallback++;

            // 8. Integrar
            await this._integrateThought(result);

        } catch (err) {
            // Restaurar config en caso de excepción
            cognitiveComposer.config.useLLM = originalUseLLM;
            console.error('❌ ThoughtPipeline tick error:', err.message);
        }
    }

    _resetMinuteCounterIfNeeded() {
        const now = Date.now();
        if (now - this._minuteStartAt > 60000) {
            this._minuteStartAt = now;
            this._thoughtsThisMinute = 0;
        }
    }

    _isLLMBudgetAvailable() {
        if (!this._llmBridge) return false;
        try {
            const iv = _safeGet('internalVoice');
            if (iv?.getBudgetState) {
                const budget = iv.getBudgetState();
                if ((budget.remainingThisHour ?? 0) <= 0) return false;
                if ((budget.remainingToday ?? 0) <= 0) return false;
            }
        } catch (_) {}
        return true;
    }

    // ============================================================
    // INTEGRACIÓN DEL PENSAMIENTO
    // ============================================================

    // ============================================================
    // [COMPRENSIÓN REAL] Extraer tokens de un pensamiento
    // ============================================================
    _extractThoughtTokens(thought) {
        if (!thought) return [];
        const text = String(thought.text || '').toLowerCase();
        // Tokenizar: palabras de 4+ letras, sin stopwords
        const stopwords = new Set([
            'para', 'pero', 'porque', 'cuando', 'donde', 'como', 'este',
            'esta', 'estos', 'estas', 'sobre', 'entre', 'desde', 'hasta',
            'tiene', 'tengo', 'hacer', 'puedo', 'quiero', 'deber', 'siento',
            'estoy', 'estar', 'algo', 'mucho', 'poco', 'todo', 'nada',
        ]);
        const tokens = text.match(/[a-záéíóúñ]{4,}/g) || [];
        return tokens.filter(t => !stopwords.has(t)).slice(0, 10);
    }

    // ============================================================
    // [COMPRENSIÓN REAL] Hacer una predicción semántica
    // ============================================================
    _makeSemanticPrediction(thought) {
        try {
            const predictive = _safeGet('predictive');
            const sal = _safeGet('sal');
            if (!predictive?.predictSemantic || !sal) return;

            const contextTokens = this._extractThoughtTokens(thought);
            if (contextTokens.length === 0) return;

            const result = predictive.predictSemantic(contextTokens, sal);
            if (result.predictions.length > 0) {
                this._pendingSemanticPrediction = {
                    contextTokens,
                    predictions: result.predictions,
                    confidence: result.confidence,
                    madeAt: Date.now(),
                    sourceThought: thought.text?.substring(0, 100),
                };
                this._comprehensionMetrics.predictionsMade++;
            }
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn('⚠️ _makeSemanticPrediction:', err.message);
            }
        }
    }

    // ============================================================
    // [COMPRENSIÓN REAL] Verificar la predicción anterior
    // ============================================================
    async _verifySemanticPrediction(currentThought) {
        if (!this._pendingSemanticPrediction) return;

        try {
            const predictive = _safeGet('predictive');
            const sal = _safeGet('sal');
            if (!predictive?.updateSemantic || !sal) return;

            const actualTokens = this._extractThoughtTokens(currentThought);
            if (actualTokens.length === 0) return;

            const verification = predictive.updateSemantic(
                this._pendingSemanticPrediction.contextTokens,
                actualTokens,
                sal,
                { learningRate: 0.15 }
            );

            this._comprehensionMetrics.predictionsVerified++;
            if (verification.hits > verification.misses) {
                this._comprehensionMetrics.predictionsCorrect++;
            }
            this._comprehensionMetrics.accuracyAvg =
                this._comprehensionMetrics.predictionsCorrect /
                Math.max(1, this._comprehensionMetrics.predictionsVerified);

            // Aprender asociaciones nuevas (contexto actual → tokens actuales)
            const contextTokens = this._pendingSemanticPrediction.contextTokens;
            for (const cToken of contextTokens) {
                for (const aToken of actualTokens) {
                    if (cToken !== aToken) {
                        predictive.learnAssociation(cToken, aToken, sal, 0.2);
                        this._comprehensionMetrics.associationsLearned++;
                    }
                }
            }

            // Crear concepto si la predicción falló (algo nuevo aprendido)
            if (verification.misses > verification.hits) {
                for (const aToken of actualTokens.slice(0, 2)) {
                    if (sal.registerSymbol && !sal.findSymbol?.(aToken)) {
                        sal.registerSymbol(aToken, {
                            definition: `Aprendido en contexto: ${currentThought.text?.substring(0, 60)}`,
                            grounding: { type: 'learned', ref: aToken },
                            sourceDomain: 'internal',
                        });
                        this._comprehensionMetrics.conceptsCreated++;
                    } else if (sal.onConceptObserved) {
                        sal.onConceptObserved(aToken, 'predictive_learning');
                    }
                }
            }

            // Log de aprendizaje significativo
            if (this._comprehensionMetrics.predictionsVerified % 10 === 0) {
                console.log(
                    `🧠 Comprensión: ${this._comprehensionMetrics.predictionsCorrect}/${this._comprehensionMetrics.predictionsVerified} ` +
                    `aciertos (${(this._comprehensionMetrics.accuracyAvg * 100).toFixed(1)}%), ` +
                    `${this._comprehensionMetrics.conceptsCreated} conceptos, ` +
                    `${this._comprehensionMetrics.associationsLearned} asociaciones`
                );
            }

            this._pendingSemanticPrediction = null;
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn('⚠️ _verifySemanticPrediction:', err.message);
            }
        }
    }

    // ============================================================
    // [COMPRENSIÓN REAL] Métricas públicas
    // ============================================================
    getVolitionMetrics() {
        return {
            ...this._volitionMetrics,
            pendingIntent: this._pendingThinkingIntent,
        };
    }

    getComprehensionMetrics() {
        return {
            ...this._comprehensionMetrics,
            pendingPrediction: !!this._pendingSemanticPrediction,
            lastPrediction: this._pendingSemanticPrediction,
        };
    }

    async _integrateThought(thought) {
        // [COMPRENSIÓN REAL] 1. Verificar predicción anterior ANTES de procesar
        await this._verifySemanticPrediction(thought);

        // 1. Persistir en DB
        await this._persistThought(thought);

        // 2. Registrar en SelfModel
        try {
            const ia = systemCore.internalAI;
            if (ia?.selfModel?.recordEvent) {
                ia.selfModel.recordEvent(
                    `[${thought.proposition?.type || 'pensamiento'}] ${thought.text}`
                );
            }
        } catch (_) {}

        // 3. Empujar al monólogo (para que el chat pueda leerlos)
        try {
            const ia = systemCore.internalAI;
            if (ia?.monologue?.recent) {
                ia.monologue.recent.push({
                    text: thought.text,
                    theme: thought.proposition?.type || 'composed',
                    mood: thought.emotion || 'neutral',
                    drive: 'composicional',
                    intensity: thought.confidence ?? 0.5,
                    composed: true,
                    source: thought.source,
                    proposition: thought.proposition,
                    timestamp: thought.at,
                });
                if (ia.monologue.recent.length > 60) {
                    ia.monologue.recent.shift();
                }
            }
        } catch (_) {}

        // 4. Empujar a la cola de persistencia de InternalAI
        try {
            const ia = systemCore.internalAI;
            if (ia?._pendingThoughts) {
                ia._pendingThoughts.push({
                    contenido: thought.text,
                    tipo: 'interno',
                    intensidad: thought.confidence ?? 0.5,
                    emocion_asociada: thought.emotion || 'neutral',
                    nivel_consciencia: systemCore.systemState?.consciousnessLevel ?? 0.5,
                    timestamp: thought.at,
                    sim_time: thought.simTime,
                    _composed: true,
                    _propositionType: thought.proposition?.type,
                    _source: thought.source,
                });
                if (ia._pendingThoughts.length > 100) {
                    ia._pendingThoughts.shift();
                }
            }
        } catch (_) {}

        // ============================================================
        // 5. [TRAINING] Registrar pensamiento en TrainingCorpus
        // ============================================================
        this._recordTrainingThought(thought);

        // 6. Registrar en Continuity si el pensamiento es significativo
        try {
            if ((thought.priority ?? 0) > 0.8) {
                const cont = _safeGet('continuity');
                if (cont?.markSignificant) {
                    cont.markSignificant({
                        type: 'thought',
                        description: thought.text.substring(0, 200),
                        importance: thought.priority,
                    });
                }
            }
        } catch (_) {}

        // 7. Emitir evento (SSE lo escucha)
        try {
            systemCore.dispatchEvent('thought_composed', {
                text: thought.text,
                proposition: thought.proposition,
                source: thought.source,
                emotion: thought.emotion,
                priority: thought.priority,
                novelty: thought.novelty,
                urgency: thought.urgency,
                score: thought.score,
                at: thought.at,
                simTime: thought.simTime,
            });

            if (thought.source === 'llm') {
                systemCore.dispatchEvent('thought_via_llm', {
                    type: thought.proposition?.type,
                    text: thought.text,
                    at: thought.at,
                });
            } else if (thought.source === 'template') {
                systemCore.dispatchEvent('thought_via_template', {
                    type: thought.proposition?.type,
                    text: thought.text,
                    at: thought.at,
                });
            }
        } catch (_) {}

        // 8. Log si verbose
        if (this.config.verbose) {
            const tag = thought.source === 'llm' ? '✨' : '🧩';
            systemCore.logSystem(
                `${tag} Pensamiento [${thought.proposition?.type}] (${thought.source}): ${thought.text.substring(0, 80)}`
            );
        }
    }

    // ============================================================
    // [TRAINING] HOOK — Registra pensamientos en TrainingCorpus
    // ============================================================
    //
    // Fire-and-forget. No bloquea. Si el módulo no está disponible,
    // no pasa nada.
    //
    _recordTrainingThought(thought) {
        try {
            const tc = systemCore.modules.get('trainingCorpus');
            if (!tc || typeof tc.recordThought !== 'function') {
                this.metrics.trainingSkipped++;
                return;
            }

            if (!thought || !thought.text) {
                this.metrics.trainingSkipped++;
                return;
            }

            const id = tc.recordThought({
                proposition: thought.proposition,
                output: thought.text,
                metadata: {
                    source: thought.source,
                    emotion: thought.emotion,
                    confidence: thought.confidence,
                    priority: thought.priority,
                    novelty: thought.novelty,
                    urgency: thought.urgency,
                    score: thought.score,
                },
            });

            if (id) {
                this.metrics.trainingRecorded++;
            } else {
                this.metrics.trainingSkipped++;
            }
        } catch (err) {
            this.metrics.trainingErrors++;
            // Silencioso.
        }
        // [COMPRENSIÓN REAL] 7. Hacer nueva predicción para el próximo pensamiento
        this._makeSemanticPrediction(thought);

    }

    async _persistThought(thought) {
        if (!this.config.persistToDb) return;
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.saveThought !== 'function') return;

        try {
            await systemCore.database.saveThought({
                contenido: thought.text,
                tipo: 'interno',
                intensidad: thought.confidence ?? 0.5,
                emocion_asociada: thought.emotion || 'neutral',
                nivel_consciencia: systemCore.systemState?.consciousnessLevel ?? 0.5,
                timestamp: thought.at,
                sim_time: thought.simTime,
            });
        } catch (err) {
            this.metrics.persistErrors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn('⚠️ _persistThought:', err.message);
            }
        }
    }

    // ============================================================
    // API PÚBLICA
    // ============================================================

    /**
     * Fuerza un pensamiento inmediato, sin esperar al ciclo.
     * Útil para admin y para testing.
     */
    async thinkNow() {
        if (!this._initialized) {
            await this.initialize();
        }
        try {
            const result = await cognitiveComposer.think();
            if (!result) return null;
            this.metrics.totalThoughts++;
            this._lastResult = result;
            await this._integrateThought(result);
            return result;
        } catch (err) {
            console.error('❌ thinkNow error:', err.message);
            return null;
        }
    }

    getLastThought() {
        return this._lastResult;
    }

    getRecentThoughts(limit = 10) {
        return cognitiveComposer.getRecentThoughts(limit);
    }

    getState() {
        return {
            running: this._running,
            paused: this._paused,
            initialized: this._initialized,
            intervalMs: this.config.intervalMs,
            maxPerMinute: this.config.maxPerMinute,
            thoughtsThisMinute: this._thoughtsThisMinute,
            sinceLastThinkMs: this._lastThinkAt ? (Date.now() - this._lastThinkAt) : null,
            llmBridgeInjected: this.metrics.llmBridgeInjected,
            lastThought: this._lastResult ? {
                text: this._lastResult.text.substring(0, 200),
                type: this._lastResult.proposition?.type,
                source: this._lastResult.source,
                priority: this._lastResult.priority,
                score: this._lastResult.score,
                at: this._lastResult.at,
            } : null,
            composer: cognitiveComposer.getStats(),
            metrics: { ...this.metrics },
            config: { ...this.config },
        };
    }

    getStats() {
        return this.getState();
    }

    getNarrative() {
        const m = this.metrics;
        if (m.totalThoughts === 0) {
            return 'Todavía no he compuesto pensamientos composicionales.';
        }
        const parts = [];
        parts.push(`He compuesto ${m.totalThoughts} pensamientos.`);
        if (m.thoughtsViaLLM > 0) {
            parts.push(`${m.thoughtsViaLLM} con LLM.`);
        }
        if (m.thoughtsViaTemplate > 0) {
            parts.push(`${m.thoughtsViaTemplate} con plantilla.`);
        }
        if (m.thoughtsViaFallback > 0) {
            parts.push(`${m.thoughtsViaFallback} con fallback.`);
        }
        return parts.join(' ');
    }

    // ============================================================
    // CONFIGURACIÓN
    // ============================================================

    setInterval(ms) {
        const clamped = this._clampInterval(ms);
        this.config.intervalMs = clamped;
        if (this._running) {
            this.stop();
            this.start();
        }
    }

    setMaxPerMinute(n) {
        const v = Math.max(1, Math.min(60, Number(n) || DEFAULT_MAX_PER_MINUTE));
        this.config.maxPerMinute = v;
    }

    setUseLLM(v) {
        cognitiveComposer.setUseLLM(!!v);
    }

    setLLMPriorityThreshold(v) {
        cognitiveComposer.setLLMPriorityThreshold(v);
    }

    exportData() {
        return {
            ...this.getState(),
            recentThoughts: this.getRecentThoughts(20),
            recentPropositions: cognitiveComposer.getRecentPropositions(20),
        };
    }

    importData() {
        return true;
    }

    reset() {
        this._thoughtsThisMinute = 0;
        this._minuteStartAt = Date.now();
        this._lastThinkAt = 0;
        this._lastResult = null;
        this.metrics = {
            totalCycles: 0,
            totalThoughts: 0,
            thoughtsViaLLM: 0,
            thoughtsViaTemplate: 0,
            thoughtsViaFallback: 0,
            skippedEmergency: 0,
            skippedSleep: 0,
            skippedRateLimit: 0,
            skippedNoProposition: 0,
            persistErrors: 0,
            llmBridgeInjected: !!this._llmBridge,
            startedAt: this._running ? Date.now() : null,
            trainingRecorded: 0,
            trainingSkipped: 0,
            trainingErrors: 0,
        };
        cognitiveComposer.reset();
    }

    // ============================================================
    // Compatibilidad con interfaz de módulo (SystemCore)
    // ============================================================

    update(input, deltaTime) {
        // El pipeline tiene su propio setInterval. update() solo devuelve estado.
        return this.getState();
    }

    updateSlow() {}

    applyModulation() { return false; }

    handleSituation(type, intensity) {
        // Situaciones muy intensas disparan un pensamiento inmediato
        if (intensity > 1.5 && this._running && !this._paused) {
            this.thinkNow().catch(() => {});
        }
    }

    emergencyProtocol() {
        this._paused = true;
    }
}

export const thoughtPipeline = new ThoughtPipeline();
