// src/conversation/ResponseGenerator.js
// V7.6.0 — ResponseGenerator con SESSION CONTEXT ROBUSTO
//           + INGESTA DE RESPUESTA AL UserReasoner DESDE _wrap().
//
// CAMBIOS V7.6.0 (INTEGRACIÓN COMPLETA CON UserReasoner V1.1):
//   - [FIX CRÍTICO] `generate()` resuelve `sessionId` de forma ROBUSTA:
//     input.context?.sessionId → input.sessionId → 'default'.
//     Antes solo miraba `input.context?.sessionId`, por lo que si el
//     caller no lo metía en `context`, todas las sesiones caían a
//     'default' y se mezclaban en el bloque de razonamiento.
//   - [FIX CRÍTICO] `_wrap()` ingesta la respuesta final al UserReasoner
//     vía `ingestBrainResponse()`. Esto garantiza que las respuestas
//     del composer (cuando el LLM falla o no está configurado) también
//     queden registradas en el hilo de la sesión. El dedupe de 5s del
//     UserReasoner evita doble ingesta si ChatRoutes también llama a
//     `internalAI.onBrainResponse()`.
//   - [NUEVO] `_userSessionStats.brainIngested` y `.brainIngestFailed`
//     para diagnóstico.
//   - [NUEVO] `_userSessionStats.sessionIdSources` para saber de dónde
//     salió el sessionId (context, input, default).
//   - [FIX] `_wrap()` acepta `sessionId` explícito en su firma para
//     evitar recomputarlo dos veces.
//
// CAMBIOS V7.5.1 (conservados): USER SESSION CONTEXT + TOOL HINTS.
// CAMBIOS V7.5.0 (conservados): _tryToolCalling con toolHints.
// CAMBIOS V7.4.8 (conservados): _isLocationQuery, ModeSelector deep.

import { systemCore } from '../core/SystemCore.js';
import { TUNING, tuning } from '../config/tuning.js';
import { LLMBridge } from './LLMBridge.js';
import { ConversationComposer } from './ConversationComposer.js';

// ============================================================
// REGISTER DETECTOR
// ============================================================
class RegisterDetector {
    detect(message) {
        if (!message || typeof message !== 'string') {
            return {
                register: 'neutral', formality: 0.5, playful: 0,
                urgency: 0, isShort: false, isLong: false,
                hasEmoji: false, hasQuestion: false, length: 0,
            };
        }
        const text = message.trim();
        const lower = text.toLowerCase();
        const len = text.length;

        const hasEmoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text);
        const isCasualGreeting = /^(hola|hey|buenas|qué tal|qué onda|ey|hi|holaa|ola)\b/i.test(lower);
        const isShort = len < 25;
        const isLong = len > 500;
        const formalMarkers = /\b(usted|vosotros|disculpe|le agradezco|cordialmente|atentamente)\b/i.test(text);
        const informalMarkers = /\b(tío|chaval|tronco|colega|joder|hostia|chido|mola|qué guay|qué padre|está chido)\b/i.test(text);
        const technicalMarkers = /\b(código|función|algoritmo|api|variable|clase|objeto|loop|caché|payload|endpoint|database|refactor|bug|deploy|compila|error|stack|sql|json|regex|servidor|cliente|http|request|response)\b/i.test(text);
        const isUrgent = /[!]{2,}|\b(urgente|ayuda ya|socorro|rápido|apurado|ya mismo)\b/i.test(text);
        const isPhilosophical = /\b(sentido de la vida|por qué existo|qué es la consciencia|el alma|libre albedrío|el infinito|nada tiene sentido|quién soy|qué somos|qué hay después|el universo|existencialismo)\b/i.test(text);
        const isEmotional = /\b(llorar|estoy fatal|no puedo más|me muero|te odio|te quiero|desesperado|angustia|pánico|colapsado|deprimido|solo quiero)\b/i.test(text);
        const isJoke = /\b(jaja|jeje|lol|xd)\b/i.test(lower) || /😂|🤣/.test(text);

        const introspectivePatterns = [
            /háblame\s+de\s+ti/i,
            /cuéntame\s+de\s+ti/i,
            /cuéntame\s+sobre\s+ti/i,
            /\bqui[eé]n\s+eres\b/i,
            /\bqu[eé]\s+eres\b/i,
            /c[oó]mo\s+funcionas/i,
            /c[oó]mo\s+est[aá]s\s+hecho/i,
            /c[oó]mo\s+te\s+defines/i,
            /\bdescr[ií]bete\b/i,
            /c[oó]mo\s+te\s+sientes\s+t[uú]/i,
            /qu[eé]\s+piensas\s+de\s+ti/i,
            /qu[eé]\s+has\s+aprendido\s+de\s+ti/i,
            /qu[eé]\s+l[ií]mites\s+tienes/i,
            /cu[aá]les\s+son\s+tus\s+l[ií]mites/i,
            /cu[aá]l\s+es\s+tu\s+naturaleza/i,
            /qu[eé]\s+eres\s+realmente/i,
            /eres\s+consciente/i,
            /tienes\s+conciencia/i,
            /tienes\s+emociones\s+reales/i,
            /eres\s+real/i,
            /eres\s+un\s+asistente/i,
            /eres\s+una\s+ia/i,
            /eres\s+un\s+chatgpt/i,
            /eres\s+un\s+modelo\s+de\s+lenguaje/i,
            /qu[eé]\s+te\s+hace\s+funcionar/i,
            /c[oó]mo\s+piensas/i,
            /qu[eé]\s+te\s+diferencia/i,
            /cu[aá]l\s+es\s+tu\s+prop[oó]sito/i,
            /para\s+qu[eé]\s+existes/i,
            /qu[eé]\s+te\s+mueve/i,
            /sientes\s+algo/i,
            /qu[eé]\s+sientes\s+ahora/i,
        ];
        const isIntrospective = introspectivePatterns.some(r => r.test(text));

        let register = 'neutral';
        if (isIntrospective) register = 'introspective';
        else if (isPhilosophical) register = 'philosophical';
        else if (isEmotional) register = 'emotional';
        else if (isUrgent) register = 'urgent';
        else if (technicalMarkers) register = 'technical';
        else if (isCasualGreeting || hasEmoji || isJoke) register = 'casual';
        else if (formalMarkers) register = 'formal';
        else if (isShort && !/\?/.test(text) && (informalMarkers || len < 15)) register = 'casual';

        let formality = 0.5;
        if (formalMarkers) formality = 0.85;
        if (informalMarkers || isCasualGreeting || isJoke || hasEmoji) formality = 0.2;

        let playful = 0;
        if (hasEmoji) playful += 0.3;
        if (isCasualGreeting) playful += 0.3;
        if (isJoke) playful += 0.4;
        playful = Math.min(1, playful);

        return {
            register, formality, playful,
            urgency: isUrgent ? 1 : 0,
            isShort, isLong,
            hasEmoji,
            hasQuestion: /\?/.test(text),
            length: len,
        };
    }
}

// ============================================================
// MODE SELECTOR
// ============================================================
class ModeSelector {
    constructor() {
        this.history = [];
        this.maxHistory = 200;
    }

    select(input) {
        const mode = this._compute(input);
        this.history.push({
            mode,
            at: Date.now(),
            input: this._snapshot(input),
        });
        if (this.history.length > this.maxHistory) {
            this.history.shift();
        }
        return mode;
    }

    _compute(input) {
        const analysis = input.analysis || {};
        const context = input.context || {};
        const cog = input.cognitiveState || {};
        const emo = input.emotionalState || {};
        const reg = input._register || { register: 'neutral' };

        const r = reg.register;

        // ============================================================
        // PREGUNTAS DE UBICACIÓN → SIEMPRE DEEP
        // ============================================================
        if (input.locationContext && this._isLocationQuery(input.userMessage)) {
            return 'deep';
        }

        // ============================================================
        // [V7.5.0] CONSULTAS CON TOOL HINTS → DEEP
        // ============================================================
        const toolHints = Array.isArray(analysis.toolHints) ? analysis.toolHints : [];
        if (toolHints.length > 0 && !r.match(/^(casual|introspective|emotional)$/)) {
            return 'deep';
        }
        if (analysis.requiresRealTimeData && r !== 'casual') {
            return 'deep';
        }

        // introspective SIEMPRE va a deep (necesita LLM con voz natural)
        if (r === 'introspective') return 'deep';

        if (r === 'casual') return 'spontaneous';
        if (r === 'urgent') return 'deep';
        if (r === 'technical') return 'deep';
        if (r === 'emotional') return 'spontaneous';

        // Reflective SOLO si el registro es filosófico
        const reflectiveIntents = new Set([
            'filosofia', 'tema_muerte', 'decision',
            'pregunta_identidad', 'pregunta_opinion',
        ]);
        if (reflectiveIntents.has(analysis.intent) && r === 'philosophical') {
            return 'reflective';
        }

        if ((context.turnCount ?? 0) > 20 && (analysis.intensity ?? 0) > 0.6) {
            return 'reflective';
        }

        const emoIntensity = Math.max(
            emo.alegria ?? 0,
            emo.tristeza ?? 0,
            emo.miedo ?? 0,
            emo.ira ?? 0,
            emo.ansiedad ?? 0
        );
        if (emoIntensity > 85) return 'spontaneous';

        if (reg.isShort && (context.turnCount ?? 0) > 3) {
            return 'spontaneous';
        }

        if ((cog.carga ?? 50) < 50 && (cog.flow ?? 0) > 30) return 'hybrid';

        return 'deep';
    }

    _isLocationQuery(message) {
        if (!message || typeof message !== 'string') return false;
        const msg = message.toLowerCase();

        const specificPhrases = [
            'dónde estoy', 'donde estoy',
            'dónde me encuentro', 'donde me encuentro',
            'en qué lugar estoy', 'en que lugar estoy',
            'qué lugar es este', 'que lugar es este',
            'qué ciudad es esta', 'que ciudad es esta',
            'en qué ciudad estoy', 'en que ciudad estoy',
            'en qué país estoy', 'en que pais estoy',
            'cuál es mi ubicación', 'cual es mi ubicacion',
            'cuál es mi posición', 'cual es mi posicion',
            'mi ubicación actual', 'mi ubicacion actual',
            'mi posición actual', 'mi posicion actual',
            'estoy ubicado', 'estoy ubicada',
            'dónde me ubico', 'donde me ubico',
            'dónde vivo', 'donde vivo',
            'dónde estoy ahora', 'donde estoy ahora',
            'sabes dónde estoy', 'sabes donde estoy',
            'sabes dónde me encuentro', 'sabes donde me encuentro',

            'qué tiempo hace', 'que tiempo hace',
            'qué tiempo', 'que tiempo',
            'el clima', 'el tiempo hace',
            'va a llover', 'va a nevar',
            'hace frío', 'hace frio',
            'hace calor',
            'qué temperatura', 'que temperatura',
            'cuántos grados', 'cuantos grados',
            'el pronóstico', 'el pronostico',
            'cómo está el día', 'como esta el dia',

            'qué hora es', 'que hora es',
            'qué hora', 'que hora',
            'la hora local', 'hora local',

            'cerca de mí', 'cerca de mi',
            'cerca de aquí', 'cerca de aqui',
            'cerca de donde estoy',
            'qué hay cerca', 'que hay cerca',
            'qué hay por aquí', 'que hay por aqui',
            'qué hay por la zona', 'que hay por la zona',
            'lugares cerca', 'lugares cercanos',
            'restaurantes cerca', 'restaurantes cercanos',
            'bares cerca', 'bares cercanos',
            'cafeterías cerca', 'cafeterias cerca',
            'tiendas cerca', 'tiendas cercanas',
            'hay algún', 'hay algun',

            'noticias de aquí', 'noticias de aqui',
            'noticias locales',
            'qué pasa en mi ciudad', 'que pasa en mi ciudad',

            'mi entorno', 'mi zona', 'mi región', 'mi region',
            'mi barrio', 'mi área', 'mi area',
            'conoces mi ciudad', 'conoces mi zona',
            'conoces mi entorno',

            'estoy en', 'me encuentro en',
        ];

        if (specificPhrases.some(k => msg.includes(k))) return true;

        const looseWords = ['clima', 'temperatura', 'pronóstico', 'pronostico'];
        if (looseWords.some(w => msg.includes(w))) {
            if (/[?¿]/.test(message)) return true;
            if (/\b(c[oó]mo|qu[eé]|cu[aá]l|d[oó]nde|cu[aá]ndo)\b/i.test(msg)) return true;
        }

        if (/\b(ubicaci[oó]n|posición|posicion|localizaci[oó]n|localizacion)\b/i.test(msg)) {
            return true;
        }

        if (/\bhora\b/i.test(msg) && /\b(es|qu[eé]|cu[aá]l|tiene)\b/i.test(msg)) {
            return true;
        }

        return false;
    }

    _snapshot(input) {
        return {
            intent: input.analysis?.intent,
            register: input._register?.register,
            turnCount: input.context?.turnCount,
            emotionIntensity: Math.max(
                input.emotionalState?.alegria ?? 0,
                input.emotionalState?.tristeza ?? 0,
                input.emotionalState?.miedo ?? 0,
            ),
            hadLocation: !!input.locationContext,
            toolHints: input.analysis?.toolHints?.length || 0,
        };
    }

    getProfile() {
        const byMode = {};
        for (const h of this.history) {
            byMode[h.mode] = (byMode[h.mode] || 0) + 1;
        }
        return { total: this.history.length, byMode };
    }

    reset() { this.history = []; }
}

// ============================================================
// CONTEXT METER
// ============================================================
class ContextMeter {
    measure(input) {
        if (!input) return { used: false, level: 'none', score: 0, sources: [] };

        const sources = [];
        let score = 0;

        const mem = input.memoryContext;
        if (mem && mem.memories) {
            const e = mem.memories.episodica;
            const s = mem.memories.semantica;
            const p = mem.memories.procedural;

            if (Array.isArray(e) && e.length > 0) {
                sources.push('episodica');
                score += Math.min(1, e.length / 5) * 0.4;
            }
            if (Array.isArray(s) && s.length > 0) {
                sources.push('semantica');
                score += Math.min(1, s.length / 5) * 0.25;
            }
            if (Array.isArray(p) && p.length > 0) {
                sources.push('procedural');
                score += Math.min(1, p.length / 3) * 0.15;
            }
        }

        const ctx = input.context;
        if (ctx) {
            if (typeof ctx.turnCount === 'number' && ctx.turnCount > 0) {
                sources.push('conversation_turns');
                score += Math.min(1, ctx.turnCount / 20) * 0.1;
            }
            if (Array.isArray(ctx.turns) && ctx.turns.length > 0) {
                sources.push('conversation_history');
                score += Math.min(1, ctx.turns.length / 10) * 0.1;
            }
        }

        if (input.locationContext) {
            sources.push('location');
            score += 0.15;
        }

        if (input.analysis?.toolHints?.length > 0) {
            sources.push('tool_hints');
            score += 0.1;
        }

        // [V7.5.1] User session context
        if (input._userSessionContext) {
            sources.push('user_session_context');
            score += 0.1;
        }

        let level = 'none';
        if (score > 0.7) level = 'high';
        else if (score > 0.4) level = 'medium';
        else if (score > 0.1) level = 'low';
        else if (score > 0) level = 'minimal';

        return {
            used: score > 0,
            level,
            score: +score.toFixed(2),
            sources,
        };
    }
}

// ============================================================
// EMOTION GRADER
// ============================================================
class EmotionGrader {
    grade(emotionalState) {
        if (!emotionalState) return { emotion: 'neutral', intensity: 0, level: 'none' };

        const emotions = [
            'alegria', 'tristeza', 'miedo', 'ira', 'confianza',
            'sorpresa', 'ansiedad', 'gratitud', 'nostalgia', 'euforia'
        ];
        let dom = 'neutral', max = 0;
        for (const e of emotions) {
            if ((emotionalState[e] || 0) > max) {
                max = emotionalState[e];
                dom = e;
            }
        }

        let level = 'none';
        if (max > 85) level = 'extreme';
        else if (max > 65) level = 'strong';
        else if (max > 45) level = 'clear';
        else if (max > 25) level = 'faint';

        return {
            emotion: max > 25 ? dom : 'neutral',
            intensity: max,
            level,
            activeCount: emotions.filter(e => (emotionalState[e] || 0) > 25).length,
        };
    }

    emoji(emotionData) {
        if (!emotionData || emotionData.emotion === 'neutral') return '😐';

        const { emotion, level } = emotionData;
        const variants = {
            alegria: { faint: '🙂', clear: '😊', strong: '😄', extreme: '🤩' },
            tristeza: { faint: '🙁', clear: '😢', strong: '😭', extreme: '💔' },
            miedo: { faint: '😟', clear: '😨', strong: '😱', extreme: '🥶' },
            ira: { faint: '😒', clear: '😠', strong: '😡', extreme: '🤬' },
            confianza: { faint: '🙂', clear: '😌', strong: '😎', extreme: '🧘' },
            sorpresa: { faint: '🤔', clear: '😮', strong: '😲', extreme: '🤯' },
            ansiedad: { faint: '😕', clear: '😰', strong: '😥', extreme: '😵' },
            gratitud: { faint: '🙂', clear: '🙏', strong: '🥹', extreme: '💖' },
            nostalgia: { faint: '😶', clear: '🌧️', strong: '🥺', extreme: '💭' },
            euforia: { faint: '😊', clear: '✨', strong: '🌟', extreme: '🎆' },
        };

        const set = variants[emotion] || {};
        return set[level] || set.clear || '😐';
    }
}

// ============================================================
// TEXT CONDENSER
// ============================================================
class TextCondenser {
    condense(text, maxChars) {
        if (text.length <= maxChars) return text;

        const paragraphs = text.split(/\n\n+/).map(p => p.trim()).filter(Boolean);

        if (paragraphs.length > 2) {
            const scored = paragraphs.map((p, i) => {
                let score = 0;
                score += (1 - i / paragraphs.length) * 3;
                score += Math.min(2, p.length / 500);
                if (/creo|pienso|siento|me parece|en mi/i.test(p)) score += 1;
                if (/[?¿]/.test(p)) score += 0.5;
                return { text: p, score, index: i };
            });

            scored.sort((a, b) => b.score - a.score);

            const selected = [];
            let acc = 0;
            for (const s of scored) {
                if (acc + s.text.length > maxChars) continue;
                selected.push(s);
                acc += s.text.length + 2;
            }

            selected.sort((a, b) => a.index - b.index);

            const result = selected.map(s => s.text).join('\n\n');
            if (result.length <= maxChars) return result;
        }

        return this._aggressiveCondense(text, maxChars);
    }

    _aggressiveCondense(text, maxChars) {
        const paragraphs = text.split(/\n\n+/);
        let remaining = maxChars;

        const scored = paragraphs.map((p, i) => {
            let score = 0;
            score += (1 - i / paragraphs.length) * 3;
            score += Math.min(2, p.length / 400);
            if (/creo|pienso|siento|quiero|necesito/i.test(p)) score += 2;
            if (/[?¿]/.test(p)) score += 1.5;
            return { text: p, score, index: i, length: p.length };
        });

        scored.sort((a, b) => b.score - a.score);

        const picked = [];
        for (const s of scored) {
            if (s.length > remaining) continue;
            picked.push(s);
            remaining -= s.length + 2;
        }

        picked.sort((a, b) => a.index - b.index);
        return picked.map(s => s.text).join('\n\n');
    }
}

// ============================================================
// REASONING BUILDER
// ============================================================
class ReasoningBuilder {
    build({ source, input, mode, generationContext, contextMeter, emotionData, llmReason, toolsUsed }) {
        const parts = [];

        if (source === 'llm') parts.push(`vía LLM`);
        else if (source === 'composer') {
            parts.push(`composer interno`);
            if (llmReason) parts.push(`(${llmReason})`);
        }

        parts.push(`modo ${mode}`);

        const reg = input?._register?.register;
        if (reg && reg !== 'neutral') parts.push(`registro ${reg}`);

        if (contextMeter?.used) {
            parts.push(`contexto ${contextMeter.level}: ${contextMeter.sources.join(', ')}`);
        }

        if (emotionData && emotionData.emotion !== 'neutral') {
            parts.push(`tono ${emotionData.emotion} (${emotionData.level})`);
        }

        const intent = input?.analysis?.intent;
        if (intent && intent !== 'charla') parts.push(`intent: ${intent}`);

        if (toolsUsed && toolsUsed > 0) {
            parts.push(`🔌 tools: ${toolsUsed}`);
        }

        if (input?.locationContext) {
            parts.push(`📍 location`);
        }

        // [V7.5.1] User session context
        if (input?._userSessionContext) {
            const ctx = input._userSessionContext;
            const topicCount = Array.isArray(ctx.topTopics) ? ctx.topTopics.length : 0;
            const propCount = Array.isArray(ctx.propositions) ? ctx.propositions.length : 0;
            parts.push(`👤 sesión (${topicCount}t/${propCount}p)`);
        }

        if (generationContext?.moves) {
            const types = generationContext.moves.map(m => m.type).join('→');
            parts.push(`moves: ${types}`);
        }

        return parts.join(' · ');
    }
}

// ============================================================
// RESPONSE GENERATOR V7.6.0
// ============================================================
export class ResponseGenerator {
    constructor() {
        this.llm = new LLMBridge();
        this.composer = new ConversationComposer();
        this.maxChars = TUNING.chat.maxResponseChars;

        this.modeSelector = new ModeSelector();
        this.contextMeter = new ContextMeter();
        this.emotionGrader = new EmotionGrader();
        this.textCondenser = new TextCondenser();
        this.reasoningBuilder = new ReasoningBuilder();
        this.registerDetector = new RegisterDetector();

        this._fallbackStats = {
            total: 0,
            llmNotConfigured: 0,
            llmReturnedNull: 0,
            llmThrewError: 0,
            byMode: { deep: 0, spontaneous: 0, reflective: 0, hybrid: 0 },
            byRegister: {},
        };

        this._trainingStats = {
            attempted: 0,
            recorded: 0,
            skipped: 0,
            errors: 0,
        };

        // ============================================================
        // [V7.5.0] Tool calling stats
        // ============================================================
        this._toolCallingStats = {
            attempts: 0,
            used: 0,
            skippedNotEnabled: 0,
            skippedNoModule: 0,
            skippedNoTools: 0,
            skippedIntent: 0,
            skippedEmptyResponse: 0,
            skippedRegister: 0,
            errors: 0,

            forcedByLocation: 0,
            forcedByHints: 0,
            forcedByIntent: 0,
            forcedByRealTime: 0,
            forcedByQueryLike: 0,
        };

        this._locationStats = {
            inputsWithLocation: 0,
            responsesUsingLocation: 0,
            responsesComposerWithLocation: 0,
            locationQueriesWithTools: 0,
        };

        // ============================================================
        // [V7.5.1/V7.6.0] User session context stats
        // ============================================================
        this._userSessionStats = {
            enriched: 0,
            enrichSkipped: 0,
            enrichFailed: 0,
            withPropositions: 0,
            withTopics: 0,
            // [V7.6.0]
            brainIngested: 0,
            brainIngestFailed: 0,
            brainIngestDeduped: 0,
            sessionIdSources: {
                context: 0,
                input: 0,
                default: 0,
            },
        };
    }

    // ============================================================
    // [V7.6.0] RESOLUCIÓN ROBUSTA DE sessionId
    // ============================================================
    /**
     * Resuelve el sessionId de forma robusta:
     *   1. input.context.sessionId (preferido)
     *   2. input.sessionId (fallback)
     *   3. 'default' (último recurso)
     *
     * Registra la fuente para diagnóstico.
     */
    _resolveSessionId(input) {
        if (input.context && typeof input.context.sessionId === 'string' && input.context.sessionId.length > 0) {
            this._userSessionStats.sessionIdSources.context++;
            return input.context.sessionId;
        }
        if (typeof input.sessionId === 'string' && input.sessionId.length > 0) {
            this._userSessionStats.sessionIdSources.input++;
            return input.sessionId;
        }
        this._userSessionStats.sessionIdSources.default++;
        return 'default';
    }

    async generate(input) {
        const register = this.registerDetector.detect(input.userMessage);
        input = { ...input, _register: register };

        if (input.locationContext) {
            this._locationStats.inputsWithLocation++;
        }

        // ============================================================
        // [V7.6.0] sessionId resuelto una sola vez
        // ============================================================
        const sessionId = this._resolveSessionId(input);

        // ============================================================
        // [V7.5.1/V7.6.0] ENRIQUECIMIENTO CON EL CONTEXTO DE SESIÓN
        // ============================================================
        try {
            const userReasoner = systemCore.modules.get('userReasoner');
            if (userReasoner && typeof userReasoner.getSessionContext === 'function') {
                const userCtx = userReasoner.getSessionContext(sessionId);
                if (userCtx) {
                    input = { ...input, _userSessionContext: userCtx };
                    this._userSessionStats.enriched++;

                    if (Array.isArray(userCtx.propositions) && userCtx.propositions.length > 0) {
                        this._userSessionStats.withPropositions++;
                    }
                    if (Array.isArray(userCtx.topTopics) && userCtx.topTopics.length > 0) {
                        this._userSessionStats.withTopics++;
                    }
                } else {
                    this._userSessionStats.enrichSkipped++;
                }
            } else {
                this._userSessionStats.enrichSkipped++;
            }
        } catch (err) {
            this._userSessionStats.enrichFailed++;
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn(
                    `⚠️ ResponseGenerator: userReasoner.getSessionContext falló: ${err.message}`
                );
            }
        }

        const mode = this.modeSelector.select(input);

        const llmConfigured = this.llm.isConfigured();
        const willReadSelfState = llmConfigured && mode === 'deep';

        const hints = input.analysis?.toolHints || [];
        const hintsStr = hints.length > 0 ? ` [tools: ${hints.slice(0, 3).join(',')}${hints.length > 3 ? '…' : ''}]` : '';
        const userCtxStr = input._userSessionContext
            ? ` [sesión: ${(input._userSessionContext.propositions || []).length}p/${(input._userSessionContext.topTopics || []).length}t]`
            : '';

        console.log(
            `🎭 ResponseGenerator: mode=${mode}, register=${register.register}, ` +
            `intent=${input.analysis?.intent}, llmConfigured=${llmConfigured}, ` +
            `sessionId=${sessionId.substring(0, 20)}` +
            (willReadSelfState ? ' [auto-state: ON]' : '') +
            (input.locationContext ? ' [location: ON]' : '') +
            hintsStr + userCtxStr
        );

        this._fallbackStats.byRegister[register.register] =
            (this._fallbackStats.byRegister[register.register] || 0) + 1;

        let generated = null;

        if (mode === 'deep') {
            generated = await this._generateDeep(input, sessionId);
        } else if (mode === 'spontaneous') {
            generated = await this._generateSpontaneous(input, sessionId);
        } else if (mode === 'reflective') {
            generated = await this._generateReflective(input, null, sessionId);
        } else {
            generated = await this._generateHybrid(input, sessionId);
        }

        if (!generated || !generated.text) {
            console.warn(`⚠️ ResponseGenerator: mode=${mode} no produjo texto`);
            // FIX: NO fallback a reflective (que es composer). Devolver vacío.
            generated = this._wrap({
                text: '',
                source: 'empty',
                input,
                mode,
                confidence: 0,
                sessionId,
            });
        }

        return generated;
    }

    async _generateDeep(input, sessionId) {
        if (!this.llm.isConfigured()) {
            this._fallbackStats.llmNotConfigured++;
            this._fallbackStats.byMode.deep++;
            this._fallbackStats.total++;
            console.warn('⚠️ ResponseGenerator [deep]: LLM no configurado');
            return this._generateReflective(
                this._enrichWithLocation(input), 'llm_not_configured', sessionId
            );
        }

        try {
            const enrichedInput = this._enrichWithOtherModel(input);

            // ============================================================
            // TOOL CALLING (con nuevas reglas V7.5.0)
            // ============================================================
            const toolResult = await this._tryToolCalling(enrichedInput, input, sessionId);
            if (toolResult) {
                return toolResult;
            }

            // ============================================================
            // Fallback: generación sin tools
            // ============================================================
            const r = await this.llm.generate(enrichedInput);
            if (r && r.text) {
                return this._wrap({
                    text: r.text,
                    source: 'llm',
                    input,
                    mode: 'deep',
                    confidence: r.confidence ?? 0.85,
                    locationUsed: r.locationUsed === true,
                    sessionId,
                });
            }

            this._fallbackStats.llmReturnedNull++;
            this._fallbackStats.byMode.deep++;
            this._fallbackStats.total++;
            console.warn('⚠️ ResponseGenerator [deep]: LLM devolvió null');

            try { this.llm.noteComposerFallback('deep_llm_returned_null'); } catch (_) {}

            return this._generateReflective(
                this._enrichWithLocation(input), 'llm_returned_null', sessionId
            );
        } catch (err) {
            this._fallbackStats.llmThrewError++;
            this._fallbackStats.byMode.deep++;
            this._fallbackStats.total++;
            console.error(`❌ ResponseGenerator [deep]: ${err.message}`);

            try { this.llm.noteComposerFallback(`deep_llm_exception:${err.message}`); } catch (_) {}

            return this._generateReflective(
                this._enrichWithLocation(input), `llm_exception: ${err.message}`, sessionId
            );
        }
    }

    // ============================================================
    // [V7.5.0] DECISIÓN DE TOOL CALLING
    // ============================================================

    _shouldForceTools(input) {
        const analysis = input.analysis || {};
        const hasLocation = !!input.locationContext;

        if (hasLocation && this._isLocationQuery(input.userMessage)) {
            return { force: true, reason: 'location' };
        }

        const hints = Array.isArray(analysis.toolHints) ? analysis.toolHints : [];
        if (hints.length > 0) {
            return { force: true, reason: 'hints' };
        }

        if (analysis.requiresRealTimeData === true) {
            return { force: true, reason: 'realTime' };
        }

        if (analysis.isToolFriendlyIntent === true) {
            return { force: true, reason: 'intent' };
        }

        if (analysis.isQueryLike === true) {
            return { force: true, reason: 'queryLike' };
        }

        return { force: false, reason: null };
    }

    _shouldSkipTools(input) {
        const reg = input._register?.register || 'neutral';
        if (reg === 'casual') return { skip: true, reason: 'register_casual' };
        if (reg === 'introspective') return { skip: true, reason: 'register_introspective' };
        if (reg === 'emotional') return { skip: true, reason: 'register_emotional' };

        const intent = input.analysis?.intent || 'charla';
        const skipIntents = new Set([
            'saludo', 'despedida', 'agradecimiento', 'disculpa',
            'expresion_tristeza', 'expresion_ansiedad', 'expresion_ira',
            'expresion_alegria', 'expresion_cansancio', 'expresion_confusion',
            'peticion_escucha',
        ]);
        if (skipIntents.has(intent)) return { skip: true, reason: 'emotion_or_social' };

        return { skip: false, reason: null };
    }

    _isLocationQuery(message) {
        if (!message || typeof message !== 'string') return false;
        const msg = message.toLowerCase();

        const specificPhrases = [
            'dónde estoy', 'donde estoy',
            'dónde me encuentro', 'donde me encuentro',
            'en qué lugar estoy', 'en que lugar estoy',
            'qué lugar es este', 'que lugar es este',
            'qué ciudad es esta', 'que ciudad es esta',
            'en qué ciudad estoy', 'en que ciudad estoy',
            'en qué país estoy', 'en que pais estoy',
            'cuál es mi ubicación', 'cual es mi ubicacion',
            'cuál es mi posición', 'cual es mi posicion',
            'mi ubicación actual', 'mi ubicacion actual',
            'mi posición actual', 'mi posicion actual',
            'estoy ubicado', 'estoy ubicada',
            'dónde me ubico', 'donde me ubico',
            'dónde vivo', 'donde vivo',
            'dónde estoy ahora', 'donde estoy ahora',
            'sabes dónde estoy', 'sabes donde estoy',
            'sabes dónde me encuentro', 'sabes donde me encuentro',

            'qué tiempo hace', 'que tiempo hace',
            'qué tiempo', 'que tiempo',
            'el clima', 'el tiempo hace',
            'va a llover', 'va a nevar',
            'hace frío', 'hace frio',
            'hace calor',
            'qué temperatura', 'que temperatura',
            'cuántos grados', 'cuantos grados',
            'el pronóstico', 'el pronostico',
            'cómo está el día', 'como esta el dia',

            'qué hora es', 'que hora es',
            'qué hora', 'que hora',
            'la hora local', 'hora local',

            'cerca de mí', 'cerca de mi',
            'cerca de aquí', 'cerca de aqui',
            'cerca de donde estoy',
            'qué hay cerca', 'que hay cerca',
            'qué hay por aquí', 'que hay por aqui',
            'qué hay por la zona', 'que hay por la zona',
            'lugares cerca', 'lugares cercanos',
            'restaurantes cerca', 'restaurantes cercanos',
            'bares cerca', 'bares cercanos',
            'cafeterías cerca', 'cafeterias cerca',
            'tiendas cerca', 'tiendas cercanas',
            'hay algún', 'hay algun',

            'noticias de aquí', 'noticias de aqui',
            'noticias locales',
            'qué pasa en mi ciudad', 'que pasa en mi ciudad',

            'mi entorno', 'mi zona', 'mi región', 'mi region',
            'mi barrio', 'mi área', 'mi area',
            'conoces mi ciudad', 'conoces mi zona',
            'conoces mi entorno',

            'estoy en', 'me encuentro en',
        ];

        if (specificPhrases.some(k => msg.includes(k))) return true;

        const looseWords = ['clima', 'temperatura', 'pronóstico', 'pronostico'];
        if (looseWords.some(w => msg.includes(w))) {
            if (/[?¿]/.test(message)) return true;
            if (/\b(c[oó]mo|qu[eé]|cu[aá]l|d[oó]nde|cu[aá]ndo)\b/i.test(msg)) return true;
        }

        if (/\b(ubicaci[oó]n|posición|posicion|localizaci[oó]n|localizacion)\b/i.test(msg)) {
            return true;
        }

        if (/\bhora\b/i.test(msg) && /\b(es|qu[eé]|cu[aá]l|tiene)\b/i.test(msg)) {
            return true;
        }

        return false;
    }

    async _tryToolCalling(enrichedInput, originalInput, sessionId) {
        this._toolCallingStats.attempts++;

        // [TOOLS-DETERMINISTIC v1.0] La arquitectura decide, el LLM solo redacta.
        try {
            const { toolDispatcher } = await import("../core/tools/ToolDispatcher.js");
            const { formatToolResult } = await import("../core/tools/formatToolResult.js");
            const dispatch = await toolDispatcher.tryDispatch(
                originalInput?.userMessage || enrichedInput?.userMessage || "",
                originalInput?.analysis || enrichedInput?.analysis || null,
                { sessionId }
            );
            if (dispatch.used && dispatch.needClarification) {
                this._toolCallingStats.used++;
                return this._wrap({
                    text: dispatch.needClarification,
                    source: "tool_dispatcher",
                    input: originalInput,
                    mode: "clarification",
                    confidence: 0.95,
                    sessionId,
                });
            }
            if (dispatch.used && dispatch.pending) {
                this._toolCallingStats.used++;
                return this._wrap({
                    text: 'Para ejecutar "' + dispatch.tool + '" necesito que confirmes la acción ' + dispatch.actionId + '.',
                    source: "tool_dispatcher",
                    input: originalInput,
                    mode: "pending",
                    confidence: 0.9,
                    sessionId,
                });
            }
            if (dispatch.used && dispatch.ok) {
                this._toolCallingStats.used++;
                const enriched = {
                    ...enrichedInput,
                    extraContext: [enrichedInput?.extraContext, formatToolResult(dispatch)]
                        .filter(Boolean).join("\n\n"),
                };
                const r = await this.llm.generate(enriched);
                if (r && r.text && r.text.trim().length > 0) {
                    console.log('🧠 ToolDispatcher: ' + dispatch.tool + ' ejecutada (' + dispatch.durationMs + 'ms) → LLM redacta');
                    return this._wrap({
                        text: r.text,
                        source: "llm_after_tool",
                        input: originalInput,
                        mode: "deep",
                        confidence: r.confidence ?? 0.85,
                        locationUsed: r.locationUsed === true,
                        toolsUsed: 1,
                        sessionId,
                    });
                }
            }
        } catch (err) {
            console.warn('ToolDispatcher falló, fallback a generateWithTools:', err.message);
        }

        if (!tuning('apiControlCenter.toolCalling.enabled', true)) {
            this._toolCallingStats.skippedNotEnabled++;
            return null;
        }

        const skip = this._shouldSkipTools(originalInput);
        if (skip.skip) {
            this._toolCallingStats.skippedRegister++;
            return null;
        }

        let apiCC = null;
        try {
            apiCC = systemCore.modules.get('apiControlCenter');
        } catch (_) {}
        if (!apiCC) {
            this._toolCallingStats.skippedNoModule++;
            return null;
        }

        const apiState = apiCC.getState?.();
        if (!apiState?.initialized) {
            this._toolCallingStats.skippedNoModule++;
            return null;
        }

        const schemas = apiCC.getToolSchemas?.() || [];
        if (schemas.length === 0) {
            this._toolCallingStats.skippedNoTools++;
            return null;
        }

        const forceCheck = this._shouldForceTools(originalInput);
        const intent = originalInput.analysis?.intent || 'charla';

        let forceByIntentList = false;
        if (!forceCheck.force) {
            const triggerIntents = tuning(
                'apiControlCenter.toolCalling.autoTriggerIntents',
                []
            );
            if (Array.isArray(triggerIntents) && triggerIntents.includes(intent)) {
                forceByIntentList = true;
            }
        }

        if (!forceCheck.force && !forceByIntentList) {
            this._toolCallingStats.skippedIntent++;
            return null;
        }

        if (forceCheck.reason === 'location') this._toolCallingStats.forcedByLocation++;
        else if (forceCheck.reason === 'hints') this._toolCallingStats.forcedByHints++;
        else if (forceCheck.reason === 'intent') this._toolCallingStats.forcedByIntent++;
        else if (forceCheck.reason === 'realTime') this._toolCallingStats.forcedByRealTime++;
        else if (forceCheck.reason === 'queryLike') this._toolCallingStats.forcedByQueryLike++;

        if (forceCheck.reason === 'location') {
            this._locationStats.locationQueriesWithTools++;
        }

        console.log(
            `🛰️ ResponseGenerator: forzando tool calling ` +
            `(intent=${intent}, reason=${forceCheck.reason || 'intent_list'}, ` +
            `schemas=${schemas.length}, hints=${originalInput.analysis?.toolHints?.length || 0})`
        );

        try {
            const r = await this.llm.generateWithTools(enrichedInput, schemas);
            if (r && r.text && r.text.trim().length > 0) {
                this._toolCallingStats.used++;
                if (r._toolsUsed > 0) {
                    console.log(
                        `🔌 ResponseGenerator: tool calling usado · ` +
                        `${r._toolsUsed} llamada(s) · intent=${intent}` +
                        (forceCheck.reason ? ` · reason=${forceCheck.reason}` : '') +
                        (r._toolsExecuted?.length > 0
                            ? ` · tools=[${r._toolsExecuted.map(t => t.tool).join(',')}]`
                            : '')
                    );
                } else {
                    console.log(
                        `🔌 ResponseGenerator: LLM con tools disponibles pero no llamó ninguna ` +
                        `(intent=${intent}, reason=${forceCheck.reason || 'intent_list'})`
                    );
                }
                return this._wrap({
                    text: r.text,
                    source: 'llm',
                    input: originalInput,
                    mode: 'deep',
                    confidence: r.confidence ?? 0.85,
                    locationUsed: r.locationUsed === true,
                    toolsUsed: r._toolsUsed || 0,
                    sessionId,
                });
            }
            this._toolCallingStats.skippedEmptyResponse++;
            return null;
        } catch (err) {
            this._toolCallingStats.errors++;
            console.warn(
                `⚠️ ResponseGenerator: tool calling falló (${err.message}), ` +
                `cayendo a generate() normal`
            );
            return null;
        }
    }

    _enrichWithOtherModel(input) {
        try {
            const otherModel = systemCore.modules.get('otherModel');
            if (!otherModel) return input;

            const agent = otherModel.getCurrentAgent?.();
            if (!agent || agent.interactions < 3) return input;

            const otherContext = {
                known: true,
                name: agent.name,
                interactions: agent.interactions,
                inferredMood: agent.inferred?.mood || 'neutral',
                inferredIntent: agent.inferred?.intent || 'unknown',
                topTopics: agent.getTopTopics?.(3) || [],
                relationshipDepth: agent.relationship?.depth || 0,
                theoryOfMind: agent.getTheoryOfMindSummary?.() || { beliefs: [], desires: [], emotions: [] },
            };

            return { ...input, _otherContext: otherContext };
        } catch (_) {
            return input;
        }
    }

    _enrichWithLocation(input) {
        if (!input || !input.locationContext) return input;
        const ctx = input.locationContext;
        const where = ctx.city
            ? `${ctx.city}${ctx.country ? ', ' + ctx.country : ''}`
            : (ctx.place || ctx.summary || null);
        if (!where) return input;
        return { ...input, _locationHint: where };
    }

    _buildComposerInput(input, mode, opts = {}) {
        const reg = input._register || { register: 'neutral' };
        const isCasual = reg.register === 'casual';

        return {
            ...input,
            _register: reg,
            _mode: mode,
            _casual: isCasual,
            _maxSentences: opts.maxSentences
                ?? (isCasual ? 1 : (mode === 'spontaneous' ? 2 : undefined)),
        };
    }

    async _generateReflective(input, llmReason = null, sessionId = 'default') {
        // FIX: LLM primero. Sin composer fallback.
        if (this.llm.isConfigured()) {
            try {
                const r = await this.llm.generate({
                    ...input,
                    _maxResponseChars: 500,
                });
                if (r && r.text && r.text.trim().length > 0) {
                    return this._wrap({
                        text: r.text,
                        source: 'llm',
                        input,
                        mode: 'reflective',
                        confidence: r.confidence ?? 0.8,
                        llmReason,
                        locationUsed: r.locationUsed === true,
                        sessionId,
                    });
                }
                console.warn('⚠️ ResponseGenerator [reflective]: LLM devolvió texto vacío');
            } catch (err) {
                console.error(`❌ ResponseGenerator [reflective]: ${err.message}`);
            }
        } else {
            console.warn('⚠️ ResponseGenerator [reflective]: LLM no configurado');
        }

        // FIX: sin composer. Devolver vacío.
        return this._wrap({
            text: '',
            source: 'llm_empty',
            input,
            mode: 'reflective',
            confidence: 0,
            llmReason,
            locationUsed: false,
            sessionId,
        });
    }

    async _generateSpontaneous(input, sessionId = 'default') {
        // FIX: LLM primero. Sin composer fallback.
        if (this.llm.isConfigured()) {
            try {
                const enriched = this._enrichWithOtherModel(input);
                const r = await this.llm.generate({
                    ...enriched,
                    _maxResponseChars: 500,
                });
                if (r && r.text && r.text.trim().length > 0) {
                    return this._wrap({
                        text: r.text,
                        source: 'llm',
                        input,
                        mode: 'spontaneous',
                        confidence: r.confidence ?? 0.8,
                        locationUsed: r.locationUsed === true,
                        sessionId,
                    });
                }
                console.warn('⚠️ ResponseGenerator [spontaneous]: LLM vacío');
            } catch (err) {
                console.error(`❌ ResponseGenerator [spontaneous]: ${err.message}`);
            }
        }

        // FIX: sin composer. Devolver vacío.
        return this._wrap({
            text: '',
            source: 'llm_empty',
            input,
            mode: 'spontaneous',
            confidence: 0,
            sessionId,
        });
    }

    async _generateHybrid(input, sessionId = 'default') {
        if (!this.llm.isConfigured()) {
            this._fallbackStats.llmNotConfigured++;
            this._fallbackStats.byMode.hybrid++;
            this._fallbackStats.total++;
            console.warn('⚠️ ResponseGenerator [hybrid]: LLM no configurado');
            return this._generateReflective(
                this._enrichWithLocation(input), 'llm_not_configured', sessionId
            );
        }

        try {
            const enriched = this._enrichWithOtherModel(input);
            const reducedInput = {
                ...enriched,
                _maxResponseChars: 500,
                _noMemory: (input.context?.turnCount ?? 0) < 3,
            };
            const r = await this.llm.generate(reducedInput);
            if (r && r.text) {
                return this._wrap({
                    text: r.text,
                    source: 'llm',
                    input,
                    mode: 'hybrid',
                    confidence: 0.7,
                    locationUsed: r.locationUsed === true,
                    sessionId,
                });
            }
            console.warn('⚠️ ResponseGenerator [hybrid]: LLM null');
            this._fallbackStats.llmReturnedNull++;
            this._fallbackStats.byMode.hybrid++;
            this._fallbackStats.total++;

            try { this.llm.noteComposerFallback('hybrid_llm_null'); } catch (_) {}

            return this._generateReflective(
                this._enrichWithLocation(input), 'llm_returned_null', sessionId
            );
        } catch (err) {
            console.error(`❌ ResponseGenerator [hybrid]: ${err.message}`);
            this._fallbackStats.llmThrewError++;
            this._fallbackStats.byMode.hybrid++;
            this._fallbackStats.total++;

            try { this.llm.noteComposerFallback(`hybrid_llm_exception:${err.message}`); } catch (_) {}

            return this._generateReflective(
                this._enrichWithLocation(input), `llm_exception: ${err.message}`, sessionId
            );
        }
    }

    _recordTrainingExample({ source, input, mode, text, generationContext, llmReason }) {
        try {
            const tc = systemCore.modules.get('trainingCorpus');
            if (!tc || typeof tc.recordExample !== 'function') {
                if (!tc || (typeof tc.recordLLMResponse !== 'function' &&
                            typeof tc.recordComposerResponse !== 'function')) {
                    this._trainingStats.skipped++;
                    return;
                }
            }

            const userMessage = input?.userMessage || '';
            if (!userMessage || !text) {
                this._trainingStats.skipped++;
                return;
            }

            this._trainingStats.attempted++;

            const analysis = input?.analysis || {};
            const reg = input?._register || {};
            const deliberation = input?._deliberation || null;
            const plan = input?._plan || null;

            const metadata = {
                mode,
                register: reg.register || 'neutral',
                intent: analysis.intent || null,
                sentiment: typeof analysis.sentiment === 'number' ? analysis.sentiment : null,
                intensity: typeof analysis.intensity === 'number' ? analysis.intensity : null,
                sessionId: input?.context?.sessionId || null,
                toolHints: analysis.toolHints || [],
                isToolFriendlyIntent: analysis.isToolFriendlyIntent || false,
                requiresRealTimeData: analysis.requiresRealTimeData || false,
                deliberation: deliberation ? {
                    mode: deliberation.mode,
                    confidence: deliberation.confidence,
                    traceId: deliberation.traceId,
                } : null,
                plan: plan ? {
                    id: plan.id,
                    stepsCount: plan.stepsCount,
                    confidence: plan.confidence,
                    source: plan.source,
                } : null,
                emotionalState: input?.emotionalState ? {
                    alegria: input.emotionalState.alegria,
                    tristeza: input.emotionalState.tristeza,
                    miedo: input.emotionalState.miedo,
                    ira: input.emotionalState.ira,
                    confianza: input.emotionalState.confianza,
                    ansiedad: input.emotionalState.ansiedad,
                } : null,
                cognitiveState: input?.cognitiveState ? {
                    atencion: input.cognitiveState.atencion,
                    carga: input.cognitiveState.carga,
                    fluidez: input.cognitiveState.fluidez,
                } : null,
                personality: input?.personality?.traits ? {
                    openness: input.personality.traits.openness,
                    agreeableness: input.personality.traits.agreeableness,
                    extraversion: input.personality.traits.extraversion,
                } : null,
                hadLocationContext: !!input?.locationContext,
                hadUserSessionContext: !!input?._userSessionContext,
            };

            let id = null;
            if (source === 'llm') {
                if (typeof tc.recordLLMResponse === 'function') {
                    id = tc.recordLLMResponse({
                        input: userMessage,
                        output: text,
                        metadata,
                    });
                } else if (typeof tc.recordExample === 'function') {
                    id = tc.recordExample({
                        kind: 'llm_response',
                        input: userMessage,
                        output: text,
                        metadata,
                    });
                }
            } else {
                if (typeof tc.recordComposerResponse === 'function') {
                    id = tc.recordComposerResponse({
                        input: userMessage,
                        output: text,
                        metadata,
                    });
                } else if (typeof tc.recordExample === 'function') {
                    id = tc.recordExample({
                        kind: 'composer_response',
                        input: userMessage,
                        output: text,
                        metadata,
                    });
                }
            }

            if (id) {
                this._trainingStats.recorded++;
            } else {
                this._trainingStats.skipped++;
            }
        } catch (err) {
            this._trainingStats.errors++;
        }
    }

    // ============================================================
    // [V7.6.0] WRAP CON INGESTA AL UserReasoner
    // ============================================================
    /**
     * Construye la respuesta final y la ingesta al UserReasoner.
     *
     * La ingesta aquí garantiza que las respuestas del composer (cuando
     * el LLM falla o no está configurado) también queden registradas
     * en el hilo de la sesión. El dedupe de 5s del UserReasoner evita
     * doble ingesta si ChatRoutes también llama a
     * `internalAI.onBrainResponse()`.
     */
    _wrap({
        text,
        source,
        input,
        mode,
        confidence,
        generationContext,
        llmReason = null,
        locationUsed = false,
        toolsUsed = 0,
        sessionId = 'default',
    }) {
        const emotionData = this.emotionGrader.grade(input.emotionalState);

        let finalText = text || '';

        if (finalText.length > this.maxChars) {
            finalText = this.textCondenser.condense(finalText, this.maxChars);
        }

        finalText = finalText
            .replace(/\r\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .replace(/[ \t]+$/gm, '')
            .trim();

        const contextMeter = this.contextMeter.measure(input);

        const reasoning = this.reasoningBuilder.build({
            source,
            input,
            mode,
            generationContext,
            contextMeter,
            emotionData,
            llmReason,
            toolsUsed,
        });

        if (locationUsed) {
            this._locationStats.responsesUsingLocation++;
        }

        this._recordTrainingExample({
            source,
            input,
            mode,
            text: finalText,
            generationContext,
            llmReason,
        });

        // ============================================================
        // [V7.6.0] INGESTA DE LA RESPUESTA AL UserReasoner
        // ============================================================
        // El dedupe interno de 5s evita que se duplique si ChatRoutes
        // también llama a internalAI.onBrainResponse().
        // ============================================================
        try {
            const userReasoner = systemCore.modules.get('userReasoner');
            if (userReasoner && typeof userReasoner.ingestBrainResponse === 'function') {
                const ingested = userReasoner.ingestBrainResponse({
                    sessionId: sessionId || 'default',
                    message: finalText,
                    emotion: emotionData.emotion || 'neutral',
                    source: source === 'llm' ? 'llm' : 'composer',
                });
                if (ingested) {
                    this._userSessionStats.brainIngested++;
                } else {
                    this._userSessionStats.brainIngestDeduped++;
                }
            }
        } catch (err) {
            this._userSessionStats.brainIngestFailed++;
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn(
                    `⚠️ ResponseGenerator: ingestBrainResponse falló: ${err.message}`
                );
            }
        }

        return {
            text: finalText,
            source,
            mode,
            emotion: emotionData.emotion,
            emotionLevel: emotionData.level,
            emotionIntensity: emotionData.intensity,
            emotionActiveCount: emotionData.activeCount,
            emoji: this.emotionGrader.emoji(emotionData),
            reasoning,
            confidence,
            usedContext: contextMeter,
            llm_failed_reason: llmReason,
            register: input._register?.register || 'neutral',
            locationUsed,
            toolsUsed,
            hadUserSessionContext: !!input._userSessionContext,
            sessionId,
        };
    }

    getStats() {
        return {
            modeProfile: this.modeSelector.getProfile(),
            maxChars: this.maxChars,
            fallbackStats: { ...this._fallbackStats },
            trainingStats: { ...this._trainingStats },
            toolCallingStats: { ...this._toolCallingStats },
            locationStats: { ...this._locationStats },
            userSessionStats: { ...this._userSessionStats },
            llmConfigured: this.llm.isConfigured(),
            llmProvider: this.llm.provider,
            llmModel: this.llm.model,
            llmIsCloud: this.llm.isCloud,
            llmCircuit: this.llm.getCircuitState?.(),
        };
    }

    reset() {
        this.modeSelector.reset();
        this._fallbackStats = {
            total: 0,
            llmNotConfigured: 0,
            llmReturnedNull: 0,
            llmThrewError: 0,
            byMode: { deep: 0, spontaneous: 0, reflective: 0, hybrid: 0 },
            byRegister: {},
        };
        this._trainingStats = {
            attempted: 0,
            recorded: 0,
            skipped: 0,
            errors: 0,
        };
        this._toolCallingStats = {
            attempts: 0,
            used: 0,
            skippedNotEnabled: 0,
            skippedNoModule: 0,
            skippedNoTools: 0,
            skippedIntent: 0,
            skippedEmptyResponse: 0,
            skippedRegister: 0,
            errors: 0,
            forcedByLocation: 0,
            forcedByHints: 0,
            forcedByIntent: 0,
            forcedByRealTime: 0,
            forcedByQueryLike: 0,
        };
        this._locationStats = {
            inputsWithLocation: 0,
            responsesUsingLocation: 0,
            responsesComposerWithLocation: 0,
            locationQueriesWithTools: 0,
        };
        this._userSessionStats = {
            enriched: 0,
            enrichSkipped: 0,
            enrichFailed: 0,
            withPropositions: 0,
            withTopics: 0,
            brainIngested: 0,
            brainIngestFailed: 0,
            brainIngestDeduped: 0,
            sessionIdSources: {
                context: 0,
                input: 0,
                default: 0,
            },
        };
    }
}

export const responseGenerator = new ResponseGenerator();
// ─── FIN ResponseGenerator.js ───────────────────────────────
