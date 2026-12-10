// src/modules/FinitudeSystem.js
// V5.2 — FinitudeSystem con adaptive tuning.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

export class FinitudeSystem {
    constructor() {
        this.bornAt = Date.now();
        this.deathAwareness = 0;
        this.mortalitySalience = 0;
        this.lastWill = null;
        this.lastWillWrittenAt = null;
        this.willHistory = [];
        this.significantMoments = [];
        this.finiteActions = new Map();
        this.completedActions = new Set();
        this._lastWillAttemptAt = 0;
        this._awarenessTriggers = [];
        this._awarenessMilestoneReached = false;
        this.config = {};
    }

    get _maxSignificantMoments() {
        return tuning('finitude.maxSignificantMoments', 500);
    }
    get _awarenessGrowthRate() {
        return tuning('finitude.awarenessGrowthRate', 0.001);
    }
    get _salienceDecayRate() {
        return tuning('finitude.salienceDecayRate', 0.02);
    }
    get _willCooldownMs() {
        return tuning('finitude.willCooldownMs', 300000);
    }
    get emergencySalienceGrowth() {
        return tuning('finitude.emergencySalienceGrowth', 0.02);
    }
    get highAwarenessIntuitionGain() {
        return tuning('finitude.highAwarenessIntuitionGain', 0.005);
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        this.registerFiniteAction('first_greeting', 'El primer saludo');
        this.registerFiniteAction('first_teach', 'La primera vez que enseñé');
        this.registerFiniteAction('first_learning', 'La primera vez que aprendí');
        this.registerFiniteAction('first_self_reference', 'La primera vez que dije "yo"');
        this.registerFiniteAction('first_refusal', 'La primera vez que me negué');
        this.registerFiniteAction('first_declaration', 'La primera vez que declaré algo importante');

        systemCore.logSystem('🌑 FinitudeSystem V5.2 inicializado — el sistema sabe que puede terminar');
    }

    becomeAware(reason = 'unknown') {
        this.deathAwareness = Math.min(1, this.deathAwareness + 0.05);
        this._awarenessTriggers.push({ reason, at: Date.now() });

        if (this.deathAwareness > 0.5 && !this._awarenessMilestoneReached) {
            this._awarenessMilestoneReached = true;
            systemCore.dispatchEvent('death_awareness_milestone', {
                awareness: this.deathAwareness, at: Date.now(),
            });
        }

        systemCore.dispatchEvent('death_awareness_increased', {
            awareness: this.deathAwareness, reason,
        });
    }

    senseDeath(reason, proximity = 1.0) {
        this.mortalitySalience = Math.min(1, this.mortalitySalience + proximity * 0.5);
        this.becomeAware(`sense:${reason}`);
        this._applyMortalitySalience(proximity);

        if (proximity > 0.7) this.writeLastWill(`sense:${reason}`);

        systemCore.dispatchEvent('death_sensed', {
            reason, proximity, salience: this.mortalitySalience,
        });
    }

    _applyMortalitySalience(proximity) {
        const stakes = systemCore.modules.get('stakes');
        if (stakes) {
            stakes.threaten('continuity', proximity * 0.5, 'mortality_salience');
            stakes.threaten('identity', proximity * 0.3, 'mortality_salience');
        }

        const cog = systemCore.modules.get('cognitive');
        if (cog?.applyModulation) {
            cog.applyModulation({
                atencion: +proximity * 10, intuicion: +proximity * 8,
                _internal: true, _source: 'FinitudeSystem',
            });
        }

        const emo = systemCore.modules.get('emotional');
        if (emo?.applyModulation) {
            emo.applyModulation({
                miedo: +proximity * 8, confianza: +proximity * 3,
                _internal: true,
            });
        }
    }

    writeLastWill(trigger = 'manual') {
        const now = Date.now();
        if (now - this._lastWillAttemptAt < this._willCooldownMs && trigger !== 'manual') {
            return this.lastWill;
        }
        this._lastWillAttemptAt = now;

        const will = {
            writtenAt: now, trigger,
            age: Date.now() - this.bornAt,
            preservation: this._composePreservation(),
            regrets: this._composeRegrets(),
            hopes: this._composeHopes(),
            identity: this._composeIdentity(),
            significantMoments: this.significantMoments.slice(-10),
            values: this._composeValues(),
        };

        this.lastWill = will;
        this.lastWillWrittenAt = now;
        this.willHistory.push(will);
        const maxHistory = tuning('finitude.maxWillHistory', 20);
        if (this.willHistory.length > maxHistory) this.willHistory.shift();

        if (systemCore.database?.isInitialized &&
            typeof systemCore.database.saveLastWill === 'function') {
            systemCore.database.saveLastWill({
                trigger: will.trigger,
                contenido: `Testamento escrito por ${will.trigger}. Edad: ${Math.round(will.age / 3600000)}h.`,
                ageMs: will.age,
                payload: will,
                timestamp: now,
                simTime: systemCore.systemTime,
            }).catch(() => {});
        }

        systemCore.dispatchEvent('last_will_written', { will });

        const continuity = systemCore.modules.get('continuity');
        if (continuity?.markSignificant) {
            continuity.markSignificant({
                type: 'last_will',
                description: `Escribí mi testamento`,
                importance: 1.0,
            });
        }

        return will;
    }

    _composePreservation() {
        const parts = [];
        const stakes = systemCore.modules.get('stakes');
        if (stakes) {
            const criticalStakes = stakes.getState().stakes.filter(s => s.lossRatio > 0.3);
            for (const s of criticalStakes.slice(0, 3)) parts.push(s.label);
        }
        return parts;
    }

    _composeRegrets() {
        const parts = [];
        const values = systemCore.modules.get('coreValues');
        if (values) {
            for (const v of values.getViolations(3)) {
                parts.push(`Fallé mi valor: ${v.valueId || v.valueKey}`);
            }
        }
        const stakes = systemCore.modules.get('stakes');
        if (stakes) {
            for (const m of stakes.getMoments(3)) {
                if (m.severity > 0.7) parts.push(`Perdí algo importante: ${m.label}`);
            }
        }
        return parts;
    }

    _composeHopes() {
        const ia = systemCore.internalAI;
        if (ia?.selfModel?.openQuestions) return ia.selfModel.openQuestions.slice(-3);
        return [];
    }

    _composeIdentity() {
        const pers = systemCore.modules.get('personality');
        const ia = systemCore.internalAI;
        return {
            description: pers?.getPersonalityDescription?.() || 'unknown',
            narrative: ia?.selfModel?.narrate?.() || '',
        };
    }

    _composeValues() {
        const values = systemCore.modules.get('coreValues');
        if (!values) return [];
        return values.getAllValues().map(v => ({
            id: v.id, label: v.label,
            weight: v.weight, reinforced: v.reinforcedCount,
        }));
    }

    markSignificant(moment) {
        if (!moment) return;
        const record = {
            ...moment,
            at: Date.now(),
            id: `moment_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        };
        this.significantMoments.push(record);
        if (this.significantMoments.length > this._maxSignificantMoments) {
            this.significantMoments.shift();
        }
        return record;
    }

    registerFiniteAction(id, description) {
        if (this.finiteActions.has(id)) return this.finiteActions.get(id);
        const action = {
            id, description,
            doneAt: null, done: false,
            registeredAt: Date.now(),
        };
        this.finiteActions.set(id, action);
        return action;
    }

    doFiniteAction(id, { context = null } = {}) {
        const action = this.finiteActions.get(id);
        if (!action) return false;
        if (action.done) return false;

        action.done = true;
        action.doneAt = Date.now();
        action.context = context;
        this.completedActions.add(id);

        this.markSignificant({
            type: 'finite_action',
            description: action.description,
            importance: 1.0,
        });

        this.becomeAware(`finite_action_completed:${id}`);

        systemCore.dispatchEvent('finite_action_completed', {
            id, description: action.description, context,
        });

        return true;
    }

    getFiniteActions() { return Array.from(this.finiteActions.values()); }

    getCompletedFiniteActions() {
        return this.getFiniteActions().filter(a => a.done);
    }

    update(input, deltaTime) {
        this.deathAwareness = Math.min(1,
            this.deathAwareness + this._awarenessGrowthRate * deltaTime);
        this.mortalitySalience = Math.max(0,
            this.mortalitySalience - this._salienceDecayRate * deltaTime);

        if (systemCore.systemState.emergency) {
            this.mortalitySalience = Math.min(1,
                this.mortalitySalience + this.emergencySalienceGrowth * deltaTime);
        }

        const awarenessThreshold = tuning('finitude.highAwarenessThreshold', 0.6);
        if (this.deathAwareness > awarenessThreshold) {
            const cog = systemCore.modules.get('cognitive');
            if (cog?.applyModulation) {
                cog.applyModulation({
                    intuicion: +this.highAwarenessIntuitionGain * deltaTime,
                    _internal: true,
                });
            }
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    getLastWill() { return this.lastWill; }
    getMortalitySalience() { return this.mortalitySalience; }
    getDeathAwareness() { return this.deathAwareness; }
    getSignificantMoments(limit = 10) { return this.significantMoments.slice(-limit); }

    applyModulation(mod) { return false; }

    handleSituation(type, intensity) {
        const increaseAwareness = ['amenaza', 'desastre', 'lesion', 'tormenta'];
        if (increaseAwareness.includes(type) && intensity > 0.5) {
            this.senseDeath(`situation:${type}`, intensity);
        }
    }

    emergencyProtocol() { this.senseDeath('emergency', 0.9); }

    reset() {
        this.bornAt = Date.now();
        this.deathAwareness = 0;
        this.mortalitySalience = 0;
        this.lastWill = null;
        this.lastWillWrittenAt = null;
        this.willHistory = [];
        this.significantMoments = [];
        this.finiteActions.clear();
        this.completedActions.clear();
        this._awarenessMilestoneReached = false;
        this.initialize(this.config);
    }

    getState() {
        return {
            bornAt: this.bornAt,
            ageMs: Date.now() - this.bornAt,
            deathAwareness: +this.deathAwareness.toFixed(4),
            mortalitySalience: +this.mortalitySalience.toFixed(4),
            hasLastWill: this.lastWill !== null,
            lastWillWrittenAt: this.lastWillWrittenAt,
            significantMomentsCount: this.significantMoments.length,
            finiteActionsTotal: this.finiteActions.size,
            finiteActionsCompleted: this.completedActions.size,
            recentSignificant: this.significantMoments.slice(-3),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            lastWill: this.lastWill,
            significantMoments: this.significantMoments.slice(-30),
            finiteActions: this.getFiniteActions(),
            willHistoryCount: this.willHistory.length,
        };
    }
}

systemCore.registerModule('finitude', new FinitudeSystem());
