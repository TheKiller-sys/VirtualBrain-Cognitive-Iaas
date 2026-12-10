// src/modules/MemorySystem.js
// V5.4 — MemorySystem con FUENTES INTERNAS DE MEMORIA (P0.2 / Fix 4.2).
//
// CAMBIOS V5.4 (Fix 4.2 — fuentes internas de memoria):
//   - [FIX 4.2] `_consumeEnvironmentalEvents()` ya NO solo consume
//     eventos de `input.environment.eventos`. Ahora consume TAMBIÉN:
//       · **Fuente 2 — Iniciativa**: cuando `initiative.recent` tiene
//         un item <60s y no es el mismo que ya se ingirió, se añade a
//         working memory como `[Yo dije] <texto>`. Esto da al cerebro
//         memoria de SUS PROPIAS salidas.
//       · **Fuente 3 — Deliberación**: cuando `reasoningCoordinator.lastDeliberation`
//         tiene <60s y no es el mismo traceId que el último ingerido,
//         se añade como `[Deliberé] <mode> → <conclusionType>`.
//     Antes: episódica SOLO crecía con eventos de entorno, que nunca
//     llegan en producción. Resultado: `episodica: 0` durante días.
//   - [FIX] Nuevos campos `_lastIngestedInitiativeId` y
//     `_lastIngestedTraceId`. Inicializados a null en constructor.
//     Resetean en `reset()`.
//   - [FIX] El dedupe por ID (no por contenido) evita ingerir dos
//     veces la misma iniciativa si `update()` se llama más rápido que
//     el ciclo de iniciativa.
//
// CAMBIOS V5.3 (conservados): consolidación acelerada + forceConsolidate.
// CAMBIOS V5.2 (conservados): persistencia COMPLETA, integración SAL, tuning.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// MEMORY GRAPH
// ============================================================
class MemoryGraph {
    constructor() {
        this.nodes = new Map();
        this.edges = new Map();
        this._nextId = 1;
    }

    get maxNodes() { return tuning('memorySystem.graphMaxNodes', 5000); }

    add(memory, type) {
        const id = `mem_${this._nextId++}`;
        this.nodes.set(id, { memory, type, addedAt: Date.now(), activation: 0 });
        this.edges.set(id, new Set());

        const related = this._findRelated(memory);
        for (const [relId, weight] of related) this._connect(id, relId, weight);

        this._pruneIfNeeded();
        return id;
    }

    _findRelated(memory) {
        const concepts = this._extractConcepts(memory.contenido);
        if (concepts.size === 0) return [];
        const scores = new Map();
        const minScore = tuning('memorySystem.graphMinRelatedScore', 0.2);
        for (const [id, node] of this.nodes) {
            const nodeConcepts = this._extractConcepts(node.memory.contenido);
            let shared = 0;
            for (const c of concepts) if (nodeConcepts.has(c)) shared++;
            if (shared > 0) {
                const score = shared / Math.max(concepts.size, nodeConcepts.size);
                if (score > minScore) scores.set(id, score);
            }
        }
        return Array.from(scores.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5);
    }

    _connect(a, b, weight) {
        if (!this.edges.has(a) || !this.edges.has(b)) return;
        this.edges.get(a).add(b);
        this.edges.get(b).add(a);
        const nodeA = this.nodes.get(a);
        if (nodeA) nodeA.connections = (nodeA.connections || 0) + 1;
        const nodeB = this.nodes.get(b);
        if (nodeB) nodeB.connections = (nodeB.connections || 0) + 1;
    }

    activate(id, depth = 2) {
        const activation = new Map();
        const queue = [{ id, strength: 1.0, depth: 0 }];
        const visited = new Set();
        while (queue.length > 0) {
            const { id: currentId, strength, depth: d } = queue.shift();
            if (visited.has(currentId) || d > depth) continue;
            visited.add(currentId);
            activation.set(currentId, Math.max(activation.get(currentId) || 0, strength));
            const neighbors = this.edges.get(currentId) || new Set();
            for (const neighbor of neighbors) {
                queue.push({ id: neighbor, strength: strength * 0.7, depth: d + 1 });
            }
        }
        return activation;
    }

    recallAssociated(concept, limit = 10) {
        const matches = [];
        for (const [id, node] of this.nodes) {
            const concepts = this._extractConcepts(node.memory.contenido);
            if (concepts.has(concept)) matches.push({ id, node });
        }
        const combined = new Map();
        for (const { id } of matches) {
            const activation = this.activate(id, 2);
            for (const [actId, strength] of activation) {
                combined.set(actId, (combined.get(actId) || 0) + strength);
            }
        }
        return Array.from(combined.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([id, strength]) => ({
                id,
                memory: this.nodes.get(id)?.memory,
                activation: strength,
            }));
    }

    getCentrality(id) {
        const neighbors = this.edges.get(id);
        if (!neighbors || neighbors.size === 0) return 0;
        let maxDegree = 1;
        for (const s of this.edges.values()) if (s.size > maxDegree) maxDegree = s.size;
        return neighbors.size / maxDegree;
    }

    remove(id) {
        const node = this.nodes.get(id);
        if (!node) return null;
        this.nodes.delete(id);
        const neighbors = this.edges.get(id) || new Set();
        for (const neighbor of neighbors) {
            const neighborEdges = this.edges.get(neighbor);
            if (neighborEdges) neighborEdges.delete(id);
        }
        this.edges.delete(id);
        return node.memory;
    }

    _pruneIfNeeded() {
        if (this.nodes.size <= this.maxNodes) return;
        const scored = Array.from(this.nodes.entries()).map(([id, node]) => {
            const centrality = this.getCentrality(id);
            const age = Date.now() - node.addedAt;
            const importance = node.memory.importancia || 0.5;
            const score = centrality * 0.5 + importance * 0.4 - (age / 1e12) * 0.1;
            return { id, score };
        }).sort((a, b) => a.score - b.score);
        const pruneRatio = tuning('memorySystem.graphPruneRatio', 0.1);
        const toRemove = scored.slice(0, Math.floor(this.maxNodes * pruneRatio));
        for (const { id } of toRemove) this.remove(id);
    }

    _extractConcepts(text) {
        if (typeof text !== 'string') return new Set();
        const words = text.toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || [];
        return new Set(words);
    }

    getStats() {
        return {
            nodes: this.nodes.size,
            edges: this.edges.size,
            avgDegree: this.nodes.size > 0
                ? Array.from(this.edges.values()).reduce((s, e) => s + e.size, 0) / this.nodes.size
                : 0,
        };
    }

    export() {
        return {
            nextId: this._nextId,
            nodes: Array.from(this.nodes.entries()).map(([id, n]) => [
                id,
                {
                    memory: n.memory,
                    type: n.type,
                    addedAt: n.addedAt,
                    activation: n.activation,
                    connections: n.connections || 0,
                }
            ]),
            edges: Array.from(this.edges.entries()).map(([id, set]) => [id, Array.from(set)]),
        };
    }

    import(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (typeof data.nextId === 'number') this._nextId = data.nextId;
            if (Array.isArray(data.nodes)) {
                this.nodes = new Map(data.nodes);
            }
            if (Array.isArray(data.edges)) {
                this.edges = new Map(data.edges.map(([id, arr]) => [id, new Set(arr)]));
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.nodes.clear();
        this.edges.clear();
        this._nextId = 1;
    }
}

// ============================================================
// FORGETTING CONTEXT
// ============================================================
class ForgettingContext {
    constructor() { this.history = []; }

    get maxHistory() {
        return tuning('memorySystem.forgettingContextMaxHistory', 100);
    }

    current() {
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const cog = systemCore.modules.get('cognitive')?.getState?.() || {};
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};

        const cortisol = (bio.cortisol ?? 0) / 100;
        const carga = (cog.carga ?? 0) / 100;
        const ansiedad = (emo.ansiedad ?? 0) / 100;

        const cortisolMod = tuning('memorySystem.forgettingCortisolModifier', 0.3);
        const loadMod = tuning('memorySystem.forgettingLoadModifier', 0.2);
        const ansiedadMod = tuning('memorySystem.forgettingAnxietyModifier', 0.1);
        const minMod = tuning('memorySystem.forgettingMinModifier', 0.3);

        const highCortisol = tuning('memorySystem.forgettingHighCortisolThreshold', 0.7);
        const highLoad = tuning('memorySystem.forgettingHighLoadThreshold', 0.7);
        const highAnxiety = tuning('memorySystem.forgettingHighAnxietyThreshold', 0.7);

        const ctx = {
            cortisol, carga, ansiedad,
            retentionModifier: Math.max(minMod, 1 - cortisol * cortisolMod - carga * loadMod - ansiedad * ansiedadMod),
            reason: cortisol > highCortisol ? 'high_cortisol'
                  : carga > highLoad ? 'high_load'
                  : ansiedad > highAnxiety ? 'high_anxiety' : 'normal',
            at: Date.now(),
        };
        this.history.push(ctx);
        if (this.history.length > this.maxHistory) this.history.shift();
        return ctx;
    }

    export() {
        return { history: this.history.slice(-50) };
    }

    import(data) {
        if (data && Array.isArray(data.history)) {
            this.history = data.history.slice(-this.maxHistory);
        }
    }

    reset() {
        this.history = [];
    }
}

// ============================================================
// MEMORY ENRICHER
// ============================================================
class MemoryEnricher {
    constructor(kg) { this.kg = kg; }

    enrich(memory) {
        const concepts = this._extractConcepts(memory.contenido);
        const related = new Set();
        if (this.kg) {
            for (const c of concepts) {
                if (this.kg.hasNode(c)) {
                    for (const n of this.kg.neighbors(c, 3)) {
                        const minWeight = tuning('memorySystem.enricherMinNeighborWeight', 0.5);
                        if (n.weight > minWeight) related.add(n.concept);
                    }
                }
            }
        }
        const maxRelated = tuning('memorySystem.enricherMaxRelated', 10);
        memory._associatedConcepts = [...related].slice(0, maxRelated);

        memory._consolidationContexts = memory._consolidationContexts || [];
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};
        memory._consolidationContexts.push({
            at: Date.now(),
            cortisol: bio.cortisol,
            alegria: emo.alegria,
            ansiedad: emo.ansiedad,
        });
        const maxContexts = tuning('memorySystem.enricherMaxContexts', 5);
        if (memory._consolidationContexts.length > maxContexts) {
            memory._consolidationContexts.shift();
        }
        return memory;
    }

    _extractConcepts(text) {
        if (typeof text !== 'string') return new Set();
        return new Set(text.toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || []);
    }

    setKG(kg) { this.kg = kg; }
}

// ============================================================
// PRUNING SUMMARIZER
// ============================================================
class PruningSummarizer {
    constructor() { this.summaries = []; }

    get maxSummaries() {
        return tuning('memorySystem.summarizerMaxSummaries', 20);
    }

    summarize(removed, reason) {
        if (removed.length === 0) return null;
        const concepts = new Set();
        const emotions = new Set();
        for (const m of removed) {
            for (const c of (m._associatedConcepts || [])) concepts.add(c);
            if (m.contexto?.emotional?.emotion) emotions.add(m.contexto.emotional.emotion);
        }
        const maxConcepts = tuning('memorySystem.summarizerMaxConcepts', 20);
        const maxTopImportance = tuning('memorySystem.summarizerTopImportance', 5);
        const summary = {
            at: Date.now(),
            count: removed.length,
            reason: reason || 'pruning',
            concepts: [...concepts].slice(0, maxConcepts),
            emotions: [...emotions],
            timeRange: {
                earliest: Math.min(...removed.map(m => m.timestampConsolidacion || Date.now())),
                latest: Math.max(...removed.map(m => m.timestampConsolidacion || Date.now())),
            },
            topImportance: removed
                .sort((a, b) => (b.importancia || 0) - (a.importancia || 0))
                .slice(0, maxTopImportance)
                .map(m => ({
                    contenido: typeof m.contenido === 'string'
                        ? m.contenido.substring(0, 100) : null,
                    importancia: m.importancia,
                })),
        };
        this.summaries.push(summary);
        if (this.summaries.length > this.maxSummaries) {
            this.summaries.shift();
        }
        systemCore.dispatchEvent('memory_pruned', {
            count: removed.length,
            reason: reason || 'pruning',
        });
        return summary;
    }

    getRecent(limit = 5) { return this.summaries.slice(-limit); }

    export() { return { summaries: this.summaries.slice(-10) }; }
    import(data) {
        if (data && Array.isArray(data.summaries)) {
            this.summaries = data.summaries.slice(-this.maxSummaries);
        }
    }
    reset() { this.summaries = []; }
}

// ============================================================
// MEMORY SYSTEM V5.4
// ============================================================
export class MemorySystem {
    constructor() {
        this.state = {};
        this.config = {};
        this.memories = {
            episodica: [],
            semantica: new Map(),
            procedural: new Map(),
            working: [],
            emocional: [],
            espacial: new Map(),
            social: new Map(),
            motor: new Map(),
        };
        this.consolidationQueue = [];
        this.eventListeners = [];
        this.lastUpdateTime = 0;
        this.memoryProfile = {};
        this.parametros = {};

        this._pendingMemories = [];
        this._pendingSkills = [];

        this._pendingEmocional = [];
        this._pendingEspacial = [];
        this._pendingSocial = [];
        this._pendingMotor = [];
        this._pendingSemantica = [];

        this._lastFlushAt = 0;
        this._lastForgetAt = 0;
        this._lastEnvEventTimestamp = 0;
        this._lastConsolidationQueueAt = 0;

        this.memoryGraph = new MemoryGraph();
        this.forgettingContext = new ForgettingContext();
        this.enricher = null;
        this.summarizer = new PruningSummarizer();

        this._forgottenMemories = [];
        this._pruningSummaries = [];

        this._restoredCounts = {
            episodica: 0, semantica: 0, procedural: 0,
            emocional: 0, espacial: 0, social: 0, motor: 0,
        };

        // ============================================================
        // [FIX 4.2] Dedupe de fuentes internas
        // ============================================================
        // Estos IDs marcan el último item ingerido de cada fuente
        // interna. Evita que `update()` ingiera el mismo item varias
        // veces si se llama más rápido que el ciclo de origen.
        // ============================================================
        this._lastIngestedInitiativeId = null;
        this._lastIngestedTraceId = null;

        this.metrics = {
            totalConsolidated: 0,
            totalRetrieved: 0,
            salNotified: 0,
            salErrors: 0,
            symbolicSearches: 0,
            totalItemsEnteredWorking: 0,
            totalItemsConsolidatedFromWorking: 0,
            totalItemsDroppedInOverflow: 0,
            totalForceAged: 0,
            totalOverflowDirect: 0,
            totalForceConsolidated: 0,
            // [FIX 4.2]
            totalFromInitiative: 0,
            totalFromDeliberation: 0,
            totalFromEnvironment: 0,
        };
    }

    get _flushIntervalMs() { return tuning('memorySystem.flushIntervalMs', 15000); }
    get _maxPendingPerType() { return tuning('memorySystem.maxPendingPerType', 200); }
    get _forgetIntervalMs() { return tuning('memorySystem.forgetIntervalMs', 10000); }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        this.setupMemoryProfile();
        this.initializeState();

        const kg = systemCore.internalAI?.kg || null;
        this.enricher = new MemoryEnricher(kg);

        await this._restoreFromDatabase();

        systemCore.logSystem(
            '🧠 MemorySystem V5.4 inicializado ' +
            '(consolidación acelerada + forceConsolidate + fuentes internas)'
        );
    }

    async _restoreFromDatabase() {
        if (!systemCore.database?.isInitialized) {
            systemCore.logSystem('⚠️ Sin DB. Memoria arranca vacía.', 'warning');
            return;
        }
        const db = systemCore.database;

        try {
            const epiLimit = tuning('memorySystem.restoreEpisodicLimit', 500);
            const epiRows = await db.getEpisodicMemories?.(epiLimit) || [];
            for (const row of epiRows) {
                let contexto = {};
                try { contexto = row.contexto ? JSON.parse(row.contexto) : {}; }
                catch (_) {}
                this.memories.episodica.push({
                    contenido: row.contenido,
                    contexto,
                    fuerza: row.fuerza,
                    importancia: row.importancia,
                    emocion_asociada: row.emocion_asociada,
                    consolidado: row.consolidada === 1,
                    accesos: row.accesos || 0,
                    ultimoAcceso: row.ultimo_acceso,
                    timestampConsolidacion: row.timestamp,
                    _restored: true,
                });
                this._restoredCounts.episodica++;
            }

            const semLimit = tuning('memorySystem.restoreSemanticLimit', 2000);
            const semRows = await db.getSemanticMemories?.(semLimit) || [];
            for (const row of semRows) {
                this.memories.semantica.set(row.concepto, {
                    concepto: row.concepto,
                    significado: row.significado,
                    fuerza: row.fuerza,
                    contextos: row.contextos,
                    ultimaActualizacion: row.ultima_actualizacion,
                });
                this._restoredCounts.semantica++;
            }

            const procLimit = tuning('memorySystem.restoreProceduralLimit', 500);
            const procRows = await db.getProceduralMemories?.(procLimit) || [];
            for (const row of procRows) {
                this.memories.procedural.set(row.habilidad, {
                    habilidad: row.habilidad,
                    nivel: row.nivel,
                    practicas: row.practicas,
                    eficiencia: row.eficiencia,
                    complejidad: row.complejidad,
                    importancia: row.importancia,
                    ultimaPractica: row.ultima_practica,
                });
                this._restoredCounts.procedural++;
            }

            const emocLimit = tuning('memorySystem.restoreEmotionalLimit', 500);
            const emocRows = await db.getEmotionalMemories?.(emocLimit) || [];
            for (const row of emocRows) {
                this.memories.emocional.push({
                    key: row.contenido,
                    contenido: row.contenido,
                    emocion: row.emocion,
                    intensidad: row.intensidad,
                    importancia: row.importancia,
                    ultimoAcceso: row.ultimo_acceso,
                });
                this._restoredCounts.emocional++;
            }

            const espLimit = tuning('memorySystem.restoreSpatialLimit', 500);
            const espRows = await db.getSpatialMemories?.(espLimit) || [];
            for (const row of espRows) {
                this.memories.espacial.set(row.ubicacion, {
                    ubicacion: row.ubicacion,
                    coordenadas_x: row.coordenadas_x,
                    coordenadas_y: row.coordenadas_y,
                    coordenadas_z: row.coordenadas_z,
                    precision: row.precision,
                    importancia: row.importancia,
                    ultimoAcceso: row.ultimo_acceso,
                });
                this._restoredCounts.espacial++;
            }

            const socLimit = tuning('memorySystem.restoreSocialLimit', 500);
            const socRows = await db.getSocialMemories?.(socLimit) || [];
            for (const row of socRows) {
                this.memories.social.set(row.entidad, {
                    entidad: row.entidad,
                    relacion: row.relacion,
                    confianza: row.confianza,
                    conexion: row.conexion,
                    interacciones: row.interacciones,
                    ultimaInteraccion: row.ultima_interaccion,
                });
                this._restoredCounts.social++;
            }

            const motLimit = tuning('memorySystem.restoreMotorLimit', 500);
            const motRows = await db.getMotorMemories?.(motLimit) || [];
            for (const row of motRows) {
                this.memories.motor.set(row.habilidad, {
                    habilidad: row.habilidad,
                    nivel: row.nivel,
                    practicas: row.practicas,
                    precision: row.precision,
                    fluidez: row.fluidez,
                    importancia: row.importancia,
                    ultimoAcceso: row.ultimo_acceso,
                });
                this._restoredCounts.motor++;
            }

            const total = Object.values(this._restoredCounts).reduce((s, v) => s + v, 0);
            if (total > 0) {
                systemCore.logSystem(`💾 Memoria restaurada: ${JSON.stringify(this._restoredCounts)} (total ${total})`);
            } else {
                systemCore.logSystem('📭 Sin memoria previa en DB. Arrancando en blanco.');
            }
        } catch (err) {
            systemCore.logSystem(`Error restaurando memoria: ${err.message}`, 'warning');
        }
    }

    setupMemoryProfile() {
        const g = this.config?.genotipo || 'humano';
        const profiles = {
            humano:      { retentionRate: 1.0, retrievalSpeed: 1.0, learningEfficiency: 1.0, workingMemory: 1.0, consolidationEfficiency: 1.0, semanticMemory: 1.0, episodicMemory: 1.0, spatialMemory: 1.0, socialMemory: 1.0, motorMemory: 1.0 },
            resiliente:  { retentionRate: 1.2, retrievalSpeed: 1.1, learningEfficiency: 1.3, workingMemory: 1.1, consolidationEfficiency: 1.2, semanticMemory: 1.2, episodicMemory: 1.2, socialMemory: 1.1, motorMemory: 1.1 },
            vulnerable:  { retentionRate: 0.7, retrievalSpeed: 0.8, learningEfficiency: 0.6, workingMemory: 0.8, consolidationEfficiency: 0.7, semanticMemory: 0.8, episodicMemory: 0.8, socialMemory: 0.8, motorMemory: 0.8 },
            audaz:       { retentionRate: 1.0, retrievalSpeed: 1.3, learningEfficiency: 1.1, workingMemory: 1.2, consolidationEfficiency: 1.0, episodicMemory: 1.3, motorMemory: 1.4 },
            intelectual: { retentionRate: 1.5, retrievalSpeed: 1.4, learningEfficiency: 1.6, workingMemory: 1.3, consolidationEfficiency: 1.5, semanticMemory: 1.5, episodicMemory: 1.3, motorMemory: 0.9 },
            social:      { retentionRate: 1.1, retrievalSpeed: 1.2, learningEfficiency: 1.2, workingMemory: 1.1, consolidationEfficiency: 1.1, semanticMemory: 1.1, socialMemory: 1.6, episodicMemory: 1.1 },
        };
        this.memoryProfile = profiles[g] || profiles.humano;
    }

    initializeState() {
        this.state = {
            capacidadRetencion: 80, velocidadRecuperacion: 75, capacidadTrabajo: 70,
            consolidacion: 65, codificacion: 70, almacenamiento: 75, recuperacion: 72,
            reconocimiento: 68, memoriaEpisodica: 75, memoriaSemantica: 80,
            memoriaProcedural: 70, memoriaEspacial: 65, memoriaSocial: 60,
            interferencia: 20, olvido: 15, confianzaMemoria: 70,
            consolidacionEficiencia: 70, retrievalEficiencia: 80,
            aprendizajeActivo: 50, memoriaEmocional: 65, asociacion: 60,
        };

        this.parametros = {
            retencion: tuning('memorySystem.retention', 0.95) * this.memoryProfile.retentionRate,
            consolidacion: tuning('memorySystem.consolidation', 0.35) * this.memoryProfile.consolidationEfficiency,
            olvido: tuning('memorySystem.forgetting', 0.018),
            interferencia: tuning('memorySystem.interference', 0.04),
            capacidadTrabajo: tuning('memorySystem.workingCapacity', 7) * this.memoryProfile.workingMemory,
            retrievalSpeed: tuning('memorySystem.retrievalSpeed', 1.0) * this.memoryProfile.retrievalSpeed,
        };

        if (!this.memories || !this.memories.episodica) {
            this.memories = {
                episodica: [], semantica: new Map(), procedural: new Map(),
                working: [], emocional: [], espacial: new Map(),
                social: new Map(), motor: new Map(),
            };
        }

        this.consolidationQueue = [];
        this._pendingMemories = [];
        this._pendingSkills = [];
        this._pendingEmocional = [];
        this._pendingEspacial = [];
        this._pendingSocial = [];
        this._pendingMotor = [];
        this._pendingSemantica = [];
        this._lastForgetAt = 0;
        this._lastEnvEventTimestamp = 0;
        this._lastConsolidationQueueAt = 0;
        this._lastFlushAt = 0;
        // [FIX 4.2]
        this._lastIngestedInitiativeId = null;
        this._lastIngestedTraceId = null;
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'memory', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ mem listener:', err); }
        }
    }

    update(input, deltaTime) {
        this.lastUpdateTime = systemCore.systemTime;
        if (!input || !input.biochemical || !input.cognitive) return this.getState();

        this._consumeEnvironmentalEvents(input);
        this.processWorkingMemory(input, deltaTime);
        this.consolidateMemories(deltaTime);
        this.updateMemoryCapacities(input, deltaTime);
        this.manageInterference(deltaTime);
        this.applyMemoryHomeostasis(deltaTime);

        this._flushPending();

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        this.processConsolidationQueue(slowDelta);
        this.applyForgettingProcess(slowDelta);
        this.strengthenAssociations(slowDelta);
        this.strengthenAccessedMemories(slowDelta);
    }

    _flushPending() {
        const now = Date.now();
        if (now - this._lastFlushAt < this._flushIntervalMs) return;
        this._lastFlushAt = now;

        const hasAny = this._pendingMemories.length > 0 ||
                       this._pendingSkills.length > 0 ||
                       this._pendingEmocional.length > 0 ||
                       this._pendingEspacial.length > 0 ||
                       this._pendingSocial.length > 0 ||
                       this._pendingMotor.length > 0 ||
                       this._pendingSemantica.length > 0;

        if (!hasAny) return;
        if (!systemCore.database?.isInitialized) return;

        const bundle = {
            episodica: this._pendingMemories.splice(0),
            procedural: this._pendingSkills.splice(0),
            emocional: this._pendingEmocional.splice(0),
            espacial: this._pendingEspacial.splice(0),
            social: this._pendingSocial.splice(0),
            motor: this._pendingMotor.splice(0),
            semantica: this._pendingSemantica.splice(0),
        };

        systemCore.queuePersistence('memory-bundle', async () => {
            const db = systemCore.database;
            if (!db?.isInitialized) return;

            try {
                if (typeof db.saveMemoryBundle === 'function') {
                    await db.saveMemoryBundle(bundle);
                } else {
                    for (const m of bundle.episodica) {
                        try { await db.saveMemory(m); } catch (_) {}
                    }
                    for (const s of bundle.procedural) {
                        try { await db.saveSkill(s); } catch (_) {}
                    }
                    for (const m of bundle.emocional) {
                        try { await db.saveEmotionalMemory?.(m); } catch (_) {}
                    }
                    for (const m of bundle.espacial) {
                        try { await db.saveSpatialMemory?.(m); } catch (_) {}
                    }
                    for (const m of bundle.social) {
                        try { await db.saveSocialMemory?.(m); } catch (_) {}
                    }
                    for (const m of bundle.motor) {
                        try { await db.saveMotorMemory?.(m); } catch (_) {}
                    }
                }
            } catch (err) {
                systemCore.logSystem(`Error en flush memoria: ${err.message}`, 'warning');
            }
        });
    }

    _pushPending(arr, item, maxCap = null) {
        arr.push(item);
        const cap = maxCap ?? this._maxPendingPerType;
        if (arr.length > cap) arr.splice(0, arr.length - cap);
    }

    // ============================================================
    // [FIX 4.2] FUENTES INTERNAS DE MEMORIA
    // ============================================================
    /**
     * Antes: solo consumía `input.environment.eventos`. Esa fuente
     * casi nunca tiene items en producción (0 en 40h), así que la
     * episódica nunca crecía.
     *
     * Ahora:
     *   1. Environment events (mantenido, por si llegan).
     *   2. **Iniciativa**: lo que YO dije, si tiene <60s y no es
     *      el mismo que ya ingerí (dedupe por ID).
     *   3. **Deliberación**: el resultado de mi último razonamiento
     *      deliberativo, si tiene <60s y no es el mismo traceId.
     */
    _consumeEnvironmentalEvents(input) {
        // -------- FUENTE 1: Environment events --------
        const eventos = input.environment?.eventos || input.environmental?.eventos || [];
        if (Array.isArray(eventos) && eventos.length > 0) {
            for (const ev of eventos) {
                const ts = ev.timestamp || 0;
                if (ts <= this._lastEnvEventTimestamp) continue;
                const texto = typeof ev === 'string' ? ev : (ev.texto || String(ev));
                const severidad = typeof ev === 'object' ? (ev.severidad || 0) : 0;
                this.addToWorkingMemory(texto, {
                    biochemical: input.biochemical,
                    emotional: input.emotional,
                    cognitive: input.cognitive,
                    severidad,
                });
                this.metrics.totalFromEnvironment++;
            }
            const lastTs = eventos[eventos.length - 1]?.timestamp || 0;
            if (lastTs > this._lastEnvEventTimestamp) this._lastEnvEventTimestamp = lastTs;
        }

        // ============================================================
        // [FIX 4.2] FUENTE 2 — INICIATIVA (lo que YO dije)
        // ============================================================
        // Cuando InitiativeSystem emite una iniciativa, la guarda en
        // `initiative.recent`. Este bloque la ingiere a working memory
        // como "[Yo dije] <texto>". Dedupe por ID, no por contenido,
        // para no re-ingerir en cada update().
        // ============================================================
        try {
            const initiative = input.initiative;
            if (initiative?.recent?.length > 0) {
                const last = initiative.recent[initiative.recent.length - 1];
                const age = Date.now() - (last.timestamp || 0);
                if (age < 60000 && last.id && last.id !== this._lastIngestedInitiativeId) {
                    this._lastIngestedInitiativeId = last.id;
                    const text = String(last.text || '').substring(0, 300);
                    if (text.length >= 5) {
                        this.addToWorkingMemory(`[Yo dije] ${text}`, {
                            biochemical: input.biochemical,
                            emotional: input.emotional,
                            cognitive: input.cognitive,
                            severidad: 0.4,
                        });
                        this.metrics.totalFromInitiative++;
                    }
                }
            }
        } catch (_) {}

        // ============================================================
        // [FIX 4.2] FUENTE 3 — DELIBERACIÓN (lo que PENSÉ)
        // ============================================================
        // Cuando ReasoningCoordinator termina una deliberación, la
        // guarda en `_lastDeliberation`. Este bloque la ingiere como
        // "[Deliberé] <mode> → <conclusionType>". Dedupe por traceId.
        // ============================================================
        try {
            const reasoning = input.reasoningCoordinator;
            const last = reasoning?.lastDeliberation;
            if (last) {
                const age = Date.now() - (last.at || 0);
                if (age < 60000 && last.traceId && last.traceId !== this._lastIngestedTraceId) {
                    this._lastIngestedTraceId = last.traceId;
                    const mode = last.mode || 'unknown';
                    const conclusionType = last.conclusionType || last.conclusion?.type || 'unknown';
                    const confidence = typeof last.confidence === 'number'
                        ? last.confidence.toFixed(2)
                        : '?';
                    const summary = `[Deliberé] ${mode} → ${conclusionType} (confianza ${confidence})`;
                    this.addToWorkingMemory(summary.substring(0, 300), {
                        biochemical: input.biochemical,
                        emotional: input.emotional,
                        cognitive: input.cognitive,
                        severidad: 0.5,
                    });
                    this.metrics.totalFromDeliberation++;
                }
            }
        } catch (_) {}
    }

    // ============================================================
    // processWorkingMemory con OVERFLOW DIRECTO
    // ============================================================
    processWorkingMemory(input, dt) {
        const cog = input.cognitive || {};
        const workingCapacity = this.parametros.capacidadTrabajo * ((cog.memoriaTrabajo || 70) / 100);

        if (this.memories.working.length > workingCapacity) {
            const overflow = Math.ceil(this.memories.working.length - workingCapacity);
            const toConsolidate = this.memories.working.splice(0, overflow);

            for (const m of toConsolidate) {
                if (m._consolidated) continue;

                if (m.fuerza > tuning('memorySystem.overflowDirectThreshold', 0.2)) {
                    try {
                        m._consolidated = true;
                        this.consolidateToLongTerm(m);
                        this.metrics.totalOverflowDirect++;
                        this.metrics.totalItemsConsolidatedFromWorking++;
                    } catch (_) {}
                    continue;
                }

                if (m.fuerza > tuning('memorySystem.overflowQueueThreshold', 0.15) && !m._queued) {
                    m._queued = true;
                    this.consolidationQueue.push(m);
                } else if (!m._queued) {
                    this.metrics.totalItemsDroppedInOverflow++;
                }
            }
        }

        const retention = this.parametros.retencion;
        const minFuerza = tuning('memorySystem.workingMinStrength', 0.03);

        this.memories.working = this.memories.working.filter(m => {
            m.fuerza *= (1 - 0.08 * dt * (1 - retention));
            m.age = (m.age || 0) + dt;
            return m.fuerza > minFuerza;
        });
    }

    addToWorkingMemory(evento, context) {
        const entry = {
            contenido: String(evento),
            contexto: {
                biochemical: this._snapshot(context.biochemical),
                emotional: this._snapshot(context.emotional),
                cognitive: this._snapshot(context.cognitive),
                severidad: context.severidad || 0,
                wallTime: Date.now(),
            },
            fuerza: this.calculateInitialStrength(context),
            tipo: this.classifyMemory(evento),
            acceso: 0,
            age: 0,
            asociaciones: [],
            _queued: false,
            _consolidated: false,
            _addedAt: Date.now(),
        };

        this.memories.working.push(entry);
        this.metrics.totalItemsEnteredWorking++;

        const autoConsolidateThreshold = tuning('memorySystem.autoConsolidateThreshold', 0.5);
        if (entry.fuerza > autoConsolidateThreshold && !entry._queued) {
            entry._queued = true;
            this.consolidationQueue.push(entry);
        }

        this.emitEvent('memory_added', {
            tipo: entry.tipo,
            fuerza: entry.fuerza,
            contenido: entry.contenido.substring(0, 60),
        });
    }

    _snapshot(obj) {
        if (!obj) return {};
        const out = {};
        let count = 0;
        const maxFields = tuning('memorySystem.snapshotMaxFields', 15);
        for (const k of Object.keys(obj)) {
            if (count++ > maxFields) break;
            const v = obj[k];
            if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out[k] = v;
        }
        return out;
    }

    calculateInitialStrength(context) {
        let s = 0.6;
        s *= this.calculateEmotionalImpact(context.emotional);
        const atencion = context.cognitive?.atencion ?? 50;
        s *= 0.4 + (atencion / 100) * 0.6;
        const alegria = context.emotional?.alegria ?? 20;
        s *= 0.5 + Math.min(1, alegria / 200);
        const sev = context.severidad ?? 0;
        s *= 1 + sev * 0.5;
        return Math.min(1.0, s);
    }

    calculateEmotionalImpact(emo) {
        if (!emo) return 1.0;
        const intense = ['miedo', 'ira', 'alegria', 'sorpresa'];
        const val = intense.reduce((max, e) => Math.max(max, emo[e] || 0), 0);
        return 1 + (val / 100) * 0.6;
    }

    classifyMemory(evento) {
        if (typeof evento !== 'string') return 'general';
        const l = evento.toLowerCase();
        if (l.includes('peligro') || l.includes('amenaza') || l.includes('miedo')) return 'amenaza';
        if (l.includes('recompensa') || l.includes('éxito') || l.includes('alegria') || l.includes('felicidad')) return 'recompensa';
        if (l.includes('social') || l.includes('conexión') || l.includes('interaccion')) return 'social';
        if (l.includes('aprend') || l.includes('habilidad')) return 'aprendizaje';
        if (l.includes('espacio') || l.includes('lugar') || l.includes('territorio')) return 'espacial';
        if (l.includes('motor') || l.includes('movimiento')) return 'motor';
        if (l.includes('emocional') || l.includes('sentimiento')) return 'emocional';
        if (l.includes('tormenta') || l.includes('temporal') || l.includes('clima')) return 'climatico';
        if (l.includes('[yo dije]')) return 'iniciativa';
        if (l.includes('[deliberé]')) return 'deliberacion';
        return 'general';
    }

    consolidateMemories(dt) {
        const forceAgeSec = tuning('memorySystem.workingMaxAgeSec', 20);

        for (let i = this.memories.working.length - 1; i >= 0; i--) {
            const m = this.memories.working[i];
            if (m._consolidated) {
                this.memories.working.splice(i, 1);
                continue;
            }

            const prob = m.fuerza * this.parametros.consolidacion * dt;
            const age = m.age || 0;

            if (Math.random() < prob || age > forceAgeSec) {
                try {
                    m._consolidated = true;
                    this.consolidateToLongTerm(m);
                    this.memories.working.splice(i, 1);
                    this.metrics.totalItemsConsolidatedFromWorking++;
                    if (age > forceAgeSec) this.metrics.totalForceAged++;
                } catch (_) {}
            }
        }
    }

    processConsolidationQueue(dt) {
        if (this.consolidationQueue.length === 0) return;

        this.consolidationQueue = this.consolidationQueue.filter(m => !m._consolidated);
        if (this.consolidationQueue.length === 0) return;

        const processed = [];

        const maxQueueIterations = tuning('memorySystem.consolidationQueueMaxIterations', 5);
        const queueFuerzaGain = tuning('memorySystem.consolidationQueueStrengthGain', 0.08);
        const queueFuerzaThreshold = tuning('memorySystem.consolidationQueueStrengthThreshold', 0.75);
        const maxQueueLength = tuning('memorySystem.consolidationQueueMaxLength', 50);

        for (let i = 0; i < this.consolidationQueue.length; i++) {
            const m = this.consolidationQueue[i];
            if (m._consolidated) {
                processed.push(i);
                continue;
            }

            const pc = m.processedCount || 0;
            if (pc < maxQueueIterations) {
                m.processedCount = pc + 1;
                m.fuerza = Math.min(1, m.fuerza + queueFuerzaGain * dt);
                if (this.enricher) this.enricher.enrich(m);
            }
            if (m.fuerza > queueFuerzaThreshold || m.processedCount >= maxQueueIterations) {
                try {
                    m._consolidated = true;
                    this.consolidateToLongTerm(m);
                    this.metrics.totalItemsConsolidatedFromWorking++;
                } catch (_) {}
                processed.push(i);
            }
        }
        for (let i = processed.length - 1; i >= 0; i--) {
            this.consolidationQueue.splice(processed[i], 1);
        }
        if (this.consolidationQueue.length > maxQueueLength) {
            this.consolidationQueue = this.consolidationQueue.slice(-30);
        }
    }

    forceConsolidate(count = 5) {
        let consolidated = 0;

        while (this.consolidationQueue.length > 0 && consolidated < count) {
            const m = this.consolidationQueue.shift();
            if (!m || m._consolidated) continue;
            try {
                m._consolidated = true;
                this.consolidateToLongTerm(m);
                this.metrics.totalItemsConsolidatedFromWorking++;
                this.metrics.totalForceConsolidated++;
                consolidated++;
            } catch (_) {}
        }

        if (consolidated < count && this.memories.working.length > 0) {
            const sorted = [...this.memories.working]
                .filter(m => !m._consolidated)
                .sort((a, b) => (b.age || 0) - (a.age || 0));

            const remaining = count - consolidated;
            const toConsolidate = sorted.slice(0, remaining);

            for (const m of toConsolidate) {
                const idx = this.memories.working.indexOf(m);
                if (idx >= 0) this.memories.working.splice(idx, 1);
                try {
                    m._consolidated = true;
                    this.consolidateToLongTerm(m);
                    this.metrics.totalItemsConsolidatedFromWorking++;
                    this.metrics.totalForceConsolidated++;
                    consolidated++;
                } catch (_) {}
            }
        }

        return consolidated;
    }

    consolidateToLongTerm(memory) {
        if (memory._consolidated && memory.timestampConsolidacion) return;

        const now = Date.now();
        memory._consolidated = true;

        const ltm = {
            ...memory,
            consolidado: true,
            timestampConsolidacion: now,
            fuerzaConsolidada: memory.fuerza,
            accesos: 0,
            ultimoAcceso: now,
            importancia: this.calculateImportance(memory),
            _associatedConcepts: memory._associatedConcepts || [],
            _consolidationContexts: memory._consolidationContexts || [],
        };

        const graphId = this.memoryGraph.add(ltm, memory.tipo);
        ltm._graphId = graphId;

        const emocionAsociada = memory.contexto?.emotional?.emotion
            || memory.contexto?.emotional?.dominante
            || 'neutral';

        const maxContentLength = tuning('memorySystem.maxContentPersistLength', 500);
        const maxContextLength = tuning('memorySystem.maxContextPersistLength', 1000);

        this._pushPending(this._pendingMemories, {
            contenido: typeof memory.contenido === 'string'
                ? memory.contenido.substring(0, maxContentLength)
                : JSON.stringify(memory.contenido).substring(0, maxContentLength),
            contexto: JSON.stringify(memory.contexto || {}).substring(0, maxContextLength),
            fuerza: memory.fuerza,
            importancia: ltm.importancia,
            emocion_asociada: emocionAsociada,
            consolidada: true,
            timestamp: now,
            sim_time: systemCore.systemTime,
        });

        switch (memory.tipo) {
            case 'aprendizaje':
                this.consolidateProceduralMemory(ltm);
                break;
            case 'espacial':
                this.consolidateSpatialMemory(ltm);
                break;
            case 'emocional':
                this.consolidateEmotionalMemory(ltm);
                break;
            case 'social':
                this.consolidateSocialMemory(ltm);
                break;
            case 'motor':
                this.consolidateMotorMemory(ltm);
                break;
            default:
                break;
        }

        const maxEpisodic = tuning('memorySystem.maxEpisodicMemories', 2000);
        this.memories.episodica.push(ltm);
        if (this.memories.episodica.length > maxEpisodic) {
            this._pruneEpisodic(maxEpisodic);
        }

        this.updateSemanticMemory(ltm);

        if (emocionAsociada && emocionAsociada !== 'neutral') {
            const maxEmocContent = tuning('memorySystem.maxEmotionalContentLength', 300);
            this._pushPending(this._pendingEmocional, {
                contenido: typeof memory.contenido === 'string'
                    ? memory.contenido.substring(0, maxEmocContent)
                    : 'memoria_sin_texto',
                emocion: emocionAsociada,
                intensidad: memory.fuerza,
                importancia: ltm.importancia,
                timestamp: now,
                sim_time: systemCore.systemTime,
            });
            this.consolidateEmotionalMemory(ltm);
        }

        this.metrics.totalConsolidated++;
        this._notifySAL(ltm);

        this.emitEvent('memory_consolidated', {
            tipo: memory.tipo,
            fuerza: memory.fuerza,
            importancia: ltm.importancia,
            contenido: String(memory.contenido).substring(0, 60),
        });
    }

    _notifySAL(memory) {
        try {
            const sal = systemCore.modules.get('SAL');
            if (sal?.onMemoryConsolidated) {
                const result = sal.onMemoryConsolidated(memory);
                this.metrics.salNotified++;
                if (result && typeof result.catch === 'function') {
                    result.catch(() => {
                        this.metrics.salErrors++;
                    });
                }
            }
        } catch (err) {
            this.metrics.salErrors++;
        }
    }

    calculateImportance(memory) {
        let imp = memory.fuerza * 0.5;
        if (memory.tipo === 'amenaza') imp += 0.3;
        if (memory.tipo === 'recompensa') imp += 0.2;
        if (memory.tipo === 'social') imp += 0.15;
        const highStrengthThreshold = tuning('memorySystem.highStrengthImportanceThreshold', 0.8);
        if (memory.fuerza > highStrengthThreshold) imp += 0.2;
        const sev = memory.contexto?.severidad || 0;
        imp += sev * 0.15;
        return Math.min(1, imp);
    }

    consolidateProceduralMemory(memory) {
        const maxKeyLength = tuning('memorySystem.proceduralKeyMaxLength', 50);
        const key = String(memory.contenido).substring(0, maxKeyLength).toLowerCase().replace(/\s+/g, '_');
        const existing = this.memories.procedural.get(key);
        const efficiencyGain = tuning('memorySystem.proceduralEfficiencyGain', 0.04);

        if (!existing) {
            this.memories.procedural.set(key, {
                habilidad: memory.contenido,
                nivel: memory.fuerza * 100,
                practicas: 1,
                eficiencia: memory.fuerza,
                complejidad: 0.5,
                importancia: memory.importancia,
            });
        } else {
            existing.nivel = (existing.nivel * existing.practicas + memory.fuerza * 100) / (existing.practicas + 1);
            existing.practicas++;
            existing.eficiencia = Math.min(1.0, existing.eficiencia + efficiencyGain);
            existing.importancia = Math.max(existing.importancia, memory.importancia);
        }
        const skill = this.memories.procedural.get(key);
        this._pushPending(this._pendingSkills, {
            habilidad: key,
            nivel: skill.nivel,
            practicas: skill.practicas,
            eficiencia: skill.eficiencia,
            complejidad: 5,
            importancia: memory.importancia,
            timestamp: Date.now(),
            sim_time: systemCore.systemTime,
        });
    }

    consolidateSpatialMemory(memory) {
        const maxKeyLength = tuning('memorySystem.spatialKeyMaxLength', 100);
        const key = String(memory.contenido).toLowerCase().replace(/\s+/g, '_').substring(0, maxKeyLength);
        const existing = this.memories.espacial.get(key);
        if (!existing) {
            this.memories.espacial.set(key, {
                ubicacion: memory.contenido,
                precision: memory.fuerza,
                ultimoAcceso: Date.now(),
                importancia: memory.importancia,
            });
        } else {
            existing.precision = Math.min(1, (existing.precision + memory.fuerza) / 2);
            existing.importancia = Math.max(existing.importancia, memory.importancia);
            existing.ultimoAcceso = Date.now();
        }
        const esp = this.memories.espacial.get(key);
        this._pushPending(this._pendingEspacial, {
            ubicacion: esp.ubicacion,
            coordenadas_x: esp.coordenadas_x ?? 0,
            coordenadas_y: esp.coordenadas_y ?? 0,
            coordenadas_z: esp.coordenadas_z ?? 0,
            precision: esp.precision,
            importancia: esp.importancia,
        });
    }

    consolidateEmotionalMemory(memory) {
        const maxKeyLength = tuning('memorySystem.emotionalKeyMaxLength', 30);
        const key = String(memory.contenido).substring(0, maxKeyLength).toLowerCase().replace(/\s+/g, '_');
        const existing = this.memories.emocional.find(m => m.key === key);
        if (!existing) {
            this.memories.emocional.push({
                key,
                contenido: memory.contenido,
                emocion: memory.contexto?.emotional?.emotion || 'neutral',
                intensidad: memory.fuerza,
                importancia: memory.importancia,
                ultimoAcceso: Date.now(),
            });
        } else {
            existing.intensidad = (existing.intensidad + memory.fuerza) / 2;
            existing.importancia = Math.max(existing.importancia, memory.importancia);
            existing.ultimoAcceso = Date.now();
        }
        const maxEmotional = tuning('memorySystem.maxEmotionalMemories', 500);
        const keepEmotional = tuning('memorySystem.keepEmotionalOnPrune', 400);
        if (this.memories.emocional.length > maxEmotional) {
            this.memories.emocional.sort((a, b) => b.importancia - a.importancia);
            this.memories.emocional = this.memories.emocional.slice(0, keepEmotional);
        }
    }

    consolidateSocialMemory(memory) {
        const maxKeyLength = tuning('memorySystem.socialKeyMaxLength', 100);
        const key = String(memory.contenido).toLowerCase().substring(0, maxKeyLength);
        const existing = this.memories.social.get(key);
        if (!existing) {
            this.memories.social.set(key, {
                entidad: key,
                relacion: 'conocido',
                confianza: memory.fuerza,
                conexion: memory.fuerza * 0.8,
                interacciones: 1,
                ultimaInteraccion: Date.now(),
            });
        } else {
            existing.interacciones++;
            existing.confianza = Math.min(1, (existing.confianza + memory.fuerza) / 2);
            existing.conexion = Math.min(1, (existing.conexion + memory.fuerza * 0.8) / 2);
            existing.ultimaInteraccion = Date.now();
        }
        const soc = this.memories.social.get(key);
        this._pushPending(this._pendingSocial, {
            entidad: soc.entidad,
            relacion: soc.relacion,
            confianza: soc.confianza,
            conexion: soc.conexion,
        });
    }

    consolidateMotorMemory(memory) {
        const maxKeyLength = tuning('memorySystem.motorKeyMaxLength', 100);
        const key = String(memory.contenido).toLowerCase().replace(/\s+/g, '_').substring(0, maxKeyLength);
        const existing = this.memories.motor.get(key);
        const precisionGain = tuning('memorySystem.motorPrecisionGain', 0.04);
        const fluidezGain = tuning('memorySystem.motorFluidezGain', 0.03);

        if (!existing) {
            this.memories.motor.set(key, {
                habilidad: memory.contenido,
                nivel: memory.fuerza * 100,
                practicas: 1,
                precision: memory.fuerza,
                fluidez: memory.fuerza * 0.8,
                importancia: memory.importancia,
            });
        } else {
            existing.nivel = (existing.nivel * existing.practicas + memory.fuerza * 100) / (existing.practicas + 1);
            existing.practicas++;
            existing.precision = Math.min(1, existing.precision + precisionGain);
            existing.fluidez = Math.min(1, existing.fluidez + fluidezGain);
        }
        const mot = this.memories.motor.get(key);
        this._pushPending(this._pendingMotor, {
            habilidad: mot.habilidad,
            nivel: mot.nivel,
            practicas: mot.practicas,
            precision: mot.precision,
            fluidez: mot.fluidez,
            importancia: mot.importancia,
        });
    }

    updateSemanticMemory(memory) {
        const contenido = memory.contenido;
        const minLength = tuning('memorySystem.semanticMinContentLength', 10);
        if (typeof contenido !== 'string' || contenido.length < minLength) return;
        const words = contenido.toLowerCase().split(/\s+/);
        const minWordLength = tuning('memorySystem.semanticMinWordLength', 3);
        const fuerzaGain = tuning('memorySystem.semanticStrengthGain', 0.02);

        for (const w of words) {
            if (w.length > minWordLength) {
                const existing = this.memories.semantica.get(w);
                if (!existing) {
                    this.memories.semantica.set(w, {
                        concepto: w, fuerza: 0.3, contextos: 1,
                        ultimaActualizacion: Date.now(),
                    });
                } else {
                    existing.fuerza = Math.min(1, existing.fuerza + fuerzaGain);
                    existing.contextos++;
                    existing.ultimaActualizacion = Date.now();
                }
            }
        }
        const recentConceptsCount = tuning('memorySystem.semanticRecentConceptsCount', 10);
        const recentConcepts = words
            .filter(w => w.length > minWordLength)
            .slice(0, recentConceptsCount)
            .map(w => this.memories.semantica.get(w))
            .filter(Boolean);
        for (const c of recentConcepts) {
            this._pushPending(this._pendingSemantica, {
                concepto: c.concepto,
                significado: c.significado || '',
                fuerza: c.fuerza,
                contextos: c.contextos,
                ultima_actualizacion: c.ultimaActualizacion,
            });
        }

        const maxSemantic = tuning('memorySystem.maxSemanticMemories', 3000);
        const keepSemantic = tuning('memorySystem.keepSemanticOnPrune', 2000);
        if (this.memories.semantica.size > maxSemantic) {
            const sorted = Array.from(this.memories.semantica.entries())
                .sort((a, b) => b[1].fuerza - a[1].fuerza)
                .slice(0, keepSemantic);
            this.memories.semantica = new Map(sorted);
        }
    }

    strengthenAccessedMemories(dt) {
        const accessGain = tuning('memorySystem.accessStrengthGain', 0.08);
        for (const m of this.memories.episodica) {
            if (m.acceso > 0) {
                m.fuerzaConsolidada = Math.min(1.0,
                    (m.fuerzaConsolidada || 0) + m.acceso * accessGain * dt * this.parametros.retencion);
                m.acceso = 0;
            }
        }
    }

    strengthenAssociations(dt) {
        const assocGain = tuning('memorySystem.associationGain', 0.05);
        this.state.asociacion = Math.min(100, (this.state.asociacion || 0) + assocGain * dt);
    }

    applyForgettingProcess(dt) {
        const now = Date.now();
        if (now - this._lastForgetAt < this._forgetIntervalMs) return;
        this._lastForgetAt = now;

        const context = this.forgettingContext.current();

        const workingForgetRate = tuning('memorySystem.workingForgetRate', 0.02);
        const workingMinStrength = tuning('memorySystem.workingMinStrength', 0.03);

        this.memories.working = this.memories.working.filter(m => {
            m.fuerza *= (1 - workingForgetRate * dt);
            return m.fuerza > workingMinStrength;
        });

        const survivors = [];
        const forgotten = [];

        for (const m of this.memories.episodica) {
            const score = this._computeSurvivalScore(m, context, now);
            if (Math.random() < score) {
                survivors.push(m);
            } else {
                forgotten.push(m);
                if (m._graphId) this.memoryGraph.remove(m._graphId);
            }
        }

        if (forgotten.length > 0) {
            this._registerForgotten(forgotten, context.reason);
            this.memories.episodica = survivors;
        }
    }

    _computeSurvivalScore(m, context, now) {
        const t = now - (m.timestampConsolidacion || now);
        const days = t / 86400000;
        let survival = Math.exp(-this.parametros.olvido * days);
        survival *= 1 + (m.importancia || 0) * 0.5;
        const lastAccess = m.ultimoAcceso || m.timestampConsolidacion || now;
        const daysSinceAccess = (now - lastAccess) / 86400000;
        const usageBoost = Math.exp(-0.1 * daysSinceAccess);
        survival *= 1 + usageBoost * 1.5;
        const accessCount = m.accesos || 0;
        survival *= 1 + Math.log2(accessCount + 1) * 0.3;
        if (m._graphId) {
            const centrality = this.memoryGraph.getCentrality(m._graphId);
            survival *= 1 + centrality * 2;
        }
        survival *= context.retentionModifier;
        return Math.max(0, Math.min(1, survival));
    }

    _registerForgotten(forgotten, reason) {
        const maxKept = tuning('memorySystem.forgottenMaxKept', 100);
        const maxItemsPerRecord = tuning('memorySystem.forgottenMaxItemsPerRecord', 10);
        const maxContentLength = tuning('memorySystem.forgottenMaxContentLength', 200);
        const massForgetThreshold = tuning('memorySystem.massForgetThreshold', 3);

        this._forgottenMemories.push({
            count: forgotten.length, reason,
            items: forgotten.slice(0, maxItemsPerRecord).map(m => ({
                contenido: typeof m.contenido === 'string'
                    ? m.contenido.substring(0, maxContentLength) : null,
                timestampConsolidacion: m.timestampConsolidacion,
                importancia: m.importancia,
            })),
            at: Date.now(),
        });
        if (this._forgottenMemories.length > maxKept) this._forgottenMemories.shift();
        if (forgotten.length > massForgetThreshold) {
            this.emitEvent('mass_forgetting', {
                count: forgotten.length, reason, at: Date.now(),
            });
        }
    }

    _pruneEpisodic(limit) {
        if (this.memories.episodica.length <= limit) return;
        const scored = this.memories.episodica.map(m => {
            const importance = m.importancia || 0.5;
            const strength = m.fuerzaConsolidada || m.fuerza || 0.5;
            const centrality = m._graphId ? this.memoryGraph.getCentrality(m._graphId) : 0;
            const usage = Math.log2((m.accesos || 0) + 1) * 0.1;
            const score = importance * 0.3 + strength * 0.3 + centrality * 0.3 + usage * 0.1;
            return { memory: m, score };
        });
        scored.sort((a, b) => b.score - a.score);
        const keep = new Set(scored.slice(0, limit).map(s => s.memory));
        const removed = this.memories.episodica.filter(m => !keep.has(m));
        if (removed.length > 0) {
            const summary = this.summarizer.summarize(removed, 'graph_pruning');
            if (summary) {
                this._pruningSummaries.push(summary);
                if (this._pruningSummaries.length > this.summarizer.maxSummaries) {
                    this._pruningSummaries.shift();
                }
            }
            for (const m of removed) {
                if (m._graphId) this.memoryGraph.remove(m._graphId);
            }
        }
        this.memories.episodica = scored.slice(0, limit).map(s => s.memory);
    }

    retrieveMemory(query, context) {
        this.metrics.totalRetrieved++;

        const results = {
            episodica: this.searchEpisodicMemory(query, context),
            semantica: this.searchSemanticMemory(query),
            procedural: this.searchProceduralMemory(query),
        };

        const symbolic = this._searchSymbolic(query);
        if (symbolic.length > 0) {
            results.simbolica = symbolic;
        }

        const confidence = this.calculateRetrievalConfidence(results, context);
        this.recordMemoryAccess(results);

        return {
            memories: results,
            confidence,
            totalMatches: Object.values(results).flat().length,
            retrievalTime: this.calculateRetrievalTime(),
        };
    }

    _searchSymbolic(query) {
        try {
            const sal = systemCore.modules.get('SAL');
            if (!sal?.findSymbol) return [];
            const tokens = String(query).toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || [];
            const results = [];
            const maxTokens = tuning('memorySystem.symbolicSearchMaxTokens', 5);
            const maxGroundings = tuning('memorySystem.symbolicSearchMaxGroundings', 5);
            for (const token of tokens.slice(0, maxTokens)) {
                const symbol = sal.findSymbol(token);
                if (symbol) {
                    this.metrics.symbolicSearches++;
                    results.push({
                        symbol: symbol.toJSON(),
                        grounding: sal.groundingOf(symbol).slice(0, maxGroundings),
                    });
                }
            }
            return results;
        } catch (_) {
            return [];
        }
    }

    searchEpisodicMemory(query, context) {
        if (!context) context = {};
        const currentMood = this._currentMoodContext(context);
        const weights = tuning('memorySystem.episodicSearchWeights', {
            text: 0.4, context: 0.3, strength: 0.15, centrality: 0.1, access: 0.1,
        });
        const minScore = tuning('memorySystem.episodicSearchMinScore', 0.15);
        const minTextMatch = tuning('memorySystem.episodicSearchMinTextMatch', 0.15);
        const maxResults = tuning('memorySystem.episodicSearchMaxResults', 5);

        const scored = this.memories.episodica.map(m => {
            const textMatch = this.memoryContentMatch(m.contenido, query);
            const contextMatch = this._contextSimilarity(m, currentMood);
            const strength = m.fuerzaConsolidada || m.fuerza || 0.5;
            const accessBoost = Math.log2((m.accesos || 0) + 1) * 0.1;
            const centrality = m._graphId ? this.memoryGraph.getCentrality(m._graphId) : 0;
            const score = textMatch * weights.text
                + contextMatch * weights.context
                + strength * weights.strength
                + centrality * weights.centrality
                + accessBoost * weights.access;
            return { memory: m, score, textMatch };
        });
        return scored
            .filter(s => s.score > minScore && s.textMatch > minTextMatch)
            .sort((a, b) => b.score - a.score)
            .slice(0, maxResults)
            .map(s => s.memory);
    }

    _currentMoodContext(context) {
        const emo = context.emotionalState || context.emotional || {};
        const bio = context.biochemical || {};
        return {
            valencia: (emo.alegria ?? 20) - (emo.tristeza ?? 10),
            arousal: (emo.ansiedad ?? 20) + (emo.miedo ?? 5),
            cortisol: bio.cortisol ?? 0,
            dopamina: bio.dopamina ?? 50,
        };
    }

    _contextSimilarity(memory, currentMood) {
        if (!memory._consolidationContexts || memory._consolidationContexts.length === 0) return 0.5;
        const last = memory._consolidationContexts[memory._consolidationContexts.length - 1];
        if (!last) return 0.5;
        const cortisolDist = Math.abs((last.cortisol ?? 0) - (currentMood.cortisol ?? 0)) / 100;
        const alegriaDist = Math.abs((last.alegria ?? 20) - (currentMood.valencia ?? 20)) / 100;
        const ansiedadDist = Math.abs((last.ansiedad ?? 20) - (currentMood.arousal ?? 20)) / 100;
        return Math.max(0, 1 - (cortisolDist + alegriaDist + ansiedadDist) / 3);
    }

    searchSemanticMemory(query) {
        const queryStr = String(query).toLowerCase();
        const words = queryStr.split(/\s+/);
        const results = [];
        const minScore = tuning('memorySystem.semanticSearchMinScore', 0.3);
        const maxResults = tuning('memorySystem.semanticSearchMaxResults', 5);

        for (const [concept, v] of this.memories.semantica) {
            const c = concept.toLowerCase();
            let score = 0;
            for (const w of words) if (c.includes(w)) score += 1 / words.length;
            if (score > minScore) results.push({ concepto: concept, fuerza: v.fuerza, match: score });
        }
        return results.sort((a, b) => b.fuerza - a.fuerza).slice(0, maxResults);
    }

    searchProceduralMemory(query) {
        const queryStr = String(query).toLowerCase();
        const results = [];
        const maxResults = tuning('memorySystem.proceduralSearchMaxResults', 5);
        for (const [key, skill] of this.memories.procedural) {
            if (key.toLowerCase().includes(queryStr)) {
                results.push({ habilidad: skill.habilidad, nivel: skill.nivel, eficiencia: skill.eficiencia });
            }
        }
        return results.slice(0, maxResults);
    }

    memoryContentMatch(contenido, query) {
        const c = String(contenido).toLowerCase();
        const q = String(query).toLowerCase();
        if (c.includes(q)) return 1.0;
        const qw = q.split(/\s+/);
        const cw = c.split(/\s+/);
        let matches = 0;
        for (const w of qw) if (cw.some(x => x.includes(w))) matches++;
        return matches / Math.max(1, qw.length);
    }

    calculateRetrievalConfidence(results, context) {
        let total = 0, count = 0;
        for (const mems of Object.values(results)) {
            if (!Array.isArray(mems)) continue;
            for (const m of mems) {
                let c = m.fuerzaConsolidada || m.fuerza || 0.5;
                c *= (this.state.confianzaMemoria || 0) / 100;
                c *= (this.state.retrievalEficiencia || 0) / 100;
                total += c;
                count++;
            }
        }
        return count > 0 ? total / count : 0;
    }

    calculateRetrievalTime() {
        const baseMs = tuning('memorySystem.retrievalBaseMs', 100);
        return baseMs / (this.parametros.retrievalSpeed || 1.0)
            / Math.max(0.1, (this.state.retrievalEficiencia || 0) / 100);
    }

    recordMemoryAccess(results) {
        const now = Date.now();
        for (const mems of Object.values(results)) {
            if (!Array.isArray(mems)) continue;
            for (const m of mems) {
                if (m.acceso !== undefined) m.acceso++;
                if (m.ultimoAcceso !== undefined) m.ultimoAcceso = now;
            }
        }
    }

    learnSkill(skill, context, success) {
        const rate = this.calculateLearningRate(context);
        const successGain = success ? 1.0 : 0.3;
        const gain = rate * successGain;
        const baseStrength = tuning('memorySystem.learningBaseStrength', 0.6);
        const memory = {
            contenido: skill,
            fuerza: Math.min(1, baseStrength + gain),
            contexto: context,
            tipo: 'aprendizaje',
            importancia: success
                ? tuning('memorySystem.learningSuccessImportance', 0.8)
                : tuning('memorySystem.learningFailureImportance', 0.3),
            _consolidated: false,
            _queued: false,
        };
        this.consolidateToLongTerm(memory);

        if (systemCore.database?.isInitialized) {
            const prevLevel = this.getSkillLevel(skill) - gain * 100;
            systemCore.database.saveLearningEvent({
                habilidad: skill,
                nivel_anterior: Math.max(0, prevLevel),
                nivel_nuevo: this.getSkillLevel(skill),
                ganancia: gain * 100,
                metodo: context?.metodo || 'interacción',
                exito: success,
                sim_time: systemCore.systemTime,
            }).catch(() => {});
        }

        return { skill, strengthGain: gain, newLevel: this.getSkillLevel(skill) };
    }

    calculateLearningRate(context) {
        const baseRate = tuning('memorySystem.learningBaseRate', 0.12);
        const base = baseRate * this.memoryProfile.learningEfficiency;
        const f = {
            a: ((context.cognitive?.atencion ?? 50) / 100),
            m: ((context.biochemical?.dopamina ?? 50) / 100),
            e: 1 - ((context.biochemical?.cortisol ?? 0) / 200),
            en: ((context.biochemical?.energia ?? 50) / 100),
        };
        return base * Object.values(f).reduce((p, x) => p * x, 1);
    }

    getSkillLevel(skill) {
        const maxKeyLength = tuning('memorySystem.proceduralKeyMaxLength', 50);
        const key = String(skill).substring(0, maxKeyLength).toLowerCase().replace(/\s+/g, '_');
        return this.memories.procedural.get(key)?.nivel || 0;
    }

    updateMemoryCapacities(input, dt) {
        const bio = input.biochemical || {};
        const cog = input.cognitive || {};
        const mod = {
            oxigeno: (bio.oxigeno ?? 50) / 100,
            energia: (bio.energia ?? 50) / 100,
            atencion: (cog.atencion ?? 50) / 100,
            estres: 1 - ((bio.cortisol ?? 0) / 150),
            dopamina: (bio.dopamina ?? 50) / 100,
            serotonina: (bio.serotonina ?? 50) / 100,
        };
        const mf = Object.values(mod).reduce((p, f) => p * f, 1);
        for (const cap of [
            'capacidadRetencion', 'velocidadRecuperacion', 'capacidadTrabajo',
            'codificacion', 'almacenamiento', 'recuperacion', 'reconocimiento',
            'confianzaMemoria', 'retrievalEficiencia', 'aprendizajeActivo',
        ]) {
            if (this.state[cap] === undefined) continue;
            const base = this.getBaseCapacity(cap);
            this.state[cap] = Math.max(0, Math.min(100, base * (0.4 + mf * 0.6)));
        }
        this.state.interferencia = (cog.carga ?? 0) * 0.4;
        this.state.olvido = ((bio.cortisol ?? 0) + (cog.fatiga ?? 0)) * 0.08;
        const confidenceRecovery = tuning('memorySystem.confidenceRecoveryRate', 1.5);
        this.state.confianzaMemoria = Math.min(100, this.state.confianzaMemoria + confidenceRecovery * dt);
    }

    getBaseCapacity(cap) {
        const base = {
            capacidadRetencion: 80, velocidadRecuperacion: 75, capacidadTrabajo: 70,
            codificacion: 70, almacenamiento: 75, recuperacion: 72,
            reconocimiento: 68, confianzaMemoria: 70, retrievalEficiencia: 80,
            aprendizajeActivo: 50,
        };
        return base[cap] || 50;
    }

    manageInterference(dt) {
        const eff = (this.state.interferencia || 0) / 100;
        const interferencePenalty = tuning('memorySystem.interferencePenalty', 4);
        const interferenceDecay = tuning('memorySystem.interferenceDecay', 2.5);
        const confidenceRecovery = tuning('memorySystem.confidenceRecoveryRate', 1.5);

        this.state.confianzaMemoria -= eff * interferencePenalty * dt;
        this.state.interferencia = Math.max(0, this.state.interferencia - interferenceDecay * dt);
        this.state.confianzaMemoria = Math.min(100, this.state.confianzaMemoria + confidenceRecovery * dt);
    }

    applyMemoryHomeostasis(dt) {
        for (const c of Object.keys(this.state)) {
            if (typeof this.state[c] === 'number') {
                this.state[c] = Math.max(0, Math.min(100, this.state[c]));
            }
        }
        const effGain = tuning('memorySystem.efficiencyGainRate', 0.4);
        this.state.consolidacionEficiencia = Math.min(100, this.state.consolidacionEficiencia + effGain * dt);
        this.state.retrievalEficiencia = Math.min(100, this.state.retrievalEficiencia + effGain * dt);
    }

    handleSituation(type, intensity) {
        const eff = this.getSituationMemoryEffects(type, intensity);
        for (const k of Object.keys(eff)) {
            if (this.state[k] !== undefined) this.state[k] += eff[k];
        }
    }

    getSituationMemoryEffects(type, i) {
        const map = {
            'estres_alto': { consolidacion: -18 * i, recuperacion: -22 * i, confianzaMemoria: -25 * i, interferencia: 18 * i },
            'aprendizaje_intenso': { consolidacion: 15 * i, capacidadRetencion: 10 * i, aprendizajeActivo: 25 * i },
            'descanso': { consolidacion: 10 * i, confianzaMemoria: 15 * i, interferencia: -22 * i, recuperacion: 20 * i },
            'recompensa': { consolidacion: 15 * i, confianzaMemoria: 10 * i, aprendizajeActivo: 20 * i },
            'insight': { consolidacion: 20 * i, confianzaMemoria: 15 * i, retrievalEficiencia: 10 * i },
        };
        return map[type] || {};
    }

    emergencyProtocol() {
        this.applyModulation({
            consolidacion: 20, confianzaMemoria: 15, interferencia: -30, recuperacion: 25,
        });
        const emergencyMinImportance = tuning('memorySystem.emergencyMinImportance', 0.5);
        const emergencyMinStrength = tuning('memorySystem.emergencyMinStrength', 0.7);
        this.memories.episodica = this.memories.episodica.filter(
            m => (m.importancia || 0) > emergencyMinImportance || (m.fuerzaConsolidada || 0) > emergencyMinStrength
        );
        this.emitEvent('emergency', { type: 'memory_emergency', severity: 0.9 });
    }

    applyModulation(mod) {
        const isNoise = mod.__noise === true;
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;
        for (const k of Object.keys(mod)) {
            if (k === '__noise' || k === '_internal' || k === '_source') continue;
            if (this.state[k] === undefined) continue;
            let change = mod[k];
            if (isNoise) change *= gain;
            this.state[k] = Math.max(0, Math.min(100, this.state[k] + change));
        }
    }

    retrieveFromInternalKG(query) {
        const internalAI = systemCore.internalAI;
        if (!internalAI || !internalAI.kg) return [];
        const words = String(query).toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || [];
        const seeds = [...new Set(words)].slice(0, 5);
        const results = [];
        for (const seed of seeds) {
            if (!internalAI.kg.hasNode(seed)) continue;
            const neighbors = internalAI.kg.neighbors(seed, 5);
            for (const n of neighbors) {
                results.push({
                    concept: n.concept, relation: n.rel,
                    from: seed, strength: n.weight, dir: n.dir,
                });
            }
        }
        return results.sort((a, b) => b.strength - a.strength).slice(0, 10);
    }

    getInternalContext() {
        const lastMemory = this.memories.episodica[this.memories.episodica.length - 1];
        const maxContentLength = tuning('memorySystem.internalContextMaxContentLength', 100);
        return {
            episodicCount: this.memories.episodica.length,
            semanticCount: this.memories.semantica.size,
            proceduralCount: this.memories.procedural.size,
            workingCount: this.memories.working.length,
            consolidationQueue: this.consolidationQueue.length,
            graphNodes: this.memoryGraph.nodes.size,
            graphEdges: this.memoryGraph.edges.size,
            lastMemory: lastMemory ? {
                contenido: String(lastMemory.contenido).substring(0, maxContentLength),
                importancia: lastMemory.importancia,
                emocion: lastMemory.contexto?.emotional?.emotion || 'neutral',
            } : null,
            retrievalConfidence: this.state.confianzaMemoria / 100,
        };
    }

    getRecentMemoriesForNarrative(limit = 5) {
        return this.memories.episodica
            .slice(-limit)
            .map(m => ({
                contenido: typeof m.contenido === 'string' ? m.contenido.substring(0, 150) : null,
                importancia: m.importancia,
                emocion: m.contexto?.emotional?.emotion || 'neutral',
                at: m.timestampConsolidacion,
            }));
    }

    getForgottenMemories(limit = 20) {
        const all = this._forgottenMemories.flatMap(f => f.items || []);
        return all.slice(-limit);
    }

    getPruningSummaries(limit = 5) {
        return this._pruningSummaries.slice(-limit);
    }

    getState() {
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;
        const graphStats = this.memoryGraph.getStats();

        const totalEntered = this.metrics.totalItemsEnteredWorking || 1;
        const consolidationRate = totalEntered > 0
            ? this.metrics.totalItemsConsolidatedFromWorking / totalEntered
            : 0;

        return {
            ...this.state,
            episodica: this.memories.episodica.length,
            procedural: this.memories.procedural.size,
            working: this.memories.working.length,
            emocional: this.memories.emocional.length,
            espacial: this.memories.espacial.size,
            social: this.memories.social.size,
            semantic: this.memories.semantica.size,
            motor: this.memories.motor.size,
            consolidationQueue: this.consolidationQueue.length,
            pendingPersist: {
                episodica: this._pendingMemories.length,
                procedural: this._pendingSkills.length,
                emocional: this._pendingEmocional.length,
                espacial: this._pendingEspacial.length,
                social: this._pendingSocial.length,
                motor: this._pendingMotor.length,
                semantica: this._pendingSemantica.length,
            },
            restoredCounts: { ...this._restoredCounts },
            graphNodes: graphStats.nodes,
            graphEdges: graphStats.edges,
            forgottenCount: this._forgottenMemories.reduce((s, f) => s + (f.count || 0), 0),
            pruningSummariesCount: this._pruningSummaries.length,
            _inhibitionGain: +gain.toFixed(3),
            _effectiveRetrieval: +((this.state.retrievalEficiencia || 0) * gain).toFixed(1),
            _consolidationRate: +consolidationRate.toFixed(3),
            _consolidationEfficiency: {
                entered: this.metrics.totalItemsEnteredWorking,
                consolidatedFromWorking: this.metrics.totalItemsConsolidatedFromWorking,
                overflowDirect: this.metrics.totalOverflowDirect,
                forceAged: this.metrics.totalForceAged,
                forceConsolidated: this.metrics.totalForceConsolidated,
                droppedInOverflow: this.metrics.totalItemsDroppedInOverflow,
                rate: +consolidationRate.toFixed(3),
                queueSize: this.consolidationQueue.length,
                workingSize: this.memories.working.length,
            },
            // [FIX 4.2] Diagnóstico de fuentes internas
            _internalSources: {
                fromEnvironment: this.metrics.totalFromEnvironment,
                fromInitiative: this.metrics.totalFromInitiative,
                fromDeliberation: this.metrics.totalFromDeliberation,
                lastIngestedInitiativeId: this._lastIngestedInitiativeId,
                lastIngestedTraceId: this._lastIngestedTraceId,
            },
            _razonamiento: {
                salNotified: this.metrics.salNotified,
                salErrors: this.metrics.salErrors,
                symbolicSearches: this.metrics.symbolicSearches,
                totalConsolidated: this.metrics.totalConsolidated,
                totalRetrieved: this.metrics.totalRetrieved,
            },
        };
    }

    async forceFlush() {
        if (!systemCore.database?.isInitialized) return { saved: 0 };

        const bundle = {
            episodica: this._pendingMemories.splice(0),
            procedural: this._pendingSkills.splice(0),
            emocional: this._pendingEmocional.splice(0),
            espacial: this._pendingEspacial.splice(0),
            social: this._pendingSocial.splice(0),
            motor: this._pendingMotor.splice(0),
            semantica: this._pendingSemantica.splice(0),
        };

        const db = systemCore.database;
        let saved = 0;
        try {
            if (typeof db.saveMemoryBundle === 'function') {
                const r = await db.saveMemoryBundle(bundle);
                saved = r?.saved || 0;
            } else {
                for (const m of bundle.episodica) { try { await db.saveMemory(m); saved++; } catch (_) {} }
                for (const s of bundle.procedural) { try { await db.saveSkill(s); saved++; } catch (_) {} }
                for (const m of bundle.emocional) { try { await db.saveEmotionalMemory?.(m); saved++; } catch (_) {} }
                for (const m of bundle.espacial) { try { await db.saveSpatialMemory?.(m); saved++; } catch (_) {} }
                for (const m of bundle.social) { try { await db.saveSocialMemory?.(m); saved++; } catch (_) {} }
                for (const m of bundle.motor) { try { await db.saveMotorMemory?.(m); saved++; } catch (_) {} }
            }
        } catch (err) {
            systemCore.logSystem(`Error en forceFlush: ${err.message}`, 'warning');
        }
        return { saved };
    }

    reset() {
        this.initializeState();
        this.memoryGraph = new MemoryGraph();
        this.forgettingContext = new ForgettingContext();
        this.summarizer = new PruningSummarizer();
        this._forgottenMemories = [];
        this._pruningSummaries = [];
        this._restoredCounts = {
            episodica: 0, semantica: 0, procedural: 0,
            emocional: 0, espacial: 0, social: 0, motor: 0,
        };
        this._lastIngestedInitiativeId = null;
        this._lastIngestedTraceId = null;
        this.metrics = {
            totalConsolidated: 0,
            totalRetrieved: 0,
            salNotified: 0,
            salErrors: 0,
            symbolicSearches: 0,
            totalItemsEnteredWorking: 0,
            totalItemsConsolidatedFromWorking: 0,
            totalItemsDroppedInOverflow: 0,
            totalForceAged: 0,
            totalOverflowDirect: 0,
            totalForceConsolidated: 0,
            totalFromInitiative: 0,
            totalFromDeliberation: 0,
            totalFromEnvironment: 0,
        };
    }

    exportData() {
        return {
            state: this.getState(),
            memoryProfile: this.memoryProfile,
            parameters: this.parametros,
            graphStats: this.memoryGraph.getStats(),
            memories: {
                episodica: this.memories.episodica.slice(-30),
                procedural: Array.from(this.memories.procedural.entries()).slice(0, 20),
                semantica: Array.from(this.memories.semantica.entries()).slice(0, 20),
                working: this.memories.working.slice(-10),
                emocional: this.memories.emocional.slice(-20),
                espacial: Array.from(this.memories.espacial.entries()).slice(0, 20),
                social: Array.from(this.memories.social.entries()).slice(0, 20),
                motor: Array.from(this.memories.motor.entries()).slice(0, 20),
            },
            forgotten: this._forgottenMemories.slice(-10),
            pruningSummaries: this._pruningSummaries.slice(-5),
            _full: {
                state: { ...this.state },
                memoryProfile: { ...this.memoryProfile },
                parameters: { ...this.parametros },
                memoryGraph: this.memoryGraph.export(),
                forgettingContext: this.forgettingContext.export(),
                summarizer: this.summarizer.export(),
                forgottenMemories: this._forgottenMemories.slice(-20),
                pruningSummaries: this._pruningSummaries.slice(-20),
                restoredCounts: { ...this._restoredCounts },
                metrics: { ...this.metrics },
                lastIngestedInitiativeId: this._lastIngestedInitiativeId,
                lastIngestedTraceId: this._lastIngestedTraceId,
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            const full = data._full || data;

            if (full.state && typeof full.state === 'object') {
                for (const [k, v] of Object.entries(full.state)) {
                    if (typeof v === 'number' && this.state[k] !== undefined) {
                        this.state[k] = v;
                    }
                }
            }

            if (full.memoryProfile) {
                this.memoryProfile = { ...this.memoryProfile, ...full.memoryProfile };
            }

            if (full.parameters) {
                this.parametros = { ...this.parametros, ...full.parameters };
            }

            if (full.memoryGraph) {
                this.memoryGraph = new MemoryGraph();
                this.memoryGraph.import(full.memoryGraph);
            }

            if (full.forgettingContext) {
                this.forgettingContext = new ForgettingContext();
                this.forgettingContext.import(full.forgettingContext);
            }

            if (full.summarizer) {
                this.summarizer = new PruningSummarizer();
                this.summarizer.import(full.summarizer);
            }

            if (Array.isArray(full.forgottenMemories)) {
                this._forgottenMemories = full.forgottenMemories.slice(-100);
            }

            if (Array.isArray(full.pruningSummaries)) {
                this._pruningSummaries = full.pruningSummaries.slice(-20);
            }

            if (full.metrics) {
                this.metrics = { ...this.metrics, ...full.metrics };
            }

            if (typeof full.lastIngestedInitiativeId === 'string') {
                this._lastIngestedInitiativeId = full.lastIngestedInitiativeId;
            }
            if (typeof full.lastIngestedTraceId === 'string') {
                this._lastIngestedTraceId = full.lastIngestedTraceId;
            }

            return true;
        } catch (err) {
            systemCore.logSystem(`Error importando MemorySystem: ${err.message}`, 'warning');
            return false;
        }
    }
}

systemCore.registerModule('memory', new MemorySystem());
