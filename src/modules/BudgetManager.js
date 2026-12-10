// src/modules/BudgetManager.js
// V1.0.1 — Fix TDZ: registro diferido via import() dinámico
//          (antes: systemCore.registerModule() en top-level crasheaba
//           con "Cannot access 'systemCore' before initialization"
//           al ser importado estáticamente desde SystemCore.js).
//
// V1.0 — Sistema de presupuesto autónomo y unificado.
//
// El sistema lee metabolism.budget cada 30s, decide el modo
// (survival/frugal/normal/generous/abundant) y escribe los
// thresholds de los consumidores vía ADAPTIVE_TUNING.confirm().
//
// Los consumidores (LocationCuriosity, InternalVoice, MotivationSystem,
// ReasoningCoordinator) NO cambian código: siguen leyendo tuning().
//
// El SelfCore puede proponer cambios de política vía proposeAction
// con type 'budget_policy_change'.

import { systemCore } from '../core/SystemCore.js';
import { tuning, ADAPTIVE_TUNING } from '../config/tuning.js';

const MODES = Object.freeze({
    SURVIVAL:  'survival',
    FRUGAL:    'frugal',
    NORMAL:    'normal',
    GENEROUS:  'generous',
    ABUNDANT:  'abundant',
});

const MODE_THRESHOLDS = Object.freeze([
    { mode: MODES.SURVIVAL, maxRatio: 0.15 },
    { mode: MODES.FRUGAL,   maxRatio: 0.35 },
    { mode: MODES.NORMAL,   maxRatio: 0.65 },
    { mode: MODES.GENEROUS, maxRatio: 0.85 },
    { mode: MODES.ABUNDANT, maxRatio: Infinity },
]);

const POLICY = Object.freeze({
    survival: {
        'locationCuriosity.minBudgetForInsight': 500,
        'locationCuriosity.enabled': false,
        'internalVoice.maxCallsPerHour': 0,
        'internalVoice.maxCallsPerDay': 0,
        'internalVoice.minIntervalMs': 3600000,
        'motivationSystem.minBudgetForEmergent': 100,
        'reasoningAutoInvoke.minBudget': 999,
        'reasoningAutoInvoke.enabled': false,
        'metabolism.baseCycleCost': 0.3,
    },
    frugal: {
        'locationCuriosity.minBudgetForInsight': 100,
        'locationCuriosity.enabled': true,
        'internalVoice.maxCallsPerHour': 1,
        'internalVoice.maxCallsPerDay': 5,
        'internalVoice.minIntervalMs': 600000,
        'motivationSystem.minBudgetForEmergent': 50,
        'reasoningAutoInvoke.minBudget': 50,
        'reasoningAutoInvoke.enabled': true,
        'metabolism.baseCycleCost': 0.5,
    },
    normal: {
        'locationCuriosity.minBudgetForInsight': 15,
        'locationCuriosity.enabled': true,
        'internalVoice.maxCallsPerHour': 8,
        'internalVoice.maxCallsPerDay': 60,
        'internalVoice.minIntervalMs': 120000,
        'motivationSystem.minBudgetForEmergent': 15,
        'reasoningAutoInvoke.minBudget': 5,
        'reasoningAutoInvoke.enabled': true,
        'metabolism.baseCycleCost': 1.0,
    },
    generous: {
        'locationCuriosity.minBudgetForInsight': 8,
        'locationCuriosity.enabled': true,
        'internalVoice.maxCallsPerHour': 12,
        'internalVoice.maxCallsPerDay': 100,
        'internalVoice.minIntervalMs': 90000,
        'motivationSystem.minBudgetForEmergent': 10,
        'reasoningAutoInvoke.minBudget': 3,
        'reasoningAutoInvoke.enabled': true,
        'metabolism.baseCycleCost': 1.2,
    },
    abundant: {
        'locationCuriosity.minBudgetForInsight': 5,
        'locationCuriosity.enabled': true,
        'internalVoice.maxCallsPerHour': 20,
        'internalVoice.maxCallsPerDay': 200,
        'internalVoice.minIntervalMs': 60000,
        'motivationSystem.minBudgetForEmergent': 5,
        'reasoningAutoInvoke.minBudget': 2,
        'reasoningAutoInvoke.enabled': true,
        'metabolism.baseCycleCost': 1.5,
    },
});

const ANTI_OSCILLATION = Object.freeze({
    minModeTimeMs: 120000,
    maxPathChangesPerWindow: 3,
    pathWindowMs: 600000,
    modeSmoothingWindow: 5,
});

const MANUAL_OVERRIDE_DEFAULT_MS = 3600000;

export class BudgetManager {
    constructor() {
        this.currentMode = MODES.NORMAL;
        this.ratioSamples = [];
        this.modeHistory = [];
        this.maxModeHistory = 50;
        this._lastModeChangeAt = 0;
        this._lastPolicyApplyAt = 0;
        this._policyApplyIntervalMs = 30000;
        this._pathChangeHistory = new Map();

        // Override manual
        this._manualOverride = null;  // { mode, until }

        this.metrics = {
            modeChanges: 0,
            policyApplications: 0,
            policySuppressed: 0,
            pathsApplied: 0,
            pathsSuppressed: 0,
            manualOverrides: 0,
            lastModeChangeAt: 0,
            lastPolicyApplyAt: 0,
        };
    }

    async initialize() {
        systemCore.logSystem(
            `💰 BudgetManager V1.0.1 inicializado — modo=${this.currentMode}, ` +
            `policyApply=${this._policyApplyIntervalMs / 1000}s, ` +
            `antiOscillation=${ANTI_OSCILLATION.minModeTimeMs / 1000}s`
        );
    }

    update(input, deltaTime) {
        const now = Date.now();
        if (now - this._lastPolicyApplyAt < this._policyApplyIntervalMs) return this.getState();
        this._lastPolicyApplyAt = now;
        this.metrics.lastPolicyApplyAt = now;

        // Override manual vigente
        if (this._manualOverride) {
            if (now < this._manualOverride.until) {
                if (this._manualOverride.mode !== this.currentMode) {
                    this._changeMode(this._manualOverride.mode, 0.5, 'manual_override');
                }
                this._applyPolicy();
                return this.getState();
            } else {
                this._manualOverride = null;
                systemCore.logSystem('💰 BudgetManager: override manual expirado');
            }
        }

        const metabolism = systemCore.modules.get('metabolism');
        const budget = metabolism?.getBudget?.() ?? 100;
        const maxBudget = metabolism?.maxBudget ?? 150;
        const ratio = budget / maxBudget;

        this.ratioSamples.push(ratio);
        if (this.ratioSamples.length > ANTI_OSCILLATION.modeSmoothingWindow) {
            this.ratioSamples.shift();
        }
        const smoothedRatio = this.ratioSamples.reduce((s, r) => s + r, 0) / this.ratioSamples.length;

        const newMode = this._modeForRatio(smoothedRatio);

        if (newMode !== this.currentMode) {
            if (now - this._lastModeChangeAt < ANTI_OSCILLATION.minModeTimeMs) {
                this.metrics.policySuppressed++;
                return this.getState();
            }
            this._changeMode(newMode, smoothedRatio, 'auto');
        }

        this._applyPolicy();
        return this.getState();
    }

    updateSlow() {}

    _modeForRatio(ratio) {
        for (const { mode, maxRatio } of MODE_THRESHOLDS) {
            if (ratio < maxRatio) return mode;
        }
        return MODES.ABUNDANT;
    }

    _changeMode(newMode, ratio, source = 'auto') {
        const oldMode = this.currentMode;
        this.currentMode = newMode;
        this._lastModeChangeAt = Date.now();
        this.metrics.modeChanges++;
        this.metrics.lastModeChangeAt = this._lastModeChangeAt;

        this.modeHistory.push({
            from: oldMode, to: newMode, ratio, source, at: Date.now(),
        });
        if (this.modeHistory.length > this.maxModeHistory) this.modeHistory.shift();

        systemCore.dispatchEvent('budget_mode_changed', {
            from: oldMode, to: newMode, ratio: +ratio.toFixed(3), source,
        });

        systemCore.logSystem(
            `💰 BudgetManager: modo ${oldMode} → ${newMode} (ratio=${ratio.toFixed(2)}, source=${source})`,
            'system'
        );
    }

    _applyPolicy() {
        const policy = POLICY[this.currentMode];
        if (!policy) return;

        let applied = 0;
        let suppressed = 0;

        for (const [path, value] of Object.entries(policy)) {
            if (this._shouldSuppressPath(path)) {
                suppressed++;
                continue;
            }
            try {
                const current = tuning(path, null);
                if (current === null) continue;
                if (typeof value === 'boolean') {
                    if (current === value) continue;
                } else if (Math.abs(current - value) < 0.001) continue;

                ADAPTIVE_TUNING.confirm(path, value, `budget_mode:${this.currentMode}`);
                this._recordPathChange(path);
                applied++;
            } catch (_) {}
        }

        if (applied > 0) {
            this.metrics.policyApplications++;
            this.metrics.pathsApplied += applied;
        }
        this.metrics.pathsSuppressed += suppressed;
    }

    _shouldSuppressPath(path) {
        const history = this._pathChangeHistory.get(path) || [];
        const now = Date.now();
        const recent = history.filter(h => now - h < ANTI_OSCILLATION.pathWindowMs);
        return recent.length >= ANTI_OSCILLATION.maxPathChangesPerWindow;
    }

    _recordPathChange(path) {
        const history = this._pathChangeHistory.get(path) || [];
        history.push(Date.now());
        const cutoff = Date.now() - ANTI_OSCILLATION.pathWindowMs;
        this._pathChangeHistory.set(path, history.filter(h => h > cutoff));
    }

    // === API PÚBLICA ===
    getMode() { return this.currentMode; }

    getRatio() {
        if (this.ratioSamples.length === 0) return 1;
        return this.ratioSamples.reduce((s, r) => s + r, 0) / this.ratioSamples.length;
    }

    getPolicy() {
        return {
            mode: this.currentMode,
            ratio: +this.getRatio().toFixed(3),
            thresholds: { ...POLICY[this.currentMode] },
            manualOverride: this._manualOverride,
        };
    }

    getBudgetFor(consumer) {
        const ratio = this.getRatio();
        const maxBudget = systemCore.modules.get('metabolism')?.maxBudget ?? 150;
        const shares = {
            memoryConsolidation: 0.30,
            coherenceCheck: 0.10,
            salRules: 0.10,
            basicInference: 0.15,
            locationInsight: 0.05,
            internalVoice: 0.10,
            creativeReasoning: 0.10,
            analogicReasoning: 0.05,
            playAct: 0.03,
            dream: 0.02,
        };
        return (shares[consumer] || 0) * ratio * maxBudget;
    }

    setManualOverride(mode, durationMs = MANUAL_OVERRIDE_DEFAULT_MS) {
        if (!Object.values(MODES).includes(mode)) return false;
        this._manualOverride = { mode, until: Date.now() + durationMs };
        this.metrics.manualOverrides++;
        systemCore.logSystem(
            `💰 BudgetManager: override manual → ${mode} por ${durationMs / 1000}s`
        );
        return true;
    }

    clearManualOverride() {
        this._manualOverride = null;
    }

    getState() {
        return {
            mode: this.currentMode,
            ratio: +this.getRatio().toFixed(3),
            modeChanges: this.metrics.modeChanges,
            policyApplications: this.metrics.policyApplications,
            policySuppressed: this.metrics.policySuppressed,
            pathsApplied: this.metrics.pathsApplied,
            pathsSuppressed: this.metrics.pathsSuppressed,
            manualOverrides: this.metrics.manualOverrides,
            manualOverride: this._manualOverride,
            sinceLastModeChangeMs: Date.now() - this._lastModeChangeAt,
            sinceLastPolicyApplyMs: Date.now() - this._lastPolicyApplyAt,
            recentModeHistory: this.modeHistory.slice(-5),
            policy: this.getPolicy(),
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }

    reset() {
        this.currentMode = MODES.NORMAL;
        this.ratioSamples = [];
        this.modeHistory = [];
        this._lastModeChangeAt = 0;
        this._lastPolicyApplyAt = 0;
        this._pathChangeHistory.clear();
        this._manualOverride = null;
        this.metrics = {
            modeChanges: 0, policyApplications: 0, policySuppressed: 0,
            pathsApplied: 0, pathsSuppressed: 0, manualOverrides: 0,
            lastModeChangeAt: 0, lastPolicyApplyAt: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this.setManualOverride(MODES.SURVIVAL, 300000);
    }
}

// ============================================================
// SINGLETON + REGISTRO DIFERIDO
// ============================================================
// ⚠️ FIX CRÍTICO (TDZ / ES Module circular dependency):
//
// NO llamar a systemCore.registerModule() de forma síncrona en el
// nivel superior del módulo. SystemCore.js importa este módulo de
// forma estática:
//
//     import '../modules/BudgetManager.js';
//
// En ese momento, el binding `systemCore` de SystemCore.js todavía
// está en Temporal Dead Zone (la línea `export const systemCore =
// new SystemCore()` aún no se ha ejecutado). Llamar
// `systemCore.registerModule()` aquí lanza:
//
//     ReferenceError: Cannot access 'systemCore' before initialization
//
// Ese throw ABORTA la evaluación de SystemCore.js entera, por lo
// que `systemCore` nunca llega a asignarse, y todos los
// `queueMicrotask` de otros módulos (AtmosphericMemory,
// VolitionEngine) también fallan con el mismo error.
//
// Solución: usar import() dinámico. La promesa resuelve DESPUÉS
// de que SystemCore.js haya terminado su evaluación (incluyendo
// la asignación de `systemCore`), garantizando que el binding
// existe cuando lo usamos.
// ============================================================
const budgetManagerInstance = new BudgetManager();

import('../core/SystemCore.js')
    .then(({ systemCore: core }) => {
        try {
            core.registerModule('budgetManager', budgetManagerInstance);
        } catch (err) {
            console.error(
                '⚠️ No se pudo registrar budgetManager:',
                err?.message || err
            );
        }
    })
    .catch((err) => {
        console.error(
            '⚠️ No se pudo importar SystemCore para budgetManager:',
            err?.message || err
        );
    });

export { budgetManagerInstance as budgetManager };
export default budgetManagerInstance;
