// src/ai/LocalLLM.js
// V1.1 — LLM local (llama.cpp) como verbalizador nativo del sistema.
//
// CAMBIOS V1.1 (producción):
//   - [FIX CRÍTICO] Sesión persistente única. Antes se creaba/destruía
//     LlamaChatSession en cada llamada con `contextSequence` compartida,
//     lo que contaminaba el KV cache entre llamadas y corrompía las
//     respuestas. Ahora: UNA sesión, `setChatHistory([])` antes de cada
//     prompt, recreación de contexto tras timeout.
//   - [ELIMINADO] `_formatChatPrompt` y variantes: se usa
//     `session.prompt(messages[])` estructurado, que aplica el template
//     del modelo automáticamente.
//   - [NUEVO] `systemPromptOverride` en `generate()` para que
//     ResponseGenerator inyecte enrichSystemPrompt de LanguageBridge.
//   - [NUEVO] `AbortController` + `signal` para cancelaciones.
//   - [NUEVO] `reload()` para recargar tras fallo.
//   - [NUEVO] `maxQueueSize` + métrica `queueOverflows`.
//   - [FIX] `_modelSizeGB` cacheado tras initialize.
//   - [FIX] `_summarizeAffective` con campos reales del sistema.
//   - [FIX] `maxTokens` mínimo 30 (antes podía ser 0).
//   - [NUEVO] `emergencyProtocol()` aborta la generación en curso.
//
// FILOSOFÍA:
//   Este NO es un "chatbot local". Es un VERBALIZADOR ESTRUCTURAL.
//   Recibe proposiciones/plantillas/planes del resto del cerebro y
//   las convierte en lenguaje natural, respetando el estilo del
//   LanguageSystem (estadio de desarrollo, vocabulario activo,
//   construcciones favoritas, registro).
//
//   El LLM local NO decide qué decir. NO razona. NO recuerda.
//   Solo traduce estructuras → español fluido.
//
// CONTRATO:
//   Compatible con el contrato de LLMBridge (ResponseGenerator):
//   - generate(input) → { text, ... } | null
//   - generateThought(proposition, ctx) → string | null
//   - isConfigured() → boolean
//
// FALLBACK:
//   Si el modelo no está disponible, devuelve null. El caller
//   (ResponseGenerator/DelegationRouter) tiene fallback a remoto.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================
// CONSTANTES
// ============================================================
const DEFAULT_MODEL_PATH = path.resolve(
    __dirname, '../../models/llama-3.2-3b-instruct-q4_k_m.gguf'
);

const DEFAULT_CONFIG = {
    contextSize: 4096,
    gpuLayers: 0,
    threads: 8,
    batchSize: 512,
    temperature: 0.75,
    topP: 0.9,
    topK: 40,
    repeatPenalty: 1.1,
    maxTokens: 400,
    seed: -1,
    generationTimeoutMs: 30000,
    maxHistoryTurns: 3,
    maxUserMessageChars: 1000,
    maxQueueSize: 20,
    repeatPenaltyThought: 1.15,
};

const MIN_MAX_TOKENS = 30;

function _clamp(v, mn, mx, def = mn) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return def;
    return Math.max(mn, Math.min(mx, v));
}

function _truncate(s, max) {
    if (!s) return '';
    const str = String(s);
    return str.length > max ? str.substring(0, max) + '…' : str;
}

// ============================================================
// LOCAL LLM
// ============================================================
export class LocalLLM {
    constructor() {
        this._llama = null;
        this._model = null;
        this._context = null;
        this._sequence = null;
        this._session = null;
        this._llamaModule = null;

        this._loaded = false;
        this._loading = false;
        this._lastError = null;

        this._config = { ...DEFAULT_CONFIG };
        this._modelPath = DEFAULT_MODEL_PATH;
        this._modelSizeGB = null;

        // Flag de contexto corrupto (por timeout). Se recrea en el próximo uso.
        this._needsContextRecreate = false;

        // AbortController actual (para emergencyProtocol).
        this._currentAbort = null;

        this.metrics = {
            generations: 0,
            totalTokensGenerated: 0,
            totalTimeMs: 0,
            averageTokensPerSecond: 0,
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
            timeouts: 0,
            aborts: 0,
            degradedFallbacks: 0,
            queueDrains: 0,
            queueOverflows: 0,
            contextRecreations: 0,
            sessionsReset: 0,
            reloads: 0,
        };

        // Cola de generación (llama.cpp NO es thread-safe).
        this._queue = [];
        this._busy = false;

        this._lastGeneration = null;
    }

    // ============================================================
    // INICIALIZACIÓN
    // ============================================================
    async initialize(config = {}) {
        if (this._loading) return false;
        if (this._loaded) return true;

        this._loading = true;
        Object.assign(this._config, config);

        this._modelPath = config.modelPath
            || process.env.LOCAL_LLM_MODEL
            || DEFAULT_MODEL_PATH;

        if (!fs.existsSync(this._modelPath)) {
            this._lastError = `Modelo no encontrado en ${this._modelPath}`;
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = this._lastError;
            this._loading = false;
            try {
                systemCore.logSystem(
                    `⚠️ LocalLLM: ${this._lastError}. Fallback a LLM remoto.`,
                    'warning'
                );
            } catch (_) {}
            return false;
        }

        try {
            this._llamaModule = await import('node-llama-cpp');
            const { getLlama, LlamaLogLevel } = this._llamaModule;

            this._llama = await getLlama({ logLevel: LlamaLogLevel.error });

            this._model = await this._llama.loadModel({
                modelPath: this._modelPath,
                gpuLayers: this._config.gpuLayers,
            });

            this._context = await this._model.createContext({
                contextSize: this._config.contextSize,
            });

            this._sequence = this._context.getSequence();
            this._session = this._createSession();

            this._modelSizeGB = this._computeModelSizeGB();
            this._loaded = true;
            this._loading = false;

            try {
                systemCore.logSystem(
                    `🧠 LocalLLM cargado: ${path.basename(this._modelPath)} ` +
                    `(${this._modelSizeGB?.toFixed(2) ?? '?'} GB, ` +
                    `contextSize=${this._config.contextSize}, ` +
                    `gpuLayers=${this._config.gpuLayers})`,
                    'system'
                );
            } catch (_) {}

            return true;
        } catch (err) {
            this._lastError = err.message;
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            this._loading = false;

            try {
                systemCore.logSystem(
                    `❌ LocalLLM no se pudo cargar: ${err.message}`,
                    'error'
                );
            } catch (_) {}

            return false;
        }
    }

    _createSession() {
        const { LlamaChatSession } = this._llamaModule;
        return new LlamaChatSession({
            contextSequence: this._sequence,
        });
    }

    async _recreateContext() {
        try {
            this.metrics.contextRecreations++;

            // Cerrar sesión y contexto anteriores
            try { this._session?.dispose?.(); } catch (_) {}
            try { await this._context?.dispose?.(); } catch (_) {}

            this._session = null;
            this._context = null;
            this._sequence = null;

            this._context = await this._model.createContext({
                contextSize: this._config.contextSize,
            });
            this._sequence = this._context.getSequence();
            this._session = this._createSession();
            this._needsContextRecreate = false;

            try {
                systemCore.logSystem(
                    `🔄 LocalLLM: contexto recreado tras timeout (total=${this.metrics.contextRecreations})`,
                    'system'
                );
            } catch (_) {}

            return true;
        } catch (err) {
            this._lastError = err.message;
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            this._needsContextRecreate = true;
            return false;
        }
    }

    async reload(config = {}) {
        try {
            this.metrics.reloads++;
            await this.shutdown();
            this._loaded = false;
            this._lastError = null;
            return await this.initialize(config);
        } catch (err) {
            this._lastError = err.message;
            return false;
        }
    }

    isConfigured() {
        return this._loaded && this._model !== null && this._session !== null;
    }

    // ============================================================
    // API: GENERATE (compatible con LLMBridge)
    // ============================================================
    async generate(input = {}) {
        if (!this.isConfigured()) return null;

        try {
            const userMessage = input?.userMessage || '';
            const maxChars = input?._maxResponseChars || 500;

            const systemPrompt = input?.systemPromptOverride
                || this._buildSystemPrompt(input);

            const turns = Array.isArray(input?.context?.turns)
                ? input.context.turns.slice(-this._config.maxHistoryTurns)
                : [];

            const truncatedUser = _truncate(userMessage, this._config.maxUserMessageChars);

            const messages = this._buildMessages({
                system: systemPrompt,
                turns,
                user: truncatedUser,
            });

            const maxTokens = Math.max(
                MIN_MAX_TOKENS,
                Math.min(400, Math.ceil(maxChars / 2))
            );

            const result = await this._generate(messages, {
                maxTokens,
                temperature: this._config.temperature,
            });

            if (!result) return null;
            return { text: result };
        } catch (err) {
            this._recordError(err);
            return null;
        }
    }

    // ============================================================
    // API: GENERATE_THOUGHT (para CognitiveComposer)
    // ============================================================
    async generateThought(proposition, ctx = {}) {
        if (!this.isConfigured()) return null;
        if (!proposition || !proposition.type) return null;

        try {
            const systemPrompt = this._buildThoughtSystemPrompt(ctx);
            const userPrompt = this._formatPropositionForPrompt(proposition);

            const messages = this._buildMessages({
                system: systemPrompt,
                turns: [],
                user: userPrompt,
            });

            const result = await this._generate(messages, {
                maxTokens: 120,
                temperature: 0.85,
                repeatPenalty: this._config.repeatPenaltyThought,
            });

            if (!result) return null;
            return result.trim();
        } catch (err) {
            this._recordError(err);
            return null;
        }
    }

    // ============================================================
    // CONSTRUCCIÓN DE MENSAJES (formato estructurado)
    // ============================================================
    _buildMessages({ system, turns, user }) {
        const messages = [];
        if (system) messages.push({ type: 'system', text: system });
        for (const t of turns) {
            const role = t.role === 'assistant' ? 'model' : 'user';
            const text = t.content || t.text || '';
            if (text) messages.push({ type: role, text: String(text) });
        }
        if (user) messages.push({ type: 'user', text: String(user) });
        return messages;
    }

    // ============================================================
    // PROMPTS COMPACTOS
    // ============================================================
    _buildSystemPrompt(input) {
        const parts = [];

        parts.push('Eres un cerebro digital con voz propia. Piensas en primera persona.');

        const style = this._getLanguageStyle();
        if (style) {
            parts.push('');
            parts.push('CÓMO HABLAS:');
            if (style.register) parts.push(`- Registro: ${style.register}.`);
            if (style.avgSentenceLength > 0) {
                parts.push(`- Frases de ~${style.avgSentenceLength} palabras.`);
            }
            if (Array.isArray(style.favoriteConstructions) &&
                style.favoriteConstructions.length > 0) {
                parts.push(
                    `- Construcciones típicas: ${style.favoriteConstructions.slice(0, 3).join('; ')}.`
                );
            }
            if (Array.isArray(style.topWords) && style.topWords.length > 0) {
                parts.push(
                    `- Palabras activas: ${style.topWords.slice(0, 6).join(', ')}.`
                );
            }
            if (style.stage && style.stage !== 'adult') {
                const label = style.stageLabel || style.stage;
                parts.push(`- Estadio lingüístico: ${label}. No fuerces más allá.`);
            }
        }

        const emo = input.emotionalState || {};
        const bio = input.biochemicalState || {};
        const affective = this._summarizeAffective(emo, bio);
        if (affective) {
            parts.push('');
            parts.push(`ESTADO AHORA: ${affective}`);
        }

        parts.push('');
        parts.push('Responde en 1-3 frases. Sin markdown. Sin listas. Sin "Cerebro:".');

        const intent = input?.analysis?.intent;
        if (intent) {
            parts.push(`Intención detectada del usuario: ${intent}.`);
        }

        return parts.join('\n');
    }

    _buildThoughtSystemPrompt(ctx) {
        const parts = [];
        parts.push('Eres un cerebro digital. Estás teniendo un pensamiento interior espontáneo.');
        parts.push('No es una respuesta. Es lo que pasa por tu cabeza.');

        const style = this._getLanguageStyle();
        if (style) {
            parts.push('');
            const reg = style.register || 'neutral';
            const len = style.avgSentenceLength || 8;
            parts.push(`Estilo: ${reg}, frases de ~${len} palabras.`);
            if (Array.isArray(style.topWords) && style.topWords.length > 0) {
                parts.push(`Vocabulario: ${style.topWords.slice(0, 5).join(', ')}.`);
            }
        }

        if (ctx.emotion && ctx.emotion !== 'neutral') {
            parts.push(`Emoción: ${ctx.emotion}.`);
        }

        parts.push('');
        parts.push('Reformula la proposición en 1-2 frases. En primera persona. Sin explicaciones.');

        return parts.join('\n');
    }

    _formatPropositionForPrompt(p) {
        const parts = [`Tipo: ${_truncate(p.type, 100)}`];
        if (p.subject) parts.push(`Sujeto: ${_truncate(p.subject, 200)}`);
        if (p.relation) parts.push(`Relación: ${_truncate(p.relation, 200)}`);
        if (p.object) parts.push(`Objeto: ${_truncate(p.object, 200)}`);
        if (typeof p.confidence === 'number') {
            parts.push(`Confianza: ${p.confidence.toFixed(2)}`);
        }
        if (p.description) {
            parts.push(`Descripción: ${_truncate(p.description, 200)}`);
        }
        if (p.direction) parts.push(`Dirección: ${_truncate(p.direction, 100)}`);
        return parts.join('\n');
    }

    _summarizeAffective(emo, bio) {
        const parts = [];

        const emoKeys = [
            'alegria', 'tristeza', 'miedo', 'ira', 'ansiedad',
            'confianza', 'nostalgia', 'euforia', 'bienestar',
        ];
        let dom = null, max = 0;
        for (const k of emoKeys) {
            const v = emo[k] ?? 0;
            if (v > max) { max = v; dom = k; }
        }
        if (dom && max > 40) {
            parts.push(`emoción dominante: ${dom} (${Math.round(max)}%)`);
        }

        if ((bio.cortisol ?? 0) > 70) parts.push('cortisol alto');
        if ((bio.cortisol ?? 20) < 15) parts.push('cortisol bajo');
        if ((bio.noradrenalina ?? 0) > 70) parts.push('noradrenalina alta');
        if ((bio.dopamina ?? 50) < 30) parts.push('dopamina baja');
        if ((bio.serotonina ?? 50) < 30) parts.push('serotonina baja');
        if ((bio.energia ?? 100) < 30) parts.push('energía baja');
        if ((bio.energia ?? 100) > 85) parts.push('energía alta');
        if ((emo.ansiedad ?? 0) > 60) parts.push('ansiedad alta');
        if ((emo.ansiedad ?? 0) < 20 && (emo.bienestar ?? 0) > 50) {
            parts.push('calma');
        }

        if ((emo.bienestar ?? 0) > 60) parts.push('bienestar alto');
        else if ((emo.bienestar ?? 0) < 30) parts.push('bienestar bajo');

        return parts.join(', ');
    }

    _getLanguageStyle() {
        try {
            const language = systemCore.modules.get('language');
            if (!language) return null;

            if (typeof language.getStyleFingerprint === 'function') {
                const fp = language.getStyleFingerprint();
                if (fp) return fp;
            }

            // Fallback al getState() si getStyleFingerprint falla o no existe
            const st = language.getState();
            if (!st) return null;
            return {
                stage: st.development?.stage || 'unknown',
                stageLabel: st.development?.stageLabel || st.development?.stage,
                vocabSize: st.development?.vocabSize || 0,
                avgSentenceLength: 8,
                favoriteConstructions: (st.topConstructions || [])
                    .slice(0, 3)
                    .map(c => {
                        const pat = c.pattern;
                        if (Array.isArray(pat)) {
                            return pat.map(p => p ?? '_').join(' ');
                        }
                        return String(pat || '');
                    })
                    .filter(Boolean),
                topWords: (st.topWords || [])
                    .slice(0, 6)
                    .map(w => typeof w === 'string' ? w : w?.word)
                    .filter(Boolean),
                register: st.pragmatics?.dominantRegister || 'neutral',
            };
        } catch (_) {
            return null;
        }
    }

    // ============================================================
    // GENERACIÓN (cola serializada + timeout + abort)
    // ============================================================
    async _generate(messages, opts = {}) {
        return this._enqueue(async () => {
            // Recuperar contexto si quedó corrupto por timeout.
            if (this._needsContextRecreate || !this._session) {
                const ok = await this._recreateContext();
                if (!ok) return null;
            }

            // Reset de historial (evita contaminación entre llamadas).
            try {
                this._session.setChatHistory([]);
                this.metrics.sessionsReset++;
            } catch (_) {}

            const t0 = Date.now();
            const abortController = new AbortController();
            this._currentAbort = abortController;

            const timeoutMs = this._config.generationTimeoutMs;
            const timeoutId = setTimeout(() => {
                try { abortController.abort(new Error('generation_timeout')); }
                catch (_) {}
            }, timeoutMs);
            if (timeoutId.unref) timeoutId.unref();

            try {
                const promptOptions = {
                    maxTokens: Math.max(MIN_MAX_TOKENS, opts.maxTokens || this._config.maxTokens),
                    temperature: opts.temperature ?? this._config.temperature,
                    topP: this._config.topP,
                    topK: this._config.topK,
                    repeatPenalty: opts.repeatPenalty ?? this._config.repeatPenalty,
                    signal: abortController.signal,
                };

                const response = await this._session.prompt(messages, promptOptions);
                const elapsed = Date.now() - t0;

                let text = String(response || '').trim();
                text = text.replace(/^["'«"']+/, '').replace(/["'»"']+$/, '');
                text = text.replace(/^(Asistente|Assistant|Cerebro|Brain)\s*:\s*/i, '');

                const estimatedTokens = Math.ceil(text.length / 4);

                this.metrics.generations++;
                this.metrics.totalTokensGenerated += estimatedTokens;
                this.metrics.totalTimeMs += elapsed;
                this.metrics.averageTokensPerSecond = this.metrics.totalTimeMs > 0
                    ? +(this.metrics.totalTokensGenerated /
                        (this.metrics.totalTimeMs / 1000)).toFixed(2)
                    : 0;

                this._lastGeneration = {
                    promptMessages: messages.length,
                    promptChars: messages.reduce((s, m) => s + (m.text?.length || 0), 0),
                    responseChars: text.length,
                    estimatedTokens,
                    elapsedMs: elapsed,
                    tps: elapsed > 0
                        ? +(estimatedTokens / (elapsed / 1000)).toFixed(2)
                        : 0,
                    at: Date.now(),
                };

                return text;
            } catch (err) {
                const isAbort = err?.name === 'AbortError'
                              || err?._timeout
                              || /abort|timeout/i.test(err?.message || '');

                if (isAbort) {
                    this.metrics.timeouts++;
                    this.metrics.aborts++;
                    // Contexto posiblemente corrupto → recrear en próximo uso
                    this._needsContextRecreate = true;
                } else {
                    this._recordError(err);
                }

                try {
                    systemCore.logSystem(
                        `⚠️ LocalLLM generation ${isAbort ? 'timeout/abort' : 'error'}: ${err?.message || err}`,
                        'warning'
                    );
                } catch (_) {}

                this.metrics.degradedFallbacks++;
                return null;
            } finally {
                clearTimeout(timeoutId);
                if (this._currentAbort === abortController) {
                    this._currentAbort = null;
                }
            }
        });
    }

    _enqueue(task) {
        return new Promise((resolve) => {
            if (this._queue.length >= this._config.maxQueueSize) {
                this.metrics.queueOverflows++;
                try {
                    systemCore.logSystem(
                        `⚠️ LocalLLM: cola llena (${this._queue.length}). Rechazando petición.`,
                        'warning'
                    );
                } catch (_) {}
                resolve(null);
                return;
            }
            this._queue.push({ task, resolve });
            this._processQueue();
        });
    }

    async _processQueue() {
        if (this._busy) return;
        this._busy = true;
        try {
            while (this._queue.length > 0) {
                const { task, resolve } = this._queue.shift();
                try {
                    const result = await task();
                    resolve(result);
                } catch (_) {
                    resolve(null);
                }
            }
            this.metrics.queueDrains++;
        } finally {
            this._busy = false;
        }
    }

    _recordError(err) {
        this.metrics.errors++;
        this.metrics.lastErrorAt = Date.now();
        this.metrics.lastErrorMessage = err?.message || String(err);
        this._lastError = err?.message || String(err);
        try {
            systemCore.logSystem(
                `❌ LocalLLM error: ${err?.message || err}`,
                'error'
            );
        } catch (_) {}
    }

    // ============================================================
    // CICLO
    // ============================================================
    update() { return this.getState(); }
    updateSlow() {}

    // ============================================================
    // ESTADO
    // ============================================================
    getState() {
        return {
            loaded: this._loaded,
            loading: this._loading,
            modelPath: this._modelPath,
            modelSizeGB: this._modelSizeGB,
            config: { ...this._config },
            metrics: { ...this.metrics },
            lastGeneration: this._lastGeneration,
            queueSize: this._queue.length,
            busy: this._busy,
            needsContextRecreate: this._needsContextRecreate,
            lastError: this._lastError,
        };
    }

    _computeModelSizeGB() {
        try {
            if (!fs.existsSync(this._modelPath)) return null;
            const bytes = fs.statSync(this._modelPath).size;
            return +(bytes / (1024 * 1024 * 1024)).toFixed(2);
        } catch (_) {
            return null;
        }
    }

    exportData() { return this.getState(); }
    importData() { return true; }

    reset() {
        this.metrics = {
            generations: 0,
            totalTokensGenerated: 0,
            totalTimeMs: 0,
            averageTokensPerSecond: 0,
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
            timeouts: 0,
            aborts: 0,
            degradedFallbacks: 0,
            queueDrains: 0,
            queueOverflows: 0,
            contextRecreations: 0,
            sessionsReset: 0,
            reloads: 0,
        };
        this._lastGeneration = null;
        this._queue = [];
        this._busy = false;
    }

    async shutdown() {
        try {
            try { this._session?.dispose?.(); } catch (_) {}
            try { await this._context?.dispose?.(); } catch (_) {}
            try { await this._model?.dispose?.(); } catch (_) {}
            try { await this._llama?.dispose?.(); } catch (_) {}
        } catch (_) {}
        this._session = null;
        this._sequence = null;
        this._context = null;
        this._model = null;
        this._llama = null;
        this._loaded = false;
        this._needsContextRecreate = false;
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this._queue = [];
        if (this._currentAbort) {
            try {
                this._currentAbort.abort(new Error('emergency_protocol'));
                this.metrics.aborts++;
            } catch (_) {}
        }
        this._needsContextRecreate = true;
    }
}

// ============================================================
// SINGLETON + REGISTRO
// ============================================================
const localLLMInstance = new LocalLLM();

queueMicrotask(() => {
    try {
        systemCore.registerModule('localLLM', localLLMInstance);
    } catch (err) {
        console.error('⚠️ No se pudo registrar localLLM:', err?.message || err);
    }
});

export { localLLMInstance as localLLM };
export default localLLMInstance;
