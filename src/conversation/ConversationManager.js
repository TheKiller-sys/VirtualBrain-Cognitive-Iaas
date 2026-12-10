// src/modules/ConversationManager.js
// V5.4 — ConversationManager con RESTAURACIÓN COMPLETA + consolidación
//         incremental + getContext sin side effect.
//
// CAMBIOS V5.4 (FIX BUG #5):
//   - [FIX BUG #5] Nuevo `_maybeConsolidateIncremental(sessionId)`:
//     invoca `_consolidateSession()` cuando se cumple ALGUNA de estas
//     condiciones:
//        · Delta de turnos ≥ `INCREMENTAL_CONSOLIDATION_TURN_THRESHOLD` (5)
//        · Delta de tiempo ≥ `INCREMENTAL_CONSOLIDATION_TIME_MS` (10 min)
//     Antes: la única forma de que una conversación llegara a
//     MemorySystem era esperar a `sessionTTL = 2h` sin actividad (vía
//     `_maybeCleanupSessions()`) o un `resetSession()` explícito. Con
//     sesiones de 76 min de uptime y `idleMinutes: 81 / 63`, la
//     consolidación no se disparaba nunca → `memory.episodica: 0` a
//     pesar de `conversation.totalTurns: 16` y `pendingMessages: 14`.
//     Ahora los turnos llegan a memoria episódica en incrementos de 5
//     turnos o cada 10 minutos, lo que primero ocurra.
//   - [FIX] `_createSession()` inicializa `_lastIncrementalConsolidationAt`
//     y `_lastConsolidatedTurnCount` para el tracking incremental.
//   - [FIX] `recordTurn()` invoca `_maybeConsolidateIncremental()`
//     después de `_pushPending()`.
//   - [FIX] `getSessionInfo()` expone `incrementalConsolidation` para
//     diagnóstico (lastAt, lastTurnCount, totalIncremental).
//   - [FIX] `resetSession()` y `_maybeCleanupSessions()` resetean los
//     nuevos campos al eliminar la sesión.
//   - [FIX] `getStats()` incluye `incrementalConsolidations` total.
//
// CAMBIOS V5.3 (conservados):
//   - [FIX 3.3.1] `getContext()` sin sesiones fantasma.
//   - [FIX 3.3.2] `_restoreFromDatabase()` repuebla `_topicPairs` e `_inflections`.
//   - `getSessionInfo()` lectura side-effect-free.
//
// CAMBIOS V5.2 (conservados): persistTurn, getSessionInfo,
//   loadSessionFromDb.
// CAMBIOS V5.0 (conservados): _restoreFromDatabase con sesiones,
//   turnos, temas, sentimientos y narrativas.

import { systemCore } from '../core/SystemCore.js';
import { TUNING } from '../config/tuning.js';

const MAX_IN_MEMORY_TURNS = 300;
const MAX_TOPICS = 30;
const MAX_PENDING_PER_SESSION = 200;

// ============================================================
// [FIX BUG #5] CONSTANTES DE CONSOLIDACIÓN INCREMENTAL
// ============================================================
const INCREMENTAL_CONSOLIDATION_TURN_THRESHOLD = 5;    // turnos desde la última
const INCREMENTAL_CONSOLIDATION_TIME_MS = 10 * 60 * 1000;  // 10 min
const INCREMENTAL_CONSOLIDATION_MIN_TURNS = 3;          // mínimo del SessionConsolidator._extract

// ============================================================
// TOPIC WEAVER
// ============================================================
class TopicWeaver {
    constructor() {
        this.topics = new Map();
        this.pairs = new Map();
        this.significanceThreshold = 1.0;
    }

    add(topic, entry) {
        const existing = this.topics.get(topic) || {
            count: 0, sentimentSum: 0, significancia: 0,
            momentos: [], firstMention: entry.timestamp, lastMention: 0,
        };
        existing.count++;
        existing.lastMention = entry.timestamp;
        existing.sentimentSum += entry.sentiment || 0;

        const intensity = Math.abs(entry.sentiment || 0);
        const length = (entry.content || '').length;
        existing.significancia += intensity * 0.5 + Math.min(1, length / 1000) * 0.3;

        existing.momentos.push({
            at: entry.timestamp, sentiment: entry.sentiment,
            snippet: (entry.content || '').substring(0, 100),
        });
        if (existing.momentos.length > 10) existing.momentos.shift();
        this.topics.set(topic, existing);

        const otherTopics = Array.from(this.topics.keys()).filter(t => t !== topic);
        for (const other of otherTopics) {
            if ((entry.content || '').toLowerCase().includes(other.toLowerCase())) {
                const key = [topic, other].sort().join(' + ');
                const pair = this.pairs.get(key) || {
                    topics: [topic, other], count: 0, sentimentSum: 0,
                    firstMention: entry.timestamp, lastMention: 0,
                };
                pair.count++;
                pair.sentimentSum += entry.sentiment || 0;
                pair.lastMention = entry.timestamp;
                this.pairs.set(key, pair);
            }
        }
    }

    getSignificant(threshold = null) {
        const t = threshold ?? this.significanceThreshold;
        return Array.from(this.topics.entries())
            .filter(([, data]) => data.significancia > t)
            .sort((a, b) => b[1].significancia - a[1].significancia)
            .map(([topic, data]) => ({
                topic, significancia: data.significancia, count: data.count,
                sentiment: data.count > 0 ? data.sentimentSum / data.count : 0,
                momentos: data.momentos,
            }));
    }

    getTop(n = 5) {
        return Array.from(this.topics.entries())
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, n)
            .map(([topic, data]) => ({
                topic, count: data.count,
                sentiment: data.count > 0 ? data.sentimentSum / data.count : 0,
                significancia: data.significancia,
            }));
    }

    getPairs(limit = 5) {
        return Array.from(this.pairs.entries())
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, limit)
            .map(([key, data]) => ({
                topics: data.topics, count: data.count,
                sentiment: data.count > 0 ? data.sentimentSum / data.count : 0,
            }));
    }

    getStats() {
        return {
            totalTopics: this.topics.size, totalPairs: this.pairs.size,
            significantCount: this.getSignificant(1.0).length,
        };
    }

    reset() {
        this.topics = new Map();
        this.pairs = new Map();
    }
}

// ============================================================
// SENTIMENT NARRATOR
// ============================================================
class SentimentNarrator {
    constructor() {
        this.trend = [];
        this.inflections = [];
        this.maxTrend = 20;
        this.maxInflections = 20;
    }

    record(value, entry) {
        this.trend.push({
            value, intent: entry.intent,
            topic: entry.entities?.[0] || null,
            snippet: (entry.content || '').substring(0, 80),
            at: entry.timestamp,
        });
        if (this.trend.length > this.maxTrend) this.trend.shift();

        if (this.trend.length >= 3) {
            const recent = this.trend.slice(-3);
            const delta = recent[2].value - recent[0].value;
            if (Math.abs(delta) > 0.5) {
                this.inflections.push({
                    from: recent[0].value, to: recent[2].value, delta,
                    topic: recent[2].topic, intent: recent[2].intent,
                    snippet: recent[2].snippet, at: recent[2].at,
                });
                if (this.inflections.length > this.maxInflections) {
                    this.inflections.shift();
                }
            }
        }
    }

    getNarrative() {
        if (this.trend.length < 3) return null;

        const recent = this.trend.slice(-5);
        const first = recent[0].value;
        const last = recent[recent.length - 1].value;
        const delta = last - first;

        let direction = 'stable';
        if (delta > 0.2) direction = 'rising';
        else if (delta < -0.2) direction = 'falling';

        let narrative = null;
        const inflection = this.inflections.slice(-1)[0] || null;

        if (inflection && Math.abs(inflection.delta) > 0.5) {
            narrative = {
                summary: `cambio ${inflection.delta > 0 ? 'positivo' : 'negativo'} en "${inflection.topic || inflection.intent}"`,
                detail: inflection.snippet, at: inflection.at,
            };
        } else if (direction !== 'stable') {
            narrative = {
                summary: `tendencia ${direction === 'rising' ? 'positiva' : 'negativa'}`,
                detail: `${recent.length} turnos recientes`,
                at: recent[recent.length - 1].at,
            };
        }

        return { direction, delta: +delta.toFixed(3), narrative };
    }

    getTrend() { return this.trend.map(t => t.value); }
    getInflections(limit = 5) { return this.inflections.slice(-limit); }

    getStats() {
        return {
            trendSize: this.trend.length, inflections: this.inflections.length,
            recentInflections: this.getInflections(3),
        };
    }

    reset() {
        this.trend = [];
        this.inflections = [];
    }
}

// ============================================================
// SESSION CONSOLIDATOR
// ============================================================
class SessionConsolidator {
    constructor() {
        this.consolidations = [];
        this.maxConsolidations = 100;
    }

    consolidate(session) {
        const sig = this._extract(session);
        if (!sig || sig.importance < 0.3) return null;

        const memory = {
            contenido: sig.summary,
            contexto: JSON.stringify(sig.metadata),
            fuerza: sig.importance,
            importancia: sig.importance,
            emocion_asociada: sig.dominantEmotion,
            consolidada: true,
            timestamp: Date.now(),
            sim_time: systemCore.systemTime,
        };

        this.consolidations.push({
            sessionId: session.sessionId, importance: sig.importance, at: Date.now(),
        });
        if (this.consolidations.length > this.maxConsolidations) {
            this.consolidations.shift();
        }

        return memory;
    }

    _extract(session) {
        const turns = session.turns;
        if (turns.length < INCREMENTAL_CONSOLIDATION_MIN_TURNS) return null;

        const userTurns = turns.filter(t => t.role === 'usuario');
        const avgSentiment = userTurns.reduce((s, t) => s + Math.abs(t.sentiment || 0), 0)
                            / Math.max(1, userTurns.length);

        const emotionalIntensity = turns.reduce((max, t) => {
            if (t.role !== 'cerebro' || !t.emotion) return max;
            return Math.max(max, 0.5);
        }, 0);

        const topicCount = session.topics.size;
        const duration = session.lastActivityAt - session.createdAt;

        let importance = 0.3;
        importance += Math.min(0.2, avgSentiment * 0.3);
        importance += Math.min(0.2, emotionalIntensity * 0.3);
        importance += Math.min(0.15, topicCount / 30);
        importance += Math.min(0.15, duration / (3600 * 1000) * 0.15);

        const keyMoments = turns
            .filter(t => Math.abs(t.sentiment || 0) > 0.5 || (t.emotion && t.emotion !== 'neutral'))
            .slice(-5)
            .map(t => ({
                role: t.role, snippet: (t.content || '').substring(0, 100),
                sentiment: t.sentiment, emotion: t.emotion, at: t.timestamp,
            }));

        let summary = '';
        if (session.topics.size > 0) {
            const top = Array.from(session.topics.entries())
                .sort((a, b) => b[1].count - a[1].count)[0];
            summary = `Conversación sobre "${top[0]}" (${top[1].count} veces)`;
        } else {
            summary = `Conversación de ${turns.length} turnos`;
        }

        return {
            summary, importance, strength: importance,
            dominantTopic: Array.from(session.topics.entries())
                .sort((a, b) => b[1].count - a[1].count)[0]?.[0] || null,
            avgSentiment,
            dominantEmotion: session.emotionalTrend[session.emotionalTrend.length - 1] || 'neutral',
            metadata: {
                sessionId: session.sessionId, turnCount: session.turnCount,
                duration, keyMoments,
            },
        };
    }

    getRecent(limit = 5) { return this.consolidations.slice(-limit); }

    getStats() {
        return { total: this.consolidations.length, recent: this.getRecent(3) };
    }

    reset() { this.consolidations = []; }
}

// ============================================================
// CONVERSATION MANAGER V5.4
// ============================================================
export class ConversationManager {
    constructor() {
        this.sessions = new Map();
        this._pendingMessages = new Map();
        this._lastCleanupAt = Date.now();
        this._cleanupIntervalMs = 300000;
        this._sessionTTL = 7200000;

        this.topicWeaver = new TopicWeaver();
        this.sentimentNarrator = new SentimentNarrator();
        this.sessionConsolidator = new SessionConsolidator();
        this._topicWeavers = new Map();
        this._sentimentNarrators = new Map();

        this._restored = false;

        // [FIX BUG #5] Contador global de consolidaciones incrementales
        this._incrementalConsolidations = 0;
        this._incrementalConsolidationFailures = 0;
    }

    // ============================================================
    // [FIX 3.3.1] LECTURA SIN SIDE EFFECT
    // ============================================================
    getSessionReadOnly(sessionId = 'default') {
        return this.sessions.get(sessionId) || null;
    }

    // ============================================================
    // [FIX 3.3.2] RESTORE CON topicPairs E inflections
    // ============================================================
    async _restoreFromDatabase() {
        if (this._restored) return;
        if (!systemCore.database?.isInitialized) {
            systemCore.logSystem('⚠️ ConversationManager: DB no inicializada.', 'warning');
            return;
        }

        systemCore.logSystem('💬 ConversationManager: Restaurando sesiones...');
        const t0 = Date.now();

        try {
            const recentSessions = await systemCore.database.getRecentConversations(100);

            let restoredTurns = 0;
            let restoredTopics = 0;
            let restoredTopicPairs = 0;
            let restoredInflections = 0;

            for (const sessionData of recentSessions) {
                const sessionId = sessionData.session_id;
                if (this.sessions.has(sessionId)) continue;
                if (sessionData.turns < 1) continue;

                const session = this._createSession(sessionId);
                session.createdAt = sessionData.first_ts || Date.now();
                session.lastActivityAt = sessionData.last_ts || Date.now();
                session.turnCount = 0;

                const dbTurns = await systemCore.database.getConversationHistory(sessionId, 1000);
                const orderedTurns = dbTurns.reverse();

                const topicWeaver = this._getTopicWeaver(sessionId);
                const sentimentNarrator = this._getSentimentNarrator(sessionId);

                for (const turn of orderedTurns) {
                    let entities = [];
                    let metadata = {};
                    try {
                        metadata = turn.metadata ? JSON.parse(turn.metadata) : {};
                        if (Array.isArray(metadata.entities)) entities = metadata.entities;
                    } catch (_) {}

                    const entry = {
                        role: turn.rol,
                        content: turn.contenido || '',
                        intent: turn.intent || null,
                        sentiment: typeof turn.sentimiento === 'number' ? turn.sentimiento : 0,
                        emotion: turn.emocion || null,
                        entities,
                        timestamp: turn.timestamp || Date.now(),
                        simTime: turn.sim_time || 0,
                        _restored: true,
                    };

                    session.turns.push(entry);
                    session.turnCount++;
                    restoredTurns++;

                    if (entry.role === 'usuario' && entry.entities.length > 0) {
                        for (const topic of entry.entities) {
                            topicWeaver.add(topic, entry);

                            const existing = session.topics.get(topic) || {
                                count: 0, lastMention: 0, sentimentSum: 0,
                                significancia: 0, depth: 0, momentos: [],
                            };
                            existing.count++;
                            existing.lastMention = entry.timestamp;
                            existing.sentimentSum += entry.sentiment;

                            const intensity = Math.abs(entry.sentiment);
                            const length = entry.content.length;
                            existing.significancia += intensity * 0.5 + Math.min(1, length / 1000) * 0.3;

                            existing.momentos.push({
                                at: entry.timestamp, sentiment: entry.sentiment,
                                snippet: entry.content.substring(0, 100), intensity,
                            });
                            if (existing.momentos.length > 10) existing.momentos.shift();

                            session.topics.set(topic, existing);
                        }
                    }

                    if (entry.role === 'usuario') {
                        session.sentimentTrend.push(entry.sentiment);
                        if (session.sentimentTrend.length > 20) session.sentimentTrend.shift();
                        sentimentNarrator.record(entry.sentiment, entry);
                    }

                    if (entry.role === 'cerebro' && entry.emotion) {
                        session.emotionalTrend.push(entry.emotion);
                        if (session.emotionalTrend.length > 20) session.emotionalTrend.shift();
                    }
                }

                if (session.turns.length > MAX_IN_MEMORY_TURNS) {
                    session.turns = session.turns.slice(-MAX_IN_MEMORY_TURNS);
                }

                // [FIX 3.3.2] Repoblar _topicPairs e _inflections
                for (const entry of session.turns) {
                    if (entry.role !== 'usuario') continue;

                    if (entry.entities.length >= 2) {
                        this._detectTopicCombinations(session, entry);
                    }

                    this._detectInflection(session, entry);
                }
                restoredTopicPairs += session._topicPairs?.size || 0;
                restoredInflections += session._inflections?.length || 0;

                try {
                    const dbTopics = await systemCore.database.getConversationTopics(sessionId, 100);
                    for (const t of dbTopics) {
                        const existing = session.topics.get(t.tema);
                        if (existing) continue;
                        session.topics.set(t.tema, {
                            count: t.frecuencia || 1,
                            lastMention: t.ultima_mencion || Date.now(),
                            sentimentSum: (t.sentimiento || 0) * (t.frecuencia || 1),
                            significancia: t.frecuencia || 1,
                            depth: 0, momentos: [],
                        });
                        restoredTopics++;
                    }
                } catch (_) {}

                if (session.topics.size > MAX_TOPICS) {
                    const sorted = Array.from(session.topics.entries())
                        .sort((a, b) => {
                            const sigA = a[1].significancia + a[1].count * 0.5;
                            const sigB = b[1].significancia + b[1].count * 0.5;
                            return sigB - sigA;
                        })
                        .slice(0, MAX_TOPICS);
                    session.topics = new Map(sorted);
                }

                // [FIX BUG #5] Inicializar tracking incremental tras restore
                session._lastIncrementalConsolidationAt = Date.now();
                session._lastConsolidatedTurnCount = session.turnCount;

                this.sessions.set(sessionId, session);
            }

            this._restored = true;
            const elapsed = Date.now() - t0;
            systemCore.logSystem(
                `✅ ConversationManager: ${this.sessions.size} sesiones restauradas ` +
                `(${restoredTurns} turnos, ${restoredTopics} temas extra, ` +
                `${restoredTopicPairs} topicPairs, ${restoredInflections} inflections) en ${elapsed}ms`
            );
        } catch (err) {
            systemCore.logSystem(`❌ Error restaurando ConversationManager: ${err.message}`, 'error');
            console.error(err.stack);
        }
    }

    getSession(sessionId = 'default') {
        if (!this.sessions.has(sessionId)) {
            this.sessions.set(sessionId, this._createSession(sessionId));
        }
        const s = this.sessions.get(sessionId);
        s.lastActivityAt = Date.now();
        return s;
    }

    _createSession(sessionId) {
        return {
            sessionId, createdAt: Date.now(), lastActivityAt: Date.now(),
            turns: [], topics: new Map(),
            sentimentTrend: [], emotionalTrend: [],
            turnCount: 0, askedTopics: new Set(),
            _inflections: [], _topicPairs: new Map(),
            // [FIX BUG #5] Tracking de consolidación incremental
            _lastIncrementalConsolidationAt: Date.now(),
            _lastConsolidatedTurnCount: 0,
            _incrementalConsolidationCount: 0,
        };
    }

    _getTopicWeaver(sessionId) {
        if (!this._topicWeavers.has(sessionId)) {
            this._topicWeavers.set(sessionId, new TopicWeaver());
        }
        return this._topicWeavers.get(sessionId);
    }

    _getSentimentNarrator(sessionId) {
        if (!this._sentimentNarrators.has(sessionId)) {
            this._sentimentNarrators.set(sessionId, new SentimentNarrator());
        }
        return this._sentimentNarrators.get(sessionId);
    }

    recordTurn(sessionId, turn) {
        const session = this.getSession(sessionId);
        const entry = {
            role: turn.role,
            content: turn.content || '',
            intent: turn.intent || null,
            sentiment: typeof turn.sentiment === 'number' ? turn.sentiment : 0,
            emotion: turn.emotion || null,
            entities: Array.isArray(turn.entities) ? turn.entities.slice(0, 8) : [],
            timestamp: Date.now(),
            simTime: systemCore.systemTime,
        };

        session.turns.push(entry);
        if (session.turns.length > MAX_IN_MEMORY_TURNS) session.turns.shift();
        session.turnCount++;

        if (entry.role === 'usuario' && entry.entities.length > 0) {
            const topicWeaver = this._getTopicWeaver(sessionId);
            for (const topic of entry.entities) {
                topicWeaver.add(topic, entry);

                const existing = session.topics.get(topic) || {
                    count: 0, lastMention: 0, sentimentSum: 0,
                    significancia: 0, depth: 0, momentos: [],
                };
                existing.count++;
                existing.lastMention = entry.timestamp;
                existing.sentimentSum += entry.sentiment;

                const intensity = Math.abs(entry.sentiment);
                const length = entry.content.length;
                const depth = this._computeTopicDepth(topic, entry, session);

                existing.significancia += intensity * 0.5 + Math.min(1, length / 1000) * 0.3 + depth * 0.2;
                existing.depth = Math.max(existing.depth, depth);

                existing.momentos.push({
                    at: entry.timestamp, sentiment: entry.sentiment,
                    snippet: entry.content.substring(0, 100), intensity,
                });
                if (existing.momentos.length > 10) existing.momentos.shift();

                session.topics.set(topic, existing);
            }

            if (session.topics.size > MAX_TOPICS) {
                const sorted = Array.from(session.topics.entries())
                    .sort((a, b) => {
                        const sigA = a[1].significancia + a[1].count * 0.5;
                        const sigB = b[1].significancia + b[1].count * 0.5;
                        return sigB - sigA;
                    })
                    .slice(0, MAX_TOPICS);
                session.topics = new Map(sorted);
            }

            if (entry.entities.length >= 2) {
                this._detectTopicCombinations(session, entry);
            }
        }

        if (entry.role === 'usuario') {
            session.sentimentTrend.push(entry.sentiment);
            if (session.sentimentTrend.length > 20) session.sentimentTrend.shift();
            const narrator = this._getSentimentNarrator(sessionId);
            narrator.record(entry.sentiment, entry);
            this._detectInflection(session, entry);
        }

        if (entry.role === 'cerebro' && entry.emotion) {
            session.emotionalTrend.push(entry.emotion);
            if (session.emotionalTrend.length > 20) session.emotionalTrend.shift();
        }

        const contentMax = TUNING.chat?.maxMessageLength ?? 50000;

        this._pushPending(sessionId, {
            sessionId, timestamp: entry.timestamp, simTime: entry.simTime,
            role: entry.role,
            content: entry.content.substring(0, contentMax),
            intent: entry.intent, emotion: entry.emotion,
            sentiment: entry.sentiment,
            metadata: JSON.stringify({ entities: entry.entities }),
        });

        // [FIX BUG #5] Consolidación incremental
        this._maybeConsolidateIncremental(sessionId);

        this._maybeCleanupSessions();
    }

    // ============================================================
    // [FIX BUG #5] CONSOLIDACIÓN INCREMENTAL
    // ============================================================
    /**
     * Consolida la sesión hacia MemorySystem sin esperar al TTL
     * (2h) ni a un reset explícito.
     *
     * Condiciones de disparo (OR):
     *   · Delta de turnos desde la última consolidación ≥ 5
     *   · Delta de tiempo desde la última consolidación ≥ 10 min
     *
     * Y siempre requiere:
     *   · session.turnCount ≥ 3 (mínimo del SessionConsolidator._extract)
     *
     * Efecto: `memorySystem._pendingMemories.push(memory)` en cada
     * disparo. MemorySystem vaciará la cola en su próximo update().
     */
    _maybeConsolidateIncremental(sessionId) {
        const session = this.sessions.get(sessionId);
        if (!session) return false;

        if (session.turnCount < INCREMENTAL_CONSOLIDATION_MIN_TURNS) return false;

        const now = Date.now();
        const turnDelta = session.turnCount - (session._lastConsolidatedTurnCount || 0);
        const timeDelta = now - (session._lastIncrementalConsolidationAt || now);

        const turnTrigger = turnDelta >= INCREMENTAL_CONSOLIDATION_TURN_THRESHOLD;
        const timeTrigger = timeDelta >= INCREMENTAL_CONSOLIDATION_TIME_MS;

        if (!turnTrigger && !timeTrigger) return false;

        try {
            this._consolidateSession(session);
            session._lastIncrementalConsolidationAt = now;
            session._lastConsolidatedTurnCount = session.turnCount;
            session._incrementalConsolidationCount =
                (session._incrementalConsolidationCount || 0) + 1;
            this._incrementalConsolidations++;

            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `💬 Conversación consolidada incrementalmente ` +
                    `(session=${sessionId.slice(-8)}, turnos=${session.turnCount}, ` +
                    `delta=${turnDelta}, triggers: ${turnTrigger ? 'turnos' : ''}${turnTrigger && timeTrigger ? '+' : ''}${timeTrigger ? 'tiempo' : ''})`,
                    'system'
                );
            }

            return true;
        } catch (err) {
            this._incrementalConsolidationFailures++;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ Consolidación incremental falló: ${err.message}`,
                    'warning'
                );
            }
            return false;
        }
    }

    _computeTopicDepth(topic, entry, session) {
        const otherTopics = Array.from(session.topics.keys()).filter(t => t !== topic);
        let depth = 0;
        for (const other of otherTopics) {
            if (entry.content.includes(other)) depth += 0.2;
        }
        return Math.min(1, depth);
    }

    _detectTopicCombinations(session, entry) {
        const topics = entry.entities;
        if (topics.length < 2) return;

        if (!session._topicPairs) session._topicPairs = new Map();

        for (let i = 0; i < topics.length; i++) {
            for (let j = i + 1; j < topics.length; j++) {
                const pair = [topics[i], topics[j]].sort();
                const key = pair.join(' + ');
                const existing = session._topicPairs.get(key) || {
                    topics: pair, count: 0, sentimentSum: 0,
                    lastMention: 0, firstMention: 0,
                };
                existing.count++;
                existing.sentimentSum += entry.sentiment;
                existing.lastMention = entry.timestamp;
                if (!existing.firstMention) existing.firstMention = entry.timestamp;
                session._topicPairs.set(key, existing);
            }
        }

        if (session._topicPairs.size > 50) {
            const sorted = Array.from(session._topicPairs.entries())
                .sort((a, b) => b[1].count - a[1].count)
                .slice(0, 30);
            session._topicPairs = new Map(sorted);
        }
    }

    _detectInflection(session, entry) {
        const recent = session.sentimentTrend.slice(-5);
        if (recent.length < 3) return;

        const prevAvg = recent.slice(0, -1).reduce((s, x) => s + x, 0) / (recent.length - 1);
        const currValue = recent[recent.length - 1];
        const delta = currValue - prevAvg;

        if (Math.abs(delta) > 0.5) {
            if (!session._inflections) session._inflections = [];
            session._inflections.push({
                from: prevAvg, to: currValue, delta,
                intent: entry.intent, topic: entry.entities[0] || null,
                snippet: entry.content.substring(0, 100), at: entry.timestamp,
            });
            if (session._inflections.length > 20) session._inflections.shift();
        }
    }

    _pushPending(sessionId, payload) {
        if (!this._pendingMessages.has(sessionId)) {
            this._pendingMessages.set(sessionId, []);
        }
        const arr = this._pendingMessages.get(sessionId);
        arr.push(payload);
        if (arr.length > MAX_PENDING_PER_SESSION) {
            arr.splice(0, arr.length - MAX_PENDING_PER_SESSION);
        }
    }

    // ============================================================
    // [FIX 3.3.1] GET CONTEXT SIN SIDE EFFECT PREFERENTE
    // ============================================================
    getContext(sessionId = 'default') {
        let session = this.getSessionReadOnly(sessionId);
        if (!session) session = this.getSession(sessionId);

        const recentTurns = session.turns.slice(-20);

        let dominantTopic = null;
        let maxSignificance = 0;
        for (const [topic, data] of session.topics) {
            const sig = data.significancia + data.count * 0.5;
            if (sig > maxSignificance && (Date.now() - data.lastMention) < 1800000) {
                maxSignificance = sig;
                dominantTopic = topic;
            }
        }

        const significantTopics = Array.from(session.topics.entries())
            .filter(([, data]) => data.significancia > 1.0 && data.count < 5)
            .map(([topic, data]) => ({
                topic, significancia: data.significancia, count: data.count,
            }));

        const sentimentTrend = session.sentimentTrend.slice(-5);
        const avgSentiment = sentimentTrend.length > 0
            ? sentimentTrend.reduce((a, b) => a + b, 0) / sentimentTrend.length
            : 0;

        const narrator = this._getSentimentNarrator(sessionId);
        const sentimentNarrative = narrator.getNarrative();
        const recentInflections = session._inflections?.slice(-3) || [];

        const emotionCounts = {};
        for (const e of session.emotionalTrend) {
            emotionCounts[e] = (emotionCounts[e] || 0) + 1;
        }
        const dominantBrainEmotion = Object.entries(emotionCounts)
            .sort((a, b) => b[1] - a[1])[0]?.[0] || null;

        const lastUserTurn = [...session.turns].reverse().find(t => t.role === 'usuario');

        const topicPairs = Array.from((session._topicPairs || new Map()).entries())
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, 5)
            .map(([key, data]) => ({
                topics: data.topics, count: data.count,
                sentiment: data.count > 0 ? data.sentimentSum / data.count : 0,
            }));

        return {
            sessionId, turns: recentTurns, turnCount: session.turnCount,
            dominantTopic, dominantTopicCount: maxSignificance,
            significantTopics, avgSentiment, sentimentTrend,
            sentimentNarrative, recentInflections,
            dominantBrainEmotion,
            lastUserIntent: lastUserTurn?.intent || null,
            lastUserContent: lastUserTurn?.content || null,
            askedTopics: Array.from(session.askedTopics),
            topicPairs,
        };
    }

    getFullHistory(sessionId = 'default') {
        const session = this.getSession(sessionId);
        return session.turns.slice();
    }

    markAsked(sessionId, topic) {
        const session = this.getSession(sessionId);
        session.askedTopics.add(topic);
    }

    detectRepetition(sessionId, currentIntent) {
        const session = this.getSession(sessionId);
        const userTurns = session.turns.filter(t => t.role === 'usuario').slice(-5);
        if (userTurns.length < 2) return false;

        const matching = userTurns.filter(t => t.intent === currentIntent).length;
        const isRepeating = matching >= 3;

        if (!isRepeating) return { repeating: false };

        const type = this._classifyRepetition(userTurns, currentIntent);
        return { repeating: true, type, count: matching };
    }

    _classifyRepetition(turns, intent) {
        const relevant = turns.filter(t => t.intent === intent);
        if (relevant.length < 3) return 'unknown';

        const sentiments = relevant.map(t => t.sentiment || 0);
        const lengths = relevant.map(t => (t.content || '').length);

        const sentimentVariance = this._variance(sentiments);
        const lengthVariance = this._variance(lengths);

        if (sentimentVariance < 0.1 && lengthVariance < 100) return 'loop';

        const firstSentiment = Math.abs(sentiments[0]);
        const lastSentiment = Math.abs(sentiments[sentiments.length - 1]);
        if (lastSentiment > firstSentiment * 1.5) return 'escalating';

        const isNegative = sentiments.every(s => s < -0.2);
        const isShrinking = lengths[lengths.length - 1] < lengths[0] * 0.7;
        if (isNegative && isShrinking) return 'desperate';

        if (sentimentVariance > 0.2 || lengthVariance > 500) return 'insistent';

        return 'unknown';
    }

    _variance(arr) {
        if (arr.length < 2) return 0;
        const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
        return arr.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / arr.length;
    }

    getTopTopics(sessionId, n = 5) {
        const session = this.getSession(sessionId);
        return Array.from(session.topics.entries())
            .sort((a, b) => {
                const sigA = a[1].significancia + a[1].count * 0.5;
                const sigB = b[1].significancia + b[1].count * 0.5;
                return sigB - sigA;
            })
            .slice(0, n)
            .map(([topic, data]) => ({
                topic, count: data.count,
                sentiment: data.count > 0 ? data.sentimentSum / data.count : 0,
                significancia: data.significancia,
            }));
    }

    resetSession(sessionId) {
        if (!sessionId) return false;
        const existed = this.sessions.has(sessionId);

        if (existed) {
            const session = this.sessions.get(sessionId);
            if (session.turnCount >= 3) this._consolidateSession(session);
            this.sessions.delete(sessionId);
        }

        this._pendingMessages.delete(sessionId);
        this._topicWeavers.delete(sessionId);
        this._sentimentNarrators.delete(sessionId);

        return existed;
    }

    _consolidateSession(session) {
        const memory = this.sessionConsolidator.consolidate(session);
        if (!memory) return;

        const memorySystem = systemCore.modules.get('memory');
        if (memorySystem && memorySystem._pendingMemories) {
            memorySystem._pendingMemories.push(memory);
        }

        const ia = systemCore.internalAI;
        if (ia?.selfModel && memory.importancia > 0.6) {
            ia.selfModel.recordEvent(
                `conversación significativa: ${memory.contenido.substring(0, 100)}`
            );
        }

        if (systemCore.selfCore) {
            try {
                if (!systemCore.selfCore.selfState.narrative.events) {
                    systemCore.selfCore.selfState.narrative.events = [];
                }
                systemCore.selfCore.selfState.narrative.events.push({
                    type: 'session_consolidated',
                    data: {
                        sessionId: session.sessionId,
                        importance: memory.importancia,
                        summary: memory.contenido,
                    },
                    at: Date.now(),
                });
            } catch (_) {}
        }

        systemCore.dispatchEvent('session_consolidated', {
            sessionId: session.sessionId,
            importance: memory.importancia,
            at: Date.now(),
        });
    }

    drainPendingMessages(sessionId) {
        if (!sessionId) return [];
        if (!this._pendingMessages.has(sessionId)) return [];
        const arr = this._pendingMessages.get(sessionId);
        this._pendingMessages.set(sessionId, []);
        return arr;
    }

    drainAllPendingMessages() {
        const out = [];
        for (const arr of this._pendingMessages.values()) {
            for (const m of arr) out.push(m);
        }
        this._pendingMessages.clear();
        return out;
    }

    _maybeCleanupSessions() {
        const now = Date.now();
        if (now - this._lastCleanupAt < this._cleanupIntervalMs) return;
        this._lastCleanupAt = now;

        for (const [id, session] of this.sessions) {
            if (now - session.lastActivityAt > this._sessionTTL) {
                this._consolidateSession(session);
                this.sessions.delete(id);
                this._pendingMessages.delete(id);
                this._topicWeavers.delete(id);
                this._sentimentNarrators.delete(id);
            }
        }
    }

    getStats() {
        let totalTurns = 0;
        for (const s of this.sessions.values()) totalTurns += s.turnCount;

        let pending = 0;
        for (const arr of this._pendingMessages.values()) pending += arr.length;

        return {
            activeSessions: this.sessions.size,
            totalTurns, pendingMessages: pending,
            consolidations: this.sessionConsolidator.getStats().total,
            restored: this._restored,
            // [FIX BUG #5]
            incrementalConsolidations: this._incrementalConsolidations,
            incrementalConsolidationFailures: this._incrementalConsolidationFailures,
        };
    }

    reset() {
        this.sessions.clear();
        this._pendingMessages = new Map();
        this._topicWeavers.clear();
        this._sentimentNarrators.clear();
        this.sessionConsolidator.reset();
        this._restored = false;
        this._incrementalConsolidations = 0;
        this._incrementalConsolidationFailures = 0;
    }

    exportData() {
        const sessions = [];
        for (const [id, s] of this.sessions) {
            sessions.push({
                sessionId: id, turnCount: s.turnCount,
                topicsCount: s.topics.size,
                createdAt: s.createdAt, lastActivityAt: s.lastActivityAt,
                // [FIX BUG #5]
                lastConsolidatedTurnCount: s._lastConsolidatedTurnCount || 0,
                incrementalConsolidationCount: s._incrementalConsolidationCount || 0,
            });
        }
        return {
            sessions,
            consolidations: this.sessionConsolidator.getRecent(10),
            stats: this.getStats(),
        };
    }

    async persistTurn(sessionId, turn) {
        if (!sessionId || !turn) return false;
        if (!systemCore.database?.isInitialized) return false;

        const entry = {
            role: turn.role,
            content: turn.content || '',
            intent: turn.intent || null,
            sentiment: typeof turn.sentiment === 'number' ? turn.sentiment : 0,
            emotion: turn.emotion || null,
            entities: Array.isArray(turn.entities) ? turn.entities.slice(0, 8) : [],
            timestamp: Date.now(),
            simTime: systemCore.systemTime,
        };

        const message = {
            sessionId,
            timestamp: entry.timestamp,
            simTime: entry.simTime,
            role: entry.role,
            content: entry.content.substring(0, TUNING.chat?.maxMessageLength ?? 50000),
            intent: entry.intent,
            emotion: entry.emotion,
            sentiment: entry.sentiment,
            metadata: JSON.stringify({ entities: entry.entities }),
        };

        try {
            await systemCore.database.saveConversationBatch([message]);
            return true;
        } catch (err) {
            systemCore.logSystem(
                `Error persistiendo turno de ${sessionId}: ${err.message}`,
                'warning'
            );
            return false;
        }
    }

    getSessionInfo(sessionId) {
        if (!sessionId) return null;

        const session = this.sessions.get(sessionId);
        if (!session) {
            return { sessionId, exists: false, inMemory: false };
        }

        const topics = Array.from(session.topics.entries())
            .sort((a, b) => (b[1].significancia || 0) - (a[1].significancia || 0))
            .slice(0, 10)
            .map(([topic, data]) => ({
                topic, count: data.count,
                significancia: +((data.significancia || 0)).toFixed(2),
            }));

        return {
            sessionId, exists: true, inMemory: true,
            createdAt: session.createdAt,
            lastActivityAt: session.lastActivityAt,
            turnCount: session.turnCount,
            topicsCount: session.topics.size,
            topics,
            dominantTopic: this.getContext(sessionId).dominantTopic,
            avgSentiment: session.sentimentTrend.length > 0
                ? +(session.sentimentTrend.reduce((s, x) => s + x, 0) / session.sentimentTrend.length).toFixed(3)
                : 0,
            topicPairsCount: session._topicPairs?.size || 0,
            inflectionsCount: session._inflections?.length || 0,
            // [FIX BUG #5] Diagnóstico incremental
            incrementalConsolidation: {
                lastAt: session._lastIncrementalConsolidationAt || 0,
                lastConsolidatedTurnCount: session._lastConsolidatedTurnCount || 0,
                count: session._incrementalConsolidationCount || 0,
                turnThreshold: INCREMENTAL_CONSOLIDATION_TURN_THRESHOLD,
                timeThresholdMs: INCREMENTAL_CONSOLIDATION_TIME_MS,
            },
        };
    }

    async loadSessionFromDb(sessionId) {
        if (!sessionId) return false;
        if (this.sessions.has(sessionId)) return true;
        if (!systemCore.database?.isInitialized) return false;

        try {
            const dbTurns = await systemCore.database.getConversationHistory(sessionId, 1000);
            if (!dbTurns || dbTurns.length === 0) return false;

            const session = this._createSession(sessionId);
            const orderedTurns = dbTurns.reverse();

            const topicWeaver = this._getTopicWeaver(sessionId);
            const sentimentNarrator = this._getSentimentNarrator(sessionId);

            for (const turn of orderedTurns) {
                let entities = [];
                try {
                    const metadata = turn.metadata ? JSON.parse(turn.metadata) : {};
                    if (Array.isArray(metadata.entities)) entities = metadata.entities;
                } catch (_) {}

                const entry = {
                    role: turn.rol, content: turn.contenido || '',
                    intent: turn.intent || null,
                    sentiment: typeof turn.sentimiento === 'number' ? turn.sentimiento : 0,
                    emotion: turn.emocion || null, entities,
                    timestamp: turn.timestamp || Date.now(),
                    simTime: turn.sim_time || 0,
                    _restored: true,
                };

                session.turns.push(entry);
                session.turnCount++;
                session.createdAt = Math.min(session.createdAt, entry.timestamp);
                session.lastActivityAt = Math.max(session.lastActivityAt, entry.timestamp);

                if (entry.role === 'usuario' && entry.entities.length > 0) {
                    for (const topic of entry.entities) {
                        topicWeaver.add(topic, entry);
                        const existing = session.topics.get(topic) || {
                            count: 0, lastMention: 0, sentimentSum: 0,
                            significancia: 0, depth: 0, momentos: [],
                        };
                        existing.count++;
                        existing.lastMention = entry.timestamp;
                        existing.sentimentSum += entry.sentiment;

                        const intensity = Math.abs(entry.sentiment);
                        const length = entry.content.length;
                        existing.significancia += intensity * 0.5 + Math.min(1, length / 1000) * 0.3;

                        existing.momentos.push({
                            at: entry.timestamp, sentiment: entry.sentiment,
                            snippet: entry.content.substring(0, 100), intensity,
                        });
                        if (existing.momentos.length > 10) existing.momentos.shift();

                        session.topics.set(topic, existing);
                    }
                }

                if (entry.role === 'usuario') {
                    session.sentimentTrend.push(entry.sentiment);
                    if (session.sentimentTrend.length > 20) session.sentimentTrend.shift();
                    sentimentNarrator.record(entry.sentiment, entry);
                }
                if (entry.role === 'cerebro' && entry.emotion) {
                    session.emotionalTrend.push(entry.emotion);
                    if (session.emotionalTrend.length > 20) session.emotionalTrend.shift();
                }
            }

            if (session.turns.length > MAX_IN_MEMORY_TURNS) {
                session.turns = session.turns.slice(-MAX_IN_MEMORY_TURNS);
            }

            for (const entry of session.turns) {
                if (entry.role !== 'usuario') continue;
                if (entry.entities.length >= 2) this._detectTopicCombinations(session, entry);
                this._detectInflection(session, entry);
            }

            // [FIX BUG #5] Inicializar tracking incremental
            session._lastIncrementalConsolidationAt = Date.now();
            session._lastConsolidatedTurnCount = session.turnCount;

            this.sessions.set(sessionId, session);
            systemCore.logSystem(
                `💬 Sesión ${sessionId.slice(-8)} cargada bajo demanda: ${session.turnCount} turnos`
            );
            return true;
        } catch (err) {
            systemCore.logSystem(`Error cargando sesión ${sessionId}: ${err.message}`, 'warning');
            return false;
        }
    }
}

export const conversationManager = new ConversationManager();
