// src/reasoning/CognitiveComposer.js
// ============================================================
// COGNITIVE COMPOSER — El motor del pensamiento
// ============================================================
// V1.3 — DEADLOCK SAL ROTO (P0.1) + anti-repetición por TIPO/TEMA.
//
// CAMBIOS V1.3 (FIX CRÍTICO P0.1 — DEADLOCK DE SAL):
//   - [FIX CRÍTICO] `_extractFromSALRules(ctx)` YA NO retorna early
//     cuando `sal.rules.size === 0`. Antes:
//       if (!sal.rules || sal.rules.size === 0) return [];
//     Esto contribuía al deadlock: sin reglas → sin proposiciones →
//     sin pensamientos → sin señales de feedback para que SAL
//     supiera que debía generar reglas. Ahora `_extractFromSALRules`
//     llama a `sal.applyRules()` siempre. Si no hay reglas, devuelve
//     `[]` de forma natural (applyRules devuelve []). Si hay reglas,
//     las convierte en proposiciones RULE_DERIVED.
//   - [FIX] Nuevo métrica `metrics.salRulePropositionsEmpty` para
//     contar ciclos donde `applyRules()` devolvió [] (esperado al
//     principio, no error).
//
// CAMBIOS V1.2 (conservados):
//   - Anti-repetición por TIPO (TTL variable según persistencia).
//   - Anti-repetición por TEMA (_themeMuteTracker).
//   - HIGH_PERSISTENCE_TYPES con TTL de 1 hora.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';
import {
    THOUGHT_TYPES,
    getAllThoughtTypes,
    getThoughtSchema,
    verbalizeWithTemplate,
} from './ThoughtSchema.js';
import { narrativeLLMService } from '../ai/NarrativeLLMService.js';

const DEFAULT_LLM_PRIORITY_THRESHOLD = 0.65;
const DEDUP_WINDOW_MS = 300000;  // 5 min para proposiciones efímeras
const HIGH_PERSISTENCE_DEDUP_MS = 3600000; // 1h para proposiciones de estado
const RECENT_MAX = 200;

// ============================================================
// TIPOS DE ALTA PERSISTENCIA
// ============================================================
const HIGH_PERSISTENCE_TYPES = new Set([
    'MOTIVATIONAL_PULL',
    'EMOTIONAL_WAVE',
    'METABOLIC_NOTICE',
    'BODY_NOTICE',
    'CURIOSITY',
    'PLAN_STATUS',
    'IDENTITY_DOUBT',
    'STAKE_THREAT',
    'RULE_DERIVED',
]);

// ============================================================
// THEME MUTING
// ============================================================
const MAX_SAME_THEME_PER_HOUR = 3;
const THEME_TRACKER_TTL_MS = 3600000;

function _clamp01(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(1, v));
}

function _safeGet(moduleName) {
    try { return systemCore.modules.get(moduleName) || null; }
    catch (_) { return null; }
}

function _safeState(moduleName) {
    try {
        const m = _safeGet(moduleName);
        return m?.getState?.() || null;
    } catch (_) { return null; }
}

export class CognitiveComposer {
    constructor() {
        this.recentPropositions = [];
        this.recentThoughts = [];

        this._themeMuteTracker = new Map();

        this.metrics = {
            totalCycles: 0,
            propositionsExtracted: 0,
            propositionsDeduped: 0,
            thoughtsComposed: 0,
            thoughtsViaLLM: 0,
            thoughtsViaTemplate: 0,
            thoughtsViaFallback: 0,
            llmTimeout: 0,
            llmFailed: 0,
            llmBudgetDenied: 0,
            propositionsMutedByTheme: 0,
            highPersistenceDedups: 0,
            themeTrackerCleanups: 0,
            salRulePropositionsExtracted: 0,
            salRulesApplied: 0,
            // [FIX V1.3] Contador de ciclos sin consecuencias SAL
            salRulePropositionsEmpty: 0,
        };

        this.config = {
            llmPriorityThreshold: tuning(
                'cognitiveComposer.llmPriorityThreshold',
                DEFAULT_LLM_PRIORITY_THRESHOLD
            ),
            llmTimeoutMs: tuning(
                'cognitiveComposer.llmTimeoutMs',
                12000
            ),
            maxPropositionsPerCycle: tuning(
                'cognitiveComposer.maxPropositionsPerCycle',
                8
            ),
            useLLM: tuning(
                'cognitiveComposer.useLLM',
                true
            ),
        };

        this._initialized = false;
        this._lastThemeCleanupAt = 0;
    }

    async initialize() {
        this._initialized = true;
        systemCore.logSystem(
            '🧠 CognitiveComposer V1.3 inicializado ' +
            '(DEADLOCK SAL ROTO + anti-repetición por tipo + tema)'
        );
    }

    // ============================================================
    // API PRINCIPAL
    // ============================================================

    async think(input = null) {
        if (!this._initialized) {
            console.warn('⚠️ CognitiveComposer.think() llamado sin inicializar');
            return null;
        }

        this.metrics.totalCycles++;

        try {
            const ctx = this.gatherContext(input);
            if (!ctx) return null;

            // [VOLICIÓN] Si hay tema forzado, inyectarlo como proposición
            if (input?._volitionTopic) {
                ctx._volitionTopic = input._volitionTopic;
            }

            let propositions = this.extractPropositions(ctx);
            this.metrics.propositionsExtracted += propositions.length;

            // [VOLICIÓN] Añadir proposición forzada al principio
            if (ctx._volitionTopic) {
                propositions.unshift({
                    type: 'volition',
                    topic: ctx._volitionTopic,
                    _priority: 0.95,
                    _verbalizerHint: 'either',
                    _computedAt: Date.now(),
                    _isVolitional: true,
                });
            }

            if (propositions.length === 0) return null;

            const before = propositions.length;
            propositions = this._deduplicate(propositions);
            this.metrics.propositionsDeduped += (before - propositions.length);

            if (propositions.length === 0) return null;

            propositions = this._scorePropositions(propositions, ctx);
            propositions = propositions.slice(0, this.config.maxPropositionsPerCycle);

            const composed = await this.composeThought(propositions[0], ctx);
            if (!composed) return null;

            this._recordProposition(propositions[0]);
            this._recordThought(composed);

            this.metrics.thoughtsComposed++;

            return composed;

        } catch (err) {
            console.error('❌ CognitiveComposer.think() error:', err.message);
            return null;
        }
    }

    peek(input = null) {
        const ctx = this.gatherContext(input);
        if (!ctx) return { context: null, propositions: [] };
        const propositions = this.extractPropositions(ctx);
        const scored = this._scorePropositions(propositions, ctx);
        return { context: this._summarizeContext(ctx), propositions: scored };
    }

    // ============================================================
    // 1. GATHER CONTEXT
    // ============================================================

    gatherContext(input = null) {
        try {
            const sys = input?._system || {
                stability: systemCore.systemState?.stability ?? 0.8,
                consciousness: systemCore.systemState?.consciousnessLevel ?? 0.3,
                arousal: systemCore.systemState?.arousal ?? 0.5,
                emergency: systemCore.systemState?.emergency ?? false,
            };

            if (sys.emergency) return null;

            const emotional = input?.emotional || _safeState('emotional') || {};
            const cognitive = input?.cognitive || _safeState('cognitive') || {};
            const biochemical = input?.biochemical || _safeState('biochemical') || {};
            const motivation = input?.motivation?.state
                || input?.motivation
                || _safeState('motivation')?.state
                || {};
            const bodySchema = _safeState('bodySchema') || {};
            const predictive = _safeState('predictive') || {};
            const stakes = _safeGet('stakes');
            const coreValues = _safeGet('coreValues');
            const coherencePressure = _safeState('coherencePressure') || {};
            const identityInference = _safeState('identityInference') || {};
            const regretSystem = _safeState('regretSystem') || {};
            const selfOpacity = _safeState('selfOpacity') || {};
            const metabolism = _safeState('metabolism') || {};
            const HP = _safeState('HP') || {};
            const CWM = _safeState('CWM') || {};
            const AR = _safeState('AR') || {};
            const SAL = _safeState('SAL') || {};
            const WM2 = _safeState('WM2') || {};
            const continuity = _safeState('continuity') || {};

            const attention = systemCore.internalAI?.attention || 'algo';
            const recentThoughts = systemCore.internalAI?.monologue?.getRecent?.(3) || [];

            return {
                at: Date.now(),
                sys,
                emotional,
                cognitive,
                biochemical,
                motivation,
                bodySchema,
                predictive,
                stakes,
                coreValues,
                coherencePressure,
                identityInference,
                regretSystem,
                selfOpacity,
                metabolism,
                HP,
                CWM,
                AR,
                SAL,
                WM2,
                continuity,
                attention,
                recentThoughts,
                simTime: systemCore.systemTime ?? 0,
            };
        } catch (err) {
            console.error('❌ gatherContext error:', err.message);
            return null;
        }
    }

    _summarizeContext(ctx) {
        if (!ctx) return null;
        return {
            at: ctx.at,
            simTime: ctx.simTime,
            emergency: ctx.sys?.emergency,
            mood: ctx.emotional?.humor,
            arousal: ctx.sys?.arousal,
            attention: ctx.attention,
            budget: ctx.metabolism?.budget,
            stakePressure: ctx.stakes?.getGlobalPressure?.() ?? 0,
            coherencePressure: ctx.coherencePressure?.pressureLevel ?? 0,
        };
    }

    // ============================================================
    // 2. EXTRACT PROPOSITIONS
    // ============================================================

    extractPropositions(ctx) {
        if (!ctx) return [];

        const propositions = [];
        const types = getAllThoughtTypes();

        for (const schema of types) {
            try {
                if (typeof schema.condition !== 'function') continue;
                if (!schema.condition(ctx)) continue;

                if (typeof schema.structure !== 'function') continue;
                const structure = schema.structure(ctx);
                if (!structure || !structure.type) continue;

                const priority = typeof schema.priority === 'function'
                    ? _clamp01(schema.priority(ctx))
                    : 0.5;

                structure._priority = priority;
                structure._verbalizerHint = schema.verbalizerHint || 'either';
                structure._computedAt = Date.now();

                propositions.push(structure);

            } catch (err) {
                if (process.env.VERBOSE_LOGS === 'true') {
                    console.warn(`⚠️ extractPropositions: ${schema.name} falló:`, err.message);
                }
            }
        }

        // ============================================================
        // [FIX V1.3] Proposiciones derivadas de reglas SAL
        // Ahora se invoca SIEMPRE (antes había un check interno en
        // _extractFromSALRules que lo bloqueaba cuando no había reglas).
        // ============================================================
        try {
            const rulePropositions = this._extractFromSALRules(ctx);
            propositions.push(...rulePropositions);
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn('⚠️ extractPropositions SAL rules:', err.message);
            }
        }

        return propositions;
    }

    // ============================================================
    // [FIX V1.3] EXTRACT FROM SAL RULES — SIN EARLY RETURN
    // ============================================================
    /**
     * Aplica las reglas de SAL al contexto actual.
     *
     * CAMBIO CRÍTICO: ya NO retorna early cuando `sal.rules.size === 0`.
     * Antes:
     *   if (!sal.rules || sal.rules.size === 0) return [];
     *
     * Eso contribuía al deadlock. Ahora siempre llamamos a
     * `sal.applyRules(facts)`. Si no hay reglas, devuelve [] (esperado).
     * Si hay reglas, las convierte en proposiciones RULE_DERIVED que
     * el composer puede verbalizar.
     *
     * La razón por la que el check era contraproducente: si una regla
     * existía pero el check decía "0 reglas → no intentes", nunca se
     * aplicaba. Los contadores de SAL (applyRulesCalls=0) lo confirman.
     */
    _extractFromSALRules(ctx) {
        const sal = _safeGet('SAL');
        if (!sal || !sal.applyRules) return [];

        // [FIX V1.3] SIN check de sal.rules.size
        const facts = this._buildFactsFromContext(ctx);
        if (facts.length === 0) return [];

        let consequences;
        try {
            consequences = sal.applyRules(facts);
        } catch (err) {
            return [];
        }

        if (!Array.isArray(consequences) || consequences.length === 0) {
            // Ciclo sin consecuencias: es normal al principio (rules.size=0).
            // No es un error, pero lo contamos para diagnóstico.
            this.metrics.salRulePropositionsEmpty++;
            return [];
        }

        this.metrics.salRulesApplied += consequences.length;

        const out = [];
        for (const c of consequences.slice(0, 3)) {
            try {
                const antName = Array.isArray(c.antecedent)
                    ? c.antecedent.join('+')
                    : String(c.antecedent || '');

                const consName = Array.isArray(c.consequent)
                    ? c.consequent.join('+')
                    : String(c.consequent || '');

                if (!antName || !consName) continue;

                out.push({
                    type: 'RULE_DERIVED',
                    subject: antName,
                    relation: 'implica',
                    object: consName,
                    confidence: _clamp01(c.confidence ?? 0.5),
                    evidence: [
                        `regla:${c.ruleId || 'unknown'}`,
                        `confianza:${(c.confidence ?? 0.5).toFixed(2)}`,
                    ],
                    _priority: _clamp01(0.5 + (c.confidence ?? 0.5) * 0.3),
                    _verbalizerHint: 'either',
                    _computedAt: Date.now(),
                    _ruleId: c.ruleId,
                    _fromSAL: true,
                });
                this.metrics.salRulePropositionsExtracted++;
            } catch (_) {}
        }

        return out;
    }

    _buildFactsFromContext(ctx) {
        const facts = [];

        const bio = ctx.biochemical || {};
        const emo = ctx.emotional || {};
        const cog = ctx.cognitive || {};
        const mot = ctx.motivation || {};

        if ((bio.cortisol ?? 0) > 70) facts.push('cortisol_alto');
        if ((bio.cortisol ?? 0) < 30) facts.push('cortisol_bajo');
        if ((bio.energia ?? 100) < 30) facts.push('energia_baja');
        if ((bio.energia ?? 100) > 70) facts.push('energia_alta');
        if ((bio.dopamina ?? 50) > 70) facts.push('dopamina_alta');
        if ((bio.dopamina ?? 50) < 30) facts.push('dopamina_baja');
        if ((bio.oxigeno ?? 100) < 50) facts.push('oxigeno_bajo');
        if ((bio.toxicidad ?? 0) > 50) facts.push('toxicidad_alta');
        if ((bio.serotonina ?? 50) < 30) facts.push('serotonina_baja');
        if ((bio.serotonina ?? 50) > 70) facts.push('serotonina_alta');

        if ((emo.alegria ?? 0) > 60) facts.push('alegria_alta');
        if ((emo.tristeza ?? 0) > 60) facts.push('tristeza_alta');
        if ((emo.miedo ?? 0) > 60) facts.push('miedo_alto');
        if ((emo.ira ?? 0) > 60) facts.push('ira_alta');
        if ((emo.ansiedad ?? 0) > 60) facts.push('ansiedad_alta');
        if ((emo.confianza ?? 0) > 60) facts.push('confianza_alta');
        if ((emo.confianza ?? 0) < 30) facts.push('confianza_baja');

        if ((cog.carga ?? 0) > 70) facts.push('carga_alta');
        if ((cog.carga ?? 0) < 30) facts.push('carga_baja');
        if ((cog.insight ?? 0) > 50) facts.push('insight_activo');
        if ((cog.curiosidad ?? 0) > 60) facts.push('curiosidad_alta');
        if ((cog.atencion ?? 50) > 70) facts.push('atencion_alta');
        if ((cog.fluidez ?? 50) > 60) facts.push('fluidez_alta');

        if (mot.impulsoActual) facts.push(`drive_${mot.impulsoActual}`);
        if ((mot.nivelActivacion ?? 0.5) > 0.7) facts.push('activacion_alta');

        if (ctx.stakes) {
            const globalPressure = ctx.stakes.getGlobalPressure?.() ?? 0;
            if (globalPressure > 0.5) facts.push('stakes_en_riesgo');
        }
        if ((ctx.coherencePressure?.pressureLevel ?? 0) > 0.5) {
            facts.push('contradiccion_activa');
        }

        return facts;
    }

    // ============================================================
    // 3. DEDUPLICATE
    // ============================================================

    _deduplicate(propositions) {
        const now = Date.now();

        this.recentPropositions = this.recentPropositions.filter(p => {
            const ttl = HIGH_PERSISTENCE_TYPES.has(p.type)
                ? HIGH_PERSISTENCE_DEDUP_MS
                : DEDUP_WINDOW_MS;
            return (now - p._recordedAt) < ttl;
        });

        this._maybeCleanupThemeTracker(now);

        const out = [];
        for (const p of propositions) {
            const sig = this._signature(p);
            const isDuplicate = this.recentPropositions.some(rp =>
                rp._signature === sig
            );
            if (isDuplicate) {
                if (HIGH_PERSISTENCE_TYPES.has(p.type)) {
                    this.metrics.highPersistenceDedups++;
                }
                continue;
            }

            const theme = this._themeOf(p);
            if (theme && this._isThemeMuted(theme)) {
                this.metrics.propositionsMutedByTheme++;
                continue;
            }

            out.push(p);
        }
        return out;
    }

    _themeOf(p) {
        if (!p) return null;
        const t = p.object || p.subject;
        if (!t) return null;
        const s = String(t).toLowerCase().trim().slice(0, 40);
        return s.length >= 3 ? s : null;
    }

    _isThemeMuted(theme) {
        const entry = this._themeMuteTracker.get(theme);
        if (!entry) return false;

        const now = Date.now();
        if (now - entry.firstAt > THEME_TRACKER_TTL_MS) {
            this._themeMuteTracker.delete(theme);
            return false;
        }

        return entry.count >= MAX_SAME_THEME_PER_HOUR;
    }

    _recordTheme(theme) {
        if (!theme) return;
        const now = Date.now();
        const entry = this._themeMuteTracker.get(theme) || {
            count: 0,
            firstAt: now,
            lastAt: now,
        };
        entry.count++;
        entry.lastAt = now;
        this._themeMuteTracker.set(theme, entry);
    }

    _maybeCleanupThemeTracker(now) {
        if (now - this._lastThemeCleanupAt < 300000) return;
        this._lastThemeCleanupAt = now;

        const before = this._themeMuteTracker.size;
        for (const [theme, entry] of this._themeMuteTracker) {
            if (now - entry.lastAt > THEME_TRACKER_TTL_MS) {
                this._themeMuteTracker.delete(theme);
            }
        }
        if (before > this._themeMuteTracker.size) {
            this.metrics.themeTrackerCleanups++;
        }
    }

    _signature(p) {
        if (!p) return 'unknown';
        const parts = [p.type];
        if (p.subject) parts.push(String(p.subject).slice(0, 40));
        if (p.object) parts.push(String(p.object).slice(0, 40));
        if (p.relation) parts.push(String(p.relation));
        return parts.join('|');
    }

    _recordProposition(p) {
        if (!p) return;
        this.recentPropositions.push({
            type: p.type,
            subject: p.subject,
            object: p.object,
            relation: p.relation,
            _signature: this._signature(p),
            _recordedAt: Date.now(),
        });
        if (this.recentPropositions.length > RECENT_MAX) {
            this.recentPropositions.shift();
        }

        this._recordTheme(this._themeOf(p));
    }

    // ============================================================
    // 4. SCORE
    // ============================================================

    _scorePropositions(propositions, ctx) {
        const now = Date.now();
        for (const p of propositions) {
            p._novelty = this._computeNovelty(p);
            p._urgency = this._computeUrgency(p, ctx);
            p._score =
                (p._priority || 0.5) * 0.7 +
                p._novelty * 0.2 +
                p._urgency * 0.1;
        }
        return propositions.sort((a, b) => b._score - a._score);
    }

    _computeNovelty(p) {
        const sig = this._signature(p);
        const matches = this.recentPropositions.filter(rp => rp._signature === sig);
        if (matches.length === 0) return 1.0;

        const mostRecent = Math.max(...matches.map(m => m._recordedAt));
        const ageMs = Date.now() - mostRecent;

        const window = HIGH_PERSISTENCE_TYPES.has(p.type)
            ? HIGH_PERSISTENCE_DEDUP_MS
            : DEDUP_WINDOW_MS;

        return _clamp01(ageMs / window);
    }

    _computeUrgency(p, ctx) {
        let urgency = 0;
        switch (p.type) {
            case 'PREDICTION_ERROR':
                urgency = 0.8;
                break;
            case 'CONTRADICTION':
                urgency = 0.9;
                break;
            case 'STAKE_THREAT':
                urgency = 0.95;
                break;
            case 'IDENTITY_DOUBT':
                urgency = 0.7;
                break;
            case 'REGRET_REVISIT':
                urgency = 0.5;
                break;
            case 'VALUE_TENSION':
                urgency = 0.75;
                break;
            case 'METABOLIC_NOTICE':
                urgency = 0.6;
                break;
            case 'BODY_NOTICE':
                urgency = 0.5;
                break;
            case 'EMOTIONAL_WAVE':
                urgency = 0.65;
                break;
            case 'MOTIVATIONAL_PULL':
                urgency = 0.55;
                break;
            case 'SELF_KNOWLEDGE':
                urgency = 0.6;
                break;
            case 'CAUSAL_DISCOVERY':
                urgency = 0.4;
                break;
            case 'MEMORY_RESONANCE':
                urgency = 0.3;
                break;
            case 'ANALOGY':
                urgency = 0.35;
                break;
            case 'PLAN_STATUS':
                urgency = 0.4;
                break;
            case 'CURIOSITY':
                urgency = 0.25;
                break;
            case 'RULE_DERIVED':
                urgency = 0.45;
                break;
            default:
                urgency = 0.3;
        }

        if (ctx?.sys?.emergency) urgency *= 0.5;
        const arousal = ctx?.sys?.arousal ?? 0.5;
        urgency *= (0.8 + arousal * 0.4);

        return _clamp01(urgency);
    }

    // ============================================================
    // 5. COMPOSE THOUGHT
    // ============================================================

    async composeThought(proposition, ctx) {
        if (!proposition) return null;

        const schema = getThoughtSchema(proposition.type);
        if (!schema) return null;

        let text = null;
        let source = 'unknown';

        const hint = proposition._verbalizerHint || 'either';
        const priority = proposition._priority || 0.5;
        const threshold = this.config.llmPriorityThreshold;

        const wantsLLM = (
            this.config.useLLM &&
            (hint === 'llm' || (hint === 'either' && priority >= threshold))
        );

        if (wantsLLM) {
            const llmResult = await this._verbalizeWithLLM(proposition, ctx);
            if (llmResult) {
                text = llmResult;
                source = 'llm';
                this.metrics.thoughtsViaLLM++;
            } else {
                // [PATCH FASE 3] Caché LLM antes de plantilla
                const cached = narrativeLLMService.get('thought:' + proposition.type);
                if (cached) {
                    text = cached;
                    source = 'narrative_llm';
                    this.metrics.thoughtsViaLLM++;
                } else {
                    const tmpl = verbalizeWithTemplate(proposition);
                    if (tmpl) {
                        text = tmpl;
                        source = 'template_fallback';
                        this.metrics.thoughtsViaFallback++;
                    }
                }
            }
        } else {
            // [PATCH FASE 3] Caché LLM también cuando wantsLLM=false
            const cached = narrativeLLMService.get('thought:' + proposition.type);
            if (cached) {
                text = cached;
                source = 'narrative_llm';
                this.metrics.thoughtsViaLLM++;
            } else {
                const tmpl = verbalizeWithTemplate(proposition);
                if (tmpl) {
                    text = tmpl;
                    source = 'template';
                    this.metrics.thoughtsViaTemplate++;
                }
            }
        }

        if (!text) return null;

        return {
            text: text.trim(),
            proposition: {
                type: proposition.type,
                subject: proposition.subject,
                relation: proposition.relation,
                object: proposition.object,
                confidence: proposition.confidence,
                _ruleId: proposition._ruleId || null,
                _fromSAL: proposition._fromSAL || false,
            },
            source,
            priority: proposition._priority,
            novelty: proposition._novelty,
            urgency: proposition._urgency,
            score: proposition._score,
            emotion: this._deriveEmotion(proposition, ctx),
            confidence: proposition.confidence ?? 0.5,
            at: Date.now(),
            simTime: systemCore.systemTime ?? 0,
        };
    }

    _deriveEmotion(proposition, ctx) {
        if (proposition.type === 'EMOTIONAL_WAVE') {
            return proposition.object || 'neutral';
        }

        const emo = ctx?.emotional || {};
        const keys = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'ansiedad', 'nostalgia', 'gratitud'];
        let dom = 'neutral', max = 0;
        for (const k of keys) {
            const v = emo[k] ?? 0;
            if (v > max) { max = v; dom = k; }
        }
        return max > 25 ? dom : 'neutral';
    }

    // ============================================================
    // 6. VERBALIZE WITH LLM
    // ============================================================

    async _verbalizeWithLLM(proposition, ctx) {
        const llm = systemCore.internalAI?.__llmBridge;
        const bridge = llm || systemCore.__llmBridge || null;
        if (!bridge || typeof bridge.generateThought !== 'function') {
            return null;
        }

        try {
            const iv = _safeGet('internalVoice');
            if (iv?.getBudgetState) {
                const budget = iv.getBudgetState();
                if ((budget.remainingThisHour ?? 0) <= 0) {
                    this.metrics.llmBudgetDenied++;
                    return null;
                }
            }
        } catch (_) {}

        const timeoutMs = this.config.llmTimeoutMs;

        try {
            const result = await this._withTimeout(
                bridge.generateThought(proposition, {
                    ctx: this._summarizeContext(ctx),
                    emotion: this._deriveEmotion(proposition, ctx),
                }),
                timeoutMs
            );

            if (result && typeof result === 'string' && result.trim().length > 0) {
                return result.trim();
            }
            return null;
        } catch (err) {
            if (err.message && err.message.includes('timeout')) {
                this.metrics.llmTimeout++;
            } else {
                this.metrics.llmFailed++;
            }
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn(`⚠️ CognitiveComposer LLM: ${err.message}`);
            }
            return null;
        }
    }

    _withTimeout(promise, ms) {
        return Promise.race([
            promise,
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`timeout (${ms}ms)`)), ms).unref?.()
            ),
        ]);
    }

    // ============================================================
    // 7. RECORD THOUGHT
    // ============================================================

    _recordThought(thought) {
        this.recentThoughts.push({
            text: thought.text,
            type: thought.proposition?.type,
            source: thought.source,
            at: thought.at,
        });
        if (this.recentThoughts.length > RECENT_MAX) {
            this.recentThoughts.shift();
        }
    }

    // ============================================================
    // API DE LECTURA
    // ============================================================

    getRecentThoughts(limit = 10) {
        return this.recentThoughts.slice(-limit);
    }

    getRecentPropositions(limit = 10) {
        return this.recentPropositions.slice(-limit);
    }

    getMutedThemes() {
        const now = Date.now();
        const out = [];
        for (const [theme, entry] of this._themeMuteTracker) {
            if (now - entry.firstAt > THEME_TRACKER_TTL_MS) continue;
            if (entry.count >= MAX_SAME_THEME_PER_HOUR) {
                out.push({
                    theme,
                    count: entry.count,
                    firstAt: entry.firstAt,
                    remainingMs: THEME_TRACKER_TTL_MS - (now - entry.firstAt),
                });
            }
        }
        return out.sort((a, b) => b.count - a.count);
    }

    getStats() {
        const total = this.metrics.thoughtsComposed || 1;
        return {
            ...this.metrics,
            llmRatio: +(this.metrics.thoughtsViaLLM / total).toFixed(3),
            templateRatio: +(this.metrics.thoughtsViaTemplate / total).toFixed(3),
            fallbackRatio: +(this.metrics.thoughtsViaFallback / total).toFixed(3),
            recentPropositionsCount: this.recentPropositions.length,
            recentThoughtsCount: this.recentThoughts.length,
            llmPriorityThreshold: this.config.llmPriorityThreshold,
            config: { ...this.config },
            mutedThemes: this.getMutedThemes(),
            themeTrackerSize: this._themeMuteTracker.size,
        };
    }

    getNarrative() {
        const s = this.getStats();
        if (s.thoughtsComposed === 0) {
            return 'Todavía no he compuesto ningún pensamiento.';
        }
        const parts = [];
        parts.push(`He compuesto ${s.thoughtsComposed} pensamientos.`);
        if (s.thoughtsViaLLM > 0) {
            parts.push(`${s.thoughtsViaLLM} con LLM, ${s.thoughtsViaTemplate} con plantilla.`);
        } else {
            parts.push(`Todos con plantilla (${s.thoughtsViaTemplate}).`);
        }
        if (s.thoughtsViaFallback > 0) {
            parts.push(`${s.thoughtsViaFallback} cayeron a fallback por timeout o budget.`);
        }
        if (s.propositionsMutedByTheme > 0) {
            parts.push(`${s.propositionsMutedByTheme} propuestas silenciadas por tema repetido.`);
        }
        if (s.salRulesApplied > 0) {
            parts.push(`${s.salRulesApplied} reglas SAL aplicadas (${s.salRulePropositionsExtracted} proposiciones).`);
        } else if (s.salRulePropositionsEmpty > 0) {
            parts.push(`${s.salRulePropositionsEmpty} ciclos sin consecuencias SAL (aún sin reglas).`);
        }
        return parts.join(' ');
    }

    // ============================================================
    // CONFIGURACIÓN
    // ============================================================

    setLLMPriorityThreshold(v) {
        this.config.llmPriorityThreshold = _clamp01(v);
    }

    setUseLLM(v) {
        this.config.useLLM = !!v;
    }

    reset() {
        this.recentPropositions = [];
        this.recentThoughts = [];
        this._themeMuteTracker.clear();
        this._lastThemeCleanupAt = 0;
        this.metrics = {
            totalCycles: 0,
            propositionsExtracted: 0,
            propositionsDeduped: 0,
            thoughtsComposed: 0,
            thoughtsViaLLM: 0,
            thoughtsViaTemplate: 0,
            thoughtsViaFallback: 0,
            llmTimeout: 0,
            llmFailed: 0,
            llmBudgetDenied: 0,
            propositionsMutedByTheme: 0,
            highPersistenceDedups: 0,
            themeTrackerCleanups: 0,
            salRulePropositionsExtracted: 0,
            salRulesApplied: 0,
            salRulePropositionsEmpty: 0,
        };
    }
}

export const cognitiveComposer = new CognitiveComposer();
