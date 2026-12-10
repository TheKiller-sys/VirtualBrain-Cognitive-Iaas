// src/core/DelegationRouter.js
// V1.2 — Enrutador de respuestas (language_native → local_llm → remote_llm).
//
// CAMBIOS V1.2 (producción):
//   - [FIX CRÍTICO] Eliminado /\?$/ de REJECTION_PATTERNS. Convertía
//     cualquier pregunta del usuario en rechazo de la respuesta anterior,
//     envenenando acceptanceRate y forzando el router a preferir remoto.
//   - [FIX CRÍTICO] _registerResponse evalúa pendientes con
//     `pending.response.source`, no `record.source` (contaminación
//     cruzada entre sesiones).
//   - [FIX CRÍTICO] minLocalConfidence ahora SE APLICA de verdad vía
//     _estimateLocalConfidence() (antes era decorativo).
//   - [FIX CRÍTICO] _getRemoteLLM() robusto (múltiples nombres de
//     módulo + verificación de interfaz).
//   - [FIX] nativeConfidence 0.55 (antes 0.75, inalcanzable) y
//     early_grammar para intents simples (antes solo late_grammar).
//   - [FIX] Multi-pending por sesión (array con cap de 5).
//   - [FIX] _classifyUserResponse con Jaccard de tokens
//     (continuación de tema = aceptación débil).
//   - [FIX] Timeout global de route() (45s).
//   - [FIX] Intents normalizados (saludo → greet).
//   - [FIX] ACCEPTANCE_PATTERNS ampliados (risas, emojis, "interesante").
//   - [FIX] _adaptThresholds invocado desde _registerResponse también.
//   - [FIX] _computeAcceptance devuelve rate + rateWithNeutral.
//   - [FIX] Confirmación cableada a LanguageBridge.confirmSuggestionUsed.
//   - [FIX] Contadores muertos eliminados (fallbackFromNative ya se usa).
//
// FILOSOFÍA:
//   Tres fuentes posibles en orden creciente de coste y calidad:
//     1. language_native  → LanguageSystem.produce()       coste 0, ~1ms
//     2. local_llm        → LocalLLM.generate()            coste 0, ~200-500ms
//     3. remote_llm       → LLMBridge (OpenAI/Ollama)      coste $, ~800-2000ms
//
//   El router ADAPTA umbrales según la tasa de aceptación histórica.
//
// CONTRATO SystemCore:
//   initialize, update, updateSlow, getState, exportData, importData,
//   reset, applyModulation, handleSituation, emergencyProtocol.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES
// ============================================================
const RESPONSE_HISTORY_MAX       = 200;
const ACCEPTANCE_WINDOW_MS       = 5 * 60 * 1000;
const ADAPTATION_INTERVAL_MS     = 10 * 60 * 1000;
const MIN_SAMPLES_FOR_ADAPTATION = 20;
const ROUTE_TIMEOUT_MS           = 45000;
const MAX_PENDING_PER_SESSION    = 5;

const DEFAULT_MIN_LOCAL_CONFIDENCE   = 0.5;
const DEFAULT_MIN_USER_MSG_FOR_REMOTE = 200;
const DEFAULT_NATIVE_CONFIDENCE      = 0.55;

const NATIVE_INTENTS = new Set([
    'greet', 'saludo',
    'farewell', 'despedida',
    'acknowledge', 'thanks', 'agradecimiento',
    'express_emotion', 'express_state',
    'comment', 'comentario',
    'share_thought',
]);

const COMPLEX_INTENTS = new Set([
    'philosophy', 'philosophy_deep', 'filosofia', 'filosofia_profunda',
    'decision', 'decision_making', 'decision_dificil',
    'advice', 'solicitud_consejo',
    'opinion', 'pregunta_opinion',
    'razonamiento', 'analisis', 'explicacion',
    'conversacion_multi_turno',
    'tema_muerte',
    'math', 'code', 'programming',
]);

const INTENT_ALIASES = {
    'saludo': 'greet',
    'despedida': 'farewell',
    'agradecimiento': 'thanks',
    'comentario': 'comment',
    'charla': 'chat',
    'small_talk': 'chat',
    'expresion_alegria': 'express_emotion',
    'expresion_tristeza': 'express_emotion',
    'expresion_cansancio': 'express_state',
    'expresion_ansiedad': 'express_state',
    'share_feeling': 'express_emotion',
};

// Patrones de rechazo (usuario no entendió).
// FIX V1.2: eliminado /\?$/ (rompía toda pregunta).
const REJECTION_PATTERNS = [
    /no (?:te )?(?:entiendo|entiendes|entendí)/i,
    /no sé (?:de qué|qué) (?:hablas|dices)/i,
    /^(qué|que) (?:dices|quieres decir)/i,
    /no tiene sentido/i,
    /eso no es lo que (?:pregunté|pregunte)/i,
    /no me respondiste/i,
    /^(repite|repítelo|explicate|explícate)/i,
    /^(no|nop|nah),? (?:eso no|así no)/i,
];

// Patrones de aceptación (usuario sigue el tema con sentimiento positivo).
// FIX V1.2: ampliados.
const ACCEPTANCE_PATTERNS = [
    /^(sí|si|claro|exacto|correcto|así es|eso es)/i,
    /^(gracias|perfecto|genial|bien|bueno|excelente)/i,
    /^(entiendo|ya veo|comprendo|tiene sentido|makes sense)/i,
    /^(me gusta|me ayuda|me sirve|me encanta)/i,
    /^(jaja|jeje|😂|🤣|qué bueno|qué gracioso)/i,
    /^(interesante|wow|oh|ah|vaya)/i,
    /^(sigue|continúa|cuéntame más|y luego)/i,
];

// ============================================================
// HELPERS
// ============================================================
function _normalizeIntent(intent) {
    if (!intent) return 'unknown';
    return INTENT_ALIASES[intent] || intent;
}

function _jaccardTokens(a, b) {
    const setA = new Set(String(a).toLowerCase().split(/\s+/).filter(w => w.length >= 3));
    const setB = new Set(String(b).toLowerCase().split(/\s+/).filter(w => w.length >= 3));
    if (setA.size === 0 || setB.size === 0) return 0;
    let inter = 0;
    for (const w of setA) if (setB.has(w)) inter++;
    const union = setA.size + setB.size - inter;
    return union > 0 ? inter / union : 0;
}

// ============================================================
// DELEGATION ROUTER
// ============================================================
export class DelegationRouter {
    constructor() {
        this._initialized = false;
        this._subscribed = false;
        this._lastUpdateAt = 0;
        this._lastAdaptationAt = 0;

        this.config = {
            enabled: true,
            minLocalConfidence: DEFAULT_MIN_LOCAL_CONFIDENCE,
            minUserMsgForRemote: DEFAULT_MIN_USER_MSG_FOR_REMOTE,
            nativeConfidence: DEFAULT_NATIVE_CONFIDENCE,
            preferLocalForInternal: true,
            preferLocalForShortMessages: true,
            preferRemoteForComplexIntents: true,
            adaptationEnabled: true,
            adaptationStep: 0.05,
            minLocalConfidence_floor: 0.25,
            minLocalConfidence_ceiling: 0.9,
        };

        this.responseHistory = [];

        // Map<sessionId, Array<{response, expiresAt}>>
        this._pendingEvaluation = new Map();

        this.metrics = {
            totalRouted: 0,
            languageNative: 0,
            localLLM: 0,
            remoteLLM: 0,
            fallbackFromLocal: 0,
            fallbackFromNative: 0,
            emptyResponses: 0,
            routeTimeouts: 0,
            noRemoteAvailable: 0,
            adaptations: 0,
            lastAdaptationAt: 0,
            lastAdaptationDelta: 0,
            acceptanceEvaluated: 0,
            accepted: 0,
            rejected: 0,
            neutral: 0,
            bySourceAcceptance: {
                language_native: { accepted: 0, rejected: 0, neutral: 0 },
                local_llm:       { accepted: 0, rejected: 0, neutral: 0 },
                remote_llm:      { accepted: 0, rejected: 0, neutral: 0 },
            },
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };

        this._bindConfigFromTuning();
    }

    _bindConfigFromTuning() {
        try {
            this.config.enabled = tuning('delegationRouter.enabled', true);
            this.config.minLocalConfidence = tuning(
                'delegationRouter.minLocalConfidence',
                DEFAULT_MIN_LOCAL_CONFIDENCE
            );
            this.config.minUserMsgForRemote = tuning(
                'delegationRouter.minUserMsgForRemote',
                DEFAULT_MIN_USER_MSG_FOR_REMOTE
            );
            this.config.nativeConfidence = tuning(
                'delegationRouter.nativeConfidence',
                DEFAULT_NATIVE_CONFIDENCE
            );
            this.config.adaptationEnabled = tuning(
                'delegationRouter.adaptationEnabled',
                true
            );
        } catch (_) {}
    }

    // ============================================================
    // INICIALIZACIÓN
    // ============================================================
    async initialize() {
        if (this._initialized) return;
        this._initialized = true;

        if (!this._subscribed) {
            this._subscribed = true;
            try {
                systemCore.onEvent((event) => {
                    try { this._onSystemEvent(event); }
                    catch (_) {}
                });
            } catch (_) {}
        }

        try {
            systemCore.logSystem(
                `🔀 DelegationRouter V1.2 inicializado — ` +
                `local min=${this.config.minLocalConfidence.toFixed(2)}, ` +
                `native min=${this.config.nativeConfidence.toFixed(2)}, ` +
                `remote umbral=${this.config.minUserMsgForRemote}chars, ` +
                `adaptive=${this.config.adaptationEnabled}`
            );
        } catch (_) {}
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;

        if (event.type === 'user_message_reasoned' && event.data) {
            this._evaluatePreviousResponse(event.data);
        }
    }

    // ============================================================
    // API PRINCIPAL: ROUTE
    // ============================================================
    async route(input = {}) {
        try {
            const result = await Promise.race([
                this._routeInternal(input),
                new Promise((resolve) => {
                    const t = setTimeout(
                        () => resolve({ _routeTimeout: true }),
                        ROUTE_TIMEOUT_MS
                    );
                    if (t.unref) t.unref();
                }),
            ]);

            if (result && result._routeTimeout) {
                this.metrics.routeTimeouts++;
                try {
                    systemCore.logSystem(
                        `⚠️ DelegationRouter.route timeout (${ROUTE_TIMEOUT_MS}ms)`,
                        'warning'
                    );
                } catch (_) {}
                return null;
            }
            return result;
        } catch (err) {
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            try {
                systemCore.logSystem(
                    `⚠️ DelegationRouter.route error: ${err.message}`,
                    'warning'
                );
            } catch (_) {}
            return null;
        }
    }

    async _routeInternal(input) {
        if (!this.config.enabled) {
            return this._fallbackToRemote(input, 'router_disabled');
        }

        const userMessage = String(input.userMessage || '');
        const sessionId = input.sessionId || 'default';
        const intent = _normalizeIntent(input.intent || 'charla');
        const isInternal = input._isInternal === true || input._internalVoice === true;

        this.metrics.totalRouted++;

        // 1. INTERNO → siempre local (fallback remoto)
        if (isInternal) {
            const localResult = await this._tryLocalLLM(input, 'internal_voice');
            if (localResult) return localResult;
            return this._fallbackToRemote(input, 'internal_voice_no_local');
        }

        // 2. INTENT COMPLEJO → remoto directo
        if (this.config.preferRemoteForComplexIntents && COMPLEX_INTENTS.has(intent)) {
            return this._fallbackToRemote(input, 'complex_intent');
        }

        // 3. INTENT NATIVO + estadio avanzado → language_native
        if (NATIVE_INTENTS.has(intent)) {
            const nativeResult = this._tryLanguageNative(input);
            if (nativeResult) return nativeResult;
            this.metrics.fallbackFromNative++;
        }

        // 4. MENSAJE CORTO → local_llm
        if (this.config.preferLocalForShortMessages &&
            userMessage.length < this.config.minUserMsgForRemote) {
            const localResult = await this._tryLocalLLM(input, 'short_message');
            if (localResult) return localResult;
            this.metrics.fallbackFromLocal++;
        }

        // 5. FALLBACK → remoto
        return this._fallbackToRemote(input, 'default_fallback');
    }

    // ============================================================
    // FUENTE 1: LANGUAGE NATIVE
    // ============================================================
    _tryLanguageNative(input) {
        try {
            const language = systemCore.modules.get('language');
            if (!language) return null;

            const dev = language.getDevelopmentState?.() || {};
            const stage = dev.stage || 'prenatal';

            // FIX V1.2: aceptar early_grammar/late_grammar/adult.
            if (stage !== 'early_grammar' && stage !== 'late_grammar' && stage !== 'adult') {
                return null;
            }

            const intent = _normalizeIntent(input.intent || 'share_thought');
            const result = language.produce({ intent });

            if (!result?.text) return null;
            if (result.confidence < this.config.nativeConfidence) return null;

            this.metrics.languageNative++;

            const sessionId = input.sessionId || 'default';
            const record = {
                text: result.text,
                source: 'language_native',
                confidence: result.confidence,
                at: Date.now(),
                sessionId,
            };
            this._registerResponse(record);

            // FIX V1.2: cablear confirmación a LanguageBridge.
            try {
                const bridge = systemCore.modules.get('languageBridge');
                bridge?.confirmSuggestionUsed?.(result.text, sessionId);
            } catch (_) {}

            try {
                systemCore.dispatchEvent('delegation_native_used', {
                    text: result.text,
                    intent,
                    confidence: result.confidence,
                    stage,
                    at: Date.now(),
                });
            } catch (_) {}

            return {
                text: result.text,
                source: 'language_native',
                confidence: result.confidence,
                metadata: {
                    stage,
                    constructionId: result.constructionId || null,
                    concept: result.concept || null,
                },
            };
        } catch (_) {
            return null;
        }
    }

    // ============================================================
    // FUENTE 2: LOCAL LLM
    // ============================================================
    async _tryLocalLLM(input, reason) {
        try {
            const local = systemCore.modules.get('localLLM');
            if (!local || !local.isConfigured()) return null;

            const result = await local.generate(input);
            if (!result?.text || result.text.length < 3) return null;

            // FIX V1.2: aplicar minLocalConfidence con heurística real.
            const confidence = this._estimateLocalConfidence(result.text);
            if (confidence < this.config.minLocalConfidence) {
                try {
                    systemCore.dispatchEvent('delegation_local_rejected', {
                        reason: 'low_confidence',
                        confidence,
                        threshold: this.config.minLocalConfidence,
                        text: result.text.substring(0, 100),
                        at: Date.now(),
                    });
                } catch (_) {}
                return null;
            }

            this.metrics.localLLM++;

            const record = {
                text: result.text,
                source: 'local_llm',
                confidence,
                at: Date.now(),
                sessionId: input.sessionId || 'default',
            };
            this._registerResponse(record);

            try {
                systemCore.dispatchEvent('delegation_local_used', {
                    text: result.text,
                    reason,
                    confidence,
                    at: Date.now(),
                });
            } catch (_) {}

            return {
                text: result.text,
                source: 'local_llm',
                confidence,
                metadata: { reason },
            };
        } catch (err) {
            this.metrics.fallbackFromLocal++;
            return null;
        }
    }

    // Heurística de confianza para outputs del LLM local.
    // No tenemos logprobs, así que estimamos por señales observables.
    _estimateLocalConfidence(text) {
        if (!text || typeof text !== 'string') return 0;

        const t = text.trim();
        const len = t.length;

        let conf = 0.5;

        // Longitud
        if (len > 15) conf += 0.1;
        if (len > 40) conf += 0.1;
        if (len > 100) conf += 0.1;
        if (len < 8) conf -= 0.25;

        // Repetición
        const words = t.toLowerCase().split(/\s+/).filter(Boolean);
        if (words.length > 0) {
            const counts = new Map();
            for (const w of words) counts.set(w, (counts.get(w) || 0) + 1);
            let maxCount = 0;
            for (const c of counts.values()) if (c > maxCount) maxCount = c;

            if (maxCount >= 4 && words.length < 20) conf -= 0.25;
            else if (maxCount >= 3 && words.length >= 20) conf -= 0.1;
        }

        // Caracteres no-alfabéticos excesivos (basura)
        const alphaRatio = (t.match(/[a-záéíóúñü]/gi) || []).length / Math.max(1, len);
        if (alphaRatio < 0.5) conf -= 0.2;

        // Frase terminada (buena señal)
        if (/[.!?…]$/.test(t)) conf += 0.05;

        // Markdown/listas (el system prompt pide evitar)
        if (/^[-*•]\s/.test(t) || /^#/.test(t)) conf -= 0.05;

        return Math.max(0, Math.min(1, conf));
    }

    // ============================================================
    // FUENTE 3: REMOTE LLM
    // ============================================================
    _getRemoteLLM() {
        try {
            // Intento 1: módulos directos
            const candidates = ['llmBridge', 'remoteLLM', 'llm'];
            for (const name of candidates) {
                const m = systemCore.modules.get(name);
                if (m && typeof m.isConfigured === 'function' &&
                    typeof m.generate === 'function') {
                    return m;
                }
            }

            // Intento 2: a través de responseGenerator
            const rg = systemCore.modules.get('responseGenerator');
            if (rg) {
                let llm = null;
                if (typeof rg.getLLM === 'function') {
                    try { llm = rg.getLLM(); } catch (_) {}
                } else if (rg.llm) {
                    llm = rg.llm;
                }
                if (llm && typeof llm.isConfigured === 'function' &&
                    typeof llm.generate === 'function') {
                    return llm;
                }
            }
            return null;
        } catch (_) {
            return null;
        }
    }

    async _fallbackToRemote(input, reason) {
        try {
            const remote = this._getRemoteLLM();
            if (!remote) {
                this.metrics.emptyResponses++;
                this.metrics.noRemoteAvailable++;
                return null;
            }

            let configured = false;
            try { configured = remote.isConfigured() === true; } catch (_) {}
            if (!configured) {
                this.metrics.emptyResponses++;
                this.metrics.noRemoteAvailable++;
                return null;
            }

            const result = await remote.generate(input);
            if (!result?.text || result.text.length < 2) {
                this.metrics.emptyResponses++;
                return null;
            }

            this.metrics.remoteLLM++;

            const record = {
                text: result.text,
                source: 'remote_llm',
                confidence: 0.9,
                at: Date.now(),
                sessionId: input.sessionId || 'default',
            };
            this._registerResponse(record);

            try {
                systemCore.dispatchEvent('delegation_remote_used', {
                    text: result.text,
                    reason,
                    at: Date.now(),
                });
            } catch (_) {}

            return {
                text: result.text,
                source: 'remote_llm',
                confidence: 0.9,
                metadata: { reason },
            };
        } catch (err) {
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            this.metrics.emptyResponses++;
            return null;
        }
    }

    // ============================================================
    // REGISTRO Y EVALUACIÓN DE ACEPTACIÓN
    // ============================================================
    _registerResponse(record) {
        this.responseHistory.push(record);
        if (this.responseHistory.length > RESPONSE_HISTORY_MAX) {
            this.responseHistory.shift();
        }

        // FIX V1.2: array de pendientes por sesión (cap MAX_PENDING_PER_SESSION).
        let list = this._pendingEvaluation.get(record.sessionId);
        if (!list) {
            list = [];
            this._pendingEvaluation.set(record.sessionId, list);
        }
        list.push({
            response: record,
            expiresAt: Date.now() + ACCEPTANCE_WINDOW_MS,
        });
        if (list.length > MAX_PENDING_PER_SESSION) list.shift();

        this._purgeExpiredPending();

        // FIX V1.2: intentar adaptación también desde aquí (no solo update()).
        try { this._adaptThresholds(); } catch (_) {}
    }

    _purgeExpiredPending() {
        const now = Date.now();
        for (const [sid, list] of this._pendingEvaluation) {
            const kept = [];
            for (const p of list) {
                if (p.expiresAt < now) {
                    // FIX V1.2: usar pending.response.source, no record.source.
                    this._recordAcceptance(p.response.source, 'neutral');
                } else {
                    kept.push(p);
                }
            }
            if (kept.length === 0) this._pendingEvaluation.delete(sid);
            else this._pendingEvaluation.set(sid, kept);
        }
    }

    _evaluatePreviousResponse(userData) {
        try {
            const sessionId = userData.sessionId || 'default';
            const list = this._pendingEvaluation.get(sessionId);
            if (!list || list.length === 0) return;

            const userText = String(userData.message || userData.text || '');
            if (!userText) return;

            // Evaluar TODOS los pendientes de esta sesión.
            const snapshot = list.slice();
            this._pendingEvaluation.delete(sessionId);

            for (const pending of snapshot) {
                const verdict = this._classifyUserResponse(userText, pending.response);
                this._recordAcceptance(pending.response.source, verdict);

                // FIX V1.2: cablear confirmación a LanguageBridge.
                if (verdict === 'accepted' && pending.response.source === 'language_native') {
                    try {
                        const bridge = systemCore.modules.get('languageBridge');
                        bridge?.confirmSuggestionUsed?.(pending.response.text, sessionId);
                    } catch (_) {}
                }
            }
        } catch (_) {}
    }

    _classifyUserResponse(userText, prevResponse) {
        const text = String(userText).toLowerCase().trim();

        // Rechazo explícito
        for (const pattern of REJECTION_PATTERNS) {
            if (pattern.test(text)) return 'rejected';
        }

        // Aceptación explícita
        for (const pattern of ACCEPTANCE_PATTERNS) {
            if (pattern.test(text)) return 'accepted';
        }

        // Continuación de tema → aceptación débil.
        // FIX V1.2: Jaccard de tokens (antes era todo neutral).
        if (prevResponse?.text) {
            const jaccard = _jaccardTokens(prevResponse.text, userText);
            if (jaccard > 0.15) return 'accepted';
        }

        return 'neutral';
    }

    _recordAcceptance(source, verdict) {
        this.metrics.acceptanceEvaluated++;

        const bucket = this.metrics.bySourceAcceptance[source];
        if (!bucket) return;

        if (verdict === 'accepted') {
            bucket.accepted++;
            this.metrics.accepted++;
        } else if (verdict === 'rejected') {
            bucket.rejected++;
            this.metrics.rejected++;
        } else {
            bucket.neutral++;
            this.metrics.neutral++;
        }
    }

    // ============================================================
    // ADAPTACIÓN DE UMBRALES
    // ============================================================
    _adaptThresholds() {
        if (!this.config.adaptationEnabled) return null;

        const now = Date.now();
        if (now - this._lastAdaptationAt < ADAPTATION_INTERVAL_MS) return null;

        const localBucket = this.metrics.bySourceAcceptance.local_llm;
        const totalLocal = localBucket.accepted + localBucket.rejected;

        if (totalLocal < MIN_SAMPLES_FOR_ADAPTATION) return null;

        this._lastAdaptationAt = now;

        const localAcceptance = localBucket.accepted / totalLocal;

        let delta = 0;

        // Si local funciona bien → bajar umbral (más local)
        if (localAcceptance > 0.7) {
            delta = -this.config.adaptationStep;
        }
        // Si local funciona mal → subir umbral (más remoto)
        else if (localAcceptance < 0.4) {
            delta = +this.config.adaptationStep;
        }

        if (delta === 0) return null;

        const oldValue = this.config.minLocalConfidence;
        const newValue = Math.max(
            this.config.minLocalConfidence_floor,
            Math.min(this.config.minLocalConfidence_ceiling, oldValue + delta)
        );

        if (Math.abs(newValue - oldValue) < 0.001) return null;

        this.config.minLocalConfidence = newValue;
        this.metrics.adaptations++;
        this.metrics.lastAdaptationAt = now;
        this.metrics.lastAdaptationDelta = delta;

        try {
            systemCore.logSystem(
                `🔀 DelegationRouter: umbral local ${oldValue.toFixed(2)} → ${newValue.toFixed(2)} ` +
                `(acceptance local=${(localAcceptance * 100).toFixed(0)}%, samples=${totalLocal})`,
                'system'
            );
            systemCore.dispatchEvent('delegation_threshold_adapted', {
                oldValue,
                newValue,
                localAcceptance,
                samples: totalLocal,
                at: now,
            });
        } catch (_) {}

        return { oldValue, newValue, localAcceptance };
    }

    // ============================================================
    // CICLO
    // ============================================================
    update(input, dt) {
        if (!this._initialized) return this.getState();
        const now = Date.now();
        if (now - this._lastUpdateAt < 30000) return this.getState();
        this._lastUpdateAt = now;

        try { this._adaptThresholds(); } catch (_) {}
        this._purgeExpiredPending();

        return this.getState();
    }

    updateSlow() {}

    // ============================================================
    // ESTADO
    // ============================================================
    getState() {
        const total = this.metrics.totalRouted || 1;
        const acceptanceLocal = this._computeAcceptance('local_llm');
        const acceptanceNative = this._computeAcceptance('language_native');
        const acceptanceRemote = this._computeAcceptance('remote_llm');

        let pendingCount = 0;
        for (const list of this._pendingEvaluation.values()) pendingCount += list.length;

        return {
            initialized: this._initialized,
            config: { ...this.config },
            metrics: { ...this.metrics },
            distribution: {
                languageNativePct: +(this.metrics.languageNative / total * 100).toFixed(1),
                localLLMPct:       +(this.metrics.localLLM / total * 100).toFixed(1),
                remoteLLMPct:      +(this.metrics.remoteLLM / total * 100).toFixed(1),
            },
            acceptance: {
                languageNative: acceptanceNative,
                localLLM:       acceptanceLocal,
                remoteLLM:      acceptanceRemote,
            },
            pendingEvaluations: pendingCount,
            responseHistorySize: this.responseHistory.length,
            recentResponses: this.responseHistory.slice(-5).map(r => ({
                source: r.source,
                text: r.text.substring(0, 80),
                confidence: r.confidence,
                at: r.at,
            })),
        };
    }

    _computeAcceptance(source) {
        const bucket = this.metrics.bySourceAcceptance[source];
        if (!bucket) return null;

        const totalStrict = bucket.accepted + bucket.rejected;
        const totalWithNeutral = totalStrict + bucket.neutral;

        return {
            rate: totalStrict > 0 ? +(bucket.accepted / totalStrict).toFixed(3) : null,
            rateWithNeutral: totalWithNeutral > 0
                ? +(bucket.accepted / totalWithNeutral).toFixed(3)
                : null,
            accepted: bucket.accepted,
            rejected: bucket.rejected,
            neutral: bucket.neutral,
            samples: totalStrict,
            samplesWithNeutral: totalWithNeutral,
        };
    }

    getNarrative() {
        const st = this.getState();
        const parts = [];
        parts.push(
            `He enrutado ${st.metrics.totalRouted} respuestas: ` +
            `${st.distribution.languageNativePct}% nativas, ` +
            `${st.distribution.localLLMPct}% locales, ` +
            `${st.distribution.remoteLLMPct}% remotas.`
        );
        if (st.acceptance.localLLM?.rate !== null) {
            parts.push(
                `Aceptación local: ${(st.acceptance.localLLM.rate * 100).toFixed(0)}% ` +
                `(${st.acceptance.localLLM.samples} muestras).`
            );
        }
        if (st.metrics.adaptations > 0) {
            parts.push(`He adaptado umbrales ${st.metrics.adaptations} veces.`);
        }
        return parts.join(' ');
    }

    exportData() {
        return {
            ...this.getState(),
            _version: '1.2',
            _full: {
                config: { ...this.config },
                metrics: { ...this.metrics },
                responseHistory: this.responseHistory.slice(-50),
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            const full = data._full || data;
            if (full.config) this.config = { ...this.config, ...full.config };
            if (full.metrics) this.metrics = { ...this.metrics, ...full.metrics };
            if (Array.isArray(full.responseHistory)) {
                this.responseHistory = full.responseHistory.slice(-RESPONSE_HISTORY_MAX);
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.responseHistory = [];
        this._pendingEvaluation.clear();
        this._lastUpdateAt = 0;
        this._lastAdaptationAt = 0;
        this.config.minLocalConfidence = DEFAULT_MIN_LOCAL_CONFIDENCE;
        this.metrics = {
            totalRouted: 0,
            languageNative: 0,
            localLLM: 0,
            remoteLLM: 0,
            fallbackFromLocal: 0,
            fallbackFromNative: 0,
            emptyResponses: 0,
            routeTimeouts: 0,
            noRemoteAvailable: 0,
            adaptations: 0,
            lastAdaptationAt: 0,
            lastAdaptationDelta: 0,
            acceptanceEvaluated: 0,
            accepted: 0,
            rejected: 0,
            neutral: 0,
            bySourceAcceptance: {
                language_native: { accepted: 0, rejected: 0, neutral: 0 },
                local_llm:       { accepted: 0, rejected: 0, neutral: 0 },
                remote_llm:      { accepted: 0, rejected: 0, neutral: 0 },
            },
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

// ============================================================
// SINGLETON + REGISTRO
// ============================================================
const delegationRouterInstance = new DelegationRouter();

queueMicrotask(() => {
    try {
        systemCore.registerModule('delegationRouter', delegationRouterInstance);
    } catch (err) {
        console.error('⚠️ No se pudo registrar delegationRouter:', err?.message || err);
    }
});

export { delegationRouterInstance as delegationRouter };
export default delegationRouterInstance;
