// src/modules/MetaLearner.js
// V1.5 — Meta-Aprendiz con RESET DE WARNINGS EN INITIALIZE.
//
// CAMBIOS V1.5 (Fix 5.3 — warnings acumulados entre instancias):
//   - [FIX 5.3] `initialize()` resetea `metrics.autoObserveOverRateWarnings`,
//     `_lastAutoObserveWarningAt` y `_autoObserveFirstAt`. Antes, si
//     el sistema se reiniciaba (boot), estos contadores conservaban
//     los valores del boot anterior (porque se serializaban en
//     `importData()` sin resetearse). Resultado: warnings de "sobre-
//     tasa" falsos en el segundo boot, con `actualRatio > 1.2`
//     calculado contra un `_autoObserveFirstAt` antiguo.
//   - [FIX] `_bootInstanceId` y `_bootTimestamp` se recalculan en
//     cada `initialize()`. Antes solo se seteaban en el constructor,
//     así que un segundo boot reutilizaba el ID del primero.
//
// CAMBIOS V1.4 (conservados): bootstrap diagnostics.
// CAMBIOS V1.3 (conservados): auto_baseline separada del tracker.
// CAMBIOS V1.2 (conservados): observeEverything + autoObserve.

import { systemCore } from '../core/SystemCore.js';
import { REASONING_TUNING } from '../config/reasoning-tuning.js';
import { ADAPTIVE_TUNING, tuning } from '../config/tuning.js';

const ML_CFG = new Proxy(REASONING_TUNING.ml, {
    get(target, key) {
        if (typeof key !== 'string') return target[key];
        return tuning(`ml.${key}`, target[key]);
    },
});

const AUTO_BASELINE_STRATEGY = 'auto_baseline';

const STRATEGIES = Object.freeze({
    quick: 'quick',
    deep: 'deep',
    analogic: 'analogic',
    creative: 'creative',
});

const STRATEGY_LIST = Object.values(STRATEGIES);

const REAL_STRATEGY_SOURCES = new Set([
    'reasoning', 'plan', 'decision', 'yo_action',
]);

const CONTEXT_DIMENSIONS = Object.freeze([
    'urgency', 'novelty', 'complexity',
    'emotionalLoad', 'motivationalLoad', 'hasAnalogy',
]);

const AUTO_OBSERVE_WARNING_RATIO = 1.2;
const AUTO_OBSERVE_WARNING_LOG_EVERY = 1000;

function _extractContextVector(context) {
    if (!context) return new Array(CONTEXT_DIMENSIONS.length).fill(0.5);
    const v = [];
    v.push(_clamp01(context.urgency ?? 0.5));
    v.push(_clamp01(context.isNew ? 0.8 : 0.2));
    v.push(_clamp01(context.complexity ?? 0.5));

    const emo = context.emotional || context.emotionalState || {};
    const emoMax = Math.max(
        emo.miedo ?? 0, emo.ira ?? 0, emo.ansiedad ?? 0, emo.euforia ?? 0,
    ) / 100;
    v.push(_clamp01(emoMax));

    const mot = context.motivational || context.motivationalState || {};
    v.push(_clamp01(mot.intensidadMotivacional ?? 0.3));

    v.push(context.hasAnalogies ? 1 : 0);

    return v;
}

function _clamp01(v) {
    return Math.max(0, Math.min(1, v || 0));
}

function _vectorDistance(a, b) {
    if (!a || !b || a.length !== b.length) return 1;
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
        const d = a[i] - b[i];
        sum += d * d;
    }
    return Math.sqrt(sum / a.length);
}

// ============================================================
// PERFORMANCE TRACKER
// ============================================================
class PerformanceTracker {
    constructor() {
        this._byStrategy = new Map();
        for (const s of STRATEGY_LIST) {
            this._byStrategy.set(s, this._emptyStats());
        }

        this.byStrategyContext = new Map();
        this.recent = [];
        this.bySource = new Map();
        this._autoBaseline = this._emptyStats();
    }

    get windowSize() { return ML_CFG.performanceWindowSize; }
    get maxRecent() { return 200; }
    get byStrategy() { return this._byStrategy; }

    _emptyStats() {
        return {
            count: 0, successes: 0, failures: 0,
            totalDurationMs: 0, totalCost: 0, totalConfidence: 0,
            successRate: 0, avgDurationMs: 0, avgCost: 0, avgConfidence: 0,
        };
    }

    record({ strategy, context, success, durationMs = 0, cost = 0, confidence = 0.5, source = 'unknown' }) {
        if (!strategy) return;

        if (strategy === AUTO_BASELINE_STRATEGY) {
            const b = this._autoBaseline;
            b.count++;
            if (success) b.successes++;
            else b.failures++;
            b.totalDurationMs += durationMs;
            b.totalCost += cost;
            b.totalConfidence += confidence;
            b.successRate = b.successes / Math.max(1, b.count);
            b.avgDurationMs = b.totalDurationMs / b.count;
            b.avgCost = b.totalCost / b.count;
            b.avgConfidence = b.totalConfidence / b.count;
            return;
        }

        const ctxVector = _extractContextVector(context);

        const globalStats = this.byStrategy.get(strategy) || this._emptyStats();
        globalStats.count++;
        if (success) globalStats.successes++;
        else globalStats.failures++;
        globalStats.totalDurationMs += durationMs;
        globalStats.totalCost += cost;
        globalStats.totalConfidence += confidence;
        globalStats.successRate = globalStats.successes / Math.max(1, globalStats.count);
        globalStats.avgDurationMs = globalStats.totalDurationMs / globalStats.count;
        globalStats.avgCost = globalStats.totalCost / globalStats.count;
        globalStats.avgConfidence = globalStats.totalConfidence / globalStats.count;
        this.byStrategy.set(strategy, globalStats);

        const ctxHash = this._hashContext(ctxVector);
        const ctxKey = `${strategy}|${ctxHash}`;
        const ctxStats = this.byStrategyContext.get(ctxKey) || {
            strategy, contextVector: ctxVector, stats: this._emptyStats(), at: Date.now(),
        };
        const s = ctxStats.stats;
        s.count++;
        if (success) s.successes++;
        else s.failures++;
        s.totalDurationMs += durationMs;
        s.totalCost += cost;
        s.totalConfidence += confidence;
        s.successRate = s.successes / Math.max(1, s.count);
        s.avgDurationMs = s.totalDurationMs / s.count;
        s.avgCost = s.totalCost / s.count;
        s.avgConfidence = s.totalConfidence / s.count;
        ctxStats.at = Date.now();
        this.byStrategyContext.set(ctxKey, ctxStats);

        const srcStats = this.bySource.get(source) || { count: 0, successes: 0, failures: 0 };
        srcStats.count++;
        if (success) srcStats.successes++;
        else srcStats.failures++;
        this.bySource.set(source, srcStats);

        this.recent.push({
            strategy, source, success, durationMs, cost, confidence, at: Date.now(),
        });
        if (this.recent.length > this.maxRecent) this.recent.shift();

        if (this.byStrategyContext.size > 500) {
            const sorted = [...this.byStrategyContext.entries()]
                .sort((a, b) => (b[1].stats.count) - (a[1].stats.count))
                .slice(0, 300);
            this.byStrategyContext = new Map(sorted);
        }
    }

    _hashContext(vector) {
        const buckets = ML_CFG.contextHashBuckets;
        return vector.map(v => Math.floor(v * buckets)).join('');
    }

    bestStrategyForContext(ctxVector) {
        let best = null;
        let bestScore = -Infinity;

        const similarityThreshold = ML_CFG.contextSimilarityThreshold;
        const nearby = [];
        for (const [key, entry] of this.byStrategyContext) {
            const dist = _vectorDistance(ctxVector, entry.contextVector);
            if (dist < similarityThreshold && entry.stats.count >= 3) {
                nearby.push({ ...entry, dist });
            }
        }

        if (nearby.length > 0) {
            for (const n of nearby) {
                const proximity = 1 - n.dist;
                const score = n.stats.successRate * 0.6
                            + proximity * 0.2
                            + (1 - Math.min(1, n.stats.avgCost / 5)) * 0.1
                            + (1 - Math.min(1, n.stats.avgDurationMs / 10000)) * 0.1;
                if (score > bestScore) {
                    bestScore = score;
                    best = { strategy: n.strategy, score, source: 'nearby' };
                }
            }
        }

        if (!best) {
            for (const [strategy, stats] of this.byStrategy) {
                if (stats.count < 5) continue;
                const score = stats.successRate
                            - Math.min(0.2, stats.avgCost / 25)
                            - Math.min(0.2, stats.avgDurationMs / 50000);
                if (score > bestScore) {
                    bestScore = score;
                    best = { strategy, score, source: 'global' };
                }
            }
        }

        return best;
    }

    getStats() {
        const out = {};
        for (const [strategy, stats] of this.byStrategy) {
            out[strategy] = {
                count: stats.count,
                successRate: +stats.successRate.toFixed(3),
                avgDurationMs: +stats.avgDurationMs.toFixed(0),
                avgCost: +stats.avgCost.toFixed(3),
                avgConfidence: +stats.avgConfidence.toFixed(3),
            };
        }
        return out;
    }

    getAutoBaselineStats() {
        return {
            count: this._autoBaseline.count,
            successRate: +this._autoBaseline.successRate.toFixed(3),
        };
    }

    getSourceStats() {
        const out = {};
        for (const [source, stats] of this.bySource) {
            out[source] = {
                count: stats.count,
                successRate: +(stats.successes / Math.max(1, stats.count)).toFixed(3),
            };
        }
        return out;
    }

    getWeakStrategies() {
        const weak = [];
        const minSamples = ML_CFG.minSamplesForStrategyChoice;
        const threshold = ML_CFG.weakStrategyThreshold;
        for (const [strategy, stats] of this.byStrategy) {
            if (!STRATEGY_LIST.includes(strategy)) continue;
            if (stats.count < minSamples) continue;
            if (stats.successRate < threshold) {
                weak.push({ strategy, successRate: stats.successRate, count: stats.count });
            }
        }
        return weak;
    }

    getStrongStrategies() {
        const strong = [];
        const minSamples = ML_CFG.minSamplesForStrategyChoice;
        const threshold = ML_CFG.strongStrategyThreshold;
        for (const [strategy, stats] of this.byStrategy) {
            if (!STRATEGY_LIST.includes(strategy)) continue;
            if (stats.count < minSamples) continue;
            if (stats.successRate > threshold) {
                strong.push({ strategy, successRate: stats.successRate, count: stats.count });
            }
        }
        return strong;
    }

    getStrongStrategiesWithRealSource() {
        const strong = [];
        const minSamples = ML_CFG.minSamplesForStrategyChoice;
        const threshold = ML_CFG.strongStrategyThreshold;

        const byStrategySource = new Map();
        for (const entry of this.recent) {
            if (!STRATEGY_LIST.includes(entry.strategy)) continue;
            const key = `${entry.strategy}|${entry.source}`;
            const existing = byStrategySource.get(key) || { count: 0, successes: 0 };
            existing.count++;
            if (entry.success) existing.successes++;
            byStrategySource.set(key, existing);
        }

        for (const [strategy, stats] of this.byStrategy) {
            if (!STRATEGY_LIST.includes(strategy)) continue;

            let realSamples = 0;
            let realSuccesses = 0;
            for (const [key, data] of byStrategySource) {
                const [strat, src] = key.split('|');
                if (strat !== strategy) continue;
                if (!REAL_STRATEGY_SOURCES.has(src)) continue;
                realSamples += data.count;
                realSuccesses += data.successes;
            }

            if (realSamples < minSamples) continue;

            const realSuccessRate = realSuccesses / realSamples;
            if (realSuccessRate > threshold) {
                strong.push({
                    strategy, successRate: realSuccessRate, count: realSamples, source: 'real_only',
                });
            }
        }
        return strong;
    }

    export() {
        return {
            byStrategy: Array.from(this.byStrategy.entries()),
            byStrategyContext: Array.from(this.byStrategyContext.entries()),
            bySource: Array.from(this.bySource.entries()),
            recent: this.recent.slice(-100),
            autoBaseline: { ...this._autoBaseline },
        };
    }

    import(data) {
        if (!data) return false;
        try {
            if (Array.isArray(data.byStrategy)) {
                this._byStrategy = new Map(data.byStrategy);
                for (const s of STRATEGY_LIST) {
                    if (!this._byStrategy.has(s)) {
                        this._byStrategy.set(s, this._emptyStats());
                    }
                }
                this._byStrategy.delete(AUTO_BASELINE_STRATEGY);
            }
            if (Array.isArray(data.byStrategyContext)) {
                this.byStrategyContext = new Map(data.byStrategyContext);
            }
            if (Array.isArray(data.bySource)) {
                this.bySource = new Map(data.bySource);
            }
            if (Array.isArray(data.recent)) {
                this.recent = data.recent.slice(-this.maxRecent);
            }
            if (data.autoBaseline) {
                this._autoBaseline = { ...this._emptyStats(), ...data.autoBaseline };
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this._byStrategy = new Map();
        for (const s of STRATEGY_LIST) {
            this._byStrategy.set(s, this._emptyStats());
        }
        this.byStrategyContext = new Map();
        this.bySource = new Map();
        this.recent = [];
        this._autoBaseline = this._emptyStats();
    }
}

// ============================================================
// STRATEGY SELECTOR
// ============================================================
class StrategySelector {
    constructor(tracker) {
        this.tracker = tracker;
        this._explorationRate = ML_CFG.strategySelectionExploration;
        this._lastSwitchAt = 0;
        this._consecutiveSameStrategy = 0;
        this._lastStrategy = null;
    }

    select(context) {
        const ctxVector = _extractContextVector(context);
        const best = this.tracker.bestStrategyForContext(ctxVector);

        if (Math.random() < this._explorationRate) {
            const alternatives = STRATEGY_LIST.filter(s => s !== best?.strategy);
            const picked = alternatives[Math.floor(Math.random() * alternatives.length)];
            this._registerChoice(picked);
            return {
                strategy: picked, reason: 'exploration', confidence: 0.4,
                hasHistoricalBasis: !!best,
            };
        }

        if (!best) {
            const heuristic = this._heuristicChoice(context);
            this._registerChoice(heuristic);
            return {
                strategy: heuristic, reason: 'heuristic', confidence: 0.5,
                hasHistoricalBasis: false,
            };
        }

        const forcedSwitchThreshold = ML_CFG.forcedSwitchThreshold;
        if (best.strategy === this._lastStrategy &&
            this._consecutiveSameStrategy >= forcedSwitchThreshold) {
            const alternatives = STRATEGY_LIST.filter(s => s !== best.strategy);
            const picked = alternatives[Math.floor(Math.random() * alternatives.length)];
            this._registerChoice(picked);
            return {
                strategy: picked, reason: 'forced_switch', confidence: 0.35,
                hasHistoricalBasis: true,
            };
        }

        this._registerChoice(best.strategy);
        return {
            strategy: best.strategy,
            reason: `history_${best.source}`,
            confidence: Math.min(0.9, 0.4 + best.score * 0.5),
            hasHistoricalBasis: true,
        };
    }

    _heuristicChoice(context) {
        if (!context) return STRATEGIES.deep;
        if (context.urgency > 0.8) return STRATEGIES.quick;
        if (context.isNew && context.goal) return STRATEGIES.creative;
        if (context.hasAnalogies && context.goal) return STRATEGIES.analogic;
        return STRATEGIES.deep;
    }

    _registerChoice(strategy) {
        if (strategy === this._lastStrategy) {
            this._consecutiveSameStrategy++;
        } else {
            this._consecutiveSameStrategy = 1;
            this._lastStrategy = strategy;
        }
        this._lastSwitchAt = Date.now();
    }

    getStats() {
        return {
            lastStrategy: this._lastStrategy,
            consecutiveCount: this._consecutiveSameStrategy,
            explorationRate: this._explorationRate,
        };
    }

    export() {
        return {
            explorationRate: this._explorationRate,
            lastStrategy: this._lastStrategy,
            consecutiveSameStrategy: this._consecutiveSameStrategy,
        };
    }

    import(data) {
        if (!data) return false;
        if (typeof data.explorationRate === 'number') {
            this._explorationRate = data.explorationRate;
        }
        if (data.lastStrategy) this._lastStrategy = data.lastStrategy;
        if (typeof data.consecutiveSameStrategy === 'number') {
            this._consecutiveSameStrategy = data.consecutiveSameStrategy;
        }
        return true;
    }

    reset() {
        this._explorationRate = ML_CFG.strategySelectionExploration;
        this._lastSwitchAt = 0;
        this._consecutiveSameStrategy = 0;
        this._lastStrategy = null;
    }
}

// ============================================================
// ARCHITECTURE ADJUSTER
// ============================================================
class ArchitectureAdjuster {
    constructor() {
        this._lastAdjustAt = 0;
        this._adjustCount = 0;
        this._hourStart = Date.now();
        this._adjustsThisHour = 0;
        this.adjustHistory = [];
        this.maxHistory = 50;

        this.candidates = [
            this._candidateIncreaseExploration.bind(this),
            this._candidateDecreaseExploration.bind(this),
            this._candidateTuneVerifierStrictness.bind(this),
            this._candidateTuneSalThresholds.bind(this),
            this._candidateTuneHPBudget.bind(this),
            this._candidateTuneCWMDecay.bind(this),
            this._candidateTuneRitualThreshold.bind(this),
        ];
    }

    adjust({ tracker, verifierStats, currentTuning, metricSnapshot }) {
        const now = Date.now();
        const cooldown = ML_CFG.architectureAdjustCooldownMs;
        if (now - this._lastAdjustAt < cooldown) return null;

        if (now - this._hourStart > 3600000) {
            this._hourStart = now;
            this._adjustsThisHour = 0;
        }

        const maxPerHour = ML_CFG.maxArchitectureChangesPerHour;
        if (this._adjustsThisHour >= maxPerHour) return null;

        const proposals = [];
        for (const candidateFn of this.candidates) {
            try {
                const p = candidateFn({ tracker, verifierStats, currentTuning, metricSnapshot });
                if (p) proposals.push(p);
            } catch (_) {}
        }

        if (proposals.length === 0) return null;

        proposals.sort((a, b) => (b.expectedImpact || 0) - (a.expectedImpact || 0));

        const chosen = proposals[0];
        const applied = this._apply(chosen);
        if (!applied) return null;

        this._lastAdjustAt = now;
        this._adjustsThisHour++;
        this._adjustCount++;

        this.adjustHistory.push({ at: now, proposal: chosen, applied });
        if (this.adjustHistory.length > this.maxHistory) {
            this.adjustHistory.shift();
        }

        systemCore.dispatchEvent('ml_architecture_adjusted', {
            path: chosen.path, value: chosen.value, reason: chosen.reason,
            expectedImpact: chosen.expectedImpact,
        });

        return { proposal: chosen, applied };
    }

    _candidateIncreaseExploration({ tracker }) {
        const weak = tracker.getWeakStrategies();
        if (weak.length < 2) return null;
        const current = ADAPTIVE_TUNING.get('selfModulation.baseNoiseLevel');
        if (current === null || current > 0.15) return null;
        return {
            path: 'selfModulation.baseNoiseLevel',
            value: Math.min(0.15, current + 0.005),
            reason: `${weak.length} estrategias débiles — aumentar exploración`,
            expectedImpact: 0.6,
        };
    }

    _candidateDecreaseExploration({ tracker }) {
        const strong = tracker.getStrongStrategiesWithRealSource();
        if (strong.length < 2) return null;
        const current = ADAPTIVE_TUNING.get('selfModulation.baseNoiseLevel');
        if (current === null || current < 0.02) return null;
        const avgRate = strong.reduce((s, x) => s + x.successRate, 0) / strong.length;
        if (avgRate < 0.7) return null;
        return {
            path: 'selfModulation.baseNoiseLevel',
            value: Math.max(0.02, current - 0.005),
            reason: `${strong.length} estrategias fuertes con muestras reales — reducir ruido`,
            expectedImpact: 0.4,
        };
    }

    _candidateTuneVerifierStrictness({ verifierStats }) {
        if (!verifierStats) return null;
        const invalidRate = verifierStats.invalidVerdicts /
            Math.max(1, verifierStats.totalVerifications);

        if (invalidRate > 0.4) {
            const current = ADAPTIVE_TUNING.get('vc.rejectThreshold');
            if (current === null) return null;
            return {
                path: 'vc.rejectThreshold',
                value: Math.min(0.5, current + 0.05),
                reason: `Verificador muy estricto — relajar`,
                expectedImpact: 0.5,
            };
        }
        if (invalidRate < 0.1 && verifierStats.metrics?.counterexamplesFound > 5) {
            const current = ADAPTIVE_TUNING.get('vc.rejectThreshold');
            if (current === null) return null;
            return {
                path: 'vc.rejectThreshold',
                value: Math.max(0.15, current - 0.03),
                reason: `Verificador permisivo con contraejemplos — endurecer`,
                expectedImpact: 0.4,
            };
        }
        return null;
    }

    _candidateTuneSalThresholds({ metricSnapshot }) {
        if (!metricSnapshot?.sal) return null;
        const { symbolsCount, rulesCount } = metricSnapshot.sal;
        if (symbolsCount > 200 && rulesCount < 5) {
            const current = ADAPTIVE_TUNING.get('sal.minOccurrencesForRule');
            if (current === null) return null;
            return {
                path: 'sal.minOccurrencesForRule',
                value: Math.max(2, current - 1),
                reason: `SAL: ${symbolsCount} símbolos, ${rulesCount} reglas — reducir umbral`,
                expectedImpact: 0.3,
            };
        }
        return null;
    }

    _candidateTuneHPBudget({ metricSnapshot }) {
        if (!metricSnapshot?.hp) return null;
        const hp = metricSnapshot.hp;
        const timeoutRate = (hp.metrics?.mctsTimeouts || 0) /
            Math.max(1, hp.metrics?.mctsIterations || 1);
        if (timeoutRate > 0.3) {
            const current = ADAPTIVE_TUNING.get('hp.mctsIterations');
            if (current === null) return null;
            return {
                path: 'hp.mctsIterations',
                value: Math.max(50, Math.floor(current * 0.8)),
                reason: `HP timeout rate ${(timeoutRate * 100).toFixed(0)}% — reducir iteraciones MCTS`,
                expectedImpact: 0.35,
            };
        }
        return null;
    }

    _candidateTuneCWMDecay({ metricSnapshot }) {
        if (!metricSnapshot?.cwm) return null;
        const cwm = metricSnapshot.cwm;
        if (cwm.strongEdgesCount < 3 && cwm.edgesCount > 20) {
            const current = ADAPTIVE_TUNING.get('cwm.edgeDecayRate');
            if (current === null || current < 0.00005) return null;
            return {
                path: 'cwm.edgeDecayRate',
                value: Math.max(0.00005, current * 0.9),
                reason: `CWM: ${cwm.edgesCount} aristas, solo ${cwm.strongEdgesCount} fuertes — reducir decay`,
                expectedImpact: 0.3,
            };
        }
        return null;
    }

    _candidateTuneRitualThreshold({ metricSnapshot }) {
        if (!metricSnapshot?.ritual) return null;
        const { totalRituals, observedTriggersCount } = metricSnapshot.ritual;
        if (observedTriggersCount > 10 && totalRituals < 2) {
            const current = ADAPTIVE_TUNING.get('ritualSystem.minRepetitions');
            if (current === null) return null;
            return {
                path: 'ritualSystem.minRepetitions',
                value: Math.max(3, current - 1),
                reason: `${observedTriggersCount} triggers sin ritual — bajar umbral`,
                expectedImpact: 0.4,
            };
        }
        return null;
    }

    _apply(proposal) {
        try {
            const current = ADAPTIVE_TUNING.get(proposal.path);
            if (current === null) return false;
            const delta = Math.abs(proposal.value - current);
            if (delta < 0.001) return false;
            ADAPTIVE_TUNING.confirm(proposal.path, proposal.value, proposal.reason);
            return true;
        } catch (err) {
            systemCore.logSystem(`Error aplicando ajuste arquitectónico: ${err.message}`, 'warning');
            return false;
        }
    }

    getStats() {
        return {
            adjustCount: this._adjustCount,
            adjustsThisHour: this._adjustsThisHour,
            lastAdjustAt: this._lastAdjustAt,
            recentAdjustments: this.adjustHistory.slice(-3).map(a => ({
                path: a.proposal.path, reason: a.proposal.reason, at: a.at,
            })),
        };
    }

    export() {
        return {
            adjustHistory: this.adjustHistory.slice(-30),
            adjustCount: this._adjustCount,
            adjustsThisHour: this._adjustsThisHour,
            hourStart: this._hourStart,
        };
    }

    import(data) {
        if (!data) return false;
        if (Array.isArray(data.adjustHistory)) {
            this.adjustHistory = data.adjustHistory.slice(-this.maxHistory);
        }
        if (typeof data.adjustCount === 'number') this._adjustCount = data.adjustCount;
        if (typeof data.adjustsThisHour === 'number') this._adjustsThisHour = data.adjustsThisHour;
        if (typeof data.hourStart === 'number') this._hourStart = data.hourStart;
        return true;
    }

    reset() {
        this._lastAdjustAt = 0;
        this._adjustCount = 0;
        this._hourStart = Date.now();
        this._adjustsThisHour = 0;
        this.adjustHistory = [];
    }
}

// ============================================================
// CURRICULUM BUILDER
// ============================================================
class CurriculumBuilder {
    constructor() {
        this._lastCurriculumAt = 0;
        this.curriculum = [];
        this.maxCurriculum = 20;
    }

    build({ tracker, verifierStats, metricSnapshot }) {
        const now = Date.now();
        const interval = ML_CFG.curriculumIntervalMs;
        if (now - this._lastCurriculumAt < interval) return null;
        this._lastCurriculumAt = now;

        const challenges = [];
        const weak = tracker.getWeakStrategies();
        for (const w of weak.slice(0, 2)) {
            challenges.push({
                type: 'strengthen_strategy',
                strategy: w.strategy,
                currentRate: w.successRate,
                challenge: `Forzar 5 deliberaciones en modo ${w.strategy} para mejorar`,
                priority: 0.7,
            });
        }

        if (verifierStats) {
            const calib = verifierStats.calibrator || {};
            if (calib.calibrated && Math.abs(calib.bias || 0) > 0.15) {
                challenges.push({
                    type: 'calibrate_confidence',
                    bias: calib.bias,
                    challenge: calib.bias > 0
                        ? 'Buscar razonamientos donde sobreestimo confianza'
                        : 'Buscar razonamientos donde subestimo confianza',
                    priority: 0.6,
                });
            }
        }

        if (metricSnapshot?.hp) {
            const timeoutRate = (metricSnapshot.hp.metrics?.mctsTimeouts || 0) /
                Math.max(1, metricSnapshot.hp.metrics?.mctsIterations || 1);
            if (timeoutRate > 0.2) {
                challenges.push({
                    type: 'optimize_planning',
                    challenge: 'Planificar con metas más simples para reducir timeouts',
                    priority: 0.5,
                });
            }
        }

        if (metricSnapshot?.ar) {
            const ar = metricSnapshot.ar;
            if (ar.domainsCount > 5 && ar.analogiesFound < 3) {
                challenges.push({
                    type: 'explore_analogies',
                    challenge: 'Buscar activamente analogías entre dominios conocidos',
                    priority: 0.4,
                });
            }
        }

        if (metricSnapshot?.rc) {
            const rc = metricSnapshot.rc;
            const total = rc.metrics?.totalDeliberations || 0;
            if (total > 20) {
                const deepRatio = (rc.metrics?.deepMode || 0) / total;
                if (deepRatio < 0.2) {
                    challenges.push({
                        type: 'deeper_reasoning',
                        challenge: 'Aumentar proporción de deliberaciones profundas',
                        priority: 0.5,
                    });
                }
            }
        }

        if (challenges.length === 0) return null;

        challenges.sort((a, b) => b.priority - a.priority);
        const chosen = challenges[0];
        chosen.at = now;
        chosen.id = `curr_${now}_${Math.random().toString(36).slice(2, 6)}`;

        this.curriculum.push(chosen);
        if (this.curriculum.length > this.maxCurriculum) {
            this.curriculum.shift();
        }

        systemCore.dispatchEvent('ml_curriculum_proposed', chosen);
        systemCore.logSystem(`📚 ML currículo: ${chosen.challenge}`);

        if (chosen.type === 'strengthen_strategy') {
            try {
                const motivation = systemCore.modules.get('motivation');
                if (motivation?._createEmergentGoal) {
                    motivation._createEmergentGoal({
                        type: 'entrenamiento_estrategia',
                        origin: 'meta_learner_curriculum',
                        originId: chosen.strategy,
                        drive: 'logro',
                        importance: chosen.priority,
                        label: chosen.strategy,
                    }, null);
                }
            } catch (_) {}
        }

        return chosen;
    }

    getRecentCurriculum(limit = 5) {
        return this.curriculum.slice(-limit);
    }

    export() {
        return { curriculum: this.curriculum.slice(-15) };
    }

    import(data) {
        if (data && Array.isArray(data.curriculum)) {
            this.curriculum = data.curriculum.slice(-this.maxCurriculum);
        }
    }

    reset() {
        this.curriculum = [];
        this._lastCurriculumAt = 0;
    }
}

// ============================================================
// META-LEARNER V1.5
// ============================================================
export class MetaLearner {
    constructor() {
        this.tracker = new PerformanceTracker();
        this.selector = new StrategySelector(this.tracker);
        this.adjuster = new ArchitectureAdjuster();
        this.curriculumBuilder = new CurriculumBuilder();

        this._initialized = false;
        this._lastCalibrationAt = 0;
        this._lastAutoObserveAt = 0;
        this._autoObserveIntervalMs = 5000;

        this._bootInstanceId = null;
        this._bootTimestamp = null;
        this._modulePath = null;
        this._autoObserveFirstAt = 0;
        this._autoObserveMaxExpected = 0;
        this._lastAutoObserveWarningAt = 0;

        this.metrics = {
            totalObservations: 0,
            planOutcomesObserved: 0,
            strategiesSelected: 0,
            architectureAdjustments: 0,
            curriculumProposed: 0,
            calibrationRuns: 0,
            universalObservations: 0,
            autoObservations: 0,
            autoBaselineObservations: 0,
            autoObserveOverRateWarnings: 0,
        };

        this._lastSnapshot = null;
    }

    // ============================================================
    // [FIX 5.3] INITIALIZE CON RESET DE WARNINGS
    // ============================================================
    /**
     * [FIX 5.3] Ahora resetea contadores de autoObserve:
     *   · `metrics.autoObserveOverRateWarnings = 0`
     *   · `_lastAutoObserveWarningAt = 0`
     *   · `_autoObserveFirstAt = 0`
     *   · `_bootInstanceId` y `_bootTimestamp` recalculados
     *
     * Antes, si el sistema reiniciaba y luego importaba un snapshot
     * con `metrics` serializados (que incluían `autoObserveOverRateWarnings`
     * del boot anterior), el contador seguía subiendo y el cálculo
     * de `actualRatio` comparaba contra un `_autoObserveFirstAt` viejo.
     * Resultado: warning falso inmediato al segundo boot.
     */
    async initialize(characterConfig = {}) {
        this._initialized = true;

        // [FIX 5.3] Recalcular identidad de boot
        this._bootInstanceId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        this._bootTimestamp = Date.now();

        // [FIX 5.3] Resetear contadores de warnings
        this.metrics.autoObserveOverRateWarnings = 0;
        this._lastAutoObserveWarningAt = 0;
        this._autoObserveFirstAt = 0;
        this._lastAutoObserveAt = 0;

        try {
            this._modulePath = import.meta.url || '(import.meta.url no disponible)';
        } catch (_) {
            this._modulePath = '(import.meta.url failed)';
        }

        const maxPerHour = Math.floor(3600000 / this._autoObserveIntervalMs);
        this._autoObserveMaxExpected = maxPerHour;

        console.log(
            `🎓 ML V1.5 BOOT: ` +
            `instanceId=${this._bootInstanceId} ` +
            `path=${this._modulePath} ` +
            `intervalMs=${this._autoObserveIntervalMs} ` +
            `maxExpectedAutoObs/hour=${maxPerHour}`
        );

        systemCore.logSystem(
            `🎓 ML V1.5 inicializado — bootInstanceId=${this._bootInstanceId}, ` +
            `modulePath=${this._modulePath}, ` +
            `autoObserveIntervalMs=${this._autoObserveIntervalMs} ` +
            `(máx teórico ${maxPerHour}/h, warnings reseteados)`
        );

        return true;
    }

    observeEverything(obs) {
        if (!this._initialized) return;
        if (!obs || !obs.source) return;

        this.metrics.universalObservations++;
        this.metrics.totalObservations++;

        const success = this._isSuccess(obs.result);
        const context = obs.context || {};

        let strategy;
        if (obs.source === 'auto') {
            strategy = AUTO_BASELINE_STRATEGY;
            this.metrics.autoBaselineObservations++;
        } else {
            strategy = obs.strategy || this._deriveStrategyFromAction(obs.action, obs.source);
        }

        this.tracker.record({
            strategy,
            context,
            success,
            durationMs: obs.durationMs || 0,
            cost: obs.cost || 0,
            confidence: obs.confidence ?? 0.5,
            source: obs.source,
        });
    }

    _isSuccess(result) {
        if (result === true || result === 'success' || result === 'completed') return true;
        if (result === false || result === 'failure' || result === 'failed') return false;
        if (result && typeof result === 'object') {
            if (result.success === true) return true;
            if (result.success === false) return false;
            if (result.status === 'completed') return true;
            if (result.status === 'failed' || result.status === 'aborted') return false;
        }
        return false;
    }

    _deriveStrategyFromAction(action, source) {
        if (!action) return 'deep';
        const a = String(action).toLowerCase();
        if (source === 'reasoning') {
            if (a.includes('quick')) return 'quick';
            if (a.includes('deep')) return 'deep';
            if (a.includes('analogic')) return 'analogic';
            if (a.includes('creative')) return 'creative';
        }
        if (source === 'plan') return 'deep';
        if (source === 'decision') return 'deep';
        return 'deep';
    }

    observeDeliberation({ mode, situation, result, durationMs = 0, traceId = null }) {
        if (!this._initialized) return;
        if (!mode) return;

        this.metrics.totalObservations++;

        const success = !!result;
        const confidence = result?.confidence ?? 0;
        const cost = result?.cost ?? 0;

        const context = this._contextFromSituation(situation);

        this.tracker.record({
            strategy: mode, context, success, durationMs, cost, confidence,
            source: 'reasoning',
        });

        try {
            const vc = systemCore.modules.get('VC');
            if (vc?.calibrate && result) {
                vc.calibrate(confidence, success ? 'success' : 'failure');
            }
        } catch (_) {}
    }

    observePlanOutcome({ goalId, planId, status, stepsCompleted, confidence }) {
        if (!this._initialized) return;
        this.metrics.planOutcomesObserved++;

        const success = status === 'completed';
        const strategy = 'deep';
        const context = { hasGoal: true, complexity: 0.6 };

        this.tracker.record({
            strategy, context, success, durationMs: 0, cost: 0,
            confidence: confidence ?? 0.5, source: 'plan',
        });
    }

    autoObserve() {
        if (!this._initialized) return;
        const now = Date.now();
        if (now - this._lastAutoObserveAt < this._autoObserveIntervalMs) return;
        this._lastAutoObserveAt = now;

        if (this._autoObserveFirstAt === 0) {
            this._autoObserveFirstAt = now;
        }

        this.metrics.autoObservations++;
        this.metrics.autoBaselineObservations++;

        const elapsedMs = now - this._autoObserveFirstAt;
        if (elapsedMs > 60000) {
            const maxPerMinute = this._autoObserveMaxExpected / 60;
            const expectedMax = Math.max(1, Math.floor((elapsedMs / 60000) * maxPerMinute));
            const actualRatio = this.metrics.autoObservations / expectedMax;

            if (actualRatio > AUTO_OBSERVE_WARNING_RATIO) {
                this.metrics.autoObserveOverRateWarnings++;
                if (this.metrics.autoObserveOverRateWarnings % AUTO_OBSERVE_WARNING_LOG_EVERY === 1) {
                    if (now - this._lastAutoObserveWarningAt > 60000) {
                        this._lastAutoObserveWarningAt = now;
                        systemCore.logSystem(
                            `🚨 ML: autoObserve SOBRE-TASA — ` +
                            `obs=${this.metrics.autoObservations}, ` +
                            `esperado=${expectedMax}, ratio=${actualRatio.toFixed(2)}. ` +
                            `Wrapper llamando autoObserve() fuera de update().`,
                            'warning'
                        );
                    }
                }
            }
        }

        const sc = systemCore;
        const bio = sc.modules?.get?.('biochemical')?.getState?.() || {};
        const emo = sc.modules?.get?.('emotional')?.getState?.() || {};
        const cog = sc.modules?.get?.('cognitive')?.getState?.() || {};

        const stability = sc.systemState?.stability ?? 0.5;
        const energia = (bio.energia ?? 50) / 100;
        const ansiedad = (emo.ansiedad ?? 0) / 100;
        const carga = (cog.carga ?? 30) / 100;

        const healthy = stability > 0.6 && energia > 0.4 && ansiedad < 0.5 && carga < 0.7;

        this.tracker.record({
            strategy: AUTO_BASELINE_STRATEGY,
            context: {
                urgency: ansiedad * 0.5 + (1 - energia) * 0.5,
                complexity: carga,
                emotional: emo,
                motivational: {},
            },
            success: healthy,
            durationMs: 0, cost: 0, confidence: 0.3,
            source: 'auto',
        });
    }

    selectStrategy(context) {
        this.metrics.strategiesSelected++;
        return this.selector.select(context);
    }

    adjustArchitecture() {
        if (!this._initialized) return null;
        const metricSnapshot = this._buildMetricSnapshot();
        const verifierStats = systemCore.modules.get('VC')?.getState?.();
        const currentTuning = ADAPTIVE_TUNING.export?.() || {};

        const result = this.adjuster.adjust({
            tracker: this.tracker, verifierStats, currentTuning, metricSnapshot,
        });

        if (result) {
            this.metrics.architectureAdjustments++;
            systemCore.dispatchEvent('ml_architecture_adjustment_applied', {
                path: result.proposal.path,
                value: result.proposal.value,
                reason: result.proposal.reason,
            });
        }

        return result;
    }

    proposeCurriculum() {
        if (!this._initialized) return null;
        const metricSnapshot = this._buildMetricSnapshot();
        const verifierStats = systemCore.modules.get('VC')?.getState?.();

        const challenge = this.curriculumBuilder.build({
            tracker: this.tracker, verifierStats, metricSnapshot,
        });

        if (challenge) this.metrics.curriculumProposed++;

        return challenge;
    }

    _contextFromSituation(situation) {
        if (!situation) return {};
        const emo = situation.emotional || {};
        const mot = situation.motivation || {};
        const stakes = situation.stakes || {};
        const coherence = situation.coherencePressure || {};

        let urgency = 0;
        urgency += (stakes.globalPressure || 0) * 0.5;
        const emoMax = Math.max(
            emo.ansiedad ?? 0, emo.miedo ?? 0, emo.ira ?? 0,
        ) / 100;
        urgency += emoMax * 0.3;
        urgency += (coherence.pressureLevel || 0) * 0.2;

        return {
            urgency: Math.min(1, urgency),
            isNew: !!situation.isNew,
            complexity: this._estimateComplexity(situation),
            emotional: emo, motivational: mot,
            hasAnalogies: !!situation.hasAnalogies,
            goal: situation.goal,
        };
    }

    _estimateComplexity(situation) {
        if (!situation) return 0.3;
        let c = 0.3;
        if (situation.goal) c += 0.15;
        if (situation.stakes?.globalPressure > 0.3) c += 0.15;
        if (situation.coherencePressure?.pressureLevel > 0.3) c += 0.15;
        if (situation.system?.emergency) c += 0.2;
        return Math.min(1, c);
    }

    _buildMetricSnapshot() {
        const snap = {
            sal: null, cwm: null, hp: null, vc: null, ar: null, rc: null, ritual: null,
        };
        try { snap.sal = systemCore.modules.get('SAL')?.getState?.() || null; } catch (_) {}
        try { snap.cwm = systemCore.modules.get('CWM')?.getState?.() || null; } catch (_) {}
        try { snap.hp = systemCore.modules.get('HP')?.getState?.() || null; } catch (_) {}
        try { snap.vc = systemCore.modules.get('VC')?.getState?.() || null; } catch (_) {}
        try { snap.ar = systemCore.modules.get('AR')?.getState?.() || null; } catch (_) {}
        try { snap.rc = systemCore.reasoningCoordinator?.getState?.() || null; } catch (_) {}
        try { snap.ritual = systemCore.modules.get('ritualSystem')?.getState?.() || null; } catch (_) {}
        return snap;
    }

    update(input, deltaTime) {
        if (!this._initialized) return this.getState();
        this._lastSnapshot = this._buildMetricSnapshot();
        const now = Date.now();
        try { this.autoObserve(); } catch (_) {}
        try { this.adjustArchitecture(); } catch (_) {}
        try { this.proposeCurriculum(); } catch (_) {}

        const calibrationInterval = ML_CFG.calibrationIntervalMs;
        if (now - this._lastCalibrationAt > calibrationInterval) {
            this._lastCalibrationAt = now;
            this.metrics.calibrationRuns++;
            this._runCalibration();
        }
        return this.getState();
    }

    updateSlow() {}

    _runCalibration() {
        const weak = this.tracker.getWeakStrategies();
        const strong = this.tracker.getStrongStrategies();
        const minExploration = ML_CFG.adaptiveExplorationMin;
        const maxExploration = ML_CFG.adaptiveExplorationMax;

        let newRate = this.selector._explorationRate;
        if (weak.length >= 2 && newRate < maxExploration) {
            newRate = Math.min(maxExploration, newRate + 0.02);
        } else if (strong.length >= 3 && newRate > minExploration) {
            newRate = Math.max(minExploration, newRate - 0.02);
        }

        if (Math.abs(newRate - this.selector._explorationRate) > 0.001) {
            this.selector._explorationRate = newRate;
            systemCore.dispatchEvent('ml_exploration_rate_calibrated', {
                rate: +newRate.toFixed(3),
            });
        }
    }

    getStats() {
        return {
            ...this.metrics,
            strategyStats: this.tracker.getStats(),
            autoBaselineStats: this.tracker.getAutoBaselineStats(),
            sourceStats: this.tracker.getSourceStats(),
            weakStrategies: this.tracker.getWeakStrategies(),
            strongStrategies: this.tracker.getStrongStrategies(),
            strongStrategiesReal: this.tracker.getStrongStrategiesWithRealSource(),
            selector: this.selector.getStats(),
            adjuster: this.adjuster.getStats(),
            curriculumCount: this.curriculumBuilder.getRecentCurriculum(3).length,
        };
    }

    getNarrative() {
        const m = this.metrics;
        if (m.totalObservations === 0) {
            return 'Todavía no he observado suficiente para aprender.';
        }
        const parts = [];
        parts.push(`He observado ${m.totalObservations} acciones.`);
        const strategyStats = this.tracker.getStats();
        const viable = Object.entries(strategyStats).filter(([_, s]) => s.count >= 5);
        if (viable.length > 0) {
            const best = viable.sort((a, b) => b[1].successRate - a[1].successRate)[0];
            parts.push(`Mi mejor estrategia es "${best[0]}" (${(best[1].successRate * 100).toFixed(0)}% éxito).`);
        }
        if (m.architectureAdjustments > 0) {
            parts.push(`Ajusté mi arquitectura ${m.architectureAdjustments} veces.`);
        }
        if (m.curriculumProposed > 0) {
            parts.push(`Me he propuesto ${m.curriculumProposed} desafíos de mejora.`);
        }
        return parts.join(' ');
    }

    getState() {
        const elapsedMs = this._autoObserveFirstAt > 0
            ? Date.now() - this._autoObserveFirstAt
            : 0;
        const autoObserveRate = elapsedMs > 0
            ? +(this.metrics.autoObservations / (elapsedMs / 3600000)).toFixed(1)
            : 0;
        const maxExpectedAutoObs = elapsedMs > 0
            ? Math.floor((elapsedMs / 3600000) * this._autoObserveMaxExpected)
            : 0;

        return {
            initialized: this._initialized,
            observations: this.metrics.totalObservations,
            universalObservations: this.metrics.universalObservations,
            autoObservations: this.metrics.autoObservations,
            autoBaselineObservations: this.metrics.autoBaselineObservations,
            explorationRate: +this.selector._explorationRate.toFixed(3),
            strategyStats: this.tracker.getStats(),
            autoBaselineStats: this.tracker.getAutoBaselineStats(),
            sourceStats: this.tracker.getSourceStats(),
            weakStrategies: this.tracker.getWeakStrategies().slice(0, 3),
            strongStrategies: this.tracker.getStrongStrategies().slice(0, 3),
            strongStrategiesReal: this.tracker.getStrongStrategiesWithRealSource().slice(0, 3),
            selector: this.selector.getStats(),
            adjuster: this.adjuster.getStats(),
            recentCurriculum: this.curriculumBuilder.getRecentCurriculum(3),
            narrative: this.getNarrative(),
            metrics: { ...this.metrics },
            bootstrap: {
                bootInstanceId: this._bootInstanceId,
                bootTimestamp: this._bootTimestamp,
                modulePath: this._modulePath,
                autoObserveIntervalMs: this._autoObserveIntervalMs,
                autoObserveRate,
                maxExpectedAutoObs,
                autoObserveOverRateWarnings: this.metrics.autoObserveOverRateWarnings,
                // [FIX 5.3] Diagnóstico
                autoObserveFirstAt: this._autoObserveFirstAt,
                lastWarningAt: this._lastAutoObserveWarningAt,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            trackerFull: this.tracker.export(),
            selectorFull: this.selector.export(),
            adjusterFull: this.adjuster.export(),
            curriculumFull: this.curriculumBuilder.export(),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (data.trackerFull) this.tracker.import(data.trackerFull);
            if (data.selectorFull) this.selector.import(data.selectorFull);
            if (data.adjusterFull) this.adjuster.import(data.adjusterFull);
            if (data.curriculumFull) this.curriculumBuilder.import(data.curriculumFull);
            if (data.metrics) {
                // [FIX 5.3] NO importar autoObserveOverRateWarnings desde
                // el snapshot: initialize() ya lo resetea.
                const incoming = { ...data.metrics };
                delete incoming.autoObserveOverRateWarnings;
                this.metrics = { ...this.metrics, ...incoming };
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.tracker.reset();
        this.selector.reset();
        this.adjuster.reset();
        this.curriculumBuilder.reset();
        this.metrics = {
            totalObservations: 0,
            planOutcomesObserved: 0,
            strategiesSelected: 0,
            architectureAdjustments: 0,
            curriculumProposed: 0,
            calibrationRuns: 0,
            universalObservations: 0,
            autoObservations: 0,
            autoBaselineObservations: 0,
            autoObserveOverRateWarnings: 0,
        };
        this._lastCalibrationAt = 0;
        this._lastAutoObserveAt = 0;
        this._lastSnapshot = null;
        this._autoObserveFirstAt = 0;
        this._lastAutoObserveWarningAt = 0;
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this.selector._explorationRate = 0.02;
    }
}

const mlInstance = new MetaLearner();

systemCore.registerModule('ML', mlInstance);
systemCore.registerReasoningSubsystem('ML', mlInstance);

export { mlInstance as ml };
export default mlInstance;
