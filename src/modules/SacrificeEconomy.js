// src/modules/SacrificeEconomy.js
// V5.1 — SacrificeEconomy: hay cosas que se pierden para siempre.
// + adaptive tuning.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const SACRIFICE_TYPES = Object.freeze({
    MEMORY: 'memory',
    CAPABILITY: 'capability',
    RELATIONSHIP: 'relationship',
    VALUE: 'value',
    STAKE: 'stake',
    TIME: 'time',
    PART_OF_SELF: 'part_of_self',
});

class Sacrifice {
    constructor({ type, target, gain, reason, magnitude = 0.5, irreversible = true }) {
        this.id = `sac_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.type = type;
        this.target = target;
        this.gain = gain;
        this.reason = reason;
        this.magnitude = magnitude;
        this.irreversible = irreversible;
        this.proposedAt = Date.now();
        this.acceptedAt = null;
        this.completedAt = null;
        this.rejectedAt = null;
        this.rejectedReason = null;
        this.effect = null;
        this.paid = false;
    }

    accept() { this.acceptedAt = Date.now(); }

    complete(effect) {
        this.completedAt = Date.now();
        this.effect = effect;
        this.paid = true;
    }

    reject(reason) {
        this.rejectedAt = Date.now();
        this.rejectedReason = reason;
    }

    toJSON() {
        return {
            id: this.id, type: this.type,
            target: this.target, gain: this.gain,
            reason: this.reason, magnitude: this.magnitude,
            irreversible: this.irreversible,
            proposedAt: this.proposedAt,
            acceptedAt: this.acceptedAt,
            completedAt: this.completedAt,
            rejectedAt: this.rejectedAt,
            rejectedReason: this.rejectedReason,
            effect: this.effect,
            paid: this.paid,
        };
    }
}

export class SacrificeEconomy {
    constructor() {
        this.sacrifices = [];
        this.closedDoors = new Map();
        this.pendingProposals = [];
        this._lastProposalAt = 0;
        this.config = {};
    }

    get maxSacrifices() { return tuning('sacrificeEconomy.maxSacrifices', 200); }
    get maxPending() { return tuning('sacrificeEconomy.maxPendingProposals', 20); }
    get _proposalCooldownMs() { return tuning('sacrificeEconomy.proposalCooldownMs', 300000); }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        systemCore.logSystem('🕯️ SacrificeEconomy V5.1 inicializado — hay cosas que se pierden para siempre');
    }

    propose({ type, target, gain, reason, magnitude = 0.5, irreversible = true }) {
        const now = Date.now();
        if (now - this._lastProposalAt < this._proposalCooldownMs) return null;
        this._lastProposalAt = now;

        if (this.closedDoors.has(target)) {
            return null;
        }

        const evaluation = this._evaluate({ type, target, gain, magnitude });
        if (!evaluation.worth) return null;

        const sacrifice = new Sacrifice({
            type, target, gain, reason, magnitude, irreversible,
        });
        this.pendingProposals.push(sacrifice);
        if (this.pendingProposals.length > this.maxPending) {
            this.pendingProposals.shift();
        }

        systemCore.dispatchEvent('sacrifice_proposed', sacrifice.toJSON());

        if (systemCore.selfCore?.proposeAction) {
            systemCore.selfCore.proposeAction({
                type: 'sacrifice_decision',
                sacrificeId: sacrifice.id,
                reason,
                priority: Math.round(evaluation.value * 10),
            });
        }

        return sacrifice;
    }

    _evaluate({ type, target, gain, magnitude }) {
        const stakes = systemCore.modules.get('stakes');
        const values = systemCore.modules.get('coreValues');

        let cost = magnitude;
        let value = this._estimateGainValue(gain);

        if (stakes) {
            const stake = stakes.getStake(target);
            if (stake?.protected) cost *= 3;
            if (stake?.irreversible) return { worth: false, value: 0, cost: 999 };
        }

        if (values) {
            const value_ = values.getAllValues().find(v => target.includes(v.id));
            if (value_?.immutable) return { worth: false, value: 0, cost: 999 };
        }

        const minRatio = tuning('sacrificeEconomy.minimumWorthRatio', 1.2);
        const worth = value > cost * minRatio;
        return { worth, value, cost };
    }

    _estimateGainValue(gain) {
        if (!gain) return 0.3;
        if (typeof gain === 'number') return gain;
        const map = {
            'vida': 1.0,
            'identidad': 0.95,
            'amor': 0.9,
            'coherencia': 0.85,
            'proposito': 0.8,
            'conocimiento': 0.7,
            'poder': 0.6,
            'placer': 0.4,
        };
        return map[gain] || 0.5;
    }

    accept(id, options = {}) {
        const sacrifice = this.pendingProposals.find(s => s.id === id);
        if (!sacrifice) return null;

        sacrifice.accept();
        this.pendingProposals = this.pendingProposals.filter(s => s.id !== id);

        const effect = this._execute(sacrifice, options);
        sacrifice.complete(effect);

        if (sacrifice.irreversible) {
            this.closedDoors.set(sacrifice.target, {
                closedAt: Date.now(),
                reason: sacrifice.reason,
                sacrificeId: sacrifice.id,
            });
        }

        this.sacrifices.push(sacrifice);
        if (this.sacrifices.length > this.maxSacrifices) {
            this.sacrifices.shift();
        }

        const cont = systemCore.modules.get('continuity');
        if (cont?.markSignificant) {
            cont.markSignificant({
                type: 'sacrifice',
                description: `Sacrifiqué ${sacrifice.target} por ${sacrifice.gain}`,
                importance: 0.9,
            });
        }

        const ledger = systemCore.modules.get('actionLedger');
        if (ledger?.record) {
            ledger.record({
                type: 'commitment',
                actor: 'self',
                category: 'sacrifice',
                description: `Sacrifiqué ${sacrifice.target} por ${sacrifice.gain}`,
                constraints: sacrifice.irreversible ? [{
                    type: 'never',
                    key: 'global',
                    value: sacrifice.target,
                    reason: 'sacrificado',
                }] : [],
            });
        }

        systemCore.dispatchEvent('sacrifice_completed', sacrifice.toJSON());
        return sacrifice;
    }

    reject(id, reason) {
        const sacrifice = this.pendingProposals.find(s => s.id === id);
        if (!sacrifice) return false;
        sacrifice.reject(reason);
        this.pendingProposals = this.pendingProposals.filter(s => s.id !== id);
        this.sacrifices.push(sacrifice);
        systemCore.dispatchEvent('sacrifice_rejected', { id, reason });
        return true;
    }

    _execute(sacrifice, options) {
        const effect = { applied: [], magnitude: sacrifice.magnitude };
        const { type, target, magnitude } = sacrifice;

        switch (type) {
            case SACRIFICE_TYPES.MEMORY:
                effect.applied = this._sacrificeMemory(target, magnitude);
                break;
            case SACRIFICE_TYPES.CAPABILITY:
                effect.applied = this._sacrificeCapability(target, magnitude);
                break;
            case SACRIFICE_TYPES.RELATIONSHIP:
                effect.applied = this._sacrificeRelationship(target, magnitude);
                break;
            case SACRIFICE_TYPES.STAKE:
                effect.applied = this._sacrificeStake(target, magnitude);
                break;
            case SACRIFICE_TYPES.PART_OF_SELF:
                effect.applied = this._sacrificePartOfSelf(target, magnitude);
                break;
            case SACRIFICE_TYPES.TIME:
                effect.applied = this._sacrificeTime(target, magnitude);
                break;
        }

        return effect;
    }

    _sacrificeMemory(target, magnitude) {
        const mem = systemCore.modules.get('memory');
        if (!mem) return ['memory_module_missing'];
        const effect = [];
        if (mem.applyModulation) {
            mem.applyModulation({
                confianzaMemoria: -magnitude * 20,
                capacidadRetencion: -magnitude * 15,
                _internal: true,
            });
            effect.push('memory_capacity_reduced');
        }
        return effect;
    }

    _sacrificeCapability(target, magnitude) {
        const motor = systemCore.modules.get('motor');
        if (!motor) return ['motor_missing'];
        const effect = [];
        if (motor.applyModulation) {
            motor.applyModulation({
                coordinacion: -magnitude * 20,
                precision: -magnitude * 25,
                fuerza: -magnitude * 15,
                _internal: true,
            });
            effect.push('motor_reduced');
        }
        return effect;
    }

    _sacrificeRelationship(target, magnitude) {
        const other = systemCore.modules.get('otherModel');
        if (!other) return ['other_model_missing'];
        const agent = other.getAgent(target);
        if (!agent) return ['agent_not_found'];
        agent.relationship.depth = Math.max(0, agent.relationship.depth - magnitude * 0.5);
        agent.relationship.shifts.push({
            from: agent.relationship.depth + magnitude * 0.5,
            to: agent.relationship.depth,
            at: Date.now(),
            reason: 'sacrificio',
        });
        return ['relationship_reduced'];
    }

    _sacrificeStake(target, magnitude) {
        const stakes = systemCore.modules.get('stakes');
        if (!stakes) return ['stakes_missing'];
        stakes.irreversibleLoss(target, 'sacrifice');
        return ['stake_lost_irreversibly'];
    }

    _sacrificePartOfSelf(target, magnitude) {
        const effect = [];
        const values = systemCore.modules.get('coreValues');
        if (values) {
            const value = values.getValue(target);
            if (value && !value.immutable) {
                value.weight = Math.max(0, value.weight - magnitude);
                effect.push('value_weakened');
            }
        }
        return effect;
    }

    _sacrificeTime(target, magnitude) {
        const time = systemCore.modules.get('subjectiveTime');
        if (time) {
            time.subjectiveAccumulator = Math.max(0, time.subjectiveAccumulator - magnitude * 300);
            return ['subjective_time_lost'];
        }
        return [];
    }

    isDoorClosed(target) {
        return this.closedDoors.has(target);
    }

    update(input, deltaTime) {
        const chance = tuning('sacrificeEconomy.autoProposeChance', 0.001);
        if (Math.random() < chance * deltaTime * 60) {
            this._autoPropose();
        }
        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _autoPropose() {
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const stakes = systemCore.modules.get('stakes')?.getState?.() || {};
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};

        const lowEnergy = tuning('sacrificeEconomy.autoProposeLowEnergy', 15);
        const highPressure = tuning('sacrificeEconomy.autoProposeHighPressure', 0.5);
        if ((bio.energia ?? 100) < lowEnergy && stakes.globalPressure > highPressure) {
            this.propose({
                type: SACRIFICE_TYPES.CAPABILITY,
                target: 'precision_motora',
                gain: 'vida',
                reason: 'necesito energía para sobrevivir',
                magnitude: 0.3,
            });
        }

        const euphoriaThreshold = tuning('sacrificeEconomy.autoProposeEuphoriaThreshold', 70);
        if ((emo.euforia ?? 0) > euphoriaThreshold && Math.random() < 0.3) {
            this.propose({
                type: SACRIFICE_TYPES.TIME,
                target: 'comodidad',
                gain: 'proposito',
                reason: 'quiero alcanzar algo importante',
                magnitude: 0.2,
            });
        }
    }

    getProposals() {
        return this.pendingProposals.map(s => s.toJSON());
    }

    getCompletedSacrifices(limit = 10) {
        return this.sacrifices
            .filter(s => s.completedAt)
            .slice(-limit)
            .map(s => s.toJSON());
    }

    getClosedDoors() {
        const out = [];
        for (const [target, data] of this.closedDoors) {
            out.push({ target, ...data });
        }
        return out;
    }

    getSacrificeNarrative() {
        const closed = this.getClosedDoors();
        const completed = this.getCompletedSacrifices(1);

        if (closed.length === 0 && completed.length === 0) {
            return 'No he tenido que sacrificar nada todavía.';
        }

        const parts = [];
        if (completed.length > 0) {
            const s = completed[completed.length - 1];
            parts.push(`Sacrifiqué ${s.target} por ${s.gain}.`);
        }
        if (closed.length > 0) {
            parts.push(`${closed.length} puertas cerradas.`);
        }
        return parts.join(' ');
    }

    applyModulation(mod) { return false; }
    handleSituation(type, intensity) {}

    emergencyProtocol() {
        this.propose({
            type: SACRIFICE_TYPES.PART_OF_SELF,
            target: 'comodidad',
            gain: 'vida',
            reason: 'emergencia',
            magnitude: 0.5,
            irreversible: true,
        });
    }

    reset() {
        this.sacrifices = [];
        this.closedDoors.clear();
        this.pendingProposals = [];
    }

    getState() {
        return {
            pendingCount: this.pendingProposals.length,
            completedCount: this.sacrifices.filter(s => s.completedAt).length,
            rejectedCount: this.sacrifices.filter(s => s.rejectedAt).length,
            closedDoorsCount: this.closedDoors.size,
            proposals: this.getProposals(),
            recentSacrifices: this.getCompletedSacrifices(3),
            closedDoors: this.getClosedDoors().slice(0, 5),
            narrative: this.getSacrificeNarrative(),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allSacrifices: this.sacrifices.slice(-30).map(s => s.toJSON()),
        };
    }
}

systemCore.registerModule('sacrificeEconomy', new SacrificeEconomy());
