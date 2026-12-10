// src/modules/CoreValuesSystem.js
// V7.1 — Valores TOTALMENTE emergentes + AUTO-CONTEXTO desde estado interno.
//
// CAMBIOS V7.1 (FIX VALORES ESTÁTICOS / NO EMERGEN):
//   - [FIX CRÍTICO] `_deriveContextFromState(input)` — genera contexto
//     sintético desde emoción dominante, drive, curiosidad, insight,
//     flow, etc. Antes, `_activeContext` SOLO se seteaba desde
//     `handleSituation()` (llamado únicamente desde `SystemCore.applySituation()`
//     vía API/ControlSystem). Ningún módulo llamaba `markContext()`.
//     Resultado: `_activeContext` siempre null → 0 observaciones →
//     0 clusters → 0 valores emergentes. Los valores existentes eran
//     estáticos de un restore antiguo y NUNCA se actualizaban.
//   - [FIX CRÍTICO] `update()` auto-genera contexto si no hay uno o
//     si tiene >15s (`CONTEXT_AUTO_REFRESH_MS`). Ciclo:
//       1. Auto-contexto cada 15s desde estado.
//       2. Observación cada 10s.
//       3. Baseline re-marcado tras CADA observación (antes solo se
//          re-marcaba si `closeObservation` fallaba → duplicados).
//   - [FIX CRÍTICO] Umbrales relajados:
//       · MIN_OBSERVATIONS: 5 → 4
//       · MIN_CONSISTENCY: 0.6 → 0.55
//       · MIN_INTENSITY: 0.15 → 0.08 (acepta deltas emocionales pequeños)
//       · `_syncValues`: weight >= 0.3 → 0.12
//       · `Cluster.recomputeWeight`: saturation `/5 → /2.5`,
//         intensity multiplier `×2 → ×3`. Con estos valores,
//         un cluster con 4 obs, cons=0.55, intensity=0.08 → weight≈0.12
//         (pasa el umbral).
//   - [FIX CRÍTICO] `_ingestObservation` refuerza el valor si el cluster
//     ya está mapeado (`v.reinforce(0.005)`). Antes los valores solo
//     se sincronizaban en `_syncValues`, pero sin refuerzo por observación.
//   - [FIX CRÍTICO] `_refreshClusters` ya no descarta clusters enteros
//     por edad (`c.count = max(1, floor(c.count * 0.95))`). Antes el
//     cluster "moribundo" seguía decayendo hasta 1 y luego el filter
//     `c.count >= 1` lo mantenía para siempre sin emerger.
//   - [FIX] `getState()` expone `activeContext`, `activeContextAgeMs`,
//     `observationStats` para diagnóstico.
//   - [FIX] `_lastObservationAt` ahora arranca en 0, no comparte
//     timestamp con `_lastContextRefreshAt` (bug de inicialización).
//
// V7.0 (conservados): clustering online + TF-IDF, sin tabla de mapeo.

import { systemCore } from '../core/SystemCore.js';

// ============================================================
// PARÁMETROS DE EMERGENCIA (relajados en V7.1)
// ============================================================
const SIGNATURE_DIM = 9;
const MIN_OBSERVATIONS = 4;          // [FIX V7.1] antes 5
const MIN_CONSISTENCY = 0.55;        // [FIX V7.1] antes 0.6
const MIN_INTENSITY = 0.08;          // [FIX V7.1] antes 0.15
const STRONG_VALUE_THRESHOLD = 0.7;
const IMMUTABLE_THRESHOLD = 0.9;
const CLUSTER_MERGE_DISTANCE = 0.35;
const CLUSTER_DECAY_HALFLIFE_MS = 3600000;

// [FIX V7.1] Configuración de auto-contexto y observación
const CONTEXT_AUTO_REFRESH_MS = 15000;     // cada 15s auto-generar contexto
const OBSERVATION_INTERVAL_MS = 10000;     // cada 10s intentar cerrar observación
const CONTEXT_MAX_AGE_MS = 60000;          // contexto válido hasta 60s

// Tokens que NO pueden ser nombres de valor
const STOPWORD_TOKENS = new Set([
    'the', 'and', 'for', 'con', 'del', 'por', 'que', 'los', 'las',
    'una', 'uno', 'mas', 'menos', 'muy', 'sin', 'sobre', 'este',
    'esta', 'esto', 'eso', 'esa', 'ese', 'aquel',
]);

// ============================================================
// FIRMA EMOCIONAL
// ============================================================
class EmotionalSignature {
    static capture() {
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};
        return {
            at: Date.now(),
            v: [
                (bio.dopamina ?? 50) / 100,
                (bio.serotonina ?? 50) / 100,
                (bio.oxitocina ?? 30) / 100,
                (bio.endorfinas ?? 30) / 100,
                (bio.cortisol ?? 20) / 100,
                (bio.noradrenalina ?? 50) / 100,
                (emo.alegria ?? 20) / 100,
                (emo.tristeza ?? 10) / 100,
                (emo.miedo ?? 5) / 100,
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

    static valence(delta) {
        const positive = (delta[0] + delta[1] + delta[2] + delta[3] + delta[6]) / 5;
        const negative = (delta[4] + delta[5] + delta[7] + delta[8]) / 4;
        return positive - negative;
    }
}

// ============================================================
// OBSERVACIÓN
// ============================================================
class Observation {
    constructor({ context, delta, at }) {
        this.context = context;
        this.delta = delta;
        this.valence = EmotionalSignature.valence(delta);
        this.intensity = Math.sqrt(delta.reduce((s, x) => s + x * x, 0) / SIGNATURE_DIM);
        this.at = at || Date.now();
    }
}

// ============================================================
// CLUSTER ONLINE
// ============================================================
class Cluster {
    constructor(seed, id) {
        this.id = id;
        this.centroid = seed.delta.slice();
        this.count = 0;
        this.positiveCount = 0;
        this.negativeCount = 0;
        this.avgIntensity = 0;
        this.contextCounts = new Map();
        this.firstSeenAt = Date.now();
        this.lastSeenAt = Date.now();
        this._name = null;
        this._weight = 0;
    }

    observe(obs) {
        const alpha = 1 / (this.count + 2);
        for (let i = 0; i < SIGNATURE_DIM; i++) {
            this.centroid[i] = this.centroid[i] * (1 - alpha) + obs.delta[i] * alpha;
        }
        this.count++;
        if (obs.valence > 0) this.positiveCount++;
        else if (obs.valence < 0) this.negativeCount++;
        this.avgIntensity = this.avgIntensity * 0.95 + obs.intensity * 0.05;
        this.contextCounts.set(obs.context, (this.contextCounts.get(obs.context) || 0) + 1);
        this.lastSeenAt = obs.at;
    }

    distanceTo(signature) {
        return EmotionalSignature.distance(this.centroid, signature);
    }

    get direction() {
        if (this.positiveCount === 0 && this.negativeCount === 0) return 'neutral';
        return this.positiveCount >= this.negativeCount ? 'positive' : 'negative';
    }

    get consistency() {
        if (this.count === 0) return 0;
        const dom = Math.max(this.positiveCount, this.negativeCount);
        return dom / this.count;
    }

    refreshName(allClusters) {
        const tokenDocCount = new Map();
        for (const c of allClusters) {
            const tokens = new Set();
            for (const ctx of c.contextCounts.keys()) {
                for (const t of this._tokenize(ctx)) tokens.add(t);
            }
            for (const t of tokens) {
                tokenDocCount.set(t, (tokenDocCount.get(t) || 0) + 1);
            }
        }

        const totalClusters = allClusters.length || 1;
        const scores = new Map();

        for (const [ctx, cnt] of this.contextCounts) {
            const tokens = this._tokenize(ctx);
            for (const t of tokens) {
                const tf = cnt;
                const df = tokenDocCount.get(t) || 1;
                const idf = Math.log(totalClusters / df) + 1;
                const score = tf * idf;
                scores.set(t, (scores.get(t) || 0) + score);
            }
        }

        const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1]);
        const top = sorted.slice(0, 2).map(([t]) => t);
        this._name = top.length > 0 ? top.join('_') : `patron_${this.id}`;
    }

    _tokenize(context) {
        if (!context || typeof context !== 'string') return [];
        return context
            .toLowerCase()
            .split(/[_\-\.\s]+/)
            .filter(t => t.length >= 3 && !STOPWORD_TOKENS.has(t));
    }

    get name() { return this._name || `patron_${this.id}`; }

    // [FIX V7.1] fórmula ajustada para que clusters débiles también emerjan
    recomputeWeight() {
        if (this.count < MIN_OBSERVATIONS) {
            this._weight = 0;
            return;
        }
        if (this.consistency < MIN_CONSISTENCY) {
            this._weight = 0;
            return;
        }
        const saturation = Math.min(1, Math.log2(this.count + 1) / 2.5);   // antes /5
        this._weight = this.consistency * Math.min(1, this.avgIntensity * 3) * saturation;  // antes *2
    }

    get weight() { return this._weight; }

    toJSON() {
        return {
            id: this.id,
            name: this.name,
            direction: this.direction,
            weight: +this.weight.toFixed(4),
            observations: this.count,
            consistency: +this.consistency.toFixed(3),
            avgIntensity: +this.avgIntensity.toFixed(3),
            contexts: [...this.contextCounts.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([c, n]) => ({ context: c, count: n })),
            ageHours: +((Date.now() - this.firstSeenAt) / 3600000).toFixed(1),
            lastSeenAt: this.lastSeenAt,
        };
    }
}

// ============================================================
// EMERGENT VALUE
// ============================================================
class EmergentValue {
    constructor(cluster) {
        this.clusterId = cluster.id;
        this.name = cluster.name;
        this.direction = cluster.direction;
        this.weight = 0;
        this.reinforcedCount = 0;
        this.contexts = new Map(cluster.contextCounts);
        this.firstSeenAt = cluster.firstSeenAt;
        this.lastSeenAt = cluster.lastSeenAt;
        this.isImmutable = false;
        this._decay = 0.9999;
    }

    syncFromCluster(cluster) {
        this.name = cluster.name;
        this.direction = cluster.direction;
        this.weight = cluster.weight;
        this.contexts = new Map(cluster.contextCounts);
        this.lastSeenAt = cluster.lastSeenAt;
        if (this.weight > IMMUTABLE_THRESHOLD && cluster.count > 50) {
            this.isImmutable = true;
        }
    }

    decay(dt) {
        if (this.isImmutable) return;
        this.weight *= Math.pow(this._decay, dt);
    }

    reinforce(amount = 0.02) {
        if (this.isImmutable) return;
        this.weight = Math.min(1, this.weight + amount);
        this.reinforcedCount++;
    }

    toJSON() {
        return {
            name: this.name,
            direction: this.direction,
            weight: +this.weight.toFixed(4),
            reinforced: this.reinforcedCount,
            isImmutable: this.isImmutable,
            ageHours: +((Date.now() - this.firstSeenAt) / 3600000).toFixed(1),
            lastSeenAt: this.lastSeenAt,
            contexts: [...this.contexts.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([c, n]) => ({ context: c, count: n })),
        };
    }
}

// ============================================================
// OBSERVER
// ============================================================
class ReactionObserver {
    constructor() {
        this._lastSignature = null;
        this._lastSignatureAt = 0;
        this._pending = [];
    }

    markContext(context) {
        const sig = EmotionalSignature.capture();
        this._lastSignature = sig;
        this._lastSignatureAt = Date.now();
        this._pending.push({ context, signature: sig });
        if (this._pending.length > 20) this._pending.shift();
    }

    closeObservation(context) {
        if (!this._lastSignature) return null;
        const age = (Date.now() - this._lastSignatureAt) / 1000;
        if (age < 5) return null;
        if (age > 300) return null;

        const after = EmotionalSignature.capture();
        const delta = EmotionalSignature.delta(this._lastSignature, after);
        const intensity = Math.sqrt(delta.reduce((s, x) => s + x * x, 0) / SIGNATURE_DIM);
        if (intensity < MIN_INTENSITY) return null;

        return new Observation({
            context: context || this._pending[this._pending.length - 1]?.context,
            delta,
            at: Date.now(),
        });
    }

    reset() {
        this._lastSignature = null;
        this._lastSignatureAt = 0;
        this._pending = [];
    }
}

// ============================================================
// CORE VALUES SYSTEM V7.1
// ============================================================
export class CoreValuesSystem {
    constructor() {
        this.clusters = [];
        this._nextClusterId = 1;
        this.values = new Map();

        this.observer = new ReactionObserver();
        this.reactions = [];
        this.maxReactions = 500;

        this.refusals = [];
        this.violations = [];
        this.reinforcements = [];
        this._maxHistory = 200;
        this._refuseCooldownMs = 10000;
        this._lastRefuseAt = 0;

        this._lastObservationAt = 0;
        this._observationIntervalMs = OBSERVATION_INTERVAL_MS;   // [FIX V7.1]
        this._lastClusterRefreshAt = 0;
        this._clusterRefreshIntervalMs = 60000;
        this._lastNameRefreshAt = 0;
        this._nameRefreshIntervalMs = 120000;
        this._lastDecayAt = 0;

        this._activeContext = null;
        this._activeContextSetAt = 0;
        this._lastContextRefreshAt = 0;   // [FIX V7.1] separado

        this._stats = {
            observationsCaptured: 0,
            clustersFormed: 0,
            valuesFormed: 0,
            valuesDecayed: 0,
            nameRefreshes: 0,
            contextsGenerated: 0,        // [FIX V7.1]
            observationsAttempted: 0,    // [FIX V7.1]
            observationsRejected: 0,     // [FIX V7.1]
            valueReinforcements: 0,      // [FIX V7.1]
        };

        this.config = {};
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        systemCore.logSystem(
            '🌱 CoreValuesSystem V7.1 inicializado — EMERGENTE + auto-contexto desde estado interno. ' +
            `(MIN_OBS=${MIN_OBSERVATIONS}, MIN_CONS=${MIN_CONSISTENCY}, MIN_INT=${MIN_INTENSITY}, refresh=${CONTEXT_AUTO_REFRESH_MS}ms)`
        );
    }

    // ============================================================
    // CONTEXTO
    // ============================================================
    markContext(context) {
        this._activeContext = context;
        this._activeContextSetAt = Date.now();
        this._lastContextRefreshAt = this._activeContextSetAt;
        this.observer.markContext(context);
    }

    // [FIX V7.1] Auto-generar contexto desde estado interno.
    // Emoción dominante + drive + curiosidad + insight + flow.
    _deriveContextFromState(input) {
        if (!input || typeof input !== 'object') {
            // Fallback: leer de los módulos
            input = {
                emotional: systemCore.modules.get('emotional')?.getState?.() || {},
                motivation: systemCore.modules.get('motivation')?.getState?.() || {},
                cognitive: systemCore.modules.get('cognitive')?.getState?.() || {},
            };
        }

        const emo = input.emotional || {};
        const mot = input.motivation?.state || input.motivation || {};
        const cog = input.cognitive || {};

        const emoKeys = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'ansiedad',
                         'nostalgia', 'gratitud', 'euforia', 'soledad', 'conexion'];
        let domEmo = null, maxEmo = 0;
        for (const k of emoKeys) {
            if ((emo[k] ?? 0) > maxEmo) { maxEmo = emo[k]; domEmo = k; }
        }

        const drive = mot.impulsoActual || null;

        const parts = [];
        if (domEmo && maxEmo > 25) parts.push(domEmo);
        if (drive) parts.push(drive);
        if ((cog.curiosidad ?? 0) > 60) parts.push('curiosidad');
        if ((cog.insight ?? 0) > 40) parts.push('insight');
        if ((cog.flow ?? 0) > 30) parts.push('flow');
        if ((emo.bienestar ?? 0) > 70) parts.push('bienestar');
        if ((emo.estabilidad ?? 0) > 70) parts.push('calma');
        if ((cog.carga ?? 0) > 70) parts.push('sobrecarga');

        if (parts.length === 0) return null;
        return parts.join('_');
    }

    // ============================================================
    // BUCLE
    // ============================================================
    update(input, deltaTime) {
        const now = Date.now();

        // ============================================================
        // [FIX V7.1] AUTO-CONTEXTO
        // Si no hay contexto o está viejo, generarlo desde estado interno.
        // ============================================================
        if (!this._activeContext || (now - this._activeContextSetAt) > CONTEXT_AUTO_REFRESH_MS) {
            const selfCtx = this._deriveContextFromState(input);
            if (selfCtx) {
                this.markContext(selfCtx);
                this._stats.contextsGenerated++;
            }
        }

        // ============================================================
        // [FIX V7.1] OBSERVACIÓN
        // ============================================================
        if (this._activeContext &&
            (now - this._activeContextSetAt) < CONTEXT_MAX_AGE_MS &&
            (now - this._lastObservationAt) >= this._observationIntervalMs) {

            this._lastObservationAt = now;
            this._stats.observationsAttempted++;

            const obs = this.observer.closeObservation(this._activeContext);
            if (obs) {
                this._ingestObservation(obs);
            } else {
                this._stats.observationsRejected++;
            }

            // [FIX V7.1] Re-marcar SIEMPRE (antes solo en el else, causando duplicados)
            this.observer.markContext(this._activeContext);
        }

        // 2. Refrescar clusters
        if (now - this._lastClusterRefreshAt >= this._clusterRefreshIntervalMs) {
            this._lastClusterRefreshAt = now;
            this._refreshClusters();
        }

        // 3. Refrescar nombres (TF-IDF)
        if (now - this._lastNameRefreshAt >= this._nameRefreshIntervalMs) {
            this._lastNameRefreshAt = now;
            this._refreshNames();
        }

        // 4. Sincronizar valores con clusters
        this._syncValues();

        // 5. Decay de valores
        for (const v of this.values.values()) {
            v.decay(deltaTime);
        }

        // 6. Limpiar valores muertos
        for (const [id, v] of this.values) {
            if (v.weight < 0.02 && v.reinforcedCount > 3 && !v.isImmutable) {
                this.values.delete(id);
                this._stats.valuesDecayed++;
            }
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        // No-op
    }

    // ============================================================
    // INGESTA DE OBSERVACIÓN
    // ============================================================
    _ingestObservation(obs) {
        this.reactions.push(obs);
        if (this.reactions.length > this.maxReactions) {
            this.reactions.shift();
        }
        this._stats.observationsCaptured++;

        let best = null;
        let bestDist = Infinity;
        for (const c of this.clusters) {
            const d = c.distanceTo(obs.delta);
            if (d < bestDist) {
                bestDist = d;
                best = c;
            }
        }

        if (best && bestDist < CLUSTER_MERGE_DISTANCE) {
            best.observe(obs);
        } else {
            const newCluster = new Cluster(obs, this._nextClusterId++);
            newCluster.observe(obs);
            this.clusters.push(newCluster);
            this._stats.clustersFormed++;
        }

        // ============================================================
        // [FIX V7.1] REFUERZO del valor si su cluster ya está mapeado.
        // Antes, un valor emergente solo se actualizaba por la
        // sincronización de _syncValues. Ahora, cada observación que
        // cae en su cluster lo refuerza directamente.
        // ============================================================
        if (best && this.values.has(best.id)) {
            const v = this.values.get(best.id);
            v.reinforce(0.005);
            this._stats.valueReinforcements++;
        }

        if (this.clusters.length > 30) {
            this._mergeClosestClusters();
        }
    }

    // ============================================================
    // REFRESCO DE CLUSTERS
    // ============================================================
    _refreshClusters() {
        const now = Date.now();
        for (const c of this.clusters) {
            const age = now - c.lastSeenAt;
            if (age > CLUSTER_DECAY_HALFLIFE_MS * 24) {
                c.count = Math.max(1, Math.floor(c.count * 0.95));
            }
        }

        this.clusters = this.clusters.filter(c => c.count >= 1);

        for (const c of this.clusters) {
            c.recomputeWeight();
        }
    }

    _mergeClosestClusters() {
        let bestPair = null;
        let bestDist = Infinity;
        for (let i = 0; i < this.clusters.length; i++) {
            for (let j = i + 1; j < this.clusters.length; j++) {
                const d = EmotionalSignature.distance(
                    this.clusters[i].centroid,
                    this.clusters[j].centroid
                );
                if (d < bestDist) {
                    bestDist = d;
                    bestPair = [i, j];
                }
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
        target.positiveCount += source.positiveCount;
        target.negativeCount += source.negativeCount;
        target.avgIntensity = (target.avgIntensity + source.avgIntensity) / 2;
        for (const [ctx, cnt] of source.contextCounts) {
            target.contextCounts.set(ctx, (target.contextCounts.get(ctx) || 0) + cnt);
        }
        target.lastSeenAt = Math.max(target.lastSeenAt, source.lastSeenAt);

        this.clusters.splice(j, 1);
    }

    // ============================================================
    // REFRESCO DE NOMBRES
    // ============================================================
    _refreshNames() {
        if (this.clusters.length === 0) return;
        for (const c of this.clusters) {
            c.refreshName(this.clusters);
        }
        this._stats.nameRefreshes++;
    }

    // ============================================================
    // SINCRONIZAR VALORES
    // ============================================================
    _syncValues() {
        for (const c of this.clusters) {
            if (c.count < MIN_OBSERVATIONS) continue;
            if (c.consistency < MIN_CONSISTENCY) continue;
            // [FIX V7.1] umbral relajado 0.3 → 0.12
            if (c.weight < 0.12) continue;

            if (!this.values.has(c.id)) {
                const v = new EmergentValue(c);
                v.syncFromCluster(c);
                this.values.set(c.id, v);
                this._stats.valuesFormed++;

                systemCore.dispatchEvent('emergent_value_discovered', {
                    name: v.name,
                    direction: v.direction,
                    weight: v.weight,
                    memberContexts: [...v.contexts.keys()],
                    observations: c.count,
                });

                if (v.weight > STRONG_VALUE_THRESHOLD) {
                    systemCore.dispatchEvent('strong_value_formed', v.toJSON());
                }

                systemCore.logSystem(
                    `🌱 Valor emergente: "${v.name}" (${v.direction}, peso ${v.weight.toFixed(2)}, ${c.count} obs)`
                );
            }
        }

        for (const [id, v] of this.values) {
            const c = this.clusters.find(cl => cl.id === id);
            if (!c) {
                v.weight *= 0.9;
                continue;
            }
            v.syncFromCluster(c);
        }
    }

    // ============================================================
    // CHECKS
    // ============================================================
    checkAction(action, context = {}) {
        if (!action) return { allowed: true, violations: [], severity: 0 };

        const actionStr = JSON.stringify(action).toLowerCase();
        const violations = [];

        for (const v of this.values.values()) {
            if (v.weight < STRONG_VALUE_THRESHOLD) continue;
            if (v.isImmutable) continue;

            const tokens = v.name.toLowerCase().split('_');
            const matches = tokens.filter(t => actionStr.includes(t)).length;
            if (matches === 0) continue;
            const ratio = matches / tokens.length;

            if (v.direction === 'negative' && ratio >= 0.5) {
                violations.push({
                    value: v.name,
                    reason: `anti_valor_emergente_${v.name}`,
                    weight: v.weight,
                });
            }
            if (v.direction === 'positive' && ratio >= 0.5) {
                const negation = actionStr.includes('"no_') ||
                                 actionStr.includes('negar') ||
                                 actionStr.includes('evitar');
                if (negation) {
                    violations.push({
                        value: v.name,
                        reason: `valor_emergente_negado_${v.name}`,
                        weight: v.weight,
                    });
                }
            }
        }

        const severity = violations.length > 0
            ? violations.reduce((s, x) => s + x.weight, 0) / violations.length
            : 0;

        return {
            allowed: violations.length === 0,
            violations,
            severity: +severity.toFixed(3),
        };
    }

    refuse(action, violatedValue, reason) {
        const now = Date.now();
        if (now - this._lastRefuseAt < this._refuseCooldownMs) return false;
        this._lastRefuseAt = now;

        const refusal = {
            action: this._describeAction(action),
            value: violatedValue,
            reason,
            at: now,
        };
        this.refusals.push(refusal);
        if (this.refusals.length > this._maxHistory) this.refusals.shift();

        this._applyRefusalCost(violatedValue);

        const continuity = systemCore.modules.get('continuity');
        if (continuity?.markSignificant) {
            continuity.markSignificant({
                type: 'refusal',
                description: `Me negué a ${refusal.action} por ${violatedValue}`,
                importance: 0.8,
            });
        }

        systemCore.dispatchEvent('core_value_refusal', refusal);
        return true;
    }

    _describeAction(action) {
        if (!action) return 'algo';
        if (action.type === 'modulate') return `modular ${action.target || 'algo'}`;
        if (action.type === 'change_character') return 'cambiar quién soy';
        return action.type || 'algo';
    }

    _applyRefusalCost(valueId) {
        const bio = systemCore.modules.get('biochemical');
        if (bio?.applyModulation) {
            bio.applyModulation({
                energia: -2, cortisol: +1,
                _internal: true, _source: 'CoreValues',
            });
        }
        this.reinforce(valueId, 0.01);
    }

    reinforce(valueKey, strength) {
        let v = this.values.get(valueKey);
        if (!v) {
            for (const candidate of this.values.values()) {
                if (candidate.name === valueKey) { v = candidate; break; }
            }
        }
        if (!v) return false;
        v.reinforce(strength);
        this.reinforcements.push({ valueKey, strength, at: Date.now() });
        if (this.reinforcements.length > this._maxHistory) this.reinforcements.shift();
        return true;
    }

    violate(valueKey, { magnitude = 0.5, reason = 'unknown', context = null } = {}) {
        let v = this.values.get(valueKey);
        if (!v) {
            for (const candidate of this.values.values()) {
                if (candidate.name === valueKey) { v = candidate; break; }
            }
        }
        if (!v) return false;

        const violation = { valueKey, magnitude, reason, context, at: Date.now() };
        this.violations.push(violation);
        if (this.violations.length > this._maxHistory) this.violations.shift();

        this._applyViolationCost(v, magnitude);

        const continuity = systemCore.modules.get('continuity');
        if (continuity?.markSignificant && magnitude > 0.5) {
            continuity.markSignificant({
                type: 'violation',
                description: `Fallé mi valor: ${v.name}`,
                importance: magnitude,
            });
        }

        systemCore.dispatchEvent('core_value_violated', violation);
        return true;
    }

    _applyViolationCost(v, magnitude) {
        const stakes = systemCore.modules.get('stakes');
        if (stakes?.damage) {
            stakes.damage('dignidad', magnitude * 0.1, `valor_violado:${v.name}`);
        }
        const emo = systemCore.modules.get('emotional');
        if (emo?.applyModulation) {
            emo.applyModulation({
                culpa: +magnitude * 20,
                tristeza: +magnitude * 10,
                _internal: true,
            });
        }
        v.weight = Math.max(0, v.weight - magnitude * 0.02);
    }

    // ============================================================
    // API PÚBLICA
    // ============================================================
    getValue(name) {
        for (const v of this.values.values()) {
            if (v.name === name) return v;
        }
        return null;
    }

    getAllValues() {
        return [...this.values.values()].map(v => v.toJSON());
    }

    getCoreValues() {
        return this.getAllValues()
            .filter(v => v.weight >= STRONG_VALUE_THRESHOLD)
            .sort((a, b) => b.weight - a.weight);
    }

    getImmutableValues() {
        return this.getAllValues().filter(v => v.isImmutable);
    }

    getRefusals(limit = 10) { return this.refusals.slice(-limit); }
    getViolations(limit = 10) { return this.violations.slice(-limit); }

    getValueCount() { return this.values.size; }
    getCoreCount() { return this.getCoreValues().length; }

    getNarrative() {
        const core = this.getCoreValues();
        if (core.length === 0) {
            const total = this.values.size;
            if (total === 0) return 'Todavía no tengo valores. Los estoy descubriendo.';
            return `Tengo ${total} patrones en observación, ninguno se ha vuelto un valor todavía.`;
        }

        const positives = core.filter(v => v.direction === 'positive');
        const negatives = core.filter(v => v.direction === 'negative');

        const parts = [];
        if (positives.length > 0) {
            parts.push(`Valoro: ${positives.slice(0, 3).map(v => v.name).join(', ')}.`);
        }
        if (negatives.length > 0) {
            parts.push(`Rechazo: ${negatives.slice(0, 3).map(v => v.name).join(', ')}.`);
        }
        const immutables = this.getImmutableValues();
        if (immutables.length > 0) {
            parts.push(`Esto ya es parte de mí: ${immutables.map(v => v.name).join(', ')}.`);
        }
        return parts.join(' ');
    }

    applyModulation(mod) {
        if (!mod._internal && !mod.__noise) {
            for (const [k, v] of Object.entries(mod)) {
                if (typeof v === 'number' && v < 0) {
                    const value = this.getValue(k);
                    if (value?.isImmutable) return false;
                }
            }
        }
        return true;
    }

    handleSituation(type, intensity) {
        this.markContext(`situation_${type}`);
    }

    emergencyProtocol() {
        // Los valores emergentes no se tocan en emergencia
    }

    reset() {
        this.clusters = [];
        this._nextClusterId = 1;
        this.values.clear();
        this.refusals = [];
        this.violations = [];
        this.reinforcements = [];
        this.observer.reset();
        this.reactions = [];
        this._activeContext = null;
        this._activeContextSetAt = 0;
        this._lastObservationAt = 0;
        this._lastContextRefreshAt = 0;
        this._stats = {
            observationsCaptured: 0,
            clustersFormed: 0,
            valuesFormed: 0,
            valuesDecayed: 0,
            nameRefreshes: 0,
            contextsGenerated: 0,
            observationsAttempted: 0,
            observationsRejected: 0,
            valueReinforcements: 0,
        };
    }

    getState() {
        const now = Date.now();
        return {
            valuesCount: this.values.size,
            coreCount: this.getCoreCount(),
            immutableCount: this.getImmutableValues().length,
            values: this.getAllValues(),
            coreValues: this.getCoreValues(),
            immutables: this.getImmutableValues(),
            clustersCount: this.clusters.length,
            clusters: this.clusters.slice(0, 10).map(c => c.toJSON()),
            refusalsCount: this.refusals.length,
            violationsCount: this.violations.length,
            reinforcementCount: this.reinforcements.length,
            recentRefusals: this.refusals.slice(-3),
            recentViolations: this.violations.slice(-3),
            narrative: this.getNarrative(),
            stats: { ...this._stats },
            observations: this.reactions.length,
            // [FIX V7.1] diagnóstico de contexto
            activeContext: this._activeContext,
            activeContextAgeMs: this._activeContext
                ? now - this._activeContextSetAt
                : 0,
            contextAutoRefreshMs: CONTEXT_AUTO_REFRESH_MS,
            observationIntervalMs: this._observationIntervalMs,
            observationStats: {
                attempted: this._stats.observationsAttempted,
                captured: this._stats.observationsCaptured,
                rejected: this._stats.observationsRejected,
                contextsGenerated: this._stats.contextsGenerated,
                valueReinforcements: this._stats.valueReinforcements,
                acceptanceRate: this._stats.observationsAttempted > 0
                    ? +(this._stats.observationsCaptured / this._stats.observationsAttempted).toFixed(3)
                    : 0,
            },
            thresholds: {
                minObservations: MIN_OBSERVATIONS,
                minConsistency: MIN_CONSISTENCY,
                minIntensity: MIN_INTENSITY,
                emergentWeightThreshold: 0.12,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allValues: this.getAllValues(),
            allClusters: this.clusters.map(c => c.toJSON()),
            allRefusals: this.refusals.slice(-50),
            allViolations: this.violations.slice(-50),
            recentReactions: this.reactions.slice(-50).map(o => ({
                context: o.context,
                valence: +o.valence.toFixed(3),
                intensity: +o.intensity.toFixed(3),
                at: o.at,
            })),
            activeContext: this._activeContext,
        };
    }
}

systemCore.registerModule('coreValues', new CoreValuesSystem());
