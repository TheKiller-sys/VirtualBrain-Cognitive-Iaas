// src/modules/BiochemicalSystem.js
// V7.5 — BiochemicalSystem con drift de calma ACELERADO (Paso 1).
//
// CAMBIOS V7.5 (Paso 1 del fix 3.6 — drift rate):
//   - [FIX 3.6] `CALM_DRIFT_RATE` 0.003 → 0.01.
//     Con 0.003, la convergencia hacia las bandas de calma tardaba
//     horas: cortisol, dopamina, serotonina se movían a 0.3% del
//     diff por tick. Alegría quedaba en 57 durante días.
//     Con 0.01 (×3.3), la convergencia ocurre en ~30-40min.
//     El cap ±1.0 por tick se mantiene intacto: con diff=20 y
//     driftRate=0.01, el paso es 0.2 — muy por debajo del cap.
//     El cap solo actúa en estados muy alejados (diff>100), donde
//     ya estábamos clampeando antes.
//     Paso 2 (0.01 → 0.02) si tras Checkpoint 2 se detecta
//     convergencia aún lenta.
//
// CAMBIOS V7.4 (conservados): minutesInCalmBaseline calculado en
//   vivo, accumulatedMinutesInCalmBaseline separado, hardMax=100,
//   watchdog 30s, field ceiling exits, pullback agresivo, non-calm
//   watchdog, cross-inhibition ×3.
// CAMBIOS V7.3 (conservados): hardMax=100, watchdog 30s, field
//   ceiling exits, pullback agresivo, non-calm watchdog,
//   cross-inhibition ×3.
// CAMBIOS V7.2 (conservados): soft clamp rate, hard percent clamps.
// CAMBIOS V7.1 (conservados): calma por banda, drift suave.
// CAMBIOS V7.0 (conservados): enterCalmBaseline/exitCalmBaseline.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// SATURACIÓN ORGÁNICA — hardMax a 100
// ============================================================
const SATURATION = {
    oxigeno:        { softMin: 20,  softMax: 100, hardMin: 0,   hardMax: 100, rigidity: 0.5 },
    dioxidoCarbono: { softMin: 0,   softMax: 60,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },
    energia:        { softMin: 5,   softMax: 100, hardMin: 0,   hardMax: 100, rigidity: 0.5 },
    toxicidad:      { softMin: 0,   softMax: 60,  hardMin: 0,   hardMax: 100, rigidity: 0.7 },

    cortisol:       { softMin: 5,   softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },
    dopamina:       { softMin: 10,  softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },
    serotonina:     { softMin: 10,  softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },
    noradrenalina:  { softMin: 10,  softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },
    adrenalina:     { softMin: 0,   softMax: 60,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },
    gaba:           { softMin: 20,  softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.5 },
    glutamato:      { softMin: 20,  softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.5 },
    oxitocina:      { softMin: 0,   softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },
    endorfinas:     { softMin: 0,   softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },
    acetilcolina:   { softMin: 20,  softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.5 },
    melatonina:     { softMin: 0,   softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },
    histamina:      { softMin: 0,   softMax: 70,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },

    temperatura:    { softMin: 35.5, softMax: 38.5, hardMin: 34, hardMax: 42, rigidity: 0.4 },
    ph:             { softMin: 7.30, softMax: 7.50, hardMin: 7.0, hardMax: 7.8, rigidity: 0.4 },
    glucosa:        { softMin: 60,  softMax: 140, hardMin: 40,  hardMax: 180, rigidity: 0.5 },
    lactato:        { softMin: 0,   softMax: 60,  hardMin: 0,   hardMax: 100, rigidity: 0.6 },

    fatigaAcumulada: { softMin: 0,  softMax: 150, hardMin: 0,   hardMax: 200, rigidity: 0.5 },

    _default:       { softMin: 0,   softMax: 80,  hardMin: 0,   hardMax: 100, rigidity: 0.5 },
};

const CRITICAL_FIELDS = Object.freeze(['dopamina', 'serotonina', 'cortisol']);

const HARD_PERCENT_FIELDS = Object.freeze([
    'oxigeno',
    'energia',
    'saturacionOxigeno',
    'estadoHidratacion',
    'recuperacion',
]);

function saturate(value, range) {
    const r = range || SATURATION._default;
    if (value >= r.softMin && value <= r.softMax) return value;
    if (value < r.softMin) {
        const excess = r.softMin - value;
        return r.softMin - (r.softMin - r.hardMin) * (1 - Math.exp(-excess * r.rigidity));
    }
    const excess = value - r.softMax;
    return r.softMax + (r.hardMax - r.softMax) * (1 - Math.exp(-excess * r.rigidity));
}

function hardClamp(value, range) {
    const r = range || SATURATION._default;
    if (value < r.hardMin) return r.hardMin;
    if (value > r.hardMax) return r.hardMax;
    return value;
}

// ============================================================
// [FIX 2025-11] Decay activo cuando un campo crítico está por
// encima de softMax. Sin esto, dopamina/serotonina se quedan
// pegadas al hardMax (100) y bloquean la red neuronal.
// ============================================================
function decayAboveSoftMax(value, range, factor = 0.995) {
    const r = range || SATURATION._default;
    if (value <= r.softMax) return value;
    return r.softMax + (value - r.softMax) * factor;
}

// ============================================================
// BANDAS DE CALMA
// ============================================================
const CALM_HOMEOSTASIS_BANDS = Object.freeze({
    cortisol:      { min: 8,  max: 22,  center: 15 },
    noradrenalina: { min: 28, max: 48,  center: 38 },
    adrenalina:    { min: 0,  max: 8,   center: 3 },
    glutamato:     { min: 35, max: 55,  center: 45 },
    lactato:       { min: 3,  max: 15,  center: 8 },

    serotonina:    { min: 50, max: 75,  center: 62 },
    oxitocina:     { min: 35, max: 60,  center: 47 },
    endorfinas:    { min: 30, max: 55,  center: 42 },
    gaba:          { min: 50, max: 75,  center: 62 },
    dopamina:      { min: 40, max: 65,  center: 52 },
    acetilcolina:  { min: 42, max: 68,  center: 55 },
    melatonina:    { min: 15, max: 40,  center: 25 },

    histamina:     { min: 12, max: 28,  center: 18 },
});

// ============================================================
// [FIX 3.6] Drift rate de calma Paso 1 (antes 0.003)
// ============================================================
const CALM_DRIFT_RATE = 0.01;
const CALM_RETURN_RATE = 0.004;

// ============================================================
// Cap por tick (sin cambios respecto a V7.4)
// ============================================================
const CALM_DRIFT_CAP = 1.0;

// ============================================================
// WATCHDOG DE SATURACIÓN
// ============================================================
const CALM_SATURATION_WATCH_THRESHOLD = 3;
const CALM_SATURATION_CHECK_INTERVAL_MS = 30000;
const CALM_SATURATION_EXIT_COOLDOWN_MS = 600000;
const CALM_SATURATION_MARGIN = 5;

const FIELD_CEILING_OFFSET = 3;

const PULLBACK_TOWARD_BASELINE_RATIO = 0.30;

const NON_CALM_SATURATION_CHECK_INTERVAL_MS = 30000;
const NON_CALM_SATURATION_CONSECUTIVE_LIMIT = 3;
const NON_CALM_SATURATION_MARGIN = 5;

// ============================================================
// WATCHDOG DE SOFT CLAMP RATE
// ============================================================
const SOFT_CLAMP_RATE_WINDOW_MS = 60000;
const SOFT_CLAMP_RATE_THRESHOLD = 500;

// ============================================================
// EMOTIONAL ASSOCIATOR
// ============================================================
class EmotionalAssociator {
    constructor() {
        this.associations = new Map();
        this.maxAssociations = 500;
    }

    _normalize(evento) {
        if (!evento) return null;
        return String(evento).toLowerCase().trim().slice(0, 60);
    }

    associate(evento, quimica) {
        const key = this._normalize(evento);
        if (!key) return;

        const existing = this.associations.get(key);
        const snapshot = this._snapshot(quimica);

        if (existing) {
            existing.fuerza = Math.min(1, existing.fuerza + 0.1);
            existing.quimicaPromedio = this._blend(existing.quimicaPromedio, snapshot);
            existing.ultimaVez = Date.now();
            existing.count++;
        } else {
            this.associations.set(key, {
                evento: key,
                quimicaPromedio: snapshot,
                valencia: this._computeValence(snapshot),
                fuerza: 0.3,
                count: 1,
                primeraVez: Date.now(),
                ultimaVez: Date.now(),
            });
        }

        if (this.associations.size > this.maxAssociations) {
            const sorted = Array.from(this.associations.entries())
                .sort((a, b) => b[1].fuerza * Math.log2(b[1].count + 1)
                              - a[1].fuerza * Math.log2(a[1].count + 1))
                .slice(0, Math.floor(this.maxAssociations * 0.8));
            this.associations = new Map(sorted);
        }
    }

    recall(evento) {
        const key = this._normalize(evento);
        if (!key) return null;
        const assoc = this.associations.get(key);
        if (!assoc || assoc.fuerza < 0.2) return null;

        return {
            quimicaEsperada: assoc.quimicaPromedio,
            valencia: assoc.valencia,
            fuerza: assoc.fuerza,
            count: assoc.count,
        };
    }

    bias(currentState, evento) {
        const recalled = this.recall(evento);
        if (!recalled) return null;

        const bias = {};
        for (const [k, v] of Object.entries(recalled.quimicaEsperada)) {
            if (currentState[k] === undefined) continue;
            bias[k] = (v - currentState[k]) * recalled.fuerza * 0.15;
        }
        return bias;
    }

    _snapshot(state) {
        const out = {};
        const keys = ['oxigeno', 'energia', 'cortisol', 'dopamina', 'serotonina',
                      'noradrenalina', 'oxitocina', 'endorfinas', 'gaba'];
        for (const k of keys) {
            if (typeof state[k] === 'number') out[k] = state[k];
        }
        return out;
    }

    _blend(a, b) {
        const out = { ...a };
        for (const [k, v] of Object.entries(b)) {
            if (out[k] === undefined) {
                out[k] = v;
            } else {
                out[k] = out[k] * 0.9 + v * 0.1;
            }
        }
        return out;
    }

    _computeValence(quimica) {
        let val = 0;
        if (quimica.dopamina) val += (quimica.dopamina - 50) / 100;
        if (quimica.serotonina) val += (quimica.serotonina - 50) / 100;
        if (quimica.endorfinas) val += (quimica.endorfinas - 30) / 100;
        if (quimica.cortisol) val -= (quimica.cortisol - 20) / 100;
        return Math.max(-1, Math.min(1, val));
    }

    getRecent(limit = 10) {
        return Array.from(this.associations.values())
            .sort((a, b) => b.ultimaVez - a.ultimaVez)
            .slice(0, limit);
    }

    getStats() {
        return { total: this.associations.size };
    }
}

// ============================================================
// METABOLIC INTERPRETER
// ============================================================
class MetabolicInterpreter {
    constructor(system) {
        this.system = system;
        this.intentHistory = [];
        this.maxHistory = 100;
        this.willpower = 1.0;
        this._lastIntentAt = 0;
        this._intentCooldownMs = 5000;
    }

    interpret(dt) {
        if (Date.now() - this._lastIntentAt < this._intentCooldownMs) return;
        this._lastIntentAt = Date.now();

        const obs = this._observe();
        const intents = this._formIntents(obs);

        for (const intent of intents) {
            this._apply(intent, dt);
            this.intentHistory.push({
                ...intent,
                at: Date.now(),
            });
        }

        if (this.intentHistory.length > this.maxHistory) {
            this.intentHistory = this.intentHistory.slice(-50);
        }
    }

    _observe() {
        const s = this.system.state;
        return {
            cortisolAlto: s.cortisol > 60,
            energiaBaja: s.energia < 30,
            toxicidadAlta: s.toxicidad > 50,
            ansiedadAlta: s.noradrenalina > 70 && s.gaba < 40,
            fatigaExtrema: s.fatigaAcumulada > 100,
            oxigenoBajo: s.oxigeno < 40,
            serotoninaBaja: s.serotonina < 30,
            dopaminaBaja: s.dopamina < 30,
        };
    }

    _formIntents(obs) {
        const intents = [];
        const will = this.willpower * (this.system.genotypeConfig?.willpower ?? 1.0);

        if (obs.cortisolAlto && this.system.state.cortisol > 50) {
            intents.push({
                target: 'cortisol',
                magnitude: 0.08 * will,
                direction: -1,
                reason: 'autoregulación_de_cortisol',
            });
        }

        if (obs.ansiedadAlta) {
            intents.push({
                target: 'gaba',
                magnitude: 0.05 * will,
                direction: +1,
                reason: 'autoregulación_de_ansiedad',
            });
            intents.push({
                target: 'noradrenalina',
                magnitude: 0.04 * will,
                direction: -1,
                reason: 'autoregulación_de_ansiedad',
            });
        }

        if (obs.energiaBaja && this.system.state.energia > 5) {
            intents.push({
                target: 'energia',
                magnitude: 0.03 * will,
                direction: +1,
                reason: 'autoregulación_de_energia',
            });
        }

        if (obs.serotoninaBaja) {
            intents.push({
                target: 'serotonina',
                magnitude: 0.04 * will,
                direction: +1,
                reason: 'autoregulación_anímica',
            });
        }

        if (obs.dopaminaBaja) {
            intents.push({
                target: 'dopamina',
                magnitude: 0.03 * will,
                direction: +1,
                reason: 'autoregulación_de_motivación',
            });
        }

        return intents;
    }

    _apply(intent, dt) {
        const s = this.system.state;
        if (s[intent.target] === undefined) return;

        const delta = intent.magnitude * intent.direction * dt * 20;
        s[intent.target] += delta;

        if (Math.abs(intent.magnitude) > 0.02
            && intent.target !== 'energia'
            && intent.direction < 0) {
            s.energia = Math.max(0, s.energia - Math.abs(delta) * 0.1);
        }
        s.energia = Math.min(100, s.energia);
    }

    getRecent(limit = 10) {
        return this.intentHistory.slice(-limit);
    }

    getStats() {
        const byReason = {};
        for (const i of this.intentHistory) {
            byReason[i.reason] = (byReason[i.reason] || 0) + 1;
        }
        return {
            total: this.intentHistory.length,
            byReason,
            willpower: this.willpower,
        };
    }
}

// ============================================================
// BIOCHEMICAL SYSTEM V7.5
// ============================================================
export class BiochemicalSystem {
    constructor() {
        this.state = {};
        this.config = {};
        this.metabolicRates = {};
        this._savedMetabolicRates = null;
        this.neurotransmitterBaselines = {};
        this.eventListeners = [];
        this.homeostasisBuffer = {};
        this.lastUpdateTime = 0;
        this.energyHistory = [];
        this.stressHistory = [];
        this.genotypeConfig = {};

        this._lastHistoryAt = -Infinity;
        this._historyIntervalSec = 5;
        this._criticalCooldown = 0;

        this.associator = new EmotionalAssociator();
        this.interpreter = null;

        this._clampCounts = {
            soft: 0,
            hard: 0,
            homeostasisPulls: 0,
            crossInhibitions: 0,
            autorreceptorHits: 0,
            cortisolNegativoClamps: 0,
            softInCalm: 0,
            softOutOfCalm: 0,
            hardPercentClamps: 0,
        };

        this._qualitativeHistory = [];
        this._maxQualitativeHistory = 20;

        this._lastSnapshot = null;

        this.calmBaseline = false;
        this._calmBaselineEnteredAt = null;
        this._calmBaselineCycles = 0;
        this._calmBaselineEntrances = 0;
        this._calmBaselineExits = 0;
        this._calmDriftApplied = 0;
        this._calmReturnDriftApplied = 0;
        this._minutesInCalmBaseline = 0;
        this._calmBaselineTotalMs = 0;
        this._calmBaselineHistory = [];
        this._calmBaselineMaxHistory = 30;
        this._lastCalmDriftAt = 0;
        this._calmBandUsesCount = 0;
        this._calmSaturationExits = 0;
        this._calmCooldownUntil = 0;
        this._lastCalmSaturationCheckAt = 0;

        this._lastSoftClampCountAt = 0;
        this._softClampCountAtLastCheck = 0;
        this._softClampsLastWindow = 0;
        this._softClampRateExits = 0;
        this._criticalFieldsSaturated = 0;

        this._calmSaturationPullbacks = 0;
        this._nonCalmPullbacks = 0;
        this._fieldCeilingExits = 0;

        this._lastNonCalmCheckAt = 0;
        this._nonCalmConsecutiveHigh = 0;
        this._nonCalmLastPullbackAt = 0;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || { genotipo: 'humano' };
        this.setupGenotype(this.config.genotipo || 'humano');
        this.initializeState();
        this.setupHomeostasisBuffer();
        this.interpreter = new MetabolicInterpreter(this);

        this._subscribeToCalmEvents();

        systemCore.logSystem(
            `🧪 BiochemicalSystem V7.5 inicializado ` +
            `(drift rate=${CALM_DRIFT_RATE} cap=\u00b1${CALM_DRIFT_CAP} hardMax=100)`
        );
    }

    _subscribeToCalmEvents() {
        try {
            systemCore.onEvent((event) => {
                if (!event || !event.type) return;
                if (event.type === 'coherence_calm_entered' ||
                    event.type === 'system_consolidated_calm_entered') {
                    this.enterCalmBaseline();
                }
                if (event.type === 'coherence_calm_exited' ||
                    event.type === 'system_consolidated_calm_exited') {
                    this.exitCalmBaseline(event.data?.reason || 'unknown');
                }
            });
        } catch (_) {}
    }

    setupGenotype(genotipo) {
        const g = {
            resiliente: { metabolicRate: 1.0, detoxEfficiency: 1.3, stressResistance: 1.2, oxygenEfficiency: 1.1, neurotransmitterStability: 1.2, recoveryRate: 1.3, willpower: 1.3 },
            vulnerable: { metabolicRate: 0.8, detoxEfficiency: 0.7, stressResistance: 0.6, oxygenEfficiency: 0.9, neurotransmitterStability: 0.7, recoveryRate: 0.6, willpower: 0.5 },
            audaz:      { metabolicRate: 1.2, detoxEfficiency: 1.1, stressResistance: 0.9, oxygenEfficiency: 1.0, neurotransmitterStability: 0.9, recoveryRate: 0.9, adrenalineProduction: 1.4, willpower: 0.9 },
            intelectual:{ metabolicRate: 0.9, detoxEfficiency: 1.0, stressResistance: 1.1, oxygenEfficiency: 1.2, neurotransmitterStability: 1.1, recoveryRate: 1.0, cognitiveEfficiency: 1.3, willpower: 1.5 },
            social:     { metabolicRate: 1.0, detoxEfficiency: 1.0, stressResistance: 1.0, oxygenEfficiency: 1.0, neurotransmitterStability: 1.1, recoveryRate: 1.1, socialNeurotransmitters: 1.4, willpower: 1.1 },
            humano:     { metabolicRate: 1.0, detoxEfficiency: 1.0, stressResistance: 1.0, oxygenEfficiency: 1.0, neurotransmitterStability: 1.0, recoveryRate: 1.0, willpower: 1.0 }
        };
        this.genotypeConfig = g[genotipo] || g.humano;
        this.setupMetabolicRates();
        this.setupNeurotransmitterBaselines();
    }

    setupMetabolicRates() {
        this.metabolicRates = {
            oxygenConsumption: 0.1 * this.genotypeConfig.metabolicRate,
            energyConsumption: 0.05 * this.genotypeConfig.metabolicRate,
            co2Production: 0.08 * this.genotypeConfig.metabolicRate,
            toxinElimination: 0.1 * this.genotypeConfig.detoxEfficiency,
            stressDecay: 0.2 * this.genotypeConfig.stressResistance,
            recoveryRate: 0.15 * this.genotypeConfig.recoveryRate,
            neurotransmitterDecay: 0.08 * (1 / this.genotypeConfig.neurotransmitterStability)
        };
        this._savedMetabolicRates = { ...this.metabolicRates };
    }

    setupNeurotransmitterBaselines() {
        this.neurotransmitterBaselines = {
            dopamina: 50,
            noradrenalina: 50,
            serotonina: 50,
            cortisol: 20,
            oxitocina: this.genotypeConfig.socialNeurotransmitters ? 40 : 30,
            gaba: 50,
            glutamato: 50,
            endorfinas: 30,
            acetilcolina: 50,
            adrenalina: this.genotypeConfig.adrenalineProduction ? 20 : 10,
            histamina: 20,
            melatonina: 20
        };
    }

    initializeState() {
        this.state = {
            oxigeno: 100, dioxidoCarbono: 0, monoxidoCarbono: 0, oxidoNitrico: 5,
            energia: 100, toxicidad: 0, temperatura: 37.0, ph: 7.4,
            glucosa: 80, lactato: 10, creatinina: 1, urea: 20,
            estadoHidratacion: 80, recuperacion: 75, fatigaAcumulada: 0,
            ...this.neurotransmitterBaselines,
            hormonaCrecimiento: 25,
            testosterona: this.config?.genero === 'masculino' ? 60 : 20,
            estradiol: this.config?.genero === 'femenino' ? 40 : 10,
            insulina: 15, glucagon: 10, leptina: 20, grelina: 20,
            presionArterial: { sistolica: 120, diastolica: 80 },
            frecuenciaCardiaca: 72, saturacionOxigeno: 98,
            ritmoRespiratorio: 16, variabilidadCardiaca: 50,
            homeostasisDelta: 0
        };
        this.homeostasisTargets = { ...this.state };
        this.energyHistory = [];
        this.stressHistory = [];
        this._lastHistoryAt = -Infinity;
        this._criticalCooldown = 0;
        this._qualitativeHistory = [];
        this._lastSnapshot = null;

        this.calmBaseline = false;
        this._calmBaselineEnteredAt = null;
        this._calmBaselineCycles = 0;
        this._calmBaselineEntrances = 0;
        this._calmBaselineExits = 0;
        this._calmDriftApplied = 0;
        this._calmReturnDriftApplied = 0;
        this._minutesInCalmBaseline = 0;
        this._calmBaselineTotalMs = 0;
        this._calmBaselineHistory = [];
        this._lastCalmDriftAt = 0;
        this._calmBandUsesCount = 0;
        this._calmSaturationExits = 0;
        this._calmCooldownUntil = 0;
        this._lastCalmSaturationCheckAt = 0;
        this._lastSoftClampCountAt = 0;
        this._softClampCountAtLastCheck = 0;
        this._softClampsLastWindow = 0;
        this._softClampRateExits = 0;
        this._criticalFieldsSaturated = 0;
        this._calmSaturationPullbacks = 0;
        this._nonCalmPullbacks = 0;
        this._fieldCeilingExits = 0;
        this._lastNonCalmCheckAt = 0;
        this._nonCalmConsecutiveHigh = 0;
        this._nonCalmLastPullbackAt = 0;
    }

    setupHomeostasisBuffer() {
        this.homeostasisBuffer = { oxigeno: [], energia: [], toxicidad: [], cortisol: [], temperatura: [] };
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'biochemical', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ bio listener:', err); }
        }
    }

    // ============================================================
    // API DE BASELINE DE CALMA
    // ============================================================
    enterCalmBaseline() {
        if (this.calmBaseline) return;

        const now = Date.now();
        if (now < this._calmCooldownUntil) {
            const remaining = Math.round((this._calmCooldownUntil - now) / 1000);
            systemCore.logSystem(
                `🕊️ BiochemicalSystem: calma rechazada (cooldown de saturación, ${remaining}s restantes)`,
                'system'
            );
            return;
        }

        this.calmBaseline = true;
        this._calmBaselineEnteredAt = now;
        this._calmBaselineEntrances++;

        this._lastSoftClampCountAt = now;
        this._softClampCountAtLastCheck = this._clampCounts.softInCalm;

        this._calmBaselineHistory.push({
            action: 'enter',
            at: this._calmBaselineEnteredAt,
        });
        if (this._calmBaselineHistory.length > this._calmBaselineMaxHistory) {
            this._calmBaselineHistory.shift();
        }

        systemCore.dispatchEvent('biochemical_calm_baseline_entered', {
            at: this._calmBaselineEnteredAt,
        });

        systemCore.logSystem(
            '🕊️ BiochemicalSystem: baseline bioquímico de calma ACTIVADO (bandas)',
            'system'
        );

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent('mi cuerpo empieza a reposar químicamente');
            ia.selfModel.addBelief('mi química puede habitar la calma', 0.6);
        }
    }

    exitCalmBaseline(reason = 'unknown') {
        if (!this.calmBaseline) return;

        const now = Date.now();
        const duration = this._calmBaselineEnteredAt
            ? now - this._calmBaselineEnteredAt
            : 0;

        this.calmBaseline = false;
        this._calmBaselineExits++;
        this._calmBaselineTotalMs += duration;
        this._minutesInCalmBaseline += duration / 60000;
        this._calmBaselineEnteredAt = null;

        this._calmBaselineHistory.push({
            action: 'exit',
            reason,
            at: now,
            durationMs: duration,
        });
        if (this._calmBaselineHistory.length > this._calmBaselineMaxHistory) {
            this._calmBaselineHistory.shift();
        }

        systemCore.dispatchEvent('biochemical_calm_baseline_exited', {
            reason,
            durationMs: duration,
            at: now,
        });

        systemCore.logSystem(
            `🌊 BiochemicalSystem: baseline de calma DESACTIVADO (${reason}, ` +
            `duró ${(duration / 1000).toFixed(1)}s)`,
            'system'
        );
    }

    isInCalmBaseline() {
        return this.calmBaseline;
    }

    getEffectiveHomeostasisTarget(field) {
        const normal = this.homeostasisTargets[field];
        if (typeof normal !== 'number') return normal;

        if (this.calmBaseline) {
            const band = CALM_HOMEOSTASIS_BANDS[field];
            if (band) {
                const current = this.state[field];
                if (typeof current === 'number') {
                    if (current >= band.min && current <= band.max) {
                        this._calmBandUsesCount++;
                        return current;
                    }
                }
                return band.center;
            }
        }

        return normal;
    }

    _getCalmBand(field) {
        return CALM_HOMEOSTASIS_BANDS[field] || null;
    }

    _getCalmTargetCenter(field) {
        const band = CALM_HOMEOSTASIS_BANDS[field];
        return band ? band.center : null;
    }

    // ============================================================
    // [FIX 3.6] DRIFT DE CALMA ACELERADO
    // ============================================================
    _applyCalmHomeostasisDrift(dt) {
        if (!this.calmBaseline) return;

        const now = Date.now();
        if (now - this._lastCalmDriftAt < 500) return;
        const realDt = (now - this._lastCalmDriftAt) / 1000;
        this._lastCalmDriftAt = now;

        const driftRate = CALM_DRIFT_RATE * realDt;

        for (const field of Object.keys(CALM_HOMEOSTASIS_BANDS)) {
            const current = this.state[field];
            if (typeof current !== 'number') continue;
            if (!Number.isFinite(current)) continue;

            const band = CALM_HOMEOSTASIS_BANDS[field];

            if (current >= band.min && current <= band.max) {
                this._calmBandUsesCount++;
                continue;
            }

            const diff = band.center - current;
            if (Math.abs(diff) < 0.5) continue;

            const drift = diff * driftRate;
            // Cap por tick (sin cambios: ±1.0)
            const capped = Math.max(-CALM_DRIFT_CAP, Math.min(CALM_DRIFT_CAP, drift));

            this.state[field] = current + capped;
            this._calmDriftApplied++;
        }

        this._applyOrganicSaturation();
        this._calmBaselineCycles++;
    }

    _applyCalmReturnDrift(dt) {
        if (this.calmBaseline) return;
        if (this._minutesInCalmBaseline === 0) return;

        const now = Date.now();
        if (now - this._lastCalmDriftAt < 500) return;
        const realDt = (now - this._lastCalmDriftAt) / 1000;
        this._lastCalmDriftAt = now;

        const returnRate = CALM_RETURN_RATE * realDt;

        for (const field of Object.keys(CALM_HOMEOSTASIS_BANDS)) {
            const current = this.state[field];
            if (typeof current !== 'number') continue;

            const target = this.neurotransmitterBaselines[field] ?? 50;
            const diff = target - current;

            if (Math.abs(diff) < 0.5) continue;

            const drift = diff * returnRate;
            const capped = Math.max(-1, Math.min(1, drift));

            this.state[field] = current + capped;
            this._calmReturnDriftApplied++;
        }
    }

    // ============================================================
    // WATCHDOG DE SATURACIÓN CON FIELD CEILING
    // ============================================================
    _calmSaturationWatchdog() {
        if (!this.calmBaseline) return;

        const now = Date.now();
        if (now - this._lastCalmSaturationCheckAt < CALM_SATURATION_CHECK_INTERVAL_MS) return;
        this._lastCalmSaturationCheckAt = now;

        // A) CAMPO INDIVIDUAL EN TECHO
        const fieldCeilingHits = [];
        for (const field of CRITICAL_FIELDS) {
            const current = this.state[field];
            if (typeof current !== 'number') continue;
            const range = SATURATION[field] || SATURATION._default;
            if (current > range.hardMax - FIELD_CEILING_OFFSET) {
                fieldCeilingHits.push({ field, value: current });
            }
        }

        if (fieldCeilingHits.length > 0) {
            this._fieldCeilingExits++;
            this._triggerCalmSaturationExit(
                'field_ceiling',
                fieldCeilingHits.map(h => `${h.field}=${h.value.toFixed(1)}`),
                fieldCeilingHits.length
            );
            return;
        }

        // B) CAMPOS CRÍTICOS TODOS SATURADOS
        let criticalSaturatedCount = 0;
        const criticalSaturatedFields = [];

        for (const field of CRITICAL_FIELDS) {
            const current = this.state[field];
            if (typeof current !== 'number') continue;
            const band = CALM_HOMEOSTASIS_BANDS[field];
            if (!band) continue;

            if (current > band.max + CALM_SATURATION_MARGIN) {
                criticalSaturatedCount++;
                criticalSaturatedFields.push(field);
            }
        }

        this._criticalFieldsSaturated = criticalSaturatedCount;

        if (criticalSaturatedCount >= CRITICAL_FIELDS.length) {
            this._triggerCalmSaturationExit(
                'critical_fields',
                criticalSaturatedFields,
                criticalSaturatedCount
            );
            return;
        }

        // C) WATCHDOG POR CONTEO TOTAL
        let saturatedCount = 0;
        const saturatedFields = [];

        for (const field of Object.keys(CALM_HOMEOSTASIS_BANDS)) {
            const current = this.state[field];
            if (typeof current !== 'number') continue;
            const band = CALM_HOMEOSTASIS_BANDS[field];

            if (current > band.max + CALM_SATURATION_MARGIN) {
                saturatedCount++;
                saturatedFields.push(field);
            }
        }

        if (saturatedCount >= CALM_SATURATION_WATCH_THRESHOLD) {
            this._triggerCalmSaturationExit(
                'field_count',
                saturatedFields,
                saturatedCount
            );
            return;
        }

        // D) WATCHDOG DE SOFT CLAMP RATE
        const elapsed = now - this._lastSoftClampCountAt;
        if (elapsed >= SOFT_CLAMP_RATE_WINDOW_MS) {
            const currentSoftInCalm = this._clampCounts.softInCalm;
            const delta = currentSoftInCalm - this._softClampCountAtLastCheck;
            this._softClampsLastWindow = delta;
            this._softClampCountAtLastCheck = currentSoftInCalm;
            this._lastSoftClampCountAt = now;

            if (delta > SOFT_CLAMP_RATE_THRESHOLD) {
                this._triggerCalmSaturationExit(
                    'soft_clamp_rate',
                    [`softClampRate=${delta}/${SOFT_CLAMP_RATE_WINDOW_MS / 1000}s`],
                    delta
                );
                return;
            }
        }
    }

    _triggerCalmSaturationExit(reason, fields, count) {
        const now = Date.now();
        this._calmSaturationExits++;
        this._calmCooldownUntil = now + CALM_SATURATION_EXIT_COOLDOWN_MS;

        systemCore.logSystem(
            `🚨 BiochemicalSystem: SATURACIÓN DE CALMA (${reason}) — ` +
            `campos: [${fields.join(', ')}], valor=${count}. ` +
            `Saliendo por ${CALM_SATURATION_EXIT_COOLDOWN_MS / 60000}min.`,
            'warning'
        );

        this._applyCriticalPullback(
            `calm_saturation_${reason}`,
            PULLBACK_TOWARD_BASELINE_RATIO
        );
        this._calmSaturationPullbacks++;

        systemCore.dispatchEvent('biochemical_calm_saturation', {
            triggerReason: reason,
            saturatedCount: count,
            saturatedFields: fields,
            cooldownMs: CALM_SATURATION_EXIT_COOLDOWN_MS,
            pullbackApplied: true,
            at: now,
        });

        this.exitCalmBaseline(`saturation_${reason}`);
    }

    // ============================================================
    // PULL-BACK SOBRE CAMPOS CRÍTICOS
    // ============================================================
    _applyCriticalPullback(reason, ratio = PULLBACK_TOWARD_BASELINE_RATIO) {
        const now = Date.now();
        for (const field of CRITICAL_FIELDS) {
            const current = this.state[field];
            if (typeof current !== 'number') continue;

            const baseline = this.neurotransmitterBaselines[field] ?? 50;
            const diff = current - baseline;

            if (Math.abs(diff) < 5) continue;

            const reduction = diff * ratio;
            let newValue = current - reduction;

            const range = SATURATION[field] || SATURATION._default;
            if (newValue < range.hardMin) newValue = range.hardMin;
            if (newValue > range.hardMax) newValue = range.hardMax;

            this.state[field] = newValue;
        }

        this._lastNonCalmPullbackAt = now;

        systemCore.dispatchEvent('biochemical_pullback', {
            reason,
            fields: [...CRITICAL_FIELDS],
            ratio,
            at: now,
        });
    }

    // ============================================================
    // WATCHDOG FUERA DE CALMA
    // ============================================================
    _nonCalmSaturationWatchdog() {
        if (this.calmBaseline) return;

        const now = Date.now();
        if (now - this._lastNonCalmCheckAt < NON_CALM_SATURATION_CHECK_INTERVAL_MS) return;
        this._lastNonCalmCheckAt = now;

        let highCount = 0;
        for (const field of CRITICAL_FIELDS) {
            const current = this.state[field];
            if (typeof current !== 'number') continue;
            const range = SATURATION[field] || SATURATION._default;
            if (current > range.hardMax - NON_CALM_SATURATION_MARGIN) {
                highCount++;
            }
        }

        if (highCount >= CRITICAL_FIELDS.length) {
            this._nonCalmConsecutiveHigh++;
        } else {
            this._nonCalmConsecutiveHigh = 0;
        }

        if (this._nonCalmConsecutiveHigh >= NON_CALM_SATURATION_CONSECUTIVE_LIMIT) {
            this._nonCalmConsecutiveHigh = 0;
            this._nonCalmPullbacks++;

            systemCore.logSystem(
                `🚨 BiochemicalSystem: SATURACIÓN FUERA DE CALMA — ` +
                `dopamina/serotonina/cortisol en techo durante 3 ciclos. ` +
                `Aplicando pull-back agresivo.`,
                'warning'
            );

            this._applyCriticalPullback('non_calm_saturation', 0.40);
        }
    }

    // ============================================================
    // UPDATE
    // ============================================================
    update(input, deltaTime) {
        this.lastUpdateTime = systemCore.systemTime;
        if (!input) return this.getState();

        this._lastSnapshot = { ...this.state };

        this.processEnvironmentalExchange(input.environmental || input.environment, deltaTime);
        this.updateBasalMetabolism(deltaTime);
        this.updateNeuroendocrineSystem(deltaTime);

        if (this.interpreter) {
            this.interpreter.interpret(deltaTime);
        }

        this._applyCrossInhibition(deltaTime);
        this.applyHomeostasis(deltaTime);

        if (this.calmBaseline) {
            this._applyCalmHomeostasisDrift(deltaTime);
            this._calmSaturationWatchdog();
        } else if (this._minutesInCalmBaseline > 0) {
            this._applyCalmReturnDrift(deltaTime);
        }

        this._nonCalmSaturationWatchdog();

        this.updateVitalSigns();
        this._applyOrganicSaturation();
        this._applyHardPercentClamps();

        this._maybeAssociateEvents(input);
        this._maybeApplyAssociativeBias(input);

        systemCore.queuePersistence('biochemical', () => {
            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveBiochemicalState({
                    ...this.state,
                    sim_time: systemCore.systemTime
                });
            }
        });

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        this.checkCriticalConditions();
        this._criticalCooldown = Math.max(0, this._criticalCooldown - slowDelta);

        if (this.lastUpdateTime - this._lastHistoryAt >= this._historyIntervalSec) {
            this._lastHistoryAt = this.lastUpdateTime;
            this._trimHistory();
        }
    }

    _applyHardPercentClamps() {
        for (const field of HARD_PERCENT_FIELDS) {
            const v = this.state[field];
            if (typeof v !== 'number' || !Number.isFinite(v)) continue;

            if (v > 100) {
                this.state[field] = 100;
                this._clampCounts.hardPercentClamps++;
            } else if (v < 0) {
                this.state[field] = 0;
                this._clampCounts.hardPercentClamps++;
            }
        }
    }

    // ============================================================
    // CROSS-INHIBITION ×3
    // ============================================================
    _applyCrossInhibition(dt) {
        const s = this.state;
        const factor = this.calmBaseline ? dt * 2.0 : dt * 1.5;

        if (s.dopamina > 60) {
            const excess = (s.dopamina - 60) / 60;
            s.dopamina -= excess * factor * 5;
            this._clampCounts.crossInhibitions++;
            this._clampCounts.autorreceptorHits++;
        }

        if (s.dopamina > 60 && s.noradrenalina > 40) {
            s.noradrenalina -= ((s.dopamina - 60) / 60) * factor * 3;
            this._clampCounts.crossInhibitions++;
        }

        if (s.noradrenalina > 70) {
            const excess = (s.noradrenalina - 70) / 60;
            s.noradrenalina -= excess * factor * 4;
            this._clampCounts.crossInhibitions++;
            this._clampCounts.autorreceptorHits++;
        }

        if (this.calmBaseline && s.noradrenalina > 50) {
            const excess = (s.noradrenalina - 50) / 50;
            s.noradrenalina -= excess * factor * 3;
            this._clampCounts.crossInhibitions++;
            this._clampCounts.autorreceptorHits++;
        }

        if (s.cortisol > 70 && s.dopamina > 50) {
            s.dopamina -= ((s.cortisol - 70) / 50) * factor * 2;
            this._clampCounts.crossInhibitions++;
        }

        if (s.cortisol > 70 && s.serotonina > 40) {
            s.serotonina -= ((s.cortisol - 70) / 50) * factor * 1.5;
            this._clampCounts.crossInhibitions++;
        }

        if (this.calmBaseline && s.cortisol > 30 && s.noradrenalina > 40) {
            s.noradrenalina -= ((s.cortisol - 30) / 50) * factor * 2;
            this._clampCounts.crossInhibitions++;
        }

        if (s.serotonina > 80 && s.cortisol > 30) {
            s.cortisol -= ((s.serotonina - 80) / 40) * factor * 1.5;
            this._clampCounts.crossInhibitions++;
        }
        if (s.oxitocina > 80 && s.cortisol > 30) {
            s.cortisol -= ((s.oxitocina - 80) / 40) * factor * 1.5;
            this._clampCounts.crossInhibitions++;
        }

        if (s.endorfinas > 80 && s.dopamina > 50) {
            s.dopamina -= ((s.endorfinas - 80) / 40) * factor * 1.5;
            this._clampCounts.crossInhibitions++;
        }

        if (s.gaba > 80 && s.glutamato > 50) {
            s.glutamato -= ((s.gaba - 80) / 40) * factor * 2;
            this._clampCounts.crossInhibitions++;
        }
        if (s.glutamato > 80 && s.gaba > 50) {
            s.gaba -= ((s.glutamato - 80) / 40) * factor * 1.5;
            this._clampCounts.crossInhibitions++;
        }

        if (this.calmBaseline && s.gaba > 55) {
            const excess = (s.gaba - 55) / 45;
            s.noradrenalina -= excess * factor * 1.5;
            s.adrenalina -= excess * factor * 2;
            this._clampCounts.crossInhibitions++;
        }
    }

    // ============================================================
    // HOMEOSTASIS CON AMORTIGUACIÓN EXPONENCIAL
    // ============================================================
    applyHomeostasis(dt) {
        const baseRate = 0.05 * dt;

        for (const k of Object.keys(this.homeostasisTargets)) {
            const target = this.getEffectiveHomeostasisTarget(k);
            const current = this.state[k];

            if (typeof current !== 'number' || typeof target !== 'number') continue;
            if (!Number.isFinite(current) || !Number.isFinite(target)) continue;

            const diff = target - current;
            const absDiff = Math.abs(diff);

            if (absDiff < 1) continue;

            const amplification = 1 + Math.pow(absDiff / 20, 1.5);
            const pull = diff * baseRate * amplification;

            this.state[k] = current + pull;
            this._clampCounts.homeostasisPulls++;
        }

        this.state.homeostasisDelta = this.calculateHomeostasisDelta();
    }

    calculateHomeostasisDelta() {
        let total = 0, count = 0;
        for (const k of Object.keys(this.homeostasisTargets)) {
            if (typeof this.state[k] === 'number' && typeof this.homeostasisTargets[k] === 'number') {
                const target = this.homeostasisTargets[k] || 1;
                total += Math.abs(target - this.state[k]) / Math.max(1, Math.abs(target));
                count++;
            }
        }
        return count > 0 ? total / count : 0;
    }

    // ============================================================
    // DOBLE CLAMP CON GUARD DE CORTISOL NEGATIVO
    // ============================================================
    _applyOrganicSaturation() {
        for (const k of Object.keys(this.state)) {
            if (typeof this.state[k] !== 'number') continue;
            if (k === 'homeostasisDelta') continue;

            const range = SATURATION[k] || SATURATION._default;

            if (k === 'cortisol' && this.state[k] < 0) {
                this.state[k] = 0;
                this._clampCounts.hard++;
                this._clampCounts.cortisolNegativoClamps++;
                continue;
            }

            const NON_NEGATIVE_KEYS = ['dopamina', 'serotonina', 'noradrenalina',
                'adrenalina', 'gaba', 'glutamato', 'oxitocina', 'endorfinas',
                'acetilcolina', 'toxicidad', 'dioxidoCarbono'];
            if (NON_NEGATIVE_KEYS.includes(k) && this.state[k] < 0) {
                this.state[k] = 0;
                this._clampCounts.hard++;
                continue;
            }

            const beforeSoft = this.state[k];
            const afterSoft = saturate(beforeSoft, range);
            if (afterSoft !== beforeSoft) {
                this._clampCounts.soft++;
                if (this.calmBaseline) {
                    this._clampCounts.softInCalm++;
                } else {
                    this._clampCounts.softOutOfCalm++;
                }
            }

            const afterHard = hardClamp(afterSoft, range);
            if (afterHard !== afterSoft) this._clampCounts.hard++;

            this.state[k] = afterHard;
        }
    }

    // ============================================================
    // ESTADOS CUALITATIVOS CON HISTÉRESIS
    // ============================================================
    isCrisis() {
        const s = this.state;
        const critical =
            s.cortisol > 100 ||
            s.oxigeno < 5 ||
            s.toxicidad > 95 ||
            s.energia < 5;
        if (!critical) return false;

        if (this._lastSnapshot) {
            const prevScore = this._snapshotCrisisScore(this._lastSnapshot);
            const currScore = this._snapshotCrisisScore(s);
            if (currScore < prevScore) return false;
        }
        return true;
    }

    isEcstasy() {
        const s = this.state;
        const high =
            s.dopamina > 95 ||
            s.endorfinas > 100 ||
            s.oxitocina > 100 ||
            s.serotonina > 95;
        if (!high) return false;

        if (this._lastSnapshot) {
            const prevScore = this._snapshotEcstasyScore(this._lastSnapshot);
            const currScore = this._snapshotEcstasyScore(s);
            if (currScore < prevScore) return false;
        }
        return true;
    }

    _snapshotCrisisScore(s) {
        return (s.cortisol || 0) + (s.toxicidad || 0) - (s.oxigeno || 0) - (s.energia || 0);
    }

    _snapshotEcstasyScore(s) {
        return (s.dopamina || 0) + (s.endorfinas || 0) + (s.oxitocina || 0) + (s.serotonina || 0);
    }

    getQualitativeState() {
        if (this.isCrisis()) return 'crisis';
        if (this.isEcstasy()) return 'ecstasy';
        if (this.calmBaseline) return 'sereno';
        if (this.state.fatigaAcumulada > 100) return 'exhausto';
        if (this.state.energia > 80 && this.state.cortisol < 20) return 'vital';
        if (this.state.toxicidad > 70) return 'intoxicado';
        if (this.state.temperatura > 39) return 'febril';
        if (this.state.temperatura < 35) return 'hipotérmico';
        return 'normal';
    }

    // ============================================================
    // EXCHANGE Y METABOLISMO
    // ============================================================
    processEnvironmentalExchange(env, dt) {
        if (!env) return;

        const o2Diff = ((env.oxigeno ?? 80) - this.state.oxigeno) * 0.02 * dt;
        this.state.oxigeno += o2Diff * this.genotypeConfig.oxygenEfficiency;

        if (env.toxinas) {
            this.state.toxicidad += env.toxinas * 0.01 * dt * (1 / this.genotypeConfig.detoxEfficiency);
            this.state.monoxidoCarbono += env.toxinas * 0.005 * dt;
        }
        if (env.temperatura !== undefined) {
            this.state.temperatura += (env.temperatura - this.state.temperatura) * 0.01 * dt;
        }
        if (env.peligro) {
            this.state.cortisol += env.peligro * 0.1 * dt * (1 / this.genotypeConfig.stressResistance);
            this.state.adrenalina += env.peligro * 0.08 * dt;
        }
        if (env.recompensas) {
            this.state.dopamina += env.recompensas * 0.05 * dt;
            this.state.endorfinas += env.recompensas * 0.03 * dt;
            this.state.oxitocina += env.recompensas * 0.02 * dt;
        }
    }

    updateBasalMetabolism(dt) {
        const rates = this.metabolicRates;
        const activity = this.getActivityLevel();
        const recoveryMod = this.state.recuperacion / 100;

        this.state.oxigeno -= rates.oxygenConsumption * activity * dt;
        this.state.dioxidoCarbono += rates.co2Production * activity * dt;
        this.state.energia -= rates.energyConsumption * activity * dt * (1 + this.state.fatigaAcumulada / 200);

        this.state.toxicidad -= rates.toxinElimination * dt;
        this.state.monoxidoCarbono *= (1 - rates.toxinElimination * dt);

        const basalRecovery = rates.recoveryRate * recoveryMod * dt * 0.5;
        const bajoRecovery  = this.state.energia < 50
            ? rates.recoveryRate * recoveryMod * dt * 1.5
            : 0;
        this.state.energia += basalRecovery + bajoRecovery;
        this.state.energia = Math.max(0, Math.min(100, this.state.energia));

        this.state.fatigaAcumulada += rates.energyConsumption * activity * 0.1 * dt;
        this.state.fatigaAcumulada = Math.max(0, this.state.fatigaAcumulada - rates.recoveryRate * 2 * dt);
        this.state.fatigaAcumulada = Math.min(200, this.state.fatigaAcumulada);

        this.regulateGlucose(dt);
    }

    updateNeuroendocrineSystem(dt) {
        const decay = this.metabolicRates.neurotransmitterDecay * dt * 2.0;
        const stability = this.genotypeConfig.neurotransmitterStability;

        for (const nt of Object.keys(this.neurotransmitterBaselines)) {
            const cur = this.state[nt] ?? 0;
            const base = this.neurotransmitterBaselines[nt];
            const diff = cur - base;

            const pull = diff * decay * 1.5 * stability;
            this.state[nt] = cur - pull;

            if (this.state[nt] < 5 && nt !== 'cortisol' && nt !== 'adrenalina') {
                this.state[nt] = 5;
            }
            if (nt === 'cortisol' && this.state[nt] < 0) {
                this.state[nt] = 0;
            }
        }

        this.calculateNeurotransmitterInteractions(dt);
        this.regulateHormones(dt);
    }

    calculateNeurotransmitterInteractions(dt) {
        const exBalance = (this.state.dopamina + this.state.noradrenalina) / 2;
        this.state.glutamato += exBalance * 0.01 * dt;

        const cortEffect = this.state.cortisol * 0.005 * dt;
        this.state.serotonina -= cortEffect;
        this.state.dopamina -= cortEffect * 0.7;

        this.state.cortisol -= this.state.oxitocina * 0.002 * dt;
        this.state.cortisol -= this.state.serotonina * 0.001 * dt;
        this.state.cortisol -= this.state.endorfinas * 0.003 * dt;
    }

    regulateHormones(dt) {
        const cp = this.getCircadianPhase();
        this.state.cortisol += cp.cortisol * dt * 0.1;
        if (cp.isRestTime || this.state.energia < 30) {
            this.state.hormonaCrecimiento += 0.1 * dt * (1 + (100 - this.state.energia) / 100);
        }
        const glDelta = this.state.glucosa - 80;
        this.state.insulina += glDelta * 0.01 * dt;
        this.state.glucosa -= this.state.insulina * 0.05 * dt;
    }

    regulateGlucose(dt) {
        const activity = this.getActivityLevel();
        this.state.glucosa -= activity * 0.2 * dt;
        this.state.glucosa -= this.state.insulina * 0.1 * dt;
        if (this.state.cortisol > 60) this.state.glucosa += 0.1 * dt * (this.state.cortisol / 100);
        if (this.state.glucosa < 60) this.state.glucosa += 0.05 * dt;
    }

    updateVitalSigns() {
        const baseHR = 60;
        const act = this.getActivityLevel() * 20;
        const stress = this.state.cortisol * 0.3;
        const adren = this.state.adrenalina * 0.4;
        const rec = (100 - this.state.recuperacion) * 0.2;

        const calmRelief = this.calmBaseline ? -5 : 0;

        this.state.frecuenciaCardiaca = Math.max(40, Math.min(200,
            baseHR + act + stress + adren + rec + calmRelief));

        const bpStress = this.state.cortisol * 0.2;
        const bpAct = this.getActivityLevel() * 10;
        this.state.presionArterial = {
            sistolica: 110 + bpStress + bpAct + (this.state.frecuenciaCardiaca - 60) * 0.5,
            diastolica: 70 + bpStress * 0.7 + bpAct * 0.5
        };

        this.state.saturacionOxigeno = Math.max(70, Math.min(100, this.state.oxigeno * 0.98));

        if (this.state.frecuenciaCardiaca < 80 && this.state.cortisol < 40) {
            this.state.recuperacion = Math.min(100, this.state.recuperacion + 0.1);
        } else {
            this.state.recuperacion = Math.max(0, this.state.recuperacion - 0.05);
        }
    }

    getActivityLevel() {
        const na = this.state.noradrenalina / 100;
        const en = this.state.energia / 100;
        const cort = this.state.cortisol > 70 ? 0.5 : 1.0;
        const fatigaClamped = Math.min(200, Math.max(0, this.state.fatigaAcumulada || 0));
        const fat = Math.max(0.1, 1 - (fatigaClamped / 200));
        return Math.max(0.1, na * en * cort * fat);
    }

    getCircadianPhase() {
        const hour = systemCore.getCircadianHour();
        return {
            isRestTime: hour >= 22 || hour < 6 || (hour >= 13 && hour < 15),
            cortisol: (hour >= 7 && hour <= 9) ? 10 : ((hour >= 18 && hour <= 20) ? -5 : 0),
            melatonin: (hour >= 21 || hour < 6) ? 5 : 0
        };
    }

    checkCriticalConditions() {
        if (this._criticalCooldown > 0) return;
        const crit = {
            oxigeno: this.state.oxigeno < 15,
            energia: this.state.energia < 10,
            toxicidad: this.state.toxicidad > 85,
            cortisol: this.state.cortisol > 85
        };
        if (crit.oxigeno || crit.energia || crit.toxicidad || crit.cortisol) {
            this.emitEvent('critical', {
                type: 'bio_critical',
                severity: 0.9,
                conditions: crit,
                state: {
                    oxigeno: this.state.oxigeno,
                    energia: this.state.energia,
                    toxicidad: this.state.toxicidad,
                    cortisol: this.state.cortisol,
                }
            });
            this._criticalCooldown = 10;
            return;
        }
        const warn = {
            oxigeno: this.state.oxigeno < 25,
            energia: this.state.energia < 20,
            toxicidad: this.state.toxicidad > 70,
            cortisol: this.state.cortisol > 70
        };
        if (warn.oxigeno || warn.energia || warn.toxicidad || warn.cortisol) {
            this.emitEvent('warning', {
                type: 'bio_warning',
                severity: 0.6,
                conditions: warn
            });
            this._criticalCooldown = 5;
        }
    }

    _trimHistory() {
        if (this.energyHistory.length > 200) this.energyHistory = this.energyHistory.slice(-200);
        if (this.stressHistory.length > 200) this.stressHistory = this.stressHistory.slice(-200);
    }

    handleSituation(situationType, intensity) {
        const effects = this.getSituationEffects(situationType, intensity);
        for (const k of Object.keys(effects)) {
            if (this.state[k] !== undefined && typeof this.state[k] === 'number') {
                this.state[k] += effects[k];
            }
        }
        this._applyOrganicSaturation();
        this._applyHardPercentClamps();
    }

    getSituationEffects(type, i) {
        const map = {
            'oxigeno_alto': { oxigeno: 30 * i },
            'oxigeno_bajo': { oxigeno: -40 * i, cortisol: 15 * i },
            'toxinas': { toxicidad: 25 * i, monoxidoCarbono: 15 * i },
            'limpiar_toxinas': { toxicidad: -30 * i, monoxidoCarbono: -20 * i },
            'temperatura_alta': { temperatura: 2 * i, cortisol: 5 * i },
            'temperatura_baja': { temperatura: -2 * i, cortisol: 8 * i },
            'amenaza': { cortisol: 30 * i, adrenalina: 25 * i, noradrenalina: 20 * i },
            'recompensa': { dopamina: 25 * i, endorfinas: 20 * i, oxitocina: 15 * i },
            'actividad_alta': { noradrenalina: 20 * i, energia: -15 * i },
            'reposo': { cortisol: -10 * i, energia: 10 * i, recuperacion: 15 * i },
            'interaccion_social': { oxitocina: 25 * i, dopamina: 15 * i, serotonina: 10 * i },
            'alegria': { dopamina: 20 * i, serotonina: 25 * i, endorfinas: 15 * i },
            'tristeza': { serotonina: -30 * i, dopamina: -20 * i, cortisol: 10 * i },
            'miedo': { cortisol: 35 * i, noradrenalina: 30 * i, adrenalina: 25 * i },
            'ira': { noradrenalina: 35 * i, adrenalina: 30 * i, cortisol: 20 * i },
            'confianza': { oxitocina: 30 * i, serotonina: 20 * i, cortisol: -15 * i },
            'sorpresa': { adrenalina: 20 * i, noradrenalina: 15 * i },
            'estres_alto': { cortisol: 30 * i, adrenalina: 20 * i, noradrenalina: 25 * i },
            'recuperacion': { cortisol: -20 * i, energia: 15 * i, recuperacion: 25 * i },
            'descanso': { cortisol: -15 * i, energia: 20 * i, recuperacion: 20 * i },
            'fatiga': { energia: -25 * i, cortisol: 10 * i, fatigaAcumulada: 20 * i },
            'aprendizaje_intenso': { dopamina: 15 * i, acetilcolina: 20 * i, noradrenalina: 10 * i },
            'insight': { dopamina: 20 * i, serotonina: 15 * i, endorfinas: 15 * i },
            'lesion': { toxicidad: 20 * i, cortisol: 25 * i, recuperacion: -30 * i },
            'entrenamiento': { noradrenalina: 20 * i, energia: -20 * i, fatigaAcumulada: 15 * i },
            'logro': { dopamina: 30 * i, serotonina: 20 * i, oxitocina: 15 * i },
            'fracaso': { cortisol: 25 * i, serotonina: -20 * i, dopamina: -15 * i },
            'inspiracion': { dopamina: 25 * i, serotonina: 20 * i, noradrenalina: 15 * i },
            'tormenta': { cortisol: 20 * i, noradrenalina: 15 * i },
            'desastre': { cortisol: 40 * i, adrenalina: 30 * i, toxicidad: 15 * i },
            'amanecer': { cortisol: 10 * i, oxigeno: 5 * i },
            'anochecer': { melatonina: 15 * i, cortisol: -10 * i }
        };
        return map[type] || {};
    }

    // ============================================================
    // [NEUROSCIENCE V8.0] Sincronización desde NTKinetics
    // ============================================================
    setFromKinetics(snapshot) {
        if (!snapshot?.synaptic) return;
        this._receptorAvailability = snapshot.receptorAvailability || {};
        this._releaseGain = snapshot.releaseGain || {};
        const NT_FIELDS = ['dopamina', 'serotonina', 'noradrenalina'];
        for (const f of NT_FIELDS) {
            if (typeof snapshot.synaptic[f] === 'number') {
                this.state[f] = snapshot.synaptic[f];
            }
        }
    }

    getEffectiveSignal(nt) {
        const conc = this.state[nt] ?? 50;
        const avail = this._receptorAvailability?.[nt] ?? 1.0;
        return conc * avail;
    }

    applyModulation(mod) {
        const isNoise = mod.__noise === true;
        const isInternal = mod._internal === true;
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;

        for (const k of Object.keys(mod)) {
            if (k === '__noise' || k === '_internal' || k === '_source') continue;
            if (this.state[k] === undefined) continue;
            if (typeof this.state[k] !== 'number') continue;

            let change = mod[k];
            if (!Number.isFinite(change)) continue;
            if (isNoise && !isInternal) change *= gain;

            this.state[k] += change;
        }

        this._applyOrganicSaturation();
        this._applyHardPercentClamps();
    }

    adjustMetabolicRates(factor) {
        for (const k of Object.keys(this.metabolicRates)) {
            this.metabolicRates[k] = Math.max(0.01, this.metabolicRates[k] * factor);
        }
    }

    emergencyProtocol() {
        if (!this._savedMetabolicRates) {
            this._savedMetabolicRates = { ...this.metabolicRates };
        }
        this.applyModulation({
            cortisol: -50, adrenalina: -30, noradrenalina: -20,
            energia: 20, oxigeno: 20, recuperacion: 20,
            _internal: true,
        });
        this.adjustMetabolicRates(0.7);

        if (this.calmBaseline) {
            this.exitCalmBaseline('emergency');
        }

        this._applyCriticalPullback('emergency_protocol', 0.5);

        this.emitEvent('emergency', {
            type: 'bio_emergency',
            severity: 0.95,
            state: {
                cortisol: this.state.cortisol,
                energia: this.state.energia,
                oxigeno: this.state.oxigeno,
            }
        });
    }

    restoreMetabolicRates() {
        if (this._savedMetabolicRates) {
            this.metabolicRates = { ...this._savedMetabolicRates };
        }
    }

    getHomeostasisDiagnostics() {
        const diagnostics = {};
        for (const k of Object.keys(this.homeostasisTargets)) {
            const target = this.getEffectiveHomeostasisTarget(k);
            const current = this.state[k];
            if (typeof current !== 'number' || typeof target !== 'number') continue;
            const diff = current - target;
            if (Math.abs(diff) > 20) {
                diagnostics[k] = {
                    current: +current.toFixed(2),
                    target: +target.toFixed(2),
                    diff: +diff.toFixed(2),
                    severity: Math.abs(diff) > 50 ? 'critical' : 'high',
                };
            }
        }
        return diagnostics;
    }

    getBiochemicalCalmNarrative() {
        if (!this.calmBaseline) {
            if (this._minutesInCalmBaseline > 0) {
                return `He tenido calma bioquímica ${this._minutesInCalmBaseline.toFixed(1)} minutos. ` +
                       `Mi química ha aprendido el camino.`;
            }
            return null;
        }

        const current = this._calmBaselineEnteredAt
            ? (Date.now() - this._calmBaselineEnteredAt) / 60000
            : 0;

        if (current < 1) {
            return 'Mi química empieza a reposar. El cortisol se retira.';
        }
        if (current < 5) {
            return `Llevo ${current.toFixed(1)} minutos con bioquímica serena. ` +
                   `Mi cuerpo no está en alerta.`;
        }
        return `Llevo ${current.toFixed(0)} minutos con un perfil bioquímico de calma. ` +
               `No es euforia: es serenidad química sostenida.`;
    }

    getState() {
        const liveMinutesInCalmBaseline = this.calmBaseline && this._calmBaselineEnteredAt
            ? +((Date.now() - this._calmBaselineEnteredAt) / 60000).toFixed(2)
            : +this._minutesInCalmBaseline.toFixed(2);

        return {
            ...this.state,
            _qualitativeState: this.getQualitativeState(),
            _isCrisis: this.isCrisis(),
            _isEcstasy: this.isEcstasy(),
            _associations: this.associator.getStats(),
            _recentIntents: this.interpreter ? this.interpreter.getRecent(3) : [],
            _homeostasisDiagnostics: this.getHomeostasisDiagnostics(),
            _clampCounts: { ...this._clampCounts },
            calmBaseline: this.calmBaseline,
            _calmBaseline: {
                active: this.calmBaseline,
                enteredAt: this._calmBaselineEnteredAt,
                currentDurationMs: this._calmBaselineEnteredAt
                    ? Date.now() - this._calmBaselineEnteredAt
                    : 0,
                totalDurationMs: this._calmBaselineTotalMs,
                minutesInCalmBaseline: liveMinutesInCalmBaseline,
                accumulatedMinutesInCalmBaseline: +this._minutesInCalmBaseline.toFixed(2),
                entrances: this._calmBaselineEntrances,
                exits: this._calmBaselineExits,
                cycles: this._calmBaselineCycles,
                driftApplied: this._calmDriftApplied,
                returnDriftApplied: this._calmReturnDriftApplied,
                bandUsesCount: this._calmBandUsesCount,
                saturationExits: this._calmSaturationExits,
                cooldownUntil: this._calmCooldownUntil,
                history: this._calmBaselineHistory.slice(-5),
                narrative: this.getBiochemicalCalmNarrative(),
                bands: { ...CALM_HOMEOSTASIS_BANDS },
                // [FIX 3.6] Config activa de drift
                driftRate: CALM_DRIFT_RATE,
                driftCap: CALM_DRIFT_CAP,
            },
            _saturationWatchdog: {
                criticalFieldsSaturated: this._criticalFieldsSaturated,
                softClampsLastWindow: this._softClampsLastWindow,
                softClampRateExits: this._softClampRateExits,
                threshold: CALM_SATURATION_WATCH_THRESHOLD,
                criticalFields: [...CRITICAL_FIELDS],
                softClampRateThreshold: SOFT_CLAMP_RATE_THRESHOLD,
                calmSaturationPullbacks: this._calmSaturationPullbacks,
                nonCalmPullbacks: this._nonCalmPullbacks,
                fieldCeilingExits: this._fieldCeilingExits,
                nonCalmConsecutiveHigh: this._nonCalmConsecutiveHigh,
                lastNonCalmPullbackAt: this._nonCalmLastPullbackAt,
            },
        };
    }

    getMetabolicRates() { return { ...this.metabolicRates }; }
    getEnergyHistory() { return this.energyHistory.slice(-100); }
    getStressHistory() { return this.stressHistory.slice(-100); }

    getInterpretationStats() {
        return this.interpreter ? this.interpreter.getStats() : null;
    }

    getAssociations(limit = 10) {
        return this.associator.getRecent(limit);
    }

    reset() {
        this.initializeState();
        this.setupMetabolicRates();
        this.energyHistory = [];
        this.stressHistory = [];
        this._criticalCooldown = 0;
        this.associator = new EmotionalAssociator();
        if (this.interpreter) this.interpreter.intentHistory = [];
        this._clampCounts = {
            soft: 0, hard: 0, homeostasisPulls: 0, crossInhibitions: 0,
            autorreceptorHits: 0, cortisolNegativoClamps: 0,
            softInCalm: 0, softOutOfCalm: 0, hardPercentClamps: 0,
        };
        this.calmBaseline = false;
        this._calmBaselineEnteredAt = null;
        this._calmBaselineCycles = 0;
        this._calmBaselineEntrances = 0;
        this._calmBaselineExits = 0;
        this._calmDriftApplied = 0;
        this._calmReturnDriftApplied = 0;
        this._minutesInCalmBaseline = 0;
        this._calmBaselineTotalMs = 0;
        this._calmBaselineHistory = [];
        this._calmBandUsesCount = 0;
        this._calmSaturationExits = 0;
        this._calmCooldownUntil = 0;
        this._lastCalmSaturationCheckAt = 0;
        this._lastSoftClampCountAt = 0;
        this._softClampCountAtLastCheck = 0;
        this._softClampsLastWindow = 0;
        this._softClampRateExits = 0;
        this._criticalFieldsSaturated = 0;
        this._calmSaturationPullbacks = 0;
        this._nonCalmPullbacks = 0;
        this._fieldCeilingExits = 0;
        this._lastNonCalmCheckAt = 0;
        this._nonCalmConsecutiveHigh = 0;
        this._nonCalmLastPullbackAt = 0;
    }

    exportData() {
        const liveMinutesInCalmBaseline = this.calmBaseline && this._calmBaselineEnteredAt
            ? +((Date.now() - this._calmBaselineEnteredAt) / 60000).toFixed(2)
            : +this._minutesInCalmBaseline.toFixed(2);

        return {
            state: this.getState(),
            metabolicRates: this.getMetabolicRates(),
            genotypeConfig: this.genotypeConfig,
            homeostasisTargets: this.homeostasisTargets,
            energyHistory: this.getEnergyHistory(),
            stressHistory: this.getStressHistory(),
            interpretation: this.getInterpretationStats(),
            associations: this.getAssociations(20),
            calmBaseline: {
                active: this.calmBaseline,
                minutesInCalmBaseline: liveMinutesInCalmBaseline,
                accumulatedMinutesInCalmBaseline: +this._minutesInCalmBaseline.toFixed(2),
                entrances: this._calmBaselineEntrances,
                exits: this._calmBaselineExits,
                saturationExits: this._calmSaturationExits,
                cooldownUntil: this._calmCooldownUntil,
                history: this._calmBaselineHistory.slice(-10),
                narrative: this.getBiochemicalCalmNarrative(),
                bands: { ...CALM_HOMEOSTASIS_BANDS },
                driftRate: CALM_DRIFT_RATE,
                driftCap: CALM_DRIFT_CAP,
            },
            pullbackDiagnostics: {
                calmSaturationPullbacks: this._calmSaturationPullbacks,
                nonCalmPullbacks: this._nonCalmPullbacks,
                fieldCeilingExits: this._fieldCeilingExits,
            },
        };
    }

    _maybeAssociateEvents(input) {
        const eventos = input.environment?.eventos || input.environmental?.eventos || [];
        if (!Array.isArray(eventos) || eventos.length === 0) return;

        const last = eventos[eventos.length - 1];
        const texto = typeof last === 'string' ? last : (last.texto || '');
        if (!texto) return;

        this.associator.associate(texto, this.state);
    }

    _maybeApplyAssociativeBias(input) {
        const eventos = input.environment?.eventos || input.environmental?.eventos || [];
        if (!Array.isArray(eventos) || eventos.length === 0) return;

        const last = eventos[eventos.length - 1];
        const texto = typeof last === 'string' ? last : (last.texto || '');
        if (!texto) return;

        const bias = this.associator.bias(this.state, texto);
        if (!bias) return;

        for (const [k, v] of Object.entries(bias)) {
            if (this.state[k] === undefined) continue;
            this.state[k] += v * 0.02;
        }
    }
}

systemCore.registerModule('biochemical', new BiochemicalSystem());
