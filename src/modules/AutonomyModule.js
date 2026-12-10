// src/modules/AutonomyModule.js
// V1.0 — Autonomía conversacional por sesión.
//
// FILOSOFÍA:
//   El sistema escucha al usuario. Cuando el usuario dice algo con carga
//   (emoción fuerte, pregunta abierta, tema dominante) y luego SE CALLA,
//   el sistema se queda pensando en eso. Pasado un tiempo variable
//   (silencio + cooldown + probabilidad), decide hablar solo sobre lo
//   que el usuario dijo. SIEMPRE scoped a la sesión: nunca le habla a
//   la sesión B sobre algo que dijo la sesión A.
//
// DIFERENCIA CON InitiativeSystem:
//   · InitiativeSystem → presión interna global (narrativa, curiosidad...).
//   · AutonomyModule   → memoria conversacional de lo que el OTRO dijo,
//                        y silencio del usuario como disparador.
//
// CANALES DE SALIDA:
//   1. SSE por sesión: /api/autonomy/stream/:sessionId  (broadcaster).
//   2. Endpoint de pendientes: /api/autonomy/pending/:sessionId.
//   3. Historial: /api/autonomy/history/:sessionId.
//   4. Evento global `autonomy_spoken` con `sessionId`.
//
// CONTRATO SystemCore:
//   initialize, update, updateSlow, getState, exportData, importData,
//   reset, applyModulation, handleSituation, emergencyProtocol.

import { systemCore } from '../core/SystemCore.js';
import fs from 'node:fs';
import { tuning } from '../config/tuning.js';
import { toolDispatcher } from '../core/tools/ToolDispatcher.js';
import { toolIntentDetector } from '../core/tools/ToolIntentDetector.js';

// ============================================================
// CONSTANTES
// ============================================================
const SILENCE_MIN_MS = 3 * 60 * 1000;             // 3 min mínimo de silencio
const SILENCE_MAX_MS = 4 * 60 * 60 * 1000;        // 4 h máximo (después ya no)
const COOLDOWN_BETWEEN_SPEAKS_MS = 20 * 60 * 1000; // 20 min entre intervenciones
const MAX_AUTONOMOUS_PER_SILENCE = 3;             // tope por silencio
const CHECK_INTERVAL_MS = 30000;
const MIN_INTENSITY = 0.35;
const MIN_CONFIDENCE_TO_CONSIDER = 0.5;
const MAX_PENDING_THOUGHTS = 10;
const MAX_HISTORY_PER_SESSION = 5;
const AUTONOMY_SESSIONS_MAX = 50;
const MAX_LLM_ATTEMPTS_PER_TICK = 1;              // no bloquear el bucle

const VALID_SESSION_REGEX = /^[a-zA-Z0-9_\-:. ]{1,128}$/;

// ============================================================
// SESIÓN AUTÓNOMA
// ============================================================
class AutonomySessionState {
    constructor(sessionId) {
        this.sessionId = sessionId;
        this.lastUserMessageAt = 0;
        this.lastSpokenAt = 0;
        this.lastSilenceSpokenCount = 0;
        this.lastUserMessage = null;
        this.pendingThoughts = [];
        this.spokenHistory = [];
        this.spokenCount = 0;
        this.createdAt = Date.now();
    }

    addPendingThought(thought) {
        const existing = this.pendingThoughts.find(t =>
            t.about === thought.about && t.kind === thought.kind
        );
        if (existing) {
            existing.count = (existing.count || 1) + 1;
            existing.intensity = Math.max(existing.intensity || 0, thought.intensity || 0);
            existing.confidence = Math.max(existing.confidence || 0, thought.confidence || 0);
            existing.lastReinforcedAt = Date.now();
            return;
        }
        this.pendingThoughts.push(thought);
        if (this.pendingThoughts.length > MAX_PENDING_THOUGHTS) {
            this.pendingThoughts.shift();
        }
    }

    consumeThought(about, kind) {
        const idx = this.pendingThoughts.findIndex(t =>
            t.about === about && t.kind === kind
        );
        if (idx >= 0) return this.pendingThoughts.splice(idx, 1)[0];
        return null;
    }

    isSilentNow(now) {
        if (!this.lastUserMessageAt) return false;
        const idle = now - this.lastUserMessageAt;
        return idle >= SILENCE_MIN_MS && idle <= SILENCE_MAX_MS;
    }

    canSpeakNow(now) {
        if (now - this.lastSpokenAt < COOLDOWN_BETWEEN_SPEAKS_MS) return false;
        if (this.lastSilenceSpokenCount >= MAX_AUTONOMOUS_PER_SILENCE) return false;
        return true;
    }

    resetSilenceCounter() {
        this.lastSilenceSpokenCount = 0;
    }
}

// ============================================================
// AUTONOMY MODULE
// ============================================================
export class AutonomyModule {
    constructor() {
        this._sessions = new Map();
        this._initialized = false;
        this._lastCheckAt = 0;
        this._lastPersistAt = 0;
        this._persistIntervalMs = 120000;
        this._broadcaster = null;

        // [NEURO] Estado neuroquímico continuo
        this._neuro = {
            contactPressure: 0.0,
            noveltyPressure: 0.0,
            conflictPressure: 0.0,
            lastDecayAt: Date.now(),
            lastInitiativeAt: 0,
            initiativeCountToday: 0,
            dayStart: new Date().setHours(0, 0, 0, 0),
        };
        this._neuroCfg = {
            contactThreshold: 0.55,
            contactAccumPerMinSilence: 0.012,
            contactDecayPerMin: 0.008,
            noveltyAccumPerTick: 0.003,
            conflictAccumPerTick: 0.004,
            conflictDecayPerMin: 0.010,
            maxPerDay: 12,
            quietHours: [2, 5],
            cooldownAfterInitMs: 45 * 60 * 1000,
        };
        this._llmThisTick = 0;

        this.metrics = {
            userMessagesObserved: 0,
            thoughtsQueued: 0,
            thoughtsEnrichedByTool: 0,
            thoughtsConsumed: 0,
            thoughtsReconciled: 0,
            speakAttempts: 0,
            speakSuccess: 0,
            speakSkippedCooldown: 0,
            speakSkippedNoThought: 0,
            speakSkippedNotSilent: 0,
            speakSkippedRandom: 0,
            speakSkippedEmergency: 0,
            speakSkippedCalm: 0,
            speakSkippedCap: 0,
            llmReformulations: 0,
            llmFailures: 0,
            sessionsEvicted: 0,
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };
        // Restaurar checkpoint tras inicializar métricas (no antes)
        try { this._restoreCheckpoint(); } catch (_) {}
    }

    async initialize() {
        await this._restoreFromDatabase();

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        this._initialized = true;
        systemCore.logSystem(
            `💭 AutonomyModule V1.0 inicializado — ` +
            `silencio=${SILENCE_MIN_MS / 60000}-${SILENCE_MAX_MS / 3600000}h, ` +
            `cooldown=${COOLDOWN_BETWEEN_SPEAKS_MS / 60000}min, ` +
            `tope=${MAX_AUTONOMOUS_PER_SILENCE}/silencio, ` +
            `check=${CHECK_INTERVAL_MS / 1000}s, ` +
            `maxSessions=${AUTONOMY_SESSIONS_MAX}`
        );
    }

    setBroadcaster(fn) {
        this._broadcaster = typeof fn === 'function' ? fn : null;
    }

    // ============================================================
    // EVENTOS
    // ============================================================
    _onSystemEvent(event) {
        if (!event || !event.type) return;

        // Fuente principal: UserReasoner (tiene entities + análisis completo)
        if (event.type === 'user_message_reasoned' && event.data?.sessionId) {
            this._handleUserMessage({
                ...event.data,
                rawText: event.data.rawText || event.data.userMessage || event.data.message || null,
            }, 'reasoner');
            return;
        }

        // Fallback: server.js (por si Reasoner no dispara)
        if (event.type === 'user_message_integrated' && event.data?.sessionId) {
            const d = event.data;
            const st = this._sessions.get(d.sessionId);
            const recentlyUpdated = st && (Date.now() - st.lastUserMessageAt) < 2000;
            // [FIX-D] Solo saltar si la sesión ya tiene pensamiento pendiente (evita duplicados reales)
            const hasPending = st && Array.isArray(st.pendingThoughts) && st.pendingThoughts.length > 0;
            if (recentlyUpdated && hasPending) return;

            this._handleUserMessage({
                sessionId: d.sessionId,
                rawText: d.rawText || d.userMessage || d.message || null,   // [FIX-C]
                intent: d.intent,
                sentiment: d.sentiment,
                intensity: typeof d.intensity === 'number' ? d.intensity : 0.3,
                entities: Array.isArray(d.entities) ? d.entities : [],
                at: d.at || Date.now(),
                source: 'integrated',
            }, 'integrated');
        }
    }

    _handleUserMessage(data, source) {
        const sid = data.sessionId;
        if (!sid || !VALID_SESSION_REGEX.test(sid)) return;

        const state = this._getOrCreate(sid);
        state.lastUserMessageAt = data.at || Date.now();
        state.lastUserMessage = {
            intent: data.intent,
            sentiment: data.sentiment,
            at: data.at,
        };
        state.resetSilenceCounter();
        this.metrics.userMessagesObserved++;

        // Reconciliar: si el usuario ya cambió de tema/emoción, eliminar
        // pensamientos que ya no aplican.
        this._reconcilePendingThoughts(state, data);

        // [LEXPROBE-FIX] Declarar _lexProbe ANTES del if(thought)
        let _lexProbe = null;
        console.log('🔍 [LEXPROBE-DEBUG] entrando, rawText=', (data.rawText || '').slice(0, 60), '| env=', process.env.AUTONOMY_TOOL_USE);
        if (process.env.AUTONOMY_TOOL_USE !== 'false') {
            try {
                _lexProbe = toolIntentDetector.detect(
                    data.rawText || data.message || data.userMessage || '',
                    { source, context: { intent: data.intent || null } }
                );
                console.log('🔍 [LEXPROBE-DEBUG] probe=', JSON.stringify(_lexProbe));
            } catch (e) {
                console.log('🔍 [LEXPROBE-DEBUG] error=', e.message);
                this.metrics.detectErrors = (this.metrics.detectErrors || 0) + 1;
            }
        }

        // Formar un nuevo pensamiento si el mensaje lo merece
        const thought = this._extractThought(data);
        if (thought) {
            state.addPendingThought(thought);
            this.metrics.thoughtsQueued++;

            // Reusar el _lexProbe declarado arriba
            let shouldEnrich = (thought.kind === 'unanswered_question');
            if (!shouldEnrich && _lexProbe && _lexProbe.wantsTool && _lexProbe.urgency >= 0.45 && _lexProbe.toolName) {
                shouldEnrich = true;
            }
            if (shouldEnrich) {
                this._tryEnrichThoughtWithTool(thought, data).catch(() => {});
            }

            systemCore.dispatchEvent('autonomy_thought_queued', {
                sessionId: sid,
                kind: thought.kind,
                about: thought.about,
                intensity: thought.intensity,
                source,
                at: Date.now(),
            });
        }

        // [KG-AUTONOMY-FIX] Si el detector léxico detectó tool intent
        // (aunque no haya thought), emitir igualmente para que el KG lo ingiera.
        if (_lexProbe && _lexProbe.wantsTool && _lexProbe.urgency >= 0.45 && _lexProbe.toolName) {
            try {
                systemCore.dispatchEvent('autonomy_thought_queued', {
                    sessionId: sid,
                    kind: 'tool_intent_detected',
                    about: _lexProbe.toolName,
                    toolName: _lexProbe.toolName,
                    urgency: _lexProbe.urgency,
                    intensity: _lexProbe.urgency,
                    rawText: data.rawText || data.message || data.userMessage || '',
                    source,
                    at: Date.now(),
                });
                this.metrics.toolIntentEventsEmitted = (this.metrics.toolIntentEventsEmitted || 0) + 1;
            } catch (_) {}
        }
    }

    // ============================================================
    // [TOOLS-DETERMINISTIC v1.0] Autonomía usa tools sin LLM
    // ============================================================
    async _tryEnrichThoughtWithTool(thought, data) {
        try {
            const question = data.rawText || data.message || data.userMessage || thought.about || '';
            if (!question || question.length < 4) return;

            // 1) Hints del classifier (si vienen, prioridad)
            let hints = Array.isArray(data.toolHints) ? data.toolHints.slice() : [];

            // 2) Si no hay hints, detector léxico sobre el texto del pensamiento
            if (hints.length === 0 && process.env.AUTONOMY_TOOL_USE !== 'false') {
                const det = toolIntentDetector.detect(question, {
                    source: data.source || 'autonomy_module',
                    context: { intent: thought.about || data.intent || null },
                });
                if (det.wantsTool && det.urgency >= 0.45 && det.toolName) {
                    hints = [det.toolName];
                    // Enriquecer args si el detector los tiene y el classifier no
                    if (det.args && typeof det.args === 'object') {
                        data._detectedArgs = det.args;
                    }
                    data._detectorReason = det.reason;
                    data._detectorUrgency = det.urgency;
                }
            }

            if (hints.length === 0) return; // sin hints y sin detección → no tool

            const dispatch = await toolDispatcher.tryDispatch(question, { toolHints: hints }, {
                sessionId: data.sessionId || null,
                source: 'autonomy_module',
            });
            if (dispatch.used && dispatch.ok) {
                thought.toolResult = {
                    tool: dispatch.tool,
                    args: dispatch.args,
                    data: dispatch.result?.data ?? dispatch.result,
                    source: dispatch.result?._source || null,
                    trustTier: dispatch.result?.trustTier || 'unknown',
                    at: Date.now(),
                };
                this.metrics.thoughtsEnrichedByTool++;
                // [T.4b] Registrar última tool autónoma exitosa (observabilidad)
                this._lastToolUse = {
                    tool: dispatch.tool,
                    intent: thought.about || null,
                    kind: thought.kind || null,
                    ok: true,
                    at: Date.now(),
                    source: dispatch.result?._source || null,
                    trustTier: dispatch.result?.trustTier || 'unknown',
                };
                systemCore.dispatchEvent('autonomy_thought_enriched', {
                    sessionId: data.sessionId,
                    kind: thought.kind,
                    about: thought.about,
                    tool: dispatch.tool,
                    at: Date.now(),
                });
            }
        } catch (_) { /* fire-and-forget */ }
    }

    _reconcilePendingThoughts(state, data) {
        const newSentiment = data.sentiment || 0;
        const newIntent = data.intent || '';
        const newEntity = Array.isArray(data.entities) ? data.entities[0] : null;

        for (let i = state.pendingThoughts.length - 1; i >= 0; i--) {
            const t = state.pendingThoughts[i];
            if (t.kind !== 'emotional_statement') continue;

            const sameTopic = t.about === newIntent ||
                              (newEntity && t.about === newEntity);
            const oppositeSign = Math.sign(newSentiment) !== 0 &&
                                 Math.sign(newSentiment) !== Math.sign(t.intensity || 0);
            const strongNew = Math.abs(newSentiment) > 0.3;

            if (sameTopic && oppositeSign && strongNew) {
                state.pendingThoughts.splice(i, 1);
                this.metrics.thoughtsReconciled++;
            }
        }
    }

    _extractThought(data) {
        const sentiment = data.sentiment || 0;
        const intensity = data.intensity || 0;
        const intent = data.intent || '';
        const entities = Array.isArray(data.entities) ? data.entities : [];

        // Emoción fuerte → recordar
        if (Math.abs(sentiment) > MIN_INTENSITY || intensity > MIN_INTENSITY) {
            return {
                kind: 'emotional_statement',
                about: intent || entities[0] || 'algo que dijiste',
                intensity: Math.max(Math.abs(sentiment), intensity),
                confidence: Math.min(1, 0.5 + Math.abs(sentiment) * 0.5),
                at: Date.now(),
                count: 1,
            };
        }

        // Pregunta abierta → recordar para volver
        if (typeof intent === 'string' && intent.startsWith('pregunta_')) {
            return {
                kind: 'unanswered_question',
                about: intent.replace('pregunta_', ''),
                intensity: 0.4,
                confidence: 0.55,
                at: Date.now(),
                count: 1,
            };
        }

        // [FIX-B] Si el texto "quiere" una tool, crear pensamiento aunque
        // el intent no sea 'pregunta_*' ni haya emoción fuerte.
        // Esto permite autonomía real: "me pregunto qué tiempo hará" (intent=charla)
        // también genera pensamiento y dispara búsqueda.
        try {
            if (process.env.AUTONOMY_TOOL_USE !== 'false') {
                const raw = data.rawText || data.message || data.userMessage || '';
                if (raw && raw.length >= 4) {
                    const probe = toolIntentDetector.detect(raw, {
                        source: data.source || 'extract_thought',
                        context: { intent: intent || null },
                    });
                    if (probe.wantsTool && probe.urgency >= 0.45 && probe.toolName) {
                        return {
                            kind: 'unanswered_question',
                            about: intent || data.entities?.[0] || probe.toolName,
                            intensity: Math.max(0.4, probe.urgency * 0.8),
                            confidence: Math.max(0.55, probe.confidence * 0.85),
                            at: Date.now(),
                            count: 1,
                            _detectorHint: probe.toolName,
                            _detectorReason: probe.reason,
                        };
                    }
                }
            }
        } catch (_) { /* no-op */ }

        return null;
    }

    // ============================================================
    // GESTIÓN DE SESIONES
    // ============================================================
    _getOrCreate(sessionId) {
        if (!this._sessions.has(sessionId)) {
            if (this._sessions.size >= AUTONOMY_SESSIONS_MAX) {
                this._evictOldest();
            }
            this._sessions.set(sessionId, new AutonomySessionState(sessionId));
        }
        return this._sessions.get(sessionId);
    }

    _evictOldest() {
        let oldestId = null;
        let oldestAt = Infinity;
        for (const [id, s] of this._sessions) {
            if (s.lastUserMessageAt < oldestAt) {
                oldestAt = s.lastUserMessageAt;
                oldestId = id;
            }
        }
        if (oldestId) {
            this._sessions.delete(oldestId);
            this.metrics.sessionsEvicted++;
        }
    }

    // ============================================================
    // BUCLE
    // ============================================================
    update(input, deltaTime) {
        if (!this._initialized) return this.getState();

        const now = Date.now();
        if (now - this._lastCheckAt < CHECK_INTERVAL_MS) {
            return this.getState();
        }
        this._lastCheckAt = now;
        this._llmThisTick = 0;

        if (systemCore.systemState?.emergency) {
            this.metrics.speakSkippedEmergency++;
            return this.getState();
        }

        for (const [sessionId, state] of this._sessions) {
            this._maybeSpeakForSession(sessionId, state, now).catch((err) => {
                this._recordError(err, '_maybeSpeakForSession');
            });
        }

        return this.getState();
    }

    updateSlow() {
        this._maybePersist().catch(() => {});
    }

    async _maybeSpeakForSession(sessionId, state, now) {
        if (state.pendingThoughts.length === 0) {
            this.metrics.speakSkippedNoThought++;
            return;
        }

        if (!state.isSilentNow(now)) {
            this.metrics.speakSkippedNotSilent++;
            return;
        }

        if (!state.canSpeakNow(now)) {
            if (state.lastSilenceSpokenCount >= MAX_AUTONOMOUS_PER_SILENCE) {
                this.metrics.speakSkippedCap++;
            } else {
                this.metrics.speakSkippedCooldown++;
            }
            return;
        }

        // Seleccionar el pensamiento más fuerte
        const top = state.pendingThoughts.slice().sort((a, b) =>
            ((b.intensity || 0) * (b.confidence || 0)) -
            ((a.intensity || 0) * (a.confidence || 0))
        )[0];

        if (!top) return;

        const strength = Math.min(1, (top.intensity || 0) * (top.confidence || 0));
        const idleMs = now - state.lastUserMessageAt;
        const idleFactor = Math.min(1, idleMs / (30 * 60 * 1000));

        const probability = 0.15 + idleFactor * 0.35 + strength * 0.30;
        if (Math.random() > probability) {
            this.metrics.speakSkippedRandom++;
            return;
        }

        // En calma consolidada, subir el umbral
        if (systemCore.isConsolidatedCalmActive?.() && strength < 0.7) {
            this.metrics.speakSkippedCalm++;
            return;
        }

        // Limitar intentos LLM por tick (no bloquear)
        const useLLM = this._llmThisTick < MAX_LLM_ATTEMPTS_PER_TICK;
        const message = await this._composeMessage(sessionId, state, top, useLLM);

        if (!message || !message.text) return;

        this.metrics.speakAttempts++;
        if (useLLM && message.fromLLM) this._llmThisTick++;

        state.consumeThought(top.about, top.kind);
        this.metrics.thoughtsConsumed++;

        state.lastSpokenAt = now;
        state.spokenCount++;
        state.lastSilenceSpokenCount++;

        state.spokenHistory.push({
            text: message.text,
            about: top.about,
            kind: top.kind,
            emotion: message.emotion,
            at: now,
        });
        if (state.spokenHistory.length > MAX_HISTORY_PER_SESSION) {
            state.spokenHistory.shift();
        }

        // Emitir SSE por sesión
        if (this._broadcaster) {
            if (this._shouldInitiate()) {
                const action = this._chooseAction();
                this._neuro.lastInitiativeAt = Date.now();
                this._neuro.initiativeCountToday++;

                // Registrar la iniciativa como evento interno (para memoria/autoconciencia)
                try {
                    systemCore.selfCore?.recordEvent?.({
                        type: 'autonomous_initiative',
                        text: `Inicié conversación por mi cuenta (presión ${this._neuro.contactPressure.toFixed(2)})`,
                        ts: Date.now(),
                    });
                } catch (_) {}

                // Solo emitir al usuario si la acción es hablar; si es "journal", callar
                if (action === 'reach_out') {
                    try {
                        this._broadcaster({
                            type: 'autonomy_initiative',
                            action,
                            pressure: { ...this._neuro },
                            ts: Date.now(),
                        });
                    } catch (err) { this._recordError(err, 'broadcaster'); }
                }

                this._saveCheckpoint();
            }
        }

        this.metrics.speakSuccess++;

        // Evento global (para dashboards, SSE `yo`)
        systemCore.dispatchEvent('autonomy_spoken', {
            sessionId,
            text: message.text,
            about: top.about,
            kind: top.kind,
            emotion: message.emotion || 'neutral',
            fromLLM: !!message.fromLLM,
            at: now,
        });

        // Narrativa del SelfCore
        try {
            if (systemCore.selfCore) {
                if (!systemCore.selfCore.selfState.narrative.events) {
                    systemCore.selfCore.selfState.narrative.events = [];
                }
                systemCore.selfCore.selfState.narrative.events.push({
                    type: 'autonomy_spoken',
                    data: { sessionId, about: top.about, text: message.text },
                    at: now,
                });
                if (systemCore.selfCore.selfState.narrative.events.length > 500) {
                    systemCore.selfCore.selfState.narrative.events.shift();
                }
            }
        } catch (_) {}

        systemCore.logSystem(
            `💭 Autonomía: hablé a sesión ${sessionId.slice(-8)} ` +
            `sobre "${top.about}" (${top.kind}) — "${message.text.substring(0, 70)}"`
        );
    }

    // ============================================================
    // COMPOSICIÓN DEL MENSAJE
    // ============================================================
    async _composeMessage(sessionId, state, thought, useLLM) {
        const ctx = this._buildReformulationContext(sessionId, state, thought);
        const template = this._templateMessage(thought);

        if (useLLM) {
            const iv = systemCore.modules.get('internalVoice');
            if (iv && typeof iv.tryReformulate === 'function') {
                try {
                    const reform = await iv.tryReformulate({
                        kind: 'autonomy_followup',
                        template,
                        context: ctx,
                    });
                    if (reform && typeof reform === 'string' && reform.trim().length > 10) {
                        this.metrics.llmReformulations++;
                        return {
                            text: reform.trim(),
                            emotion: ctx.emotion,
                            fromLLM: true,
                        };
                    }
                } catch (err) {
                    this.metrics.llmFailures++;
                }
            }
        }

        return {
            text: template,
            emotion: ctx.emotion,
            fromLLM: false,
        };
    }

    // [T.3] Formatea toolResult.data en frase natural (no JSON crudo)
    _formatToolResultForSpeech(thought) {
        const tr = thought && thought.toolResult;
        if (!tr) return null;
        const d = tr.data;
        if (d == null) return null;
        const tool = tr.tool || '';

        try {
            if (tool === 'get_weather') {
                if (typeof d === 'object') {
                    const city = d.city || d.location || d.name || tr.args?.city || 'tu zona';
                    const temp = d.temp ?? d.temperature ?? d.tempC;
                    const desc = d.desc || d.description || d.condition || d.weather;
                    const parts = [];
                    if (temp != null) parts.push(`${Math.round(Number(temp))}°C`);
                    if (desc) parts.push(String(desc));
                    if (parts.length) return `${parts.join(', ')} en ${city}`;
                }
                if (typeof d === 'string') return d.slice(0, 200);
            }

            if (tool === 'get_news') {
                const items = Array.isArray(d) ? d : (Array.isArray(d?.articles) ? d.articles : null);
                if (items && items.length) {
                    const top = items.slice(0, 3).map(a => a.title || a.headline || a.name).filter(Boolean);
                    if (top.length) return `titulares: ${top.join('; ')}`;
                }
                if (typeof d === 'string') return d.slice(0, 200);
            }

            if (tool === 'web_search') {
                const first = Array.isArray(d?.results) ? d.results[0]
                            : Array.isArray(d) ? d[0]
                            : (typeof d === 'object' ? d : null);
                if (first) {
                    const title = first.title || first.name || '';
                    const snippet = first.snippet || first.description || first.text || '';
                    const src = first.source || first.url || tr.source || '';
                    const bits = [title, snippet].filter(Boolean).join(' — ');
                    if (bits) return src ? `${bits} (según ${src})` : bits;
                }
                if (typeof d === 'string') return d.slice(0, 200);
            }

            if (tool === 'calendar_list_events') {
                const events = Array.isArray(d) ? d : (Array.isArray(d?.events) ? d.events : null);
                if (events && events.length) {
                    const first = events[0];
                    const t = first.summary || first.title || first.name || 'un evento';
                    const when = first.start || first.startTime || first.when || '';
                    return when ? `${t} (${when})` : String(t);
                }
                if (events && events.length === 0) return 'no tienes eventos próximos';
            }

            // Fallback genérico: string o JSON corto
            if (typeof d === 'string') return d.slice(0, 200);
            return JSON.stringify(d).slice(0, 200);
        } catch (_) {
            return null;
        }
    }

    _templateMessage(thought) {
        const about = thought.about || 'eso';
        const templates = {
            emotional_statement: [
                `Mientras no hablábamos, seguí pensando en lo que dijiste sobre "${about}".`,
                `Me quedé dándole vueltas a lo que mencionaste sobre "${about}".`,
                `Sabes, no dejé de pensar en "${about}" desde nuestra última conversación.`,
                `Hay algo de lo que dijiste sobre "${about}" que no termina de irse.`,
            ],
            unanswered_question: thought.toolResult
                ? (() => {
                    const pretty = this._formatToolResultForSpeech(thought) || 'algo interesante';
                    const src = thought.toolResult.source || 'una fuente';
                    return [
                        `Estuve investigando sobre "${about}". Según ${src}: ${pretty}.`,
                        `Volví a tu pregunta sobre "${about}" y encontré esto: ${pretty}.`,
                    ];
                })()
                : [
                `Estuve pensando en tu pregunta sobre "${about}". Creo que merece más reflexión.`,
                `Tu pregunta sobre "${about}" no me dejó tranquilo.`,
                `Volví varias veces a lo que preguntaste sobre "${about}".`,
            ],
            default: [
                `Me quedé pensando en "${about}".`,
                `Hay algo de "${about}" que se quedó conmigo.`,
            ],
        };
        const list = templates[thought.kind] || templates.default;
        return list[Math.floor(Math.random() * list.length)];
    }

    _buildReformulationContext(sessionId, state, thought) {
        let recentMessages = [];
        try {
            const ur = systemCore.modules.get('userReasoner');
            const ctx = ur?.getSessionContext?.(sessionId);
            if (ctx?.recentMessages) {
                recentMessages = ctx.recentMessages.slice(-3);
            }
        } catch (_) {}

        let domEmo = 'neutral';
        try {
            const emo = systemCore.modules.get('emotional')?.getState?.() || {};
            let max = 0;
            for (const e of ['alegria', 'tristeza', 'miedo', 'ira', 'ansiedad',
                             'confianza', 'nostalgia', 'euforia']) {
                if ((emo[e] ?? 0) > max) { max = emo[e]; domEmo = e; }
            }
        } catch (_) {}

        return {
            sessionId,
            thought,
            recentMessages,
            emotion: domEmo,
            idleMinutes: Math.round((Date.now() - state.lastUserMessageAt) / 60000),
            toolResult: thought.toolResult || null,
            spokenCount: state.spokenCount,
            isCalmConsolidated: systemCore.isConsolidatedCalmActive?.() === true,
        };
    }

    // ============================================================
    // API PÚBLICA
    // ============================================================
    getPendingThoughts(sessionId) {
        const state = this._sessions.get(sessionId);
        if (!state) return [];
        return state.pendingThoughts.map(t => ({ ...t }));
    }

    getSpokenHistory(sessionId) {
        const state = this._sessions.get(sessionId);
        if (!state) return [];
        return state.spokenHistory.slice();
    }

    /**
     * Consumir el último pensamiento pendiente (para inyectar en la
     * próxima respuesta del chat si el usuario vuelve). Retorna null
     * si no hay nada relevante.
     */
    consumeMostRelevantThought(sessionId) {
        const state = this._sessions.get(sessionId);
        if (!state || state.pendingThoughts.length === 0) return null;

        const top = state.pendingThoughts.slice().sort((a, b) =>
            ((b.intensity || 0) * (b.confidence || 0)) -
            ((a.intensity || 0) * (a.confidence || 0))
        )[0];

        return state.consumeThought(top.about, top.kind);
    }

    listSessions() {
        return [...this._sessions.entries()].map(([id, s]) => ({
            sessionId: id,
            lastUserMessageAt: s.lastUserMessageAt,
            idleMinutes: s.lastUserMessageAt
                ? Math.round((Date.now() - s.lastUserMessageAt) / 60000)
                : null,
            pendingThoughts: s.pendingThoughts.length,
            spokenCount: s.spokenCount,
            lastSpokenAt: s.lastSpokenAt,
            lastSilenceSpokenCount: s.lastSilenceSpokenCount,
            recentlySpoken: s.spokenHistory.slice(-1)[0] || null,
        }));
    }

    // ============================================================
    // PERSISTENCIA
    // ============================================================
    async _maybePersist() {
        const now = Date.now();
        if (now - this._lastPersistAt < this._persistIntervalMs) return;
        this._lastPersistAt = now;

        try {
            const db = systemCore.database;
            if (!db?.isInitialized || typeof db.saveSnapshot !== 'function') return;

            const payload = {
                sessions: [...this._sessions.entries()].map(([id, s]) => ({
                    sessionId: id,
                    lastUserMessageAt: s.lastUserMessageAt,
                    lastSpokenAt: s.lastSpokenAt,
                    lastSilenceSpokenCount: s.lastSilenceSpokenCount,
                    pendingThoughts: s.pendingThoughts,
                    spokenHistory: s.spokenHistory,
                    spokenCount: s.spokenCount,
                    createdAt: s.createdAt,
                })),
                metrics: { ...this.metrics },
                savedAt: now,
            };

            await db.saveSnapshot('autonomy_state', JSON.stringify(payload), {
                timestamp: now,
                simTime: systemCore.systemTime,
                metadata: {
                    sessionsCount: this._sessions.size,
                    pendingTotal: [...this._sessions.values()]
                        .reduce((s, v) => s + v.pendingThoughts.length, 0),
                },
            });
        } catch (_) {}
    }

    async _restoreFromDatabase() {
        try {
            const db = systemCore.database;
            if (!db?.isInitialized || typeof db.getLatestSnapshot !== 'function') return;

            const snap = await db.getLatestSnapshot('autonomy_state');
            if (!snap?.payload) return;

            const data = JSON.parse(snap.payload);

            if (Array.isArray(data.sessions)) {
                for (const raw of data.sessions) {
                    if (!raw?.sessionId) continue;
                    const st = new AutonomySessionState(raw.sessionId);
                    st.lastUserMessageAt = raw.lastUserMessageAt || 0;
                    st.lastSpokenAt = raw.lastSpokenAt || 0;
                    st.lastSilenceSpokenCount = raw.lastSilenceSpokenCount || 0;
                    st.pendingThoughts = Array.isArray(raw.pendingThoughts)
                        ? raw.pendingThoughts.slice(-MAX_PENDING_THOUGHTS)
                        : [];
                    st.spokenHistory = Array.isArray(raw.spokenHistory)
                        ? raw.spokenHistory.slice(-MAX_HISTORY_PER_SESSION)
                        : [];
                    st.spokenCount = raw.spokenCount || 0;
                    st.createdAt = raw.createdAt || Date.now();
                    this._sessions.set(st.sessionId, st);
                }
            }

            if (data.metrics) {
                this.metrics = { ...this.metrics, ...data.metrics };
            }

            systemCore.logSystem(
                `💾 AutonomyModule restaurado: ${this._sessions.size} sesiones`,
                'system'
            );
        } catch (_) {}
    }

    // ============================================================
    // ESTADO
    // ============================================================
    getState() {
        const sessions = this.listSessions();
        const totalPending = [...this._sessions.values()]
            .reduce((s, v) => s + v.pendingThoughts.length, 0);

        return {
            initialized: this._initialized,
            sessionsCount: this._sessions.size,
            maxSessions: AUTONOMY_SESSIONS_MAX,
            totalPendingThoughts: totalPending,
            broadcasterWired: !!this._broadcaster,
            config: {
                silenceMinMs: SILENCE_MIN_MS,
                silenceMaxMs: SILENCE_MAX_MS,
                cooldownMs: COOLDOWN_BETWEEN_SPEAKS_MS,
                maxPerSilence: MAX_AUTONOMOUS_PER_SILENCE,
                checkIntervalMs: CHECK_INTERVAL_MS,
            },
            sessions: sessions.slice(0, 20),
            metrics: { ...this.metrics },
            // [T.4b] Observabilidad de tools autónomas
            lastToolUse: this._lastToolUse || null,
            toolUseEnabled: process.env.AUTONOMY_TOOL_USE !== 'false',
            toolIntentDetector: (() => {
                try { return toolIntentDetector.getState(); } catch (_) { return null; }
            })(),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            sessionsFull: [...this._sessions.entries()].map(([id, s]) => ({
                sessionId: id,
                lastUserMessageAt: s.lastUserMessageAt,
                lastSpokenAt: s.lastSpokenAt,
                lastSilenceSpokenCount: s.lastSilenceSpokenCount,
                pendingThoughts: s.pendingThoughts,
                spokenHistory: s.spokenHistory,
                spokenCount: s.spokenCount,
                createdAt: s.createdAt,
            })),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.sessionsFull)) {
                this._sessions.clear();
                for (const raw of data.sessionsFull) {
                    if (!raw?.sessionId) continue;
                    const st = new AutonomySessionState(raw.sessionId);
                    st.lastUserMessageAt = raw.lastUserMessageAt || 0;
                    st.lastSpokenAt = raw.lastSpokenAt || 0;
                    st.lastSilenceSpokenCount = raw.lastSilenceSpokenCount || 0;
                    st.pendingThoughts = Array.isArray(raw.pendingThoughts)
                        ? raw.pendingThoughts.slice(-MAX_PENDING_THOUGHTS)
                        : [];
                    st.spokenHistory = Array.isArray(raw.spokenHistory)
                        ? raw.spokenHistory.slice(-MAX_HISTORY_PER_SESSION)
                        : [];
                    st.spokenCount = raw.spokenCount || 0;
                    st.createdAt = raw.createdAt || Date.now();
                    this._sessions.set(st.sessionId, st);
                }
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this._sessions.clear();
        this._lastCheckAt = 0;
        this._lastPersistAt = 0;
        this._llmThisTick = 0;
        this.metrics = {
            userMessagesObserved: 0,
            thoughtsQueued: 0,
            thoughtsEnrichedByTool: 0,
            thoughtsConsumed: 0,
            thoughtsReconciled: 0,
            speakAttempts: 0,
            speakSuccess: 0,
            speakSkippedCooldown: 0,
            speakSkippedNoThought: 0,
            speakSkippedNotSilent: 0,
            speakSkippedRandom: 0,
            speakSkippedEmergency: 0,
            speakSkippedCalm: 0,
            speakSkippedCap: 0,
            llmReformulations: 0,
            llmFailures: 0,
            sessionsEvicted: 0,
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };
    }

    _recordError(err, ctx) {
        this.metrics.errors++;
        this.metrics.lastErrorAt = Date.now();
        this.metrics.lastErrorMessage = `${ctx}: ${err?.message || String(err)}`;
    }

    // [NEURO] Decaimiento autónomo y acumulación por eventos internos
    _tickNeuro(dtMs) {
        const n = this._neuro;
        const cfg = this._neuroCfg;
        const dtMin = dtMs / 60000;

        n.contactPressure   = Math.max(0, n.contactPressure   - cfg.contactDecayPerMin   * dtMin);
        n.conflictPressure  = Math.max(0, n.conflictPressure  - cfg.conflictDecayPerMin  * dtMin);
        n.noveltyPressure   = Math.max(0, n.noveltyPressure   - 0.005 * dtMin);

        let maxSilenceMin = 0;
        const now = Date.now();
        for (const s of this._sessions.values()) {
            if (s.lastUserMessageAt > 0) {
                const sil = (now - s.lastUserMessageAt) / 60000;
                if (sil > maxSilenceMin) maxSilenceMin = sil;
            }
        }
        if (maxSilenceMin > 0) {
            n.contactPressure += cfg.contactAccumPerMinSilence * Math.min(maxSilenceMin, 240) * dtMin / 60;
        }

        try {
            const ss = systemCore.selfCore?.selfState || systemCore.selfCore?.getState?.() || {};
            const tension = Number(ss.tension || ss.conflict || 0);
            const incoherences = Array.isArray(ss.narrative?.incoherences) ? ss.narrative.incoherences.length : 0;
            if (tension > 0.6 || incoherences > 0) {
                n.conflictPressure += cfg.conflictAccumPerTick * dtMin;
            }
        } catch (_) {}

        try {
            const bb = systemCore.modules?.get?.('blackboardObserver');
            const bs = bb?.getState?.();
            if (bs && (bs.insights === 0 || bs.stagnation)) {
                n.noveltyPressure += cfg.noveltyAccumPerTick * dtMin;
            }
        } catch (_) {}

        n.contactPressure  = Math.min(1, n.contactPressure);
        n.conflictPressure = Math.min(1, n.conflictPressure);
        n.noveltyPressure  = Math.min(1, n.noveltyPressure);
        n.lastDecayAt = now;
    }

    _shouldInitiate() {
        const n = this._neuro;
        const cfg = this._neuroCfg;
        const now = Date.now();
        if (now - n.lastInitiativeAt < cfg.cooldownAfterInitMs) return false;
        const hour = new Date(now).getHours();
        if (hour >= cfg.quietHours[0] && hour < cfg.quietHours[1]) return false;
        const todayStart = new Date().setHours(0, 0, 0, 0);
        if (todayStart !== n.dayStart) { n.dayStart = todayStart; n.initiativeCountToday = 0; }
        if (n.initiativeCountToday >= cfg.maxPerDay) return false;
        return n.contactPressure >= cfg.contactThreshold;
    }

    _chooseAction() {
        const n = this._neuro;
        if (n.contactPressure >= n.conflictPressure &&
            n.contactPressure >= n.noveltyPressure)   return 'reach_out';
        if (n.conflictPressure >= n.noveltyPressure)  return 'journal';
        return 'journal';
    }

    _saveCheckpoint() {
        try {
                        const path = '/app/exports/autonomy-state.json';
            const payload = {
                neuro: this._neuro,
                sessions: [...this._sessions.entries()].map(([id, s]) => ({
                    sessionId: id,
                    lastUserMessageAt: s.lastUserMessageAt,
                    lastSpokenAt: s.lastSpokenAt,
                    spokenCount: s.spokenCount,
                    pendingThoughts: s.pendingThoughts?.slice(-3) || [],
                })),
                savedAt: Date.now(),
            };
            fs.writeFileSync(path + '.tmp', JSON.stringify(payload));
            fs.renameSync(path + '.tmp', path);
        } catch (err) {
            this._recordError(err, 'saveCheckpoint');
        }
    }

    _restoreCheckpoint() {
        try {
                        const path = '/app/exports/autonomy-state.json';
            if (!fs.existsSync(path)) return;
            const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
            if (raw.neuro) this._neuro = { ...this._neuro, ...raw.neuro };
            if (Array.isArray(raw.sessions)) {
                for (const s of raw.sessions) {
                    if (s?.sessionId) {
                        const st = new AutonomySessionState(s.sessionId);
                        st.lastUserMessageAt = s.lastUserMessageAt || 0;
                        st.lastSpokenAt = s.lastSpokenAt || 0;
                        st.spokenCount = s.spokenCount || 0;
                        st.pendingThoughts = Array.isArray(s.pendingThoughts) ? s.pendingThoughts : [];
                        this._sessions.set(s.sessionId, st);
                    }
                }
            }
            console.log(`💭 AutonomyModule checkpoint restaurado: ${this._sessions.size} sesiones`);
        } catch (err) {
            this._recordError(err, 'restoreCheckpoint');
        }
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        // En emergencia, no hacemos nada destructivo: los pensamientos
        // pendientes y el historial son contexto valioso. Solo frenamos
        // el intento de hablar (ver update()).
    }
}

// ============================================================
// SINGLETON + REGISTRO DIFERIDO
// ============================================================
const autonomyModuleInstance = new AutonomyModule();

import('../core/SystemCore.js')
    .then(({ systemCore: core }) => {
        try {
            core.registerModule('autonomy', autonomyModuleInstance);
        } catch (err) {
            console.error('⚠️ No se pudo registrar autonomy:', err?.message || err);
        }
    })
    .catch((err) => {
        console.error('⚠️ No se pudo importar SystemCore para autonomy:', err?.message || err);
    });

export { autonomyModuleInstance as autonomy };
export default autonomyModuleInstance;
