// src/modules/AnalogicalReasoner.js
// V1.1 — Razonador Analógico (AR) + adaptive tuning.
//
// CAMBIO V1.1:
//   - AR_CFG ahora es un Proxy que lee dinámicamente vía tuning().
//
// Referencias:
//   - Gentner (1983): Structure-Mapping: A Theoretical Framework.
//   - Holyoak & Thagard (1995): Mental Leaps: Analogy in Creative Thought.

import { systemCore } from '../core/SystemCore.js';
import { REASONING_TUNING } from '../config/reasoning-tuning.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// AR_CFG — Proxy con tuning dinámico
// ============================================================
const AR_CFG = new Proxy(REASONING_TUNING.ar, {
    get(target, key) {
        if (typeof key !== 'string') return target[key];
        return tuning(`ar.${key}`, target[key]);
    },
});

// ============================================================
// CONSTANTES
// ============================================================
const NODE_ROLES = Object.freeze({
    OBJECT: 'object',
    ATTRIBUTE: 'attribute',
    RELATION: 'relation',
    FUNCTION: 'function',
    CAUSE: 'cause',
    GOAL: 'goal',
    ACTION: 'action',
    STATE: 'state',
});

// ============================================================
// STRUCTURE
// ============================================================
class Structure {
    constructor({ id, domainId = null, label = '' } = {}) {
        this.id = id || `struct_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.domainId = domainId;
        this.label = label;

        this.nodes = new Map();
        this.edges = new Map();

        this.createdAt = Date.now();
        this.source = 'unknown';
    }

    addNode({ id, role = NODE_ROLES.OBJECT, label = '', features = {} }) {
        if (!id) return null;
        const nodeId = id;
        if (this.nodes.has(nodeId)) return this.nodes.get(nodeId);

        const node = {
            id: nodeId,
            role,
            label: label || nodeId,
            features: { ...features },
            degree: 0,
        };
        this.nodes.set(nodeId, node);
        return node;
    }

    addEdge({ from, to, relation, weight = 0.5 }) {
        if (!from || !to || !relation) return null;
        if (!this.nodes.has(from)) this.addNode({ id: from });
        if (!this.nodes.has(to)) this.addNode({ id: to });

        const edgeId = `${from}|${relation}|${to}`;
        if (this.edges.has(edgeId)) return this.edges.get(edgeId);

        const edge = {
            id: edgeId,
            from,
            to,
            relation,
            weight,
        };
        this.edges.set(edgeId, edge);

        this.nodes.get(from).degree++;
        this.nodes.get(to).degree++;
        return edge;
    }

    getNode(id) { return this.nodes.get(id) || null; }
    getEdgesFrom(id) {
        const out = [];
        for (const e of this.edges.values()) {
            if (e.from === id) out.push(e);
        }
        return out;
    }
    getEdgesTo(id) {
        const out = [];
        for (const e of this.edges.values()) {
            if (e.to === id) out.push(e);
        }
        return out;
    }

    getDepth(maxDepth = 4) {
        const roots = [];
        for (const n of this.nodes.values()) {
            if (this.getEdgesTo(n.id).length === 0) roots.push(n.id);
        }
        if (roots.length === 0 && this.nodes.size > 0) {
            roots.push(this.nodes.keys().next().value);
        }

        let maxLevel = 0;
        const visited = new Set();
        const queue = roots.map(r => ({ id: r, level: 0 }));

        while (queue.length > 0) {
            const { id, level } = queue.shift();
            if (visited.has(id)) continue;
            visited.add(id);
            maxLevel = Math.max(maxLevel, level);
            if (level >= maxDepth) continue;

            for (const e of this.getEdgesFrom(id)) {
                queue.push({ id: e.to, level: level + 1 });
            }
        }
        return maxLevel;
    }

    toJSON() {
        return {
            id: this.id,
            domainId: this.domainId,
            label: this.label,
            nodeCount: this.nodes.size,
            edgeCount: this.edges.size,
            nodes: Array.from(this.nodes.values()),
            edges: Array.from(this.edges.values()),
            depth: this.getDepth(),
            createdAt: this.createdAt,
            source: this.source,
        };
    }

    static fromJSON(data) {
        if (!data) return null;
        const s = new Structure({
            id: data.id,
            domainId: data.domainId,
            label: data.label,
        });
        if (Array.isArray(data.nodes)) {
            for (const n of data.nodes) s.addNode(n);
        }
        if (Array.isArray(data.edges)) {
            for (const e of data.edges) s.addEdge(e);
        }
        s.createdAt = data.createdAt || Date.now();
        s.source = data.source || 'restored';
        return s;
    }
}

// ============================================================
// ANALOGY
// ============================================================
class Analogy {
    constructor({ sourceId, targetId, mapping, score = 0, depth = 0 }) {
        this.id = `anal_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.sourceId = sourceId;
        this.targetId = targetId;
        this.mapping = mapping || {};
        this.score = score;
        this.depth = depth;
        this.createdAt = Date.now();
        this.outcome = null;
        this.outcomeAt = null;
        this.usedCount = 0;
    }

    get size() {
        return Object.keys(this.mapping).length;
    }

    toJSON() {
        return {
            id: this.id,
            sourceId: this.sourceId,
            targetId: this.targetId,
            mapping: { ...this.mapping },
            size: this.size,
            score: +this.score.toFixed(3),
            depth: this.depth,
            createdAt: this.createdAt,
            outcome: this.outcome,
            usedCount: this.usedCount,
        };
    }
}

// ============================================================
// DOMAIN ENCODER
// ============================================================
class DomainEncoder {
    encode(problem, options = {}) {
        if (!problem) return null;

        const structure = new Structure({
            domainId: options.domainId || null,
            label: options.label || 'encoded',
        });
        structure.source = options.source || 'encoder';

        if (problem instanceof Structure) return problem;

        if (problem.nodes && problem.edges && Array.isArray(problem.nodes)) {
            for (const n of problem.nodes) structure.addNode(n);
            for (const e of problem.edges) structure.addEdge(e);
            return structure;
        }

        if (typeof problem === 'object') {
            this._encodeFromObject(structure, problem, options);
        }

        return structure;
    }

    _encodeFromObject(structure, obj, options) {
        let counter = 0;

        for (const [key, value] of Object.entries(obj)) {
            if (typeof value === 'number') {
                const nodeId = `attr_${key}`;
                structure.addNode({
                    id: nodeId,
                    role: NODE_ROLES.ATTRIBUTE,
                    label: key,
                    features: { value, kind: 'numeric' },
                });
                counter++;
            } else if (typeof value === 'string' && value.length < 50) {
                structure.addNode({
                    id: `state_${key}`,
                    role: NODE_ROLES.STATE,
                    label: key,
                    features: { value, kind: 'categorical' },
                });
                counter++;
            } else if (typeof value === 'boolean') {
                structure.addNode({
                    id: `bool_${key}`,
                    role: NODE_ROLES.STATE,
                    label: key,
                    features: { value, kind: 'boolean' },
                });
                counter++;
            } else if (value && typeof value === 'object' && !Array.isArray(value)) {
                if (counter < 30) {
                    const subStruct = this.encode(value, { depth: (options.depth || 0) + 1 });
                    this._mergeSubStructure(structure, subStruct, key);
                    counter += subStruct.nodes.size;
                }
            }
        }

        if (obj.goal && typeof obj.goal === 'object') {
            structure.addNode({
                id: 'goal',
                role: NODE_ROLES.GOAL,
                label: obj.goal.description || 'goal',
                features: { type: obj.goal.type || 'generic' },
            });
        }

        if (obj.plan?.steps && Array.isArray(obj.plan.steps)) {
            let prev = null;
            for (let i = 0; i < Math.min(5, obj.plan.steps.length); i++) {
                const step = obj.plan.steps[i];
                const nodeId = `action_${i}`;
                structure.addNode({
                    id: nodeId,
                    role: NODE_ROLES.ACTION,
                    label: step.label || step.type || `step_${i}`,
                    features: { type: step.type },
                });
                if (prev) {
                    structure.addEdge({
                        from: prev,
                        to: nodeId,
                        relation: 'precedes',
                        weight: 0.8,
                    });
                }
                prev = nodeId;
            }
        }

        this._inferRelations(structure);
    }

    _mergeSubStructure(parent, sub, prefix) {
        const prefixMap = new Map();
        for (const [id, node] of sub.nodes) {
            const newId = `${prefix}_${id}`;
            parent.addNode({
                id: newId,
                role: node.role,
                label: node.label,
                features: node.features,
            });
            prefixMap.set(id, newId);
        }
        for (const e of sub.edges.values()) {
            const from = prefixMap.get(e.from);
            const to = prefixMap.get(e.to);
            if (from && to) {
                parent.addEdge({
                    from,
                    to,
                    relation: e.relation,
                    weight: e.weight,
                });
            }
        }
    }

    _inferRelations(structure) {
        const ids = Array.from(structure.nodes.keys());
        for (let i = 0; i < ids.length; i++) {
            for (let j = i + 1; j < Math.min(i + 4, ids.length); j++) {
                structure.addEdge({
                    from: ids[i],
                    to: ids[j],
                    relation: 'co_occurs',
                    weight: 0.3,
                });
            }
        }
    }
}

// ============================================================
// STRUCTURAL MAPPER
// ============================================================
class StructuralMapper {
    map(source, target) {
        if (!source || !target) return null;
        if (source.nodes.size === 0 || target.nodes.size === 0) return null;

        const candidates = this._candidateMatches(source, target);
        if (candidates.length === 0) return null;

        const best = this._bestMapping(source, target, candidates);
        if (!best || Object.keys(best.mapping).length === 0) return null;

        return best;
    }

    _candidateMatches(source, target) {
        const sourceNodes = Array.from(source.nodes.values());
        const targetNodes = Array.from(target.nodes.values());

        const candidates = [];
        const minSimilarity = AR_CFG.minNodeSimilarity;

        for (const sn of sourceNodes) {
            for (const tn of targetNodes) {
                const score = this._nodeSimilarity(sn, tn);
                if (score > minSimilarity) {
                    candidates.push({
                        source: sn.id,
                        target: tn.id,
                        score,
                    });
                }
            }
        }

        return candidates.sort((a, b) => b.score - a.score);
    }

    _nodeSimilarity(a, b) {
        let score = 0;

        if (a.role === b.role) score += 0.4;

        if (a.label && b.label && a.label.toLowerCase() === b.label.toLowerCase()) {
            score += 0.3;
        }

        const aTokens = (a.label || '').toLowerCase().split(/\s+/).filter(t => t.length > 3);
        const bTokens = (b.label || '').toLowerCase().split(/\s+/).filter(t => t.length > 3);
        const shared = aTokens.filter(t => bTokens.includes(t));
        if (shared.length > 0) score += Math.min(0.2, shared.length * 0.1);

        return Math.min(1, score);
    }

    _bestMapping(source, target, candidates) {
        const mapping = {};
        const usedTarget = new Set();
        const usedSource = new Set();

        const sorted = candidates.slice().sort((a, b) => b.score - a.score);

        for (const c of sorted) {
            if (usedSource.has(c.source)) continue;
            if (usedTarget.has(c.target)) continue;

            mapping[c.source] = c.target;
            usedSource.add(c.source);
            usedTarget.add(c.target);
        }

        let expanded = true;
        let iterations = 0;
        const maxIterations = AR_CFG.expansionIterations;

        while (expanded && iterations < maxIterations) {
            expanded = false;
            iterations++;

            for (const [srcId, tgtId] of Object.entries(mapping)) {
                const srcEdges = source.getEdgesFrom(srcId);
                for (const se of srcEdges) {
                    if (mapping[se.to]) continue;

                    const tgtEdges = target.getEdgesFrom(tgtId);
                    for (const te of tgtEdges) {
                        if (usedTarget.has(te.to)) continue;
                        if (se.relation !== te.relation) continue;

                        mapping[se.to] = te.to;
                        usedTarget.add(te.to);
                        usedSource.add(se.to);
                        expanded = true;
                        break;
                    }
                }
            }
        }

        const score = this._scoreMapping(source, target, mapping);
        const depth = this._computeMappingDepth(source, target, mapping);

        return {
            mapping,
            score,
            depth,
        };
    }

    _scoreMapping(source, target, mapping) {
        const size = Object.keys(mapping).length;
        if (size === 0) return 0;

        const coverage = size / Math.max(1, source.nodes.size);
        const targetCoverage = size / Math.max(1, target.nodes.size);

        let consistentEdges = 0;
        let totalEdges = 0;
        for (const se of source.edges.values()) {
            const tgtFrom = mapping[se.from];
            const tgtTo = mapping[se.to];
            if (!tgtFrom || !tgtTo) continue;
            totalEdges++;
            const targetEdgeId = `${tgtFrom}|${se.relation}|${tgtTo}`;
            if (target.edges.has(targetEdgeId)) {
                consistentEdges++;
            }
        }
        const edgeConsistency = totalEdges > 0 ? consistentEdges / totalEdges : 0.5;

        const s = coverage * 0.35 + targetCoverage * 0.2 + edgeConsistency * 0.45;
        return Math.max(0, Math.min(1, s));
    }

    _computeMappingDepth(source, target, mapping) {
        let maxDepth = 0;
        for (const [srcId, tgtId] of Object.entries(mapping)) {
            const srcDepth = this._nodeDepth(source, srcId);
            const tgtDepth = this._nodeDepth(target, tgtId);
            maxDepth = Math.max(maxDepth, Math.min(srcDepth, tgtDepth));
        }
        return maxDepth;
    }

    _nodeDepth(structure, nodeId) {
        const incoming = structure.getEdgesTo(nodeId);
        if (incoming.length === 0) return 0;
        let max = 0;
        for (const e of incoming) {
            max = Math.max(max, 1 + this._nodeDepth(structure, e.from));
        }
        return max;
    }
}

// ============================================================
// TRANSFER ENGINE
// ============================================================
class TransferEngine {
    transfer(analogy, source, target) {
        if (!analogy || !source || !target) return null;

        const transferred = {
            nodes: [],
            edges: [],
            attributes: {},
            warnings: [],
        };

        for (const [srcId, tgtId] of Object.entries(analogy.mapping)) {
            const srcNode = source.getNode(srcId);
            const tgtNode = target.getNode(tgtId);
            if (!srcNode || !tgtNode) continue;

            for (const [key, value] of Object.entries(srcNode.features || {})) {
                if (tgtNode.features[key] === undefined) {
                    tgtNode.features[key] = value;
                    transferred.attributes[`${tgtId}.${key}`] = value;
                    transferred.nodes.push({
                        targetId: tgtId,
                        attribute: key,
                        value,
                        sourceId: srcId,
                    });
                }
            }
        }

        for (const se of source.edges.values()) {
            const tgtFrom = analogy.mapping[se.from];
            const tgtTo = analogy.mapping[se.to];
            if (!tgtFrom || !tgtTo) continue;

            const targetEdgeId = `${tgtFrom}|${se.relation}|${tgtTo}`;
            if (!target.edges.has(targetEdgeId)) {
                target.addEdge({
                    from: tgtFrom,
                    to: tgtTo,
                    relation: se.relation,
                    weight: se.weight * 0.7,
                });
                transferred.edges.push({
                    from: tgtFrom,
                    to: tgtTo,
                    relation: se.relation,
                    weight: se.weight,
                });
            }
        }

        const coverage = Object.keys(analogy.mapping).length / Math.max(1, source.nodes.size);
        if (coverage < 0.5) {
            transferred.warnings.push({
                type: 'low_coverage',
                coverage,
                note: `Solo se transfirió el ${(coverage * 100).toFixed(0)}% del source`,
            });
        }

        for (const [srcId, tgtId] of Object.entries(analogy.mapping)) {
            const srcNode = source.getNode(srcId);
            const tgtNode = target.getNode(tgtId);
            if (!srcNode || !tgtNode) continue;
            for (const [key, value] of Object.entries(srcNode.features || {})) {
                const tgtValue = tgtNode.features[key];
                if (tgtValue !== undefined && tgtValue !== value) {
                    transferred.warnings.push({
                        type: 'conflict',
                        node: tgtId,
                        attribute: key,
                        sourceValue: value,
                        targetValue: tgtValue,
                        note: `Conflicto en ${tgtId}.${key}: source=${value}, target=${tgtValue}`,
                    });
                }
            }
        }

        return transferred;
    }
}

// ============================================================
// ANALOGY EVALUATOR
// ============================================================
class AnalogyEvaluator {
    evaluate(analogy, source, target, history) {
        if (!analogy || !source || !target) return 0;

        let score = analogy.score;

        score += Math.min(0.15, (analogy.depth || 0) * 0.05);

        const coverage = analogy.size / Math.max(1, source.nodes.size);
        if (coverage > 0.7) score += 0.1;
        else if (coverage < 0.3) score -= 0.15;

        const srcEdgeCount = source.edges.size;
        const tgtEdgeCount = target.edges.size;
        const edgeRatio = srcEdgeCount > 0
            ? Math.min(1, tgtEdgeCount / srcEdgeCount)
            : 1;
        score *= (0.7 + 0.3 * edgeRatio);

        if (history) {
            const domainSuccesses = history.successes || 0;
            const domainFailures = history.failures || 0;
            const total = domainSuccesses + domainFailures;
            if (total > 3) {
                const successRate = domainSuccesses / total;
                score *= (0.6 + 0.4 * successRate);
            }
        }

        return Math.max(0, Math.min(1, score));
    }

    isSuperficial(analogy, source, target) {
        if (!analogy) return true;
        if (analogy.depth < 1) return true;
        if (analogy.size < 2) return true;

        let relational = 0;
        for (const srcId of Object.keys(analogy.mapping)) {
            const node = source.getNode(srcId);
            if (!node) continue;
            if (node.role === NODE_ROLES.RELATION ||
                node.role === NODE_ROLES.ACTION ||
                node.role === NODE_ROLES.CAUSE ||
                node.role === NODE_ROLES.FUNCTION ||
                node.role === NODE_ROLES.GOAL) {
                relational++;
            }
        }
        return relational === 0;
    }
}

// ============================================================
// ANALOGICAL REASONER
// ============================================================
export class AnalogicalReasoner {
    constructor() {
        this.domains = new Map();

        this.encoder = new DomainEncoder();
        this.mapper = new StructuralMapper();
        this.transferEngine = new TransferEngine();
        this.evaluator = new AnalogyEvaluator();

        this.analogyHistory = [];
        this.maxHistory = 500;
        this._domainHistory = new Map();

        this._initialized = false;

        this.metrics = {
            domainsRegistered: 0,
            analogiesFound: 0,
            analogiesTransferred: 0,
            analogiesSuccessful: 0,
            analogiesFailed: 0,
            superficialRejected: 0,
            lastPruneAt: 0,
        };

        this.config = {
            get maxDomains() { return AR_CFG.maxDomains; },
            get minStructuralSimilarity() { return AR_CFG.minStructuralSimilarity; },
            get transferMinConfidence() { return AR_CFG.transferMinConfidence; },
            get maxAnalogiesPerQuery() { return AR_CFG.maxAnalogiesPerQuery; },
        };

        this._lastRefreshAt = 0;
    }

    get _refreshIntervalMs() { return AR_CFG.domainRefreshIntervalMs; }

    async initialize(characterConfig = {}) {
        await this._restoreFromDatabase();
        this._initialized = true;
        systemCore.logSystem(
            `🔗 AR V1.1 inicializado — ${this.domains.size} dominios conocidos (tuning dinámico)`
        );
        return true;
    }

    async _restoreFromDatabase() {
        return;
    }

    encode(problem, options = {}) {
        return this.encoder.encode(problem, options);
    }

    registerDomain({ id, structure, problem = null, label = '' }) {
        if (!id) return null;

        let struct = structure;
        if (!struct && problem) {
            struct = this.encode(problem, { domainId: id, label });
        }
        if (!struct) return null;

        struct.domainId = id;
        struct.label = label || id;

        this.domains.set(id, struct);
        this.metrics.domainsRegistered++;

        if (this.domains.size > this.config.maxDomains) {
            this._pruneOldestDomains();
        }

        systemCore.dispatchEvent('ar_domain_registered', {
            id,
            nodesCount: struct.nodes.size,
            edgesCount: struct.edges.size,
        });

        return struct;
    }

    async findAnalogies(targetStructure, context = {}) {
        if (!this._initialized) return [];
        if (!targetStructure) return [];

        const target = targetStructure instanceof Structure
            ? targetStructure
            : this.encode(targetStructure);

        if (!target || target.nodes.size === 0) return [];

        const analogies = [];

        for (const [domainId, sourceStruct] of this.domains) {
            try {
                const mapping = this.mapper.map(sourceStruct, target);
                if (!mapping) continue;
                if (mapping.score < this.config.minStructuralSimilarity) continue;

                const analogy = new Analogy({
                    sourceId: domainId,
                    targetId: target.id,
                    mapping: mapping.mapping,
                    score: mapping.score,
                    depth: mapping.depth,
                });

                if (this.evaluator.isSuperficial(analogy, sourceStruct, target)) {
                    this.metrics.superficialRejected++;
                    continue;
                }

                const domainHistory = this._domainHistory.get(domainId) || {
                    successes: 0, failures: 0,
                };
                analogy.score = this.evaluator.evaluate(
                    analogy, sourceStruct, target, domainHistory
                );

                analogies.push({
                    analogy,
                    source: sourceStruct,
                    target,
                    domainHistory,
                });
            } catch (err) {
            }
        }

        analogies.sort((a, b) => b.analogy.score - a.analogy.score);

        const top = analogies.slice(0, this.config.maxAnalogiesPerQuery);

        this.metrics.analogiesFound += top.length;

        this._writeToBlackboard(top);

        systemCore.dispatchEvent('ar_analogies_found', {
            count: top.length,
            topScore: top[0]?.analogy?.score || 0,
        });

        return top.map(a => ({
            id: a.analogy.id,
            source: a.source.domainId || a.source.id,
            sourceLabel: a.source.label,
            score: +a.analogy.score.toFixed(3),
            depth: a.analogy.depth,
            size: a.analogy.size,
            mapping: a.analogy.mapping,
            isSuperficial: false,
            structuralSummary: this._summarizeAnalogy(a.analogy, a.source, a.target),
        }));
    }

    transfer(analogyId, options = {}) {
        const analogy = this._findAnalogyById(analogyId);
        if (!analogy) return { ok: false, error: 'analogy_not_found' };

        const source = this.domains.get(analogy.sourceId);
        if (!source) return { ok: false, error: 'source_domain_not_found' };

        const target = options.target || null;
        if (!target) {
            return {
                ok: false,
                error: 'target_required',
                hint: 'Pasa options.target con la estructura objetivo',
            };
        }

        const targetStruct = target instanceof Structure ? target : this.encode(target);

        const result = this.transferEngine.transfer(analogy, source, targetStruct);

        analogy.usedCount++;
        this.metrics.analogiesTransferred++;

        this._persistTransfer(analogy, result);

        try {
            const bb = systemCore.modules.get('blackboard');
            bb?.write?.('analogies', `transfer_${analogy.id}`, {
                source: analogy.sourceId,
                target: analogy.targetId,
                attributesTransferred: Object.keys(result.attributes).length,
                edgesTransferred: result.edges.length,
            }, 'AR');
        } catch (_) {}

        systemCore.dispatchEvent('ar_transfer_completed', {
            analogyId: analogy.id,
            attributesTransferred: Object.keys(result.attributes).length,
            edgesTransferred: result.edges.length,
            warnings: result.warnings.length,
        });

        return {
            ok: true,
            analogyId: analogy.id,
            source: analogy.sourceId,
            target: analogy.targetId,
            transferred: result,
        };
    }

    recordOutcome(analogyId, success) {
        const analogy = this._findAnalogyById(analogyId);
        if (!analogy) return false;

        analogy.outcome = success ? 'success' : 'failure';
        analogy.outcomeAt = Date.now();

        if (success) this.metrics.analogiesSuccessful++;
        else this.metrics.analogiesFailed++;

        const history = this._domainHistory.get(analogy.sourceId) || {
            successes: 0, failures: 0,
        };
        if (success) history.successes++;
        else history.failures++;
        this._domainHistory.set(analogy.sourceId, history);

        return true;
    }

    getAnalogyForPlanning(analogyId) {
        const analogy = this._findAnalogyById(analogyId);
        if (!analogy) return null;

        const source = this.domains.get(analogy.sourceId);
        if (!source) return null;

        const plan = this._extractPlanFromStructure(source);

        return {
            analogyId: analogy.id,
            fromDomain: analogy.sourceId,
            toDomain: analogy.targetId,
            mapping: { ...analogy.mapping },
            plan,
            score: analogy.score,
        };
    }

    _extractPlanFromStructure(struct) {
        const actionNodes = [];
        for (const node of struct.nodes.values()) {
            if (node.role === NODE_ROLES.ACTION) {
                actionNodes.push(node);
            }
        }
        if (actionNodes.length === 0) return null;

        const steps = [];
        const visited = new Set();
        let current = actionNodes.find(n => struct.getEdgesTo(n.id).length === 0);
        if (!current) current = actionNodes[0];

        while (current && !visited.has(current.id)) {
            visited.add(current.id);
            steps.push({
                id: current.id,
                label: current.label,
                type: current.features?.type || 'action',
            });
            const edges = struct.getEdgesFrom(current.id);
            const next = edges.find(e => e.relation === 'precedes');
            current = next ? struct.getNode(next.to) : null;
        }

        return {
            steps,
            source: struct.id,
        };
    }

    _findAnalogyById(analogyId) {
        for (const entry of this.analogyHistory) {
            if (entry.analogy && entry.analogy.id === analogyId) {
                return entry.analogy;
            }
            if (entry.id === analogyId) return entry;
        }
        return null;
    }

    _summarizeAnalogy(analogy, source, target) {
        const mapped = Object.keys(analogy.mapping).length;
        const sourceSize = source.nodes.size;
        const targetSize = target.nodes.size;
        return {
            sourceNodes: sourceSize,
            targetNodes: targetSize,
            mappedNodes: mapped,
            sourceLabel: source.label || source.domainId,
            targetLabel: target.label || target.domainId,
        };
    }

    _writeToBlackboard(analogies) {
        try {
            const bb = systemCore.modules.get('blackboard');
            if (!bb?.write) return;
            bb.write('analogies', 'find_result', {
                count: analogies.length,
                topScore: analogies[0]?.analogy?.score || 0,
                topSource: analogies[0]?.source?.domainId || null,
            }, 'AR');
        } catch (_) {}
    }

    async _persistTransfer(analogy, result) {
        const db = systemCore.database;
        if (!db?.isInitialized) return;
        if (typeof db.saveReasoningVerification !== 'function') return;
        try {
            await db.saveReasoningVerification({
                id: `anal_${analogy.id}_${Date.now()}`,
                traceId: null,
                verdict: 'analogy_transfer',
                confidence: analogy.score,
                problems: result.warnings,
                counterexamples: [],
                biases: [],
                payload: {
                    analogyId: analogy.id,
                    source: analogy.sourceId,
                    target: analogy.targetId,
                    attributesTransferred: Object.keys(result.attributes).length,
                    edgesTransferred: result.edges.length,
                },
            });
        } catch (_) {}
    }

    _pruneOldestDomains() {
        const sorted = [...this.domains.entries()]
            .sort((a, b) => a[1].createdAt - b[1].createdAt);
        const toRemove = sorted.slice(0, Math.floor(this.config.maxDomains * 0.2));
        for (const [id] of toRemove) {
            this.domains.delete(id);
            this._domainHistory.delete(id);
        }
        this.metrics.lastPruneAt = Date.now();
    }

    update() {
        const now = Date.now();

        if (now - this._lastRefreshAt > this._refreshIntervalMs) {
            this._lastRefreshAt = now;
            this._refreshDomainsFromSystem();
        }

        return this.getState();
    }

    updateSlow() {}

    _refreshDomainsFromSystem() {
        try {
            const hp = systemCore.modules.get('HP');
            if (!hp) return;

            const recentPlans = hp.getRecentPlans?.(20) || [];
            const successful = recentPlans.filter(p => p.status === 'completed');

            for (const plan of successful.slice(-5)) {
                if (!plan.goal || !plan.steps) continue;
                const domainId = `hp_plan_${plan.id}`;
                if (this.domains.has(domainId)) continue;

                const struct = this.encode({
                    goal: plan.goal,
                    plan: { steps: plan.steps },
                    steps: plan.steps.length,
                }, {
                    domainId,
                    label: `plan_${plan.goal.type || 'generic'}`,
                    source: 'hp_auto',
                });

                if (struct.nodes.size >= 2) {
                    this.registerDomain({
                        id: domainId,
                        structure: struct,
                    });
                }
            }
        } catch (_) {}
    }

    getRecentAnalogies(limit = 10) {
        return this.analogyHistory.slice(-limit).map(entry => {
            if (entry.analogy) return entry.analogy.toJSON();
            return entry;
        });
    }

    getDomainsList() {
        return [...this.domains.entries()].map(([id, struct]) => ({
            id,
            label: struct.label,
            nodes: struct.nodes.size,
            edges: struct.edges.size,
            depth: struct.getDepth(),
            createdAt: struct.createdAt,
        }));
    }

    getStats() {
        return {
            domainsCount: this.domains.size,
            analogiesFound: this.metrics.analogiesFound,
            analogiesTransferred: this.metrics.analogiesTransferred,
            analogiesSuccessful: this.metrics.analogiesSuccessful,
            analogiesFailed: this.metrics.analogiesFailed,
            superficialRejected: this.metrics.superficialRejected,
        };
    }

    getNarrative() {
        const m = this.metrics;
        if (m.domainsRegistered === 0) {
            return 'Todavía no he aprendido dominios de los que sacar analogías.';
        }
        const parts = [];
        parts.push(`Conozco ${this.domains.size} dominios.`);
        if (m.analogiesFound > 0) {
            parts.push(`He encontrado ${m.analogiesFound} analogías.`);
        }
        if (m.analogiesSuccessful > 0) {
            const rate = m.analogiesSuccessful / Math.max(1, m.analogiesSuccessful + m.analogiesFailed);
            parts.push(`Mi tasa de éxito analógico es ${(rate * 100).toFixed(0)}%.`);
        }
        return parts.join(' ');
    }

    getState() {
        return {
            initialized: this._initialized,
            domainsCount: this.domains.size,
            analogiesHistoryCount: this.analogyHistory.length,
            topDomains: this.getDomainsList().slice(0, 5),
            recentAnalogies: this.getRecentAnalogies(3),
            narrative: this.getNarrative(),
            metrics: { ...this.metrics },
            config: { ...this.config },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            domains: this.getDomainsList(),
            analogyHistory: this.analogyHistory.slice(-30).map(entry => {
                if (entry.analogy) return entry.analogy.toJSON();
                return entry;
            }),
            domainHistory: Array.from(this._domainHistory.entries()),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.domains)) {
                for (const d of data.domains.slice(-this.config.maxDomains)) {
                    if (d.nodes && d.edges) {
                        const struct = Structure.fromJSON(d);
                        if (struct) this.domains.set(d.id, struct);
                    }
                }
            }
            if (Array.isArray(data.domainHistory)) {
                this._domainHistory = new Map(data.domainHistory);
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.domains.clear();
        this.analogyHistory = [];
        this._domainHistory.clear();
        this.metrics = {
            domainsRegistered: 0,
            analogiesFound: 0,
            analogiesTransferred: 0,
            analogiesSuccessful: 0,
            analogiesFailed: 0,
            superficialRejected: 0,
            lastPruneAt: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        const sorted = [...this.domains.entries()]
            .sort((a, b) => b[1].nodes.size - a[1].nodes.size);
        const toKeep = new Set(sorted.slice(0, 5).map(([id]) => id));
        for (const id of [...this.domains.keys()]) {
            if (!toKeep.has(id)) this.domains.delete(id);
        }
    }
}

// ============================================================
// SINGLETON + REGISTRO
// ============================================================
const arInstance = new AnalogicalReasoner();

systemCore.registerModule('AR', arInstance);
systemCore.registerReasoningSubsystem('AR', arInstance);

export { arInstance as ar };
export default arInstance;
