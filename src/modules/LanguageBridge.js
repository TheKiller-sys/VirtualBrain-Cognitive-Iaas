// src/modules/LanguageBridge.js
// V1.1 — Puente entre LanguageSystem y la conversación (LLM + chat).
//
// CAMBIOS V1.1 (producción):
//   - [FIX] Eliminado listener de `brain_message_sent` (LanguageSystem V1.2
//     ya lo procesa; dedup interno evita doble registro). El bridge ahora
//     es API pura invocada por ResponseGenerator/DelegationRouter.
//   - [FIX] Dos umbrales separados: MIN_WORDS_FOR_ENRICH (60) y
//     MIN_WORDS_FOR_SUGGESTION (200).
//   - [FIX] enrichSystemPrompt YA NO duplica estilo (topWords,
//     favoriteConstructions). Eso lo hace LocalLLM.getStyleFingerprint().
//     Aquí solo se añade la capa meta-cognitiva ("sé que estás aprendiendo").
//   - [FIX] _stageLabel delegado a language.getStageLabel().
//   - [FIX] _findRecentSuggestion con similitud Jaccard.
//   - [FIX] Validación de intent contra NATIVE_INTENTS.
//   - [FIX] messagesRegistered solo si analysis !== null.
//
// FILOSOFÍA:
//   LanguageSystem ya aprende sola del EventBus. Pero para que su
//   desarrollo lingüístico sea VISIBLE y ÚTIL, necesita integrarse
//   en dos puntos del flujo conversacional:
//
//     1. INPUT: cuando el usuario escribe, LanguageBridge registra
//        el mensaje en LanguageSystem (understand) y guarda un
//        snapshot del estado lingüístico para el turno.
//
//     2. OUTPUT: cuando el LLM va a responder, LanguageBridge:
//        · inyecta la capa meta-cognitiva (enrichSystemPrompt);
//        · con baja probabilidad, OFRECE una producción interna
//          del LanguageSystem para que el LLM la use o la ignore;
//        · registra la respuesta del LLM en LanguageSystem.
//
// CONTRATO SystemCore:
//   initialize, update, updateSlow, getState, exportData, importData,
//   reset, applyModulation, handleSituation, emergencyProtocol.

import { systemCore } from '../core/SystemCore.js';
import { languageNeuralBridge } from '../ai/LanguageNeuralBridge.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES
// ============================================================
const MIN_WORDS_FOR_ENRICH          = 60;   // HOLOPHRASTIC
const MIN_WORDS_FOR_SUGGESTION      = 200;  // TELEGRAPHIC
const SUGGESTION_PROBABILITY        = 0.35;
const LLM_FEEDBACK_WEIGHT           = 0.8;
const MAX_SNAPSHOTS                 = 50;
const UTTERANCE_LOG_MAX             = 100;
const SESSION_TTL_MS                = 24 * 60 * 60 * 1000;
const SUGGESTION_WINDOW_MS          = 60000;
const JACCARD_THRESHOLD             = 0.5;

// Intents que el LanguageSystem puede producir de forma útil.
const NATIVE_INTENTS = new Set([
    'greet', 'saludo',
    'farewell', 'despedida',
    'acknowledge', 'thanks', 'agradecimiento',
    'express_emotion', 'express_state',
    'comment', 'comentario',
    'share_thought',
]);

// ============================================================
// HELPERS
// ============================================================
function _jaccard(a, b) {
    if (!a || !b) return 0;
    const setA = new Set(String(a).toLowerCase().split(/\s+/).filter(Boolean));
    const setB = new Set(String(b).toLowerCase().split(/\s+/).filter(Boolean));
    if (setA.size === 0 || setB.size === 0) return 0;
    let inter = 0;
    for (const w of setA) if (setB.has(w)) inter++;
    const union = setA.size + setB.size - inter;
    return union > 0 ? inter / union : 0;
}

function _similarEnough(a, b) {
    if (!a || !b) return false;
    const na = String(a).toLowerCase().trim();
    const nb = String(b).toLowerCase().trim();
    if (na === nb) return true;
    if (na.includes(nb) || nb.includes(na)) return true;
    return _jaccard(na, nb) >= JACCARD_THRESHOLD;
}

// ============================================================
// LANGUAGE BRIDGE
// ============================================================
export class LanguageBridge {
    constructor() {
        this._initialized = false;
        this._lastStateAt = 0;

        this._sessions = new Map();
        this.utteranceLog = [];

        this.metrics = {
            messagesRegistered: 0,
            emptyAnalyses: 0,
            llmResponsesRegistered: 0,
            promptsEnriched: 0,
            suggestionsOffered: 0,
            suggestionsAccepted: 0,
            suggestionsIgnored: 0,
            sessionsPruned: 0,
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };
    }

    // ============================================================
    // INICIALIZACIÓN
    // ============================================================
    async initialize() {
        if (this._initialized) return;
        this._initialized = true;

        try {
            systemCore.logSystem(
                `🌉 LanguageBridge V1.1 inicializado — ` +
                `API pura (enrich≥${MIN_WORDS_FOR_ENRICH}, suggest≥${MIN_WORDS_FOR_SUGGESTION}, ` +
                `prob=${SUGGESTION_PROBABILITY})`
            );
        } catch (_) {}
    }

    // ============================================================
    // API: REGISTRAR INPUT DEL USUARIO
    // ============================================================
    registerUserMessage(text, sessionId = 'default') {
        if (!text || typeof text !== 'string') return null;

        try {
            const language = systemCore.modules.get('language');
            if (!language) return null;

            const analysis = language.understand(text, {
                source: 'user_direct',
                weight: 1.0,
            });
        // [SNN-LANG] inyectar spikes de las palabras comprendidas
        if (languageNeuralBridge.isAttached && typeof analysis !== 'undefined' && analysis?.contentWords) {
            for (const _w of analysis.contentWords) languageNeuralBridge.comprehendToSpikes(_w, 1.0);
        }

            const snapshot = this._captureSnapshot(sessionId);

            // Solo contar como registrado si el análisis fue exitoso.
            // (Dedup de LanguageSystem devuelve null en duplicados.)
            if (analysis !== null) {
                this.metrics.messagesRegistered++;
            } else {
                this.metrics.emptyAnalyses++;
            }

            return { snapshot, analysis };
        } catch (err) {
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            return null;
        }
    }

    // ============================================================
    // API: ENRIQUECER PROMPT DEL LLM (capa meta-cognitiva)
    // ============================================================
    // NOTE: NO duplica estilos (topWords, construcciones). Eso lo hace
    // LocalLLM.getStyleFingerprint() dentro de _buildSystemPrompt.
    // Aquí SOLO añadimos la dimensión meta: "sé que estoy aprendiendo".
    enrichSystemPrompt(sessionId = 'default') {
        try {
            const language = systemCore.modules.get('language');
            if (!language) return '';

            const state = language.getState();
            const dev = state?.development;
            if (!dev) return '';

            if (dev.vocabSize < MIN_WORDS_FOR_ENRICH) return '';

            const lines = [];
            lines.push('--- TU CONCIENCIA LINGÜÍSTICA ---');
            lines.push(
                `Estás en estadio ${this._stageLabel(language, dev.stage)} ` +
                `con ${dev.vocabSize} palabras y ${dev.constructionCount} construcciones. ` +
                `Edad lingüística: ${dev.ageHours.toFixed(1)}h.`
            );

            if (Array.isArray(dev.milestones) && dev.milestones.length > 0) {
                lines.push(
                    `Hitos alcanzados: ${dev.milestones.slice(-3).join(', ')}.`
                );
            }

            lines.push('');
            lines.push(
                'IMPORTANTE: Tu desarrollo lingüístico es REAL y observable. ' +
                'Si el contexto lo permite, puedes referirte a él con naturalidad ' +
                '(ej: "estoy aprendiendo una palabra nueva", "cada vez entiendo mejor X"). ' +
                'Pero NO lo menciones constantemente: solo cuando encaje.'
            );
            lines.push('--- FIN CONCIENCIA LINGÜÍSTICA ---');
            lines.push('');

            this.metrics.promptsEnriched++;
            return lines.join('\n');
        } catch (err) {
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            return '';
        }
    }

    _stageLabel(language, stage) {
        try {
            if (typeof language.getStageLabel === 'function') {
                return language.getStageLabel(stage);
            }
        } catch (_) {}
        const labels = {
            prenatal:      'prenatal',
            babbling:      'balbuceo',
            holophrastic:  'holofrástico (palabras sueltas)',
            telegraphic:   'telegráfico (dos palabras)',
            early_grammar: 'gramática temprana',
            late_grammar:  'gramática compleja',
            adult:         'fluidez adulta',
        };
        return labels[stage] || stage;
    }

    // ============================================================
    // API: SUGERENCIA DE PRODUCCIÓN INTERNA
    // ============================================================
    offerSuggestion(intent = 'share_thought', sessionId = 'default') {
        try {
            const language = systemCore.modules.get('language');
            if (!language) return null;

            // Validar intent
            if (!NATIVE_INTENTS.has(intent)) {
                intent = 'share_thought';
            }

            const dev = language.getDevelopmentState?.() || {};
            if ((dev.vocabSize || 0) < MIN_WORDS_FOR_SUGGESTION) return null;

            if (Math.random() > SUGGESTION_PROBABILITY) return null;

            const result = language.produce({ intent });
            if (!result || !result.text || result.text.length < 3) return null;

            this.metrics.suggestionsOffered++;

            this.utteranceLog.push({
                text: result.text,
                intent,
                method: result.method,
                concept: result.concept,
                constructionId: result.constructionId,
                confidence: result.confidence,
                stage: result.stage,
                sessionId,
                at: Date.now(),
                accepted: null,
            });
            if (this.utteranceLog.length > UTTERANCE_LOG_MAX) this.utteranceLog.shift();

            try {
                systemCore.dispatchEvent('language_suggestion_offered', {
                    text: result.text,
                    intent,
                    method: result.method,
                    stage: result.stage,
                    at: Date.now(),
                });
            } catch (_) {}

            return {
                text: result.text,
                intent,
                method: result.method,
                confidence: result.confidence,
            };
        } catch (err) {
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            return null;
        }
    }

    confirmSuggestionUsed(text, sessionId = 'default') {
        try {
            const language = systemCore.modules.get('language');
            if (!language) return false;

            const entry = this._findRecentSuggestion(text, sessionId);
            if (entry) entry.accepted = true;

            this.metrics.suggestionsAccepted++;

            language.understand(text, {
                source: 'llm_used_suggestion',
                weight: 1.5,
            });
        // [SNN-LANG] inyectar spikes de las palabras comprendidas
        if (languageNeuralBridge.isAttached && typeof analysis !== 'undefined' && analysis?.contentWords) {
            for (const _w of analysis.contentWords) languageNeuralBridge.comprehendToSpikes(_w, 1.0);
        }

            try {
                systemCore.dispatchEvent('language_suggestion_accepted', {
                    text, sessionId, at: Date.now(),
                });
            } catch (_) {}

            
        // [SNN-LANG] attach en initialize
        try {
            if (systemCore.neuralSubstrate && systemCore.neuralArchitect && !languageNeuralBridge.isAttached) {
                languageNeuralBridge.attach(systemCore.neuralSubstrate, systemCore.neuralArchitect);
            }
            if (systemCore.on) {
                systemCore.on('language_decoded_from_spikes', (p) => { this._lastSpikeDecode = p; });
            }
        } catch (e) { console.warn('[LanguageBridge] SNN attach warn:', e.message); }
        return true;
        } catch (err) {
            this.metrics.errors++;
            return false;
        }
    }

    markSuggestionIgnored(text, sessionId = 'default') {
        try {
            const entry = this._findRecentSuggestion(text, sessionId);
            if (entry) entry.accepted = false;
            this.metrics.suggestionsIgnored++;

            try {
                systemCore.dispatchEvent('language_suggestion_ignored', {
                    text, sessionId, at: Date.now(),
                });
            } catch (_) {}

            return true;
        } catch (_) {
            return false;
        }
    }

    _findRecentSuggestion(text, sessionId) {
        if (!text) return null;
        const cutoff = Date.now() - SUGGESTION_WINDOW_MS;
        for (let i = this.utteranceLog.length - 1; i >= 0; i--) {
            const e = this.utteranceLog[i];
            if (e.at < cutoff) break;
            if (e.sessionId !== sessionId || e.accepted !== null) continue;
            if (_similarEnough(text, e.text)) return e;
        }
        return null;
    }

    // ============================================================
    // API: REGISTRAR RESPUESTA DEL LLM
    // ============================================================
    recordLLMResponse(text, sessionId = 'default') {
        if (!text || typeof text !== 'string') return;
        if (text.length < 5) return;

        try {
            const language = systemCore.modules.get('language');
            if (!language) return;

            language.understand(text, {
                source: 'llm_response',
                weight: LLM_FEEDBACK_WEIGHT,
            });
        // [SNN-LANG] inyectar spikes de las palabras comprendidas
        if (languageNeuralBridge.isAttached && typeof analysis !== 'undefined' && analysis?.contentWords) {
            for (const _w of analysis.contentWords) languageNeuralBridge.comprehendToSpikes(_w, 1.0);
        }

            this.metrics.llmResponsesRegistered++;
        } catch (err) {
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
        }
    }

    // ============================================================
    // SNAPSHOTS POR SESIÓN
    // ============================================================
    _captureSnapshot(sessionId) {
        try {
            const language = systemCore.modules.get('language');
            if (!language) return null;

            const state = language.getState();
            const dev = state?.development;
            if (!dev) return null;

            const snapshot = {
                vocabSize: dev.vocabSize || 0,
                constructionCount: dev.constructionCount || 0,
                stage: dev.stage || 'prenatal',
                topWords: (state.topWords || [])
                    .slice(0, 3)
                    .map(w => typeof w === 'string' ? w : w?.word)
                    .filter(Boolean),
                at: Date.now(),
            };

            let session = this._sessions.get(sessionId);
            if (!session) {
                session = { snapshots: [], createdAt: Date.now() };
                this._sessions.set(sessionId, session);
            }
            session.snapshots.push(snapshot);
            if (session.snapshots.length > MAX_SNAPSHOTS) session.snapshots.shift();
            session.lastSnapshotAt = Date.now();

            if (this._sessions.size > 50) {
                this._pruneOldSessions();
            }

            return snapshot;
        } catch (_) {
            return null;
        }
    }

    _pruneOldSessions() {
        const now = Date.now();
        const toDelete = [];
        for (const [id, s] of this._sessions) {
            if (now - (s.lastSnapshotAt || s.createdAt) > SESSION_TTL_MS) {
                toDelete.push(id);
            }
        }
        for (const id of toDelete) {
            this._sessions.delete(id);
            this.metrics.sessionsPruned++;
        }
        if (this._sessions.size > 50) {
            const sorted = [...this._sessions.entries()]
                .sort((a, b) => (a[1].lastSnapshotAt || 0) - (b[1].lastSnapshotAt || 0));
            const excess = sorted.length - 40;
            for (let i = 0; i < excess; i++) {
                this._sessions.delete(sorted[i][0]);
                this.metrics.sessionsPruned++;
            }
        }
    }

    getSessionSnapshot(sessionId) {
        const session = this._sessions.get(sessionId);
        if (!session || session.snapshots.length === 0) return null;
        return session.snapshots[session.snapshots.length - 1];
    }

    // ============================================================
    // CICLO
    // ============================================================
    update(input, dt) {
        const now = Date.now();
        if (now - this._lastStateAt < 5000) return this.getState();
        this._lastStateAt = now;
        return this.getState();
    }

    updateSlow() {}

    // ============================================================
    // ESTADO
    // ============================================================
    getState() {
        return {
            initialized: this._initialized,
            activeSessions: this._sessions.size,
            utteranceLogSize: this.utteranceLog.length,
            recentSuggestions: this.utteranceLog.slice(-5).map(e => ({
                text: e.text,
                intent: e.intent,
                method: e.method,
                accepted: e.accepted,
                at: e.at,
            })),
            metrics: { ...this.metrics },
            config: {
                minWordsForEnrich: MIN_WORDS_FOR_ENRICH,
                minWordsForSuggestion: MIN_WORDS_FOR_SUGGESTION,
                suggestionProbability: SUGGESTION_PROBABILITY,
                llmFeedbackWeight: LLM_FEEDBACK_WEIGHT,
                jaccardThreshold: JACCARD_THRESHOLD,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            _version: '1.1',
            _full: {
                sessions: [...this._sessions.entries()].map(([id, s]) => ({
                    sessionId: id,
                    snapshots: s.snapshots.slice(-10),
                    createdAt: s.createdAt,
                    lastSnapshotAt: s.lastSnapshotAt,
                })),
                utteranceLog: this.utteranceLog.slice(-50),
                metrics: { ...this.metrics },
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            const full = data._full || data;
            if (Array.isArray(full.sessions)) {
                for (const raw of full.sessions) {
                    if (!raw.sessionId) continue;
                    this._sessions.set(raw.sessionId, {
                        snapshots: raw.snapshots || [],
                        createdAt: raw.createdAt || Date.now(),
                        lastSnapshotAt: raw.lastSnapshotAt || 0,
                    });
                }
            }
            if (Array.isArray(full.utteranceLog)) {
                this.utteranceLog = full.utteranceLog.slice(-UTTERANCE_LOG_MAX);
            }
            if (full.metrics) this.metrics = { ...this.metrics, ...full.metrics };
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this._sessions.clear();
        this.utteranceLog = [];
        this._lastStateAt = 0;
        this.metrics = {
            messagesRegistered: 0,
            emptyAnalyses: 0,
            llmResponsesRegistered: 0,
            promptsEnriched: 0,
            suggestionsOffered: 0,
            suggestionsAccepted: 0,
            suggestionsIgnored: 0,
            sessionsPruned: 0,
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
const languageBridgeInstance = new LanguageBridge();

queueMicrotask(() => {
    try {
        systemCore.registerModule('languageBridge', languageBridgeInstance);
    } catch (err) {
        console.error('⚠️ No se pudo registrar languageBridge:', err?.message || err);
    }
});

export { languageBridgeInstance as languageBridge };
export default languageBridgeInstance;
