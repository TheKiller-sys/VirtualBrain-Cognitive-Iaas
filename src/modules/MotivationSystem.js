// src/modules/MotivationSystem.js
// V7.4 — MotivationSystem con drives derivados del estado interno (Fase 1)
//         + dischargeDrive() para cerrar el bucle de speech (Fase 4).
//
// CAMBIOS V7.4 (Fase 1 + Fase 4 del plan de convergencia real):
//   - [FASE 1] `updateDrives()` corregido:
//       · `drives.seguridad` ahora deriva del MÁXIMO entre peligro
//         externo (env.peligro) y amenaza interna (cortisol, miedo,
//         ansiedad). Antes: `1 - (env.peligro ?? 0) / 100`, que con
//         `env.peligro≈0` daba 1.0 permanente y clavaba `impulsoActual`
//         en 'seguridad' para siempre.
//       · `drives.confort` ahora es directamente proporcional al
//         cortisol (malestar = incomodidad). Antes: `1 - (cortisol/100)*0.5`,
//         que con `cortisol≈20` daba 0.9 y competía con `seguridad` en
//         el techo.
//       · `drives.afiliacion` ahora recibe un incremento proporcional
//         al silencio del usuario (leído de `initiative.silenceSec`).
//         Antes solo crecía con `emo.confianza`, ignorando por completo
//         el silencio. Satura a los 30 min.
//       · `drives.hambre` y `drives.sed` NO se tocan: ya estaban
//         correctamente invertidos (energía llena → hambre baja).
//   - [FASE 4] Nuevo método público `dischargeDrive(driveName, amount)`.
//     Lo llama `InitiativeSystem._emitInitiative()` cuando habla
//     (self-talk u outreach), para cerrar el bucle:
//       speech → consumo de presión interna → descarga del drive
//     Sin esto, los drives acumulaban presión aunque Initiative los
//     hubiera "descargado" en su propio PressureField. Dos campos
//     paralelos, uno se descargaba con el habla, el otro no.
//   - [FASE 4] Nuevo campo `_dischargeCount` para diagnóstico.
//   - [FASE 4] `getState()` expone `_dischargeCount` y `_lastDischargeAt`.
//   - [FASE 4] `exportData()` y `importData()` manejan el nuevo campo.
//   - [FASE 4] `reset()` limpia el nuevo campo.
//
// CAMBIOS V7.3 (conservados): recomputeDominantDrive() + supresión de
//   log de rechazos ACTIVA.
// CAMBIOS V7.2 (conservados): ANTI-DUPLICADOS REFORZADO +
//   THRESHOLD DE SATISFACCIÓN REALISTA.
// CAMBIOS V7.1 (conservados): anti-duplicados emergentes.
// CAMBIOS V7.0 (conservados): DriveCoupler, saturación, pull-down.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// UMBRALES DE SATURACIÓN
// ============================================================
const SATURATION_THRESHOLD = 0.70;
const SATURATION_HARD = 0.95;
const FORCED_PULL_THRESHOLD = 0.90;
const FORCED_PULL_RATE = 0.05;
const BASELINE_PULL_RATE = 0.0008;
const BASELINE_DEADBAND = 0.05;

// ============================================================
// ANTI-DUPLICADOS REFORZADO (V7.2)
// ============================================================
const RECENT_DUPLICATE_WINDOW_MS = 1200000; // 20 minutos
const MAX_ACTIVE_PER_SOURCE = 1;
const SOURCE_PENALTY_PER_ACTIVE = 0.6;

// ============================================================
// [NUEVO V7.3] SUPRESIÓN DE LOG DE RECHAZOS
// ============================================================
const REJECTION_RATE_WINDOW_MS = 60000;    // 60s
const REJECTION_RATE_THRESHOLD = 20;       // 20 rechazos en 60s activa
const REJECTION_SUPPRESS_MS = 300000;      // 5 min de supresión

// ============================================================
// [FASE 1] CONSTANTES DE SILENCIO PARA AFILIACIÓN
// ============================================================
// Silencio (en segundos) al que `drives.afiliacion` satura por completo.
// A los 30 min sin hablar con el usuario, el drive de afiliación está
// al máximo (1.0). Antes de eso, crece linealmente.
const AFILIACION_SILENCE_SATURATION_SEC = 1800;

// Incremento máximo por tick del drive de afiliación por silencio.
// Se suma al incremento por confianza que ya existía.
const AFILIACION_SILENCE_GROWTH_RATE = 0.02;

// ============================================================
// [FASE 4] CONSTANTES DE DESCARGA DE DRIVES
// ============================================================
// Cantidad de descarga al hablar según el tipo de mensaje.
// self_talk descarga menos porque no cumple la función social.
// outreach descarga más porque sí cumple la función social.
const DISCHARGE_SELF_TALK_AMOUNT = 0.20;
const DISCHARGE_OUTREACH_AMOUNT = 0.40;
// Piso del drive tras descarga: nunca baja de aquí.
const DISCHARGE_FLOOR = 0.10;

const PRIORITY_FACTORS = [
    'base',
    'drive',
    'urgency',
    'homeostasis',
    'emotional',
    'novelty',
];

const DRIVE_OPPOSITES = [
    { a: 'confort', b: 'curiosidad', strength: 0.5 },
    { a: 'confort', b: 'logro', strength: 0.4 },
    { a: 'confort', b: 'exploracion', strength: 0.5 },
    { a: 'autonomia', b: 'afiliacion', strength: 0.4 },
    { a: 'autonomia', b: 'pertenencia', strength: 0.3 },
    { a: 'seguridad', b: 'exploracion', strength: 0.5 },
    { a: 'seguridad', b: 'poder', strength: 0.3 },
    { a: 'logro', b: 'afiliacion', strength: 0.3 },
    { a: 'curiosidad', b: 'seguridad', strength: 0.3 },
];

// ============================================================
// SUCCESS CONDITIONS POR TIPO DE META
// ============================================================
const GOAL_SUCCESS_CONDITIONS = {
    supervivencia: [
        { variable: 'energia', op: '>', value: 0.4 },
        { variable: 'oxigeno', op: '>', value: 0.5 },
        { variable: 'toxicidad', op: '<', value: 0.6 },
        { variable: 'cortisol', op: '<', value: 0.7 },
    ],
    proteger: [
        { variable: 'cortisol', op: '<', value: 0.5 },
        { variable: 'ansiedad', op: '<', value: 0.5 },
    ],
    valor: [
        { variable: 'confianza', op: '>', value: 0.5 },
        { variable: 'fluidez', op: '>', value: 0.5 },
    ],
    arco: [
        { variable: 'insight', op: '>', value: 0.4 },
        { variable: 'curiosidad', op: '>', value: 0.5 },
    ],
    explorar: [
        { variable: 'curiosidad', op: '>', value: 0.7 },
        { variable: 'fluidez', op: '>', value: 0.5 },
    ],
    logro: [
        { variable: 'dopamina', op: '>', value: 0.6 },
        { variable: 'confianza', op: '>', value: 0.6 },
    ],
    social: [
        { variable: 'conexion', op: '>', value: 0.6 },
        { variable: 'confianza', op: '>', value: 0.5 },
    ],
    significado: [
        { variable: 'insight', op: '>', value: 0.6 },
        { variable: 'serotonina', op: '>', value: 0.5 },
    ],
    autonomia: [
        { variable: 'fluidez', op: '>', value: 0.6 },
        { variable: 'atencion', op: '>', value: 0.6 },
    ],
    placer: [
        { variable: 'alegria', op: '>', value: 0.6 },
        { variable: 'dopamina', op: '>', value: 0.5 },
    ],
    descanso: [
        { variable: 'energia', op: '>', value: 0.7 },
        { variable: 'carga', op: '<', value: 0.4 },
    ],
    recuperacion: [
        { variable: 'energia', op: '>', value: 0.6 },
        { variable: 'cortisol', op: '<', value: 0.4 },
    ],
    generic: [
        { variable: 'carga', op: '<', value: 0.5 },
    ],
};

function _getSuccessConditionsFor(tipo) {
    return GOAL_SUCCESS_CONDITIONS[tipo] || GOAL_SUCCESS_CONDITIONS.generic;
}

// ============================================================
// HELPERS DE SATURACIÓN
// ============================================================
function _applyPositiveSaturation(state, field, delta, threshold = SATURATION_THRESHOLD) {
    if (!Number.isFinite(delta) || delta <= 0) return delta;
    const current = state[field];
    if (typeof current !== 'number' || !Number.isFinite(current)) return delta;
    if (current <= threshold) return delta;
    const satFactor = Math.max(0, 1 - (current - threshold) / (SATURATION_HARD - threshold));
    return delta * satFactor;
}

function _applyNegativeSaturation(state, field, delta, floor = 0.05) {
    if (!Number.isFinite(delta) || delta >= 0) return delta;
    const current = state[field];
    if (typeof current !== 'number' || !Number.isFinite(current)) return delta;
    if (current >= floor) return delta;
    const satFactor = Math.max(0, current / floor);
    return delta * satFactor;
}

// ============================================================
// PRIORITY CALIBRATOR
// ============================================================
class PriorityCalibrator {
    constructor() {
        this.weights = new Map();
        for (const f of PRIORITY_FACTORS) {
            this.weights.set(f, 1.0);
        }
        this.history = [];
        this.maxHistory = 200;
        this.calibrations = [];
        this.maxCalibrations = 100;
    }

    getWeight(factor) {
        return this.weights.get(factor) ?? 1.0;
    }

    observe(features, progressDelta) {
        this.history.push({
            features: { ...features },
            progress: progressDelta,
            at: Date.now(),
        });
        if (this.history.length > this.maxHistory) {
            this.history.shift();
        }
    }

    calibrate() {
        const minSamples = tuning('motivationSystem.minSamplesForCalibration', 20);
        const weightLR = tuning('motivationSystem.weightLR', 0.1);
        const weightMin = tuning('motivationSystem.weightMin', 0.2);
        const weightMax = tuning('motivationSystem.weightMax', 2.0);

        if (this.history.length < minSamples) {
            return { skipped: true, reason: 'insufficient_samples', samples: this.history.length };
        }

        const results = {};
        const oldWeights = {};

        for (const factor of PRIORITY_FACTORS) {
            const xs = this.history.map(h => h.features[factor] ?? 0);
            const ys = this.history.map(h => h.progress ?? 0);

            const corr = this._pearson(xs, ys);
            oldWeights[factor] = this.getWeight(factor);

            const delta = corr * weightLR;
            const newWeight = Math.max(weightMin, Math.min(weightMax,
                oldWeights[factor] + delta));

            this.weights.set(factor, newWeight);
            results[factor] = {
                correlation: +corr.toFixed(3),
                oldWeight: +oldWeights[factor].toFixed(3),
                newWeight: +newWeight.toFixed(3),
                delta: +(newWeight - oldWeights[factor]).toFixed(3),
            };
        }

        const calibration = {
            at: Date.now(),
            samples: this.history.length,
            results,
        };
        this.calibrations.push(calibration);
        if (this.calibrations.length > this.maxCalibrations) {
            this.calibrations.shift();
        }

        systemCore.dispatchEvent('motivation_calibration', {
            samples: this.history.length,
            weights: Object.fromEntries(this.weights),
            topFactor: this._topFactor(results),
        });

        return calibration;
    }

    _pearson(xs, ys) {
        const n = xs.length;
        if (n < 2) return 0;

        let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0, sumY2 = 0;
        for (let i = 0; i < n; i++) {
            const x = xs[i], y = ys[i];
            sumX += x;
            sumY += y;
            sumXY += x * y;
            sumX2 += x * x;
            sumY2 += y * y;
        }
        const num = n * sumXY - sumX * sumY;
        const den = Math.sqrt((n * sumX2 - sumX * sumX) * (n * sumY2 - sumY * sumY));
        if (den === 0) return 0;
        return num / den;
    }

    _topFactor(results) {
        let best = null, max = -Infinity;
        for (const [k, v] of Object.entries(results)) {
            if (v.correlation > max) { max = v.correlation; best = k; }
        }
        return best;
    }

    getWeights() {
        return Object.fromEntries(this.weights);
    }

    getRecentCalibrations(limit = 5) {
        return this.calibrations.slice(-limit);
    }

    getStats() {
        return {
            weights: this.getWeights(),
            samples: this.history.length,
            calibrations: this.calibrations.length,
            recent: this.calibrations.slice(-1)[0] || null,
        };
    }

    export() {
        return {
            weights: Array.from(this.weights.entries()),
            history: this.history.slice(-150),
            calibrations: this.calibrations.slice(-50),
        };
    }

    import(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.weights)) {
                for (const [k, v] of data.weights) {
                    if (typeof v === 'number' && Number.isFinite(v)) {
                        const wMin = tuning('motivationSystem.weightMin', 0.2);
                        const wMax = tuning('motivationSystem.weightMax', 2.0);
                        this.weights.set(k, Math.max(wMin, Math.min(wMax, v)));
                    }
                }
            }
            if (Array.isArray(data.history)) {
                this.history = data.history.slice(-this.maxHistory);
            }
            if (Array.isArray(data.calibrations)) {
                this.calibrations = data.calibrations.slice(-this.maxCalibrations);
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        for (const f of PRIORITY_FACTORS) this.weights.set(f, 1.0);
        this.history = [];
        this.calibrations = [];
    }
}

// ============================================================
// DRIVE COUPLER CON CROSS-INHIBITION
// ============================================================
class DriveCoupler {
    constructor() {
        this.coupling = this._defaultCoupling();
        this._crossInhibitionsApplied = 0;
    }

    _defaultCoupling() {
        return {
            curiosidad: { logro: +0.05, autonomia: +0.03, significado: +0.02 },
            logro:      { autonomia: +0.04, significado: +0.03, afiliacion: -0.02 },
            afiliacion: { significado: +0.03, seguridad: +0.02, autonomia: -0.02 },
            autonomia:  { significado: +0.02, afiliacion: -0.03 },
            significado: { logro: -0.02, curiosidad: -0.02 },
            seguridad:  { curiosidad: +0.05, afiliacion: +0.03 },
            confort:    { curiosidad: -0.03, logro: -0.03 },
            hambre:     { seguridad: +0.04, confort: -0.02 },
            sed:        { seguridad: +0.03, confort: -0.02 },
        };
    }

    couple(drives, dt) {
        const deltas = {};
        for (const [source, targets] of Object.entries(this.coupling)) {
            const sourceValue = drives[source] || 0;
            if (sourceValue < 0.5) continue;
            const intensity = (sourceValue - 0.5) * 2;
            for (const [target, weight] of Object.entries(targets)) {
                if (drives[target] === undefined) continue;
                const rawDelta = intensity * weight * dt;
                deltas[target] = (deltas[target] || 0) + rawDelta;
            }
        }

        for (const [k, delta] of Object.entries(deltas)) {
            let applied = delta;
            if (delta > 0) {
                applied = _applyPositiveSaturation(drives, k, delta);
            }
            drives[k] = Math.max(0, Math.min(1, drives[k] + applied));
        }

        this._applyDriveCrossInhibition(drives, dt);
    }

    _applyDriveCrossInhibition(drives, dt) {
        const factor = dt * 0.3;

        for (const { a, b, strength } of DRIVE_OPPOSITES) {
            if (drives[a] === undefined || drives[b] === undefined) continue;

            if (drives[a] > SATURATION_THRESHOLD) {
                const excess = (drives[a] - SATURATION_THRESHOLD) / (1 - SATURATION_THRESHOLD);
                const suppression = excess * strength * factor;
                if (suppression > 0) {
                    const before = drives[b];
                    drives[b] = Math.max(0.05, drives[b] - suppression);
                    if (drives[b] !== before) this._crossInhibitionsApplied++;
                }
            }

            if (drives[b] > SATURATION_THRESHOLD) {
                const excess = (drives[b] - SATURATION_THRESHOLD) / (1 - SATURATION_THRESHOLD);
                const suppression = excess * strength * factor;
                if (suppression > 0) {
                    const before = drives[a];
                    drives[a] = Math.max(0.05, drives[a] - suppression);
                    if (drives[a] !== before) this._crossInhibitionsApplied++;
                }
            }
        }
    }

    getStats() {
        return {
            crossInhibitionsApplied: this._crossInhibitionsApplied,
        };
    }

    reset() {
        this._crossInhibitionsApplied = 0;
    }
}

// ============================================================
// FRUSTRATION TRACKER
// ============================================================
class FrustrationTracker {
    constructor() {
        this.abandonments = [];
        this.maxAbandonments = 50;
    }

    track(goal, dt, state) {
        goal.intentos = goal.intentos || 0;
        goal.tiempoSinProgreso = goal.tiempoSinProgreso || 0;

        const progressDelta = goal.progreso - (goal.ultimoProgreso || 0);
        goal.ultimoProgreso = goal.progreso;

        if (progressDelta < 0.001) {
            goal.tiempoSinProgreso += dt;
        } else {
            goal.tiempoSinProgreso = 0;
        }

        const timeThreshold = tuning('motivationSystem.frustrationTimeThreshold', 120);
        const levelThreshold = tuning('motivationSystem.frustrationLevelThreshold', 0.7);
        if (goal.tiempoSinProgreso > timeThreshold && state.frustracion > levelThreshold) {
            return { abandon: true, reason: 'tiempo_excesivo_sin_progreso' };
        }
        return { abandon: false };
    }

    record(goal, reason) {
        this.abandonments.push({
            tipo: goal.tipo,
            descripcion: goal.descripcion,
            tiempoSinProgreso: goal.tiempoSinProgreso,
            reason,
            at: Date.now(),
        });
        if (this.abandonments.length > this.maxAbandonments) {
            this.abandonments.shift();
        }
        systemCore.dispatchEvent('goal_abandoned', {
            goal: goal.tipo,
            tiempoSinProgreso: goal.tiempoSinProgreso,
            reason,
            at: Date.now(),
        });
    }

    failuresInSimilarGoals(tipo) {
        return this.abandonments.filter(a => a.tipo === tipo).length;
    }

    getRecent(limit = 10) {
        return this.abandonments.slice(-limit);
    }

    export() {
        return this.abandonments.slice(-30);
    }

    import(data) {
        if (Array.isArray(data)) {
            this.abandonments = data.slice(-this.maxAbandonments);
        }
    }

    reset() {
        this.abandonments = [];
    }
}

// ============================================================
// SATISFACTION VECTOR
// ============================================================
class SatisfactionVector {
    constructor() {
        this.domains = {
            logro: 0.5,
            afiliacion: 0.5,
            significado: 0.5,
            autonomia: 0.5,
            placer: 0.5,
        };
        this.history = [];
        this._saturationsApplied = 0;
    }

    update(bio, emo, dt) {
        const threshold = tuning('motivationSystem.satisfactionEmotionThreshold', 40);
        const slowGrowth = tuning('motivationSystem.satisfactionGrowthSlow', 0.002);
        const fastGrowth = tuning('motivationSystem.satisfactionGrowthFast', 0.003);

        const applyGrowth = (domain, amount) => {
            if (amount <= 0) return;
            const current = this.domains[domain];
            const saturated = _applyPositiveSaturation(this.domains, domain, amount);
            if (saturated !== amount) this._saturationsApplied++;
            this.domains[domain] = Math.min(1, Math.max(0, current + saturated));
        };

        if ((emo.alegria ?? 0) > threshold) applyGrowth('placer', slowGrowth * dt);
        if ((bio.oxitocina ?? 0) > threshold) applyGrowth('afiliacion', fastGrowth * dt);
        if ((bio.dopamina ?? 0) > threshold) applyGrowth('logro', fastGrowth * dt);
        if ((bio.serotonina ?? 0) > threshold) applyGrowth('significado', slowGrowth * dt);
        if ((emo.confianza ?? 0) > threshold) applyGrowth('autonomia', slowGrowth * dt);

        for (const k of Object.keys(this.domains)) {
            this.domains[k] *= 0.999;
            this.domains[k] = Math.max(0, Math.min(1, this.domains[k]));
        }

        this.history.push({ ...this.domains, at: Date.now() });
        if (this.history.length > 100) this.history.shift();
    }

    getGeneral() {
        return (
            this.domains.logro * 0.25 +
            this.domains.afiliacion * 0.25 +
            this.domains.significado * 0.25 +
            this.domains.autonomia * 0.15 +
            this.domains.placer * 0.10
        );
    }

    getProfile() { return { ...this.domains }; }

    getMostSatisfied() {
        let dom = 'logro', max = 0;
        for (const [k, v] of Object.entries(this.domains)) {
            if (v > max) { max = v; dom = k; }
        }
        return { domain: dom, value: max };
    }

    getLeastSatisfied() {
        let dom = 'logro', min = 1;
        for (const [k, v] of Object.entries(this.domains)) {
            if (v < min) { min = v; dom = k; }
        }
        return { domain: dom, value: min };
    }

    applyDecayTowardsBaseline(dt) {
        const baseRate = 0.0005 * dt;
        for (const k of Object.keys(this.domains)) {
            const diff = 0.5 - this.domains[k];
            const absDiff = Math.abs(diff);
            if (absDiff < 0.05) continue;
            const amplification = 1 + Math.pow(absDiff / 0.2, 1.5);
            const pull = diff * baseRate * amplification;
            this.domains[k] = Math.max(0, Math.min(1, this.domains[k] + pull));
        }
    }

    export() {
        return {
            domains: { ...this.domains },
            history: this.history.slice(-50),
            saturationsApplied: this._saturationsApplied,
        };
    }

    import(data) {
        if (!data) return;
        if (data.domains) {
            for (const [k, v] of Object.entries(data.domains)) {
                if (typeof v === 'number' && this.domains[k] !== undefined) {
                    this.domains[k] = v;
                }
            }
        }
        if (Array.isArray(data.history)) {
            this.history = data.history.slice(-100);
        }
        if (typeof data.saturationsApplied === 'number') {
            this._saturationsApplied = data.saturationsApplied;
        }
    }

    reset() {
        this.domains = {
            logro: 0.5, afiliacion: 0.5, significado: 0.5,
            autonomia: 0.5, placer: 0.5,
        };
        this.history = [];
        this._saturationsApplied = 0;
    }
}

// ============================================================
// ACHIEVEMENT ARCHIVE
// ============================================================
class AchievementArchive {
    constructor() {
        this.achievements = [];
        this.maxAchievements = tuning('motivationSystem.maxAchievements', 500);
    }

    add(goal, simTime) {
        const achievement = {
            tipo: goal.tipo,
            descripcion: goal.descripcion,
            prioridad: goal.prioridad,
            duracion: simTime - goal.creada,
            origin: goal.origin || 'unknown',
            at: Date.now(),
            simTime,
        };
        this.achievements.push(achievement);
        if (this.achievements.length > this.maxAchievements) {
            this.achievements.shift();
        }

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.addBelief(
                `he logrado ${goal.descripcion.toLowerCase()}`,
                0.7
            );
        }

        if (systemCore.selfCore) {
            try {
                if (!systemCore.selfCore.selfState.narrative.events) {
                    systemCore.selfCore.selfState.narrative.events = [];
                }
                systemCore.selfCore.selfState.narrative.events.push({
                    type: 'achievement',
                    data: achievement,
                    at: Date.now(),
                });
            } catch (_) {}
        }

        return achievement;
    }

    getProfile() {
        if (this.achievements.length === 0) return null;
        const byType = new Map();
        for (const a of this.achievements) {
            const existing = byType.get(a.tipo) || {
                count: 0,
                totalPrioridad: 0,
                totalDuracion: 0,
            };
            existing.count++;
            existing.totalPrioridad += a.prioridad || 5;
            existing.totalDuracion += a.duracion || 0;
            byType.set(a.tipo, existing);
        }
        return {
            total: this.achievements.length,
            byType: Array.from(byType.entries()).map(([tipo, data]) => ({
                tipo,
                count: data.count,
                prioridadPromedio: +(data.totalPrioridad / data.count).toFixed(2),
                duracionPromedio: +(data.totalDuracion / data.count).toFixed(0),
            })),
        };
    }

    getRecent(limit = 10) { return this.achievements.slice(-limit); }

    narrate() {
        if (process.env.PERSONALITY_NARRATION === 'false') return '';
        if (this.achievements.length === 0) {
            return 'Todavía no he logrado nada que quiera recordar.';
        }
        const profile = this.getProfile();
        const parts = [];
        parts.push(`He logrado ${profile.total} cosas.`);
        const topType = profile.byType.sort((a, b) => b.count - a.count)[0];
        if (topType) {
            parts.push(`Sobre todo de tipo "${topType.tipo}" (${topType.count} veces).`);
        }
        const recent = this.achievements[this.achievements.length - 1];
        parts.push(`Lo último: ${recent.descripcion}.`);
        return parts.join(' ');
    }

    export() {
        return this.achievements.slice(-100);
    }

    import(data) {
        if (Array.isArray(data)) {
            this.achievements = data.slice(-this.maxAchievements);
        }
    }

    reset() {
        this.achievements = [];
    }
}

// ============================================================
// HELPER: shape normalizado del goal
// ============================================================
function _normalizeGoal(g) {
    if (!g || typeof g !== 'object') return null;
    return {
        id: g.id,
        tipo: g.tipo || g.type || 'generic',
        type: g.tipo || g.type || 'generic',
        descripcion: g.descripcion || g.description || '',
        description: g.descripcion || g.description || '',
        prioridad: typeof g.prioridad === 'number' ? g.prioridad
                 : typeof g.priority === 'number' ? g.priority
                 : 5,
        priority: typeof g.prioridad === 'number' ? g.prioridad
                : typeof g.priority === 'number' ? g.priority
                : 5,
        progreso: typeof g.progreso === 'number' ? g.progreso
                : typeof g.progress === 'number' ? g.progress
                : 0,
        progress: typeof g.progreso === 'number' ? g.progreso
                : typeof g.progress === 'number' ? g.progress
                : 0,
        impulso: g.impulso || g.impulse || null,
        impulse: g.impulso || g.impulse || null,

        permanente: g.permanente === true,
        emergente: g.emergente === true,
        completada: g.completada === true,
        abandonada: g.abandonada === true,

        origin: g.origin || 'unknown',
        originId: g.originId || null,
        successConditions: Array.isArray(g.successConditions)
            ? g.successConditions
            : _getSuccessConditionsFor(g.tipo || g.type || 'generic'),
        creada: g.creada || g.createdAt || Date.now(),
    };
}

// ============================================================
// MOTIVATION SYSTEM V7.4
// ============================================================
export class MotivationSystem {
    constructor() {
        this.state = {};
        this.config = {};
        this.drives = {};
        this.currentGoals = [];
        this.motivationHistory = [];
        this.eventListeners = [];
        this.lastUpdateTime = 0;

        this._lastHistoryAt = -Infinity;
        this._historyIntervalSec = tuning('motivationSystem.historyIntervalSec', 5);
        this._lastGoalEvalAt = -Infinity;
        this._criticalCooldown = 0;

        this._lastEmergentGoalAt = 0;
        this._lastReflectionAt = 0;

        this._emergentGoalsThisHour = 0;
        this._hourStart = Date.now();
        this._emergentGoalsRejected = 0;
        this._emergentGoalsRejectedReasons = {};

        // V7.2
        this._emergentGoalsBySource = {};
        this._recentDuplicatesRejected = 0;

        // [V7.3] Supresión de log de rechazos (ACTIVA)
        this._rejectionLogSuppressed = false;
        this._rejectionLogSuppressUntil = 0;
        this._recentRejectionTimestamps = [];
        this._rejectionSuppressionActivations = 0;
        this._rejectionLogsSkipped = 0;

        // [FASE 4] Contador de descargas de drives
        this._dischargeCount = 0;
        this._lastDischargeAt = 0;

        this.driveCoupler = new DriveCoupler();
        this.frustrationTracker = new FrustrationTracker();
        this.satisfaction = new SatisfactionVector();
        this.achievements = new AchievementArchive();

        this.priorityCalibrator = new PriorityCalibrator();
        this._lastCalibrationAt = 0;
        this._lastProgressSnapshot = new Map();

        this._homeostasisTraces = [];
        this._maxTraces = tuning('motivationSystem.maxHomeostasisTraces', 20);

        this._emergentGoalsCreated = 0;
        this._emergentGoalsByOrigin = {};
        this._plansCompleted = 0;

        this._initialized = false;

        this._saturationsApplied = 0;
        this._forcedPullsApplied = 0;
        this._crossInhibitionsApplied = 0;
        this._homeostasisPullsApplied = 0;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        this.initializeDrives();
        this.initializeState();

        if (!this.currentGoals || this.currentGoals.length === 0) {
            this.setupGoalSystem();
        }

        this._initialized = true;
        systemCore.logSystem(
            '🎯 MotivationSystem V7.4 inicializado — ' +
            `anti-dup window=${RECENT_DUPLICATE_WINDOW_MS / 60000}min, ` +
            `maxActivePerSource=${MAX_ACTIVE_PER_SOURCE}, ` +
            `sourcePenalty=${SOURCE_PENALTY_PER_ACTIVE}, ` +
            `satisfactionThreshold=${tuning('motivationSystem.satisfactionEmotionThreshold', 40)}, ` +
            `rejectionSuppression=${REJECTION_RATE_THRESHOLD}/${REJECTION_RATE_WINDOW_MS / 1000}s→${REJECTION_SUPPRESS_MS / 60000}min, ` +
            `drivesFromInternal=ON, dischargeDrive=ON`
        );
    }

    initializeDrives() {
        this.drives = {
            hambre: 0.3, sed: 0.2, confort: 0.4, seguridad: 0.6, curiosidad: 0.5,
            logro: 0.4, afiliacion: 0.5, poder: 0.3, autonomia: 0.6, competencia: 0.4,
            estatus: 0.3, pertenencia: 0.5, reconocimiento: 0.4, contribucion: 0.3,
            exploracion: 0.5, significado: 0.3,
        };
        const g = this.config?.genotipo || 'humano';
        const adj = {
            resiliente: { confort: 0.1, seguridad: 0.1, logro: 0.05 },
            vulnerable: { seguridad: 0.2, afiliacion: 0.1, confort: 0.15 },
            audaz: { poder: 0.2, logro: 0.15, curiosidad: 0.1, seguridad: -0.1 },
            intelectual: { curiosidad: 0.2, logro: 0.1, autonomia: 0.1, competencia: 0.15 },
            social: { afiliacion: 0.2, pertenencia: 0.15, reconocimiento: 0.1, contribucion: 0.1 },
        };
        const a = adj[g] || {};
        for (const k of Object.keys(a)) {
            if (this.drives[k] !== undefined) {
                this.drives[k] = Math.max(0, Math.min(1, this.drives[k] + a[k]));
            }
        }
    }

    initializeState() {
        this.state = {
            intensidadMotivacional: 0.5,
            satisfaccionGeneral: 0.6,
            urgencia: 0.3,
            persistencia: 0.5,
            flexibilidadMotivacional: 0.4,
            impulsoActual: 'curiosidad',
            nivelActivacion: 0.5,
            focoMotivacional: 0.6,
            frustracion: 0.2,
            esperanza: 0.6,
            determinacion: 0.5,
        };
        this.motivationHistory = [];
        this.lastUpdateTime = systemCore.systemTime;
        this._lastHistoryAt = -Infinity;
        this._lastGoalEvalAt = -Infinity;
        this._criticalCooldown = 0;
        this._lastEmergentGoalAt = 0;
        this._lastReflectionAt = 0;

        this._emergentGoalsThisHour = 0;
        this._hourStart = Date.now();
        this._emergentGoalsRejected = 0;
        this._emergentGoalsRejectedReasons = {};

        // V7.2
        this._emergentGoalsBySource = {};
        this._recentDuplicatesRejected = 0;

        // [V7.3]
        this._rejectionLogSuppressed = false;
        this._rejectionLogSuppressUntil = 0;
        this._recentRejectionTimestamps = [];
        this._rejectionSuppressionActivations = 0;
        this._rejectionLogsSkipped = 0;

        // [FASE 4]
        this._dischargeCount = 0;
        this._lastDischargeAt = 0;

        this._saturationsApplied = 0;
        this._forcedPullsApplied = 0;
        this._crossInhibitionsApplied = 0;
        this._homeostasisPullsApplied = 0;
    }

    setupGoalSystem() {
        this.currentGoals = [{
            id: 'goal_survival',
            tipo: 'supervivencia',
            descripcion: 'Mantener homeostasis',
            prioridad: 10,
            progreso: 0,
            impulso: 'seguridad',
            completada: false,
            abandonada: false,
            permanente: true,
            emergente: false,
            origin: 'predefined',
            originId: null,
            creada: systemCore.systemTime,
            prioridadBase: 10,
            successConditions: _getSuccessConditionsFor('supervivencia'),
        }];
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'motivation', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ mot listener:', err); }
        }
    }

    update(input, deltaTime) {
        this.lastUpdateTime = systemCore.systemTime;
        if (!input || !input.biochemical || !input.emotional) return this.getState();

        this.updateDrives(input, deltaTime);
        this.driveCoupler.couple(this.drives, deltaTime);
        this.processRewards(input, deltaTime);
        this.satisfaction.update(input.biochemical, input.emotional, deltaTime);
        this.calculateGeneralMotivation(deltaTime);
        this._applyHomeostasis(deltaTime);
        this._applyForcedPullDown(deltaTime);

        this._snapshotProgress();

        systemCore.queuePersistence('motivation', () => {
            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveMotivationState({
                    ...this.state,
                    sim_time: systemCore.systemTime,
                });
            }
        });

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        if (this.lastUpdateTime - this._lastGoalEvalAt >= 1) {
            this._lastGoalEvalAt = this.lastUpdateTime;
            this.processGoals(input, slowDelta);
        }

        if (this.lastUpdateTime - this._lastHistoryAt >= this._historyIntervalSec) {
            this._lastHistoryAt = this.lastUpdateTime;
            this.recordHistory();
        }

        const calibrationInterval = tuning('motivationSystem.calibrationIntervalMs', 300000);
        const emergentGoalInterval = tuning('motivationSystem.emergentGoalIntervalMs', 45000);
        const reflectionInterval = tuning('motivationSystem.reflectionIntervalMs', 300000);

        const now = Date.now();
        if (now - this._lastCalibrationAt >= calibrationInterval) {
            this._lastCalibrationAt = now;
            this.priorityCalibrator.calibrate();
        }

        if (now - this._lastEmergentGoalAt >= emergentGoalInterval) {
            this._maybeGenerateEmergentGoals(input);
        }

        if (now - this._lastReflectionAt >= reflectionInterval) {
            this._lastReflectionAt = now;
            this._reflectOnGoals();
        }

        this._checkCriticalConditions();
        this._criticalCooldown = Math.max(0, this._criticalCooldown - slowDelta);
    }

    // ============================================================
    // UPDATE DRIVES CON SATURACIÓN
    // [FASE 1] seguridad, confort y afiliacion derivados del estado
    //         interno, no solo del externo.
    // ============================================================
    updateDrives(input, dt) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const env = input.environmental || input.environment || {};

        // -------- hambre y sed (SIN CAMBIOS: ya estaban correctos) --------
        // Hambre alta cuando energía baja; sed alta cuando hidratación baja.
        // `1 - x/100` es la inversión correcta para estos drives.
        this.drives.hambre = 1 - (bio.energia ?? 50) / 100;
        this.drives.sed = 1 - ((bio.estadoHidratacion ?? 50) / 100);

        // -------- [FASE 1] confort: malestar = incomodidad --------
        // Antes: `1 - (cortisol/100)*0.5` → con cortisol≈20 daba 0.9
        // (casi techo), compitiendo con `seguridad` por el máximo.
        // Ahora: proporcional directo al cortisol. Sin cortisol, sin
        // incomodidad. Con cortisol alto, incomodidad alta.
        this.drives.confort = Math.max(0, Math.min(1, (bio.cortisol ?? 0) / 100));

        // -------- [FASE 1] seguridad: amenaza interna + externa --------
        // Antes: `1 - (env.peligro ?? 0) / 100` → con peligro≈0 daba 1.0
        // permanente, clavando `impulsoActual` en 'seguridad'.
        // Ahora: máximo entre peligro externo y amenaza interna
        // (cortisol, miedo, ansiedad). Un sistema sin amenaza NO
        // está "más seguro": está libre para buscar otras cosas.
        const peligroExterno = Math.max(0, Math.min(1, (env.peligro ?? 0) / 100));
        const amenazaInterna = Math.max(
            Math.max(0, Math.min(1, (bio.cortisol ?? 0) / 100)),
            Math.max(0, Math.min(1, (emo.miedo ?? 0) / 100)),
            Math.max(0, Math.min(1, (emo.ansiedad ?? 0) / 100))
        );
        this.drives.seguridad = Math.max(peligroExterno, amenazaInterna);

        // -------- drives con incremento (SIN CAMBIOS estructurales) --------
        const applyDriveIncrease = (drive, delta) => {
            if (this.drives[drive] === undefined) return;
            if (!Number.isFinite(delta) || delta <= 0) return;

            const saturated = _applyPositiveSaturation(this.drives, drive, delta);
            if (saturated !== delta) this._saturationsApplied++;

            this.drives[drive] = Math.max(0, Math.min(1, this.drives[drive] + saturated));
        };

        applyDriveIncrease('curiosidad', ((cog.curiosidad ?? 50) / 100) * 0.008 * dt);
        applyDriveIncrease('logro', ((emo.orgullo ?? 0) / 100) * 0.008 * dt);

        // -------- [FASE 1] afiliacion: confianza + silencio --------
        // Antes: solo crecía con `emo.confianza`. Ignoraba por completo
        // el silencio. Resultado: afiliacion nunca subía aunque el
        // usuario llevara horas sin hablar.
        // Ahora: confianza + reactividad al silencio (leído de
        // `initiative.silenceSec`). Satura a los 30 min.
        applyDriveIncrease('afiliacion', ((emo.confianza ?? 0) / 100) * 0.008 * dt);
        try {
            const init = systemCore.modules.get('initiative')?.getState?.();
            const silenceSec = init?.silenceSec ?? 0;
            const silenceFactor = Math.min(1, silenceSec / AFILIACION_SILENCE_SATURATION_SEC);
            if (silenceFactor > 0) {
                applyDriveIncrease('afiliacion', silenceFactor * AFILIACION_SILENCE_GROWTH_RATE * dt);
            }
        } catch (_) {}

        applyDriveIncrease('autonomia', (1 - (cog.carga ?? 0) / 100) * 0.008 * dt);
        applyDriveIncrease('significado', ((emo.realizacion ?? 0) / 100) * 0.005 * dt);

        const decayRate = tuning('motivationSystem.driveDecayRate', 0.0008);
        for (const k of Object.keys(this.drives)) {
            this.drives[k] *= (1 - decayRate * dt);
            this.drives[k] = Math.max(0, Math.min(1, this.drives[k]));
        }

        let max = 0, dom = 'curiosidad';
        for (const k of Object.keys(this.drives)) {
            if (this.drives[k] > max) { max = this.drives[k]; dom = k; }
        }
        this.state.impulsoActual = dom;
        this.state.nivelActivacion = max;
    }

    // ============================================================
    // [FASE 4] DISCHARGE DRIVE — cierra el bucle de speech
    // ============================================================
    /**
     * Descarga un drive específico. Llamado por InitiativeSystem cuando
     * habla (self-talk u outreach) para cerrar el bucle:
     *   speech → consumo de presión interna → descarga del drive
     *
     * Sin esto, los drives acumulaban presión aunque Initiative los
     * hubiera "descargado" en su propio PressureField. Dos campos
     * paralelos, uno se descargaba con el habla, el otro no.
     *
     * @param {string} driveName - nombre del drive ('afiliacion', 'significado', etc.)
     * @param {number} amount - cantidad a restar, 0-1. Valores > 1 se capan.
     * @returns {boolean} true si el drive existía y se modificó.
     */
    dischargeDrive(driveName, amount) {
        if (!driveName || typeof driveName !== 'string') return false;
        if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return false;
        if (this.drives[driveName] === undefined) return false;

        const before = this.drives[driveName];
        const capped = Math.min(1, amount);
        const after = Math.max(DISCHARGE_FLOOR, before - capped);

        if (after === before) return false;

        this.drives[driveName] = after;
        this._dischargeCount++;
        this._lastDischargeAt = Date.now();

        systemCore.dispatchEvent('motivation_drive_discharged', {
            drive: driveName,
            before: +before.toFixed(3),
            after: +after.toFixed(3),
            amount: +(before - after).toFixed(3),
            at: this._lastDischargeAt,
        });

        if (process.env.VERBOSE_LOGS === 'true') {
            systemCore.logSystem(
                `🔻 MotivationSystem.dischargeDrive: ${driveName} ${before.toFixed(3)} → ${after.toFixed(3)} ` +
                `(-${(before - after).toFixed(3)})`,
                'system'
            );
        }

        return true;
    }

    // ============================================================
    // PULL-DOWN FORZADO
    // ============================================================
    _applyForcedPullDown(dt) {
        const pullRate = FORCED_PULL_RATE * dt;

        for (const k of Object.keys(this.drives)) {
            const v = this.drives[k];
            if (typeof v !== 'number' || v <= FORCED_PULL_THRESHOLD) continue;
            const drop = Math.min(v - 0.75, pullRate);
            if (drop > 0) {
                this.drives[k] = v - drop;
                this._forcedPullsApplied++;
            }
        }

        const stateFields = ['satisfaccionGeneral', 'esperanza', 'intensidadMotivacional', 'persistencia'];
        for (const k of stateFields) {
            const v = this.state[k];
            if (typeof v !== 'number' || v <= FORCED_PULL_THRESHOLD) continue;
            const drop = Math.min(v - 0.75, pullRate);
            if (drop > 0) {
                this.state[k] = v - drop;
                this._forcedPullsApplied++;
            }
        }
    }

    // ============================================================
    // ANTI-DUPLICADOS REFORZADO
    // ============================================================
    _hasRecentDuplicate(source) {
        if (!source || !source.type || !source.origin) return false;

        const now = Date.now();
        const originId = source.originId || null;

        for (const g of this.currentGoals) {
            if (g.abandonada) continue;
            if (g.tipo !== source.type) continue;
            if (g.origin !== source.origin) continue;
            if ((g.originId || null) !== originId) continue;

            const age = now - (g.creada || 0);
            if (age < RECENT_DUPLICATE_WINDOW_MS) {
                return true;
            }
        }
        return false;
    }

    _countActiveForSource(source) {
        if (!source || !source.origin) return 0;
        let count = 0;
        for (const g of this.currentGoals) {
            if (g.completada || g.abandonada || g.permanente) continue;
            if (g.origin === source.origin) count++;
        }
        return count;
    }

    _resetHourlyCounterIfNeeded() {
        const now = Date.now();
        if (now - this._hourStart > 3600000) {
            this._hourStart = now;
            this._emergentGoalsThisHour = 0;
        }
    }

    // ============================================================
    // [V7.3] SUPRESIÓN DE LOG DE RECHAZOS
    // ============================================================
    _shouldSuppressRejectionLog() {
        const now = Date.now();

        if (this._rejectionLogSuppressed && now >= this._rejectionLogSuppressUntil) {
            this._rejectionLogSuppressed = false;
            this._rejectionLogSuppressUntil = 0;
            systemCore.logSystem(
                `🔊 MotivationSystem: supresión de log de rechazos DESACTIVADA ` +
                `(${this._recentRejectionTimestamps.length} rechazos recientes)`,
                'system'
            );
        }

        return this._rejectionLogSuppressed;
    }

    _trackRejectionTimestamp(now) {
        this._recentRejectionTimestamps.push(now);

        const cutoff = now - REJECTION_RATE_WINDOW_MS;
        while (this._recentRejectionTimestamps.length > 0 &&
               this._recentRejectionTimestamps[0] < cutoff) {
            this._recentRejectionTimestamps.shift();
        }

        if (!this._rejectionLogSuppressed &&
            this._recentRejectionTimestamps.length >= REJECTION_RATE_THRESHOLD) {
            this._rejectionLogSuppressed = true;
            this._rejectionLogSuppressUntil = now + REJECTION_SUPPRESS_MS;
            this._rejectionSuppressionActivations++;

            systemCore.logSystem(
                `🔇 MotivationSystem: supresión de log de rechazos ACTIVADA ` +
                `(${this._recentRejectionTimestamps.length} rechazos en ` +
                `${REJECTION_RATE_WINDOW_MS / 1000}s, próximo log en ` +
                `${REJECTION_SUPPRESS_MS / 60000}min)`,
                'warning'
            );
        }
    }

    _rejectEmergentGoal(reason) {
        this._emergentGoalsRejected++;

        const now = Date.now();
        this._trackRejectionTimestamp(now);

        const stableReason = String(reason).replace(/[\d.]+/g, 'N');

        this._emergentGoalsRejectedReasons[stableReason] =
            (this._emergentGoalsRejectedReasons[stableReason] || 0) + 1;

        const keys = Object.keys(this._emergentGoalsRejectedReasons);
        if (keys.length > 30) {
            const sorted = keys.sort((a, b) =>
                this._emergentGoalsRejectedReasons[b] - this._emergentGoalsRejectedReasons[a]
            );
            const keep = sorted.slice(0, 20);
            const newMap = {};
            for (const k of keep) {
                newMap[k] = this._emergentGoalsRejectedReasons[k];
            }
            this._emergentGoalsRejectedReasons = newMap;
        }
    }

    _canGenerateEmergentGoals() {
        this._resetHourlyCounterIfNeeded();

        const maxPerHour = tuning('motivationSystem.maxEmergentGoalsPerHour', 3);
        if (this._emergentGoalsThisHour >= maxPerHour) {
            return { allowed: false, reason: `hourly_limit_${maxPerHour}` };
        }

        const cooldownMs = tuning('motivationSystem.emergentGoalIntervalMs', 45000);
        const sinceLast = Date.now() - this._lastEmergentGoalAt;
        if (sinceLast < cooldownMs) {
            const remaining = Math.round((cooldownMs - sinceLast) / 1000);
            return { allowed: false, reason: `cooldown_${remaining}s` };
        }

        const stability = systemCore.systemState?.stability ?? 1;
        const minStability = tuning('motivationSystem.minStabilityForEmergent', 0.4);
        if (stability < minStability) {
            return { allowed: false, reason: `low_stability_${stability.toFixed(2)}` };
        }

        if (systemCore.systemState?.emergency) {
            return { allowed: false, reason: 'emergency_active' };
        }

        const metabolism = systemCore.modules.get('metabolism');
        if (metabolism) {
            const budget = metabolism.getBudget?.() ?? 100;
            const minBudget = tuning('motivationSystem.minBudgetForEmergent', 15);
            if (budget < minBudget) {
                return { allowed: false, reason: `low_budget_${budget.toFixed(1)}` };
            }
        }

        const maxEmergent = tuning('motivationSystem.maxEmergentGoals', 8);
        const activeEmergent = this.currentGoals.filter(
            g => !g.completada && !g.permanente && !g.abandonada
        );
        if (activeEmergent.length >= maxEmergent) {
            return { allowed: false, reason: `max_emergent_${maxEmergent}` };
        }

        return { allowed: true, reason: null };
    }

    _maybeGenerateEmergentGoals(input) {
        const check = this._canGenerateEmergentGoals();
        if (!check.allowed) {
            this._rejectEmergentGoal(check.reason);
            return;
        }

        const sources = [];

        // 1. Valores emergentes
        try {
            const coreValues = systemCore.modules.get('coreValues');
            const values = coreValues?.getCoreValues?.() || [];
            const valueWeightThreshold = tuning('motivationSystem.valueWeightThreshold', 0.5);
            for (const v of values) {
                if (v.weight < valueWeightThreshold) continue;
                if (this._hasGoalForValue(v.name)) continue;
                sources.push({
                    type: 'valor',
                    origin: 'core_values',
                    originId: v.name,
                    drive: v.direction === 'positive' ? 'significado' : 'seguridad',
                    importance: v.weight,
                    label: v.name,
                });
            }
        } catch (_) {}

        // 2. Stakes en riesgo
        try {
            const stakes = systemCore.modules.get('stakes');
            const atRisk = stakes?.getStakesAtRisk?.() || [];
            const stakeLossThreshold = tuning('motivationSystem.stakeLossRatioThreshold', 0.3);
            for (const s of atRisk) {
                if (s.lossRatio < stakeLossThreshold) continue;
                if (this._hasGoalForStake(s.id)) continue;
                sources.push({
                    type: 'proteger',
                    origin: 'stakes',
                    originId: s.id,
                    drive: 'seguridad',
                    importance: s.lossRatio,
                    label: s.label,
                });
            }
        } catch (_) {}

        // 3. Arcos abiertos
        try {
            const continuity = systemCore.modules.get('continuity');
            const arcs = continuity?.getOpenArcs?.() || [];
            for (const a of arcs) {
                if (this._hasGoalForArc(a.id)) continue;
                sources.push({
                    type: 'arco',
                    origin: 'continuity_arc',
                    originId: a.id,
                    drive: 'significado',
                    importance: 0.6,
                    label: a.label,
                });
            }
        } catch (_) {}

        // 4. Conceptos focales del KG
        try {
            const ia = systemCore.internalAI;
            if (ia?.attention && ia.kg.hasNode(ia.attention)) {
                if (!this._hasGoalForConcept(ia.attention)) {
                    const node = ia.kg.getNode(ia.attention);
                    const kgNodeThreshold = tuning('motivationSystem.kgNodeWeightThreshold', 0.4);
                    if (node && node.weight > kgNodeThreshold) {
                        sources.push({
                            type: 'explorar',
                            origin: 'kg_attention',
                            originId: ia.attention,
                            drive: 'curiosidad',
                            importance: ia.attentionSchema?.strength || node.weight || 0.5,
                            label: ia.attention,
                        });
                    }
                }
            }
        } catch (_) {}

        // 5. Insatisfacción de dominios
        try {
            const least = this.satisfaction.getLeastSatisfied();
            const satisfactionDeficit = tuning('motivationSystem.satisfactionDeficitThreshold', 0.35);
            if (least.value < satisfactionDeficit) {
                const map = {
                    logro: { drive: 'logro', type: 'logro' },
                    afiliacion: { drive: 'afiliacion', type: 'social' },
                    significado: { drive: 'significado', type: 'significado' },
                    autonomia: { drive: 'autonomia', type: 'autonomia' },
                    placer: { drive: 'confort', type: 'placer' },
                };
                const cfg = map[least.domain];
                if (cfg && !this._hasGoalForType(cfg.type)) {
                    sources.push({
                        type: cfg.type,
                        origin: 'satisfaction_deficit',
                        originId: least.domain,
                        drive: cfg.drive,
                        importance: 1 - least.value,
                        label: least.domain,
                    });
                }
            }
        } catch (_) {}

        // FILTRAR DUPLICADOS RECIENTES
        const freshSources = [];
        for (const s of sources) {
            if (this._hasRecentDuplicate(s)) {
                this._recentDuplicatesRejected++;
                continue;
            }
            freshSources.push(s);
        }

        if (freshSources.length === 0) {
            this._rejectEmergentGoal(
                sources.length > 0 ? 'all_recent_duplicates' : 'no_sources'
            );
            return;
        }

        // ORDENAR CON PENALIZACIÓN POR DIVERSIDAD
        const scoredSources = freshSources.map(s => {
            const activeCount = this._countActiveForSource(s);
            const penalty = Math.max(0, activeCount - MAX_ACTIVE_PER_SOURCE + 1)
                          * SOURCE_PENALTY_PER_ACTIVE;
            const jitter = Math.random() * 0.2;
            const finalScore = (s.importance + jitter) - penalty;
            return { source: s, score: finalScore, activeCount, penalty };
        });

        scoredSources.sort((a, b) => b.score - a.score);

        const chosen = scoredSources[0].source;

        if (process.env.VERBOSE_LOGS === 'true') {
            systemCore.logSystem(
                `🎯 Meta elegida: ${chosen.type}/${chosen.origin}/${chosen.originId} ` +
                `(score=${scoredSources[0].score.toFixed(3)}, ` +
                `active=${scoredSources[0].activeCount}, ` +
                `penalty=${scoredSources[0].penalty.toFixed(3)}, ` +
                `candidates=${scoredSources.length})`,
                'system'
            );
        }

        const created = this._createEmergentGoal(chosen, input);

        if (created) {
            this._emergentGoalsThisHour++;
            this._lastEmergentGoalAt = Date.now();
        } else {
            this._rejectEmergentGoal('creation_failed');
        }
    }

    _createEmergentGoal(source, input) {
        if (systemCore.systemState?.emergency) {
            return null;
        }

        const stability = systemCore?.systemState?.stability ?? 1;
        if (stability < 0.4) {
            if (!this._shouldSuppressRejectionLog()) {
                systemCore.logSystem(
                    `⚠️ Meta emergente rechazada: estabilidad ${stability.toFixed(2)}`,
                    'warning'
                );
            } else {
                this._rejectionLogsSkipped++;
            }
            return null;
        }

        const metabolism = systemCore.modules.get('metabolism');
        if (metabolism) {
            const budget = metabolism.getBudget?.() ?? 100;
            if (budget < 15) {
                if (!this._shouldSuppressRejectionLog()) {
                    systemCore.logSystem(
                        `⚠️ Meta emergente rechazada: budget ${budget.toFixed(1)}`,
                        'warning'
                    );
                } else {
                    this._rejectionLogsSkipped++;
                }
                return null;
            }
        }

        if (this._hasRecentDuplicate(source)) {
            this._recentDuplicatesRejected++;
            this._rejectEmergentGoal(
                `recent_duplicate_${source.origin}_${source.originId || 'null'}`
            );
            if (process.env.VERBOSE_LOGS === 'true') {
                if (!this._shouldSuppressRejectionLog()) {
                    systemCore.logSystem(
                        `🚫 Meta emergente rechazada (duplicado reciente): ` +
                        `${source.type}/${source.origin}/${source.originId}`,
                        'warning'
                    );
                } else {
                    this._rejectionLogsSkipped++;
                }
            }
            return null;
        }

        const basePriority = tuning('motivationSystem.emergentGoalBasePriority', 3);
        const importanceScale = tuning('motivationSystem.emergentGoalImportanceScale', 7);

        const goal = {
            id: `goal_emergent_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            tipo: source.type,
            descripcion: this._describeGoal(source),
            impulso: source.drive,
            prioridad: basePriority + source.importance * importanceScale,
            progreso: 0,
            completada: false,
            abandonada: false,
            permanente: false,
            emergente: true,
            origin: source.origin,
            originId: source.originId,
            creada: this.lastUpdateTime,
            vecesElegida: 0,
            vecesCompletada: 0,
            prioridadBase: basePriority + source.importance * importanceScale,
            lastProgressAt: Date.now(),
            successConditions: _getSuccessConditionsFor(source.type),
        };

        this.currentGoals.push(goal);
        this._emergentGoalsCreated++;
        this._emergentGoalsByOrigin[source.origin] =
            (this._emergentGoalsByOrigin[source.origin] || 0) + 1;
        this._emergentGoalsBySource[source.origin] =
            (this._emergentGoalsBySource[source.origin] || 0) + 1;

        systemCore.dispatchEvent('motivation_goal_created', {
            goal: { ...goal },
            source,
            at: Date.now(),
            hourlyCount: this._emergentGoalsThisHour,
        });

        systemCore.dispatchEvent('emergent_goal', {
            goal,
            source,
            at: Date.now(),
        });

        systemCore.logSystem(
            `🎯 Meta emergente: "${goal.descripcion}" ` +
            `(origen: ${source.origin}, importancia: ${source.importance.toFixed(2)}, ` +
            `hora: ${this._emergentGoalsThisHour}/${tuning('motivationSystem.maxEmergentGoalsPerHour', 3)})`
        );

        const cont = systemCore.modules.get('continuity');
        const significantPriority = tuning('motivationSystem.significantGoalPriority', 7);
        if (cont?.markSignificant && goal.prioridad > significantPriority) {
            cont.markSignificant({
                type: 'emergent_goal',
                description: `Emergió una meta: ${goal.descripcion}`,
                importance: goal.prioridad / 10,
            });
        }

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent(`nueva meta: ${goal.descripcion}`);
        }

        return goal;
    }

    _describeGoal(source) {
        switch (source.origin) {
            case 'core_values': return `Honrar mi valor: ${source.label}`;
            case 'stakes': return `Proteger: ${source.label}`;
            case 'continuity_arc': return `Seguir el arco: ${source.label}`;
            case 'kg_attention': return `Explorar: ${source.label}`;
            case 'satisfaction_deficit': return `Buscar más ${source.label}`;
            default: return `Cultivar ${source.type}`;
        }
    }

    // ============================================================
    // API PARA EL HIERARCHICAL PLANNER
    // ============================================================
    getGoalsForPlanning() {
        return this.currentGoals
            .filter(g => !g.completada && !g.abandonada)
            .map(g => _normalizeGoal(g))
            .sort((a, b) => {
                if (a.permanente && !b.permanente) return -1;
                if (b.permanente && !a.permanente) return 1;
                return b.prioridad - a.prioridad;
            });
    }

    getPrimaryGoal() {
        const emergent = this.currentGoals.filter(
            g => !g.completada && !g.abandonada && !g.permanente
        );
        if (emergent.length > 0) {
            const sorted = emergent.sort((a, b) => b.prioridad - a.prioridad);
            return _normalizeGoal(sorted[0]);
        }
        const permanent = this.currentGoals.find(g => g.permanente);
        return permanent ? _normalizeGoal(permanent) : null;
    }

    getGoalById(id) {
        if (!id) return null;
        const goal = this.currentGoals.find(g => g.id === id);
        return goal ? _normalizeGoal(goal) : null;
    }

    onPlanCompleted({ goalId, planId, stepsCompleted = 0, confidence = 0.5 }) {
        if (!goalId) return false;

        const goal = this.currentGoals.find(g => g.id === goalId);
        if (!goal) return false;

        this._plansCompleted++;

        const maxBoost = tuning('motivationSystem.maxPlanProgressBoost', 40);
        const perStep = tuning('motivationSystem.progressPerStep', 5);
        const perConfidence = tuning('motivationSystem.progressPerConfidence', 20);
        const progressIncrease = Math.min(maxBoost, stepsCompleted * perStep + confidence * perConfidence);
        goal.progreso = Math.min(100, (goal.progreso || 0) + progressIncrease);
        goal.lastProgressAt = Date.now();

        if (goal.progreso >= 100 && !goal.permanente) {
            goal.completada = true;
            goal.vecesCompletada = (goal.vecesCompletada || 0) + 1;

            this.achievements.add(goal, systemCore.systemTime);

            const logroDelta = 0.2;
            this.satisfaction.domains.logro = Math.min(1,
                this.satisfaction.domains.logro + _applyPositiveSaturation(
                    this.satisfaction.domains, 'logro', logroDelta
                ));

            this.drives.logro *= 0.7;
            const autoDelta = 0.1;
            this.drives.autonomia = Math.min(1, this.drives.autonomia + autoDelta);

            this.emitEvent('goal_completed', {
                goal,
                simTime: this.lastUpdateTime,
                planId,
            });

            systemCore.dispatchEvent('motivation_goal_completed', {
                goalId: goal.id,
                goal: { ...goal },
                planId,
                at: Date.now(),
            });

            this.state.satisfaccionGeneral = Math.min(1,
                this.state.satisfaccionGeneral + _applyPositiveSaturation(
                    this.state, 'satisfaccionGeneral', 0.1
                ));

            systemCore.logSystem(`✅ Meta completada: "${goal.descripcion}" (plan ${planId})`);
        } else {
            systemCore.dispatchEvent('motivation_goal_updated', {
                goalId: goal.id,
                newProgress: goal.progreso,
                planId,
                at: Date.now(),
            });
        }

        systemCore.dispatchEvent('motivation_plan_completed', {
            goalId: goal.id,
            planId,
            stepsCompleted,
            confidence,
            newProgress: goal.progreso,
            completed: goal.completada,
            at: Date.now(),
        });

        return true;
    }

    onPlanFailed({ goalId, planId, reason = 'unknown' }) {
        if (!goalId) return false;
        const goal = this.currentGoals.find(g => g.id === goalId);
        if (!goal) return false;

        goal.failures = (goal.failures || 0) + 1;
        goal.lastFailureAt = Date.now();

        const failureThreshold = tuning('motivationSystem.failurePriorityThreshold', 3);
        const priorityFailureReduce = tuning('motivationSystem.failurePriorityReduceFactor', 0.9);
        if (goal.failures >= failureThreshold) {
            goal.prioridad = Math.max(1, goal.prioridad * priorityFailureReduce);
        }

        systemCore.dispatchEvent('motivation_plan_failed', {
            goalId,
            planId,
            reason,
            failures: goal.failures,
            at: Date.now(),
        });

        return true;
    }

    _hasGoalForValue(valueName) {
        return this.currentGoals.some(g =>
            !g.completada && !g.abandonada &&
            g.origin === 'core_values' &&
            g.originId === valueName
        );
    }

    _hasGoalForStake(stakeId) {
        return this.currentGoals.some(g =>
            !g.completada && !g.abandonada &&
            g.origin === 'stakes' &&
            g.originId === stakeId
        );
    }

    _hasGoalForArc(arcId) {
        return this.currentGoals.some(g =>
            !g.completada && !g.abandonada &&
            g.origin === 'continuity_arc' &&
            g.originId === arcId
        );
    }

    _hasGoalForConcept(concept) {
        return this.currentGoals.some(g =>
            !g.completada && !g.abandonada &&
            g.origin === 'kg_attention' &&
            g.originId === concept
        );
    }

    _hasGoalForType(type) {
        return this.currentGoals.some(g =>
            !g.completada && !g.abandonada &&
            g.tipo === type &&
            g.origin === 'satisfaction_deficit'
        );
    }

    _reflectOnGoals() {
        const now = Date.now();
        const reflection = {
            at: now,
            totalGoals: this.currentGoals.length,
            stalled: [],
            abandoned: [],
            completed: [],
            adjusted: [],
        };

        for (const goal of this.currentGoals) {
            if (goal.permanente) continue;
            if (goal.completada) {
                reflection.completed.push(goal.id);
                continue;
            }
            if (goal.abandonada) continue;

            const lastProgress = goal.lastProgressAt || goal.creada;
            const stallMs = Date.now() - lastProgress;
            const stallThreshold = tuning('motivationSystem.stallThresholdMs', 600000);

            if (stallMs > stallThreshold && !goal._reflected) {
                goal._reflected = true;
                reflection.stalled.push({
                    id: goal.id,
                    tipo: goal.tipo,
                    description: goal.descripcion,
                    stallMinutes: Math.round(stallMs / 60000),
                    progreso: goal.progreso,
                });

                const lowProgressThreshold = tuning('motivationSystem.lowProgressThreshold', 5);
                const frustrationAdjustThreshold = tuning('motivationSystem.frustrationAdjustThreshold', 0.5);
                const priorityReduceFactor = tuning('motivationSystem.priorityReduceFactor', 0.8);

                if (goal.progreso < lowProgressThreshold && this.state.frustracion > frustrationAdjustThreshold) {
                    const oldPriority = goal.prioridad;
                    goal.prioridad = Math.max(1, goal.prioridad * priorityReduceFactor);
                    reflection.adjusted.push({
                        id: goal.id,
                        oldPriority,
                        newPriority: goal.prioridad,
                        reason: 'stalled_low_progress',
                    });
                }
            } else if (stallMs < stallThreshold / 2) {
                goal._reflected = false;
            }
        }

        if (reflection.stalled.length >= 2) {
            const ia = systemCore.internalAI;
            if (ia?.selfModel) {
                ia.selfModel.addBelief(
                    `tengo ${reflection.stalled.length} metas estancadas`,
                    0.6
                );
            }
        }

        systemCore.dispatchEvent('goal_reflection', reflection);
        return reflection;
    }

    processGoals(input, dt) {
        let changed = false;
        for (const g of this.currentGoals) {
            if (g.permanente) continue;
            const newP = this.calculateGoalPriority(g, input);
            if (Math.abs(newP - g.prioridad) > 0.5) {
                g.prioridad = newP;
                changed = true;
            }
        }
        if (changed) {
            this.currentGoals.sort((a, b) => {
                if (a.permanente && !b.permanente) return -1;
                if (b.permanente && !a.permanente) return 1;
                return b.prioridad - a.prioridad;
            });
        }

        for (const goal of this.currentGoals) {
            if (goal.completada || goal.permanente) continue;

            const trackResult = this.frustrationTracker.track(goal, dt, this.state);
            const frustrationRate = this._frustrationRateFor(goal);

            const persistenceThreshold = tuning('motivationSystem.persistenceThreshold', 0.6);
            const lowProgressThreshold = tuning('motivationSystem.goalLowProgressThreshold', 20);

            if (goal.progreso < lowProgressThreshold && this.state.persistencia > persistenceThreshold) {
                this.state.frustracion += frustrationRate * dt;
            } else {
                this.state.frustracion -= 0.005 * dt;
            }

            if (trackResult.abandon) {
                goal.abandonada = true;
                this.frustrationTracker.record(goal, trackResult.reason);
                this.state.frustracion *= 0.5;
                this.state.satisfaccionGeneral = Math.min(1,
                    this.state.satisfaccionGeneral + 0.05);

                systemCore.dispatchEvent('motivation_goal_abandoned', {
                    goalId: goal.id,
                    goal: { ...goal },
                    reason: trackResult.reason,
                    at: Date.now(),
                });
            }
        }

        this.currentGoals = this.currentGoals.filter(g => !g.abandonada);

        const main = this.currentGoals.find(g => !g.permanente && !g.completada);
        if (main) {
            const progressDelta = this.calculateGoalProgress(main, input) * dt;
            main.progreso = Math.min(100, (main.progreso || 0) + progressDelta);

            if (progressDelta > 0.001) {
                main.lastProgressAt = Date.now();
            }

            const features = this._extractFeaturesForCalibration(main, input);
            this.priorityCalibrator.observe(features, progressDelta);

            main.vecesElegida = (main.vecesElegida || 0) + 1;

            if (main.progreso >= 100 && !main.completada) {
                main.completada = true;
                main.vecesCompletada = (main.vecesCompletada || 0) + 1;

                this.achievements.add(main, systemCore.systemTime);
                this.satisfaction.domains.logro = Math.min(1,
                    this.satisfaction.domains.logro + 0.2);
                this.drives.logro *= 0.7;
                this.drives.autonomia += 0.1;

                this.emitEvent('goal_completed', { goal: main, simTime: this.lastUpdateTime });
                this.state.satisfaccionGeneral = Math.min(1,
                    this.state.satisfaccionGeneral + 0.1);

                systemCore.dispatchEvent('motivation_goal_completed', {
                    goalId: main.id,
                    goal: { ...main },
                    planId: null,
                    at: Date.now(),
                });
            }
        }

        const activeGoals = this.currentGoals.filter(g => !g.completada && !g.permanente);
        if (activeGoals.length > 0) {
            this.state.focoMotivacional = activeGoals[0].prioridad / 10;
        } else {
            this.state.focoMotivacional = 0.3;
        }
        this.state.frustracion = Math.max(0, Math.min(1, this.state.frustracion));
        this.state.determinacion = this.state.persistencia * (1 - this.state.frustracion * 0.5);
        this.state.esperanza = (1 - this.state.frustracion) *
            (this.state.satisfaccionGeneral * 0.5 + 0.5);
    }

    _snapshotProgress() {
        for (const goal of this.currentGoals) {
            if (goal.completada) continue;
            this._lastProgressSnapshot.set(goal.id, goal.progreso);
        }
    }

    _extractFeaturesForCalibration(goal, input) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const drive = this.drives[goal.impulso] ?? 0.5;

        return {
            base: Math.min(1, (goal.prioridadBase || goal.prioridad || 5) / 15),
            drive: drive,
            urgency: this.state.urgencia,
            homeostasis: goal.tipo === 'supervivencia'
                ? Math.max(0, 1 - (bio.energia ?? 50) / 100)
                : 0,
            emotional: Math.max(
                (emo.alegria ?? 0),
                (emo.miedo ?? 0),
                (emo.ansiedad ?? 0)
            ) / 100,
            novelty: goal.emergente ? 0.8 : 0.3,
        };
    }

    _frustrationRateFor(goal) {
        const timeFactor = 1 + Math.log2((goal.tiempoSinProgreso || 0) / 30 + 1) * 0.3;
        const historyFactor = 1 + this.frustrationTracker.failuresInSimilarGoals(goal.tipo) * 0.1;
        const fatigueFactor = 1 + this.state.frustracion * 0.5;
        const baseRate = tuning('motivationSystem.frustrationBaseRate', 0.01);
        return baseRate * timeFactor * historyFactor * fatigueFactor;
    }

    calculateGoalPriority(goal, input) {
        const features = this._extractFeaturesForCalibration(goal, input);

        let score = 0;
        let totalWeight = 0;

        for (const [factor, value] of Object.entries(features)) {
            const weight = this.priorityCalibrator.getWeight(factor);
            score += value * weight;
            totalWeight += weight;
        }

        const normalized = totalWeight > 0 ? score / totalWeight : 0.5;
        const priorityScale = tuning('motivationSystem.priorityScale', 15);
        const priority = normalized * priorityScale;

        if (goal.prioridadBase === undefined) {
            goal.prioridadBase = goal.prioridad;
        }

        return Math.max(0, Math.min(priorityScale, priority));
    }

    calculateGoalProgress(goal, input) {
        const d = this.drives[goal.impulso] ?? 0.5;
        const baseRate = tuning('motivationSystem.goalProgressBaseRate', 0.4);
        return baseRate * (
            d * 0.3 +
            this.state.persistencia * 0.2 +
            this.state.urgencia * 0.15 +
            this.state.nivelActivacion * 0.2 +
            this.state.determinacion * 0.15
        );
    }

    processRewards(input, dt) {
        const emo = input.emotional || {};
        const bio = input.biochemical || {};
        const threshold = tuning('motivationSystem.rewardEmotionThreshold', 60);
        const generalGain = tuning('motivationSystem.rewardGeneralGain', 0.002);
        const dopamineGain = tuning('motivationSystem.rewardDopamineGain', 0.003);

        let inc = 0;
        if ((emo.alegria ?? 0) > threshold || (emo.confianza ?? 0) > threshold) {
            inc += generalGain * dt;
        }
        if ((bio.dopamina ?? 0) > threshold) inc += dopamineGain * dt;
        if ((bio.oxitocina ?? 0) > threshold) inc += generalGain * dt;

        if (inc > 0) {
            const saturated = _applyPositiveSaturation(this.state, 'satisfaccionGeneral', inc);
            if (saturated !== inc) this._saturationsApplied++;
            this.state.satisfaccionGeneral = Math.max(0, Math.min(1, this.state.satisfaccionGeneral + saturated));
        }
    }

    calculateGeneralMotivation(dt) {
        const drives = Object.values(this.drives);
        const avg = drives.length > 0 ? drives.reduce((a, b) => a + b, 0) / drives.length : 0.5;
        const activeGoals = this.currentGoals.filter(g => !g.completada && !g.permanente);
        const prog = activeGoals.length > 0
            ? activeGoals.reduce((s, g) => s + g.progreso, 0) / activeGoals.length / 100
            : 0;
        const sat = this.satisfaction.getGeneral();

        const intensity = tuning('motivationSystem.intensityDriveWeight', 0.35);
        const intensityProg = tuning('motivationSystem.intensityProgressWeight', 0.3);
        const intensitySat = tuning('motivationSystem.intensitySatisfactionWeight', 0.35);

        const targetIntensity = avg * intensity + prog * intensityProg + sat * intensitySat;
        const currentIntensity = this.state.intensidadMotivacional;

        if (targetIntensity > currentIntensity) {
            let delta = (targetIntensity - currentIntensity) * 0.05;
            delta = _applyPositiveSaturation(this.state, 'intensidadMotivacional', delta);
            this.state.intensidadMotivacional = Math.max(0, Math.min(1, currentIntensity + delta));
        } else {
            this.state.intensidadMotivacional = Math.max(0, Math.min(1,
                currentIntensity + (targetIntensity - currentIntensity) * 0.05));
        }

        const urg = Math.max(this.drives.seguridad, this.drives.hambre, this.drives.sed);
        const urgDrive = tuning('motivationSystem.urgencyDriveWeight', 0.5);
        const urgSat = tuning('motivationSystem.urgencySatisfactionWeight', 0.5);
        this.state.urgencia = Math.max(0, Math.min(1, urg * urgDrive + (1 - sat) * urgSat));

        const persistenceRate = tuning('motivationSystem.persistenceRate', 0.008);
        const targetPersist = this.state.intensidadMotivacional;
        let persDelta = (targetPersist - this.state.persistencia) * persistenceRate * dt;
        if (persDelta > 0) {
            persDelta = _applyPositiveSaturation(this.state, 'persistencia', persDelta);
        }
        this.state.persistencia = Math.max(0, Math.min(1, this.state.persistencia + persDelta));
    }

    _applyHomeostasis(dt) {
        const beforeState = {
            satisfaccionGeneral: this.state.satisfaccionGeneral,
            frustracion: this.state.frustracion,
            satisfactions: { ...this.satisfaction.domains },
            at: Date.now(),
        };

        for (const k of Object.keys(this.state)) {
            if (typeof this.state[k] === 'number') {
                this.state[k] = Math.max(0, Math.min(1, this.state[k]));
            }
        }
        for (const k of Object.keys(this.drives)) {
            this.drives[k] = Math.max(0, Math.min(1, this.drives[k]));
        }

        for (const k of Object.keys(this.drives)) {
            const v = this.drives[k];
            if (typeof v !== 'number') continue;

            const baselines = {
                hambre: 0.3, sed: 0.2, confort: 0.4, seguridad: 0.6,
                curiosidad: 0.5, logro: 0.4, afiliacion: 0.5,
                poder: 0.3, autonomia: 0.6, competencia: 0.4,
                estatus: 0.3, pertenencia: 0.5, reconocimiento: 0.4,
                contribucion: 0.3, exploracion: 0.5, significado: 0.3,
            };
            const baseline = baselines[k] ?? 0.5;
            const diff = baseline - v;
            const absDiff = Math.abs(diff);
            if (absDiff < BASELINE_DEADBAND) continue;

            const amplification = 1 + Math.pow(absDiff / 0.3, 1.5);
            const pull = diff * BASELINE_PULL_RATE * amplification * dt;
            this.drives[k] = Math.max(0, Math.min(1, v + pull));
            this._homeostasisPullsApplied++;
        }

        this.satisfaction.applyDecayTowardsBaseline(dt);

        const stateBaselines = {
            satisfaccionGeneral: 0.5,
            frustracion: 0.3,
            esperanza: 0.5,
            persistencia: 0.5,
            intensidadMotivacional: 0.5,
            urgencia: 0.3,
        };
        for (const [k, baseline] of Object.entries(stateBaselines)) {
            const v = this.state[k];
            if (typeof v !== 'number') continue;
            const diff = baseline - v;
            const absDiff = Math.abs(diff);
            if (absDiff < BASELINE_DEADBAND) continue;

            const amplification = 1 + Math.pow(absDiff / 0.3, 1.5);
            const pull = diff * BASELINE_PULL_RATE * amplification * dt;
            this.state[k] = Math.max(0, Math.min(1, v + pull));
            this._homeostasisPullsApplied++;
        }

        const deviation = Math.abs(beforeState.satisfaccionGeneral - 0.5)
                        + Math.abs(beforeState.frustracion - 0.5);
        const homeostasisThreshold = tuning('motivationSystem.homeostasisDeviationThreshold', 0.6);

        if (deviation > homeostasisThreshold) {
            const trace = { ...beforeState, deviation, at: Date.now() };
            this._homeostasisTraces.push(trace);
            if (this._homeostasisTraces.length > this._maxTraces) {
                this._homeostasisTraces.shift();
            }
            this.emitEvent('homeostasis_trace', { deviation, at: Date.now() });
        }

        const satisfactionHomeostasis = tuning('motivationSystem.satisfactionHomeostasisRate', 0.0008);
        const frustrationDecay = tuning('motivationSystem.frustrationDecayRate', 0.005);
        this.state.satisfaccionGeneral += (0.5 - this.state.satisfaccionGeneral) * satisfactionHomeostasis;
        this.state.frustracion *= (1 - frustrationDecay);
    }

    _checkCriticalConditions() {
        if (this._criticalCooldown > 0) return;
        const frustrationThreshold = tuning('motivationSystem.criticalFrustrationThreshold', 0.9);
        const lowSatisfactionThreshold = tuning('motivationSystem.criticalLowSatisfactionThreshold', 0.05);
        const urgencyThreshold = tuning('motivationSystem.criticalUrgencyThreshold', 0.9);
        const critical = this.state.frustracion > frustrationThreshold
                      || (this.state.satisfaccionGeneral < lowSatisfactionThreshold && this.state.urgencia > urgencyThreshold);
        if (critical) {
            this.emitEvent('critical', {
                type: 'motivation_critical',
                severity: 0.8,
                frustracion: this.state.frustracion,
                satisfaccion: this.state.satisfaccionGeneral,
            });
            this._criticalCooldown = 15;
        }
    }

    recordHistory() {
        this.motivationHistory.push({
            timestamp: Date.now(),
            simTime: this.lastUpdateTime,
            drives: { ...this.drives },
            state: { ...this.state },
            satisfactions: { ...this.satisfaction.domains },
            weights: this.priorityCalibrator.getWeights(),
            activeGoalsCount: this.currentGoals.filter(g => !g.completada).length,
        });
        const maxHistory = tuning('motivationSystem.maxMotivationHistory', 500);
        if (this.motivationHistory.length > maxHistory) this.motivationHistory.shift();
    }

    handleSituation(type, intensity) {
        const effects = {
            'recompensa': { satisfaccionGeneral: 0.15 * intensity, frustracion: -0.1 * intensity },
            'fracaso': { frustracion: 0.2 * intensity, satisfaccionGeneral: -0.1 * intensity },
            'logro': { satisfaccionGeneral: 0.2 * intensity, frustracion: -0.15 * intensity },
            'estres_alto': { frustracion: 0.1 * intensity },
            'inspiracion': { intensidadMotivacional: 0.15 * intensity, esperanza: 0.1 * intensity },
            'fatiga': { persistencia: -0.1 * intensity, nivelActivacion: -0.15 * intensity },
            'recuperacion': { persistencia: 0.1 * intensity, esperanza: 0.1 * intensity },
        };
        const eff = effects[type] || {};
        for (const k of Object.keys(eff)) {
            if (this.state[k] !== undefined) {
                let delta = eff[k];
                if (delta > 0) delta = _applyPositiveSaturation(this.state, k, delta);
                this.state[k] = Math.max(0, Math.min(1, this.state[k] + delta));
            }
        }
    }

    // ============================================================
    // recomputeDominantDrive()
    // ============================================================
    recomputeDominantDrive() {
        const previousDrive = this.state.impulsoActual;
        const previousActivation = this.state.nivelActivacion;

        let max = 0;
        let dom = 'curiosidad';
        for (const [k, v] of Object.entries(this.drives)) {
            if (typeof v === 'number' && v > max) {
                max = v;
                dom = k;
            }
        }

        this.state.impulsoActual = dom;
        this.state.nivelActivacion = max;

        systemCore.dispatchEvent('motivation_drive_recomputed', {
            previousDrive,
            previousActivation: +previousActivation.toFixed(3),
            dominantDrive: dom,
            nivelActivacion: +max.toFixed(3),
            changed: previousDrive !== dom,
            source: 'coherence_arbiter',
            at: Date.now(),
        });

        if (process.env.VERBOSE_LOGS === 'true') {
            systemCore.logSystem(
                `🎯 MotivationSystem.recomputeDominantDrive: ` +
                `${previousDrive} → ${dom} (activación ${max.toFixed(3)})`,
                'system'
            );
        }

        return dom;
    }

    getState() {
        return {
            drives: { ...this.drives },
            state: { ...this.state },
            goals: this.currentGoals.map(g => ({ ...g })),
            satisfactions: this.satisfaction.getProfile(),
            satisfactionGeneral: this.satisfaction.getGeneral(),
            _achievements: this.achievements.getProfile(),
            _recentAchievements: this.achievements.getRecent(3),
            _homeostasisTraces: this._homeostasisTraces.slice(-3),
            _recentAbandonments: this.frustrationTracker.getRecent(3),
            _priorityWeights: this.priorityCalibrator.getWeights(),
            _calibrationSamples: this.priorityCalibrator.history.length,
            _emergentGoalsCreated: this._emergentGoalsCreated,
            _emergentGoalsByOrigin: { ...this._emergentGoalsByOrigin },
            _emergentGoalsBySource: { ...this._emergentGoalsBySource },
            _recentDuplicatesRejected: this._recentDuplicatesRejected,
            _plansCompleted: this._plansCompleted,
            _goalsForPlanning: this.getGoalsForPlanning(),

            _emergentGoalsThisHour: this._emergentGoalsThisHour,
            _emergentGoalsRejected: this._emergentGoalsRejected,
            _emergentGoalsRejectedReasons: { ...this._emergentGoalsRejectedReasons },
            _hourStart: this._hourStart,
            _maxPerHour: tuning('motivationSystem.maxEmergentGoalsPerHour', 3),

            _saturationsApplied: this._saturationsApplied,
            _forcedPullsApplied: this._forcedPullsApplied,
            _crossInhibitionsApplied: this.driveCoupler.getStats().crossInhibitionsApplied,
            _homeostasisPullsApplied: this._homeostasisPullsApplied,
            _satisfactionSaturations: this.satisfaction._saturationsApplied,

            // [FASE 4] Diagnóstico de descargas
            _dischargeCount: this._dischargeCount,
            _lastDischargeAt: this._lastDischargeAt,

            _activeConfig: {
                calibrationIntervalMs: tuning('motivationSystem.calibrationIntervalMs', 300000),
                emergentGoalIntervalMs: tuning('motivationSystem.emergentGoalIntervalMs', 45000),
                reflectionIntervalMs: tuning('motivationSystem.reflectionIntervalMs', 300000),
                maxEmergentGoals: tuning('motivationSystem.maxEmergentGoals', 8),
                maxEmergentGoalsPerHour: tuning('motivationSystem.maxEmergentGoalsPerHour', 3),
                minStabilityForEmergent: tuning('motivationSystem.minStabilityForEmergent', 0.4),
                minBudgetForEmergent: tuning('motivationSystem.minBudgetForEmergent', 15),
                stallThresholdMs: tuning('motivationSystem.stallThresholdMs', 600000),
                satisfactionEmotionThreshold: tuning('motivationSystem.satisfactionEmotionThreshold', 40),
                recentDuplicateWindowMs: RECENT_DUPLICATE_WINDOW_MS,
                maxActivePerSource: MAX_ACTIVE_PER_SOURCE,
                sourcePenaltyPerActive: SOURCE_PENALTY_PER_ACTIVE,
                rejectionRateWindowMs: REJECTION_RATE_WINDOW_MS,
                rejectionRateThreshold: REJECTION_RATE_THRESHOLD,
                rejectionSuppressMs: REJECTION_SUPPRESS_MS,
                rejectionLogSuppressed: this._rejectionLogSuppressed,
                rejectionLogSuppressUntil: this._rejectionLogSuppressUntil,
                rejectionRateInWindow: this._recentRejectionTimestamps.length,
                rejectionSuppressionActivations: this._rejectionSuppressionActivations,
                rejectionLogsSkipped: this._rejectionLogsSkipped,
                // [FASE 1]
                afiliacionSilenceSaturationSec: AFILIACION_SILENCE_SATURATION_SEC,
                afiliacionSilenceGrowthRate: AFILIACION_SILENCE_GROWTH_RATE,
                // [FASE 4]
                dischargeSelfTalkAmount: DISCHARGE_SELF_TALK_AMOUNT,
                dischargeOutreachAmount: DISCHARGE_OUTREACH_AMOUNT,
                dischargeFloor: DISCHARGE_FLOOR,
            },
        };
    }

    getDominantDrive() {
        let max = 0, dom = 'curiosidad';
        for (const k of Object.keys(this.drives)) {
            if (this.drives[k] > max) { max = this.drives[k]; dom = k; }
        }
        return { drive: dom, intensity: max };
    }

    getMotivationNarrative() {
        const dom = this.getDominantDrive();
        const sat = this.satisfaction.getMostSatisfied();
        const least = this.satisfaction.getLeastSatisfied();
        const parts = [];

        parts.push(`Mi impulso dominante es ${dom.drive} (intensidad ${dom.intensity.toFixed(2)}).`);

        const activeGoals = this.currentGoals.filter(g => !g.completada && !g.permanente);
        if (activeGoals.length === 0) {
            parts.push('Ahora mismo no persigo ninguna meta concreta más allá de sobrevivir.');
        } else {
            parts.push(`Persigo ${activeGoals.length} metas, la principal: ${activeGoals[0].descripcion.toLowerCase()}.`);
        }

        parts.push(`Estoy más satisfecho en ${sat.domain}.`);
        parts.push(`Me falta satisfacción en ${least.domain}.`);

        const achievements = this.achievements.getProfile();
        if (achievements && achievements.total > 0) {
            parts.push(`He logrado ${achievements.total} metas.`);
        }

        const calibStats = this.priorityCalibrator.getStats();
        if (calibStats.calibrations > 0 && calibStats.recent) {
            const topFactor = Object.entries(calibStats.recent.results)
                .sort((a, b) => b[1].correlation - a[1].correlation)[0];
            if (topFactor && topFactor[1].correlation > 0.3) {
                parts.push(`He aprendido que "${topFactor[0]}" predice bien mi progreso.`);
            }
        }

        return parts.join(' ');
    }

    getAchievements(limit = 20) { return this.achievements.getRecent(limit); }
    getSatisfactionProfile() { return this.satisfaction.getProfile(); }
    getPriorityWeights() { return this.priorityCalibrator.getWeights(); }
    getCalibrationHistory(limit = 5) { return this.priorityCalibrator.getRecentCalibrations(limit); }
    getCurrentGoals() { return this.currentGoals.map(g => ({ ...g })); }

    forceCalibration() {
        return this.priorityCalibrator.calibrate();
    }

    clamp(v, mn, mx) { return Math.max(mn, Math.min(mx, v)); }

    exportData() {
        return {
            drives: { ...this.drives },
            state: { ...this.state },
            goals: this.currentGoals.map(g => ({ ...g })),
            dominantDrive: this.getDominantDrive(),
            satisfactions: this.satisfaction.getProfile(),
            achievements: this.achievements.getProfile(),
            recentAchievements: this.achievements.getRecent(10),
            homeostasisTraces: this._homeostasisTraces.slice(-10),
            recentAbandonments: this.frustrationTracker.getRecent(10),
            priorityCalibration: {
                weights: this.priorityCalibrator.getWeights(),
                samples: this.priorityCalibrator.history.length,
                calibrations: this.priorityCalibrator.getRecentCalibrations(5),
            },
            _full: {
                drives: { ...this.drives },
                state: { ...this.state },
                goals: this.currentGoals.map(g => ({ ...g })),
                priorityCalibrator: this.priorityCalibrator.export(),
                satisfaction: this.satisfaction.export(),
                achievements: this.achievements.export(),
                frustrationHistory: this.frustrationTracker.export(),
                homeostasisTraces: this._homeostasisTraces.slice(-20),
                lastCalibrationAt: this._lastCalibrationAt,
                lastProgressSnapshot: Array.from(this._lastProgressSnapshot.entries()),
                emergentGoalsCreated: this._emergentGoalsCreated,
                emergentGoalsByOrigin: { ...this._emergentGoalsByOrigin },
                emergentGoalsBySource: { ...this._emergentGoalsBySource },
                lastEmergentGoalAt: this._lastEmergentGoalAt,
                lastReflectionAt: this._lastReflectionAt,
                plansCompleted: this._plansCompleted,
                emergentGoalsThisHour: this._emergentGoalsThisHour,
                hourStart: this._hourStart,
                emergentGoalsRejected: this._emergentGoalsRejected,
                emergentGoalsRejectedReasons: { ...this._emergentGoalsRejectedReasons },
                recentDuplicatesRejected: this._recentDuplicatesRejected,
                saturationsApplied: this._saturationsApplied,
                forcedPullsApplied: this._forcedPullsApplied,
                crossInhibitionsApplied: this.driveCoupler.getStats().crossInhibitionsApplied,
                homeostasisPullsApplied: this._homeostasisPullsApplied,
                rejectionLogSuppressed: this._rejectionLogSuppressed,
                rejectionLogSuppressUntil: this._rejectionLogSuppressUntil,
                recentRejectionTimestamps: this._recentRejectionTimestamps.slice(-50),
                rejectionSuppressionActivations: this._rejectionSuppressionActivations,
                rejectionLogsSkipped: this._rejectionLogsSkipped,
                // [FASE 4]
                dischargeCount: this._dischargeCount,
                lastDischargeAt: this._lastDischargeAt,
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;

        try {
            const full = data._full || data;

            if (full.drives && typeof full.drives === 'object') {
                for (const [k, v] of Object.entries(full.drives)) {
                    if (typeof v === 'number' && this.drives[k] !== undefined) {
                        this.drives[k] = Math.max(0, Math.min(1, v));
                    }
                }
            }

            if (full.state && typeof full.state === 'object') {
                for (const [k, v] of Object.entries(full.state)) {
                    if ((typeof v === 'number' || typeof v === 'string') &&
                        this.state[k] !== undefined) {
                        this.state[k] = v;
                    }
                }
            }

            if (Array.isArray(full.goals)) {
                this.currentGoals = full.goals.map(g => {
                    const normalized = _normalizeGoal(g);
                    return {
                        ...normalized,
                        tipo: normalized.tipo,
                        descripcion: normalized.descripcion,
                        prioridad: normalized.prioridad,
                        progreso: normalized.progreso,
                        impulso: normalized.impulso,
                        permanente: normalized.permanente,
                        emergente: normalized.emergente,
                        completada: normalized.completada,
                        abandonada: normalized.abandonada,
                        origin: normalized.origin,
                        originId: normalized.originId,
                        successConditions: normalized.successConditions,
                        creada: normalized.creada,
                        ...(g.vecesElegida !== undefined ? { vecesElegida: g.vecesElegida } : {}),
                        ...(g.vecesCompletada !== undefined ? { vecesCompletada: g.vecesCompletada } : {}),
                        ...(g.prioridadBase !== undefined ? { prioridadBase: g.prioridadBase } : {}),
                        ...(g.lastProgressAt !== undefined ? { lastProgressAt: g.lastProgressAt } : {}),
                        ...(g.failures !== undefined ? { failures: g.failures } : {}),
                        ...(g.lastFailureAt !== undefined ? { lastFailureAt: g.lastFailureAt } : {}),
                    };
                });

                if (!this.currentGoals.find(g => g.id === 'goal_survival')) {
                    this.currentGoals.unshift({
                        id: 'goal_survival',
                        tipo: 'supervivencia',
                        descripcion: 'Mantener homeostasis',
                        prioridad: 10,
                        progreso: 0,
                        impulso: 'seguridad',
                        completada: false,
                        abandonada: false,
                        permanente: true,
                        emergente: false,
                        origin: 'predefined',
                        originId: null,
                        creada: systemCore.systemTime,
                        prioridadBase: 10,
                        successConditions: _getSuccessConditionsFor('supervivencia'),
                    });
                }
                this.currentGoals.sort((a, b) => {
                    if (a.permanente && !b.permanente) return -1;
                    if (b.permanente && !a.permanente) return 1;
                    return (b.prioridad || 0) - (a.prioridad || 0);
                });
            }

            if (full.priorityCalibrator) this.priorityCalibrator.import(full.priorityCalibrator);
            if (full.satisfaction) this.satisfaction.import(full.satisfaction);
            if (full.achievements) this.achievements.import(full.achievements);
            if (full.frustrationHistory) this.frustrationTracker.import(full.frustrationHistory);

            if (Array.isArray(full.homeostasisTraces)) {
                this._homeostasisTraces = full.homeostasisTraces.slice(-this._maxTraces);
            }
            if (typeof full.lastCalibrationAt === 'number') this._lastCalibrationAt = full.lastCalibrationAt;
            if (Array.isArray(full.lastProgressSnapshot)) {
                this._lastProgressSnapshot = new Map(full.lastProgressSnapshot);
            }
            if (typeof full.emergentGoalsCreated === 'number') this._emergentGoalsCreated = full.emergentGoalsCreated;
            if (full.emergentGoalsByOrigin && typeof full.emergentGoalsByOrigin === 'object') {
                this._emergentGoalsByOrigin = { ...full.emergentGoalsByOrigin };
            }
            if (full.emergentGoalsBySource && typeof full.emergentGoalsBySource === 'object') {
                this._emergentGoalsBySource = { ...full.emergentGoalsBySource };
            }
            if (typeof full.recentDuplicatesRejected === 'number') {
                this._recentDuplicatesRejected = full.recentDuplicatesRejected;
            }
            if (typeof full.lastEmergentGoalAt === 'number') this._lastEmergentGoalAt = full.lastEmergentGoalAt;
            if (typeof full.lastReflectionAt === 'number') this._lastReflectionAt = full.lastReflectionAt;
            if (typeof full.plansCompleted === 'number') this._plansCompleted = full.plansCompleted;
            if (typeof full.emergentGoalsThisHour === 'number') this._emergentGoalsThisHour = full.emergentGoalsThisHour;
            if (typeof full.hourStart === 'number') this._hourStart = full.hourStart;
            if (typeof full.emergentGoalsRejected === 'number') this._emergentGoalsRejected = full.emergentGoalsRejected;
            if (full.emergentGoalsRejectedReasons && typeof full.emergentGoalsRejectedReasons === 'object') {
                this._emergentGoalsRejectedReasons = { ...full.emergentGoalsRejectedReasons };
            }
            if (typeof full.saturationsApplied === 'number') this._saturationsApplied = full.saturationsApplied;
            if (typeof full.forcedPullsApplied === 'number') this._forcedPullsApplied = full.forcedPullsApplied;
            if (typeof full.crossInhibitionsApplied === 'number') {
                this.driveCoupler._crossInhibitionsApplied = full.crossInhibitionsApplied;
            }
            if (typeof full.homeostasisPullsApplied === 'number') {
                this._homeostasisPullsApplied = full.homeostasisPullsApplied;
            }

            if (typeof full.rejectionLogSuppressed === 'boolean') {
                this._rejectionLogSuppressed = full.rejectionLogSuppressed;
            }
            if (typeof full.rejectionLogSuppressUntil === 'number') {
                this._rejectionLogSuppressUntil = full.rejectionLogSuppressUntil;
            }
            if (Array.isArray(full.recentRejectionTimestamps)) {
                this._recentRejectionTimestamps = full.recentRejectionTimestamps.slice(-50);
            }
            if (typeof full.rejectionSuppressionActivations === 'number') {
                this._rejectionSuppressionActivations = full.rejectionSuppressionActivations;
            }
            if (typeof full.rejectionLogsSkipped === 'number') {
                this._rejectionLogsSkipped = full.rejectionLogsSkipped;
            }

            // [FASE 4]
            if (typeof full.dischargeCount === 'number') {
                this._dischargeCount = full.dischargeCount;
            }
            if (typeof full.lastDischargeAt === 'number') {
                this._lastDischargeAt = full.lastDischargeAt;
            }

            const emergentCount = this.currentGoals.filter(g => g.emergente && !g.completada).length;
            const permanentCount = this.currentGoals.filter(g => g.permanente).length;
            systemCore.logSystem(
                `🎯 MotivationSystem restaurado: ${this.currentGoals.length} metas ` +
                `(${emergentCount} emergentes, ${permanentCount} permanentes), ` +
                `${this.priorityCalibrator.history.length} muestras de calibración, ` +
                `${this._emergentGoalsThisHour} emergentes esta hora, ` +
                `supresión ${this._rejectionLogSuppressed ? 'ACTIVA' : 'inactiva'}, ` +
                `${this._dischargeCount} descargas acumuladas`
            );
            return true;
        } catch (err) {
            systemCore.logSystem(`Error importando MotivationSystem: ${err.message}`, 'warning');
            return false;
        }
    }

    reset() {
        this.initializeDrives();
        this.initializeState();
        this.setupGoalSystem();
        this.driveCoupler = new DriveCoupler();
        this.frustrationTracker = new FrustrationTracker();
        this.satisfaction = new SatisfactionVector();
        this.achievements = new AchievementArchive();
        this.priorityCalibrator = new PriorityCalibrator();
        this._homeostasisTraces = [];
        this._lastProgressSnapshot = new Map();
        this._lastCalibrationAt = 0;
        this._lastEmergentGoalAt = 0;
        this._lastReflectionAt = 0;
        this._emergentGoalsCreated = 0;
        this._emergentGoalsByOrigin = {};
        this._emergentGoalsBySource = {};
        this._recentDuplicatesRejected = 0;
        this._plansCompleted = 0;
        this._emergentGoalsThisHour = 0;
        this._hourStart = Date.now();
        this._emergentGoalsRejected = 0;
        this._emergentGoalsRejectedReasons = {};
        this._saturationsApplied = 0;
        this._forcedPullsApplied = 0;
        this._crossInhibitionsApplied = 0;
        this._homeostasisPullsApplied = 0;
        // [V7.3]
        this._rejectionLogSuppressed = false;
        this._rejectionLogSuppressUntil = 0;
        this._recentRejectionTimestamps = [];
        this._rejectionSuppressionActivations = 0;
        this._rejectionLogsSkipped = 0;
        // [FASE 4]
        this._dischargeCount = 0;
        this._lastDischargeAt = 0;
    }
}

systemCore.registerModule('motivation', new MotivationSystem());
