// src/ai/NeuralArchitect.js
// V4.1 — Homeostasis orgánica integrada con HomeostaticController V1.1.
//
// CAMBIOS V4.1 (fix de convergencia asintótica):
//   - [FIX CRÍTICO] `_applyContinuousEICorrection()` — BUG DE SIGNO
//     EN `inhDelta`. La versión V4.0 hacía:
//         const inhDelta = correction.direction * correction.magnitude * 0.5;
//     Con direction=-1 (balance por encima del target), las
//     inhibitorias recibían v -= mag*0.5 → HIPERPOLARIZABAN →
//     disparaban MENOS → inhRate ↓ → el ratio E/I NO bajaba.
//     Reducía actividad total pero no el balance, dejando un
//     atractor estable en deviación ~0.30 ("acelerado + healthy").
//     Ahora:
//         const inhDelta = -correction.direction * correction.magnitude * 0.5;
//     Con direction=-1, inhibitorias reciben v += mag*0.5 →
//     DESPOLARIZAN → disparan MÁS → inhRate ↑ → balance ↓.
//     Mismo patrón que `_applyHyperexcitationRescue()` del
//     sustrato (INTERNAL_WATCHDOG_HYPERPOLARIZE=-2.0 para
//     excitatorias, INTERNAL_WATCHDOG_GABA_BOOST=+3.0 para
//     inhibitorias).
//   - [FIX CRÍTICO] `_applyContinuousEICorrection()` ahora se llama
//     DENTRO del tick loop, hasta CONTINUOUS_EC_MAX_PER_CYCLE (3)
//     veces por govern, con la magnitud dividida entre 3. Antes
//     se llamaba UNA VEZ después del loop: la corrección de ~1 mV
//     se aplicaba y los siguientes 29 ticks (a 1 ms/tick) corrían
//     sin corrección, disipando el efecto en 1-2 ticks. Ahora la
//     corrección total (idéntica en magnitud) se distribuye en 3
//     aplicaciones a lo largo del govern, manteniendo presión
//     continua sobre el balance.
//   - [FIX CRÍTICO] `tickStress()` se llama UNA VEZ por govern,
//     después del tick loop. Antes, el estrés solo se actualizaba
//     desde `_recordActivity()` dentro de la corrección activa.
//     Durante recovery mode no había correcciones → el estrés
//     NUNCA decaía → al salir de recovery se re-entraba de
//     inmediato. `tickStress()` desacopla el decay del ciclo de
//     corrección (ver HomeostaticController V1.1).
//   - [FIX] `evaluateSensation()` se mueve fuera de
//     `_applyContinuousEICorrection()` a `govern()`. Ahora que la
//     corrección se llama 3× por govern, evaluar sensación 3×
//     sería redundante (aunque throttleada a 3s). Una vez por
//     govern es suficiente y más limpio.
//   - [FIX] `_updateAggregateState()` — `rateHealth` ya NO es
//     binario. Antes:
//         rateHealth = (rate > 0.001 && rate < 0.2) ? 1 : 0.5
//     Con rate=0.15 (firing alto) valía 1.0, y health=0.7 con
//     balance=0.75 → "healthy" aunque "acelerado". Ahora es una
//     curva cuadrática continua centrada en 0.03 con ancho 0.18.
//     Además, si el balance está claramente desviado (>0.80 o
//     <0.20), health tiene un cap duro a 0.45; si está
//     moderadamente desviado (>0.70 o <0.30), cap a 0.70. Esto
//     cierra la ventana "acelerado + healthy".
//   - [FIX] `_updateStress` en HomeostaticController V1.1 usa
//     factor 0.02 en vez de 0.05, compensando las 3× llamadas.
//   - [NUEVO] Contadores en `getState()`:
//       · `continuousECCorrectionsPerGovern` — correcciones
//         aplicadas en el último govern (0-3).
//       · `asymptoticCorrectionsTotal` — total acumulado.
//       · `asymptoticLastReason` — último `reason` retornado
//         ('asymptotic', 'recovery_partial', 'deadband').
//       · `stressDecayAppliedLastGovern` — diagnóstico.
//   - [NUEVO] Log periódico de correcciones incluye `reason` y
//     `recoveryCorrections`.
//
// CONTRATO CON HomeostaticController V1.1:
//   · `_applyContinuousEICorrection()` llama
//     `computeAsymptoticCorrection()` cada tick (hasta 3 por
//     govern). Divide la magnitud entre 3.
//   · `govern()` llama `tickStress()` UNA VEZ después del loop.
//   · `govern()` llama `evaluateSensation()` UNA VEZ después de
//     `tickStress()`.
//   · `_excitationWatchdog()` sigue usando `isFailSafe()`.
//   · `getState()` expone `homeostatic.getState()`.
//
// V4.0 (conservada): integración con HomeostaticController,
//   watchdog degradado a fail-safe, hipo rescate degradado,
//   minimum excitation rescue con skip en recovery.
// V3.9 (conservado): corrección E/I continua, deadband adaptativo.
// V3.8 (conservados): rescates condicionales por balance.
// V3.7 (conservados): sedación adaptativa, watchdog bidireccional.
// V3.6 (conservados): rescate de excitación mínima.
// V3.5 (conservados): normalización defensiva de dtMs.
// V3.4 (conservados): STDP + learningGate expuestos.
// V3.3 (conservados): corrección continua de E/I en sueño.
// V3.2 (conservados): noiseAmp clamp, wake-up pendiente.
// V3.1 (conservados): injectSleepCurrents, thresholds.

import { NeuralSubstrate, NEURON_TYPES } from './NeuralSubstrate.js';
import { languageNeuralBridge } from './LanguageNeuralBridge.js';
import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';
import { homeostaticController } from './HomeostaticController.js';

// ============================================================
// CONSTANTES DE SUEÑO
// ============================================================
const SLEEP_BALANCE_TARGET = 0.40;
const SLEEP_BALANCE_HEALTHY_MAX = 0.55;
const SLEEP_WATCHDOG_THRESHOLD = 0.65;
const SLEEP_HOMEOSTASIS_INTERVAL_MS = 2000;
const SLEEP_HOMEOSTASIS_MAX_SILENCE = 200;
const SLEEP_COORDINATION_STRENGTH_FLOOR = 0.15;

const SLEEP_NOISE_AMP_CLAMP = 0.35;

// ============================================================
// CONSTANTES DE CORRECCIÓN CONTINUA DE E/I
// ============================================================
// [V4.1] CONTINUOUS_EC_MAX_PER_CYCLE es el número MÁXIMO de
// llamadas a _applyContinuousEICorrection() por govern. Cada
// llamada aplica magnitude / CONTINUOUS_EC_MAX_PER_CYCLE, así
// que la corrección total por govern es igual a la magnitud
// retornada por computeAsymptoticCorrection().
const CONTINUOUS_EC_MAX_PER_CYCLE = 3;
const CONTINUOUS_EC_PERCENTILE = 0.30;
const CONTINUOUS_EC_WEIGHT_FLOOR = 0.5;
// [V4.1] El weight scaling se ejecuta cada
// CONTINUOUS_EC_WEIGHT_SCALE_INTERVAL correcciones. Como ahora
// hay 3 correcciones por govern, multiplicamos por
// CONTINUOUS_EC_MAX_PER_CYCLE para mantener la frecuencia
// original (cada 20 governs en vez de cada ~7).
const CONTINUOUS_EC_WEIGHT_SCALE_INTERVAL = 20;

// [V4.0] Legacy constants — conservadas para el weight-scaling
const CONTINUOUS_EC_GAIN = 3.0;
const CONTINUOUS_EC_MAX_PER_TICK = 2.0;
const CONTINUOUS_EC_DEADBAND = 0.10;
const CONTINUOUS_EC_DEADBAND_WAKE = 0.15;
const CONTINUOUS_EC_DEEP_SLEEP_TARGET_DEADBAND = 0.10;
const CONTINUOUS_EC_EXC_INHIBIT_FACTOR = 1.0;
const CONTINUOUS_EC_INH_EXCITE_FACTOR = 0.5;

// ============================================================
// CONSTANTES DEL WATCHDOG DE EXCITACIÓN
// ============================================================
const EXCITATION_WATCH_THRESHOLD = 0.85;
const EXCITATION_RESCUE_COOLDOWN_MS = 10000;
const EXCITATION_CONSECUTIVE_LIMIT = 2;

// ============================================================
// CONSTANTES DE HIPOEXCITACIÓN
// ============================================================
const HYPOEXCITATION_WATCH_THRESHOLD = 0.30;
const HYPOEXCITATION_RATE_THRESHOLD = 0.0005;
const HYPOEXCITATION_RESCUE_COOLDOWN_MS = 10000;
const HYPOEXCITATION_CONSECUTIVE_LIMIT = 2;
const HYPOEXCITATION_CURRENT = 3.0;
const HYPOEXCITATION_INH_HYPERPOLARIZE = -2.0;
const HYPOEXCITATION_SAFE_BALANCE_MAX = 0.45;

// [V4.0] Elevamos los umbrales de hipo para que solo actúen en
// verdaderos fallos, no en fluctuaciones. La corrección asintótica
// ya maneja las desviaciones moderadas.
const HYPOEXCITATION_FAILSAFE_THRESHOLD = 0.10;
const HYPOEXCITATION_FAILSAFE_RATE = 0.0001;
const HYPOEXCITATION_FAILSAFE_CONSECUTIVE = 4;

const OVERACTIVE_RATIO_TRIGGER = 0.15;
const OVERACTIVE_RATIO_HARD = 0.25;

const OVERACTIVE_PRUNE_BALANCE_THRESHOLD = 0.65;
const OVERACTIVE_PRUNE_RATIO_TRIGGER = 0.05;
const OVERACTIVE_PRUNE_FRACTION = 0.15;
const OVERACTIVE_PRUNE_SPIKE_THRESHOLD = 2000;

// ============================================================
// CONSTANTES DE RESCATE DE EXCITACIÓN MÍNIMA
// ============================================================
const MINIMUM_EXCITATION_RATE_WAKE = 0.001;
const MINIMUM_EXCITATION_CURRENT_WAKE = 0.5;
const MINIMUM_EXCITATION_RATE_SLEEP = 0.0005;
const MINIMUM_EXCITATION_CURRENT_SLEEP = 1.0;
const MINIMUM_EXCITATION_RESCUE_THROTTLE_MS = 30000;
const MINIMUM_EXCITATION_MAX_BALANCE_FOR_RESCUE = 0.60;

// [V4.0] Durante recovery mode, no forzamos excitación mínima: el
// sistema está descansando a propósito.
const MINIMUM_EXCITATION_RECOVERY_SKIP = true;

// ============================================================
// [V4.1] HEALTH — CURVA CONTINUA Y CAPS POR BALANCE
// ============================================================
// Antes: rateHealth binario y muy permisivo. Con rate=0.15 valía
// 1.0, y health=0.7 con balance=0.75 → "healthy" aunque
// "acelerado". Ahora rateHealth es una curva cuadrática centrada
// en 0.03 con ancho 0.18, y health tiene caps duros según balance.
const HEALTH_RATE_TARGET = 0.03;
const HEALTH_RATE_WIDTH = 0.18;
const HEALTH_BALANCE_WEIGHT = 0.6;
const HEALTH_RATE_WEIGHT = 0.4;
const HEALTH_BALANCE_HARD_DEVIATION = 0.30;   // balance <0.20 o >0.80
const HEALTH_BALANCE_MODERATE_DEVIATION = 0.20; // balance <0.30 o >0.70
const HEALTH_CAP_HARD = 0.45;
const HEALTH_CAP_MODERATE = 0.70;

// ============================================================
// CONSTANTES DE SEDACIÓN ADAPTATIVA
// ============================================================
const SLEEP_MODULATOR_ALREADY_INHIBITED_GABA = 0.85;
const SLEEP_MODULATOR_ALREADY_INHIBITED_GLUT = 0.15;
const SLEEP_MODULATOR_TARGET_GABA_MAX = 0.75;
const SLEEP_MODULATOR_TARGET_GLUT_MIN = 0.20;
const SLEEP_MODULATOR_TARGET_DOPA_MIN = 0.10;

// ============================================================
// PLANES DE ARQUITECTURA
// ============================================================
export const ARCHITECTURE_PLANS = Object.freeze({
    cortex: {
        populations: [
            { name: 'input_sensory', type: 'RS', proportion: 0.08, role: 'input', targetMods: { acetilcolina: 0.3 } },
            // [SNN-LANG] Poblaciones de lenguaje
            { name: 'language_input',  type: 'RS', proportion: 0.04, role: 'language_input',  targetMods: { acetilcolina: 0.4 } },
            { name: 'language_hidden', type: 'RS', proportion: 0.06, role: 'language_hidden', targetMods: { dopamina: 0.2 } },
            { name: 'language_output', type: 'CH', proportion: 0.03, role: 'language_output', targetMods: { dopamina: 0.3 } },
            { name: 'input_thalamic', type: 'TC', proportion: 0.04, role: 'relay', targetMods: { acetilcolina: 0.2 } },
            { name: 'cortex_l23', type: 'RS', proportion: 0.14, role: 'cortex', targetMods: { dopamina: 0.2, acetilcolina: 0.3 } },
            { name: 'cortex_l5', type: 'IB', proportion: 0.08, role: 'output_cortex', targetMods: { dopamina: 0.3 } },
            { name: 'cortex_l6', type: 'RS', proportion: 0.05, role: 'feedback', targetMods: {} },
            { name: 'interneurons_fs', type: 'FS', proportion: 0.10, role: 'inhibition_fast', targetMods: { gaba: 0.5 } },
            { name: 'interneurons_lts', type: 'LTS', proportion: 0.04, role: 'inhibition_slow', targetMods: { gaba: 0.4 } },
            { name: 'hippocampus_ca1', type: 'RS', proportion: 0.07, role: 'memory', targetMods: { acetilcolina: 0.5 } },
            { name: 'hippocampus_ca3', type: 'IB', proportion: 0.05, role: 'memory_recurrent', targetMods: { acetilcolina: 0.5 } },
            { name: 'hippocampus_dg', type: 'RS', proportion: 0.03, role: 'memory_pattern_sep', targetMods: { acetilcolina: 0.4 } },
            { name: 'amygdala_la', type: 'RS', proportion: 0.03, role: 'emotion_lateral', targetMods: { noradrenalina: 0.5, cortisol: 0.4 } },
            { name: 'amygdala_ba', type: 'RS', proportion: 0.02, role: 'emotion_basal', targetMods: { dopamina: 0.4 } },
            { name: 'amygdala_ce', type: 'RS', proportion: 0.02, role: 'emotion_central', targetMods: { noradrenalina: 0.6 } },
            { name: 'striatum', type: 'RS', proportion: 0.06, role: 'motivation', targetMods: { dopamina: 0.6 } },
            { name: 'vta', type: 'CH', proportion: 0.01, role: 'dopamine_source', targetMods: { dopamina: 0.8 } },
            { name: 'thalamus_re', type: 'RE', proportion: 0.03, role: 'thalamic_inhibition', targetMods: { gaba: 0.5 } },
            { name: 'thalamus_tc', type: 'TC', proportion: 0.04, role: 'thalamic_relay', targetMods: { acetilcolina: 0.4 } },
            { name: 'brainstem_na', type: 'CH', proportion: 0.01, role: 'noradrenaline_source', targetMods: { noradrenalina: 0.9 } },
            { name: 'brainstem_5ht', type: 'RS', proportion: 0.01, role: 'serotonin_source', targetMods: { serotonina: 0.9 } },
            { name: 'motor_cortex', type: 'RS', proportion: 0.05, role: 'motor_output', targetMods: { dopamina: 0.2 } },
            { name: 'cerebellum', type: 'RS', proportion: 0.06, role: 'motor_coord', targetMods: {} },
            { name: 'cerebellum_inh', type: 'FS', proportion: 0.02, role: 'cerebellum_inhibition', targetMods: { gaba: 0.5 } }
        ],
        projections: [
            { from: 'input_sensory', to: 'cortex_l23', prob: 0.15, weightRange: [0.3, 0.7], delayRange: [2, 8] },
            // [SNN-LANG] Conexiones del puente de lenguaje
            { from: 'language_input',  to: 'language_hidden', prob: 0.30, weightRange: [0.2, 0.6], delayRange: [1, 3] },
            { from: 'language_hidden', to: 'language_hidden', prob: 0.15, weightRange: [0.2, 0.5], delayRange: [1, 3] },
            { from: 'language_hidden', to: 'language_output', prob: 0.35, weightRange: [0.3, 0.7], delayRange: [1, 3] },
            { from: 'language_hidden', to: 'cortex_l23',      prob: 0.10, weightRange: [0.2, 0.4], delayRange: [2, 5] },
            { from: 'cortex_l23',      to: 'language_hidden', prob: 0.08, weightRange: [0.2, 0.4], delayRange: [2, 5] },
            { from: 'hippocampus_ca1', to: 'language_hidden', prob: 0.12, weightRange: [0.3, 0.6], delayRange: [3, 8] },
            { from: 'input_thalamic', to: 'cortex_l23', prob: 0.2, weightRange: [0.4, 0.8], delayRange: [1, 5] },
            { from: 'cortex_l23', to: 'cortex_l5', prob: 0.12, weightRange: [0.3, 0.6], delayRange: [2, 6] },
            { from: 'cortex_l5', to: 'cortex_l6', prob: 0.1, weightRange: [0.3, 0.5], delayRange: [2, 6] },
            { from: 'cortex_l6', to: 'thalamus_tc', prob: 0.15, weightRange: [0.3, 0.6], delayRange: [3, 10] },
            { from: 'thalamus_tc', to: 'cortex_l23', prob: 0.25, weightRange: [0.5, 0.9], delayRange: [1, 4] },
            { from: 'thalamus_tc', to: 'thalamus_re', prob: 0.2, weightRange: [0.4, 0.7], delayRange: [1, 3] },
            { from: 'thalamus_re', to: 'thalamus_tc', prob: 0.3, weightRange: [0.5, 0.8], delayRange: [1, 3] },
            { from: 'interneurons_fs', to: 'cortex_l23', prob: 0.25, weightRange: [0.5, 0.9], delayRange: [1, 3] },
            { from: 'interneurons_fs', to: 'cortex_l5', prob: 0.2, weightRange: [0.5, 0.9], delayRange: [1, 3] },
            { from: 'interneurons_lts', to: 'cortex_l23', prob: 0.15, weightRange: [0.4, 0.7], delayRange: [2, 6] },
            { from: 'cortex_l23', to: 'interneurons_fs', prob: 0.25, weightRange: [0.4, 0.8], delayRange: [1, 3] },
            { from: 'cortex_l23', to: 'interneurons_lts', prob: 0.15, weightRange: [0.4, 0.7], delayRange: [2, 6] },
            { from: 'cortex_l23', to: 'hippocampus_dg', prob: 0.12, weightRange: [0.3, 0.7], delayRange: [3, 10] },
            { from: 'hippocampus_dg', to: 'hippocampus_ca3', prob: 0.2, weightRange: [0.5, 0.9], delayRange: [2, 6] },
            { from: 'hippocampus_ca3', to: 'hippocampus_ca1', prob: 0.25, weightRange: [0.5, 0.9], delayRange: [2, 5] },
            { from: 'hippocampus_ca1', to: 'cortex_l23', prob: 0.1, weightRange: [0.3, 0.6], delayRange: [5, 15] },
            { from: 'hippocampus_ca3', to: 'hippocampus_ca3', prob: 0.03, weightRange: [0.3, 0.7], delayRange: [2, 5] },
            { from: 'input_sensory', to: 'amygdala_la', prob: 0.1, weightRange: [0.4, 0.8], delayRange: [3, 8] },
            { from: 'cortex_l23', to: 'amygdala_la', prob: 0.12, weightRange: [0.3, 0.6], delayRange: [3, 8] },
            { from: 'amygdala_la', to: 'amygdala_ba', prob: 0.2, weightRange: [0.4, 0.7], delayRange: [2, 5] },
            { from: 'amygdala_ba', to: 'amygdala_ce', prob: 0.2, weightRange: [0.4, 0.7], delayRange: [2, 5] },
            { from: 'amygdala_ce', to: 'brainstem_na', prob: 0.15, weightRange: [0.4, 0.8], delayRange: [3, 8] },
            { from: 'cortex_l5', to: 'striatum', prob: 0.15, weightRange: [0.4, 0.7], delayRange: [3, 10] },
            { from: 'vta', to: 'striatum', prob: 0.3, weightRange: [0.5, 0.9], delayRange: [3, 8] },
            { from: 'vta', to: 'cortex_l23', prob: 0.1, weightRange: [0.3, 0.6], delayRange: [5, 15] },
            { from: 'striatum', to: 'thalamus_tc', prob: 0.15, weightRange: [0.3, 0.6], delayRange: [3, 8] },
            { from: 'thalamus_tc', to: 'vta', prob: 0.1, weightRange: [0.3, 0.6], delayRange: [3, 8] },
            { from: 'brainstem_na', to: 'cortex_l23', prob: 0.08, weightRange: [0.2, 0.5], delayRange: [5, 15] },
            { from: 'brainstem_na', to: 'amygdala_la', prob: 0.15, weightRange: [0.3, 0.7], delayRange: [3, 8] },
            { from: 'brainstem_5ht', to: 'cortex_l23', prob: 0.08, weightRange: [0.2, 0.5], delayRange: [5, 15] },
            { from: 'brainstem_5ht', to: 'striatum', prob: 0.1, weightRange: [0.2, 0.5], delayRange: [5, 12] },
            { from: 'cortex_l5', to: 'motor_cortex', prob: 0.15, weightRange: [0.4, 0.8], delayRange: [2, 6] },
            { from: 'motor_cortex', to: 'cerebellum', prob: 0.1, weightRange: [0.3, 0.6], delayRange: [5, 15] },
            { from: 'cerebellum', to: 'thalamus_tc', prob: 0.15, weightRange: [0.4, 0.7], delayRange: [3, 8] },
            { from: 'cerebellum_inh', to: 'cerebellum', prob: 0.2, weightRange: [0.5, 0.8], delayRange: [2, 5] },
            { from: 'cerebellum', to: 'cerebellum_inh', prob: 0.15, weightRange: [0.4, 0.7], delayRange: [2, 5] }
        ]
    },
    micro: {
        populations: [
            { name: 'input_sensory', type: 'RS', proportion: 0.02, role: 'input', targetMods: { acetilcolina: 0.3 } },
            { name: 'input_thalamic', type: 'TC', proportion: 0.005, role: 'relay', targetMods: { acetilcolina: 0.2 } },
            { name: 'cortex_l23', type: 'RS', proportion: 0.24, role: 'cortex', targetMods: { dopamina: 0.2, acetilcolina: 0.3 } },
            { name: 'cortex_l5', type: 'IB', proportion: 0.08, role: 'output_cortex', targetMods: { dopamina: 0.3 } },
            { name: 'interneurons_fs', type: 'FS', proportion: 0.12, role: 'inhibition_fast', targetMods: { gaba: 0.5 } },
            { name: 'interneurons_lts', type: 'LTS', proportion: 0.03, role: 'inhibition_slow', targetMods: { gaba: 0.4 } },
            { name: 'hippocampus_ca1', type: 'RS', proportion: 0.12, role: 'memory', targetMods: { acetilcolina: 0.5 } },
            { name: 'hippocampus_ca3', type: 'IB', proportion: 0.06, role: 'memory_recurrent', targetMods: { acetilcolina: 0.5 } },
            { name: 'hippocampus_dg', type: 'RS', proportion: 0.03, role: 'memory_pattern_sep', targetMods: { acetilcolina: 0.4 } },
            { name: 'amygdala_la', type: 'RS', proportion: 0.04, role: 'emotion_lateral', targetMods: { noradrenalina: 0.5, cortisol: 0.4 } },
            { name: 'amygdala_ce', type: 'RS', proportion: 0.02, role: 'emotion_central', targetMods: { noradrenalina: 0.6 } },
            { name: 'striatum', type: 'RS', proportion: 0.08, role: 'motivation', targetMods: { dopamina: 0.6 } },
            { name: 'vta', type: 'CH', proportion: 0.005, role: 'dopamine_source', targetMods: { dopamina: 0.8 } },
            { name: 'brainstem_na', type: 'CH', proportion: 0.005, role: 'noradrenaline_source', targetMods: { noradrenalina: 0.9 } },
            { name: 'brainstem_5ht', type: 'RS', proportion: 0.005, role: 'serotonin_source', targetMods: { serotonina: 0.9 } },
            { name: 'thalamus_tc', type: 'TC', proportion: 0.04, role: 'thalamic_relay', targetMods: { acetilcolina: 0.4 } },
            { name: 'thalamus_re', type: 'RE', proportion: 0.02, role: 'thalamic_inhibition', targetMods: { gaba: 0.5 } },
            { name: 'motor_cortex', type: 'RS', proportion: 0.04, role: 'motor_output', targetMods: { dopamina: 0.2 } },
            { name: 'cerebellum', type: 'RS', proportion: 0.03, role: 'motor_coord', targetMods: {} }
        ],
        projections: [
            { from: 'input_sensory', to: 'cortex_l23', prob: 0.20, weightRange: [0.3, 0.7], delayRange: [2, 8] },
            { from: 'input_thalamic', to: 'cortex_l23', prob: 0.25, weightRange: [0.4, 0.8], delayRange: [1, 5] },
            { from: 'cortex_l23', to: 'cortex_l5', prob: 0.15, weightRange: [0.3, 0.6], delayRange: [2, 6] },
            { from: 'cortex_l5', to: 'thalamus_tc', prob: 0.18, weightRange: [0.3, 0.6], delayRange: [3, 10] },
            { from: 'thalamus_tc', to: 'cortex_l23', prob: 0.30, weightRange: [0.5, 0.9], delayRange: [1, 4] },
            { from: 'thalamus_tc', to: 'thalamus_re', prob: 0.25, weightRange: [0.4, 0.7], delayRange: [1, 3] },
            { from: 'thalamus_re', to: 'thalamus_tc', prob: 0.35, weightRange: [0.5, 0.8], delayRange: [1, 3] },
            { from: 'interneurons_fs', to: 'cortex_l23', prob: 0.30, weightRange: [0.5, 0.9], delayRange: [1, 3] },
            { from: 'interneurons_fs', to: 'cortex_l5', prob: 0.25, weightRange: [0.5, 0.9], delayRange: [1, 3] },
            { from: 'interneurons_lts', to: 'cortex_l23', prob: 0.18, weightRange: [0.4, 0.7], delayRange: [2, 6] },
            { from: 'cortex_l23', to: 'interneurons_fs', prob: 0.30, weightRange: [0.4, 0.8], delayRange: [1, 3] },
            { from: 'cortex_l23', to: 'interneurons_lts', prob: 0.18, weightRange: [0.4, 0.7], delayRange: [2, 6] },
            { from: 'cortex_l23', to: 'hippocampus_dg', prob: 0.15, weightRange: [0.3, 0.7], delayRange: [3, 10] },
            { from: 'hippocampus_dg', to: 'hippocampus_ca3', prob: 0.25, weightRange: [0.5, 0.9], delayRange: [2, 6] },
            { from: 'hippocampus_ca3', to: 'hippocampus_ca1', prob: 0.30, weightRange: [0.5, 0.9], delayRange: [2, 5] },
            { from: 'hippocampus_ca1', to: 'cortex_l23', prob: 0.12, weightRange: [0.3, 0.6], delayRange: [5, 15] },
            { from: 'hippocampus_ca3', to: 'hippocampus_ca3', prob: 0.04, weightRange: [0.3, 0.7], delayRange: [2, 5] },
            { from: 'input_sensory', to: 'amygdala_la', prob: 0.15, weightRange: [0.4, 0.8], delayRange: [3, 8] },
            { from: 'cortex_l23', to: 'amygdala_la', prob: 0.15, weightRange: [0.3, 0.6], delayRange: [3, 8] },
            { from: 'amygdala_la', to: 'amygdala_ce', prob: 0.25, weightRange: [0.4, 0.7], delayRange: [2, 5] },
            { from: 'amygdala_ce', to: 'brainstem_na', prob: 0.20, weightRange: [0.4, 0.8], delayRange: [3, 8] },
            { from: 'cortex_l5', to: 'striatum', prob: 0.20, weightRange: [0.4, 0.7], delayRange: [3, 10] },
            { from: 'vta', to: 'striatum', prob: 0.35, weightRange: [0.5, 0.9], delayRange: [3, 8] },
            { from: 'vta', to: 'cortex_l23', prob: 0.12, weightRange: [0.3, 0.6], delayRange: [5, 15] },
            { from: 'striatum', to: 'thalamus_tc', prob: 0.20, weightRange: [0.3, 0.6], delayRange: [3, 8] },
            { from: 'thalamus_tc', to: 'vta', prob: 0.12, weightRange: [0.3, 0.6], delayRange: [3, 8] },
            { from: 'brainstem_na', to: 'cortex_l23', prob: 0.10, weightRange: [0.2, 0.5], delayRange: [5, 15] },
            { from: 'brainstem_na', to: 'amygdala_la', prob: 0.20, weightRange: [0.3, 0.7], delayRange: [3, 8] },
            { from: 'brainstem_5ht', to: 'cortex_l23', prob: 0.10, weightRange: [0.2, 0.5], delayRange: [5, 15] },
            { from: 'brainstem_5ht', to: 'striatum', prob: 0.12, weightRange: [0.2, 0.5], delayRange: [5, 12] },
            { from: 'cortex_l5', to: 'motor_cortex', prob: 0.20, weightRange: [0.4, 0.8], delayRange: [2, 6] },
            { from: 'motor_cortex', to: 'cerebellum', prob: 0.15, weightRange: [0.3, 0.6], delayRange: [5, 15] },
            { from: 'cerebellum', to: 'thalamus_tc', prob: 0.18, weightRange: [0.4, 0.7], delayRange: [3, 8] }
        ]
    }
});

const REPLAY_QUEUE_MAX = 50;
const LOG_THROTTLE_MS = 30000;

// ============================================================
// HEALTH TEXTURE MAPPER
// ============================================================
class HealthTextureMapper {
    map(balance, rate) {
        const deviation = Math.abs(balance - 0.5);
        const direction = balance > 0.5 ? 'excited' : balance < 0.5 ? 'inhibited' : 'balanced';
        let texture = 'neutral';
        if (deviation < 0.05) texture = 'harmony';
        else if (deviation < 0.15 && direction === 'excited') texture = 'alert';
        else if (deviation < 0.15 && direction === 'inhibited') texture = 'calm';
        else if (deviation < 0.30 && direction === 'excited') texture = 'agitated';
        else if (deviation < 0.30 && direction === 'inhibited') texture = 'sluggish';
        else if (direction === 'excited') texture = 'overwhelmed';
        else texture = 'shutdown';
        const energyLevel = rate < 0.001 ? 'low' : rate < 0.05 ? 'medium' : rate < 0.15 ? 'high' : 'extreme';
        return {
            balance: +balance.toFixed(3),
            deviation: +deviation.toFixed(3),
            direction, texture, energyLevel,
            description: this.describe(texture),
        };
    }
    describe(texture) {
        const descriptions = {
            harmony: 'todo está en su sitio', alert: 'algo está pasando, estoy atento',
            calm: 'todo está tranquilo', agitated: 'hay demasiada actividad',
            sluggish: 'me cuesta arrancar', overwhelmed: 'estoy saturado',
            shutdown: 'me estoy apagando', neutral: 'estado indefinido',
        };
        return descriptions[texture] || 'estado desconocido';
    }
}

// ============================================================
// RESOURCE MONITOR
// ============================================================
class ResourceMonitor {
    constructor() {
        this.history = [];
        this.maxHistory = 100;
        this._consecutiveCritical = 0;
    }
    check() {
        if (typeof process === 'undefined') return null;
        const memUsage = process.memoryUsage();
        const heapUsedMB = memUsage.heapUsed / (1024 * 1024);
        const heapTotalMB = memUsage.heapTotal / (1024 * 1024);
        const pressure = heapUsedMB / Math.max(1, heapTotalMB);
        let status = 'healthy';
        if (pressure > 0.9) status = 'critical';
        else if (pressure > 0.75) status = 'pressured';
        else if (pressure > 0.6) status = 'moderate';
        const result = {
            heapUsedMB: +heapUsedMB.toFixed(1), heapTotalMB: +heapTotalMB.toFixed(1),
            pressure: +pressure.toFixed(3), status, at: Date.now(),
        };
        this.history.push(result);
        if (this.history.length > this.maxHistory) this.history.shift();
        if (status === 'critical') this._consecutiveCritical++;
        else this._consecutiveCritical = 0;
        return result;
    }
    getConsecutiveCritical() { return this._consecutiveCritical; }
    getTrend() {
        if (this.history.length < 5) return 'stable';
        const recent = this.history.slice(-5);
        const first = recent[0].pressure;
        const last = recent[recent.length - 1].pressure;
        if (last > first + 0.05) return 'rising';
        if (last < first - 0.05) return 'falling';
        return 'stable';
    }
}

// ============================================================
// BIOGRAPHICAL REPLAYER
// ============================================================
class BiographicalReplayer {
    constructor(substrate) {
        this.substrate = substrate;
        this.patterns = [];
    }
    getRecentPatterns(input) {
        const memory = systemCore.modules.get('memory');
        if (!memory) return [];
        const memState = memory.getState?.();
        if (!memState) return [];
        const recent = memory.memories?.episodica?.slice(-10) || [];
        const patterns = [];
        for (const m of recent) {
            const neurons = this._memoryToPattern(m);
            if (neurons.length > 0) {
                patterns.push({
                    source: m.contenido?.substring(0, 50) || 'unknown',
                    neurons, importancia: m.importancia || 0.5,
                    emocion: m.emocion_asociada || m.contexto?.emotional?.emotion || 'neutral',
                });
            }
        }
        return patterns.sort((a, b) => b.importancia - a.importancia);
    }
    _memoryToPattern(memory) {
        const hippo = this.substrate.populations.get('hippocampus_ca1');
        if (!hippo) return [];
        const content = String(memory.contenido || '');
        const neurons = [];
        const count = Math.min(30, Math.floor(hippo.count * 0.02 * (memory.fuerza || 0.5)));
        let hash = 0;
        for (let i = 0; i < content.length; i++) {
            hash = ((hash << 5) - hash) + content.charCodeAt(i);
            hash |= 0;
        }
        for (let i = 0; i < count; i++) {
            const idx = hippo.start + Math.abs((hash + i * 7919)) % hippo.count;
            if (this.substrate.alive[idx]) neurons.push(idx);
        }
        return neurons;
    }
    replay(pattern) {
        const hippo = this.substrate.populations.get('hippocampus_ca1');
        const cortex = this.substrate.populations.get('cortex_l23');
        if (!hippo || !cortex) return;
        for (const idx of pattern.neurons) this.substrate.v[idx] = 30;
        for (let i = cortex.start; i < cortex.end; i++) {
            this.substrate.v[i] += 0.3 + Math.random() * 0.4;
        }
        systemCore.dispatchEvent('biographical_replay', {
            source: pattern.source, importance: pattern.importancia,
            emotion: pattern.emocion, at: Date.now(),
        });
    }
}

// ============================================================
// EMERGENT EMOTION DETECTOR
// ============================================================
class EmergentEmotionDetector {
    constructor(substrate) {
        this.substrate = substrate;
        this.patterns = {
            miedo: ['amygdala_la', 'amygdala_ce', 'brainstem_na'],
            ansiedad: ['amygdala_la', 'brainstem_na', 'interneurons_fs'],
            alegria: ['vta', 'striatum', 'cortex_l23'],
            tristeza: ['brainstem_5ht', 'cortex_l23'],
            calma: ['brainstem_5ht', 'interneurons_fs'],
            curiosidad: ['cortex_l23', 'hippocampus_ca1', 'vta'],
        };
        this.recent = [];
    }
    detect() {
        const activity = this.substrate.activity;
        const emergent = [];
        for (const [emotion, pops] of Object.entries(this.patterns)) {
            let total = 0, n = 0;
            for (const p of pops) {
                const act = activity.get(p);
                if (act) { total += act.rateEMA; n++; }
            }
            const avg = n > 0 ? total / n : 0;
            if (avg > 0.05) {
                emergent.push({ emotion, intensity: +avg.toFixed(4), source: 'neural_emergence' });
            }
        }
        this.recent = emergent.sort((a, b) => b.intensity - a.intensity);
        return this.recent;
    }
    getTop() { return this.recent[0] || null; }
    getRecent(limit = 5) { return this.recent.slice(0, limit); }
}

// ============================================================
// BEHAVIORAL READOUT
// ============================================================
class BehavioralReadout {
    constructor(substrate) {
        this.substrate = substrate;
        this._cache = {};
        this._cacheAt = 0;
        this._lastEmitAt = 0;
        this._history = {};
        this.maxHistory = 20;
    }

    get intervalMs() { return tuning('neural.behavioralReadout.intervalMs', 250); }

    read() {
        const now = Date.now();
        if (now - this._cacheAt < this.intervalMs && Object.keys(this._cache).length > 0) {
            return this._cache;
        }
        this._cacheAt = now;

        if (!this.substrate) return this._cache;

        const cfg = tuning('neural.behavioralReadout.signals', {});
        const out = {};

        for (const [name, spec] of Object.entries(cfg)) {
            const act = this.substrate.activity.get(spec.population);
            if (!act) continue;

            let v = act.rateEMA;
            const norm = 1 / 0.1;
            v = Math.min(1, v * norm);

            if (spec.mapping === 'inverse') v = 1 - v;

            out[name] = +v.toFixed(4);

            if (!this._history[name]) this._history[name] = [];
            this._history[name].push(v);
            if (this._history[name].length > this.maxHistory) this._history[name].shift();
        }

        this._cache = out;

        if (now - this._lastEmitAt > 2000 && Object.keys(out).length > 0) {
            this._lastEmitAt = now;
            try {
                systemCore.dispatchEvent('neural_behavioral_signal', {
                    signals: out, at: now,
                });
            } catch (_) {}
        }

        return out;
    }

    getSignal(name) {
        const signals = this.read();
        return signals[name] ?? null;
    }

    getTrend(name) {
        const arr = this._history[name];
        if (!arr || arr.length < 3) return 0;
        const recent = arr.slice(-3);
        return recent[2] - recent[0];
    }

    getStats() {
        const signals = this.read();
        const trends = {};
        for (const name of Object.keys(signals)) {
            trends[name] = +this.getTrend(name).toFixed(4);
        }
        return {
            signals, trends,
            updatedAt: this._cacheAt,
            intervalMs: this.intervalMs,
        };
    }

    reset() {
        this._cache = {};
        this._cacheAt = 0;
        this._lastEmitAt = 0;
        this._history = {};
    }
}

// ============================================================
// NEURAL ARCHITECT V4.1
// ============================================================
export class NeuralArchitect {
    constructor() {
        this.substrate = null;
        this.plan = null;
        this.scale = 1;
        this.scaleKey = 'small';
        this.built = false;

        // [V4.0] Referencia al controlador homeostático
        this.homeostatic = homeostaticController;

        this.state = {
            health: 1.0,
            meanSpikeRate: 0,
            excitationInhibitionBalance: 0.5,
            oscillationBand: 'alpha',
            silencedNeurons: 0,
            overactiveNeurons: 0,
            prunedNeurons: 0,
            grownNeurons: 0,
            replaysExecuted: 0,
            lastHomeostasisAt: 0,
            lastReplayAt: 0,
            lastPruningAt: 0,
            lastGrowthCheckAt: 0,
            growthSaturated: false,
            internalRescues: 0,
            noiseClamps: 0,
            uResets: 0,
            prunesWhileExited: 0,
            modulatorResetsApplied: 0,
            overactivePrunes: 0,
            // [V4.0] Diagnóstico homeostático
            homeostaticCorrectionsApplied: 0,
            homeostaticFailSafes: 0,
            // [V4.1] Diagnóstico por govern
            continuousECCorrectionsPerGovern: 0,
            asymptoticLastReason: null,
            stressDecayAppliedLastGovern: 0,
        };

        this.recentRates = [];
        this.recentBalance = [];

        this._pendingCurrents = new Map();
        this._lastModulatorUpdate = 0;
        this._modulatorUpdateIntervalMs = 100;

        this._emergencyModulatorUntil = 0;
        this._emergencyModulatorApplied = false;
        this.RESCUE_MODULATOR_DURATION_MS = 3000;

        this._replayQueue = [];
        this._replayActive = false;

        this._warmupUntil = 0;
        this._warmupCurrent = 0;

        this._lastLogAt = {
            homeostasis: 0, pruning: 0, growth: 0, replay: 0, basal: 0, warmup: 0,
            excitationRescue: 0, sleepEntry: 0, hypoexcitationRescue: 0,
        };

        this.config = {
            baseNeuronCount: 20000,
            scaleFactors: { micro: 0.25, small: 1, medium: 2.5, large: 6, xl: 12 },
            stpDecay: 0.01,
            homeostasisIntervalMs: 5000,
            pruningIntervalMs: 60000,
            growthCheckIntervalMs: 30000,
            replayIntervalMs: 120000,
            maxPruneRatio: 0.05,
            maxGrowCount: 500,
            maxGrowPerCycleMicro: 100,
            plasticityGlobal: 1.0,
        };

        this.healthTextureMapper = new HealthTextureMapper();
        this.resourceMonitor = new ResourceMonitor();
        this._biographicalReplayer = null;
        this._emergentEmotionDetector = null;
        this._healthTexture = null;

        this.behavioralReadout = null;

        this._sleepModeActive = false;
        this._sleepModeLastChange = 0;      // [FIX HISTÉRESIS]
        this._sleepModeIgnoredChanges = 0;  // [FIX HISTÉRESIS]
        this._sleepModeActivations = 0;
        this._sleepModeCycles = 0;
        this._ultradianPhase = Math.random() * Math.PI * 2;
        this._sleepModeSince = null;
        this._lastSleepState = null;
        this._sleepModulatorSkips = 0;

        this._excitationRescues = 0;
        this._lastExcitationRescueAt = 0;
        this._consecutiveHighExcitation = 0;

        this._hypoexcitationRescues = 0;
        this._lastHypoexcitationRescueAt = 0;
        this._consecutiveHypoexcitation = 0;
        this._hypoexcitationSkippedSafeBalance = 0;
        this._minimumExcitationSkippedHighBalance = 0;

        this._externalModulationHistory = [];

        this._affectiveCache = null;
        this._affectiveCacheAt = 0;
        this._affectiveCacheTtlMs = 100;

        this._sleepMetrics = {
            sleepBasalCurrentsSkipped: 0,
            sleepTargetedCurrentsApplied: 0,
            sleepHomeostasisBoosts: 0,
            sleepWatchdogRescues: 0,
            sleepModulatorForced: 0,
            sleepModulatorSkipped: 0,
            sleepWakeUps: 0,
            noiseAmpClampsApplied: 0,
            continuousEICorrections: 0,
            continuousEICorrectionTotal: 0,
            continuousECCooldownHits: 0,
            continuousECDeepSleepSkips: 0,
            continuousECWeightScales: 0,
            continuousECWeightTotal: 0,
            continuousECWakeCorrections: 0,
            continuousECSleepCorrections: 0,
            // [V4.0] Contadores de corrección asintótica
            asymptoticCorrections: 0,
            asymptoticDeadbandSkips: 0,
            asymptoticRecoverySkips: 0,
            asymptoticRecoveryModeEntrances: 0,
            asymptoticFailSafes: 0,
            // [V4.1] Correcciones en recovery parcial
            asymptoticRecoveryPartialCorrections: 0,
        };

        this._pendingWakeUp = false;
        this._pendingWakeupReason = null;

        this._continuousECCycleCount = 0;
        this._continuousECThisCycle = 0;

        this._lastSTDPSnapshot = {
            learningGate: 1.0,
            strengthened: 0,
            weakened: 0,
            stdp: null,
        };

        this._minimumExcitationApplied = 0;
        this._consecutiveMinimumExcitationCycles = 0;
        this._lastMinimumExcitationLogAt = 0;
    }

    initialize(characterConfig = {}) {
        const envBase = parseInt(process.env.NEURAL_BASE_NEURONS, 10);
        if (Number.isFinite(envBase) && envBase > 0) {
            this.config.baseNeuronCount = Math.min(envBase, 200000);
        }
        if (characterConfig.neuronCount) {
            this.config.baseNeuronCount = characterConfig.neuronCount;
        }
        this.config.plasticityGlobal = characterConfig.plasticity ?? 1.0;

        const envScale = String(process.env.NEURAL_SCALE || '').toLowerCase().trim();

        if (envScale === 'off' || envScale === 'disabled' || envScale === 'none' || envScale === '0') {
            console.warn('🧠 NeuralArchitect: sustrato DESACTIVADO por NEURAL_SCALE=off.');
            this.built = false;
            this.substrate = null;
            this.behavioralReadout = null;
            return false;
        }

        let scaleKey;
        if (envScale && this.config.scaleFactors[envScale] !== undefined) scaleKey = envScale;
        else if (characterConfig.neuronScale && this.config.scaleFactors[characterConfig.neuronScale] !== undefined) {
            scaleKey = characterConfig.neuronScale;
        } else {
            const genotipo = characterConfig.genotipo || 'humano';
            const scaleMap = {
                humano: 'small', resiliente: 'small', vulnerable: 'micro',
                audaz: 'small', intelectual: 'medium', social: 'small'
            };
            scaleKey = scaleMap[genotipo] || 'small';
        }
        this.scale = this.config.scaleFactors[scaleKey] || 1;
        this.scaleKey = scaleKey;

        const totalNeurons = Math.round(this.config.baseNeuronCount * this.scale);
        const maxSynapses = Math.round(totalNeurons * 500 * this.scale);
        const cappedSynapses = Math.min(maxSynapses, 50000000);
        const estimatedMB = ((totalNeurons * 60) + (cappedSynapses * 18 * 1.1)) / (1024 * 1024);

        console.log(`🧠 NeuralArchitect V4.1: construyendo sustrato "${scaleKey}"`);
        console.log(`   · Neuronas:      ${totalNeurons.toLocaleString()}`);
        console.log(`   · Sinapsis máx:  ${cappedSynapses.toLocaleString()}`);
        console.log(`   · RAM estimada:  ~${estimatedMB.toFixed(1)} MB`);

        try {
            this.substrate = new NeuralSubstrate({
                maxNeurons: totalNeurons,
                maxSynapses: cappedSynapses,
            });
        } catch (err) {
            console.error(`❌ No se pudo crear NeuralSubstrate: ${err.message}`);
            this.substrate = null;
            this.built = false;
            return false;
        }

        const t0 = Date.now();
        try { this._buildArchitecture(); }
        catch (err) {
            console.error(`❌ Error en _buildArchitecture: ${err.message}`);
            this.substrate = null;
            this.built = false;
            return false;
        }
        const elapsed = Date.now() - t0;

        this._biographicalReplayer = new BiographicalReplayer(this.substrate);
        this._emergentEmotionDetector = new EmergentEmotionDetector(this.substrate);
        this.behavioralReadout = new BehavioralReadout(this.substrate);

        const warmupDurationMs = tuning('neural.warmupDurationMs', {})[scaleKey] || 0;
        const warmupCurrent = tuning('neural.warmupCurrent', {})[scaleKey] || 0;

        if (warmupDurationMs > 0 && warmupCurrent > 0) {
            this._warmupUntil = Date.now() + warmupDurationMs;
            this._warmupCurrent = warmupCurrent;
            console.log(`   · Warmup activo ${(warmupDurationMs / 1000).toFixed(1)}s con corriente ${warmupCurrent}`);
        }

        this.built = true;

        // [V4.0] Inicializar el controlador homeostático cuando el
        // sustrato está listo.
        try {
            this.homeostatic.initialize();
        } catch (err) {
            console.warn(`⚠️ HomeostaticController.initialize falló: ${err.message}`);
        }

        console.log(`🧠 NeuralArchitect V4.1: ${this.substrate.nNeurons} neuronas, ${this.substrate.nSynapses} sinapsis (${elapsed}ms)`);
        return true;
    }

    _selectPlan() {
        if (this.scaleKey === 'micro') return ARCHITECTURE_PLANS.micro;
        return ARCHITECTURE_PLANS.cortex;
    }

    _buildArchitecture() {
        const plan = this._selectPlan();
        const totalNeurons = this.substrate.maxNeurons;

        const originalMaxSynapses = this.substrate.maxSynapses;
        const recurrenceReserve = tuning('neural.recurrenceReserve', {})[this.scaleKey] ?? 0.15;
        const projectionCap = Math.floor(originalMaxSynapses * (1 - recurrenceReserve));

        console.log(`   · Cap total:        ${originalMaxSynapses.toLocaleString()}`);
        console.log(`   · Cap proyecciones: ${projectionCap.toLocaleString()}`);
        this.substrate.maxSynapses = projectionCap;

        const tPop0 = Date.now();
        // [FIX-PROPORTIONS] Normalizar proporciones para no exceder maxNeurons
        const sumProp = plan.populations.reduce((s, p) => s + p.proportion, 0);
        const normFactor = sumProp > 1 ? 1 / sumProp : 1;
        if (sumProp > 1) {
            console.log(`   · Proporciones suman ${sumProp.toFixed(3)} · normalizando ×${normFactor.toFixed(3)}`);
        }
        for (const popSpec of plan.populations) {
            const count = Math.max(10, Math.round(totalNeurons * popSpec.proportion * normFactor));
            const created = this.substrate.createPopulation(popSpec.name, count, popSpec.type, popSpec.targetMods);
            if (!created) {
                console.warn(`   ⚠️ Población ${popSpec.name} NO creada (sin espacio)`);
            }
        }
        const realCount = this.substrate.populations.size;
        console.log(`   ✓ ${realCount}/${plan.populations.length} poblaciones creadas (${this.substrate.nNeurons} neuronas, ${Date.now() - tPop0}ms)`);
        try { languageNeuralBridge.attach(this.substrate, this); } catch (e) { console.warn('[LangNeural] attach falló:', e.message); }

        // [FIX-PROPORCIONAL] Reparto proporcional de sinapsis
        const _validP = plan.projections.filter(p =>
            this.substrate.populations.has(p.from) && this.substrate.populations.has(p.to)
        );
        const _demand = (p) => {
            const s = this.substrate.populations.get(p.from);
            const d = this.substrate.populations.get(p.to);
            return Math.floor((s.end - s.start) * (d.end - d.start) * p.prob);
        };
        const _totalDemand = _validP.reduce((a, p) => a + _demand(p), 0);
        const projFactor = _totalDemand > projectionCap ? projectionCap / _totalDemand : 1.0;
        console.log(`   · Demanda proyectada: ${_totalDemand.toLocaleString()} · factor reparto: ${projFactor.toFixed(4)}`);

        let totalCreated = 0;
        let projIndex = 0;
        const totalProj = plan.projections.length;
        for (const proj of plan.projections) {
            projIndex++;
            const srcPop = this.substrate.populations.get(proj.from);
            const dstPop = this.substrate.populations.get(proj.to);
            if (!srcPop || !dstPop) { console.warn(`   ⚠️ Proyección ${proj.from}→${proj.to} saltada`); continue; }

            const created = this.substrate.createSynapsesBulk({
                srcRange: [srcPop.start, srcPop.end],
                dstRange: [dstPop.start, dstPop.end],
                probability: proj.prob * projFactor,
                weightRange: proj.weightRange,
                delayRange: proj.delayRange
            });
            totalCreated += created;

            if (projIndex % 10 === 0 || projIndex === totalProj) {
                console.log(`   ✓ ${projIndex}/${totalProj} proyecciones (${totalCreated.toLocaleString()} sinapsis)`);
            }
        }

        this.substrate.maxSynapses = originalMaxSynapses;

        let localCreated = 0;
        const localProb = tuning('neural.localRecurrenceProb', {})[this.scaleKey] ?? 0.02;
        for (const [, pop] of this.substrate.populations) {
            if (pop.inhibitory) continue;
            const created = this.substrate.createSynapsesBulk({
                srcRange: [pop.start, pop.end],
                dstRange: [pop.start, pop.end],
                probability: localProb,
                weightRange: [0.2, 0.5],
                delayRange: [2, 6]
            });
            localCreated += created;
        }
        console.log(`   ✓ Recurrencia local (${localCreated.toLocaleString()} sinapsis, prob=${localProb})`);

        this.plan = plan;
        return totalCreated + localCreated;
    }

    setSleepMode(active) {
        if (!this.built || !this.substrate) return;

        // [FIX HISTÉRESIS] Evitar oscilación sleep↔wake por eventos
        // demasiado frecuentes. Mínimo 30s entre cambios de estado.
        const SLEEP_MIN_COOLDOWN_MS = 30000;
        const now = Date.now();
        const sinceLastChange = now - (this._sleepModeLastChange || 0);

        if (sinceLastChange < SLEEP_MIN_COOLDOWN_MS) {
            // Ignorar cambio, pero loguear para diagnóstico
            this._sleepModeIgnoredChanges = (this._sleepModeIgnoredChanges || 0) + 1;
            if (this._sleepModeIgnoredChanges % 10 === 1) {
                console.log(
                    `⏸️ NeuralArchitect: cambio sueño IGNORADO ` +
                    `(pedido: ${active}, actual: ${this._sleepModeActive}, ` +
                    `faltan ${((SLEEP_MIN_COOLDOWN_MS - sinceLastChange) / 1000).toFixed(1)}s, ` +
                    `ignorados: ${this._sleepModeIgnoredChanges})`
                );
            }
            return;
        }

        const wasActive = this._sleepModeActive;
        // Solo contar cooldown si hay cambio real de estado
        if (!!active !== wasActive) {
            this._sleepModeLastChange = now;
        }
        this._sleepModeActive = !!active;

        try {
            this.substrate.setSleepMode(this._sleepModeActive);
        } catch (_) {}

        if (this._sleepModeActive && !wasActive) {
            this._sleepModeActivations++;
            this._sleepModeSince = Date.now();
            this._lastSleepState = null;

            this._applySleepModeModulators();

            this._throttledLog('sleepEntry',
                `😴 NeuralArchitect: modo sueño ACTIVADO (${this._sleepModeActivations}ª vez, ` +
                `balance actual ${this.state.excitationInhibitionBalance.toFixed(3)}, ` +
                `target dinámico ${this.homeostatic.getDynamicTarget({ isSleeping: true }).toFixed(3)})`);

        } else if (!this._sleepModeActive && wasActive) {
            const duration = Date.now() - (this._sleepModeSince || Date.now());
            console.log(`☀️ NeuralArchitect: modo sueño DESACTIVADO (duró ${(duration / 1000).toFixed(1)}s)`);
            this._sleepModeSince = null;
            this._lastSleepState = null;

            this.wakeUpPending('setSleepMode_false');
        }
    }

    wakeUpPending(reason = 'external_forced') {
        if (!this.built || !this.substrate) return false;

        if (this._sleepModeActive) {
            this._sleepModeActive = false;
            this._sleepModeSince = null;
            this._lastSleepState = null;
            try { this.substrate.setSleepMode(false); } catch (_) {}
        }

        this._pendingCurrents.clear();
        this._emergencyModulatorApplied = false;
        this._emergencyModulatorUntil = 0;

        this._pendingWakeUp = false;
        this._pendingWakeupReason = null;
        this._sleepMetrics.sleepWakeUps++;

        try {
            for (const [popName, pop] of this.substrate.populations) {
                if (pop.inhibitory) continue;
                const current = -1.5;
                for (let i = pop.start; i < pop.end; i++) {
                    if (!this.substrate.alive[i]) continue;
                    this.substrate.v[i] += current;
                    if (this.substrate.v[i] < -90) this.substrate.v[i] = -90;
                }
            }
            for (const popName of ['interneurons_fs', 'interneurons_lts', 'thalamus_re']) {
                const pop = this.substrate.populations.get(popName);
                if (!pop) continue;
                for (let i = pop.start; i < pop.end; i++) {
                    if (!this.substrate.alive[i]) continue;
                    this.substrate.v[i] += 3.0;
                }
            }
            this.substrate.setModulators({
                dopamina: 0.30,
                serotonina: 0.50,
                noradrenalina: 0.30,
                acetilcolina: 0.40,
                gaba: 0.55,
                glutamato: 0.45,
                cortisol: 0.20,
                oxitocina: 0.35,
                endorfinas: 0.35,
                adrenalina: 0.10,
            });
        } catch (_) {}

        console.log(
            `☀️ NeuralArchitect: wake-up forzado (${reason}, ` +
            `balance=${this.state.excitationInhibitionBalance.toFixed(3)})`
        );
        return true;
    }

    _applySleepModeModulators() {
        if (!this.substrate) return;
        try {
            const current = this.substrate.modulators || {};
            const currentGaba = current.gaba ?? 0.5;
            const currentGlut = current.glutamato ?? 0.5;
            const currentDopa = current.dopamina ?? 0.5;
            const currentNA = current.noradrenalina ?? 0.3;
            const currentACh = current.acetilcolina ?? 0.4;

            const isAlreadyInhibited =
                currentGaba > SLEEP_MODULATOR_ALREADY_INHIBITED_GABA ||
                currentGlut < SLEEP_MODULATOR_ALREADY_INHIBITED_GLUT;

            let targetGaba, targetGlut, targetDopa;

            if (isAlreadyInhibited) {
                targetGaba = Math.min(currentGaba, SLEEP_MODULATOR_TARGET_GABA_MAX);
                targetGlut = Math.max(currentGlut, SLEEP_MODULATOR_TARGET_GLUT_MIN);
                targetDopa = Math.max(currentDopa, SLEEP_MODULATOR_TARGET_DOPA_MIN);
                this._sleepModulatorSkips++;
                this._sleepMetrics.sleepModulatorSkipped++;
            } else {
                targetGaba = Math.min(SLEEP_MODULATOR_TARGET_GABA_MAX, currentGaba + 0.15);
                targetGlut = Math.max(SLEEP_MODULATOR_TARGET_GLUT_MIN, currentGlut - 0.10);
                targetDopa = Math.max(SLEEP_MODULATOR_TARGET_DOPA_MIN, currentDopa - 0.05);
            }

            this.substrate.setModulators({
                dopamina: targetDopa,
                serotonina: 0.55,
                noradrenalina: Math.max(0.10, currentNA),
                acetilcolina: Math.max(0.15, currentACh),
                gaba: targetGaba,
                glutamato: targetGlut,
                cortisol: 0.10,
                oxitocina: 0.45,
                endorfinas: 0.55,
                adrenalina: 0.01,
            });
            this._sleepMetrics.sleepModulatorForced++;

            if (typeof this.substrate._computeNoiseParams === 'function') {
                try {
                    const params = this.substrate._computeNoiseParams();
                    if (params.noiseAmp > SLEEP_NOISE_AMP_CLAMP) {
                        this._sleepMetrics.noiseAmpClampsApplied++;
                    }
                } catch (_) {}
            }
        } catch (_) {}
    }

    _injectSleepCurrents(sleep) {
        const state = sleep?.estado || 'dormido';

        if (state === 'sueño_profundo') {
            this._addCurrent('interneurons_fs', +2.0);
            this._addCurrent('interneurons_lts', +1.5);
            this._addCurrent('thalamus_re', +1.5);

            this._addCurrent('cortex_l23', -0.5);
            this._addCurrent('cortex_l5', -0.5);
            this._addCurrent('cortex_l6', -0.3);
            this._addCurrent('hippocampus_ca1', -0.3);
            this._addCurrent('hippocampus_ca3', -0.3);
            this._addCurrent('hippocampus_dg', -0.2);

            this._addCurrent('striatum', -0.3);
            this._addCurrent('motor_cortex', -0.3);
            this._addCurrent('amygdala_la', -0.2);
            this._addCurrent('amygdala_ce', -0.2);

            this._sleepMetrics.sleepTargetedCurrentsApplied += 11;

        } else if (state === 'sueño_rem') {
            this._addCurrent('hippocampus_ca1', +1.5);
            this._addCurrent('hippocampus_ca3', +1.0);
            this._addCurrent('cortex_l23', +0.5);

            this._addCurrent('cortex_l5', -0.5);
            this._addCurrent('interneurons_fs', +1.0);

            this._addCurrent('motor_cortex', -1.5);
            this._addCurrent('cerebellum', -1.0);

            this._sleepMetrics.sleepTargetedCurrentsApplied += 7;

        } else {
            this._addCurrent('cortex_l23', -1.5);
            this._addCurrent('cortex_l5', -1.5);
            this._addCurrent('cortex_l6', -0.8);
            this._addCurrent('hippocampus_ca1', -0.8);
            this._addCurrent('hippocampus_ca3', -0.6);
            this._addCurrent('striatum', -0.8);
            this._addCurrent('motor_cortex', -0.6);

            this._addCurrent('interneurons_fs', +2.5);
            this._addCurrent('interneurons_lts', +1.5);
            this._addCurrent('thalamus_re', +1.0);

            this._sleepMetrics.sleepTargetedCurrentsApplied += 10;
        }
    }

    // ============================================================
    // [V4.1] CORRECCIÓN E/I ASINTÓTICA — FIX DE SIGNO + 3×/GOVERN
    // ============================================================
    // V4.0: una sola llamada después del tick loop. La corrección
    // de ~1 mV se disipaba en 1-2 ticks del sustrato (dV≈-3mV/tick
    // desde -60mV). Efecto neto: casi nulo.
    //
    // V4.1:
    //   · Se llama DENTRO del tick loop, hasta
    //     CONTINUOUS_EC_MAX_PER_CYCLE (3) veces por govern.
    //   · La magnitud de cada llamada es
    //     correction.magnitude / CONTINUOUS_EC_MAX_PER_CYCLE,
    //     así que la corrección TOTAL por govern es idéntica.
    //   · `inhDelta` tiene signo OPUESTO a `excDelta` (fix crítico):
    //     direction=-1 → excitatorias bajan, inhibitorias SUBEN.
    //     direction=+1 → excitatorias suben, inhibitorias BAJAN.
    //     Mismo patrón que _applyHyperexcitationRescue del sustrato.
    // ============================================================
    _applyContinuousEICorrection() {
        if (!this.substrate) return;

        if (this._continuousECThisCycle >= CONTINUOUS_EC_MAX_PER_CYCLE) {
            this._sleepMetrics.continuousECCooldownHits++;
            return;
        }

        const balance = this.substrate._cachedEIBalance;
        if (!Number.isFinite(balance)) return;

        const isDeepSleep = this._lastSleepState === 'sueño_profundo';
        const isSleep = this._sleepModeActive;

        // 1. Target dinámico
        const target = this.homeostatic.getDynamicTarget({
            isSleeping: isSleep,
            isDeepSleep,
        });

        // 2. Magnitud asintótica
        const correction = this.homeostatic.computeAsymptoticCorrection({
            currentBalance: balance,
            target,
            isSleeping: isSleep,
        });

        this.state.asymptoticLastReason = correction.reason;

        if (correction.magnitude <= 0) {
            if (correction.reason === 'deadband') {
                this._sleepMetrics.asymptoticDeadbandSkips++;
            } else if (correction.reason === 'recovery') {
                // Legacy: V1.0 skipeaba en recovery. V1.1 usa 'recovery_partial'.
                this._sleepMetrics.asymptoticRecoverySkips++;
            }
            return;
        }

        if (correction.reason === 'recovery_partial') {
            this._sleepMetrics.asymptoticRecoveryPartialCorrections++;
        }

        // 3. Magnitud POR LLAMADA (dividida entre 3 para compensar
        //    las 3 llamadas por govern).
        const magPerCall = correction.magnitude / CONTINUOUS_EC_MAX_PER_CYCLE;

        // ============================================================
        // [FIX CRÍTICO V4.1] SIGNO DE inhDelta
        // ============================================================
        // Antes: const inhDelta = correction.direction * mag * 0.5;
        //   Con direction=-1: excitatorias bajan (correcto),
        //   inhibitorias TAMBIÉN bajan (INCORRECTO — perpetúa el
        //   desequilibrio). Atractor estable en deviación ~0.30.
        //
        // Ahora: const inhDelta = -correction.direction * mag * 0.5;
        //   Con direction=-1: excitatorias bajan, inhibitorias
        //   SUBEN. El ratio E/I converge al target.
        //   Con direction=+1: excitatorias suben, inhibitorias
        //   BAJAN. Simétrico y correcto.
        // ============================================================
        const excDelta = correction.direction * magPerCall;
        const inhDelta = -correction.direction * magPerCall * 0.5;

        const v = this.substrate.v;
        const alive = this.substrate.alive;
        const n = this.substrate.nNeurons;

        let modified = 0;
        try {
            for (let i = 0; i < n; i++) {
                if (!alive[i]) continue;
                if (this.substrate.isInhibitory[i] === 1) {
                    v[i] += inhDelta;
                } else {
                    v[i] += excDelta;
                }
                if (v[i] < -100) v[i] = -100;
                else if (v[i] > 40) v[i] = 40;
                modified++;
            }
        } catch (_) {
            return;
        }

        // 4. Contadores
        this._sleepMetrics.continuousEICorrections++;
        this._sleepMetrics.continuousEICorrectionTotal += magPerCall;
        this._sleepMetrics.asymptoticCorrections++;
        this._continuousECThisCycle++;
        this.state.continuousECCorrectionsPerGovern = this._continuousECThisCycle;

        if (isSleep) {
            this._sleepMetrics.continuousECSleepCorrections++;
        } else {
            this._sleepMetrics.continuousECWakeCorrections++;
        }

        this.state.homeostaticCorrectionsApplied++;

        // 5. Weight scaling (se conserva de V3.9, solo cuando la
        //    corrección es de reducción). Frecuencia ajustada para
        //    compensar las 3× llamadas: cada
        //    CONTINUOUS_EC_WEIGHT_SCALE_INTERVAL * CONTINUOUS_EC_MAX_PER_CYCLE
        //    correcciones = cada ~20 governs (igual que V4.0).
        this._continuousECCycleCount++;
        const weightScaleEvery =
            CONTINUOUS_EC_WEIGHT_SCALE_INTERVAL * CONTINUOUS_EC_MAX_PER_CYCLE;
        if (correction.direction === -1 &&
            this._continuousECCycleCount % weightScaleEvery === 0) {
            const weightScale = Math.max(
                CONTINUOUS_EC_WEIGHT_FLOOR,
                1 - correction.magnitude * 0.02
            );

            const excitatoryWeights = [];
            try {
                for (let k = 0; k < this.substrate.nSynapses; k++) {
                    if (this.substrate.synIsInhib[k] === 0) {
                        excitatoryWeights.push({
                            idx: k,
                            w: Math.abs(this.substrate.synWeight[k]),
                        });
                    }
                }
            } catch (_) {
                return;
            }

            if (excitatoryWeights.length > 0) {
                excitatoryWeights.sort((a, b) => b.w - a.w);
                const topCount = Math.max(1, Math.floor(excitatoryWeights.length * CONTINUOUS_EC_PERCENTILE));

                let scaled = 0;
                for (let i = 0; i < topCount; i++) {
                    const { idx } = excitatoryWeights[i];
                    this.substrate.synWeight[idx] *= weightScale;
                    scaled++;
                }

                this._sleepMetrics.continuousECWeightScales++;
                this._sleepMetrics.continuousECWeightTotal += scaled;

                if (this._sleepMetrics.continuousECWeightScales % 50 === 0) {
                    console.log(
                        `⚖️ NeuralArchitect: peso-EC #${this._sleepMetrics.continuousECWeightScales} ` +
                        `(scaled=${scaled}, weightScale=${weightScale.toFixed(3)}, ` +
                        `deviation=${correction.deviation.toFixed(3)}, target=${target.toFixed(3)}, ` +
                        `mode=${isSleep ? 'sleep' : 'wake'})`
                    );
                }
            }
        }

        // 6. Log periódico (incluye reason y recoveryCorrections)
        if (this._sleepMetrics.asymptoticCorrections % 500 === 0) {
            const hState = this.homeostatic.getState();
            console.log(
                `🌬️ NeuralArchitect: asymptotic correction #${this._sleepMetrics.asymptoticCorrections} ` +
                `(balance=${balance.toFixed(3)}, target=${target.toFixed(3)}, ` +
                `mag=${correction.magnitude.toFixed(3)}, reason=${correction.reason}, ` +
                `stress=${hState.stress.toFixed(2)}, ` +
                `recovery=${hState.isInRecoveryMode ? 'ON' : 'off'}, ` +
                `recoveryCorrections=${hState.recoveryCorrections}, ` +
                `mode=${isSleep ? 'sleep' : 'wake'})`
            );
        }
    }

    govern(input, dtMs = 20) {
        if (!this.built || !this.substrate) return null;

        let safeDtMs = dtMs;
        if (typeof safeDtMs !== 'number' || !Number.isFinite(safeDtMs) || safeDtMs <= 0) {
            safeDtMs = 20;
        } else if (safeDtMs < 10) {
            safeDtMs = safeDtMs * 1000;
        }
        safeDtMs = Math.max(20, Math.min(2000, safeDtMs));

        // ============================================================
        // [NEUROSCIENCE V8.0] Motores neurobiológicos por tick
        // ============================================================
        // 1. Pacemakers intrínsecos disparan (VTA, rafe, LC)
        // 2. Cada spike libera NT (modulado por autorreceptores)
        // 3. Cinética: recaptación + metabolismo + desensibilización
        // 4. Sincronizar resultado con BiochemicalSystem
        // Refs: Grace 1991, Jacobs & Azmitia 1992, Torres 2003
        try {
            const sc = (typeof systemCore !== 'undefined' && systemCore)
                       || globalThis.systemCore
                       || globalThis.__cerebroSystemCore;
            const pacemaker = sc?.modules?.get?.('pacemaker');
            const kinetics  = sc?.modules?.get?.('ntKinetics');
            const dtSec = safeDtMs / 1000;

            if (pacemaker && kinetics) {
                const spikes = pacemaker.update(dtSec);
                for (const [nt, n] of Object.entries(spikes)) {
                    if (n > 0) kinetics.applyRelease(nt, n * 0.5);
                }
                kinetics.update(dtSec);

                const bio = sc.modules.get('biochemical');
                if (bio?.setFromKinetics) {
                    bio.setFromKinetics(kinetics.snapshot());
                }
            }
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                try { systemCore.logSystem(`⚠️ NTKinetics tick: ${err.message}`, 'warning'); } catch (_) {}
            }
        }

        // [NEUROSCIENCE V8.0] Homeostasis lenta: synaptic scaling (Turrigiano 2008)
        try {
            this._applyHomeostaticScaling(safeDtMs / 1000, this._sleepModeActive === true);
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                try { systemCore.logSystem(`⚠️ Homeostatic scaling: ${err.message}`, 'warning'); } catch (_) {}
            }
        }

        if (this._pendingWakeUp) {
            this.wakeUpPending(this._pendingWakeupReason || 'pending_auto');
        }

        if (this._sleepModeActive) {
            this._sleepModeCycles++;
            // [FIX] Desactivado: aplicar moduladores SOLO en transición (línea 957).
        // Antes se re-aplicaba en cada govern() → anulaba el rescate del sustrato
        // → ciclo silencio/rescate cada ~120 ticks. Ver _applySleepModeModulators.
        /* this._applySleepModeModulators(); */;

            // FIX V5.2: respetar maxCyclesBeforeWake / duracion maxima de sueno
            const _maxCycles = tuning('sleepSystem.maxCyclesBeforeWake', 5);
            const _cycleSec  = tuning('sleepSystem.cycleDurationSec', 5400);
            const _sleepMs   = this._sleepModeSince ? (Date.now() - this._sleepModeSince) : 0;
            const _maxSleepMs = _cycleSec * 1000 * _maxCycles;
            const _maxCyclesTicks = _maxCycles * 1000;
            const _exceededTime   = _sleepMs >= _maxSleepMs;
            const _exceededCycles = this._sleepModeCycles >= _maxCyclesTicks;
            if (_exceededTime || _exceededCycles) {
                this.wakeUpPending(_exceededTime ? 'max_sleep_duration' : 'max_sleep_cycles');
                this._sleepModeCycles = 0;
            }
        } else {
            this._updateModulators(input);
        }

        this._continuousECThisCycle = 0;
        this.state.continuousECCorrectionsPerGovern = 0;

        this._injectExternalCurrents(input);
        this._adaptToResourcePressure(input);

        const maxTicks = tuning('neural.maxTicksPerGovern', {})[this.scaleKey] ?? 30;
        const rawTicks = Math.max(1, Math.round(safeDtMs / this.substrate.dt));
        const ticks = Math.min(maxTicks, rawTicks);

        // ============================================================
        // [V4.1] CORRECCIÓN DENTRO DEL LOOP
        // ============================================================
        // Antes (V4.0): un solo step()×ticks seguido de UNA
        // corrección. La corrección se disipaba en 1-2 ticks.
        // Ahora: step() + corrección por tick, hasta 3 correcciones
        // por govern. Cada corrección aplica mag/3, así que la
        // corrección TOTAL por govern es la misma, pero distribuida
        // a lo largo de los 30 ticks del govern.
        // ============================================================
        let _langBufConsumed = false;
        // [TICKS-FIX] Preparar corrientes de fondo para TODOS los ticks
        // (no solo el 0), así el sustrato no cae a theta por falta de input.
        const nNeurons = this.substrate.nNeurons || 29998;
        const BG_NOISE_AMP = 0.02;  // 2% del threshold típico
        const BG_NOISE_PCT = 0.05;  // 5% de neuronas por tick
        for (let t = 0; t < ticks; t++) {
            let _inject = null;
            if (t === 0 && languageNeuralBridge.isAttached) {
                _inject = languageNeuralBridge.flush();
                _langBufConsumed = true;
            }
            // [TICKS-FIX] Si no hay input específico, inyectar ruido de fondo
            if (!_inject || (_inject instanceof Float32Array && _inject.every(v => v === 0))) {
                _inject = new Float32Array(nNeurons);
                const nNoise = Math.floor(nNeurons * BG_NOISE_PCT);
                for (let k = 0; k < nNoise; k++) {
                    const idx = (Math.random() * nNeurons) | 0;
                    _inject[idx] = (Math.random() - 0.5) * 2 * BG_NOISE_AMP;
                }
            }
            this.substrate.step(null, _inject);
            this._applyContinuousEICorrection();
        }
        if (_langBufConsumed && languageNeuralBridge.isAttached) {
            const _decoded = languageNeuralBridge.decodeFromSpikes();
            if (_decoded) {
                try {
                    systemCore.dispatchEvent?.('language_decoded_from_spikes', _decoded);
                } catch (_) {}
            }
        }

        // [V4.1] Stress decay desacoplado del ciclo de corrección.
        // Garantiza que el estrés decaiga aunque estemos en
        // recovery mode sin correcciones activas.
        this.homeostatic.tickStress();

        // [V4.1] Evaluación de sensación UNA VEZ por govern,
        // después del tickStress, para que refleje el estrés
        // actualizado.
        try {
            const balanceAfter = this.substrate._cachedEIBalance;
            const targetAfter = this.homeostatic.getDynamicTarget({
                isSleeping: this._sleepModeActive,
                isDeepSleep: this._lastSleepState === 'sueño_profundo',
            });
            this.homeostatic.evaluateSensation({
                currentBalance: balanceAfter,
                target: targetAfter,
            });
        } catch (_) {}

        this._updateAggregateState(input);
        this._excitationWatchdog();
        this._maybeRunHomeostasis(input);
        this._maybePrune(input);
        this._maybeGrow(input);
        this._maybeReplay(input);

        this._affectiveCacheAt = 0;

        let emergentEmotions = null;
        if (this._emergentEmotionDetector) {
            emergentEmotions = this._emergentEmotionDetector.detect();
            const top = this._emergentEmotionDetector.getTop();
            if (top && top.intensity > 0.1 && Math.random() < 0.05 && !this._sleepModeActive) {
                systemCore.dispatchEvent('emergent_emotion', {
                    emotion: top.emotion, intensity: top.intensity, at: Date.now(),
                });
            }
        }

        if (this.behavioralReadout) {
            try { this.behavioralReadout.read(); } catch (_) {}
        }

        return {
            activity: this.substrate.getAllActivity(),
            state: this.getState(),
            emergentEmotions,
            safeDtMs,
            ticks,
        };
    }

    // ============================================================
    // [V4.0] WATCHDOG DE EXCITACIÓN — DEGRADADO A FAIL-SAFE
    // ============================================================
    // Antes: disparaba rescate brusco al cruzar 0.85 (o 0.65 en sueño).
    // Ahora: solo dispara si homeostatic.isFailSafe() retorna true.
    // V1.1 de isFailSafe tiene DOS condiciones:
    //   · primaria:   deviation > 0.35 AND stress > 0.80
    //   · secundaria: deviation > 0.25 AND stress > 0.90
    // La secundaria atrapa el estado "acelerado" (dev ~0.30) con
    // estrés extremo, que antes quedaba fuera del fail-safe.
    //
    // La corrección asintótica (_applyContinuousEICorrection) ya
    // maneja las desviaciones moderadas (3× por govern, sign fix).
    // El watchdog solo actúa en fallos francos donde la corrección
    // continua no está resolviendo.
    // ============================================================
    _excitationWatchdog() {
        const balance = this.state.excitationInhibitionBalance;
        const meanRate = this.state.meanSpikeRate;

        const target = this.homeostatic.getDynamicTarget({
            isSleeping: this._sleepModeActive,
            isDeepSleep: this._lastSleepState === 'sueño_profundo',
        });

        // ============================================================
        // Rama HIPO: solo si estamos fuera de recovery mode Y en
        // fallo franco (balance < 0.10 o rate < 0.0001 sostenido).
        // ============================================================
        const inRecovery = this.homeostatic.isInRecoveryMode();

        if (!inRecovery) {
            const hypoBalance = balance < HYPOEXCITATION_FAILSAFE_THRESHOLD;
            const hypoRate = meanRate < HYPOEXCITATION_FAILSAFE_RATE &&
                             balance < HYPOEXCITATION_SAFE_BALANCE_MAX;

            if (hypoBalance || hypoRate) {
                this._handleHypoexcitationRescue(balance, meanRate);
                return;
            }
        }

        // ============================================================
        // Rama HIPER: SOLO fail-safe (deviation > 0.35 AND stress > 0.80,
        // o deviation > 0.25 AND stress > 0.90)
        // ============================================================
        if (!this.homeostatic.isFailSafe(balance, target)) {
            // No hay fail-safe. Degradar contadores.
            this._consecutiveHighExcitation = 0;
            return;
        }

        // Fail-safe confirmado. Aplicar rescate brusco.
        const overactiveRatio = this.state.overactiveNeurons / Math.max(1, this.substrate.nNeurons);

        this._consecutiveHighExcitation++;
        if (this._consecutiveHighExcitation < EXCITATION_CONSECUTIVE_LIMIT) {
            return;
        }

        const now = Date.now();
        if (now - this._lastExcitationRescueAt < EXCITATION_RESCUE_COOLDOWN_MS) return;
        this._lastExcitationRescueAt = now;
        this._consecutiveHighExcitation = 0;
        this._excitationRescues++;
        this.state.internalRescues = this._excitationRescues;
        this.state.homeostaticFailSafes++;
        this._sleepMetrics.asymptoticFailSafes++;

        this.homeostatic.registerFailsafeTrigger();

        if (this._sleepModeActive) {
            this._sleepMetrics.sleepWatchdogRescues++;
        }

        try {
            this.substrate.setModulators({
                dopamina: Math.min(0.15, this.substrate.modulators.dopamina),
                noradrenalina: Math.min(0.20, this.substrate.modulators.noradrenalina),
                glutamato: Math.min(0.25, this.substrate.modulators.glutamato),
                gaba: Math.max(0.85, this.substrate.modulators.gaba),
                serotonina: Math.max(0.55, this.substrate.modulators.serotonina),
            });
            this._emergencyModulatorUntil = now + this.RESCUE_MODULATOR_DURATION_MS;
            this._emergencyModulatorApplied = true;
            this.state.modulatorResetsApplied++;
        } catch (_) {}

        try {
            const excess = Math.max(0, balance - target);
            const inhibitCurrent = -Math.min(15, excess * 30);
            const gabaBoost = Math.min(12, excess * 20);

            for (const [popName, pop] of this.substrate.populations) {
                if (pop.inhibitory) continue;
                this._addCurrent(popName, inhibitCurrent);
            }
            this._addCurrent('interneurons_fs', gabaBoost);
            this._addCurrent('interneurons_lts', gabaBoost * 0.6);
            this._addCurrent('thalamus_re', gabaBoost * 0.6);
            this._injectIntoSubstrate(this._pendingCurrents);
            this._pendingCurrents.clear();
        } catch (_) {}

        try {
            if (typeof this.substrate._resetOveractiveU === 'function') {
                const reset = this.substrate._resetOveractiveU();
                if (reset > 0) {
                    this.state.uResets += reset;
                    this._throttledLog('excitationRescue',
                        `🔓 NeuralArchitect: fail-safe reset de u en ${reset} neuronas ` +
                        `(balance ${balance.toFixed(3)}, stress ${this.homeostatic.stress.toFixed(2)})`);
                }
            }
        } catch (_) {}

        systemCore.dispatchEvent('neural_excitation_rescue', {
            balance,
            meanRate,
            overactiveRatio: +overactiveRatio.toFixed(3),
            consecutive: this._excitationRescues,
            sleepMode: this._sleepModeActive,
            failsafe: true,
            stress: this.homeostatic.stress,
            at: now,
        });

        this._throttledLog('excitationRescue',
            `🚨 NeuralArchitect: FAIL-SAFE excitación #${this._excitationRescues} ` +
            `(balance ${balance.toFixed(3)}, stress ${this.homeostatic.stress.toFixed(2)}, ` +
            `meanRate ${meanRate.toFixed(3)}, sleep=${this._sleepModeActive}) — ` +
            `GABA adaptativo + reset u`);
    }

    _handleHypoexcitationRescue(balance, meanRate) {
        // [HYPO-FIX] Silencio absoluto con balance "normal" también es hipoexcitación.
        const silentWithNormalBalance =
            meanRate < HYPOEXCITATION_FAILSAFE_RATE &&
            balance <= HYPOEXCITATION_FAILSAFE_THRESHOLD + 0.50;

        if (balance > HYPOEXCITATION_SAFE_BALANCE_MAX && !silentWithNormalBalance) {
            this._consecutiveHypoexcitation = 0;
            this._hypoexcitationSkippedSafeBalance++;
            return;
        }
        if (silentWithNormalBalance) {
            this._hypoexcitationSilentRescues = (this._hypoexcitationSilentRescues || 0) + 1;
        }

        if (this.homeostatic.isInRecoveryMode()) {
            // En recovery mode el sistema está descansando a propósito.
            this._consecutiveHypoexcitation = 0;
            return;
        }

        this._consecutiveHypoexcitation++;
        if (this._consecutiveHypoexcitation < HYPOEXCITATION_FAILSAFE_CONSECUTIVE) return;

        // [FIX 2025-11] Escape del bucle de rescate: si llevamos >=8 intentos
        // consecutivos sin mejora, forzamos wake + reset de moduladores.
        if (this._consecutiveHypoexcitation >= 8) {
            console.error('🆘 NeuralArchitect: rescate agotado (>=8), forzando wake + reset moduladores');
            this._consecutiveHypoexcitation = 0;
            try { this.wakeUpPending('hypoexhausted'); } catch (_) {}
            try { this.substrate?.resetModulators?.(); } catch (_) {}
            return;
        }

        const now = Date.now();
        if (now - this._lastHypoexcitationRescueAt < HYPOEXCITATION_RESCUE_COOLDOWN_MS) return;
        this._lastHypoexcitationRescueAt = now;
        this._consecutiveHypoexcitation = 0;
        this._hypoexcitationRescues++;

        try {
            this._addCurrent('cortex_l23', HYPOEXCITATION_CURRENT);
            this._addCurrent('cortex_l5', HYPOEXCITATION_CURRENT * 0.7);
            this._addCurrent('hippocampus_ca1', HYPOEXCITATION_CURRENT * 0.5);
            this._addCurrent('vta', HYPOEXCITATION_CURRENT * 0.5);
            this._addCurrent('thalamus_tc', HYPOEXCITATION_CURRENT * 0.4);

            this._addCurrent('interneurons_fs', HYPOEXCITATION_INH_HYPERPOLARIZE);
            this._addCurrent('interneurons_lts', HYPOEXCITATION_INH_HYPERPOLARIZE * 0.5);

            this._injectIntoSubstrate(this._pendingCurrents);
            this._pendingCurrents.clear();
        } catch (_) {}

        try {
            const current = this.substrate.modulators;
            this.substrate.setModulators({
                gaba: Math.max(0.60, (current.gaba ?? 0.5) - 0.03),
                glutamato: Math.min(0.50, (current.glutamato ?? 0.5) + 0.03),
                dopamina: Math.min(0.30, (current.dopamina ?? 0.5) + 0.02),
            });
        } catch (_) {}

        systemCore.dispatchEvent('neural_hypoexcitation_rescue', {
            balance,
            meanRate,
            count: this._hypoexcitationRescues,
            sleepMode: this._sleepModeActive,
            failsafe: true,
            at: now,
        });

        this._throttledLog('hypoexcitationRescue',
            `🔋 NeuralArchitect: FAIL-SAFE hipoexcitación #${this._hypoexcitationRescues} ` +
            `(balance ${balance.toFixed(3)}, meanRate ${meanRate.toFixed(5)}, ` +
            `sleep=${this._sleepModeActive}) — boost excitación + decay moduladores`);
    }

    // ============================================================
    // [V4.0] EXCITACIÓN MÍNIMA — skip en recovery mode
    // ============================================================
    // ============================================================
    // [NEUROSCIENCE V8.0] Synaptic scaling homeostático (Turrigiano 2008)
    // Reemplaza el bucle de rescate por plasticidad homeostática real.
    // ============================================================
    _applyHomeostaticScaling(dt, isSleeping) {
        if (!this.substrate) return;

        if (!this._homeostaticState) {
            this._homeostaticState = {
                excitGain: 1.0,
                inhibGain: 1.0,
                errorAccum: 0,
                lastAdjustAt: 0,
                adjustments: 0,
            };
        }
        const hs = this._homeostaticState;
        const rateTarget = isSleeping ? 0.15 : 0.50;
        const currentRate = this.state.meanSpikeRate || 0;
        const error = rateTarget - currentRate;

        const leak = Math.exp(-dt / 90);
        hs.errorAccum = hs.errorAccum * leak + error * dt;

        if (Math.abs(hs.errorAccum) < 40) return;

        const now = Date.now();
        if (now - hs.lastAdjustAt < 20000) return;
        hs.lastAdjustAt = now;
        hs.adjustments++;

        if (error > 0) {
            hs.excitGain = Math.min(2.5, hs.excitGain * 1.02);
            hs.inhibGain = Math.max(0.4, hs.inhibGain * 0.99);
        } else {
            hs.excitGain = Math.max(0.4, hs.excitGain * 0.98);
            hs.inhibGain = Math.min(2.5, hs.inhibGain * 1.01);
        }
        hs.errorAccum = 0;

        this._throttledLog('homeostaticScaling',
            `⚖️ Synaptic scaling: exc=${hs.excitGain.toFixed(2)} ` +
            `inh=${hs.inhibGain.toFixed(2)} ` +
            `rate=${currentRate.toFixed(4)} target=${rateTarget} ` +
            `(sueño=${isSleeping}, adj#${hs.adjustments})`);

        systemCore.dispatchEvent('neural_homeostatic_scaling', {
            excitGain: +hs.excitGain.toFixed(3),
            inhibGain: +hs.inhibGain.toFixed(3),
            meanRate: +currentRate.toFixed(5),
            rateTarget,
            isSleeping,
            adjustments: hs.adjustments,
            at: now,
        });
    }

    _applyHomeostaticGains(pendingCurrents) {
        const hs = this._homeostaticState;
        if (!hs || !this.substrate) return;
        for (const [popName, current] of pendingCurrents) {
            const pop = this.substrate.populations.get(popName);
            if (!pop) continue;
            const gain = pop.inhibitory ? hs.inhibGain : hs.excitGain;
            pendingCurrents.set(popName, current * gain);
        }
    }

    _applyMinimumExcitationRescue(isSleeping) {
        if (!this.substrate) return;

        // Skip si estamos en recovery mode (descansando a propósito).
        if (MINIMUM_EXCITATION_RECOVERY_SKIP &&
            this.homeostatic.isInRecoveryMode()) {
            this._consecutiveMinimumExcitationCycles = 0;
            return;
        }

        const balance = this.substrate._cachedEIBalance;
        if (Number.isFinite(balance) && balance > MINIMUM_EXCITATION_MAX_BALANCE_FOR_RESCUE) {
            this._consecutiveMinimumExcitationCycles = 0;
            this._minimumExcitationSkippedHighBalance++;
            return;
        }

        let totalRate = 0;
        let nPops = 0;
        for (const [, act] of this.substrate.activity) {
            totalRate += act.rateEMA;
            nPops++;
        }
        const meanRate = nPops > 0 ? totalRate / nPops : 0;

        const rateThreshold = isSleeping
            ? MINIMUM_EXCITATION_RATE_SLEEP
            : MINIMUM_EXCITATION_RATE_WAKE;
        const boost = isSleeping
            ? MINIMUM_EXCITATION_CURRENT_SLEEP
            : MINIMUM_EXCITATION_CURRENT_WAKE;

        if (meanRate >= rateThreshold) {
            this._consecutiveMinimumExcitationCycles = 0;
            return;
        }

        this._consecutiveMinimumExcitationCycles =
            (this._consecutiveMinimumExcitationCycles || 0) + 1;
        this._minimumExcitationApplied++;

        this._addCurrent('cortex_l23', boost);
        this._addCurrent('thalamus_tc', boost * 0.5);
        this._addCurrent('hippocampus_ca1', boost * 0.4);
        this._addCurrent('vta', boost * 0.3);

        const now = Date.now();
        if (now - this._lastMinimumExcitationLogAt > MINIMUM_EXCITATION_RESCUE_THROTTLE_MS) {
            this._lastMinimumExcitationLogAt = now;
            systemCore.logSystem(
                `🔋 NeuralArchitect: rescate de excitación mínima ` +
                `(meanRate=${meanRate.toFixed(6)}, balance=${balance.toFixed(3)}, ` +
                `boost=${boost}, sleep=${isSleeping}, ` +
                `consecutive=${this._consecutiveMinimumExcitationCycles}, ` +
                `total=${this._minimumExcitationApplied})`,
                'warning'
            );
        }

        if (this._minimumExcitationApplied % 100 === 0) {
            systemCore.dispatchEvent('neural_minimum_excitation_rescue', {
                meanRate,
                balance: Number.isFinite(balance) ? +balance.toFixed(3) : null,
                consecutiveCycles: this._consecutiveMinimumExcitationCycles,
                totalApplied: this._minimumExcitationApplied,
                sleep: isSleeping,
                at: now,
            });
        }
    }

    getAffectiveState() {
        if (!this.built || !this.substrate) return null;

        const now = Date.now();
        if (this._affectiveCache && (now - this._affectiveCacheAt) < this._affectiveCacheTtlMs) {
            return this._affectiveCache;
        }

        let signals = {};
        try {
            signals = this.behavioralReadout?.read() || {};
        } catch (_) {}

        const state = this.state || {};

        const fear = Math.max(0, Math.min(1, signals.fear ?? 0));
        const reward = Math.max(0, Math.min(1, signals.reward ?? 0));
        const alertness = Math.max(0, Math.min(1, signals.alertness ?? 0));
        const calm = Math.max(0, Math.min(1, signals.calm ?? 0));
        const focus = Math.max(0, Math.min(1, signals.focus ?? 0));
        const memoryLoad = Math.max(0, Math.min(1, signals.memory_load ?? 0));

        const excitation = state.excitationInhibitionBalance ?? 0.5;
        const health = state.health ?? 0.5;
        const coherence = Math.max(0, 1 - Math.abs(excitation - 0.5) * 2);

        const neuralPanic = Math.min(1, fear * alertness * 1.5);
        const neuralFlow = Math.min(1, focus * calm * 2);
        const neuralAgitation = Math.max(0, excitation - 0.70);
        const neuralGrounding = Math.min(1, calm * coherence * 1.5);
        const neuralFatigue = Math.min(1, memoryLoad * (1 - calm * 0.5));

        const result = {
            fear, reward, alertness, calm, focus, memoryLoad,
            excitation, health, coherence,
            neuralPanic, neuralFlow, neuralAgitation,
            neuralGrounding, neuralFatigue,
            sleepMode: this._sleepModeActive,
            at: now,
        };

        this._affectiveCache = result;
        this._affectiveCacheAt = now;
        return result;
    }

    getModuleModulation(moduleName, safetyFactor = 1.0) {
        if (!this.built) return null;
        const aff = this.getAffectiveState();
        if (!aff) return null;

        const f = Math.max(0, Math.min(2, safetyFactor));
        const m = {};
        const {
            fear, reward, alertness, calm, focus,
            neuralPanic, neuralFlow, neuralAgitation,
            neuralGrounding, neuralFatigue,
        } = aff;

        switch (moduleName) {
            case 'emotional':
                if (fear > 0.25) m.miedo = +(fear * 1.0 * f).toFixed(4);
                if (alertness > 0.30) m.ansiedad = +(alertness * 0.8 * f).toFixed(4);
                if (reward > 0.30) m.alegria = +(reward * 0.9 * f).toFixed(4);
                if (calm > 0.30) m.confianza = +(calm * 0.6 * f).toFixed(4);
                if (neuralPanic > 0.25) m.ira = +(neuralPanic * 0.7 * f).toFixed(4);
                if (neuralFatigue > 0.30) m.tristeza = +(neuralFatigue * 0.5 * f).toFixed(4);
                if (neuralGrounding > 0.40) m.aceptacion = +(neuralGrounding * 0.4 * f).toFixed(4);
                break;

            case 'cognitive':
                if (focus > 0.30) m.atencion = +(focus * 1.0 * f).toFixed(4);
                if (alertness > 0.40) m.carga = +(alertness * 0.7 * f).toFixed(4);
                if (calm > 0.30) m.fluidez = +(calm * 0.6 * f).toFixed(4);
                if (neuralFlow > 0.30) m.insight = +(neuralFlow * 0.5 * f).toFixed(4);
                if (neuralAgitation > 0.20) m.bloqueo = +(neuralAgitation * 1.0 * f).toFixed(4);
                if (neuralFatigue > 0.30) m.fatiga = +(neuralFatigue * 0.8 * f).toFixed(4);
                break;

            case 'biochemical':
                if (reward > 0.30) m.dopamina = +(reward * 0.4 * f).toFixed(4);
                if (fear > 0.35) m.cortisol = +(fear * 0.3 * f).toFixed(4);
                if (alertness > 0.35) m.noradrenalina = +(alertness * 0.3 * f).toFixed(4);
                if (calm > 0.35) m.serotonina = +(calm * 0.3 * f).toFixed(4);
                if (calm > 0.40) m.gaba = +(calm * 0.2 * f).toFixed(4);
                if (neuralPanic > 0.30) m.adrenalina = +(neuralPanic * 0.2 * f).toFixed(4);
                break;

            case 'motivation':
                if (reward > 0.30) m.intensidadMotivacional = +(reward * 0.008 * f).toFixed(4);
                if (focus > 0.40) m.intensidadMotivacional = +((m.intensidadMotivacional || 0) + focus * 0.005 * f).toFixed(4);
                if (fear > 0.40) m.frustracion = +(fear * 0.006 * f).toFixed(4);
                if (neuralFlow > 0.40) m.focoMotivacional = +(neuralFlow * 0.006 * f).toFixed(4);
                break;

            case 'motor':
                if (fear > 0.30) m.tension = +(fear * 0.8 * f).toFixed(4);
                if (alertness > 0.35) m.tension = +((m.tension || 0) + alertness * 0.6 * f).toFixed(4);
                if (neuralFatigue > 0.30) m.fatiga = +(neuralFatigue * 0.7 * f).toFixed(4);
                if (calm > 0.30) m.coordinacion = +(calm * 0.5 * f).toFixed(4);
                break;

            case 'memory':
                if (focus > 0.30) m.consolidacion = +(focus * 0.8 * f).toFixed(4);
                if (calm > 0.30) m.retrievalEficiencia = +(calm * 0.5 * f).toFixed(4);
                break;

            case 'personality':
                if (reward > 0.50) m.extraversion = +(reward * 0.001 * f).toFixed(5);
                if (fear > 0.50) m.neuroticismo = +(fear * 0.001 * f).toFixed(5);
                break;

            case 'initiative':
                break;

            default:
                return null;
        }

        return m;
    }

    applyModulation(mod) {
        if (!mod || typeof mod !== 'object') return false;

        this._externalModulationHistory.push({
            mod: { ...mod },
            at: Date.now(),
        });
        if (this._externalModulationHistory.length > 50) {
            this._externalModulationHistory.shift();
        }
        return true;
    }

    getBehavioralSignals() {
        if (!this.behavioralReadout) return {};
        return this.behavioralReadout.read();
    }

    getSignal(name) {
        if (!this.behavioralReadout) return null;
        return this.behavioralReadout.getSignal(name);
    }

    getSignalTrend(name) {
        if (!this.behavioralReadout) return 0;
        return this.behavioralReadout.getTrend(name);
    }

    _updateModulators(input) {
        if (this._emergencyModulatorApplied && Date.now() < this._emergencyModulatorUntil) {
            return;
        }
        if (this._emergencyModulatorApplied && Date.now() >= this._emergencyModulatorUntil) {
            this._emergencyModulatorApplied = false;
        }

        const bio = input.biochemical || {};
        const now = Date.now();
        if (now - this._lastModulatorUpdate < this._modulatorUpdateIntervalMs) return;
        this._lastModulatorUpdate = now;

        const norm = (v, def = 50) => Math.max(0, Math.min(1, (v ?? def) / 100));

        // FIX: baseline mas activo cuando BiochemicalSystem no envia valores dinamicos
        const DEFAULTS = {
            dopamina: 60, serotonina: 50, noradrenalina: 55, acetilcolina: 55,
            gaba: 45, glutamato: 55, cortisol: 20, oxitocina: 30,
            endorfinas: 35, adrenalina: 15,
        };


        this.substrate.setModulators({
            dopamina: norm(bio.dopamina, DEFAULTS.dopamina),
            serotonina: norm(bio.serotonina, DEFAULTS.serotonina),
            noradrenalina: norm(bio.noradrenalina, DEFAULTS.noradrenalina),
            acetilcolina: norm(bio.acetilcolina, DEFAULTS.acetilcolina),
            gaba: norm(bio.gaba, DEFAULTS.gaba),
            glutamato: norm(bio.glutamato, DEFAULTS.glutamato),
            cortisol: norm(bio.cortisol, 20),
            oxitocina: norm(bio.oxitocina, 30),
            endorfinas: norm(bio.endorfinas, 30),
            adrenalina: norm(bio.adrenalina, 10),
        });
    }

    _classifyMicrostate(mods) {
        const { dopamina, noradrenalina, gaba, serotonina, acetilcolina } = mods || {};
        const d = dopamina ?? 0.5, n = noradrenalina ?? 0.5;
        const g = gaba ?? 0.5, se = serotonina ?? 0.5, a = acetilcolina ?? 0.5;
        if (d > 0.55 && n > 0.55) return 'calma_alerta';
        if (g > 0.55 && se > 0.55) return 'calma_somnolienta';
        if (d < 0.45 && g > 0.55) return 'calma_reposo';
        if (se > 0.55 && d > 0.5) return 'calma_satisfecha';
        if (a > 0.55 && n > 0.5) return 'calma_curiosa';
        return 'calma_neutra';
    }

    _injectExternalCurrents(input) {
        if (this._warmupUntil && Date.now() < this._warmupUntil) {
            for (const [popName] of this.substrate.populations) {
                this._addCurrent(popName, this._warmupCurrent);
            }
            if (this._pendingCurrents.size > 0) {
                this._injectIntoSubstrate(this._pendingCurrents);
                this._pendingCurrents.clear();
            }
            this._throttledLog('warmup',
                `🔥 Warmup: inyectando ${this._warmupCurrent} (${Math.ceil((this._warmupUntil - Date.now()) / 1000)}s restantes)`);
            return;
        }

        if (this._sleepModeActive) {
            const sleep = input?.sleep || {};
            this._sleepMetrics.sleepBasalCurrentsSkipped++;
            this._injectSleepCurrents(sleep);

            // [NEUROSCIENCE V8.0] Homeostasis centralizada en govern() línea 1344. Llamada eliminada de este método legacy para evitar ReferenceError.

            if (this._pendingCurrents.size > 0) {
                this._injectIntoSubstrate(this._pendingCurrents);
                this._pendingCurrents.clear();
            }

            const phase = sleep?.estado || 'dormido';
            if (phase !== this._lastSleepState) {
                this._lastSleepState = phase;
                if (process.env.VERBOSE_LOGS === 'true') {
                    console.log(`😴 NeuralArchitect: fase de sueño → "${phase}"`);
                }
            }

            return;
        }

        const sleepReduction = 1.0;

        const basalCurrents = tuning('neural.basalCurrents', {})[this.scaleKey];
        if (basalCurrents) {
            for (const [pop, current] of Object.entries(basalCurrents)) {
                this._addCurrent(pop, current * sleepReduction);
            }
        }

        const env = input.environment || input.environmental || {};
        if (Array.isArray(env.eventos)) {
            for (const ev of env.eventos.slice(-3)) {
                const sev = typeof ev === 'object' ? (ev.severidad || 0) : 0;
                if (sev > 0.3) {
                    this._addCurrent('input_sensory', sev * 4 * sleepReduction);
                    this._addCurrent('amygdala_la', sev * 3 * sleepReduction);
                    if (sev > 0.7) this._addCurrent('brainstem_na', sev * 5 * sleepReduction);
                }
            }
        }

        if ((env.peligro ?? 0) > 40) {
            this._addCurrent('amygdala_la', (env.peligro / 100) * 4 * sleepReduction);
            this._addCurrent('brainstem_na', (env.peligro / 100) * 3 * sleepReduction);
        }
        if ((env.recompensas ?? 0) > 40) {
            this._addCurrent('vta', (env.recompensas / 100) * 4 * sleepReduction);
            this._addCurrent('striatum', (env.recompensas / 100) * 3 * sleepReduction);
        }

        const emo = input.emotional || {};
        if ((emo.miedo ?? 0) > 50) this._addCurrent('amygdala_la', (emo.miedo / 100) * 3 * sleepReduction);
        if ((emo.ira ?? 0) > 50) this._addCurrent('amygdala_ce', (emo.ira / 100) * 3 * sleepReduction);
        if ((emo.alegria ?? 0) > 60) this._addCurrent('vta', (emo.alegria / 100) * 2 * sleepReduction);

        const cog = input.cognitive || {};
        if ((cog.atencion ?? 0) > 60) this._addCurrent('cortex_l23', (cog.atencion / 100) * 1.5 * sleepReduction);
        if ((cog.carga ?? 0) > 70) this._addCurrent('interneurons_fs', (cog.carga / 100) * 2 * sleepReduction);

        const mot = input.motivation?.state || {};
        if ((mot.nivelActivacion ?? 0) > 0.5) this._addCurrent('striatum', mot.nivelActivacion * 2.5 * sleepReduction);

        const internalAI = input._internalAI;
        if (internalAI?.lastSurprise > 0.5) {
            this._addCurrent('cortex_l23', Math.min(4, internalAI.lastSurprise * 3) * sleepReduction);
            this._addCurrent('input_sensory', Math.min(2, internalAI.lastSurprise * 2) * sleepReduction);
        }

        // [NEUROSCIENCE V8.0] Homeostasis centralizada en govern() línea 1344. Llamada eliminada de este método legacy para evitar ReferenceError.

        if (this._pendingCurrents.size > 0) {
            this._injectIntoSubstrate(this._pendingCurrents);
            this._pendingCurrents.clear();
        }
    }

    _addCurrent(popName, current) {
        if (!popName || typeof current !== 'number' || !Number.isFinite(current)) return;
        const prev = this._pendingCurrents.get(popName) || 0;
        const capped = Math.max(-50, Math.min(50, prev + current));
        this._pendingCurrents.set(popName, capped);
    }

    _injectIntoSubstrate(currentMap) {
        for (const [popName, current] of currentMap) {
            const pop = this.substrate.populations.get(popName);
            if (!pop) continue;
            for (let i = pop.start; i < pop.end; i++) {
                if (!this.substrate.alive[i]) continue;
                this.substrate.v[i] += current;
            }
        }
    }

    _adaptToResourcePressure(input) {
        const resources = this.resourceMonitor.check();
        if (!resources) return;
        this.state.resourcePressure = resources;

        if (resources.status === 'critical') {
            this._adaptiveThrottle = 0.5;
            systemCore.dispatchEvent('neural_resource_critical', resources);
            if (this.resourceMonitor.getConsecutiveCritical() > 5) {
                const silent = this.substrate.findSilentNeurons(1);
                const toPrune = silent.slice(0, Math.min(100, silent.length));
                const killed = this.substrate.killNeurons(toPrune);
                this.state.prunedNeurons += killed;
            }
        } else if (resources.status === 'pressured') {
            this._adaptiveThrottle = 0.75;
        } else {
            this._adaptiveThrottle = 1.0;
        }
    }

    // ============================================================
    // [V4.1] AGREGADO — rateHealth CONTINUO + CAPS POR BALANCE
    // ============================================================
    // Antes:
    //   const rateHealth = rate > 0.001 && rate < 0.2 ? 1 : 0.5;
    // Con rate=0.15 valía 1.0. health=0.7 con balance=0.75 →
    // "healthy" aunque "acelerado".
    //
    // Ahora:
    //   · rateHealth = max(0, 1 - ((rate - 0.03) / 0.18)²)
    //     Curva cuadrática centrada en 0.03 con ancho 0.18.
    //   · health = balanceHealth*0.6 + rateHealth*0.4
    //   · Si |balance - 0.5| > 0.30 (balance <0.20 o >0.80):
    //       health = min(health, 0.45)  ← cap duro
    //   · Si |balance - 0.5| > 0.20 (balance <0.30 o >0.70):
    //       health = min(health, 0.70)  ← cap moderado
    //
    // Esto cierra la ventana "acelerado + healthy": con balance
    // 0.75 (deviación 0.25), health ya está capeado a 0.70. Con
    // balance 0.85, capeado a 0.45.
    // ============================================================
    _updateAggregateState(input) {
        let totalRate = 0, nPops = 0;
        for (const [, act] of this.substrate.activity) {
            totalRate += act.rateEMA;
            nPops++;
        }
        this.state.meanSpikeRate = nPops > 0 ? totalRate / nPops : 0;

        this.recentRates.push(this.state.meanSpikeRate);
        if (this.recentRates.length > 100) this.recentRates.shift();

        let excRate = 0, inhRate = 0, excN = 0, inhN = 0;
        for (const [, pop] of this.substrate.populations) {
            const act = this.substrate.activity.get(pop.name);
            if (!act) continue;
            if (pop.inhibitory) { inhRate += act.rateEMA; inhN++; }
            else { excRate += act.rateEMA; excN++; }
        }
        excRate = excN > 0 ? excRate / excN : 0;
        inhRate = inhN > 0 ? inhRate / inhN : 0;
        const total = excRate + inhRate + 1e-9;
        this.state.excitationInhibitionBalance = excRate / total;

        this.recentBalance.push(this.state.excitationInhibitionBalance);
        if (this.recentBalance.length > 100) this.recentBalance.shift();

        const variance = this._variance(this.recentRates);
        if (variance < 1e-5) this.state.oscillationBand = 'delta';
        else if (variance < 5e-5) this.state.oscillationBand = 'theta';
        else if (variance < 2e-4) this.state.oscillationBand = 'alpha';
        else if (variance < 8e-4) this.state.oscillationBand = 'beta';
        else this.state.oscillationBand = 'gamma';

        // [V4.1] Health compuesto con rateHealth continuo y caps.
        const balanceDeviation = Math.abs(this.state.excitationInhibitionBalance - 0.5);
        const balanceHealth = Math.max(0, 1 - balanceDeviation * 2);

        const rateDev = Math.abs(this.state.meanSpikeRate - HEALTH_RATE_TARGET);
        const rateRatio = rateDev / HEALTH_RATE_WIDTH;
                const rateHealth = Math.max(0, 1 - rateRatio * rateRatio);

        let health = balanceHealth * HEALTH_BALANCE_WEIGHT +
                     rateHealth * HEALTH_RATE_WEIGHT;

        // Caps por balance: cierran la ventana "acelerado + healthy".
        if (balanceDeviation > HEALTH_BALANCE_HARD_DEVIATION) {
            health = Math.min(health, HEALTH_CAP_HARD);
        } else if (balanceDeviation > HEALTH_BALANCE_MODERATE_DEVIATION) {
            health = Math.min(health, HEALTH_CAP_MODERATE);
        }

        this.state.health = Math.max(0, Math.min(1, health));

        this._healthTexture = this.healthTextureMapper.map(
            this.state.excitationInhibitionBalance,
            this.state.meanSpikeRate
        );

        this.state.noiseClamps = this.substrate._noiseClamps || 0;

        try {
            const stats = this.substrate.getStats?.();
            if (stats) {
                this._lastSTDPSnapshot = {
                    learningGate: typeof stats.learningGate === 'number' ? stats.learningGate : 1.0,
                    strengthened: typeof stats.strengthened === 'number' ? stats.strengthened : 0,
                    weakened: typeof stats.weakened === 'number' ? stats.weakened : 0,
                    stdp: stats.stdp !== undefined ? stats.stdp : null,
                };
            }
        } catch (_) {}

        this._affectiveCacheAt = 0;
    }

    _variance(arr) {
        if (arr.length < 2) return 0;
        const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
        return arr.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / arr.length;
    }

    _maybeRunHomeostasis(input) {
        if (this._warmupUntil && Date.now() < this._warmupUntil) return;
        const now = Date.now();

        const intervalMs = this._sleepModeActive
            ? SLEEP_HOMEOSTASIS_INTERVAL_MS
            : this.config.homeostasisIntervalMs;

        if (now - this.state.lastHomeostasisAt < intervalMs) return;
        this.state.lastHomeostasisAt = now;

        if (this._sleepModeActive) {
            this._sleepMetrics.sleepHomeostasisBoosts++;
        }

        const overactive = this.substrate.findOveractiveNeurons(2000);
        this.state.overactiveNeurons = overactive.length;
        const overactiveRatio = overactive.length / Math.max(1, this.substrate.nNeurons);

        if (overactive.length > 0) {
            let baseSilenceCount = Math.floor(overactive.length / 10);
            if (overactiveRatio > 0.15) baseSilenceCount = Math.floor(overactive.length / 3);
            else if (overactiveRatio > 0.10) baseSilenceCount = Math.floor(overactive.length / 5);

            const maxSilence = this._sleepModeActive
                ? SLEEP_HOMEOSTASIS_MAX_SILENCE
                : 60;

            const toSilence = overactive.slice(0, Math.min(maxSilence, baseSilenceCount));
            for (const i of toSilence) {
                this.substrate.v[i] = -80;
                this.substrate.refractory[i] = 50;
            }

            if (overactiveRatio > 0.20) {
                try {
                    if (typeof this.substrate._resetOveractiveU === 'function') {
                        const reset = this.substrate._resetOveractiveU();
                        if (reset > 0) this.state.uResets += reset;
                    }
                } catch (_) {}
            }
        }

        const silent = this.substrate.findSilentNeurons(3);
        this.state.silencedNeurons = silent.length;

        if (silent.length > this.substrate.nNeurons * 0.3) {
            const toWake = silent.slice(0, 50);
            for (const i of toWake) this.substrate.v[i] = -60 + Math.random() * 10;
        }

        this._throttledLog('homeostasis',
            `⚖️ Homeostasis: ${this.state.overactiveNeurons} sobreactivas (${(overactiveRatio * 100).toFixed(1)}%), ` +
            `${this.state.silencedNeurons} silenciosas, sleep=${this._sleepModeActive}, ` +
            `balance=${this.state.excitationInhibitionBalance.toFixed(3)}, ` +
            `target=${this.homeostatic.getDynamicTarget().toFixed(3)}`);
    }

    _maybePrune(input) {
        if (this._warmupUntil && Date.now() < this._warmupUntil) return;
        const now = Date.now();
        if (now - this.state.lastPruningAt < this.config.pruningIntervalMs) return;
        this.state.lastPruningAt = now;

        const balance = this.state.excitationInhibitionBalance;
        const health = this.state.health;
        const exited = balance > 0.75 || health < 0.6;

        const silent = this.substrate.findSilentNeurons(2);
        const maxPrune = Math.floor(this.substrate.nNeurons * this.config.maxPruneRatio);
        const silentThresholdRatio = exited ? 0.10 : 0.15;

        if (silent.length > this.substrate.nNeurons * silentThresholdRatio) {
            const aggressiveFactor = exited ? 2.0 : 1.0;
            const excessRatio = exited ? 0.05 : 0.1;
            const pruneBudget = Math.min(
                maxPrune * aggressiveFactor,
                Math.floor((silent.length - this.substrate.nNeurons * excessRatio) * aggressiveFactor)
            );
            const toPrune = silent.slice(0, Math.max(0, pruneBudget));

            if (toPrune.length > 0) {
                const killed = this.substrate.killNeurons(toPrune);
                this.state.prunedNeurons += killed;
                if (exited) this.state.prunesWhileExited++;
                if (killed > 0) {
                    this._throttledLog('pruning',
                        `✂️ NeuralArchitect: podadas ${killed} neuronas ` +
                        `(balance=${balance.toFixed(3)}, health=${health.toFixed(3)}, exited=${exited})`);
                }
            }
        }

        if (balance > OVERACTIVE_PRUNE_BALANCE_THRESHOLD) {
            const overactive = this.substrate.findOveractiveNeurons(OVERACTIVE_PRUNE_SPIKE_THRESHOLD);
            const overactiveRatio = overactive.length / Math.max(1, this.substrate.nNeurons);

            if (overactiveRatio > OVERACTIVE_PRUNE_RATIO_TRIGGER) {
                const pruneCount = Math.max(
                    1,
                    Math.floor(overactive.length * OVERACTIVE_PRUNE_FRACTION)
                );
                const toPrune = overactive.slice(0, pruneCount);
                const killed = this.substrate.killNeurons(toPrune);

                if (killed > 0) {
                    this.state.prunedNeurons += killed;
                    this.state.overactivePrunes = (this.state.overactivePrunes || 0) + 1;
                    if (exited) this.state.prunesWhileExited++;

                    this._throttledLog('pruning',
                        `✂️ Sobre-activas podadas: ${killed} de ${overactive.length} ` +
                        `(${(overactiveRatio * 100).toFixed(1)}%, balance=${balance.toFixed(3)})`);

                    systemCore.dispatchEvent('neural_overactive_pruned', {
                        pruned: killed,
                        total: overactive.length,
                        ratio: +overactiveRatio.toFixed(3),
                        balance: +balance.toFixed(3),
                        at: Date.now(),
                    });
                }
            }
        }
    }

    _maybeGrow(input) {
        const now = Date.now();
        if (now - this.state.lastGrowthCheckAt < this.config.growthCheckIntervalMs) return;
        this.state.lastGrowthCheckAt = now;

        const balance = this.state.excitationInhibitionBalance;
        const health = this.state.health;
        if (balance > 0.85 || health < 0.5) return;

        const cog = input.cognitive || {};
        const mem = input.memory || {};
        const memoryDeficit = Math.max(0, 70 - (mem.confianzaMemoria ?? 70)) / 70;
        const learningDrive = Math.max(0, (cog.aprendizaje ?? 50) - 70) / 30;
        const memoryResponse = memoryDeficit * 0.5;
        const cortexResponse = learningDrive * 0.5;

        const resources = this.state.resourcePressure;
        if (resources && resources.status !== 'healthy') return;

        const maxGrow = this.scaleKey === 'micro'
            ? (this.config.maxGrowPerCycleMicro || 100)
            : this.config.maxGrowCount;

        if (memoryResponse > 0.1) {
            const count = Math.floor(memoryResponse * maxGrow);
            if (count > 0) {
                const grown = this.substrate.growPopulation('hippocampus_ca1', count);
                if (grown) {
                    this.state.grownNeurons += grown.count;
                    this._wireNewNeurons('hippocampus_ca1', grown);
                    systemCore.dispatchEvent('targeted_neurogenesis', {
                        population: 'hippocampus_ca1', count: grown.count,
                        reason: 'memory_deficit', deficit: memoryDeficit, at: Date.now(),
                    });
                }
            }
        }

        if (cortexResponse > 0.1) {
            const count = Math.floor(cortexResponse * maxGrow);
            if (count > 0) {
                const grown = this.substrate.growPopulation('cortex_l23', count);
                if (grown) {
                    this.state.grownNeurons += grown.count;
                    this._wireNewNeurons('cortex_l23', grown);
                    systemCore.dispatchEvent('targeted_neurogenesis', {
                        population: 'cortex_l23', count: grown.count,
                        reason: 'learning_drive', drive: learningDrive, at: Date.now(),
                    });
                }
            }
        }

        if (this.substrate.nNeurons > this.substrate.maxNeurons * 0.9) {
            this.state.growthSaturated = true;
        } else {
            this.state.growthSaturated = false;
        }
    }

    _wireNewNeurons(popName, grownRange) {
        const pop = this.substrate.populations.get(popName);
        if (!pop) return;

        this.substrate.createSynapsesBulk({
            srcRange: [grownRange.start, grownRange.end],
            dstRange: [pop.start, pop.end],
            probability: 0.08, weightRange: [0.2, 0.5], delayRange: [2, 6]
        });

        const cortex = this.substrate.populations.get('cortex_l23');
        if (cortex && popName !== 'cortex_l23') {
            this.substrate.createSynapsesBulk({
                srcRange: [cortex.start, cortex.end],
                dstRange: [grownRange.start, grownRange.end],
                probability: 0.05, weightRange: [0.3, 0.6], delayRange: [3, 10]
            });
            this.substrate.createSynapsesBulk({
                srcRange: [grownRange.start, grownRange.end],
                dstRange: [cortex.start, cortex.end],
                probability: 0.05, weightRange: [0.3, 0.6], delayRange: [3, 10]
            });
        }

        if (typeof this.substrate._rebuildSynapticIndex === 'function') {
            this.substrate._rebuildSynapticIndex();
        }
    }

    _maybeReplay(input) {
        const sleep = input.sleep || {};
        const now = Date.now();

        if (this._replayQueue.length > REPLAY_QUEUE_MAX) {
            this._replayQueue.splice(0, this._replayQueue.length - REPLAY_QUEUE_MAX);
        }

        const isRem = sleep.estado === 'sueño_rem';
        const isDeep = sleep.estado === 'sueño_profundo';
        if (!isRem && !isDeep) {
            this._replayActive = false;
            return;
        }

        if (now - this.state.lastReplayAt < this.config.replayIntervalMs) return;
        this.state.lastReplayAt = now;

        if (this._biographicalReplayer) {
            const patterns = this._biographicalReplayer.getRecentPatterns(input);
            if (patterns.length > 0) {
                const pattern = patterns[Math.floor(Math.random() * patterns.length)];
                this._biographicalReplayer.replay(pattern);
                this.state.replaysExecuted++;
                this._replayQueue.push({
                    timestamp: now,
                    patternSize: pattern.neurons.length,
                    patternSource: pattern.source,
                    simTime: input._system?.simTime || 0,
                    phase: isRem ? 'rem' : 'deep',
                });
                this._throttledLog('replay', `💭 Replay biográfico (${isRem ? 'REM' : 'profundo'}): ${pattern.source} (${pattern.neurons.length} neuronas)`);
                return;
            }
        }

        const hippo = this.substrate.populations.get('hippocampus_ca1');
        const cortex = this.substrate.populations.get('cortex_l23');
        if (!hippo || !cortex) return;

        const nReplay = Math.min(50, Math.floor(hippo.count * 0.05));
        for (let i = 0; i < nReplay; i++) {
            const idx = hippo.start + Math.floor(Math.random() * hippo.count);
            if (!this.substrate.alive[idx]) continue;
            this.substrate.v[idx] = 30;
        }
        for (let i = cortex.start; i < cortex.end; i++) {
            this.substrate.v[i] += 0.3 + Math.random() * 0.4;
        }

        this.state.replaysExecuted++;
        this._replayQueue.push({
            timestamp: now,
            patternSize: nReplay,
            simTime: input._system?.simTime || 0,
            phase: isRem ? 'rem' : 'deep',
        });
    }

    _throttledLog(category, message) {
        const now = Date.now();
        const last = this._lastLogAt[category] || 0;
        if (now - last < LOG_THROTTLE_MS) return;
        this._lastLogAt[category] = now;
        console.log(message);
    }

    _coordinateByBand() {
        // No-op: el sustrato coordina internamente
    }

    getState() {
        const overactiveRatio = this.state.overactiveNeurons / Math.max(1, this.substrate?.nNeurons || 1);

        const sleepBalanceHealthy = this._sleepModeActive
            ? this.state.excitationInhibitionBalance <= SLEEP_BALANCE_HEALTHY_MAX
            : null;

        const substrateStats = this.substrate ? this.substrate.getStats() : null;

        const stdpSnapshot = this._lastSTDPSnapshot || {};
        const learningGate = (typeof stdpSnapshot.learningGate === 'number')
            ? stdpSnapshot.learningGate
            : (substrateStats?.learningGate ?? 1.0);
        const strengthened = (typeof stdpSnapshot.strengthened === 'number')
            ? stdpSnapshot.strengthened
            : (substrateStats?.strengthened ?? 0);
        const weakened = (typeof stdpSnapshot.weakened === 'number')
            ? stdpSnapshot.weakened
            : (substrateStats?.weakened ?? 0);
        const stdp = (stdpSnapshot.stdp !== undefined && stdpSnapshot.stdp !== null)
            ? stdpSnapshot.stdp
            : (substrateStats?.stdp ?? null);

        // [V4.0] Estado homeostático
        let homeostaticState = null;
        try {
            homeostaticState = this.homeostatic.getState();
        } catch (_) {}

        // [V4.1] Diagnóstico de salud: desglose de componentes
        const balanceDeviation = Math.abs(this.state.excitationInhibitionBalance - 0.5);
        const balanceHealth = Math.max(0, 1 - balanceDeviation * 2);
        const rateDev = Math.abs(this.state.meanSpikeRate - HEALTH_RATE_TARGET);
        const rateRatio = rateDev / HEALTH_RATE_WIDTH;
        const rateHealth = Math.max(0, 1 - rateRatio * rateRatio);

        return {
            built: this.built,
            scale: this.scale,
            scaleKey: this.scaleKey,
            health: +this.state.health.toFixed(3),
            // [V4.1] Desglose de health
            healthBreakdown: {
                balanceHealth: +balanceHealth.toFixed(3),
                rateHealth: +rateHealth.toFixed(3),
                balanceDeviation: +balanceDeviation.toFixed(3),
                rateDeviation: +rateDev.toFixed(4),
                capApplied: balanceDeviation > HEALTH_BALANCE_HARD_DEVIATION
                    ? 'hard'
                    : balanceDeviation > HEALTH_BALANCE_MODERATE_DEVIATION
                        ? 'moderate'
                        : 'none',
            },
            meanSpikeRate: +this.state.meanSpikeRate.toFixed(4),
            excitationInhibitionBalance: +this.state.excitationInhibitionBalance.toFixed(3),
            oscillationBand: this.state.oscillationBand,
            silencedNeurons: this.state.silencedNeurons,
            overactiveNeurons: this.state.overactiveNeurons,
            overactiveNeuronsRatio: +overactiveRatio.toFixed(4),
            prunedNeurons: this.state.prunedNeurons,
            overactivePrunes: this.state.overactivePrunes || 0,
            grownNeurons: this.state.grownNeurons,
            growthSaturated: this.state.growthSaturated,
            replaysExecuted: this.state.replaysExecuted,
            pendingCurrents: this._pendingCurrents.size,
            replayQueueSize: this._replayQueue.length,

            learningGate,
            strengthened,
            weakened,
            stdp,

            substrate: substrateStats,
            healthTexture: this._healthTexture,
            resourcePressure: this.state.resourcePressure,
            emergentEmotions: this._emergentEmotionDetector ? this._emergentEmotionDetector.getRecent(3) : [],
            // [PAD-MOOD] Exponer tasa de disparo por población (para SelfCore)
            populations: (() => {
                const pops = this.substrate?.populations;
                if (!pops || !this.substrate?.activity) return {};
                const out = {};
                for (const [name, p] of pops) {
                    const act = this.substrate.activity.get(name);
                    out[name] = {
                        count: p.count,
                        type: p.type,
                        inhibitory: p.inhibitory,
                        rate: act?.rateEMA ?? act?.rate ?? 0,
                        spikes: act?.spikesWindow ?? 0,
                    };
                }
                return out;
            })(),
            experiential: this.substrate ? this.substrate.getExperientialState() : null,
            narrative: this.substrate ? this.substrate.narrate() : null,
            warmupActive: this._warmupUntil > Date.now(),
            behavioralSignals: this.behavioralReadout ? this.behavioralReadout.read() : {},
            sleepModeActive: this._sleepModeActive,
            sleepModeActivations: this._sleepModeActivations,
            sleepModeCycles: this._sleepModeCycles,
            sleepModeSince: this._sleepModeSince,
            sleepBalanceTarget: this._sleepModeActive ? SLEEP_BALANCE_TARGET : null,
            sleepBalanceHealthy,
            sleepLastState: this._lastSleepState,
            excitationRescues: this._excitationRescues,
            lastExcitationRescueAt: this._lastExcitationRescueAt,
            consecutiveHighExcitation: this._consecutiveHighExcitation,
            excitationRescueThreshold: this._sleepModeActive
                ? SLEEP_WATCHDOG_THRESHOLD
                : EXCITATION_WATCH_THRESHOLD,
            hypoexcitationRescues: this._hypoexcitationRescues,
            lastHypoexcitationRescueAt: this._lastHypoexcitationRescueAt,
            consecutiveHypoexcitation: this._consecutiveHypoexcitation,
            hypoexcitationRescueThreshold: HYPOEXCITATION_WATCH_THRESHOLD,
            hypoexcitationSkippedSafeBalance: this._hypoexcitationSkippedSafeBalance,
            minimumExcitationSkippedHighBalance: this._minimumExcitationSkippedHighBalance,
            hypoexcitationSafeBalanceMax: HYPOEXCITATION_SAFE_BALANCE_MAX,
            minimumExcitationMaxBalanceForRescue: MINIMUM_EXCITATION_MAX_BALANCE_FOR_RESCUE,
            sleepModulatorSkips: this._sleepModulatorSkips,
            internalRescues: this.state.internalRescues,
            noiseClamps: this.state.noiseClamps,
            uResets: this.state.uResets,
            prunesWhileExited: this.state.prunesWhileExited,
            modulatorResetsApplied: this.state.modulatorResetsApplied,
            emergencyModulatorActive: this._emergencyModulatorApplied
                && Date.now() < this._emergencyModulatorUntil,
            affective: this.getAffectiveState(),
            microstate: this._classifyMicrostate(this.substrate?.modulators || {}),
            externalModulationCount: this._externalModulationHistory.length,
            sleepMetrics: { ...this._sleepMetrics },
            wakeUpPending: this._pendingWakeUp,
            pendingWakeupReason: this._pendingWakeupReason,

            // [V4.0] Diagnóstico homeostático
            homeostatic: homeostaticState,
            homeostaticCorrectionsApplied: this.state.homeostaticCorrectionsApplied,
            homeostaticFailSafes: this.state.homeostaticFailSafes,

            // [V4.1] Diagnóstico de corrección asintótica por govern
            asymptoticCorrectionsTotal: this._sleepMetrics.asymptoticCorrections,
            asymptoticRecoveryPartialCorrections: this._sleepMetrics.asymptoticRecoveryPartialCorrections,
            continuousECCorrectionsPerGovern: this.state.continuousECCorrectionsPerGovern,
            asymptoticLastReason: this.state.asymptoticLastReason,
            stressDecayAppliedLastGovern: this.state.stressDecayAppliedLastGovern,

            minimumExcitation: {
                applied: this._minimumExcitationApplied,
                consecutiveCycles: this._consecutiveMinimumExcitationCycles,
                lastLogAgoMs: this._lastMinimumExcitationLogAt
                    ? Date.now() - this._lastMinimumExcitationLogAt
                    : null,
                thresholds: {
                    wakeRate: MINIMUM_EXCITATION_RATE_WAKE,
                    wakeCurrent: MINIMUM_EXCITATION_CURRENT_WAKE,
                    sleepRate: MINIMUM_EXCITATION_RATE_SLEEP,
                    sleepCurrent: MINIMUM_EXCITATION_CURRENT_SLEEP,
                },
            },
        };
    }

    getPopulationActivity() {
        if (!this.substrate) return {};
        return this.substrate.getAllActivity();
    }

    getModuleActivity(moduleName) {
        if (!this.substrate) return { rate: 0, meanV: -65, n: 0 };

        const mappings = {
            environment: ['input_sensory', 'input_thalamic'],
            personality: ['cortex_l23', 'cortex_l5'],
            biochemical: ['brainstem_na', 'brainstem_5ht', 'vta'],
            emotional: ['amygdala_la', 'amygdala_ba', 'amygdala_ce'],
            cognitive: ['cortex_l23', 'cortex_l5', 'interneurons_fs'],
            memory: ['hippocampus_ca1', 'hippocampus_ca3', 'hippocampus_dg'],
            motivation: ['striatum', 'vta'],
            sleep: ['thalamus_tc', 'thalamus_re'],
            motor: ['motor_cortex', 'cerebellum'],
            control: ['cortex_l5', 'cortex_l6']
        };

        const pops = mappings[moduleName] || [];
        let totalRate = 0, totalV = 0, n = 0;
        for (const p of pops) {
            const act = this.substrate.activity.get(p);
            if (!act) continue;
            totalRate += act.rateEMA;
            totalV += act.meanV;
            n++;
        }
        return {
            rate: n > 0 ? totalRate / n : 0,
            meanV: n > 0 ? totalV / n : -65,
            n
        };
    }

    setPlasticity(factor) {
        this.config.plasticityGlobal = Math.max(0.1, Math.min(3.0, factor));
    }

    getHealthTexture() { return this._healthTexture; }

    getEmergentEmotions(limit = 5) {
        if (!this._emergentEmotionDetector) return [];
        return this._emergentEmotionDetector.getRecent(limit);
    }

    reset() {
        if (this.substrate) this.substrate.reset();
        this.state = {
            health: 1.0, meanSpikeRate: 0, excitationInhibitionBalance: 0.5,
            oscillationBand: 'alpha', silencedNeurons: 0, overactiveNeurons: 0,
            prunedNeurons: 0, grownNeurons: 0, replaysExecuted: 0,
            lastHomeostasisAt: 0, lastReplayAt: 0, lastPruningAt: 0,
            lastGrowthCheckAt: 0, growthSaturated: false,
            internalRescues: 0, noiseClamps: 0, uResets: 0,
            prunesWhileExited: 0, modulatorResetsApplied: 0,
            overactivePrunes: 0,
            homeostaticCorrectionsApplied: 0,
            homeostaticFailSafes: 0,
            continuousECCorrectionsPerGovern: 0,
            asymptoticLastReason: null,
            stressDecayAppliedLastGovern: 0,
        };
        this.recentRates = [];
        this.recentBalance = [];
        this._pendingCurrents.clear();
        this._replayQueue = [];
        this._warmupUntil = 0;
        this._warmupCurrent = 0;
        this._lastLogAt = {
            homeostasis: 0, pruning: 0, growth: 0, replay: 0, basal: 0, warmup: 0,
            excitationRescue: 0, sleepEntry: 0, hypoexcitationRescue: 0,
        };
        this._healthTexture = null;
        if (this.behavioralReadout) this.behavioralReadout.reset();
        this._sleepModeActive = false;
        this._sleepModeActivations = 0;
        this._sleepModeCycles = 0;
        this._sleepModeSince = null;
        this._lastSleepState = null;
        this._sleepModulatorSkips = 0;
        this._excitationRescues = 0;
        this._lastExcitationRescueAt = 0;
        this._consecutiveHighExcitation = 0;
        this._hypoexcitationRescues = 0;
        this._lastHypoexcitationRescueAt = 0;
        this._consecutiveHypoexcitation = 0;
        this._hypoexcitationSkippedSafeBalance = 0;
        this._minimumExcitationSkippedHighBalance = 0;
        this._emergencyModulatorUntil = 0;
        this._emergencyModulatorApplied = false;
        this._externalModulationHistory = [];
        this._affectiveCache = null;
        this._affectiveCacheAt = 0;
        this._sleepMetrics = {
            sleepBasalCurrentsSkipped: 0,
            sleepTargetedCurrentsApplied: 0,
            sleepHomeostasisBoosts: 0,
            sleepWatchdogRescues: 0,
            sleepModulatorForced: 0,
            sleepModulatorSkipped: 0,
            sleepWakeUps: 0,
            noiseAmpClampsApplied: 0,
            continuousEICorrections: 0,
            continuousEICorrectionTotal: 0,
            continuousECCooldownHits: 0,
            continuousECDeepSleepSkips: 0,
            continuousECWeightScales: 0,
            continuousECWeightTotal: 0,
            continuousECWakeCorrections: 0,
            continuousECSleepCorrections: 0,
            asymptoticCorrections: 0,
            asymptoticDeadbandSkips: 0,
            asymptoticRecoverySkips: 0,
            asymptoticRecoveryModeEntrances: 0,
            asymptoticFailSafes: 0,
            asymptoticRecoveryPartialCorrections: 0,
        };
        this._pendingWakeUp = false;
        this._pendingWakeupReason = null;
        this._continuousECCycleCount = 0;
        this._continuousECThisCycle = 0;

        this._lastSTDPSnapshot = {
            learningGate: 1.0,
            strengthened: 0,
            weakened: 0,
            stdp: null,
        };

        this._minimumExcitationApplied = 0;
        this._consecutiveMinimumExcitationCycles = 0;
        this._lastMinimumExcitationLogAt = 0;

        // [V4.0] Reset del controlador homeostático
        try {
            this.homeostatic.reset();
        } catch (_) {}
    }

    exportData() {
        const state = this.getState();
        return {
            state,
            substrate: this.substrate ? {
                tick: this.substrate.tick,
                nNeurons: this.substrate.nNeurons,
                nSynapses: this.substrate.nSynapses,
                totalSpikes: this.substrate.totalSpikes,
                populations: Array.from(this.substrate.populations.entries()).map(([name, p]) => ({
                    name, count: p.count, type: p.type, inhibitory: p.inhibitory
                })),
                experiential: this.substrate.getExperientialState(),
                oscillation: this.substrate.getOscillationState(),
                narrative: this.substrate.narrate(),
                learningGate: state.learningGate,
                strengthened: state.strengthened,
                weakened: state.weakened,
                stdp: state.stdp,
            } : null,
            activity: this.getPopulationActivity(),
            replayQueue: this._replayQueue.slice(-20),
            emergentEmotions: this._emergentEmotionDetector ? this._emergentEmotionDetector.getRecent(10) : [],
            behavioralReadout: this.behavioralReadout ? this.behavioralReadout.getStats() : null,
            affective: this.getAffectiveState(),
            externalModulationHistory: this._externalModulationHistory.slice(-20),
            sleepMetrics: { ...this._sleepMetrics },
            wakeUpPending: this._pendingWakeUp,
            pendingWakeupReason: this._pendingWakeupReason,
            homeostatic: this.homeostatic.exportData(),
        };
    }
}
