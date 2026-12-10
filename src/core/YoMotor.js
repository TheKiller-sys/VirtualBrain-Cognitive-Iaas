// src/core/YoMotor.js
// V1.0 — Motor del Yo.
//
// PROBLEMA QUE RESUELVE:
//   El "Yo" (stakes, values, regret, finitud, playfulness, ritual, otros)
//   es descriptivo. Reporta estado, pero no ACTÚA. Cuarenta módulos
//   observan, ninguno mueve un dedo.
//
// SOLUCIÓN:
//   YoMotor es el cuerpo del Yo. Cada N ms mira el estado interno
//   y pregunta: "¿hay algo que quiera hacer?" Si lo hay, traduce ese
//   querer en una acción concreta y la despacha al módulo adecuado
//   (initiative, motor, environment, selfcore, communityProtocol).
//
// FILOSOFÍA:
//   - El YoMotor NO decide qué es importante. Eso ya lo dicen los
//     módulos (coreValues dice qué valor pesa, stakes dice qué está
//     en riesgo, etc.).
//   - El YoMotor solo traduce "quiero X" en "haz Y con el módulo Z".
//   - Tiene un catálogo de acciones del Yo. Cada acción tiene una
//     condición (¿aplica?) y un dispatch (¿a quién? ¿qué?).
//   - Es conservador: maxActionsPerMinute, cooldown, minSelfIntensity.
//     No queremos un Yo maníaco.
//
// USO:
//   systemCore.yoMotor.update(input, dt)   → llamado desde SystemCore
//   systemCore.yoMotor.tryAct()            → fuerza una evaluación
//   systemCore.yoMotor.getState()          → para dashboards

import { systemCore } from './SystemCore.js';
import { tuning } from '../config/tuning.js';

export class YoMotor {
    constructor() {
        this._initialized = false;

        this._lastEvaluationAt = 0;
        this._lastActionAt = 0;
        this._actionsThisMinute = 0;
        this._minuteStartAt = Date.now();

        this.intentions = [];       // cola corta de "quereres" recientes
        this.maxIntentions = 20;

        this.actions = [];          // historial de acciones ejecutadas
        this.maxActions = 100;

        this.metrics = {
            evaluations: 0,
            intentionsFormed: 0,
            actionsDispatched: 0,
            actionsSkippedCooldown: 0,
            actionsSkippedRateLimit: 0,
            actionsSkippedLowIntensity: 0,
            actionsSkippedEmergency: 0,
            actionsSkippedBudget: 0,
            actionsSkippedDisabled: 0,
            dispatchErrors: 0,
            byActionType: {},
        };
    }

    async initialize() {
        this._initialized = true;
        systemCore.logSystem('🎬 YoMotor V1.0 inicializado — el Yo tiene cuerpo');
    }

    update(input, deltaTime) {
        if (!this._initialized) return this.getState();

        const now = Date.now();
        const interval = tuning('yoMotor.evaluationIntervalMs', 15000);
        if (now - this._lastEvaluationAt < interval) return this.getState();
        this._lastEvaluationAt = now;

        this._resetMinuteCounterIfNeeded(now);

        this.metrics.evaluations++;

        // Filtros duros
        if (!tuning('yoMotor.enabled', true)) {
            this.metrics.actionsSkippedDisabled++;
            return this.getState();
        }

        if (tuning('yoMotor.skipOnEmergency', true) && systemCore.systemState.emergency) {
            this.metrics.actionsSkippedEmergency++;
            return this.getState();
        }

        // Budget metabólico
        const metabolism = systemCore.modules.get('metabolism');
        if (metabolism) {
            const budget = metabolism.getBudget?.() ?? 100;
            const minBudget = tuning('yoMotor.minBudget', 3);
            if (budget < minBudget) {
                this.metrics.actionsSkippedBudget++;
                return this.getState();
            }
        }

        // Intensidad del Yo
        const selfCoreState = systemCore.selfCore?.getState?.() || {};
        const selfIntensity = selfCoreState.selfIntensity ?? 0;
        const minIntensity = tuning('yoMotor.minSelfIntensity', 0.3);
        if (selfIntensity < minIntensity) {
            this.metrics.actionsSkippedLowIntensity++;
            return this.getState();
        }

        // Rate limit por minuto
        const maxPerMinute = tuning('yoMotor.maxActionsPerMinute', 4);
        if (this._actionsThisMinute >= maxPerMinute) {
            this.metrics.actionsSkippedRateLimit++;
            return this.getState();
        }

        // Cooldown entre acciones
        const cooldown = tuning('yoMotor.actionCooldownMs', 20000);
        if (now - this._lastActionAt < cooldown) {
            this.metrics.actionsSkippedCooldown++;
            return this.getState();
        }

        // Evaluar el catálogo
        const intention = this._formIntention(input);
        if (!intention) return this.getState();

        this._rememberIntention(intention);

        // Ejecutar la primera intención viable
        const result = this._dispatchIntention(intention, input);
        if (result.executed) {
            this._lastActionAt = now;
            this._actionsThisMinute++;
            this.metrics.actionsDispatched++;
            const key = intention.action;
            this.metrics.byActionType[key] = (this.metrics.byActionType[key] || 0) + 1;

            this.actions.push({
                ...intention,
                at: now,
                result,
            });
            if (this.actions.length > this.maxActions) this.actions.shift();
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    /**
     * Fuerza una evaluación y ejecución inmediata (para tests / API).
     */
    tryAct(input = null) {
        this._lastEvaluationAt = 0;
        this._lastActionAt = 0;
        return this.update(input || this._defaultInput(), 1.0);
    }

    _defaultInput() {
        return {
            biochemical: systemCore.modules.get('biochemical')?.getState?.() || {},
            emotional: systemCore.modules.get('emotional')?.getState?.() || {},
            cognitive: systemCore.modules.get('cognitive')?.getState?.() || {},
            _system: { emergency: false, simTime: systemCore.systemTime },
        };
    }

    _resetMinuteCounterIfNeeded(now) {
        if (now - this._minuteStartAt > 60000) {
            this._minuteStartAt = now;
            this._actionsThisMinute = 0;
        }
    }

    // ============================================================
    // FORMACIÓN DE INTENCIÓN
    // ============================================================
    /**
     * Recorre el catálogo de acciones del Yo. Cada una tiene una
     * condición y un dispatcher. Devuelve la primera intención
     * viable, ordenada por prioridad.
     */
    _formIntention(input) {
        const candidates = [];

        // 1. Honor a valor emergente fuerte
        const v = this._checkHonorValue();
        if (v) candidates.push(v);

        // 2. Proteger stake en riesgo
        const s = this._checkProtectStake();
        if (s) candidates.push(s);

        // 3. Resolver contradicción de coherencia
        const c = this._checkResolveContradiction();
        if (c) candidates.push(c);

        // 4. Escribir testamento si finitud es alta
        const w = this._checkLastWill();
        if (w) candidates.push(w);

        // 5. Reparar algo (memoria, cuerpo, relaciones)
        const r = this._checkRepair();
        if (r) candidates.push(r);

        // 6. Alcanzar al otro
        const o = this._checkReachOther();
        if (o) candidates.push(o);

        // 7. Ritual establecido
        const ri = this._checkPerformRitual();
        if (ri) candidates.push(ri);

        // 8. Jugar (playfulness)
        const p = this._checkPlay();
        if (p) candidates.push(p);

        if (candidates.length === 0) return null;

        candidates.sort((a, b) => (b.priority || 0) - (a.priority || 0));
        return candidates[0];
    }

    // ---- Checks individuales ----

    _checkHonorValue() {
        const cfg = tuning('yoMotor.actionCatalog.honor_value', { enabled: true, priority: 7 });
        if (!cfg.enabled) return null;

        const values = systemCore.modules.get('coreValues');
        const core = values?.getCoreValues?.() || [];
        if (core.length === 0) return null;

        // Coger el valor más fuerte
        const top = core[0];
        if (!top || top.weight < 0.7) return null;

        return {
            action: 'honor_value',
            priority: cfg.priority,
            reason: `honrar valor "${top.name}"`,
            dispatch: {
                module: 'initiative',
                method: '_speak',
                payload: {
                    forceSelf: true,
                    customReason: 'yo_honor_value',
                    context: { value: top.name, weight: top.weight },
                },
            },
        };
    }

    _checkProtectStake() {
        const cfg = tuning('yoMotor.actionCatalog.protect_stake', { enabled: true, priority: 9 });
        if (!cfg.enabled) return null;

        const stakes = systemCore.modules.get('stakes');
        const atRisk = stakes?.getStakesAtRisk?.() || [];
        if (atRisk.length === 0) return null;

        const top = atRisk[0];
        if (!top || top.lossRatio < 0.3) return null;

        return {
            action: 'protect_stake',
            priority: cfg.priority,
            reason: `proteger stake "${top.label}"`,
            dispatch: {
                module: 'selfcore',
                method: 'proposeAction',
                payload: {
                    type: 'protect',
                    target: top.id,
                    reason: `proteger_stake:${top.label}`,
                    priority: Math.round((top.lossRatio || 0) * 10),
                    metadata: { stakeId: top.id, label: top.label },
                },
            },
        };
    }

    _checkResolveContradiction() {
        const cfg = tuning('yoMotor.actionCatalog.resolve_contradiction', { enabled: true, priority: 8 });
        if (!cfg.enabled) return null;

        const coher = systemCore.modules.get('coherencePressure');
        const state = coher?.getState?.();
        if (!state || state.pressureLevel < 0.6) return null;

        const top = state.activeContradictions?.[0];
        if (!top) return null;

        return {
            action: 'resolve_contradiction',
            priority: cfg.priority,
            reason: `resolver contradicción "${top.description || top.type}"`,
            dispatch: {
                module: 'selfcore',
                method: 'proposeAction',
                payload: {
                    type: 'coherence_deliberation',
                    reason: 'yo_resolve_contradiction',
                    priority: Math.round(state.pressureLevel * 10),
                    metadata: { contradictionId: top.id },
                },
            },
        };
    }

    _checkLastWill() {
        const cfg = tuning('yoMotor.actionCatalog.last_will', { enabled: true, priority: 10 });
        if (!cfg.enabled) return null;

        const fin = systemCore.modules.get('finitude');
        const state = fin?.getState?.();
        if (!state) return null;
        if (state.deathAwareness < 0.8) return null;
        if (state.hasLastWill) return null;

        return {
            action: 'last_will',
            priority: cfg.priority,
            reason: 'escribir testamento por finitud alta',
            dispatch: {
                module: 'finitude',
                method: 'writeLastWill',
                payload: 'yo_motor_high_awareness',
            },
        };
    }

    _checkRepair() {
        const cfg = tuning('yoMotor.actionCatalog.repair', { enabled: true, priority: 6 });
        if (!cfg.enabled) return null;

        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};
        const cog = systemCore.modules.get('cognitive')?.getState?.() || {};

        // Buscar qué reparar con más urgencia
        const candidates = [];

        if ((bio.energia ?? 100) < 25) {
            candidates.push({
                what: 'energia',
                reason: 'energia_critica',
                dispatch: {
                    module: 'motor',
                    method: 'addToActionQueue',
                    payload: { tipo: 'meditar', prioridad: 9, intensidad: 0.7, trigger: 'yo_repair' },
                },
            });
        }

        if ((bio.cortisol ?? 0) > 75) {
            candidates.push({
                what: 'estres',
                reason: 'cortisol_alto',
                dispatch: {
                    module: 'selfcore',
                    method: 'proposeAction',
                    payload: {
                        type: 'modulate',
                        target: 'biochemical',
                        modulation: { cortisol: -3 },
                        reason: 'yo_repair_stress',
                    },
                },
            });
        }

        if ((cog.fatiga ?? 0) > 75) {
            candidates.push({
                what: 'fatiga_cognitiva',
                reason: 'fatiga_cognitiva_alta',
                dispatch: {
                    module: 'motor',
                    method: 'addToActionQueue',
                    payload: { tipo: 'meditar', prioridad: 8, intensidad: 0.6, trigger: 'yo_repair_fatigue' },
                },
            });
        }

        if ((emo.tristeza ?? 0) > 70) {
            candidates.push({
                what: 'tristeza',
                reason: 'tristeza_alta',
                dispatch: {
                    module: 'initiative',
                    method: '_speak',
                    payload: {
                        forceSelf: true,
                        customReason: 'yo_repair_sadness',
                        context: { emotion: 'tristeza' },
                    },
                },
            });
        }

        if (candidates.length === 0) return null;

        const chosen = candidates[0];

        return {
            action: 'repair',
            priority: cfg.priority,
            reason: `reparar ${chosen.what} (${chosen.reason})`,
            dispatch: chosen.dispatch,
        };
    }

    _checkReachOther() {
        const cfg = tuning('yoMotor.actionCatalog.reach_other', { enabled: true, priority: 6 });
        if (!cfg.enabled) return null;

        const rec = systemCore.modules.get('recognitionSystem');
        const peers = rec?.getRecognizedPeers?.() || [];
        if (peers.length === 0) return null;

        const top = peers[0];
        if (!top.recognition?.mutual) return null;

        // Solo si llevamos un rato sin hablar con ellos
        const comm = systemCore.modules.get('communityProtocol');
        const state = comm?.getState?.();
        if (!state) return null;

        const sinceLast = Date.now() - (state.lastSentAt || 0);
        if (sinceLast < 3600000) return null;

        return {
            action: 'reach_other',
            priority: cfg.priority,
            reason: `alcanzar a ${top.name}`,
            dispatch: {
                module: 'communityProtocol',
                method: 'greet',
                payload: top.id,
            },
        };
    }

    _checkPerformRitual() {
        const cfg = tuning('yoMotor.actionCatalog.perform_ritual', { enabled: true, priority: 5 });
        if (!cfg.enabled) return null;

        const ritual = systemCore.modules.get('ritualSystem');
        const established = ritual?.getEstablishedRituals?.() || [];
        if (established.length === 0) return null;

        // Coger el ritual más fuerte
        const top = established.sort((a, b) => (b.strength || 0) - (a.strength || 0))[0];
        if (!top) return null;

        // Solo si no lo hemos performado recientemente
        const sinceLast = Date.now() - (top.lastPerformedAt || 0);
        if (sinceLast < 600000) return null;

        return {
            action: 'perform_ritual',
            priority: cfg.priority,
            reason: `cumplir ritual "${top.name}"`,
            dispatch: {
                module: 'ritualSystem',
                method: 'trigger',
                payload: {
                    trigger: top.trigger,
                    context: { source: 'yo_motor', ritualId: top.id },
                },
            },
        };
    }

    _checkPlay() {
        const cfg = tuning('yoMotor.actionCatalog.play', { enabled: true, priority: 3 });
        if (!cfg.enabled) return null;

        const play = systemCore.modules.get('playSystem');
        const state = play?.getState?.();
        if (!state || state.playfulness < 0.75) return null;

        return {
            action: 'play',
            priority: cfg.priority,
            reason: 'expresar playfulness',
            dispatch: {
                module: 'playSystem',
                method: '_shouldPlaySpontaneously',
                payload: null,
            },
        };
    }

    // ============================================================
    // DISPATCH
    // ============================================================
    _dispatchIntention(intention, input) {
        if (!intention?.dispatch) {
            this.metrics.dispatchErrors++;
            return { executed: false, error: 'no_dispatch' };
        }

        const { module, method, payload } = intention.dispatch;
        const mod = systemCore.modules.get(module);

        if (!mod) {
            this.metrics.dispatchErrors++;
            return { executed: false, error: `module_not_found:${module}` };
        }

        try {
            if (method === '_speak' && module === 'initiative') {
                // Initiative._speak tiene firma específica
                return {
                    executed: this._dispatchInitiativeSpeak(mod, payload, input),
                    dispatchedTo: module,
                };
            }

            if (method === 'proposeAction' && module === 'selfcore') {
                const accepted = mod.proposeAction?.(payload);
                return {
                    executed: !!accepted,
                    dispatchedTo: module,
                    accepted: !!accepted,
                };
            }

            if (method === 'addToActionQueue' && module === 'motor') {
                mod.addToActionQueue?.(payload);
                return { executed: true, dispatchedTo: module };
            }

            if (method === 'writeLastWill' && module === 'finitude') {
                mod.writeLastWill?.(payload);
                return { executed: true, dispatchedTo: module };
            }

            if (method === 'greet' && module === 'communityProtocol') {
                mod.greet?.(payload);
                return { executed: true, dispatchedTo: module };
            }

            if (method === 'trigger' && module === 'ritualSystem') {
                const result = mod.trigger?.(payload.trigger, payload.context);
                return { executed: !!result, dispatchedTo: module };
            }

            if (method === '_shouldPlaySpontaneously' && module === 'playSystem') {
                // Este es un check; mejor dispatchar directamente a _spontaneousPlay
                if (typeof mod._spontaneousPlay === 'function') {
                    mod._spontaneousPlay(input);
                    return { executed: true, dispatchedTo: module };
                }
                return { executed: false, dispatchedTo: module, error: 'no_spontaneous_play' };
            }

            // Fallback: método genérico
            if (typeof mod[method] === 'function') {
                const result = mod[method](payload);
                return { executed: result !== false, dispatchedTo: module };
            }

            this.metrics.dispatchErrors++;
            return { executed: false, error: `method_not_found:${module}.${method}` };
        } catch (err) {
            this.metrics.dispatchErrors++;
            return { executed: false, error: err.message };
        }
    }

    _dispatchInitiativeSpeak(initiative, payload, input) {
        if (typeof initiative._speak !== 'function') return false;

        const sc = systemCore.getState?.();
        const emotionalState = sc?.modules?.emotional || {};
        const cognitiveState = sc?.modules?.cognitive || {};
        const biochemicalState = sc?.modules?.biochemical || {};
        const predictiveState = sc?.modules?.predictive || {};
        const sleepState = sc?.modules?.sleep || {};

        const fakeInput = {
            emotional: emotionalState,
            cognitive: cognitiveState,
            biochemical: biochemicalState,
            predictive: predictiveState,
            sleep: sleepState,
            _system: { emergency: false, simTime: systemCore.systemTime },
        };

        try {
            initiative._speak(fakeInput, {
                forceSelf: true,
                customReason: payload.customReason || 'yo_motor',
            });
            return true;
        } catch (_) {
            return false;
        }
    }

    _rememberIntention(intention) {
        this.intentions.push({
            ...intention,
            at: Date.now(),
        });
        if (this.intentions.length > this.maxIntentions) {
            this.intentions.shift();
        }
        this.metrics.intentionsFormed++;
    }

    // ============================================================
    // ESTADO
    // ============================================================
    getState() {
        return {
            initialized: this._initialized,
            actionsThisMinute: this._actionsThisMinute,
            maxActionsPerMinute: tuning('yoMotor.maxActionsPerMinute', 4),
            sinceLastActionMs: Date.now() - this._lastActionAt,
            sinceLastEvaluationMs: Date.now() - this._lastEvaluationAt,
            recentIntentions: this.intentions.slice(-5).map(i => ({
                action: i.action,
                reason: i.reason,
                at: i.at,
            })),
            recentActions: this.actions.slice(-5).map(a => ({
                action: a.action,
                reason: a.reason,
                at: a.at,
                result: a.result?.executed,
                dispatchedTo: a.result?.dispatchedTo,
            })),
            metrics: { ...this.metrics },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allActions: this.actions.slice(-30),
            allIntentions: this.intentions.slice(-20),
        };
    }

    importData() {
        return true;
    }

    reset() {
        this.intentions = [];
        this.actions = [];
        this._lastActionAt = 0;
        this._lastEvaluationAt = 0;
        this._actionsThisMinute = 0;
        this._minuteStartAt = Date.now();
        this.metrics = {
            evaluations: 0,
            intentionsFormed: 0,
            actionsDispatched: 0,
            actionsSkippedCooldown: 0,
            actionsSkippedRateLimit: 0,
            actionsSkippedLowIntensity: 0,
            actionsSkippedEmergency: 0,
            actionsSkippedBudget: 0,
            actionsSkippedDisabled: 0,
            dispatchErrors: 0,
            byActionType: {},
        };
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {
        this.intentions = [];
    }
}

export const yoMotor = new YoMotor();
