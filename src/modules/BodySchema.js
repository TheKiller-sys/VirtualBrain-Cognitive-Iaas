// src/modules/BodySchema.js
// V5.1 — BodySchema: da localización a los estados internos.
// + adaptive tuning.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const REGIONS = Object.freeze([
    'head', 'throat', 'chest', 'stomach',
    'arms', 'hands', 'legs', 'back', 'skin',
]);

const REGION_LABELS = Object.freeze({
    head: 'la cabeza', throat: 'la garganta', chest: 'el pecho',
    stomach: 'el estómago', arms: 'los brazos', hands: 'las manos',
    legs: 'las piernas', back: 'la espalda', skin: 'la piel',
});

const BIO_TO_BODY = Object.freeze({
    cortisol: {
        chest: { tension: 0.5, weight: 0.3 },
        back: { tension: 0.4 },
        throat: { tightness: 0.3 },
        threshold: 40, scale: 0.8,
    },
    adrenalina: {
        hands: { tingling: 0.5, tension: 0.4 },
        legs: { tension: 0.4 },
        skin: { tingling: 0.3 },
        threshold: 20, scale: 1.2,
    },
    noradrenalina: {
        head: { activation: 0.4 },
        chest: { activation: 0.3 },
        hands: { activation: 0.3 },
        threshold: 50, scale: 0.6,
    },
    dopamina: {
        skin: { warmth: 0.3, tingling: 0.2 },
        head: { lightness: 0.2 },
        chest: { opening: 0.2 },
        threshold: 55, scale: 0.6,
    },
    oxitocina: {
        chest: { warmth: 0.4, opening: 0.3 },
        skin: { warmth: 0.3 },
        throat: { release: 0.2 },
        threshold: 40, scale: 0.6,
    },
    toxicidad: {
        stomach: { queasy: 0.5 },
        head: { fog: 0.3 },
        threshold: 30, scale: 0.7,
    },
    energia: {
        legs: { heaviness: 0.4 },
        arms: { heaviness: 0.3 },
        head: { heaviness: 0.2 },
        threshold: 60, scale: 0.6, inverse: true,
    },
    oxigeno: {
        head: { lightness: 0.3 },
        chest: { opening: 0.3 },
        threshold: 80, scale: 0.4,
    },
    gaba: {
        head: { calm: 0.3 },
        chest: { release: 0.3 },
        stomach: { calm: 0.3 },
        threshold: 50, scale: 0.4,
    },
});

const EMO_TO_BODY = Object.freeze({
    alegria: {
        chest: { opening: 0.5, warmth: 0.3 },
        skin: { warmth: 0.3, tingling: 0.2 },
        head: { lightness: 0.3 },
    },
    tristeza: {
        chest: { weight: 0.6, tightness: 0.3 },
        throat: { tightness: 0.4 },
        head: { heaviness: 0.4 },
        skin: { cold: 0.2 },
    },
    miedo: {
        stomach: { cold: 0.5, knot: 0.4 },
        hands: { cold: 0.4, tingling: 0.3 },
        throat: { tightness: 0.5 },
        chest: { tightness: 0.3 },
    },
    ira: {
        head: { heat: 0.6, tension: 0.3 },
        chest: { heat: 0.5, tightness: 0.4 },
        hands: { tension: 0.5, heat: 0.3 },
    },
    ansiedad: {
        chest: { tightness: 0.6, flutter: 0.4 },
        stomach: { tightness: 0.5, knot: 0.3 },
        head: { spinning: 0.3 },
        hands: { tingling: 0.3 },
    },
    confianza: {
        chest: { opening: 0.4, warmth: 0.3 },
        back: { straight: 0.4 },
    },
    sorpresa: {
        head: { uplift: 0.3, activation: 0.2 },
        skin: { tingling: 0.2 },
    },
    nostalgia: {
        chest: { weight: 0.3, warmth: 0.3 },
        throat: { tightness: 0.2 },
    },
    culpa: {
        chest: { weight: 0.4, tightness: 0.3 },
        stomach: { knot: 0.3 },
    },
    euforia: {
        head: { lightness: 0.5 },
        chest: { opening: 0.5 },
        skin: { tingling: 0.4, warmth: 0.3 },
    },
});

class Region {
    constructor(name) {
        this.name = name;
        this.label = REGION_LABELS[name] || name;
        this.state = {
            tension: 0, temperature: 0, weight: 0, opening: 0,
            tingling: 0, heat: 0, cold: 0, tightness: 0, activation: 0,
            heaviness: 0, lightness: 0, knot: 0, flutter: 0, queasy: 0,
            calm: 0, release: 0, warmth: 0, straight: 0, uplift: 0,
            fog: 0, spinning: 0,
        };
        this.memory = [];
        this._lastRecordAt = 0;
    }

    get maxMemory() {
        return tuning('bodySchema.maxMemoryPerRegion', 100);
    }

    applySensation(key, amount) {
        if (this.state[key] === undefined) return;
        this.state[key] = Math.max(-1, Math.min(1,
            this.state[key] * 0.9 + amount * 0.1));
    }

    decay(dt) {
        const factor = tuning('bodySchema.decayFactor', 0.98);
        const minThreshold = tuning('bodySchema.minSensationThreshold', 0.01);
        for (const key of Object.keys(this.state)) {
            this.state[key] *= Math.pow(factor, dt);
            if (Math.abs(this.state[key]) < minThreshold) this.state[key] = 0;
        }
    }

    getIntensity() {
        let sum = 0, count = 0;
        for (const v of Object.values(this.state)) {
            sum += Math.abs(v);
            count++;
        }
        return count > 0 ? sum / count : 0;
    }

    getDominantSensation() {
        let max = 0, key = null;
        for (const [k, v] of Object.entries(this.state)) {
            if (Math.abs(v) > max) { max = Math.abs(v); key = k; }
        }
        return key ? { key, value: this.state[key], intensity: max } : null;
    }

    describe() {
        const dom = this.getDominantSensation();
        const minI = tuning('bodySchema.describeMinIntensity', 0.15);
        if (!dom || dom.intensity < minI) return null;
        const descriptions = {
            tension: 'tenso', tightness: 'apretado', weight: 'pesado',
            opening: 'abierto', tingling: 'hormigueando', heat: 'caliente',
            cold: 'frío', heaviness: 'pesado', lightness: 'ligero',
            knot: 'anudado', flutter: 'agitado', queasy: 'revuelto',
            calm: 'en calma', release: 'soltándose', warmth: 'cálido',
            straight: 'erguido', uplift: 'elevado', fog: 'nublado',
            spinning: 'girando', activation: 'activado',
        };
        const desc = descriptions[dom.key] || dom.key;
        return { region: this.name, label: this.label, quality: dom.key, description: desc, intensity: dom.intensity };
    }

    recordState() {
        const now = Date.now();
        const interval = tuning('bodySchema.recordIntervalMs', 60000);
        if (now - this._lastRecordAt < interval) return;
        this._lastRecordAt = now;
        const snapshot = { at: now, state: { ...this.state }, intensity: this.getIntensity() };
        this.memory.push(snapshot);
        if (this.memory.length > this.maxMemory) this.memory.shift();
    }

    reset() {
        for (const key of Object.keys(this.state)) this.state[key] = 0;
        this.memory = [];
    }

    toJSON() {
        return {
            name: this.name, label: this.label,
            intensity: +this.getIntensity().toFixed(3),
            dominant: this.getDominantSensation(),
            description: this.describe(),
            state: { ...this.state },
            memorySize: this.memory.length,
        };
    }
}

export class BodySchema {
    constructor() {
        this.regions = new Map();
        for (const name of REGIONS) this.regions.set(name, new Region(name));

        this.posture = 'neutral';
        this.overallTension = 0;
        this.overallWarmth = 0;
        this.overallHeaviness = 0;

        this.sensationsHistory = [];
        this.maxSensationsHistory = 200;

        this._lastUpdateDecayAt = 0;
        this.config = {};
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        systemCore.logSystem('🫀 BodySchema inicializado — los estados tienen lugar');
    }

    getRegion(name) { return this.regions.get(name); }

    update(input, deltaTime) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};

        const bioThreshold = tuning('bodySchema.sensationThreshold', 0.05);
        const emotionThreshold = tuning('bodySchema.emotionIntensityThreshold', 0.15);

        for (const [bioKey, mapping] of Object.entries(BIO_TO_BODY)) {
            const value = bio[bioKey] ?? 50;
            let normalized = (value - mapping.threshold) / 100;
            if (mapping.inverse) normalized = -normalized;
            if (Math.abs(normalized) < bioThreshold) continue;

            for (const [regionName, effects] of Object.entries(mapping)) {
                if (regionName === 'threshold' || regionName === 'scale' || regionName === 'inverse') continue;
                const region = this.regions.get(regionName);
                if (!region) continue;
                for (const [effect, weight] of Object.entries(effects)) {
                    const amount = normalized * mapping.scale * weight;
                    region.applySensation(effect, amount);
                }
            }
        }

        for (const [emoKey, mapping] of Object.entries(EMO_TO_BODY)) {
            const intensity = (emo[emoKey] ?? 0) / 100;
            if (intensity < emotionThreshold) continue;

            for (const [regionName, effects] of Object.entries(mapping)) {
                const region = this.regions.get(regionName);
                if (!region) continue;
                for (const [effect, weight] of Object.entries(effects)) {
                    const amount = intensity * weight;
                    region.applySensation(effect, amount);
                }
            }
        }

        for (const region of this.regions.values()) {
            region.decay(deltaTime);
            region.recordState();
        }

        this._computeOverallState();
        this._updatePosture();

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _computeOverallState() {
        let tension = 0, warmth = 0, heaviness = 0, count = 0;
        for (const region of this.regions.values()) {
            tension += region.state.tension + region.state.tightness;
            warmth += region.state.warmth + region.state.heat - region.state.cold;
            heaviness += region.state.weight + region.state.heaviness;
            count++;
        }
        if (count > 0) {
            this.overallTension = Math.max(0, Math.min(1, tension / count));
            this.overallWarmth = Math.max(-1, Math.min(1, warmth / count));
            this.overallHeaviness = Math.max(0, Math.min(1, heaviness / count));
        }
    }

    _updatePosture() {
        const back = this.regions.get('back');
        const chest = this.regions.get('chest');
        const head = this.regions.get('head');

        const straightT = tuning('bodySchema.postureStraightThreshold', 0.3);
        const openingT = tuning('bodySchema.postureOpeningThreshold', 0.4);
        const tensionT = tuning('bodySchema.postureTensionThreshold', 0.4);
        const heavinessT = tuning('bodySchema.postureHeavinessThreshold', 0.4);
        const guardedT = tuning('bodySchema.postureGuardedThreshold', 0.4);

        if (back.state.straight > straightT || chest.state.opening > openingT) {
            this.posture = 'upright';
        } else if (back.state.tension > tensionT || head.state.heaviness > heavinessT) {
            this.posture = 'slouched';
        } else if (chest.state.tightness > guardedT) {
            this.posture = 'guarded';
        } else {
            this.posture = 'neutral';
        }
    }

    recordSensation({ region, quality, intensity, source }) {
        const entry = {
            region, quality, intensity, source,
            at: Date.now(),
        };
        this.sensationsHistory.push(entry);
        if (this.sensationsHistory.length > this.maxSensationsHistory) {
            this.sensationsHistory.shift();
        }
    }

    getSensationSummary() {
        const active = [];
        const minI = tuning('bodySchema.describeMinIntensity', 0.15);
        for (const region of this.regions.values()) {
            const desc = region.describe();
            if (desc && desc.intensity > minI) active.push(desc);
        }
        active.sort((a, b) => b.intensity - a.intensity);
        return active.slice(0, 4);
    }

    getFeelingNarrative() {
        const active = this.getSensationSummary();
        if (active.length === 0) return 'No siento nada particular en el cuerpo.';

        const parts = [];
        for (const s of active) {
            parts.push(`${s.label} ${s.description}`);
        }
        return `Siento ${parts.join(', ')}.`;
    }

    getPostureNarrative() {
        const postureText = {
            upright: 'Estoy erguido.',
            slouched: 'Estoy encorvado.',
            guarded: 'Estoy en guardia.',
            neutral: 'Estoy relajado.',
        };
        return postureText[this.posture] || postureText.neutral;
    }

    query(feeling) {
        const results = [];
        for (const region of this.regions.values()) {
            if (region.state[feeling] && Math.abs(region.state[feeling]) > 0.1) {
                results.push({ region: region.name, label: region.label, intensity: region.state[feeling] });
            }
        }
        return results.sort((a, b) => Math.abs(b.intensity) - Math.abs(a.intensity));
    }

    applyModulation(mod) {
        if (!mod || !mod._bodySensation) return false;
        const { region, quality, intensity } = mod._bodySensation;
        const r = this.regions.get(region);
        if (r) r.applySensation(quality, intensity);
        return true;
    }

    handleSituation(type, intensity) {
        const mappings = {
            'lesion': { back: { tension: 0.6 }, legs: { heaviness: 0.5 } },
            'amenaza': { chest: { tightness: 0.5 }, hands: { tingling: 0.4 } },
            'recompensa': { chest: { opening: 0.4, warmth: 0.3 } },
            'descanso': { head: { calm: 0.4 }, chest: { release: 0.4 } },
            'fatiga': { legs: { heaviness: 0.5 }, head: { heaviness: 0.4 } },
        };
        const mapping = mappings[type];
        if (!mapping) return;
        for (const [regionName, effects] of Object.entries(mapping)) {
            const region = this.regions.get(regionName);
            if (!region) continue;
            for (const [quality, weight] of Object.entries(effects)) {
                region.applySensation(quality, weight * intensity);
            }
        }
    }

    emergencyProtocol() {
        for (const region of this.regions.values()) {
            region.applySensation('tension', 0.6);
            region.applySensation('activation', 0.5);
        }
    }

    reset() {
        for (const region of this.regions.values()) region.reset();
        this.sensationsHistory = [];
        this.posture = 'neutral';
    }

    getState() {
        return {
            posture: this.posture,
            overallTension: +this.overallTension.toFixed(3),
            overallWarmth: +this.overallWarmth.toFixed(3),
            overallHeaviness: +this.overallHeaviness.toFixed(3),
            activeSensations: this.getSensationSummary(),
            feelingNarrative: this.getFeelingNarrative(),
            postureNarrative: this.getPostureNarrative(),
            regionStates: Array.from(this.regions.values())
                .map(r => r.toJSON())
                .filter(r => r.intensity > 0.1),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allRegions: Array.from(this.regions.values()).map(r => r.toJSON()),
            sensationsHistory: this.sensationsHistory.slice(-30),
        };
    }
}

systemCore.registerModule('bodySchema', new BodySchema());
