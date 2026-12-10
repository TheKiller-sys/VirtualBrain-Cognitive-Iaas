// src/core/ReasoningCoordinator.js
// V1.4 — Orquestador con COOLDOWNS REDUCIDOS (Fix 5.4).
//
// CAMBIOS V1.4 (Fix 5.4 — cooldowns demasiado largos):
//   - [FIX 5.4] `highUrgencyCooldownMs` 1500 → 500 ms.
//     `baseCooldownMs` 8000 → 4000 ms. Los valores anteriores
//     bloqueaban la deliberación durante demasiado tiempo tras
//     un trigger, lo que producía ventanas de 8s sin poder
//     deliberar aunque llegara un evento urgente. Con 4s, la
//     respuesta es más ágil sin causar thrashing.
//   - [FIX] `getState()` sigue exponiendo los cooldowns activos,
//     ahora con los valores nuevos.
//
// CAMBIOS V1.3 (conservados): BlackboardObserver pre-populate.
// CAMBIOS V1.2 (conservados): auto-invocación, trigger events,
//   cooldown adaptativo, dedup de situaciones.
// CAMBIOS V1.1 (conservados): verificación metabólica, modo degradado,
//   timeout duro, quick sin VC.

import { tuning } from '../config/tuning.js';
import { REASONING_TUNING } from '../config/reasoning-tuning.js';

let _systemCoreProvider = () => null;

export function _setSystemCoreProvider(fn) {
    if (typeof fn === 'function') _systemCoreProvider = fn;
}

function _getSystemCore() {
    try {
        return _systemCoreProvider();
    } catch (_) {
        return null;
    }
}

export class ReasoningCoordinator {
    constructor() {
        this.subsystems = new Map();

        this.metrics = {
            totalDeliberations: 0,
            quickMode: 0,
            deepMode: 0,
            analogicMode: 0,
            creativeMode: 0,
            succeeded: 0,
            failed: 0,
            aborted: 0,
            totalCost: 0,
            totalDurationMs: 0,
            budgetRejections: 0,
            concurrencyRejections: 0,
            timeoutRejections: 0,
            missingSubsystemRejections: 0,
            degradedModeRuns: 0,

            autoInvocationsAttempted: 0,
            autoInvocationsSkippedLowComplexity: 0,
            autoInvocationsSkippedCooldown: 0,
            autoInvocationsSkippedBudget: 0,
            autoInvocationsSkippedEmergency: 0,
            autoInvocationsSkippedSleep: 0,
            autoInvocationsSkippedRateLimit: 0,
            autoInvocationsSkippedCapability: 0,
            autoInvocationsSucceeded: 0,
            triggerEventInvocations: 0,

            prePopulationInvocations: 0,
            prePopulationHintsInjected: 0,
            prePopulationFailed: 0,
        };

        this._initialized = false;
        this._enabled = true;
        this._activeDeliberations = 0;
        this._maxConcurrent = REASONING_TUNING.coordinator.maxConcurrent;

        this._lastDeliberation = null;
        this._lastAutoDeliberationAt = 0;
        this._autoDeliberationsThisMinute = 0;
        this._minuteStartAt = Date.now();

        this._modeStats = {
            quick: { count: 0, avgDurationMs: 0, avgCost: 0, successRate: 0 },
            deep: { count: 0, avgDurationMs: 0, avgCost: 0, successRate: 0 },
            analogic: { count: 0, avgDurationMs: 0, avgCost: 0, successRate: 0 },
            creative: { count: 0, avgDurationMs: 0, avgCost: 0, successRate: 0 },
        };

        this.config = {
            budgetCosts: { ...REASONING_TUNING.coordinator.budgetCosts },
            timeouts: { ...REASONING_TUNING.coordinator.timeoutsMs },
            minBudget: REASONING_TUNING.coordinator.minBudgetToDeliberate,
        };

        this._degradedWarningLogged = false;

        this._recentAutoSituations = [];
        this._recentAutoSituationsMax = 10;
        this._dedupWindowMs = 2000;
    }

    async initialize() {
        const sc = _getSystemCore();
        if (sc?.logSystem) {
            sc.logSystem(
                '🧠 ReasoningCoordinator V1.4 inicializado — ' +
                'cooldowns reducidos (highUrgency=500ms, base=4000ms)'
            );
        }
        this._initialized = true;
        return true;
    }

    registerSubsystem(name, instance) {
        if (!name || !instance) return false;
        this.subsystems.set(name, instance);
        const sc = _getSystemCore();
        if (sc?.logSystem) {
            sc.logSystem(`🧠 ReasoningCoordinator: subsistema registrado "${name}"`);
        }
        return true;
    }

    hasSubsystem(name) { return this.subsystems.has(name); }
    getSubsystem(name) { return this.subsystems.get(name) || null; }

    hasMinimumCapability() {
        return this.hasSubsystem('SAL') && this.hasSubsystem('VC');
    }

    getMissingSubsystems() {
        const required = ['SAL', 'VC'];
        return required.filter(n => !this.hasSubsystem(n));
    }

    shouldAutoDeliberate(situation, options = {}) {
        if (!tuning('reasoningAutoInvoke.enabled', true)) {
            return { should: false, reason: 'disabled', mode: null, urgency: 0 };
        }

        if (!this.hasMinimumCapability()) {
            this.metrics.autoInvocationsSkippedCapability++;
            return { should: false, reason: 'no_capability', mode: null, urgency: 0 };
        }

        const sc = _getSystemCore();
        if (!sc) {
            return { should: false, reason: 'no_system_core', mode: null, urgency: 0 };
        }

        const urgency = this._computeUrgency(situation, options);

        if (tuning('reasoningAutoInvoke.skipOnEmergency', true) &&
            sc.systemState?.emergency) {
            this.metrics.autoInvocationsSkippedEmergency++;
            return { should: false, reason: 'emergency', mode: null, urgency };
        }

        const sleepState = sc.modules?.get?.('sleep')?.getState?.()?.estado;
        const skipOnSleep = tuning('reasoningAutoInvoke.skipOnSleepStates',
            ['sueño_profundo', 'sueño_rem']);
        if (sleepState && skipOnSleep.includes(sleepState)) {
            this.metrics.autoInvocationsSkippedSleep++;
            return { should: false, reason: 'sleeping', mode: null, urgency };
        }

        const metabolism = sc.modules?.get?.('metabolism');
        if (metabolism) {
            const budget = metabolism.getBudget?.() ?? 100;
            const minBudget = tuning('reasoningAutoInvoke.minBudget', 5);
            if (budget < minBudget) {
                this.metrics.autoInvocationsSkippedBudget++;
                return { should: false, reason: 'low_budget', mode: null, urgency };
            }
        }

        const complexity = this._computeComplexity(situation, options);
        const minComplexity = tuning('reasoningAutoInvoke.minComplexity', 0.2);

        const alwaysIntents = tuning('reasoningAutoInvoke.alwaysDeliberateIntents',
            ['decision', 'solicitud_consejo', 'filosofia']);
        const intentTrigger = options.intent && alwaysIntents.includes(options.intent);

        if (!intentTrigger && !options.forceIntent && complexity < minComplexity) {
            this.metrics.autoInvocationsSkippedLowComplexity++;
            return { should: false, reason: 'low_complexity', mode: null, urgency };
        }

        const now = Date.now();
        const highUrgencyThreshold = tuning('reasoningAutoInvoke.highUrgencyThreshold', 0.6);
        const isHighUrgency = urgency >= highUrgencyThreshold;

        // ============================================================
        // [FIX 5.4] Cooldowns reducidos
        // ============================================================
        const cooldownMs = isHighUrgency
            ? tuning('reasoningAutoInvoke.highUrgencyCooldownMs', 500)
            : tuning('reasoningAutoInvoke.baseCooldownMs', 4000);

        if (!options.forceIntent &&
            (now - this._lastAutoDeliberationAt) < cooldownMs) {
            this.metrics.autoInvocationsSkippedCooldown++;
            return { should: false, reason: 'cooldown', mode: null, urgency };
        }

        this._resetMinuteCounterIfNeeded(now);
        const maxPerMinute = tuning('reasoningAutoInvoke.maxPerMinute', 12);
        if (this._autoDeliberationsThisMinute >= maxPerMinute) {
            this.metrics.autoInvocationsSkippedRateLimit++;
            return { should: false, reason: 'rate_limit', mode: null, urgency };
        }

        if (this._isDuplicateSituation(situation, now)) {
            return { should: false, reason: 'duplicate', mode: null, urgency };
        }

        const mode = this._chooseModeForAuto(situation, urgency);

        return {
            should: true,
            reason: intentTrigger ? 'intent_trigger' : 'situation',
            mode,
            urgency,
            complexity,
        };
    }

    async maybeAutoDeliberate(situation, options = {}) {
        const decision = this.shouldAutoDeliberate(situation, options);
        if (!decision.should) return null;

        this.metrics.autoInvocationsAttempted++;
        this._autoDeliberationsThisMinute++;
        this._lastAutoDeliberationAt = Date.now();
        this._rememberAutoSituation(situation);

        const result = await this.deliberate(situation, {
            mode: decision.mode,
            urgency: decision.urgency,
            context: {
                ...(options.context || {}),
                auto: true,
                autoReason: decision.reason,
            },
        });

        if (result) this.metrics.autoInvocationsSucceeded++;

        return result;
    }

    async onTriggerEvent(eventType, eventData = {}) {
        if (!tuning('reasoningAutoInvoke.enabled', true)) return null;

        const triggers = tuning('reasoningAutoInvoke.triggerEvents', []);
        if (!triggers.includes(eventType)) return null;

        this.metrics.triggerEventInvocations++;

        const situation = {
            type: 'system_event',
            event: eventType,
            data: eventData,
            isNew: true,
            urgency: 0.7,
            goal: eventData.goal || null,
        };

        return this.maybeAutoDeliberate(situation, {
            urgency: 0.7,
            context: { triggerEvent: eventType },
            forceIntent: true,
        });
    }

    _resetMinuteCounterIfNeeded(now) {
        if (now - this._minuteStartAt > 60000) {
            this._minuteStartAt = now;
            this._autoDeliberationsThisMinute = 0;
        }
    }

    _computeUrgency(situation, options) {
        if (typeof options.urgency === 'number') return Math.max(0, Math.min(1, options.urgency));

        let urgency = 0;
        const sc = _getSystemCore();
        if (!sc) return 0.5;

        const stakes = sc.modules?.get?.('stakes')?.getState?.();
        if (stakes?.globalPressure) urgency += stakes.globalPressure * 0.4;

        const coherence = sc.modules?.get?.('coherencePressure')?.getState?.();
        if (coherence?.pressureLevel) urgency += coherence.pressureLevel * 0.3;

        const emo = sc.modules?.get?.('emotional')?.getState?.() || {};
        const maxEmo = Math.max(
            emo.miedo ?? 0, emo.ira ?? 0, emo.ansiedad ?? 0
        ) / 100;
        urgency += maxEmo * 0.2;

        if (situation?.urgency) urgency += situation.urgency * 0.3;

        return Math.max(0, Math.min(1, urgency));
    }

    _computeComplexity(situation, options) {
        if (typeof options.complexity === 'number') {
            return Math.max(0, Math.min(1, options.complexity));
        }
        if (!situation) return 0.1;

        let c = 0.2;

        const sc = _getSystemCore();
        if (sc) {
            const stakes = sc.modules?.get?.('stakes')?.getState?.();
            if (stakes?.atRiskCount > 0) c += 0.2;

            const coherence = sc.modules?.get?.('coherencePressure')?.getState?.();
            if (coherence?.activeCount > 0) c += 0.15;

            const mot = sc.modules?.get?.('motivation')?.getState?.();
            const emergentGoals = mot?.goals?.filter?.(g => g.emergente && !g.completada)?.length || 0;
            if (emergentGoals > 0) c += 0.15;
        }

        if (situation.goal) c += 0.15;
        if (situation.isNew) c += 0.1;
        if (situation.hasAnalogies) c += 0.05;
        if (situation.data?.surprise > 0.5) c += 0.15;

        return Math.max(0, Math.min(1, c));
    }

    _chooseModeForAuto(situation, urgency) {
        if (urgency > 0.8) return 'quick';
        if (situation?.isNew && situation?.goal) return 'creative';
        if (situation?.hasAnalogies && situation?.goal) return 'analogic';
        return tuning('reasoningAutoInvoke.defaultMode', 'deep');
    }

    _isDuplicateSituation(situation, now) {
        if (!situation) return false;
        const signature = this._situationSignature(situation);
        for (let i = this._recentAutoSituations.length - 1; i >= 0; i--) {
            const entry = this._recentAutoSituations[i];
            if (now - entry.at > this._dedupWindowMs) break;
            if (entry.signature === signature) return true;
        }
        return false;
    }

    _rememberAutoSituation(situation) {
        if (!situation) return;
        this._recentAutoSituations.push({
            at: Date.now(),
            signature: this._situationSignature(situation),
        });
        if (this._recentAutoSituations.length > this._recentAutoSituationsMax) {
            this._recentAutoSituations.shift();
        }
    }

    _situationSignature(situation) {
        if (!situation) return '';
        const parts = [
            situation.type || '',
            situation.event || '',
            situation.intent || '',
            situation.goal?.type || '',
            situation.goal?.id || '',
        ];
        return parts.join('|');
    }

    async deliberate(situation, options = {}) {
        if (!this._enabled) return null;

        if (!this.hasMinimumCapability()) {
            this.metrics.missingSubsystemRejections++;
            return null;
        }

        if (this._activeDeliberations >= this._maxConcurrent) {
            this.metrics.concurrencyRejections++;
            return null;
        }

        const mode = this._chooseMode(situation, options);
        const estimatedCost = options.budget ?? this.config.budgetCosts[mode] ?? 2.0;

        const sc = _getSystemCore();
        const metabolism = sc?.modules?.get?.('metabolism');
        let degradedMode = false;

        if (metabolism && typeof metabolism.getBudget === 'function') {
            const currentBudget = metabolism.getBudget() ?? 100;
            if (currentBudget < this.config.minBudget) {
                this.metrics.budgetRejections++;
                return null;
            }
        } else {
            degradedMode = true;
            this.metrics.degradedModeRuns++;
            if (!this._degradedWarningLogged && sc?.logSystem) {
                sc.logSystem(
                    '⚠️ ReasoningCoordinator: metabolism no disponible — deliberando sin coste (modo degradado)',
                    'warning'
                );
                this._degradedWarningLogged = true;
            }
        }

        this._activeDeliberations++;
        const t0 = Date.now();

        const blackboard = this.getSubsystem('blackboard') ||
                          sc?.modules?.get?.('blackboard');
        const scopeId = blackboard?.openScope?.(`deliberation_${mode}`) ?? null;

        try {
            const observer = this.getSubsystem('blackboardObserver') ||
                             sc?.modules?.get?.('blackboardObserver');
            if (observer?.prePopulateWithHints) {
                this.metrics.prePopulationInvocations++;
                const hintsLabel = situation?.type || situation?.label || null;
                const written = observer.prePopulateWithHints(hintsLabel);
                if (written > 0) {
                    this.metrics.prePopulationHintsInjected += written;
                    if (sc?.logSystem && process.env.VERBOSE_LOGS === 'true') {
                        sc.logSystem(
                            `👁️ Pre-poblados ${written} hints en deliberación "${hintsLabel || 'generic'}"`,
                            'system'
                        );
                    }
                }
            }
        } catch (_) {
            this.metrics.prePopulationFailed++;
        }

        const trace = this.getSubsystem('reasoningTrace') ||
                     sc?.modules?.get?.('reasoningTrace');
        const traceId = trace?.startTrace?.(situation, mode) ?? null;

        this.metrics.totalDeliberations++;
        this.metrics[`${mode}Mode`]++;

        let result = null;
        let timedOut = false;

        const timeoutMs = this.config.timeouts[mode] ?? 5000;

        try {
            const pipelinePromise = this._runPipeline(mode, situation, options, traceId, scopeId);

            const timeoutPromise = new Promise((_, reject) => {
                const t = setTimeout(() => {
                    const err = new Error(`deliberation_timeout_${mode}`);
                    err._timeout = true;
                    reject(err);
                }, timeoutMs);
                if (t.unref) t.unref();
            });

            result = await Promise.race([pipelinePromise, timeoutPromise]);

            if (!result) {
                this.metrics.failed++;
                if (traceId && trace?.failTrace) {
                    trace.failTrace(traceId, 'pipeline returned null');
                }
            } else {
                this.metrics.succeeded++;
                if (traceId && trace?.concludeTrace) {
                    trace.concludeTrace(traceId, {
                        conclusion: result.conclusion,
                        confidence: result.confidence,
                        metadata: { mode, cost: result.cost },
                    });
                }
            }
        } catch (err) {
            if (err._timeout) {
                timedOut = true;
                this.metrics.timeoutRejections++;
                this.metrics.failed++;
                if (traceId && trace?.abortTrace) {
                    trace.abortTrace(traceId, 'timeout');
                }
            } else {
                this.metrics.failed++;
                if (traceId && trace?.failTrace) {
                    trace.failTrace(traceId, err.message);
                }
                if (sc?.logSystem) {
                    sc.logSystem(`Error en deliberación: ${err.message}`, 'error');
                }
            }
        } finally {
            if (blackboard?.closeScope) {
                try { blackboard.closeScope(false); }
                catch (_) {}
            }

            if (metabolism && result && !degradedMode) {
                try {
                    const actualCost = result.cost ?? estimatedCost;
                    if (typeof metabolism.spend === 'function') {
                        metabolism.spend(actualCost, `reasoning_${mode}`);
                    }
                    this.metrics.totalCost += actualCost;
                } catch (_) {}
            }

            const durationMs = Date.now() - t0;
            this.metrics.totalDurationMs += durationMs;
            this._updateModeStats(mode, durationMs, result?.cost ?? 0, !!result);

            this._lastDeliberation = {
                mode,
                situation,
                conclusion: result?.conclusion,
                confidence: result?.confidence,
                durationMs,
                traceId,
                degraded: degradedMode,
                timedOut,
            };

            this._activeDeliberations--;
        }

        if (!result) return null;

        const ml = this.getSubsystem('ML');
        if (ml?.observeDeliberation) {
            try {
                ml.observeDeliberation({
                    mode,
                    situation,
                    result,
                    durationMs: Date.now() - t0,
                    traceId,
                });
            } catch (_) {}
        }

        return {
            conclusion: result.conclusion,
            confidence: result.confidence,
            rationale: result.rationale ?? null,
            traceId,
            cost: result.cost,
            mode,
            durationMs: Date.now() - t0,
            degraded: degradedMode,
        };
    }

    _runPipeline(mode, situation, options, traceId, scopeId) {
        switch (mode) {
            case 'quick':    return this._pipelineQuick(situation, options, traceId, scopeId);
            case 'analogic': return this._pipelineAnalogic(situation, options, traceId, scopeId);
            case 'creative': return this._pipelineCreative(situation, options, traceId, scopeId);
            case 'deep':
            default:         return this._pipelineDeep(situation, options, traceId, scopeId);
        }
    }

    async _pipelineQuick(situation, options, traceId, scopeId) {
        const sc = _getSystemCore();
        const trace = sc?.modules?.get?.('reasoningTrace');
        const blackboard = sc?.modules?.get?.('blackboard');
        const SAL = this.getSubsystem('SAL');
        const CWM = this.getSubsystem('CWM');
        const VC = this.getSubsystem('VC');

        if (SAL?.abstract) {
            trace?.beginStep?.(traceId, {
                type: 'abstraction', label: 'quick_abstract', input: situation,
            });
            try {
                const symbols = await SAL.abstract(situation);
                trace?.endStep?.(traceId, { output: symbols, cost: 0.1 });
                blackboard?.write?.('symbols', 'active', symbols, 'SAL');
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        let causal = null;
        if (CWM?.predict) {
            trace?.beginStep?.(traceId, {
                type: 'causal_lookup', label: 'quick_causal', input: situation,
            });
            try {
                causal = await CWM.predict(situation);
                trace?.endStep?.(traceId, { output: causal, cost: 0.1 });
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        let confidence = 0.5;
        if (VC?.quickCheck) {
            trace?.beginStep?.(traceId, {
                type: 'verify', label: 'quick_verify',
            });
            try {
                const check = await VC.quickCheck({ situation, causal });
                confidence = check?.confidence ?? 0.5;
                trace?.endStep?.(traceId, {
                    output: check,
                    confidence,
                    cost: 0.05,
                });
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        } else {
            confidence = 0.3;
        }

        return {
            conclusion: { type: 'quick_heuristic', causal, situation },
            confidence,
            cost: 0.5,
            rationale: 'quick mode: abstraction + causal lookup + ligera verificación',
        };
    }

    async _pipelineDeep(situation, options, traceId, scopeId) {
        const sc = _getSystemCore();
        const trace = sc?.modules?.get?.('reasoningTrace');
        const blackboard = sc?.modules?.get?.('blackboard');
        const SAL = this.getSubsystem('SAL');
        const CWM = this.getSubsystem('CWM');
        const WM2 = this.getSubsystem('WM2');
        const HP = this.getSubsystem('HP');
        const VC = this.getSubsystem('VC');

        let totalCost = 0;

        let symbols = null;
        if (SAL?.abstract) {
            trace?.beginStep?.(traceId, {
                type: 'abstraction', label: 'deep_abstract', input: situation,
            });
            try {
                symbols = await SAL.abstract(situation);
                totalCost += 0.2;
                trace?.endStep?.(traceId, { output: symbols, cost: 0.2 });
                blackboard?.write?.('symbols', 'active', symbols, 'SAL');
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        if (WM2?.load) {
            trace?.beginStep?.(traceId, {
                type: 'wm_load', label: 'deep_wm_load', input: { situation, symbols },
            });
            try {
                WM2.load(situation, symbols);
                totalCost += 0.1;
                trace?.endStep?.(traceId, { cost: 0.1 });
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        let causal = null;
        if (CWM?.analyze) {
            trace?.beginStep?.(traceId, {
                type: 'causal_analysis', label: 'deep_causal', input: situation,
            });
            try {
                causal = await CWM.analyze(situation);
                totalCost += 0.3;
                trace?.endStep?.(traceId, { output: causal, cost: 0.3 });
                blackboard?.write?.('causal', 'analysis', causal, 'CWM');
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        let plan = null;
        const goal = situation?.goal || options?.goal || null;
        if (goal && HP?.plan) {
            trace?.beginStep?.(traceId, {
                type: 'planning', label: 'deep_plan', input: { goal, symbols, causal },
            });
            try {
                plan = await HP.plan(goal, { symbols, causal, situation });
                totalCost += 0.8;
                trace?.endStep?.(traceId, { output: plan, cost: 0.8 });
                blackboard?.write?.('plans', 'candidate', plan, 'HP');
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        let verification = null;
        if (VC?.verify) {
            trace?.beginStep?.(traceId, {
                type: 'verify', label: 'deep_verify',
                input: { situation, symbols, causal, plan },
            });
            try {
                verification = await VC.verify({ situation, symbols, causal, plan });
                totalCost += 0.3;
                trace?.endStep?.(traceId, {
                    output: verification,
                    confidence: verification?.confidence,
                    cost: 0.3,
                });
                blackboard?.write?.('critiques', 'result', verification, 'VC');
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        const confidence = verification?.confidence ?? 0.4;
        const conclusion = plan
            ? { type: 'plan', plan, causal, symbols }
            : { type: 'analysis', causal, symbols };

        blackboard?.write?.('conclusion', 'final', conclusion, 'RC');

        return {
            conclusion,
            confidence,
            cost: totalCost,
            rationale: 'deep mode: abstracción + WM + causal + plan + verificación',
        };
    }

    async _pipelineAnalogic(situation, options, traceId, scopeId) {
        const sc = _getSystemCore();
        const trace = sc?.modules?.get?.('reasoningTrace');
        const blackboard = sc?.modules?.get?.('blackboard');
        const SAL = this.getSubsystem('SAL');
        const AR = this.getSubsystem('AR');
        const HP = this.getSubsystem('HP');
        const VC = this.getSubsystem('VC');

        let totalCost = 0;
        let symbols = null;
        let analogies = null;
        let plan = null;

        if (SAL?.abstract) {
            trace?.beginStep?.(traceId, {
                type: 'abstraction', label: 'analogic_abstract', input: situation,
            });
            try {
                symbols = await SAL.abstract(situation);
                totalCost += 0.2;
                trace?.endStep?.(traceId, { output: symbols, cost: 0.2 });
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        if (AR?.findAnalogies) {
            trace?.beginStep?.(traceId, {
                type: 'analogy_search', label: 'analogic_search', input: symbols,
            });
            try {
                analogies = await AR.findAnalogies(symbols, situation);
                totalCost += 0.5;
                trace?.endStep?.(traceId, { output: analogies, cost: 0.5 });
                blackboard?.write?.('analogies', 'candidates', analogies, 'AR');
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        if (analogies?.length > 0 && HP?.planFromAnalogy) {
            trace?.beginStep?.(traceId, {
                type: 'plan_from_analogy', label: 'analogic_plan',
                input: analogies[0],
            });
            try {
                plan = await HP.planFromAnalogy(analogies[0], situation);
                totalCost += 0.5;
                trace?.endStep?.(traceId, { output: plan, cost: 0.5 });
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        let confidence = 0.4;
        if (VC?.verify) {
            try {
                const v = await VC.verify({ situation, analogies, plan });
                confidence = v?.confidence ?? 0.4;
                totalCost += 0.2;
            } catch (_) {}
        }

        return {
            conclusion: { type: 'analogical', analogies, plan },
            confidence,
            cost: totalCost,
            rationale: 'analogic mode: abstracción + búsqueda de analogías + transferencia',
        };
    }

    async _pipelineCreative(situation, options, traceId, scopeId) {
        const sc = _getSystemCore();
        const trace = sc?.modules?.get?.('reasoningTrace');
        const blackboard = sc?.modules?.get?.('blackboard');
        const SAL = this.getSubsystem('SAL');
        const WM2 = this.getSubsystem('WM2');
        const HP = this.getSubsystem('HP');
        const VC = this.getSubsystem('VC');

        let totalCost = 0;
        let symbols = null;

        if (SAL?.abstract) {
            trace?.beginStep?.(traceId, {
                type: 'abstraction', label: 'creative_abstract', input: situation,
            });
            try {
                symbols = await SAL.abstract(situation);
                totalCost += 0.2;
                trace?.endStep?.(traceId, { output: symbols, cost: 0.2 });
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        let deformed = null;
        if (WM2?.deform) {
            trace?.beginStep?.(traceId, {
                type: 'deformation', label: 'creative_deform', input: symbols,
            });
            try {
                deformed = await WM2.deform(symbols, ['invert', 'metaphor', 'absurd']);
                totalCost += 0.4;
                trace?.endStep?.(traceId, { output: deformed, cost: 0.4 });
                blackboard?.write?.('hypotheses', 'deformed', deformed, 'WM2');
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        let plan = null;
        if (HP?.planCreative) {
            trace?.beginStep?.(traceId, {
                type: 'planning', label: 'creative_plan',
                input: { symbols, deformed },
            });
            try {
                plan = await HP.planCreative(situation, { symbols, deformed });
                totalCost += 1.0;
                trace?.endStep?.(traceId, { output: plan, cost: 1.0 });
            } catch (err) {
                trace?.failStep?.(traceId, err.message);
            }
        }

        let confidence = 0.3;
        if (VC?.verify) {
            try {
                const v = await VC.verify({ situation, deformed, plan, creative: true });
                confidence = v?.confidence ?? 0.3;
                totalCost += 0.3;
            } catch (_) {}
        }

        return {
            conclusion: { type: 'creative', deformed, plan },
            confidence,
            cost: totalCost,
            rationale: 'creative mode: abstracción + deformación + plan creativo',
        };
    }

    _chooseMode(situation, options) {
        if (options.mode) return options.mode;
        const urgency = options.urgency ?? situation?.urgency ?? 0.5;
        if (urgency > 0.8) return 'quick';
        if (situation?.isNew && situation?.goal) return 'creative';
        if (situation?.hasAnalogies) return 'analogic';
        return 'deep';
    }

    _updateModeStats(mode, durationMs, cost, success) {
        const stats = this._modeStats[mode];
        if (!stats) return;
        stats.count++;
        stats.avgDurationMs = (stats.avgDurationMs * (stats.count - 1) + durationMs) / stats.count;
        stats.avgCost = (stats.avgCost * (stats.count - 1) + cost) / stats.count;
        const successes = Math.round((stats.successRate || 0) * (stats.count - 1)) + (success ? 1 : 0);
        stats.successRate = successes / stats.count;
    }

    getModeStats() { return JSON.parse(JSON.stringify(this._modeStats)); }
    isEnabled() { return this._enabled; }
    setEnabled(v) { this._enabled = !!v; return this._enabled; }
    getLastDeliberation() { return this._lastDeliberation; }

    update() { return this.getState(); }
    updateSlow() {}

    getState() {
        const subsystems = [...this.subsystems.keys()];
        const missing = this.getMissingSubsystems();

        return {
            enabled: this._enabled,
            initialized: this._initialized,
            subsystems,
            subsystemCount: subsystems.length,
            missingSubsystems: missing,
            hasMinimumCapability: this.hasMinimumCapability(),
            activeDeliberations: this._activeDeliberations,
            maxConcurrent: this._maxConcurrent,
            autoDeliberationsThisMinute: this._autoDeliberationsThisMinute,
            maxAutoPerMinute: tuning('reasoningAutoInvoke.maxPerMinute', 12),
            sinceLastAutoMs: Date.now() - this._lastAutoDeliberationAt,
            metrics: { ...this.metrics },
            modeStats: this.getModeStats(),
            lastDeliberation: this._lastDeliberation ? {
                mode: this._lastDeliberation.mode,
                confidence: this._lastDeliberation.confidence,
                durationMs: this._lastDeliberation.durationMs,
                traceId: this._lastDeliberation.traceId,
                degraded: this._lastDeliberation.degraded,
                timedOut: this._lastDeliberation.timedOut,
                at: this._lastDeliberation.at,
                conclusionType: this._lastDeliberation.conclusion?.type || 'unknown',
            } : null,
            config: {
                budgetCosts: { ...this.config.budgetCosts },
                timeouts: { ...this.config.timeouts },
                minBudget: this.config.minBudget,
                // [FIX 5.4] Cooldowns activos
                highUrgencyCooldownMs: tuning('reasoningAutoInvoke.highUrgencyCooldownMs', 500),
                baseCooldownMs: tuning('reasoningAutoInvoke.baseCooldownMs', 4000),
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            recentDeliberations: this._lastDeliberation ? [this._lastDeliberation] : [],
        };
    }

    reset() {
        for (const k of Object.keys(this.metrics)) this.metrics[k] = 0;
        this._activeDeliberations = 0;
        this._lastDeliberation = null;
        this._lastAutoDeliberationAt = 0;
        this._autoDeliberationsThisMinute = 0;
        this._minuteStartAt = Date.now();
        this._recentAutoSituations = [];
        for (const mode of Object.keys(this._modeStats)) {
            this._modeStats[mode] = { count: 0, avgDurationMs: 0, avgCost: 0, successRate: 0 };
        }
        this._degradedWarningLogged = false;
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this._enabled = false;
    }
}

export const reasoningCoordinator = new ReasoningCoordinator();
