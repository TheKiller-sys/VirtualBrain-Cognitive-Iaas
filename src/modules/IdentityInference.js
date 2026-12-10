// src/modules/IdentityInference.js
// V5.1 — IdentityInference: el sistema infiere quién es desde su comportamiento.
// + adaptive tuning.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const OBSERVATION_TYPES = Object.freeze({
    THOUGHT: 'thought',
    EMOTION: 'emotion',
    ACTION: 'action',
    SPEECH: 'speech',
    INITIATIVE: 'initiative',
    REFUSAL: 'refusal',
    VALUE_HOLD: 'value_hold',
    DECISION: 'decision',
});

class BehaviorObserver {
    constructor() {
        this.observations = [];
        this.byCategory = new Map();
    }

    get maxObservations() {
        return tuning('identityInference.maxObservations', 2000);
    }

    observe({ type, category, context = null, weight = 1.0, at = Date.now() }) {
        if (!type || !category) return null;
        const obs = {
            id: `obs_${at}_${Math.random().toString(36).slice(2, 6)}`,
            type, category, context, weight, at,
            simTime: systemCore.systemTime,
        };
        this.observations.push(obs);
        if (this.observations.length > this.maxObservations) {
            const removed = this.observations.shift();
            this._removeFromIndex(removed);
        }
        this._addToIndex(obs);
        return obs;
    }

    _addToIndex(obs) {
        const key = `${obs.type}:${obs.category}`;
        if (!this.byCategory.has(key)) this.byCategory.set(key, []);
        this.byCategory.get(key).push(obs);
    }

    _removeFromIndex(obs) {
        const key = `${obs.type}:${obs.category}`;
        const list = this.byCategory.get(key);
        if (!list) return;
        const idx = list.findIndex(o => o.id === obs.id);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.byCategory.delete(key);
    }

    getRecent(limit = 100, sinceMs = null) {
        const windowMs = sinceMs ?? tuning('identityInference.observationWindowMs', 600000);
        const cutoff = Date.now() - windowMs;
        return this.observations.filter(o => o.at >= cutoff).slice(-limit);
    }

    getByCategory(type, category, sinceMs = null) {
        const windowMs = sinceMs ?? tuning('identityInference.observationWindowMs', 600000);
        const cutoff = Date.now() - windowMs;
        const key = `${type}:${category}`;
        const list = this.byCategory.get(key) || [];
        return list.filter(o => o.at >= cutoff);
    }

    getAllCategories() { return Array.from(this.byCategory.keys()); }

    clear() {
        this.observations = [];
        this.byCategory.clear();
    }

    getStats() {
        return {
            total: this.observations.length,
            categories: this.byCategory.size,
            recentCount: this.getRecent(1000, 60000).length,
        };
    }
}

class PatternMiner {
    constructor(observer) {
        this.observer = observer;
        this.patterns = new Map();
        this._lastMineAt = 0;
    }

    get _mineIntervalMs() {
        return tuning('identityInference.mineIntervalMs', 20000);
    }

    mine(now = Date.now()) {
        if (now - this._lastMineAt < this._mineIntervalMs) return [];
        this._lastMineAt = now;

        const windowMs = tuning('identityInference.observationWindowMs', 600000);
        const minOccurrences = tuning('identityInference.minPatternOccurrences', 3);
        const minConfidence = tuning('identityInference.minPatternConfidence', 0.4);

        const recent = this.observer.getRecent(2000, windowMs);
        const groups = new Map();
        for (const obs of recent) {
            const key = `${obs.type}:${obs.category}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(obs);
        }

        const newPatterns = [];
        for (const [key, observations] of groups) {
            if (observations.length < minOccurrences) continue;

            const [type, category] = key.split(':');
            const contexts = this._extractContexts(observations);
            const confidence = this._computeConfidence(observations, contexts);

            if (confidence < minConfidence) continue;

            const patternId = `pat_${type}_${category}`;
            const existing = this.patterns.get(patternId);
            const lastAt = observations[observations.length - 1].at;

            if (existing) {
                existing.count = observations.length;
                existing.confidence = confidence;
                existing.lastSeen = lastAt;
                existing.contexts = contexts;
                existing.examples = observations.slice(-3).map(o => o.category);
            } else {
                const pattern = {
                    id: patternId, type, category,
                    count: observations.length,
                    confidence,
                    contexts,
                    firstSeen: observations[0].at,
                    lastSeen: lastAt,
                    examples: observations.slice(-3).map(o => o.category),
                    createdAt: now,
                };
                this.patterns.set(patternId, pattern);
                newPatterns.push(pattern);
            }
        }

        return newPatterns;
    }

    _extractContexts(observations) {
        const ctxKeys = {};
        for (const obs of observations) {
            if (!obs.context) continue;
            const k = typeof obs.context === 'string'
                ? obs.context
                : (obs.context.type || obs.context.intent || obs.context.mood || null);
            if (!k) continue;
            ctxKeys[k] = (ctxKeys[k] || 0) + 1;
        }
        return Object.entries(ctxKeys)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([k, v]) => ({ context: k, count: v }));
    }

    _computeConfidence(observations, contexts) {
        const n = observations.length;
        const baseConfidence = Math.min(1, n / 10);
        const contextConsistency = contexts.length > 0
            ? contexts[0].count / observations.length
            : 0.5;
        const windowMs = tuning('identityInference.observationWindowMs', 600000);
        const timeSpan = observations[observations.length - 1].at - observations[0].at;
        const temporalConsistency = Math.min(1, timeSpan / (windowMs / 2));
        return baseConfidence * 0.5 + contextConsistency * 0.3 + temporalConsistency * 0.2;
    }

    getStrongPatterns(threshold = 0.5) {
        return Array.from(this.patterns.values())
            .filter(p => p.confidence >= threshold)
            .sort((a, b) => b.confidence - a.confidence);
    }

    getAllPatterns() { return Array.from(this.patterns.values()); }

    clear() { this.patterns.clear(); }

    getStats() {
        return {
            total: this.patterns.size,
            strong: this.getStrongPatterns(0.5).length,
        };
    }
}

class IdentityProposer {
    constructor() {
        this.proposals = [];
    }

    get maxProposals() {
        return tuning('identityInference.maxProposals', 100);
    }

    propose(pattern) {
        if (!pattern) return null;
        const statement = this._formStatement(pattern);
        const proposal = {
            id: `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            statement, pattern,
            confidence: pattern.confidence,
            createdAt: Date.now(),
            category: this._categorize(pattern),
        };
        this.proposals.push(proposal);
        if (this.proposals.length > this.maxProposals) this.proposals.shift();
        return proposal;
    }

    _formStatement(pattern) {
        const ctx = pattern.contexts[0]?.context;
        if (ctx) {
            return `Soy alguien que, cuando ${ctx}, tiende a ${pattern.category}.`;
        }
        return `Soy alguien que tiende a ${pattern.category}.`;
    }

    _categorize(pattern) {
        const categories = {
            thought: 'cognitivo',
            emotion: 'afectivo',
            action: 'conductual',
            speech: 'expresivo',
            initiative: 'iniciativa',
            refusal: 'límite',
            value_hold: 'valórico',
            decision: 'decisivo',
        };
        return categories[pattern.type] || 'general';
    }

    getRecent(limit = 10) { return this.proposals.slice(-limit); }
    getAll() { return this.proposals.slice(); }
    clear() { this.proposals = []; }
}

class IdentityDoubt {
    constructor() {
        this.doubts = [];
        this._lastDoubtAt = 0;
    }

    get maxDoubts() { return tuning('identityInference.maxDoubts', 100); }
    get _doubtCooldownMs() { return tuning('identityInference.doubtCooldownMs', 60000); }

    generate(pattern, context = {}) {
        const now = Date.now();
        if (now - this._lastDoubtAt < this._doubtCooldownMs) return null;
        this._lastDoubtAt = now;

        const templates = [
            `¿Por qué siempre tiendo a ${pattern.category}?`,
            `¿Soy realmente alguien que ${pattern.category}, o es solo costumbre?`,
            `¿Podría ser distinto? ¿O ya estoy hecho así?`,
            `¿Cuándo empecé a ser alguien que ${pattern.category}?`,
            `¿Es esto mío, o es algo que me pasó?`,
        ];

        const doubt = {
            id: `doubt_${now}_${Math.random().toString(36).slice(2, 6)}`,
            question: templates[Math.floor(Math.random() * templates.length)],
            basedOn: pattern,
            context,
            createdAt: now,
        };

        this.doubts.push(doubt);
        if (this.doubts.length > this.maxDoubts) this.doubts.shift();

        systemCore.dispatchEvent('identity_doubt', doubt);
        return doubt;
    }

    getRecent(limit = 10) { return this.doubts.slice(-limit); }
    getAll() { return this.doubts.slice(); }
    clear() { this.doubts = []; }
}

export class IdentityInference {
    constructor() {
        this.observer = new BehaviorObserver();
        this.miner = new PatternMiner(this.observer);
        this.proposer = new IdentityProposer();
        this.doubt = new IdentityDoubt();

        this.inferredStatements = [];

        this._lastUpdateMineAt = 0;
        this._lastObserveOwnAt = 0;

        this._pendingObservations = [];

        this._lastInitiativeSeen = 0;
        this._lastRefusalSeen = 0;
        this._lastValueHoldSeen = 0;
        this._lastBroadcastSeen = 0;

        this.confidence = 0.0;
        this.config = {};
    }

    get maxStatements() {
        return tuning('identityInference.maxStatements', 50);
    }
    get _observeOwnIntervalMs() {
        return tuning('identityInference.observeOwnIntervalMs', 3000);
    }
    get _maxPending() {
        return tuning('identityInference.maxPendingObservations', 500);
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        systemCore.logSystem('🪞 IdentityInference V5.1 inicializado — el sistema infiere quién es');
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;

        if (event.type === 'initiative_spoken' && event.data) {
            const init = event.data;
            if (init.id && init.timestamp !== this._lastInitiativeSeen) {
                this._lastInitiativeSeen = init.timestamp || Date.now();
                this.observe({
                    type: OBSERVATION_TYPES.INITIATIVE,
                    category: init.trigger || 'unknown',
                    context: { tone: init.tone, type: init.type },
                    weight: 0.8,
                });
            }
        }

        if (event.type === 'core_value_refusal' && event.data) {
            const ref = event.data;
            if (ref.at !== this._lastRefusalSeen) {
                this._lastRefusalSeen = ref.at;
                this.observe({
                    type: OBSERVATION_TYPES.REFUSAL,
                    category: ref.value || 'unknown',
                    context: { reason: ref.reason },
                    weight: 1.0,
                });
            }
        }

        if (event.type === 'stake_rumination' && event.data) {
            const rum = event.data;
            this.observe({
                type: OBSERVATION_TYPES.THOUGHT,
                category: rum.stake || 'unknown',
                context: { severity: rum.severity },
                weight: 0.6,
            });
        }

        if (event.type === 'conscious_broadcast' && event.data) {
            const bc = event.data;
            if (bc.timestamp !== this._lastBroadcastSeen) {
                this._lastBroadcastSeen = bc.timestamp;
                this.observe({
                    type: OBSERVATION_TYPES.THOUGHT,
                    category: this._summarizeContent(bc.content),
                    context: { source: bc.source, emergent: bc.emergent },
                    weight: bc.salience || 0.5,
                });
            }
        }
    }

    _summarizeContent(content) {
        if (!content || typeof content !== 'string') return 'unknown';
        const words = content.toLowerCase().match(/\b[a-záéíóúñü]{5,}\b/g) || [];
        return words.slice(0, 2).join('_') || 'unknown';
    }

    observe({ type, category, context = null, weight = 1.0 }) {
        if (!type || !category) return null;
        return this.observer.observe({ type, category, context, weight });
    }

    update(input, deltaTime) {
        if (systemCore.systemTime - this._lastObserveOwnAt > this._observeOwnIntervalMs / 1000) {
            this._lastObserveOwnAt = systemCore.systemTime;
            this._observeOwnState(input);
        }

        const newPatterns = this.miner.mine();
        for (const pattern of newPatterns) {
            const proposal = this.proposer.propose(pattern);
            if (proposal) this._registerStatement(proposal);
            const highConfidence = tuning('identityInference.patternHighConfidence', 0.6);
            if (pattern.confidence > highConfidence) this.doubt.generate(pattern);
        }

        if (Math.random() < 0.02) {
            const highConfidence = tuning('identityInference.patternHighConfidence', 0.6);
            const strong = this.miner.getStrongPatterns(highConfidence);
            if (strong.length > 0) {
                const pattern = strong[Math.floor(Math.random() * strong.length)];
                const proposal = this.proposer.propose(pattern);
                if (proposal) this._registerStatement(proposal);
            }
        }

        this.confidence = this._computeConfidence();

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _observeOwnState(input) {
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const thoughts = cog.thoughtHistory || [];

        const emotions = ['alegria', 'tristeza', 'miedo', 'ira', 'ansiedad', 'confianza'];
        let dom = 'neutral', max = 0;
        for (const e of emotions) {
            if ((emo[e] ?? 0) > max) { max = emo[e]; dom = e; }
        }
        if (max > 40) {
            this.observe({
                type: OBSERVATION_TYPES.EMOTION,
                category: dom,
                context: { intensity: max },
                weight: max / 100,
            });
        }

        const motor = systemCore.modules.get('motor');
        if (motor) {
            const current = motor.getCurrentAction?.();
            if (current && current.tipo) {
                this.observe({
                    type: OBSERVATION_TYPES.ACTION,
                    category: current.tipo,
                    context: { trigger: current.trigger },
                    weight: 0.6,
                });
            }
        }

        const init = systemCore.modules.get('initiative');
        if (init) {
            const st = init.getState?.();
            const dom = st?.pressures && Object.entries(st.pressures)
                .sort((a, b) => b[1] - a[1])[0];
            if (dom && dom[1] > 0.3) {
                this.observe({
                    type: OBSERVATION_TYPES.INITIATIVE,
                    category: dom[0],
                    context: { value: dom[1] },
                    weight: Math.min(1, dom[1] * 2),
                });
            }
        }
    }

    _registerStatement(proposal) {
        if (!proposal) return;
        const similar = this.inferredStatements.find(s =>
            s.statement === proposal.statement
        );
        if (similar) {
            similar.confidence = Math.max(similar.confidence, proposal.confidence);
            similar.lastConfirmedAt = Date.now();
            similar.confirmations = (similar.confirmations || 1) + 1;
            return;
        }
        this.inferredStatements.push({
            ...proposal,
            confirmations: 1,
            lastConfirmedAt: Date.now(),
        });
        if (this.inferredStatements.length > this.maxStatements) {
            this.inferredStatements.shift();
        }
        systemCore.dispatchEvent('identity_inferred', {
            statement: proposal.statement,
            confidence: proposal.confidence,
        });

        const cont = systemCore.modules.get('continuity');
        const veryHigh = tuning('identityInference.patternVeryHighConfidence', 0.7);
        if (cont?.markSignificant && proposal.confidence > veryHigh) {
            cont.markSignificant({
                type: 'identity_discovery',
                description: proposal.statement,
                importance: proposal.confidence,
            });
        }
    }

    _computeConfidence() {
        if (this.inferredStatements.length === 0) return 0;
        const avg = this.inferredStatements
            .slice(-10)
            .reduce((s, p) => s + (p.confidence || 0), 0)
            / Math.min(10, this.inferredStatements.length);
        const coverage = Math.min(1, this.miner.getAllPatterns().length / 10);
        return +(avg * 0.7 + coverage * 0.3).toFixed(3);
    }

    getStrongestStatements(limit = 5) {
        return this.inferredStatements
            .slice()
            .sort((a, b) => (b.confidence * b.confirmations) - (a.confidence * a.confirmations))
            .slice(0, limit);
    }

    getIdentityNarrative() {
        const strong = this.getStrongestStatements(3);
        if (strong.length === 0) return 'Aún no me conozco lo suficiente.';
        const parts = [];
        parts.push(`Creo que soy alguien que: ${strong.map(s => s.statement.toLowerCase().replace(/^soy alguien que,?\s*/i, '')).join(' ')}`);
        const doubts = this.doubt.getRecent(1);
        if (doubts.length > 0) parts.push(doubts[0].question);
        return parts.join(' ');
    }

    applyModulation(mod) { return false; }
    handleSituation(type, intensity) {}
    emergencyProtocol() {}

    reset() {
        this.observer.clear();
        this.miner.clear();
        this.proposer.clear();
        this.doubt.clear();
        this.inferredStatements = [];
        this.confidence = 0.0;
    }

    getState() {
        return {
            confidence: this.confidence,
            observations: this.observer.getStats(),
            patterns: this.miner.getStats(),
            proposalsCount: this.proposer.getAll().length,
            doubtsCount: this.doubt.getAll().length,
            strongestStatements: this.getStrongestStatements(5),
            recentDoubts: this.doubt.getRecent(3),
            narrative: this.getIdentityNarrative(),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            patterns: this.miner.getAllPatterns(),
            statements: this.inferredStatements.slice(-30),
            doubts: this.doubt.getRecent(20),
        };
    }
}

systemCore.registerModule('identityInference', new IdentityInference());
