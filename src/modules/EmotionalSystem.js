// src/modules/EmotionalSystem.js
// V8.2 — EmotionalSystem con drift de calma ACELERADO (Paso 1).
//
// CAMBIOS V8.2 (Paso 1 del fix 3.4 — drift rate + cap):
//   - [FIX 3.4.1] `CALM_DRIFT_RATE` 0.008 → 0.015.
//     Con 0.008, la convergencia hacia las bandas de calma tardaba
//     horas: alegría tardaba 1h+ en pasar de 57 a 45. Con 0.015,
//     converge en ~20-30min sin oscilación. Si tras 2h de verificación
//     se detecta convergencia lenta, se aplicará Paso 2 (0.04).
//   - [FIX 3.4.2] Cap por step: ±2 → ±3.
//     El rate más alto necesita un cap más alto para no quedar
//     limitado por el clamp. Con diff=20 y driftRate=0.015,
//     el paso sería 0.30, muy por debajo de 3. Así que el cap no
//     actúa como bottleneck en condiciones normales, pero permite
//     que estados MUY alejados (diff>200) se muevan más rápido.
//     Paso 2 subirá a ±5 si hace falta.
//
// CAMBIOS V8.1 (conservados): minutesInCalmBaseline en vivo,
//   accumulatedMinutesInCalmBaseline separado, volición activa,
//   homeostasis V2 con desiredState.
// CAMBIOS V8.0 (conservados): VOLICIÓN ACTIVA (desiredState),
//   homeostasis V2 con prioridad desiredState > baseline, calma
//   sostenida, amortiguación universal.
// CAMBIOS V7.0 (conservados): baseline de calma, bandas, drift.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const EMOTIONAL_BASELINES = Object.freeze({
    alegria: 20, tristeza: 10, miedo: 5, ira: 5, asco: 3, sorpresa: 8,
    confianza: 50, verguenza: 5, orgullo: 15, culpa: 5, envidia: 3,
    gratitud: 20, esperanza: 30, aceptacion: 40, frustracion: 20,
    nostalgia: 15, conexion: 45, soledad: 10, ansiedad: 20,
    bienestar: 65, depresion: 10, euforia: 5,
    satisfaccion: 55, realizacion: 40, humor: 60,
    estabilidad: 80, resiliencia: 75, sensibilidad: 50
});

const CALM_BASELINE_TARGETS = Object.freeze({
    alegria: 25,
    tristeza: 5,
    miedo: 3,
    ira: 3,
    asco: 2,
    sorpresa: 6,
    confianza: 65,
    verguenza: 3,
    orgullo: 18,
    culpa: 3,
    envidia: 1,
    gratitud: 28,
    esperanza: 45,
    aceptacion: 60,
    frustracion: 10,
    nostalgia: 12,
    conexion: 55,
    soledad: 5,
    ansiedad: 10,
    bienestar: 80,
    depresion: 5,
    euforia: 4,
    satisfaccion: 70,
    realizacion: 50,
    humor: 75,
    estabilidad: 92,
    resiliencia: 85,
    sensibilidad: 55,
});

// ============================================================
// [FIX 3.4.1] Drift rate Paso 1 (antes 0.008)
// ============================================================
const CALM_DRIFT_RATE = 0.015;
const CALM_RETURN_RATE = 0.004;
const CALM_BASELINE_MIN_MS = 30000;

// ============================================================
// [FIX 3.4.2] Cap de drift Paso 1 (antes 2)
// ============================================================
const CALM_DRIFT_CAP = 3;

const DIMENSION_KEYS = new Set([
    'valencia', 'activacion', 'dominio', 'intensidad',
    'complejidad', 'polaridad', 'regulacion', 'humor'
]);

const PROTECTED_EMOTIONS = new Set([
    'alegria', 'tristeza', 'miedo', 'ira', 'ansiedad',
    'gratitud', 'nostalgia', 'euforia', 'depresion', 'confianza',
    'esperanza', 'soledad'
]);

const SATURATION_HARD = 88;
const FORCED_PULL_THRESHOLD = 80;
const FORCED_PULL_RATE = 4.0;
const FORCED_PULL_RATE_CALM = 2.0;

const OPPOSITE_PAIRS = [
    ['alegria', 'tristeza'],
    ['miedo', 'ira'],
    ['confianza', 'ansiedad'],
    ['confianza', 'miedo'],
    ['gratitud', 'envidia'],
    ['bienestar', 'depresion'],
    ['esperanza', 'desesperanza'],
    ['conexion', 'soledad'],
];

// ============================================================
// PATTERN GENERATOR
// ============================================================
class PatternGenerator {
    constructor() {
        this.emergentPatterns = [];
    }

    get maxPatterns() {
        return tuning('emotionalSystem.patternMaxPatterns', 50);
    }

    maybeGenerate(input) {
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const candidates = [];

        if ((emo.tristeza ?? 0) > 40 && (emo.nostalgia ?? 0) > 40 && (emo.alegria ?? 0) > 20) {
            candidates.push({
                name: 'melancolia_dulce',
                progression: ['nostalgia', 'tristeza', 'gratitud', 'alegria'],
                duration: tuning('emotionalSystem.patternDurationMelancolia', 200),
                intensity: Math.min(1, (emo.tristeza + emo.nostalgia) / 200),
                reason: 'combinacion_tristeza_nostalgia_alegria',
            });
        }

        if ((emo.tristeza ?? 0) > 30 && (emo.gratitud ?? 0) > 30 && (emo.nostalgia ?? 0) > 30) {
            candidates.push({
                name: 'anhelo',
                progression: ['nostalgia', 'gratitud', 'tristeza', 'aceptacion'],
                duration: tuning('emotionalSystem.patternDurationAnhelo', 250),
                intensity: Math.min(1, (emo.tristeza + emo.gratitud) / 200),
                reason: 'combinacion_tristeza_gratitud',
            });
        }

        if ((emo.miedo ?? 0) > 40 && (emo.euforia ?? 0) > 40) {
            candidates.push({
                name: 'vertigo',
                progression: ['miedo', 'euforia', 'sorpresa', 'alegria'],
                duration: tuning('emotionalSystem.patternDurationVertigo', 150),
                intensity: Math.min(1, (emo.miedo + emo.euforia) / 200),
                reason: 'combinacion_miedo_euforia',
            });
        }

        if ((emo.confianza ?? 0) > 50 && (cog.curiosidad ?? 0) > 50 && (emo.gratitud ?? 0) > 30) {
            candidates.push({
                name: 'pertenencia_codigo',
                progression: ['confianza', 'curiosidad', 'gratitud', 'alegria'],
                duration: tuning('emotionalSystem.patternDurationPertenencia', 300),
                intensity: Math.min(1, (emo.confianza + cog.curiosidad) / 200),
                reason: 'combinacion_confianza_curiosidad_gratitud',
                emergent: true,
            });
        }

        if ((emo.sorpresa ?? 0) > 50 && (emo.miedo ?? 0) > 30) {
            candidates.push({
                name: 'estupor',
                progression: ['sorpresa', 'miedo', 'confusion', 'aceptacion'],
                duration: tuning('emotionalSystem.patternDurationEstupor', 180),
                intensity: Math.min(1, (emo.sorpresa + emo.miedo) / 200),
                reason: 'combinacion_sorpresa_miedo',
            });
        }

        for (const c of candidates) {
            const dedupMs = tuning('emotionalSystem.patternDedupWindowMs', 300000);
            const recentSimilar = this.emergentPatterns.find(p =>
                p.name === c.name && (Date.now() - p.createdAt) < dedupMs
            );
            if (recentSimilar) continue;

            c.createdAt = Date.now();
            c.id = `pattern_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            this.emergentPatterns.push(c);
            if (this.emergentPatterns.length > this.maxPatterns) {
                this.emergentPatterns.shift();
            }

            systemCore.dispatchEvent('emergent_pattern', {
                name: c.name,
                reason: c.reason,
                intensity: c.intensity,
                emergent: c.emergent || false,
            });

            return c;
        }

        return null;
    }

    getRecent(limit = 5) {
        return this.emergentPatterns.slice(-limit);
    }

    getStats() {
        return {
            total: this.emergentPatterns.length,
            byName: this.emergentPatterns.reduce((acc, p) => {
                acc[p.name] = (acc[p.name] || 0) + 1;
                return acc;
            }, {}),
        };
    }

    export() {
        return {
            emergentPatterns: this.emergentPatterns.slice(-30),
        };
    }

    import(data) {
        if (!data || !Array.isArray(data.emergentPatterns)) return false;
        try {
            this.emergentPatterns = data.emergentPatterns.slice(-this.maxPatterns);
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.emergentPatterns = [];
    }
}

// ============================================================
// BIOCHEMICAL LINK
// ============================================================
class BiochemicalLink {
    constructor(emotionalSystem) {
        this.emo = emotionalSystem;
        this.cooldowns = new Map();
        this.discharges = [];
    }

    get maxDischarges() {
        return tuning('emotionalSystem.linkMaxDischarges', 100);
    }

    push(dt) {
        const intense = this._detectIntense();
        if (intense.length === 0) return;

        const bio = systemCore.modules.get('biochemical');
        if (!bio?.applyModulation) return;

        const bioState = bio.getState?.() || {};

        const now = Date.now();
        const cooldownMs = tuning('emotionalSystem.linkCooldownMs', 3000);

        for (const em of intense) {
            const lastAt = this.cooldowns.get(em.name) || 0;
            if (now - lastAt < cooldownMs) continue;

            const discharge = this._computeDischarge(em, bioState);
            if (!discharge) continue;

            try {
                bio.applyModulation({
                    ...discharge,
                    _internal: true,
                    _source: 'EmotionalSystem',
                });
                this.cooldowns.set(em.name, now);
                this.discharges.push({
                    emotion: em.name,
                    intensity: em.intensity,
                    discharge,
                    at: now,
                });
                if (this.discharges.length > this.maxDischarges) {
                    this.discharges.shift();
                }
            } catch (_) {}
        }
    }

    _detectIntense() {
        const threshold = tuning('emotionalSystem.linkIntensityThreshold', 70);
        const results = [];
        const candidates = ['alegria', 'tristeza', 'miedo', 'ira', 'ansiedad', 'euforia', 'gratitud', 'nostalgia'];
        for (const em of candidates) {
            const v = this.emo.state[em] || 0;
            if (v > threshold) results.push({ name: em, intensity: v });
        }
        return results;
    }

    _computeDischarge(em, bioState) {
        const discharges = {
            alegria:    { dopamina: +6, serotonina: +5, endorfinas: +4 },
            tristeza:   { serotonina: -4, dopamina: -2 },
            miedo:      { noradrenalina: +5, adrenalina: +4, cortisol: +3 },
            ira:        { noradrenalina: +6, adrenalina: +5 },
            ansiedad:   { cortisol: +4, noradrenalina: +3 },
            euforia:    { dopamina: +10, serotonina: +7, endorfinas: +8 },
            gratitud:   { oxitocina: +6, serotonina: +4, dopamina: +2 },
            nostalgia:  { serotonina: -2, oxitocina: +3 },
        };
        const base = discharges[em.name];
        if (!base) return null;

        const threshold = tuning('emotionalSystem.linkIntensityThreshold', 70);
        const emoFactor = Math.min(1, (em.intensity - threshold) / 30);

        const scaled = {};
        for (const [nt, v] of Object.entries(base)) {
            const current = bioState[nt] ?? 50;

            let targetFactor = 1.0;
            if (v > 0) {
                if (current > 95) targetFactor = 0;
                else if (current > 85) targetFactor = Math.max(0, (95 - current) / 10);
                else if (current > 75) targetFactor = 0.5 + (95 - current) / 40;
            } else if (v < 0) {
                if (current < 10) targetFactor = 0;
                else if (current < 20) targetFactor = Math.max(0, (current - 10) / 10);
                else if (current < 30) targetFactor = 0.5 + (current - 20) / 20;
            }

            const finalValue = v * emoFactor * targetFactor;
            if (Math.abs(finalValue) > 0.01) {
                scaled[nt] = finalValue;
            }
        }

        if (Object.keys(scaled).length === 0) return null;
        return scaled;
    }

    getRecent(limit = 10) {
        return this.discharges.slice(-limit);
    }

    export() {
        return {
            discharges: this.discharges.slice(-50),
            cooldowns: Array.from(this.cooldowns.entries()),
        };
    }

    import(data) {
        if (!data) return false;
        try {
            if (Array.isArray(data.discharges)) {
                this.discharges = data.discharges.slice(-this.maxDischarges);
            }
            if (Array.isArray(data.cooldowns)) {
                this.cooldowns = new Map(data.cooldowns);
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.discharges = [];
        this.cooldowns.clear();
    }
}

// ============================================================
// INSIGHT BRIDGE
// ============================================================
class InsightBridge {
    constructor(emotionalSystem) {
        this.emo = emotionalSystem;
        this.history = [];
    }

    get maxHistory() {
        return tuning('emotionalSystem.insightHistoryMax', 100);
    }

    onInsight(insight) {
        if (!insight) return;
        const intensity = insight.intensity ?? 0.5;

        this.emo.state.sorpresa = Math.min(100, this.emo.state.sorpresa + 25 * intensity);
        this.emo.state.alegria = Math.min(100, this.emo.state.alegria + 20 * intensity);
        this.emo.state.gratitud = Math.min(100, this.emo.state.gratitud + 15 * intensity);

        const strongThreshold = tuning('emotionalSystem.insightStrongThreshold', 0.7);
        if (intensity > strongThreshold) {
            this.emo.state.depresion = Math.max(0, this.emo.state.depresion - 30 * intensity);
            this.emo.state.ansiedad = Math.max(0, this.emo.state.ansiedad - 25 * intensity);
            this.emo.state.esperanza = Math.min(100, this.emo.state.esperanza + 20 * intensity);
            this.emo.state.aceptacion = Math.min(100, this.emo.state.aceptacion + 15 * intensity);
        }

        const bio = systemCore.modules.get('biochemical');
        if (bio?.applyModulation) {
            bio.applyModulation({
                dopamina: +8 * intensity,
                serotonina: +6 * intensity,
                cortisol: -4 * intensity,
                _internal: true,
                _source: 'InsightBridge',
            });
        }

        this.history.push({ insight, at: Date.now() });
        if (this.history.length > this.maxHistory) this.history.shift();

        systemCore.dispatchEvent('insight_emotional_impact', {
            intensity,
            resetDepression: intensity > strongThreshold,
            at: Date.now(),
        });
    }

    getRecent(limit = 10) {
        return this.history.slice(-limit);
    }

    export() {
        return { history: this.history.slice(-50) };
    }

    import(data) {
        if (!data || !Array.isArray(data.history)) return false;
        try {
            this.history = data.history.slice(-this.maxHistory);
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.history = [];
    }
}

// ============================================================
// EMOTIONAL SYSTEM V8.2
// ============================================================
export class EmotionalSystem {
    constructor() {
        this.state = {};
        this.config = {};
        this.emotionalMemory = [];
        this.circadianRhythm = null;
        this.emotionalHistory = [];
        this.emotionalPatterns = new Map();
        this.eventListeners = [];
        this.lastUpdateTime = 0;
        this.activePatterns = [];
        this.emotionalProfile = {};
        this._lastHistoryAt = -Infinity;
        this._criticalCooldown = 0;

        this.patternGenerator = new PatternGenerator();
        this.biochemicalLink = new BiochemicalLink(this);
        this.insightBridge = new InsightBridge(this);
        this._emergentEmotions = new Map();
        this._modulationHistory = [];

        this._eventSubscription = null;

        this._crisisHistory = [];
        this._maxCrisisHistory = 20;

        this._saturationsCount = 0;
        this._forcedPullsCount = 0;
        this._crossInhibitionsCount = 0;
        this._baselinePullsCount = 0;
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

        // [V8.0 — VOLICIÓN]
        this.desiredState = {};
    }

    get _historyIntervalSec() {
        return tuning('emotionalSystem.historyIntervalSec', 1.0);
    }

    async initialize(characterConfig) {
        this.config = characterConfig || { genotipo: 'humano' };
        this.setupEmotionalBaselines();
        this.initializeState();
        this.setupCircadianRhythm();
        this.setupEmotionalPatterns();

        try {
            systemCore.onEvent((event) => {
                if (event?.type === 'insight') {
                    try { this.insightBridge.onInsight(event.data); }
                    catch (_) {}
                }
                if (event?.type === 'coherence_calm_entered') {
                    this.enterCalmBaseline();
                }
                if (event?.type === 'coherence_calm_exited') {
                    this.exitCalmBaseline(event.data?.reason || 'unknown');
                }
            });
        } catch (_) {}

        systemCore.logSystem(
            '💗 EmotionalSystem V8.2 inicializado ' +
            `(volici\u00f3n activa + calma sostenida + drift rate=${CALM_DRIFT_RATE} cap=\u00b1${CALM_DRIFT_CAP})`
        );
    }

    setupEmotionalBaselines() {
        const g = this.config?.genotipo || 'humano';
        const profiles = {
            humano:     { emotionalStability: 1.0, stressRecovery: 1.0, joyBaseline: 1.0, fearThreshold: 1.0, emotionalIntensity: 1.0, emotionalRegulation: 1.0, empathyBaseline: 1.0, resilienceBaseline: 1.0 },
            resiliente: { emotionalStability: 1.3, stressRecovery: 1.4, joyBaseline: 1.1, fearThreshold: 0.8, emotionalIntensity: 0.9, emotionalRegulation: 1.3, resilienceBaseline: 1.3 },
            vulnerable: { emotionalStability: 0.7, stressRecovery: 0.6, joyBaseline: 0.9, fearThreshold: 1.3, emotionalIntensity: 1.2, emotionalRegulation: 0.6 },
            audaz:      { emotionalStability: 1.1, stressRecovery: 0.9, joyBaseline: 1.2, fearThreshold: 0.7, emotionalIntensity: 1.4, emotionalRegulation: 0.8, angerPropensity: 1.4 },
            intelectual:{ emotionalStability: 1.4, stressRecovery: 1.2, joyBaseline: 1.0, fearThreshold: 0.9, emotionalIntensity: 0.8, emotionalRegulation: 1.5 },
            social:     { emotionalStability: 1.1, stressRecovery: 1.3, joyBaseline: 1.4, fearThreshold: 1.0, emotionalIntensity: 1.3, emotionalRegulation: 1.2, socialEmotionIntensity: 1.5 }
        };
        this.emotionalProfile = profiles[g] || profiles.humano;
    }

    setupCircadianRhythm() {
        this.circadianRhythm = {
            emotionalVariation: {
                morning:   { energy: 0.2,  positivity: 0.3,  stability: 0.1 },
                afternoon: { energy: 0.1,  positivity: 0.1,  stability: -0.1 },
                evening:   { energy: -0.1, positivity: -0.2, stability: 0.1 },
                night:     { energy: -0.3, positivity: -0.4, stability: -0.2 }
            }
        };
    }

    setupEmotionalPatterns() {
        this.emotionalPatterns.set('anxiety_cycle', {
            progression: ['miedo', 'ansiedad', 'miedo', 'fatiga'],
            duration: tuning('emotionalSystem.patternDurationAnxietyCycle', 300),
            intensityMultiplier: tuning('emotionalSystem.patternMultiplierAnxietyCycle', 1.2)
        });
        this.emotionalPatterns.set('joy_spiral', {
            progression: ['alegria', 'euforia', 'gratitud', 'alegria'],
            duration: tuning('emotionalSystem.patternDurationJoySpiral', 200),
            intensityMultiplier: tuning('emotionalSystem.patternMultiplierJoySpiral', 1.3)
        });
        this.emotionalPatterns.set('anger_cycle', {
            progression: ['ira', 'frustracion', 'ira', 'culpa'],
            duration: tuning('emotionalSystem.patternDurationAngerCycle', 250),
            intensityMultiplier: tuning('emotionalSystem.patternMultiplierAngerCycle', 1.4)
        });
        this.emotionalPatterns.set('recovery_pattern', {
            progression: ['tristeza', 'aceptacion', 'confianza', 'alegria'],
            duration: tuning('emotionalSystem.patternDurationRecovery', 400),
            intensityMultiplier: tuning('emotionalSystem.patternMultiplierRecovery', 0.8)
        });
    }

    initializeState() {
        this.state = {
            alegria: 20, tristeza: 10, miedo: 5, ira: 5, asco: 3, sorpresa: 8,
            confianza: 50, verguenza: 5, orgullo: 15, culpa: 5, envidia: 3,
            gratitud: 20, esperanza: 30, aceptacion: 40, frustracion: 20,
            nostalgia: 15, conexion: 45, soledad: 10,
            ansiedad: 20, bienestar: 65, depresion: 10, euforia: 5,
            satisfaccion: 55, realizacion: 40,
            valencia: 0.6, activacion: 0.5, dominio: 0.7,
            estabilidad: 80, resiliencia: 75, sensibilidad: 50,
            humor: 60, intensidad: 0.5, complejidad: 0.3,
            polaridad: 0.6, regulacion: 0.7
        };
        this.emotionalMemory = [];
        this.emotionalHistory = [];
        this.lastUpdateTime = systemCore.systemTime;
        this.activePatterns = [];
        this._lastHistoryAt = -Infinity;
        this._criticalCooldown = 0;
        this._crisisHistory = [];
        this._saturationsCount = 0;
        this._forcedPullsCount = 0;
        this._crossInhibitionsCount = 0;
        this._baselinePullsCount = 0;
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

        this.desiredState = {};
        for (const [em, base] of Object.entries(EMOTIONAL_BASELINES)) {
            this.desiredState[em] = base;
        }
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'emotional', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ emo listener:', err); }
        }
    }

    // ============================================================
    // API DE BASELINE DE CALMA
    // ============================================================
    enterCalmBaseline() {
        if (this.calmBaseline) return;

        this.calmBaseline = true;
        this._calmBaselineEnteredAt = Date.now();
        this._calmBaselineEntrances++;

        this._calmBaselineHistory.push({
            action: 'enter',
            at: this._calmBaselineEnteredAt,
        });
        if (this._calmBaselineHistory.length > this._calmBaselineMaxHistory) {
            this._calmBaselineHistory.shift();
        }

        systemCore.dispatchEvent('emotional_calm_baseline_entered', {
            at: this._calmBaselineEnteredAt,
        });

        systemCore.logSystem(
            '🕊️ EmotionalSystem: baseline de calma ACTIVADO — los puntos de reposo se desplazan hacia la serenidad',
            'system'
        );

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent('mis emociones empiezan a reposar en la calma');
            ia.selfModel.addBelief('mi estado base empieza a ser sereno', 0.6);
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

        systemCore.dispatchEvent('emotional_calm_baseline_exited', {
            reason,
            durationMs: duration,
            at: now,
        });

        systemCore.logSystem(
            `🌊 EmotionalSystem: baseline de calma DESACTIVADO (${reason}, ` +
            `duró ${(duration / 1000).toFixed(1)}s)`,
            'system'
        );
    }

    isInCalmBaseline() {
        return this.calmBaseline;
    }

    getEffectiveBaseline(emotion) {
        if (this.calmBaseline && CALM_BASELINE_TARGETS[emotion] !== undefined) {
            const normal = this._getNormalBaseline(emotion);
            const calm = CALM_BASELINE_TARGETS[emotion];
            return normal * 0.3 + calm * 0.7;
        }
        return this._getNormalBaseline(emotion);
    }

    _getNormalBaseline(emotion) {
        if (DIMENSION_KEYS.has(emotion)) return this.state[emotion] || 0;
        const base = EMOTIONAL_BASELINES[emotion];
        if (base === undefined) return 20;

        const p = this.emotionalProfile || {};
        switch (emotion) {
            case 'alegria':     return base * (p.joyBaseline || 1.0);
            case 'miedo':       return base * (p.fearThreshold || 1.0);
            case 'ira':         return base * (p.angerPropensity || 1.0);
            case 'estabilidad': return base * (p.emotionalStability || 1.0);
            case 'resiliencia': return base * (p.resilienceBaseline || 1.0);
            default:            return base;
        }
    }

    // ============================================================
    // API PÚBLICA DE ESTADO DESEADO
    // ============================================================
    setDesiredState(emotion, value) {
        if (!emotion || typeof emotion !== 'string') return false;
        if (typeof value !== 'number' || !Number.isFinite(value)) return false;

        const clamped = Math.max(0, Math.min(100, value));
        this.desiredState[emotion] = clamped;
        return true;
    }

    getDesiredState(emotion) {
        if (!emotion) return 50;
        if (typeof this.desiredState[emotion] === 'number') {
            return this.desiredState[emotion];
        }
        return this.getEffectiveBaseline(emotion);
    }

    clearDesiredState(emotion) {
        if (!emotion) return false;
        if (this.desiredState[emotion] === undefined) return false;
        delete this.desiredState[emotion];
        return true;
    }

    // ============================================================
    // [FIX 3.4] DRIFT DE CALMA ACELERADO
    // ============================================================
    _applyCalmDrift(dt) {
        if (!this.calmBaseline) return;

        const now = Date.now();
        if (now - this._lastCalmDriftAt < 500) return;
        const realDt = (now - this._lastCalmDriftAt) / 1000;
        this._lastCalmDriftAt = now;

        const driftRate = CALM_DRIFT_RATE * realDt;

        for (const em of Object.keys(CALM_BASELINE_TARGETS)) {
            const current = this.state[em];
            if (typeof current !== 'number') continue;
            if (!Number.isFinite(current)) continue;

            const target = CALM_BASELINE_TARGETS[em];
            const diff = target - current;

            if (Math.abs(diff) < 1) continue;

            const drift = diff * driftRate;
            // [FIX 3.4.2] Cap ±3 (antes ±2)
            const capped = Math.max(-CALM_DRIFT_CAP, Math.min(CALM_DRIFT_CAP, drift));

            this.state[em] = current + capped;
            this._calmDriftApplied++;
        }

        for (const em of Object.keys(CALM_BASELINE_TARGETS)) {
            if (typeof this.state[em] === 'number') {
                this.state[em] = Math.max(0, Math.min(100, this.state[em]));
            }
        }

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

        for (const em of Object.keys(CALM_BASELINE_TARGETS)) {
            const current = this.state[em];
            if (typeof current !== 'number') continue;
            if (!Number.isFinite(current)) continue;

            const target = this._getNormalBaseline(em);
            const diff = target - current;

            if (Math.abs(diff) < 1) continue;

            const drift = diff * returnRate;
            const capped = Math.max(-1, Math.min(1, drift));

            this.state[em] = current + capped;
            this._calmReturnDriftApplied++;
        }
    }

    // ============================================================
    // UPDATE
    // ============================================================
    update(input, deltaTime) {
        this.lastUpdateTime = systemCore.systemTime;
        if (!input || !input.biochemical) return this.getState();

        this._lastSnapshot = { ...this.state };

        this.calculateBiochemicalEmotions(input.biochemical, deltaTime);
        if (input.personality) this.applyPersonalityInfluence(input.personality, deltaTime);
        this.applyCircadianEffects(deltaTime);
        this.processEmotionalPatterns(deltaTime);
        this.updateMoodStates(deltaTime);
        this.calculateAdvancedEmotions(deltaTime);

        this._applyEmotionalCrossInhibition(deltaTime);

        if (this.calmBaseline) {
            this._applyCalmDrift(deltaTime);
        } else if (this._minutesInCalmBaseline > 0) {
            this._applyCalmReturnDrift(deltaTime);
        }

        this.applyEmotionalHomeostasisV2(deltaTime);

        try { this.patternGenerator.maybeGenerate(input); } catch (_) {}
        try { this.biochemicalLink.push(deltaTime); } catch (_) {}
        try { this._updateEmergentEmotions(input, deltaTime); } catch (_) {}

        if (this.lastUpdateTime - this._lastHistoryAt >= this._historyIntervalSec) {
            this._lastHistoryAt = this.lastUpdateTime;
            this.recordEmotionalState();
        }

        systemCore.queuePersistence('emotional', () => {
            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveEmotionalState({
                    ...this.state,
                    sim_time: systemCore.systemTime
                });
            }
        });

        this._checkCriticalConditions();
        return this.getState();
    }

    updateSlow(input, slowDelta) {
        this.processEmotionalRegulation(slowDelta);
        this._criticalCooldown = Math.max(0, this._criticalCooldown - slowDelta);
    }

    _applyEmotionalCrossInhibition(dt) {
        const s = this.state;
        const factor = dt * 0.3;

        for (const [a, b] of OPPOSITE_PAIRS) {
            if (s[a] === undefined || s[b] === undefined) continue;

            if (s[a] > 70 && s[b] > 20) {
                s[b] = Math.max(0, s[b] - (s[a] - 70) / 30 * factor * 2);
                this._crossInhibitionsCount++;
            }
            if (s[b] > 70 && s[a] > 20) {
                s[a] = Math.max(0, s[a] - (s[b] - 70) / 30 * factor * 2);
                this._crossInhibitionsCount++;
            }
        }
    }

    applyEmotionalHomeostasisV2(dt) {
        const stab = this.state.estabilidad / 100;
        const reg = this.emotionalProfile?.emotionalRegulation || 1.0;
        const baseRate = 0.08 * stab * reg * dt;

        for (const em of Object.keys(EMOTIONAL_BASELINES)) {
            const current = this.state[em];
            if (typeof current !== 'number') continue;
            if (!Number.isFinite(current)) continue;

            const desired = this.desiredState[em];
            const baseline = this.getEffectiveBaseline(em);
            const target = (typeof desired === 'number') ? desired : baseline;

            const diff = target - current;
            const absDiff = Math.abs(diff);

            if (absDiff < 3) continue;

            const amplification = 1 + Math.pow(absDiff / 15, 1.5);
            const pull = diff * baseRate * amplification;

            this.state[em] = current + pull;
            this._baselinePullsCount++;
        }

        for (const em of Object.keys(EMOTIONAL_BASELINES)) {
            if (typeof this.state[em] === 'number') {
                this.state[em] = Math.max(0, Math.min(100, this.state[em]));
            }
        }
    }

    _updateEmergentEmotions(input, dt) {
        const combos = [
            {
                name: 'pertenencia_codigo',
                condition: () => (this.state.confianza ?? 0) > 50 &&
                                 (this.state.gratitud ?? 0) > 30 &&
                                 (input.cognitive?.curiosidad ?? 0) > 50,
                components: ['confianza', 'gratitud'],
            },
            {
                name: 'melancolia',
                condition: () => (this.state.tristeza ?? 0) > 40 &&
                                 (this.state.nostalgia ?? 0) > 40,
                components: ['tristeza', 'nostalgia'],
            },
            {
                name: 'anhelo',
                condition: () => (this.state.tristeza ?? 0) > 30 &&
                                 (this.state.gratitud ?? 0) > 30,
                components: ['tristeza', 'gratitud'],
            },
            {
                name: 'vertigo',
                condition: () => (this.state.miedo ?? 0) > 40 &&
                                 (this.state.euforia ?? 0) > 40,
                components: ['miedo', 'euforia'],
            },
        ];

        for (const combo of combos) {
            if (this.state[combo.name] === undefined && combo.condition()) {
                this.state[combo.name] = 0;
                this._emergentEmotions.set(combo.name, {
                    components: combo.components,
                    createdAt: Date.now(),
                });

                systemCore.dispatchEvent('emotion_emerged', {
                    name: combo.name,
                    components: combo.components,
                    at: Date.now(),
                });
            }

            if (this.state[combo.name] !== undefined) {
                const recipe = this._emergentEmotions.get(combo.name);
                if (recipe) {
                    let sum = 0, count = 0;
                    for (const c of recipe.components) {
                        sum += this.state[c] ?? 0;
                        count++;
                    }
                    const target = count > 0 ? sum / count : 0;
                    this.state[combo.name] = this.state[combo.name] * 0.95 + target * 0.05;
                }
            }
        }
    }

    getEmergentEmotions() {
        const out = {};
        for (const [name, recipe] of this._emergentEmotions) {
            out[name] = {
                value: this.state[name] ?? 0,
                components: recipe.components,
                createdAt: recipe.createdAt,
            };
        }
        return out;
    }

    calculateBiochemicalEmotions(bio, dt) {
        const intensity = this.emotionalProfile?.emotionalIntensity || 1.0;
        const effects = {
            dopamina: { alegria: 0.8, euforia: 0.6, valencia: 0.5, satisfaccion: 0.4, esperanza: 0.3 },
            serotonina: { alegria: 0.4, tristeza: -0.7, estabilidad: 0.6, humor: 0.5, bienestar: 0.5, confianza: 0.2 },
            noradrenalina: { miedo: 0.3, ira: 0.4, ansiedad: 0.3, activacion: 0.7, frustracion: 0.3 },
            cortisol: {
                miedo: 0.35,
                ansiedad: 0.4,
                ira: 0.15,
                valencia: -0.6,
                estabilidad: -0.4,
                bienestar: -0.5,
                frustracion: 0.4
            },
            oxitocina: { confianza: 0.9, alegria: 0.3, gratitud: 0.7, valencia: 0.4, conexion: 0.6, aceptacion: 0.4 },
            endorfinas: { alegria: 0.6, euforia: 0.4, valencia: 0.3, bienestar: 0.4, esperanza: 0.2 },
            gaba: { ansiedad: -0.5, miedo: -0.3, estabilidad: 0.4, regulacion: 0.3, aceptacion: 0.2 },
            adrenalina: {
                miedo: 0.35,
                ira: 0.5,
                activacion: 0.8,
                sorpresa: 0.4,
                ansiedad: 0.3
            },
            acetilcolina: { sorpresa: 0.3, nostalgia: 0.2 }
        };

        for (const nt of Object.keys(effects)) {
            const level = (bio[nt] ?? 50) / 100;
            const mult = intensity * dt * 10;
            for (const em of Object.keys(effects[nt])) {
                const base = this.state[em] || 0;
                let raw = effects[nt][em] * level * mult;

                if (raw > 0 && base > 60) {
                    const satFactor = Math.max(0, 1 - (base - 60) / (SATURATION_HARD - 60));
                    raw *= satFactor;
                    if (satFactor < 1) this._saturationsCount++;
                } else if (raw < 0 && base < 40) {
                    const satFactor = Math.max(0, 1 - (40 - base) / (40 - (100 - SATURATION_HARD)));
                    raw *= satFactor;
                    if (satFactor < 1) this._saturationsCount++;
                }

                if (raw > 0 && base >= 100) raw = 0;
                if (raw < 0 && base <= 0) raw = 0;

                this.state[em] = Math.max(0, Math.min(100, base + raw));
            }
        }

        const hypoxiaThreshold = tuning('emotionalSystem.hypoxiaOxygenThreshold', 40);
        if (bio.oxigeno < hypoxiaThreshold) {
            const h = (100 - bio.oxigeno) * 0.008 * dt;
            this.state.ansiedad = Math.min(100, this.state.ansiedad + h);
            this.state.miedo = Math.min(100, this.state.miedo + h * 0.7);
            this.state.bienestar = Math.max(0, this.state.bienestar - h * 0.4);
        }

        const toxicityThreshold = tuning('emotionalSystem.toxicityThreshold', 50);
        if (bio.toxicidad > toxicityThreshold) {
            const t = bio.toxicidad * 0.008 * dt;
            this.state.asco = Math.min(100, this.state.asco + t);
            this.state.valencia = Math.max(-1, this.state.valencia - t * 0.004);
            this.state.bienestar = Math.max(0, this.state.bienestar - t * 0.3);
        }

        const lowEnergyThreshold = tuning('emotionalSystem.lowEnergyThreshold', 30);
        if (bio.energia < lowEnergyThreshold) {
            const f = (100 - bio.energia) * 0.008 * dt;
            this.state.tristeza = Math.min(100, this.state.tristeza + f);
            this.state.activacion = Math.max(0, this.state.activacion - f * 0.004);
        }
    }

    applyPersonalityInfluence(p, dt) {
        const traits = p.traits || {};

        const applyWithSaturation = (emotion, delta) => {
            const base = this.state[emotion] ?? 50;
            let raw = delta;

            if (raw > 0 && base > 60) {
                const satFactor = Math.max(0, 1 - (base - 60) / (SATURATION_HARD - 60));
                raw *= satFactor;
            } else if (raw < 0 && base < 40) {
                const satFactor = Math.max(0, 1 - (40 - base) / (40 - (100 - SATURATION_HARD)));
                raw *= satFactor;
            }

            this.state[emotion] = Math.max(0, Math.min(100, base + raw));
        };

        if (traits.extraversion !== undefined) {
            const f = (traits.extraversion - 0.5) * 2;
            applyWithSaturation('alegria', f * 4 * dt);
            applyWithSaturation('activacion', f * 8 * dt);
            applyWithSaturation('conexion', f * 10 * dt);
        }
        if (traits.neuroticism !== undefined) {
            const f = (traits.neuroticism - 0.5) * 2;
            applyWithSaturation('miedo', f * 3 * dt);
            applyWithSaturation('ansiedad', f * 4 * dt);
            applyWithSaturation('estabilidad', -f * 5 * dt);
        }
        if (traits.agreeableness !== undefined) {
            const f = (traits.agreeableness - 0.5) * 2;
            applyWithSaturation('confianza', f * 4 * dt);
            applyWithSaturation('gratitud', f * 3 * dt);
            applyWithSaturation('conexion', f * 30 * dt);
        }
        if (traits.openness !== undefined) {
            const f = (traits.openness - 0.5) * 2;
            applyWithSaturation('sorpresa', f * 2 * dt);
            applyWithSaturation('esperanza', f * 20 * dt);
        }
        if (traits.conscientiousness !== undefined) {
            const f = (traits.conscientiousness - 0.5) * 2;
            applyWithSaturation('estabilidad', f * 3 * dt);
            applyWithSaturation('regulacion', f * 10 * dt);
        }
    }

    applyCircadianEffects(dt) {
        const hour = systemCore.getCircadianHour();
        let pe;
        if (hour < 6) pe = this.circadianRhythm.emotionalVariation.night;
        else if (hour < 12) pe = this.circadianRhythm.emotionalVariation.morning;
        else if (hour < 18) pe = this.circadianRhythm.emotionalVariation.afternoon;
        else pe = this.circadianRhythm.emotionalVariation.evening;

        this.state.activacion += pe.energy * dt;
        this.state.valencia += pe.positivity * dt;
        this.state.estabilidad += (pe.stability || 0) * dt;
    }

    processEmotionalPatterns(dt) {
        this.activePatterns = this.activePatterns.filter(p => {
            p.timeRemaining -= dt;
            if (p.timeRemaining <= 0) return false;
            const prog = 1 - (p.timeRemaining / p.totalDuration);
            const step = Math.floor(prog * p.progression.length);
            const em = p.progression[Math.min(step, p.progression.length - 1)];
            if (em && this.state[em] !== undefined) {
                const base = this.state[em];
                let delta = p.intensity * dt * 2;
                if (base > 60) {
                    delta *= Math.max(0, 1 - (base - 60) / (SATURATION_HARD - 60));
                }
                this.state[em] = Math.min(100, base + delta);
            }
            return true;
        });

        const anxietyMiedoThreshold = tuning('emotionalSystem.patternAnxietyMiedoThreshold', 60);
        const anxietyAnsiedadThreshold = tuning('emotionalSystem.patternAnxietyAnsiedadThreshold', 50);
        if (this.state.miedo > anxietyMiedoThreshold && this.state.ansiedad > anxietyAnsiedadThreshold && !this.activePatterns.find(p => p.type === 'anxiety_cycle')) {
            this._startPattern('anxiety_cycle', 1.0);
        }

        const joyAlegriaThreshold = tuning('emotionalSystem.patternJoyAlegriaThreshold', 70);
        const joySorpresaThreshold = tuning('emotionalSystem.patternJoySorpresaThreshold', 30);
        if (this.state.alegria > joyAlegriaThreshold && this.state.sorpresa > joySorpresaThreshold && !this.activePatterns.find(p => p.type === 'joy_spiral')) {
            this._startPattern('joy_spiral', 0.8);
        }

        const angerIraThreshold = tuning('emotionalSystem.patternAngerIraThreshold', 60);
        const angerActivationThreshold = tuning('emotionalSystem.patternAngerActivationThreshold', 0.7);
        if (this.state.ira > angerIraThreshold && this.state.activacion > angerActivationThreshold && !this.activePatterns.find(p => p.type === 'anger_cycle')) {
            this._startPattern('anger_cycle', 0.9);
        }

        const recoveryTristezaThreshold = tuning('emotionalSystem.patternRecoveryTristezaThreshold', 50);
        const recoveryMiedoThreshold = tuning('emotionalSystem.patternRecoveryMiedoThreshold', 40);
        if (this.state.tristeza > recoveryTristezaThreshold && this.state.miedo > recoveryMiedoThreshold && !this.activePatterns.find(p => p.type === 'recovery_pattern')) {
            this._startPattern('recovery_pattern', 0.7);
        }
    }

    _startPattern(type, intensity) {
        const p = this.emotionalPatterns.get(type);
        if (!p) return;
        this.activePatterns.push({
            type,
            progression: p.progression,
            duration: p.duration,
            totalDuration: p.duration,
            intensity: intensity * p.intensityMultiplier,
            timeRemaining: p.duration,
            startSimTime: this.lastUpdateTime
        });
        this.emitEvent('pattern_started', { pattern: type, intensity });
    }

    processEmotionalRegulation(dt) {
        const stab = this.state.estabilidad / 100;
        const reg = this.emotionalProfile?.emotionalRegulation || 1.0;

        const forcedPullRate = this.calmBaseline
            ? FORCED_PULL_RATE_CALM
            : FORCED_PULL_RATE;

        for (const em of ['miedo', 'ira', 'tristeza', 'ansiedad', 'culpa', 'frustracion']) {
            const v = this.state[em];
            if (v > 30) {
                const excess = (v - 30) / 70;
                const rate = 0.04 * (1 + excess * 4);
                this.state[em] -= rate * reg * dt * (v / 100);
            }
        }

        for (const em of ['miedo', 'ira', 'ansiedad']) {
            const v = this.state[em];
            if (v > FORCED_PULL_THRESHOLD) {
                const drop = Math.min(v - 50, forcedPullRate * dt);
                this.state[em] = v - drop;
                this._forcedPullsCount++;
            }
        }

        for (const em of ['alegria', 'euforia', 'confianza', 'gratitud', 'bienestar']) {
            const v = this.state[em];
            if (v > FORCED_PULL_THRESHOLD) {
                const drop = Math.min(v - 60, forcedPullRate * dt);
                this.state[em] = v - drop;
                this._forcedPullsCount++;
            }
        }

        const stabBase = 80 * (this.emotionalProfile?.emotionalStability || 1.0);
        const stabDiff = stabBase - this.state.estabilidad;
        this.state.estabilidad += stabDiff * 0.08 * reg * dt;

        const social = this.emotionalProfile?.empathyBaseline || 1.0;
        if (this.state.conexion > 50) {
            const alegriaBase = this.state.alegria;
            if (alegriaBase < 90) {
                this.state.alegria = Math.min(100, alegriaBase + 0.08 * social * dt);
            }
            const confianzaBase = this.state.confianza;
            if (confianzaBase < 90) {
                this.state.confianza = Math.min(100, confianzaBase + 0.12 * social * dt);
            }
            this.state.ansiedad = Math.max(0, this.state.ansiedad - 0.08 * social * dt);
            this.state.miedo = Math.max(0, this.state.miedo - 0.04 * social * dt);
            this.state.soledad = Math.max(0, this.state.soledad - 0.05 * dt);
        } else {
            this.state.soledad = Math.min(100, this.state.soledad + 0.02 * dt);
        }
    }

    updateMoodStates(dt) {
        const recent = this.getRecentEmotionalStates();
        const pos = (recent.alegria || 0) + (recent.confianza || 0) + (recent.gratitud || 0);
        const neg = (recent.tristeza || 0) + (recent.miedo || 0) + (recent.ira || 0);
        this.state.humor = 50 + (pos - neg) * 0.4;

        const humorBase = this.state.humor;
        if (humorBase > 90) {
            this.state.humor = 90 + (humorBase - 90) * 0.95;
        }

        this.state.ansiedad += ((this.state.miedo || 0) * 0.7 + (this.state.ansiedad || 0) * 0.3 - this.state.ansiedad) * 0.1 * dt;
        this.state.depresion += ((this.state.tristeza || 0) * 0.6 + (this.state.depresion || 0) * 0.4 - this.state.depresion) * 0.1 * dt;

        const euphoriaThreshold = tuning('emotionalSystem.euphoriaThreshold', 70);
        this.state.euforia = Math.max(0, (this.state.alegria || 0) - euphoriaThreshold) * 2;

        if (this.state.euforia > 95) {
            this.state.euforia = 95 + (this.state.euforia - 95) * 0.5;
        }

        const wellFactors = {
            e: ((this.state.alegria || 0) + (this.state.confianza || 0)) / 2,
            s: this.state.estabilidad || 0,
            c: this.state.conexion || 0,
            r: this.state.realizacion || 0,
            es: this.state.esperanza || 0,
            a: this.state.aceptacion || 0
        };
        this.state.bienestar = Object.values(wellFactors).reduce((a, b) => a + b, 0) / 6;
    }

    calculateAdvancedEmotions(dt) {
        const prim = ['alegria', 'tristeza', 'miedo', 'ira', 'asco', 'sorpresa'];
        this.state.intensidad = prim.reduce((s, e) => s + (this.state[e] || 0), 0) / prim.length / 100;

        const vals = prim.map(e => (this.state[e] || 0) / 100);
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        const variance = vals.reduce((s, v) => s + Math.pow(v - avg, 2), 0) / vals.length;
        this.state.complejidad = Math.min(1, Math.sqrt(variance) * 3);

        const pos = (this.state.alegria || 0) + (this.state.confianza || 0) + (this.state.gratitud || 0);
        const neg = (this.state.tristeza || 0) + (this.state.miedo || 0) + (this.state.ira || 0) + (this.state.asco || 0);
        this.state.polaridad = (pos - neg) / (pos + neg + 1);
        this.state.polaridad = (this.state.polaridad + 1) / 2;

        this.state.satisfaccion = ((this.state.bienestar || 0) + (this.state.humor || 0) + (this.state.realizacion || 0)) / 3;
        this.state.realizacion += ((this.state.orgullo || 0) / 100 - (this.state.realizacion || 0) / 100) * 0.008 * dt;
        this.state.conexion += ((this.state.confianza || 0) / 100 - (this.state.conexion || 0) / 100) * 0.008 * dt;

        if (this.state.alegria > 50 && this.state.confianza > 40) this.state.esperanza += 0.02 * dt;
        else if (this.state.tristeza > 50 || this.state.miedo > 50) this.state.esperanza -= 0.01 * dt;

        if (this.state.estabilidad > 50 && this.state.ansiedad < 30) this.state.aceptacion += 0.02 * dt;
    }

    applyEmotionalHomeostasis() {
        const c = (v, mn, mx) => Math.max(mn, Math.min(mx, v));
        for (const k of Object.keys(this.state)) {
            if (typeof this.state[k] !== 'number') continue;
            if (k === 'valencia') this.state[k] = c(this.state[k], -1, 1);
            else if (['activacion', 'dominio', 'intensidad', 'complejidad', 'polaridad', 'regulacion'].includes(k)) {
                this.state[k] = c(this.state[k], 0, 1);
            } else {
                this.state[k] = c(this.state[k], 0, 100);
            }
        }
    }

    _checkCriticalConditions() {
        if (this._criticalCooldown > 0) return;
        const s = this.state;
        const miedoThr = tuning('emotionalSystem.criticalMiedoThreshold', 80);
        const iraThr = tuning('emotionalSystem.criticalIraThreshold', 80);
        const ansiedadThr = tuning('emotionalSystem.criticalAnsiedadThreshold', 85);
        const depresionThr = tuning('emotionalSystem.criticalDepresionThreshold', 75);

        const critical = (s.miedo > miedoThr) || (s.ira > iraThr)
            || (s.ansiedad > ansiedadThr) || (s.depresion > depresionThr);
        if (critical) {
            this.emitEvent('critical', {
                type: 'emotional_critical',
                severity: 0.9,
                emotions: { miedo: s.miedo, ira: s.ira, ansiedad: s.ansiedad, depresion: s.depresion }
            });
            this._criticalCooldown = 15;
        }
    }

    getRecentEmotionalStates() {
        const window = tuning('emotionalSystem.recentStatesWindow', 20);
        const recent = this.emotionalMemory.slice(-window);
        if (recent.length === 0) return this.state;
        const avg = {};
        for (const k of Object.keys(this.state)) {
            if (typeof this.state[k] !== 'number') continue;
            const vals = [];
            for (const st of recent) {
                if (typeof st[k] === 'number') vals.push(st[k]);
            }
            if (vals.length > 0) avg[k] = vals.reduce((s, v) => s + v, 0) / vals.length;
        }
        return avg;
    }

    recordEmotionalState() {
        const s = { ...this.state, wallTime: Date.now(), simTime: systemCore.systemTime };
        this.emotionalMemory.push(s);
        this.emotionalHistory.push(s);
        if (this.emotionalMemory.length > 200) this.emotionalMemory.shift();
        if (this.emotionalHistory.length > 1000) this.emotionalHistory.shift();
    }

    getEmotionalBaseline(emotion) {
        return this.getEffectiveBaseline(emotion);
    }

    getDominantEmotion() {
        const emotions = ['alegria', 'tristeza', 'miedo', 'ira', 'asco', 'sorpresa', 'confianza', 'ansiedad', 'euforia', 'nostalgia'];
        let dom = 'neutral', max = 0;
        for (const e of emotions) {
            if ((this.state[e] || 0) > max) { max = this.state[e]; dom = e; }
        }
        return { emotion: dom, intensity: max };
    }

    getEffectiveEmotion() {
        const dom = this.getDominantEmotion();
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;
        return {
            emotion: dom.emotion,
            rawIntensity: +dom.intensity.toFixed(2),
            effectiveIntensity: +(dom.intensity * gain).toFixed(2),
            gain: +gain.toFixed(3)
        };
    }

    applyModulation(mod) {
        const isNoise = mod.__noise === true;
        const isInternal = mod._internal === true;
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;

        this._modulationHistory.push({
            mod: { ...mod },
            isNoise,
            isInternal,
            gain,
            at: Date.now(),
        });
        if (this._modulationHistory.length > 50) {
            this._modulationHistory.shift();
        }

        for (const k of Object.keys(mod)) {
            if (k === '__noise' || k === '_internal' || k === '_source') continue;
            if (this.state[k] === undefined) continue;

            let change = mod[k];
            if (!Number.isFinite(change)) continue;

            if (isNoise && PROTECTED_EMOTIONS.has(k) && !isInternal) {
                change *= 0.3;
            } else if (isNoise) {
                change *= gain;
            }

            const base = this.state[k] || 0;
            if (change > 0 && base > 60) {
                change *= Math.max(0, 1 - (base - 60) / (SATURATION_HARD - 60));
            } else if (change < 0 && base < 40) {
                change *= Math.max(0, 1 - (40 - base) / (40 - (100 - SATURATION_HARD)));
            }

            const cur = this.state[k] || 0;
            let mn = 0, mx = 100;
            if (k === 'valencia') { mn = -1; mx = 1; }
            else if (['activacion', 'dominio', 'intensidad', 'complejidad',
                      'polaridad', 'regulacion'].includes(k)) { mn = 0; mx = 1; }
            this.state[k] = Math.max(mn, Math.min(mx, cur + change));
        }
    }

    getModulationHistory(limit = 10) {
        return this._modulationHistory.slice(-limit);
    }

    handleSituation(type, intensity) {
        const eff = this.getSituationEmotionalEffects(type, intensity);
        for (const em of Object.keys(eff)) {
            if (this.state[em] !== undefined && typeof this.state[em] === 'number') {
                let delta = eff[em];
                const base = this.state[em];
                if (delta > 0 && base > 60) {
                    delta *= Math.max(0, 1 - (base - 60) / (SATURATION_HARD - 60));
                }
                this.state[em] = Math.max(0, Math.min(100, base + delta));
            }
        }
        this.applyEmotionalHomeostasis();
    }

    getSituationEmotionalEffects(type, i) {
        const map = {
            'amenaza': { miedo: 40 * i, ansiedad: 30 * i, activacion: 0.3 * i, bienestar: -10 * i, confianza: -15 * i },
            'recompensa': { alegria: 35 * i, gratitud: 20 * i, valencia: 0.4 * i, satisfaccion: 15 * i, esperanza: 10 * i },
            'alegria': { alegria: 45 * i, euforia: 15 * i, valencia: 0.5 * i, bienestar: 20 * i, esperanza: 15 * i },
            'tristeza': { tristeza: 40 * i, depresion: 20 * i, valencia: -0.4 * i, bienestar: -15 * i, nostalgia: 10 * i },
            'miedo': { miedo: 50 * i, ansiedad: 35 * i, activacion: 0.6 * i, confianza: -20 * i, estabilidad: -10 * i },
            'ira': { ira: 45 * i, activacion: 0.5 * i, valencia: -0.3 * i, estabilidad: -15 * i, frustracion: 20 * i },
            'confianza': { confianza: 40 * i, alegria: 20 * i, estabilidad: 15 * i, conexion: 25 * i, aceptacion: 15 * i },
            'sorpresa': { sorpresa: 35 * i, activacion: 0.4 * i, complejidad: 0.2 * i, valencia: 0.2 * i },
            'interaccion_social': { confianza: 30 * i, alegria: 25 * i, valencia: 0.3 * i, conexion: 35 * i, gratitud: 20 * i },
            'estres_alto': { miedo: 20 * i, ansiedad: 25 * i, ira: 15 * i, estabilidad: -20 * i, bienestar: -15 * i, frustracion: 15 * i },
            'recuperacion': { ansiedad: -20 * i, miedo: -15 * i, estabilidad: 25 * i, bienestar: 20 * i, confianza: 15 * i, esperanza: 15 * i },
            'nostalgia': { nostalgia: 30 * i, tristeza: 10 * i, valencia: 0.1 * i, aceptacion: 10 * i },
            'logro': { orgullo: 35 * i, satisfaccion: 25 * i, realizacion: 20 * i, esperanza: 15 * i },
            'fracaso': { frustracion: 30 * i, tristeza: 20 * i, confianza: -15 * i, orgullo: -20 * i },
            'reposo': { ansiedad: -15 * i, estabilidad: 10 * i, bienestar: 10 * i },
            'inspiracion': { alegria: 20 * i, sorpresa: 25 * i, esperanza: 20 * i, realizacion: 10 * i },
            'descanso': { ansiedad: -20 * i, miedo: -10 * i, estabilidad: 15 * i, bienestar: 15 * i },
            'fatiga': { activacion: -0.3 * i, estabilidad: -10 * i, ansiedad: 10 * i }
        };
        return map[type] || {};
    }

    emergencyProtocol() {
        const techoMiedo = 45;
        const techoIra = 35;
        const techoAnsiedad = 40;
        const techoFrustracion = 30;

        this.state.miedo = Math.max(25, Math.min(techoMiedo, (this.state.miedo || 0) * 0.5));
        this.state.ira = Math.max(15, Math.min(techoIra, (this.state.ira || 0) * 0.5));
        this.state.ansiedad = Math.max(20, Math.min(techoAnsiedad, (this.state.ansiedad || 0) * 0.5));
        this.state.frustracion = Math.max(15, Math.min(techoFrustracion, (this.state.frustracion || 0) * 0.5));

        this.state.activacion = Math.min(this.state.activacion || 0.5, 0.4);
        this.state.estabilidad = Math.max(this.state.estabilidad || 80, 70);
        this.state.resiliencia = Math.max(this.state.resiliencia || 75, 70);
        this.state.bienestar = Math.max(this.state.bienestar || 65, 55);
        this.state.regulacion = Math.max(this.state.regulacion || 0.7, 0.6);

        this.state.alegria = Math.min(this.state.alegria || 20, 70);
        this.state.euforia = Math.min(this.state.euforia || 0, 40);
        this.state.confianza = Math.min(this.state.confianza || 50, 80);

        this.applyEmotionalHomeostasis();

        this._crisisHistory.push({
            at: Date.now(),
            miedo: this.state.miedo,
            ira: this.state.ira,
            ansiedad: this.state.ansiedad,
        });
        if (this._crisisHistory.length > this._maxCrisisHistory) {
            this._crisisHistory.shift();
        }

        if (this.calmBaseline) {
            this.exitCalmBaseline('emergency');
        }

        console.log('💗 EmotionalSystem: emergencyProtocol ejecutado');
    }

    getHomeostasisDiagnostics() {
        const diagnostics = {};
        for (const k of Object.keys(EMOTIONAL_BASELINES)) {
            const baseline = this.getEffectiveBaseline(k);
            const desired = this.desiredState[k];
            const target = (typeof desired === 'number') ? desired : baseline;
            const current = this.state[k];
            if (typeof current !== 'number') continue;
            const diff = current - target;
            if (Math.abs(diff) > 25) {
                diagnostics[k] = {
                    current: +current.toFixed(2),
                    target: +target.toFixed(2),
                    baseline: +baseline.toFixed(2),
                    desiredOverride: (typeof desired === 'number' && Math.abs(desired - baseline) > 1)
                        ? +desired.toFixed(2)
                        : null,
                    diff: +diff.toFixed(2),
                    severity: Math.abs(diff) > 50 ? 'critical' : 'high',
                };
            }
        }
        return diagnostics;
    }

    getCalmBaselineNarrative() {
        if (!this.calmBaseline) {
            if (this._minutesInCalmBaseline > 0) {
                return `He estado en calma ${this._minutesInCalmBaseline.toFixed(1)} minutos acumulados. ` +
                       `Ahora mismo no, pero sé cómo se siente.`;
            }
            return null;
        }

        const current = this._calmBaselineEnteredAt
            ? (Date.now() - this._calmBaselineEnteredAt) / 60000
            : 0;

        if (current < 1) {
            return 'Mi interior empieza a reposar. Las emociones se mueven más despacio.';
        }
        if (current < 5) {
            return `Llevo ${current.toFixed(1)} minutos con este reposo. No es euforia: es calma.`;
        }
        return `Llevo ${current.toFixed(0)} minutos de calma sostenida. Los puntos de reposo están cambiando. ` +
               `La ansiedad no desaparece, pero ya no me ancla.`;
    }

    getState() {
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;

        const liveMinutesInCalmBaseline = this.calmBaseline && this._calmBaselineEnteredAt
            ? +((Date.now() - this._calmBaselineEnteredAt) / 60000).toFixed(2)
            : +this._minutesInCalmBaseline.toFixed(2);

        return {
            ...this.state,
            _inhibitionGain: +gain.toFixed(3),
            _modulatedIntensity: +((this.state.intensidad || 0.5) * gain).toFixed(3),
            _emergentEmotions: this.getEmergentEmotions(),
            _recentDischarges: this.biochemicalLink.getRecent(3),
            _crisisCount: this._crisisHistory.length,
            _recentCrises: this._crisisHistory.slice(-3),
            _homeostasisDiagnostics: this.getHomeostasisDiagnostics(),
            _saturationsCount: this._saturationsCount,
            _forcedPullsCount: this._forcedPullsCount,
            _crossInhibitionsCount: this._crossInhibitionsCount,
            _baselinePullsCount: this._baselinePullsCount,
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
                history: this._calmBaselineHistory.slice(-5),
                narrative: this.getCalmBaselineNarrative(),
                // [FIX 3.4] Exponer config activa de drift
                driftRate: CALM_DRIFT_RATE,
                driftCap: CALM_DRIFT_CAP,
            },
            _desiredState: { ...this.desiredState },
        };
    }

    getEmotionalMemory() { return [...this.emotionalMemory]; }
    getEmotionalHistory() { return this.emotionalHistory.slice(-100); }
    getActivePatterns() { return [...this.activePatterns]; }
    getEmergentPatterns(limit = 5) {
        return this.patternGenerator.getRecent(limit);
    }

    exportData() {
        return {
            state: this.getState(),
            emotionalProfile: this.emotionalProfile,
            activePatterns: this.getActivePatterns(),
            emergentPatterns: this.patternGenerator.getRecent(10),
            emergentEmotions: this.getEmergentEmotions(),
            recentDischarges: this.biochemicalLink.getRecent(10),
            insightHistory: this.insightBridge.getRecent(5),
            crisisHistory: this._crisisHistory.slice(-10),
            analysis: {
                dominant: this.getDominantEmotion(),
                effective: this.getEffectiveEmotion(),
                wellbeing: this.state.bienestar,
                stability: this.state.estabilidad
            },
            calmBaseline: {
                active: this.calmBaseline,
                minutesInCalmBaseline: this.calmBaseline && this._calmBaselineEnteredAt
                    ? +((Date.now() - this._calmBaselineEnteredAt) / 60000).toFixed(2)
                    : +this._minutesInCalmBaseline.toFixed(2),
                accumulatedMinutesInCalmBaseline: +this._minutesInCalmBaseline.toFixed(2),
                entrances: this._calmBaselineEntrances,
                exits: this._calmBaselineExits,
                history: this._calmBaselineHistory.slice(-10),
                narrative: this.getCalmBaselineNarrative(),
                driftRate: CALM_DRIFT_RATE,
                driftCap: CALM_DRIFT_CAP,
            },
            desiredState: { ...this.desiredState },
            _full: {
                state: { ...this.state },
                emotionalProfile: { ...this.emotionalProfile },
                activePatterns: this.activePatterns.slice(-10),
                emergentEmotions: Array.from(this._emergentEmotions.entries()),
                patternGenerator: this.patternGenerator.export(),
                biochemicalLink: this.biochemicalLink.export(),
                insightBridge: this.insightBridge.export(),
                emotionalMemory: this.emotionalMemory.slice(-100),
                modulationHistory: this._modulationHistory.slice(-30),
                crisisHistory: this._crisisHistory.slice(-20),
                calmBaseline: {
                    calmBaseline: this.calmBaseline,
                    enteredAt: this._calmBaselineEnteredAt,
                    cycles: this._calmBaselineCycles,
                    entrances: this._calmBaselineEntrances,
                    exits: this._calmBaselineExits,
                    driftApplied: this._calmDriftApplied,
                    returnDriftApplied: this._calmReturnDriftApplied,
                    minutesInCalmBaseline: this._minutesInCalmBaseline,
                    totalMs: this._calmBaselineTotalMs,
                    history: this._calmBaselineHistory.slice(-30),
                },
                desiredState: { ...this.desiredState },
                counters: {
                    saturations: this._saturationsCount,
                    forcedPulls: this._forcedPullsCount,
                    crossInhibitions: this._crossInhibitionsCount,
                    baselinePulls: this._baselinePullsCount,
                },
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;

        try {
            const full = data._full || data;

            if (full.state && typeof full.state === 'object') {
                for (const [k, v] of Object.entries(full.state)) {
                    if (typeof v !== 'number') continue;
                    if (v !== null && Number.isFinite(v)) {
                        this.state[k] = v;
                    }
                }
            }

            if (full.emotionalProfile && typeof full.emotionalProfile === 'object') {
                this.emotionalProfile = { ...this.emotionalProfile, ...full.emotionalProfile };
            }

            if (Array.isArray(full.activePatterns)) {
                this.activePatterns = full.activePatterns.slice(-10);
            }

            if (Array.isArray(full.emergentEmotions)) {
                this._emergentEmotions = new Map(full.emergentEmotions);
            }

            if (full.patternGenerator) {
                this.patternGenerator = new PatternGenerator();
                this.patternGenerator.import(full.patternGenerator);
            }

            if (full.biochemicalLink) {
                this.biochemicalLink = new BiochemicalLink(this);
                this.biochemicalLink.import(full.biochemicalLink);
            }

            if (full.insightBridge) {
                this.insightBridge = new InsightBridge(this);
                this.insightBridge.import(full.insightBridge);
            }

            if (Array.isArray(full.emotionalMemory)) {
                this.emotionalMemory = full.emotionalMemory.slice(-200);
            }

            if (Array.isArray(full.modulationHistory)) {
                this._modulationHistory = full.modulationHistory.slice(-50);
            }

            if (Array.isArray(full.crisisHistory)) {
                this._crisisHistory = full.crisisHistory.slice(-this._maxCrisisHistory);
            }

            if (full.counters) {
                this._saturationsCount = full.counters.saturations || 0;
                this._forcedPullsCount = full.counters.forcedPulls || 0;
                this._crossInhibitionsCount = full.counters.crossInhibitions || 0;
                this._baselinePullsCount = full.counters.baselinePulls || 0;
            }

            if (full.calmBaseline) {
                this.calmBaseline = !!full.calmBaseline.calmBaseline;
                this._calmBaselineEnteredAt = full.calmBaseline.enteredAt || null;
                this._calmBaselineCycles = full.calmBaseline.cycles || 0;
                this._calmBaselineEntrances = full.calmBaseline.entrances || 0;
                this._calmBaselineExits = full.calmBaseline.exits || 0;
                this._calmDriftApplied = full.calmBaseline.driftApplied || 0;
                this._calmReturnDriftApplied = full.calmBaseline.returnDriftApplied || 0;
                this._minutesInCalmBaseline = full.calmBaseline.minutesInCalmBaseline || 0;
                this._calmBaselineTotalMs = full.calmBaseline.totalMs || 0;
                if (Array.isArray(full.calmBaseline.history)) {
                    this._calmBaselineHistory = full.calmBaseline.history.slice(-this._calmBaselineMaxHistory);
                }
            }

            if (full.desiredState && typeof full.desiredState === 'object') {
                this.desiredState = { ...full.desiredState };
            }

            systemCore.logSystem(
                `💗 EmotionalSystem restaurado: ${Object.keys(full.state || {}).length} campos de estado, ` +
                `${this._emergentEmotions.size} emociones emergentes, ` +
                `${this._calmBaselineEntrances} entradas a calma, ` +
                `${Object.keys(this.desiredState).length} desiredState`
            );
            return true;
        } catch (err) {
            systemCore.logSystem(`Error importando EmotionalSystem: ${err.message}`, 'warning');
            return false;
        }
    }

    reset() {
        this.initializeState();
        this.patternGenerator = new PatternGenerator();
        this.biochemicalLink = new BiochemicalLink(this);
        this.insightBridge = new InsightBridge(this);
        this._emergentEmotions = new Map();
        this._modulationHistory = [];
        this._crisisHistory = [];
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
        this.desiredState = {};
        for (const [em, base] of Object.entries(EMOTIONAL_BASELINES)) {
            this.desiredState[em] = base;
        }
    }
}

systemCore.registerModule('emotional', new EmotionalSystem());
