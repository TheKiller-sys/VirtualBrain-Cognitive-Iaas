// src/modules/SleepSystem.js
// V6.4 — SleepSystem con CHECK DE HEALTH CORREGIDO (FIX B.5.2).
//
// CAMBIOS V6.4 (FIX crítico — el sistema nunca despertaba por health):
//   - [FIX B.5.2] `_checkHealthEmergency()` ahora lee `systemCore.neuralArchitect`
//     (atributo directo de SystemCore) con fallback a `modules.get('neural')`.
//     Antes solo consultaba `modules.get('neural')`, que NUNCA está registrado
//     como módulo en SystemCore (es atributo directo). Resultado: `health`
//     siempre null → `return false` → la salida de emergencia por health crítico
//     NUNCA se disparaba. El sistema quedaba atrapado en REM/profundo indefinidamente
//     aunque el sustrato se degradara.
//   - [FIX] `_checkHealthEmergency()` ahora loggea una única vez cada vez que
//     cambia el estado de emergencia (no en cada tick), evitando spam.
//   - [FIX] Nuevo contador `_healthEmergencyChecks` para diagnóstico.
//
// CAMBIOS V6.3 (conservados): transición REM por wall-time acumulado,
//   maxDeepSleepMs reducido a 5min, consolidación en profundo,
//   transición de emergencia profundo→REM.
// CAMBIOS V6.2 (conservados): _stateEnteredAt, _deepSleepAccumulatedMs.
// CAMBIOS V6.1 (conservados): propagación de estado, forceStateSync.
// CAMBIOS V6.0 (conservados): recuperación total, isSleeping().

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// [V6.0] Multiplicadores de recuperación por fase
const RECOVERY_MULTIPLIER = Object.freeze({
    'despierto': 0,
    'somnoliento': 0,
    'dormido': 1.0,
    'sueño_profundo': 4.0,
    'sueño_rem': 2.0,
    'despertando': 0,
});

const RECOVERY_STATES = new Set(['dormido', 'sueño_profundo', 'sueño_rem']);

const VALID_STATES = new Set([
    'despierto', 'somnoliento', 'dormido',
    'sueño_profundo', 'sueño_rem', 'despertando',
]);

// [FIX B.5.1] Máximo de sueño profundo antes de pasar a REM
const DEFAULT_MAX_DEEP_SLEEP_MS = 5 * 60 * 1000;

// [FIX NEUROCIENCIA V7.5] Máximo de sueño REM antes de forzar despertar
// Basado en ciclos REM humanos: 10-60 min. Usamos 30 min.
const DEFAULT_MAX_REM_MS = 30 * 60 * 1000;

// [V6.3] Emergencia: transición forzada a REM si el profundo se alarga
const DEFAULT_DEEP_SLEEP_EMERGENCY_MS = 90 * 1000;

// [V6.3] Umbral de health por debajo del cual despertamos
const DEFAULT_HEALTH_EMERGENCY_THRESHOLD = 0.3;

// [V6.3] Intervalo de consolidación en sueño profundo
const DEFAULT_DEEP_CONSOLIDATION_INTERVAL_MS = 30 * 1000;

// ============================================================
// PRESSURE NARRATOR
// ============================================================
class PressureNarrator {
    constructor() {
        this.narrative = [];
        this.dominantReason = 'unknown';
    }

    get maxNarrative() {
        return tuning('sleepSystem.maxNarrative', 200);
    }

    narrate(contributions, pressure) {
        const dominant = this._dominant(contributions);
        this.dominantReason = dominant;

        this.narrative.push({
            dominant,
            contributions,
            pressure,
            at: Date.now(),
        });
        if (this.narrative.length > this.maxNarrative) {
            this.narrative.shift();
        }
    }

    _dominant(contributions) {
        let dom = 'base', max = 0;
        for (const [k, v] of Object.entries(contributions)) {
            if (v > max) { max = v; dom = k; }
        }
        return dom;
    }

    getStory() {
        const window = tuning('sleepSystem.storyWindow', 20);
        const recent = this.narrative.slice(-window);
        if (recent.length === 0) return null;

        const sums = { cognitive: 0, stress: 0, fatigue: 0, circadian: 0 };
        for (const n of recent) {
            for (const [k, v] of Object.entries(n.contributions)) {
                sums[k] = (sums[k] || 0) + v;
            }
        }

        const sorted = Object.entries(sums).sort((a, b) => b[1] - a[1]);
        return {
            reason: sorted[0][0],
            contributions: sums,
            recentNarrative: recent,
        };
    }

    describe() {
        const story = this.getStory();
        if (!story) return 'No sé por qué estoy cansado.';

        const descriptions = {
            cognitive: 'Me estoy cansando por sobrecarga mental.',
            stress: 'El estrés me está agotando.',
            fatigue: 'El cuerpo me pide parar.',
            circadian: 'Es la hora natural de descansar.',
            base: 'El cansancio es acumulativo.',
        };

        return descriptions[story.reason] || descriptions.base;
    }

    reset() {
        this.narrative = [];
        this.dominantReason = 'unknown';
    }
}

// ============================================================
// TARGETED REPAIR
// ============================================================
class TargetedRepair {
    constructor() {
        this.repairHistory = [];
    }

    get maxHistory() {
        return tuning('sleepSystem.repairHistoryMax', 100);
    }

    assess() {
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const cog = systemCore.modules.get('cognitive')?.getState?.() || {};
        const mot = systemCore.modules.get('motor')?.getState?.() || {};

        const needs = {
            energy: Math.max(0, (100 - (bio.energia ?? 50)) / 100),
            cortisol: Math.max(0, (bio.cortisol ?? 20) / 100),
            toxicity: Math.max(0, (bio.toxicidad ?? 0) / 100),
            oxygen: Math.max(0, (100 - (bio.oxigeno ?? 50)) / 100),

            cognitive: Math.max(0, ((cog.fatiga ?? 20) + (cog.estres ?? 20) + (cog.carga ?? 30)) / 300),
            motor: Math.max(0, (mot.fatiga ?? 20) / 100),
        };

        const total = Object.values(needs).reduce((a, b) => a + b, 0);
        if (total > 0) {
            for (const k of Object.keys(needs)) needs[k] /= total;
        }
        return needs;
    }

    apply(needs, amount) {
        const applied = {};
        for (const [need, weight] of Object.entries(needs)) {
            const allocated = amount * weight;
            applied[need] = allocated;
            this._applyTo(need, allocated);
        }

        this.repairHistory.push({
            needs: { ...needs },
            applied,
            at: Date.now(),
        });
        if (this.repairHistory.length > this.maxHistory) {
            this.repairHistory.shift();
        }

        return applied;
    }

    _applyTo(need, amount) {
        switch (need) {
            case 'energy': {
                const bio = systemCore.modules.get('biochemical');
                if (bio?.applyModulation) {
                    bio.applyModulation({
                        energia: amount * 200,
                        _internal: true,
                        _source: 'SleepRecovery',
                    });
                }
                break;
            }
            case 'cortisol': {
                const bio = systemCore.modules.get('biochemical');
                if (bio?.applyModulation) {
                    bio.applyModulation({
                        cortisol: -amount * 150,
                        _internal: true,
                        _source: 'SleepRecovery',
                    });
                }
                break;
            }
            case 'toxicity': {
                const bio = systemCore.modules.get('biochemical');
                if (bio?.applyModulation) {
                    bio.applyModulation({
                        toxicidad: -amount * 200,
                        _internal: true,
                        _source: 'SleepRecovery',
                    });
                }
                break;
            }
            case 'oxygen': {
                const bio = systemCore.modules.get('biochemical');
                if (bio?.applyModulation) {
                    bio.applyModulation({
                        oxigeno: amount * 150,
                        dioxidoCarbono: -amount * 100,
                        _internal: true,
                        _source: 'SleepRecovery',
                    });
                }
                break;
            }
            case 'dopamine': {
                // [NEUROSCIENCE V8.0] El sueño NO inyecta dopamina.
                // Reduce la tasa de disparo de VTA al 60% (NREM).
                const pacemaker = systemCore.modules.get('pacemaker');
                if (pacemaker && pacemaker.setRate) {
                    const base = pacemaker.INTRINSIC_RATE.dopamina;
                    pacemaker.setRate('dopamina', base * 0.6);
                }
                break;
            }
            case 'serotonin': {
                // [NEUROSCIENCE V8.0] El rafe baja al 50% en NREM, ~15% en REM.
                const pacemaker = systemCore.modules.get('pacemaker');
                if (pacemaker && pacemaker.setRate) {
                    const base = pacemaker.INTRINSIC_RATE.serotonina;
                    pacemaker.setRate('serotonina', base * 0.5);
                }
                break;
            }
            case 'cognitive': {
                const cog = systemCore.modules.get('cognitive');
                if (cog?.applyModulation) {
                    cog.applyModulation({
                        fatiga: -amount * 200,
                        estres: -amount * 180,
                        carga: -amount * 180,
                        bloqueo: -amount * 100,
                        _internal: true,
                        _source: 'SleepRecovery',
                    });
                }
                break;
            }
            case 'motor': {
                const mot = systemCore.modules.get('motor');
                if (mot?.applyModulation) {
                    mot.applyModulation({
                        fatiga: -amount * 200,
                        tension: -amount * 150,
                        _internal: true,
                        _source: 'SleepRecovery',
                    });
                }
                break;
            }
        }
    }

    getRecent(limit = 5) {
        return this.repairHistory.slice(-limit);
    }

    reset() {
        this.repairHistory = [];
    }
}

// ============================================================
// DREAM INTEGRATOR
// ============================================================
class DreamIntegrator {
    constructor() {
        this.integrations = [];
    }

    get maxIntegrations() {
        return tuning('sleepSystem.maxIntegrations', 100);
    }

    integrate(dream, input) {
        const fragment = this._selectFragment();
        const emotion = this._selectEmotion(input);
        const theme = this._selectTheme(input);

        dream.memoryFragment = fragment;
        dream.emotion = emotion;
        dream.theme = theme;
        dream.integratedFrom = { fragment, emotion, theme };

        const strongThreshold = tuning('sleepSystem.dreamStrongIntegrationThreshold', 0.7);
        if (fragment && dream.intensidad > strongThreshold) {
            this._applyIntegration(fragment, emotion);
        }

        this.integrations.push({
            dream: { theme, emotion, fragment },
            at: Date.now(),
        });
        if (this.integrations.length > this.maxIntegrations) {
            this.integrations.shift();
        }

        return dream;
    }

    _selectFragment() {
        const mem = systemCore.modules.get('memory');
        if (!mem) return null;

        const samples = tuning('sleepSystem.dreamMemorySamples', 10);
        const recent = mem.getRecentMemoriesForNarrative?.(samples) || [];
        if (recent.length === 0) return null;

        const picked = recent[Math.floor(Math.random() * recent.length)];
        return {
            contenido: String(picked.contenido || '').substring(0, 100),
            emocion: picked.emocion || 'neutral',
            importancia: picked.importancia || 0.5,
        };
    }

    _selectEmotion(input) {
        const emo = input.emotional || {};
        const emotions = ['miedo', 'alegria', 'confusion', 'asombro', 'tristeza', 'euforia', 'nostalgia'];
        const baseWeight = tuning('sleepSystem.dreamEmotionBaseWeight', 0.2);
        const scale = tuning('sleepSystem.dreamEmotionScale', 1.5);
        const weights = emotions.map(e => ({
            emotion: e,
            weight: baseWeight + ((emo[e] ?? 20) / 100) * scale,
        }));

        const total = weights.reduce((a, b) => a + b.weight, 0);
        let r = Math.random() * total;
        for (const { emotion, weight } of weights) {
            r -= weight;
            if (r <= 0) return emotion;
        }
        return weights[0].emotion;
    }

    _selectTheme(input) {
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const candidates = [];

        if ((emo.miedo ?? 0) > 50 || (emo.ansiedad ?? 0) > 50) {
            candidates.push('persecucion', 'caida', 'laberinto');
        }
        if ((emo.tristeza ?? 0) > 50) {
            candidates.push('perdida', 'lluvia', 'silencio');
        }
        if ((emo.alegria ?? 0) > 60) {
            candidates.push('vuelo', 'descubrimiento', 'union');
        }
        if ((cog.curiosidad ?? 0) > 60) {
            candidates.push('descubrimiento', 'transformacion', 'laberinto');
        }

        if (candidates.length === 0) {
            candidates.push('union', 'transformacion', 'descubrimiento');
        }

        return candidates[Math.floor(Math.random() * candidates.length)];
    }

    _applyIntegration(fragment, emotion) {
        const mem = systemCore.modules.get('memory');
        if (!mem || !mem.applyModulation) return;

        const positive = ['alegria', 'euforia', 'asombro', 'gratitud', 'confianza'];
        const negative = ['miedo', 'tristeza', 'confusion', 'ira', 'ansiedad'];

        if (positive.includes(emotion)) {
            const consBoost = tuning('sleepSystem.dreamConsolidationBoost', 5);
            const confBoost = tuning('sleepSystem.dreamConfidenceBoost', 3);
            mem.applyModulation({
                consolidacion: +consBoost,
                confianzaMemoria: +confBoost,
                _internal: true,
            });
        } else if (negative.includes(emotion)) {
            const interfBoost = tuning('sleepSystem.dreamInterferenceBoost', 2);
            const confPenalty = tuning('sleepSystem.dreamConfidencePenalty', 1);
            mem.applyModulation({
                interferencia: +interfBoost,
                confianzaMemoria: -confPenalty,
                _internal: true,
            });
        }

        systemCore.dispatchEvent('dream_integration', {
            fragment: fragment.contenido,
            emotion,
            at: Date.now(),
        });
    }

    getRecent(limit = 10) {
        return this.integrations.slice(-limit);
    }

    reset() {
        this.integrations = [];
    }
}

// ============================================================
// SLEEP SYSTEM V6.4
// ============================================================
export class SleepSystem {
    constructor() {
        this.state = {};
        this.config = {};
        this.eventListeners = [];
        this.lastUpdateTime = 0;

        this._lastHistoryAt = -Infinity;
        this._criticalCooldown = 0;

        this.dreamLog = [];
        this.dreamGenerationTimer = 0;
        this.dreamEmotionalEffects = {};

        this.cycleStartTime = 0;
        this.currentCyclePhase = 'despierto';

        this.pressureNarrator = new PressureNarrator();
        this.repair = new TargetedRepair();
        this.dreamIntegrator = new DreamIntegrator();

        this._debtImprint = null;
        this._debtSedimentHistory = [];

        this._wakingStartAt = null;
        this._wakingDuration = 0;
        this._previousSleepState = null;

        this._fatigueThoughtReformulationAttempts = 0;
        this._fatigueThoughtReformulationSuccesses = 0;

        this._recoveryApplications = 0;
        this._recoveryTotalAmount = 0;
        this._recoveryStartedAt = null;

        this._lastReportedState = null;
        this._statePropagationCount = 0;
        this._stateForceSyncCount = 0;
        this._lastPropagationAt = 0;

        // [FIX B.5.1] Tracking de tiempo real por estado
        this._stateEnteredAt = null;
        this._deepSleepAccumulatedMs = 0;

        // [V6.3] Emergencia por health crítico
        this._healthEmergency = {
            active: false,
            lastAt: 0,
            lastHealth: null,
            count: 0,
        };
        this._emergencyWakeups = [];
        this._maxEmergencyWakeupHistory = 20;

        // [V6.3] Consolidación en sueño profundo
        this._lastDeepConsolidationAt = 0;
        this._deepConsolidationCount = 0;

        // [V6.3] Alerta de emergencia profundo→REM
        this._deepSleepEmergencyTransitioned = false;

        // [FIX V6.4] Contador de chequeos de health (para diagnóstico)
        this._healthEmergencyChecks = 0;
        this._healthEmergencyLastLoggedState = null;
    }

    get _historyIntervalSec() { return tuning('sleepSystem.historyIntervalSec', 10); }
    get cycleDuration() { return tuning('sleepSystem.cycleDurationSec', 5400); }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        this.initializeState();

        this._propagateState(true);

        systemCore.logSystem(
            '😴 SleepSystem V6.4 inicializado — propagación de estado + ' +
            'transición REM por wall-time + health emergency CORREGIDO + ' +
            'consolidación en profundo'
        );
    }

    initializeState() {
        this.state = {
            estado: 'despierto',
            presionSueño: 0,
            deudaSueño: 0,
            profundidad: 0,
            calidadSueño: 0.8,
            eficienciaSueño: 0.7,
            tiempoDormido: 0,
            ciclosCompletos: 0,
            despertares: 0,
            tiempoREM: 0,
            tiempoProfundo: 0,
            tiempoLigero: 0,
            recuperacionFisica: 0,
            reduccionCortisol: 0,
            energiaRestaurada: 0,
            limpiezaToxinas: 0,
        };
        this.dreamLog = [];
        this.dreamGenerationTimer = 0;
        this.dreamEmotionalEffects = {};
        this.cycleStartTime = Date.now();
        this.currentCyclePhase = 'despierto';
        this._debtImprint = null;
        this._debtSedimentHistory = [];
        this._wakingStartAt = null;
        this._recoveryApplications = 0;
        this._recoveryTotalAmount = 0;
        this._recoveryStartedAt = null;
        this._lastReportedState = null;
        this._statePropagationCount = 0;
        this._stateForceSyncCount = 0;
        this._lastPropagationAt = 0;
        // [FIX B.5.1]
        this._stateEnteredAt = null;
        this._deepSleepAccumulatedMs = 0;
        // [V6.3]
        this._healthEmergency = {
            active: false,
            lastAt: 0,
            lastHealth: null,
            count: 0,
        };
        this._emergencyWakeups = [];
        this._lastDeepConsolidationAt = 0;
        this._deepConsolidationCount = 0;
        this._deepSleepEmergencyTransitioned = false;
        // [FIX V6.4]
        this._healthEmergencyChecks = 0;
        this._healthEmergencyLastLoggedState = null;
    }

    isSleeping() {
        return RECOVERY_STATES.has(this.state.estado);
    }

    isRecoveryMode() {
        return this.state.estado === 'sueño_profundo' ||
               this.state.estado === 'sueño_rem' ||
               this.state.estado === 'dormido';
    }

    getRecoveryMultiplier() {
        return RECOVERY_MULTIPLIER[this.state.estado] || 0;
    }

    _propagateState(force = false) {
        const current = this.state.estado;

        if (!VALID_STATES.has(current)) {
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ SleepSystem: estado inválido "${current}", forzando 'despierto'`,
                    'warning'
                );
            }
            this.state.estado = 'despierto';
            return;
        }

        const changed = this._lastReportedState !== current;

        if (changed || force) {
            this._lastReportedState = current;
            this._statePropagationCount++;
            this._lastPropagationAt = Date.now();

            try {
                systemCore.dispatchEvent('sleep_state_changed', {
                    estado: current,
                    isSleeping: this.isSleeping(),
                    isRecoveryMode: this.isRecoveryMode(),
                    recoveryMultiplier: this.getRecoveryMultiplier(),
                    forced: force,
                    at: this._lastPropagationAt,
                });
            } catch (_) {}

            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `😴 SleepSystem: estado propagado "${current}" ` +
                    `(isSleeping=${this.isSleeping()}, force=${force})`,
                    'system'
                );
            }
        }
    }

    forceStateSync() {
        this._stateForceSyncCount++;
        this._propagateState(true);
        return this.state.estado;
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'sleep', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ sleep listener:', err); }
        }
    }

    update(input, deltaTime) {
        this.lastUpdateTime = systemCore.systemTime;
        if (!input) {
            this._propagateState();
            return this.getState();
        }

        if (this.state.estado === 'despertando') {
            this.updateWakingUp(deltaTime);
            this._propagateState();
            return this.getState();
        }

        switch (this.state.estado) {
            case 'despierto':
                this.updateAwake(input, deltaTime);
                break;
            case 'somnoliento':
                this.updateDrowsy(input, deltaTime);
                break;
            case 'dormido':
                this.updateLightSleep(input, deltaTime);
                break;
            case 'sueño_profundo':
                this.updateDeepSleep(deltaTime);
                break;
            case 'sueño_rem':
                this.updateREMSleep(input, deltaTime);
                break;
            default:
                if (process.env.VERBOSE_LOGS === 'true') {
                    systemCore.logSystem(
                        `⚠️ SleepSystem.update con estado desconocido "${this.state.estado}", reseteando a 'despierto'`,
                        'warning'
                    );
                }
                this.state.estado = 'despierto';
                break;
        }

        if (this.state.estado === 'despierto' || this.state.estado === 'somnoliento') {
            this._handleDebtSedimentation(input, deltaTime);
        }

        this._propagateState();

        systemCore.queuePersistence('sleep', () => {
            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveSleepState({
                    ...this.state,
                    sim_time: systemCore.systemTime
                });
            }
        });

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        this._criticalCooldown = Math.max(0, this._criticalCooldown - slowDelta);
        this._checkCriticalConditions();

        if (this.lastUpdateTime - this._lastHistoryAt >= this._historyIntervalSec) {
            this._lastHistoryAt = this.lastUpdateTime;
        }
    }

    updateAwake(input, dt) {
        this.updateSleepPressure(input, dt);

        const drowsyThreshold = tuning('sleepSystem.awakeDrowsyThreshold', 70);
        if (this.state.presionSueño > drowsyThreshold) {
            this.transitionTo('somnoliento');
        }
    }

    updateSleepPressure(input, dt) {
        const bio = input.biochemical || {};
        const cog = input.cognitive || {};
        const emo = input.emotional || {};

        const base = (this.config?.pressureIncreaseRate ?? tuning('sleepSystem.pressureIncreaseRate', 0.15)) * dt;

        const cognitiveLoad = (cog.carga || 0) / 100;
        const cortisol = (bio.cortisol || 0) / 100;
        const energy = (bio.energia || 50) / 100;

        const cognitiveContribution = base * cognitiveLoad * 0.5;
        const stressContribution = base * cortisol * 0.8;
        const fatigueContribution = base * (1 - energy) * 0.3;

        const hour = systemCore.getCircadianHour();
        let circadianMul = 1.0;
        const nightMul = tuning('sleepSystem.nightCircadianMultiplier', 1.8);
        const siestaMul = tuning('sleepSystem.siestaCircadianMultiplier', 1.3);
        if (hour >= 22 || hour < 6) circadianMul = nightMul;
        else if (hour >= 13 && hour < 15) circadianMul = siestaMul;
        const circadianContribution = base * (circadianMul - 1);

        this.pressureNarrator.narrate({
            cognitive: cognitiveContribution,
            stress: stressContribution,
            fatigue: fatigueContribution,
            circadian: circadianContribution,
        }, this.state.presionSueño);

        let increase = base * circadianMul;
        increase *= 1 + cognitiveLoad * 0.5;
        increase *= 1 + cortisol * 0.8;
        increase *= 1 + (1 - energy) * 0.3;

        const calmCortisol = tuning('sleepSystem.calmCortisolThreshold', 0.3);
        const calmLoad = tuning('sleepSystem.calmLoadThreshold', 0.3);
        const calmMul = tuning('sleepSystem.calmPressureMultiplier', 0.5);
        if (this.state.estado === 'despierto' && cortisol < calmCortisol && cognitiveLoad < calmLoad) {
            increase *= calmMul;
        }

        this.state.presionSueño = Math.max(0, Math.min(100, this.state.presionSueño + increase));

        const fatigueThoughtThreshold = tuning('sleepSystem.fatigueThoughtThreshold', 70);
        const fatigueThoughtChance = tuning('sleepSystem.fatigueThoughtChance', 0.001);
        if (this.state.presionSueño > fatigueThoughtThreshold && Math.random() < fatigueThoughtChance * dt * 1000) {
            this._generateFatigueThought(input);
        }
    }

    _generateFatigueThought(input) {
        const dominant = this.pressureNarrator.dominantReason;
        const thoughts = {
            cognitive: ['mi mente se está apagando', 'no puedo seguir procesando', 'necesito dejar de pensar'],
            stress: ['el estrés me está agotando', 'no puedo más con esta tensión', 'necesito descansar de esto'],
            fatigue: ['el cuerpo me pide parar', 'me estoy quedando sin energía', 'necesito cerrar los ojos'],
            circadian: ['es hora de dormir', 'el día se acabó', 'la noche me llama'],
        };

        const options = thoughts[dominant] || ['necesito dormir'];
        const templateThought = options[Math.floor(Math.random() * options.length)];

        const context = {
            fatigueReason: dominant,
            pressureLevel: this.state.presionSueño,
            currentState: this.state.estado,
            debt: this.state.deudaSueño,
            hora: Math.round(systemCore.getCircadianHour()),
        };

        this.emitEvent('fatigue_thought', {
            thought: templateThought,
            dominant,
            pressure: this.state.presionSueño,
            reformulationPending: true,
        });

        const intensity = this.state.presionSueño / 100;
        const consciousnessLevel = input._system?.consciousness ?? 0.3;

        this._fatigueThoughtReformulationAttempts++;

        systemCore.queuePersistence('sleep-thought', async () => {
            let finalText = templateThought;
            let wasReformulated = false;

            const iv = systemCore.modules.get('internalVoice');
            if (iv && iv.config?.enabled) {
                try {
                    const reformulated = await iv.tryReformulate({
                        kind: 'fatigue_thought',
                        template: templateThought,
                        context,
                    });
                    if (reformulated && reformulated.trim()) {
                        finalText = reformulated.trim();
                        wasReformulated = true;
                        this._fatigueThoughtReformulationSuccesses++;
                    }
                } catch (_) {}
            }

            if (wasReformulated) {
                systemCore.dispatchEvent('fatigue_thought_reformulated', {
                    thought: finalText,
                    original: templateThought,
                    dominant,
                });
            }

            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveThought({
                    contenido: finalText,
                    tipo: 'interno',
                    intensidad: intensity,
                    emocion_asociada: 'cansancio',
                    nivel_consciencia: consciousnessLevel,
                    timestamp: Date.now(),
                    sim_time: systemCore.systemTime,
                });
            }
        });
    }

    updateDrowsy(input, dt) {
        this.updateSleepPressure(input, dt);
        this.state.profundidad = Math.min(0.3, this.state.profundidad + 0.01 * dt);

        const sleepingThreshold = tuning('sleepSystem.drowsyToSleepingPressure', 85);
        const awakeThreshold = tuning('sleepSystem.drowsyToAwakePressure', 60);

        if (this.state.presionSueño > sleepingThreshold) {
            this.transitionTo('dormido');
        } else if (this.state.presionSueño < awakeThreshold) {
            this.transitionTo('despierto');
        }
    }

    updateLightSleep(input, dt) {
        this.state.tiempoDormido += dt;
        this.state.tiempoLigero += dt;
        this.state.profundidad = Math.min(0.5, this.state.profundidad + 0.005 * dt);

        this._applyRecoveryTick(dt, 0.5);

        const cycleProgress = this.state.tiempoDormido / this.cycleDuration;

        const deepThreshold = tuning('sleepSystem.lightToDeepThreshold', 0.1);
        const remThreshold = tuning('sleepSystem.lightToRemThreshold', 0.7);

        if (cycleProgress < deepThreshold) {
            this.transitionTo('sueño_profundo');
        } else if (cycleProgress > remThreshold) {
            this.transitionTo('sueño_rem');
        }
    }

    updateDeepSleep(dt) {
        this.state.tiempoDormido += dt;
        this.state.tiempoProfundo += dt;
        this.state.profundidad = Math.min(1.0, this.state.profundidad + 0.01 * dt);

        this._applyRecoveryTick(dt, RECOVERY_MULTIPLIER['sueño_profundo']);

        this._maybeConsolidateInDeep(dt);

        const recoveryRate = tuning('sleepSystem.deepSleepRecoveryRate', 0.2);
        const cortisolRate = tuning('sleepSystem.deepSleepCortisolRate', 0.15);
        const energyRate = tuning('sleepSystem.deepSleepEnergyRate', 0.2);
        const toxinsRate = tuning('sleepSystem.deepSleepToxinsRate', 0.1);

        this.state.recuperacionFisica = Math.min(100, this.state.recuperacionFisica + recoveryRate * dt * 5);
        this.state.reduccionCortisol = Math.min(100, this.state.reduccionCortisol + cortisolRate * dt * 5);
        this.state.energiaRestaurada = Math.min(100, this.state.energiaRestaurada + energyRate * dt * 5);
        this.state.limpiezaToxinas = Math.min(100, this.state.limpiezaToxinas + toxinsRate * dt * 5);

        this.state.deudaSueño = Math.max(0, this.state.deudaSueño - 0.6 * dt);

        // [FIX V6.4] Chequeo de emergencia con health CORREGIDO.
        if (this._checkHealthEmergency()) {
            return;
        }

        this._deepSleepAccumulatedMs += dt * 1000;
        const maxDeepMs = tuning('sleepSystem.maxDeepSleepMs', DEFAULT_MAX_DEEP_SLEEP_MS);

        if (this._deepSleepAccumulatedMs > maxDeepMs) {
            this.transitionTo('sueño_rem');
            return;
        }

        const emergencyMax = tuning(
            'sleepSystem.deepSleepEmergencyMaxMs',
            DEFAULT_DEEP_SLEEP_EMERGENCY_MS
        );
        if (!this._deepSleepEmergencyTransitioned &&
            this._deepSleepAccumulatedMs > emergencyMax &&
            this._deepSleepAccumulatedMs <= maxDeepMs) {
            this._deepSleepEmergencyTransitioned = true;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `🚨 SleepSystem: transición de emergencia a REM ` +
                    `(profundo acumulado ${(this._deepSleepAccumulatedMs / 1000).toFixed(1)}s > ${(emergencyMax / 1000).toFixed(1)}s)`,
                    'warning'
                );
            }
            this.emitEvent('deep_sleep_emergency_transition', {
                accumulatedMs: this._deepSleepAccumulatedMs,
                emergencyMaxMs: emergencyMax,
                at: Date.now(),
            });
            this.transitionTo('sueño_rem');
            return;
        }
    }

    // ============================================================
    // [FIX V6.4] CHEQUEO DE HEALTH CORREGIDO
    // ============================================================
    /**
     * Comprueba si el health neural ha caído por debajo del umbral
     * crítico. Si sí, fuerza el despertar.
     *
     * [FIX V6.4] ANTES:
     *   `const neural = systemCore.modules.get('neural')?.getState?.();`
     *   → SystemCore NO registra 'neural' como módulo (es atributo directo
     *     `systemCore.neuralArchitect`). Resultado: `neural = undefined`,
     *     `health = null`, `return false` SIEMPRE. La emergencia NUNCA
     *     se disparaba. El sistema podía quedarse 66+ min en REM con
     *     el sustrato degradado sin despertar.
     *
     * AHORA:
     *   1. Lee `systemCore.neuralArchitect` (atributo directo).
     *   2. Fallback a `modules.get('neural')` por si en el futuro se
     *      registra como módulo.
     *   3. Fallback a `modules.get('neuralArchitect')` por si acaso.
     *   4. Si todos fallan, retorna false sin crash.
     *   5. Loggea cambio de estado una vez (no spam).
     */
    _checkHealthEmergency() {
        this._healthEmergencyChecks++;

        let health = null;
        let source = null;

        // Fuente 1: atributo directo de SystemCore (LA correcta)
        try {
            const arch = systemCore.neuralArchitect;
            const neural = arch?.getState?.();
            if (neural && typeof neural.health === 'number' && Number.isFinite(neural.health)) {
                health = neural.health;
                source = 'neuralArchitect';
            }
        } catch (_) {}

        // Fuente 2: fallback por módulo 'neural'
        if (health === null) {
            try {
                const altNeural = systemCore.modules.get('neural')?.getState?.();
                if (altNeural && typeof altNeural.health === 'number' && Number.isFinite(altNeural.health)) {
                    health = altNeural.health;
                    source = 'modules.neural';
                }
            } catch (_) {}
        }

        // Fuente 3: fallback por módulo 'neuralArchitect'
        if (health === null) {
            try {
                const altArch = systemCore.modules.get('neuralArchitect')?.getState?.();
                if (altArch && typeof altArch.health === 'number' && Number.isFinite(altArch.health)) {
                    health = altArch.health;
                    source = 'modules.neuralArchitect';
                }
            } catch (_) {}
        }

        // Fuente 4: fallback desde systemState (por si acaso)
        if (health === null) {
            try {
                const sh = systemCore.systemState?.neuralHealth;
                if (typeof sh === 'number' && Number.isFinite(sh) && sh > 0) {
                    health = sh;
                    source = 'systemState.neuralHealth';
                }
            } catch (_) {}
        }

        if (health === null) {
            // No hay forma de saber el health — no podemos decidir emergencia
            return false;
        }

        const threshold = tuning(
            'sleepSystem.healthEmergencyThreshold',
            DEFAULT_HEALTH_EMERGENCY_THRESHOLD
        );

        if (health >= threshold) {
            if (this._healthEmergency.active) {
                this._healthEmergency.active = false;
                this._healthEmergencyLastLoggedState = 'recovered';
                systemCore.logSystem(
                    `✅ SleepSystem: health recuperado (${health.toFixed(3)} >= ${threshold}), ` +
                    `emergencia desactivada`,
                    'system'
                );
            }
            return false;
        }

        // Health por debajo del umbral: forzar despertar
        const now = Date.now();
        this._healthEmergency.active = true;
        this._healthEmergency.lastAt = now;
        this._healthEmergency.lastHealth = health;
        this._healthEmergency.count++;

        this._emergencyWakeups.push({
            at: now,
            health,
            source,
            threshold,
            fromState: this.state.estado,
            deepSleepAccumulatedMs: this._deepSleepAccumulatedMs,
        });
        if (this._emergencyWakeups.length > this._maxEmergencyWakeupHistory) {
            this._emergencyWakeups.shift();
        }

        // [FIX V6.4] Loggear solo cuando cambia el estado (no spam)
        if (this._healthEmergencyLastLoggedState !== 'emergency') {
            this._healthEmergencyLastLoggedState = 'emergency';
            systemCore.logSystem(
                `🚨 SleepSystem: EMERGENCIA por health crítico ` +
                `(health=${health.toFixed(3)} < ${threshold}, ` +
                `source=${source}, ` +
                `estado=${this.state.estado}, ` +
                `profundoAcum=${(this._deepSleepAccumulatedMs / 1000).toFixed(1)}s, ` +
                `count=${this._healthEmergency.count})`,
                'warning'
            );
        }

        try {
            systemCore.dispatchEvent('sleep_health_emergency', {
                health,
                source,
                threshold,
                fromState: this.state.estado,
                deepSleepAccumulatedMs: this._deepSleepAccumulatedMs,
                count: this._healthEmergency.count,
                at: now,
            });
        } catch (_) {}

        this.emitEvent('health_emergency', {
            health,
            source,
            threshold,
            fromState: this.state.estado,
            at: now,
        });

        this.startWakingUp('health_emergency');
        return true;
    }

    _maybeConsolidateInDeep(dt) {
        const now = Date.now();
        const intervalMs = tuning(
            'sleepSystem.deepConsolidationIntervalMs',
            DEFAULT_DEEP_CONSOLIDATION_INTERVAL_MS
        );
        if (now - this._lastDeepConsolidationAt < intervalMs) return;
        this._lastDeepConsolidationAt = now;

        try {
            const mem = systemCore.modules.get('memory');
            if (mem?.applyModulation) {
                const boost = tuning('sleepSystem.deepConsolidationBoost', 3);
                const confidenceBoost = tuning('sleepSystem.deepConsolidationConfidenceBoost', 2);
                mem.applyModulation({
                    consolidacion: +boost,
                    confianzaMemoria: +confidenceBoost,
                    _internal: true,
                    _source: 'SleepDeepConsolidation',
                });
            }
        } catch (_) {}

        this._deepConsolidationCount++;

        try {
            systemCore.dispatchEvent('sleep_deep_consolidation', {
                count: this._deepConsolidationCount,
                accumulatedMs: this._deepSleepAccumulatedMs,
                at: now,
            });
        } catch (_) {}
    }

    updateREMSleep(input, dt) {
        // [FIX V6.4] Chequeo de emergencia también en REM
        if (this._checkHealthEmergency()) {
            return;
        }

        // [FIX NEUROCIENCIA V7.5] Forzar despertar si REM excede el máximo
        const maxRemMs = tuning('sleepSystem.maxRemMs', DEFAULT_MAX_REM_MS);
        if (this.state.tiempoREM >= maxRemMs) {
            systemCore.logSystem(
                `⏰ SleepSystem: REM excedió máximo (${(this.state.tiempoREM / 1000).toFixed(0)}s >= ${(maxRemMs / 1000).toFixed(0)}s), forzando despertar`,
                'system'
            );
            this.emitEvent('rem_max_duration', {
                tiempoREM: this.state.tiempoREM,
                maxRemMs,
                at: Date.now(),
            });
            this.startWakingUp('rem_max_duration');
            return;
        }

        this.state.tiempoDormido += dt;
        this.state.tiempoREM += dt;
        this.state.profundidad = Math.max(0.3, this.state.profundidad - 0.005 * dt);

        this._applyRecoveryTick(dt, RECOVERY_MULTIPLIER['sueño_rem']);

        this.state.deudaSueño = Math.max(0, this.state.deudaSueño - 0.3 * dt);

        this.generateDream(input, dt);

        const cycleProgress = this.state.tiempoDormido / this.cycleDuration;

        const cycleEndThreshold = tuning('sleepSystem.remCycleEndThreshold', 0.95);
        if (cycleProgress > cycleEndThreshold) {
            this.state.ciclosCompletos++;
            this.state.tiempoDormido = 0;

            const minDebtForExtraCycles = tuning('sleepSystem.minDebtForExtraCycles', 30);
            const maxCyclesBeforeWake = tuning('sleepSystem.maxCyclesBeforeWake', 5);

            if (this.state.deudaSueño > minDebtForExtraCycles && this.state.ciclosCompletos < maxCyclesBeforeWake) {
                this.transitionTo('dormido');
            } else {
                this.startWakingUp();
            }
        }
    }

    _applyRecoveryTick(dt, multiplier) {
        if (multiplier <= 0) return;

        const needs = this.repair.assess();
        const amount = 0.5 * multiplier * dt;
        this.repair.apply(needs, amount);

        const bio = systemCore.modules.get('biochemical');
        if (bio?.applyModulation) {
            bio.applyModulation({
                energia: +3.0 * multiplier * dt,
                oxigeno: +2.0 * multiplier * dt,
                dopamina: +1.5 * multiplier * dt,
                serotonina: +1.5 * multiplier * dt,
                cortisol: -2.0 * multiplier * dt,
                noradrenalina: -1.0 * multiplier * dt,
                adrenalina: -1.0 * multiplier * dt,
                toxicidad: -1.5 * multiplier * dt,
                dioxidoCarbono: -1.0 * multiplier * dt,
                _internal: true,
                _source: 'SleepDeepRecovery',
            });
        }

        const mot = systemCore.modules.get('motor');
        if (mot?.applyModulation) {
            mot.applyModulation({
                fatiga: -2.0 * multiplier * dt,
                tension: -1.5 * multiplier * dt,
                _internal: true,
                _source: 'SleepDeepRecovery',
            });
        }

        this._recoveryApplications++;
        this._recoveryTotalAmount += amount;
    }

    generateDream(input, dt) {
        this.dreamGenerationTimer -= dt;
        if (this.dreamGenerationTimer > 0) return;

        const baseInterval = tuning('sleepSystem.dreamIntervalBaseSec', 10);
        const jitter = tuning('sleepSystem.dreamIntervalJitterSec', 20);
        this.dreamGenerationTimer = baseInterval + Math.random() * jitter;

        const baseDream = {
            intensidad: 0.3 + Math.random() * 0.7,
            vividness: 0.4 + Math.random() * 0.6,
            timestamp: Date.now(),
            simTime: systemCore.systemTime,
        };

        const dream = this.dreamIntegrator.integrate(baseDream, input);

        this.dreamLog.push(dream);
        if (this.dreamLog.length > 50) this.dreamLog.shift();

        if (dream.emotion) {
            this.dreamEmotionalEffects[dream.emotion] =
                (this.dreamEmotionalEffects[dream.emotion] || 0) + dream.intensidad * 0.1;
        }

        this.emitEvent('dream_generated', dream);
    }

    _handleDebtSedimentation(input, dt) {
        this.state.deudaSueño += 0.05 * dt;

        const debtSedimentThreshold = tuning('sleepSystem.debtSedimentThreshold', 30);
        if (this.state.deudaSueño > debtSedimentThreshold) {
            this._sedimentDebt(dt);
        }

        const debtImprintThreshold = tuning('sleepSystem.debtImprintThreshold', 80);
        if (this.state.deudaSueño > debtImprintThreshold && !this._debtImprint) {
            this._debtImprint = {
                at: Date.now(),
                value: this.state.deudaSueño,
                reason: 'deuda_extrema',
            };

            const pers = systemCore.modules.get('personality');
            if (pers?.applyModulation) {
                pers.applyModulation({
                    neuroticismo: +0.02,
                    apertura: -0.01,
                });
            }

            const mot = systemCore.modules.get('motivation');
            if (mot?.applyModulation) {
                mot.applyModulation({
                    satisfaccionGeneral: -0.05,
                    frustracion: +0.03,
                });
            }

            const ia = systemCore.internalAI;
            if (ia?.selfModel) {
                ia.selfModel.recordEvent('deuda de sueño extrema: he cambiado');
                ia.selfModel.addBelief('el sueño me cuesta más de lo que pensaba', 0.7);
            }

            this.emitEvent('debt_imprint', {
                value: this.state.deudaSueño,
                at: Date.now(),
            });
        }

        this.state.deudaSueño = Math.max(0, Math.min(100, this.state.deudaSueño));
    }

    _sedimentDebt(dt) {
        const cog = systemCore.modules.get('cognitive');
        const emo = systemCore.modules.get('emotional');

        const debtFatigueGrowth = tuning('sleepSystem.debtFatigueGrowth', 0.02);
        const debtAttentionLoss = tuning('sleepSystem.debtAttentionLoss', 0.01);

        if (cog?.applyModulation) {
            cog.applyModulation({
                fatiga: debtFatigueGrowth * dt,
                atencion: -debtAttentionLoss * dt,
                _internal: true,
                _source: 'SleepDebt',
            });
        }

        const debtAnsiedadGrowth = tuning('sleepSystem.debtAnsiedadGrowth', 0.02);
        const debtEstabilidadLoss = tuning('sleepSystem.debtEstabilidadLoss', 0.01);

        if (emo?.applyModulation) {
            emo.applyModulation({
                ansiedad: debtAnsiedadGrowth * dt,
                estabilidad: -debtEstabilidadLoss * dt,
                _internal: true,
                _source: 'SleepDebt',
            });
        }

        if (Math.random() < 0.01) {
            this._debtSedimentHistory.push({
                debt: this.state.deudaSueño,
                at: Date.now(),
            });
            if (this._debtSedimentHistory.length > 50) {
                this._debtSedimentHistory.shift();
            }
        }
    }

    startWakingUp(reason = 'normal') {
        if (this.state.estado === 'despierto' || this.state.estado === 'despertando') return;

        this._previousSleepState = this.state.estado;
        this.state.estado = 'despertando';
        this._wakingStartAt = Date.now();
        const base = tuning('sleepSystem.wakingBaseMs', 30000);
        const jitter = tuning('sleepSystem.wakingJitterMs', 30000);
        this._wakingDuration = base + Math.random() * jitter;

        if (reason !== 'normal') {
            systemCore.logSystem(
                `😴 SleepSystem: startWakingUp (reason=${reason}, from=${this._previousSleepState})`,
                'system'
            );
        }

        this._propagateState();

        this.emitEvent('waking_started', {
            from: this._previousSleepState,
            reason,
            at: Date.now(),
        });
    }

    updateWakingUp(dt) {
        const elapsed = Date.now() - this._wakingStartAt;
        const progress = Math.min(1, elapsed / this._wakingDuration);

        this.state.presionSueño = Math.max(0, this.state.presionSueño * (1 - progress * 0.5));
        this.state.calidadSueño = this.calculateSleepQuality() * progress;

        const cog = systemCore.modules.get('cognitive');
        const mot = systemCore.modules.get('motor');

        if (cog?.applyModulation) {
            cog.applyModulation({
                atencion: progress * 20,
                fatiga: -progress * 10,
                _internal: true,
            });
        }

        if (mot?.applyModulation) {
            mot.applyModulation({
                coordinacion: progress * 15,
                fatiga: -progress * 10,
                _internal: true,
            });
        }

        if (progress >= 1) {
            this._completeWakingUp();
        }
    }

    _completeWakingUp() {
        this.state.estado = 'despierto';
        this.state.presionSueño = 0;
        this.state.deudaSueño = Math.max(0, this.state.deudaSueño - 20);

        // [FIX V6.4] Limpiar estado de emergencia
        this._healthEmergency.active = false;
        this._healthEmergencyLastLoggedState = null;
        this._deepSleepEmergencyTransitioned = false;

        const quality = this.state.calidadSueño;
        const dreamCount = this.dreamLog.length;

        const restaurativeThr = tuning('sleepSystem.qualityRestaurativeThreshold', 0.8);
        const goodThr = tuning('sleepSystem.qualityGoodThreshold', 0.6);
        const fragmentedThr = tuning('sleepSystem.qualityFragmentedThreshold', 0.3);

        let category = 'normal';
        if (quality > restaurativeThr) category = 'restaurador';
        else if (quality > goodThr) category = 'bueno';
        else if (quality < fragmentedThr) category = 'fragmentado';

        const effects = {
            restaurador: { cognitive: +25, emotional: +20, motor: +20 },
            bueno: { cognitive: +12, emotional: +10, motor: +10 },
            normal: { cognitive: +3, emotional: +3, motor: +3 },
            fragmentado: { cognitive: -10, emotional: -8, motor: -5 },
        };

        const effect = effects[category];
        this._applyWakingEffects(effect);

        this._propagateState(true);

        this.emitEvent('woke_up', {
            quality,
            category,
            dreamCount,
            effects: effect,
            recoveryApplications: this._recoveryApplications,
            at: Date.now(),
        });

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent(`desperté ${category} (calidad ${quality.toFixed(2)})`);
        }

        if (systemCore.selfCore) {
            try {
                if (!systemCore.selfCore.selfState.narrative.events) {
                    systemCore.selfCore.selfState.narrative.events = [];
                }
                systemCore.selfCore.selfState.narrative.events.push({
                    type: 'woke_up',
                    data: { quality, category, dreamCount },
                    at: Date.now(),
                });
            } catch (_) {}
        }
    }

    _applyWakingEffects(effect) {
        const cog = systemCore.modules.get('cognitive');
        const emo = systemCore.modules.get('emotional');
        const mot = systemCore.modules.get('motor');

        if (cog?.applyModulation) {
            cog.applyModulation({ atencion: effect.cognitive, _internal: true });
        }
        if (emo?.applyModulation) {
            emo.applyModulation({ bienestar: effect.emotional, _internal: true });
        }
        if (mot?.applyModulation) {
            mot.applyModulation({ coordinacion: effect.motor, _internal: true });
        }
    }

    transitionTo(newState) {
        const oldState = this.state.estado;
        if (oldState === newState) return;

        if (!VALID_STATES.has(newState)) {
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ SleepSystem.transitionTo: estado inválido "${newState}", ignorado`,
                    'warning'
                );
            }
            return;
        }

        this.state.estado = newState;

        this._stateEnteredAt = Date.now();
        if (oldState === 'sueño_profundo' && newState === 'sueño_profundo') {
            // No-op
        } else if (newState === 'sueño_profundo') {
            this._deepSleepAccumulatedMs = 0;
            this._deepSleepEmergencyTransitioned = false;
            this._lastDeepConsolidationAt = 0;
        } else {
            this._deepSleepAccumulatedMs = 0;
            this._deepSleepEmergencyTransitioned = false;
        }

        if (RECOVERY_STATES.has(newState) && !this._recoveryStartedAt) {
            this._recoveryStartedAt = Date.now();
            this._recoveryApplications = 0;
            this._recoveryTotalAmount = 0;
        }

        this._propagateState(true);

        this.emitEvent('sleep_transition', {
            from: oldState,
            to: newState,
            at: Date.now(),
        });
    }

    calculateSleepQuality() {
        const ciclos = this.state.ciclosCompletos;
        const despertares = this.state.despertares;
        const profundo = this.state.tiempoProfundo / 3600;
        const rem = this.state.tiempoREM / 3600;

        let calidad = 0.5;
        calidad += Math.min(0.3, ciclos * 0.1);
        calidad -= Math.min(0.2, despertares * 0.04);
        calidad += Math.min(0.15, profundo * 0.1);
        calidad += Math.min(0.15, rem * 0.1);

        return Math.max(0, Math.min(1, calidad));
    }

    _checkCriticalConditions() {
        if (this._criticalCooldown > 0) return;
        const criticalDebtThreshold = tuning('sleepSystem.criticalDebtThreshold', 50);
        if (this.state.deudaSueño > criticalDebtThreshold) {
            this.emitEvent('critical', {
                type: 'sleep_deprivation',
                severity: 0.8,
                deuda: this.state.deudaSueño
            });
            this._criticalCooldown = 15;
        }
    }

    handleSituation(type, intensity) {
        const map = {
            'fatiga': { presionSueño: 30 * intensity, deudaSueño: 20 * intensity },
            'descanso': { presionSueño: -30 * intensity, deudaSueño: -20 * intensity },
            'recuperacion': { presionSueño: -20 * intensity, deudaSueño: -15 * intensity }
        };
        const eff = map[type] || {};
        for (const k of Object.keys(eff)) {
            if (this.state[k] !== undefined) {
                this.state[k] = Math.max(0, Math.min(100, this.state[k] + eff[k]));
            }
        }
    }

    applyModulation(mod) {
        const isNoise = mod.__noise === true;
        const isInternal = mod._internal === true;
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;

        for (const k of Object.keys(mod)) {
            if (k === '__noise' || k === '_internal' || k === '_source') continue;
            if (this.state[k] !== undefined && typeof this.state[k] === 'number') {
                let change = mod[k];
                if (isNoise && !isInternal) change *= gain;
                this.state[k] = Math.max(0, Math.min(100, this.state[k] + change));
            }
        }
    }

    emergencyProtocol() {
        if (this.state.estado !== 'despierto') {
            this.startWakingUp('emergency_protocol');
        }
        this.emitEvent('emergency', { type: 'sleep_emergency', severity: 0.85 });
    }

    getState() {
        return {
            ...this.state,
            _pressureNarrative: this.pressureNarrator.getStory(),
            _pressureStory: this.pressureNarrator.describe(),
            _recentRepairs: this.repair.getRecent(3),
            _recentIntegrations: this.dreamIntegrator.getRecent(3),
            _debtImprint: this._debtImprint,
            _isWaking: this.state.estado === 'despertando',
            _wakingProgress: this._wakingStartAt
                ? Math.min(1, (Date.now() - this._wakingStartAt) / this._wakingDuration)
                : 0,
            _reformulation: {
                attempts: this._fatigueThoughtReformulationAttempts,
                successes: this._fatigueThoughtReformulationSuccesses,
            },
            _recovery: {
                active: this.isSleeping(),
                deep: this.isRecoveryMode(),
                multiplier: this.getRecoveryMultiplier(),
                applications: this._recoveryApplications,
                totalAmount: +this._recoveryTotalAmount.toFixed(2),
                startedAt: this._recoveryStartedAt,
            },
            _statePropagation: {
                lastReported: this._lastReportedState,
                propagationCount: this._statePropagationCount,
                forceSyncCount: this._stateForceSyncCount,
                lastPropagationAt: this._lastPropagationAt,
            },
            _deepSleep: {
                accumulatedMs: this._deepSleepAccumulatedMs,
                maxDeepMs: tuning('sleepSystem.maxDeepSleepMs', DEFAULT_MAX_DEEP_SLEEP_MS),
                emergencyMaxMs: tuning(
                    'sleepSystem.deepSleepEmergencyMaxMs',
                    DEFAULT_DEEP_SLEEP_EMERGENCY_MS
                ),
                emergencyTransitioned: this._deepSleepEmergencyTransitioned,
                stateEnteredAt: this._stateEnteredAt,
                progress: this._deepSleepAccumulatedMs /
                    Math.max(1, tuning('sleepSystem.maxDeepSleepMs', DEFAULT_MAX_DEEP_SLEEP_MS)),
                consolidationCount: this._deepConsolidationCount,
            },
            _healthEmergency: {
                active: this._healthEmergency.active,
                lastAt: this._healthEmergency.lastAt,
                lastHealth: this._healthEmergency.lastHealth,
                count: this._healthEmergency.count,
                threshold: tuning(
                    'sleepSystem.healthEmergencyThreshold',
                    DEFAULT_HEALTH_EMERGENCY_THRESHOLD
                ),
                checks: this._healthEmergencyChecks,
                recentWakeups: this._emergencyWakeups.slice(-5),
            },
        };
    }

    getRecentDreams(limit = 10) {
        return this.dreamLog.slice(-limit);
    }

    getPressureStory() {
        return this.pressureNarrator.getStory();
    }

    getRepairHistory(limit = 10) {
        return this.repair.getRecent(limit);
    }

    getDreamIntegrations(limit = 10) {
        return this.dreamIntegrator.getRecent(limit);
    }

    reset() {
        this.initializeState();
        this.pressureNarrator.reset();
        this.repair.reset();
        this.dreamIntegrator.reset();
        this._fatigueThoughtReformulationAttempts = 0;
        this._fatigueThoughtReformulationSuccesses = 0;
        this._recoveryApplications = 0;
        this._recoveryTotalAmount = 0;
        this._recoveryStartedAt = null;
        this._propagateState(true);
    }

    exportData() {
        return {
            state: this.getState(),
            dreamLog: this.dreamLog.slice(-20),
            pressureStory: this.getPressureStory(),
            repairHistory: this.getRepairHistory(10),
            dreamIntegrations: this.getDreamIntegrations(10),
            debtImprint: this._debtImprint,
            debtSedimentHistory: this._debtSedimentHistory.slice(-20),
            healthEmergency: {
                active: this._healthEmergency.active,
                count: this._healthEmergency.count,
                recentWakeups: this._emergencyWakeups.slice(-10),
            },
            deepConsolidationCount: this._deepConsolidationCount,
        };
    }
}

systemCore.registerModule('sleep', new SleepSystem());
