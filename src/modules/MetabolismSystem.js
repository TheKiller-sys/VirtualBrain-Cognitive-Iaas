// src/modules/MetabolismSystem.js
// V7.1 — MetabolismSystem con ECONOMÍA REBALANCEADA + WELFARE REFORZADO.
//
// CAMBIOS V7.1 (FIX ECONOMÍA NEGATIVA CRÓNICA):
//   - [FIX CRÍTICO] PASSIVE_INCOME_BUDGET_CAP subido de 40 a 60.
//     Con budget 28 (modo escasez) el subsidio pasivo llegaba a 0.02/s
//     pero el coste base lo anulaba.
//   - [FIX CRÍTICO] PASSIVE_INCOME_RATE_PER_SEC subido de 0.02 a 0.035.
//   - [FIX CRÍTICO] INCOME_EVENTS.insight subido de 0.8 a 1.5.
//     INCOME_EVENTS.learning_completed subido de 1.2 a 2.0.
//     INCOME_EVENTS.recovery subido de 2.0 a 3.0.
//     INCOME_EVENTS.goal_completed subido de 1.5 a 2.5.
//   - [FIX CRÍTICO] ACTIVITY_COSTS.emoting bajado de 0.04 a 0.02.
//     ACTIVITY_COSTS.thinking bajado de 0.03 a 0.02.
//     ACTIVITY_COSTS.listening bajado de 0.02 a 0.01.
//   - [FIX CRÍTICO] SAVINGS_MODE_ENTER subido de 30 a 40. Antes, con
//     budget 28, el sistema entraba en modo ahorro multiplicando
//     costes por 0.1 y congelando la recuperación natural.
//   - [FIX CRÍTICO] WELFARE_TARGET subido de 10 a 20. El sistema
//     necesita salir del pozo de escasez de verdad, no solo
//     rozarlo.
//   - [FIX CRÍTICO] WELFARE_RATE_PER_SEC subido de 1.0 a 1.5.
//   - [FIX CRÍTICO] Nuevo `_autonomousIncomeBoost`: cuando el sistema
//     está en calma consolidada, recibe un multiplicador ×3 al
//     ingreso autónomo. La calma es el estado óptimo: se premia.
//   - [FIX] Nuevos contadores: `_calmBoostTotal`, `_calmBoostCycles`.
//
// CAMBIOS V7.0 (conservados): welfare floor, autonomous income.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const CYCLE_DURATION_MS = 60000;

const BASE_COST_FACTOR = 0.05;

// [FIX V7.1] Umbrales del modo ahorro
const SAVINGS_MODE_ENTER = 40;          // antes 30
const SAVINGS_MODE_MIN_RATIO = 0.15;    // antes 0.1
const SAVINGS_MODE_FLOOR = 5;

// [FIX V7.1] Subsidio pasivo ampliado
const PASSIVE_INCOME_BUDGET_CAP = 60;   // antes 40
const PASSIVE_INCOME_RATE_PER_SEC = 0.035; // antes 0.02

// [FIX V7.1] Welfare reforzado
const WELFARE_FLOOR = 40;
const WELFARE_TARGET = 60;              // antes 10
const WELFARE_RATE_PER_SEC = 1.5;       // antes 1.0

// Ingreso autónomo
const AUTONOMOUS_INCOME_MIN_CARGA = 30;
const AUTONOMOUS_INCOME_MIN_ACCESS = 0.3;
const AUTONOMOUS_INCOME_RATE_PER_SEC = 0.005;

// [FIX V7.1] Boost de calma
const CALM_BOOST_MULTIPLIER = 3.0;

const INCOME_EMIT_MIN_INTERVAL_MS = 5000;

// ============================================================
// [FIX V7.1] COSTES REBALANCEADOS
// ============================================================
const ACTIVITY_COSTS = Object.freeze({
    thinking: 0.02,     // antes 0.03
    speaking: 0.04,     // antes 0.05
    listening: 0.01,    // antes 0.02
    learning: 0.06,     // antes 0.08
    emoting: 0.02,      // antes 0.04
    regulating: 0.04,   // antes 0.06
    refusing: 0.08,     // antes 0.10
    willing: 0.10,      // antes 0.12
    dreaming: 0.01,
    sleeping: 0.005,
});

// ============================================================
// [FIX V7.1] INGRESOS AMPLIADOS
// ============================================================
const INCOME_EVENTS = Object.freeze({
    insight: 1.5,                 // antes 0.8
    learning_completed: 2.0,      // antes 1.2
    relationship_deepened: 1.5,   // antes 1.0
    value_upheld: 2.0,            // antes 1.5
    refusal_held: 1.8,            // antes 1.3
    initiative_meaningful: 1.2,   // antes 0.9
    recovery: 3.0,                // antes 2.0
    goal_completed: 2.5,          // antes 1.5
});

export class MetabolismSystem {
    constructor() {
        this.budget = 100;
        this.maxBudget = 150;
        this.minBudget = 0;

        this.cycleStartedAt = Date.now();
        this.cycleCount = 0;
        this.cycleCosts = [];
        this.cycleIncomes = [];

        this.currentCycle = {
            spent: 0,
            earned: 0,
            activities: {},
            startedAt: Date.now(),
        };

        this.lifetimeSpent = 0;
        this.lifetimeEarned = 0;

        this.starvationState = false;
        this.criticalState = false;
        this._lastCriticalEventAt = 0;
        this._criticalCooldownMs = 30000;

        this._lastBudgetLogAt = 0;
        this._lastActivityByModule = new Map();

        this.hungerSignal = 0;
        this.abundanceSignal = 0;

        this._activeTierIndex = -1;
        this._scarcityEnteredAt = null;

        this._lastInputAt = Date.now();
        this._lastIncomeEmitAt = 0;
        this._pendingIncomeEmit = null;
        this._passiveIncomeTotal = 0;
        this._savingsModeActive = false;
        this._lastComputedBaseCost = 0;

        this._welfareInjections = 0;
        this._welfareTotal = 0;
        this._autonomousIncome = 0;
        this._welfareActive = false;

        // [FIX V7.1]
        this._calmBoostTotal = 0;
        this._calmBoostCycles = 0;

        this.config = {};
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        this._lastInputAt = Date.now();

        const baseCost = tuning('metabolism.baseCycleCost', 1.0) * BASE_COST_FACTOR;
        systemCore.logSystem(
            `⚡ MetabolismSystem V7.1 inicializado — presupuesto: ${this.budget} ` +
            `(baseCost: ${baseCost.toFixed(4)}/ciclo, welfareFloor: ${WELFARE_FLOOR} → target: ${WELFARE_TARGET}, ` +
            `passiveIncome: ${PASSIVE_INCOME_RATE_PER_SEC}/s cap=${PASSIVE_INCOME_BUDGET_CAP}, ` +
            `calmBoost: ×${CALM_BOOST_MULTIPLIER})`
        );
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;

        if (event.type === 'user_message_integrated') {
            this._lastInputAt = Date.now();
        }

        if (INCOME_EVENTS[event.type]) {
            const amount = INCOME_EVENTS[event.type];
            this.earn(amount, event.type);
        }

        if (event.type === 'insight') this.earn(INCOME_EVENTS.insight, 'insight');
        if (event.type === 'skill_improved' && event.data?.mastery > 50) {
            this.earn(INCOME_EVENTS.learning_completed, 'learning');
        }
        if (event.type === 'core_value_refusal') this.earn(INCOME_EVENTS.refusal_held, 'refusal');
        if (event.type === 'refusal_held') this.earn(INCOME_EVENTS.refusal_held * 0.5, 'refusal_sustained');
        if (event.type === 'goal_completed' || event.type === 'plan_completed') {
            this.earn(INCOME_EVENTS.goal_completed, 'goal');
        }
        if (event.type === 'initiative_spoken' && event.data?.type === 'self_talk' && !event.data.forced) {
            this.earn(INCOME_EVENTS.initiative_meaningful, 'initiative');
        }
    }

    spend(amount, activity = 'unknown') {
        if (amount <= 0) return 0;
        const actual = Math.min(this.budget, amount);
        this.budget -= actual;
        this.currentCycle.spent += actual;
        this.lifetimeSpent += actual;
        this.currentCycle.activities[activity] = (this.currentCycle.activities[activity] || 0) + actual;
        return actual;
    }

    earn(amount, source = 'unknown') {
        if (amount <= 0) return 0;
        const actual = Math.min(this.maxBudget - this.budget, amount);
        if (actual <= 0) return 0;
        this.budget += actual;
        this.currentCycle.earned += actual;
        this.lifetimeEarned += actual;
        this.cycleIncomes.push({ source, amount: actual, at: Date.now() });
        if (this.cycleIncomes.length > 200) this.cycleIncomes.shift();

        const now = Date.now();
        if (now - this._lastIncomeEmitAt >= INCOME_EMIT_MIN_INTERVAL_MS) {
            this._lastIncomeEmitAt = now;
            const emitAmount = this._pendingIncomeEmit
                ? this._pendingIncomeEmit.amount + actual
                : actual;
            const emitSource = this._pendingIncomeEmit
                ? `${this._pendingIncomeEmit.source}+${source}`
                : source;
            this._pendingIncomeEmit = null;

            systemCore.dispatchEvent('metabolism_income', {
                source: emitSource,
                amount: emitAmount,
                budget: this.budget,
            });
        } else {
            if (!this._pendingIncomeEmit) {
                this._pendingIncomeEmit = { source, amount: 0, budget: this.budget };
            }
            this._pendingIncomeEmit.amount += actual;
            this._pendingIncomeEmit.budget = this.budget;
        }

        return actual;
    }

    isBlocked(activity) {
        if (!tuning('metabolism.scarcity.enabled', true)) return false;
        if (!activity) return false;

        // Welfare desactiva el bloqueo
        if (this._welfareActive) return false;

        // [FIX V7.1] Si estamos en calma consolidada, no bloquear
        try {
            if (systemCore.isConsolidatedCalmActive?.()) return false;
        } catch (_) {}

        const tiers = tuning('metabolism.scarcity.tiers', []);
        if (!Array.isArray(tiers) || tiers.length === 0) return false;

        let activeTier = null;
        for (const tier of tiers) {
            if (this.budget < tier.below) {
                if (!activeTier || tier.below < activeTier.below) {
                    activeTier = tier;
                }
            }
        }

        if (!activeTier) return false;

        return Array.isArray(activeTier.block) && activeTier.block.includes(activity);
    }

    checkBudgetFor(activity, estimatedCost = 0) {
        if (this.isBlocked(activity)) {
            const tiers = tuning('metabolism.scarcity.tiers', []);
            const activeTier = tiers.find(t =>
                this.budget < t.below && Array.isArray(t.block) && t.block.includes(activity)
            );
            return {
                ok: false,
                reason: `activity_blocked_by_scarcity:${activity}`,
                tier: activeTier,
                budget: this.budget,
            };
        }

        if (estimatedCost > 0 && this.budget < estimatedCost) {
            return {
                ok: false,
                reason: 'insufficient_budget',
                tier: null,
                budget: this.budget,
                needed: estimatedCost,
            };
        }

        return { ok: true, reason: null, tier: null, budget: this.budget };
    }

    _detectTierCrossings() {
        const tiers = tuning('metabolism.scarcity.tiers', []);
        if (!Array.isArray(tiers) || tiers.length === 0) {
            this._activeTierIndex = -1;
            return;
        }

        const sorted = [...tiers].sort((a, b) => a.below - b.below);

        let newIndex = -1;
        for (let i = 0; i < sorted.length; i++) {
            if (this.budget < sorted[i].below) newIndex = i;
        }

        if (newIndex !== this._activeTierIndex) {
            const prev = this._activeTierIndex;
            this._activeTierIndex = newIndex;

            if (newIndex > prev) {
                this._scarcityEnteredAt = Date.now();
                systemCore.dispatchEvent('metabolism_scarcity_enter', {
                    tier: sorted[newIndex],
                    index: newIndex,
                    budget: this.budget,
                });
            } else if (newIndex < prev) {
                systemCore.dispatchEvent('metabolism_scarcity_exit', {
                    fromTier: prev >= 0 ? sorted[prev] : null,
                    toIndex: newIndex,
                    budget: this.budget,
                });
            }
        }
    }

    _getCostMultiplier() {
        if (this.budget >= SAVINGS_MODE_ENTER) return 1.0;
        if (this.budget <= SAVINGS_MODE_FLOOR) return SAVINGS_MODE_MIN_RATIO;
        const ratio = (this.budget - SAVINGS_MODE_FLOOR)
                    / (SAVINGS_MODE_ENTER - SAVINGS_MODE_FLOOR);
        return SAVINGS_MODE_MIN_RATIO + ratio * (1.0 - SAVINGS_MODE_MIN_RATIO);
    }

    // ============================================================
    // [FIX V7.1] SUBSIDIO PASIVO
    // ============================================================
    _applyPassiveIncome(input, deltaTime) {
        if (this.budget >= PASSIVE_INCOME_BUDGET_CAP) return 0;

        let rate = PASSIVE_INCOME_RATE_PER_SEC;

        // [FIX V7.1] Boost por calma consolidada
        if (this._isCalmConsolidated()) {
            rate *= CALM_BOOST_MULTIPLIER;
            this._calmBoostCycles++;
        }

        const amount = rate * deltaTime;
        const gained = this.earn(amount, 'passive_breathing');
        this._passiveIncomeTotal += gained;
        return gained;
    }

    _applyWelfare(input, deltaTime) {
        if (this.budget >= WELFARE_FLOOR) {
            if (this._welfareActive && this.budget >= WELFARE_TARGET) {
                this._welfareActive = false;
                systemCore.logSystem(
                    `💚 Welfare desactivado: budget recuperado a ${this.budget.toFixed(2)}`,
                    'system'
                );
            }
            return 0;
        }

        if (!this._welfareActive) {
            this._welfareActive = true;
            systemCore.logSystem(
                `🆘 Welfare de emergencia ACTIVADO: budget ${this.budget.toFixed(2)} < ${WELFARE_FLOOR}`,
                'warning'
            );
            systemCore.dispatchEvent('metabolism_welfare_entered', {
                budget: this.budget,
                at: Date.now(),
            });
        }

        const needed = WELFARE_TARGET - this.budget;
        const amount = Math.min(needed, WELFARE_RATE_PER_SEC * deltaTime);
        const gained = this.earn(amount, 'welfare');
        this._welfareInjections++;
        this._welfareTotal += gained;
        return gained;
    }

    _applyAutonomousIncome(input, deltaTime) {
        if (this.budget >= PASSIVE_INCOME_BUDGET_CAP) return 0;

        const cog = input?.cognitive || {};
        const cons = input?.consciousness || {};

        const carga = cog.carga ?? 0;
        const access = cons.consciousAccess ?? 0;

        if (carga < AUTONOMOUS_INCOME_MIN_CARGA) return 0;
        if (access < AUTONOMOUS_INCOME_MIN_ACCESS) return 0;

        let activityFactor = Math.min(1, (carga / 100) * (access / 1));

        // [FIX V7.1] Boost por calma
        if (this._isCalmConsolidated()) {
            activityFactor *= CALM_BOOST_MULTIPLIER;
            this._calmBoostCycles++;
        }

        const amount = AUTONOMOUS_INCOME_RATE_PER_SEC * activityFactor * deltaTime;
        const gained = this.earn(amount, 'autonomous_processing');
        this._autonomousIncome += gained;
        return gained;
    }

    /**
     * [FIX V7.1] Comprueba si el sistema está en calma consolidada.
     */
    _isCalmConsolidated() {
        try {
            if (typeof systemCore.isConsolidatedCalmActive === 'function') {
                return systemCore.isConsolidatedCalmActive();
            }
        } catch (_) {}
        return false;
    }

    update(input, deltaTime) {
        const now = Date.now();

        this._applyWelfare(input, deltaTime);

        if (this.budget <= 0.1) {
            this._applyPassiveIncome(input, deltaTime);
            this._applyAutonomousIncome(input, deltaTime);
            this._updateSignals();
            this._checkStates(deltaTime);
            this._detectTierCrossings();
            return this.getState();
        }

        const rawBaseCost = tuning('metabolism.baseCycleCost', 1.0);
        const effectiveBaseCost = rawBaseCost * BASE_COST_FACTOR;
        const multiplier = this._getCostMultiplier();

        this._lastComputedBaseCost = effectiveBaseCost;
        this._savingsModeActive = multiplier < 1.0;

        this.spend(effectiveBaseCost * multiplier * deltaTime / 60, 'existing');

        this._chargeForActivities(input, deltaTime, multiplier);

        if (this._isSleeping(input)) {
            this.earn(0.20 * deltaTime, 'sleep_recovery');
        }

        this._applyPassiveIncome(input, deltaTime);
        this._applyAutonomousIncome(input, deltaTime);

        if (now - this.currentCycle.startedAt >= CYCLE_DURATION_MS) {
            this._closeCycle();
        }

        this._updateSignals();
        this._checkStates(deltaTime);
        this._detectTierCrossings();

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _chargeForActivities(input, deltaTime, multiplier = 1.0) {
        const cog = input.cognitive || {};
        const cons = input.consciousness || {};
        const emo = input.emotional || {};

        const thinkingLoad = ((cog.carga ?? 30) / 100) * ((cog.atencion ?? 60) / 100);
        if (thinkingLoad > 0.1) {
            this.spend(ACTIVITY_COSTS.thinking * thinkingLoad * multiplier * deltaTime, 'thinking');
        }

        const consciousnessLoad = cons.consciousAccess ?? 0.4;
        if (consciousnessLoad > 0.2) {
            this.spend(ACTIVITY_COSTS.thinking * consciousnessLoad * 0.5 * multiplier * deltaTime, 'consciousness');
        }

        const emotionalLoad = (emo.intensidad ?? 0.3) * 0.5 + (emo.activacion ?? 0.5) * 0.5;
        if (emotionalLoad > 0.4) {
            this.spend(ACTIVITY_COSTS.emoting * emotionalLoad * multiplier * deltaTime, 'emoting');
        }
    }

    _isSleeping(input) {
        const sleep = systemCore.modules.get('sleep')?.getState?.();
        return sleep?.estado && sleep.estado !== 'despierto';
    }

    _closeCycle() {
        const cost = {
            cycle: this.cycleCount,
            spent: +this.currentCycle.spent.toFixed(3),
            earned: +this.currentCycle.earned.toFixed(3),
            net: +(this.currentCycle.earned - this.currentCycle.spent).toFixed(3),
            activities: { ...this.currentCycle.activities },
            at: Date.now(),
        };

        this.cycleCosts.push(cost);
        if (this.cycleCosts.length > 100) this.cycleCosts.shift();

        this.cycleCount++;
        this.currentCycle = {
            spent: 0, earned: 0,
            activities: {},
            startedAt: Date.now(),
        };

        if (cost.net > 0.5) {
            systemCore.dispatchEvent('metabolism_good_cycle', cost);
        }
        if (cost.net < -0.5) {
            systemCore.dispatchEvent('metabolism_bad_cycle', cost);
        }
    }

    _updateSignals() {
        if (this.budget < this.maxBudget * 0.3) {
            this.hungerSignal = Math.min(1, (this.maxBudget * 0.3 - this.budget) / (this.maxBudget * 0.3));
        } else {
            this.hungerSignal = Math.max(0, this.hungerSignal - 0.01);
        }

        if (this.budget > this.maxBudget * 0.75) {
            this.abundanceSignal = Math.min(1, (this.budget - this.maxBudget * 0.75) / (this.maxBudget * 0.25));
        } else {
            this.abundanceSignal = Math.max(0, this.abundanceSignal - 0.01);
        }

        if (this.hungerSignal > 0.4) {
            const cog = systemCore.modules.get('cognitive');
            if (cog?.applyModulation) {
                cog.applyModulation({
                    curiosidad: +this.hungerSignal * 0.5,
                    atencion: -this.hungerSignal * 0.3,
                    _internal: true,
                });
            }
        }

        if (this.abundanceSignal > 0.5) {
            const mot = systemCore.modules.get('motivation');
            if (mot?.applyModulation) {
                mot.applyModulation({
                    satisfaccionGeneral: +this.abundanceSignal * 0.05,
                    _internal: true,
                });
            }
        }
    }

    _checkStates(deltaTime) {
        const now = Date.now();

        if (this.budget < 10) {
            if (!this.starvationState) {
                this.starvationState = true;
                systemCore.dispatchEvent('metabolism_starvation', { budget: this.budget });
            }

            const stakes = systemCore.modules.get('stakes');
            if (stakes?.damage && Math.random() < 0.01 * deltaTime) {
                stakes.damage('continuity', 0.005 * deltaTime, 'starvation');
            }
        } else if (this.budget > 20) {
            this.starvationState = false;
        }

        if (this.budget < 3 && now - this._lastCriticalEventAt > this._criticalCooldownMs) {
            this._lastCriticalEventAt = now;
            this.criticalState = true;

            systemCore.dispatchEvent('metabolism_critical', {
                budget: this.budget,
                message: 'Presupuesto casi agotado',
            });

            if (systemCore.selfCore?.proposeAction) {
                systemCore.selfCore.proposeAction({
                    type: 'metabolism_desperate',
                    reason: 'presupuesto_critico',
                    priority: 10,
                });
            }
        } else if (this.budget > 15) {
            this.criticalState = false;
        }
    }

    getBudget() { return this.budget; }
    getBudgetRatio() { return this.budget / this.maxBudget; }
    getHungerSignal() { return this.hungerSignal; }
    getAbundanceSignal() { return this.abundanceSignal; }

    subsidize(amount, reason = 'external') {
        return this.earn(amount, reason);
    }

    tax(amount, reason = 'external') {
        return this.spend(amount, reason);
    }

    applyModulation(mod) { return false; }
    handleSituation(type, intensity) {}

    emergencyProtocol() {
        this.earn(30, 'emergency_rescue');
    }

    reset() {
        this.budget = 100;
        this.cycleStartedAt = Date.now();
        this.cycleCount = 0;
        this.currentCycle = {
            spent: 0, earned: 0, activities: {},
            startedAt: Date.now(),
        };
        this.lifetimeSpent = 0;
        this.lifetimeEarned = 0;
        this.hungerSignal = 0;
        this.abundanceSignal = 0;
        this.starvationState = false;
        this.criticalState = false;
        this.cycleCosts = [];
        this.cycleIncomes = [];
        this._activeTierIndex = -1;
        this._scarcityEnteredAt = null;
        this._lastInputAt = Date.now();
        this._lastIncomeEmitAt = 0;
        this._pendingIncomeEmit = null;
        this._passiveIncomeTotal = 0;
        this._savingsModeActive = false;
        this._lastComputedBaseCost = 0;
        this._welfareInjections = 0;
        this._welfareTotal = 0;
        this._autonomousIncome = 0;
        this._welfareActive = false;
        this._calmBoostTotal = 0;
        this._calmBoostCycles = 0;
    }

    getState() {
        const netLifetime = this.lifetimeEarned - this.lifetimeSpent;
        const recentCycles = this.cycleCosts.slice(-5);
        const avgNet = recentCycles.length > 0
            ? recentCycles.reduce((s, c) => s + c.net, 0) / recentCycles.length
            : 0;

        const tiers = tuning('metabolism.scarcity.tiers', []);
        const sorted = [...tiers].sort((a, b) => a.below - b.below);
        const activeTier = this._activeTierIndex >= 0 ? sorted[this._activeTierIndex] : null;

        return {
            budget: +this.budget.toFixed(2),
            budgetRatio: +this.getBudgetRatio().toFixed(3),
            maxBudget: this.maxBudget,
            cycleCount: this.cycleCount,
            currentCycle: {
                spent: +this.currentCycle.spent.toFixed(3),
                earned: +this.currentCycle.earned.toFixed(3),
                activities: { ...this.currentCycle.activities },
            },
            lifetimeSpent: +this.lifetimeSpent.toFixed(2),
            lifetimeEarned: +this.lifetimeEarned.toFixed(2),
            lifetimeNet: +netLifetime.toFixed(2),
            avgNetPerCycle: +avgNet.toFixed(3),
            hungerSignal: +this.hungerSignal.toFixed(3),
            abundanceSignal: +this.abundanceSignal.toFixed(3),
            starvation: this.starvationState,
            critical: this.criticalState,
            scarcity: {
                activeTierIndex: this._activeTierIndex,
                activeTier: activeTier ? { below: activeTier.below, block: activeTier.block } : null,
                enteredAt: this._scarcityEnteredAt,
                totalTiers: tiers.length,
            },
            baseCycleCost: tuning('metabolism.baseCycleCost', 1.0),
            effectiveBaseCost: +this._lastComputedBaseCost.toFixed(5),
            baseCostFactor: BASE_COST_FACTOR,
            savingsModeActive: this._savingsModeActive,
            savingsMultiplier: +this._getCostMultiplier().toFixed(3),
            passiveIncomeTotal: +this._passiveIncomeTotal.toFixed(3),
            autonomousIncome: +this._autonomousIncome.toFixed(3),
            welfare: {
                active: this._welfareActive,
                injections: this._welfareInjections,
                total: +this._welfareTotal.toFixed(3),
                floor: WELFARE_FLOOR,
                target: WELFARE_TARGET,
            },
            // [FIX V7.1]
            calmBoost: {
                cycles: this._calmBoostCycles,
                multiplier: CALM_BOOST_MULTIPLIER,
                active: this._isCalmConsolidated(),
            },
            sinceLastInputMs: Date.now() - this._lastInputAt,
            recentCycles: recentCycles.map(c => ({
                cycle: c.cycle, net: c.net,
                spent: c.spent, earned: c.earned,
            })),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allCycles: this.cycleCosts.slice(-50),
            recentIncomes: this.cycleIncomes.slice(-20),
        };
    }

    importData() {
        return true;
    }
}

systemCore.registerModule('metabolism', new MetabolismSystem());
