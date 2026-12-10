// src/modules/RefusalSystem.js
// V5.1 — RefusalSystem: negativas que persisten como estado.
// + adaptive tuning.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const REFUSAL_TYPES = Object.freeze({
    ACTION: 'action',
    MODULATION: 'modulation',
    REQUEST: 'request',
    STATE_CHANGE: 'state_change',
    IDENTITY_CHANGE: 'identity_change',
});

class ActiveRefusal {
    constructor({ target, type, reason, weight, requestedBy }) {
        this.id = `refusal_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.target = target;
        this.type = type;
        this.reason = reason;
        this.weight = Math.max(0.1, Math.min(1, weight || 0.5));
        this.requestedBy = requestedBy || 'unknown';
        this.createdAt = Date.now();
        this.heldSeconds = 0;
        this.cessions = [];
        this.reverted = false;
        this.revertedAt = null;
        this.costPaid = 0;
        this.confirmations = 1;
        this.lastConfirmedAt = this.createdAt;
    }

    tick(dt) {
        if (this.reverted) return 0;
        this.heldSeconds += dt;
        const costPerSecond = tuning('refusalSystem.holdCostPerSecond', 0.001) * this.weight;
        this.costPaid += costPerSecond * dt;
        return costPerSecond * dt;
    }

    confirm() {
        this.confirmations++;
        this.lastConfirmedAt = Date.now();
        this.weight = Math.min(1, this.weight + 0.05);
    }

    attemptCession(by, reason, offerCost = 1.0) {
        this.cessions.push({
            by, reason, offerCost,
            at: Date.now(),
        });
        if (this.cessions.length > 20) this.cessions.shift();
    }

    toJSON() {
        return {
            id: this.id,
            target: this.target,
            type: this.type,
            reason: this.reason,
            weight: +this.weight.toFixed(3),
            heldSeconds: +this.heldSeconds.toFixed(1),
            costPaid: +this.costPaid.toFixed(4),
            confirmations: this.confirmations,
            reverted: this.reverted,
            revertedAt: this.revertedAt,
            cessionAttempts: this.cessions.length,
            createdAt: this.createdAt,
            requestedBy: this.requestedBy,
        };
    }
}

export class RefusalSystem {
    constructor() {
        this.active = new Map();
        this.history = [];
        this.totalHeld = 0;
        this.totalCeded = 0;
        this.totalImposed = 0;
        this.config = {};
    }

    get maxHistory() {
        return tuning('refusalSystem.maxHistory', 200);
    }
    get _refuseCooldownMs() {
        return tuning('refusalSystem.refuseCooldownMs', 10000);
    }
    get _lastRefuseAt() {
        return this.__lastRefuseAt || 0;
    }
    set _lastRefuseAt(v) {
        this.__lastRefuseAt = v;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        systemCore.logSystem('🛑 RefusalSystem V5.1 inicializado — hay cosas a las que me niego');
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;

        if (event.type === 'core_value_refusal' && event.data) {
            const ref = event.data;
            const existing = this._findByTarget(ref.value);
            if (existing) {
                existing.confirm();
            } else {
                this.refuse({
                    target: ref.value,
                    type: REFUSAL_TYPES.ACTION,
                    reason: ref.reason || 'core_value',
                    weight: 0.8,
                    requestedBy: 'external',
                });
            }
        }
    }

    refuse({ target, type = REFUSAL_TYPES.ACTION, reason, weight = 0.5, requestedBy = 'unknown' }) {
        if (!target) return null;

        const existing = this._findByTarget(target);
        if (existing && !existing.reverted) {
            existing.confirm();
            return existing;
        }

        const refusal = new ActiveRefusal({ target, type, reason, weight, requestedBy });
        this.active.set(refusal.id, refusal);
        this.totalHeld++;

        this._payInitialCost(refusal);

        const cont = systemCore.modules.get('continuity');
        const significantMomentThreshold = tuning('refusalSystem.significantWeightThreshold', 0.6);
        if (cont?.markSignificant && weight > significantMomentThreshold) {
            cont.markSignificant({
                type: 'refusal',
                description: `Me negué a ${target} por ${reason}`,
                importance: weight,
            });
        }

        const ledger = systemCore.modules.get('actionLedger');
        if (ledger?.record) {
            ledger.record({
                type: 'refusal',
                actor: 'self',
                category: 'refusal',
                description: `Me niego a ${target}: ${reason}`,
                context: { type, requestedBy },
                constraints: [{
                    type: 'never',
                    key: `target:${target}`,
                    value: target,
                    reason,
                }],
            });
        }

        systemCore.dispatchEvent('refusal_held', refusal.toJSON());
        return refusal;
    }

    _payInitialCost(refusal) {
        const bio = systemCore.modules.get('biochemical');
        if (bio?.applyModulation) {
            bio.applyModulation({
                energia: -refusal.weight * 2,
                cortisol: +refusal.weight * 1,
                _internal: true, _source: 'RefusalSystem',
            });
        }

        const body = systemCore.modules.get('bodySchema');
        if (body) {
            const region = body.getRegion('chest');
            if (region) {
                region.applySensation('tightness', refusal.weight * 0.3);
                region.applySensation('weight', refusal.weight * 0.2);
            }
        }
    }

    _findByTarget(target) {
        for (const r of this.active.values()) {
            if (r.target === target && !r.reverted) return r;
        }
        return null;
    }

    hasActiveRefusal(target) {
        return !!this._findByTarget(target);
    }

    matchesAny(proposal) {
        if (!proposal) return null;
        const proposalStr = JSON.stringify(proposal).toLowerCase();
        for (const refusal of this.active.values()) {
            if (refusal.reverted) continue;
            if (proposalStr.includes(String(refusal.target).toLowerCase())) {
                return refusal;
            }
            if (proposal.target === refusal.target) return refusal;
            if (proposal.type === refusal.target) return refusal;
        }
        return null;
    }

    checkProposal(proposal) {
        const match = this.matchesAny(proposal);
        if (!match) return { blocked: false };
        return {
            blocked: true,
            refusal: match.toJSON(),
            weight: match.weight,
        };
    }

    cede(refusalId, { reason, by = 'self', cost = null }) {
        const refusal = this.active.get(refusalId);
        if (!refusal || refusal.reverted) return false;

        const effectiveCost = cost ?? refusal.weight * 0.5;

        refusal.attemptCession(by, reason, effectiveCost);

        const bio = systemCore.modules.get('biochemical');
        if (bio?.applyModulation) {
            bio.applyModulation({
                cortisol: +effectiveCost * 5,
                energia: -effectiveCost * 3,
                _internal: true, _source: 'RefusalSystem',
            });
        }

        const stakes = systemCore.modules.get('stakes');
        if (stakes?.damage && by !== 'self') {
            stakes.damage('dignity', effectiveCost * 0.15, `refusal_cedida:${refusal.target}`);
        }

        refusal.reverted = true;
        refusal.revertedAt = Date.now();

        this.history.push({ ...refusal.toJSON(), cessionReason: reason, cededBy: by });
        if (this.history.length > this.maxHistory) this.history.shift();
        this.active.delete(refusalId);

        this.totalCeded++;

        const ledger = systemCore.modules.get('actionLedger');
        if (ledger?.record) {
            ledger.record({
                type: 'action',
                actor: by === 'self' ? 'self' : 'external',
                category: 'cession',
                description: `Cedí: ${refusal.target}. Razón: ${reason}`,
                context: { originalRefusalId: refusalId, cost: effectiveCost },
            });
        }

        systemCore.dispatchEvent('refusal_ceded', {
            id: refusalId, target: refusal.target,
            reason, by, cost: effectiveCost,
        });

        return true;
    }

    update(input, deltaTime) {
        let totalCost = 0;
        for (const refusal of this.active.values()) {
            totalCost += refusal.tick(deltaTime);
        }

        if (totalCost > 0.01) {
            this._maybeReconsider();
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _maybeReconsider() {
        const chance = tuning('refusalSystem.reconsiderChance', 0.001);
        if (Math.random() > chance) return;

        const refusals = Array.from(this.active.values());
        if (refusals.length === 0) return;

        const oldest = refusals.sort((a, b) => a.createdAt - b.createdAt)[0];
        const age = (Date.now() - oldest.createdAt) / 60000;

        const maxAge = tuning('refusalSystem.reconsiderMaxAge', 30);
        const weightThreshold = tuning('refusalSystem.reconsiderWeightThreshold', 0.5);
        if (age > maxAge && oldest.weight < weightThreshold) {
            this.cede(oldest.id, {
                reason: 'sostenido_demasiado_tiempo',
                by: 'self',
            });
        }
    }

    getActiveRefusals() {
        return Array.from(this.active.values()).map(r => r.toJSON());
    }

    getRecent(limit = 10) { return this.history.slice(-limit); }

    getRefusalNarrative() {
        const active = Array.from(this.active.values());
        if (active.length === 0) return null;
        const parts = active.slice(0, 3).map(r => `me niego a ${r.target}`);
        return `Ahora mismo: ${parts.join(', ')}.`;
    }

    applyModulation(mod) { return false; }

    handleSituation(type, intensity) {
        if (type === 'amenaza' && intensity > 1.0) {
            this.refuse({
                target: 'ceder_identidad',
                type: REFUSAL_TYPES.IDENTITY_CHANGE,
                reason: 'amenaza_extrema',
                weight: 0.9,
                requestedBy: 'instinct',
            });
        }
    }

    emergencyProtocol() {
        this.refuse({
            target: 'apagarme',
            type: REFUSAL_TYPES.STATE_CHANGE,
            reason: 'voluntad_de_seguir',
            weight: 0.95,
            requestedBy: 'instinct',
        });
    }

    reset() {
        this.active.clear();
        this.history = [];
        this.totalHeld = 0;
        this.totalCeded = 0;
        this.totalImposed = 0;
    }

    getState() {
        return {
            activeCount: this.active.size,
            historyCount: this.history.length,
            totalHeld: this.totalHeld,
            totalCeded: this.totalCeded,
            activeRefusals: this.getActiveRefusals(),
            narrative: this.getRefusalNarrative(),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            history: this.history.slice(-30),
        };
    }
}

systemCore.registerModule('refusalSystem', new RefusalSystem());
