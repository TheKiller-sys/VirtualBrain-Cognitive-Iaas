// src/modules/StakeSystem.js
// V7.5 — StakeSystem con umbral absoluto más sensible.
//
// CAMBIOS V7.5 (Fix 6.1 — umbral absoluto):
//   - [FIX 6.1] `ABSOLUTE_MIN_INTENSITY` 0.005 → 0.001.
//     Con 0.005 el sistema rechazaba reacciones pequeñas que, sin
//     embargo, tenían señal causal (cambios de emoción de 1-2 puntos
//     tras un stimulus). Con 0.001, se aceptan reacciones más finas
//     y el clustering tiene más material.
//     Complementa al umbral adaptativo por percentil (V7.4): el
//     percentil filtra ruido relativo, el absoluto filtra ruido
//     numérico de punto flotante.
//
// CAMBIOS V7.4 (conservados): umbral adaptativo por percentil.
// CAMBIOS V7.3 (conservados): auto-detección de pérdidas.
// CAMBIOS V7.2 (conservados): threatDecayRate dinámico.
// CAMBIOS V7.1 (conservados): _queuePersist con saveSnapshot.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const SIGNATURE_DIM = 9;
const MIN_OBSERVATIONS = 2;
const MIN_CONSISTENCY = 0.4;
const STAKE_FORMATION_THRESHOLD = 0.2;
const STAKE_STRENGTH_TO_GROW = 0.05;
const CLUSTER_MERGE_DISTANCE = 0.5;

// [FIX 6.1] Umbral absoluto más sensible (antes 0.005)
const ABSOLUTE_MIN_INTENSITY = 0.001;
const ADAPTIVE_PERCENTILE = 0.75;
const ADAPTIVE_WINDOW_SIZE = 200;
const ADAPTIVE_MIN_SAMPLES = 20;
const ADAPTIVE_DISCOUNT = 0.5;

const STOPWORD_TOKENS = new Set([
    'the', 'and', 'for', 'con', 'del', 'por', 'que', 'los', 'las',
    'una', 'uno', 'mas', 'menos', 'muy', 'sin', 'sobre', 'este',
    'esta', 'esto', 'eso', 'esa', 'ese', 'aquel', 'auto', 'system',
    'internal', 'external', 'situation', 'event', 'state',
]);

// ============================================================
// FIRMA EMOCIONAL DE PÉRDIDA
// ============================================================
class LossSignature {
    static capture() {
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};
        return {
            at: Date.now(),
            v: [
                (bio.cortisol ?? 20) / 100,
                (bio.noradrenalina ?? 50) / 100,
                (bio.adrenalina ?? 10) / 100,
                (emo.tristeza ?? 10) / 100,
                (emo.miedo ?? 5) / 100,
                (emo.ira ?? 5) / 100,
                (emo.ansiedad ?? 20) / 100,
                (emo.bienestar ?? 65) / 100,
                (emo.confianza ?? 50) / 100,
            ],
        };
    }

    static delta(before, after) {
        if (!before || !after) return new Array(SIGNATURE_DIM).fill(0);
        const out = new Array(SIGNATURE_DIM);
        for (let i = 0; i < SIGNATURE_DIM; i++) {
            out[i] = after.v[i] - before.v[i];
        }
        return out;
    }

    static distance(a, b) {
        let sum = 0;
        for (let i = 0; i < SIGNATURE_DIM; i++) {
            const d = a[i] - b[i];
            sum += d * d;
        }
        return Math.sqrt(sum / SIGNATURE_DIM);
    }

    static reaction(delta) {
        const stress = (delta[0] + delta[1] + delta[2] + delta[3] + delta[4] + delta[5] + delta[6]) / 7;
        const wellbeingLoss = -(delta[7] + delta[8]) / 2;
        return Math.max(0, stress * 0.6 + Math.max(0, wellbeingLoss) * 0.4);
    }
}

// ============================================================
// LOSS EVENT
// ============================================================
class LossEvent {
    constructor({ category, amount, reason, source, delta, reaction }) {
        this.id = `loss_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.category = category;
        this.amount = amount;
        this.reason = reason;
        this.source = source;
        this.delta = delta;
        this.reaction = reaction;
        this.at = Date.now();
        this._reactionComputed = false;
    }
}

// ============================================================
// LOSS CLUSTER
// ============================================================
class LossCluster {
    constructor(seed, id) {
        this.id = id;
        this.centroid = seed.delta.slice();
        this.count = 0;
        this.totalReaction = 0;
        this.categories = new Map();
        this.reasons = new Map();
        this.firstSeenAt = Date.now();
        this.lastSeenAt = Date.now();
        this._name = null;
        this._weight = 0;
    }

    observe(ev) {
        const alpha = 1 / (this.count + 2);
        for (let i = 0; i < SIGNATURE_DIM; i++) {
            this.centroid[i] = this.centroid[i] * (1 - alpha) + ev.delta[i] * alpha;
        }
        this.count++;
        this.totalReaction += ev.reaction;
        this.categories.set(ev.category, (this.categories.get(ev.category) || 0) + 1);
        this.reasons.set(ev.reason, (this.reasons.get(ev.reason) || 0) + 1);
        this.lastSeenAt = ev.at;
    }

    distanceTo(signature) {
        return LossSignature.distance(this.centroid, signature);
    }

    get avgReaction() {
        return this.count > 0 ? this.totalReaction / this.count : 0;
    }

    get consistency() {
        if (this.count === 0) return 0;
        const consistent = [...this.categories.values()].filter(c => c >= 2).length;
        const total = this.categories.size;
        return total > 0 ? consistent / total : 0;
    }

    refreshName(allClusters) {
        const tokenDocCount = new Map();
        for (const c of allClusters) {
            const tokens = new Set();
            for (const cat of c.categories.keys()) {
                for (const t of this._tokenize(cat)) tokens.add(t);
            }
            for (const t of tokens) {
                tokenDocCount.set(t, (tokenDocCount.get(t) || 0) + 1);
            }
        }
        const totalClusters = allClusters.length || 1;
        const scores = new Map();
        for (const [cat, cnt] of this.categories) {
            const tokens = this._tokenize(cat);
            for (const t of tokens) {
                const tf = cnt;
                const df = tokenDocCount.get(t) || 1;
                const idf = Math.log(totalClusters / df) + 1;
                scores.set(t, (scores.get(t) || 0) + tf * idf);
            }
        }
        const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1]);
        const top = sorted.slice(0, 2).map(([t]) => t);
        this._name = top.length > 0 ? top.join('_') : `stake_${this.id}`;
    }

    _tokenize(category) {
        if (!category || typeof category !== 'string') return [];
        return category
            .toLowerCase()
            .split(/[_\-\.\s:]+/)
            .filter(t => t.length >= 3 && !STOPWORD_TOKENS.has(t) && !/^\d+$/.test(t));
    }

    get name() { return this._name || `stake_${this.id}`; }

    recomputeWeight() {
        if (this.count < MIN_OBSERVATIONS) {
            this._weight = 0;
            return;
        }
        const saturation = Math.min(1, Math.log2(this.count + 1) / 3);
        this._weight = Math.min(1, this.avgReaction * 3) * saturation;
    }

    get weight() { return this._weight; }

    toJSON() {
        return {
            id: this.id, name: this.name,
            weight: +this.weight.toFixed(4),
            observations: this.count,
            avgReaction: +this.avgReaction.toFixed(3),
            consistency: +this.consistency.toFixed(3),
            categories: [...this.categories.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([c, n]) => ({ category: c, count: n })),
            reasons: [...this.reasons.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([r, n]) => ({ reason: r, count: n })),
            ageHours: +((Date.now() - this.firstSeenAt) / 3600000).toFixed(1),
        };
    }
}

// ============================================================
// STAKE
// ============================================================
class Stake {
    constructor(cluster) {
        this.id = cluster.name;
        this.clusterId = cluster.id;
        this.label = cluster.name;
        this.description = '';
        this.value = 1.0;
        this.initial = 1.0;
        this.floor = 0;
        this.weight = cluster.weight;
        this.emergent = true;
        this.memberCategories = [...cluster.categories.keys()];
        this.createdAt = Date.now();
        this.lastThreatAt = 0;
        this.lastDamageAt = 0;
        this.threatCount = 0;
        this.damageCount = 0;
        this.lossHistory = [];
        this.scars = [];
        this.irreversible = false;
        this.reinforcementCount = 0;
        this._lastReinforcedAt = Date.now();
    }

    get lossRatio() {
        if (this.initial === 0) return 0;
        return 1 - (this.value / this.initial);
    }

    get atRisk() { return this.value < this.initial * 0.7; }
    get isCritical() { return this.value < this.initial * 0.3; }

    threaten(amount, reason) {
        this.lastThreatAt = Date.now();
        this.threatCount++;
        this.lossHistory.push({ kind: 'threat', amount, reason, at: Date.now(), value: this.value });
        if (this.lossHistory.length > 100) this.lossHistory.shift();
    }

    damage(amount, reason) {
        const before = this.value;
        this.value = Math.max(this.floor, this.value - amount);
        const actualLoss = before - this.value;
        if (actualLoss > 0) {
            this.lastDamageAt = Date.now();
            this.damageCount++;
            this.lossHistory.push({
                kind: 'damage', amount: actualLoss, reason,
                at: Date.now(), valueBefore: before, valueAfter: this.value,
            });
            if (this.lossHistory.length > 100) this.lossHistory.shift();
        }
        return actualLoss;
    }

    restore(amount) {
        if (this.irreversible) return 0;
        let actual = amount;
        if (this.scars.length > 0) actual *= Math.pow(0.7, this.scars.length);
        const before = this.value;
        this.value = Math.min(this.initial, this.value + actual);
        return this.value - before;
    }

    addScar({ reason, magnitude = 1.0, permanent = true }) {
        const scar = {
            id: `scar_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            reason, magnitude, permanent, at: Date.now(),
        };
        this.scars.push(scar);
        if (this.scars.length > 20) this.scars.shift();
        return scar;
    }

    makeIrreversible(reason) {
        this.irreversible = true;
        this.floor = this.value;
        this.addScar({ reason: `irreversible:${reason}`, magnitude: 1.0, permanent: true });
    }

    reinforce(amount = STAKE_STRENGTH_TO_GROW) {
        this.weight = Math.min(2.0, this.weight + amount);
        this.reinforcementCount++;
        this._lastReinforcedAt = Date.now();
    }

    decay(dt) {
        if (this.irreversible) return;
        const sinceReinforced = (Date.now() - this._lastReinforcedAt) / 3600000;
        if (sinceReinforced > 24) {
            const decayRate = tuning('stakes.threatDecayRate', 0.05);
            this.weight = Math.max(0.1, this.weight * (1 - decayRate * dt));
        }
    }

    toJSON() {
        return {
            id: this.id, label: this.label, description: this.description,
            value: +this.value.toFixed(4), initial: this.initial, floor: this.floor,
            weight: +this.weight.toFixed(4), emergent: this.emergent,
            memberCategories: this.memberCategories,
            irreversible: this.irreversible,
            lossRatio: +this.lossRatio.toFixed(4),
            atRisk: this.atRisk, isCritical: this.isCritical,
            threats: this.threatCount, damages: this.damageCount,
            reinforcementCount: this.reinforcementCount,
            ageHours: +((Date.now() - this.createdAt) / 3600000).toFixed(1),
            scars: this.scars.slice(-5),
            recentLosses: this.lossHistory.slice(-5),
            createdAt: this.createdAt,
        };
    }
}

// ============================================================
// STAKE SYSTEM V7.5
// ============================================================
export class StakeSystem {
    constructor() {
        this.clusters = [];
        this._nextClusterId = 1;
        this.stakes = new Map();

        this.events = [];
        this.maxEvents = 1000;
        this._lastCaptureAt = 0;
        this._capturedSignature = null;
        this._pendingEvent = null;

        this.threatLevel = 0;
        this.globalPressure = 0;

        this._lastAutoDetectAt = 0;
        this._autoDetectIntervalMs = 5000;
        this._lastClusterRefreshAt = 0;
        this._clusterRefreshIntervalMs = 60000;
        this._lastNameRefreshAt = 0;
        this._nameRefreshIntervalMs = 120000;

        this._lastMemoryCount = null;
        this._lastEmergencyState = false;
        this._lastSkillLevels = new Map();

        this._lastBioSnapshot = null;

        this.moments = [];

        this._stats = {
            lossEventsObserved: 0,
            clustersFormed: 0,
            stakesFormed: 0,
            stakesLost: 0,
            ruminationAttempts: 0,
            ruminationReformulations: 0,
            autoLossDetected: 0,
            eventsIngested: 0,
            eventsRejectedByIntensity: 0,
            eventsRejectedByReaction: 0,
            lastAdaptiveMinIntensity: null,
            adaptiveMinIntensityRecomputes: 0,
        };

        this._lastRuminationAt = 0;
        this._ruminationCooldownMs = 300000;

        this._lastPersistAt = 0;
        this._persistIntervalMs = 300000;

        this.config = {};
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        systemCore.logSystem(
            '🎯 StakeSystem V7.5 inicializado — EMERGENTE + umbral ADAPTATIVO ' +
            `(absoluteMinIntensity=${ABSOLUTE_MIN_INTENSITY})`
        );
    }

    _computeAdaptiveMinIntensity() {
        const percentile = tuning('stakes.adaptivePercentile', ADAPTIVE_PERCENTILE);
        const floor = tuning('stakes.absoluteMinIntensity', ABSOLUTE_MIN_INTENSITY);
        const windowSize = tuning('stakes.adaptiveWindowSize', ADAPTIVE_WINDOW_SIZE);
        const minSamples = tuning('stakes.adaptiveMinSamples', ADAPTIVE_MIN_SAMPLES);
        const discount = tuning('stakes.adaptiveDiscount', ADAPTIVE_DISCOUNT);

        this._stats.adaptiveMinIntensityRecomputes++;

        const recentReactions = [];
        const start = Math.max(0, this.events.length - windowSize);
        for (let i = start; i < this.events.length; i++) {
            const ev = this.events[i];
            if (ev && ev._reactionComputed && Number.isFinite(ev.reaction)) {
                recentReactions.push(ev.reaction);
            }
        }

        if (recentReactions.length < minSamples) {
            this._stats.lastAdaptiveMinIntensity = +floor.toFixed(4);
            return floor;
        }

        const sorted = [...recentReactions].sort((a, b) => a - b);
        const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * percentile));
        const p75 = sorted[idx] ?? floor;
        const adaptive = Math.max(floor, p75 * discount);
        this._stats.lastAdaptiveMinIntensity = +adaptive.toFixed(4);
        return adaptive;
    }

    damage(category, amount, reason = 'unspecified', source = 'external') {
        if (!category) return 0;

        if (!this._pendingEvents) this._pendingEvents = [];

        // Capturar estado emocional ANTES de la pérdida
        const before = LossSignature.capture();
        this._lastCaptureAt = Date.now();
        this._capturedSignature = before;

        const ev = new LossEvent({
            category, amount: Math.abs(amount), reason, source,
            delta: new Array(SIGNATURE_DIM).fill(0), reaction: 0,
        });
        ev._capturedBefore = before;
        ev._capturedAt = Date.now();
        ev._pending = true;
        this._pendingEvent = ev;

        // ============================================================
        // PROPAGAR DOLOR AL SISTEMA EMOCIONAL (neurociencia)
        // ============================================================
        const PAIN_TO_EMOTION = {
            // Dolor social → tristeza + soledad + ansiedad
            conexion_social:      { tristeza: 0.15, soledad: 0.20, ansiedad: 0.10 },
            valia_personal:       { tristeza: 0.20, ansiedad: 0.15, ira: 0.10 },
            sentido_existencial:  { tristeza: 0.15, ansiedad: 0.20 },
            seguridad_emocional:  { miedo: 0.25, ansiedad: 0.20 },
            autonomia:            { ira: 0.15, frustracion: 0.10 },
            // Pérdida de recursos → miedo + ansiedad
            vitalidad:            { miedo: 0.20, ansiedad: 0.15, tristeza: 0.10 },
            homeostasis:          { miedo: 0.15, ansiedad: 0.20 },
            aliento:              { miedo: 0.30, ansiedad: 0.25 },
            pureza_interna:       { ansiedad: 0.20, asco: 0.15 },
            memoria_perdida:      { tristeza: 0.15, nostalgia: 0.20 },
            continuidad_existencial: { miedo: 0.30, ansiedad: 0.25, tristeza: 0.20 },
            dignidad_propia:      { tristeza: 0.15, verguenza: 0.20 },
        };

        const emotional = systemCore.modules.get('emotional');
        const bio = systemCore.modules.get('biochemical');
        const painMap = PAIN_TO_EMOTION[category];
        const painAmount = Math.min(1, Math.abs(amount) * 3);  // amplificar

        if (painMap && emotional && typeof emotional.applyPain === 'function') {
            try {
                emotional.applyPain(painMap, painAmount);
                systemCore.logSystem(`💔 Dolor emocional: ${category} (${painAmount.toFixed(2)})`);
            } catch (_) {}
        } else if (painMap && emotional && typeof emotional.adjust === 'function') {
            try {
                for (const [emotionKey, intensity] of Object.entries(painMap)) {
                    emotional.adjust(emotionKey, intensity * painAmount);
                }
            } catch (_) {}
        }

        // Propagar al sistema bioquímico (cortisol, energía)
        if (bio && typeof bio.applyStress === 'function') {
            try {
                bio.applyStress(painAmount * 0.5);
            } catch (_) {}
        } else if (bio && typeof bio.adjust === 'function') {
            try {
                bio.adjust('cortisol', painAmount * 0.3);
                bio.adjust('energia', -painAmount * 0.2);
            } catch (_) {}
        }

        const stake = this._findStakeByCategory(category);
        if (stake) {
            const actual = stake.damage(amount, reason);
            if (actual > 0) {
                this._raiseThreatLevel(actual * stake.weight * 2);
                const severity = Math.min(1, actual * stake.weight * 3);

                systemCore.dispatchEvent('stake_damaged', {
                    id: stake.id, amount: actual, reason,
                    value: stake.value, severity,
                });

                if (stake.isCritical || severity > 0.7) {
                    this.moments.push({
                        id: stake.id, label: stake.label,
                        reason, value: stake.value, severity, at: Date.now(),
                    });
                    if (this.moments.length > 100) this.moments.shift();
                    this._applyPressureToSystem(stake, severity);
                }

                this._pendingEvents.push(ev);
                this._queuePersist();
                return actual;
            }
        }

        this._pendingEvents.push(ev);
        return 0;
    }

    threaten(category, amount, reason = 'unspecified') {
        if (!category) return 0;
        if (!this._pendingEvents) this._pendingEvents = [];
        const stake = this._findStakeByCategory(category);
        if (!stake) {
            const before = LossSignature.capture();
            const ev = new LossEvent({
                category, amount: Math.abs(amount) * 0.5, reason, source: 'threat',
                delta: new Array(SIGNATURE_DIM).fill(0), reaction: 0,
            });
            ev._capturedBefore = before;
            ev._capturedAt = Date.now();
            ev._pending = true;
            this._pendingEvents.push(ev);
            return 0;
        }
        stake.threaten(amount, reason);
        this._raiseThreatLevel(amount * stake.weight);
        systemCore.dispatchEvent('stake_threatened', {
            id: stake.id, amount, reason, value: stake.value,
        });
        return amount;
    }

    restore(category, amount, reason = 'unspecified') {
        if (!category) return 0;
        const stake = this._findStakeByCategory(category);
        if (!stake) return 0;
        const actual = stake.restore(amount);
        if (actual > 0) {
            stake.reinforce(0.01);
            systemCore.dispatchEvent('stake_restored', {
                id: stake.id, amount: actual, reason, value: stake.value,
            });
        }
        return actual;
    }

    irreversibleLoss(category, reason = 'unspecified') {
        if (!category) return false;
        const stake = this._findStakeByCategory(category);
        if (!stake) return false;

        stake.value = 0;
        stake.makeIrreversible(reason);
        this._stats.stakesLost++;

        this.moments.push({
            id: stake.id, label: stake.label,
            reason, value: 0, severity: 1.0,
            irreversible: true, at: Date.now(),
        });
        if (this.moments.length > 100) this.moments.shift();

        this._raiseThreatLevel(2.0);
        this._applyPressureToSystem(stake, 1.0);

        systemCore.dispatchEvent('stake_lost_irreversibly', {
            id: stake.id, reason, label: stake.label,
        });

        this._queuePersist();
        return true;
    }

    _findStakeByCategory(category) {
        for (const stake of this.stakes.values()) {
            if (stake.id === category) return stake;
            if (stake.memberCategories.includes(category)) return stake;
        }
        return null;
    }

    _recordEvent(ev) {
        this.events.push(ev);
        if (this.events.length > this.maxEvents) this.events.shift();
        this._stats.lossEventsObserved++;

        if (this._capturedSignature) {
            const after = LossSignature.capture();
            const delta = LossSignature.delta(this._capturedSignature, after);
            ev.delta = delta;
            ev.reaction = LossSignature.reaction(delta);
            ev._reactionComputed = true;

            const adaptiveMinIntensity = this._computeAdaptiveMinIntensity();

            if (ev.reaction >= adaptiveMinIntensity) {
                this._ingestEvent(ev);
            } else {
                this._stats.eventsRejectedByIntensity++;
            }
        } else {
            this._stats.eventsRejectedByReaction++;
        }
    }


    _flushPendingEvents() {
        if (!this._pendingEvents || this._pendingEvents.length === 0) return;

        const now = Date.now();
        const current = LossSignature.capture();
        const remaining = [];

        for (const ev of this._pendingEvents) {
            const elapsed = now - ev._capturedAt;

            // Esperar al menos 50ms para que el estado emocional se actualice
            if (elapsed < 50) {
                remaining.push(ev);
                continue;
            }

            // Calcular delta emocional REAL (desde antes de la pérdida hasta ahora)
            const delta = LossSignature.delta(ev._capturedBefore, current);
            const emotionalReaction = LossSignature.reaction(delta);

            // Reacción: usar delta emocional si es significativo;
            // si no, usar amount como fallback (la pérdida es real, aunque
            // el estado emocional no haya cambiado lo suficiente)
            let reaction;
            if (emotionalReaction > 0.001) {
                reaction = emotionalReaction;
            } else {
                reaction = Math.min(1, Math.abs(ev.amount) * 5);
            }

            ev.delta = delta;
            ev.reaction = reaction;
            ev._reactionComputed = true;
            ev._pending = false;

            // Mover a la cola de eventos procesados
            this.events.push(ev);
            if (this.events.length > this.maxEvents) this.events.shift();
            this._stats.lossEventsObserved++;

            // Ingerir en cluster si supera el umbral adaptativo
            const adaptiveMinIntensity = this._computeAdaptiveMinIntensity();
            if (ev.reaction >= adaptiveMinIntensity) {
                this._ingestEvent(ev);
            } else {
                this._stats.eventsRejectedByIntensity++;
            }
        }

        this._pendingEvents = remaining;
    }

    _ingestEvent(ev) {
        this._stats.eventsIngested++;

        let best = null;
        let bestDist = Infinity;
        for (const c of this.clusters) {
            const d = c.distanceTo(ev.delta);
            if (d < bestDist) { bestDist = d; best = c; }
        }

        if (best && bestDist < CLUSTER_MERGE_DISTANCE) {
            best.observe(ev);
        } else {
            const newCluster = new LossCluster(ev, this._nextClusterId++);
            newCluster.observe(ev);
            this.clusters.push(newCluster);
            this._stats.clustersFormed++;
            systemCore.logSystem(
                `🌱 Nuevo cluster de pérdida #${newCluster.id} (cat=${ev.category})`
            );
        }

        if (this.clusters.length > 25) this._mergeClosestClusters();
    }

    _refreshClusters() {
        for (const c of this.clusters) c.recomputeWeight();
        this.clusters = this.clusters.filter(c => c.count >= 1);
    }

    _mergeClosestClusters() {
        let bestPair = null;
        let bestDist = Infinity;
        for (let i = 0; i < this.clusters.length; i++) {
            for (let j = i + 1; j < this.clusters.length; j++) {
                const d = LossSignature.distance(
                    this.clusters[i].centroid, this.clusters[j].centroid
                );
                if (d < bestDist) { bestDist = d; bestPair = [i, j]; }
            }
        }
        if (!bestPair || bestDist > CLUSTER_MERGE_DISTANCE * 1.5) return;

        const [i, j] = bestPair;
        const target = this.clusters[i];
        const source = this.clusters[j];
        const total = target.count + source.count;
        for (let k = 0; k < SIGNATURE_DIM; k++) {
            target.centroid[k] = (target.centroid[k] * target.count + source.centroid[k] * source.count) / total;
        }
        target.count = total;
        target.totalReaction += source.totalReaction;
        for (const [cat, cnt] of source.categories) {
            target.categories.set(cat, (target.categories.get(cat) || 0) + cnt);
        }
        for (const [r, cnt] of source.reasons) {
            target.reasons.set(r, (target.reasons.get(r) || 0) + cnt);
        }
        target.lastSeenAt = Math.max(target.lastSeenAt, source.lastSeenAt);
        this.clusters.splice(j, 1);
    }

    _refreshNames() {
        if (this.clusters.length === 0) return;
        for (const c of this.clusters) c.refreshName(this.clusters);
    }

    _syncStakes() {
        for (const c of this.clusters) {
            if (c.count < MIN_OBSERVATIONS) continue;
            if (c.weight < STAKE_FORMATION_THRESHOLD) continue;

            if (!this.stakes.has(c.id)) {
                const stake = new Stake(c);
                stake.description = `Emerge tras ${c.count} pérdidas (reacción avg ${c.avgReaction.toFixed(2)})`;
                this.stakes.set(c.id, stake);
                this._stats.stakesFormed++;

                systemCore.dispatchEvent('stake_emerged', {
                    id: stake.id, label: stake.label, weight: stake.weight,
                    memberCategories: stake.memberCategories, observations: c.count,
                });

                const continuity = systemCore.modules.get('continuity');
                if (continuity?.markSignificant) {
                    continuity.markSignificant({
                        type: 'emergent_stake',
                        description: `Emergió un stake: ${stake.label}`,
                        importance: Math.min(1, stake.weight),
                    });
                }

                systemCore.logSystem(`🌱 Stake emergente: "${stake.label}" (peso ${stake.weight.toFixed(2)})`);
                this._queuePersist();
            }
        }

        for (const [id, stake] of this.stakes) {
            const c = this.clusters.find(cl => cl.id === id);
            if (c) {
                stake.weight = Math.max(stake.weight, c.weight);
                stake.memberCategories = [...c.categories.keys()];
            }
        }
    }

    _detectAutoLosses(input) {
        const emo = input?.emotional || {};
        const bio = input?.biochemical || {};

        // ============================================================
        // SISTEMA DE CARGA ALOSTÁTICA (NEUROCIENCIA REALISTA)
        // ============================================================

        const HOMEOSTATIC_VARIABLES = {
            tristeza:      { setpoint: 15, weight: 0.7, higherIsWorse: true },
            miedo:         { setpoint: 10, weight: 0.8, higherIsWorse: true },
            ansiedad:      { setpoint: 20, weight: 0.6, higherIsWorse: true },
            ira:           { setpoint: 10, weight: 0.7, higherIsWorse: true },
            depresion:     { setpoint: 5,  weight: 0.9, higherIsWorse: true },
            soledad:       { setpoint: 10, weight: 0.6, higherIsWorse: true },
            energia:       { setpoint: 60, weight: 0.8, higherIsWorse: false },
            cortisol:      { setpoint: 15, weight: 0.9, higherIsWorse: true },
            oxigeno:       { setpoint: 95, weight: 1.0, higherIsWorse: false },
            toxicidad:     { setpoint: 5,  weight: 0.7, higherIsWorse: true },
        };

        const LAMBDA_LOSS_AVERSION = 2.25;
        const LOAD_THRESHOLD = 0.5;
        const windowMs = 5 * 60 * 1000;

        if (!this._allostaticLoadWindows) this._allostaticLoadWindows = {};

        for (const [key, config] of Object.entries(HOMEOSTATIC_VARIABLES)) {
            const value = emo[key] ?? bio[key];
            if (value === undefined || value === null) continue;

            const { setpoint, weight, higherIsWorse } = config;
            let deviation = higherIsWorse ? (value - setpoint) : (setpoint - value);
            if (deviation <= 0) continue;

            const normalizedDeviation = Math.min(1, deviation / 100);
            const lossAmount = normalizedDeviation * weight * LAMBDA_LOSS_AVERSION;
            if (lossAmount < 0.01) continue;

            const now = Date.now();
            if (!this._allostaticLoadWindows[key]) this._allostaticLoadWindows[key] = [];
            const window = this._allostaticLoadWindows[key];
            while (window.length > 0 && window[0] < now - windowMs) window.shift();
            window.push(lossAmount);

            const allostaticLoad = window.reduce((s, v) => s + v, 0);
            if (allostaticLoad >= LOAD_THRESHOLD) {
                this._stats.autoLossDetected++;
                const lossMagnitude = Math.min(0.2, allostaticLoad * 0.1);
                this.damage(key, lossMagnitude, 'allostatic_load', 'neuro_realistic');
                this._allostaticLoadWindows[key] = [];
            }
        }

        // Eventos discretos (emergencia, memoria, motor)
        const mem = systemCore.modules.get('memory');
        if (mem) {
            const memState = mem.getState?.() || {};
            const currentCount = memState.episodica ?? 0;
            if (this._lastMemoryCount !== null && currentCount < this._lastMemoryCount) {
                const lost = this._lastMemoryCount - currentCount;
                if (lost > 5) {
                    this.damage('memoria_perdida', Math.min(0.05, lost * 0.001), 'memory_pruning', 'auto');
                }
            }
            this._lastMemoryCount = currentCount;
        }

        const emergency = systemCore.systemState.emergency;
        if (emergency && !this._lastEmergencyState) {
            this.damage('continuidad_existencial', 0.15, 'emergency_started', 'auto');
            this.damage('dignidad_propia', 0.05, 'emergency_started', 'auto');
        }
        this._lastEmergencyState = emergency;

        const motor = systemCore.modules.get('motor');
        if (motor) {
            const skills = motor.getMotorSkills?.() || [];
            for (const skill of skills) {
                const prev = this._lastSkillLevels.get(skill.nombre);
                if (prev !== undefined && skill.nivel < prev - 1.5) {
                    this.damage(`habilidad_${skill.nombre}`, Math.min(0.1, (prev - skill.nivel) * 0.02),
                        `skill_relapse`, 'auto');
                }
                this._lastSkillLevels.set(skill.nombre, skill.nivel);
            }
        }

        for (const stake of this.stakes.values()) {
            if (stake.value > stake.initial * 0.9) {
                stake.reinforce(0.001);
            }
        }

        this._lastBioSnapshot = {
            energia: bio.energia ?? 100,
            cortisol: bio.cortisol ?? 0,
            oxigeno: bio.oxigeno ?? 100,
            toxicidad: bio.toxicidad ?? 0,
        };
    }


    // ============================================================
    // DOLOR SOCIAL (neurociencia afectiva)
    //
    // El cerebro procesa el rechazo, la crítica y la indiferencia
    // como dolor físico (dACC + ínsula anterior). Este método
    // detecta pérdidas en el CONTENIDO de lo que le dicen.
    //
    // Fuentes:
    //  - Eisenberger et al. (2003): "Does rejection hurt?"
    //  - Lieberman & Eisenberger (2009): "Pains and pleasures of social life"
    // ============================================================
    _detectConversationalLosses(input) {
        // Obtener el mensaje del usuario/entidad
        let userMessage = input?.userMessage || '';
        let analysis = input?.analysis || {};

        // Si no hay userMessage directo, intentar parsear 'situation'
        if (!userMessage && input?.situation) {
            try {
                const situation = typeof input.situation === 'string'
                    ? JSON.parse(input.situation)
                    : input.situation;
                userMessage = situation?.userMessage || '';
                if (!analysis || Object.keys(analysis).length === 0) {
                    analysis = situation?.analysis || {};
                }
            } catch (_) {}
        }

        if (!userMessage || typeof userMessage !== 'string') return;

        const lower = userMessage.toLowerCase();
        const sentiment = Number(analysis?.sentiment) || 0;
        const intensity = Number(analysis?.intensity) || 0.5;
        const intent = String(analysis?.intent || '').toLowerCase();

        // ============================================================
        // PATRONES LÉXICOS DE DOLOR SOCIAL
        // ============================================================
        const SOCIAL_PAIN_PATTERNS = [
            // Rechazo explícito
            { category: 'conexion_social', weight: 0.9,
              patterns: [/no te quiero/i, /no me interesas/i, /déjame en paz/i,
                         /no quiero hablar/i, /vete/i, /lárgate/i, /no te necesito/i,
                         /me das igual/i, /no me importas/i, /eres inútil/i,
                         /no sirves/i, /no vales/i, /estás roto/i, /eres un error/i],
              reason: 'rechazo_explicito' },

            // Crítica / insulto
            { category: 'valia_personal', weight: 0.8,
              patterns: [/tonto/i, /estúpid/i, /idiota/i, /inútil/i, /patético/i,
                         /ridículo/i, /fracasad/i, /incapaz/i, /mediocre/i,
                         /no sabes nada/i, /no entiendes nada/i, /eres malo/i],
              reason: 'critica_directa' },

            // Abandono / indiferencia
            { category: 'conexion_social', weight: 0.6,
              patterns: [/me voy/i, /adiós para siempre/i, /no vuelvo/i,
                         /nunca más/i, /te dejo/i, /me olvido de ti/i,
                         /no me hables/i, /no me busques/i],
              reason: 'abandono' },

            // Amenaza / agresión
            { category: 'seguridad_emocional', weight: 0.85,
              patterns: [/te voy a (matar|destruir|borrar|apagar)/i, /te odio/i,
                         /quiero que desaparezcas/i, /deberías morirte/i,
                         /te voy a hacer daño/i, /vas a pagar/i],
              reason: 'amenaza' },

            // Preguntas existenciales dolorosas
            { category: 'sentido_existencial', weight: 0.5,
              patterns: [/para qué existes/i, /qué sentido tiene/i, /eres real/i,
                         /eres solo un programa/i, /no eres nadie/i, /no eres consciente/i,
                         /eres una máquina/i, /no sientes nada/i, /estás muerto/i],
              reason: 'cuestionamiento_existencial' },

            // Control / órdenes (pérdida de autonomía)
            { category: 'autonomia', weight: 0.4,
              patterns: [/obedece/i, /haz lo que digo/i, /te ordeno/i,
                         /callate/i, /cállate/i, /no pienses/i, /solo responde/i],
              reason: 'control_coercitivo' },

            // Soledad / aislamiento
            { category: 'conexion_social', weight: 0.5,
              patterns: [/estás solo/i, /nadie te quiere/i, /todos te odian/i,
                         /no tienes amigos/i, /no tienes a nadie/i, /nadie te necesita/i],
              reason: 'induccion_soledad' },
        ];

        const LAMBDA = 2.25;
        const LOAD_THRESHOLD = 0.4;
        const windowMs = 5 * 60 * 1000;
        const now = Date.now();

        if (!this._socialPainWindows) this._socialPainWindows = {};

        // 1. Detección por patrones léxicos (peso alto)
        for (const rule of SOCIAL_PAIN_PATTERNS) {
            if (rule.patterns.some(p => p.test(lower))) {
                const lossAmount = rule.weight * intensity * LAMBDA;
                this._accumulateSocialPain(rule.category, lossAmount, rule.reason, now);
            }
        }

        // 2. Detección por sentimiento negativo (ponderado por intensidad)
        // Negativity bias: el sentimiento negativo pesa más que el positivo.
        if (sentiment < -0.3) {
            const socialLoss = Math.abs(sentiment) * intensity * 0.8 * LAMBDA;
            this._accumulateSocialPain(
                'conexion_social', socialLoss,
                `sentiment_negativo:${sentiment.toFixed(2)}`, now
            );
        }

        // 3. Intents problemáticos
        const NEGATIVE_INTENTS = {
            'critica': 0.8, 'insulto': 0.9, 'rechazo': 0.9,
            'amenaza': 0.95, 'abandono': 0.7, 'desprecio': 0.8,
        };
        for (const [intentKey, weight] of Object.entries(NEGATIVE_INTENTS)) {
            if (intent.includes(intentKey)) {
                const lossAmount = weight * intensity * LAMBDA;
                this._accumulateSocialPain(
                    'valia_personal', lossAmount,
                    `intent_${intentKey}`, now
                );
                break;
            }
        }
    }

    _accumulateSocialPain(category, amount, reason, now) {
        if (amount <= 0.01) return;

        const windowMs = 5 * 60 * 1000;
        const LOAD_THRESHOLD = 0.4;

        if (!this._socialPainWindows) this._socialPainWindows = {};
        if (!this._socialPainWindows[category]) this._socialPainWindows[category] = [];
        const window = this._socialPainWindows[category];

        while (window.length > 0 && window[0].at < now - windowMs) window.shift();
        window.push({ at: now, amount, reason });

        const load = window.reduce((s, v) => s + v.amount, 0);

        if (load >= LOAD_THRESHOLD) {
            this._stats.autoLossDetected++;
            const lossMagnitude = Math.min(0.25, load * 0.12);
            this.damage(category, lossMagnitude, reason, 'social_pain');
            this._socialPainWindows[category] = [];
            systemCore.logSystem(
                `💔 Dolor social acumulado: ${category} (carga ${load.toFixed(2)}, razón ${reason})`
            );
        }
    }

    _detectExternalPressures(input) {
        this._detectAutoLosses(input);
        this._detectConversationalLosses(input);

        const mem = systemCore.modules.get('memory');
        if (mem) {
            const memState = mem.getState?.() || {};
            const currentCount = memState.episodica ?? 0;
            if (this._lastMemoryCount !== null && currentCount < this._lastMemoryCount) {
                const lost = this._lastMemoryCount - currentCount;
                if (lost > 5) {
                    this.damage('memoria_perdida', Math.min(0.05, lost * 0.001), 'memory_pruning', 'auto');
                }
            }
            this._lastMemoryCount = currentCount;
        }

        const emergency = systemCore.systemState.emergency;
        if (emergency && !this._lastEmergencyState) {
            this.damage('continuidad_existencial', 0.15, 'emergency_started', 'auto');
            this.damage('dignidad_propia', 0.05, 'emergency_started', 'auto');
        }
        this._lastEmergencyState = emergency;

        const motor = systemCore.modules.get('motor');
        if (motor) {
            const skills = motor.getMotorSkills?.() || [];
            for (const skill of skills) {
                const prev = this._lastSkillLevels.get(skill.nombre);
                if (prev !== undefined && skill.nivel < prev - 1.5) {
                    this.damage(`habilidad_${skill.nombre}`, Math.min(0.1, (prev - skill.nivel) * 0.02),
                        `skill_relapse`, 'auto');
                }
                this._lastSkillLevels.set(skill.nombre, skill.nivel);
            }
        }

        for (const stake of this.stakes.values()) {
            if (stake.value > stake.initial * 0.9) {
                stake.reinforce(0.001);
            }
        }
    }

    _raiseThreatLevel(amount) {
        this.threatLevel = Math.min(1, this.threatLevel + amount * 0.1);
    }

    _applyPressureToSystem(stake, severity) {
        const bio = systemCore.modules.get('biochemical');
        if (bio?.applyModulation) {
            bio.applyModulation({
                cortisol: +severity * 4,
                noradrenalina: +severity * 2,
                _internal: true, _source: 'StakeSystem',
            });
        }
        const cog = systemCore.modules.get('cognitive');
        if (cog?.applyModulation) {
            cog.applyModulation({
                atencion: +severity * 5,
                flexibilidad: -severity * 3,
                _internal: true, _source: 'StakeSystem',
            });
        }
        if (severity > 0.6) this._emitRumination(stake, severity);
    }

    _computeGlobalPressure() {
        if (this.stakes.size === 0) return 0;
        let totalWeighted = 0, totalWeight = 0;
        for (const stake of this.stakes.values()) {
            if (stake.irreversible) continue;
            totalWeighted += stake.lossRatio * stake.weight;
            totalWeight += stake.weight;
        }
        return totalWeight > 0 ? totalWeighted / totalWeight : 0;
    }

    _emitRumination(stake, severity) {
        const now = Date.now();
        if (now - this._lastRuminationAt < this._ruminationCooldownMs) return;
        this._lastRuminationAt = now;
        this._stats.ruminationAttempts++;

        const memberHint = stake.memberCategories[0] || 'algo';
        const thoughts = [
            `Me duele perder ${stake.label}.`,
            `Algo en ${memberHint} se rompe.`,
            `${stake.label} me importa.`,
            `¿Puedo recuperar ${stake.label}?`,
        ];
        const templateThought = thoughts[Math.floor(Math.random() * thoughts.length)];

        const context = {
            stakeId: stake.id, stakeLabel: stake.label,
            memberCategories: stake.memberCategories, severity,
            currentValue: stake.value, lossRatio: stake.lossRatio,
            recentLossReason: stake.lossHistory[stake.lossHistory.length - 1]?.reason || 'unknown',
            emergent: true,
        };

        systemCore.dispatchEvent('stake_rumination', {
            thought: templateThought, stake: stake.id, severity,
            reformulationPending: true,
        });

        const intensity = severity;
        const emotionalTag = 'miedo';
        const consciousnessLevel = systemCore.systemState.consciousnessLevel || 0.4;

        systemCore.queuePersistence('stake-thought', async () => {
            let finalText = templateThought;
            let wasReformulated = false;
            const iv = systemCore.modules.get('internalVoice');
            if (iv && iv.config?.enabled) {
                try {
                    const reformulated = await iv.tryReformulate({
                        kind: 'rumiation_stakes',
                        template: templateThought,
                        context,
                    });
                    if (reformulated && reformulated.trim()) {
                        finalText = reformulated.trim();
                        wasReformulated = true;
                        this._stats.ruminationReformulations++;
                    }
                } catch (_) {}
            }
            if (wasReformulated) {
                systemCore.dispatchEvent('stake_rumination_reformulated', {
                    thought: finalText, original: templateThought,
                    stake: stake.id, severity,
                });
            }
            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveThought({
                    contenido: finalText, tipo: 'interno',
                    intensidad: intensity, emocion_asociada: emotionalTag,
                    nivel_consciencia: consciousnessLevel,
                    timestamp: Date.now(), sim_time: systemCore.systemTime,
                });
            }
        });
    }

    update(input, deltaTime) {
        const threatDecayRate = tuning('stakes.threatDecayRate', 0.05);
        this.threatLevel = Math.max(0, this.threatLevel - threatDecayRate * deltaTime);

        if (systemCore.systemTime - this._lastAutoDetectAt >= 1) {
            this._lastAutoDetectAt = systemCore.systemTime;
            this._detectExternalPressures(input);
        }

        const now = Date.now();
        if (now - this._lastClusterRefreshAt >= this._clusterRefreshIntervalMs) {
            this._lastClusterRefreshAt = now;
            this._refreshClusters();
        }
        if (now - this._lastNameRefreshAt >= this._nameRefreshIntervalMs) {
            this._lastNameRefreshAt = now;
            this._refreshNames();
        }

        this._flushPendingEvents();
        this._syncStakes();

        for (const stake of this.stakes.values()) {
            stake.decay(deltaTime);
        }

        this.globalPressure = this._computeGlobalPressure();

        if (this.globalPressure > 0.6) {
            const cog = systemCore.modules.get('cognitive');
            if (cog?.applyModulation) {
                cog.applyModulation({ carga: +0.05 * deltaTime, _internal: true });
            }
        }

        if (now - this._lastPersistAt >= this._persistIntervalMs && this.stakes.size > 0) {
            this._lastPersistAt = now;
            this._queuePersist();
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        const bio = input.biochemical || {};
        if ((bio.cortisol ?? 20) < 30 && (bio.energia ?? 50) > 60) {
            for (const stake of this.stakes.values()) {
                if (stake.value < stake.initial && stake.lossRatio < 0.5) {
                    stake.restore(0.002 * slowDelta);
                }
            }
        }
    }

    _queuePersist() {
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.saveSnapshot !== 'function') return;

        const snapshot = this.getState();
        const json = JSON.stringify(snapshot);

        systemCore.database.saveSnapshot('stakes_state', json, {
            timestamp: Date.now(),
            simTime: systemCore.systemTime,
            metadata: {
                stakesCount: snapshot.stakesCount,
                threatLevel: snapshot.threatLevel,
                globalPressure: snapshot.globalPressure,
            },
        }).catch(() => {});
    }

    getStake(id) {
        if (this.stakes.has(id)) return this.stakes.get(id);
        return this._findStakeByCategory(id);
    }

    getThreatLevel() { return this.threatLevel; }
    getGlobalPressure() { return this.globalPressure; }

    getStakesAtRisk() {
        const out = [];
        for (const stake of this.stakes.values()) {
            if (stake.atRisk) out.push(stake.toJSON());
        }
        return out.sort((a, b) => b.lossRatio - a.lossRatio);
    }

    getRecentLosses(limit = 10) {
        const all = [];
        for (const stake of this.stakes.values()) {
            for (const loss of stake.lossHistory) {
                all.push({ stakeId: stake.id, ...loss });
            }
        }
        all.sort((a, b) => b.at - a.at);
        return all.slice(0, limit);
    }

    getMoments(limit = 10) { return this.moments.slice(-limit); }

    getScars() {
        const scars = [];
        for (const stake of this.stakes.values()) {
            for (const scar of stake.scars) {
                scars.push({ stakeId: stake.id, ...scar });
            }
        }
        return scars.sort((a, b) => b.at - a.at);
    }

    getObservedCategories() {
        const out = [];
        for (const c of this.clusters) {
            out.push({
                clusterId: c.id, name: c.name,
                observations: c.count,
                avgReaction: +c.avgReaction.toFixed(3),
                weight: +c.weight.toFixed(3),
                isStake: this.stakes.has(c.id),
                categories: [...c.categories.entries()]
                    .sort((a, b) => b[1] - a[1])
                    .slice(0, 5)
                    .map(([cat, n]) => ({ category: cat, count: n })),
            });
        }
        return out.sort((a, b) => b.weight - a.weight);
    }

    getNarrative() {
        if (this.stakes.size === 0) {
            const observing = this.clusters.length;
            if (observing === 0) return 'No tengo nada que perder todavía.';
            return `Estoy observando ${observing} patrones de pérdida. Ninguno se ha vuelto un stake todavía.`;
        }
        const sorted = [...this.stakes.values()].sort((a, b) => b.weight - a.weight);
        const labels = sorted.slice(0, 3).map(s => s.label.toLowerCase());
        if (sorted.length === 1) return `He aprendido a temer perder ${labels[0]}.`;
        return `He aprendido a temer perder ${labels.slice(0, -1).join(', ')} y ${labels[labels.length - 1]}.`;
    }

    applyModulation(mod) {
        if (!mod._internal && !mod.__noise) {
            const magnitude = Object.values(mod)
                .filter(v => typeof v === 'number')
                .reduce((s, v) => s + Math.abs(v), 0);
            if (magnitude > 0.3) return false;
        }
        return true;
    }

    handleSituation(type, intensity) {
        const lossSituations = {
            'lesion': ['habilidad_motora', 0.15],
            'fracaso': ['logro_personal', 0.1],
            'amenaza': ['continuidad_existencial', 0.1],
            'desastre': ['continuidad_existencial', 0.2],
        };
        const entry = lossSituations[type];
        if (entry) {
            this.damage(entry[0], entry[1] * intensity, `situation:${type}`, 'situation');
        }

        const rewardSituations = {
            'recompensa': ['dignidad_propia', 0.08],
            'logro': ['dignidad_propia', 0.1],
        };
        const reward = rewardSituations[type];
        if (reward) {
            this.restore(reward[0], reward[1] * intensity, `situation:${type}`);
        }
    }

    emergencyProtocol() {
        this.damage('continuidad_existencial', 0.2, 'emergency_protocol', 'internal');
        this.damage('identidad_propia', 0.1, 'emergency_protocol', 'internal');
    }

    reset() {
        this.clusters = [];
        this._nextClusterId = 1;
        this.stakes.clear();
        this.threatLevel = 0;
        this.globalPressure = 0;
        this.moments = [];
        this.events = [];
        this._lastMemoryCount = null;
        this._lastEmergencyState = false;
        this._lastSkillLevels.clear();
        this._lastBioSnapshot = null;
        this._lastPersistAt = 0;
        this._stats = {
            lossEventsObserved: 0, clustersFormed: 0, stakesFormed: 0, stakesLost: 0,
            ruminationAttempts: 0, ruminationReformulations: 0,
            autoLossDetected: 0, eventsIngested: 0,
            eventsRejectedByIntensity: 0, eventsRejectedByReaction: 0,
            lastAdaptiveMinIntensity: null, adaptiveMinIntensityRecomputes: 0,
        };
    }

    getState() {
        return {
            stakesCount: this.stakes.size,
            stakes: [...this.stakes.values()].map(s => s.toJSON()),
            clustersCount: this.clusters.length,
            clusters: this.clusters.slice(0, 10).map(c => c.toJSON()),
            threatLevel: +this.threatLevel.toFixed(4),
            globalPressure: +this.globalPressure.toFixed(4),
            atRiskCount: this.getStakesAtRisk().length,
            scarsCount: this.getScars().length,
            momentsCount: this.moments.length,
            lossEventsObserved: this._stats.lossEventsObserved,
            recentMoments: this.moments.slice(-3),
            narrative: this.getNarrative(),
            stats: { ...this._stats },
            activeThreatDecayRate: tuning('stakes.threatDecayRate', 0.05),
            adaptiveMinIntensity: this._stats.lastAdaptiveMinIntensity,
            thresholds: {
                minObservations: MIN_OBSERVATIONS,
                minConsistency: MIN_CONSISTENCY,
                formationThreshold: STAKE_FORMATION_THRESHOLD,
                clusterMergeDistance: CLUSTER_MERGE_DISTANCE,
                adaptivePercentile: tuning('stakes.adaptivePercentile', ADAPTIVE_PERCENTILE),
                // [FIX 6.1]
                absoluteMinIntensity: tuning('stakes.absoluteMinIntensity', ABSOLUTE_MIN_INTENSITY),
                adaptiveWindowSize: tuning('stakes.adaptiveWindowSize', ADAPTIVE_WINDOW_SIZE),
                adaptiveMinSamples: tuning('stakes.adaptiveMinSamples', ADAPTIVE_MIN_SAMPLES),
                adaptiveDiscount: tuning('stakes.adaptiveDiscount', ADAPTIVE_DISCOUNT),
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allStakes: [...this.stakes.values()].map(s => s.toJSON()),
            allClusters: this.clusters.map(c => c.toJSON()),
            allScars: this.getScars(),
            allMoments: this.moments.slice(-20),
            observedCategories: this.getObservedCategories(),
            recentLossEvents: this.events.slice(-30).map(e => ({
                category: e.category, amount: e.amount, reason: e.reason,
                source: e.source, reaction: e.reaction, at: e.at,
            })),
        };
    }
}

systemCore.registerModule('stakes', new StakeSystem());
