// src/core/PlanExecutor.js
// V1.7 — Ejecutor REAL de planes del HierarchicalPlanner + anti-bucle
//        + liberación del plan original al replanificar.
//
// CAMBIOS V1.7 (FIX PLAN ZOMBIE EN running 31h):
//   - [FIX CRÍTICO] Nuevo método `_releaseOriginalPlan(plan, reason)`.
//     Cuando `_tryReplan()` produce un plan nuevo, el plan original se
//     marca `aborted('replanned_into_new')` y se elimina EXPLÍCITAMENTE
//     de `HP.activePlans`. Antes quedaba huérfano en `running` para
//     siempre porque `_finalizeExecution()` solo se llamaba en los
//     returns, no en el `continue` del bucle de replan.
//   - [FIX CRÍTICO] El `execution` objeto se actualiza con el nuevo
//     `planId`, `goal`, `stepsTotal` al adoptar el replan. Así el dump
//     refleja el plan realmente en ejecución, no el original.
//   - [FIX] Nuevo contador `metrics.plansAbortedByReplan`.
//   - [FIX] Nuevo contador `metrics.originalPlansReleasedOnReplan`.
//   - [FIX] Nuevo contador `metrics.hpActivePlansCleanedOnReplan`.
//   - [FIX] `getDebugInfo()` expone `hpActivePlansCount` y
//     `hpOrphanPlansDetected` para diagnóstico.
//
// CAMBIOS V1.6 (conservados): goal permanente, contadores, timeout, etc.
// CAMBIOS V1.5 (conservados): goal permanente, contadores, timeout, etc.

import { systemCore } from './SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// LÍMITES DUROS
// ============================================================
const MAX_STEP_FAILURE_PLANS = 200;
const MAX_RECENT_SIGNATURES = 500;

// [FIX V1.7] Umbral para detectar planes huérfanos en HP.activePlans
const HP_ORPHAN_STALE_MS = 5 * 60 * 1000;

export class PlanExecutor {
    constructor() {
        this.activeExecutions = new Map();
        this.completedExecutions = [];
        this.maxCompletedKept = 50;
        this.maxActiveExecutions = 10;

        this._stepFailureCounts = new Map();
        this._recentPlanSignatures = new Map();

        this.metrics = {
            totalExecutions: 0,
            completed: 0,
            failed: 0,
            aborted: 0,
            replansTriggered: 0,
            stepsExecuted: 0,
            stepsFailed: 0,
            dispatchErrors: 0,
            stepsByType: {},
            dispatchErrorsByType: {},
            rejectedByMaxActive: 0,
            rejectedByDisabled: 0,
            rejectedByEmptyPlan: 0,
            plansAbortedByRepeatedFailure: 0,
            identicalReplansRejected: 0,
            stalePurgedFailures: 0,
            stalePurgedSignatures: 0,
            plansRejectedDueToStaleFailure: 0,
            plansAbortedDueToGoalFailure: 0,
            permanentGoalStepFailures: 0,
            // [FIX V1.7]
            plansAbortedByReplan: 0,
            originalPlansReleasedOnReplan: 0,
            hpActivePlansCleanedOnReplan: 0,
        };

        this._initialized = false;
        this._lastExecutionAt = 0;
        this._lastPurgeAt = 0;
    }

    async initialize() {
        this._initialized = true;
        systemCore.logSystem(
            '⚙️ PlanExecutor V1.7 inicializado — anti-bucle por goal.id + ' +
            'liberación del plan original al replanificar ' +
            `(max active: ${this.maxActiveExecutions}, verbose: ${tuning('planExecutor.verbose', false)})`
        );
    }

    get maxStepFailuresBeforeAbort() {
        return tuning('planExecutor.maxStepFailuresBeforeAbort', 3);
    }
    get replanSignatureTtlMs() {
        return tuning('planExecutor.replanSignatureTtlMs', 60000);
    }

    // ============================================================
    // DETECCIÓN DE GOAL PERMANENTE
    // ============================================================
    _isPermanentGoal(plan) {
        if (!plan) return false;
        if (!plan.goal) return false;
        return plan.goal.permanente === true;
    }

    _failureKeyFor(plan) {
        if (!plan) return 'unknown';
        if (plan.goal?.id) return `goal:${plan.goal.id}`;
        if (plan.goalId) return `goal:${plan.goalId}`;
        if (plan.id) return `plan:${plan.id}`;
        return 'unknown';
    }

    // ============================================================
    // FIRMA DE PLAN
    // ============================================================
    _planSignature(plan) {
        if (!plan) return 'empty';
        const goalId = plan.goal?.id || plan.goal?.type || 'no_goal';
        const stepIds = Array.isArray(plan.steps)
            ? plan.steps.map(s => s.id || s.type || 'x').join('|')
            : '';
        return `${goalId}::${stepIds}`;
    }

    _recordPlanSignature(signature) {
        const now = Date.now();
        const ttl = this.replanSignatureTtlMs;

        for (const [sig, entry] of this._recentPlanSignatures) {
            if (now - entry.lastSeenAt > ttl) {
                this._recentPlanSignatures.delete(sig);
            }
        }

        if (this._recentPlanSignatures.size > MAX_RECENT_SIGNATURES) {
            const sorted = [...this._recentPlanSignatures.entries()]
                .sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)
                .slice(0, Math.floor(MAX_RECENT_SIGNATURES * 0.5));
            this._recentPlanSignatures = new Map(sorted);
        }

        const existing = this._recentPlanSignatures.get(signature);
        if (existing) {
            existing.count++;
            existing.lastSeenAt = now;
            return existing.count;
        }

        this._recentPlanSignatures.set(signature, {
            count: 1,
            firstSeenAt: now,
            lastSeenAt: now,
        });
        return 1;
    }

    // ============================================================
    // PURGA DE TRACKING STALE
    // ============================================================
    purgeStaleTracking() {
        const now = Date.now();
        const ttl = this.replanSignatureTtlMs;

        const sigsBefore = this._recentPlanSignatures.size;
        for (const [sig, entry] of this._recentPlanSignatures) {
            if (now - entry.lastSeenAt > ttl) {
                this._recentPlanSignatures.delete(sig);
            }
        }
        const purgedSignatures = sigsBefore - this._recentPlanSignatures.size;
        this.metrics.stalePurgedSignatures += purgedSignatures;

        const activeGoalKeys = new Set();

        for (const exec of this.activeExecutions.values()) {
            if (exec.planId) activeGoalKeys.add(`plan:${exec.planId}`);
        }

        try {
            const hp = systemCore.modules.get('HP');
            if (hp?.activePlans) {
                for (const plan of hp.activePlans.values()) {
                    if (plan.goal?.permanente === true) continue;
                    if (plan.goal?.id) activeGoalKeys.add(`goal:${plan.goal.id}`);
                    if (plan.id) activeGoalKeys.add(`plan:${plan.id}`);
                }
            }
        } catch (_) {}

        try {
            const mot = systemCore.modules.get('motivation');
            if (mot?.currentGoals) {
                for (const g of mot.currentGoals) {
                    if (g.completada || g.abandonada || g.id === undefined) continue;
                    if (g.permanente === true) continue;
                    activeGoalKeys.add(`goal:${g.id}`);
                }
            }
        } catch (_) {}

        const failuresBefore = this._stepFailureCounts.size;
        for (const key of this._stepFailureCounts.keys()) {
            if (!activeGoalKeys.has(key)) {
                this._stepFailureCounts.delete(key);
            }
        }
        const purgedFailures = failuresBefore - this._stepFailureCounts.size;
        this.metrics.stalePurgedFailures += purgedFailures;

        this._lastPurgeAt = now;

        if (purgedSignatures > 0 || purgedFailures > 0) {
            if (tuning('planExecutor.verbose', false)) {
                systemCore.logSystem(
                    `🧹 PlanExecutor: purgados ${purgedSignatures} signatures, ` +
                    `${purgedFailures} failureCounts ` +
                    `(quedan ${this._recentPlanSignatures.size} / ${this._stepFailureCounts.size})`
                );
            }
        }

        return {
            signatures: this._recentPlanSignatures.size,
            failureCounts: this._stepFailureCounts.size,
            purgedSignatures,
            purgedFailures,
        };
    }

    // ============================================================
    // [FIX V1.7] LIBERAR PLAN ORIGINAL AL REPLANIFICAR
    // ============================================================
    /**
     * Marca el plan original como aborted y lo elimina EXPLÍCITAMENTE
     * de `HP.activePlans`. Sin esto, el plan original queda huérfano
     * en `status: 'running'` con `startedAt` viejo, y
     * `SystemCore._executePendingPlans()` lo re-ejecuta cada ciclo.
     *
     * Es el bug del `plan_1792724701060_ld7n` que lleva 31h en running.
     *
     * @param {Plan} plan
     * @param {string} reason
     * @returns {boolean} true si se liberó de HP.activePlans
     */
    _releaseOriginalPlan(plan, reason = 'replanned_into_new') {
        if (!plan || !plan.id) return false;

        // 1. Marcar como abortado
        try {
            if (typeof plan.markAborted === 'function') {
                plan.markAborted(reason);
            } else {
                plan.status = 'aborted';
                plan.endedAt = Date.now();
            }
        } catch (_) {}

        this.metrics.plansAbortedByReplan++;
        this.metrics.originalPlansReleasedOnReplan++;

        // 2. Eliminar de HP.activePlans
        let cleaned = false;
        try {
            const hp = systemCore.modules.get('HP');
            if (hp?.activePlans?.has(plan.id)) {
                hp.activePlans.delete(plan.id);
                cleaned = true;
                this.metrics.hpActivePlansCleanedOnReplan++;
            }
        } catch (_) {}

        // 3. Notificar
        try {
            systemCore.dispatchEvent('plan_executor_released_original', {
                planId: plan.id,
                reason,
                cleanedFromHp: cleaned,
                at: Date.now(),
            });
        } catch (_) {}

        if (tuning('planExecutor.verbose', false)) {
            systemCore.logSystem(
                `♻️ PlanExecutor: plan original ${plan.id} liberado (${reason})` +
                (cleaned ? ' y eliminado de HP.activePlans' : ''),
                'system'
            );
        }

        return cleaned;
    }

    // ============================================================
    // API PRINCIPAL
    // ============================================================
    async execute(plan, options = {}) {
        if (!this._initialized) {
            this.metrics.rejectedByDisabled++;
            return null;
        }

        if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
            this.metrics.rejectedByEmptyPlan++;
            if (tuning('planExecutor.verbose', false)) {
                systemCore.logSystem(
                    `⚠️ PlanExecutor.execute: plan vacío o sin steps (${plan?.id || 'undefined'})`,
                    'warning'
                );
            }
            return null;
        }

        if (!tuning('planExecutor.enabled', true)) {
            this.metrics.rejectedByDisabled++;
            return null;
        }

        if (this.activeExecutions.size >= this.maxActiveExecutions) {
            this.metrics.rejectedByMaxActive++;
            if (tuning('planExecutor.verbose', false)) {
                systemCore.logSystem(
                    `⚠️ PlanExecutor: límite de ${this.maxActiveExecutions} ejecuciones activas alcanzado. ` +
                    `Rechazando plan ${plan.id}.`,
                    'warning'
                );
            }
            return null;
        }

        const isPermanent = this._isPermanentGoal(plan);
        const failureKey = this._failureKeyFor(plan);

        if (!isPermanent) {
            const existingFailures = this._stepFailureCounts.get(failureKey);
            if (existingFailures) {
                const maxFailures = this.maxStepFailuresBeforeAbort;
                let staleStepKey = null;
                let staleCount = 0;
                for (const [stepKey, count] of existingFailures) {
                    if (count >= maxFailures) {
                        staleStepKey = stepKey;
                        staleCount = count;
                        break;
                    }
                }
                if (staleStepKey) {
                    this.metrics.plansRejectedDueToStaleFailure++;
                    if (tuning('planExecutor.verbose', false)) {
                        systemCore.logSystem(
                            `🚫 PlanExecutor: plan ${plan.id} RECHAZADO — goal ${failureKey} ` +
                            `ya tiene step "${staleStepKey}" con ${staleCount} fallos acumulados`,
                            'warning'
                        );
                    }
                    systemCore.dispatchEvent('plan_executor_rejected_stale_goal', {
                        planId: plan.id,
                        goalKey: failureKey,
                        staleStepKey,
                        staleCount,
                        at: Date.now(),
                    });
                    return null;
                }
            }
        }

        const signature = this._planSignature(plan);
        const seenCount = this._recordPlanSignature(signature);

        if (seenCount > 5 && plan.source === 'replan') {
            this.metrics.identicalReplansRejected++;
            if (tuning('planExecutor.verbose', false)) {
                systemCore.logSystem(
                    `🚫 PlanExecutor: rechazado plan ${plan.id} por firma repetida ` +
                    `(visto ${seenCount} veces)`,
                    'warning'
                );
            }
            return null;
        }

        const verbose = options.verbose === true || tuning('planExecutor.verbose', false);
        const source = options.source || 'unknown';

        const executionId = `exec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const execution = {
            id: executionId,
            planId: plan.id,
            failureKey: isPermanent ? `${failureKey}:permanent` : failureKey,
            source,
            startedAt: Date.now(),
            status: 'running',
            stepResults: [],
            replans: 0,
            goal: plan.goal?.description || plan.goal?.type || 'unknown',
            stepsTotal: plan.steps.length,
            permanent: isPermanent,
        };
        this.activeExecutions.set(executionId, execution);
        this.metrics.totalExecutions++;
        this._lastExecutionAt = Date.now();

        if (!isPermanent && !this._stepFailureCounts.has(failureKey)) {
            this._stepFailureCounts.set(failureKey, new Map());
        }

        if (verbose) {
            systemCore.logSystem(
                `⚙️ ▶️ EXECUTE [${source}] plan ${plan.id} · ` +
                `goal="${execution.goal}" · key=${failureKey}${isPermanent ? ' (PERMANENTE)' : ''} · ` +
                `steps=${plan.steps.length} · ` +
                `confidence=${(plan.confidence ?? 0).toFixed(2)} · ` +
                `sig_visto=${seenCount}x`
            );
        }

        plan.markRunning();

        const maxSteps = options.maxSteps ?? plan.steps.length;

        try {
            let replanCount = 0;
            let stepIndex = 0;
            const maxReplans = tuning('planExecutor.maxReplans', 2);

            while (stepIndex < Math.min(maxSteps, plan.steps.length)) {
                const step = plan.steps[stepIndex];
                const result = await this._executeStep(step, plan, options);

                execution.stepResults.push(result);
                this.metrics.stepsExecuted++;

                const stepType = step.type || step.id || 'unknown';
                this.metrics.stepsByType[stepType] =
                    (this.metrics.stepsByType[stepType] || 0) + 1;

                if (result.success) {
                    plan.advance({
                        stepId: step.id,
                        success: true,
                        at: Date.now(),
                        dispatchedTo: result.dispatchedTo,
                    });

                    if (!isPermanent) {
                        const goalFailures = this._stepFailureCounts.get(failureKey);
                        if (goalFailures) {
                            const stepKey = step.id || step.type || `idx_${stepIndex}`;
                            goalFailures.delete(stepKey);
                        }
                    }

                    stepIndex++;

                    if (verbose) {
                        const deltaStr = result.delta?.significant
                            ? ` Δ=${result.delta.magnitude.toFixed(2)}`
                            : '';
                        systemCore.logSystem(
                            `⚙️   ✓ step[${stepIndex}] "${result.label}" ` +
                            `→ ${result.dispatchedTo} (${result.durationMs}ms)${deltaStr}`
                        );
                    }
                } else {
                    this.metrics.stepsFailed++;

                    const stepKey = step.id || step.type || `idx_${stepIndex}`;

                    if (isPermanent) {
                        this.metrics.permanentGoalStepFailures++;

                        if (verbose) {
                            systemCore.logSystem(
                                `⚙️   ✗ step[${stepIndex}] "${result.label}" FALLÓ (goal permanente, sin tracking): ` +
                                `${result.error || 'unknown'} ` +
                                `(target=${result.dispatchedTo || 'none'})`,
                                'warning'
                            );
                        }
                    } else {
                        const goalFailures = this._stepFailureCounts.get(failureKey);
                        if (goalFailures) {
                            const currentCount = goalFailures.get(stepKey) || 0;
                            goalFailures.set(stepKey, currentCount + 1);

                            const maxFailures = this.maxStepFailuresBeforeAbort;
                            if (currentCount + 1 >= maxFailures) {
                                if (verbose) {
                                    systemCore.logSystem(
                                        `🚫 PlanExecutor: step "${stepKey}" del goal ${failureKey} ` +
                                        `falló ${currentCount + 1} veces. Abortando plan ${plan.id} SIN replan.`,
                                        'warning'
                                    );
                                }

                                plan.markAborted(`goal_step_failed_${currentCount + 1}_times:${stepKey}`);
                                execution.status = 'aborted';
                                this.metrics.aborted++;
                                this.metrics.plansAbortedByRepeatedFailure++;
                                this.metrics.plansAbortedDueToGoalFailure++;

                                systemCore.dispatchEvent('plan_executor_aborted_goal', {
                                    planId: plan.id,
                                    goalKey: failureKey,
                                    stepKey,
                                    failCount: currentCount + 1,
                                    at: Date.now(),
                                });

                                this._finalizeExecution(execution, plan);

                                return {
                                    plan,
                                    status: 'aborted',
                                    stepResults: execution.stepResults,
                                    durationMs: Date.now() - execution.startedAt,
                                    replans: execution.replans,
                                    reason: 'goal_step_failed_repeatedly',
                                };
                            }
                        }

                        if (verbose) {
                            systemCore.logSystem(
                                `⚙️   ✗ step[${stepIndex}] "${result.label}" FALLÓ: ` +
                                `${result.error || 'unknown'} ` +
                                `(target=${result.dispatchedTo || 'none'}, ` +
                                `goalFailures=${(goalFailures?.get(stepKey) || 0)}/${this.maxStepFailuresBeforeAbort})`,
                                'warning'
                            );
                        }
                    }

                    // Intento de replan
                    if (replanCount < maxReplans) {
                        replanCount++;
                        execution.replans++;
                        this.metrics.replansTriggered++;

                        const replanned = await this._tryReplan(
                            plan, step, result.error, options
                        );

                        if (replanned) {
                            const newSignature = this._planSignature(replanned);

                            if (newSignature === signature) {
                                this.metrics.identicalReplansRejected++;
                                if (verbose) {
                                    systemCore.logSystem(
                                        `🚫 PlanExecutor: replan produjo plan idéntico ` +
                                        `(sig=${newSignature.substring(0, 40)}). Abortando.`,
                                        'warning'
                                    );
                                }
                                plan.markAborted('identical_replan');
                                execution.status = 'aborted';
                                this.metrics.aborted++;
                                this._finalizeExecution(execution, plan);
                                return {
                                    plan,
                                    status: 'aborted',
                                    stepResults: execution.stepResults,
                                    durationMs: Date.now() - execution.startedAt,
                                    replans: execution.replans,
                                    reason: 'identical_replan',
                                };
                            }

                            // ============================================================
                            // [FIX V1.7] LIBERAR PLAN ORIGINAL ANTES DE ADOPTAR EL NUEVO
                            // ============================================================
                            // El plan original queda en HP.activePlans con
                            // status:'running' y startedAt viejo. Sin liberarlo
                            // explícitamente, SystemCore._executePendingPlans()
                            // lo re-ejecuta en cada ciclo → zombie de 31h.
                            //
                            // Lo marcamos aborted, lo borramos de HP.activePlans,
                            // y actualizamos `execution` para apuntar al nuevo plan
                            // (mismo executionId porque la ejecución no paró).
                            // ============================================================
                            const originalPlan = plan;
                            this._releaseOriginalPlan(originalPlan, 'replanned_into_new');

                            // Actualizar `execution` para reflejar el nuevo plan
                            execution.planId = replanned.id;
                            execution.goal = replanned.goal?.description
                                || replanned.goal?.type
                                || execution.goal;
                            execution.stepsTotal = replanned.steps.length;
                            execution.failureKey = isPermanent
                                ? `${this._failureKeyFor(replanned)}:permanent`
                                : this._failureKeyFor(replanned);

                            plan = replanned;
                            stepIndex = 0;
                            continue;
                        }
                    }

                    plan.markFailed(result.error || 'step_failed');
                    execution.status = 'failed';
                    this.metrics.failed++;
                    this._finalizeExecution(execution, plan);

                    if (verbose) {
                        systemCore.logSystem(
                            `⚙️ ❌ FIN [${source}] plan ${plan.id} FALLÓ · ` +
                            `steps=${execution.stepResults.length}/${plan.steps.length} · ` +
                            `${Date.now() - execution.startedAt}ms · ` +
                            `razón=${result.error || 'unknown'}` +
                            (isPermanent ? ' (goal permanente)' : '')
                        );
                    }

                    return {
                        plan,
                        status: 'failed',
                        stepResults: execution.stepResults,
                        durationMs: Date.now() - execution.startedAt,
                        replans: execution.replans,
                        permanentGoal: isPermanent,
                    };
                }

                if (options.onStepComplete) {
                    try { options.onStepComplete(step, result); }
                    catch (_) {}
                }
            }

            plan.markCompleted({ reason: 'all_steps_done' });
            execution.status = 'completed';
            this.metrics.completed++;

            if (!isPermanent) {
                this._stepFailureCounts.delete(failureKey);
            }

            this._onPlanCompleted(plan, execution);
            this._finalizeExecution(execution, plan);

            if (verbose) {
                systemCore.logSystem(
                    `⚙️ ✅ FIN [${source}] plan ${plan.id} COMPLETADO · ` +
                    `steps=${execution.stepResults.length}/${plan.steps.length} · ` +
                    `${Date.now() - execution.startedAt}ms · ` +
                    `replans=${execution.replans} · goal=${failureKey}` +
                    (isPermanent ? ' (permanente, contadores no aplican)' : ' (contadores limpiados)')
                );
            }

            return {
                plan,
                status: 'completed',
                stepResults: execution.stepResults,
                durationMs: Date.now() - execution.startedAt,
                replans: execution.replans,
                permanentGoal: isPermanent,
            };

        } catch (err) {
            plan.markAborted(err.message);
            execution.status = 'aborted';
            this.metrics.aborted++;
            this._finalizeExecution(execution, plan);

            if (verbose) {
                systemCore.logSystem(
                    `⚙️ ⚠️ FIN [${source}] plan ${plan.id} ABORTADO · ` +
                    `error=${err.message}`,
                    'warning'
                );
            }

            return {
                plan,
                status: 'aborted',
                stepResults: execution.stepResults,
                durationMs: Date.now() - execution.startedAt,
                error: err.message,
                permanentGoal: isPermanent,
            };
        }
    }

    // ============================================================
    // STEP INDIVIDUAL
    // ============================================================
    async _executeStep(step, plan, options) {
        const t0 = Date.now();
        const before = this._snapshotState();

        const dispatch = this._dispatchStep(step, plan, options);

        let success = false;
        let error = null;
        let dispatchedTo = dispatch.target;
        let delta = null;

        if (!dispatch.ok) {
            error = dispatch.error || 'no_dispatch_target';
            this.metrics.dispatchErrors++;

            const errKey = error.split(':')[0] || 'unknown';
            this.metrics.dispatchErrorsByType[errKey] =
                (this.metrics.dispatchErrorsByType[errKey] || 0) + 1;
        } else {
            try {
                const result = await this._withTimeout(
                    dispatch.promise,
                    tuning('planExecutor.stepTimeoutMs', 5000)
                );
                if (result === false || result === null) {
                    success = false;
                    error = 'module_returned_falsy';
                } else if (typeof result === 'object' && result.success === false) {
                    success = false;
                    error = result.error || 'module_reported_failure';
                } else if (typeof result === 'object' && result.accepted === false) {
                    success = false;
                    error = result.reason || 'module_rejected_action';
                } else {
                    success = true;
                }
            } catch (err) {
                success = false;
                error = err.message || 'dispatch_threw';
            }
        }

        const after = this._snapshotState();
        delta = this._computeDelta(before, after);

        if (success && !delta.significant && tuning('planExecutor.verbose', false)) {
            systemCore.logSystem(
                `⚙️ Step "${step.label || step.id}" ejecutado sin delta significativo`,
                'warning'
            );
        }

        return {
            stepId: step.id,
            label: step.label || step.id,
            type: step.type || step.id,
            success,
            error,
            dispatchedTo,
            delta,
            durationMs: Date.now() - t0,
            at: Date.now(),
        };
    }

    // ============================================================
    // DISPATCH
    // ============================================================
    _dispatchStep(step, plan, options) {
        const type = step.type || step.id || 'generic';
        const dispatchTable = tuning('planExecutor.dispatchTable', {});

        let targetModule = null;

        for (const [mod, types] of Object.entries(dispatchTable)) {
            if (!Array.isArray(types)) continue;
            if (types.includes(type)) {
                targetModule = mod;
                break;
            }
        }

        if (!targetModule && step.id && step.id !== type) {
            for (const [mod, types] of Object.entries(dispatchTable)) {
                if (!Array.isArray(types)) continue;
                if (types.includes(step.id)) {
                    targetModule = mod;
                    break;
                }
            }
        }

        if (!targetModule) {
            targetModule = this._inferModuleFromStep(step);
        }

        if (!targetModule) {
            return {
                ok: false,
                error: `no_target_for_step_type:${type}`,
                target: null,
            };
        }

        const module = systemCore.modules.get(targetModule);
        if (!module) {
            return {
                ok: false,
                error: `module_not_found:${targetModule}`,
                target: targetModule,
            };
        }

        const promise = this._buildDispatchPromise(
            targetModule, module, step, plan, options
        );

        if (!promise) {
            return {
                ok: false,
                error: `no_dispatch_method_for:${targetModule}`,
                target: targetModule,
            };
        }

        return { ok: true, target: targetModule, promise };
    }

    _inferModuleFromStep(step) {
        const id = String(step.id || '').toLowerCase();
        const label = String(step.label || '').toLowerCase();
        const type = String(step.type || '').toLowerCase();
        const combined = `${id} ${label} ${type}`;

        if (/\b(medit|relax|respir|breathe|calm|seren|descans)/.test(combined)) {
            if (systemCore.modules.has('selfcore')) return 'selfcore';
            return 'motor';
        }

        if (/\b(camin|correr|mover|walk|run|mov|explor|locomoc)/.test(combined)) {
            return 'motor';
        }

        if (/\b(habl|convers|conect|social|salud|speak|talk|listen|escuch)/.test(combined)) {
            if (systemCore.modules.has('initiative')) return 'initiative';
            return 'social';
        }

        if (/\b(reflex|reflec|foc|focus|aprend|learn|imagin|razon)/.test(combined)) {
            return 'cognitive';
        }

        if (/\b(ambiente|environment|entorno|interact)/.test(combined)) {
            return 'environment';
        }

        return null;
    }

    _buildDispatchPromise(targetModule, module, step, plan, options) {
        const action = {
            type: step.type || step.id,
            label: step.label,
            goal: plan.goal,
            metadata: step.metadata,
        };

        switch (targetModule) {
            case 'motor': {
                if (typeof module.addToActionQueue === 'function') {
                    return Promise.resolve(module.addToActionQueue({
                        tipo: this._motorType(step),
                        prioridad: this._motorPriority(step, plan),
                        intensidad: 0.7,
                        trigger: 'plan_executor',
                        planId: plan.id,
                    }));
                }
                if (typeof module.handleSituation === 'function') {
                    module.handleSituation(this._situationFromStep(step), 0.5);
                    return Promise.resolve(true);
                }
                return null;
            }

            case 'initiative': {
                if (typeof module._speak === 'function') {
                    const input = systemCore.getState?.() || {};
                    return Promise.resolve(module._speak({
                        emotional: input.modules?.emotional || {},
                        cognitive: input.modules?.cognitive || {},
                        biochemical: input.modules?.biochemical || {},
                        predictive: input.modules?.predictive || {},
                        sleep: input.modules?.sleep || {},
                        _system: { emergency: false, simTime: systemCore.systemTime },
                    }, {
                        forceSelf: true,
                        customReason: `plan:${plan.id}`,
                    }));
                }
                return null;
            }

            case 'environment': {
                if (typeof module.leaveTrace === 'function') {
                    module.leaveTrace(
                        'plan_executor',
                        this._traceType(step),
                        0.5,
                        60000
                    );
                    return Promise.resolve(true);
                }
                if (typeof module.handleSituation === 'function') {
                    module.handleSituation(this._situationFromStep(step), 0.5);
                    return Promise.resolve(true);
                }
                return null;
            }

            case 'selfcore': {
                if (typeof module.proposeAction === 'function') {
                    const accepted = module.proposeAction({
                        type: this._selfcoreType(step),
                        reason: `plan_execution:${plan.id}`,
                        metadata: step.metadata,
                        target: this._selfcoreTarget(step),
                        modulation: this._selfcoreModulation(step),
                    });
                    return Promise.resolve(accepted);
                }
                return null;
            }

            case 'social': {
                const comm = systemCore.modules.get('communityProtocol');
                const recognition = systemCore.modules.get('recognitionSystem');
                if (recognition) {
                    const peers = recognition.getRecognizedPeers?.() || [];
                    if (peers.length > 0 && comm?.greet) {
                        comm.greet(peers[0].id);
                        return Promise.resolve(true);
                    }
                }
                const init = systemCore.modules.get('initiative');
                if (init?._speak) {
                    const input = systemCore.getState?.() || {};
                    return Promise.resolve(init._speak({
                        emotional: input.modules?.emotional || {},
                        cognitive: input.modules?.cognitive || {},
                        biochemical: input.modules?.biochemical || {},
                        predictive: input.modules?.predictive || {},
                        sleep: input.modules?.sleep || {},
                        _system: { emergency: false, simTime: systemCore.systemTime },
                    }, {
                        forceSelf: true,
                        customReason: 'plan_social',
                    }));
                }
                return null;
            }

            case 'cognitive': {
                const cog = systemCore.modules.get('cognitive');
                if (cog && typeof cog.processDecision === 'function') {
                    return Promise.resolve(cog.processDecision(
                        { situacion: 'plan_execution', plan: plan.id },
                        [{
                            utility: 60,
                            intuitive: false,
                            risk: 0.3,
                            text: step.label,
                        }]
                    ));
                }
                return null;
            }

            default:
                return null;
        }
    }

    // ============================================================
    // TYPE HELPERS
    // ============================================================

    _motorType(step) {
        const label = String(step.label || step.id || '').toLowerCase();
        if (/rest|relax|stop|descans|medit/.test(label)) return 'meditar';
        if (/breathe|breath|respir/.test(label)) return 'meditar';
        if (/explore|wander|explor/.test(label)) return 'observar';
        if (/speak|vocal|habl/.test(label)) return 'escribir';
        if (/walk|move|camin/.test(label)) return 'caminar';
        if (/run|sprint|correr/.test(label)) return 'correr';
        return 'observar';
    }

    _motorPriority(step, plan) {
        const goalPriority = plan.goal?.priority || 5;
        return Math.max(1, Math.min(10, Math.round(goalPriority)));
    }

    _situationFromStep(step) {
        const label = String(step.label || step.id || '').toLowerCase();
        if (/rest|relax|medit|descans/.test(label)) return 'reposo';
        if (/breathe|respir/.test(label)) return 'descanso';
        if (/explore|explor/.test(label)) return 'inspiracion';
        if (/reduce stress|cortisol/.test(label)) return 'recuperacion';
        if (/detox|limpiar/.test(label)) return 'limpiar_toxinas';
        if (/social|connect|conect/.test(label)) return 'interaccion_social';
        return 'reposo';
    }

    _traceType(step) {
        const label = String(step.label || step.id || '').toLowerCase();
        if (/calm|rest|descans/.test(label)) return 'calm';
        if (/joy|alegr/.test(label)) return 'joy';
        if (/insight|reflect|reflex/.test(label)) return 'insight';
        if (/mov|camin/.test(label)) return 'movement';
        if (/still|quiet/.test(label)) return 'stillness';
        return 'calm';
    }

    _selfcoreType(step) {
        const label = String(step.label || step.id || '').toLowerCase();
        if (/modulate|adjust|reduce stress/.test(label)) return 'modulate';
        if (/tune|config/.test(label)) return 'tuning';
        if (/silence|silencio/.test(label)) return 'silence';
        if (/speak|share|habl/.test(label)) return 'speak';
        if (/commit/.test(label)) return 'commit';
        if (/rest|descans|medit|breathe/.test(label)) return 'modulate';
        return 'modulate';
    }

    _selfcoreTarget(step) {
        const label = String(step.label || step.id || '').toLowerCase();
        if (/cortisol|stress/.test(label)) return 'biochemical';
        if (/energy|energia|fatiga/.test(label)) return 'biochemical';
        if (/attention|focus|atencion/.test(label)) return 'cognitive';
        if (/calm|seren/.test(label)) return 'emotional';
        return 'biochemical';
    }

    _selfcoreModulation(step) {
        const label = String(step.label || step.id || '').toLowerCase();
        if (/reduce stress|cortisol|relax/.test(label)) return { cortisol: -3 };
        if (/energy|energia/.test(label)) return { energia: +3 };
        if (/calm|seren/.test(label)) return { ansiedad: -3 };
        if (/rest|descans|medit/.test(label)) return { cortisol: -2, energia: +2 };
        return {};
    }

    // ============================================================
    // REPLAN
    // ============================================================
    async _tryReplan(plan, failedStep, error, options) {
        const hp = systemCore.modules.get('HP');
        if (!hp?.plan) return null;
        if (!plan.goal) return null;

        const isPermanent = this._isPermanentGoal(plan);
        const failureKey = this._failureKeyFor(plan);

        if (!isPermanent) {
            const goalFailures = this._stepFailureCounts.get(failureKey);
            if (goalFailures) {
                const stepKey = failedStep?.id || failedStep?.type || 'unknown';
                const currentCount = goalFailures.get(stepKey) || 0;
                if (currentCount >= this.maxStepFailuresBeforeAbort) {
                    if (tuning('planExecutor.verbose', false)) {
                        systemCore.logSystem(
                            `🚫 PlanExecutor._tryReplan: rechazando replan porque ` +
                            `step "${stepKey}" del goal ${failureKey} ya falló ${currentCount} veces`,
                            'warning'
                        );
                    }
                    return null;
                }
            }
        }

        try {
            const newPlan = await hp.plan(plan.goal, {
                ...options,
                previousPlan: plan,
                previousSignature: this._planSignature(plan),
                failedStep,
                error,
            });
            if (newPlan) {
                newPlan.source = 'replan_from_executor';
                systemCore.dispatchEvent('hp_plan_replanned', {
                    originalPlanId: plan.id,
                    newPlanId: newPlan.id,
                    reason: error || 'step_failed',
                });
                return newPlan;
            }
        } catch (err) {
            if (tuning('planExecutor.verbose', false)) {
                systemCore.logSystem(
                    `PlanExecutor: replan falló: ${err.message}`,
                    'warning'
                );
            }
        }
        return null;
    }

    // ============================================================
    // LIFECYCLE
    // ============================================================

    _onPlanCompleted(plan, execution) {
        const mot = systemCore.modules.get('motivation');
        if (mot?.onPlanCompleted && plan.goal?.id) {
            try {
                mot.onPlanCompleted({
                    goalId: plan.goal.id,
                    planId: plan.id,
                    stepsCompleted: plan.currentStep,
                    confidence: plan.confidence,
                });
            } catch (_) {}
        }

        systemCore.dispatchEvent('hp_plan_completed', {
            planId: plan.id,
            goal: plan.goal?.toJSON ? plan.goal.toJSON() : plan.goal,
            stepsCompleted: plan.currentStep,
            durationMs: Date.now() - execution.startedAt,
        });

        if (tuning('planExecutor.verbose', false)) {
            systemCore.logSystem(
                `⚙️ Plan ${plan.id} ejecutado: ${plan.currentStep}/${plan.steps.length} steps`
            );
        }
    }

    _finalizeExecution(execution, plan) {
        execution.endedAt = Date.now();
        execution.durationMs = execution.endedAt - execution.startedAt;
        this.activeExecutions.delete(execution.id);

        if (!execution.permanent && plan?.goal?.id) {
            const mot = systemCore.modules.get('motivation');
            if (mot?.currentGoals) {
                const stillExists = mot.currentGoals.some(
                    g => g.id === plan.goal.id
                        && !g.completada
                        && !g.abandonada
                        && g.permanente !== true
                );
                if (!stillExists && plan.status === 'completed') {
                    this._stepFailureCounts.delete(this._failureKeyFor(plan));
                }
            }
        }

        this.completedExecutions.push({
            id: execution.id,
            planId: execution.planId,
            failureKey: execution.failureKey,
            source: execution.source,
            goal: execution.goal,
            status: execution.status,
            durationMs: execution.durationMs,
            stepsExecuted: execution.stepResults.length,
            stepsTotal: execution.stepsTotal,
            replans: execution.replans,
            endedAt: execution.endedAt,
            permanent: execution.permanent,
        });
        if (this.completedExecutions.length > this.maxCompletedKept) {
            this.completedExecutions.shift();
        }
    }

    _snapshotState() {
        const sc = systemCore;
        const modules = sc.modules;
        const bio = modules.get('biochemical')?.getState?.() || {};
        const emo = modules.get('emotional')?.getState?.() || {};
        const cog = modules.get('cognitive')?.getState?.() || {};
        const mot = modules.get('motor')?.getState?.() || {};
        return {
            bio_energia: bio.energia ?? 50,
            bio_cortisol: bio.cortisol ?? 20,
            bio_toxicidad: bio.toxicidad ?? 0,
            bio_oxigeno: bio.oxigeno ?? 80,
            emo_alegria: emo.alegria ?? 20,
            emo_ansiedad: emo.ansiedad ?? 20,
            cog_carga: cog.carga ?? 30,
            cog_atencion: cog.atencion ?? 60,
            mot_fatiga: mot.fatiga ?? 20,
        };
    }

    _computeDelta(before, after) {
        let magnitude = 0;
        const changes = {};
        for (const k of Object.keys(before)) {
            const d = (after[k] ?? 0) - (before[k] ?? 0);
            if (Math.abs(d) > 0.1) {
                changes[k] = +d.toFixed(3);
                magnitude += Math.abs(d);
            }
        }
        return {
            changes,
            magnitude: +magnitude.toFixed(3),
            significant: magnitude > 1.0,
        };
    }

    _withTimeout(promise, ms) {
        return Promise.race([
            promise,
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`step_timeout_${ms}ms`)), ms).unref?.()
            ),
        ]);
    }

    _describeDispatch(dispatch) {
        if (!dispatch) return 'no-dispatch';
        if (!dispatch.ok) return `error:${dispatch.error || 'unknown'}`;
        return `ok:${dispatch.target || 'no-target'}`;
    }

    // ============================================================
    // CICLO
    // ============================================================

    update() { return this.getState(); }
    updateSlow() {}

    // ============================================================
    // DEBUG / DIAGNÓSTICO
    // ============================================================

    getDebugInfo() {
        // [FIX V1.7] Detectar planes huérfanos en HP.activePlans
        let hpActiveCount = 0;
        let hpOrphanCount = 0;
        const hpOrphanIds = [];

        try {
            const hp = systemCore.modules.get('HP');
            if (hp?.activePlans) {
                const now = Date.now();
                hpActiveCount = hp.activePlans.size;
                for (const [id, plan] of hp.activePlans) {
                    if (plan.status === 'running' &&
                        plan.startedAt &&
                        (now - plan.startedAt) > HP_ORPHAN_STALE_MS &&
                        !this.activeExecutions.has(id)) {
                        let inAnyExecution = false;
                        for (const exec of this.activeExecutions.values()) {
                            if (exec.planId === id) { inAnyExecution = true; break; }
                        }
                        if (!inAnyExecution) {
                            hpOrphanCount++;
                            hpOrphanIds.push({
                                id,
                                status: plan.status,
                                ageMs: now - plan.startedAt,
                                goalId: plan.goal?.id,
                            });
                        }
                    }
                }
            }
        } catch (_) {}

        return {
            initialized: this._initialized,
            enabled: tuning('planExecutor.enabled', true),
            lastExecutionAt: this._lastExecutionAt,
            lastExecutionAgoMs: this._lastExecutionAt
                ? Date.now() - this._lastExecutionAt
                : null,
            maxActiveExecutions: this.maxActiveExecutions,
            maxCompletedKept: this.maxCompletedKept,
            activeExecutionsCount: this.activeExecutions.size,
            completedExecutionsCount: this.completedExecutions.length,
            activeExecutions: [...this.activeExecutions.values()].map(e => ({
                id: e.id,
                planId: e.planId,
                failureKey: e.failureKey,
                source: e.source,
                goal: e.goal,
                status: e.status,
                permanent: e.permanent,
                ageMs: Date.now() - e.startedAt,
                stepResultsCount: e.stepResults.length,
                stepsTotal: e.stepsTotal,
            })),
            recentCompleted: this.completedExecutions.slice(-5),
            metrics: { ...this.metrics },
            // [FIX V1.7] Diagnóstico de HP.activePlans
            hpActivePlansCount: hpActiveCount,
            hpOrphanPlansDetected: hpOrphanCount,
            hpOrphanPlans: hpOrphanIds,
            antiLoop: {
                trackedGoals: this._stepFailureCounts.size,
                recentSignatures: this._recentPlanSignatures.size,
                maxStepFailuresBeforeAbort: this.maxStepFailuresBeforeAbort,
                replanSignatureTtlMs: this.replanSignatureTtlMs,
                maxStepFailurePlans: MAX_STEP_FAILURE_PLANS,
                maxRecentSignatures: MAX_RECENT_SIGNATURES,
                lastPurgeAt: this._lastPurgeAt,
                permanentGoalsTracked: 0,
                goalFailureCounts: [...this._stepFailureCounts.entries()]
                    .slice(-10)
                    .map(([goalKey, stepMap]) => ({
                        goalKey,
                        stepsTracked: stepMap.size,
                        steps: [...stepMap.entries()].map(([stepKey, count]) => ({
                            stepKey,
                            count,
                        })),
                    })),
                recentSignaturesDetail: [...this._recentPlanSignatures.entries()]
                    .slice(-10)
                    .map(([sig, entry]) => ({
                        signature: sig.substring(0, 60),
                        count: entry.count,
                        ageMs: Date.now() - entry.lastSeenAt,
                    })),
            },
            config: {
                stepTimeoutMs: tuning('planExecutor.stepTimeoutMs', 5000),
                maxReplans: tuning('planExecutor.maxReplans', 2),
                verbose: tuning('planExecutor.verbose', false),
            },
        };
    }

    getLastExecutions(limit = 10) {
        const safeLimit = Math.max(1, Math.min(this.maxCompletedKept, limit));
        return this.completedExecutions.slice(-safeLimit);
    }

    getState() {
        return {
            initialized: this._initialized,
            activeExecutions: this.activeExecutions.size,
            completedExecutionsKept: this.completedExecutions.length,
            recentExecutions: this.completedExecutions.slice(-5),
            metrics: { ...this.metrics },
            antiLoop: {
                trackedGoals: this._stepFailureCounts.size,
                recentSignatures: this._recentPlanSignatures.size,
                maxStepFailurePlans: MAX_STEP_FAILURE_PLANS,
                maxRecentSignatures: MAX_RECENT_SIGNATURES,
                lastPurgeAt: this._lastPurgeAt,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allCompleted: this.completedExecutions.slice(-30),
        };
    }

    importData() { return true; }

    reset() {
        this.activeExecutions.clear();
        this.completedExecutions = [];
        this._stepFailureCounts.clear();
        this._recentPlanSignatures.clear();
        this.metrics = {
            totalExecutions: 0,
            completed: 0,
            failed: 0,
            aborted: 0,
            replansTriggered: 0,
            stepsExecuted: 0,
            stepsFailed: 0,
            dispatchErrors: 0,
            stepsByType: {},
            dispatchErrorsByType: {},
            rejectedByMaxActive: 0,
            rejectedByDisabled: 0,
            rejectedByEmptyPlan: 0,
            plansAbortedByRepeatedFailure: 0,
            identicalReplansRejected: 0,
            stalePurgedFailures: 0,
            stalePurgedSignatures: 0,
            plansRejectedDueToStaleFailure: 0,
            plansAbortedDueToGoalFailure: 0,
            permanentGoalStepFailures: 0,
            plansAbortedByReplan: 0,
            originalPlansReleasedOnReplan: 0,
            hpActivePlansCleanedOnReplan: 0,
        };
        this._lastExecutionAt = 0;
        this._lastPurgeAt = 0;
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        for (const [id, exec] of this.activeExecutions) {
            exec.status = 'aborted';
            this.activeExecutions.delete(id);
            this.metrics.aborted++;
        }
        this._stepFailureCounts.clear();
    }
}

export const planExecutor = new PlanExecutor();
