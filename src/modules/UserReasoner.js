// src/modules/UserReasoner.js
// V1.3 — Razonamiento sobre lo que cada agente dice, aislado por sessionId.
//
// CAMBIOS V1.3 (Fixes 4.4 — SAL no filtra + neural feed en sueño):
//   - [FIX 4.4] `_feedSAL()` ya NO salta topics con count < SAL_FEED_MIN_COUNT.
//     Antes: `if (count < 3) { salSkipped++; continue; }`. Resultado:
//     salSkipped: 1229, symbolsFedToSAL: 2. El 99.7% de los topics no
//     llegaban nunca a SAL, dejando la capa simbólica sin vocabulario
//     del usuario. Ahora los topics poco frecuentes se registran con
//     definición "ocasional" (peso bajo implícito por la descripción),
//     y los recurrentes mantienen "recurrente en sesión".
//   - [FIX 4.4] `_feedNeuralSubstrate()` ya NO hace `return` cuando el
//     sustrato está en sleep mode. Ahora aplica `sleepFactor = 0.3`
//     (corriente al 30%) para mantener el canal abierto durante el
//     sueño. Antes: `if (arch._sleepModeActive) return;` bloqueaba
//     todo feed neural nocturno, contribuyendo a que el sustrato no
//     viera cambios emocionales mientras dormía.
//
// CAMBIOS V1.2 (conservados): _feedNeuralSubstrate con 3 poblaciones,
//   _feedKnowledgeGraph y _feedSAL sin saturar, ingestBrainResponse
//   idempotente, cache narrativa TTL 2000ms, Session context con
//   isStale + ageMinutes.
// CAMBIOS V1.1 (conservados): _feedKnowledgeGraph y _feedSAL sin saturar.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const MAX_SESSIONS = Math.max(
    1,
    parseInt(process.env.USER_REASONER_MAX_SESSIONS || '50', 10) || 50
);
const MAX_MESSAGES_PER_SESSION = Math.max(
    1,
    parseInt(process.env.USER_REASONER_MAX_MESSAGES || '100', 10) || 100
);
const MAX_PROPOSITIONS_PER_SESSION = Math.max(
    1,
    parseInt(process.env.USER_REASONER_MAX_PROPOSITIONS || '60', 10) || 60
);
const MAX_ENTITIES_PER_SESSION = Math.max(
    1,
    parseInt(process.env.USER_REASONER_MAX_ENTITIES || '200', 10) || 200
);
const MAX_TOPICS_PER_SESSION = Math.max(
    1,
    parseInt(process.env.USER_REASONER_MAX_TOPICS || '100', 10) || 100
);
const MAX_SYMBOLS_PER_SESSION = Math.max(
    1,
    parseInt(process.env.USER_REASONER_MAX_SYMBOLS || '300', 10) || 300
);
const SESSION_STALE_MS = Math.max(
    60_000,
    parseInt(process.env.USER_REASONER_SESSION_STALE_MS || '7200000', 10) || 7_200_000
);
const CONTEXT_STALE_MS = 30 * 60 * 1000;
const NARRATIVE_CACHE_MS = 2_000;
const MESSAGE_TRUNCATE_CHARS = 500;
const ENTITY_TRUNCATE_CHARS = 60;
const SYMBOL_NAME_MAX_CHARS = 40;
const PROPOSITION_CONFIDENCE_REINFORCE = 0.05;
const PROPOSITION_CONFIDENCE_MAX = 1.0;
const PROPOSITION_CONFIDENCE_BASE = 0.4;

const KG_FEED_MIN_COUNT = 3;
const SAL_FEED_MIN_COUNT = 3;

const BRAIN_RESPONSE_DEDUPE_WINDOW_MS = 5000;

const SESSION_ID_REGEX = /^[a-zA-Z0-9_\-:. ]{1,128}$/;

const NEURAL_FEED_MIN_INTENSITY = 0.15;
const NEURAL_FEED_MAX_CURRENT = 0.3;
const NEURAL_FEED_BASE_CURRENT = 0.05;

// ============================================================
// [FIX 4.4] Factor de reducción durante sueño
// ============================================================
// Antes: `if (arch._sleepModeActive) return;` (skip total).
// Ahora: aplicar 30% del current para mantener el canal abierto.
const NEURAL_FEED_SLEEP_FACTOR = 0.3;

// ============================================================
// TIPOS DE PROPOSICIÓN SOBRE EL USUARIO
// ============================================================
export const USER_PROPOSITION_TYPES = Object.freeze({
    USER_FEELS:       'USER_FEELS',
    USER_WANTS:       'USER_WANTS',
    USER_ASKS:        'USER_ASKS',
    USER_TALKS_ABOUT: 'USER_TALKS_ABOUT',
    USER_IS:          'USER_IS',
    USER_RELATES_TO:  'USER_RELATES_TO',
    USER_SAID:        'USER_SAID',
    BRAIN_RESPONDED:  'BRAIN_RESPONDED',
});

const INTENT_TO_WANTS = Object.freeze({
    solicitud_ayuda: 'ayuda',
    solicitud_consejo: 'consejo',
    peticion_escucha: 'ser_escuchado',
    expresion_tristeza: 'consuelo',
    expresion_ansiedad: 'calma',
    expresion_ira: 'desahogo',
    expresion_alegria: 'compartir_alegria',
    expresion_cansancio: 'descanso',
    expresion_confusion: 'claridad',
    pregunta_opinion: 'perspectiva',
    decision: 'claridad',
    filosofia: 'reflexion_conjunta',
    saludo: 'conectar',
    despedida: 'cerrar',
    agradecimiento: 'reconocimiento',
    disculpa: 'perdon',
});

const INTENT_TO_EMOTION = Object.freeze({
    expresion_tristeza: 'tristeza',
    expresion_ansiedad: 'ansiedad',
    expresion_ira: 'ira',
    expresion_alegria: 'alegria',
    expresion_cansancio: 'cansancio',
    expresion_confusion: 'confusion',
    expresion_miedo: 'miedo',
});

// ============================================================
// HELPERS
// ============================================================
function _safeString(v, max = 200) {
    if (v === null || v === undefined) return '';
    try {
        const s = typeof v === 'string' ? v : String(v);
        return s.length > max ? s.substring(0, max) : s;
    } catch (_) {
        return '';
    }
}

function _safeNumber(v, fallback = 0) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
    return v;
}

function _safeArray(v) {
    return Array.isArray(v) ? v : [];
}

function _normalizeKey(s) {
    if (!s || typeof s !== 'string') return null;
    const clean = s.toLowerCase().trim().replace(/\s+/g, ' ').substring(0, ENTITY_TRUNCATE_CHARS);
    return clean.length >= 3 ? clean : null;
}

function _isValidSessionId(sid) {
    if (!sid || typeof sid !== 'string') return false;
    return SESSION_ID_REGEX.test(sid);
}

function _hashString(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = (h * 0x01000193) >>> 0;
    }
    return h.toString(36);
}

// ============================================================
// SESSION STATE
// ============================================================
class SessionState {
    constructor(sessionId) {
        this.sessionId = sessionId;

        this.messages = [];
        this.messageCount = 0;

        this.propositions = [];
        this._propositionMap = new Map();

        this.entities = new Map();
        this.topics = new Map();
        this.intents = new Map();

        this.sentimentHistory = [];
        this.sentimentSum = 0;

        this.symbolsUsed = new Set();

        this._recentBrainHashes = new Map();

        this.firstSeenAt = Date.now();
        this.lastMessageAt = Date.now();

        this._narrativeCache = null;
        this._narrativeCacheAt = 0;
    }

    touch() {
        this.lastMessageAt = Date.now();
        this._narrativeCache = null;
    }

    addMessage(entry) {
        this.messages.push(entry);
        if (this.messages.length > MAX_MESSAGES_PER_SESSION) {
            this.messages.shift();
        }
        this.messageCount++;
        this.lastMessageAt = entry.at || Date.now();
        this._narrativeCache = null;
    }

    addProposition(prop) {
        if (!prop || !prop.type) return { prop: null, isNew: false };

        const sig = [
            prop.type,
            prop.subject || '',
            prop.relation || '',
            prop.object || '',
        ].join('|');

        const existing = this._propositionMap.get(sig);
        if (existing) {
            existing.count = (existing.count || 1) + 1;
            existing.confidence = Math.min(
                PROPOSITION_CONFIDENCE_MAX,
                (existing.confidence || PROPOSITION_CONFIDENCE_BASE) + PROPOSITION_CONFIDENCE_REINFORCE
            );
            existing.at = Date.now();
            return { prop: existing, isNew: false };
        }

        prop._sig = sig;
        prop.count = 1;
        prop.at = Date.now();
        prop.confidence = Math.max(
            0,
            Math.min(PROPOSITION_CONFIDENCE_MAX, prop.confidence || PROPOSITION_CONFIDENCE_BASE)
        );

        this.propositions.push(prop);
        this._propositionMap.set(sig, prop);

        if (this.propositions.length > MAX_PROPOSITIONS_PER_SESSION) {
            const removed = this.propositions.shift();
            if (removed && removed._sig) {
                this._propositionMap.delete(removed._sig);
            }
        }

        return { prop, isNew: true };
    }

    updateEntity(entity, weight = 1) {
        const key = _normalizeKey(entity);
        if (!key) return;

        const currentEntity = this.entities.get(key) || 0;
        this.entities.set(key, currentEntity + weight);

        const currentTopic = this.topics.get(key) || 0;
        this.topics.set(key, currentTopic + weight);

        if (this.entities.size > MAX_ENTITIES_PER_SESSION) {
            const sorted = [...this.entities.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, Math.floor(MAX_ENTITIES_PER_SESSION * 0.8));
            this.entities = new Map(sorted);
        }
        if (this.topics.size > MAX_TOPICS_PER_SESSION) {
            const sorted = [...this.topics.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, Math.floor(MAX_TOPICS_PER_SESSION * 0.8));
            this.topics = new Map(sorted);
        }
    }

    updateSentiment(s) {
        if (typeof s !== 'number' || !Number.isFinite(s)) return;

        this.sentimentHistory.push(s);
        while (this.sentimentHistory.length > 20) {
            const removed = this.sentimentHistory.shift();
            this.sentimentSum -= removed;
        }
        this.sentimentSum += s;
    }

    updateIntent(intent) {
        if (!intent || typeof intent !== 'string') return;
        const key = intent.substring(0, 60);
        this.intents.set(key, (this.intents.get(key) || 0) + 1);

        if (this.intents.size > 50) {
            const sorted = [...this.intents.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 30);
            this.intents = new Map(sorted);
        }
    }

    getAvgSentiment() {
        if (this.sentimentHistory.length === 0) return 0;
        return this.sentimentSum / this.sentimentHistory.length;
    }

    getTopTopics(n = 5) {
        return [...this.topics.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, n)
            .map(([topic, count]) => ({ topic, count }));
    }

    getTopIntents(n = 3) {
        return [...this.intents.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, n)
            .map(([intent, count]) => ({ intent, count }));
    }

    getRecentMessages(n = 10) {
        return this.messages.slice(-n);
    }

    getRecentPropositions(n = 15) {
        return this.propositions.slice(-n);
    }

    isStale() {
        return (Date.now() - this.lastMessageAt) > SESSION_STALE_MS;
    }

    checkBrainDedupe(hash, now) {
        const last = this._recentBrainHashes.get(hash) || 0;
        if (now - last < BRAIN_RESPONSE_DEDUPE_WINDOW_MS) {
            return true;
        }
        this._recentBrainHashes.set(hash, now);
        if (this._recentBrainHashes.size > 50) {
            const sorted = [...this._recentBrainHashes.entries()]
                .sort((a, b) => a[1] - b[1])
                .slice(-30);
            this._recentBrainHashes = new Map(sorted);
        }
        return false;
    }
}

// ============================================================
// USER REASONER V1.3
// ============================================================
export class UserReasoner {
    constructor() {
        this.sessions = new Map();
        this._initialized = false;

        this.metrics = {
            sessionsTracked: 0,
            sessionsEvicted: 0,
            messagesIngested: 0,
            brainResponsesIngested: 0,
            brainResponsesDeduped: 0,
            propositionsExtracted: 0,
            propositionsDeduped: 0,
            symbolsFedToSAL: 0,
            salSkipped: 0,
            // [FIX 4.4] Nuevos contadores para diagnóstico de SAL
            salFedRecurrent: 0,
            salFedOccasional: 0,
            kgNodesFed: 0,
            kgSkipped: 0,
            contextBuilds: 0,
            staleContexts: 0,
            sessionCleanups: 0,
            errors: 0,
            invalidInputs: 0,
            invalidSessionIds: 0,
            neuralFeeds: 0,
            // [FIX 4.4] Feeds en sueño vs vigilia
            neuralFeedsAwake: 0,
            neuralFeedsSleep: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };
    }

    async initialize(characterConfig = {}) {
        this._initialized = true;
        systemCore.logSystem(
            `👤 UserReasoner V1.3 inicializado — ` +
            `${MAX_SESSIONS} sesiones · ${MAX_MESSAGES_PER_SESSION} msgs/sesión · ` +
            `${MAX_PROPOSITIONS_PER_SESSION} proposiciones/sesión · ` +
            `stale=${Math.round(SESSION_STALE_MS / 60000)}min · ` +
            `cache=${NARRATIVE_CACHE_MS}ms · ` +
            `kgMin=${KG_FEED_MIN_COUNT} · salMin=${SAL_FEED_MIN_COUNT} · ` +
            `neuralFeed=ON (min=${NEURAL_FEED_MIN_INTENSITY}, max=${NEURAL_FEED_MAX_CURRENT}, sleepFactor=${NEURAL_FEED_SLEEP_FACTOR})`
        );
        return true;
    }

    _getOrCreate(sessionId) {
        const id = _safeString(sessionId, 120) || 'default';

        if (!this.sessions.has(id)) {
            if (this.sessions.size >= MAX_SESSIONS) {
                this._evictOldest();
            }
            this.sessions.set(id, new SessionState(id));
            this.metrics.sessionsTracked++;
        }
        return this.sessions.get(id);
    }

    _evictOldest() {
        let oldestId = null;
        let oldestAt = Infinity;
        for (const [id, s] of this.sessions) {
            if (s.lastMessageAt < oldestAt) {
                oldestAt = s.lastMessageAt;
                oldestId = id;
            }
        }
        if (oldestId) {
            this.sessions.delete(oldestId);
            this.metrics.sessionsEvicted++;
        }
    }

    _cleanupStale() {
        const toRemove = [];
        for (const [id, s] of this.sessions) {
            if (s.isStale()) toRemove.push(id);
        }
        for (const id of toRemove) {
            this.sessions.delete(id);
            this.metrics.sessionCleanups++;
        }
        return toRemove.length;
    }

    ingestMessage({ sessionId, message, analysis, emotionalState, userId = null } = {}) {
        if (!this._initialized) return null;

        if (!message || typeof message !== 'string') {
            this.metrics.invalidInputs++;
            return null;
        }

        const trimmed = message.trim();
        if (trimmed.length === 0) {
            this.metrics.invalidInputs++;
            return null;
        }

        const sidClean = _safeString(sessionId, 120) || 'default';
        if (!_isValidSessionId(sidClean)) {
            this.metrics.invalidSessionIds++;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ UserReasoner.ingestMessage: sessionId inválido, cayendo a 'default'`,
                    'warning'
                );
            }
        }

        try {
            const session = this._getOrCreate(sidClean);

            const entry = {
                at: Date.now(),
                role: 'user',
                userId: userId || null,
                message: trimmed.substring(0, MESSAGE_TRUNCATE_CHARS),
                intent: _safeString(analysis?.intent, 60) || 'charla',
                sentiment: _safeNumber(analysis?.sentiment, 0),
                intensity: _safeNumber(analysis?.intensity, 0.3),
                entities: _safeArray(analysis?.entities)
                    .slice(0, 10)
                    .map(e => _safeString(e, ENTITY_TRUNCATE_CHARS))
                    .filter(Boolean),
                toolHints: _safeArray(analysis?.toolHints).slice(0, 5),
            };

            session.addMessage(entry);
            session.updateSentiment(entry.sentiment);
            session.updateIntent(entry.intent);

            for (const e of entry.entities) {
                session.updateEntity(e, 1);
            }

            const props = this._extractUserPropositions(entry, emotionalState);
            for (const p of props) {
                const { isNew } = session.addProposition(p);
                if (isNew) this.metrics.propositionsExtracted++;
                else this.metrics.propositionsDeduped++;
            }

            this._feedKnowledgeGraph(session, entry);
            this._feedSAL(session, entry);
            this._feedNeuralSubstrate(session, entry);
            this._feedSelfOpacity(session, entry);

            this.metrics.messagesIngested++;

            try {
                systemCore.dispatchEvent('user_message_reasoned', {
                    sessionId: session.sessionId,
                    rawText: trimmed,                                    // [RAW-TEXT-FIX]
                    intent: entry.intent,
                    sentiment: entry.sentiment,
                    entities: entry.entities,                             // [FIX] incluir también
                    entitiesCount: entry.entities.length,
                    propositionCount: props.length,
                    at: entry.at,
                });
            } catch (_) {}

            return entry;
        } catch (err) {
            this._recordError(err, 'ingestMessage');
            return null;
        }
    }

    ingestBrainResponse({ sessionId, message, emotion, source = 'llm' } = {}) {
        if (!this._initialized) return null;

        if (!message || typeof message !== 'string') {
            this.metrics.invalidInputs++;
            return null;
        }

        const trimmed = message.trim();
        if (trimmed.length === 0) {
            this.metrics.invalidInputs++;
            return null;
        }

        const sidClean = _safeString(sessionId, 120) || 'default';

        try {
            const session = this._getOrCreate(sidClean);

            const hash = _hashString(trimmed.substring(0, 200) + '|' + (emotion || 'neutral'));
            const now = Date.now();
            if (session.checkBrainDedupe(hash, now)) {
                this.metrics.brainResponsesDeduped++;
                return null;
            }

            const entry = {
                at: now,
                role: 'brain',
                message: trimmed.substring(0, MESSAGE_TRUNCATE_CHARS),
                emotion: _safeString(emotion, 30) || 'neutral',
                source: _safeString(source, 30) || 'llm',
            };

            session.addMessage(entry);

            if (entry.emotion && entry.emotion !== 'neutral') {
                session.addProposition({
                    type: USER_PROPOSITION_TYPES.BRAIN_RESPONDED,
                    subject: 'yo',
                    relation: 'respondí_con_tono',
                    object: entry.emotion,
                    confidence: 0.6,
                });
            }

            this.metrics.brainResponsesIngested++;
            return entry;
        } catch (err) {
            this._recordError(err, 'ingestBrainResponse');
            return null;
        }
    }

    _extractUserPropositions(entry, emotionalState) {
        const props = [];
        const { intent, sentiment, intensity, entities } = entry;

        try {
            const emotion = this._inferUserEmotion(intent, sentiment);
            if (emotion) {
                const propIntensity = Math.max(Math.abs(sentiment), intensity * 0.5);
                props.push({
                    type: USER_PROPOSITION_TYPES.USER_FEELS,
                    subject: 'usuario',
                    relation: 'siente',
                    object: emotion,
                    intensity: +propIntensity.toFixed(2),
                    confidence: Math.min(
                        PROPOSITION_CONFIDENCE_MAX,
                        PROPOSITION_CONFIDENCE_BASE + propIntensity * 0.5
                    ),
                });
            }

            const wants = this._inferUserWants(intent);
            if (wants) {
                props.push({
                    type: USER_PROPOSITION_TYPES.USER_WANTS,
                    subject: 'usuario',
                    relation: 'quiere',
                    object: wants,
                    confidence: 0.6,
                });
            }

            if (typeof intent === 'string' && intent.startsWith('pregunta_')) {
                props.push({
                    type: USER_PROPOSITION_TYPES.USER_ASKS,
                    subject: 'usuario',
                    relation: 'pregunta_sobre',
                    object: intent.replace('pregunta_', ''),
                    confidence: 0.7,
                });
            }
            if (typeof intent === 'string' && intent.startsWith('peticion_')) {
                props.push({
                    type: USER_PROPOSITION_TYPES.USER_ASKS,
                    subject: 'usuario',
                    relation: 'pide',
                    object: intent.replace('peticion_', ''),
                    confidence: 0.65,
                });
            }

            for (const e of entities.slice(0, 3)) {
                const topic = _normalizeKey(e);
                if (!topic) continue;
                props.push({
                    type: USER_PROPOSITION_TYPES.USER_TALKS_ABOUT,
                    subject: 'usuario',
                    relation: 'habla_de',
                    object: topic,
                    confidence: 0.5,
                });
            }
        } catch (err) {
            this._recordError(err, '_extractUserPropositions');
        }

        return props;
    }

    _inferUserEmotion(intent, sentiment) {
        if (typeof intent === 'string' && INTENT_TO_EMOTION[intent]) {
            return INTENT_TO_EMOTION[intent];
        }
        if (sentiment > 0.35) return 'alegria';
        if (sentiment < -0.35) return 'tristeza';
        return null;
    }

    _inferUserWants(intent) {
        if (!intent || typeof intent !== 'string') return null;
        if (INTENT_TO_WANTS[intent]) return INTENT_TO_WANTS[intent];
        if (intent.startsWith('pregunta_')) return 'informacion';
        if (intent.startsWith('peticion_')) return 'accion';
        return null;
    }

    _feedKnowledgeGraph(session, entry) {
        try {
            const ia = systemCore.internalAI;
            if (!ia || !ia.kg) return;

            const sid = session.sessionId.substring(0, 20);
            const prefix = `sess:${sid}`;
            const aggNode = `${prefix}:agg`;

            if (!ia.kg.hasNode(aggNode)) {
                ia.kg.addNode(aggNode, 'session_agg', 0.3);
            }

            let fed = 0;
            for (const [topic, count] of session.topics) {
                if (count < KG_FEED_MIN_COUNT) {
                    this.metrics.kgSkipped++;
                    continue;
                }

                const topicNode = `${prefix}:t:${topic}`;

                if (!ia.kg.hasNode(topicNode)) {
                    ia.kg.addNode(topicNode, 'user_topic', 0.35);
                    ia.kg.addEdge(aggNode, 'incluye', topicNode, 0.25);
                    fed++;
                    this.metrics.kgNodesFed++;
                }
            }

            if (entry.entities.length >= 2) {
                const qualified = entry.entities
                    .map(e => _normalizeKey(e))
                    .filter(t => t && (session.topics.get(t) || 0) >= KG_FEED_MIN_COUNT);

                for (let i = 0; i < qualified.length - 1; i++) {
                    ia.kg.addEdge(
                        `${prefix}:t:${qualified[i]}`,
                        'co_ocurre_usuario',
                        `${prefix}:t:${qualified[i + 1]}`,
                        0.2
                    );
                }
            }
        } catch (err) {
            this._recordError(err, '_feedKnowledgeGraph');
        }
    }

    // ============================================================
    // [FIX 4.4] _feedSAL SIN FILTRAR EL 99.7%
    // ============================================================
    /**
     * Antes: `if (count < SAL_FEED_MIN_COUNT) { salSkipped++; continue; }`.
     * Resultado: 1229 rechazos, 2 símbolos alimentados. El 99.7% de los
     * topics no llegaban nunca a SAL.
     *
     * Ahora:
     *   · count >= SAL_FEED_MIN_COUNT (3) → símbolo recurrente,
     *     definición normal, dedupe por símbolo existente.
     *   · count < SAL_FEED_MIN_COUNT → símbolo ocasional, definición
     *     diferenciada, dedupe por símbolo existente.
     *
     * Ambos caminos registran el símbolo y cuentan en
     * `symbolsFedToSAL`. La diferencia es la definición (semántica)
     * y el contador `salFedOccasional` vs `salFedRecurrent` para
     * diagnóstico.
     */
    _feedSAL(session, entry) {
        try {
            const sal = systemCore.modules.get('SAL');
            if (!sal || typeof sal.registerSymbol !== 'function') return;

            const sid = session.sessionId.substring(0, 8);

            for (const [topic, count] of session.topics) {
                const symName = `user_${sid}_${topic.substring(0, SYMBOL_NAME_MAX_CHARS)}`;

                // Dedupe: no registrar el mismo símbolo dos veces
                if (sal.findSymbol(symName)) continue;

                const isRecurrent = count >= SAL_FEED_MIN_COUNT;

                // ============================================================
                // [FIX 4.4] Topics poco frecuentes: alimentar con peso bajo
                // (definición "ocasional"). NO saltar.
                // ============================================================
                if (!isRecurrent) {
                    const sym = sal.registerSymbol(symName, {
                        definition: `Tema ocasional del usuario: ${topic} (mencionado ${count}x)`,
                        grounding: {
                            type: 'internal',
                            ref: `user_topic:${session.sessionId}:${topic}`,
                            at: entry.at,
                        },
                        sourceDomain: 'user_session',
                    });
                    if (sym) {
                        session.symbolsUsed.add(sym.id);
                        this.metrics.symbolsFedToSAL++;
                        this.metrics.salFedOccasional++;
                    }
                    this.metrics.salSkipped++;
                    continue;
                }

                // ============================================================
                // Topics recurrentes: símbolo de peso normal
                // ============================================================
                const sym = sal.registerSymbol(symName, {
                    definition: `Tema recurrente del usuario en sesión ${sid}: ${topic} (${count}x)`,
                    grounding: {
                        type: 'internal',
                        ref: `user_topic:${session.sessionId}:${topic}`,
                        at: entry.at,
                    },
                    sourceDomain: 'user_session',
                });

                if (sym) {
                    session.symbolsUsed.add(sym.id);
                    this.metrics.symbolsFedToSAL++;
                    this.metrics.salFedRecurrent++;

                    if (session.symbolsUsed.size > MAX_SYMBOLS_PER_SESSION) {
                        const first = session.symbolsUsed.values().next().value;
                        session.symbolsUsed.delete(first);
                    }
                }
            }
        } catch (err) {
            this._recordError(err, '_feedSAL');
        }
    }

    // ============================================================
    // [FIX 4.4] NEURAL FEED CON SLEEP FACTOR
    // ============================================================
    /**
     * Antes: `if (arch._sleepModeActive) return;` bloqueaba todo feed
     * neural durante el sueño. El sustrato no veía cambios emocionales
     * nocturnos.
     *
     * Ahora: aplicar `sleepFactor = 0.3` (30% del current) durante
     * sueño, manteniendo el canal abierto con menor intensidad.
     * Contadores separados `neuralFeedsAwake` y `neuralFeedsSleep`
     * para diagnóstico.
     */
    _feedNeuralSubstrate(session, entry) {
        try {
            const arch = systemCore.neuralArchitect;
            if (!arch?.built || !arch.substrate) return;
            if (typeof arch._addCurrent !== 'function') return;

            const intensity = Math.max(
                Math.abs(entry.sentiment || 0),
                entry.intensity || 0.3
            );

            if (intensity < NEURAL_FEED_MIN_INTENSITY) return;

            // [FIX 4.4] Durante sueño, reducir pero NO eliminar
            const sleepFactor = arch._sleepModeActive ? NEURAL_FEED_SLEEP_FACTOR : 1.0;
            const current = Math.min(
                NEURAL_FEED_MAX_CURRENT,
                NEURAL_FEED_BASE_CURRENT + intensity * 0.25
            ) * sleepFactor;

            arch._addCurrent('cortex_l23', current);
            arch._addCurrent('amygdala_la', entry.sentiment < 0 ? current * 1.3 : current * 0.7);
            arch._addCurrent('hippocampus_ca1', current * 0.6);

            this.metrics.neuralFeeds = (this.metrics.neuralFeeds || 0) + 1;
            if (arch._sleepModeActive) {
                this.metrics.neuralFeedsSleep++;
            } else {
                this.metrics.neuralFeedsAwake++;
            }

            if (process.env.VERBOSE_LOGS === 'true' && this.metrics.neuralFeeds % 10 === 0) {
                systemCore.logSystem(
                    `👤→🧠 UserReasoner: ${this.metrics.neuralFeeds} feeds neurales ` +
                    `(awake=${this.metrics.neuralFeedsAwake}, sleep=${this.metrics.neuralFeedsSleep}, ` +
                    `último: intensity=${intensity.toFixed(2)}, sleepFactor=${sleepFactor})`,
                    'system'
                );
            }
        } catch (err) {
            this._recordError(err, '_feedNeuralSubstrate');
        }
    }

    _feedSelfOpacity(session, entry) {
        // No-op intencional. Reservado para cuando tengamos ground truth
        // real sobre el usuario (confirmación explícita).
    }

    getSessionContext(sessionId) {
        const session = this.sessions.get(sessionId);
        if (!session) return null;

        try {
            this.metrics.contextBuilds++;

            const now = Date.now();
            const isStale = (now - session.lastMessageAt) > CONTEXT_STALE_MS;
            if (isStale) this.metrics.staleContexts++;

            const avgSentiment = +session.getAvgSentiment().toFixed(3);

            const propositions = session.getRecentPropositions(12).map(p => ({
                type: p.type,
                subject: p.subject,
                relation: p.relation,
                object: p.object,
                confidence: +(p.confidence || 0).toFixed(2),
                count: p.count || 1,
                ageMinutes: p.at ? Math.round((now - p.at) / 60000) : null,
            }));

            return {
                sessionId: session.sessionId,
                messageCount: session.messageCount,
                avgSentiment,
                isStale,
                staleMinutes: isStale ? Math.round((now - session.lastMessageAt) / 60000) : 0,
                firstSeenAt: session.firstSeenAt,
                lastMessageAt: session.lastMessageAt,
                topTopics: session.getTopTopics(5),
                topIntents: session.getTopIntents(3),
                propositions,
                recentMessages: session.getRecentMessages(6).map(m => ({
                    role: m.role,
                    at: m.at,
                    ageMinutes: Math.round((now - m.at) / 60000),
                    intent: m.intent || null,
                    sentiment: _safeNumber(m.sentiment, 0),
                    message: _safeString(m.message, 150),
                })),
                narrative: this._buildNarrative(session),
            };
        } catch (err) {
            this._recordError(err, 'getSessionContext');
            return null;
        }
    }

    _buildNarrative(session) {
        const now = Date.now();
        if (session._narrativeCache &&
            (now - session._narrativeCacheAt) < NARRATIVE_CACHE_MS) {
            return session._narrativeCache;
        }

        try {
            const parts = [];

            if (session.messageCount === 0) {
                session._narrativeCache = 'Todavía no hay nada que razonar sobre esta sesión.';
                session._narrativeCacheAt = now;
                return session._narrativeCache;
            }

            parts.push(`En esta sesión he procesado ${session.messageCount} mensajes.`);

            const avg = session.getAvgSentiment();
            if (avg > 0.35) parts.push('El usuario se ha mostrado positivo.');
            else if (avg < -0.35) parts.push('El usuario se ha mostrado negativo.');
            else if (Math.abs(avg) < 0.1) parts.push('El usuario ha estado emocionalmente neutro.');
            else parts.push('El usuario ha estado con un tono mixto.');

            const top = session.getTopTopics(3);
            if (top.length > 0) {
                parts.push(`Temas dominantes: ${top.map(t => `"${t.topic}"`).join(', ')}.`);
            }

            const intents = session.getTopIntents(2);
            if (intents.length > 0) {
                parts.push(`Intención más común: ${intents[0].intent}.`);
            }

            const feels = session.propositions
                .filter(p => p.type === USER_PROPOSITION_TYPES.USER_FEELS)
                .slice(-2);
            if (feels.length > 0) {
                parts.push(`Le he percibido ${feels.map(f => f.object).join(' y ')}.`);
            }

            session._narrativeCache = parts.join(' ');
            session._narrativeCacheAt = now;
            return session._narrativeCache;
        } catch (err) {
            this._recordError(err, '_buildNarrative');
            return 'No he podido construir la narrativa de esta sesión.';
        }
    }

    reasonAboutUser(sessionId, query = null) {
        const session = this.sessions.get(sessionId);

        if (!session) {
            return {
                ok: false,
                error: 'session_not_found',
                sessionId,
            };
        }

        try {
            let relevant = session.propositions;

            if (query && typeof query === 'string' && query.trim().length > 0) {
                const qLower = query.toLowerCase().trim();
                relevant = session.propositions.filter(p => {
                    const haystack = `${p.subject} ${p.relation} ${p.object}`.toLowerCase();
                    return haystack.includes(qLower);
                });
            }

            const now = Date.now();
            const isStale = (now - session.lastMessageAt) > CONTEXT_STALE_MS;

            return {
                ok: true,
                sessionId: session.sessionId,
                narrative: this._buildNarrative(session),
                messageCount: session.messageCount,
                avgSentiment: +session.getAvgSentiment().toFixed(3),
                isStale,
                topTopics: session.getTopTopics(5),
                topIntents: session.getTopIntents(3),
                propositions: relevant.slice(-15).map(p => ({
                    type: p.type,
                    subject: p.subject,
                    relation: p.relation,
                    object: p.object,
                    confidence: +(p.confidence || 0).toFixed(2),
                    count: p.count || 1,
                    ageMinutes: p.at ? Math.round((now - p.at) / 60000) : null,
                })),
            };
        } catch (err) {
            this._recordError(err, 'reasonAboutUser');
            return {
                ok: false,
                error: 'internal_error',
                sessionId,
            };
        }
    }

    getSession(sessionId) {
        return this.sessions.get(sessionId) || null;
    }

    getSessionsWithRecentActivity(withinMs = 3600000) {
        const cutoff = Date.now() - withinMs;
        const out = [];

        for (const [id, s] of this.sessions) {
            if (s.lastMessageAt >= cutoff) {
                out.push({
                    sessionId: id,
                    messageCount: s.messageCount,
                    lastMessageAgoMs: Date.now() - s.lastMessageAt,
                });
            }
        }

        return out.sort((a, b) => a.lastMessageAgoMs - b.lastMessageAgoMs);
    }

    hasSession(sessionId) {
        return this.sessions.has(sessionId);
    }

    _recordError(err, context = 'unknown') {
        this.metrics.errors++;
        this.metrics.lastErrorAt = Date.now();
        this.metrics.lastErrorMessage = `${context}: ${_safeString(err?.message || err, 200)}`;

        if (process.env.VERBOSE_LOGS === 'true') {
            try {
                systemCore.logSystem(
                    `⚠️ UserReasoner.${context}: ${err?.message || err}`,
                    'warning'
                );
            } catch (_) {}
        }
    }

    update(input, deltaTime) {
        try {
            if (Math.random() < 0.02) {
                this._cleanupStale();
            }
        } catch (_) {}
        return this.getState();
    }

    updateSlow(input, slowDelta) {
        try {
            this._cleanupStale();
        } catch (_) {}
    }

    getState() {
        const summaries = [];

        for (const [id, s] of this.sessions) {
            summaries.push({
                sessionId: id,
                messageCount: s.messageCount,
                propositionCount: s.propositions.length,
                avgSentiment: +s.getAvgSentiment().toFixed(3),
                lastMessageAgoMs: Date.now() - s.lastMessageAt,
                topTopics: s.getTopTopics(3),
            });
        }

        summaries.sort((a, b) => a.lastMessageAgoMs - b.lastMessageAgoMs);

        return {
            initialized: this._initialized,
            sessionsCount: this.sessions.size,
            maxSessions: MAX_SESSIONS,
            metrics: { ...this.metrics },
            recentSessions: summaries.slice(0, 10),
        };
    }

    exportData() {
        const sessions = [];
        for (const [id, s] of this.sessions) {
            sessions.push({
                sessionId: id,
                messages: s.messages.slice(-30),
                propositions: s.propositions.slice(-30).map(p => ({
                    type: p.type,
                    subject: p.subject,
                    relation: p.relation,
                    object: p.object,
                    confidence: p.confidence,
                    count: p.count,
                    at: p.at,
                    _sig: p._sig,
                })),
                entities: [...s.entities.entries()].slice(-20),
                topics: [...s.topics.entries()].slice(-20),
                intents: [...s.intents.entries()],
                sentimentHistory: s.sentimentHistory.slice(-20),
                firstSeenAt: s.firstSeenAt,
                lastMessageAt: s.lastMessageAt,
                messageCount: s.messageCount,
            });
        }

        return {
            ...this.getState(),
            sessionsFull: sessions,
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;

        try {
            if (Array.isArray(data.sessionsFull)) {
                this.sessions.clear();

                for (const raw of data.sessionsFull) {
                    if (!raw || !raw.sessionId) continue;

                    const s = new SessionState(raw.sessionId);

                    s.messages = Array.isArray(raw.messages)
                        ? raw.messages.slice(-MAX_MESSAGES_PER_SESSION)
                        : [];

                    s.propositions = Array.isArray(raw.propositions)
                        ? raw.propositions.slice(-MAX_PROPOSITIONS_PER_SESSION)
                        : [];

                    s._propositionMap = new Map();
                    for (const p of s.propositions) {
                        if (p && p._sig) {
                            s._propositionMap.set(p._sig, p);
                        }
                    }

                    s.entities = new Map(
                        Array.isArray(raw.entities)
                            ? raw.entities.slice(-MAX_ENTITIES_PER_SESSION)
                            : []
                    );

                    s.topics = new Map(
                        Array.isArray(raw.topics)
                            ? raw.topics.slice(-MAX_TOPICS_PER_SESSION)
                            : []
                    );

                    s.intents = new Map(
                        Array.isArray(raw.intents) ? raw.intents : []
                    );

                    s.sentimentHistory = Array.isArray(raw.sentimentHistory)
                        ? raw.sentimentHistory.slice(-20)
                        : [];
                    s.sentimentSum = s.sentimentHistory.reduce((a, b) => a + b, 0);

                    s.firstSeenAt = raw.firstSeenAt || Date.now();
                    s.lastMessageAt = raw.lastMessageAt || Date.now();
                    s.messageCount = raw.messageCount || 0;

                    this.sessions.set(s.sessionId, s);
                }

                return true;
            }
            return false;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.sessions.clear();
        this.metrics = {
            sessionsTracked: 0,
            sessionsEvicted: 0,
            messagesIngested: 0,
            brainResponsesIngested: 0,
            brainResponsesDeduped: 0,
            propositionsExtracted: 0,
            propositionsDeduped: 0,
            symbolsFedToSAL: 0,
            salSkipped: 0,
            salFedRecurrent: 0,
            salFedOccasional: 0,
            kgNodesFed: 0,
            kgSkipped: 0,
            contextBuilds: 0,
            staleContexts: 0,
            sessionCleanups: 0,
            errors: 0,
            invalidInputs: 0,
            invalidSessionIds: 0,
            neuralFeeds: 0,
            neuralFeedsAwake: 0,
            neuralFeedsSleep: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        // En emergencia NO borramos las sesiones — son contexto valioso.
        // No-op intencional.
    }
}

systemCore.registerModule('userReasoner', new UserReasoner());
