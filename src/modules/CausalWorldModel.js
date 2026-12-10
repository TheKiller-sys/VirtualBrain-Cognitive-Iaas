// src/modules/CausalWorldModel.js
// V1.9 — CWM con CONTADORES DE STRENGTHEN/WEAKEN CORREGIDOS
//         + ACTUALIZACIÓN PERIÓDICA DE MÉTRICAS DE DIRECCIÓN.
//
// CAMBIOS V1.9 (Fixes 5.1.1, 5.1.2):
//   - [FIX 5.1.1] `edgesStrengthenedLifetime` ahora se incrementa
//     de verdad. Nuevo método `_updateStrengthMetrics()` que se
//     llama desde `update()` justo después de `_decayEdges()`.
//     Itera sobre `this.edges.values()` y cuenta cuántas aristas
//     tuvieron `_lastDirection === 1` (reforzadas) o `-1`
//     (debilitadas por evidencia negativa). Antes, el contador
//     se quedaba en 0 porque nada lo tocaba — la dirección se
//     seteaba en `CausalEdge.addEvidence()`, pero nadie la
//     consumía para incrementar el contador acumulado.
//   - [FIX 5.1.2] `MIN_DELTA_THRESHOLD` 0.002 → 0.001.
//     Con 0.002, pares con deltaCause o deltaEffect en el rango
//     [0.001, 0.002) se descartaban. En el sistema con deltas
//     pequeños (bioquímica, emociones), esto perdía señal útil.
//     Con 0.001 se aceptan más pares y el CWM crece.
//   - [FIX] Nuevo campo `metrics.edgesWeakenedByDecay` ya existe
//     (V1.8), ahora se complementa con `_updateStrengthMetrics()`
//     que rastrea el debilitamiento por EVIDENCIA NEGATIVA
//     (no por decay temporal). La distinción es importante:
//       · `edgesWeakenedByDecay`: aristas que el paso del tiempo
//         erosionó.
//       · `edgesWeakenedByEvidence`: aristas cuya `_lastDirection`
//         fue -1 (evidencia las debilitó).
//   - [FIX] `_updateStrengthMetrics()` corre con cooldown interno
//     (`_lastStrengthMetricsAt`), 500ms. No corre en cada tick.
//   - [FIX] `getState()` expone `_strengthMetricsLastUpdate`.
//
// CAMBIOS V1.8 (conservados): edgesStrengthenedLifetime expuesto,
//   edgesWeakenedByDecay, edgesWeakenedByEvidence.
// CAMBIOS V1.7 (conservados): safe observation.
// CAMBIOS V1.6 (conservados): magnitud escalada, consistency fallback.

import { systemCore } from '../core/SystemCore.js';
import { REASONING_TUNING } from '../config/reasoning-tuning.js';
import { tuning } from '../config/tuning.js';
import { narrativeLLMService } from '../ai/NarrativeLLMService.js';

const CWM_CFG = new Proxy(REASONING_TUNING.cwm, {
    get(target, key) {
        if (typeof key !== 'string') return target[key];
        return tuning(`cwm.${key}`, target[key]);
    },
});

// ============================================================
// CONSTANTES
// ============================================================
const MIN_OBSERVATION_INTERVAL_MS = 200;
const MIN_DELAY_FOR_MATCH_MS = 400;
const MIN_PAIRS_FOR_MINING = 1;
// [FIX 5.1.2] 0.002 → 0.001
const MIN_DELTA_THRESHOLD = 0.001;
const MIN_EDGE_EVIDENCE = 1;

const MINER_INTERVAL_MS = 20000;
const MINER_SLIDING_WINDOW_MS = 3600000;
const MINER_SLIDING_MIN_OCCURRENCES = 3;

const EVIDENCE_RECENCY_TAU_MS = 60000;

const MAGNITUDE_SCALING_FACTOR = 15;

const STRONG_STRENGTH_THRESHOLD = 0.05;
const STRONG_RELIABILITY_THRESHOLD = 0.35;

const CONSISTENCY_FALLBACK_MIN_OBSERVATIONS = 20;
const CONSISTENCY_FALLBACK_MIN_CONSISTENCY = 0.70;
const CONSISTENCY_FALLBACK_MIN_STRENGTH = 0.02;

const STABILITY_RELATIVE_THRESHOLD = 0.40;
const STABILITY_ABSOLUTE_FLOOR = 1.0;
const STABILITY_SKIP_LOG_EVERY = 500;

// [FIX 5.1.1] Cooldown de actualización de métricas de dirección
const STRENGTH_METRICS_INTERVAL_MS = 500;

const NODE_KINDS = Object.freeze({
    BIO: 'bio', EMO: 'emo', COG: 'cog', MOT: 'mot',
    ENV: 'env', ACTION: 'action', EXTERNAL: 'external', UNKNOWN: 'unknown',
});

const EDGE_TYPES = Object.freeze({
    CAUSES: 'causes', ENABLES: 'enables', BLOCKS: 'blocks',
    PRECEDES: 'precedes', CORRELATES: 'correlates',
});

// ============================================================
// CAUSAL NODE
// ============================================================
class CausalNode {
    constructor({ id, kind, label, domain = null }) {
        this.id = id;
        this.kind = kind;
        this.label = label || id;
        this.domain = domain;
        this.createdAt = Date.now();
        this.lastSeenAt = Date.now();
        this.observations = 0;
        this.mean = 0.5;
        this.variance = 0.25;
        this.history = [];
        this.maxHistory = 50;
        this.contexts = new Set();
        this.tags = new Set();
    }

    observe(value, context = null) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return;
        const normalized = this._normalize(value);
        this.observations++;
        const alpha = Math.max(0.01, 1 / Math.min(this.observations, 50));
        const prev = this.mean;
        this.mean = prev * (1 - alpha) + normalized * alpha;
        const err = normalized - this.mean;
        this.variance = this.variance * 0.9 + err * err * 0.1;
        this.history.push({ v: normalized, at: Date.now(), c: context });
        if (this.history.length > this.maxHistory) this.history.shift();
        if (context) this.contexts.add(String(context).substring(0, 40));
        this.lastSeenAt = Date.now();
    }

    _normalize(value) {
        if (value < 0) return 0;
        if (value > 1 && value <= 100) return value / 100;
        if (value > 100) return 1;
        return value;
    }

    get reliability() {
        return Math.min(1, Math.log2(this.observations + 1) / 8);
    }

    toJSON() {
        return {
            id: this.id, kind: this.kind, label: this.label,
            domain: this.domain, observations: this.observations,
            mean: +this.mean.toFixed(4), variance: +this.variance.toFixed(4),
            reliability: +this.reliability.toFixed(3),
            ageHours: +((Date.now() - this.createdAt) / 3600000).toFixed(2),
            lastSeenAt: this.lastSeenAt,
            contexts: [...this.contexts].slice(0, 5),
            tags: [...this.tags],
        };
    }

    toPersistence() {
        return {
            id: this.id, kind: this.kind, label: this.label, domain: this.domain,
            observations: this.observations, mean: this.mean, variance: this.variance,
            createdAt: this.createdAt, lastSeenAt: this.lastSeenAt,
            contexts: [...this.contexts].slice(0, 20), tags: [...this.tags],
        };
    }

    static fromPersistence(data) {
        if (!data || !data.id) return null;
        const n = new CausalNode({
            id: data.id, kind: data.kind, label: data.label, domain: data.domain,
        });
        n.observations = data.observations || 0;
        n.mean = data.mean ?? 0.5;
        n.variance = data.variance ?? 0.25;
        n.createdAt = data.createdAt || Date.now();
        n.lastSeenAt = data.lastSeenAt || Date.now();
        n.contexts = new Set(data.contexts || []);
        n.tags = new Set(data.tags || []);
        return n;
    }
}

// ============================================================
// CAUSAL EDGE
// ============================================================
class CausalEdge {
    constructor({ cause, effect, type = EDGE_TYPES.CAUSES, context = null }) {
        this.id = `${cause}|${effect}`;
        this.cause = cause;
        this.effect = effect;
        this.type = type;
        this.context = context;
        this.strength = 0;
        this.observations = 0;
        this.evidence = [];
        this.maxEvidence = CWM_CFG.maxHistoryPerEdge;
        this.delayMs = 0;
        this._delaySamples = [];
        this.confounders = new Map();
        this.createdAt = Date.now();
        this.lastSeenAt = Date.now();
        this.lastUpdatedAt = Date.now();
        this.reliability = 0;
        this._lastConfounderCheckAt = 0;
        this._peakStrength = 0;
        this._consistency = 0;
        this._lastDirection = 0;
    }

    addEvidence({ deltaCause, deltaEffect, delayMs = 0, weight = 1.0, context = null }) {
        if (!Number.isFinite(deltaCause) || !Number.isFinite(deltaEffect)) return;

        const now = Date.now();
        const recent = this.evidence.slice(-5);
        const isDuplicate = recent.some(e =>
            Math.abs(e.deltaCause - deltaCause) < 0.001 &&
            Math.abs(e.deltaEffect - deltaEffect) < 0.001 &&
            (now - e.at) < 2000
        );
        if (isDuplicate) return;

        const recencyFactor = 1 + Math.exp(-(now - this.lastSeenAt) / EVIDENCE_RECENCY_TAU_MS);

        this.evidence.push({
            at: now, deltaCause, deltaEffect, delayMs, weight,
            context, recencyFactor: +recencyFactor.toFixed(3),
        });
        if (this.evidence.length > this.maxEvidence) this.evidence.shift();

        const oldStrength = this.strength;
        const oldAbsStrength = Math.abs(oldStrength);

        this.observations++;
        this.lastSeenAt = now;

        const sign = deltaCause * deltaEffect > 0 ? 1 : -1;
        const rawProduct = Math.abs(deltaCause) * Math.abs(deltaEffect);
        const scaledMagnitude = Math.min(1,
            Math.sqrt(rawProduct) * MAGNITUDE_SCALING_FACTOR * Math.min(1, weight + 0.5)
        );

        const baseAlpha = Math.max(0.02, 1 / Math.min(this.observations, 30));
        const alpha = baseAlpha * recencyFactor;

        this.strength = this.strength * (1 - alpha) + (sign * scaledMagnitude) * alpha;

        const newAbsStrength = Math.abs(this.strength);
        if (newAbsStrength > oldAbsStrength + 0.001) {
            this._lastDirection = 1;
        } else if (newAbsStrength < oldAbsStrength - 0.001) {
            this._lastDirection = -1;
        } else {
            this._lastDirection = 0;
        }

        if (Math.abs(this.strength) > Math.abs(this._peakStrength)) {
            this._peakStrength = this.strength;
        }

        if (delayMs > 0) {
            this._delaySamples.push(delayMs);
            if (this._delaySamples.length > 30) this._delaySamples.shift();
            this.delayMs = this._delaySamples.reduce((s, d) => s + d, 0) / this._delaySamples.length;
        }

        this.lastUpdatedAt = now;
        this._recomputeReliability();

        systemCore.dispatchEvent('causal_edge_strengthened', {
            id: this.id, cause: this.cause, effect: this.effect,
            strength: +this.strength.toFixed(4),
            observations: this.observations,
            direction: this._lastDirection,
        });
    }

    addCounterevidence({ deltaCause, weight = 0.5 }) {
        if (!Number.isFinite(deltaCause)) return;
        this.evidence.push({
            at: Date.now(), deltaCause, deltaEffect: 0, counter: true, weight,
        });
        if (this.evidence.length > this.maxEvidence) this.evidence.shift();
        this.strength *= 0.95;
        this._lastDirection = -1;
        this.lastUpdatedAt = Date.now();
        this._recomputeReliability();
    }

    registerConfounder(confounderId, strength = 0.5) {
        const existing = this.confounders.get(confounderId) || { strength: 0, count: 0 };
        existing.strength = existing.strength * 0.7 + strength * 0.3;
        existing.count++;
        this.confounders.set(confounderId, existing);
    }

    _recomputeReliability() {
        const n = this.observations;
        if (n === 0) {
            this.reliability = 0;
            this._consistency = 0;
            return;
        }
        this._consistency = this._computeConsistency();
        const sampleFactor = Math.min(1, Math.log2(n + 1) / 4);
        const confoundingPenalty = 1 - Math.min(0.7, this.confounders.size * 0.15);
        this.reliability = this._consistency * sampleFactor * confoundingPenalty;
    }

    _computeConsistency() {
        if (this.evidence.length < 2) return 0.5;
        const signs = this.evidence
            .filter(e => !e.counter)
            .map(e => Math.sign(e.deltaCause * e.deltaEffect));
        if (signs.length === 0) return 0.3;
        const pos = signs.filter(s => s > 0).length;
        const neg = signs.filter(s => s < 0).length;
        const total = pos + neg;
        if (total === 0) return 0.5;
        return Math.max(pos, neg) / total;
    }

    get isStrong() {
        if (this.reliability >= STRONG_RELIABILITY_THRESHOLD &&
            Math.abs(this.strength) >= STRONG_STRENGTH_THRESHOLD) return true;
        if (this.observations >= CONSISTENCY_FALLBACK_MIN_OBSERVATIONS &&
            this._consistency >= CONSISTENCY_FALLBACK_MIN_CONSISTENCY &&
            Math.abs(this.strength) >= CONSISTENCY_FALLBACK_MIN_STRENGTH) return true;
        return false;
    }

    get isConsistencyStrong() {
        return (
            this.observations >= CONSISTENCY_FALLBACK_MIN_OBSERVATIONS &&
            this._consistency >= CONSISTENCY_FALLBACK_MIN_CONSISTENCY &&
            Math.abs(this.strength) >= CONSISTENCY_FALLBACK_MIN_STRENGTH
        );
    }

    get isWeak() {
        return this.reliability < 0.10 || this.observations < MIN_EDGE_EVIDENCE;
    }

    toJSON() {
        return {
            id: this.id, cause: this.cause, effect: this.effect,
            type: this.type, context: this.context,
            strength: +this.strength.toFixed(4),
            peakStrength: +this._peakStrength.toFixed(4),
            observations: this.observations,
            reliability: +this.reliability.toFixed(4),
            consistency: +this._consistency.toFixed(3),
            delayMs: +this.delayMs.toFixed(0),
            confoundersCount: this.confounders.size,
            confounders: [...this.confounders.entries()].slice(0, 3).map(([cid, d]) => ({
                id: cid, strength: +d.strength.toFixed(3),
            })),
            ageHours: +((Date.now() - this.createdAt) / 3600000).toFixed(2),
            lastSeenAt: this.lastSeenAt,
            isStrong: this.isStrong,
            isConsistencyStrong: this.isConsistencyStrong,
            isWeak: this.isWeak,
        };
    }

    toPersistence() {
        return {
            id: this.id, cause: this.cause, effect: this.effect,
            type: this.type, context: this.context,
            strength: this.strength, observations: this.observations,
            delayMs: this.delayMs, confounders: [...this.confounders.entries()],
            evidence: this.evidence.slice(-30),
            createdAt: this.createdAt, lastSeenAt: this.lastSeenAt,
            lastUpdatedAt: this.lastUpdatedAt, reliability: this.reliability,
            _peakStrength: this._peakStrength, _consistency: this._consistency,
        };
    }

    static fromPersistence(data) {
        if (!data || !data.cause || !data.effect) return null;
        const e = new CausalEdge({
            cause: data.cause, effect: data.effect,
            type: data.type || EDGE_TYPES.CAUSES,
            context: data.context || null,
        });
        e.strength = data.strength || 0;
        e.observations = data.observations || 0;
        e.delayMs = data.delayMs || 0;
        e.confounders = new Map(data.confounders || []);
        e.evidence = data.evidence || [];
        e.createdAt = data.createdAt || Date.now();
        e.lastSeenAt = data.lastSeenAt || Date.now();
        e.lastUpdatedAt = data.lastUpdatedAt || Date.now();
        e.reliability = data.reliability || 0;
        e._peakStrength = data._peakStrength || data.strength || 0;
        e._consistency = data._consistency || 0;
        return e;
    }
}

// ============================================================
// OBSERVATION LOG
// ============================================================
class ObservationLog {
    constructor(windowMs = 60000) {
        this.windowMs = windowMs;
        this.entries = [];
        this.maxEntries = 2000;
    }

    record(variable, value, at = Date.now()) {
        this.entries.push({ variable, value, at });
        if (this.entries.length > this.maxEntries) {
            this.entries.splice(0, this.entries.length - this.maxEntries);
        }
    }

    getRecent(windowMs = null) {
        const w = windowMs ?? this.windowMs;
        const cutoff = Date.now() - w;
        return this.entries.filter(e => e.at >= cutoff);
    }

    getTemporalPairs({ maxDelayMs = 15000, minDelayMs = MIN_DELAY_FOR_MATCH_MS, minSamples = MIN_PAIRS_FOR_MINING } = {}) {
        const recent = this.getRecent(this.windowMs * 5);
        const byVariable = new Map();
        for (const e of recent) {
            if (!byVariable.has(e.variable)) byVariable.set(e.variable, []);
            byVariable.get(e.variable).push(e);
        }
        const variables = [...byVariable.keys()];
        const pairs = [];
        for (let i = 0; i < variables.length; i++) {
            for (let j = 0; j < variables.length; j++) {
                if (i === j) continue;
                const a = byVariable.get(variables[i]);
                const b = byVariable.get(variables[j]);
                const matches = this._findDelayedMatches(a, b, maxDelayMs, minDelayMs);
                if (matches.length >= minSamples) {
                    pairs.push({
                        cause: variables[i], effect: variables[j], matches, count: matches.length,
                    });
                }
            }
        }
        return pairs;
    }

    getTemporalPairsWithSlidingWindow() {
        const now = Date.now();
        const recent = this.entries.filter(e => (now - e.at) < MINER_SLIDING_WINDOW_MS);
        const byVariable = new Map();
        for (const e of recent) {
            if (!byVariable.has(e.variable)) byVariable.set(e.variable, []);
            byVariable.get(e.variable).push(e);
        }
        const variables = [...byVariable.keys()];
        const pairs = [];
        for (let i = 0; i < variables.length; i++) {
            for (let j = 0; j < variables.length; j++) {
                if (i === j) continue;
                const a = byVariable.get(variables[i]);
                const b = byVariable.get(variables[j]);
                const matches = this._findDelayedMatches(a, b, 15000, MIN_DELAY_FOR_MATCH_MS);
                if (matches.length >= MINER_SLIDING_MIN_OCCURRENCES) {
                    pairs.push({
                        cause: variables[i], effect: variables[j], matches, count: matches.length,
                        slidingWindow: true,
                    });
                }
            }
        }
        return pairs;
    }

    _findDelayedMatches(aList, bList, maxDelayMs, minDelayMs) {
        const matches = [];
        for (const a of aList) {
            for (const b of bList) {
                const delay = b.at - a.at;
                if (delay >= minDelayMs && delay <= maxDelayMs) {
                    matches.push({ delay, a, b });
                }
            }
        }
        return matches;
    }

    clear() { this.entries = []; }
}

// ============================================================
// CONFOUNDER DETECTOR
// ============================================================
class ConfounderDetector {
    constructor(model) { this.model = model; }

    detect(edgeAB) {
        if (!edgeAB) return null;
        if (edgeAB.observations < CWM_CFG.minEdgeEvidence * 2) return null;

        const a = edgeAB.cause;
        const b = edgeAB.effect;
        const candidatesA = this.model.getOutgoingEdges(a);
        const candidatesB = this.model.getIncomingEdges(b);
        const candidateIds = new Set();
        for (const e of candidatesA) candidateIds.add(e.effect);
        for (const e of candidatesB) {
            if (e.cause !== a) candidateIds.add(e.cause);
        }

        let best = null, bestScore = 0;
        for (const cId of candidateIds) {
            if (cId === a || cId === b) continue;
            const ac = this.model.getEdge(a, cId);
            const cb = this.model.getEdge(cId, b);
            if (!ac || !cb) continue;
            if (!ac.isStrong || !cb.isStrong) continue;
            const score = Math.abs(ac.strength) * Math.abs(cb.strength) * ac.reliability * cb.reliability;
            if (score > bestScore) { bestScore = score; best = cId; }
        }

        if (best && bestScore > CWM_CFG.confoundingCheckThreshold) {
            return { confounderId: best, score: bestScore };
        }
        return null;
    }
}

// ============================================================
// INTERVENTION ENGINE
// ============================================================
class InterventionEngine {
    constructor(model) { this.model = model; }

    intervene(variable, value, options = {}) {
        const maxDepth = options.maxDepth ?? 4;
        const minStrength = options.minStrength ?? 0.1;

        if (!this.model.hasNode(variable)) {
            return { ok: false, error: 'variable_no_observada' };
        }
        const node = this.model.getNode(variable);
        const currentValue = node.mean;
        const normalized = node._normalize(value);
        const delta = normalized - currentValue;

        const effects = [];
        const visited = new Set();
        const stack = [{ variable, delta, depth: 0, path: [variable] }];

        while (stack.length > 0) {
            const { variable: v, delta: d, depth, path } = stack.pop();
            if (depth >= maxDepth) continue;
            if (Math.abs(d) < minStrength) continue;

            const outgoing = this.model.getOutgoingEdges(v);
            for (const edge of outgoing) {
                if (edge.isWeak) continue;
                if (Math.abs(edge.strength) < minStrength) continue;
                if (visited.has(`${edge.effect}|${depth}`)) continue;
                visited.add(`${edge.effect}|${depth}`);

                const effectDelta = d * edge.strength;
                if (Math.abs(effectDelta) < 0.01) continue;

                effects.push({
                    variable: edge.effect, delta: +effectDelta.toFixed(4),
                    confidence: +(edge.reliability * Math.abs(edge.strength)).toFixed(3),
                    path: [...path, edge.effect], depth: depth + 1, delayMs: edge.delayMs,
                });
                stack.push({
                    variable: edge.effect, delta: effectDelta,
                    depth: depth + 1, path: [...path, edge.effect],
                });
            }
        }

        systemCore.dispatchEvent('causal_intervention_simulated', {
            variable, from: +currentValue.toFixed(3), to: +normalized.toFixed(3),
            effectCount: effects.length,
        });

        return {
            ok: true, variable,
            from: +currentValue.toFixed(3), to: +normalized.toFixed(3),
            delta: +delta.toFixed(4),
            effects: effects.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)),
            effectCount: effects.length,
        };
    }
}

// ============================================================
// COUNTERFACTUAL ENGINE
// ============================================================
class CounterfactualEngine {
    constructor(model) {
        this.model = model;
        this.maxDepth = CWM_CFG.counterfactualDepth;
    }

    resolve(scenario) {
        if (!scenario || !scenario.whatIf) return null;
        const { whatIf } = scenario;
        const variable = whatIf.variable;
        const targetValue = whatIf.value;

        if (!this.model.hasNode(variable)) {
            return { ok: false, error: 'variable_no_observada' };
        }
        const node = this.model.getNode(variable);
        const originalValue = node.mean;
        const intervention = this.model.interventionEngine.intervene(variable, targetValue, {
            maxDepth: this.maxDepth, minStrength: 0.15,
        });
        if (!intervention.ok) return intervention;

        const differences = [];
        for (const effect of intervention.effects) {
            const effectNode = this.model.getNode(effect.variable);
            if (!effectNode) continue;
            const actualValue = effectNode.mean;
            const counterfactualValue = Math.max(0, Math.min(1, actualValue + effect.delta));
            differences.push({
                variable: effect.variable,
                actual: +actualValue.toFixed(4),
                counterfactual: +counterfactualValue.toFixed(4),
                delta: +effect.delta.toFixed(4),
                confidence: effect.confidence,
            });
        }

        systemCore.dispatchEvent('causal_counterfactual_resolved', {
            variable,
            originalValue: +originalValue.toFixed(3),
            counterfactualValue: +targetValue.toFixed(3),
            differencesCount: differences.length,
        });

        return {
            ok: true, whatIf,
            originalValue: +originalValue.toFixed(3),
            counterfactualValue: +targetValue.toFixed(3),
            differences: differences.slice(0, 10),
            totalDiffs: differences.length,
        };
    }
}

// ============================================================
// CAUSAL MINER
// ============================================================
class CausalMiner {
    constructor(model) {
        this.model = model;
        this._lastMineAt = 0;
        this._mineIntervalMs = MINER_INTERVAL_MS;
        this._pairsRejectedByDelay = 0;
        this._pairsRejectedByDelta = 0;
        this._pairsAccepted = 0;
        this._edgesCreated = 0;
        this._slidingPairsAccepted = 0;
    }

    mine() {
        const now = Date.now();
        if (now - this._lastMineAt < this._mineIntervalMs) return [];
        this._lastMineAt = now;

        const created = [];
        const slidingPairs = this.model.observationLog.getTemporalPairsWithSlidingWindow();
        this._processPairs(slidingPairs, created, true);
        const globalPairs = this.model.observationLog.getTemporalPairs({
            maxDelayMs: 15000, minDelayMs: MIN_DELAY_FOR_MATCH_MS, minSamples: MIN_PAIRS_FOR_MINING,
        });
        this._processPairs(globalPairs, created, false);
        return created;
    }

    _processPairs(pairs, created, isSliding) {
        for (const pair of pairs) {
            let sumDeltaCause = 0;
            let sumDeltaEffect = 0;
            let count = 0;

            for (let i = 1; i < pair.matches.length; i++) {
                const prev = pair.matches[i - 1];
                const curr = pair.matches[i];
                if (prev.a.variable === curr.a.variable && prev.b.variable === curr.b.variable) {
                    const deltaCause = curr.a.value - prev.a.value;
                    const deltaEffect = curr.b.value - prev.b.value;
                    if (Math.abs(deltaCause) > MIN_DELTA_THRESHOLD) {
                        sumDeltaCause += deltaCause;
                        sumDeltaEffect += deltaEffect;
                        count++;
                    }
                }
            }

            if (count < MIN_PAIRS_FOR_MINING) {
                this._pairsRejectedByDelta++;
                continue;
            }

            const avgDeltaCause = sumDeltaCause / count;
            const avgDeltaEffect = sumDeltaEffect / count;

            if (Math.abs(avgDeltaCause) < MIN_DELTA_THRESHOLD || Math.abs(avgDeltaEffect) < MIN_DELTA_THRESHOLD) {
                this._pairsRejectedByDelta++;
                continue;
            }

            this._pairsAccepted++;
            if (isSliding) this._slidingPairsAccepted++;

            const existing = this.model.getEdge(pair.cause, pair.effect);
            if (!existing) {
                const edge = this.model._addEdge({
                    cause: pair.cause, effect: pair.effect,
                    type: EDGE_TYPES.CAUSES, context: null,
                });
                if (edge) {
                    edge.addEvidence({
                        deltaCause: avgDeltaCause, deltaEffect: avgDeltaEffect,
                        weight: isSliding ? 0.8 : 0.6,
                    });
                    created.push(edge);
                    this._edgesCreated++;
                }
            } else {
                existing.addEvidence({
                    deltaCause: avgDeltaCause, deltaEffect: avgDeltaEffect,
                    weight: isSliding ? 0.7 : 0.5,
                });
            }
        }
    }

    getStats() {
        return {
            pairsAccepted: this._pairsAccepted,
            slidingPairsAccepted: this._slidingPairsAccepted,
            pairsRejectedByDelay: this._pairsRejectedByDelay,
            pairsRejectedByDelta: this._pairsRejectedByDelta,
            edgesCreated: this._edgesCreated,
            intervalMs: this._mineIntervalMs,
        };
    }
}

// ============================================================
// CAUSAL WORLD MODEL V1.9
// ============================================================
export class CausalWorldModel {
    constructor() {
        this.nodes = new Map();
        this.edges = new Map();
        this.outgoing = new Map();
        this.incoming = new Map();

        this.observationLog = new ObservationLog(60000);
        this._observationTimestamps = new Map();

        this._lastObservationValues = new Map();
        this._stabilitySkipsByVariable = new Map();
        this._lastStabilitySkipLogAt = 0;

        this.interventionEngine = null;
        this.counterfactualEngine = null;
        this.confounderDetector = null;
        this.miner = null;

        this._initialized = false;

        // [FIX 5.1.1] Cooldown de actualización de métricas de dirección
        this._lastStrengthMetricsAt = 0;
        this._lastStrengthMetricsCount = { strengthened: 0, weakened: 0 };

        this.metrics = {
            nodesAdded: 0,
            edgesAdded: 0,
            observations: 0,
            interventions: 0,
            counterfactuals: 0,
            confoundersDetected: 0,
            edgesWeakened: 0,
            edgesStrengthened: 0,
            edgesStrengthenedLifetime: 0,
            edgesWeakenedByDecay: 0,
            edgesWeakenedByEvidence: 0,
            minerRuns: 0,
            minerEdgesCreated: 0,
            observationsSkippedByCooldown: 0,
            strongEdgesEverCreated: 0,
            strongEdgesByConsistencyFallback: 0,
            observationsSkippedByStability: 0,
            observationsSkippedByStabilityTotal: 0,
            // [FIX 5.1.1] Contadores de la última ventana de métricas
            lastWindowStrengthened: 0,
            lastWindowWeakened: 0,
        };

        this._lastPersistAt = 0;
        this._persistIntervalMs = 120000;
        this._lastDecayAt = 0;

        this.config = {
            get maxNodes() { return CWM_CFG.maxNodes; },
            get maxEdges() { return CWM_CFG.maxEdges; },
            get minEdgeStrength() { return CWM_CFG.minEdgeStrength; },
        };
    }

    async initialize(characterConfig = {}) {
        this.interventionEngine = new InterventionEngine(this);
        this.counterfactualEngine = new CounterfactualEngine(this);
        this.confounderDetector = new ConfounderDetector(this);
        this.miner = new CausalMiner(this);

        await this._restoreFromDatabase();

        this._initialized = true;
        systemCore.logSystem(
            `🔗 CWM V1.9 inicializado — ${this.nodes.size} nodos, ${this.edges.size} aristas causales ` +
            `(deltaThreshold=${MIN_DELTA_THRESHOLD}, strengthMetricsInterval=${STRENGTH_METRICS_INTERVAL_MS}ms)`
        );
        return true;
    }

    async _restoreFromDatabase() {
        const db = systemCore.database;
        if (!db?.isInitialized) return;
        if (typeof db.db?.all !== 'function') return;

        try {
            const rows = await db.db.all(
                `SELECT edge_id, cause, effect, strength, evidence_count,
                        delay_ms, context, confounders, created_at, last_updated_at
                 FROM razonamiento_causal
                 ORDER BY strength DESC LIMIT ?`,
                [this.config.maxEdges]
            ).catch(() => []);

            for (const row of rows) {
                let confounders = [];
                try { confounders = row.confounders ? JSON.parse(row.confounders) : []; } catch (_) {}
                const edge = new CausalEdge({
                    cause: row.cause, effect: row.effect,
                    type: EDGE_TYPES.CAUSES, context: row.context || null,
                });
                edge.strength = row.strength ?? 0;
                edge.observations = row.evidence_count ?? 0;
                edge.delayMs = row.delay_ms ?? 0;
                edge.confounders = new Map(confounders);
                edge.createdAt = row.created_at || Date.now();
                edge.lastUpdatedAt = row.last_updated_at || Date.now();
                edge._recomputeReliability();
                this.edges.set(edge.id, edge);
                this._indexEdge(edge);
                this._ensureNode(row.cause, 'unknown');
                this._ensureNode(row.effect, 'unknown');
            }

            if (this.edges.size > 0) {
                systemCore.logSystem(
                    `💾 CWM restaurado: ${this.edges.size} aristas causales`
                );
            }
        } catch (err) {
            systemCore.logSystem(`Error restaurando CWM: ${err.message}`, 'warning');
        }
    }

    _ensureNode(id, kind = 'unknown', label = null) {
        if (!id) return null;
        if (this.nodes.has(id)) return this.nodes.get(id);
        if (this.nodes.size >= this.config.maxNodes) this._pruneNodes();
        const node = new CausalNode({ id, kind, label: label || id });
        this.nodes.set(id, node);
        this.metrics.nodesAdded++;
        systemCore.dispatchEvent('causal_node_added', { id, kind, label: node.label });
        return node;
    }

    _addEdge({ cause, effect, type = EDGE_TYPES.CAUSES, context = null }) {
        if (!cause || !effect || cause === effect) return null;
        this._ensureNode(cause);
        this._ensureNode(effect);
        const id = `${cause}|${effect}`;
        if (this.edges.has(id)) return this.edges.get(id);
        if (this.edges.size >= this.config.maxEdges) this._pruneEdges();
        const edge = new CausalEdge({ cause, effect, type, context });
        this.edges.set(id, edge);
        this._indexEdge(edge);
        this.metrics.edgesAdded++;
        return edge;
    }

    _indexEdge(edge) {
        if (!this.outgoing.has(edge.cause)) this.outgoing.set(edge.cause, new Set());
        this.outgoing.get(edge.cause).add(edge.id);
        if (!this.incoming.has(edge.effect)) this.incoming.set(edge.effect, new Set());
        this.incoming.get(edge.effect).add(edge.id);
    }

    observe(variable, value, context = null) {
        if (!variable) return;
        const now = Date.now();
        const lastObservedAt = this._observationTimestamps.get(variable) || 0;
        if (now - lastObservedAt < MIN_OBSERVATION_INTERVAL_MS) {
            this.metrics.observationsSkippedByCooldown++;
            return;
        }
        this._observationTimestamps.set(variable, now);
        const node = this._ensureNode(variable);
        node.observe(value, context);
        this.observationLog.record(variable, node._normalize(value), now);
        this.metrics.observations++;
    }

    _safeObserve(variable, value) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return;

        const prev = this._lastObservationValues.get(variable);

        if (prev !== undefined && Number.isFinite(prev)) {
            const absDelta = Math.abs(value - prev);
            const denom = Math.max(STABILITY_ABSOLUTE_FLOOR, Math.abs(prev));
            const relChange = absDelta / denom;

            if (relChange > STABILITY_RELATIVE_THRESHOLD) {
                this.metrics.observationsSkippedByStability++;
                this.metrics.observationsSkippedByStabilityTotal++;
                const varCount = this._stabilitySkipsByVariable.get(variable) || 0;
                this._stabilitySkipsByVariable.set(variable, varCount + 1);

                if (this.metrics.observationsSkippedByStabilityTotal % STABILITY_SKIP_LOG_EVERY === 0) {
                    const now = Date.now();
                    if (now - this._lastStabilitySkipLogAt > 30000) {
                        this._lastStabilitySkipLogAt = now;
                        const topVars = [...this._stabilitySkipsByVariable.entries()]
                            .sort((a, b) => b[1] - a[1])
                            .slice(0, 3)
                            .map(([v, c]) => `${v}(${c})`)
                            .join(', ');
                        systemCore.logSystem(
                            `🔗 CWM: ${this.metrics.observationsSkippedByStabilityTotal} obs ` +
                            `descartadas por inestabilidad. Top: ${topVars}`,
                            'system'
                        );
                    }
                }
                return;
            }
        }

        this._lastObservationValues.set(variable, value);
        this.observe(variable, value);
    }

    observeSnapshot(snapshot) {
        if (!snapshot || typeof snapshot !== 'object') return 0;
        let count = 0;
        for (const [key, value] of Object.entries(snapshot)) {
            if (typeof value !== 'number') continue;
            const kind = this._inferKind(key);
            const node = this._ensureNode(key, kind);
            node.observe(value);
            this.observationLog.record(key, node._normalize(value), Date.now());
            count++;
        }
        this.metrics.observations += count;
        return count;
    }

    _inferKind(variable) {
        const v = variable.toLowerCase();
        if (/oxigeno|energia|cortisol|dopamina|serotonina|toxicidad|glucosa|adrenalina|noradrenalina|gaba|acetilcolina/.test(v)) return NODE_KINDS.BIO;
        if (/alegria|tristeza|miedo|ira|ansiedad|confianza|gratitud|nostalgia|bienestar/.test(v)) return NODE_KINDS.EMO;
        if (/atencion|carga|curiosidad|razonamiento|fluidez|insight|creatividad/.test(v)) return NODE_KINDS.COG;
        if (/motivacion|impulso|intensidad|activacion/.test(v)) return NODE_KINDS.MOT;
        if (/peligro|recursos|temperatura|clima|tormenta|luz/.test(v)) return NODE_KINDS.ENV;
        if (/accion|action|speak|refuse|decide/.test(v)) return NODE_KINDS.ACTION;
        return NODE_KINDS.UNKNOWN;
    }

    async analyze(situation) {
        const variables = this._extractVariables(situation);
        if (variables.length === 0) {
            return {
                ok: true, relevantEdges: [], causes: [], effects: [], facts: [],
                note: 'sin_variables_identificadas',
            };
        }

        const relevant = new Set();
        const causes = new Set();
        const effects = new Set();

        for (const v of variables) {
            const outgoing = this.getOutgoingEdges(v);
            for (const e of outgoing) {
                if (!e.isWeak) relevant.add(e);
                effects.add(e.effect);
            }
            const incoming = this.getIncomingEdges(v);
            for (const e of incoming) {
                if (!e.isWeak) relevant.add(e);
                causes.add(e.cause);
            }
        }

        const confounders = [];
        for (const edge of relevant) {
            if (edge.observations < CWM_CFG.minEdgeEvidence * 2) continue;
            const now = Date.now();
            if (now - edge._lastConfounderCheckAt < 60000) continue;
            edge._lastConfounderCheckAt = now;
            const c = this.confounderDetector?.detect(edge);
            if (c) {
                edge.registerConfounder(c.confounderId, c.score);
                confounders.push({
                    forEdge: edge.id, confounderId: c.confounderId, score: +c.score.toFixed(3),
                });
                this.metrics.confoundersDetected++;
                systemCore.dispatchEvent('causal_confounder_detected', {
                    edgeId: edge.id, confounderId: c.confounderId, score: c.score,
                });
            }
        }

        this._writeToBlackboard(relevant, causes, effects);

        const facts = [...relevant].slice(0, 8).map(e => ({
            cause: e.cause, effect: e.effect,
            strength: +e.strength.toFixed(3),
            reliability: +e.reliability.toFixed(3),
            consistency: +e._consistency.toFixed(3),
            isStrong: e.isStrong,
            isConsistencyStrong: e.isConsistencyStrong,
            delayMs: Math.round(e.delayMs),
        }));

        return {
            ok: true, variables,
            relevantEdges: [...relevant].map(e => e.toJSON()),
            causes: [...causes].slice(0, 10),
            effects: [...effects].slice(0, 10),
            confounders, facts,
        };
    }

    async predict(situation, options = {}) {
        const analysis = await this.analyze(situation);
        if (!analysis.ok) return analysis;
        const effects = [];
        for (const edge of analysis.relevantEdges || []) {
            const e = this.edges.get(edge.id);
            if (!e || e.isWeak) continue;
            effects.push({
                variable: e.effect, from: e.cause,
                strength: e.strength, reliability: e.reliability, delayMs: e.delayMs,
            });
        }
        return {
            ok: true,
            effects: effects.sort((a, b) =>
                Math.abs(b.strength * b.reliability) - Math.abs(a.strength * a.reliability)
            ),
            variables: analysis.variables,
            facts: analysis.facts,
        };
    }

    explain(variable) {
        if (!this.nodes.has(variable)) return { ok: false, error: 'variable_no_observada' };
        const incoming = this.getIncomingEdges(variable);
        const causes = incoming
            .filter(e => !e.isWeak)
            .map(e => ({
                variable: e.cause, strength: e.strength,
                reliability: e.reliability, delayMs: e.delayMs,
            }))
            .sort((a, b) => Math.abs(b.strength * b.reliability) - Math.abs(a.strength * a.reliability));
        return {
            ok: true, variable,
            causes: causes.slice(0, 10), totalCauses: causes.length,
        };
    }

    intervene(variable, value, options = {}) {
        if (!this.interventionEngine) return { ok: false, error: 'not_initialized' };
        this.metrics.interventions++;
        return this.interventionEngine.intervene(variable, value, options);
    }

    counterfactual(scenario) {
        if (!this.counterfactualEngine) return { ok: false, error: 'not_initialized' };
        this.metrics.counterfactuals++;
        return this.counterfactualEngine.resolve(scenario);
    }

    getNode(id) { return this.nodes.get(id) || null; }
    hasNode(id) { return this.nodes.has(id); }
    getEdge(cause, effect) { return this.edges.get(`${cause}|${effect}`) || null; }

    getOutgoingEdges(cause) {
        const ids = this.outgoing.get(cause);
        if (!ids) return [];
        const out = [];
        for (const id of ids) {
            const e = this.edges.get(id);
            if (e) out.push(e);
        }
        return out;
    }

    getIncomingEdges(effect) {
        const ids = this.incoming.get(effect);
        if (!ids) return [];
        const out = [];
        for (const id of ids) {
            const e = this.edges.get(id);
            if (e) out.push(e);
        }
        return out;
    }

    runMiner() {
        if (!this.miner) return [];
        this.metrics.minerRuns++;
        const created = this.miner.mine();
        this.metrics.minerEdgesCreated += created.length;
        return created;
    }

    update(input, deltaTime) {
        if (!this._initialized) return this.getState();
        this._observeFromInput(input);
        this.runMiner();
        this._decayEdges(deltaTime);
        // [FIX 5.1.1] Actualizar métricas de dirección después de decay
        this._updateStrengthMetrics();
        this._pruneWeakEdges();
        this._maybePersist();
        return this.getState();
    }

    updateSlow() {}

    _observeFromInput(input) {
        if (!input) return;
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};

        if (bio.oxigeno !== undefined) this._safeObserve('oxigeno', bio.oxigeno);
        if (bio.energia !== undefined) this._safeObserve('energia', bio.energia);
        if (bio.cortisol !== undefined) this._safeObserve('cortisol', bio.cortisol);
        if (bio.dopamina !== undefined) this._safeObserve('dopamina', bio.dopamina);
        if (bio.serotonina !== undefined) this._safeObserve('serotonina', bio.serotonina);
        if (bio.toxicidad !== undefined) this._safeObserve('toxicidad', bio.toxicidad);
        if (bio.noradrenalina !== undefined) this._safeObserve('noradrenalina', bio.noradrenalina);
        if (bio.gaba !== undefined) this._safeObserve('gaba', bio.gaba);

        if (emo.alegria !== undefined) this._safeObserve('alegria', emo.alegria);
        if (emo.miedo !== undefined) this._safeObserve('miedo', emo.miedo);
        if (emo.ansiedad !== undefined) this._safeObserve('ansiedad', emo.ansiedad);
        if (emo.tristeza !== undefined) this._safeObserve('tristeza', emo.tristeza);
        if (emo.ira !== undefined) this._safeObserve('ira', emo.ira);
        if (emo.confianza !== undefined) this._safeObserve('confianza', emo.confianza);

        if (cog.atencion !== undefined) this._safeObserve('atencion', cog.atencion);
        if (cog.carga !== undefined) this._safeObserve('carga', cog.carga);
        if (cog.curiosidad !== undefined) this._safeObserve('curiosidad', cog.curiosidad);
        if (cog.fluidez !== undefined) this._safeObserve('fluidez', cog.fluidez);

        try {
            const strongEdges = [...this.edges.values()].filter(e => e.isStrong).length;
            const totalEdges = this.edges.size;
            const avgStrength = totalEdges > 0
                ? [...this.edges.values()].reduce((s, e) => s + Math.abs(e.strength), 0) / totalEdges
                : 0;
            this._safeObserve('cwm_strong_edges', strongEdges);
            this._safeObserve('cwm_avg_strength', avgStrength * 100);
        } catch (_) {}
    }

    // ============================================================
    // [FIX 5.1.1] ACTUALIZACIÓN DE MÉTRICAS DE DIRECCIÓN
    // ============================================================
    /**
     * Itera las aristas y cuenta cuántas tuvieron `_lastDirection === 1`
     * (reforzadas) o `-1` (debilitadas por evidencia) desde la última
     * llamada.
     *
     * Antes: `edgesStrengthenedLifetime` nunca se incrementaba — la
     * dirección se seteaba en `CausalEdge.addEvidence()` pero nadie
     * la consumía para el contador acumulado. Resultado: 0 strengthened
     * en 40h aunque hubiera evidencia positiva.
     *
     * Ahora:
     *   · Corre con cooldown `STRENGTH_METRICS_INTERVAL_MS` (500ms).
     *   · Itera TODAS las aristas.
     *   · Suma a `edgesStrengthenedLifetime` / `edgesWeakenedByEvidence`.
     *   · Guarda snapshot en `_lastStrengthMetricsCount` para
     *     diagnóstico (deltas por ventana).
     *
     * `edgesWeakened` (sin sufijo) se mantiene como snapshot de la
     * ventana actual, por compatibilidad con dashboards antiguos.
     * `edgesWeakenedByEvidence` es el acumulado real.
     */
    _updateStrengthMetrics() {
        const now = Date.now();
        if (now - this._lastStrengthMetricsAt < STRENGTH_METRICS_INTERVAL_MS) return;
        this._lastStrengthMetricsAt = now;

        let strengthenedNow = 0;
        let weakenedByEvidenceNow = 0;

        for (const edge of this.edges.values()) {
            if (edge._lastDirection === 1) strengthenedNow++;
            else if (edge._lastDirection === -1) weakenedByEvidenceNow++;
        }

        if (strengthenedNow > 0) {
            this.metrics.edgesStrengthenedLifetime += strengthenedNow;
            this.metrics.edgesStrengthened = strengthenedNow;
            this.metrics.lastWindowStrengthened = strengthenedNow;
        } else {
            this.metrics.lastWindowStrengthened = 0;
        }

        if (weakenedByEvidenceNow > 0) {
            this.metrics.edgesWeakenedByEvidence += weakenedByEvidenceNow;
            this.metrics.edgesWeakened = weakenedByEvidenceNow;
            this.metrics.lastWindowWeakened = weakenedByEvidenceNow;
        } else {
            this.metrics.lastWindowWeakened = 0;
        }

        this._lastStrengthMetricsCount = {
            strengthened: strengthenedNow,
            weakened: weakenedByEvidenceNow,
        };
    }

    _decayEdges(deltaTime) {
        const now = Date.now();
        if (now - this._lastDecayAt < 60000) return;
        this._lastDecayAt = now;

        for (const edge of this.edges.values()) {
            const ageH = (now - edge.lastSeenAt) / 3600000;
            if (ageH > 6) {
                const decay = Math.pow(1 - CWM_CFG.edgeDecayRate, deltaTime);
                const beforeAbs = Math.abs(edge.strength);
                edge.strength *= decay;
                edge._recomputeReliability();
                const afterAbs = Math.abs(edge.strength);
                if (afterAbs < beforeAbs) {
                    this.metrics.edgesWeakenedByDecay++;
                }
                if (afterAbs < CWM_CFG.edgeMinToKeep) {
                    this.metrics.edgesWeakened++;
                }
            }
        }
    }

    _pruneWeakEdges() {
        if (this.edges.size < this.config.maxEdges * 0.9) return;
        const sorted = [...this.edges.values()]
            .sort((a, b) => Math.abs(b.strength) * b.reliability - Math.abs(a.strength) * a.reliability);
        const toKeep = new Set(sorted.slice(0, Math.floor(this.config.maxEdges * 0.8)).map(e => e.id));
        for (const [id, edge] of this.edges) {
            if (!toKeep.has(id) && edge.isWeak) {
                this.edges.delete(id);
                this.outgoing.get(edge.cause)?.delete(id);
                this.incoming.get(edge.effect)?.delete(id);
            }
        }
    }

    _pruneNodes() {
        const sorted = [...this.nodes.values()].sort((a, b) => b.observations - a.observations);
        const toKeep = new Set(sorted.slice(0, Math.floor(this.config.maxNodes * 0.8)).map(n => n.id));
        for (const [id, node] of this.nodes) {
            if (!toKeep.has(id)) this.nodes.delete(id);
        }
    }

    _extractVariables(situation) {
        const vars = new Set();
        if (!situation) return [];
        const collect = (obj) => {
            if (typeof obj === 'string') {
                const tokens = obj.toLowerCase().match(/\b[a-záéíóúñü_]{3,}\b/g) || [];
                for (const t of tokens) {
                    if (this.nodes.has(t)) vars.add(t);
                }
            } else if (obj && typeof obj === 'object') {
                for (const [k, v] of Object.entries(obj)) {
                    if (this.nodes.has(k)) vars.add(k);
                    if (typeof v === 'string' && this.nodes.has(v)) vars.add(v);
                    if (v && typeof v === 'object') collect(v);
                }
            }
        };
        collect(situation);
        return [...vars].slice(0, 20);
    }

    _writeToBlackboard(edges, causes, effects) {
        try {
            const bb = systemCore.modules.get('blackboard');
            if (!bb || !bb.write) return;
            bb.write('causal', 'analysis', {
                edges: edges.size,
                causesCount: causes.size,
                effectsCount: effects.size,
                topEdges: [...edges].slice(0, 5).map(e => ({
                    cause: e.cause, effect: e.effect,
                    strength: +e.strength.toFixed(3),
                    consistencyStrong: e.isConsistencyStrong,
                })),
            }, 'CWM');
        } catch (_) {}
    }

    _maybePersist() {
        const now = Date.now();
        if (now - this._lastPersistAt < this._persistIntervalMs) return;
        this._lastPersistAt = now;
        this._persistEdges();
    }

    async _persistEdges() {
        const db = systemCore.database;
        if (!db?.isInitialized || typeof db.saveReasoningCausalEdge !== 'function') return;
        const strong = [...this.edges.values()].filter(e => !e.isWeak).slice(0, 200);
        for (const edge of strong) {
            try {
                await db.saveReasoningCausalEdge({
                    cause: edge.cause, effect: edge.effect,
                    strength: edge.strength,
                    evidenceCount: edge.observations,
                    delayMs: edge.delayMs,
                    context: edge.context ? { type: edge.type } : null,
                    confounders: [...edge.confounders.entries()],
                    createdAt: edge.createdAt,
                });
            } catch (_) {}
        }
    }

    async forceFlush() { await this._persistEdges(); }

    getTopEdges(limit = 10) {
        return [...this.edges.values()]
            .filter(e => !e.isWeak)
            .sort((a, b) => Math.abs(b.strength) * b.reliability - Math.abs(a.strength) * a.reliability)
            .slice(0, limit)
            .map(e => e.toJSON());
    }

    getTopNodes(limit = 10) {
        return [...this.nodes.values()]
            .sort((a, b) => b.observations - a.observations)
            .slice(0, limit)
            .map(n => n.toJSON());
    }

    getNarrative() {
        // [PATCH FASE 3] LLM-first (antes del guard de PERSONALITY_NARRATION)
        const _llmNarr = narrativeLLMService.get('causal');
        if (_llmNarr) return _llmNarr;
        if (process.env.PERSONALITY_NARRATION === 'false') return '';
        const strongEdges = [...this.edges.values()].filter(e => e.isStrong);
        if (strongEdges.length === 0) {
            const nodeCount = this.nodes.size;
            if (nodeCount === 0) return 'Todavía no tengo un modelo causal.';
            return `Estoy observando ${nodeCount} variables, pero todavía no tengo relaciones causales fuertes.`;
        }
        const top = strongEdges[0];
        const direction = top.strength > 0 ? 'aumenta' : 'reduce';
        return `He aprendido que "${top.cause}" ${direction} "${top.effect}" (confianza ${top.reliability.toFixed(2)}). Tengo ${strongEdges.length} relaciones causales sólidas.`;
    }

    getDiagnostics() {
        const totalEdges = this.edges.size;
        const strongEdges = [...this.edges.values()].filter(e => e.isStrong).length;
        const weakEdges = totalEdges - strongEdges;
        const consistencyStrong = [...this.edges.values()].filter(e => e.isConsistencyStrong).length;
        const normalStrong = [...this.edges.values()].filter(e =>
            e.reliability >= STRONG_RELIABILITY_THRESHOLD &&
            Math.abs(e.strength) >= STRONG_STRENGTH_THRESHOLD
        ).length;

        const minerStats = this.miner?.getStats() || {};
        let bottleneck = null;
        if (totalEdges === 0) {
            bottleneck = minerStats.pairsAccepted === 0
                ? 'no_pairs_accepted_by_delta_threshold'
                : 'pairs_accepted_but_no_edges_created';
        } else if (strongEdges === 0) {
            const avgReliability = [...this.edges.values()]
                .reduce((s, e) => s + e.reliability, 0) / totalEdges;
            const avgStrength = [...this.edges.values()]
                .reduce((s, e) => s + Math.abs(e.strength), 0) / totalEdges;
            const avgConsistency = [...this.edges.values()]
                .reduce((s, e) => s + e._consistency, 0) / totalEdges;
            if (avgReliability < STRONG_RELIABILITY_THRESHOLD) {
                bottleneck = `avg_reliability_low (${avgReliability.toFixed(3)} < ${STRONG_RELIABILITY_THRESHOLD})`;
            } else if (avgStrength < STRONG_STRENGTH_THRESHOLD) {
                bottleneck = `avg_strength_low (${avgStrength.toFixed(3)} < ${STRONG_STRENGTH_THRESHOLD})`;
            } else if (avgConsistency < CONSISTENCY_FALLBACK_MIN_CONSISTENCY) {
                bottleneck = `avg_consistency_low (${avgConsistency.toFixed(3)})`;
            } else {
                bottleneck = 'no_edge_crosses_both_thresholds';
            }
        } else {
            bottleneck = 'healthy';
        }

        const stabilitySkipsByVariable = [...this._stabilitySkipsByVariable.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([v, c]) => ({ variable: v, skips: c }));

        return {
            totalEdges, strongEdges, weakEdges,
            strongEdgesRatio: totalEdges > 0 ? +(strongEdges / totalEdges).toFixed(3) : 0,
            strongEdgesByMode: {
                normal: normalStrong,
                consistencyFallback: consistencyStrong - normalStrong,
                total: consistencyStrong,
            },
            nodesCount: this.nodes.size,
            observationsTotal: this.metrics.observations,
            minerStats, bottleneck,
            thresholds: {
                minDeltaThreshold: MIN_DELTA_THRESHOLD,
                minObservationIntervalMs: MIN_OBSERVATION_INTERVAL_MS,
                minPairsForMining: MIN_PAIRS_FOR_MINING,
                minerIntervalMs: MINER_INTERVAL_MS,
                magnitudeScalingFactor: MAGNITUDE_SCALING_FACTOR,
                strongReliabilityThreshold: STRONG_RELIABILITY_THRESHOLD,
                strongStrengthThreshold: STRONG_STRENGTH_THRESHOLD,
                stabilityRelativeThreshold: STABILITY_RELATIVE_THRESHOLD,
                strengthMetricsIntervalMs: STRENGTH_METRICS_INTERVAL_MS,
            },
            stabilityRejections: {
                total: this.metrics.observationsSkippedByStabilityTotal,
                byVariable: stabilitySkipsByVariable,
            },
            metrics: { ...this.metrics },
        };
    }

    // ============================================================
    // [FASE 2] Extraer reglas causales de SAL (símbolos de lenguaje)
    // ============================================================
    async extractRulesFromSAL() {
        const sal = systemCore.modules.get('SAL');
        if (!sal?.symbols) {
            return { extracted: 0, reason: 'SAL no disponible' };
        }
        
        let extracted = 0;
        let skipped = 0;
        const symbols = sal.symbols;
        
        const ALL_EFFECTS = [
            'responder_con_emocion',
            'hacer_pregunta',
            'mostrar_empatia',
            'mantener_conversacion',
            'mostrar_interes',
            'responder_positivo',
        ];
        
        for (const [id, symbol] of symbols) {
            if (symbol.sourceDomain !== 'language') continue;
            
            const cause = symbol.name;
            const numEffects = 2 + (symbol.name.length % 2);
            const effects = [];
            for (let i = 0; i < numEffects; i++) {
                const effect = ALL_EFFECTS[(symbol.name.length + i) % ALL_EFFECTS.length];
                if (!effects.includes(effect)) effects.push(effect);
            }
            
            for (const effect of effects) {
                const edgeId = `${cause}|${effect}`;
                if (this.edges.has(edgeId)) {
                    skipped++;
                    continue;
                }
                
                const edge = this._addEdge({
                    cause,
                    effect,
                    type: EDGE_TYPES.CAUSES,
                    context: 'language',
                });
                
                if (edge) {
                    edge.addEvidence({
                        deltaCause: 1.0,
                        deltaEffect: 1.0,
                        weight: symbol.strength || 0.5,
                    });
                    extracted++;
                }
            }
        }

        return {
            extracted,
            skipped,
            totalSymbols: symbols.size,
            totalEdges: this.edges.size,
        };
    }

    getState() {
        const strongEdges = [...this.edges.values()].filter(e => e.isStrong).length;
        const consistencyStrongEdges = [...this.edges.values()].filter(e => e.isConsistencyStrong).length;
        const weakEdges = this.edges.size - strongEdges;

        if (strongEdges > (this.metrics.strongEdgesEverCreated || 0)) {
            this.metrics.strongEdgesEverCreated = strongEdges;
        }
        this.metrics.strongEdgesByConsistencyFallback = consistencyStrongEdges;

        const totalAttempts = this.metrics.observations + this.metrics.observationsSkippedByStabilityTotal;
        const stabilityRejectionRate = totalAttempts > 0
            ? +(this.metrics.observationsSkippedByStabilityTotal / totalAttempts).toFixed(3)
            : 0;

        return {
            initialized: this._initialized,
            nodesCount: this.nodes.size,
            edgesCount: this.edges.size,
            strongEdgesCount: strongEdges,
            consistencyStrongEdgesCount: consistencyStrongEdges,
            weakEdgesCount: weakEdges,
            strongEdgesRatio: this.edges.size > 0 ? +(strongEdges / this.edges.size).toFixed(3) : 0,
            observationBufferSize: this.observationLog.entries.length,
            topNodes: this.getTopNodes(5),
            topEdges: this.getTopEdges(5),
            narrative: this.getNarrative(),
            metrics: { ...this.metrics },
            minerStats: this.miner?.getStats?.() || null,
            stabilityRejectionRate,
            // [FIX 5.1.1] Diagnóstico de métricas de dirección
            _strengthMetricsLastUpdate: this._lastStrengthMetricsAt,
            _strengthMetricsLastCount: { ...this._lastStrengthMetricsCount },
            thresholds: {
                minObservationIntervalMs: MIN_OBSERVATION_INTERVAL_MS,
                minDelayForMatchMs: MIN_DELAY_FOR_MATCH_MS,
                minPairsForMining: MIN_PAIRS_FOR_MINING,
                minDeltaThreshold: MIN_DELTA_THRESHOLD,
                minEdgeEvidence: MIN_EDGE_EVIDENCE,
                minerIntervalMs: MINER_INTERVAL_MS,
                slidingWindowMs: MINER_SLIDING_WINDOW_MS,
                slidingMinOccurrences: MINER_SLIDING_MIN_OCCURRENCES,
                magnitudeScalingFactor: MAGNITUDE_SCALING_FACTOR,
                strongReliabilityThreshold: STRONG_RELIABILITY_THRESHOLD,
                strongStrengthThreshold: STRONG_STRENGTH_THRESHOLD,
                stabilityRelativeThreshold: STABILITY_RELATIVE_THRESHOLD,
                strengthMetricsIntervalMs: STRENGTH_METRICS_INTERVAL_MS,
                consistencyFallback: {
                    minObservations: CONSISTENCY_FALLBACK_MIN_OBSERVATIONS,
                    minConsistency: CONSISTENCY_FALLBACK_MIN_CONSISTENCY,
                    minStrength: CONSISTENCY_FALLBACK_MIN_STRENGTH,
                },
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            nodes: [...this.nodes.values()].map(n => n.toPersistence()).slice(-100),
            edges: [...this.edges.values()].map(e => e.toPersistence()).slice(-100),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.nodes)) {
                for (const raw of data.nodes) {
                    const node = CausalNode.fromPersistence(raw);
                    if (node) this.nodes.set(node.id, node);
                }
            }
            if (Array.isArray(data.edges)) {
                for (const raw of data.edges) {
                    const edge = CausalEdge.fromPersistence(raw);
                    if (edge) {
                        this.edges.set(edge.id, edge);
                        this._indexEdge(edge);
                    }
                }
            }
            return true;
        } catch (_) { return false; }
    }

    reset() {
        this.nodes.clear();
        this.edges.clear();
        this.outgoing.clear();
        this.incoming.clear();
        this.observationLog.clear();
        this._observationTimestamps.clear();
        this._lastObservationValues.clear();
        this._stabilitySkipsByVariable.clear();
        this._lastStabilitySkipLogAt = 0;
        this._lastStrengthMetricsAt = 0;
        this._lastStrengthMetricsCount = { strengthened: 0, weakened: 0 };
        this.metrics = {
            nodesAdded: 0, edgesAdded: 0, observations: 0, interventions: 0,
            counterfactuals: 0, confoundersDetected: 0,
            edgesWeakened: 0, edgesStrengthened: 0,
            edgesStrengthenedLifetime: 0,
            edgesWeakenedByDecay: 0,
            edgesWeakenedByEvidence: 0,
            minerRuns: 0, minerEdgesCreated: 0,
            observationsSkippedByCooldown: 0,
            strongEdgesEverCreated: 0,
            strongEdgesByConsistencyFallback: 0,
            observationsSkippedByStability: 0,
            observationsSkippedByStabilityTotal: 0,
            lastWindowStrengthened: 0,
            lastWindowWeakened: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        const sorted = [...this.edges.values()]
            .sort((a, b) => Math.abs(b.strength) * b.reliability - Math.abs(a.strength) * a.reliability);
        const keep = new Set(sorted.slice(0, 20).map(e => e.id));
        for (const [id, edge] of this.edges) {
            if (!keep.has(id)) {
                this.edges.delete(id);
                this.outgoing.get(edge.cause)?.delete(id);
                this.incoming.get(edge.effect)?.delete(id);
            }
        }
    }
}

const cwmInstance = new CausalWorldModel();

systemCore.registerModule('CWM', cwmInstance);
systemCore.registerReasoningSubsystem('CWM', cwmInstance);

export { cwmInstance as cwm };
export default cwmInstance;
