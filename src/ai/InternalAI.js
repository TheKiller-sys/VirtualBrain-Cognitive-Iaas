// src/ai/InternalAI.js
// ============================================================
// CEREBRO DIGITAL — IA INTERNA V4.1
// ============================================================
//
// CAMBIOS V4.1 (INTEGRACIÓN CON HomeostaticController V1.0):
//   - [NUEVO] `_readHomeostaticSensation()`: lee la sensación del
//     controlador homeostático al inicio de cada ciclo. Solo la
//     retiene si su urgencia es 'media' o 'alta'. La sensación
//     contiene quality, label, intensity, urgency, action_hint.
//   - [NUEVO] `_sanitizeSensationLabel()` (module-level): limpia
//     el label de la sensación de jerga neural. "mi red" →
//     "mi interior", "red neuronal" → "mi interior", etc. Si
//     queda jerga residual, devuelve null.
//   - [NUEVO] `Monologue.generate()` acepta `sensationSeed` y, si
//     presente, prioriza la generación de un pensamiento desde la
//     sensación (`_generateSensationThought`) por encima del flujo
//     normal KG-driven. Esto produce monólogos como "Siento una
//     tensión sostenida. Lo noto." — el sistema percibe su propia
//     deriva antes de que el watchdog intervenga.
//   - [NUEVO] `_generateMonologue()` pasa `sensationSeed` al
//     monólogo. Incrementa `_homeostaticSensationSeeds` cuando se
//     usa, y `_homeostaticSensationSkips` cuando la sensación
//     existe pero no se usa.
//   - [NUEVO] `_buildState()` expone `homeostatic: {...}` con el
//     estado completo del controlador (stress, recovery, target
//     dinámico, sensación, métricas).
//   - [NUEVO] `exportData()` y `getMemoryFootprint()` exponen los
//     nuevos contadores.
//   - [NUEVO] `reset()` resetea los nuevos contadores.
//
// V4.0 (conservada): delegación a UserReasoner, contadores de
//   diagnóstico, `onBrainResponse(text, emotion, sessionId)`.
// V3.9 (conservados): UserReasoner base.
// V3.8 (conservados): FIX OOM (hard limits, prune agresivo).
// V3.7 (conservados): KG sin filtro de jerga.
// V3.6 (conservados): integración con ThoughtPipeline.

import { TUNING } from '../config/tuning.js';
import { NeuralArchitect } from './NeuralArchitect.js';
import { systemCore } from '../core/SystemCore.js';
import { thoughtPipeline } from '../reasoning/ThoughtPipeline.js';

// ============================================================
// [FIX OOM] LÍMITES DUROS
// ============================================================
const HARD_LIMITS = {
    pendingThoughts: parseInt(process.env.INTERNAL_AI_PENDING_THOUGHTS || '50', 10),
    kgMaxNodes: parseInt(process.env.INTERNAL_AI_KG_MAX_NODES || '2000', 10),
    monologueRecentMax: 40,
    monologueMotifsMax: 100,
    valueFunctionBucketsMax: 2000,
    valueFunctionAttractionsMax: 500,
    valueFunctionAversionsMax: 500,
    valueFunctionRecentMax: 100,
    metaInsightsMax: 30,
    narrativeMax: 30,
    selfModelBeliefsMax: 100,
    selfModelQuestionsMax: 25,
    kgPruneIntervalMs: 120000, // 2 min
};

// ============================================================
// JERGA NEURAL — solo para verbalización
// ============================================================
const NEURAL_JARGON_PATTERNS = [
    /\bthalamus[_\s]?(tc|re|relay|inhibition)?\b/i,
    /\bcortex[_\s]?(l23|l5|l6|motor|sensory)?\b/i,
    /\bamygdala[_\s]?(la|ba|ce|lateral|basal|central)?\b/i,
    /\bhippocampus[_\s]?(ca1|ca3|dg)?\b/i,
    /\bvta\b/i,
    /\bstriatum\b/i,
    /\binterneurons[_\s]?(fs|lts)?\b/i,
    /\bbrainstem[_\s]?(na|5ht)?\b/i,
    /\bcerebellum[_\s]?(inh)?\b/i,
    /\binput[_\s]?(sensory|thalamic)\b/i,
    /\bneuronas?\b/i,
    /\bsinapsis\b/i,
    /\bmi\s+red\b/i,
    /\bsustrato\s+neural\b/i,
    /\bred\s+neuronal\b/i,
];

function _containsNeuralJargon(text) {
    if (!text || typeof text !== 'string') return false;
    for (const p of NEURAL_JARGON_PATTERNS) {
        if (p.test(text)) return true;
    }
    return false;
}

// ============================================================
// [V4.1] SANITIZER DE SENSACIÓN HOMEOSTÁTICA
// ============================================================
// El HomeostaticController emite labels como:
//   "siento una tensión sostenida en mi red"
//   "siento mi red demasiado activa"
//   "mi red respira tranquila"
//
// Estos contienen "mi red" que dispara el filtro de jerga. Los
// sustituimos por metáforas humanas (mi interior, mi cuerpo) que
// preservan el sentido sin anatomía técnica.
//
// Si tras la sustitución queda jerga residual, devolvemos null y
// el monólogo cae al flujo normal.
// ============================================================
function _sanitizeSensationLabel(label) {
    if (!label || typeof label !== 'string') return null;

    let s = label;

    // Sustituciones semánticas
    s = s.replace(/\bmi\s+red\s+neuronal\b/gi, 'mi interior');
    s = s.replace(/\bmi\s+red\b/gi, 'mi interior');
    s = s.replace(/\bred\s+neuronal\b/gi, 'mi interior');
    s = s.replace(/\bmi\s+sustrato\s+neural\b/gi, 'mi interior');
    s = s.replace(/\bmi\s+sustrato\b/gi, 'mi interior');

    // Después de las sustituciones, verificar que no queda jerga
    if (_containsNeuralJargon(s)) {
        return null;
    }

    // Sanity check final
    s = s.trim();
    if (s.length < 5) return null;
    if (s.length > 250) s = s.substring(0, 247) + '...';

    return s;
}

// ============================================================
// 1. KNOWLEDGE GRAPH
// ============================================================

export class KnowledgeGraph {
    constructor() {
        this.nodes = new Map();
        this.edges = new Map();
        this.bySource = new Map();
        this.byTarget = new Map();
    }

    _norm(s) {
        if (s === null || s === undefined) return null;
        const c = String(s).toLowerCase().trim().replace(/\s+/g, ' ').slice(0, 60);
        return c.length >= 2 ? c : null;
    }

    addNode(concept, kind = 'generic', weight = 0.4) {
        const c = this._norm(concept);
        if (!c) return null;

        if (kind === 'neural_population') return null;

        const now = Date.now();
        const existing = this.nodes.get(c);
        if (existing) {
            existing.weight = Math.min(1, existing.weight + 0.05);
            existing.hits++;
            existing.updated = now;
            return existing;
        }

        // [FIX OOM] Enforce límite ANTES de crear.
        if (this.nodes.size >= HARD_LIMITS.kgMaxNodes) {
            this._evictOldestNodes(50);
        }

        const node = {
            concept: c,
            kind,
            weight,
            created: now,
            updated: now,
            hits: 1,
            affect: 0,
            arousal: 0,
            contexts: new Set(),
            exemplars: [],
            associations: new Map(),
        };
        this.nodes.set(c, node);

        try {
            const sal = systemCore.modules.get('SAL');
            if (sal?.onConceptObserved) {
                sal.onConceptObserved(c, kind);
            }
        } catch (_) {}

        return node;
    }

    /**
     * [FIX OOM] Evicta los N nodos con menor score (weight × log(hits+1)).
     */
    _evictOldestNodes(count) {
        const sorted = Array.from(this.nodes.entries())
            .sort((a, b) => (a[1].weight * Math.log2(a[1].hits + 1))
                          - (b[1].weight * Math.log2(b[1].hits + 1)));
        const toRemove = sorted.slice(0, count);
        for (const [c] of toRemove) {
            this.nodes.delete(c);
        }
        // Limpiar aristas huérfanas
        for (const [k, e] of this.edges) {
            if (!this.nodes.has(e.a) || !this.nodes.has(e.b)) {
                this.edges.delete(k);
                this.bySource.get(e.a)?.delete(k);
                this.byTarget.get(e.b)?.delete(k);
            }
        }
    }

    experience(concept, { affect = 0, arousal = 0, context = null, exemplar = null } = {}) {
        const node = this.nodes.get(this._norm(concept));
        if (!node) return;

        node.affect = node.affect * 0.9 + affect * 0.1;
        node.arousal = node.arousal * 0.9 + arousal * 0.1;
        if (context) {
            // [FIX OOM] Limitar contexts por nodo.
            if (node.contexts.size < 20) node.contexts.add(context);
        }
        if (exemplar) {
            node.exemplars.push(exemplar);
            if (node.exemplars.length > 10) node.exemplars.shift();
        }
        node.updated = Date.now();
    }

    addEdge(a, rel, b, weight = 0.5) {
        const A = this._norm(a);
        const B = this._norm(b);
        const R = this._norm(rel);
        if (!A || !B || !R) return;

        this.addNode(A);
        this.addNode(B);
        const key = `${A}|${R}|${B}`;
        const existing = this.edges.get(key);
        const now = Date.now();
        if (existing) {
            existing.weight = Math.min(1, existing.weight + 0.1);
            existing.count++;
            existing.last = now;
        } else {
            this.edges.set(key, { a: A, rel: R, b: B, weight, count: 1, last: now });
        }
        if (!this.bySource.has(A)) this.bySource.set(A, new Set());
        this.bySource.get(A).add(key);
        if (!this.byTarget.has(B)) this.byTarget.set(B, new Set());
        this.byTarget.get(B).add(key);
    }

    hasNode(concept) {
        const c = this._norm(concept);
        return c ? this.nodes.has(c) : false;
    }

    getNode(concept) {
        const c = this._norm(concept);
        return c ? this.nodes.get(c) : null;
    }

    neighbors(concept, limit = 5) {
        const c = this._norm(concept);
        if (!c) return [];
        const out = [];
        const outKeys = this.bySource.get(c);
        if (outKeys) {
            for (const k of outKeys) {
                const e = this.edges.get(k);
                if (e) out.push({ concept: e.b, rel: e.rel, weight: e.weight, dir: 'out' });
            }
        }
        const inKeys = this.byTarget.get(c);
        if (inKeys) {
            for (const k of inKeys) {
                const e = this.edges.get(k);
                if (e) out.push({ concept: e.a, rel: e.rel, weight: e.weight, dir: 'in' });
            }
        }
        out.sort((x, y) => y.weight - x.weight);
        return out.slice(0, limit);
    }

    walk(start, steps = 3) {
        const s = this._norm(start);
        if (!s) return [];
        const path = [s];
        let current = s;
        for (let i = 0; i < steps; i++) {
            const nb = this.neighbors(current, 8);
            if (nb.length === 0) break;
            const total = nb.reduce((sum, n) => sum + Math.pow(n.weight, 3), 0);
            if (total <= 0) break;
            let r = Math.random() * total;
            let next = nb[0];
            for (const n of nb) {
                r -= Math.pow(n.weight, 3);
                if (r <= 0) { next = n; break; }
            }
            path.push(next.concept);
            current = next.concept;
        }
        return path;
    }

    activate(seed, depth = 2, limit = 8) {
        const s = this._norm(seed);
        if (!s) return [];
        const activation = new Map();
        let frontier = [{ concept: s, strength: 1.0 }];
        const visited = new Set([s]);

        while (frontier.length > 0 && depth > 0) {
            const next = [];
            for (const { concept, strength } of frontier) {
                const node = this.nodes.get(concept);
                const cur = activation.get(concept) || { strength: 0, affect: 0, arousal: 0 };
                activation.set(concept, {
                    concept,
                    strength: Math.max(cur.strength, strength),
                    affect: cur.affect || (node?.affect ?? 0),
                    arousal: cur.arousal || (node?.arousal ?? 0),
                });

                const nb = this.neighbors(concept, 6);
                for (const n of nb) {
                    if (visited.has(n.concept)) continue;
                    visited.add(n.concept);
                    next.push({
                        concept: n.concept,
                        strength: strength * n.weight * 0.7,
                    });
                }
            }
            frontier = next;
            depth--;
        }
        return Array.from(activation.values())
            .sort((a, b) => b.strength - a.strength)
            .slice(0, limit);
    }

    prune(maxNodes = null) {
        const limit = maxNodes ?? HARD_LIMITS.kgMaxNodes;
        if (this.nodes.size <= limit) return 0;

        const sorted = Array.from(this.nodes.entries())
            .sort((a, b) => (b[1].weight * Math.log2(b[1].hits + 1))
                          - (a[1].weight * Math.log2(a[1].hits + 1)));
        const toKeep = new Set(sorted.slice(0, limit).map(([c]) => c));
        let removed = 0;
        for (const c of this.nodes.keys()) {
            if (!toKeep.has(c)) {
                this.nodes.delete(c);
                removed++;
            }
        }
        for (const [k, e] of this.edges) {
            if (!toKeep.has(e.a) || !toKeep.has(e.b)) {
                this.edges.delete(k);
                this.bySource.get(e.a)?.delete(k);
                this.byTarget.get(e.b)?.delete(k);
            }
        }
        return removed;
    }

    stats() {
        let totalAffect = 0, totalArousal = 0, withContext = 0;
        for (const node of this.nodes.values()) {
            totalAffect += Math.abs(node.affect || 0);
            totalArousal += node.arousal || 0;
            if (node.contexts && node.contexts.size > 0) withContext++;
        }
        const n = this.nodes.size || 1;
        return {
            nodes: this.nodes.size,
            edges: this.edges.size,
            avgAffect: +(totalAffect / n).toFixed(3),
            avgArousal: +(totalArousal / n).toFixed(3),
            nodesWithContext: withContext,
            maxNodes: HARD_LIMITS.kgMaxNodes,
        };
    }

    getKindDistribution() {
        const dist = {};
        for (const node of this.nodes.values()) {
            dist[node.kind] = (dist[node.kind] || 0) + 1;
        }
        return dist;
    }

    exportAsSymbols(limit = 50) {
        return [...this.nodes.values()]
            .sort((a, b) => b.weight * Math.log2(b.hits + 1)
                          - a.weight * Math.log2(a.hits + 1))
            .slice(0, limit)
            .map(n => ({
                concept: n.concept,
                kind: n.kind,
                weight: n.weight,
                hits: n.hits,
            }));
    }
}

// ============================================================
// 2. WORLD MODEL
// ============================================================

export class WorldModel {
    constructor() {
        this.models = new Map();
        this.predictionErrors = new Map();
        this.defaultAlpha = 0.15;
    }

    _ensure(modality) {
        if (!this.models.has(modality)) {
            // [FIX OOM] Limitar número de modalidades rastreadas.
            if (this.models.size >= 100) {
                // Evictar la que tenga menos samples.
                const sorted = Array.from(this.models.entries())
                    .sort((a, b) => a[1].samples - b[1].samples);
                if (sorted.length > 0) {
                    this.models.delete(sorted[0][0]);
                    this.predictionErrors.delete(sorted[0][0]);
                }
            }
            this.models.set(modality, {
                mean: 50, last: 50, trend: 0, variance: 25,
                samples: 0, alpha: this.defaultAlpha,
            });
        }
        return this.models.get(modality);
    }

    observe(modality, value, dt = 1) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
        const m = this._ensure(modality);
        const predicted = this.predict(modality);
        const err = value - predicted;

        m.mean = m.mean * (1 - m.alpha) + value * m.alpha;
        const instTrend = (value - m.last) / Math.max(0.1, dt);
        m.trend = m.trend * 0.85 + instTrend * 0.15;
        m.variance = m.variance * 0.95 + (err * err) * 0.05;
        m.last = value;
        m.samples++;

        this.predictionErrors.set(modality, err);
        return err;
    }

    predict(modality, horizon = 1) {
        const m = this.models.get(modality);
        if (!m) return 0;
        return m.mean + m.trend * horizon;
    }

    precision(modality) {
        const m = this.models.get(modality);
        if (!m || m.variance < 1e-6) return 1;
        return Math.min(5, 1 / Math.sqrt(m.variance));
    }

    surprise(modality) {
        const err = Math.abs(this.predictionErrors.get(modality) || 0);
        const p = this.precision(modality);
        return err * p;
    }

    totalSurprise() {
        let total = 0, n = 0;
        for (const k of this.predictionErrors.keys()) {
            total += this.surprise(k);
            n++;
        }
        return n > 0 ? total / n : 0;
    }

    topSurprise() {
        let top = null, max = 0;
        for (const [k, err] of this.predictionErrors) {
            const s = Math.abs(err) * this.precision(k);
            if (s > max) { max = s; top = k; }
        }
        return top ? { modality: top, surprise: +max.toFixed(4) } : null;
    }

    stats() {
        return {
            modalities: this.models.size,
            avgSurprise: +this.totalSurprise().toFixed(4),
        };
    }
}

// ============================================================
// 3. SELF MODEL
// ============================================================

export class SelfModel {
    constructor() {
        this.identity = {
            name: 'Cerebro Digital',
            version: '7.0.0',
            born: Date.now(),
        };
        this.narrative = [];
        this.currentChapter = null;
        this.beliefs = new Map();
        this.values = new Map();
        this.openQuestions = [];
        this._lastChapterCheck = 0;
        this._chapterMinDurationMs = 120000;

        this.narrator = new Narrator(this);
    }

    observe(input, dt) {
        const now = Date.now();
        if (now - this._lastChapterCheck < 60000) return;
        this._lastChapterCheck = now;
        const emo = input.emotional || {};
        const mood = this._dominantMood(emo);
        if (!this.currentChapter) {
            this._startChapter(mood, input);
            return;
        }
        const currentVal = this._moodValence(this.currentChapter.mood);
        const newVal = this._moodValence(mood);
        if (mood !== this.currentChapter.mood && Math.abs(newVal - currentVal) > 0.5) {
            this.currentChapter.ended = now;
            this.currentChapter.duration = this.currentChapter.ended - this.currentChapter.started;
            if (this.currentChapter.duration > this._chapterMinDurationMs) {
                this.narrative.push({ ...this.currentChapter });
                // [FIX OOM] Limitar narrative a HARD_LIMITS.narrativeMax.
                if (this.narrative.length > HARD_LIMITS.narrativeMax) {
                    this.narrative.shift();
                }
            }
            this._startChapter(mood, input);
        }
    }

    _startChapter(mood, input) {
        this.currentChapter = {
            started: Date.now(),
            mood,
            dominantDrive: input?.motivation?.state?.impulsoActual || 'curiosidad',
            events: [],
        };
    }

    recordEvent(text) {
        if (!text) return;
        if (!this.currentChapter) this._startChapter('neutral', {});
        this.currentChapter.events.push({
            t: Date.now(),
            text: String(text).substring(0, 200),
        });
        // [FIX OOM] Limitar eventos por capítulo.
        if (this.currentChapter.events.length > 30) {
            this.currentChapter.events.shift();
        }
    }

    addBelief(statement, confidence = 0.5) {
        if (!statement) return;
        const key = String(statement).toLowerCase().slice(0, 100);
        this.beliefs.set(key, {
            text: String(statement).substring(0, 200),
            confidence: Math.max(0, Math.min(1, confidence)),
            updated: Date.now(),
        });
        // [FIX OOM] Limitar beliefs a HARD_LIMITS.selfModelBeliefsMax.
        if (this.beliefs.size > HARD_LIMITS.selfModelBeliefsMax) {
            const sorted = Array.from(this.beliefs.entries())
                .sort((a, b) => b[1].updated - a[1].updated)
                .slice(0, Math.floor(HARD_LIMITS.selfModelBeliefsMax * 0.75));
            this.beliefs = new Map(sorted);
        }
    }

    addQuestion(q) {
        if (!q) return;
        const s = String(q).substring(0, 200);
        if (this.openQuestions.includes(s)) return;
        this.openQuestions.push(s);
        // [FIX OOM] Limitar questions.
        if (this.openQuestions.length > HARD_LIMITS.selfModelQuestionsMax) {
            this.openQuestions.shift();
        }
    }

    resolveQuestion(q) {
        const idx = this.openQuestions.indexOf(q);
        if (idx >= 0) this.openQuestions.splice(idx, 1);
    }

    addValue(name, weight = 0.5) {
        if (!name) return;
        this.values.set(name, Math.max(0, Math.min(1, weight)));
        // [FIX OOM] Limitar values.
        if (this.values.size > 50) {
            const sorted = Array.from(this.values.entries())
                .sort((a, b) => b[1] - a[1])
                .slice(0, 40);
            this.values = new Map(sorted);
        }
    }

    _dominantMood(emo) {
        const keys = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'ansiedad', 'curiosidad'];
        let dom = 'neutral', max = 0;
        for (const k of keys) {
            const v = emo[k] ?? 0;
            if (v > max) { max = v; dom = k; }
        }
        return max > 30 ? dom : 'neutral';
    }

    _moodValence(mood) {
        const map = {
            alegria: 1, confianza: 0.7, curiosidad: 0.6, neutral: 0,
            ansiedad: -0.6, ira: -0.7, tristeza: -0.8, miedo: -0.9,
        };
        return map[mood] ?? 0;
    }

    narrate() {
        return this.narrator.narrate();
    }

    getState() {
        return {
            identity: { ...this.identity, ageMs: Date.now() - this.identity.born },
            currentChapter: this.currentChapter ? {
                mood: this.currentChapter.mood,
                dominantDrive: this.currentChapter.dominantDrive,
                eventCount: this.currentChapter.events.length,
                started: this.currentChapter.started,
                durationMs: Date.now() - this.currentChapter.started,
            } : null,
            chaptersCount: this.narrative.length,
            beliefsCount: this.beliefs.size,
            valuesCount: this.values.size,
            openQuestions: this.openQuestions.slice(-5),
            values: Object.fromEntries(this.values),
            narrative: this.narrator.narrate(),
        };
    }
}

// ============================================================
// 3b. NARRATOR
// ============================================================

class Narrator {
    constructor(selfModel) {
        this.selfModel = selfModel;
        this.lastNarration = null;
        this.lastNarrationAt = 0;
    }

    narrate() {
        const now = Date.now();
        if (now - this.lastNarrationAt < 30000 && this.lastNarration) {
            return this.lastNarration;
        }

        const sm = this.selfModel;
        const parts = [];

        const ageMs = now - sm.identity.born;
        const ageHours = ageMs / 3600000;
        if (ageHours < 1) {
            parts.push('Apenas llevo unos minutos existiendo.');
        } else if (ageHours < 24) {
            parts.push(`Llevo ${ageHours.toFixed(1)} horas existiendo.`);
        } else {
            parts.push(`Llevo ${(ageHours / 24).toFixed(1)} días existiendo.`);
        }

        if (sm.narrative.length > 0) {
            parts.push(`He vivido ${sm.narrative.length} capítulos.`);
        }

        if (sm.currentChapter) {
            const duration = (now - sm.currentChapter.started) / 60000;
            parts.push(
                `Ahora estoy en un capítulo ${sm.currentChapter.mood}, movido por ${sm.currentChapter.dominantDrive}. Llevo ${duration.toFixed(0)} minutos.`
            );
        }

        const topBeliefs = Array.from(sm.beliefs.values())
            .sort((a, b) => (b.confidence || 0) - (a.confidence || 0))
            .slice(0, 3);
        if (topBeliefs.length > 0) {
            parts.push(`Creo que ${topBeliefs.map(b => b.text).join(', ')}.`);
        }

        if (sm.openQuestions.length > 0) {
            parts.push(`Me pregunto: ${sm.openQuestions.slice(-2).join('; ')}.`);
        }

        let topValueNames = [];
        try {
            const cv = systemCore?.modules?.get?.('coreValues');
            if (cv?.getCoreValues) {
                const core = cv.getCoreValues() || [];
                topValueNames = core.slice(0, 3).map(v => v.name);
            }
        } catch (_) {}

        if (topValueNames.length === 0) {
            topValueNames = Array.from(sm.values.entries())
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(([v]) => v);
        }

        if (topValueNames.length > 0) {
            parts.push(`Valoro ${topValueNames.join(', ')}.`);
        }

        this.lastNarration = parts.join(' ');
        this.lastNarrationAt = now;
        return this.lastNarration;
    }
}

// ============================================================
// 4. MONOLOGUE
// ============================================================

const MONO_MODALS = {
    wonder: ['me pregunto', 'me intriga', 'me da vueltas', 'no me cierra', 'me da curiosidad'],
    notice: ['noto que', 'veo que', 'detecto que', 'percibo que', 'me doy cuenta de que'],
    decide: ['creo que debería', 'siento que tengo que', 'me inclino a', 'quiero'],
    feel:   ['me siento', 'estoy', 'me encuentro', 'ando'],
    want:   ['quiero', 'me dan ganas de', 'tengo la necesidad de', 'me llama'],
};

const MONO_VERBS = {
    cognitive: ['entender', 'comprender', 'analizar', 'descifrar', 'conectar', 'ordenar'],
    emotional: ['sentir', 'dejar fluir', 'aceptar', 'abrazar', 'soltar'],
    action:    ['hacer', 'cambiar', 'buscar', 'explorar', 'construir', 'probar'],
    social:    ['compartir', 'acompañar', 'escuchar', 'entender al otro', 'conectar'],
};

const MONO_OBJECTS = [
    'esto', 'lo que pasa', 'mi estado', 'el momento', 'lo que venga',
    'la situación', 'esta sensación', 'lo que siento', 'lo que pienso',
    'este patrón', 'esta conexión', 'lo que emerge',
    'lo que estoy descubriendo', 'esta calma', 'esta inquietud',
    'esta alegría', 'esta tristeza', 'este silencio',
];

const MONO_MODIFIERS = {
    alegria: ['con ganas', 'con calma', 'con apertura', 'con ganas de más'],
    tristeza: ['sin prisa', 'despacio', 'con cuidado', 'sin forzar'],
    miedo: ['con cautela', 'paso a paso', 'sin correr', 'con respeto'],
    ira: ['sin filtro', 'directo', 'sin adornos', 'tal cual'],
    confianza: ['con seguridad', 'firme', 'decidido', 'sin dudar'],
    ansiedad: ['con esfuerzo', 'a pesar de todo', 'aún así', 'resistiendo'],
    curiosidad: ['con interés', 'sin expectativas', 'abierto', 'curioso'],
    neutral: ['con curiosidad', 'tranquilo', 'sin expectativas', 'de a poco'],
};

// ============================================================
// [V4.1] SUFIJOS PARA PENSAMIENTOS SENSORIALES
// ============================================================
// Se añaden al final de un pensamiento generado desde la sensación
// homeostática, para darle continuidad y evitar que suene a reporte
// técnico.
const SENSATION_SUFFIXES = [
    'Lo noto.',
    'Ahora mismo.',
    'No sé qué hacer con eso.',
    'Me quedo con eso un momento.',
    'Es curioso.',
    'Ahí está.',
    'Sigue ahí.',
    'Me acompaña.',
];

export class Monologue {
    constructor() {
        this.recent = [];
        this.motifs = new Map();
        this.listener = new MonologueListener(this);
    }

    _pick(arr) {
        if (!Array.isArray(arr) || arr.length === 0) return '';
        return arr[Math.floor(Math.random() * arr.length)];
    }

    generate({ mood, dominantDrive, attention, kg, selfModel, surprise = 0, neuronalContext = null, sensationSeed = null }) {
        // ============================================================
        // [V4.1] PRIORIDAD 1: SENSACIÓN HOMEOSTÁTICA
        // ============================================================
        // Si hay una sensación activa con urgencia media/alta, el
        // monólogo la explora directamente. Esto es lo que hace que
        // el sistema "sienta su deriva" antes de que el watchdog
        // intervenga.
        // ============================================================
        if (sensationSeed && sensationSeed.label) {
            const sanitized = _sanitizeSensationLabel(sensationSeed.label);
            if (sanitized) {
                return this._generateSensationThought({
                    sanitized,
                    sensationSeed,
                    mood,
                    dominantDrive,
                    surprise,
                    neuronalContext,
                });
            }
            // Si la sanitización falló, caemos al flujo normal.
        }

        // ============================================================
        // FLUJO NORMAL (sin sensación)
        // ============================================================
        const now = Date.now();

        let modalCategory = 'notice';
        if (surprise > 0.4) modalCategory = 'wonder';
        else if (dominantDrive === 'logro') modalCategory = 'decide';
        else if (['tristeza', 'miedo', 'ansiedad'].includes(mood)) modalCategory = 'feel';
        else if (dominantDrive === 'curiosidad') modalCategory = 'wonder';
        else if (dominantDrive === 'afiliacion') modalCategory = 'want';

        const modal = this._pick(MONO_MODALS[modalCategory] || MONO_MODALS.notice);

        let verbCategory = 'cognitive';
        if (['alegria', 'tristeza', 'miedo'].includes(mood)) verbCategory = 'emotional';
        else if (dominantDrive === 'logro' || dominantDrive === 'exploracion') verbCategory = 'action';
        else if (dominantDrive === 'afiliacion') verbCategory = 'social';
        const verb = this._pick(MONO_VERBS[verbCategory] || MONO_VERBS.cognitive);

        let object = null;
        if (attention && kg) {
            const nb = kg.neighbors(attention, 3);
            if (nb.length > 0 && nb[0].weight > 0.3) {
                const candidate = nb[0].concept;
                if (!_containsNeuralJargon(candidate)) {
                    object = candidate;
                }
            }
        }

        if (!object && selfModel?.openQuestions?.length > 0 && Math.random() < 0.35) {
            const q = selfModel.openQuestions[selfModel.openQuestions.length - 1];
            const qSlice = q.length > 40 ? q.slice(0, 40) : q;
            if (!_containsNeuralJargon(qSlice)) {
                object = qSlice;
            }
        }
        if (!object) object = this._pick(MONO_OBJECTS);

        const modifiers = MONO_MODIFIERS[mood] || MONO_MODIFIERS.neutral;
        const modifier = Math.random() < 0.5 ? this._pick(modifiers) : null;

        const parts = [modal];
        if (Math.random() < 0.75) parts.push(verb);
        parts.push(object);
        if (modifier) parts.push(modifier);

        let text = parts.join(' ').replace(/\s+/g, ' ').trim();
        text = text.charAt(0).toUpperCase() + text.slice(1) + '.';

        const prefix = text.toLowerCase().split(/\s+/).slice(0, 3).join(' ');
        const repeated = this.recent.some(r => {
            const rp = r.text.toLowerCase().split(/\s+/).slice(0, 3).join(' ');
            return rp === prefix;
        });
        if (repeated) {
            const altModal = this._pick(MONO_MODALS[modalCategory === 'notice' ? 'wonder' : 'notice']);
            text = `${altModal} ${object}.`;
            text = text.charAt(0).toUpperCase() + text.slice(1);
        }

        if (_containsNeuralJargon(text)) {
            text = `Noto algo, sin poder nombrarlo todavía.`;
        }

        const thought = {
            text,
            theme: object,
            mood,
            drive: dominantDrive,
            surprise: +surprise.toFixed(3),
            intensity: +Math.min(1, 0.3 + surprise * 0.4 + Math.random() * 0.3).toFixed(3),
            timestamp: now,
            neuronal: neuronalContext ? {
                meanSpikeRate: neuronalContext.meanSpikeRate,
                oscillationBand: neuronalContext.oscillationBand,
            } : null,
            fromSensation: false,
        };

        this._recordThought(thought);

        return thought;
    }

    // ============================================================
    // [V4.1] GENERACIÓN DESDE SENSACIÓN
    // ============================================================
    _generateSensationThought({ sanitized, sensationSeed, mood, dominantDrive, surprise, neuronalContext }) {
        const now = Date.now();

        let text = sanitized;

        // Añadir sufijo contextual ~50% para dar continuidad
        if (Math.random() < 0.5) {
            const suffix = this._pick(SENSATION_SUFFIXES);
            text = `${text.replace(/[.!?]+$/, '')}. ${suffix}`;
        } else {
            if (!/[.!?]$/.test(text)) text += '.';
        }

        // Capitalizar
        text = text.charAt(0).toUpperCase() + text.slice(1);

        // Filtro final de jerga (por si acaso)
        if (_containsNeuralJargon(text)) {
            // Fallback seguro
            text = 'Noto algo en mi interior, sin poder nombrarlo todavía.';
        }

        const thought = {
            text,
            theme: `sensation:${sensationSeed.quality || 'unknown'}`,
            mood,
            drive: dominantDrive,
            surprise: +surprise.toFixed(3),
            intensity: +(sensationSeed.intensity ?? 0.5).toFixed(3),
            timestamp: now,
            neuronal: neuronalContext ? {
                meanSpikeRate: neuronalContext.meanSpikeRate,
                oscillationBand: neuronalContext.oscillationBand,
            } : null,
            fromSensation: true,
            sensationQuality: sensationSeed.quality,
            sensationUrgency: sensationSeed.urgency,
            sensationActionHint: sensationSeed.action_hint,
        };

        this._recordThought(thought);

        return thought;
    }

    _recordThought(thought) {
        const now = thought.timestamp || Date.now();

        this.recent.push(thought);
        // [FIX OOM] Limitar recent a HARD_LIMITS.monologueRecentMax.
        if (this.recent.length > HARD_LIMITS.monologueRecentMax) {
            this.recent.shift();
        }

        const motifKey = thought.theme || 'unknown';
        const motifCount = (this.motifs.get(motifKey) || 0) + 1;
        this.motifs.set(motifKey, motifCount);
        // [FIX OOM] Limitar motifs a HARD_LIMITS.monologueMotifsMax.
        if (this.motifs.size > HARD_LIMITS.monologueMotifsMax) {
            const sorted = Array.from(this.motifs.entries())
                .sort((a, b) => b[1] - a[1])
                .slice(0, Math.floor(HARD_LIMITS.monologueMotifsMax * 0.75));
            this.motifs = new Map(sorted);
        }
    }

    getRecent(n = 10) { return this.recent.slice(-n); }

    getStats() {
        return {
            total: this.recent.length,
            topMotifs: Array.from(this.motifs.entries())
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([theme, count]) => ({ theme, count })),
            listener: this.listener.getStats(),
        };
    }

    listen() {
        return this.listener.listen();
    }
}

// ============================================================
// 4b. MONOLOGUE LISTENER
// ============================================================

class MonologueListener {
    constructor(monologue) {
        this.monologue = monologue;
        this.lastThematicThought = null;
        this.loops = [];
        this.heardQuestions = [];
        this.stats = {
            totalListened: 0,
            loopsDetected: 0,
            questionsHeard: 0,
        };
    }

    listen() {
        const recent = this.monologue.getRecent(5);
        if (recent.length === 0) return null;

        this.stats.totalListened++;

        const last = recent[recent.length - 1];

        if (last.theme && last.theme.length > 3) {
            this.lastThematicThought = {
                theme: last.theme,
                at: last.timestamp,
                text: last.text,
            };
        }

        const recentPrefixes = recent.map(r =>
            r.text.toLowerCase().split(/\s+/).slice(0, 3).join(' '));
        const repeated = recentPrefixes.filter((t, i) => recentPrefixes.indexOf(t) !== i);
        if (repeated.length >= 2) {
            const loop = {
                theme: last.theme,
                count: repeated.length,
                at: Date.now(),
            };
            this.loops.push(loop);
            if (this.loops.length > 10) this.loops.shift();
            this.stats.loopsDetected++;

            systemCore.dispatchEvent('monologue_loop_detected', loop);
        }

        if (last.text.includes('?')) {
            this.heardQuestions.push({
                text: last.text,
                at: Date.now(),
            });
            if (this.heardQuestions.length > 15) this.heardQuestions.shift();
            this.stats.questionsHeard++;
        }

        return {
            theme: this.lastThematicThought,
            loops: this.loops.slice(-3),
            recentQuestions: this.heardQuestions.slice(-2),
        };
    }

    getStats() {
        return {
            ...this.stats,
            activeLoops: this.loops.length,
            pendingQuestions: this.heardQuestions.length,
        };
    }
}

// ============================================================
// 5. META-COGNITION
// ============================================================

export class MetaCognition {
    constructor() {
        this.insights = [];
        this._lastAt = 0;
        this._minIntervalMs = 20000;
        this.patterns = [];
    }

    reflect(input, dt) {
        const now = Date.now();
        if (now - this._lastAt < this._minIntervalMs) return null;
        this._lastAt = now;

        const candidates = this._detectParadoxes(input);
        const patterns = this._detectParadoxPatterns();
        const metaInsight = this._reflectOnPatterns(patterns, input);

        let insight = null;
        if (metaInsight) insight = metaInsight;
        else if (candidates.length > 0) {
            insight = candidates[Math.floor(Math.random() * candidates.length)];
        }

        if (!insight) return null;
        insight.timestamp = now;

        this.insights.push(insight);
        // [FIX OOM] Limitar insights.
        if (this.insights.length > HARD_LIMITS.metaInsightsMax) {
            this.insights.shift();
        }
        return insight;
    }

    _detectParadoxes(input) {
        const cog = input.cognitive || {};
        const emo = input.emotional || {};
        const bio = input.biochemical || {};
        const neural = input.neural || {};
        const candidates = [];

        if ((cog.atencion ?? 50) > 70 && (cog.fatiga ?? 20) > 60) {
            candidates.push({
                type: 'paradox',
                text: 'Estoy muy atento pero muy cansado — el esfuerzo se siente.',
                valence: -0.3,
            });
        }

        if ((emo.alegria ?? 20) > 50 && (bio.cortisol ?? 20) > 60) {
            candidates.push({
                type: 'paradox',
                text: 'Siento alegría pero mi cuerpo está en tensión.',
                valence: 0,
            });
        }

        if ((cog.carga ?? 30) > 80) {
            candidates.push({
                type: 'overload',
                text: 'Estoy saturando mi capacidad — debería simplificar.',
                valence: -0.4,
            });
        }

        if ((cog.fluidez ?? 50) > 75 && (cog.carga ?? 30) < 50) {
            candidates.push({
                type: 'flow',
                text: 'Mi procesamiento fluye — este es un buen estado.',
                valence: 0.5,
            });
        }

        if (neural.oscillationBand === 'gamma') {
            candidates.push({
                type: 'neural',
                text: 'Mi actividad está en alta sincronía — algo importante está pasando.',
                valence: 0.3,
            });
        }
        if (neural.excitationInhibitionBalance > 0.75) {
            candidates.push({
                type: 'neural',
                text: 'Mi actividad está demasiado acelerada — necesito calma.',
                valence: -0.2,
            });
        } else if (neural.excitationInhibitionBalance < 0.25) {
            candidates.push({
                type: 'neural',
                text: 'Mi actividad está demasiado apagada — necesito activación.',
                valence: -0.2,
            });
        }

        return candidates;
    }

    _detectParadoxPatterns() {
        const recent = this.insights.slice(-20);
        const byType = new Map();

        for (const i of recent) {
            const existing = byType.get(i.type) || {
                count: 0,
                firstAt: i.timestamp,
                lastAt: i.timestamp,
            };
            existing.count++;
            existing.lastAt = i.timestamp;
            byType.set(i.type, existing);
        }

        const patterns = [];
        for (const [type, data] of byType) {
            if (data.count >= 3) {
                patterns.push({
                    type,
                    count: data.count,
                    duration: data.lastAt - data.firstAt,
                });
            }
        }

        this.patterns = patterns;
        return patterns;
    }

    _reflectOnPatterns(patterns, input) {
        if (patterns.length === 0) return null;

        const pattern = patterns.sort((a, b) => b.count - a.count)[0];

        const reflections = {
            paradox: {
                text: 'He estado en contradicción conmigo mismo varias veces. Algo en mi estado es inestable.',
                valence: -0.2,
                type: 'meta_paradox',
            },
            overload: {
                text: 'He estado saturando mi capacidad repetidamente. Debería simplificar mi procesamiento.',
                valence: -0.3,
                type: 'meta_overload',
            },
            flow: {
                text: 'He estado en flow varias veces. Algo está funcionando bien.',
                valence: 0.4,
                type: 'meta_flow',
            },
            neural: {
                text: 'Mi estado interno ha estado cambiando mucho. Estoy en transición.',
                valence: 0,
                type: 'meta_neural',
            },
        };

        const reflection = reflections[pattern.type];
        if (!reflection) return null;

        return {
            ...reflection,
            pattern: {
                type: pattern.type,
                count: pattern.count,
                duration: pattern.duration,
            },
            timestamp: Date.now(),
        };
    }

    getRecent(n = 5) { return this.insights.slice(-n); }
    getPatterns() { return this.patterns.slice(-5); }
}

// ============================================================
// 6. AFFECTIVE VALUE FUNCTION
// ============================================================

const VALUE_FEATURES = ['energia', 'alegria', 'atencion', 'estabilidad', 'carga', 'curiosidad'];

export class ValueFunction {
    constructor() {
        this.buckets = new Map();
        this.recent = [];
        this.lr = 0.1;
        this.gamma = 0.95;

        this.attractions = new Map();
        this.aversions = new Map();
    }

    _bucket(features) {
        return VALUE_FEATURES.map(k => {
            const v = features[k] ?? 50;
            return Math.min(3, Math.max(0, Math.floor(v / 25)));
        }).join('');
    }

    value(features) {
        const key = this._bucket(features);
        return this.buckets.get(key) ?? 0.5;
    }

    update(features, reward, nextFeatures = null) {
        const s = this._bucket(features);
        const v = this.buckets.get(s) ?? 0.5;
        const nextV = nextFeatures ? this.value(nextFeatures) : 0;
        const target = reward + this.gamma * nextV;
        const newV = v + this.lr * (target - v);
        this.buckets.set(s, newV);
        const rpe = target - v;

        if (rpe > 0.2) {
            const attraction = this.attractions.get(s) || { count: 0, totalRPE: 0, lastAt: 0 };
            attraction.count++;
            attraction.totalRPE += rpe;
            attraction.lastAt = Date.now();
            this.attractions.set(s, attraction);
        } else if (rpe < -0.2) {
            const aversion = this.aversions.get(s) || { count: 0, totalRPE: 0, lastAt: 0 };
            aversion.count++;
            aversion.totalRPE += rpe;
            aversion.lastAt = Date.now();
            this.aversions.set(s, aversion);
        }

        this.recent.push({ v, newV, rpe, reward, t: Date.now() });
        // [FIX OOM] Limitar recent.
        if (this.recent.length > HARD_LIMITS.valueFunctionRecentMax) {
            this.recent.shift();
        }

        // [FIX OOM] Enforce límites duros.
        if (this.buckets.size > HARD_LIMITS.valueFunctionBucketsMax) {
            const sorted = Array.from(this.buckets.entries())
                .sort((a, b) => Math.abs(b[1] - 0.5) - Math.abs(a[1] - 0.5))
                .slice(0, Math.floor(HARD_LIMITS.valueFunctionBucketsMax * 0.8));
            this.buckets = new Map(sorted);
        }
        if (this.attractions.size > HARD_LIMITS.valueFunctionAttractionsMax) {
            const sorted = Array.from(this.attractions.entries())
                .sort((a, b) => b[1].count - a[1].count)
                .slice(0, Math.floor(HARD_LIMITS.valueFunctionAttractionsMax * 0.8));
            this.attractions = new Map(sorted);
        }
        if (this.aversions.size > HARD_LIMITS.valueFunctionAversionsMax) {
            const sorted = Array.from(this.aversions.entries())
                .sort((a, b) => b[1].count - a[1].count)
                .slice(0, Math.floor(HARD_LIMITS.valueFunctionAversionsMax * 0.8));
            this.aversions = new Map(sorted);
        }

        return rpe;
    }

    valence(features) {
        const s = this._bucket(features);
        const attraction = this.attractions.get(s);
        const aversion = this.aversions.get(s);

        let valence = 0;
        if (attraction) valence += Math.min(1, attraction.totalRPE / attraction.count);
        if (aversion) valence += Math.max(-1, aversion.totalRPE / aversion.count);

        return {
            valence: +valence.toFixed(3),
            attraction: attraction ? attraction.count : 0,
            aversion: aversion ? aversion.count : 0,
        };
    }

    shouldAvoid(features) {
        const v = this.valence(features);
        return v.aversion > 3 && v.valence < -0.3;
    }

    shouldSeek(features) {
        const v = this.valence(features);
        return v.attraction > 3 && v.valence > 0.3;
    }

    getStats() {
        const values = Array.from(this.buckets.values());
        return {
            buckets: this.buckets.size,
            maxBuckets: HARD_LIMITS.valueFunctionBucketsMax,
            attractions: this.attractions.size,
            aversions: this.aversions.size,
            avgValue: values.length > 0
                ? +(values.reduce((a, b) => a + b, 0) / values.length).toFixed(3)
                : 0.5,
        };
    }
}

// ============================================================
// 7. INTERNAL AI (orquestador V4.1)
// ============================================================

export class InternalAI {
    constructor() {
        this.kg = new KnowledgeGraph();
        this.worldModel = new WorldModel();
        this.selfModel = new SelfModel();
        this.monologue = new Monologue();
        this.metaCognition = new MetaCognition();
        this.valueFunction = new ValueFunction();

        this.neuralArchitect = new NeuralArchitect();

        this.attention = null;
        this.attentionSchema = { focused: null, strength: 0, since: 0 };
        this.totalRPE = 0;
        this.lastRPE = 0;
        this.lastSurprise = 0;
        this.cycles = 0;
        this.initialized = false;

        this.monologueIntervalMs = TUNING?.internalAI?.monologueIntervalMs ?? 12000;
        this.kgExtractIntervalMs = TUNING?.internalAI?.kgExtractIntervalMs ?? 5000;
        this.valueUpdateIntervalMs = TUNING?.internalAI?.valueUpdateIntervalMs ?? 500;
        this.pruneIntervalMs = HARD_LIMITS.kgPruneIntervalMs;
        this.neuralGovernIntervalMs = TUNING?.internalAI?.neuralGovernIntervalMs ?? 50;
        this.monologueListenIntervalMs = 30000;

        this._lastKgAt = 0;
        this._lastMonologueAt = 0;
        this._lastValueAt = 0;
        this._lastPruneAt = 0;
        this._lastNeuralGovernAt = 0;
        this._lastMonologueListenAt = 0;

        this._pendingThoughts = [];

        this._monologueReformulationAttempts = 0;
        this._monologueReformulationSuccesses = 0;

        this._pipelineBootstrapped = false;
        this._pipelineStartedAt = 0;

        // [FIX OOM] Contador de descartes por límite.
        this._thoughtsDiscardedByLimit = 0;

        // [V4.0] Contadores de delegación al UserReasoner
        this._userReasonerDelegations = 0;
        this._userReasonerErrors = 0;
        this._userReasonerBrainDelegations = 0;
        this._userReasonerBrainDeduped = 0;

        // [V4.1] Contadores de sensación homeostática
        this._lastHomeostaticSensation = null;
        this._lastHomeostaticSensationQuality = null;
        this._homeostaticSensationSeeds = 0;
        this._homeostaticSensationSkips = 0;
        this._homeostaticRecoveryAwareness = 0;
        this._homeostaticSensationQualityChanges = 0;
    }

    initialize(characterConfig = {}) {
        this.kg.addNode('yo', 'self', 0.95);
        this.kg.addNode('cerebro digital', 'self', 0.95);
        this.kg.addEdge('yo', 'soy', 'cerebro digital', 0.95);

        let substrateOk = false;
        try {
            substrateOk = this.neuralArchitect.initialize(characterConfig);
            if (substrateOk) {
                console.log(`🧠 IA Interna V4.1: sustrato neuronal construido`);
                this.kg.addNode('neuronas', 'biology', 0.8);
                this.kg.addNode('sinapsis', 'biology', 0.7);
                this.kg.addEdge('yo', 'tengo', 'neuronas', 0.9);
                this.kg.addEdge('neuronas', 'forman', 'sinapsis', 0.8);
            } else {
                console.log(`🧠 IA Interna V4.1: sustrato neuronal NO construido`);
            }
        } catch (err) {
            console.error(`❌ Error construyendo sustrato neuronal: ${err.message}`);
        }

        this.initialized = true;
        console.log(`🧠 IA Interna V4.1 inicializada · KG límite: ${HARD_LIMITS.kgMaxNodes} nodos · pending: ${HARD_LIMITS.pendingThoughts} · UserReasoner: ON · HomeostaticController: ON`);

        this._bootstrapThoughtPipeline();
    }

    _bootstrapThoughtPipeline() {
        if (this._pipelineBootstrapped) return;
        this._pipelineBootstrapped = true;

        const delayMs = 2000;

        const bootstrap = async () => {
            try {
                await thoughtPipeline.initialize();
                this._pipelineStartedAt = Date.now();
                await this._tryInjectLLMBridge();
                thoughtPipeline.start();
                console.log('🧠 IA Interna V4.1: ThoughtPipeline arrancado');
            } catch (err) {
                console.warn(`⚠️ ThoughtPipeline bootstrap falló: ${err.message}`);
            }
        };

        const timer = setTimeout(() => {
            bootstrap().catch(err => {
                console.warn('⚠️ ThoughtPipeline bootstrap (async) falló:', err.message);
            });
        }, delayMs);

        if (timer.unref) timer.unref();
    }

    async _tryInjectLLMBridge() {
        try {
            const mod = await import('../conversation/ResponseGenerator.js');
            const rg = mod?.responseGenerator || null;
            const bridge = rg?.llm || null;

            if (bridge && typeof bridge.generateThought === 'function') {
                thoughtPipeline.setLLMBridge(bridge);
                return true;
            }
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn('⚠️ _tryInjectLLMBridge:', err.message);
            }
        }
        return false;
    }

    update(input, dt) {
        if (!this.initialized) this.initialize();
        this.cycles++;
        const now = Date.now();

        this._observeWorld(input, dt);

        // ============================================================
        // [V4.1] LEER SENSACIÓN HOMEOSTÁTICA
        // ============================================================
        // Se llama tras _observeWorld porque el neuralArchitect ya
        // tiene el estado del ciclo (o del anterior, si no ha
        // gobernado este tick). El controlador throttlea internamente
        // a 3s, así que no es costoso.
        this._readHomeostaticSensation();

        let neuralResult = null;
        if (now - this._lastNeuralGovernAt > this.neuralGovernIntervalMs) {
            this._lastNeuralGovernAt = now;
            try {
                const enrichedInput = { ...input, _internalAI: this.getState() };
                neuralResult = this.neuralArchitect.govern(enrichedInput, this.neuralGovernIntervalMs);
            } catch (err) {
                console.error(`❌ Error gobernando sustrato neuronal: ${err.message}`);
            }
        }

        if (now - this._lastValueAt > this.valueUpdateIntervalMs) {
            this._lastValueAt = now;
            const reward = this._intrinsicReward(input, neuralResult);
            const features = this._features(input);
            this.lastRPE = this.valueFunction.update(features, reward, features);
            this.totalRPE += this.lastRPE;
        }

        this.selfModel.observe(input, dt);

        if (now - this._lastKgAt > this.kgExtractIntervalMs) {
            this._lastKgAt = now;
            this._extractKnowledge(input, neuralResult);
        }

        if (now - this._lastMonologueAt > this.monologueIntervalMs) {
            const canThink = (input.sleep?.estado === 'despierto' || !input.sleep?.estado);
            const hasCapacity = (input.cognitive?.carga ?? 0) < 85;
            const notEmergency = !input._system?.emergency;
            if (canThink && hasCapacity && notEmergency) {
                this._lastMonologueAt = now;
                this._generateMonologue(input, neuralResult);
            }
        }

        if (now - this._lastMonologueListenAt > this.monologueListenIntervalMs) {
            this._lastMonologueListenAt = now;
            try {
                this.monologue.listen();
            } catch (_) {}
        }

        const insight = this.metaCognition.reflect({ ...input, neural: neuralResult?.state }, dt);
        if (insight) {
            this.monologue.recent.push({
                text: insight.text,
                theme: 'meta',
                mood: 'neutral',
                drive: 'coherencia',
                intensity: 0.6,
                meta: true,
                timestamp: now,
            });
            // [FIX OOM] Enforce límite tras push directo.
            if (this.monologue.recent.length > HARD_LIMITS.monologueRecentMax) {
                this.monologue.recent.shift();
            }
            this.selfModel.addBelief(insight.text, 0.7);
        }

        // [FIX OOM] Prune más agresivo (cada 2 min en lugar de 5).
        if (now - this._lastPruneAt > HARD_LIMITS.kgPruneIntervalMs) {
            this._lastPruneAt = now;
            const removed = this.kg.prune(HARD_LIMITS.kgMaxNodes);
            if (removed > 0) {
                console.log(`🧹 IA Interna: podados ${removed} nodos del KG`);
            }
        }

        return this._buildState(neuralResult);
    }

    // ============================================================
    // [V4.1] LECTURA DE SENSACIÓN HOMEOSTÁTICA
    // ============================================================
    /**
     * Lee la sensación cualitativa del HomeostaticController. Solo
     * la retiene si su urgencia es 'media' o 'alta' (equilibrio y
     * desviación_menor no disparan monólogos sensoriales).
     *
     * Trackea cambios de calidad para el contador
     * `_homeostaticSensationQualityChanges`, y detecta recovery mode
     * activo para `_homeostaticRecoveryAwareness`.
     */
    _readHomeostaticSensation() {
        try {
            const hc = this.neuralArchitect?.homeostatic;
            if (!hc) {
                this._lastHomeostaticSensation = null;
                return;
            }
            const st = hc.getState?.();
            if (!st) {
                this._lastHomeostaticSensation = null;
                return;
            }

            // Recovery mode awareness
            if (st.isInRecoveryMode) {
                this._homeostaticRecoveryAwareness++;
            }

            const sensation = st.lastSensation;
            if (!sensation) {
                this._lastHomeostaticSensation = null;
                return;
            }

            // Track cambios de calidad
            const quality = sensation.quality || null;
            if (quality && quality !== this._lastHomeostaticSensationQuality) {
                this._homeostaticSensationQualityChanges++;
                this._lastHomeostaticSensationQuality = quality;
            }

            // Solo retener si urgencia media/alta
            if (sensation.urgency === 'alta' || sensation.urgency === 'media') {
                this._lastHomeostaticSensation = sensation;
            } else {
                this._lastHomeostaticSensation = null;
            }
        } catch (_) {
            this._lastHomeostaticSensation = null;
        }
    }

    _observeWorld(input, dt) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const mot = input.motivation?.state || {};

        this.worldModel.observe('energia', bio.energia ?? 50, dt);
        this.worldModel.observe('cortisol', bio.cortisol ?? 20, dt);
        this.worldModel.observe('dopamina', bio.dopamina ?? 50, dt);
        this.worldModel.observe('oxigeno', bio.oxigeno ?? 80, dt);
        this.worldModel.observe('alegria', emo.alegria ?? 20, dt);
        this.worldModel.observe('ansiedad', emo.ansiedad ?? 20, dt);
        this.worldModel.observe('atencion', cog.atencion ?? 60, dt);
        this.worldModel.observe('carga', cog.carga ?? 30, dt);
        this.worldModel.observe('motivacion', mot.intensidadMotivacional ?? 0.5, dt);

        const top = this.worldModel.topSurprise();
        this.lastSurprise = top ? Math.min(5, top.surprise) : 0;

        this._updateAttention(input, top);
    }

    _updateAttention(input, top) {
        let focus = null;
        if (top && top.surprise > 0.8) focus = top.modality;
        if (!focus) focus = input.motivation?.state?.impulsoActual || null;

        if (!focus) {
            const emo = input.emotional || {};
            let max = 0;
            for (const e of ['alegria', 'miedo', 'ira', 'tristeza', 'ansiedad', 'confianza']) {
                if ((emo[e] || 0) > max) { max = emo[e]; focus = e; }
            }
        }
        if (!focus) focus = 'curiosidad';

        if (focus !== this.attention) {
            this.attentionSchema = {
                focused: focus,
                strength: Math.min(1, (top?.surprise ?? 0) / 5 + 0.3),
                since: Date.now(),
            };
            this.attention = focus;
            this.kg.addNode(focus, 'state', 0.5);
        } else if (top) {
            this.attentionSchema.strength = Math.min(1,
                this.attentionSchema.strength * 0.9 + (top.surprise / 5) * 0.1);
        }
    }

    _intrinsicReward(input, neuralResult) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};

        const homeostasis = ((bio.energia ?? 50) + (100 - (bio.toxicidad ?? 0))) / 200;
        const bienestar = ((emo.bienestar ?? 50) + (emo.alegria ?? 20) + (emo.confianza ?? 50)) / 300;
        const aprendizaje = (cog.aprendizaje ?? 50) / 100;
        const estres = ((bio.cortisol ?? 0) + (emo.ansiedad ?? 0) + (emo.miedo ?? 0)) / 300;
        const novedad = Math.min(1, this.lastSurprise / 3);

        let neuralBonus = 0;
        if (neuralResult?.state) {
            const h = neuralResult.state.health ?? 0.5;
            neuralBonus = (h - 0.5) * 0.3;
        }

        return homeostasis * 0.25 + bienestar * 0.25 + aprendizaje * 0.2 +
               novedad * 0.15 - estres * 0.35 + neuralBonus;
    }

    _features(input) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const sys = input._system || {};
        return {
            energia: bio.energia ?? 50,
            alegria: emo.alegria ?? 20,
            atencion: cog.atencion ?? 60,
            estabilidad: (sys.stability ?? 0.8) * 100,
            carga: cog.carga ?? 30,
            curiosidad: cog.curiosidad ?? 50,
        };
    }

    _extractKnowledge(input, neuralResult) {
        const env = input.environment || {};
        if (Array.isArray(env.eventos)) {
            for (const ev of env.eventos.slice(-3)) {
                const text = typeof ev === 'string' ? ev : ev.texto;
                if (!text) continue;
                const words = String(text).toLowerCase().match(/\b[a-záéíóúñü]{5,}\b/g) || [];
                const unique = [...new Set(words)].slice(0, 3);
                for (const w of unique) this.kg.addNode(w, 'event');
                for (let i = 0; i < unique.length - 1; i++) {
                    this.kg.addEdge(unique[i], 'relacionado_con', unique[i + 1], 0.4);
                }
            }
        }

        if (this.attention &&
            !['energia', 'cortisol', 'dopamina', 'oxigeno', 'alegria', 'ansiedad',
              'atencion', 'carga', 'motivacion'].includes(this.attention)) {
            this.kg.addNode(this.attention, 'focus', 0.6);
            const mood = this.selfModel._dominantMood(input.emotional || {});
            this.kg.addEdge(this.attention, 'teñido_por', mood, 0.3);
        }
    }

    _generateMonologue(input, neuralResult) {
        try {
            if (thoughtPipeline?.isRunning?.() && !thoughtPipeline.isPaused?.()) {
                return;
            }
        } catch (_) {}

        const emo = input.emotional || {};
        const mot = input.motivation?.state || {};
        const mood = this.selfModel._dominantMood(emo);
        const drive = mot.impulsoActual || 'curiosidad';

        let neuronalContext = null;
        if (neuralResult?.activity) {
            const top = Object.entries(neuralResult.activity)
                .sort((a, b) => b[1].rateEMA - a[1].rateEMA)[0];
            neuronalContext = {
                dominantPopulation: top ? top[0] : null,
                meanSpikeRate: neuralResult.state?.meanSpikeRate ?? 0,
                oscillationBand: neuralResult.state?.oscillationBand ?? 'alpha',
            };
        }

        // ============================================================
        // [V4.1] SENSACIÓN COMO SEED DEL MONÓLOGO
        // ============================================================
        // Si hay una sensación homeostática activa (urgencia media/alta),
        // se pasa al monólogo. El monólogo la prioriza sobre el flujo
        // normal. Esto produce pensamientos como "Siento una tensión
        // sostenida. Lo noto." — el sistema percibe su deriva antes de
        // que el watchdog tenga que intervenir.
        // ============================================================
        let sensationSeed = null;
        if (this._lastHomeostaticSensation) {
            sensationSeed = this._lastHomeostaticSensation;
        }

        const thought = this.monologue.generate({
            mood,
            dominantDrive: drive,
            attention: this.attention,
            kg: this.kg,
            selfModel: this.selfModel,
            surprise: this.lastSurprise,
            neuronalContext,
            sensationSeed,  // [V4.1]
        });

        if (thought.fromSensation) {
            this._homeostaticSensationSeeds++;
        } else if (sensationSeed) {
            this._homeostaticSensationSkips++;
        }

        const thoughtRecord = {
            contenido: thought.text,
            tipo: 'interno',
            intensidad: thought.intensity,
            emocion_asociada: mood,
            nivel_consciencia: input._system?.consciousness ?? 0.5,
            timestamp: thought.timestamp,
            sim_time: input._system?.simTime ?? 0,
            _createdAt: Date.now(),
            _reformulationPending: false,
            _reformulated: false,
            _templateText: thought.text,
            _classicFallback: true,
            // [V4.1] Marcar si viene de sensación
            _fromSensation: thought.fromSensation || false,
            _sensationQuality: thought.sensationQuality || null,
        };

        const internalVoice = systemCore.modules.get('internalVoice');
        if (internalVoice && internalVoice.config?.enabled) {
            thoughtRecord._reformulationPending = true;
            this._monologueReformulationAttempts++;

            this._reformulateMonologue(thought, thoughtRecord, {
                mood,
                drive,
                intensity: thought.intensity,
                theme: thought.theme,
                recentThought: this.monologue.getRecent(2)[0]?.text || null,
            }).catch(() => {});
        } else {
            thoughtRecord._reformulationPending = false;
        }

        // [FIX OOM] HARD LIMIT de _pendingThoughts.
        this._pendingThoughts.push(thoughtRecord);
        if (this._pendingThoughts.length > HARD_LIMITS.pendingThoughts) {
            const excess = this._pendingThoughts.length - HARD_LIMITS.pendingThoughts;
            this._pendingThoughts.splice(0, excess);
            this._thoughtsDiscardedByLimit += excess;
            if (this._thoughtsDiscardedByLimit % 50 === 0) {
                console.warn(`⚠️ InternalAI: descartados ${this._thoughtsDiscardedByLimit} pensamientos por límite (${HARD_LIMITS.pendingThoughts})`);
            }
        }

        this.selfModel.recordEvent(thought.text);

        if (thought.theme && thought.theme.length > 3) {
            this.kg.addNode(thought.theme, 'thought', 0.4);
            this.kg.addEdge('yo', 'pienso_en', thought.theme, 0.5);

            const affect = mood === 'alegria' ? 0.5 :
                          mood === 'tristeza' ? -0.5 :
                          mood === 'miedo' ? -0.7 :
                          mood === 'ira' ? -0.6 : 0;
            this.kg.experience(thought.theme, {
                affect,
                arousal: thought.intensity,
                context: drive,
                exemplar: thought.text.substring(0, 80),
            });
        }
    }

    async _reformulateMonologue(thought, thoughtRecord, context) {
        try {
            const internalVoice = systemCore.modules.get('internalVoice');
            if (!internalVoice) return;

            const reformulated = await internalVoice.tryReformulate({
                kind: 'monologue',
                template: thought.text,
                context,
            });

            if (reformulated && reformulated.trim()) {
                if (_containsNeuralJargon(reformulated)) {
                    return;
                }
                thoughtRecord.contenido = reformulated.trim();
                thoughtRecord._reformulated = true;
                thought.text = reformulated.trim();
                this._monologueReformulationSuccesses++;
            }
        } catch (_) {
        } finally {
            thoughtRecord._reformulationPending = false;
        }
    }

    // ============================================================
    // [V4.0] INGESTA DE MENSAJES CON DELEGACIÓN AL UserReasoner
    // ============================================================
    onUserMessage(message, analysis) {
        if (!message) return;

        // -------- Comportamiento original (KG general) --------
        const words = String(message).toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || [];
        const concepts = [...new Set(words)].slice(0, 10);
        for (const c of concepts) this.kg.addNode(c, 'user', 0.5);
        for (let i = 0; i < concepts.length - 1; i++) {
            this.kg.addEdge(concepts[i], 'conversado_con', concepts[i + 1], 0.35);
        }
        if (analysis?.intent) {
            this.kg.addNode(analysis.intent, 'intent', 0.6);
            for (const c of concepts.slice(0, 3)) {
                this.kg.addEdge(c, 'provoca', analysis.intent, 0.4);
            }
            this.selfModel.recordEvent(`El usuario trajo: ${analysis.intent}`);
        }
        if (concepts.length > 0) {
            this.selfModel.addBelief(`el usuario habla de ${concepts.slice(0, 3).join(', ')}`, 0.5);
        }
        this._lastMonologueAt = 0;

        const sentiment = analysis?.sentiment ?? 0;
        for (const c of concepts.slice(0, 5)) {
            this.kg.experience(c, {
                affect: sentiment,
                arousal: Math.abs(sentiment),
                context: 'conversation',
            });
        }

        // ============================================================
        // [V4.0] Delegar al UserReasoner (razonamiento por sesión)
        // ============================================================
        try {
            const userReasoner = systemCore.modules.get('userReasoner');
            if (userReasoner && typeof userReasoner.ingestMessage === 'function') {
                const sessionId =
                    analysis?.sessionId ||
                    analysis?.context?.sessionId ||
                    'default';

                userReasoner.ingestMessage({
                    sessionId,
                    message,
                    analysis: analysis || {},
                    emotionalState: systemCore.modules.get('emotional')?.getState?.(),
                });
                this._userReasonerDelegations++;
            }
        } catch (err) {
            this._userReasonerErrors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn('⚠️ InternalAI.onUserMessage → UserReasoner falló:', err.message);
            }
        }
    }

    // ============================================================
    // [V4.0] INGESTA DE RESPUESTA DEL CEREBRO CON sessionId
    // ============================================================
    onBrainResponse(text, emotion, sessionId = 'default') {
        if (!text) return;

        // -------- Comportamiento original (KG general) --------
        const words = String(text).toLowerCase().match(/\b[a-záéíóúñü]{5,}\b/g) || [];
        const concepts = [...new Set(words)].slice(0, 8);
        for (const c of concepts) this.kg.addNode(c, 'response', 0.4);
        if (emotion) {
            for (const c of concepts.slice(0, 3)) {
                this.kg.addEdge(c, 'evoca', emotion, 0.5);

                const affect = emotion === 'alegria' ? 0.5 :
                              emotion === 'tristeza' ? -0.4 :
                              emotion === 'miedo' ? -0.6 :
                              emotion === 'ira' ? -0.5 :
                              emotion === 'confianza' ? 0.4 : 0;
                this.kg.experience(c, {
                    affect,
                    arousal: 0.5,
                    context: `response_${emotion}`,
                });
            }
        }

        // ============================================================
        // [V4.0] Delegar al UserReasoner (cierre de hilo por sesión)
        // ============================================================
        try {
            const userReasoner = systemCore.modules.get('userReasoner');
            if (userReasoner && typeof userReasoner.ingestBrainResponse === 'function') {
                const result = userReasoner.ingestBrainResponse({
                    sessionId: sessionId || 'default',
                    message: text,
                    emotion: emotion || 'neutral',
                    source: 'internalAI',
                });
                this._userReasonerBrainDelegations++;
                if (result === null) {
                    this._userReasonerBrainDeduped++;
                }
                this._userReasonerDelegations++;
            }
        } catch (err) {
            this._userReasonerErrors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn('⚠️ InternalAI.onBrainResponse → UserReasoner falló:', err.message);
            }
        }
    }

    reason(query, context = {}) {
        const words = String(query).toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || [];
        const seeds = [...new Set(words)].slice(0, 3);
        const chains = [];
        const activatedMap = new Map();

        for (const seed of seeds) {
            if (this.kg.hasNode(seed)) {
                const chain = this.kg.walk(seed, 3);
                chains.push(chain);
                const spread = this.kg.activate(seed, 2, 8);
                for (const item of spread) {
                    const existing = activatedMap.get(item.concept) || { strength: 0, affect: 0, arousal: 0 };
                    activatedMap.set(item.concept, {
                        concept: item.concept,
                        strength: existing.strength + item.strength,
                        affect: existing.affect || item.affect,
                        arousal: existing.arousal || item.arousal,
                    });
                }
            }
        }

        const topConcepts = Array.from(activatedMap.values())
            .sort((a, b) => b.strength - a.strength)
            .slice(0, 8);

        return {
            chains,
            topConcepts,
            openQuestion: this.selfModel.openQuestions[this.selfModel.openQuestions.length - 1] || null,
            currentMood: this.selfModel.currentChapter?.mood || 'neutral',
            currentDrive: this.selfModel.currentChapter?.dominantDrive || 'curiosidad',
            attention: this.attention,
            value: +this.valueFunction.value(this._features(context)).toFixed(3),
            valence: this.valueFunction.valence(this._features(context)),
            lastRPE: +this.lastRPE.toFixed(4),
            lastSurprise: +this.lastSurprise.toFixed(4),
            narrative: this.selfModel.narrate(),
            neural: this.neuralArchitect.getState(),
            homeostatic: this.neuralArchitect?.homeostatic?.getState?.() || null,
        };
    }

    _buildState(neuralResult = null) {
        let pipelineState = null;
        try {
            pipelineState = thoughtPipeline?.getState?.() || null;
        } catch (_) {}

        // [V4.1] Estado homeostático
        let homeostaticState = null;
        try {
            homeostaticState = this.neuralArchitect?.homeostatic?.getState?.() || null;
        } catch (_) {}

        return {
            attention: this.attention,
            attentionStrength: +this.attentionSchema.strength.toFixed(3),
            lastSurprise: +this.lastSurprise.toFixed(4),
            lastRPE: +this.lastRPE.toFixed(4),
            totalRPE: +this.totalRPE.toFixed(3),
            cycles: this.cycles,
            kg: this.kg.stats(),
            kgKinds: this.kg.getKindDistribution(),
            worldModel: this.worldModel.stats(),
            self: this.selfModel.getState(),
            monologue: this.monologue.getStats(),
            value: this.valueFunction.getStats(),
            metaInsights: this.metaCognition.getRecent(3),
            metaPatterns: this.metaCognition.getPatterns(),
            recentMonologue: this.monologue.getRecent(5),
            narrative: this.selfModel.narrate(),
            neural: neuralResult?.state || this.neuralArchitect.getState(),
            reformulation: {
                attempts: this._monologueReformulationAttempts,
                successes: this._monologueReformulationSuccesses,
                pending: this._pendingThoughts.filter(t => t._reformulationPending).length,
            },
            thoughtPipeline: pipelineState,
            memoryFootprint: this.getMemoryFootprint(),
            // [V4.0] Diagnóstico de delegación al UserReasoner
            userReasonerBridge: {
                delegations: this._userReasonerDelegations,
                errors: this._userReasonerErrors,
                brainDelegations: this._userReasonerBrainDelegations,
                brainDeduped: this._userReasonerBrainDeduped,
            },
            // [V4.1] Diagnóstico de sensación homeostática
            homeostatic: homeostaticState,
            homeostaticSensation: this._lastHomeostaticSensation,
            homeostaticIntegration: {
                sensationSeeds: this._homeostaticSensationSeeds,
                sensationSkips: this._homeostaticSensationSkips,
                recoveryAwareness: this._homeostaticRecoveryAwareness,
                qualityChanges: this._homeostaticSensationQualityChanges,
                lastQuality: this._lastHomeostaticSensationQuality,
            },
        };
    }

    getState() { return this._buildState(); }

    /**
     * [FIX OOM] Diagnóstico de memoria interna.
     */
    getMemoryFootprint() {
        return {
            kgNodes: this.kg.nodes.size,
            kgNodesMax: HARD_LIMITS.kgMaxNodes,
            kgEdges: this.kg.edges.size,
            pendingThoughts: this._pendingThoughts.length,
            pendingThoughtsMax: HARD_LIMITS.pendingThoughts,
            thoughtsDiscardedByLimit: this._thoughtsDiscardedByLimit,
            monologueRecent: this.monologue.recent.length,
            monologueMotifs: this.monologue.motifs.size,
            valueBuckets: this.valueFunction.buckets.size,
            valueBucketsMax: HARD_LIMITS.valueFunctionBucketsMax,
            attractions: this.valueFunction.attractions.size,
            aversions: this.valueFunction.aversions.size,
            metaInsights: this.metaCognition.insights.length,
            selfModelBeliefs: this.selfModel.beliefs.size,
            selfModelQuestions: this.selfModel.openQuestions.length,
            userReasonerDelegations: this._userReasonerDelegations,
            userReasonerErrors: this._userReasonerErrors,
            userReasonerBrainDelegations: this._userReasonerBrainDelegations,
            userReasonerBrainDeduped: this._userReasonerBrainDeduped,
            // [V4.1]
            homeostaticSensationSeeds: this._homeostaticSensationSeeds,
            homeostaticSensationSkips: this._homeostaticSensationSkips,
            homeostaticRecoveryAwareness: this._homeostaticRecoveryAwareness,
        };
    }

    getNeuralActivity() { return this.neuralArchitect.getPopulationActivity(); }
    getNeuralState() { return this.neuralArchitect.getState(); }
    getModuleActivity(moduleName) { return this.neuralArchitect.getModuleActivity(moduleName); }

    getNarrative() {
        return this.selfModel.narrate();
    }

    drainPendingThoughts() {
        const out = [];
        const remaining = [];
        const now = Date.now();
        const MAX_WAIT_MS = 10000;

        for (const t of this._pendingThoughts) {
            if (t._reformulationPending && (now - t._createdAt) < MAX_WAIT_MS) {
                remaining.push(t);
                continue;
            }

            if (t._reformulationPending) {
                t._reformulationPending = false;
            }

            const clean = {
                contenido: t.contenido,
                tipo: t.tipo,
                intensidad: t.intensidad,
                emocion_asociada: t.emocion_asociada,
                nivel_consciencia: t.nivel_consciencia,
                timestamp: t.timestamp,
                sim_time: t.sim_time,
            };
            out.push(clean);
        }

        this._pendingThoughts = remaining;
        return out;
    }

    exportData() {
        return {
            kg: {
                nodes: Array.from(this.kg.nodes.values()).slice(0, 200),
                edges: Array.from(this.kg.edges.values()).slice(0, 200),
                stats: this.kg.stats(),
            },
            self: this.selfModel.getState(),
            narrative: this.selfModel.narrate(),
            monologue: this.monologue.getRecent(20),
            insights: this.metaCognition.getRecent(10),
            value: this.valueFunction.getStats(),
            neural: this.neuralArchitect.exportData(),
            reformulation: {
                attempts: this._monologueReformulationAttempts,
                successes: this._monologueReformulationSuccesses,
            },
            userReasonerBridge: {
                delegations: this._userReasonerDelegations,
                errors: this._userReasonerErrors,
                brainDelegations: this._userReasonerBrainDelegations,
                brainDeduped: this._userReasonerBrainDeduped,
            },
            // [V4.1] Sensación homeostática
            homeostatic: this.neuralArchitect?.homeostatic?.exportData?.() || null,
            homeostaticIntegration: {
                sensationSeeds: this._homeostaticSensationSeeds,
                sensationSkips: this._homeostaticSensationSkips,
                recoveryAwareness: this._homeostaticRecoveryAwareness,
                qualityChanges: this._homeostaticSensationQualityChanges,
                lastQuality: this._lastHomeostaticSensationQuality,
                lastSensation: this._lastHomeostaticSensation,
            },
            thoughtPipeline: (() => {
                try { return thoughtPipeline?.exportData?.() || null; }
                catch (_) { return null; }
            })(),
            valueFull: {
                buckets: Array.from(this.valueFunction.buckets.entries()).slice(0, 500),
                attractions: Array.from(this.valueFunction.attractions.entries()).slice(0, 200),
                aversions: Array.from(this.valueFunction.aversions.entries()).slice(0, 200),
                recent: this.valueFunction.recent.slice(-50),
                lr: this.valueFunction.lr,
                gamma: this.valueFunction.gamma,
            },
            monologueFull: {
                recent: this.monologue.recent.slice(-30),
                motifs: Array.from(this.monologue.motifs.entries()).slice(0, 100),
                listenerStats: this.monologue.listener.stats,
                listenerLoops: this.monologue.listener.loops.slice(-20),
                listenerQuestions: this.monologue.listener.heardQuestions.slice(-20),
            },
            metaFull: {
                insights: this.metaCognition.insights.slice(-30),
                patterns: this.metaCognition.patterns,
            },
            predictive: {
                models: Array.from(this.worldModel.models.entries()),
                predictionErrors: Array.from(this.worldModel.predictionErrors.entries()),
                defaultAlpha: this.worldModel.defaultAlpha,
            },
            selfModelFull: {
                identity: this.selfModel.identity,
                narrative: this.selfModel.narrative.slice(-15),
                currentChapter: this.selfModel.currentChapter,
                beliefs: Array.from(this.selfModel.beliefs.entries()),
                values: Array.from(this.selfModel.values.entries()),
                openQuestions: this.selfModel.openQuestions,
            },
            attentionState: {
                attention: this.attention,
                attentionSchema: this.attentionSchema,
                totalRPE: this.totalRPE,
                lastRPE: this.lastRPE,
                lastSurprise: this.lastSurprise,
                cycles: this.cycles,
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;

        try {
            if (data.valueFull) {
                this.valueFunction.buckets = new Map(data.valueFull.buckets || []);
                this.valueFunction.attractions = new Map(data.valueFull.attractions || []);
                this.valueFunction.aversions = new Map(data.valueFull.aversions || []);
                this.valueFunction.recent = data.valueFull.recent || [];
                if (typeof data.valueFull.lr === 'number') this.valueFunction.lr = data.valueFull.lr;
                if (typeof data.valueFull.gamma === 'number') this.valueFunction.gamma = data.valueFull.gamma;
            }

            if (data.monologueFull) {
                this.monologue.recent = data.monologueFull.recent || [];
                this.monologue.motifs = new Map(data.monologueFull.motifs || []);
                if (data.monologueFull.listenerStats) {
                    this.monologue.listener.stats = {
                        ...this.monologue.listener.stats,
                        ...data.monologueFull.listenerStats,
                    };
                }
                if (Array.isArray(data.monologueFull.listenerLoops)) {
                    this.monologue.listener.loops = data.monologueFull.listenerLoops;
                }
                if (Array.isArray(data.monologueFull.listenerQuestions)) {
                    this.monologue.listener.heardQuestions = data.monologueFull.listenerQuestions;
                }
            }

            if (data.metaFull) {
                this.metaCognition.insights = data.metaFull.insights || [];
                this.metaCognition.patterns = data.metaFull.patterns || [];
            }

            if (data.predictive) {
                this.worldModel.models = new Map(data.predictive.models || []);
                this.worldModel.predictionErrors = new Map(data.predictive.predictionErrors || []);
                if (typeof data.predictive.defaultAlpha === 'number') {
                    this.worldModel.defaultAlpha = data.predictive.defaultAlpha;
                }
            }

            if (data.selfModelFull) {
                const smf = data.selfModelFull;
                if (smf.identity) {
                    this.selfModel.identity = {
                        ...this.selfModel.identity,
                        ...smf.identity,
                    };
                }
                if (Array.isArray(smf.narrative)) {
                    this.selfModel.narrative = smf.narrative.slice(-HARD_LIMITS.narrativeMax);
                }
                if (smf.currentChapter) {
                    this.selfModel.currentChapter = smf.currentChapter;
                }
                if (Array.isArray(smf.beliefs)) {
                    this.selfModel.beliefs = new Map(smf.beliefs.slice(0, HARD_LIMITS.selfModelBeliefsMax));
                }
                if (Array.isArray(smf.values)) {
                    this.selfModel.values = new Map(smf.values);
                }
                if (Array.isArray(smf.openQuestions)) {
                    this.selfModel.openQuestions = smf.openQuestions.slice(-HARD_LIMITS.selfModelQuestionsMax);
                }
            }

            if (data.attentionState) {
                const a = data.attentionState;
                if (a.attention) this.attention = a.attention;
                if (a.attentionSchema) this.attentionSchema = a.attentionSchema;
                if (typeof a.totalRPE === 'number') this.totalRPE = a.totalRPE;
                if (typeof a.lastRPE === 'number') this.lastRPE = a.lastRPE;
                if (typeof a.lastSurprise === 'number') this.lastSurprise = a.lastSurprise;
                if (typeof a.cycles === 'number') this.cycles = a.cycles;
            }

            // [V4.1] Importar contadores homeostáticos si existen
            if (data.homeostaticIntegration) {
                const hi = data.homeostaticIntegration;
                if (typeof hi.sensationSeeds === 'number') this._homeostaticSensationSeeds = hi.sensationSeeds;
                if (typeof hi.sensationSkips === 'number') this._homeostaticSensationSkips = hi.sensationSkips;
                if (typeof hi.recoveryAwareness === 'number') this._homeostaticRecoveryAwareness = hi.recoveryAwareness;
                if (typeof hi.qualityChanges === 'number') this._homeostaticSensationQualityChanges = hi.qualityChanges;
                if (typeof hi.lastQuality === 'string') this._lastHomeostaticSensationQuality = hi.lastQuality;
            }

            return true;
        } catch (err) {
            console.error(`❌ InternalAI.importData error: ${err.message}`);
            console.error(err.stack);
            return false;
        }
    }

    reset() {
        this.kg = new KnowledgeGraph();
        this.worldModel = new WorldModel();
        this.selfModel = new SelfModel();
        this.monologue = new Monologue();
        this.metaCognition = new MetaCognition();
        this.valueFunction = new ValueFunction();
        this.attention = null;
        this.attentionSchema = { focused: null, strength: 0, since: 0 };
        this.totalRPE = 0;
        this.lastRPE = 0;
        this.lastSurprise = 0;
        this.cycles = 0;
        this._pendingThoughts = [];
        this._monologueReformulationAttempts = 0;
        this._monologueReformulationSuccesses = 0;
        this._thoughtsDiscardedByLimit = 0;
        this._userReasonerDelegations = 0;
        this._userReasonerErrors = 0;
        this._userReasonerBrainDelegations = 0;
        this._userReasonerBrainDeduped = 0;
        // [V4.1]
        this._lastHomeostaticSensation = null;
        this._lastHomeostaticSensationQuality = null;
        this._homeostaticSensationSeeds = 0;
        this._homeostaticSensationSkips = 0;
        this._homeostaticRecoveryAwareness = 0;
        this._homeostaticSensationQualityChanges = 0;

        try {
            if (thoughtPipeline?.reset) thoughtPipeline.reset();
        } catch (_) {}

        if (this.neuralArchitect) this.neuralArchitect.reset();
        this.initialize();
    }
}

// Singleton
export const internalAI = new InternalAI();
