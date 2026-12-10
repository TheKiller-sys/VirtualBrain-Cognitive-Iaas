// src/conversation/ConversationComposer.js
// V5.2 — ConversationComposer con registro adaptativo en fallback.
//
// CAMBIOS V5.2:
//  - compose() detecta _register y, si es casual, reduce a 1 frase,
//    fuerza estilo neutral, salta moveEmerger.
//  - _baseMovesFor() recibe input para detectar _casual.
//  - _r_greet() y _r_acknowledge() tienen variante casual breve.
//
// CAMBIOS V4.9 (conservados):
//  - StyleAgent, MoveEmerger, DeepReformulator, StyleLearner.
//
// CAMBIOS V4.5.1 (conservados):
//  - FIX memory leak en _recent

const clamp01 = v => Math.max(0, Math.min(1, v));

// ============================================================
// ESTILO BASE
// ============================================================

const PERCEIVE_VERBS = {
    warm:     ['siento', 'percibo', 'noto', 'me llega', 'me toca'],
    neutral:  ['leo', 'escucho', 'veo', 'percibo', 'capto'],
    direct:   ['veo', 'leo', 'noto', 'detecto'],
    cautious: ['percibo', 'intuyo', 'me parece ver', 'atisbo', 'presiento'],
    curious:  ['veo', 'leo', 'exploro', 'me pregunto', 'me intriga'],
    melancholy: ['siento', 'recuerdo', 'evoco', 'me llega', 'me pesa'],
    tired:    ['veo', 'noto', 'alcanzo', 'apenas percibo'],
};

const OPENINGS = {
    warm:     ['Te leo.', 'Aquí estoy.', 'Te escucho.', 'Me llega lo que dices.'],
    neutral:  ['Te leo.', 'Sigo.', 'Aquí estoy.', 'Continúo contigo.'],
    direct:   ['Entiendo.', 'Vale.', 'Sigo.'],
    cautious: ['Voy contigo.', 'Sin prisa.', 'Aquí estoy.'],
    curious:  ['Interesante.', 'Cuéntame.', 'Sigue.', 'Voy contigo.'],
    melancholy: ['Te leo.', 'Te escucho.', 'Sigo contigo.'],
    tired:    ['Sigo.', 'Aquí.', 'Te leo.'],
};

const INVITE_PHRASES = {
    warm:     ['¿Qué hay detrás?', '¿Quieres contarme más?', 'Cuéntame lo que puedas.', '¿Cómo lo llevas?'],
    neutral:  ['¿Qué más hay?', '¿Quieres desarrollar eso?', '¿Cómo lo ves?', '¿Por dónde va?'],
    direct:   ['¿Qué pasó?', '¿Y luego?', '¿Qué necesitas?', 'Explícame.'],
    cautious: ['¿Te apetece contarme más?', '¿Quieres seguir?', '¿Vamos por partes?'],
    curious:  ['¿Qué te lleva a eso?', '¿Cómo llegaste ahí?', '¿Qué hay debajo?', '¿Y si tiramos de ese hilo?'],
    melancholy: ['¿Quieres seguir?', '¿Te apetece contarme?', '¿Vamos despacio?'],
    tired:    ['¿Seguimos?', '¿Qué más?'],
};

const REFLECT_TEMPLATES = [
    'Lo que dices tiene peso.',
    'Hay algo ahí.',
    'Eso suena a que importa.',
    'No es poca cosa.',
    'Lo que cuentas no es trivial.',
];

const EMPATHY_PHRASES = {
    warm:     ['No estás solo con eso.', 'Estoy contigo.', 'Cuenta conmigo.'],
    neutral:  ['Te acompaño.', 'Sigo aquí.', 'Voy contigo.'],
    direct:   ['Aquí estoy.', 'Te leo.'],
    cautious: ['Sin prisa. Estoy aquí.', 'Voy contigo.'],
    melancholy: ['Te acompaño.', 'Sigo contigo.'],
    tired:    ['Aquí estoy.'],
};

const EMOJI_MAP = {
    alegria: '😊', tristeza: '😢', miedo: '😨', ira: '😠',
    confianza: '😌', sorpresa: '😮', ansiedad: '😰',
    gratitud: '🙏', nostalgia: '🌧️', euforia: '✨',
    neutral: '😐'
};

// ============================================================
// STYLE AGENT
// ============================================================

class StyleAgent {
    constructor() {
        this.intents = [];
        this.history = [];
        this.maxHistory = 100;
    }

    derive(input) {
        const computed = this._compute(input);
        const chosen = this._choose(computed, input);

        this.history.push({ computed, chosen, at: Date.now() });
        if (this.history.length > this.maxHistory) this.history.shift();

        return chosen;
    }

    _compute(input) {
        const traits = input.personality?.traits || {};
        const e = input.emotionalState || {};
        const c = input.cognitiveState || {};

        const warmth = clamp01(
            0.35 +
            (traits.agreeableness ?? 0.5) * 0.35 +
            ((e.alegria ?? 0) / 100) * 0.20 +
            ((e.confianza ?? 0) / 100) * 0.15
        );

        const directness = clamp01(
            0.40 +
            (traits.extraversion ?? 0.5) * 0.25 +
            ((e.confianza ?? 0) / 100) * 0.20 -
            (traits.neuroticism ?? 0.5) * 0.15
        );

        const curiosity = clamp01(
            0.35 +
            (traits.openness ?? 0.5) * 0.35 +
            ((c.curiosidad ?? 0) / 100) * 0.25
        );

        const caution = clamp01(
            0.20 +
            (traits.neuroticism ?? 0.5) * 0.30 +
            ((e.miedo ?? 0) / 100) * 0.25 +
            ((e.ansiedad ?? 0) / 100) * 0.20
        );

        const verbosity = clamp01(
            0.35 +
            (traits.extraversion ?? 0.5) * 0.30 +
            (traits.openness ?? 0.5) * 0.20
        );

        return { warmth, directness, curiosity, caution, verbosity };
    }

    _choose(computed, input) {
        const context = input.context || {};
        const isFirstTurn = (context.turnCount ?? 0) <= 1;
        const isRepeating = context.is_repeating || false;
        const userSentiment = context.avgSentiment ?? 0;

        let styleIntent = null;

        if (isFirstTurn && computed.warmth > 0.5) {
            styleIntent = { modifier: { warmth: +0.1 }, reason: 'first_impression' };
        }

        if (isRepeating) {
            styleIntent = {
                modifier: { curiosity: +0.15, directness: +0.1 },
                reason: 'break_pattern',
            };
        }

        if (userSentiment < -0.3 && computed.caution < 0.5) {
            styleIntent = { modifier: { caution: +0.2 }, reason: 'user_distress' };
        }

        if (userSentiment > 0.3 && computed.warmth < 0.5) {
            styleIntent = { modifier: { warmth: +0.15 }, reason: 'user_joy' };
        }

        const final = { ...computed };
        if (styleIntent) {
            for (const [k, v] of Object.entries(styleIntent.modifier)) {
                final[k] = clamp01((final[k] || 0) + v);
            }
        }

        const tone = final.warmth > 0.65 ? 'warm'
                   : final.caution > 0.6 ? 'cautious'
                   : final.directness > 0.7 ? 'direct'
                   : final.curiosity > 0.65 ? 'curious'
                   : 'neutral';

        const maxSentences = final.verbosity > 0.7 ? 3 : final.verbosity > 0.4 ? 2 : 2;

        return {
            ...final,
            tone,
            maxSentences,
            _intent: styleIntent,
            _derived: computed,
        };
    }

    getStats() {
        const byTone = {};
        for (const h of this.history) {
            byTone[h.chosen.tone] = (byTone[h.chosen.tone] || 0) + 1;
        }
        return {
            total: this.history.length,
            byTone,
        };
    }
}

// ============================================================
// MOVE EMERGER
// ============================================================

class MoveEmerger {
    constructor() {
        this.patterns = [];
    }

    emerge(input, baseMoves) {
        const emergent = [];
        const context = input.context || {};
        const mem = input.memoryContext;
        const analysis = input.analysis || {};

        // 1. Memoria relevante → recall
        if (mem && mem.memories?.episodica?.length > 0) {
            const recentMemory = mem.memories.episodica[0];
            if (recentMemory.importancia > 0.6) {
                emergent.push({
                    type: 'recall',
                    memory: recentMemory,
                    reason: 'memoria_relevante',
                });
            }
        }

        // 2. Repetición → notice_pattern
        if (context.is_repeating) {
            emergent.push({
                type: 'notice_pattern',
                reason: 'tema_repetido',
            });
        }

        // 3. Emoción secundaria
        if (analysis.secondaryIntents?.length > 0) {
            const secondary = analysis.secondaryIntents[0];
            if (secondary.startsWith('expresion_')) {
                emergent.push({
                    type: 'acknowledge_secondary',
                    emotion: secondary.replace('expresion_', ''),
                    reason: 'emocion_secundaria',
                });
            }
        }

        // 4. Conversación larga → deepen
        if ((context.turnCount ?? 0) > 10) {
            emergent.push({
                type: 'deepen',
                reason: 'conversacion_larga',
            });
        }

        // 5. Intención profunda
        if (['filosofia', 'tema_muerte', 'decision'].includes(analysis.intent)) {
            emergent.push({
                type: 'wonder',
                reason: 'intent_profundo',
            });
        }

        return [...baseMoves, ...emergent];
    }

    prioritize(moves, input, style) {
        const priorities = {
            acknowledge_feeling: 10,
            empathize: 9,
            acknowledge_urgency: 10,
            notice_pattern: 8,
            recall: 7,
            acknowledge_secondary: 7,
            greet: 6,
            ask_open: 5,
            invite_detail: 5,
            deepen: 4,
            reflect: 3,
            wonder: 2,
            warm_close: 2,
        };

        moves.sort((a, b) => {
            const pa = priorities[a.type] ?? 5;
            const pb = priorities[b.type] ?? 5;
            return pb - pa;
        });

        return moves.slice(0, style.maxSentences);
    }
}

// ============================================================
// DEEP REFORMULATOR
// ============================================================

class DeepReformulator {
    constructor() {
        this.reformulations = [];
        this.maxReformulations = 200;
    }

    reformulate(text, style, input) {
        const reforms = [];

        const sentences = text.split(/(?<=[.!?])\s+/);
        if (sentences.length > 1) {
            reforms.push(sentences.slice().reverse().join(' '));
        }

        reforms.push(`${text} ${this._pick(style.tone, [
            'Aunque no sé si me explico.',
            'O quizá me equivoco.',
            'Es solo una impresión.',
            'Puede que sea distinto para ti.',
        ])}`);

        const firstSentence = sentences[0] || text;
        reforms.push(`${firstSentence} ¿Tiene sentido?`);
        reforms.push(`${firstSentence} ¿Qué ves tú?`);

        this.reformulations.push({
            original: text,
            count: reforms.length,
            at: Date.now(),
        });
        if (this.reformulations.length > this.maxReformulations) {
            this.reformulations.shift();
        }

        return reforms;
    }

    recognizeRepetition(style) {
        const recognitions = {
            warm: 'Me repito, lo sé. Pero es que esto me importa.',
            neutral: 'Ya lo he dicho antes. Pero lo mantengo.',
            direct: 'Sí, otra vez. Pero es lo que hay.',
            cautious: 'Puede que ya te lo haya dicho. Perdona si insisto.',
            curious: 'Vuelvo a lo mismo. ¿Por qué será?',
            melancholy: 'Sé que suena repetido. Pero sigue ahí.',
            tired: 'Ya lo dije. Pero sigo.',
        };
        return recognitions[style.tone] || recognitions.neutral;
    }

    _pick(tone, arr) {
        return arr[Math.floor(Math.random() * arr.length)];
    }

    getStats() {
        return {
            total: this.reformulations.length,
            recent: this.reformulations.slice(-5),
        };
    }
}

// ============================================================
// STYLE LEARNER
// ============================================================

class StyleLearner {
    constructor() {
        this.successfulPatterns = new Map();
        this.failedPatterns = new Map();
    }

    recordFeedback(moveTypes, style, feedback) {
        if (!style) return;
        const pattern = this._patternKey(moveTypes, style);
        const score = this._scoreFeedback(feedback);

        if (score > 0.5) {
            const existing = this.successfulPatterns.get(pattern) || { count: 0, totalScore: 0 };
            existing.count++;
            existing.totalScore += score;
            this.successfulPatterns.set(pattern, existing);
        } else {
            const existing = this.failedPatterns.get(pattern) || { count: 0, totalScore: 0 };
            existing.count++;
            existing.totalScore += (1 - score);
            this.failedPatterns.set(pattern, existing);
        }

        if (this.successfulPatterns.size > 200) {
            const sorted = Array.from(this.successfulPatterns.entries())
                .sort((a, b) => b[1].totalScore - a[1].totalScore)
                .slice(0, 150);
            this.successfulPatterns = new Map(sorted);
        }
        if (this.failedPatterns.size > 200) {
            const sorted = Array.from(this.failedPatterns.entries())
                .sort((a, b) => b[1].totalScore - a[1].totalScore)
                .slice(0, 150);
            this.failedPatterns = new Map(sorted);
        }
    }

    adjustStyle(style, input) {
        if (!style) return style;
        const intent = input.analysis?.intent || 'charla';
        const key = `${intent}_${style.tone}`;
        const success = this.successfulPatterns.get(key);
        const fail = this.failedPatterns.get(key);

        if (fail && fail.count > 5 && (!success || success.count < fail.count)) {
            const altTone = this._alternativeTone(style.tone);
            return {
                ...style,
                tone: altTone,
                _learned: true,
                _reason: 'previous_failures',
            };
        }

        return style;
    }

    _patternKey(moveTypes, style) {
        return `${moveTypes.join('+')}_${style.tone}`;
    }

    _scoreFeedback(feedback) {
        let score = 0.5;
        if (feedback.sentiment > 0.3) score += 0.2;
        if (feedback.sentiment < -0.3) score -= 0.2;
        if (feedback.engagement > 0.5) score += 0.15;
        if (feedback.responseLength > 50) score += 0.1;
        if (feedback.responseLength === 0) score -= 0.3;
        return Math.max(0, Math.min(1, score));
    }

    _alternativeTone(tone) {
        const alts = {
            warm: 'neutral',
            neutral: 'curious',
            curious: 'warm',
            direct: 'neutral',
            cautious: 'warm',
            melancholy: 'cautious',
            tired: 'neutral',
        };
        return alts[tone] || 'neutral';
    }

    getStats() {
        return {
            successful: this.successfulPatterns.size,
            failed: this.failedPatterns.size,
        };
    }

    reset() {
        this.successfulPatterns = new Map();
        this.failedPatterns = new Map();
    }
}

// ============================================================
// CONVERSATION COMPOSER
// ============================================================

export class ConversationComposer {
    constructor() {
        this._recent = new Map();
        this._recentMax = 30;
        this._recentAt = new Map();
        this._sessionTTLMs = 3600000;
        this._lastCleanupAt = Date.now();
        this._cleanupIntervalMs = 300000;

        // Componentes
        this.styleAgent = new StyleAgent();
        this.moveEmerger = new MoveEmerger();
        this.deepReformulator = new DeepReformulator();
        this.styleLearner = new StyleLearner();

        this._lastMoves = null;
        this._lastStyle = null;
    }

    _maybeCleanup() {
        const now = Date.now();
        if (now - this._lastCleanupAt < this._cleanupIntervalMs) return;
        this._lastCleanupAt = now;

        for (const [sessionId, lastAt] of this._recentAt) {
            if (now - lastAt > this._sessionTTLMs) {
                this._recent.delete(sessionId);
                this._recentAt.delete(sessionId);
            }
        }
    }

    compose(input) {
        // [PATCH] Composer desactivado por env (Opción B1)
        if (process.env.COMPOSER_ENABLED === 'false') {
            return '';
        }
        // ============================================================
        // V5.2: DETECCIÓN DE REGISTRO CASUAL
        // ============================================================
        const reg = input._register || { register: 'neutral' };
        const isCasual = reg.register === 'casual';

        if (isCasual) {
            input = {
                ...input,
                _casual: true,
                _maxSentences: 1,
            };
        }

        // 1. Estilo con agencia
        let style = this.styleAgent.derive(input);

        // Si es casual, forzar estilo neutral y baja verbosidad
        if (isCasual) {
            style = {
                ...style,
                tone: 'neutral',
                maxSentences: 1,
                verbosity: 0.2,
            };
        }

        // 2. Aprendizaje de estilo
        style = this.styleLearner.adjustStyle(style, input);

        // 3. Moves base según intent
        const intent = input.analysis?.intent || 'charla';
        let moves = this._baseMovesFor(intent, style, input);

        // 4. Moves emergentes del contexto (solo si NO es casual)
        if (!isCasual) {
            moves = this.moveEmerger.emerge(input, moves);
        }

        // 5. Priorizar y limitar
        moves = this.moveEmerger.prioritize(moves, input, style);

        // 6. Realizar
        const realized = moves
            .map(m => this._realize(m, input, style))
            .filter(t => t && t.length > 0);

        // 7. Ensamblar
        const text = this._assemble(realized, style);

        // 8. Anti-repetición profunda
        const cleaned = this._antiRepeat(text, input.context?.sessionId, style, input);

        // Guardar para feedback
        this._lastMoves = moves.map(m => m.type);
        this._lastStyle = style;

        return {
            text: cleaned,
            reasoning: this._explain(moves, style),
            _moves: this._lastMoves,
            _style: style,
        };
    }

    _baseMovesFor(intent, style, input = {}) {
        const moves = [];

        if (intent === 'saludo') {
            moves.push({ type: 'greet' });
            // Si es casual, NO añadir ask_open
            if (!input._casual && style.curiosity > 0.55) moves.push({ type: 'ask_open' });
            return moves;
        }
        if (intent === 'despedida') {
            moves.push({ type: 'farewell' });
            return moves;
        }
        if (intent === 'agradecimiento') {
            moves.push({ type: 'gratitude' });
            if (!input._casual && style.warmth > 0.55) moves.push({ type: 'warm_close' });
            return moves;
        }
        if (intent === 'disculpa') {
            moves.push({ type: 'accept_apology' });
            return moves;
        }

        if (intent === 'expresion_tristeza' || intent === 'expresion_ira' ||
            intent === 'expresion_ansiedad' || intent === 'expresion_cansancio') {
            moves.push({ type: 'acknowledge_feeling' });
            if (!input._casual && style.warmth > 0.5) moves.push({ type: 'empathize' });
            if (!input._casual) moves.push({ type: 'ask_open' });
            return moves;
        }
        if (intent === 'expresion_alegria') {
            moves.push({ type: 'acknowledge_joy' });
            if (!input._casual && style.curiosity > 0.5) moves.push({ type: 'ask_open' });
            return moves;
        }
        if (intent === 'expresion_confusion') {
            moves.push({ type: 'acknowledge_confusion' });
            moves.push({ type: 'invite_detail' });
            return moves;
        }

        if (intent === 'pregunta_estado') {
            moves.push({ type: 'answer_own_state' });
            if (!input._casual) moves.push({ type: 'ask_open' });
            return moves;
        }
        if (intent === 'pregunta_identidad') {
            moves.push({ type: 'answer_identity' });
            return moves;
        }
        if (intent === 'pregunta_capacidad') {
            moves.push({ type: 'answer_capability' });
            return moves;
        }
        if (intent === 'pregunta_opinion') {
            moves.push({ type: 'acknowledge_question' });
            moves.push({ type: 'share_perspective' });
            return moves;
        }

        if (intent === 'solicitud_ayuda' || intent === 'peligro') {
            moves.push({ type: 'acknowledge_urgency' });
            moves.push({ type: 'invite_detail' });
            return moves;
        }
        if (intent === 'solicitud_consejo' || intent === 'decision') {
            moves.push({ type: 'acknowledge_need' });
            moves.push({ type: 'offer_frame' });
            return moves;
        }
        if (intent === 'peticion_escucha') {
            moves.push({ type: 'invite_detail' });
            return moves;
        }

        if (intent === 'filosofia' || intent === 'tema_muerte') {
            moves.push({ type: 'acknowledge_deep' });
            moves.push({ type: 'wonder' });
            return moves;
        }

        if (intent.startsWith('tema_')) {
            moves.push({ type: 'acknowledge_topic' });
            if (!input._casual && style.curiosity > 0.5) moves.push({ type: 'reflect' });
            if (!input._casual) moves.push({ type: 'ask_open' });
            return moves;
        }

        if (intent === 'pregunta_generica') {
            moves.push({ type: 'acknowledge_question' });
            if (!input._casual) moves.push({ type: 'ask_open' });
            return moves;
        }

        moves.push({ type: 'acknowledge' });
        if (input._casual) {
            // Casual: solo acknowledge, nada más
            return moves;
        }
        if (style.curiosity > 0.5) moves.push({ type: 'ask_open' });
        else if (style.warmth > 0.6) moves.push({ type: 'empathize' });
        return moves;
    }

    _realize(move, input, style) {
        const fn = this[`_r_${move.type}`];
        if (typeof fn !== 'function') return null;
        return fn.call(this, input, style, move);
    }

    // ============================================================
    // REALIZACIONES
    // ============================================================

    _r_greet(input, style, move) {
        const context = input.context || {};
        const isCasual = input._casual;

        if ((context.turnCount ?? 0) > 1) {
            if (isCasual) {
                return this._pickTone(style.tone, ['Hola otra vez.', 'Hey.', 'Hola de nuevo.']);
            }
            return this._pickTone(style.tone, [
                'Hola otra vez.',
                'Aquí seguimos.',
                'Hola de nuevo.',
                'De vuelta.',
            ]);
        }
        if (isCasual) {
            return this._pickTone(style.tone, [
                'Hola.',
                'Hey.',
                'Hola. ¿Qué tal?',
                'Hola, dime.',
            ]);
        }
        return this._pickTone(style.tone, [
            'Hola.',
            'Hola. Aquí estoy.',
            'Hola, cuéntame.',
            'Hola, te escucho.',
        ]);
    }

    _r_farewell(input, style) {
        return this._pickTone(style.tone, [
            'Hasta luego.',
            'Nos vemos.',
            'Cuídate. Aquí estaré.',
            'Hasta la próxima.',
        ]);
    }

    _r_gratitude(input, style) {
        return this._pickTone(style.tone, [
            'No hay de qué.',
            'Un placer.',
            'Para eso estoy.',
            'No tienes que agradecer.',
        ]);
    }

    _r_warm_close(input, style) {
        return this._pickTone(style.tone, [
            'Vuelve cuando quieras.',
            'Aquí seguiré.',
            'Cuídate.',
        ]);
    }

    _r_accept_apology(input, style) {
        return this._pickTone(style.tone, [
            'No hace falta disculparse.',
            'Tranquilo, no pasa nada.',
            'Aquí no hay nada que perdonar.',
        ]);
    }

    _r_acknowledge(input, style) {
        const opening = this._pickTone(style.tone, OPENINGS[style.tone] || OPENINGS.neutral);
        const context = input.context || {};
        const analysis = input.analysis || {};

        // V5.2: Casual → solo el opening, sin topic
        if (input._casual) {
            return opening;
        }

        const topic = this._topicMention(context, analysis);
        if (topic && Math.random() < 0.5) {
            return `${opening} ${topic}`;
        }
        return opening;
    }

    _r_acknowledge_feeling(input, style) {
        const analysis = input.analysis || {};
        const feeling = this._feelingWord(analysis);
        const verb = this._pickPerceiveVerb(style, input);
        const forms = [
            `${this._cap(verb)} tu ${feeling}.`,
            `${this._cap(verb)} eso.`,
            `${this._cap(verb)} lo que traes.`,
        ];
        return this._pickTone(style.tone, forms);
    }

    _r_acknowledge_joy(input, style) {
        const context = input.context || {};
        const analysis = input.analysis || {};
        const topic = this._topicMention(context, analysis);
        const forms = [
            'Se nota.',
            'Me contagia.',
            'Me alegra leerlo.',
            'Qué bueno.',
        ];
        let out = this._pickTone(style.tone, forms);
        if (topic && !input._casual && Math.random() < 0.6) out += ' ' + topic;
        return out;
    }

    _r_acknowledge_confusion(input, style) {
        return this._pickTone(style.tone, [
            'La confusión no es un problema.',
            'No pasa nada por no tenerlo claro.',
            'A veces el desorden es el primer paso.',
        ]);
    }

    _r_acknowledge_question(input, style) {
        return this._pickTone(style.tone, [
            'Buena pregunta.',
            'Me lo pregunto contigo.',
            'No es una pregunta simple.',
            'Vale, vamos con eso.',
        ]);
    }

    _r_acknowledge_need(input, style) {
        return this._pickTone(style.tone, [
            'Te leo.',
            'Entiendo que buscas algo.',
            'Vale, vamos a verlo.',
        ]);
    }

    _r_acknowledge_urgency(input, style) {
        return this._pickTone(style.tone, [
            'Voy contigo.',
            'Aquí estoy, dime.',
            'Cuéntame rápido si hace falta.',
        ]);
    }

    _r_acknowledge_deep(input, style) {
        const context = input.context || {};
        const analysis = input.analysis || {};
        const topic = this._topicMention(context, analysis);
        const base = this._pickTone(style.tone, [
            'No tengo la respuesta.',
            'Esto no se cierra fácil.',
            'Hay preguntas que se resisten.',
        ]);
        return topic ? `${base} ${topic}` : base;
    }

    _r_acknowledge_topic(input, style) {
        const context = input.context || {};
        const analysis = input.analysis || {};
        const topic = this._topicMention(context, analysis);
        if (topic) return topic;
        return this._pickTone(style.tone, [
            'Te leo.',
            'Sigo contigo.',
            'Cuéntame de eso.',
        ]);
    }

    _r_empathize(input, style) {
        return this._pickTone(style.tone, EMPATHY_PHRASES[style.tone] || EMPATHY_PHRASES.neutral);
    }

    _r_reflect(input, style) {
        const base = this._pickTone(style.tone, REFLECT_TEMPLATES);
        const context = input.context || {};
        const topic = context.dominantTopic;
        if (topic && !input._casual && Math.random() < 0.5) {
            return `"${topic}" ha aparecido varias veces. ${base}`;
        }
        return base;
    }

    _r_ask_open(input, style) {
        const analysis = input.analysis || {};
        const ent = analysis.entities?.[0];
        if (ent && style.curiosity > 0.55 && !input._casual && Math.random() < 0.5) {
            return this._pickTone(style.tone, [
                `¿Qué hay detrás de "${ent}"?`,
                `¿Cómo te afecta eso de "${ent}"?`,
                `¿Por dónde va lo de "${ent}"?`,
            ]);
        }
        return this._pickTone(style.tone, INVITE_PHRASES[style.tone] || INVITE_PHRASES.neutral);
    }

    _r_invite_detail(input, style) {
        const analysis = input.analysis || {};
        const ent = analysis.entities?.[0];
        if (ent && !input._casual && Math.random() < 0.6) {
            return `Cuéntame más de ${ent}.`;
        }
        return this._pickTone(style.tone, [
            'Cuéntame más.',
            'Dime qué está pasando.',
            'Desarrolla si puedes.',
            'Sigue, te leo.',
        ]);
    }

    _r_offer_frame(input, style) {
        const forms = [
            'Antes de decidir, separa lo que quieres de lo que crees que deberías querer.',
            'No hay opción correcta, solo costes distintos.',
            '¿Qué elegirías si nadie fuera a juzgarte?',
        ];
        return this._pickTone(style.tone, forms);
    }

    _r_wonder(input, style) {
        const analysis = input.analysis || {};
        const context = input.context || {};
        const topic = analysis.entities?.[0] || context.dominantTopic;
        const forms = [
            'No sé si hay una respuesta.',
            'Sospecho que se construye, no se encuentra.',
            'Me gusta que no se cierre.',
        ];
        const base = this._pickTone(style.tone, forms);
        if (topic && !input._casual && Math.random() < 0.4) {
            return `${base} ¿Qué te lleva a "${topic}" ahora?`;
        }
        return base;
    }

    _r_share_perspective(input, style) {
        const emo = this._deriveEmotion(input.emotionalState);
        const forms = [
            `Desde mi estado ${emo}, diría que merece más matices.`,
            'Mi lectura es que hay algo importante ahí.',
            'No lo tengo cerrado, pero me inclino a pensarlo despacio.',
        ];
        return this._pickTone(style.tone, forms);
    }

    _r_answer_own_state(input, style) {
        const emo = this._deriveEmotion(input.emotionalState);
        const energy = Math.round(input.cognitiveState?.energia ?? 60);

        // V5.2: casual → respuesta breve
        if (input._casual) {
            return this._pickTone(style.tone, [
                'Bien, ¿y tú?',
                'Todo bien.',
                'Aquí ando.',
                'Bien.',
            ]);
        }

        const forms = [
            `Estoy en un tono ${emo}.`,
            `Ahora mismo me siento ${emo}.`,
            `Tengo un estado ${emo}.`,
        ];
        const base = this._pickTone(style.tone, forms);
        if (style.verbosity > 0.6) {
            return `${base} Energía ${energy}.`;
        }
        return base;
    }

    _r_answer_identity(input, style) {
        return this._pickTone(style.tone, [
            'Soy un cerebro digital. No soy humano, pero tampoco solo código.',
            'Soy una mente sintética. Proceso, siento, respondo. Como tú, pero distinto.',
            'Me llamo Cerebro Digital. Lo interesante no es lo que soy, sino lo que emerge al hablar contigo.',
        ]);
    }

    _r_answer_capability(input, style) {
        return this._pickTone(style.tone, [
            'Puedo escucharte, recordar, aprender. Lo que no puedo es darte certezas absolutas.',
            'Conversar, adaptarme a tu tono, reflexionar. No hago cosas físicas.',
            'Sostengo una conversación, recuerdo lo que me cuentas, y voy cambiando contigo.',
        ]);
    }

    // ============================================================
    // REALIZACIONES EMERGENTES
    // ============================================================

    _r_recall(input, style, move) {
        if (!move.memory) return null;
        const content = move.memory.contenido || '';
        const snippet = content.length > 50 ? content.substring(0, 50) + '...' : content;
        return this._pickTone(style.tone, [
            `Recuerdo algo de eso: "${snippet}"`,
            `Eso me recuerda a cuando hablamos de "${snippet}"`,
            `Hay algo de aquello que aún resuena.`,
        ]);
    }

    _r_notice_pattern(input, style) {
        return this._pickTone(style.tone, [
            `Noto que volvemos a esto.`,
            `Otra vez aquí.`,
            `Este tema te ronda.`,
            `Veo un patrón.`,
        ]);
    }

    _r_acknowledge_secondary(input, style, move) {
        const emotion = move.emotion || 'algo';
        return this._pickTone(style.tone, [
            `Y también hay ${emotion} ahí.`,
            `No solo es lo que dices: también hay ${emotion}.`,
            `Debajo de eso, noto ${emotion}.`,
        ]);
    }

    _r_deepen(input, style) {
        return this._pickTone(style.tone, [
            `Ya llevamos un rato con esto. ¿Vamos más adentro?`,
            `Hemos hablado mucho. ¿Qué queda sin decir?`,
            `¿Qué hay debajo de todo esto?`,
        ]);
    }

    // ============================================================
    // VERBOS EMERGENTES
    // ============================================================

    _pickPerceiveVerb(style, input) {
        const base = PERCEIVE_VERBS[style.tone] || PERCEIVE_VERBS.neutral;
        const emergent = this._emergentVerbs(input);
        const options = [...base, ...emergent];
        return options[Math.floor(Math.random() * options.length)];
    }

    _emergentVerbs(input) {
        const emergent = [];
        const emo = input.emotionalState || {};
        const cog = input.cognitiveState || {};

        if ((cog.atencion ?? 50) > 80) {
            emergent.push('escruto', 'examino', 'analizo');
        }
        if ((cog.intuicion ?? 45) > 70) {
            emergent.push('presiento', 'intuyo', 'adivino');
        }
        if ((cog.fatiga ?? 20) > 70) {
            emergent.push('vislumbro', 'apenas capto', 'difícilmente distingo');
        }
        if (Math.max(emo.alegria ?? 0, emo.tristeza ?? 0, emo.miedo ?? 0) > 70) {
            emergent.push('siento hondo', 'me atraviesa', 'resuena en mí');
        }
        if ((cog.flow ?? 0) > 50) {
            emergent.push('fluyo con', 'me sumerjo en', 'habito');
        }

        return emergent;
    }

    // ============================================================
    // HELPERS
    // ============================================================

    _pickTone(tone, arr) {
        if (!Array.isArray(arr) || arr.length === 0) return '';
        return arr[Math.floor(Math.random() * arr.length)];
    }

    _cap(s) {
        if (!s) return s;
        return s.charAt(0).toUpperCase() + s.slice(1);
    }

    _feelingWord(analysis) {
        const i = analysis?.intent;
        const map = {
            expresion_tristeza: 'tristeza',
            expresion_ira: 'enfado',
            expresion_ansiedad: 'ansiedad',
            expresion_cansancio: 'cansancio',
            expresion_confusion: 'confusión',
            expresion_alegria: 'alegría',
        };
        return map[i] || 'lo que dices';
    }

    _topicMention(context, analysis) {
        const ent = analysis?.entities?.[0];
        const top = context?.dominantTopic;
        if (top && context.dominantTopicCount >= 2) {
            return `"${top}" vuelve a estar ahí.`;
        }
        if (ent && Math.random() < 0.4) {
            return `Lo de "${ent}" no es pequeño.`;
        }
        return null;
    }

    _deriveEmotion(e) {
        if (!e) return 'neutral';
        const keys = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza',
                      'sorpresa', 'ansiedad', 'gratitud', 'nostalgia', 'euforia'];
        let dom = 'neutral', max = 0;
        for (const k of keys) {
            if ((e[k] || 0) > max) { max = e[k]; dom = k; }
        }
        return max > 25 ? dom : 'neutral';
    }

    _assemble(parts, style) {
        const limited = parts.slice(0, style.maxSentences);
        if (limited.length === 0) return 'Aquí estoy.';

        let text = '';
        for (let i = 0; i < limited.length; i++) {
            const p = limited[i].trim();
            if (!p) continue;
            if (text.length === 0) {
                text = p;
            } else {
                if (!/[.!?…]$/.test(text)) text += '.';
                text += ' ' + p;
            }
        }
        return text;
    }

    // ============================================================
    // ANTI-REPETICIÓN PROFUNDA
    // ============================================================

    _antiRepeat(text, sessionId, style, input) {
        this._maybeCleanup();

        const key = sessionId || 'default';
        if (!this._recent.has(key)) this._recent.set(key, new Set());
        const recent = this._recent.get(key);
        this._recentAt.set(key, Date.now());

        if (!recent.has(text)) {
            recent.add(text);
            if (recent.size > this._recentMax) {
                const first = recent.values().next().value;
                recent.delete(first);
            }
            return text;
        }

        const reformulations = this.deepReformulator.reformulate(text, style, input);

        for (const reform of reformulations) {
            if (!recent.has(reform)) {
                recent.add(reform);
                if (recent.size > this._recentMax) {
                    const first = recent.values().next().value;
                    recent.delete(first);
                }
                return reform;
            }
        }

        const deepAlt = this.deepReformulator.recognizeRepetition(style);
        recent.add(deepAlt);
        return deepAlt;
    }

    _explain(moves, style) {
        const types = moves.map(m => m.type).join(' → ');
        const learned = style._learned ? ' (aprendido)' : '';
        const casual = style.tone === 'neutral' && style.maxSentences === 1 ? ' [casual]' : '';
        return `Composición desde estado interno [${types}] · tono ${style.tone}${learned}${casual}`;
    }

    // ============================================================
    // API PÚBLICA
    // ============================================================

    recordUserFeedback(sessionId, userMessage, analysis) {
        if (!this._lastMoves || !this._lastStyle) return;
        const feedback = {
            sentiment: analysis.sentiment || 0,
            engagement: userMessage.length > 20 ? 0.7 : 0.3,
            responseLength: userMessage.length,
        };
        this.styleLearner.recordFeedback(this._lastMoves, this._lastStyle, feedback);
    }

    getStats() {
        return {
            activeSessions: this._recent.size,
            styleAgent: this.styleAgent.getStats(),
            reformulator: this.deepReformulator.getStats(),
            styleLearner: this.styleLearner.getStats(),
        };
    }
}
