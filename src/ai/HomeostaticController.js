// src/ai/HomeostaticController.js
// ============================================================
// HOMEOSTATIC CONTROLLER — V1.1
// ============================================================
//
// CAMBIOS V1.1 (integración con NeuralArchitect V4.1):
//   - [FIX CRÍTICO] `computeAsymptoticCorrection()` ya NO retorna
//     temprano en recovery mode. Aplica RECOVERY_CORRECTION_FACTOR
//     (50%) de la magnitud. Esto elimina el dead zone que dejaba
//     al sistema sin corrección durante los 30s de recovery,
//     permitiendo que el balance derivara libremente y el estrés
//     se acumulara de nuevo al salir, re-entrando en recovery.
//   - [FIX CRÍTICO] Nuevo método `tickStress()`. Antes, el estrés
//     SOLO se actualizaba desde `_recordActivity()`, que solo se
//     llamaba desde `computeAsymptoticCorrection()` en la rama
//     activa. Durante recovery (sin correcciones) el estrés NUNCA
//     decaía. `tickStress()` desacopla el decay del ciclo de
//     corrección: NeuralArchitect lo llama una vez por govern.
//   - [FIX] `isFailSafe()` ahora tiene DOS condiciones:
//       · primaria:   deviation > 0.35 AND stress > 0.80
//       · secundaria: deviation > 0.25 AND stress > 0.90
//     La secundaria atrapa estados "acelerado" (dev ~0.30) con
//     estrés extremo acumulado, que antes quedaban fuera del
//     fail-safe porque dev < 0.35.
//   - [FIX] `FAILSAFE_STRESS` bajado de 0.85 a 0.80. Con el sign
//     fix de NeuralArchitect y la corrección 3× por govern, el
//     estrés converge más rápido, así que un umbral ligeramente
//     más bajo dispara el fail-safe antes sin ser prematuro.
//   - [TUNING] `_updateStress` usa `workload * 0.02` en vez de
//     `workload * 0.05`. Como NeuralArchitect ahora llama
//     `computeAsymptoticCorrection` ~3× por govern (una por cada
//     corrección distribuida), el estrés se acumulaba 3× más
//     rápido. El factor 0.02 lo compensa (0.02 × 3 ≈ 0.06,
//     ligeramente por encima del 0.05 original para reflejar el
//     mayor trabajo físico real).
//   - [NUEVO] `metrics.correctionsAppliedInRecovery` para
//     diagnóstico: cuántas correcciones parciales se aplicaron
//     durante recovery mode.
//   - [NUEVO] `getState()` expone `recoveryCorrections` y
//     `stressDecayRatePerSec` para diagnóstico.
//
// FILOSOFÍA (sin cambios):
//   El equilibrio no es un límite que se cruza, es una respiración
//   que se modula. El sustrato no es un paciente operado por el
//   código, es un organismo que mantiene su propia salud.
//
// CONTRATO CON NeuralArchitect (actualizado):
//   · NeuralArchitect.initialize() llama this.homeostatic.initialize()
//     al final, cuando this.built = true.
//   · NeuralArchitect._applyContinuousEICorrection() usa
//     computeAsymptoticCorrection() DENTRO del tick loop, 3× por
//     govern. Lee correction.magnitude y correction.direction, y
//     aplica signos OPUESTOS a excitatorias e inhibitorias.
//   · NeuralArchitect.govern() llama this.homeostatic.tickStress()
//     UNA VEZ por govern (después del tick loop), para que el
//     estrés decaiga aunque no haya correcciones.
//   · NeuralArchitect.govern() llama this.homeostatic.evaluateSensation()
//     UNA VEZ por govern (después de tickStress), no dentro de
//     _applyContinuousEICorrection.
//   · NeuralArchitect._excitationWatchdog() usa isFailSafe() para
//     decidir si aún debe disparar el rescate brusco.
//   · NeuralArchitect.getState() expone this.homeostatic.getState().

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES
// ============================================================

// Target dinámico
const CIRCADIAN_TARGET_AMPLITUDE = 0.04;
const INFRADIAN_PERIOD_HOURS = 36;
const INFRADIAN_AMPLITUDE = 0.02;

// Corrección asintótica
const ASYMPTOTIC_STEEPNESS = 4.0;
const ASYMPTOTIC_MAX_PER_TICK = 4.0;
const ASYMPTOTIC_DEADBAND_WAKE = 0.15;
const ASYMPTOTIC_DEADBAND_SLEEP = 0.10;
// [V1.1] Factor de corrección durante recovery mode.
// 0.5 significa "aplicar la mitad de la magnitud calculada".
// 0.0 significaría "no corregir en recovery" (comportamiento V1.0,
// que causaba el dead zone). 1.0 significaría "corregir igual
// que fuera de recovery". 0.5 es el punto medio: el sustrato
// descansa (la magnitud es menor) pero la deriva no es libre.
const RECOVERY_CORRECTION_FACTOR = 0.5;

// Fatiga del sustrato
const STRESS_WINDOW_MS = 60000;
const STRESS_THRESHOLD = 0.80;
const STRESS_DECAY_PER_MS = 0.00005;
const RECOVERY_MODE_DURATION_MS = 30000;
const RECOVERY_MODE_TARGET = 0.50;

// Sensación
const SENSATION_EVAL_INTERVAL_MS = 3000;

// Fail-safe final (por si la corrección asintótica no alcanza)
// [V1.1] FAILSAFE_STRESS bajado de 0.85 a 0.80.
const FAILSAFE_DEVIATION = 0.35;
const FAILSAFE_STRESS = 0.80;
// [V1.1] Condición secundaria: desviación moderada + estrés extremo.
// Atrapa el estado "acelerado" (dev ~0.25-0.35) con estrés alto.
const FAILSAFE_DEVIATION_SECONDARY = 0.25;
const FAILSAFE_STRESS_SECONDARY = 0.90;

// Transitoriedad
const TRANSIENT_DEVIATION_SMALL = 0.20;
const TRANSIENT_DEVIATION_MEDIUM = 0.35;
const TRANSIENT_STRESS_MEDIUM = 0.50;

// ============================================================
// HOMEOSTATIC CONTROLLER
// ============================================================
export class HomeostaticController {
    constructor() {
        this._initialized = false;
        this._lastStressUpdateAt = 0;
        this._lastSensationAt = 0;
        this._lastSensation = null;
        this._lastImbalanceTransformAt = 0;

        // Fatiga del sustrato
        this.stress = 0;
        this.recentActivity = [];
        this._recoveryModeUntil = 0;
        this._recoveryReason = null;
        this._recoveryEnteredAt = 0;

        // Sensación
        this._sensationHistory = [];

        // Diagnóstico
        this.metrics = {
            correctionsApplied: 0,
            correctionsAppliedInRecovery: 0,   // [V1.1]
            correctionsSkippedInDeadband: 0,
            correctionsSkippedInRecovery: 0,   // legacy: ya no se incrementa
            totalCorrectionMagnitude: 0,
            peakDeviation: 0,
            peakStress: 0,
            recoveryModeEntrances: 0,
            recoveryModeExits: 0,
            failsafeTriggers: 0,
            sensationChanges: 0,
            sensationEventsEmitted: 0,
        };

        this.config = {
            get circadianAmplitude() {
                return tuning('homeostasis.circadianAmplitude', CIRCADIAN_TARGET_AMPLITUDE);
            },
            get infradianAmplitude() {
                return tuning('homeostasis.infradianAmplitude', INFRADIAN_AMPLITUDE);
            },
            get infradianPeriodHours() {
                return tuning('homeostasis.infradianPeriodHours', INFRADIAN_PERIOD_HOURS);
            },
            get stressThreshold() {
                return tuning('homeostasis.stressThreshold', STRESS_THRESHOLD);
            },
            get recoveryDurationMs() {
                return tuning('homeostasis.recoveryDurationMs', RECOVERY_MODE_DURATION_MS);
            },
            get steepness() {
                return tuning('homeostasis.steepness', ASYMPTOTIC_STEEPNESS);
            },
            get maxPerTick() {
                return tuning('homeostasis.maxPerTick', ASYMPTOTIC_MAX_PER_TICK);
            },
        };
    }

    // ============================================================
    // INICIALIZACIÓN (síncrona)
    // ============================================================
    initialize() {
        if (this._initialized) return true;
        this._initialized = true;
        try {
            systemCore.logSystem(
                '🌬️ HomeostaticController V1.1 inicializado — ' +
                'respiración asintótica + target dinámico + auto-fatiga + sensación ' +
                '(recovery parcial 50%, stress decay desacoplado, fail-safe doble)'
            );
        } catch (_) {}
        return true;
    }

    // ============================================================
    // 1. TARGET DINÁMICO
    // ============================================================
    getDynamicTarget({ isSleeping = false, isDeepSleep = false, hourOfDay = null } = {}) {
        if (!this._initialized) return 0.5;

        // Recovery mode pisa todo
        if (this.isInRecoveryMode()) {
            return RECOVERY_MODE_TARGET;
        }

        let hour;
        try {
            hour = hourOfDay !== null
                ? hourOfDay
                : systemCore.getCircadianHour();
        } catch (_) {
            hour = 12;
        }

        let base = 0.50;
        if (isDeepSleep) base = 0.40;
        else if (isSleeping) base = 0.45;

        const circadianPhase = ((hour - 14) / 24) * Math.PI * 2;
        const circadianOffset = Math.cos(circadianPhase) * this.config.circadianAmplitude;

        let uptimeHours = 0;
        try {
            const bootedAt = systemCore._bootedAt || Date.now();
            uptimeHours = (Date.now() - bootedAt) / 3600000;
        } catch (_) {}
        const infradianPhase =
            (uptimeHours / this.config.infradianPeriodHours) * Math.PI * 2;
        const infradianOffset = Math.sin(infradianPhase) * this.config.infradianAmplitude;

        return +(base + circadianOffset + infradianOffset).toFixed(4);
    }

    // ============================================================
    // 2. CORRECCIÓN ASINTÓTICA
    // ============================================================
    // [V1.1] Ya NO retorna temprano en recovery. Aplica
    // RECOVERY_CORRECTION_FACTOR (50%) de la magnitud. El `reason`
    // del retorno es 'recovery_partial' para que el caller sepa
    // que está en recovery pero igual hay corrección.
    // ============================================================
    computeAsymptoticCorrection({ currentBalance, target, isSleeping = false }) {
        if (!Number.isFinite(currentBalance) || !Number.isFinite(target)) {
            return {
                magnitude: 0, direction: 0, reason: 'invalid_inputs',
                deviation: 0, normalizedExcess: 0, asymptoticFactor: 0,
            };
        }

        const deviation = currentBalance - target;
        const absDeviation = Math.abs(deviation);
        const deadband = isSleeping
            ? ASYMPTOTIC_DEADBAND_SLEEP
            : ASYMPTOTIC_DEADBAND_WAKE;

        if (absDeviation > this.metrics.peakDeviation) {
            this.metrics.peakDeviation = +absDeviation.toFixed(3);
        }

        // Deadband: no corregir si la desviación es pequeña.
        // Esto se mantiene igual en recovery.
        if (absDeviation < deadband) {
            this.metrics.correctionsSkippedInDeadband++;
            return {
                magnitude: 0, direction: 0, reason: 'deadband',
                deviation: +deviation.toFixed(4),
                normalizedExcess: 0, asymptoticFactor: 0,
            };
        }

        // [V1.1] Recovery mode: corrección parcial en vez de skip.
        const inRecovery = this.isInRecoveryMode();
        const recoveryFactor = inRecovery ? RECOVERY_CORRECTION_FACTOR : 1.0;

        const excess = absDeviation - deadband;
        const normalizedExcess = Math.min(1, excess / Math.max(1e-6, 1 - deadband));

        const asymptoticFactor = 1 - Math.exp(-normalizedExcess * this.config.steepness);
        const magnitude = asymptoticFactor * this.config.maxPerTick * recoveryFactor;

        const direction = deviation > 0 ? -1 : +1;

        this.metrics.correctionsApplied++;
        this.metrics.totalCorrectionMagnitude += magnitude;
        if (inRecovery) {
            this.metrics.correctionsAppliedInRecovery++;
        }
        this._recordActivity(magnitude, absDeviation);

        return {
            magnitude: +magnitude.toFixed(4),
            direction,
            reason: inRecovery ? 'recovery_partial' : 'asymptotic',
            deviation: +deviation.toFixed(4),
            normalizedExcess: +normalizedExcess.toFixed(3),
            asymptoticFactor: +asymptoticFactor.toFixed(3),
        };
    }

    // ============================================================
    // 3. FATIGA DEL SUSTRATO — auto-gestionada
    // ============================================================
    _recordActivity(magnitude, deviation) {
        const now = Date.now();
        this.recentActivity.push({ at: now, magnitude, deviation });
        this._pruneActivity(now);
        this._updateStress(now);
    }

    _pruneActivity(now) {
        const cutoff = now - STRESS_WINDOW_MS;
        while (this.recentActivity.length && this.recentActivity[0].at < cutoff) {
            this.recentActivity.shift();
        }
    }

    _updateStress(now) {
        const elapsed = now - this._lastStressUpdateAt;
        this._lastStressUpdateAt = now;

        if (elapsed > 0) {
            this.stress = Math.max(0, this.stress - elapsed * STRESS_DECAY_PER_MS);
        }

        this._pruneActivity(now);

        const totalMag = this.recentActivity.reduce((s, r) => s + r.magnitude, 0);
        const bigCorrections = this.recentActivity.filter(r => r.magnitude > 1.0).length;

        // [V1.1] Factor 0.02 (antes 0.05). NeuralArchitect llama
        // este método ~3× por govern (una por corrección), así que
        // el estrés se acumulaba 3× más rápido. 0.02 × 3 ≈ 0.06,
        // ligeramente por encima del 0.05 original para reflejar
        // el mayor trabajo físico real.
        const workload =
            Math.min(1, totalMag / 40) * 0.5 +
            Math.min(1, bigCorrections / 8) * 0.3 +
            Math.min(1, this.recentActivity.length / 30) * 0.2;

        this.stress = Math.min(1, this.stress + workload * 0.02);

        if (this.stress > this.metrics.peakStress) {
            this.metrics.peakStress = +this.stress.toFixed(3);
        }

        if (this.stress > this.config.stressThreshold && !this.isInRecoveryMode()) {
            this._enterRecoveryMode(
                `stress=${this.stress.toFixed(3)} > ${this.config.stressThreshold}`
            );
        }
    }

    // ============================================================
    // [V1.1] TICK DE ESTRÉS — desacoplado del ciclo de corrección
    // ============================================================
    // Antes, el estrés solo se actualizaba desde _recordActivity()
    // (llamado desde computeAsymptoticCorrection en la rama activa).
    // Durante recovery mode no había correcciones, así que el estrés
    // NUNCA decaía → al salir de recovery el estrés seguía cerca
    // del umbral y se re-entraba inmediatamente.
    //
    // Este método lo llama NeuralArchitect UNA VEZ por govern,
    // independientemente del estado. Garantiza decay continuo.
    // ============================================================
    tickStress() {
        const now = Date.now();
        const elapsed = now - this._lastStressUpdateAt;
        if (elapsed <= 0) return;
        this._lastStressUpdateAt = now;
        this.stress = Math.max(0, this.stress - elapsed * STRESS_DECAY_PER_MS);
    }

    _enterRecoveryMode(reason) {
        const now = Date.now();
        this._recoveryModeUntil = now + this.config.recoveryDurationMs;
        this._recoveryReason = reason;
        this._recoveryEnteredAt = now;
        this.metrics.recoveryModeEntrances++;

        try {
            systemCore.logSystem(
                `🌬️ HomeostaticController: recovery mode (${reason}, ` +
                `${this.config.recoveryDurationMs / 1000}s)`,
                'system'
            );
            systemCore.dispatchEvent('homeostatic_recovery_mode_entered', {
                reason,
                durationMs: this.config.recoveryDurationMs,
                stress: +this.stress.toFixed(3),
                at: now,
            });
        } catch (_) {}
    }

    isInRecoveryMode() {
        if (Date.now() >= this._recoveryModeUntil) {
            if (this._recoveryModeUntil > 0) {
                this.metrics.recoveryModeExits++;
                this._recoveryModeUntil = 0;
                this._recoveryReason = null;
            }
            return false;
        }
        return true;
    }

    isTransientDeviation(deviation) {
        if (!Number.isFinite(deviation)) return false;
        const absDev = Math.abs(deviation);

        if (this.isInRecoveryMode()) return true;
        if (absDev < TRANSIENT_DEVIATION_SMALL) return true;
        if (absDev < TRANSIENT_DEVIATION_MEDIUM && this.stress < TRANSIENT_STRESS_MEDIUM) {
            return true;
        }
        return false;
    }

    // ============================================================
    // [V1.1] FAIL-SAFE CON DOS CONDICIONES
    // ============================================================
    // Primaria:   deviation > 0.35 AND stress > 0.80
    //   → fallo franco sostenido con alta fatiga.
    // Secundaria: deviation > 0.25 AND stress > 0.90
    //   → "acelerado" (dev ~0.30) con estrés extremo.
    //   Antes, esta banda quedaba fuera del fail-safe porque
    //   dev < 0.35. El sustrato se quedaba estancado ahí.
    // ============================================================
    isFailSafe(currentBalance, target) {
        if (!Number.isFinite(currentBalance) || !Number.isFinite(target)) return false;
        const deviation = Math.abs(currentBalance - target);

        // Condición primaria
        if (deviation > FAILSAFE_DEVIATION && this.stress > FAILSAFE_STRESS) {
            return true;
        }
        // Condición secundaria
        if (deviation > FAILSAFE_DEVIATION_SECONDARY &&
            this.stress > FAILSAFE_STRESS_SECONDARY) {
            return true;
        }
        return false;
    }

    registerFailsafeTrigger() {
        this.metrics.failsafeTriggers++;
    }

    // ============================================================
    // 4. SENSACIÓN CUALITATIVA
    // ============================================================
    evaluateSensation({ currentBalance, target }) {
        const now = Date.now();
        if (now - this._lastSensationAt < SENSATION_EVAL_INTERVAL_MS) {
            return this._lastSensation;
        }
        this._lastSensationAt = now;

        if (!Number.isFinite(currentBalance)) return null;

        const deviation = currentBalance - (target ?? 0.5);
        const absDeviation = Math.abs(deviation);
        const stress = this.stress;

        let sensation;

        if (this.isInRecoveryMode()) {
            sensation = {
                quality: 'reposo_forzado',
                label: 'estoy descansando para recuperarme',
                intensity: +stress.toFixed(3),
                urgency: 'alta',
                action_hint: 'esperar',
            };
        } else if (stress > 0.7) {
            sensation = {
                quality: 'tension_aguda',
                label: 'siento una tensión sostenida en mi red',
                intensity: +stress.toFixed(3),
                urgency: 'alta',
                action_hint: 'autorregularse',
            };
        } else if (stress > 0.4) {
            sensation = {
                quality: 'tension_leve',
                label: 'algo en mí está trabajando de más',
                intensity: +stress.toFixed(3),
                urgency: 'media',
                action_hint: 'reducir carga',
            };
        } else if (absDeviation > 0.25) {
            sensation = {
                quality: deviation > 0 ? 'acelerado' : 'apagado',
                label: deviation > 0
                    ? 'siento mi red demasiado activa'
                    : 'siento mi red demasiado callada',
                intensity: +absDeviation.toFixed(3),
                urgency: 'media',
                action_hint: deviation > 0 ? 'calmar' : 'activar',
            };
        } else if (absDeviation > 0.12) {
            sensation = {
                quality: 'desviacion_menor',
                label: deviation > 0
                    ? 'ligeramente por encima del equilibrio'
                    : 'ligeramente por debajo del equilibrio',
                intensity: +absDeviation.toFixed(3),
                urgency: 'baja',
                action_hint: null,
            };
        } else {
            sensation = {
                quality: 'equilibrio',
                label: 'mi red respira tranquila',
                intensity: +absDeviation.toFixed(3),
                urgency: 'ninguna',
                action_hint: null,
            };
        }

        const previousQuality = this._lastSensation?.quality ?? null;

        if (previousQuality !== sensation.quality) {
            this.metrics.sensationChanges++;

            this._sensationHistory.push({
                ...sensation,
                balance: +currentBalance.toFixed(3),
                target: +(target ?? 0.5).toFixed(3),
                stress: +stress.toFixed(3),
                at: now,
            });
            if (this._sensationHistory.length > 100) this._sensationHistory.shift();

            try {
                systemCore.dispatchEvent('homeostatic_sensation_changed', {
                    from: previousQuality,
                    to: sensation.quality,
                    balance: +currentBalance.toFixed(3),
                    target: +(target ?? 0.5).toFixed(3),
                    stress: +stress.toFixed(3),
                    at: now,
                });
                this.metrics.sensationEventsEmitted++;
            } catch (_) {}
        }

        this._lastSensation = sensation;
        return sensation;
    }

    // ============================================================
    // ESTADO
    // ============================================================
    getState() {
        return {
            initialized: this._initialized,
            stress: +this.stress.toFixed(3),
            isInRecoveryMode: this.isInRecoveryMode(),
            recoveryReason: this._recoveryReason,
            recoveryRemainingMs: Math.max(0, this._recoveryModeUntil - Date.now()),
            dynamicTarget: this.getDynamicTarget(),
            lastSensation: this._lastSensation,
            recentActivityCount: this.recentActivity.length,
            metrics: { ...this.metrics },
            // [V1.1] Diagnóstico adicional
            recoveryCorrections: this.metrics.correctionsAppliedInRecovery,
            recoveryCorrectionFactor: RECOVERY_CORRECTION_FACTOR,
            stressDecayRatePerSec: +(STRESS_DECAY_PER_MS * 1000).toFixed(5),
            config: {
                circadianAmplitude: this.config.circadianAmplitude,
                infradianAmplitude: this.config.infradianAmplitude,
                infradianPeriodHours: this.config.infradianPeriodHours,
                stressThreshold: this.config.stressThreshold,
                recoveryDurationMs: this.config.recoveryDurationMs,
                steepness: this.config.steepness,
                maxPerTick: this.config.maxPerTick,
                failsafeDeviation: FAILSAFE_DEVIATION,
                failsafeStress: FAILSAFE_STRESS,
                failsafeDeviationSecondary: FAILSAFE_DEVIATION_SECONDARY,
                failsafeStressSecondary: FAILSAFE_STRESS_SECONDARY,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            sensationHistory: this._sensationHistory.slice(-20),
        };
    }

    reset() {
        this.stress = 0;
        this.recentActivity = [];
        this._recoveryModeUntil = 0;
        this._recoveryReason = null;
        this._recoveryEnteredAt = 0;
        this._lastSensation = null;
        this._sensationHistory = [];
        this._lastStressUpdateAt = 0;
        this._lastSensationAt = 0;
        this._lastImbalanceTransformAt = 0;
        this.metrics = {
            correctionsApplied: 0,
            correctionsAppliedInRecovery: 0,
            correctionsSkippedInDeadband: 0,
            correctionsSkippedInRecovery: 0,
            totalCorrectionMagnitude: 0,
            peakDeviation: 0,
            peakStress: 0,
            recoveryModeEntrances: 0,
            recoveryModeExits: 0,
            failsafeTriggers: 0,
            sensationChanges: 0,
            sensationEventsEmitted: 0,
        };
    }
}

// ============================================================
// SINGLETON
// ============================================================
export const homeostaticController = new HomeostaticController();

export default homeostaticController;
