// src/modules/RitualSystem.js
// V7.1 — Sistema de rituales TOTALMENTE emergente + adaptive tuning.
//
// CAMBIOS V7.1:
//   - Todas las constantes leen a través de tuning().

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const STOPWORD_TOKENS = new Set([
    'the', 'and', 'for', 'con', 'del', 'por', 'que', 'los', 'las',
    'una', 'uno', 'mas', 'menos', 'muy', 'sin', 'sobre', 'este',
    'esta', 'esto', 'eso', 'esa', 'ese', 'aquel', 'auto', 'state',
    'event', 'system', 'internal', 'external',
]);

// ============================================================
// RITUAL
// ============================================================
class Ritual {
    constructor({ id, name, trigger, actions, description, birthContext = null }) {
        this.id = id || `ritual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.name = name;
        this.trigger = trigger;
        this.actions = actions || [];
        this.description = description || '';
        this.birthContext = birthContext;
        this.formedAt = Date.now();
        this.lastPerformedAt = null;
        this.performCount = 0;
        this.strength = tuning('ritualSystem.minRitualStrength', 0.3);
        this.variants = [];
        this._isEstablished = false;
        this._lastReinforcedAt = Date.now();
        this.emergent = true;
    }

    perform(context = {}) {
        this.performCount++;
        this.lastPerformedAt = Date.now();
        const strengthGrow = tuning('ritualSystem.ritualStrengthGrow', 0.03);
        this.strength = Math.min(1, this.strength + strengthGrow);
        this._lastReinforcedAt = Date.now();

        const establishThreshold = tuning('ritualSystem.establishThreshold', 3);
        if (this.performCount >= establishThreshold && !this._isEstablished) {
            this._isEstablished = true;
            systemCore.dispatchEvent('ritual_established', this.toJSON());
        }

        const action = this.variants.length > 0 && Math.random() < 0.3
            ? this.variants[Math.floor(Math.random() * this.variants.length)]
            : this.actions[Math.floor(Math.random() * this.actions.length)];

        const execution = {
            ritualId: this.id,
            name: this.name,
            trigger: this.trigger,
            action,
            context,
            at: Date.now(),
        };
        systemCore.dispatchEvent('ritual_performed', execution);
        return execution;
    }

    addVariant(variant) {
        this.variants.push(variant);
        if (this.variants.length > 5) this.variants.shift();
    }

    decay(dt) {
        const decayStartHours = tuning('ritualSystem.decayStartHours', 48);
        const sinceReinforced = (Date.now() - this._lastReinforcedAt) / 3600000;
        if (sinceReinforced > decayStartHours) {
            const decayRate = tuning('ritualSystem.ritualDecayRate', 0.00005);
            this.strength *= Math.pow(1 - decayRate, dt);
        }
    }

    get atRisk() {
        const minStrength = tuning('ritualSystem.minRitualStrength', 0.3);
        return this.strength < minStrength * 0.5;
    }

    toJSON() {
        return {
            id: this.id,
            name: this.name,
            trigger: this.trigger,
            description: this.description,
            performCount: this.performCount,
            strength: +this.strength.toFixed(3),
            established: this._isEstablished,
            emergent: this.emergent,
            formedAt: this.formedAt,
            lastPerformedAt: this.lastPerformedAt,
            ageHours: +((Date.now() - this.formedAt) / 3600000).toFixed(1),
            variantsCount: this.variants.length,
            sampleAction: this.actions[0],
            birthContext: this.birthContext,
        };
    }
}

// ============================================================
// SEQUENCE WINDOW
// ============================================================
class SequenceWindow {
    constructor(windowMs = null) {
        this._windowMs = windowMs ?? tuning('ritualSystem.sequenceWindowMs', 5000);
        this.precedingEvent = null;
    }

    get windowMs() {
        return tuning('ritualSystem.sequenceWindowMs', this._windowMs);
    }

    observeEvent(type, data = null) {
        if (!type) return;
        this.precedingEvent = {
            type,
            data,
            at: Date.now(),
        };
    }

    observeAction(action) {
        if (!this.precedingEvent) return null;
        const age = Date.now() - this.precedingEvent.at;
        if (age > this.windowMs) {
            this.precedingEvent = null;
            return null;
        }
        const pair = {
            trigger: this.precedingEvent.type,
            action: String(action).substring(0, 40),
            deltaMs: age,
            triggerData: this.precedingEvent.data,
        };
        this.precedingEvent = null;
        return pair;
    }

    get pendingTrigger() {
        if (!this.precedingEvent) return null;
        const age = Date.now() - this.precedingEvent.at;
        if (age > this.windowMs) {
            this.precedingEvent = null;
            return null;
        }
        return this.precedingEvent;
    }

    reset() {
        this.precedingEvent = null;
    }
}

// ============================================================
// SEQUENCE MINER
// ============================================================
class SequenceMiner {
    constructor() {
        this.pairs = new Map();
        this._lastMineAt = 0;
    }

    get _mineIntervalMs() {
        return tuning('ritualSystem.minerIntervalMs', 60000);
    }

    observePair(pair) {
        if (!pair || !pair.trigger || !pair.action) return;
        const key = `${pair.trigger}→${pair.action}`;
        const existing = this.pairs.get(key) || {
            trigger: pair.trigger,
            action: pair.action,
            count: 0,
            firstAt: Date.now(),
            lastAt: 0,
        };
        existing.count++;
        existing.lastAt = Date.now();
        this.pairs.set(key, existing);
    }

    mine() {
        const now = Date.now();
        if (now - this._lastMineAt < this._mineIntervalMs) return [];
        this._lastMineAt = now;

        const minRepetitions = tuning('ritualSystem.minRepetitions', 5);
        const consumedCooldownMs = tuning('ritualSystem.consumedCooldownMs', 3600000);

        const candidates = [];
        for (const [key, data] of this.pairs) {
            if (data.count < minRepetitions) continue;
            if (data._consumedAt && (now - data._consumedAt) < consumedCooldownMs) continue;

            candidates.push({
                key,
                trigger: data.trigger,
                action: data.action,
                count: data.count,
                firstSeenAt: data.firstAt,
                lastSeenAt: data.lastAt,
            });
        }

        candidates.sort((a, b) => {
            const recencyA = 1 - Math.min(1, (now - a.lastSeenAt) / 86400000);
            const recencyB = 1 - Math.min(1, (now - b.lastSeenAt) / 86400000);
            return (b.count * recencyB) - (a.count * recencyA);
        });

        return candidates;
    }

    markConsumed(key) {
        const data = this.pairs.get(key);
        if (data) data._consumedAt = Date.now();
    }

    getStats() {
        let total = 0;
        for (const data of this.pairs.values()) total += data.count;
        return {
            sequencesTracked: this.pairs.size,
            totalObservations: total,
        };
    }

    getAllPairs() {
        return [...this.pairs.values()].map(d => ({
            trigger: d.trigger,
            action: d.action,
            count: d.count,
            firstAt: d.firstAt,
            lastAt: d.lastAt,
        }));
    }

    clear() {
        this.pairs.clear();
    }
}

// ============================================================
// RITUAL EMERGER
// ============================================================
class RitualEmerger {
    constructor() {
        this._lastEvaluationAt = 0;
    }

    get _evaluationIntervalMs() {
        return tuning('ritualSystem.emergerIntervalMs', 180000);
    }

    evaluate(patterns, existingRituals) {
        const now = Date.now();
        if (now - this._lastEvaluationAt < this._evaluationIntervalMs) return [];
        this._lastEvaluationAt = now;

        const maxCandidates = tuning('ritualSystem.maxCandidatesPerTrigger', 3);

        const newRituals = [];
        const byTrigger = new Map();

        for (const p of patterns) {
            if (!byTrigger.has(p.trigger)) byTrigger.set(p.trigger, []);
            byTrigger.get(p.trigger).push(p);
        }

        for (const [trigger, triggerPatterns] of byTrigger) {
            const existingForTrigger = [...existingRituals.values()]
                .filter(r => r.trigger === trigger);
            if (existingForTrigger.length >= maxCandidates) continue;

            const top = triggerPatterns[0];
            if (!top) continue;

            const alreadyExists = existingForTrigger.some(r =>
                r.actions.some(a => a.toLowerCase().includes(top.action.toLowerCase().slice(0, 15)))
            );
            if (alreadyExists) continue;

            const ritual = this._createRitual(trigger, top, triggerPatterns, existingRituals);
            if (ritual) newRituals.push(ritual);
        }

        return newRituals;
    }

    _createRitual(trigger, topPattern, allPatterns, existingRituals) {
        const actionClean = topPattern.action.replace(/_/g, ' ').trim();
        if (actionClean.length < 3) return null;

        const name = this._deriveName(trigger, allPatterns, existingRituals);
        const description = `Emerge tras ${topPattern.count} repeticiones de "${actionClean}" después de "${trigger}"`;

        const actions = [
            actionClean.charAt(0).toUpperCase() + actionClean.slice(1) + '.',
        ];
        for (const p of allPatterns.slice(1, 3)) {
            const variant = p.action.replace(/_/g, ' ').trim();
            if (variant.length > 3 && variant !== actionClean) {
                actions.push(variant.charAt(0).toUpperCase() + variant.slice(1) + '.');
            }
        }

        return new Ritual({
            id: `ritual_${trigger}_${Date.now()}`,
            name,
            trigger,
            actions,
            description,
            birthContext: {
                pattern: topPattern.action,
                repetitions: topPattern.count,
                firstSeenAt: topPattern.firstSeenAt,
                lastSeenAt: topPattern.lastSeenAt,
                formedAt: Date.now(),
            },
        });
    }

    _deriveName(trigger, patterns, existingRituals) {
        const allTokens = [];
        for (const t of this._tokenize(trigger)) allTokens.push(t);
        for (const p of patterns) {
            for (const t of this._tokenize(p.action)) allTokens.push(t);
        }

        const tf = new Map();
        for (const t of allTokens) tf.set(t, (tf.get(t) || 0) + 1);

        const existingTokens = new Set();
        for (const r of existingRituals.values()) {
            for (const t of this._tokenize(r.name)) existingTokens.add(t);
        }
        const totalDocs = existingRituals.size + 1;

        const scores = [];
        for (const [token, count] of tf) {
            const df = existingTokens.has(token) ? 2 : 1;
            const idf = Math.log(totalDocs / df) + 1;
            scores.push({ token, score: count * idf });
        }
        scores.sort((a, b) => b.score - a.score);

        const top = scores.slice(0, 2).map(s => s.token);
        if (top.length === 0) {
            return trigger.replace(/_/g, ' ');
        }

        const humanized = top.join(' ').replace(/_/g, ' ');
        return humanized.charAt(0).toUpperCase() + humanized.slice(1);
    }

    _tokenize(str) {
        if (!str || typeof str !== 'string') return [];
        return str
            .toLowerCase()
            .split(/[_\-\.\s:→]+/)
            .filter(t => t.length >= 3 && !STOPWORD_TOKENS.has(t) && !/^\d+$/.test(t));
    }
}

// ============================================================
// RITUAL SYSTEM
// ============================================================
export class RitualSystem {
    constructor() {
        this.rituals = new Map();
        this.byTrigger = new Map();
        this.recentPerformances = [];

        this.sequenceWindow = new SequenceWindow();
        this.miner = new SequenceMiner();
        this.emerger = new RitualEmerger();

        this.formationHistory = [];

        this._lastPerformanceByTrigger = new Map();
        this._lastActionSignature = null;

        this._lastCheckAt = 0;

        this._stats = {
            triggersObserved: 0,
            sequencesMined: 0,
            ritualsFormed: 0,
            ritualsPerformed: 0,
            ritualsDecayed: 0,
        };

        this.config = {};
    }

    get maxRecent() { return tuning('ritualSystem.maxRecentPerformances', 200); }
    get maxFormationHistory() { return tuning('ritualSystem.maxFormationHistory', 100); }
    get _checkIntervalMs() { return tuning('ritualSystem.checkIntervalMs', 5000); }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        systemCore.logSystem('🌱 RitualSystem V7.1 inicializado — EMERGENTE + tuning dinámico.');
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;

        if (event.type.startsWith('ritual_')) return;

        this.sequenceWindow.observeEvent(event.type, event.data);
        this._stats.triggersObserved++;

        const impliedAction = this._extractImpliedAction(event);
        if (impliedAction) {
            const pair = this.sequenceWindow.observeAction(impliedAction);
            if (pair) {
                this.miner.observePair(pair);
            }
        }
    }

    _extractImpliedAction(event) {
        const d = event.data || {};
        if (d.target) return String(d.target).substring(0, 30);
        if (d.label) return String(d.label).substring(0, 30);
        if (d.action) return String(d.action).substring(0, 30);
        if (d.option) return String(d.option).substring(0, 30);
        if (d.trigger) return String(d.trigger).substring(0, 30);
        return null;
    }

    markContext(context) {
        if (!context) return;
        const actionStr = String(context).substring(0, 40);
        this._lastActionSignature = actionStr;

        const pair = this.sequenceWindow.observeAction(actionStr);
        if (pair) {
            this.miner.observePair(pair);
        }
    }

    observeAction(trigger, action) {
        if (!trigger || !action) return;
        this.miner.observePair({
            trigger: String(trigger).substring(0, 60),
            action: String(action).substring(0, 40),
            deltaMs: 0,
        });
    }

    trigger(triggerType, context = {}) {
        if (!triggerType) return null;

        const now = Date.now();
        const last = this._lastPerformanceByTrigger.get(triggerType) || 0;
        const refractoryMs = tuning('ritualSystem.triggerRefractoryMs', 30000);
        if (now - last < refractoryMs) return null;

        this.sequenceWindow.observeEvent(triggerType, context);

        const ritualIds = this.byTrigger.get(triggerType);
        if (!ritualIds || ritualIds.size === 0) return null;

        const rituals = [...ritualIds]
            .map(id => this.rituals.get(id))
            .filter(Boolean)
            .sort((a, b) => b.strength - a.strength);

        const ritual = rituals[0];
        if (!ritual) return null;

        this._lastPerformanceByTrigger.set(triggerType, now);
        const execution = ritual.perform(context);
        this._stats.ritualsPerformed++;

        this.recentPerformances.push(execution);
        if (this.recentPerformances.length > this.maxRecent) {
            this.recentPerformances.shift();
        }

        const significantMarkChance = tuning('ritualSystem.significantMarkChance', 0.1);
        if (ritual._isEstablished && Math.random() < significantMarkChance) {
            const cont = systemCore.modules.get('continuity');
            if (cont?.markSignificant) {
                cont.markSignificant({
                    type: 'ritual',
                    description: `Cumplí mi ritual: ${ritual.name}`,
                    importance: 0.5,
                });
            }
        }

        return execution;
    }

    perform(triggerType, context = {}) {
        return this.trigger(triggerType, context);
    }

    addVariant(ritualId, variant) {
        const ritual = this.rituals.get(ritualId);
        if (!ritual) return false;
        ritual.addVariant(variant);
        return true;
    }

    update(input, deltaTime) {
        const now = Date.now();
        if (now - this._lastCheckAt > this._checkIntervalMs) {
            this._lastCheckAt = now;

            const patterns = this.miner.mine();
            this._stats.sequencesMined = patterns.length;

            const newRituals = this.emerger.evaluate(patterns, this.rituals);
            for (const ritual of newRituals) {
                this._registerRitual(ritual, patterns);
            }
        }

        for (const ritual of this.rituals.values()) {
            ritual.decay(deltaTime);
        }

        const decayRemoveMs = tuning('ritualSystem.decayRemoveThresholdMs', 3600000);
        for (const [id, ritual] of this.rituals) {
            if (ritual.atRisk &&
                ritual.performCount === 0 &&
                (Date.now() - ritual.formedAt) > decayRemoveMs) {
                this._removeRitual(id);
            }
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        const now = Date.now();
        const mineInterval = tuning('ritualSystem.minerIntervalMs', 60000);
        if (now - this.miner._lastMineAt > mineInterval * 2) {
            const patterns = this.miner.mine();
            const newRituals = this.emerger.evaluate(patterns, this.rituals);
            for (const ritual of newRituals) {
                this._registerRitual(ritual, patterns);
            }
        }
    }

    _registerRitual(ritual, patterns) {
        this.rituals.set(ritual.id, ritual);

        if (!this.byTrigger.has(ritual.trigger)) {
            this.byTrigger.set(ritual.trigger, new Set());
        }
        this.byTrigger.get(ritual.trigger).add(ritual.id);

        this._stats.ritualsFormed++;

        this.formationHistory.push({
            id: ritual.id,
            name: ritual.name,
            trigger: ritual.trigger,
            actions: ritual.actions,
            birthContext: ritual.birthContext,
            at: Date.now(),
        });
        if (this.formationHistory.length > this.maxFormationHistory) {
            this.formationHistory.shift();
        }

        if (ritual.birthContext?.pattern) {
            const key = `${ritual.trigger}→${ritual.birthContext.pattern}`;
            this.miner.markConsumed(key);
        }

        systemCore.dispatchEvent('ritual_emerged', {
            id: ritual.id,
            name: ritual.name,
            trigger: ritual.trigger,
            actions: ritual.actions,
            birthContext: ritual.birthContext,
        });

        const cont = systemCore.modules.get('continuity');
        if (cont?.markSignificant) {
            cont.markSignificant({
                type: 'emergent_ritual',
                description: `Emergió un ritual: ${ritual.name}`,
                importance: 0.6,
            });
        }

        systemCore.logSystem(`🌱 Ritual emergente: "${ritual.name}" (trigger "${ritual.trigger}", ${ritual.birthContext?.repetitions || 0} repeticiones)`);
    }

    _removeRitual(id) {
        const ritual = this.rituals.get(id);
        if (!ritual) return;

        this.rituals.delete(id);
        const triggerSet = this.byTrigger.get(ritual.trigger);
        if (triggerSet) {
            triggerSet.delete(id);
            if (triggerSet.size === 0) {
                this.byTrigger.delete(ritual.trigger);
            }
        }
        this._stats.ritualsDecayed++;
    }

    getEstablishedRituals() {
        return [...this.rituals.values()]
            .filter(r => r._isEstablished)
            .map(r => r.toJSON());
    }

    getAllRituals() {
        return [...this.rituals.values()].map(r => r.toJSON());
    }

    getByTrigger(trigger) {
        const ids = this.byTrigger.get(trigger);
        if (!ids) return [];
        return [...ids]
            .map(id => this.rituals.get(id))
            .filter(Boolean)
            .map(r => r.toJSON());
    }

    getFormationHistory(limit = 10) {
        return this.formationHistory.slice(-limit);
    }

    getObservedTriggers() {
        const triggers = new Set();
        for (const pair of this.miner.getAllPairs()) {
            triggers.add(pair.trigger);
        }
        return [...triggers].map(trigger => ({
            trigger,
            observations: this.miner.getAllPairs()
                .filter(p => p.trigger === trigger)
                .reduce((s, p) => s + p.count, 0),
            hasRitual: (this.byTrigger.get(trigger)?.size || 0) > 0,
        }));
    }

    getNarrative() {
        const established = this.getEstablishedRituals();
        if (established.length === 0) {
            const observing = this.getObservedTriggers().length;
            if (observing === 0) return 'Todavía no tengo rituales.';
            return `Estoy observando ${observing} tipos de secuencias evento→acción. Ninguna se ha vuelto un ritual todavía.`;
        }
        const names = established.slice(0, 3).map(r => r.name.toLowerCase());
        if (names.length === 1) return `He formado un ritual: ${names[0]}.`;
        return `Mis rituales: ${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}.`;
    }

    applyModulation(mod) { return false; }

    handleSituation(type, intensity) {
        this.sequenceWindow.observeEvent(`situation_${type}`, { intensity });
    }

    emergencyProtocol() {
        this._lastPerformanceByTrigger.clear();
    }

    reset() {
        this.rituals.clear();
        this.byTrigger.clear();
        this.recentPerformances = [];
        this.formationHistory = [];
        this._lastPerformanceByTrigger.clear();
        this.sequenceWindow.reset();
        this.miner.clear();
        this._lastActionSignature = null;
        this._stats = {
            triggersObserved: 0,
            sequencesMined: 0,
            ritualsFormed: 0,
            ritualsPerformed: 0,
            ritualsDecayed: 0,
        };
    }

    getState() {
        return {
            totalRituals: this.rituals.size,
            establishedCount: this.getEstablishedRituals().length,
            recentPerformancesCount: this.recentPerformances.length,
            observedTriggersCount: this.getObservedTriggers().length,
            formationHistoryCount: this.formationHistory.length,
            establishedRituals: this.getEstablishedRituals().slice(0, 5),
            recentPerformances: this.recentPerformances.slice(-5),
            recentFormations: this.formationHistory.slice(-3),
            observedTriggers: this.getObservedTriggers().slice(0, 10),
            minerStats: this.miner.getStats(),
            narrative: this.getNarrative(),
            stats: { ...this._stats },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allRituals: this.getAllRituals(),
            recentPerformances: this.recentPerformances.slice(-30),
            formationHistory: this.formationHistory.slice(-20),
            observedTriggers: this.getObservedTriggers(),
            allSequencePairs: this.miner.getAllPairs().slice(0, 50),
        };
    }
}

systemCore.registerModule('ritualSystem', new RitualSystem());
