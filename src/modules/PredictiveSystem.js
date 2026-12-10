// src/modules/PredictiveSystem.js
// V5.6 — PredictiveSystem con RATE LIMITER MULTI-MODULADOR.
//
// CAMBIOS V5.6 (FIX SUSTRATO AGITADO POR CORTISOL/NORADRENALINA):
//   - [FIX CRÍTICO] El sistema anterior solo limitaba la inyección de
//     dopamina. Cuando el RPE era negativo, inyectaba CORTISOL y
//     NORADRENALINA sin ningún límite, saturando esos moduladores.
//     Ahora hay un `_neuromodulatorBudgets` con presupuesto separado
//     por modulador:
//       · dopamina:  ±3 puntos/segundo
//       · cortisol:  ±2 puntos/segundo
//       · noradrenalina: ±2 puntos/segundo
//   - [FIX CRÍTICO] Nuevo `_applyNeuralModulators(rpe, surprise)` que
//     centraliza TODA la inyección de neuromoduladores desde el RPE
//     y aplica el presupuesto correcto a cada uno.
//   - [FIX CRÍTICO] El cortisol ahora también se inyecta desde aquí
//     cuando RPE < -0.3 (antes solo lo hacía CoherencePressure, y
//     además este módulo no lo limitaba).
//   - [FIX CRÍTICO] La noradrenalina se inyecta desde aquí cuando
//     RPE < -0.2 Y hay sorpresa alta (> 0.4), con límite por segundo.
//   - [FIX] Nuevos contadores en `metrics`: dopamineInjectionsBlocked,
//     cortisolInjectionsBlocked, noradrenalineInjectionsBlocked,
//     dopamineInjectedTotal, cortisolInjectedTotal,
//     noradrenalineInjectedTotal.
//   - [FIX] Constante exportada `NEUROMODULATOR_BUDGET` para diagnóstico
//     externo.
//
// CAMBIOS V5.5 (conservados): rpe clamp, dopamine budget, rewards clamp.
// CAMBIOS V5.4 (conservados): neural readout status.
// CAMBIOS V5.3 (conservados): dimensional surprises, explorations.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const MODALITIES = {
    bio_energia:    { source: 'biochemical', field: 'energia',   scale: 100, baseWeight: 1.0, dimension: 'bio' },
    bio_cortisol:   { source: 'biochemical', field: 'cortisol',  scale: 100, baseWeight: 0.8, dimension: 'bio' },
    bio_dopamina:   { source: 'biochemical', field: 'dopamina',  scale: 100, baseWeight: 0.7, dimension: 'bio' },
    bio_oxigeno:    { source: 'biochemical', field: 'oxigeno',   scale: 100, baseWeight: 1.2, dimension: 'bio' },
    bio_toxicidad:  { source: 'biochemical', field: 'toxicidad', scale: 100, baseWeight: 1.1, dimension: 'bio' },
    emo_alegria:    { source: 'emotional',   field: 'alegria',   scale: 100, baseWeight: 0.9, dimension: 'emo' },
    emo_ansiedad:   { source: 'emotional',   field: 'ansiedad',  scale: 100, baseWeight: 1.0, dimension: 'emo' },
    emo_miedo:      { source: 'emotional',   field: 'miedo',     scale: 100, baseWeight: 1.3, dimension: 'emo' },
    emo_tristeza:   { source: 'emotional',   field: 'tristeza',  scale: 100, baseWeight: 0.9, dimension: 'emo' },
    cog_atencion:   { source: 'cognitive',   field: 'atencion',  scale: 100, baseWeight: 0.8, dimension: 'cog' },
    cog_carga:      { source: 'cognitive',   field: 'carga',     scale: 100, baseWeight: 0.7, dimension: 'cog' },
    cog_curiosidad: { source: 'cognitive',   field: 'curiosidad',scale: 100, baseWeight: 0.6, dimension: 'cog' },
    cog_fluidez:    { source: 'cognitive',   field: 'fluidez',   scale: 100, baseWeight: 0.7, dimension: 'cog' },
};

const SURPRISE_GRADES = [
    { level: 'micro',    threshold: 0.08, weight: 1 },
    { level: 'minor',    threshold: 0.15, weight: 2 },
    { level: 'moderate', threshold: 0.25, weight: 3 },
    { level: 'major',    threshold: 0.40, weight: 4 },
    { level: 'critical', threshold: 0.60, weight: 5 },
];

// ============================================================
// LÍMITES DUROS PARA INYECCIÓN DE NEUROMODULADORES
// ============================================================
const RPE_CLAMP_MIN = -1.0;
const RPE_CLAMP_MAX = 1.0;
const NEUROMODULATOR_INJECTION_PER_TICK_MAX = 3.0;

// [FIX V5.6] Presupuesto por modulador, por segundo
export const NEUROMODULATOR_BUDGET = Object.freeze({
    dopamina:      3.0,
    cortisol:      2.0,
    noradrenalina: 2.0,
});

const NEUROMODULATOR_BUDGET_WINDOW_MS = 1000;

// Umbrales de disparo
const CORTISOL_RPE_THRESHOLD = -0.30;      // RPE < -0.30 inyecta cortisol
const NORADRENALINE_RPE_THRESHOLD = -0.20; // RPE < -0.20 + sorpresa alta → noradrenalina
const NORADRENALINE_SURPRISE_THRESHOLD = 0.40;

// ============================================================
// EXPECTED REWARD BIOGRAPHY
// ============================================================
class ExpectedRewardBiography {
    constructor(initial = 0.5) {
        this.value = initial;
        this.history = [];
        this.maxHistory = 200;
    }

    update(reward, alpha = 0.1) {
        let cleanReward = reward;

        if (!Number.isFinite(cleanReward)) cleanReward = 0.5;

        if (cleanReward < 0) cleanReward = 0;
        else if (cleanReward > 1) cleanReward = 1;

        const previous = this.value;
        this.value = previous * (1 - alpha) + cleanReward * alpha;
        const delta = this.value - previous;

        if (Math.abs(delta) > 0.005) {
            this.history.push({
                from: previous, to: this.value, delta, reward: cleanReward,
                at: Date.now(), simTime: systemCore.systemTime,
            });
            if (this.history.length > this.maxHistory) this.history.shift();
        }
        return delta;
    }

    getTrend(windowSize = 20) {
        const recent = this.history.slice(-windowSize);
        if (recent.length < 2) return 0;
        return recent[recent.length - 1].to - recent[0].from;
    }

    getBiography() {
        const trend = this.getTrend(20);
        let direction = 'stable';
        if (trend > 0.02) direction = 'rising';
        else if (trend < -0.02) direction = 'falling';

        return {
            current: +this.value.toFixed(4),
            trend: +trend.toFixed(4),
            direction,
            recentChanges: this.history.slice(-10),
            totalChanges: this.history.length,
        };
    }

    export() {
        return { value: this.value, history: this.history.slice(-150) };
    }

    import(data) {
        if (!data) return false;
        if (typeof data.value === 'number' && Number.isFinite(data.value)) {
            this.value = Math.max(0, Math.min(1, data.value));
        }
        if (Array.isArray(data.history)) {
            this.history = data.history.slice(-this.maxHistory);
        }
        return true;
    }
}

// ============================================================
// [FIX V5.6] NEUROMODULATOR BUDGET TRACKER
// ============================================================
/**
 * Gestiona el presupuesto de inyección por segundo para cada
 * modulador. Evita que un RPE pegado inunde el sistema de
 * dopamina, cortisol o noradrenalina.
 */
class NeuromodulatorBudgetTracker {
    constructor() {
        this.budgets = {};
        for (const [mod, max] of Object.entries(NEUROMODULATOR_BUDGET)) {
            this.budgets[mod] = {
                used: 0,
                windowStart: Date.now(),
                max,
                injectedTotal: 0,
                blocked: 0,
            };
        }
    }

    /**
     * Solicita permiso para inyectar `amount` de `modulator`.
     * Devuelve el amount REALMENTE permitido (puede ser menor, o 0).
     */
    request(modulator, amount) {
        if (!Number.isFinite(amount) || amount === 0) return 0;
        const b = this.budgets[modulator];
        if (!b) return 0;

        const now = Date.now();
        if (now - b.windowStart > NEUROMODULATOR_BUDGET_WINDOW_MS) {
            b.used = 0;
            b.windowStart = now;
        }

        const sign = Math.sign(amount);
        const absAmount = Math.abs(amount);
        const usedAbs = Math.abs(b.used);
        const remaining = b.max - usedAbs;

        if (remaining <= 0) {
            b.blocked++;
            return 0;
        }

        const allowedAbs = Math.min(absAmount, remaining);
        const allowed = sign * allowedAbs;

        b.used += allowed;
        b.injectedTotal += allowedAbs;

        return allowed;
    }

    getStats() {
        const out = {};
        for (const [mod, b] of Object.entries(this.budgets)) {
            out[mod] = {
                used: +b.used.toFixed(3),
                max: b.max,
                injectedTotal: +b.injectedTotal.toFixed(3),
                blocked: b.blocked,
            };
        }
        return out;
    }

    reset() {
        for (const b of Object.values(this.budgets)) {
            b.used = 0;
            b.windowStart = Date.now();
            b.injectedTotal = 0;
            b.blocked = 0;
        }
    }
}

// ============================================================
// PREDICTIVE SYSTEM V5.6
// ============================================================
export class PredictiveSystem {
    constructor() {
        this.predictions = new Map();
        this.errors = new Map();
        this.errorWeights = new Map();
        this.errorsHistory = new Map();
        this.dimensionalSurprises = { bio: 0, emo: 0, cog: 0 };

        this.lastRPE = 0;
        this.totalRPE = 0;
        this.globalSurprise = 0;
        this.surpriseEvents = [];
        this._surpriseGrades = [];

        this.expectedRewards = {
            bio: new ExpectedRewardBiography(0.5),
            emo: new ExpectedRewardBiography(0.5),
            cog: new ExpectedRewardBiography(0.5),
        };
        this.rpePerDimension = { bio: 0, emo: 0, cog: 0 };

        this.rpeHistory = [];
        this._lastRPEAt = 0;

        this._explorations = [];

        this.metrics = {
            cwmObservations: 0,
            cwmErrors: 0,
            lastCwmPush: 0,
            neuralReads: 0,
            neuralSurprises: 0,
            lastNeuralReadAt: 0,
            neuralReadErrors: 0,
            neuralReadsSkipped: 0,
            // V5.5
            rewardsClamped: 0,
            rpeClamped: 0,
            // [FIX V5.6] Neuromodulator injection tracking
            dopamineInjectionsBlocked: 0,
            cortisolInjectionsBlocked: 0,
            noradrenalineInjectionsBlocked: 0,
            dopamineInjectedTotal: 0,
            cortisolInjectedTotal: 0,
            noradrenalineInjectedTotal: 0,
        };

        this._lastNeuralSignals = null;

        // [FIX V5.6] Budget multi-modulador
        this._budget = new NeuromodulatorBudgetTracker();

        this._initialized = false;
    }

    async initialize() {
        for (const key of Object.keys(MODALITIES)) {
            this.predictions.set(key, 50);
            this.errors.set(key, 0);
            this.errorWeights.set(key, 1.0);
            this.errorsHistory.set(key, []);
        }
        this._initialized = true;
        systemCore.logSystem('🔮 PredictiveSystem V5.6 inicializado (rpe clamp + multi-modulator budget)');
    }

    update(input, dt) {
        if (!this._initialized) return this.getState();

        const lr = tuning('predictive.learningRate', 0.15);

        let totalWeightedErr = 0;
        let totalWeight = 0;

        for (const [key, cfg] of Object.entries(MODALITIES)) {
            const src = input[cfg.source] || {};
            const actual = src[cfg.field] ?? 50;
            const predicted = this.predictions.get(key) ?? 50;
            const err = (actual - predicted) / cfg.scale;
            const weight = this._errorWeight(key, cfg, input);
            this.errorWeights.set(key, weight);

            const weightedErr = Math.abs(err) * weight;
            this.errors.set(key, err);

            const h = this.errorsHistory.get(key);
            if (h) {
                h.push({ err, weight, at: Date.now() });
                if (h.length > 30) h.shift();
            }

            totalWeightedErr += weightedErr;
            totalWeight += weight;

            this.predictions.set(key, predicted * (1 - lr) + actual * lr);
        }

        this.globalSurprise = totalWeight > 0 ? totalWeightedErr / totalWeight : 0;

        this._computeDimensionalSurprises();

        this._integrateNeuralSignals(input);

        this._computeRPE(input);
        this._evaluateSurprise(this.globalSurprise, input);
        this._maybeExploreWithNoise(input, dt);

        this._feedCWM(input);

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        const cutoff = Date.now() - 120000;
        this.surpriseEvents = this.surpriseEvents.filter(e => e.timestamp > cutoff);
    }

    _integrateNeuralSignals(input) {
        const enabled = tuning('predictive.neuralReadoutEnabled', true);
        if (!enabled) {
            this.metrics.neuralReadsSkipped++;
            return;
        }

        const arch = systemCore.neuralArchitect;

        if (!arch || arch.built !== true) {
            this.metrics.neuralReadsSkipped++;
            return;
        }

        if (typeof arch.getBehavioralSignals !== 'function') {
            this.metrics.neuralReadErrors++;
            return;
        }

        let signals;
        try {
            signals = arch.getBehavioralSignals();
            this.metrics.neuralReads++;
            this.metrics.lastNeuralReadAt = Date.now();
        } catch (err) {
            this.metrics.neuralReadErrors++;
            return;
        }

        if (!signals || Object.keys(signals).length === 0) return;

        this._lastNeuralSignals = signals;

        const weight = tuning('predictive.neuralReadoutWeight', 0.15);
        const populations = tuning('predictive.neuralReadoutPopulations',
            ['amygdala_ce', 'vta', 'cortex_l23', 'hippocampus_ca1']);

        const emo = input.emotional || {};
        const bio = input.biochemical || {};

        let neuralDiscrepancy = 0;
        let nCompared = 0;

        if (signals.fear !== undefined) {
            const substrateFear = signals.fear;
            const moduleFear = (emo.miedo ?? 0) / 100;
            neuralDiscrepancy += Math.abs(substrateFear - moduleFear);
            nCompared++;
        }

        if (signals.reward !== undefined) {
            const substrateReward = signals.reward;
            const moduleReward = (bio.dopamina ?? 50) / 100;
            neuralDiscrepancy += Math.abs(substrateReward - moduleReward);
            nCompared++;
        }

        if (signals.alertness !== undefined) {
            const substrateAlertness = signals.alertness;
            const moduleAlertness = (bio.noradrenalina ?? 50) / 100;
            neuralDiscrepancy += Math.abs(substrateAlertness - moduleAlertness);
            nCompared++;
        }

        if (signals.calm !== undefined) {
            const substrateCalm = signals.calm;
            const moduleCalm = 1 - ((emo.ansiedad ?? 0) / 100);
            neuralDiscrepancy += Math.abs(substrateCalm - moduleCalm);
            nCompared++;
        }

        const avgDiscrepancy = nCompared > 0 ? neuralDiscrepancy / nCompared : 0;

        this._neuralDiscrepancy = avgDiscrepancy;
        this._neuralSignalsWeighted = {};
        for (const k of Object.keys(signals)) {
            if (populations.some(p => k.includes(p)) || ['fear', 'reward', 'alertness', 'calm', 'focus'].includes(k)) {
                this._neuralSignalsWeighted[k] = +(signals[k] * weight).toFixed(4);
            }
        }

        const neuralSurpriseThreshold = 0.35;
        if (avgDiscrepancy > neuralSurpriseThreshold) {
            const now = Date.now();
            if (now - this.metrics.lastNeuralReadAt > 2000) {
                this.metrics.neuralSurprises++;
                systemCore.dispatchEvent('neural_surprise', {
                    discrepancy: +avgDiscrepancy.toFixed(3),
                    signals: { ...signals },
                    modules: {
                        miedo: emo.miedo ?? 0,
                        dopamina: bio.dopamina ?? 50,
                        noradrenalina: bio.noradrenalina ?? 50,
                        ansiedad: emo.ansiedad ?? 0,
                    },
                    at: now,
                });
            }
        }
    }

    getNeuralReadoutStatus() {
        const arch = systemCore.neuralArchitect;
        const enabled = tuning('predictive.neuralReadoutEnabled', true);

        return {
            enabled,
            substrateBuilt: arch?.built === true,
            signalsAvailable: typeof arch?.getBehavioralSignals === 'function',
            lastSignals: this._lastNeuralSignals,
            neuralDiscrepancy: this._neuralDiscrepancy != null
                ? +this._neuralDiscrepancy.toFixed(4)
                : null,
            weightedSignals: this._neuralSignalsWeighted,
            metrics: {
                reads: this.metrics.neuralReads,
                skipped: this.metrics.neuralReadsSkipped,
                errors: this.metrics.neuralReadErrors,
                surprises: this.metrics.neuralSurprises,
                lastReadAgoMs: this.metrics.lastNeuralReadAt
                    ? Date.now() - this.metrics.lastNeuralReadAt
                    : null,
            },
        };
    }

    // ============================================================
    // COMPUTE RPE CON CLAMP + INYECCIÓN MULTI-MODULADOR
    // ============================================================
    _computeRPE(input) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};

        // Paso 1: clampear los componentes del reward
        const rawBioReward = ((bio.energia ?? 50) + (100 - (bio.toxicidad ?? 0))) / 200;
        const rawEmoReward = ((emo.bienestar ?? 50) + (emo.alegria ?? 20) + (emo.confianza ?? 50)) / 300;
        const rawCogReward = ((cog.fluidez ?? 50) + (cog.aprendizaje ?? 50) + (cog.insight ?? 30)) / 300;

        const clamp01 = (v) => {
            if (!Number.isFinite(v)) return 0.5;
            if (v < 0) return 0;
            if (v > 1) return 1;
            return v;
        };

        const bioRewardClamped = clamp01(rawBioReward);
        const emoRewardClamped = clamp01(rawEmoReward);
        const cogRewardClamped = clamp01(rawCogReward);

        if (rawBioReward !== bioRewardClamped) this.metrics.rewardsClamped++;
        if (rawEmoReward !== emoRewardClamped) this.metrics.rewardsClamped++;
        if (rawCogReward !== cogRewardClamped) this.metrics.rewardsClamped++;

        const rewards = {
            bio: bioRewardClamped,
            emo: emoRewardClamped,
            cog: cogRewardClamped,
        };

        const rpes = {};
        const alpha = tuning('predictive.expectedRewardAlpha', 0.1);

        for (const [dim, reward] of Object.entries(rewards)) {
            const expected = this.expectedRewards[dim].value;
            const rpe = reward - expected;
            rpes[dim] = rpe;
            this.expectedRewards[dim].update(reward, alpha);
        }

        this.rpePerDimension = rpes;

        // Término neural
        let neuralRPE = 0;
        const neuralWeight = tuning('predictive.neuralReadoutWeight', 0.15);
        if (this._lastNeuralSignals) {
            const signals = this._lastNeuralSignals;

            const rewardSignal = signals.reward ?? 0.5;
            const dopamina = (bio.dopamina ?? 50) / 100;
            neuralRPE += (rewardSignal - dopamina) * neuralWeight * 0.3;

            const fearSignal = signals.fear ?? 0.3;
            const miedo = (emo.miedo ?? 0) / 100;
            neuralRPE -= Math.abs(fearSignal - miedo) * neuralWeight * 0.2;

            const calmSignal = signals.calm ?? 0.5;
            const serotonina = (bio.serotonina ?? 50) / 100;
            neuralRPE += (calmSignal - serotonina) * neuralWeight * 0.2;
        }

        // Paso 2: RPE global clampeado
        const weights = { bio: 0.4, emo: 0.35, cog: 0.25 };
        const rawGlobalRPE = Object.entries(rpes).reduce(
            (sum, [dim, rpe]) => sum + rpe * weights[dim], 0
        ) + neuralRPE;

        let globalRPE = rawGlobalRPE;
        if (globalRPE > RPE_CLAMP_MAX) {
            globalRPE = RPE_CLAMP_MAX;
            this.metrics.rpeClamped++;
        } else if (globalRPE < RPE_CLAMP_MIN) {
            globalRPE = RPE_CLAMP_MIN;
            this.metrics.rpeClamped++;
        }

        this.lastRPE = globalRPE;
        this.totalRPE += globalRPE;

        this.rpeHistory.push({
            rpe: +globalRPE.toFixed(4),
            rawRpe: +rawGlobalRPE.toFixed(4),
            neuralRPE: +neuralRPE.toFixed(4),
            byDomain: { ...rpes },
            rewards: { ...rewards },
            rawRewards: {
                bio: +rawBioReward.toFixed(4),
                emo: +rawEmoReward.toFixed(4),
                cog: +rawCogReward.toFixed(4),
            },
            expected: {
                bio: this.expectedRewards.bio.value,
                emo: this.expectedRewards.emo.value,
                cog: this.expectedRewards.cog.value,
            },
            t: Date.now(),
        });
        if (this.rpeHistory.length > 200) this.rpeHistory.shift();

        // ============================================================
        // [FIX V5.6] Paso 3 y 4: inyección MULTI-MODULADOR con budget
        // ============================================================
        const factor = tuning('predictive.rpeDopamineFactor', 4);
        const threshold = tuning('predictive.rpeInjectionThreshold', 0.02);
        const cooldown = tuning('predictive.rpeInjectionCooldownMs', 200);

        const now = Date.now();
        if (now - this._lastRPEAt > cooldown && Math.abs(globalRPE) > threshold) {
            this._lastRPEAt = now;
            this._applyNeuralModulators(globalRPE, factor);
        }
    }

    // ============================================================
    // [FIX V5.6] APLICAR NEUROMODULADORES CON BUDGET POR MODULADOR
    // ============================================================
    /**
     * Traduce el RPE en inyecciones concretas de neuromoduladores:
     *
     *   · RPE > 0 → dopamina (positivo)
     *   · RPE < 0 → cortisol (negativo leve) y, si hay sorpresa alta,
     *     también noradrenalina (estrés agudo)
     *
     * Cada inyección pasa por `_budget.request()` que:
     *   · Devuelve el amount permitido (puede ser 0 si agotado).
     *   · Actualiza el presupuesto por modulador.
     *   · Cuenta bloqueos por separado.
     *
     * El bioquímico recibe una sola modulación con lo que se haya
     * permitido inyectar. Si todo está bloqueado, no se llama.
     */
    _applyNeuralModulators(rpe, factor) {
        const bioMod = systemCore.modules.get('biochemical');
        if (!bioMod?.applyModulation) return;

        // -------- 1. DOPAMINA (positiva o negativa según signo del RPE) --------
        let dopamineAmount = 0;
        if (Math.abs(rpe) > 0.02) {
            dopamineAmount = rpe * factor;
            if (dopamineAmount > NEUROMODULATOR_INJECTION_PER_TICK_MAX) {
                dopamineAmount = NEUROMODULATOR_INJECTION_PER_TICK_MAX;
            } else if (dopamineAmount < -NEUROMODULATOR_INJECTION_PER_TICK_MAX) {
                dopamineAmount = -NEUROMODULATOR_INJECTION_PER_TICK_MAX;
            }
        }

        const allowedDopamine = this._budget.request('dopamina', dopamineAmount);
        if (dopamineAmount !== 0 && allowedDopamine === 0) {
            this.metrics.dopamineInjectionsBlocked++;
        }
        if (allowedDopamine !== 0) {
            this.metrics.dopamineInjectedTotal += Math.abs(allowedDopamine);
        }

        // -------- 2. CORTISOL (solo cuando RPE negativo) --------
        let cortisolAmount = 0;
        if (rpe < CORTISOL_RPE_THRESHOLD) {
            // RPE negativo severo → cortisol proporcional
            cortisolAmount = Math.abs(rpe) * 3;
            if (cortisolAmount > NEUROMODULATOR_INJECTION_PER_TICK_MAX) {
                cortisolAmount = NEUROMODULATOR_INJECTION_PER_TICK_MAX;
            }
        }

        const allowedCortisol = this._budget.request('cortisol', cortisolAmount);
        if (cortisolAmount !== 0 && allowedCortisol === 0) {
            this.metrics.cortisolInjectionsBlocked++;
        }
        if (allowedCortisol !== 0) {
            this.metrics.cortisolInjectedTotal += Math.abs(allowedCortisol);
        }

        // -------- 3. NORADRENALINA (RPE negativo + sorpresa alta) --------
        let noradrenalineAmount = 0;
        const surpriseHigh = this.globalSurprise > NORADRENALINE_SURPRISE_THRESHOLD;
        if (rpe < NORADRENALINE_RPE_THRESHOLD && surpriseHigh) {
            noradrenalineAmount = Math.abs(rpe) * 2 * Math.min(1, this.globalSurprise);
            if (noradrenalineAmount > NEUROMODULATOR_INJECTION_PER_TICK_MAX) {
                noradrenalineAmount = NEUROMODULATOR_INJECTION_PER_TICK_MAX;
            }
        }

        const allowedNoradrenaline = this._budget.request('noradrenalina', noradrenalineAmount);
        if (noradrenalineAmount !== 0 && allowedNoradrenaline === 0) {
            this.metrics.noradrenalineInjectionsBlocked++;
        }
        if (allowedNoradrenaline !== 0) {
            this.metrics.noradrenalineInjectedTotal += Math.abs(allowedNoradrenaline);
        }

        // -------- 4. Aplicar modulación combinada (una sola llamada) --------
        const mod = {};
        if (allowedDopamine !== 0) mod.dopamina = allowedDopamine;
        if (allowedCortisol !== 0) mod.cortisol = allowedCortisol;
        if (allowedNoradrenaline !== 0) mod.noradrenalina = allowedNoradrenaline;

        if (Object.keys(mod).length === 0) return;

        mod._internal = true;
        mod._source = 'PredictiveSystem';

        try {
            bioMod.applyModulation(mod);
        } catch (_) {}

        // Evento de diagnóstico con el desglose
        if (allowedCortisol !== 0 || allowedNoradrenaline !== 0) {
            systemCore.dispatchEvent('predictive_negative_injection', {
                rpe: +rpe.toFixed(3),
                surprise: +this.globalSurprise.toFixed(3),
                allowed: {
                    dopamina: +allowedDopamine.toFixed(3),
                    cortisol: +allowedCortisol.toFixed(3),
                    noradrenalina: +allowedNoradrenaline.toFixed(3),
                },
                at: Date.now(),
            });
        }
    }

    _errorWeight(key, cfg, input) {
        let weight = cfg.baseWeight;

        const bio = input.biochemical || {};
        if (key === 'bio_oxigeno' && (bio.oxigeno ?? 100) < 40) weight *= 2.0;
        if (key === 'bio_energia' && (bio.energia ?? 100) < 30) weight *= 1.8;
        if (key === 'bio_cortisol' && (bio.cortisol ?? 0) > 70) weight *= 1.5;

        const emo = input.emotional || {};
        if (key === 'emo_miedo' && (emo.miedo ?? 0) > 60) weight *= 1.5;
        if (key === 'emo_ansiedad' && (emo.ansiedad ?? 0) > 60) weight *= 1.3;

        const cog = input.cognitive || {};
        if (key === 'cog_carga' && (cog.carga ?? 0) > 80) weight *= 1.5;

        return weight;
    }

    _computeDimensionalSurprises() {
        const dims = {
            bio: ['bio_energia', 'bio_cortisol', 'bio_dopamina', 'bio_oxigeno', 'bio_toxicidad'],
            emo: ['emo_alegria', 'emo_ansiedad', 'emo_miedo', 'emo_tristeza'],
            cog: ['cog_atencion', 'cog_carga', 'cog_curiosidad', 'cog_fluidez'],
        };

        this.dimensionalSurprises = {};
        for (const [dim, keys] of Object.entries(dims)) {
            let sum = 0, n = 0;
            for (const k of keys) {
                const err = this.errors.get(k) || 0;
                const weight = this.errorWeights.get(k) || 1;
                sum += Math.abs(err) * weight;
                n += weight;
            }
            this.dimensionalSurprises[dim] = n > 0 ? sum / n : 0;
        }
    }

    _evaluateSurprise(surprise, input) {
        let grade = null;
        for (const g of SURPRISE_GRADES) {
            if (surprise >= g.threshold) grade = g;
        }
        if (!grade) return;

        const topModality = this._topSurpriseModality();

        switch (grade.level) {
            case 'micro':
            case 'minor':
                this.surpriseEvents.push({
                    timestamp: Date.now(),
                    surprise: +surprise.toFixed(4),
                    grade: grade.level,
                    topModality,
                });
                if (this.surpriseEvents.length > 50) this.surpriseEvents.shift();
                break;

            case 'moderate':
                systemCore.dispatchEvent('surprise_attention', {
                    surprise, grade: grade.level, topModality, at: Date.now(),
                });
                break;

            case 'major':
                systemCore.dispatchEvent('surprise_interrupt', {
                    surprise, grade: grade.level, topModality,
                    directive: 'focus', at: Date.now(),
                });
                break;

            case 'critical':
                systemCore.dispatchEvent('surprise_freeze', {
                    surprise, grade: grade.level, topModality,
                    durationMs: Math.min(2000, surprise * 2000),
                    at: Date.now(),
                });
                break;
        }

        this._surpriseGrades.push({
            level: grade.level, surprise, at: Date.now(),
        });
        if (this._surpriseGrades.length > 100) this._surpriseGrades.shift();
    }

    _maybeExploreWithNoise(input, dt) {
        const noiseLevel = this.getNoiseLevel();
        if (noiseLevel < 0.02) return;

        const cog = input.cognitive || {};
        const emo = input.emotional || {};
        const curiosidad = (cog.curiosidad ?? 50) / 100;
        const ansiedad = (emo.ansiedad ?? 0) / 100;
        const arousal = systemCore.modules.get('consciousness')?.state?.arousal ?? 0.5;

        const exploreProbability = curiosidad * (1 - ansiedad) * arousal * noiseLevel * 5;

        if (Math.random() > exploreProbability * dt * 10) return;

        const modalities = Object.keys(MODALITIES);
        const target = modalities[Math.floor(Math.random() * modalities.length)];

        const current = this.predictions.get(target) ?? 50;
        const push = (Math.random() - 0.5) * noiseLevel * 100;
        const newPrediction = Math.max(0, Math.min(100, current + push));

        this.predictions.set(target, newPrediction);

        this._explorations.push({
            modality: target, from: current, to: newPrediction,
            reason: 'noise_exploration', at: Date.now(),
        });
        if (this._explorations.length > 100) this._explorations.shift();

        if (Math.abs(push) > 5) {
            systemCore.dispatchEvent('predictive_exploration', {
                modality: target, push, at: Date.now(),
            });
        }
    }

    _topSurpriseModality() {
        let top = null, max = 0;
        for (const [k, e] of this.errors) {
            const weight = this.errorWeights.get(k) || 1;
            const abs = Math.abs(e) * weight;
            if (abs > max) { max = abs; top = k; }
        }
        return top;
    }

    getNoiseLevel() {
        const base = tuning('selfModulation.baseNoiseLevel', 0.05);
        const consciousness = systemCore.modules.get('consciousness');
        const arousal = consciousness?.state?.arousal ?? 0.5;
        const factor = tuning('selfModulation.noiseArousalFactor', 1.5);
        return base * (0.5 + arousal * factor);
    }

    getRPE() { return this.lastRPE; }

    _feedCWM(input) {
        const now = Date.now();
        if (now - this.metrics.lastCwmPush < 500) return;
        this.metrics.lastCwmPush = now;

        try {
            const cwm = systemCore.modules.get('CWM');
            if (!cwm || typeof cwm.observe !== 'function') return;

            const bio = input.biochemical || {};
            const emo = input.emotional || {};
            const cog = input.cognitive || {};

            if (bio.energia !== undefined) cwm.observe('energia', bio.energia);
            if (bio.cortisol !== undefined) cwm.observe('cortisol', bio.cortisol);
            if (bio.dopamina !== undefined) cwm.observe('dopamina', bio.dopamina);
            if (bio.oxigeno !== undefined) cwm.observe('oxigeno', bio.oxigeno);
            if (bio.toxicidad !== undefined) cwm.observe('toxicidad', bio.toxicidad);
            if (bio.serotonina !== undefined) cwm.observe('serotonina', bio.serotonina);
            if (bio.noradrenalina !== undefined) cwm.observe('noradrenalina', bio.noradrenalina);

            if (emo.alegria !== undefined) cwm.observe('alegria', emo.alegria);
            if (emo.miedo !== undefined) cwm.observe('miedo', emo.miedo);
            if (emo.ansiedad !== undefined) cwm.observe('ansiedad', emo.ansiedad);
            if (emo.tristeza !== undefined) cwm.observe('tristeza', emo.tristeza);
            if (emo.ira !== undefined) cwm.observe('ira', emo.ira);
            if (emo.confianza !== undefined) cwm.observe('confianza', emo.confianza);

            if (cog.atencion !== undefined) cwm.observe('atencion', cog.atencion);
            if (cog.carga !== undefined) cwm.observe('carga', cog.carga);
            if (cog.curiosidad !== undefined) cwm.observe('curiosidad', cog.curiosidad);
            if (cog.fluidez !== undefined) cwm.observe('fluidez', cog.fluidez);
            if (cog.razonamiento !== undefined) cwm.observe('razonamiento', cog.razonamiento);

            this.metrics.cwmObservations++;
        } catch (err) {
            this.metrics.cwmErrors++;
        }
    }

    getState() {
        const top = this._topSurpriseModality();
        const grade = this._surpriseGrades[this._surpriseGrades.length - 1];

        return {
            globalSurprise: +this.globalSurprise.toFixed(4),
            lastRPE: +this.lastRPE.toFixed(4),
            totalRPE: +this.totalRPE.toFixed(3),
            expectedReward: {
                bio: +this.expectedRewards.bio.value.toFixed(3),
                emo: +this.expectedRewards.emo.value.toFixed(3),
                cog: +this.expectedRewards.cog.value.toFixed(3),
            },
            expectedRewardBiography: {
                bio: this.expectedRewards.bio.getBiography(),
                emo: this.expectedRewards.emo.getBiography(),
                cog: this.expectedRewards.cog.getBiography(),
            },
            topSurpriseModality: top,
            topSurpriseValue: top ? +(this.errors.get(top) || 0).toFixed(4) : 0,
            dimensionalSurprises: {
                bio: +this.dimensionalSurprises.bio.toFixed(4),
                emo: +this.dimensionalSurprises.emo.toFixed(4),
                cog: +this.dimensionalSurprises.cog.toFixed(4),
            },
            rpePerDimension: {
                bio: +this.rpePerDimension.bio.toFixed(4),
                emo: +this.rpePerDimension.emo.toFixed(4),
                cog: +this.rpePerDimension.cog.toFixed(4),
            },
            lastSurpriseGrade: grade ? grade.level : null,
            surpriseDistribution: this._getSurpriseDistribution(),
            recentExplorations: this._explorations.slice(-5),
            surpriseEvents: this.surpriseEvents.slice(-5),
            predictions: Object.fromEntries(
                Array.from(this.predictions.entries())
                    .map(([k, v]) => [k, +v.toFixed(1)])
            ),
            activeLearningRate: tuning('predictive.learningRate', 0.15),
            activeNoiseLevel: +this.getNoiseLevel().toFixed(4),
            neuralReadout: this.getNeuralReadoutStatus(),
            // Diagnóstico de clamps
            _clampingDiagnostics: {
                rewardsClamped: this.metrics.rewardsClamped,
                rpeClamped: this.metrics.rpeClamped,
                // [FIX V5.6] Multi-modulador
                dopamineInjectionsBlocked: this.metrics.dopamineInjectionsBlocked,
                cortisolInjectionsBlocked: this.metrics.cortisolInjectionsBlocked,
                noradrenalineInjectionsBlocked: this.metrics.noradrenalineInjectionsBlocked,
                dopamineInjectedTotal: +this.metrics.dopamineInjectedTotal.toFixed(3),
                cortisolInjectedTotal: +this.metrics.cortisolInjectedTotal.toFixed(3),
                noradrenalineInjectedTotal: +this.metrics.noradrenalineInjectedTotal.toFixed(3),
                budgets: this._budget.getStats(),
                budgetMax: { ...NEUROMODULATOR_BUDGET },
            },
            _razonamiento: {
                cwmObservations: this.metrics.cwmObservations,
                cwmErrors: this.metrics.cwmErrors,
                lastCwmPushAgoMs: Date.now() - this.metrics.lastCwmPush,
                neuralReads: this.metrics.neuralReads,
                neuralReadsSkipped: this.metrics.neuralReadsSkipped,
                neuralSurprises: this.metrics.neuralSurprises,
                neuralReadErrors: this.metrics.neuralReadErrors,
            },
        };
    }

    _getSurpriseDistribution() {
        const dist = {};
        for (const g of this._surpriseGrades) {
            dist[g.level] = (dist[g.level] || 0) + 1;
        }
        return dist;
    }

    getHopeBiography(dimension = null) {
        if (dimension && this.expectedRewards[dimension]) {
            return this.expectedRewards[dimension].getBiography();
        }
        return {
            bio: this.expectedRewards.bio.getBiography(),
            emo: this.expectedRewards.emo.getBiography(),
            cog: this.expectedRewards.cog.getBiography(),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            hopeBiography: this.getHopeBiography(),
            surpriseDistribution: this._getSurpriseDistribution(),
            _full: {
                predictions: Array.from(this.predictions.entries()),
                errors: Array.from(this.errors.entries()),
                errorWeights: Array.from(this.errorWeights.entries()),
                errorsHistory: Array.from(this.errorsHistory.entries()).map(([k, h]) => [k, h.slice(-20)]),
                dimensionalSurprises: { ...this.dimensionalSurprises },
                lastRPE: this.lastRPE,
                totalRPE: this.totalRPE,
                globalSurprise: this.globalSurprise,
                surpriseEvents: this.surpriseEvents.slice(-30),
                surpriseGrades: this._surpriseGrades.slice(-50),
                expectedRewards: {
                    bio: this.expectedRewards.bio.export(),
                    emo: this.expectedRewards.emo.export(),
                    cog: this.expectedRewards.cog.export(),
                },
                rpePerDimension: { ...this.rpePerDimension },
                rpeHistory: this.rpeHistory.slice(-100),
                explorations: this._explorations.slice(-50),
                lastRPEAt: this._lastRPEAt,
                metrics: { ...this.metrics },
                budgets: this._budget.getStats(),
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            const full = data._full || data;
            if (Array.isArray(full.predictions)) this.predictions = new Map(full.predictions);
            if (Array.isArray(full.errors)) this.errors = new Map(full.errors);
            if (Array.isArray(full.errorWeights)) this.errorWeights = new Map(full.errorWeights);
            if (Array.isArray(full.errorsHistory)) this.errorsHistory = new Map(full.errorsHistory);
            if (full.dimensionalSurprises) this.dimensionalSurprises = { ...full.dimensionalSurprises };
            if (typeof full.lastRPE === 'number') this.lastRPE = full.lastRPE;
            if (typeof full.totalRPE === 'number') this.totalRPE = full.totalRPE;
            if (typeof full.globalSurprise === 'number') this.globalSurprise = full.globalSurprise;
            if (Array.isArray(full.surpriseEvents)) this.surpriseEvents = full.surpriseEvents.slice(-50);
            if (Array.isArray(full.surpriseGrades)) this._surpriseGrades = full.surpriseGrades.slice(-100);
            if (full.expectedRewards) {
                if (full.expectedRewards.bio) this.expectedRewards.bio.import(full.expectedRewards.bio);
                if (full.expectedRewards.emo) this.expectedRewards.emo.import(full.expectedRewards.emo);
                if (full.expectedRewards.cog) this.expectedRewards.cog.import(full.expectedRewards.cog);
            }
            if (full.rpePerDimension) this.rpePerDimension = { ...full.rpePerDimension };
            if (Array.isArray(full.rpeHistory)) this.rpeHistory = full.rpeHistory.slice(-200);
            if (Array.isArray(full.explorations)) this._explorations = full.explorations.slice(-100);
            if (typeof full.lastRPEAt === 'number') this._lastRPEAt = full.lastRPEAt;
            if (full.metrics) this.metrics = { ...this.metrics, ...full.metrics };
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        for (const key of Object.keys(MODALITIES)) {
            this.predictions.set(key, 50);
            this.errors.set(key, 0);
            this.errorWeights.set(key, 1.0);
            this.errorsHistory.set(key, []);
        }
        this.lastRPE = 0;
        this.totalRPE = 0;
        this.globalSurprise = 0;
        this.surpriseEvents = [];
        this._surpriseGrades = [];
        this.rpeHistory = [];
        this._explorations = [];
        this.expectedRewards = {
            bio: new ExpectedRewardBiography(0.5),
            emo: new ExpectedRewardBiography(0.5),
            cog: new ExpectedRewardBiography(0.5),
        };
        this.rpePerDimension = { bio: 0, emo: 0, cog: 0 };
        this.dimensionalSurprises = { bio: 0, emo: 0, cog: 0 };
        this._lastNeuralSignals = null;
        this._neuralDiscrepancy = null;
        this._neuralSignalsWeighted = null;
        this._lastRPEAt = 0;
        // [FIX V5.6]
        this._budget = new NeuromodulatorBudgetTracker();
        this.metrics = {
            cwmObservations: 0,
            cwmErrors: 0,
            lastCwmPush: 0,
            neuralReads: 0,
            neuralSurprises: 0,
            lastNeuralReadAt: 0,
            neuralReadErrors: 0,
            neuralReadsSkipped: 0,
            rewardsClamped: 0,
            rpeClamped: 0,
            dopamineInjectionsBlocked: 0,
            cortisolInjectionsBlocked: 0,
            noradrenalineInjectionsBlocked: 0,
            dopamineInjectedTotal: 0,
            cortisolInjectedTotal: 0,
            noradrenalineInjectedTotal: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}

    // ============================================================
    // [COMPRENSIÓN REAL] Predicción semántica de conceptos
    // ============================================================
    // No predice variables numéricas, sino: "si veo X, espero Y".
    // Esto es la base de la comprensión: asociación predictiva.
    // ============================================================

    predictSemantic(contextTokens, sal) {
        if (!contextTokens || contextTokens.length === 0) {
            return { predictions: [], confidence: 0 };
        }

        const candidates = new Map();

        for (const token of contextTokens) {
            const symbol = sal?.findSymbol?.(token);
            if (!symbol) continue;

            const groundings = symbol.groundings || [];
            for (const g of groundings) {
                if (g.type === 'association' && g.target && g.target !== token) {
                    const weight = (g.strength || 0.5) * (symbol.strength || 0.5);
                    const prev = candidates.get(g.target) || 0;
                    candidates.set(g.target, prev + weight);
                }
            }
        }

        const predictions = [...candidates.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([concept, weight]) => ({ concept, weight }));

        const confidence = predictions.length > 0
            ? Math.min(1, predictions[0].weight)
            : 0;

        this.metrics = this.metrics || {};
        this.metrics.semanticPredictions = (this.metrics.semanticPredictions || 0) + 1;

        return { predictions, confidence };
    }

    updateSemantic(contextTokens, actualTokens, sal, rpeConfig = {}) {
        const actualSet = new Set(actualTokens || []);
        const lr = rpeConfig.learningRate ?? 0.15;
        let hits = 0, misses = 0;

        for (const token of contextTokens || []) {
            const symbol = sal?.findSymbol?.(token);
            if (!symbol) continue;

            const groundings = symbol.groundings || [];
            for (const g of groundings) {
                if (g.type !== 'association' || !g.target) continue;
                if (actualSet.has(g.target)) {
                    g.strength = Math.min(1, (g.strength || 0.5) * (1 + lr));
                    hits++;
                } else {
                    g.strength = Math.max(0, (g.strength || 0.5) * (1 - lr * 0.3));
                    misses++;
                }
            }
        }

        this.metrics = this.metrics || {};
        this.metrics.semanticHits = (this.metrics.semanticHits || 0) + hits;
        this.metrics.semanticMisses = (this.metrics.semanticMisses || 0) + misses;
        this.metrics.semanticAccuracy = hits + misses > 0
            ? hits / (hits + misses)
            : 0.5;

        return { hits, misses, accuracy: this.metrics.semanticAccuracy };
    }

    learnAssociation(fromToken, toToken, sal, strength = 0.3) {
        const fromSym = sal?.findSymbol?.(fromToken);
        if (!fromSym || !fromSym.addGrounding) return;

        const existing = (fromSym.groundings || []).find(
            g => g.type === 'association' && g.target === toToken
        );

        if (existing) {
            existing.strength = Math.min(1, (existing.strength || 0.5) + strength * 0.2);
        } else {
            fromSym.addGrounding({
                type: 'association',
                target: toToken,
                strength,
                at: Date.now(),
            });
        }

        this.metrics = this.metrics || {};
        this.metrics.associationsLearned = (this.metrics.associationsLearned || 0) + 1;
    }
}

systemCore.registerModule('predictive', new PredictiveSystem());
