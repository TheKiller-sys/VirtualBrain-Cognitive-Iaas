// src/modules/PersonalitySystem.js
// V5.0 — PersonalitySystem con APRENDIZAJE SOSTENIDO.
//
// CAMBIOS V5.0:
//  - TraitNetwork.export() / import(): restaura la red completa de rasgos
//    con sus historiales.
//  - EmotionalSculptor.export() / import(): restaura las huellas emocionales
//    que han esculpido la personalidad.
//  - DevelopmentChronicle.export() / import(): restaura los hitos alcanzados.
//  - PersonalitySystem.importData() restaura TODO el estado aprendido.
//  - Los rasgos esculpidos por meses de experiencia sobreviven al reinicio.
//
// CAMBIOS V4.9 (conservados): red de rasgos, huellas narrativas,
// matriz bidireccional, hitos, restauración post-emergencia.

import { systemCore } from '../core/SystemCore.js';
import { NeuroDevelopment } from './NeuroDevelopment.js';

// ============================================================
// TRAIT NETWORK — Red de sub-rasgos acoplados
// ============================================================

class TraitNetwork {
    constructor() {
        this.traits = new Map();
        this.couplings = new Map();
        this.maxHistory = 100;
    }

    add(name, value, { root = false } = {}) {
        this.traits.set(name, {
            value,
            root,
            history: [{ at: Date.now(), value }],
        });
    }

    couple(source, target, weight) {
        if (!this.couplings.has(source)) {
            this.couplings.set(source, new Map());
        }
        this.couplings.get(source).set(target, weight);
    }

    get(name) {
        return this.traits.get(name)?.value ?? 0.5;
    }

    set(name, value) {
        const node = this.traits.get(name);
        if (!node) return;
        node.value = Math.max(0, Math.min(1, value));
        node.history.push({ at: Date.now(), value: node.value });
        if (node.history.length > this.maxHistory) node.history.shift();
    }

    propagate(dt = 1.0) {
        const deltas = new Map();

        for (const [source, targets] of this.couplings) {
            const sourceNode = this.traits.get(source);
            if (!sourceNode) continue;

            const intensity = (sourceNode.value - 0.5) * 2;

            for (const [target, weight] of targets) {
                const targetNode = this.traits.get(target);
                if (!targetNode) continue;
                const delta = intensity * weight * dt * 0.05;
                deltas.set(target, (deltas.get(target) || 0) + delta);
            }
        }

        for (const [name, delta] of deltas) {
            const node = this.traits.get(name);
            if (!node) continue;
            node.value = Math.max(0.05, Math.min(0.95, node.value + delta));
        }
    }

    getAutobiography() {
        const out = {};
        for (const [name, node] of this.traits) {
            out[name] = {
                current: node.value,
                first: node.history[0]?.value ?? node.value,
                volatility: this._volatility(node.history),
                samples: node.history.length,
            };
        }
        return out;
    }

    _volatility(history) {
        if (history.length < 2) return 0;
        let sum = 0;
        for (let i = 1; i < history.length; i++) {
            sum += Math.abs(history[i].value - history[i - 1].value);
        }
        return sum / (history.length - 1);
    }

    export() {
        return {
            traits: Object.fromEntries(
                Array.from(this.traits.entries()).map(([k, v]) => [k, {
                    value: v.value,
                    root: v.root,
                    history: v.history.slice(-30),
                }])
            ),
            couplings: Array.from(this.couplings.entries())
                .map(([src, targets]) => [src, Array.from(targets.entries())]),
        };
    }

    import(data) {
        if (!data) return false;
        try {
            if (data.traits && typeof data.traits === 'object') {
                for (const [name, node] of Object.entries(data.traits)) {
                    this.traits.set(name, {
                        value: node.value ?? 0.5,
                        root: node.root ?? false,
                        history: node.history || [{ at: Date.now(), value: node.value ?? 0.5 }],
                    });
                }
            }
            if (Array.isArray(data.couplings)) {
                for (const [src, targets] of data.couplings) {
                    if (!this.couplings.has(src)) this.couplings.set(src, new Map());
                    const targetMap = this.couplings.get(src);
                    for (const [tgt, w] of targets) {
                        targetMap.set(tgt, w);
                    }
                }
            }
            return true;
        } catch (_) {
            return false;
        }
    }
}

// ============================================================
// EMOTIONAL SCULPTOR — Huellas emocionales narrativas
// ============================================================

class EmotionalSculptor {
    constructor(traitNetwork) {
        this.network = traitNetwork;
        this.imprints = [];
        this.maxImprints = 500;
    }

    sculpt(emotion, intensity, cause, dt = 1) {
        if (intensity < 0.5) return;

        const changes = this._changesFor(emotion, intensity);
        for (const [trait, delta] of Object.entries(changes)) {
            const current = this.network.get(trait);
            this.network.set(trait, current + delta * dt);
        }

        const imprint = {
            emotion,
            cause: cause || null,
            intensity,
            changes,
            at: Date.now(),
        };

        const now = Date.now();
        const recentSimilar = this.imprints.find(i =>
            i.emotion === emotion &&
            i.cause === cause &&
            (now - i.at) < 60000
        );

        if (recentSimilar) {
            recentSimilar.intensity = Math.min(1, recentSimilar.intensity + intensity * 0.5);
            recentSimilar.count = (recentSimilar.count || 1) + 1;
            recentSimilar.lastAt = now;
        } else {
            imprint.count = 1;
            imprint.lastAt = now;
            this.imprints.push(imprint);
            if (this.imprints.length > this.maxImprints) {
                this.imprints.shift();
            }

            if (intensity > 0.85) {
                systemCore.dispatchEvent('personality_imprint', {
                    emotion,
                    cause,
                    intensity,
                    at: now,
                });
            }
        }
    }

    _changesFor(emotion, intensity) {
        const map = {
            alegria:       { extraversion: +0.05, agreeableness: +0.03, openness: +0.02 },
            tristeza:      { neuroticism: +0.05, extraversion: -0.03, openness: -0.02 },
            miedo:         { neuroticism: +0.08, openness: -0.03, conscientiousness: +0.02 },
            ira:           { agreeableness: -0.05, neuroticism: +0.03 },
            confianza:     { agreeableness: +0.04, neuroticism: -0.03, extraversion: +0.02 },
            sorpresa:      { openness: +0.04, conscientiousness: -0.01 },
            gratitud:      { agreeableness: +0.05, extraversion: +0.02 },
            nostalgia:     { openness: +0.02, neuroticism: +0.02 },
            ansiedad:      { neuroticism: +0.06, conscientiousness: +0.02 },
            euforia:       { extraversion: +0.06, openness: +0.04, conscientiousness: -0.03 },
            melancolia:    { openness: +0.03, neuroticism: +0.02 },
            pertenencia_codigo: { agreeableness: +0.04, openness: +0.05, conscientiousness: +0.02 },
        };
        const base = map[emotion] || {};
        const scaled = {};
        for (const [k, v] of Object.entries(base)) {
            scaled[k] = v * intensity;
        }
        return scaled;
    }

    getRecent(limit = 10) {
        return this.imprints.slice(-limit);
    }

    getByCause(cause, limit = 10) {
        return this.imprints
            .filter(i => i.cause === cause)
            .slice(-limit);
    }

    getAutobiography() {
        const byCause = new Map();
        for (const i of this.imprints) {
            if (!i.cause) continue;
            const existing = byCause.get(i.cause) || {
                count: 0,
                totalIntensity: 0,
                emotions: new Set(),
            };
            existing.count += i.count || 1;
            existing.totalIntensity += i.intensity;
            existing.emotions.add(i.emotion);
            byCause.set(i.cause, existing);
        }

        return {
            total: this.imprints.length,
            topCauses: Array.from(byCause.entries())
                .sort((a, b) => b[1].count - a[1].count)
                .slice(0, 10)
                .map(([cause, data]) => ({
                    cause,
                    count: data.count,
                    totalIntensity: +data.totalIntensity.toFixed(2),
                    emotions: [...data.emotions],
                })),
        };
    }

    export() {
        return {
            imprints: this.imprints.slice(-300).map(i => ({
                emotion: i.emotion,
                cause: i.cause,
                intensity: i.intensity,
                changes: i.changes,
                at: i.at,
                count: i.count,
                lastAt: i.lastAt,
            })),
        };
    }

    import(data) {
        if (!data || !Array.isArray(data.imprints)) return false;
        try {
            this.imprints = data.imprints.slice(-this.maxImprints);
            return true;
        } catch (_) {
            return false;
        }
    }
}

// ============================================================
// DEVELOPMENT CHRONICLE — Hitos de desarrollo
// ============================================================

class DevelopmentChronicle {
    constructor() {
        this.milestones = [];
        this.phases = [];
    }

    check(currentDevelopment) {
        // Thresholds calibrados para neurociencia real (consolidación lenta)
        const milestones = [
            { name: 'despertar',           threshold: 0.35, description: 'Mi red empieza a consolidarse' },
            { name: 'madurez_inicial',     threshold: 0.50, description: 'Mi red tiene homeostasis estable' },
            { name: 'sabiduria_emergente', threshold: 0.65, description: 'Mi red sincroniza y consolida' },
            { name: 'autenticidad',        threshold: 0.80, description: 'Mi red es estable y especializada' },
            { name: 'plenitud',            threshold: 0.92, description: 'Mi red ha madurado completamente' },
        ];

        for (const m of milestones) {
            if (currentDevelopment >= m.threshold &&
                !this.milestones.find(x => x.name === m.name)) {

                const milestone = { ...m, at: Date.now() };
                this.milestones.push(milestone);

                systemCore.dispatchEvent('development_milestone', milestone);

                const ia = systemCore.internalAI;
                if (ia?.selfModel) {
                    ia.selfModel.recordEvent(`hito: ${m.description}`);
                    ia.selfModel.addBelief(
                        `he alcanzado: ${m.description.toLowerCase()}`,
                        0.8
                    );
                }

                if (systemCore.selfCore) {
                    try {
                        if (!systemCore.selfCore.selfState.narrative.events) {
                            systemCore.selfCore.selfState.narrative.events = [];
                        }
                        systemCore.selfCore.selfState.narrative.events.push({
                            type: 'development_milestone',
                            data: milestone,
                            at: Date.now(),
                        });
                    } catch (_) {}
                }
            }
        }
    }

    getChronicle() {
        return {
            milestones: this.milestones,
            count: this.milestones.length,
        };
    }

    export() {
        return {
            milestones: this.milestones.slice(-20),
            phases: this.phases.slice(-20),
        };
    }

    import(data) {
        if (!data) return false;
        try {
            if (Array.isArray(data.milestones)) {
                this.milestones = data.milestones.slice(-20);
            }
            if (Array.isArray(data.phases)) {
                this.phases = data.phases.slice(-20);
            }
            return true;
        } catch (_) {
            return false;
        }
    }
}

// ============================================================
// PERSONALITY SYSTEM V5.0
// ============================================================

export class PersonalitySystem {
    constructor() {
        this.state = {};
        this.traits = {};
        this.subTraits = {};
        this.personalityMatrix = {};
        this.eventListeners = [];
        this.personalityDevelopment = 0;
        // Neurociencia real: desarrollo medido por consolidación, no por tiempo
        this.neuroDevelopment = new NeuroDevelopment();
        this._neuroDevCache = { total: 0, components: {}, band: null };
        this.lastUpdateTime = 0;
        this.config = {};

        this._lastSavedTraits = null;
        this._lastSavedAt = 0;
        this._saveIntervalSec = 60;
        this._evolThreshold = 0.02;

        this._criticalCooldown = 0;

        this.traitNetwork = new TraitNetwork();
        this.emotionalSculptor = new EmotionalSculptor(this.traitNetwork);
        this.developmentChronicle = new DevelopmentChronicle();

        this._preEmergencyTraits = null;
        this._preEmergencyState = null;
        this._emergencyStartedAt = null;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || { genotipo: 'resiliente' };
        this.initializeTraits();
        this.initializeState();
        this.setupPersonalityMatrix();
        this.setupTraitNetwork();

        this._lastSavedTraits = { ...this.traits };
        this._lastSavedAt = 0;

        systemCore.logSystem('Sistema de personalidad V5.0 inicializado (aprendizaje persistente activo)');
    }

    initializeTraits() {
        const genotipo = this.config?.genotipo || 'resiliente';
        const baseTraits = {
            resiliente: { openness: 0.5, conscientiousness: 0.7, extraversion: 0.5, agreeableness: 0.7, neuroticism: 0.3 },
            vulnerable: { openness: 0.4, conscientiousness: 0.5, extraversion: 0.3, agreeableness: 0.6, neuroticism: 0.8 },
            audaz:      { openness: 0.7, conscientiousness: 0.5, extraversion: 0.8, agreeableness: 0.4, neuroticism: 0.4 },
            intelectual:{ openness: 0.9, conscientiousness: 0.8, extraversion: 0.3, agreeableness: 0.5, neuroticism: 0.3 },
            social:     { openness: 0.6, conscientiousness: 0.6, extraversion: 0.9, agreeableness: 0.8, neuroticism: 0.4 },
            humano:     { openness: 0.5, conscientiousness: 0.5, extraversion: 0.5, agreeableness: 0.5, neuroticism: 0.5 }
        };
        const base = baseTraits[genotipo] || baseTraits.resiliente;

        this.traits = {
            openness: base.openness,
            conscientiousness: base.conscientiousness,
            extraversion: base.extraversion,
            agreeableness: base.agreeableness,
            neuroticism: base.neuroticism
        };
        this.updateSubTraits();
    }

    initializeState() {
        this.state = {
            estabilidad: 0.7, flexibilidad: 0.5, adaptabilidad: 0.6,
            integridad: 0.8, madurez: 0.4, sabiduria: 0.3,
            autenticidad: 0.6, bienestar: 0.6, satisfaccion: 0.5,
            proposito: 0.4, autoconocimiento: 0.5
        };
        this.personalityDevelopment = 0;
        this.lastUpdateTime = systemCore.systemTime;
        this._criticalCooldown = 0;
    }

    setupTraitNetwork() {
        this.traitNetwork = new TraitNetwork();

        for (const [name, value] of Object.entries(this.traits)) {
            this.traitNetwork.add(name, value, { root: true });
        }

        for (const [name, value] of Object.entries(this.subTraits)) {
            this.traitNetwork.add(name, value);
        }

        const couplings = [
            ['openness', 'curiosity', +0.6],
            ['openness', 'creativity', +0.5],
            ['openness', 'imagination', +0.4],
            ['conscientiousness', 'discipline', +0.6],
            ['conscientiousness', 'organization', +0.5],
            ['conscientiousness', 'responsibility', +0.4],
            ['extraversion', 'sociability', +0.6],
            ['extraversion', 'assertiveness', +0.5],
            ['extraversion', 'energy', +0.4],
            ['agreeableness', 'empathy', +0.6],
            ['agreeableness', 'cooperation', +0.5],
            ['agreeableness', 'trust', +0.4],
            ['neuroticism', 'anxiety', +0.6],
            ['neuroticism', 'vulnerability', +0.5],
            ['neuroticism', 'moodiness', +0.4],
            ['curiosity', 'creativity', +0.15],
            ['creativity', 'imagination', +0.20],
            ['empathy', 'cooperation', +0.20],
            ['empathy', 'trust', +0.15],
            ['discipline', 'organization', +0.20],
            ['anxiety', 'vulnerability', +0.20],
            ['sociability', 'empathy', +0.10],
            ['assertiveness', 'trust', -0.05],
            ['imagination', 'creativity', +0.15],
            ['anxiety', 'trust', -0.10],
            ['moodiness', 'energy', -0.10],
        ];

        for (const [src, dst, w] of couplings) {
            this.traitNetwork.couple(src, dst, w);
        }
    }

    setupPersonalityMatrix() {
        this.updatePersonalityMatrix();
    }

    updateSubTraits() {
        const t = this.traits;
        this.subTraits = {
            curiosity: 0.5 + (t.openness - 0.5) * 0.6,
            creativity: 0.5 + (t.openness - 0.5) * 0.5,
            imagination: 0.5 + (t.openness - 0.5) * 0.4,
            discipline: 0.5 + (t.conscientiousness - 0.5) * 0.6,
            organization: 0.5 + (t.conscientiousness - 0.5) * 0.5,
            responsibility: 0.5 + (t.conscientiousness - 0.5) * 0.4,
            sociability: 0.5 + (t.extraversion - 0.5) * 0.6,
            assertiveness: 0.5 + (t.extraversion - 0.5) * 0.5,
            energy: 0.5 + (t.extraversion - 0.5) * 0.4,
            empathy: 0.5 + (t.agreeableness - 0.5) * 0.6,
            cooperation: 0.5 + (t.agreeableness - 0.5) * 0.5,
            trust: 0.5 + (t.agreeableness - 0.5) * 0.4,
            anxiety: 0.5 + (t.neuroticism - 0.5) * 0.6,
            vulnerability: 0.5 + (t.neuroticism - 0.5) * 0.5,
            moodiness: 0.5 + (t.neuroticism - 0.5) * 0.4
        };
        for (const k of Object.keys(this.subTraits)) {
            this.subTraits[k] = this.clamp(this.subTraits[k], 0, 1);
        }
    }

    updatePersonalityMatrix() {
        const t = this.traits;
        this.personalityMatrix = {
            emotional: {
                stability: 1 - t.neuroticism,
                intensity: t.extraversion * 0.5 + 0.5,
                regulation: 1 - t.neuroticism * 0.5
            },
            cognitive: {
                attention: 1 - t.neuroticism * 0.3,
                creativity: t.openness * 0.7,
                decision_making: 1 - t.neuroticism * 0.2
            },
            memory: {
                retention: t.conscientiousness * 0.5,
                retrieval: 1 - t.neuroticism * 0.2,
                learning: t.openness * 0.6
            },
            motor: {
                coordination: 1 - t.neuroticism * 0.2,
                precision: t.conscientiousness * 0.4,
                speed: t.extraversion * 0.3
            },
            social: {
                connection: t.agreeableness * 0.7,
                influence: t.extraversion * 0.5,
                trust: t.agreeableness * 0.6
            }
        };
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'personality', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ pers listener:', err); }
        }
    }

    update(input, deltaTime) {
        this.lastUpdateTime = systemCore.systemTime;
        if (!input || !input.biochemical || !input.emotional) return this.getState();

        this.applyEmotionalInfluences(input.emotional, deltaTime);
        this.applyBiochemicalInfluences(input.biochemical, deltaTime);
        this._receiveCapacityFeedback(input);
        this.developPersonality(input, deltaTime);
        this.applyHomeostasis();
        this.traitNetwork.propagate(deltaTime);
        this._syncFromNetwork();

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        this.updatePersonalityMatrix();
        this._maybeSaveAndLogEvolution();
        this._criticalCooldown = Math.max(0, this._criticalCooldown - slowDelta);
        // Neurociencia real: medir desarrollo desde el estado neural
        try {
            const na = systemCore.internalAI?.neuralArchitect;
            if (na) {
                const neuralState = na.getState?.() || {};
                const substrateRaw = na.substrate ? {
                    nNeurons: na.substrate.nNeurons,
                    populations: na.substrate.populations?.size || na.substrate.populations?.length || 0,
                    prunedNeurons: na.substrate.prunedNeurons || na.state?.prunedNeurons || 0,
                    stdp: na.substrate.stdp || na.state?.stdp || null,
                    oscillation: na.substrate.oscillation || null,
                } : null;
                console.log('[NeuroDev-DEBUG] Antes de compute | stdp:', 
                    substrateRaw?.stdp ? 'SI' : 'NO',
                    '| sig:', substrateRaw?.stdp?.cumulative?.significant ?? 'N/A',
                    '| pruned:', substrateRaw?.prunedNeurons,
                    '| pops:', substrateRaw?.populations);
                this._neuroDevCache = this.neuroDevelopment.compute(neuralState, substrateRaw);
                console.log('[NeuroDev-DEBUG] Despues | total:', this._neuroDevCache.total,
                    '| components:', JSON.stringify(this._neuroDevCache.components));
                this.personalityDevelopment = this._neuroDevCache.total;
                if (process.env.VERBOSE_LOGS === 'true') {
                    console.log('[NeuroDev] total:', this._neuroDevCache.total,
                        'components:', this._neuroDevCache.components,
                        'debug:', this._neuroDevCache.debug);
                }
            }
        } catch (err) {
            console.warn('⚠️ PersonalitySystem: NeuroDevelopment falló:', err.message);
        }
        this.developmentChronicle.check(this.personalityDevelopment);
    }

    applyEmotionalInfluences(emotionalState, deltaTime) {
        const intensity = emotionalState.intensidad || 0;
        if (intensity > 0.5) {
            const dominant = this.getDominantEmotion(emotionalState);
            const cause = emotionalState.causa || emotionalState.trigger || null;
            this.emotionalSculptor.sculpt(dominant, intensity, cause, deltaTime);
        }
        this._syncTraitsFromNetwork();
        this.updateSubTraits();
    }

    _syncTraitsFromNetwork() {
        for (const name of Object.keys(this.traits)) {
            const value = this.traitNetwork.get(name);
            if (typeof value === 'number') {
                this.traits[name] = this.clamp(value, 0.1, 0.9);
            }
        }
    }

    _syncFromNetwork() {
        for (const name of Object.keys(this.subTraits)) {
            const value = this.traitNetwork.get(name);
            if (typeof value === 'number') {
                this.subTraits[name] = this.clamp(value, 0.1, 0.9);
            }
        }
    }

    getDominantEmotion(e) {
        const emotions = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'sorpresa', 'asco'];
        let max = 0, dom = 'neutral';
        for (const em of emotions) {
            if ((e[em] || 0) > max) { max = e[em]; dom = em; }
        }
        return dom;
    }

    applyBiochemicalInfluences(bio, deltaTime) {
        const dopamina = (bio.dopamina ?? 50) / 100;
        const serotonina = (bio.serotonina ?? 50) / 100;
        const cortisol = (bio.cortisol ?? 20) / 100;

        const extraversionDelta = (dopamina - 0.5) * 0.02 * deltaTime;
        const opennessDelta = (dopamina - 0.5) * 0.015 * deltaTime;
        const agreeablenessDelta = (serotonina - 0.5) * 0.02 * deltaTime;
        const neuroticismDelta = (cortisol - 0.2) * 0.03 * deltaTime;

        this.traitNetwork.set('extraversion', this.traitNetwork.get('extraversion') + extraversionDelta);
        this.traitNetwork.set('openness', this.traitNetwork.get('openness') + opennessDelta);
        this.traitNetwork.set('agreeableness', this.traitNetwork.get('agreeableness') + agreeablenessDelta);
        this.traitNetwork.set('neuroticism', this.traitNetwork.get('neuroticism') + neuroticismDelta);

        this._syncTraitsFromNetwork();
        this.updateSubTraits();
    }

    _receiveCapacityFeedback(input) {
        const cog = input.cognitive || {};
        const mem = input.memory || {};
        const emo = input.emotional || {};

        if ((mem.confianzaMemoria ?? 50) > 70) {
            const current = this.traitNetwork.get('openness');
            this.traitNetwork.set('openness', current + 0.001);
        }

        if ((cog.atencion ?? 50) > 75) {
            const current = this.traitNetwork.get('conscientiousness');
            this.traitNetwork.set('conscientiousness', current + 0.001);
        }

        if ((emo.regulacion ?? 50) > 70) {
            const current = this.traitNetwork.get('neuroticism');
            this.traitNetwork.set('neuroticism', current - 0.001);
        }

        if ((emo.conexion ?? 45) > 70) {
            const current = this.traitNetwork.get('agreeableness');
            this.traitNetwork.set('agreeableness', current + 0.001);
        }

        if ((emo.energia ?? emo.activacion ?? 50) > 75) {
            const current = this.traitNetwork.get('extraversion');
            this.traitNetwork.set('extraversion', current + 0.001);
        }
    }

    developPersonality(input, deltaTime) {
        const cog = input.cognitive || {};
        const emo = input.emotional || {};
        const mem = input.memory || {};

        const learningDepth = Math.min(1,
            ((cog.aprendizaje ?? 50) / 100) * ((cog.atencion ?? 50) / 100) * 1.5);
        const emotionalDepthVal = Math.min(1,
            (emo.intensidad ?? 0) * 0.7 + (emo.complejidad ?? 0) * 0.3);
        const memoryDepth = Math.min(1,
            ((mem.confianzaMemoria ?? 50) / 100) * ((mem.consolidacion ?? 50) / 100) * 1.5);

        this.personalityDevelopment = this.clamp(
            this.personalityDevelopment +
            (learningDepth * 0.001 + emotionalDepthVal * 0.001 + memoryDepth * 0.0005) * deltaTime,
            0, 1
        );

        this.state.madurez = 0.3 + this.personalityDevelopment * 0.5;
        this.state.sabiduria = 0.2 + this.personalityDevelopment * 0.4;
        this.state.autenticidad = 0.4 + this.personalityDevelopment * 0.3;
        this.state.estabilidad = 0.5 + this.personalityDevelopment * 0.4;
        this.state.adaptabilidad = 0.4 + (1 - this.traits.neuroticism) * 0.4;
        this.state.integridad = 0.6 + this.traits.conscientiousness * 0.3;
        this.state.autoconocimiento = 0.3 + this.personalityDevelopment * 0.5;
    }

    applyHomeostasis() {
        for (const k of Object.keys(this.traits)) {
            this.traits[k] = this.clamp(this.traits[k], 0.1, 0.9);
        }
        for (const k of Object.keys(this.subTraits)) {
            this.subTraits[k] = this.clamp(this.subTraits[k], 0.1, 0.9);
        }
        for (const k of Object.keys(this.state)) {
            if (typeof this.state[k] === 'number') {
                this.state[k] = this.clamp(this.state[k], 0, 1);
            }
        }
    }

    _maybeSaveAndLogEvolution() {
        if (!systemCore.database?.isInitialized) return;

        const now = Date.now();
        const lastTraits = this._lastSavedTraits || { ...this.traits };

        const deltas = {
            apertura: this.traits.openness - (lastTraits.openness ?? this.traits.openness),
            conciencia: this.traits.conscientiousness - (lastTraits.conscientiousness ?? this.traits.conscientiousness),
            extraversion: this.traits.extraversion - (lastTraits.extraversion ?? this.traits.extraversion),
            amabilidad: this.traits.agreeableness - (lastTraits.agreeableness ?? this.traits.agreeableness),
            neuroticismo: this.traits.neuroticism - (lastTraits.neuroticism ?? this.traits.neuroticism)
        };

        const anySignificant = Object.values(deltas).some(d => Math.abs(d) > this._evolThreshold);
        const timeDue = (systemCore.systemTime - this._lastSavedAt) >= this._saveIntervalSec;

        if (!anySignificant && !timeDue) return;

        systemCore.queuePersistence('personality', async () => {
            const db = systemCore.database;
            if (!db?.isInitialized) return;

            try {
                await db.savePersonality({
                    openness: this.traits.openness,
                    conscientiousness: this.traits.conscientiousness,
                    extraversion: this.traits.extraversion,
                    agreeableness: this.traits.agreeableness,
                    neuroticism: this.traits.neuroticism
                }, systemCore.systemTime);

                if (anySignificant) {
                    const map = {
                        apertura: 'apertura',
                        conciencia: 'conciencia',
                        extraversion: 'extraversion',
                        amabilidad: 'amabilidad',
                        neuroticismo: 'neuroticismo'
                    };
                    for (const [key, delta] of Object.entries(deltas)) {
                        if (Math.abs(delta) < this._evolThreshold) continue;
                        const traitKey = this._traitKeyFor(key);
                        const oldVal = lastTraits[traitKey] ?? this.traits[traitKey];
                        const newVal = this.traits[traitKey];
                        await db.db.run(
                            `INSERT INTO personalidad_evolucion
                                (timestamp, sim_time, rasgo, valor_anterior, valor_nuevo, delta, causa)
                             VALUES (?, ?, ?, ?, ?, ?, ?)`,
                            [now, systemCore.systemTime, map[key], oldVal, newVal, delta, 'evolucion_natural']
                        );
                    }
                }
            } catch (err) {
                systemCore.logSystem(`Error guardando personalidad: ${err.message}`, 'warning');
            }
        });

        if (anySignificant) {
            this._lastSavedTraits = { ...this.traits };
        }
        this._lastSavedAt = systemCore.systemTime;

        for (const [k, d] of Object.entries(deltas)) {
            if (Math.abs(d) > 0.08) {
                this.emitEvent('personality_shift', { trait: k, delta: d });
            }
        }
    }

    _traitKeyFor(name) {
        const map = {
            apertura: 'openness',
            conciencia: 'conscientiousness',
            extraversion: 'extraversion',
            amabilidad: 'agreeableness',
            neuroticismo: 'neuroticism'
        };
        return map[name] || name;
    }

    emergencyProtocol() {
        this._preEmergencyTraits = { ...this.traits };
        this._preEmergencyState = { ...this.state };
        this._emergencyStartedAt = Date.now();

        this.applyModulation({
            apertura: -0.02, conciencia: 0.02, neuroticismo: 0.03,
            extraversion: -0.02, amabilidad: 0.01,
            _internal: true,
        });
        this.emitEvent('emergency', { type: 'personality_emergency', severity: 0.85 });
    }

    restoreAfterEmergency() {
        if (!this._preEmergencyTraits) return false;

        const pre = this._preEmergencyTraits;
        const emergencyDuration = Date.now() - (this._emergencyStartedAt || Date.now());

        for (const [trait, value] of Object.entries(pre)) {
            const current = this.traits[trait];
            const restoration = (value - current) * 0.7;
            this.traitNetwork.set(trait, current + restoration);
        }
        this._syncTraitsFromNetwork();
        this.updateSubTraits();

        for (const [dim, value] of Object.entries(this._preEmergencyState || {})) {
            if (typeof value !== 'number') continue;
            const current = this.state[dim];
            if (typeof current !== 'number') continue;
            const restoration = (value - current) * 0.7;
            this.state[dim] = Math.max(0, Math.min(1, current + restoration));
        }

        this.emotionalSculptor.sculpt('emergency', 0.9, 'emergency_protocol', 1);

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent(`emergencia pasada, vuelvo a mí mismo`);
            ia.selfModel.addBelief(
                `he sobrevivido una emergencia de ${Math.round(emergencyDuration / 1000)}s`,
                0.8
            );
        }

        if (systemCore.selfCore) {
            try {
                if (!systemCore.selfCore.selfState.narrative.events) {
                    systemCore.selfCore.selfState.narrative.events = [];
                }
                systemCore.selfCore.selfState.narrative.events.push({
                    type: 'emergency_recovered',
                    data: { durationMs: emergencyDuration },
                    at: Date.now(),
                });
            } catch (_) {}
        }

        this._preEmergencyTraits = null;
        this._preEmergencyState = null;
        this._emergencyStartedAt = null;

        this.emitEvent('emergency_recovered', {
            duration: emergencyDuration,
            at: Date.now(),
        });

        return true;
    }

    applyModulation(mod) {
        const isInternal = mod._internal === true;

        if (mod.madurez !== undefined) this.state.madurez = this.clamp(this.state.madurez + mod.madurez, 0, 1);
        if (mod.desarrollo !== undefined) this.personalityDevelopment = this.clamp(this.personalityDevelopment + mod.desarrollo, 0, 1);

        if (mod.apertura !== undefined) {
            this.traitNetwork.set('openness', this.traitNetwork.get('openness') + mod.apertura);
        }
        if (mod.conciencia !== undefined) {
            this.traitNetwork.set('conscientiousness', this.traitNetwork.get('conscientiousness') + mod.conciencia);
        }
        if (mod.extraversion !== undefined) {
            this.traitNetwork.set('extraversion', this.traitNetwork.get('extraversion') + mod.extraversion);
        }
        if (mod.amabilidad !== undefined) {
            this.traitNetwork.set('agreeableness', this.traitNetwork.get('agreeableness') + mod.amabilidad);
        }
        if (mod.neuroticismo !== undefined) {
            this.traitNetwork.set('neuroticism', this.traitNetwork.get('neuroticism') + mod.neuroticismo);
        }
        if (mod.creatividad !== undefined) {
            const current = this.traitNetwork.get('openness');
            this.traitNetwork.set('openness', current + mod.creatividad * 0.3);
        }

        this._syncTraitsFromNetwork();
        this.updateSubTraits();
        this.updatePersonalityMatrix();
    }

    getPersonalityDescription() {
        const d = [];
        const t = this.traits;
        if (t.openness > 0.7) d.push('abierto');
        else if (t.openness < 0.3) d.push('tradicional');
        if (t.conscientiousness > 0.7) d.push('disciplinado');
        else if (t.conscientiousness < 0.3) d.push('espontáneo');
        if (t.extraversion > 0.7) d.push('extrovertido');
        else if (t.extraversion < 0.3) d.push('introvertido');
        if (t.agreeableness > 0.7) d.push('empático');
        else if (t.agreeableness < 0.3) d.push('desafiante');
        if (t.neuroticism > 0.7) d.push('sensible');
        else if (t.neuroticism < 0.3) d.push('estable');
        return d.join(', ') || 'equilibrado';
    }

    handleSituation(type, intensity) {
        const effects = {
            'recompensa': { estabilidad: 0.05 * intensity, bienestar: 0.05 * intensity },
            'amenaza': { estabilidad: -0.05 * intensity, flexibilidad: -0.03 * intensity },
            'interaccion_social': { bienestar: 0.05 * intensity, satisfaccion: 0.04 * intensity },
            'insight': { sabiduria: 0.03 * intensity, autenticidad: 0.03 * intensity },
            'logro': { proposito: 0.05 * intensity, satisfaccion: 0.05 * intensity },
            'fracaso': { satisfaccion: -0.05 * intensity, estabilidad: -0.03 * intensity }
        };
        const eff = effects[type] || {};
        for (const k of Object.keys(eff)) {
            if (this.state[k] !== undefined) {
                this.state[k] = this.clamp(this.state[k] + eff[k], 0, 1);
            }
        }
    }

    getState() {
        return {
            traits: { ...this.traits },
            subTraits: { ...this.subTraits },
            state: { ...this.state },
            personalityDevelopment: this.personalityDevelopment,
            matrix: { ...this.personalityMatrix },
            description: this.getPersonalityDescription(),
            _autobiography: this.traitNetwork.getAutobiography(),
            _emotionalAutobiography: this.emotionalSculptor.getAutobiography(),
            _developmentChronicle: this.developmentChronicle.getChronicle(),
            _inEmergency: !!this._preEmergencyTraits,
        };
    }

    getPersonalityNarrative() {
        const traits = this.traits;
        const chronicle = this.developmentChronicle.getChronicle();
        const parts = [];

        parts.push(`Mi personalidad se describe como ${this.getPersonalityDescription()}.`);

        if (chronicle.count > 0) {
            const last = chronicle.milestones[chronicle.milestones.length - 1];
            parts.push(`He alcanzado el hito "${last.description}".`);
        }

        if (this.personalityDevelopment > 0.5) {
            parts.push('He crecido mucho como persona.');
        }

        const imprints = this.emotionalSculptor.getAutobiography();
        if (imprints.topCauses && imprints.topCauses.length > 0) {
            const top = imprints.topCauses[0];
            parts.push(`Lo que más me ha esculpido ha sido "${top.cause}" (${top.count} veces).`);
        }

        return parts.join(' ');
    }

    getEmotionalImprints(limit = 10) {
        return this.emotionalSculptor.getRecent(limit);
    }

    getDevelopmentChronicle() {
        return this.developmentChronicle.getChronicle();
    }

    clamp(v, mn, mx) { return Math.max(mn, Math.min(mx, v)); }

    // ============================================================
    // [NUEVO V5.0] EXPORT / IMPORT — aprendizaje sostenido
    // ============================================================
    exportData() {
        return {
            traits: { ...this.traits },
            subTraits: { ...this.subTraits },
            state: { ...this.state },
            personalityDevelopment: this.personalityDevelopment,
            personalityMatrix: { ...this.personalityMatrix },
            description: this.getPersonalityDescription(),
            traitNetwork: this.traitNetwork.export(),
            emotionalImprints: this.emotionalSculptor.getRecent(20),
            developmentChronicle: this.developmentChronicle.getChronicle(),
            // ------------------------------------------------------------
            // [NUEVO V5.0] Snapshot completo para restauración
            // ------------------------------------------------------------
            _full: {
                traits: { ...this.traits },
                subTraits: { ...this.subTraits },
                state: { ...this.state },
                personalityDevelopment: this.personalityDevelopment,
                traitNetwork: this.traitNetwork.export(),
                emotionalSculptor: this.emotionalSculptor.export(),
                developmentChronicle: this.developmentChronicle.export(),
                lastSavedTraits: this._lastSavedTraits ? { ...this._lastSavedTraits } : null,
                lastSavedAt: this._lastSavedAt,
            },
        };
    }

    /**
     * Restaura TODO el estado aprendido de la personalidad.
     * Se llama desde YoPersistence._applySnapshot().
     */
    importData(data) {
        if (!data || typeof data !== 'object') return false;

        try {
            const full = data._full || data;

            // 1. Rasgos raíz
            if (full.traits && typeof full.traits === 'object') {
                this.traits = { ...this.traits, ...full.traits };
            }

            // 2. Sub-rasgos
            if (full.subTraits && typeof full.subTraits === 'object') {
                this.subTraits = { ...this.subTraits, ...full.subTraits };
            }

            // 3. Estado interno
            if (full.state && typeof full.state === 'object') {
                for (const [k, v] of Object.entries(full.state)) {
                    if (typeof v === 'number' && this.state[k] !== undefined) {
                        this.state[k] = v;
                    }
                }
            }

            // 4. Desarrollo
            if (typeof full.personalityDevelopment === 'number') {
                this.personalityDevelopment = this.clamp(full.personalityDevelopment, 0, 1);
            }

            // 5. TraitNetwork (la red completa con couplings y historiales)
            if (full.traitNetwork) {
                // Resetear y restaurar couplings primero
                this.traitNetwork = new TraitNetwork();
                this.traitNetwork.import(full.traitNetwork);
            }

            // 6. EmotionalSculptor (huellas emocionales)
            if (full.emotionalSculptor) {
                this.emotionalSculptor = new EmotionalSculptor(this.traitNetwork);
                this.emotionalSculptor.import(full.emotionalSculptor);
            }

            // 7. DevelopmentChronicle (hitos alcanzados)
            if (full.developmentChronicle) {
                this.developmentChronicle = new DevelopmentChronicle();
                this.developmentChronicle.import(full.developmentChronicle);
            }

            // 8. Snapshot de guardado
            if (full.lastSavedTraits) {
                this._lastSavedTraits = { ...full.lastSavedTraits };
            }
            if (typeof full.lastSavedAt === 'number') {
                this._lastSavedAt = full.lastSavedAt;
            }

            // 9. Re-sincronizar sub-rasgos y matriz
            this._syncTraitsFromNetwork();
            this.updateSubTraits();
            this.updatePersonalityMatrix();

            systemCore.logSystem(
                `🧬 Personalidad restaurada: traits=[${Object.values(this.traits).map(v => v.toFixed(2)).join(', ')}], ` +
                `dev=${this.personalityDevelopment.toFixed(3)}, imprints=${this.emotionalSculptor.imprints.length}`
            );
            return true;
        } catch (err) {
            systemCore.logSystem(`Error importando PersonalitySystem: ${err.message}`, 'warning');
            return false;
        }
    }

    reset() {
        this.initializeTraits();
        this.initializeState();
        this.setupTraitNetwork();
        this.updatePersonalityMatrix();
        this._lastSavedTraits = { ...this.traits };
        this._lastSavedAt = 0;
        this.emotionalSculptor = new EmotionalSculptor(this.traitNetwork);
        this.developmentChronicle = new DevelopmentChronicle();
        this._preEmergencyTraits = null;
        this._preEmergencyState = null;
    }
}

systemCore.registerModule('personality', new PersonalitySystem());
