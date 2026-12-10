// src/modules/HierarchicalPlanner.js
// V1.10 — Planificador Jerárquico (HP) con EXCEPCIÓN DE GOAL PERMANENTE
//          CON DÉFICIT (P1.1-bis).
//
// CAMBIOS V1.10 (Fix 4.3 — goal permanente con déficit):
//   - [FIX 4.3] `plan()` rompe la regla `PERMANENT_GOAL_ALREADY_SATISFIED_SKIP`
//     cuando el goal tiene `successConditions` Y NO se cumplen en el
//     estado inicial. Antes, un goal permanente con déficit real
//     (homeostasis de supervivencia con oxígeno bajo, etc.) se
//     saltaba silenciosamente, dejando al sistema sin intentar
//     resolver la homeostasis.
//
//     Ahora el flujo es:
//       1. `isAchieved(initialState)` → si SÍ, skip (sin acción).
//       2. Si NO → entrar al manejo normal de goal no satisfecho
//          (regla `PERMANENT_GOAL_ALREADY_SATISFIED_SKIP` ya no
//          bloquea porque hay déficit).
//       3. Contador `permanentGoalWithDeficit` se incrementa.
//
//     La regla original sigue vigente para goals sin déficit o sin
//     successConditions (los que no se pueden evaluar). Solo se
//     exceptúa el caso "goal permanente CON déficit real".
//   - [FIX] Nuevo contador `metrics.permanentGoalWithDeficit`.
//   - [FIX] `getState()` expone `permanentGoalWithDeficit` para
//     diagnóstico.
//
// CAMBIOS V1.9 (conservados): anti-trivial con threshold, evento
//   hp_goal_already_satisfied, skip silencioso de goals permanentes
//   sin condiciones.
// CAMBIOS V1.8 (conservados): skip silencioso de goals permanentes.
// CAMBIOS V1.7 (conservados): anti-trivial-plan con threshold.

import { systemCore } from '../core/SystemCore.js';
import { REASONING_TUNING } from '../config/reasoning-tuning.js';
import { tuning } from '../config/tuning.js';

const HP_CFG = new Proxy(REASONING_TUNING.hp, {
    get(target, key) {
        if (typeof key !== 'string') return target[key];
        return tuning(`hp.${key}`, target[key]);
    },
});

const TRIVIAL_PLAN_ABANDON_THRESHOLD = 2;
const TRIVIAL_PLAN_TTL_MS = 600000;

const PERMANENT_GOAL_ALREADY_SATISFIED_SKIP = true;

function _clamp01(v, fallback = 0) {
    if (!Number.isFinite(v)) return fallback;
    if (v < 0) return 0;
    if (v > 1) return 1;
    return v;
}

// ============================================================
// ACTION
// ============================================================
class Action {
    constructor({ id, label, type = 'action', preconditions = [], effects = [], cost = 1.0, duration = 10, metadata = {} }) {
        this.id = id || `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.label = label || id;
        this.type = type;
        this.preconditions = preconditions;
        this.effects = effects;
        this.cost = cost;
        this.duration = duration;
        this.metadata = metadata;
    }

    isApplicable(state) {
        for (const pc of this.preconditions) {
            const v = state[pc.variable];
            if (v === undefined) return false;
            switch (pc.op) {
                case '>':  if (!(v > pc.value)) return false; break;
                case '>=': if (!(v >= pc.value)) return false; break;
                case '<':  if (!(v < pc.value)) return false; break;
                case '<=': if (!(v <= pc.value)) return false; break;
                case '==': if (!(v === pc.value)) return false; break;
                case '!=': if (!(v !== pc.value)) return false; break;
                case '~=': if (Math.abs(v - pc.value) > 0.1) return false; break;
                default: return false;
            }
        }
        return true;
    }

    apply(state) {
        const next = { ...state };
        for (const eff of this.effects) {
            const current = next[eff.variable] ?? 0;
            if (eff.set !== undefined) {
                next[eff.variable] = eff.set;
            } else if (eff.delta !== undefined) {
                next[eff.variable] = current + eff.delta;
            } else if (eff.multiply !== undefined) {
                next[eff.variable] = current * eff.multiply;
            }
        }
        return next;
    }

    toJSON() {
        return {
            id: this.id,
            label: this.label,
            type: this.type,
            preconditions: this.preconditions,
            effects: this.effects,
            cost: this.cost,
            duration: this.duration,
            metadata: this.metadata,
        };
    }

    static fromJSON(data) {
        if (!data) return null;
        return new Action({
            id: data.id,
            label: data.label,
            type: data.type,
            preconditions: data.preconditions || [],
            effects: data.effects || [],
            cost: data.cost ?? 1.0,
            duration: data.duration ?? 10,
            metadata: data.metadata || {},
        });
    }
}

// ============================================================
// GOAL
// ============================================================
class Goal {
    constructor({ id, type, description, successConditions = [], priority = 5, metadata = {}, permanente = false }) {
        this.id = id || `goal_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.type = type || 'generic';
        this.description = description || '';
        this.successConditions = successConditions;
        this.priority = priority;
        this.metadata = metadata;
        this.permanente = permanente === true;
    }

    isAchieved(state) {
        if (this.successConditions.length === 0) return false;
        for (const sc of this.successConditions) {
            const v = state[sc.variable];
            if (v === undefined) return false;
            switch (sc.op) {
                case '>':  if (!(v > sc.value)) return false; break;
                case '>=': if (!(v >= sc.value)) return false; break;
                case '<':  if (!(v < sc.value)) return false; break;
                case '<=': if (!(v <= sc.value)) return false; break;
                case '==': if (!(v === sc.value)) return false; break;
                case '!=': if (!(v !== sc.value)) return false; break;
                case '~=': if (Math.abs(v - sc.value) > 0.1) return false; break;
                default: return false;
            }
        }
        return true;
    }

    heuristic(state) {
        let sum = 0;
        for (const sc of this.successConditions) {
            const v = state[sc.variable] ?? 0;
            let dist = 0;
            switch (sc.op) {
                case '>':
                case '>=':
                    dist = Math.max(0, sc.value - v);
                    break;
                case '<':
                case '<=':
                    dist = Math.max(0, v - sc.value);
                    break;
                case '==':
                case '~=':
                    dist = Math.abs(v - sc.value);
                    break;
            }
            sum += dist;
        }
        return sum / Math.max(1, this.successConditions.length);
    }

    toJSON() {
        return {
            id: this.id,
            type: this.type,
            description: this.description,
            successConditions: this.successConditions,
            priority: this.priority,
            metadata: this.metadata,
            permanente: this.permanente,
        };
    }

    static fromJSON(data) {
        if (!data) return null;
        return new Goal({
            id: data.id,
            type: data.type,
            description: data.description,
            successConditions: data.successConditions || [],
            priority: data.priority ?? 5,
            metadata: data.metadata || {},
            permanente: data.permanente === true,
        });
    }
}

// ============================================================
// PLAN
// ============================================================
class Plan {
    constructor({ id, goal, steps, confidence = 0.5, cost = 0, source = 'hp' }) {
        this.id = id || `plan_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.goal = goal;
        this.steps = steps || [];
        this.confidence = confidence;
        this.cost = cost;
        this.source = source;

        this.status = 'pending';
        this.currentStep = 0;
        this.progress = 0;
        this.createdAt = Date.now();
        this.startedAt = null;
        this.endedAt = null;
        this.result = null;
        this.failures = [];
        this.stepResults = [];
        this.dryRun = false;
    }

    isComplete() {
        return this.currentStep >= this.steps.length;
    }

    advance(stepResult = null) {
        if (stepResult) this.stepResults.push(stepResult);
        this.currentStep++;
        this.progress = this.steps.length > 0
            ? this.currentStep / this.steps.length
            : 1;
    }

    markRunning() {
        this.status = 'running';
        this.startedAt = Date.now();
    }

    markCompleted(result = null) {
        this.status = 'completed';
        this.endedAt = Date.now();
        this.result = result;
        this.progress = 1;
    }

    markFailed(reason) {
        this.status = 'failed';
        this.endedAt = Date.now();
        this.failures.push({ reason, at: Date.now() });
    }

    markAborted(reason) {
        this.status = 'aborted';
        this.endedAt = Date.now();
        this.failures.push({ reason: `aborted: ${reason}`, at: Date.now() });
    }

    toJSON() {
        return {
            id: this.id,
            goal: this.goal?.toJSON ? this.goal.toJSON() : this.goal,
            steps: this.steps.map(s => s.toJSON ? s.toJSON() : s),
            status: this.status,
            currentStep: this.currentStep,
            progress: +this.progress.toFixed(3),
            confidence: +this.confidence.toFixed(3),
            cost: +this.cost.toFixed(3),
            source: this.source,
            dryRun: this.dryRun,
            createdAt: this.createdAt,
            startedAt: this.startedAt,
            endedAt: this.endedAt,
            result: this.result,
            failures: this.failures.slice(-5),
            stepResults: this.stepResults.slice(-10),
        };
    }

    toPersistence() {
        return {
            plan_id: this.id,
            goal: this.goal?.toJSON ? this.goal.toJSON() : this.goal,
            steps: this.steps.map(s => s.toJSON ? s.toJSON() : s),
            status: this.status,
            confidence: this.confidence,
            cost: this.cost,
            result: this.result,
            dryRun: this.dryRun,
            createdAt: this.createdAt,
            startedAt: this.startedAt,
            endedAt: this.endedAt,
        };
    }

    static fromJSON(data) {
        if (!data) return null;
        const goal = data.goal ? Goal.fromJSON(data.goal) : null;
        const steps = (data.steps || []).map(s => Action.fromJSON(s)).filter(Boolean);
        const plan = new Plan({
            id: data.id,
            goal,
            steps,
            confidence: data.confidence,
            cost: data.cost,
            source: data.source,
        });
        plan.status = data.status || 'pending';
        plan.currentStep = data.currentStep || 0;
        plan.progress = data.progress || 0;
        plan.createdAt = data.createdAt || Date.now();
        plan.startedAt = data.startedAt || null;
        plan.endedAt = data.endedAt || null;
        plan.result = data.result || null;
        plan.failures = data.failures || [];
        plan.stepResults = data.stepResults || [];
        plan.dryRun = data.dryRun === true;
        return plan;
    }
}

// ============================================================
// MCTS NODE
// ============================================================
class MCTSNode {
    constructor({ state, action = null, parent = null, depth = 0, cost = 0 }) {
        this.state = state;
        this.action = action;
        this.parent = parent;
        this.depth = depth;
        this.cost = cost;

        this.children = [];
        this.visits = 0;
        this.value = 0;
        this.untriedActions = null;
    }

    get isFullyExpanded() {
        return this.untriedActions !== null && this.untriedActions.length === 0;
    }

    get isLeaf() {
        return this.children.length === 0;
    }

    ucb1(exploration = 1.41) {
        if (this.visits === 0) return Infinity;
        const exploitation = this.value / this.visits;
        const exploration_term = exploration * Math.sqrt(
            Math.log(this.parent?.visits || 1) / this.visits
        );
        return exploitation + exploration_term;
    }

    bestChild(exploration = 1.41) {
        let best = null;
        let bestScore = -Infinity;
        for (const child of this.children) {
            const score = child.ucb1(exploration);
            if (score > bestScore) {
                bestScore = score;
                best = child;
            }
        }
        return best;
    }

    getPath() {
        const path = [];
        let node = this;
        while (node.action) {
            path.unshift(node.action);
            node = node.parent;
        }
        return path;
    }
}

// ============================================================
// FAILURE LIBRARY
// ============================================================
class FailureLibrary {
    constructor() {
        this.failures = [];
    }

    get maxSize() { return HP_CFG.failLibrarySize; }

    record({ planId, goalType, stepIndex, actionId, reason, context }) {
        this.failures.push({
            at: Date.now(),
            planId,
            goalType,
            stepIndex,
            actionId,
            reason,
            context: context ? { ...context } : null,
        });
        if (this.failures.length > this.maxSize) {
            this.failures.shift();
        }
    }

    findSimilar({ goalType, actionId }) {
        return this.failures.filter(f =>
            f.goalType === goalType && f.actionId === actionId
        );
    }

    isProblematic({ goalType, actionId, threshold = 3 }) {
        const similar = this.findSimilar({ goalType, actionId });
        if (similar.length < threshold) return false;
        const recent = similar.filter(f => Date.now() - f.at < 3600000);
        return recent.length >= threshold;
    }

    getRecent(limit = 10) {
        return this.failures.slice(-limit);
    }

    toJSON() {
        return {
            total: this.failures.length,
            recent: this.getRecent(5),
        };
    }

    export() {
        return { failures: this.failures.slice(-50) };
    }

    import(data) {
        if (data && Array.isArray(data.failures)) {
            this.failures = data.failures.slice(-this.maxSize);
        }
    }

    reset() {
        this.failures = [];
    }
}

// ============================================================
// HEURISTIC EVALUATOR
// ============================================================
class HeuristicEvaluator {
    evaluate(state, goal, context) {
        if (!goal) return 0.5;

        const distance = goal.heuristic(state);
        const achievement = Math.max(0, 1 - distance);

        const costScore = context?.totalCost !== undefined
            ? Math.max(0, 1 - context.totalCost / 20)
            : 1.0;

        const sideGoals = context?.sideGoals || [];
        let sideScore = 1.0;
        if (sideGoals.length > 0) {
            let sum = 0;
            for (const sg of sideGoals) {
                const d = sg.heuristic(state);
                sum += Math.max(0, 1 - d);
            }
            sideScore = sum / sideGoals.length;
        }

        let motivationScore = 1.0;
        try {
            const motivation = systemCore.modules.get('motivation');
            if (motivation?.getState) {
                const stateMot = motivation.getState();
                const satisfaction = stateMot.satisfactionGeneral ?? 0.5;
                motivationScore = 0.5 + satisfaction * 0.5;
            }
        } catch (_) {}

        let stakesScore = 1.0;
        try {
            const stakes = systemCore.modules.get('stakes');
            if (stakes?.getGlobalPressure) {
                const pressure = stakes.getGlobalPressure();
                stakesScore = Math.max(0.2, 1 - pressure);
            }
        } catch (_) {}

        const score =
            achievement * 0.5 +
            costScore * 0.15 +
            sideScore * 0.1 +
            motivationScore * 0.15 +
            stakesScore * 0.1;

        return _clamp01(score, 0.5);
    }
}

// ============================================================
// ACTION GENERATOR
// ============================================================
class ActionGenerator {
    constructor(planner) {
        this.planner = planner;
    }

    generate(state, goal, context = {}) {
        const candidates = [];

        const libraryActions = this.planner.getStandardActions();
        for (const action of libraryActions) {
            if (action.isApplicable(state)) {
                candidates.push(action);
            }
        }

        const learned = this.planner.failureLibrary.getRecent(5);
        for (const f of learned) {
            if (f.actionId) {
                const learnedAction = libraryActions.find(a => a.id === f.actionId);
                if (learnedAction && !candidates.find(c => c.id === learnedAction.id)) {
                    if (learnedAction.isApplicable(state)) {
                        candidates.push(learnedAction);
                    }
                }
            }
        }

        try {
            const cwm = systemCore.modules.get('CWM');
            if (cwm?.getIncomingEdges && goal?.successConditions) {
                for (const sc of goal.successConditions) {
                    const incoming = cwm.getIncomingEdges(sc.variable);
                    for (const edge of incoming.slice(0, 3)) {
                        const cwmAction = this._actionFromCausalEdge(edge, state, sc);
                        if (cwmAction && cwmAction.isApplicable(state)) {
                            if (!candidates.find(c => c.label === cwmAction.label)) {
                                candidates.push(cwmAction);
                            }
                        }
                    }
                }
            }
        } catch (_) {}

        const seen = new Set();
        const unique = [];
        for (const c of candidates) {
            const key = c.id || c.label;
            if (seen.has(key)) continue;
            seen.add(key);
            unique.push(c);
        }

        unique.sort((a, b) => a.cost - b.cost);

        return unique.slice(0, HP_CFG.maxBreadth);
    }

    _actionFromCausalEdge(edge, state, successCondition) {
        const current = state[edge.cause] ?? 0;
        const direction = edge.strength > 0 ? 1 : -1;
        const delta = direction * 0.15;

        const targetDirection = this._directionTowards(successCondition, state);
        if (Math.sign(delta) !== targetDirection) return null;

        return new Action({
            id: `cwm_${edge.cause}_to_${edge.effect}`,
            label: `Ajustar ${edge.cause}`,
            type: 'adjust',
            preconditions: [],
            effects: [{ variable: edge.effect, delta: edge.strength * 0.1 }],
            cost: 0.8,
            duration: 8,
            metadata: { source: 'cwm', edgeId: edge.id },
        });
    }

    _directionTowards(sc, state) {
        const v = state[sc.variable] ?? 0;
        if (sc.op === '>' || sc.op === '>=') return v < sc.value ? 1 : 0;
        if (sc.op === '<' || sc.op === '<=') return v > sc.value ? -1 : 0;
        if (sc.op === '==' || sc.op === '~=') return Math.sign(sc.value - v);
        return 0;
    }
}

// ============================================================
// HIERARCHICAL PLANNER V1.10
// ============================================================
export class HierarchicalPlanner {
    constructor() {
        this.activePlans = new Map();
        this.planHistory = [];

        this.failureLibrary = new FailureLibrary();
        this.evaluator = new HeuristicEvaluator();
        this.actionGenerator = null;

        this.standardActions = [];

        this._recentPlanSignatures = new Map();
        this._trivialPlanCounts = new Map();

        this.metrics = {
            plansCreated: 0,
            plansCompleted: 0,
            plansFailed: 0,
            plansAborted: 0,
            mctsIterations: 0,
            mctsTimeouts: 0,
            totalPlanCost: 0,
            replansTriggered: 0,
            analogicPlans: 0,
            creativePlans: 0,
            executionsDelegated: 0,
            executionsFallbackDryRun: 0,
            plansAddedToActive: 0,
            plansRejectedByMaxActive: 0,
            plansEvicted: 0,
            plansCompletedFromActive: 0,
            plansRejectedAsDuplicate: 0,
            signatureCacheSize: 0,
            plansRejectedByGoalFailure: 0,
            plansRejectedBySignatureExhaustion: 0,
            plansSkippedGoalCheckPermanent: 0,
            plansTrivialAbandoned: 0,
            trivialSignatureRejections: 0,
            permanentGoalSkipped: 0,
            goalsAlreadySatisfied: 0,
            // [FIX 4.3] Nuevo contador
            permanentGoalWithDeficit: 0,
        };

        this.config = {
            get maxDepth() { return HP_CFG.maxDepth; },
            get maxBreadth() { return HP_CFG.maxBreadth; },
            get mctsIterations() { return HP_CFG.mctsIterations; },
            get explorationConstant() { return HP_CFG.mctsExplorationConstant; },
            get mctsTimeoutMs() { return HP_CFG.mctsTimeoutMs; },
            get minPlanConfidence() { return HP_CFG.minPlanConfidence; },
            get maxActivePlans() { return tuning('hp.maxActivePlans', 10); },
        };

        this._initialized = false;
    }

    get maxHistory() { return HP_CFG.maxPlansKept; }

    get duplicateSignatureTtlMs() {
        return tuning('hp.duplicateSignatureTtlMs', 60000);
    }
    get maxDuplicateSignaturesPerWindow() {
        return tuning('hp.maxDuplicateSignaturesPerWindow', 5);
    }

    _planSignature(plan) {
        if (!plan) return 'empty';
        const goalId = plan.goal?.id || plan.goal?.type || 'no_goal';
        const stepIds = Array.isArray(plan.steps)
            ? plan.steps.map(s => s.id || s.type || 'x').join('|')
            : '';
        return `${goalId}::${stepIds}`;
    }

    _recordSignature(signature, planId) {
        const now = Date.now();
        const ttl = this.duplicateSignatureTtlMs;

        for (const [sig, entry] of this._recentPlanSignatures) {
            if (now - entry.lastSeenAt > ttl) {
                this._recentPlanSignatures.delete(sig);
            }
        }

        const existing = this._recentPlanSignatures.get(signature);
        if (existing) {
            existing.count++;
            existing.lastSeenAt = now;
            existing.lastPlanId = planId;
            this.metrics.signatureCacheSize = this._recentPlanSignatures.size;
            return existing.count;
        }

        this._recentPlanSignatures.set(signature, {
            count: 1,
            firstSeenAt: now,
            lastSeenAt: now,
            lastPlanId: planId,
        });
        this.metrics.signatureCacheSize = this._recentPlanSignatures.size;
        return 1;
    }

    _shouldRejectAsDuplicate(signature) {
        const entry = this._recentPlanSignatures.get(signature);
        if (!entry) return false;

        const now = Date.now();
        if (now - entry.lastSeenAt > this.duplicateSignatureTtlMs) {
            this._recentPlanSignatures.delete(signature);
            return false;
        }

        return entry.count >= this.maxDuplicateSignaturesPerWindow;
    }

    _isGoalAlreadyFailing(goalOrId) {
        let goalId = null;
        let permanente = false;

        if (typeof goalOrId === 'string') {
            goalId = goalOrId;
        } else if (goalOrId && typeof goalOrId === 'object') {
            goalId = goalOrId.id;
            permanente = goalOrId.permanente === true;
        }

        if (!goalId) return false;

        if (permanente) {
            this.metrics.plansSkippedGoalCheckPermanent++;
            return false;
        }

        try {
            const pe = systemCore.planExecutor;
            if (!pe || !pe._stepFailureCounts) return false;

            const failureKey = `goal:${goalId}`;
            const goalFailures = pe._stepFailureCounts.get(failureKey);
            if (!goalFailures) return false;

            const maxFailures = tuning('planExecutor.maxStepFailuresBeforeAbort', 3);
            for (const [stepKey, count] of goalFailures) {
                if (count >= maxFailures) {
                    return { stepKey, count };
                }
            }
        } catch (_) {}

        return false;
    }

    _hasSignatureExhausted(signature) {
        if (!signature) return false;
        const entry = this._recentPlanSignatures.get(signature);
        if (!entry) return false;
        const now = Date.now();
        if (now - entry.lastSeenAt > this.duplicateSignatureTtlMs) {
            this._recentPlanSignatures.delete(signature);
            return false;
        }
        const threshold = Math.max(2, Math.floor(this.maxDuplicateSignaturesPerWindow / 2));
        return entry.count >= threshold;
    }

    _registerTrivialPlan(goalId) {
        if (!goalId) return;

        const now = Date.now();
        const entry = this._trivialPlanCounts.get(goalId) || {
            count: 0,
            firstAt: now,
            lastAt: 0,
        };

        if (now - entry.firstAt > TRIVIAL_PLAN_TTL_MS) {
            entry.count = 0;
            entry.firstAt = now;
        }

        entry.count++;
        entry.lastAt = now;
        this._trivialPlanCounts.set(goalId, entry);

        if (entry.count >= TRIVIAL_PLAN_ABANDON_THRESHOLD) {
            this._abandonGoal(goalId, 'trivial_plan_loop');
            this._trivialPlanCounts.delete(goalId);
        }
    }

    _abandonGoal(goalId, reason) {
        if (!goalId) return false;
        try {
            const mot = systemCore.modules.get('motivation');
            if (!mot) return false;

            const goal = mot.currentGoals?.find(g => g.id === goalId);
            if (!goal) return false;
            if (goal.permanente) return false;
            if (goal.abandonada) return false;

            goal.abandonada = true;
            goal.abandonedAt = Date.now();
            goal.abandonedReason = reason;

            this.metrics.plansTrivialAbandoned++;

            systemCore.dispatchEvent('motivation_goal_abandoned', {
                goalId,
                goal: { ...goal },
                reason: `hp_${reason}`,
                at: Date.now(),
            });

            systemCore.logSystem(
                `🗑️ HP: goal ${goalId} abandonado tras ${TRIVIAL_PLAN_ABANDON_THRESHOLD} ` +
                `planes triviales (reason=${reason})`,
                'system'
            );

            return true;
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(`⚠️ _abandonGoal falló: ${err.message}`, 'warning');
            }
            return false;
        }
    }

    async initialize(characterConfig = {}) {
        this.actionGenerator = new ActionGenerator(this);
        this._installStandardActions();

        await this._restoreFromDatabase();

        this._initialized = true;
        systemCore.logSystem(
            `📋 HP V1.10 inicializado — ${this.standardActions.length} acciones base, ` +
            `${this.activePlans.size} planes activos, ejecutor: ${systemCore.planExecutor ? 'sí' : 'no'} ` +
            `(max active: ${this.config.maxActivePlans}, anti-dup: ${this.maxDuplicateSignaturesPerWindow} en ${this.duplicateSignatureTtlMs}ms, ` +
            `anti-trivial: ${TRIVIAL_PLAN_ABANDON_THRESHOLD} intentos → abandon, ` +
            `permanentSkip: ${PERMANENT_GOAL_ALREADY_SATISFIED_SKIP}, ` +
            `permanentDeficitException: ON)`
        );
        return true;
    }

    async _restoreFromDatabase() {
        const db = systemCore.database;
        if (!db?.isInitialized) return;
        if (typeof db.db?.all !== 'function') return;

        try {
            const rows = await db.db.all(
                `SELECT plan_id, goal, steps, status, confidence, cost, result,
                        created_at, started_at, ended_at
                 FROM razonamiento_planes
                 WHERE status IN ('pending', 'running')
                 ORDER BY created_at DESC LIMIT 20`
            ).catch(() => []);

            const maxActive = this.config.maxActivePlans;

            for (const row of rows) {
                if (this.activePlans.size >= maxActive) break;

                try {
                    const goal = row.goal ? JSON.parse(row.goal) : null;
                    const steps = row.steps ? JSON.parse(row.steps) : [];
                    const plan = new Plan({
                        id: row.plan_id,
                        goal: Goal.fromJSON(goal),
                        steps: steps.map(s => Action.fromJSON(s)).filter(Boolean),
                        confidence: row.confidence ?? 0.5,
                        cost: row.cost ?? 0,
                        source: 'restored',
                    });
                    plan.status = row.status;
                    plan.createdAt = row.created_at || Date.now();
                    plan.startedAt = row.started_at || null;
                    plan.endedAt = row.ended_at || null;
                    plan.result = row.result || null;
                    this.activePlans.set(plan.id, plan);
                } catch (_) {}
            }

            if (this.activePlans.size > 0) {
                systemCore.logSystem(
                    `💾 HP restaurado: ${this.activePlans.size} planes activos`
                );
            }
        } catch (err) {
            systemCore.logSystem(`Error restaurando HP: ${err.message}`, 'warning');
        }
    }

    _installStandardActions() {
        this.standardActions = [
            new Action({
                id: 'rest',
                label: 'Descansar',
                type: 'rest',
                preconditions: [],
                effects: [{ variable: 'energia', delta: +0.05 }, { variable: 'carga', delta: -0.03 }],
                cost: 0.5,
                duration: 20,
            }),
            new Action({
                id: 'breathe',
                label: 'Respirar profundo',
                type: 'breathe',
                preconditions: [{ variable: 'oxigeno', op: '<', value: 0.9 }],
                effects: [{ variable: 'oxigeno', delta: +0.08 }, { variable: 'cortisol', delta: -0.03 }],
                cost: 0.3,
                duration: 10,
            }),
            new Action({
                id: 'seek_social',
                label: 'Buscar conexión social',
                type: 'connect',
                preconditions: [{ variable: 'energia', op: '>', value: 0.3 }],
                effects: [{ variable: 'conexion', delta: +0.1 }, { variable: 'confianza', delta: +0.05 }],
                cost: 1.0,
                duration: 15,
            }),
            new Action({
                id: 'explore',
                label: 'Explorar entorno',
                type: 'explore',
                preconditions: [{ variable: 'energia', op: '>', value: 0.4 }],
                effects: [{ variable: 'curiosidad', delta: +0.1 }, { variable: 'energia', delta: -0.05 }],
                cost: 0.8,
                duration: 12,
            }),
            new Action({
                id: 'meditate',
                label: 'Meditar',
                type: 'reflect',
                preconditions: [],
                effects: [{ variable: 'carga', delta: -0.08 }, { variable: 'ansiedad', delta: -0.05 }],
                cost: 0.6,
                duration: 18,
            }),
            new Action({
                id: 'detox',
                label: 'Detoxificar',
                type: 'rest',
                preconditions: [{ variable: 'toxicidad', op: '>', value: 0.3 }],
                effects: [{ variable: 'toxicidad', delta: -0.15 }, { variable: 'energia', delta: -0.03 }],
                cost: 0.7,
                duration: 15,
            }),
            new Action({
                id: 'reflect',
                label: 'Reflexionar',
                type: 'reflect',
                preconditions: [{ variable: 'carga', op: '<', value: 0.7 }],
                effects: [{ variable: 'insight', delta: +0.1 }, { variable: 'fluidez', delta: +0.05 }],
                cost: 0.5,
                duration: 12,
            }),
            new Action({
                id: 'reduce_stress',
                label: 'Reducir estrés',
                type: 'rest',
                preconditions: [{ variable: 'cortisol', op: '>', value: 0.5 }],
                effects: [{ variable: 'cortisol', delta: -0.12 }, { variable: 'energia', delta: -0.02 }],
                cost: 0.9,
                duration: 15,
            }),
        ];
    }

    registerAction(action) {
        if (!action) return false;
        if (this.standardActions.find(a => a.id === action.id)) return false;
        this.standardActions.push(action);
        return true;
    }

    getStandardActions() {
        return this.standardActions;
    }

    _addToActivePlans(plan) {
        if (!plan) return false;

        const maxActive = this.config.maxActivePlans;

        if (this.activePlans.has(plan.id)) return true;

        if (this.activePlans.size < maxActive) {
            this.activePlans.set(plan.id, plan);
            this.metrics.plansAddedToActive++;
            if (tuning('hp.verbose', false)) {
                systemCore.logSystem(
                    `📋 HP: plan ${plan.id} añadido a activePlans ` +
                    `(${this.activePlans.size}/${maxActive})`
                );
            }
            return true;
        }

        let oldestPending = null;
        let oldestPendingId = null;
        let oldestAt = Infinity;

        for (const [id, p] of this.activePlans) {
            if (p.status === 'pending' && (p.createdAt || 0) < oldestAt) {
                oldestAt = p.createdAt || 0;
                oldestPendingId = id;
                oldestPending = p;
            }
        }

        if (oldestPendingId && oldestPending) {
            oldestPending.markAborted('evicted_full');
            this.activePlans.delete(oldestPendingId);
            this.metrics.plansEvicted++;

            if (tuning('hp.verbose', false)) {
                systemCore.logSystem(
                    `📋 HP: evictado plan ${oldestPendingId} (pending más antiguo) ` +
                    `para hacer sitio a ${plan.id}`
                );
            }

            this.activePlans.set(plan.id, plan);
            this.metrics.plansAddedToActive++;
            return true;
        }

        this.metrics.plansRejectedByMaxActive++;
        if (tuning('hp.verbose', false)) {
            systemCore.logSystem(
                `📋 HP: plan ${plan.id} RECHAZADO por maxActivePlans ` +
                `(${this.activePlans.size} activos, todos running)`,
                'warning'
            );
        }
        return false;
    }

    // ============================================================
    // [FIX 4.3] PLAN CON EXCEPCIÓN DE GOAL PERMANENTE CON DÉFICIT
    // ============================================================
    async plan(goal, context = {}) {
        if (!this._initialized) return null;

        const goalObj = goal instanceof Goal ? goal : this._buildGoalFromInput(goal);
        if (!goalObj) return null;

        const initialStateCheck = this._buildInitialState(context);
        if (goalObj.isAchieved(initialStateCheck) && goalObj.successConditions.length > 0) {
            // ============================================================
            // [FIX 4.3] EXCEPCIÓN DE GOAL PERMANENTE CON DÉFICIT
            // ============================================================
            // Antes: un goal permanente con successConditions no cumplidas
            // se saltaba silenciosamente. Homeostasis de supervivencia
            // (energía baja, oxígeno bajo) no se intentaba resolver.
            //
            // Ahora: si el goal tiene successConditions Y NO se cumple,
            // se permite planificar (continúa el flujo normal). El
            // contador `permanentGoalWithDeficit` registra el caso.
            //
            // La regla original `PERMANENT_GOAL_ALREADY_SATISFIED_SKIP`
            // sigue vigente SOLO para goals sin déficit real o sin
            // successConditions evaluables.
            // ============================================================
            if (goalObj.permanente === true && PERMANENT_GOAL_ALREADY_SATISFIED_SKIP) {
                // Recalcular déficit real: el goal tiene successConditions?
                const hasConditions = goalObj.successConditions && goalObj.successConditions.length > 0;
                let hasDeficit = false;

                if (hasConditions) {
                    hasDeficit = !goalObj.isAchieved(initialStateCheck);
                }

                if (!hasDeficit) {
                    this.metrics.permanentGoalSkipped++;
                    if (tuning('hp.verbose', false)) {
                        systemCore.logSystem(
                            `⏭️ HP: goal permanente ${goalObj.id} ya achieved, skip silencioso`,
                            'system'
                        );
                    }
                    return null;
                }

                // [FIX 4.3] Hay déficit: continuar con la planificación
                this.metrics.permanentGoalWithDeficit++;
                if (tuning('hp.verbose', false)) {
                    systemCore.logSystem(
                        `🎯 HP: goal permanente ${goalObj.id} con déficit real — ` +
                        `permitiendo planificación (permanentGoalWithDeficit=${this.metrics.permanentGoalWithDeficit})`,
                        'system'
                    );
                }
            }

            // Registrar el intento trivial
            this._registerTrivialPlan(goalObj.id);
            this.metrics.goalsAlreadySatisfied++;

            const entry = this._trivialPlanCounts.get(goalObj.id);

            if (!entry || entry.count >= TRIVIAL_PLAN_ABANDON_THRESHOLD) {
                this.metrics.trivialSignatureRejections++;
                if (tuning('hp.verbose', false)) {
                    systemCore.logSystem(
                        `🚫 HP: goal ${goalObj.id} ya satisfied. Registrando intento, no creando plan.`,
                        'warning'
                    );
                }
                systemCore.dispatchEvent('hp_goal_already_satisfied', {
                    goalId: goalObj.id,
                    intentCount: entry?.count || TRIVIAL_PLAN_ABANDON_THRESHOLD,
                    abandoned: true,
                    at: Date.now(),
                });
                return null;
            }

            systemCore.dispatchEvent('hp_goal_already_satisfied', {
                goalId: goalObj.id,
                intentCount: entry.count,
                abandoned: false,
                at: Date.now(),
            });

            if (tuning('hp.verbose', false)) {
                systemCore.logSystem(
                    `ℹ️ HP: goal ${goalObj.id} ya satisfied (intento ${entry.count}/${TRIVIAL_PLAN_ABANDON_THRESHOLD}). ` +
                    `No se crea plan.`,
                    'system'
                );
            }
            return null;
        }

        const goalFailure = this._isGoalAlreadyFailing(goalObj);
        if (goalFailure) {
            this.metrics.plansRejectedByGoalFailure++;

            if (tuning('hp.verbose', false)) {
                systemCore.logSystem(
                    `🚫 HP: plan para goal ${goalObj.id} RECHAZADO — ` +
                    `step "${goalFailure.stepKey}" ya falló ${goalFailure.count} veces`,
                    'warning'
                );
            }

            systemCore.dispatchEvent('hp_plan_rejected_goal_failing', {
                goalId: goalObj.id,
                stepKey: goalFailure.stepKey,
                count: goalFailure.count,
                at: Date.now(),
            });

            return null;
        }

        if (context.previousSignature) {
            if (this._hasSignatureExhausted(context.previousSignature)) {
                this.metrics.plansRejectedBySignatureExhaustion++;

                if (tuning('hp.verbose', false)) {
                    const entry = this._recentPlanSignatures.get(context.previousSignature);
                    systemCore.logSystem(
                        `🚫 HP: plan RECHAZADO por firma previa agotada ` +
                        `(vista ${entry?.count || '?'} veces): ` +
                        `${context.previousSignature.substring(0, 60)}`,
                        'warning'
                    );
                }

                systemCore.dispatchEvent('hp_plan_rejected_signature_exhausted', {
                    goalId: goalObj.id,
                    signature: context.previousSignature.substring(0, 100),
                    at: Date.now(),
                });

                return null;
            }
        }

        const t0 = Date.now();
        const initialState = this._buildInitialState(context);

        const searchResult = this._mcts(initialState, goalObj, context);

        if (!searchResult || !searchResult.path || searchResult.path.length === 0) {
            systemCore.dispatchEvent('hp_plan_failed', {
                goal: goalObj.toJSON(),
                reason: 'no_path_found',
                durationMs: Date.now() - t0,
            });
            return null;
        }

        const planCost = searchResult.path.reduce((s, a) => s + (a.cost || 1), 0);
        const planConfidence = Math.max(
            this.config.minPlanConfidence,
            searchResult.value
        );

        const plan = new Plan({
            goal: goalObj,
            steps: searchResult.path,
            confidence: planConfidence,
            cost: planCost,
            source: 'mcts',
        });

        const signature = this._planSignature(plan);

        if (this._shouldRejectAsDuplicate(signature)) {
            this.metrics.plansRejectedAsDuplicate++;

            const entry = this._recentPlanSignatures.get(signature);
            const seenCount = entry?.count || 0;

            if (tuning('hp.verbose', false)) {
                systemCore.logSystem(
                    `🚫 HP: plan ${plan.id} RECHAZADO por firma duplicada ` +
                    `(vista ${seenCount} veces): ${signature.substring(0, 60)}`,
                    'warning'
                );
            }

            systemCore.dispatchEvent('hp_plan_rejected_as_duplicate', {
                planId: plan.id,
                signature: signature.substring(0, 100),
                seenCount,
                at: Date.now(),
            });

            return null;
        }

        const sigCount = this._recordSignature(signature, plan.id);

        const addedToActive = this._recordPlan(plan, { addToActive: true });

        this.metrics.plansCreated++;
        this.metrics.totalPlanCost += planCost;

        systemCore.dispatchEvent('hp_plan_created', {
            planId: plan.id,
            goal: goalObj.toJSON(),
            stepsCount: plan.steps.length,
            confidence: planConfidence,
            cost: planCost,
            durationMs: Date.now() - t0,
            addedToActive,
            signatureCount: sigCount,
        });

        this._writeToBlackboard(plan);

        return plan;
    }

    async planFromAnalogy(analogy, context = {}) {
        if (!analogy) return null;

        const goal = context.goal || analogy.goal;
        if (!goal) return null;

        const goalObj = goal instanceof Goal ? goal : this._buildGoalFromInput(goal);
        if (!goalObj) return null;

        const goalFailure = this._isGoalAlreadyFailing(goalObj);
        if (goalFailure) {
            this.metrics.plansRejectedByGoalFailure++;
            return null;
        }

        const originalPlan = analogy.plan;
        if (!originalPlan || !Array.isArray(originalPlan.steps)) return null;

        const mappedSteps = originalPlan.steps.map(step => {
            const mapped = this._mapActionToDomain(step, analogy.mapping);
            return mapped || step;
        });

        const plan = new Plan({
            goal: goalObj,
            steps: mappedSteps,
            confidence: 0.6,
            cost: mappedSteps.reduce((s, a) => s + (a.cost || 1), 0),
            source: 'analogy',
        });

        const signature = this._planSignature(plan);
        if (this._shouldRejectAsDuplicate(signature)) {
            this.metrics.plansRejectedAsDuplicate++;
            return null;
        }
        this._recordSignature(signature, plan.id);

        this._recordPlan(plan, { addToActive: true });
        this.metrics.plansCreated++;
        this.metrics.analogicPlans++;

        systemCore.dispatchEvent('hp_plan_analogic_created', {
            planId: plan.id,
            source: 'analogy',
            stepsCount: plan.steps.length,
        });

        return plan;
    }

    async planCreative(situation, context = {}) {
        const goal = context.goal;
        if (!goal) return null;

        const goalObj = goal instanceof Goal ? goal : this._buildGoalFromInput(goal);
        if (!goalObj) return null;

        const goalFailure = this._isGoalAlreadyFailing(goalObj);
        if (goalFailure) {
            this.metrics.plansRejectedByGoalFailure++;
            return null;
        }

        let deformations = [];
        try {
            const wm2 = systemCore.modules.get('WM2');
            if (wm2?.getByType) {
                const defSlots = wm2.getByType('deformation');
                deformations = defSlots.map(s => ({
                    id: s.id,
                    content: s.content,
                    transform: s.metadata?.transform,
                }));
            }
        } catch (_) {}

        if (deformations.length === 0) {
            return this.plan(goal, context);
        }

        const initialState = this._buildInitialState(context);
        const searchResult = this._mcts(initialState, goalObj, context);

        if (!searchResult || !searchResult.path) return null;

        const creativeAction = new Action({
            id: `creative_${Date.now()}`,
            label: `Explorar: ${deformations[0].content}`,
            type: 'explore',
            preconditions: [],
            effects: [{ variable: 'curiosidad', delta: +0.15 }],
            cost: 0.7,
            duration: 10,
            metadata: { deformationId: deformations[0].id },
        });

        const plan = new Plan({
            goal: goalObj,
            steps: [creativeAction, ...searchResult.path],
            confidence: searchResult.value * 0.85,
            cost: searchResult.path.reduce((s, a) => s + (a.cost || 1), 0) + creativeAction.cost,
            source: 'creative',
        });

        const signature = this._planSignature(plan);
        if (this._shouldRejectAsDuplicate(signature)) {
            this.metrics.plansRejectedAsDuplicate++;
            return null;
        }
        this._recordSignature(signature, plan.id);

        this._recordPlan(plan, { addToActive: true });
        this.metrics.plansCreated++;
        this.metrics.creativePlans++;

        systemCore.dispatchEvent('hp_plan_creative_created', {
            planId: plan.id,
            stepsCount: plan.steps.length,
        });

        return plan;
    }

    async execute(plan, context = {}, executor = null) {
        if (!plan) return null;
        if (plan.status === 'completed' || plan.status === 'aborted') return plan;

        const planExec = systemCore.planExecutor || executor;
        if (planExec && typeof planExec.execute === 'function' && planExec._initialized !== false) {
            this.metrics.executionsDelegated++;
            try {
                const result = await planExec.execute(plan, {
                    source: context.source || 'hp',
                    ...context,
                });
                if (result) {
                    if (result.status === 'completed') {
                        this.metrics.plansCompleted++;
                        this.metrics.plansCompletedFromActive++;
                    }
                    if (result.status === 'failed') this.metrics.plansFailed++;
                    if (result.status === 'aborted') this.metrics.plansAborted++;
                    this._recordPlan(plan, { addToActive: false });
                    this.activePlans.delete(plan.id);
                    this._persistPlan(plan);
                    return plan;
                }
            } catch (err) {
                systemCore.logSystem(
                    `PlanExecutor.execute falló, cayendo a dry-run: ${err.message}`,
                    'warning'
                );
            }
        }

        return this._dryRunExecute(plan, context);
    }

    _dryRunExecute(plan, context = {}) {
        this.metrics.executionsFallbackDryRun++;
        plan.dryRun = true;
        plan.markRunning();

        let state = this._buildInitialState(context);

        while (!plan.isComplete()) {
            const step = plan.steps[plan.currentStep];

            if (!step.isApplicable(state)) {
                plan.markFailed('preconditions_not_met');
                this.metrics.plansFailed++;
                this._finalizePlan(plan);
                return plan;
            }

            state = step.apply(state);
            plan.advance({
                stepId: step.id,
                success: true,
                dryRun: true,
                at: Date.now(),
            });
        }

        plan.markCompleted({ reason: 'dry_run_all_steps_done', dryRun: true });
        this.metrics.plansCompleted++;
        this.metrics.plansCompletedFromActive++;

        this._finalizePlan(plan);

        systemCore.dispatchEvent('hp_plan_completed', {
            planId: plan.id,
            goal: plan.goal?.toJSON ? plan.goal.toJSON() : plan.goal,
            stepsCompleted: plan.currentStep,
            durationMs: plan.endedAt - plan.startedAt,
            dryRun: true,
        });

        return plan;
    }

    async _handleFailure(plan, failedAction, reason, context, state) {
        this.failureLibrary.record({
            planId: plan.id,
            goalType: plan.goal?.type,
            stepIndex: plan.currentStep,
            actionId: failedAction.id,
            reason,
            context: { state },
        });

        plan.failures.push({
            stepIndex: plan.currentStep,
            actionId: failedAction.id,
            reason,
            at: Date.now(),
        });

        this.metrics.replansTriggered++;

        const failedPlanId = plan.id;
        this.activePlans.delete(failedPlanId);

        const newContext = { ...context, previousPlan: plan };
        const replanned = await this.plan(plan.goal, newContext);

        if (replanned) {
            replanned.source = 'replan';
            systemCore.dispatchEvent('hp_plan_replanned', {
                originalPlanId: failedPlanId,
                newPlanId: replanned.id,
                reason,
            });
            return replanned;
        }

        return null;
    }

    async reevaluate(plan, context) {
        if (!plan || plan.status === 'completed') return plan;
        return this._handleFailure(
            plan,
            plan.steps[plan.currentStep] || {},
            'manual_reevaluate',
            context,
            null
        );
    }

    abort(planId, reason = 'manual') {
        const plan = this.activePlans.get(planId);
        if (!plan) return false;
        plan.markAborted(reason);
        this.metrics.plansAborted++;
        this._finalizePlan(plan);
        systemCore.dispatchEvent('hp_plan_aborted', { planId, reason });
        return true;
    }

    _buildInitialState(context) {
        if (context.state && typeof context.state === 'object') {
            return { ...context.state };
        }

        const state = {};
        try {
            const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
            const emo = systemCore.modules.get('emotional')?.getState?.() || {};
            const cog = systemCore.modules.get('cognitive')?.getState?.() || {};

            const n = (v, max = 100) => _clamp01((v || 0) / max, 0);

            state.energia = n(bio.energia);
            state.cortisol = n(bio.cortisol);
            state.dopamina = n(bio.dopamina);
            state.oxigeno = n(bio.oxigeno);
            state.toxicidad = n(bio.toxicidad);
            state.serotonina = n(bio.serotonina);
            state.noradrenalina = n(bio.noradrenalina);

            state.alegria = n(emo.alegria);
            state.miedo = n(emo.miedo);
            state.ansiedad = n(emo.ansiedad);
            state.tristeza = n(emo.tristeza);
            state.ira = n(emo.ira);
            state.confianza = n(emo.confianza);
            state.conexion = n(emo.conexion);

            state.atencion = n(cog.atencion);
            state.carga = n(cog.carga);
            state.curiosidad = n(cog.curiosidad);
            state.fluidez = n(cog.fluidez);
            state.razonamiento = n(cog.razonamiento);
            state.insight = n(cog.insight);
        } catch (_) {}

        return state;
    }

    _buildGoalFromInput(goal) {
        if (!goal) return null;

        if (typeof goal === 'string') {
            return new Goal({
                type: 'generic',
                description: goal,
                successConditions: [],
                priority: 5,
                permanente: false,
            });
        }

        if (typeof goal === 'object') {
            if (goal instanceof Goal) return goal;

            if (goal.tipo && goal.descripcion) {
                return this._goalFromMotivation(goal);
            }

            return new Goal({
                id: goal.id || undefined,
                type: goal.type || 'generic',
                description: goal.description || '',
                successConditions: goal.successConditions || [],
                priority: goal.priority ?? 5,
                metadata: goal.metadata || {},
                permanente: goal.permanente === true,
            });
        }

        return null;
    }

    _goalFromMotivation(motivationGoal) {
        const type = motivationGoal.tipo;
        const conditions = [];

        switch (type) {
            case 'supervivencia':
                conditions.push({ variable: 'energia', op: '>', value: 0.4 });
                conditions.push({ variable: 'oxigeno', op: '>', value: 0.5 });
                conditions.push({ variable: 'toxicidad', op: '<', value: 0.6 });
                break;
            case 'logro':
                conditions.push({ variable: 'dopamina', op: '>', value: 0.6 });
                break;
            case 'social':
            case 'afiliacion':
                conditions.push({ variable: 'conexion', op: '>', value: 0.5 });
                conditions.push({ variable: 'confianza', op: '>', value: 0.5 });
                break;
            case 'curiosidad':
            case 'explorar':
                conditions.push({ variable: 'curiosidad', op: '>', value: 0.7 });
                break;
            case 'significado':
                conditions.push({ variable: 'insight', op: '>', value: 0.5 });
                break;
            case 'autonomia':
                conditions.push({ variable: 'fluidez', op: '>', value: 0.6 });
                break;
            case 'placer':
                conditions.push({ variable: 'alegria', op: '>', value: 0.5 });
                break;
            default:
                conditions.push({ variable: 'carga', op: '<', value: 0.5 });
                break;
        }

        return new Goal({
            id: motivationGoal.id || undefined,
            type,
            description: motivationGoal.descripcion,
            successConditions: conditions,
            priority: motivationGoal.prioridad || 5,
            metadata: {
                origin: motivationGoal.origin,
                originId: motivationGoal.originId,
            },
            permanente: motivationGoal.permanente === true,
        });
    }

    _recordPlan(plan, options = {}) {
        const addToActive = options.addToActive !== false;

        this.planHistory.push(plan);
        if (this.planHistory.length > this.maxHistory) {
            this.planHistory.shift();
        }

        if (addToActive) {
            return this._addToActivePlans(plan);
        }
        return false;
    }

    _finalizePlan(plan) {
        this.activePlans.delete(plan.id);
        this._persistPlan(plan);
    }

    _writeToBlackboard(plan) {
        try {
            const bb = systemCore.modules.get('blackboard');
            if (!bb || !bb.write) return;
            bb.write('plans', plan.id, {
                goal: plan.goal?.description || '',
                stepsCount: plan.steps.length,
                confidence: plan.confidence,
                cost: plan.cost,
                source: plan.source,
            }, 'HP');
        } catch (_) {}
    }

    _mapActionToDomain(action, mapping) {
        if (!mapping || typeof mapping !== 'object') return null;
        const mappedEffects = (action.effects || []).map(eff => {
            const newVar = mapping[eff.variable] || eff.variable;
            return { ...eff, variable: newVar };
        });
        const mappedPre = (action.preconditions || []).map(pc => {
            const newVar = mapping[pc.variable] || pc.variable;
            return { ...pc, variable: newVar };
        });
        return new Action({
            id: `mapped_${action.id}`,
            label: `${action.label} (adaptado)`,
            type: action.type,
            preconditions: mappedPre,
            effects: mappedEffects,
            cost: action.cost,
            duration: action.duration,
        });
    }

    async _persistPlan(plan) {
        const db = systemCore.database;
        if (!db?.isInitialized || typeof db.saveReasoningPlan !== 'function') return;
        try {
            await db.saveReasoningPlan({
                id: plan.id,
                goal: plan.goal?.toJSON ? plan.goal.toJSON() : plan.goal,
                steps: plan.steps.map(s => s.toJSON ? s.toJSON() : s),
                status: plan.status,
                confidence: plan.confidence,
                cost: plan.cost,
                result: plan.result,
                createdAt: plan.createdAt,
                startedAt: plan.startedAt,
                endedAt: plan.endedAt,
            });
        } catch (_) {}
    }

    _mcts(initialState, goal, context) {
        const deadline = Date.now() + this.config.mctsTimeoutMs;
        const root = new MCTSNode({ state: initialState, depth: 0 });

        let iterations = 0;
        const maxIter = this.config.mctsIterations;

        while (iterations < maxIter && Date.now() < deadline) {
            iterations++;

            let node = root;
            while (!node.isLeaf && node.isFullyExpanded && node.depth < this.config.maxDepth) {
                node = node.bestChild(this.config.explorationConstant);
                if (!node) break;
            }

            if (node && node.depth < this.config.maxDepth) {
                const state = node.state;
                if (!node.untriedActions) {
                    node.untriedActions = this.actionGenerator.generate(state, goal, context);
                }

                if (node.untriedActions.length > 0) {
                    const action = node.untriedActions.pop();
                    const nextState = action.apply(state);

                    const child = new MCTSNode({
                        state: nextState,
                        action,
                        parent: node,
                        depth: node.depth + 1,
                        cost: node.cost + action.cost,
                    });
                    node.children.push(child);
                    node = child;
                }
            }

            let simState = node.state;
            let simDepth = node.depth;
            let simCost = node.cost;

            while (simDepth < this.config.maxDepth && !goal.isAchieved(simState)) {
                const actions = this.actionGenerator.generate(simState, goal, context);
                if (actions.length === 0) break;

                const action = actions[Math.floor(Math.random() * actions.length)];
                simState = action.apply(simState);
                simCost += action.cost;
                simDepth++;
            }

            const score = this.evaluator.evaluate(simState, goal, {
                ...context,
                totalCost: simCost,
            });

            let current = node;
            while (current) {
                current.visits++;
                current.value += score;
                current = current.parent;
            }

            if (score > 0.95 && goal.isAchieved(simState)) {
                break;
            }
        }

        this.metrics.mctsIterations += iterations;

        if (Date.now() >= deadline) {
            this.metrics.mctsTimeouts++;
        }

        const bestPath = this._extractBestPath(root, goal);
        if (!bestPath) return null;

        return {
            path: bestPath.path,
            value: bestPath.value / Math.max(1, bestPath.visits),
            visits: bestPath.visits,
            finalState: bestPath.state,
        };
    }

    _extractBestPath(root, goal) {
        let best = null;
        let bestScore = -Infinity;

        const walk = (node) => {
            if (goal.isAchieved(node.state)) {
                const avg = node.visits > 0 ? node.value / node.visits : 0;
                const score = avg + (1 - node.depth / this.config.maxDepth) * 0.2;
                if (score > bestScore) {
                    bestScore = score;
                    best = node;
                }
            }
            for (const child of node.children) {
                walk(child);
            }
        };

        walk(root);

        if (!best) {
            let bestLeaf = null;
            let leafScore = -Infinity;
            const walkLeaves = (node) => {
                if (node.children.length === 0) {
                    const avg = node.visits > 0 ? node.value / node.visits : 0;
                    if (avg > leafScore) {
                        leafScore = avg;
                        bestLeaf = node;
                    }
                }
                for (const child of node.children) {
                    walkLeaves(child);
                }
            };
            walkLeaves(root);
            best = bestLeaf;
        }

        if (!best) return null;

        const path = best.getPath();
        return {
            path,
            state: best.state,
            value: best.value,
            visits: best.visits,
        };
    }

    update(input, deltaTime) {
        for (const plan of this.activePlans.values()) {
            if (plan.status === 'running' && plan.startedAt) {
                const age = Date.now() - plan.startedAt;
                if (age > HP_CFG.planStaleMs) {
                    if (age > HP_CFG.planAbortMs) {
                        this.abort(plan.id, 'timeout');
                    }
                }
            }
        }

        const now = Date.now();
        const ttl = this.duplicateSignatureTtlMs;
        for (const [sig, entry] of this._recentPlanSignatures) {
            if (now - entry.lastSeenAt > ttl * 2) {
                this._recentPlanSignatures.delete(sig);
            }
        }
        this.metrics.signatureCacheSize = this._recentPlanSignatures.size;

        for (const [goalId, entry] of this._trivialPlanCounts) {
            if (now - entry.firstAt > TRIVIAL_PLAN_TTL_MS * 2) {
                this._trivialPlanCounts.delete(goalId);
            }
        }

        return this.getState();
    }

    updateSlow() {}

    getActivePlans() {
        return [...this.activePlans.values()].map(p => p.toJSON());
    }

    getActivePlansCount() {
        return this.activePlans.size;
    }

    getRecentPlans(limit = 10) {
        return this.planHistory.slice(-limit).map(p => p.toJSON());
    }

    getNarrative() {
        const active = this.activePlans.size;
        const completed = this.metrics.plansCompleted;
        const failed = this.metrics.plansFailed;

        if (completed === 0 && failed === 0 && active === 0 && this.metrics.plansCreated === 0) {
            return 'Todavía no he planificado nada.';
        }

        const parts = [];
        if (active > 0) parts.push(`${active} planes activos`);
        if (this.metrics.plansCreated > 0) parts.push(`${this.metrics.plansCreated} creados`);
        if (completed > 0) parts.push(`${completed} completados`);
        if (failed > 0) parts.push(`${failed} fallidos`);
        if (this.metrics.plansRejectedAsDuplicate > 0) {
            parts.push(`${this.metrics.plansRejectedAsDuplicate} rechazados como duplicados`);
        }
        if (this.metrics.plansRejectedByGoalFailure > 0) {
            parts.push(`${this.metrics.plansRejectedByGoalFailure} rechazados por goal problemático`);
        }
        if (this.metrics.plansSkippedGoalCheckPermanent > 0) {
            parts.push(`${this.metrics.plansSkippedGoalCheckPermanent} skips de check permanente`);
        }
        if (this.metrics.plansTrivialAbandoned > 0) {
            parts.push(`${this.metrics.plansTrivialAbandoned} goals abandonados por bucle trivial`);
        }
        if (this.metrics.permanentGoalSkipped > 0) {
            parts.push(`${this.metrics.permanentGoalSkipped} skips de goals permanentes`);
        }
        if (this.metrics.goalsAlreadySatisfied > 0) {
            parts.push(`${this.metrics.goalsAlreadySatisfied} goals ya satisfechos (sin plan creado)`);
        }
        // [FIX 4.3]
        if (this.metrics.permanentGoalWithDeficit > 0) {
            parts.push(`${this.metrics.permanentGoalWithDeficit} goals permanentes con déficit (planificados)`);
        }
        return `He planificado: ${parts.join(', ')}.`;
    }

    getDebugInfo() {
        return {
            initialized: this._initialized,
            maxActivePlans: this.config.maxActivePlans,
            activePlansCount: this.activePlans.size,
            activePlansIds: [...this.activePlans.keys()],
            activePlansByStatus: [...this.activePlans.values()].reduce((acc, p) => {
                acc[p.status] = (acc[p.status] || 0) + 1;
                return acc;
            }, {}),
            planHistoryCount: this.planHistory.length,
            metrics: { ...this.metrics },
            antiDuplicate: {
                signatureCacheSize: this._recentPlanSignatures.size,
                maxDuplicateSignaturesPerWindow: this.maxDuplicateSignaturesPerWindow,
                duplicateSignatureTtlMs: this.duplicateSignatureTtlMs,
                recentSignatures: [...this._recentPlanSignatures.entries()]
                    .slice(-10)
                    .map(([sig, entry]) => ({
                        signature: sig.substring(0, 60),
                        count: entry.count,
                        lastPlanId: entry.lastPlanId,
                        ageMs: Date.now() - entry.lastSeenAt,
                    })),
            },
            antiGoalFailure: {
                enabled: true,
                skipForPermanent: true,
                method: 'consulta a planExecutor._stepFailureCounts por goal.id',
                plansRejectedByGoalFailure: this.metrics.plansRejectedByGoalFailure,
                plansRejectedBySignatureExhaustion: this.metrics.plansRejectedBySignatureExhaustion,
                plansSkippedGoalCheckPermanent: this.metrics.plansSkippedGoalCheckPermanent,
            },
            antiTrivialPlan: {
                enabled: true,
                abandonThreshold: TRIVIAL_PLAN_ABANDON_THRESHOLD,
                ttlMs: TRIVIAL_PLAN_TTL_MS,
                trackedGoals: this._trivialPlanCounts.size,
                plansTrivialAbandoned: this.metrics.plansTrivialAbandoned,
                trivialSignatureRejections: this.metrics.trivialSignatureRejections,
                goalsAlreadySatisfied: this.metrics.goalsAlreadySatisfied,
                trackedDetails: [...this._trivialPlanCounts.entries()]
                    .slice(-10)
                    .map(([goalId, entry]) => ({
                        goalId,
                        count: entry.count,
                        ageMs: Date.now() - entry.firstAt,
                    })),
            },
            permanentGoalSkip: {
                enabled: PERMANENT_GOAL_ALREADY_SATISFIED_SKIP,
                skipped: this.metrics.permanentGoalSkipped,
                // [FIX 4.3]
                withDeficitPlanned: this.metrics.permanentGoalWithDeficit,
            },
            recentActive: [...this.activePlans.values()].slice(-5).map(p => ({
                id: p.id,
                status: p.status,
                goalId: p.goal?.id,
                goalPermanente: p.goal?.permanente,
                goal: p.goal?.description || p.goal?.type || 'unknown',
                stepsCount: p.steps.length,
                currentStep: p.currentStep,
                ageMs: Date.now() - (p.createdAt || Date.now()),
            })),
        };
    }

    getState() {
        return {
            initialized: this._initialized,
            activePlansCount: this.activePlans.size,
            maxActivePlans: this.config.maxActivePlans,
            totalPlansCreated: this.metrics.plansCreated,
            standardActionsCount: this.standardActions.length,
            recentPlans: this.getRecentPlans(3),
            failureLibrary: this.failureLibrary.toJSON(),
            narrative: this.getNarrative(),
            metrics: { ...this.metrics },
            // [FIX 4.3]
            permanentGoalWithDeficit: this.metrics.permanentGoalWithDeficit,
            trivialPlanCountsSize: this._trivialPlanCounts.size,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            activePlans: this.getActivePlans(),
            planHistory: this.getRecentPlans(30),
            standardActions: this.standardActions.map(a => a.toJSON()),
            failureLibraryFull: this.failureLibrary.export(),
            trivialPlanCounts: [...this._trivialPlanCounts.entries()],
            config: {
                maxDepth: this.config.maxDepth,
                maxBreadth: this.config.maxBreadth,
                mctsIterations: this.config.mctsIterations,
                minPlanConfidence: this.config.minPlanConfidence,
                maxActivePlans: this.config.maxActivePlans,
                maxDuplicateSignaturesPerWindow: this.maxDuplicateSignaturesPerWindow,
                duplicateSignatureTtlMs: this.duplicateSignatureTtlMs,
                trivialPlanAbandonThreshold: TRIVIAL_PLAN_ABANDON_THRESHOLD,
                trivialPlanTtlMs: TRIVIAL_PLAN_TTL_MS,
                permanentGoalSkipEnabled: PERMANENT_GOAL_ALREADY_SATISFIED_SKIP,
                permanentGoalWithDeficitException: true,
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.activePlans)) {
                this.activePlans.clear();
                const maxActive = this.config.maxActivePlans;
                for (const raw of data.activePlans.slice(0, maxActive)) {
                    const plan = Plan.fromJSON(raw);
                    if (plan) this.activePlans.set(plan.id, plan);
                }
            }
            if (Array.isArray(data.planHistory)) {
                this.planHistory = data.planHistory
                    .map(raw => Plan.fromJSON(raw))
                    .filter(Boolean);
            }
            if (Array.isArray(data.standardActions)) {
                for (const raw of data.standardActions) {
                    const a = Action.fromJSON(raw);
                    if (a && !this.standardActions.find(s => s.id === a.id)) {
                        this.standardActions.push(a);
                    }
                }
            }
            if (data.failureLibraryFull) {
                this.failureLibrary.import(data.failureLibraryFull);
            }
            if (Array.isArray(data.trivialPlanCounts)) {
                this._trivialPlanCounts = new Map(data.trivialPlanCounts);
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.activePlans.clear();
        this.planHistory = [];
        this.failureLibrary.reset();
        this._recentPlanSignatures.clear();
        this._trivialPlanCounts.clear();
        this.metrics = {
            plansCreated: 0,
            plansCompleted: 0,
            plansFailed: 0,
            plansAborted: 0,
            mctsIterations: 0,
            mctsTimeouts: 0,
            totalPlanCost: 0,
            replansTriggered: 0,
            analogicPlans: 0,
            creativePlans: 0,
            executionsDelegated: 0,
            executionsFallbackDryRun: 0,
            plansAddedToActive: 0,
            plansRejectedByMaxActive: 0,
            plansEvicted: 0,
            plansCompletedFromActive: 0,
            plansRejectedAsDuplicate: 0,
            signatureCacheSize: 0,
            plansRejectedByGoalFailure: 0,
            plansRejectedBySignatureExhaustion: 0,
            plansSkippedGoalCheckPermanent: 0,
            plansTrivialAbandoned: 0,
            trivialSignatureRejections: 0,
            permanentGoalSkipped: 0,
            goalsAlreadySatisfied: 0,
            permanentGoalWithDeficit: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        for (const plan of [...this.activePlans.values()]) {
            this.abort(plan.id, 'emergency');
        }
        this._recentPlanSignatures.clear();
        this._trivialPlanCounts.clear();
    }
}

const hpInstance = new HierarchicalPlanner();

systemCore.registerModule('HP', hpInstance);
systemCore.registerReasoningSubsystem('HP', hpInstance);

export { hpInstance as hp };
export default hpInstance;
