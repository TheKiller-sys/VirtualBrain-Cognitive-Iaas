// src/modules/MotorSystem.js
// V5.3 — MotorSystem con aceptación de acciones externas + adaptive tuning.
//
// CAMBIOS V5.3 (V7.3.4 del proyecto):
//   - [FIX] _checkCriticalConditions(): severidad motor_critical
//     bajada de 0.8 a 0.7. Evita cascada de emergencia.
//
// CAMBIOS V5.2 (conservados):
//   - addToActionQueue(action) devuelve { accepted, queuePosition, estimatedDurationMs }.
//   - executeAction(action) para ejecutar síncrona/asíncrona.
//   - getLastActionResult() para el PlanExecutor.
//   - getActionQueueState().
//
// CAMBIOS V5.1 (conservados): aprendizaje sostenido + composición.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// ADAPTATION ENGINE
// ============================================================
class AdaptationEngine {
    constructor() {
        this.strategies = new Map();
        this.history = [];
        this.maxHistory = 200;
    }

    adapt(skill, action, state) {
        const fatigue = state.fatiga / 100;
        const precision = state.precision / 100;
        const fuerza = state.fuerza / 100;
        const tension = state.tension / 100;

        const fatigueStop = tuning('motorSystem.adaptationFatigueStop', 0.7);
        const fatigueEfficiency = tuning('motorSystem.adaptationFatigueEfficiency', 0.7);
        const precisionLow = tuning('motorSystem.adaptationPrecisionLow', 0.4);
        const fuerzaLow = tuning('motorSystem.adaptationFuerzaLow', 0.4);
        const tensionStop = tuning('motorSystem.adaptationTensionStop', 0.6);

        if (fatigue > fatigueStop && tension > tensionStop) {
            return this._strategy('stop', {
                rateModifier: 0.2, costModifier: 0.5,
                description: 'parar y recuperar',
            });
        }

        if (fatigue > fatigueEfficiency) {
            return this._strategy('efficiency', {
                rateModifier: 0.6, costModifier: 0.7,
                description: 'movimiento económico',
            });
        }

        if (precision < precisionLow) {
            return this._strategy('planning', {
                rateModifier: 0.7, costModifier: 0.9,
                description: 'movimiento calculado',
            });
        }

        if (fuerza < fuerzaLow) {
            return this._strategy('leverage', {
                rateModifier: 0.8, costModifier: 1.1,
                description: 'movimiento apoyado',
            });
        }

        return this._strategy('normal', {
            rateModifier: 1.0, costModifier: 1.0,
            description: 'movimiento directo',
        });
    }

    _strategy(name, config) {
        const existing = this.strategies.get(name);
        if (existing) {
            existing.uses++;
            existing.lastUsed = Date.now();
            return existing;
        }

        const strategy = {
            name, ...config,
            uses: 1,
            createdAt: Date.now(),
            lastUsed: Date.now(),
        };
        this.strategies.set(name, strategy);
        return strategy;
    }

    recordUsage(strategy, skill) {
        this.history.push({ strategy: strategy.name, skill, at: Date.now() });
        if (this.history.length > this.maxHistory) this.history.shift();
    }

    getStats() {
        return {
            strategiesUsed: Array.from(this.strategies.values())
                .sort((a, b) => b.uses - a.uses)
                .slice(0, 5)
                .map(s => ({ name: s.name, uses: s.uses })),
            recentUsages: this.history.slice(-5),
        };
    }

    export() {
        return {
            strategies: Array.from(this.strategies.entries()),
            history: this.history.slice(-100),
        };
    }

    import(data) {
        if (!data) return false;
        try {
            if (Array.isArray(data.strategies)) {
                this.strategies = new Map(data.strategies);
            }
            if (Array.isArray(data.history)) {
                this.history = data.history.slice(-this.maxHistory);
            }
            return true;
        } catch (_) { return false; }
    }

    reset() {
        this.strategies = new Map();
        this.history = [];
    }
}

// ============================================================
// REFLEX LEARNER
// ============================================================
class ReflexLearner {
    constructor(reflexes) {
        this.reflexes = reflexes;
        this.candidates = new Map();
    }

    get maxCandidates() { return tuning('motorSystem.maxReflexCandidates', 100); }

    learn(trigger, response, success) {
        if (!trigger || !response) return;

        const key = `${trigger}_${response}`;
        const candidate = this.candidates.get(key) || {
            trigger, response,
            successes: 0, failures: 0,
            createdAt: Date.now(),
        };

        if (success) candidate.successes++;
        else candidate.failures++;

        candidate.lastUpdate = Date.now();
        this.candidates.set(key, candidate);

        const successRate = candidate.successes / (candidate.successes + candidate.failures);
        const minSuccesses = tuning('motorSystem.reflexFormMinSuccesses', 5);
        const minRate = tuning('motorSystem.reflexFormMinRate', 0.7);

        if (candidate.successes >= minSuccesses && successRate > minRate) {
            const reflexName = `learned_${key}`;
            if (!this.reflexes.has(reflexName)) {
                this.reflexes.set(reflexName, {
                    trigger, response,
                    speed: 0.15, priority: 7,
                    learned: true,
                    formedAt: Date.now(),
                    strength: 0.5,
                });
                systemCore.dispatchEvent('reflex_formed', {
                    name: reflexName, trigger, response,
                    occurrences: candidate.successes,
                });
            }
        }

        if (this.candidates.size > this.maxCandidates) {
            const sorted = Array.from(this.candidates.entries())
                .sort((a, b) => (b[1].successes + b[1].failures) - (a[1].successes + a[1].failures))
                .slice(0, Math.floor(this.maxCandidates * 0.8));
            this.candidates = new Map(sorted);
        }
    }

    getStats() {
        return {
            candidates: this.candidates.size,
            learnedReflexes: Array.from(this.reflexes.keys())
                .filter(k => k.startsWith('learned_')).length,
            recent: Array.from(this.candidates.values())
                .sort((a, b) => b.lastUpdate - a.lastUpdate)
                .slice(0, 5)
                .map(c => ({
                    trigger: c.trigger, response: c.response,
                    successes: c.successes, failures: c.failures,
                })),
        };
    }

    export() { return { candidates: Array.from(this.candidates.entries()) }; }

    import(data) {
        if (!data) return false;
        try {
            if (Array.isArray(data.candidates)) {
                this.candidates = new Map(data.candidates);
            }
            return true;
        } catch (_) { return false; }
    }

    reset() { this.candidates = new Map(); }
}

// ============================================================
// SKILL COMPOSER
// ============================================================
class SkillComposer {
    constructor(motorSkills) {
        this.motorSkills = motorSkills;
        this.recentPairs = [];
        this.maxRecent = 20;
        this.composites = [];
    }

    observe(skillName) {
        this.recentPairs.push({ name: skillName, at: Date.now() });
        if (this.recentPairs.length > this.maxRecent) this.recentPairs.shift();

        const minObservations = tuning('motorSystem.skillComposerMinObservations', 6);
        if (this.recentPairs.length < minObservations) return;

        const pairs = new Map();
        for (let i = 0; i < this.recentPairs.length - 1; i++) {
            const a = this.recentPairs[i].name;
            const b = this.recentPairs[i + 1].name;
            const key = `${a}+${b}`;
            pairs.set(key, (pairs.get(key) || 0) + 1);
        }

        const minRepetitions = tuning('motorSystem.compositeMinRepetitions', 3);
        for (const [key, count] of pairs) {
            if (count < minRepetitions) continue;
            this._maybeFormComposite(key);
        }
    }

    _maybeFormComposite(key) {
        const [a, b] = key.split('+');
        const compositeName = `${a}_mientras_${b}`;
        if (this.motorSkills.has(compositeName)) return;

        const skillA = this.motorSkills.get(a);
        const skillB = this.motorSkills.get(b);
        if (!skillA || !skillB) return;

        this.motorSkills.set(compositeName, {
            tipo: 'compuesta',
            complejidad: Math.max(skillA.complejidad, skillB.complejidad) + 2,
            energia: (skillA.energia + skillB.energia) * 0.7,
            precision: Math.max(skillA.precision, skillB.precision),
            nivel: Math.min(skillA.nivel, skillB.nivel) * 0.8,
            practica: 0,
            eficiencia: 0.6,
            mastery: 0,
            ultimoUso: 0,
            complejidadDominada: false,
            componentes: [a, b],
            formada: Date.now(),
        });

        this.composites.push({ name: compositeName, components: [a, b], at: Date.now() });

        systemCore.dispatchEvent('composite_skill_formed', {
            name: compositeName, components: [a, b],
        });

        const cont = systemCore.modules.get('continuity');
        if (cont?.markSignificant) {
            cont.markSignificant({
                type: 'skill_synthesis',
                description: `Aprendí a ${compositeName.replace(/_/g, ' ')}`,
                importance: 0.6,
            });
        }
    }

    getStats() {
        return {
            composites: this.composites.length,
            recent: this.composites.slice(-5),
        };
    }

    export() {
        return {
            recentPairs: this.recentPairs.slice(-20),
            composites: this.composites.slice(-50),
        };
    }

    import(data) {
        if (!data) return false;
        try {
            if (Array.isArray(data.recentPairs)) {
                this.recentPairs = data.recentPairs.slice(-this.maxRecent);
            }
            if (Array.isArray(data.composites)) {
                this.composites = data.composites.slice(-50);
            }
            return true;
        } catch (_) { return false; }
    }

    reset() {
        this.recentPairs = [];
        this.composites = [];
    }
}

// ============================================================
// MOTOR SYSTEM V5.3
// ============================================================
export class MotorSystem {
    constructor() {
        this.state = {};
        this.config = {};
        this.motorSkills = new Map();
        this.actionQueue = [];
        this.currentAction = null;
        this.eventListeners = [];
        this.lastUpdateTime = 0;
        this.motorLearning = 0;
        this.executionHistory = [];
        this.reflexes = new Map();
        this.motorProfile = {};
        this.energyExpenditure = 0;

        this._pendingActions = [];

        this._lastHistoryAt = -Infinity;
        this._criticalCooldown = 0;
        this._lastEnvEventTimestamp = 0;

        this._preSleepState = null;

        this._lastActionResult = null;
        this._lastActionResultAt = 0;

        this.adaptation = new AdaptationEngine();
        this.reflexLearner = null;
        this.skillComposer = null;
    }

    get _historyIntervalSec() { return tuning('motorSystem.historyIntervalSec', 10); }

    async initialize(characterConfig) {
        this.config = characterConfig || { genotipo: 'humano' };
        this.setupMotorProfile();
        this.initializeState();
        this.setupBasicSkills();
        this.setupReflexes();

        this.reflexLearner = new ReflexLearner(this.reflexes);
        this.skillComposer = new SkillComposer(this.motorSkills);

        systemCore.logSystem('Sistema motor V5.3 inicializado (acepta acciones externas + adaptive tuning)');
    }

    setupMotorProfile() {
        const g = this.config?.genotipo || 'humano';
        const profiles = {
            humano:     { coordination: 1.0, strength: 1.0, endurance: 1.0, recovery: 1.0, precision: 1.0, agility: 1.0, motorLearning: 1.0, fineMotor: 1.0, reflexSpeed: 1.0 },
            resiliente: { coordination: 1.2, strength: 1.1, endurance: 1.3, recovery: 1.2, precision: 1.1, agility: 1.0, motorLearning: 1.2, fineMotor: 1.0, reflexSpeed: 1.1 },
            vulnerable: { coordination: 0.8, strength: 0.7, endurance: 0.6, recovery: 0.8, precision: 0.9, agility: 0.7, motorLearning: 0.8, fineMotor: 0.85, reflexSpeed: 0.9 },
            audaz:      { coordination: 1.3, strength: 1.4, endurance: 1.1, recovery: 1.0, precision: 0.9, agility: 1.5, motorLearning: 1.0, fineMotor: 0.95, reflexSpeed: 1.3, riskTaking: 1.4 },
            intelectual:{ coordination: 1.1, strength: 0.9, endurance: 1.0, recovery: 1.1, precision: 1.4, agility: 1.0, motorLearning: 1.3, fineMotor: 1.3, reflexSpeed: 1.0 },
            social:     { coordination: 1.2, strength: 1.0, endurance: 1.1, recovery: 1.2, precision: 1.1, agility: 1.1, motorLearning: 1.1, fineMotor: 1.0, reflexSpeed: 1.1 }
        };
        this.motorProfile = profiles[g] || profiles.humano;
    }

    initializeState() {
        this.state = {
            coordinacion: 80, fuerza: 75, velocidad: 70, precision: 72, agilidad: 65,
            equilibrio: 68, resistencia: 75, fatiga: 20, recuperacion: 70,
            controlVoluntario: 78, controlAutomatico: 82, fluidez: 74, tension: 25, relajacion: 60,
            estabilidad: 76, precisionFina: 70, fuerzaExplosiva: 65, resistenciaMuscular: 72,
            tiempoReaccion: 60, propiocepcion: 65, aprendizajeMotor: 50,
            fluidezMovimiento: 70, reflejos: 75
        };
        this._applyProfileToState();
        this.motorSkills = new Map();
        this.actionQueue = [];
        this.currentAction = null;
        this.energyExpenditure = 0;
        this.motorLearning = 0;
        this.executionHistory = [];
        this.reflexes = new Map();
        this._pendingActions = [];
        this._lastEnvEventTimestamp = 0;
        this._criticalCooldown = 0;
        this._preSleepState = null;
        this._lastActionResult = null;
        this._lastActionResultAt = 0;
    }

    _applyProfileToState() {
        const map = {
            coordinacion: this.motorProfile.coordination,
            fuerza: this.motorProfile.strength,
            resistencia: this.motorProfile.endurance,
            precision: this.motorProfile.precision,
            agilidad: this.motorProfile.agility,
            recuperacion: this.motorProfile.recovery,
            precisionFina: this.motorProfile.fineMotor,
            aprendizajeMotor: this.motorProfile.motorLearning,
            reflejos: this.motorProfile.reflexSpeed
        };
        for (const k of Object.keys(map)) {
            if (this.state[k] !== undefined) {
                this.state[k] = this.clamp(this.state[k] * map[k], 0, 100);
            }
        }
    }

    setupBasicSkills() {
        const basic = {
            'caminar': { tipo: 'locomocion', complejidad: 2, energia: 1, precision: 1 },
            'correr': { tipo: 'locomocion', complejidad: 4, energia: 3, precision: 2 },
            'saltar': { tipo: 'locomocion', complejidad: 5, energia: 4, precision: 3 },
            'agarrar': { tipo: 'manipulacion', complejidad: 3, energia: 1, precision: 4 },
            'lanzar': { tipo: 'manipulacion', complejidad: 6, energia: 3, precision: 5 },
            'esquivar': { tipo: 'defensa', complejidad: 7, energia: 4, precision: 4 },
            'observar': { tipo: 'percepcion', complejidad: 1, energia: 0.5, precision: 2 },
            'escribir': { tipo: 'manipulacion', complejidad: 5, energia: 2, precision: 6 },
            'dibujar': { tipo: 'manipulacion', complejidad: 6, energia: 2, precision: 7 },
            'bailar': { tipo: 'expresivo', complejidad: 7, energia: 5, precision: 5 },
            'meditar': { tipo: 'habilidad', complejidad: 6, energia: 1, precision: 3 }
        };
        for (const k of Object.keys(basic)) {
            this.motorSkills.set(k, {
                ...basic[k],
                nivel: 70, practica: 10, eficiencia: 0.8,
                ultimoUso: 0, mastery: 0, complejidadDominada: false,
                fase: 'intermedio',
            });
        }
    }

    setupReflexes() {
        this.reflexes.set('retirar_mano', { trigger: 'dolor_agudo', response: 'retirar', speed: 0.15, priority: 10 });
        this.reflexes.set('parpadeo', { trigger: 'estimulo_visual', response: 'parpadear', speed: 0.1, priority: 8 });
        this.reflexes.set('equilibrio', { trigger: 'perdida_equilibrio', response: 'ajustar_postura', speed: 0.2, priority: 9 });
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'motor', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ motor listener:', err); }
        }
    }

    update(input, deltaTime) {
        this.lastUpdateTime = systemCore.systemTime;
        if (!input || !input.biochemical) return this.getState();

        this.processReflexes(input, deltaTime);
        this._consumeEnvironmentalEvents(input);
        this.updateBasalCapacities(input.biochemical, deltaTime);
        this.processActionQueue(deltaTime);
        this.updateFatigueAndRecovery(deltaTime);
        this.applyNeurotransmitterEffects(input.biochemical, deltaTime);
        this.manageMotorControl(deltaTime);
        this.applyMotorHomeostasis();

        this._handleSleepRecovery(input);

        systemCore.queuePersistence('motor', () => {
            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveMotorState({
                    ...this.state,
                    sim_time: systemCore.systemTime
                });
            }
        });

        if (this._pendingActions.length > 0) {
            systemCore.queuePersistence('motor-actions', async () => {
                const db = systemCore.database;
                if (!db?.isInitialized) {
                    this._pendingActions.length = 0;
                    return;
                }
                const actions = this._pendingActions.splice(0);
                for (const a of actions) {
                    try { await db.saveMotorAction(a); } catch (_) {}
                }
            });
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        this.applyMotorLearning(slowDelta);
        if (this.lastUpdateTime - this._lastHistoryAt >= this._historyIntervalSec) {
            this._lastHistoryAt = this.lastUpdateTime;
        }
        this._checkCriticalConditions();
        this._criticalCooldown = Math.max(0, this._criticalCooldown - slowDelta);
    }

    // ============================================================
    // [V5.2] API EXTERNA (PlanExecutor, YoMotor)
    // ============================================================

    addToActionQueue(action) {
        if (!action || !action.tipo) {
            return { accepted: false, reason: 'missing_tipo', queuePosition: -1 };
        }

        const skill = this.motorSkills.get(action.tipo);
        if (!skill) {
            // Aún así la encolamos; será rechazada en executeCurrentAction
        }

        const enriched = {
            ...action,
            prioridad: action.prioridad ?? 5,
            intensidad: action.intensidad ?? 1.0,
            encoladaAt: Date.now(),
        };

        let inserted = false;
        for (let i = 0; i < this.actionQueue.length; i++) {
            if (enriched.prioridad > this.actionQueue[i].prioridad) {
                this.actionQueue.splice(i, 0, enriched);
                inserted = true;
                break;
            }
        }
        if (!inserted) this.actionQueue.push(enriched);

        if (this.actionQueue.length > 20) {
            this.actionQueue = this.actionQueue.slice(0, 20);
        }

        const queuePosition = this.actionQueue.indexOf(enriched);
        const estimatedDurationMs = (skill?.energia || 1) * 1000 * (enriched.intensidad || 1);

        systemCore.dispatchEvent('motor_action_queued', {
            tipo: enriched.tipo,
            prioridad: enriched.prioridad,
            trigger: enriched.trigger,
            queuePosition,
        });

        return {
            accepted: true,
            queuePosition,
            estimatedDurationMs,
            action: enriched,
        };
    }

    async executeAction(action, options = {}) {
        if (!action || !action.tipo) {
            return { accepted: false, result: null, error: 'missing_tipo' };
        }

        const timeoutMs = options.timeoutMs ?? tuning('planExecutor.stepTimeoutMs', 5000);

        const enriched = {
            ...action,
            prioridad: 10,
            intensidad: action.intensidad ?? 1.0,
            encoladaAt: Date.now(),
            _externalExecution: true,
        };

        this.actionQueue.unshift(enriched);
        if (this.actionQueue.length > 20) {
            this.actionQueue = this.actionQueue.slice(0, 20);
        }

        const start = Date.now();
        return new Promise((resolve) => {
            const check = setInterval(() => {
                const done = this._lastActionResult &&
                            this._lastActionResult.actionId === enriched.encoladaAt;
                const timedOut = (Date.now() - start) > timeoutMs;

                if (done || timedOut) {
                    clearInterval(check);
                    resolve({
                        accepted: true,
                        result: this._lastActionResult,
                        timedOut,
                        durationMs: Date.now() - start,
                    });
                }
            }, 100);

            if (check.unref) check.unref();
        });
    }

    getLastActionResult() {
        return this._lastActionResult;
    }

    getActionQueueState() {
        return {
            queueLength: this.actionQueue.length,
            currentAction: this.currentAction ? {
                tipo: this.currentAction.tipo,
                progreso: this.currentAction.progreso,
                inicio: this.currentAction.inicio,
            } : null,
            recentCompleted: this.executionHistory.slice(-5),
        };
    }

    // ============================================================
    // RESTO
    // ============================================================
    _handleSleepRecovery(input) {
        const sleepState = input.sleep?.estado || 'despierto';

        if (sleepState === 'sueño_profundo' && !this._preSleepState) {
            this._preSleepState = {
                fatiga: this.state.fatiga,
                tension: this.state.tension,
                habilidades: Array.from(this.motorSkills.entries()).map(([name, s]) => ({
                    name, nivel: s.nivel, mastery: s.mastery, eficiencia: s.eficiencia,
                })),
                at: Date.now(),
            };
        }

        if (sleepState === 'sueño_profundo') {
            const masteryGain = tuning('motorSystem.sleepMasteryGain', 0.05);
            const efficiencyGain = tuning('motorSystem.sleepEfficiencyGain', 0.001);
            for (const [, skill] of this.motorSkills) {
                if (skill.practica > 0 && skill.nivel < 100) {
                    skill.mastery = Math.min(100, skill.mastery + masteryGain);
                    skill.eficiencia = Math.min(1.0, skill.eficiencia + efficiencyGain);
                }
            }
        }

        if (sleepState === 'despierto' && this._preSleepState) {
            const before = this._preSleepState;
            const skillChanges = [];
            const significantDelta = tuning('motorSystem.sleepSignificantDelta', 1);
            for (const [name, skill] of this.motorSkills) {
                const beforeSkill = before.habilidades.find(h => h.name === name);
                if (!beforeSkill) continue;
                const delta = skill.mastery - beforeSkill.mastery;
                if (Math.abs(delta) > significantDelta) {
                    skillChanges.push({ name, delta: +delta.toFixed(2) });
                }
            }

            if (skillChanges.length > 0) {
                systemCore.dispatchEvent('sleep_transformed_skills', {
                    changes: skillChanges,
                    sleepDurationMs: Date.now() - before.at,
                    at: Date.now(),
                });
            }

            this._preSleepState = null;
        }
    }

    processReflexes(input, dt) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};

        const cortisolThreshold = tuning('motorSystem.reflexCortisolThreshold', 70);
        const miedoThreshold = tuning('motorSystem.reflexMiedoThreshold', 60);
        const equilibroThreshold = tuning('motorSystem.equilibriumReflexThreshold', 40);

        if (bio.cortisol > cortisolThreshold && emo.miedo > miedoThreshold) this.executeReflex('retirar_mano');
        if (this.state.equilibrio < equilibroThreshold) this.executeReflex('equilibrio');

        const learnedStrengthThreshold = tuning('motorSystem.learnedReflexStrengthThreshold', 0.7);
        const learnedChance = tuning('motorSystem.learnedReflexChance', 0.01);

        for (const [name, r] of this.reflexes) {
            if (!r.learned) continue;
            if (r.strength > learnedStrengthThreshold && Math.random() < learnedChance) {
                this.executeReflex(name);
            }
        }
    }

    executeReflex(name) {
        const r = this.reflexes.get(name);
        if (!r) return;

        if (r.learned) {
            const strengthGain = tuning('motorSystem.reflexStrengthGain', 0.02);
            const speedGain = tuning('motorSystem.reflexSpeedGain', 0.001);
            r.strength = Math.min(1.0, r.strength + strengthGain);
            r.speed = Math.max(0.05, r.speed - speedGain);
        }

        this.addToActionQueue({
            tipo: r.response,
            prioridad: r.priority,
            intensidad: 1.0,
            esReflejo: true,
            trigger: r.trigger,
            timestamp: Date.now()
        });
        this.emitEvent('reflex_executed', { reflex: name, response: r.response });
    }

    _consumeEnvironmentalEvents(input) {
        const eventos = input.environment?.eventos || input.environmental?.eventos || [];
        if (!Array.isArray(eventos) || eventos.length === 0) return;

        const severityThreshold = tuning('motorSystem.envEventSeverityThreshold', 0.4);
        const reflexThreshold = tuning('motorSystem.envEventReflexThreshold', 0.8);

        for (const ev of eventos) {
            const ts = ev.timestamp || 0;
            if (ts <= this._lastEnvEventTimestamp) continue;

            const severidad = typeof ev === 'object' ? (ev.severidad || 0) : 0;
            if (severidad > severityThreshold) {
                const skill = this._pickActionForEvent(ev.texto || '');
                if (skill) {
                    this.addToActionQueue({
                        tipo: skill,
                        prioridad: Math.round(severidad * 10),
                        intensidad: Math.min(1, severidad + 0.3),
                        esReflejo: severidad > reflexThreshold,
                        trigger: 'environment_event'
                    });
                }
            }
        }
        const lastTs = eventos[eventos.length - 1]?.timestamp || 0;
        if (lastTs > this._lastEnvEventTimestamp) {
            this._lastEnvEventTimestamp = lastTs;
        }
    }

    _pickActionForEvent(texto) {
        const t = String(texto).toLowerCase();
        if (t.includes('peligro') || t.includes('tormenta') || t.includes('amenaza')) return 'esquivar';
        if (t.includes('recompensa') || t.includes('paraíso')) return 'bailar';
        if (t.includes('social') || t.includes('interaccion')) return 'agarrar';
        if (t.includes('calma') || t.includes('descanso')) return 'meditar';
        if (t.includes('amanecer') || t.includes('anochecer')) return 'observar';
        if (t.includes('territorio') || t.includes('hostil')) return 'correr';
        return null;
    }

    updateBasalCapacities(bio, dt) {
        const base = {
            coordinacion: 80, fuerza: 75, velocidad: 70, precision: 72, resistencia: 75,
            controlVoluntario: 78, precisionFina: 70, fuerzaExplosiva: 65, reflejos: 75
        };
        const mod = {
            energia: (bio.energia ?? 50) / 100,
            oxigeno: (bio.oxigeno ?? 50) / 100,
            toxicidad: 1 - ((bio.toxicidad ?? 0) / 150),
            cortisol: 1 - ((bio.cortisol ?? 0) / 120),
            dopamina: (bio.dopamina ?? 50) / 100,
            noradrenalina: (bio.noradrenalina ?? 50) / 100
        };
        const bf = Object.values(mod).reduce((p, f) => p * f, 1);

        for (const cap of Object.keys(base)) {
            let v = base[cap];
            v *= this.getProfileFactor(cap);
            v *= (0.3 + bf * 0.7);
            v *= 1 - (this.state.fatiga || 0) / 200;
            this.state[cap] = this.clamp(v, 0, 100);
        }
    }

    getProfileFactor(cap) {
        const map = {
            coordinacion: this.motorProfile.coordination,
            fuerza: this.motorProfile.strength,
            resistencia: this.motorProfile.endurance,
            precision: this.motorProfile.precision,
            agilidad: this.motorProfile.agility,
            recuperacion: this.motorProfile.recovery,
            precisionFina: this.motorProfile.fineMotor,
            reflejos: this.motorProfile.reflexSpeed
        };
        return map[cap] || 1.0;
    }

    applyNeurotransmitterEffects(bio, dt) {
        const eff = {
            dopamina: { fluidez: 0.3, velocidad: 0.2, aprendizajeMotor: 0.3 },
            noradrenalina: { fuerza: 0.4, velocidad: 0.5, tiempoReaccion: -0.25 },
            adrenalina: { fuerza: 0.6, velocidad: 0.7, agilidad: 0.5, fuerzaExplosiva: 0.5 },
            cortisol: { coordinacion: -0.3, precision: -0.4, controlVoluntario: -0.3 },
            gaba: { tension: -0.4, relajacion: 0.3, fluidezMovimiento: 0.2 },
            acetilcolina: { precisionFina: 0.3, coordinacion: 0.2 }
        };
        for (const nt of Object.keys(eff)) {
            const level = (bio[nt] ?? 50) / 100;
            for (const cap of Object.keys(eff[nt])) {
                if (this.state[cap] !== undefined) {
                    this.state[cap] += eff[nt][cap] * level * dt * 18;
                }
            }
        }
    }

    processActionQueue(dt) {
        if (this.currentAction?.completado) this.currentAction = null;

        if (!this.currentAction && this.actionQueue.length > 0) {
            this.currentAction = this.actionQueue.shift();
            this.currentAction.inicio = Date.now();
            this.currentAction.completado = false;
            this.currentAction.progreso = 0;
            this.emitEvent('action_started', { tipo: this.currentAction.tipo });
        }

        if (this.currentAction && !this.currentAction.completado) {
            this.executeCurrentAction(dt);
        }
    }

    executeCurrentAction(dt) {
        const action = this.currentAction;
        const skill = this.motorSkills.get(action.tipo);
        if (!skill) {
            action.completado = true;
            this._lastActionResult = {
                actionId: action.encoladaAt,
                tipo: action.tipo,
                success: false,
                error: 'skill_not_found',
                at: Date.now(),
            };
            this._lastActionResultAt = Date.now();
            return;
        }

        const adaptation = this.adaptation.adapt(skill, action, this.state);
        this.adaptation.recordUsage(adaptation, action.tipo);

        const rate = this.calculateProgressRate(skill, action) * adaptation.rateModifier;
        action.progreso = Math.min(1.0, (action.progreso || 0) + rate * dt);

        const cost = skill.energia * action.intensidad
                   * (1 + (1 - skill.eficiencia) * 0.5)
                   * adaptation.costModifier;
        this.energyExpenditure += cost * dt;
        this.state.fatiga += cost * 0.07 * dt;

        if (action.progreso >= 1.0) {
            action.completado = true;
            action.resultado = this.determineActionResult(skill, action);
            action.fin = Date.now();
            action.adaptationStrategy = adaptation.name;

            this.learnFromAction(skill, action);

            this.executionHistory.push({
                tipo: action.tipo,
                resultado: action.resultado,
                duracion: (action.fin - action.inicio) / 1000,
                trigger: action.trigger,
                timestamp: action.fin
            });
            if (this.executionHistory.length > 100) this.executionHistory.shift();

            if (this.skillComposer) this.skillComposer.observe(action.tipo);

            if (this.reflexLearner && action.trigger) {
                this.reflexLearner.learn(action.trigger, action.tipo, action.resultado.success);
            }

            this._lastActionResult = {
                actionId: action.encoladaAt,
                tipo: action.tipo,
                success: action.resultado.success,
                quality: action.resultado.quality,
                probability: action.resultado.probability,
                strategy: adaptation.name,
                durationMs: action.fin - action.inicio,
                at: action.fin,
            };
            this._lastActionResultAt = Date.now();

            this.emitEvent('action_completed', {
                tipo: action.tipo,
                resultado: action.resultado,
                strategy: adaptation.name,
            });

            this._pendingActions.push({
                tipo: action.tipo,
                duracion: (action.fin - action.inicio) / 1000,
                exito: action.resultado.success,
                calidad: action.resultado.quality,
                probabilidad: action.resultado.probability,
                esReflejo: action.esReflejo,
                timestamp: action.fin,
                sim_time: systemCore.systemTime
            });
            if (this._pendingActions.length > 100) {
                this._pendingActions.splice(0, this._pendingActions.length - 100);
            }
        }
    }

    calculateProgressRate(skill, action) {
        const base = 0.5;
        const skillFactor = (skill.nivel || 0) / 100;
        const stateFactor = this.getMotorStateFactor();
        const intensity = action.intensidad || 1.0;
        const complexity = 1 - (skill.complejidad / 20);
        const fatigue = 1 - (this.state.fatiga || 0) / 200;
        const reflex = action.esReflejo ? 2.0 : 1.0;
        return base * skillFactor * stateFactor * intensity * complexity * fatigue * reflex;
    }

    getMotorStateFactor() {
        const pos = ['coordinacion', 'fuerza', 'velocidad', 'precision', 'agilidad'];
        const neg = ['fatiga', 'tension'];
        const pAvg = pos.reduce((s, f) => s + (this.state[f] || 0), 0) / pos.length;
        const nAvg = neg.reduce((s, f) => s + (this.state[f] || 0), 0) / neg.length;
        return (pAvg / 100) * (1 - nAvg / 200);
    }

    determineActionResult(skill, action) {
        const base = (skill.nivel || 0) / 100;
        const state = this.getMotorStateFactor();
        const diff = 1 - (skill.complejidad / 20);
        const intensity = action.intensidad ? 1 - Math.abs(action.intensidad - 1) * 0.2 : 1.0;
        const precision = (this.state.precision || 50) / 100;
        const practice = 1 + ((skill.practica || 0) / 100) * 0.2;
        const reflex = action.esReflejo ? 1.3 : 1.0;

        let sp = base * state * diff * intensity * precision * practice * reflex;
        sp *= (1 - (this.state.fatiga || 0) / 200);
        sp = Math.max(0, Math.min(1, sp));

        const success = Math.random() < sp;
        const quality = success ? 0.7 + Math.random() * 0.3 : 0.15 + Math.random() * 0.3;
        return { success, quality, probability: sp };
    }

    learnFromAction(skill, action) {
        const rate = this.calculateMotorLearningRate();
        const resultBonus = action.resultado.success ? 1.3 : 0.6;
        const qualityBonus = action.resultado.quality || 0.5;
        const reflexMod = action.esReflejo ? 0.3 : 1.0;
        let gain = rate * resultBonus * (0.5 + qualityBonus * 0.5) * reflexMod;

        const mesh = this._meshFor(skill);
        if (mesh === 'plateau') gain *= 0.3;

        const breakthroughMinPractice = tuning('motorSystem.breakthroughMinPractice', 20);
        const breakthroughChance = tuning('motorSystem.breakthroughChance', 0.02);

        if (skill.practica > breakthroughMinPractice && Math.random() < breakthroughChance * this._unlockChance(skill)) {
            gain *= 5;
            skill.complejidadDominada = true;
            systemCore.dispatchEvent('skill_breakthrough', {
                skill: action.tipo, nivel: skill.nivel, at: Date.now(),
            });
        }

        const stress = (this.state.fatiga + this.state.tension) / 200;
        const relapseStressThreshold = tuning('motorSystem.relapseStressThreshold', 0.8);
        const relapseChance = tuning('motorSystem.relapseChance', 0.1);

        if (stress > relapseStressThreshold && Math.random() < relapseChance) {
            skill.nivel = Math.max(0, skill.nivel - 2);
            systemCore.dispatchEvent('skill_relapse', {
                skill: action.tipo, reason: 'alta_fatiga',
            });
        }

        skill.nivel = Math.min(100, (skill.nivel || 0) + gain * 2);
        skill.practica = (skill.practica || 0) + 1;
        skill.eficiencia = Math.min(1.0, (skill.eficiencia || 0) + rate * 0.04);
        skill.mastery = Math.min(100, (skill.mastery || 0) + rate * 4);
        skill.fase = this._phaseFor(skill);
        skill.ultimoUso = Date.now();

        this.motorLearning += gain * 0.008;
        this.emitEvent('skill_improved', {
            skill: action.tipo,
            nivel: skill.nivel,
            mastery: skill.mastery,
            fase: skill.fase,
        });
    }

    _meshFor(skill) {
        const nivel = skill.nivel || 0;
        const plateauStart1 = tuning('motorSystem.meshPlateauStart1', 40);
        const plateauEnd1 = tuning('motorSystem.meshPlateauEnd1', 55);
        const plateauStart2 = tuning('motorSystem.meshPlateauStart2', 75);
        const plateauEnd2 = tuning('motorSystem.meshPlateauEnd2', 85);

        if (nivel > plateauStart1 && nivel < plateauEnd1) return 'plateau';
        if (nivel > plateauStart2 && nivel < plateauEnd2) return 'plateau';
        return 'flow';
    }

    _phaseFor(skill) {
        const nivel = skill.nivel || 0;
        const beginnerMax = tuning('motorSystem.phaseBeginnerMax', 30);
        const intermediateMax = tuning('motorSystem.phaseIntermediateMax', 60);
        const advancedMax = tuning('motorSystem.phaseAdvancedMax', 85);

        if (nivel < beginnerMax) return 'principiante';
        if (nivel < intermediateMax) return 'intermedio';
        if (nivel < advancedMax) return 'avanzado';
        return 'experto';
    }

    _unlockChance(skill) {
        return Math.min(1, skill.practica / 50) * (skill.complejidad / 10);
    }

    calculateMotorLearningRate() {
        const base = tuning('motorSystem.motorLearningBase', 0.04) * this.motorProfile.motorLearning;
        const state = this.getMotorStateFactor();
        const fatigueThreshold = tuning('motorSystem.motorLearningFatigueThreshold', 50);
        const fatigue = this.state.fatiga > fatigueThreshold ? 0.6 : 1.0;
        const attention = (this.state.controlVoluntario || 50) / 100;
        return base * state * fatigue * attention;
    }

    updateFatigueAndRecovery(dt) {
        const fatigueRate = tuning('motorSystem.fatigueRate', 0.08);
        const recoveryRate = tuning('motorSystem.recoveryRate', 4);
        const expenditureDecay = tuning('motorSystem.energyExpenditureDecay', 1.5);
        const tensionFatigueFactor = tuning('motorSystem.tensionFatigueFactor', 0.08);
        const tensionExpenditureFactor = tuning('motorSystem.tensionExpenditureFactor', 0.04);

        this.state.fatiga += this.energyExpenditure * fatigueRate * dt;
        const rec = ((this.state.recuperacion || 50) / 100) * (this.motorProfile.recovery || 1.0);
        this.state.fatiga = Math.max(0, this.state.fatiga - rec * recoveryRate * dt);
        this.energyExpenditure = Math.max(0, this.energyExpenditure - expenditureDecay * dt);

        const tensionSources = (this.state.fatiga || 0) * tensionFatigueFactor
            + this.energyExpenditure * tensionExpenditureFactor;
        this.state.tension = this.clamp(this.state.tension + tensionSources * dt, 0, 100);
        this.state.relajacion = 100 - this.state.tension;
    }

    manageMotorControl(dt) {
        const fatigueEffect = 1 - (this.state.fatiga || 0) / 150;
        const tensionEffect = 1 - (this.state.tension || 0) / 120;
        this.state.controlVoluntario = this.clamp(80 * fatigueEffect * tensionEffect, 0, 100);
        this.state.controlAutomatico = this.clamp(85 * (1 - tensionEffect * 0.3), 0, 100);

        const tensionPenalty = (this.state.tension || 0) * 0.25;
        const fatiguePenalty = (this.state.fatiga || 0) * 0.15;
        this.state.fluidez = this.clamp(this.state.coordinacion - tensionPenalty - fatiguePenalty, 0, 100);
        this.state.fluidezMovimiento = this.clamp((this.state.fluidez + this.state.coordinacion) / 2, 0, 100);
        this.state.propiocepcion = this.clamp(
            (this.state.coordinacion + this.state.equilibrio + this.state.controlAutomatico) / 3, 0, 100
        );
    }

    applyMotorLearning(dt) {
        if (this.motorLearning > 0) {
            this.motorLearning = Math.max(0, this.motorLearning - 0.008 * dt);
        }
        this.state.aprendizajeMotor = this.clamp(50 + this.motorLearning * 50, 0, 100);
    }

    applyMotorHomeostasis() {
        for (const k of Object.keys(this.state)) {
            if (typeof this.state[k] === 'number') {
                this.state[k] = this.clamp(this.state[k], 0, 100);
            }
        }
    }

    // ============================================================
    // [FIX V7.3.4] CRITICAL CONDITIONS — SEVERIDAD BAJADA
    // ============================================================
    // Antes: severity 0.8 → disparaba emergencyProtocol del sistema
    // entero por simple fatiga muscular alta. Ahora: 0.7 → alerta
    // crítica sin emergencia. El SystemCore decide si corresponde.
    _checkCriticalConditions() {
        if (this._criticalCooldown > 0) return;
        const fatigueThreshold = tuning('motorSystem.criticalFatigueThreshold', 90);
        const tensionThreshold = tuning('motorSystem.criticalTensionThreshold', 90);
        const fuerzaThreshold = tuning('motorSystem.criticalFuerzaThreshold', 15);

        const critical = this.state.fatiga > fatigueThreshold
            || this.state.tension > tensionThreshold
            || this.state.fuerza < fuerzaThreshold;
        if (critical) {
            this.emitEvent('critical', {
                type: 'motor_critical',
                severity: 0.7,   // ← [FIX] antes 0.8
                state: { fatiga: this.state.fatiga, tension: this.state.tension, fuerza: this.state.fuerza }
            });
            this._criticalCooldown = 15;
        }
    }

    handleSituation(type, intensity) {
        const map = {
            'actividad_alta': { fatiga: 22 * intensity, fuerza: 10 * intensity, velocidad: 15 * intensity },
            'reposo': { fatiga: -18 * intensity, recuperacion: 15 * intensity, relajacion: 25 * intensity },
            'estres_alto': { tension: 30 * intensity, coordinacion: -15 * intensity, precision: -20 * intensity },
            'lesion': { fuerza: -40 * intensity, velocidad: -35 * intensity, agilidad: -50 * intensity, recuperacion: -20 * intensity },
            'entrenamiento': { fuerza: 10 * intensity, resistencia: 15 * intensity, aprendizajeMotor: 20 * intensity, fatiga: 15 * intensity },
            'fatiga': { fatiga: 25 * intensity, velocidad: -15 * intensity, precision: -12 * intensity },
            'recuperacion': { fatiga: -25 * intensity, recuperacion: 20 * intensity, tension: -15 * intensity },
            'descanso': { fatiga: -15 * intensity, relajacion: 20 * intensity }
        };
        const eff = map[type] || {};
        for (const k of Object.keys(eff)) {
            if (this.state[k] !== undefined) {
                this.state[k] = this.clamp(this.state[k] + eff[k], 0, 100);
            }
        }
    }

    emergencyProtocol() {
        this.applyModulation({
            fuerza: 20, velocidad: 25, agilidad: 15, fatiga: -30,
            tension: 40, recuperacion: 20, controlAutomatico: 15, reflejos: 20,
            _internal: true,
        });
        this.actionQueue = this.actionQueue.filter(a => a.prioridad >= 8);
        // [FIX V7.3.4] No emitir 'emergency' aquí para no crear cascada.
        console.log('🦾 MotorSystem: emergencyProtocol ejecutado (cola filtrada, estado relajado)');
    }

    applyModulation(mod) {
        const isNoise = mod.__noise === true;
        const isInternal = mod._internal === true;
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;

        for (const k of Object.keys(mod)) {
            if (k === '__noise' || k === '_internal' || k === '_source') continue;
            if (this.state[k] !== undefined) {
                let change = mod[k];
                if (isNoise && !isInternal) change *= gain;
                this.state[k] = this.clamp(this.state[k] + change, 0, 100);
            }
        }
    }

    getState() {
        return {
            ...this.state,
            _adaptation: this.adaptation.getStats(),
            _reflexLearner: this.reflexLearner ? this.reflexLearner.getStats() : null,
            _composites: this.skillComposer ? this.skillComposer.getStats() : null,
            _skillPhases: Array.from(this.motorSkills.entries())
                .filter(([, s]) => s.fase)
                .reduce((acc, [, s]) => {
                    acc[s.fase] = (acc[s.fase] || 0) + 1;
                    return acc;
                }, {}),
            _queue: this.getActionQueueState(),
            _lastActionResult: this._lastActionResult,
        };
    }

    getMotorSkills() {
        return Array.from(this.motorSkills.entries()).map(([name, s]) => ({
            nombre: name, nivel: s.nivel || 0, eficiencia: s.eficiencia || 0,
            practica: s.practica || 0, tipo: s.tipo, mastery: s.mastery || 0,
            complejidad: s.complejidad || 0, complejidadDominada: s.complejidadDominada || false,
            fase: s.fase || 'intermedio',
            componentes: s.componentes,
        }));
    }

    getActionQueue() { return [...this.actionQueue]; }
    getCurrentAction() { return this.currentAction; }
    getAdaptationStats() { return this.adaptation.getStats(); }
    getReflexStats() { return this.reflexLearner ? this.reflexLearner.getStats() : null; }
    getComposites() { return this.skillComposer ? this.skillComposer.getStats() : null; }

    clamp(v, mn, mx) { return Math.max(mn, Math.min(mx, v)); }

    exportData() {
        return {
            state: this.getState(),
            motorProfile: this.motorProfile,
            motorSkills: this.getMotorSkills(),
            currentAction: this.getCurrentAction(),
            actionQueue: this.getActionQueue(),
            executionHistory: this.executionHistory.slice(-20),
            adaptation: this.getAdaptationStats(),
            reflexLearner: this.getReflexStats(),
            composites: this.getComposites(),
            _full: {
                state: { ...this.state },
                motorSkills: Array.from(this.motorSkills.entries()).map(([name, s]) => [
                    name, {
                        tipo: s.tipo, complejidad: s.complejidad, energia: s.energia, precision: s.precision,
                        nivel: s.nivel, practica: s.practica, eficiencia: s.eficiencia, mastery: s.mastery,
                        ultimoUso: s.ultimoUso, complejidadDominada: s.complejidadDominada,
                        fase: s.fase, componentes: s.componentes, formada: s.formada,
                    }
                ]),
                reflexes: Array.from(this.reflexes.entries()),
                executionHistory: this.executionHistory.slice(-100),
                motorLearning: this.motorLearning,
                energyExpenditure: this.energyExpenditure,
                adaptation: this.adaptation.export(),
                reflexLearner: this.reflexLearner ? this.reflexLearner.export() : null,
                skillComposer: this.skillComposer ? this.skillComposer.export() : null,
                lastEnvEventTimestamp: this._lastEnvEventTimestamp,
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            const full = data._full || data;
            if (full.state && typeof full.state === 'object') {
                for (const [k, v] of Object.entries(full.state)) {
                    if (typeof v === 'number' && this.state[k] !== undefined) this.state[k] = v;
                }
            }
            if (Array.isArray(full.motorSkills)) {
                this.motorSkills = new Map();
                for (const [name, s] of full.motorSkills) this.motorSkills.set(name, { ...s });
            }
            if (Array.isArray(full.reflexes)) this.reflexes = new Map(full.reflexes);
            if (Array.isArray(full.executionHistory)) this.executionHistory = full.executionHistory.slice(-100);
            if (typeof full.motorLearning === 'number') this.motorLearning = full.motorLearning;
            if (typeof full.energyExpenditure === 'number') this.energyExpenditure = full.energyExpenditure;
            if (full.adaptation) {
                this.adaptation = new AdaptationEngine();
                this.adaptation.import(full.adaptation);
            }
            if (this.reflexLearner) {
                if (full.reflexLearner) this.reflexLearner.import(full.reflexLearner);
            } else {
                this.reflexLearner = new ReflexLearner(this.reflexes);
                if (full.reflexLearner) this.reflexLearner.import(full.reflexLearner);
            }
            if (this.skillComposer) {
                if (full.skillComposer) this.skillComposer.import(full.skillComposer);
            } else {
                this.skillComposer = new SkillComposer(this.motorSkills);
                if (full.skillComposer) this.skillComposer.import(full.skillComposer);
            }
            if (typeof full.lastEnvEventTimestamp === 'number') {
                this._lastEnvEventTimestamp = full.lastEnvEventTimestamp;
            }
            return true;
        } catch (err) {
            systemCore.logSystem(`Error importando MotorSystem: ${err.message}`, 'warning');
            return false;
        }
    }

    reset() {
        this.initializeState();
        this.setupBasicSkills();
        this.setupReflexes();
        this.adaptation = new AdaptationEngine();
        this.reflexLearner = new ReflexLearner(this.reflexes);
        this.skillComposer = new SkillComposer(this.motorSkills);
        this._preSleepState = null;
        this._lastActionResult = null;
    }
}

systemCore.registerModule('motor', new MotorSystem());
