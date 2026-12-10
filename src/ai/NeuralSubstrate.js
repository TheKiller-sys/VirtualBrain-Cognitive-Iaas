// src/modules/NeuralSubstrate.js
// ============================================================
// CEREBRO DIGITAL — SUSTRATO NEURONAL REAL V2.8
// ============================================================
//
// CAMBIOS V2.8 (Fix 4 — resucitación de sustrato en coma):
//   - [FIX CRÍTICO] `_internalExcitationWatchdog()` distinguía
//     incorrectamente "hiperexcitación" de "coma con balance 1.0".
//     Cuando el sustrato entraba en coma (meanRate ≈ 0, todas las
//     poblaciones silenciosas), balance = excRate/(excRate+inhRate)
//     ≈ 1.0 porque inhRate = 0. El watchdog interpretaba 1.0 como
//     hiper y aplicaba `_applyHyperexcitationRescue()` que
//     HIPERPOLARIZA las excitatorias (v -= 2.0). Resultado: el
//     coma se perpetuaba. Con 184 rescates sin recuperación era
//     evidente.
//
//     Ahora: tres casos distinguidos:
//       1. Silencio total (meanRate < 0.0005) → resucitar
//       2. Hipo con actividad residual (balance < 0.15) → resucitar
//       3. Hiper real (balance > 0.85 Y meanRate > 0.005) → inhibir
//
//     El "hiper" solo se trata como hiper si HAY actividad real
//     desequilibrada. Silencio + balance alto NO es hiper.
//
//   - [FIX CRÍTICO] `_applyHypoexcitationRescue()` usaba boost += 5.0
//     sobre v. Desde -65mV, +5mV lleva a -60mV. La dinámica
//     Izhikevich en -60mV da dV = -3mV/tick. El boost se disipaba
//     en 1-2 ticks. La sedación de sueño (GABA 0.75, glutamato 0.20)
//     lo anulaba por completo. Resultado: 14 rescates hipo sin
//     recuperación.
//
//     Ahora: RESET a zona "primed" (entre los dos puntos fijos del
//     modelo Izhikevich: estable ≈ -70mV, inestable ≈ -45mV).
//     Target: -50 a -40mV con u recalculado. En esta zona
//     dV > 0 → la neurona sube por dinámica intrínseca y dispara
//     en 2-10 ticks. El patrón es el mismo que usa
//     `_applyVFloorRescue()` (reset, no +=), pero con target más
//     alto para salir del coma.
//
//   - [FIX] Interneuronas inhibitorias: también se resetean, no se
//     hiperpolarizan. En coma, las FS están en -65mV como las
//     demás. Hiperpolarizarlas las apagaba más. Ahora se resetean
//     a -48/-38mV (cerca del umbral) para que disparen el
//     siguiente ciclo y modulen la excitación. Lo mismo para
//     interneurons_lts y thalamus_re.
//
//   - [FIX] Decay de moduladores más agresivo en rescate hipo:
//     GABA -0.05, glutamato +0.05, dopamina +0.03 (antes -0.03,
//     +0.03, +0.02). Nota: NeuralArchitect puede sobrescribir en
//     el siguiente ciclo, pero entre tanto damos varios ticks de
//     respiro.
//
//   - [NUEVO] Constantes INTERNAL_WATCHDOG_ACTIVITY_MEAN_RATE
//     (0.005) y HYPO_RESCUE_V_* para el target de reset.
//
//   - [NUEVO] substrateMemory.record('hypoexcitation_rescue_internal')
//     ahora incluye campo 'reset: primed_zone' para diagnóstico.
//
//   - [DEPRECATED] INTERNAL_HYPOEXCITATION_BOOST e
//     INTERNAL_HYPOEXCITATION_INH_HYPERPOLARIZE ya no se usan.
//     Se mantienen definidos con nota histórica por si algún
//     consumidor externo los importa.
//
// CAMBIOS V2.7 (conservados): watchdog bidireccional, V-floor
//   rescue, safety clamps en gains, deadband 0.15, learningGate
//   floor 0.15.
// CAMBIOS V2.6 (conservados): homeostasis asimétrica suavizada,
//   clamps [0.8, 1.2], contadores hitsHigh/hitsLow.
// CAMBIOS V2.5 (conservados): STDP con synBySrc, caps, gate, homeo
//   cada 200 ticks, saturated reduction.
// CAMBIOS V2.4 (conservados): STDP timing causal, A_PLUS/A_MINUS,
//   gate asimétrico.
// CAMBIOS V2.3 (conservados): tonic inhibition, sleep mode, E/I
//   cacheado, homeostasis asimétrica, noise clamp, watchdog interno.

export const NEURON_TYPES = Object.freeze({
    RS:  { id: 0, name: 'Regular Spiking',     a: 0.02,  b: 0.20,  c: -65, d: 8,   inhib: false, desc: 'Excitatoria cortical principal' },
    IB:  { id: 1, name: 'Intrinsically Bursting', a: 0.02, b: 0.20, c: -55, d: 4,   inhib: false, desc: 'Excitatoria con bursts' },
    CH:  { id: 2, name: 'Chattering',          a: 0.02,  b: 0.20,  c: -50, d: 2,   inhib: false, desc: 'Excitatoria de alta frecuencia' },
    FS:  { id: 3, name: 'Fast Spiking',        a: 0.10,  b: 0.20,  c: -65, d: 2,   inhib: true,  desc: 'Interneurona inhibitoria rápida' },
    LTS: { id: 4, name: 'Low-Threshold Spiking', a: 0.02, b: 0.25, c: -65, d: 2,  inhib: true,  desc: 'Interneurona inhibitoria lenta' },
    TC:  { id: 5, name: 'Thalamo-Cortical',    a: 0.02,  b: 0.25,  c: -65, d: 0.05, inhib: false, desc: 'Relevo talámico' },
    RE:  { id: 6, name: 'Reticular',           a: 0.02,  b: 0.25,  c: -65, d: 2,   inhib: true,  desc: 'Inhibición talámica' }
});

const V_INIT      = -65;
const V_THRESHOLD = 30;
const V_MIN       = -100;
const V_MAX       = 40;

const TAU_STDP_PRE  = 20;
const TAU_STDP_POST = 20;
const STDP_A_PLUS   = 0.015;
const STDP_A_MINUS  = 0.010;
const STDP_WINDOW_TICKS = Math.max(TAU_STDP_PRE, TAU_STDP_POST);
const W_MIN         = 0;
const W_MAX         = 1.0;
const W_INIT_EXC    = 0.3;
const W_INIT_INH    = 0.5;

// [FIX B.1.1] Caps por tick para STDP
const MAX_STRENGTHENED_PER_TICK = 500;
const MAX_WEAKENED_PER_TICK = 100;

const DELAY_MIN_MS = 1;
const DELAY_MAX_MS = 20;
const MAX_DELAY_SLOTS = 32;

const BULK_SAMPLING_THRESHOLD = 0.3;
const SAMPLING_MAX_ATTEMPTS_FACTOR = 4;

const INTERNAL_WATCHDOG_EVERY_N_TICKS = 200;
const INTERNAL_WATCHDOG_BALANCE_THRESHOLD = 0.85;
const INTERNAL_WATCHDOG_GABA_BOOST = 15.0;
const INTERNAL_WATCHDOG_HYPERPOLARIZE = -2.0;

// ============================================================
// [NUEVO V2.8] WATCHDOG: distinguir hiper real de coma silencioso
// ============================================================
// El hiper real requiere meanRate > ACTIVITY_MEAN_RATE. Por debajo
// de ese umbral estamos ante silencio, no ante hiper: el balance
// 1.0 viene de division por cero (inhRate = 0), no de excitacion
// desequilibrada.
const INTERNAL_WATCHDOG_ACTIVITY_MEAN_RATE = 0.005;

// ============================================================
// [NUEVO V2.8] RESCATE HIPO: reset a zona primed
// ============================================================
// El modelo Izhikevich tiene dos puntos fijos para RS (a=0.02,
// b=0.20): uno estable cerca de -70mV y uno inestable cerca de
// -45mV. Cualquier v entre ambos tiene dV > 0 → la neurona sube
// por dinamica intrinseca. Con ruido de ±0.5mV y jitter inicial,
// alcanza el umbral en 2-10 ticks.
//
// Target para excitatorias: -50 a -40mV (jitter 10mV).
// Target para FS (a=0.10, mas rapida): -48 a -38mV (mas cerca del
// umbral porque su dV es mayor).
const HYPO_RESCUE_V_MIN_TARGET = -50;
const HYPO_RESCUE_V_RANGE = 10;
const HYPO_RESCUE_FS_MIN_TARGET = -48;
const HYPO_RESCUE_FS_RANGE = 10;

// ============================================================
// [V2.7 CONSERVADO] Umbrales de hipoexcitacion
// ============================================================
const INTERNAL_HYPOEXCITATION_BALANCE_THRESHOLD = 0.15;
const INTERNAL_HYPOEXCITATION_RATE_THRESHOLD = 0.0005;
// [DEPRECATED V2.8] Ya no se usa: el rescate hipo ahora resetea
// v a zona primed en lugar de sumar boost. Se mantiene por
// compatibilidad de imports externos.
const INTERNAL_HYPOEXCITATION_BOOST = 5.0;
const INTERNAL_HYPOEXCITATION_INH_HYPERPOLARIZE = -3.0;
const INTERNAL_HYPOEXCITATION_MODULATOR_DECAY_GABA = 0.03;
const INTERNAL_HYPOEXCITATION_MODULATOR_BOOST_GLU = 0.03;
const INTERNAL_HYPOEXCITATION_MODULATOR_BOOST_DOPA = 0.02;

// [NUEVO V2.7] V-floor rescue
const V_FLOOR_STUCK_THRESHOLD = V_MIN + 2;
const V_FLOOR_RESCUE_RATIO = 0.30;

// [NUEVO V2.7] Safety clamps en gains
const SILENCE_MEAN_RATE_THRESHOLD = 0.0005;
const SILENCE_GABA_GAIN_CEIL = 1.1;
const SILENCE_GLUT_GAIN_FLOOR = 0.9;
const SILENCE_DOPA_GAIN_FLOOR = 0.9;

const TONIC_INHIBITION_BALANCE_THRESHOLD = 0.70;
const TONIC_INHIBITION_GAIN = 8.0;
const TONIC_INHIBITION_SLEEP_MULT = 1.5;
const TONIC_INHIBITION_MIN = 0.0;
const TONIC_INHIBITION_MAX = 6.0;

const HOMEOSTASIS_ASYMMETRIC_STRENGTH = 0.5;
const HOMEOSTASIS_SCALE_MIN = 0.1;
const HOMEOSTASIS_SCALE_MAX = 1.5;

// ============================================================
// [FIX 1 V2.6] CLAMPS SIMÉTRICOS SUAVES PARA FACTORES ASIMÉTRICOS
// ============================================================
// [FIX V2.7] Deadband ampliado de 0.10 a 0.15 para evitar oscilación.
const HOMEOSTASIS_ASYM_FACTOR_MIN = 0.8;
const HOMEOSTASIS_ASYM_FACTOR_MAX = 1.2;
const HOMEOSTASIS_ASYM_DEADBAND = 0.15;

const NOISE_AMP_MAX = 0.20;
const NOISE_QUADRATIC_COMPENSATION_DIVISOR = 12;

// ============================================================
// EXPERIENTIAL TRACKER
// ============================================================
// ============================================================
// MODELO NEUROCIENTÍFICO DE AFECTO
// Basado en: Leknes & Tracey 2008 (pain-pleasure balance),
//            Cacioppo 1999 (positivity offset / negativity bias),
//            Berridge 2013 (liking vs wanting),
//            Melzack 2005 (neuromatrix).
// ============================================================
class ExperientialTracker {
    constructor(maxNeurons) {
        this.pain = new Float32Array(maxNeurons); // [0,1] Dolor/Displacer
        this.joy  = new Float32Array(maxNeurons); // [0,1] Placer/Liking
        this.experience = new Float32Array(maxNeurons);

        // Parámetros de asimetría afectiva (calibrables)
        this.NEGATIVITY_BIAS   = 1.4;   // El dolor escala 1.4x más rápido
        this.POSITIVITY_OFFSET = 0.05;  // En reposo, joy base > 0
        this.MUTUAL_INHIBITION = 0.3;   // Inhibición mutua (Leknes & Tracey)
        this.DECAY             = 0.98;  // Integración temporal lenta
        this.LEARN             = 0.02;  // Tasa de integración
    }

    updatePain(neuronIdx, displeasureDrive) {
        if (neuronIdx >= this.pain.length) return;
        const drive = Math.max(0, Math.min(1, displeasureDrive || 0));
        const amplified = Math.min(1, drive * this.NEGATIVITY_BIAS);
        const inhibited = amplified * (1 - this.MUTUAL_INHIBITION * this.joy[neuronIdx]);
        this.pain[neuronIdx] = this.pain[neuronIdx] * this.DECAY + inhibited * this.LEARN;
    }

    updateJoy(neuronIdx, pleasureDrive) {
        if (neuronIdx >= this.joy.length) return;
        const drive = Math.max(0, Math.min(1, pleasureDrive || 0));
        const withOffset = Math.max(this.POSITIVITY_OFFSET, drive);
        const inhibited = withOffset * (1 - this.MUTUAL_INHIBITION * this.pain[neuronIdx]);
        this.joy[neuronIdx] = this.joy[neuronIdx] * this.DECAY + inhibited * this.LEARN;
    }

    // Actualización "legacy" por compatibilidad (por si otro módulo lo llama).
    // Traduce voltaje a drives normalizados.
    updateFromVoltage(neuronIdx, v, spiked) {
        if (neuronIdx >= this.pain.length) return;
        // Displacer: hiperpolarización patológica o despolarización excesiva
        let displeasure = 0;
        if (v < -80) displeasure = Math.min(1, (-80 - v) / 20);
        else if (v > 20) displeasure = Math.min(1, (v - 20) / 10);
        // Placer: spike como proxy de recompensa (wanting, no liking)
        const pleasure = spiked ? 0.6 : 0.0;
        this.updatePain(neuronIdx, displeasure);
        this.updateJoy(neuronIdx, pleasure);
    }

    getAggregate(nNeurons) {
        if (nNeurons === 0) return { pain: 0, joy: 0, mood: 0, experience: 0, n: 0 };
        let totalPain = 0, totalJoy = 0, totalExp = 0;
        for (let i = 0; i < nNeurons; i++) {
            totalPain += this.pain[i];
            totalJoy  += this.joy[i];
            totalExp  += this.experience[i];
        }
        const painAvg = totalPain / nNeurons;
        const joyAvg  = totalJoy  / nNeurons;
        // Mood: balance hedónico normalizado a [-1, 1]
        const mood = (joyAvg - painAvg) / (joyAvg + painAvg + 0.1);
        return {
            pain: +painAvg.toFixed(4),
            joy:  +joyAvg.toFixed(4),
            mood: +mood.toFixed(4),
            experience: +(totalExp / nNeurons).toFixed(4),
            n: nNeurons
        };
    }

    reset(nNeurons) {
        const n = nNeurons || this.pain.length;
        for (let i = 0; i < n; i++) {
            this.pain[i] = 0;
            this.joy[i]  = 0;
            this.experience[i] = 0;
        }
    }
}

// ============================================================
// OSCILLATION DIRECTOR
// ============================================================
class OscillationDirector {
    constructor() {
        this.activityHistory = [];
        this.band = 'alpha';
        this.strength = 0;
    }

    detect(globalActivity) {
        this.activityHistory.push(globalActivity);
        if (this.activityHistory.length > 100) this.activityHistory.shift();
        if (this.activityHistory.length < 50) return;

        const mean = this.activityHistory.reduce((a, b) => a + b, 0) / this.activityHistory.length;
        const centered = this.activityHistory.map(v => v - mean);

        const bands = {
            delta: [2, 4], theta: [4, 8], alpha: [8, 13],
            beta: [13, 30], gamma: [30, 80],
        };

        let dominantBand = 'alpha';
        let maxCorr = 0;

        for (const [band, [fMin, fMax]] of Object.entries(bands)) {
            const periodMin = Math.floor(1000 / fMax);
            const periodMax = Math.floor(1000 / fMin);
            let bandCorr = 0;
            for (let lag = periodMin; lag <= periodMax; lag++) {
                if (lag >= centered.length) break;
                let corr = 0;
                for (let i = 0; i < centered.length - lag; i++) {
                    corr += centered[i] * centered[i + lag];
                }
                corr /= (centered.length - lag);
                bandCorr = Math.max(bandCorr, corr);
            }
            if (bandCorr > maxCorr) {
                maxCorr = bandCorr;
                dominantBand = band;
            }
        }
        this.band = dominantBand;
        this.strength = maxCorr;
    }

    getModulations() {
        return {
            delta: { cortex_l23: -0.5, thalamus_tc: -0.3 },
            theta: { hippocampus_ca1: +0.5, hippocampus_ca3: +0.3 },
            alpha: { cortex_l23: +0.2, interneurons_fs: +0.1 },
            beta:  { cortex_l5: +0.4, motor_cortex: +0.3 },
            gamma: { cortex_l23: +0.8, interneurons_fs: +0.6, hippocampus_ca1: +0.5 },
        }[this.band] || {};
    }

    getState() {
        return { band: this.band, strength: +this.strength.toFixed(4) };
    }
}

// ============================================================
// SUBSTRATE MEMORY
// ============================================================
class SubstrateMemory {
    constructor() {
        this.events = [];
        this.maxEvents = 500;
        this._currentTick = 0;
    }

    setTick(tick) { this._currentTick = tick; }

    record(type, data) {
        this.events.push({ type, data, at: Date.now(), tick: this._currentTick });
        if (this.events.length > this.maxEvents) this.events.shift();
    }

    recent(type = null, limit = 20) {
        let filtered = this.events;
        if (type) filtered = filtered.filter(e => e.type === type);
        return filtered.slice(-limit);
    }

    narrate() {
        const parts = [];
        const activityChanges = this.recent('activity_shift', 5);
        if (activityChanges.length > 0) {
            parts.push(`Mi actividad ha cambiado ${activityChanges.length} veces recientemente.`);
        }
        const homeostasis = this.recent('homeostasis', 3);
        for (const opt of homeostasis) {
            if (opt.data.sumBefore !== undefined) {
                parts.push(`Me reequilibré: suma de pesos ${opt.data.sumBefore.toFixed(1)} → ${opt.data.sumAfter.toFixed(1)}.`);
            }
        }
        const learning = this.recent('learning_event', 3);
        for (const l of learning) {
            if (l.data.significant) {
                parts.push(`Aprendí: ${l.data.significant} sinapsis cambiaron significativamente.`);
            }
        }
        const oscillation = this.recent('oscillation_change', 3);
        for (const o of oscillation) {
            parts.push(`Mi banda dominante pasó a ${o.data.band}.`);
        }
        const rescues = this.recent('excitation_rescue_internal', 3);
        if (rescues.length > 0) {
            parts.push(`He tenido ${rescues.length} rescates internos de excitación recientes.`);
        }
        const hypoRescues = this.recent('hypoexcitation_rescue_internal', 3);
        if (hypoRescues.length > 0) {
            parts.push(`He tenido ${hypoRescues.length} rescates internos de hipoexcitación recientes.`);
        }
        const saturated = this.recent('saturated_reduction', 3);
        if (saturated.length > 0) {
            const total = saturated.reduce((s, e) => s + (e.data.saturated || 0), 0);
            parts.push(`He reducido ${total} sinapsis saturadas.`);
        }
        const vFloor = this.recent('v_floor_rescue', 3);
        if (vFloor.length > 0) {
            const total = vFloor.reduce((s, e) => s + (e.data.stuckCount || 0), 0);
            parts.push(`He rescatado ${total} neuronas atrapadas en el piso.`);
        }
        return parts.join(' ') || 'Todavía no tengo historia que contar.';
    }
}

// ============================================================
// NEURAL SUBSTRATE V2.8
// ============================================================
export class NeuralSubstrate {
    constructor(opts = {}) {
        this.maxNeurons = Math.min(opts.maxNeurons ?? 50000, 200000);
        this.maxSynapses = Math.min(opts.maxSynapses ?? 25000000, 100000000);
        this.dt = opts.dt ?? 1.0;
        this.seed = opts.seed ?? 0;

        this.populations = new Map();

        this.nNeurons = 0;
        this.v         = new Float32Array(this.maxNeurons);
        this.u         = new Float32Array(this.maxNeurons);
        this.type      = new Uint8Array(this.maxNeurons);
        this.a         = new Float32Array(this.maxNeurons);
        this.b         = new Float32Array(this.maxNeurons);
        this.c         = new Float32Array(this.maxNeurons);
        this.d         = new Float32Array(this.maxNeurons);

        this.isInhibitory = new Uint8Array(this.maxNeurons);

        this.lastSpikeTick   = new Int32Array(this.maxNeurons).fill(-1000000);
        this.preTrace        = new Float32Array(this.maxNeurons);
        this.postTrace       = new Float32Array(this.maxNeurons);
        this.spikeCount      = new Uint32Array(this.maxNeurons);
        this.refractory      = new Uint8Array(this.maxNeurons);
        this.alive           = new Uint8Array(this.maxNeurons);

        this.nSynapses   = 0;
        this.synSrc      = new Int32Array(this.maxSynapses);
        this.synDst      = new Int32Array(this.maxSynapses);
        this.synWeight   = new Float32Array(this.maxSynapses);
        this.synDelay    = new Uint8Array(this.maxSynapses);
        this.synIsInhib  = new Uint8Array(this.maxSynapses);
        this.synLastUsed = new Int32Array(this.maxSynapses);

        this.synByDst = new Map();
        // [FIX B.1.1] Índice por src para LTD alcanzable
        this.synBySrc = new Map();

        this.delayBuffer = [];
        for (let i = 0; i < MAX_DELAY_SLOTS; i++) {
            this.delayBuffer.push({
                srcNeuron: new Int32Array(0),
                synIdx:    new Int32Array(0),
                count:     0,
                capacity:  0
            });
        }
        this.delayHead = 0;

        this.spikesCurrent = [];
        this.spikesPrevious = [];

        this.activity = new Map();
        this.modulators = {
            dopamina:     0.5,
            serotonina:   0.5,
            noradrenalina: 0.5,
            acetilcolina: 0.5,
            gaba:         0.5,
            glutamato:    0.5,
            cortisol:     0.2,
            oxitocina:    0.3,
            endorfinas:   0.3,
            adrenalina:   0.1
        };

        this.tick = 0;
        this.totalSpikes = 0;
        this.peakSpikeRate = 0;
        // [NUEVO V2.7] Tracking de silencio global
        this._lastSpikeTick = 0;
        this._silentTicks = 0;

        this._sleepModeActive = false;
        this._cachedEIBalance = 0.5;
        this._tonicInhibitionApplications = 0;
        this._tonicInhibitionTotal = 0;

        this._internalRescues = 0;
        this._lastInternalRescueTick = 0;
        // [NUEVO V2.7] Contadores de hipoexcitación
        this._internalHypoexcitations = 0;
        this._lastHypoexcitationTick = 0;
        this._vFloorRescues = 0;

        this._noiseClamps = 0;
        this._noiseCompensations = 0;

        this._lastSTDPMetrics = {
            strengthened: 0,
            weakened: 0,
            significant: 0,
            causalEvents: 0,
            anticausalEvents: 0,
            gate: 1.0,
        };
        this._cumulativeSTDP = {
            strengthened: 0,
            weakened: 0,
            significant: 0,
            causalEvents: 0,
            anticausalEvents: 0,
        };
        this._stdpStrengthBlockedByCap = 0;
        this._stdpWeakBlockedByCap = 0;

        // [FIX 1 V2.6] Contadores de clamp de homeostasis asimétrica
        this._homeostasisClampHitsHigh = 0;
        this._postPruneCooldownTicks = 0;   // [FIX] cooldown post-pruning
        this._homeostasisClampHitsLow = 0;

        this._rngState = this.seed;

        this.experiential = new ExperientialTracker(this.maxNeurons);
        this.oscillationDirector = new OscillationDirector();
        this.substrateMemory = new SubstrateMemory();
    }

    setSleepMode(active) {
        this._sleepModeActive = !!active;
    }

    _rand() {
        if (this._rngState === 0) return Math.random();
        let t = this._rngState += 0x6D2B79F5;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    createPopulation(name, count, typeKey = 'RS', modulators = {}) {
        if (this.populations.has(name)) {
            throw new Error(`Población ya existe: ${name}`);
        }
        const t = NEURON_TYPES[typeKey];
        if (!t) throw new Error(`Tipo de neurona desconocido: ${typeKey}`);

        const actualCount = Math.min(count, this.maxNeurons - this.nNeurons);
        if (actualCount <= 0) {
            console.warn(`⚠️ createPopulation("${name}"): sin espacio (${this.nNeurons}/${this.maxNeurons})`);
            return null;
        }
        if (actualCount < count) {
            console.warn(`⚠️ createPopulation("${name}"): truncada ${count}→${actualCount} (${this.nNeurons}/${this.maxNeurons})`);
        }

        const start = this.nNeurons;
        const end = start + actualCount;
        const inhibFlag = t.inhib ? 1 : 0;

        for (let i = start; i < end; i++) {
            this.v[i] = V_INIT + this._rand() * 6 - 3;
            this.u[i] = t.b * this.v[i];
            this.type[i] = t.id;
            this.a[i] = t.a;
            this.b[i] = t.b;
            this.c[i] = t.c;
            this.d[i] = t.d;
            this.alive[i] = 1;
            this.isInhibitory[i] = inhibFlag;
            this.lastSpikeTick[i] = -1000000;
            this.preTrace[i] = 0;
            this.postTrace[i] = 0;
            this.spikeCount[i] = 0;
            this.refractory[i] = 0;
        }

        this.nNeurons = end;
        this.populations.set(name, {
            name,
            start,
            end,
            count: actualCount,
            type: typeKey,
            inhibitory: t.inhib,
            modulators
        });

        this.activity.set(name, {
            rate: 0,
            rateEMA: 0,
            meanV: V_INIT,
            spikesThisTick: 0,
            spikesWindow: 0,
            _windowQueue: [],
            _windowCapacity: 100
        });

        return { start, end, count: actualCount };
    }

    growPopulation(name, count) {
        const pop = this.populations.get(name);
        if (!pop) throw new Error(`Población desconocida: ${name}`);

        const t = NEURON_TYPES[pop.type];
        const actualCount = Math.min(count, this.maxNeurons - this.nNeurons);
        if (actualCount <= 0) return null;

        const start = this.nNeurons;
        const end = start + actualCount;
        const inhibFlag = t.inhib ? 1 : 0;

        for (let i = start; i < end; i++) {
            this.v[i] = V_INIT + this._rand() * 6 - 3;
            this.u[i] = t.b * this.v[i];
            this.type[i] = t.id;
            this.a[i] = t.a;
            this.b[i] = t.b;
            this.c[i] = t.c;
            this.d[i] = t.d;
            this.alive[i] = 1;
            this.isInhibitory[i] = inhibFlag;
            this.lastSpikeTick[i] = -1000000;
        }

        this.nNeurons = end;
        pop.end = end;
        pop.count += actualCount;

        this.substrateMemory.record('growth', { population: name, count: actualCount });
        return { start, end, count: actualCount };
    }

    killNeurons(indices) {
        let killed = 0;
        for (const i of indices) {
            if (i >= 0 && i < this.nNeurons && this.alive[i]) {
                this.alive[i] = 0;
                this.v[i] = V_INIT;
                this.u[i] = 0;
                this.refractory[i] = 0;
                killed++;
            }
        }
        return killed;
    }

    // ============================================================
    // [FIX B.1.1] INDEXACIÓN POR DST Y POR SRC
    // ============================================================
    _indexSynapse(dstNeuron, synIdx) {
        let arr = this.synByDst.get(dstNeuron);
        if (!arr) {
            arr = [];
            this.synByDst.set(dstNeuron, arr);
        }
        arr.push(synIdx);

        const src = this.synSrc[synIdx];
        let srcArr = this.synBySrc.get(src);
        if (!srcArr) {
            srcArr = [];
            this.synBySrc.set(src, srcArr);
        }
        srcArr.push(synIdx);
    }

    _rebuildSynapticIndex() {
        this.synByDst.clear();
        this.synBySrc.clear();
        for (let k = 0; k < this.nSynapses; k++) {
            if (!this.alive[this.synDst[k]]) continue;
            this._indexSynapse(this.synDst[k], k);
        }
    }

    createSynapse(src, dst, weight = null, delayMs = null) {
        if (this.nSynapses >= this.maxSynapses) return -1;
        if (src < 0 || src >= this.nNeurons || dst < 0 || dst >= this.nNeurons) return -1;
        if (!this.alive[src] || !this.alive[dst]) return -1;

        const srcTypeKey = Object.keys(NEURON_TYPES)[this.type[src]];
        const srcInhib = NEURON_TYPES[srcTypeKey]?.inhib;
        const isInhib = srcInhib ? 1 : 0;

        const w = weight ?? (isInhib ? W_INIT_INH : W_INIT_EXC);
        const dMs = delayMs ?? (DELAY_MIN_MS + this._rand() * (DELAY_MAX_MS - DELAY_MIN_MS));
        const dSlots = Math.max(1, Math.min(MAX_DELAY_SLOTS - 1, Math.round(dMs / this.dt)));

        const idx = this.nSynapses++;
        this.synSrc[idx] = src;
        this.synDst[idx] = dst;
        this.synWeight[idx] = isInhib ? -Math.abs(w) : Math.abs(w);
        this.synDelay[idx] = dSlots;
        this.synIsInhib[idx] = isInhib;
        this.synLastUsed[idx] = 0;

        const slot = (this.delayHead + dSlots) % MAX_DELAY_SLOTS;
        this._appendToDelaySlot(slot, src, idx);
        this._indexSynapse(dst, idx);

        return idx;
    }

    _appendToDelaySlot(slotIdx, srcNeuron, synIdx) {
        const slot = this.delayBuffer[slotIdx];
        if (slot.count >= slot.capacity) {
            const newCap = Math.max(16, slot.capacity * 2);
            const newSrc = new Int32Array(newCap);
            const newSyn = new Int32Array(newCap);
            newSrc.set(slot.srcNeuron.subarray(0, slot.count));
            newSyn.set(slot.synIdx.subarray(0, slot.count));
            slot.srcNeuron = newSrc;
            slot.synIdx = newSyn;
            slot.capacity = newCap;
        }
        slot.srcNeuron[slot.count] = srcNeuron;
        slot.synIdx[slot.count] = synIdx;
        slot.count++;
    }

    createSynapsesBulk(spec) {
        const [s0, s1] = spec.srcRange;
        const [d0, d1] = spec.dstRange;
        const prob = spec.probability ?? 0.1;
        const [wmin, wmax] = spec.weightRange ?? [W_INIT_EXC * 0.5, W_INIT_EXC * 1.5];
        const [dmin, dmax] = spec.delayRange ?? [DELAY_MIN_MS, DELAY_MAX_MS];

        const nDst = d1 - d0;
        if (nDst <= 0 || s1 <= s0) return 0;

        let created = 0;
        const useSampling = prob < BULK_SAMPLING_THRESHOLD;
        const expectedPerSrc = Math.max(1, Math.round(prob * nDst));
        const maxAttemptsPerSrc = expectedPerSrc * SAMPLING_MAX_ATTEMPTS_FACTOR + 8;
        const capacityLimit = this.maxSynapses;

        for (let s = s0; s < s1; s++) {
            if (!this.alive[s]) continue;

            const srcTypeKey = Object.keys(NEURON_TYPES)[this.type[s]];
            const isInhib = NEURON_TYPES[srcTypeKey]?.inhib ? 1 : 0;

            if (useSampling) {
                let made = 0;
                let attempts = 0;
                while (made < expectedPerSrc && attempts < maxAttemptsPerSrc) {
                    attempts++;
                    if (this.nSynapses >= capacityLimit) break;
                    const d = d0 + ((this._rand() * nDst) | 0);
                    if (d === s) continue;
                    if (!this.alive[d]) continue;

                    const w = wmin + this._rand() * (wmax - wmin);
                    const dMs = dmin + this._rand() * (dmax - dmin);
                    const dSlots = Math.max(1, Math.min(MAX_DELAY_SLOTS - 1, Math.round(dMs / this.dt)));

                    const idx = this.nSynapses++;
                    this.synSrc[idx] = s;
                    this.synDst[idx] = d;
                    this.synWeight[idx] = isInhib ? -Math.abs(w) : Math.abs(w);
                    this.synDelay[idx] = dSlots;
                    this.synIsInhib[idx] = isInhib;
                    this.synLastUsed[idx] = 0;

                    const slot = (this.delayHead + dSlots) % MAX_DELAY_SLOTS;
                    this._appendToDelaySlot(slot, s, idx);
                    this._indexSynapse(d, idx);

                    created++;
                    made++;
                }
            } else {
                for (let d = d0; d < d1; d++) {
                    if (this.nSynapses >= capacityLimit) break;
                    if (!this.alive[d]) continue;
                    if (s === d) continue;
                    if (this._rand() > prob) continue;

                    const w = wmin + this._rand() * (wmax - wmin);
                    const dMs = dmin + this._rand() * (dmax - dmin);
                    const dSlots = Math.max(1, Math.min(MAX_DELAY_SLOTS - 1, Math.round(dMs / this.dt)));

                    const idx = this.nSynapses++;
                    this.synSrc[idx] = s;
                    this.synDst[idx] = d;
                    this.synWeight[idx] = isInhib ? -Math.abs(w) : Math.abs(w);
                    this.synDelay[idx] = dSlots;
                    this.synIsInhib[idx] = isInhib;
                    this.synLastUsed[idx] = 0;

                    const slot = (this.delayHead + dSlots) % MAX_DELAY_SLOTS;
                    this._appendToDelaySlot(slot, s, idx);
                    this._indexSynapse(d, idx);

                    created++;
                }
            }
        }
        return created;
    }

    _computeNoiseParams() {
        const na = this.modulators.noradrenalina;
        const gaba = this.modulators.gaba;

        let noiseAmp = 0.5 + na * 1.5;
        if (noiseAmp > NOISE_AMP_MAX) {
            noiseAmp = NOISE_AMP_MAX;
            this._noiseClamps++;
        }
        noiseAmp *= (1 - gaba * 0.5);
        noiseAmp = Math.max(0, noiseAmp);

        const noiseBias = 0.04 * (noiseAmp * noiseAmp) / NOISE_QUADRATIC_COMPENSATION_DIVISOR;
        return { noiseAmp, noiseBias };
    }

    _computeTonicInhibition() {
        const balance = this._cachedEIBalance;
        if (!Number.isFinite(balance) || balance < TONIC_INHIBITION_BALANCE_THRESHOLD) {
            return TONIC_INHIBITION_MIN;
        }
        const excess = balance - TONIC_INHIBITION_BALANCE_THRESHOLD;
        const sleepMult = this._sleepModeActive ? TONIC_INHIBITION_SLEEP_MULT : 1.0;
        const gaba = Math.max(0.05, this.modulators.gaba);
        let tonic = excess * TONIC_INHIBITION_GAIN * gaba * sleepMult;
        if (tonic < TONIC_INHIBITION_MIN) tonic = TONIC_INHIBITION_MIN;
        if (tonic > TONIC_INHIBITION_MAX) tonic = TONIC_INHIBITION_MAX;
        return tonic;
    }

    _computeEIBalance() {
        let excRate = 0, inhRate = 0, excN = 0, inhN = 0;
        for (const [, pop] of this.populations) {
            const act = this.activity.get(pop.name);
            if (!act) continue;
            if (pop.inhibitory) { inhRate += act.rateEMA; inhN++; }
            else { excRate += act.rateEMA; excN++; }
        }
        excRate = excN > 0 ? excRate / excN : 0;
        inhRate = inhN > 0 ? inhRate / inhN : 0;
        const total = excRate + inhRate + 1e-9;
        return excRate / total;
    }

    // [NUEVO V2.7] Media de rateEMA para detección de silencio
    _computeMeanRate() {
        let total = 0, n = 0;
        for (const [, act] of this.activity) {
            total += act.rateEMA;
            n++;
        }
        return n > 0 ? total / n : 0;
    }

    step(externalInput = null, externalInputByNeuron = null) {
        this.tick++;
        this.substrateMemory.setTick(this.tick);
        this.spikesPrevious = this.spikesCurrent;
        this.spikesCurrent = [];
        const spikesCurrent = this.spikesCurrent;

        const v = this.v;
        const u = this.u;
        const a = this.a;
        const b = this.b;
        const c = this.c;
        const d = this.d;
        const alive = this.alive;
        const isInhibitory = this.isInhibitory;
        const refractory = this.refractory;
        const lastSpikeTick = this.lastSpikeTick;
        const postTrace = this.postTrace;
        const preTrace = this.preTrace;
        const spikeCount = this.spikeCount;
        const n = this.nNeurons;
        const tick = this.tick;
        const dt = this.dt;

        const experiential = this.experiential;
        const painArr = experiential.pain;
        const joyArr = experiential.joy;
        const expArr = experiential.experience;

        const { noiseAmp, noiseBias } = this._computeNoiseParams();
        if (noiseBias > 0) this._noiseCompensations++;

        const tonicInhibition = this._computeTonicInhibition();
        if (tonicInhibition > 0.001) {
            this._tonicInhibitionApplications++;
            this._tonicInhibitionTotal += tonicInhibition;
        }

        // -------- 1. CORRIENTE EXTERNA --------
        if (externalInput) {
            for (const popName in externalInput) {
                const pop = this.populations.get(popName);
                if (!pop) continue;
                const current = externalInput[popName];
                const start = pop.start;
                const end = pop.end;
                for (let i = start; i < end; i++) {
                    if (alive[i]) v[i] += current;
                }
            }
        }

                // -------- 1b. CORRIENTE EXTERNA POR NEURONA [SNN-LANG] --------
        if (externalInputByNeuron) {
            if (externalInputByNeuron instanceof Map) {
                for (const [idx, current] of externalInputByNeuron) {
                    if (idx >= 0 && idx < n && alive[idx]) v[idx] += current;
                }
            } else if (externalInputByNeuron instanceof Float32Array) {
                const len = Math.min(n, externalInputByNeuron.length);
                for (let i = 0; i < len; i++) {
                    const c = externalInputByNeuron[i];
                    if (c !== 0 && alive[i]) v[i] += c;
                }
            }
        }

// -------- 2. BUCLE COMBINADO --------
        let totalSpikes = this.totalSpikes;

        for (let i = 0; i < n; i++) {
            if (alive[i] === 0) continue;

            const vi = v[i] + (this._rand() - 0.5) * noiseAmp;

            if (refractory[i] > 0) {
                refractory[i]--;
                v[i] = vi;
                continue;
            }

            const ui = u[i];
            const ai = a[i];
            const bi = b[i];

            const dV = (0.04 * vi * vi + 5 * vi + 140 - ui) * dt - noiseBias;
            const dU = ai * (bi * vi - ui) * dt;

            let newV = vi + dV;
            let newU = ui + dU;

            if (tonicInhibition > 0.001 && isInhibitory[i] === 0) {
                newV -= tonicInhibition;
            }

            if (newV < V_MIN) newV = V_MIN;
            else if (newV > V_MAX) newV = V_MAX;

            let fired = 0;
            if (newV >= V_THRESHOLD) {
                newV = c[i];
                newU += d[i];
                refractory[i] = 2;
                fired = 1;

                postTrace[i] += 1;
                lastSpikeTick[i] = tick;
                spikeCount[i]++;
                totalSpikes++;
                spikesCurrent.push(i);
            }

            v[i] = newV;
            u[i] = newU;

            // --- Actualización neurocientífica (dos canales + asimetría) ---
            const dist = newV > -65 ? (newV + 65) : -(newV + 65);
            // Displacer: distancia al reposo normalizada (85mV = escala completa)
            const displeasure = Math.min(1, dist / 85);
            // Placer: recompensa por spike (wanting aproximado)
            const pleasure = fired ? 0.6 : 0.0;
            experiential.updatePain(i, displeasure);
            experiential.updateJoy(i, pleasure);
            // Experience: |dV| normalizado (se mantiene igual)
            const absDV = dV > 0 ? dV : -dV;
            expArr[i] = expArr[i] * 0.99 + Math.min(1, absDV / 20) * 0.01;
        }

        this.totalSpikes = totalSpikes;

        // [NUEVO V2.7] Tracking global de silencio
        if (spikesCurrent.length > 0) {
            this._lastSpikeTick = tick;
            this._silentTicks = 0;
        } else {
            this._silentTicks++;
        }

        // -------- 3. PROPAGAR SINAPSIS --------
        this._propagateDelays();

        // -------- 4. STDP causal --------
        const stdpResult = this._applySTDP();
        this._lastSTDPMetrics = stdpResult;
        this._cumulativeSTDP.strengthened += stdpResult.strengthened;
        this._cumulativeSTDP.weakened += stdpResult.weakened;
        this._cumulativeSTDP.significant += stdpResult.significant;
        this._cumulativeSTDP.causalEvents += stdpResult.causalEvents;
        this._cumulativeSTDP.anticausalEvents += stdpResult.anticausalEvents;

        // [NUEVO] Pruning sináptico automático: si > 85% capacidad,
        // podar 5% cada 100 ticks. Libera RAM + desbloquea STDP.
        if (this.nSynapses > this.maxSynapses * 0.85 && this.tick % 100 === 0) {
            try { this._pruneWeakSynapses(0.05); } catch (e) {
                console.error('[Pruning] ERROR:', e.message);
            }
        }

        // -------- 5. DECAY DE TRAZAS --------
        const decayPre = Math.exp(-dt / TAU_STDP_PRE);
        const decayPost = Math.exp(-dt / TAU_STDP_POST);
        for (let i = 0; i < n; i++) {
            preTrace[i] *= decayPre;
            postTrace[i] *= decayPost;
        }

        // -------- 6. ACTUALIZAR ACTIVIDAD --------
        this._updateActivity();

        // -------- 7. LIMITAR SPIKES --------
        if (spikesCurrent.length > n * 0.5) {
            spikesCurrent.length = Math.floor(n * 0.5);
        }

        // -------- 8. WATCHDOG INTERNO (bidireccional) --------
        this._internalExcitationWatchdog();

        // -------- 9. HOMEOSTASIS — [FIX B.1.3] cada 200 ticks --------
        if (tick % 200 === 0) {
            this._selectiveHomeostasis();
        }

        // -------- 10. OSCILACIÓN --------
        if (tick % 10 === 0) {
            const globalActivity = spikesCurrent.length / (n || 1);
            const beforeBand = this.oscillationDirector.band;
            this.oscillationDirector.detect(globalActivity);
            if (this.oscillationDirector.band !== beforeBand) {
                this.substrateMemory.record('oscillation_change', { band: this.oscillationDirector.band });
            }
        }

        // -------- 11. COORDINACIÓN POR BANDA --------
        this._coordinateByBand();

        return spikesCurrent.length;
    }

    // ============================================================
    // [FIX V2.8] WATCHDOG: distinguir hiper real de coma silencioso
    // ============================================================
    _internalExcitationWatchdog() {
        if (this.tick % INTERNAL_WATCHDOG_EVERY_N_TICKS !== 0) return;

        const balance = this._computeEIBalance();
        this._cachedEIBalance = balance;
        const meanRate = this._computeMeanRate();

        // ============================================================
        // [FIX V2.8] Tres casos, no dos
        // ============================================================
        // Bug anterior (V2.7): la rama hiper se ejecutaba primero y
        // hacía `return`. Con balance=1.0 (coma), entraba siempre la
        // rama hiper y NUNCA la hipo. Y `_applyHyperexcitationRescue`
        // HIPERPOLARIZA excitatorias (v -= 2.0), empeorando el coma.
        //
        // Ahora distinguimos:
        //   1. totallySilent: meanRate < 0.0005 → RESUCITAR
        //      (independientemente del balance; el balance 1.0 es
        //      artefacto de división por cero en inhRate)
        //   2. hypoBalance: balance < 0.15 → RESUCITAR
        //      (hay actividad pero desequilibrada hacia inhibición)
        //   3. realHyper: balance > 0.85 Y meanRate > 0.005 → INHIBIR
        //      (hay actividad real y está desequilibrada hacia
        //      excitación)
        // ============================================================

        const totallySilent = meanRate < INTERNAL_HYPOEXCITATION_RATE_THRESHOLD;
        const hypoBalance = balance < INTERNAL_HYPOEXCITATION_BALANCE_THRESHOLD;
        const realHyper = balance > INTERNAL_WATCHDOG_BALANCE_THRESHOLD
                       && meanRate > INTERNAL_WATCHDOG_ACTIVITY_MEAN_RATE;

        // ---- Prioridad 1: resucitar (silencio o hipo) ----
        if (totallySilent || hypoBalance) {
            this._internalHypoexcitations++;
            this._lastHypoexcitationTick = this.tick;
            this._applyHypoexcitationRescue(balance, meanRate);
            return;
        }

        // ---- Prioridad 2: hiper real (hay actividad, desequilibrada) ----
        if (realHyper) {
            this._internalRescues++;
            this._lastInternalRescueTick = this.tick;
            this._applyHyperexcitationRescue(balance);
        }
    }

    _applyHyperexcitationRescue(balance) {
        const v = this.v;
        const alive = this.alive;

        for (const [, pop] of this.populations) {
            if (pop.inhibitory) continue;
            for (let i = pop.start; i < pop.end; i++) {
                if (!alive[i]) continue;
                v[i] += INTERNAL_WATCHDOG_HYPERPOLARIZE;
                if (v[i] < V_MIN) v[i] = V_MIN;
            }
        }

        const fsPop = this.populations.get('interneurons_fs');
        if (fsPop) {
            for (let i = fsPop.start; i < fsPop.end; i++) {
                if (!alive[i]) continue;
                v[i] += INTERNAL_WATCHDOG_GABA_BOOST;
            }
        }
        const ltsPop = this.populations.get('interneurons_lts');
        if (ltsPop) {
            for (let i = ltsPop.start; i < ltsPop.end; i++) {
                if (!alive[i]) continue;
                v[i] += INTERNAL_WATCHDOG_GABA_BOOST * 0.5;
            }
        }

        this.substrateMemory.record('excitation_rescue_internal', {
            balance: +balance.toFixed(3),
            tick: this.tick,
            sleep: this._sleepModeActive,
        });
    }

    // ============================================================
    // [FIX V2.8] Rescate de hipoexcitación con RESET (no boost)
    // ============================================================
    _applyHypoexcitationRescue(balance, meanRate) {
        const v = this.v;
        const u = this.u;
        const alive = this.alive;
        const b = this.b;

        // ============================================================
        // [FIX V2.8] Reset a zona "primed", no boost aditivo
        // ============================================================
        // Bug anterior (V2.7): v[i] += 5.0 desde -65mV → -60mV.
        // La dinámica Izhikevich en -60mV da dV = -3mV/tick.
        // El boost se disipaba en 1-2 ticks. La sedación de sueño
        // (GABA 0.75, glutamato 0.20) lo anulaba por completo.
        //
        // Ahora: RESET a -50/-40mV (zona entre los dos puntos fijos
        // del modelo Izhikevich: estable ≈ -70mV, inestable ≈ -45mV).
        // Con u = b·v recalculado. En esta zona dV > 0 → sube por
        // dinámica intrínseca y dispara en 2-10 ticks.
        //
        // El patrón es el mismo que usa _applyVFloorRescue() (reset,
        // no +=), pero con target más alto para salir del coma.
        // ============================================================

        // 1. Excitatorias: reset a zona primed
        for (const [, pop] of this.populations) {
            if (pop.inhibitory) continue;
            for (let i = pop.start; i < pop.end; i++) {
                if (!alive[i]) continue;
                v[i] = HYPO_RESCUE_V_MIN_TARGET + this._rand() * HYPO_RESCUE_V_RANGE;
                u[i] = b[i] * v[i];
            }
        }

        // 2. Interneuronas inhibitorias: RESET también, no
        //    hiperpolarizar. En coma, las FS están en -65mV igual
        //    que las demás. Hiperpolarizarlas (-3mV) las apagaba
        //    más y perpetuaba el desbalance. Necesitan disparar el
        //    siguiente ciclo para modular la excitación.
        const fsPop = this.populations.get('interneurons_fs');
        if (fsPop) {
            for (let i = fsPop.start; i < fsPop.end; i++) {
                if (!alive[i]) continue;
                v[i] = HYPO_RESCUE_FS_MIN_TARGET + this._rand() * HYPO_RESCUE_FS_RANGE;
                u[i] = b[i] * v[i];
            }
        }
        const ltsPop = this.populations.get('interneurons_lts');
        if (ltsPop) {
            for (let i = ltsPop.start; i < ltsPop.end; i++) {
                if (!alive[i]) continue;
                v[i] = HYPO_RESCUE_V_MIN_TARGET + this._rand() * HYPO_RESCUE_V_RANGE;
                u[i] = b[i] * v[i];
            }
        }
        // Thalamus reticular (inhibitory relay) — mismo tratamiento
        const rePop = this.populations.get('thalamus_re');
        if (rePop) {
            for (let i = rePop.start; i < rePop.end; i++) {
                if (!alive[i]) continue;
                v[i] = HYPO_RESCUE_V_MIN_TARGET + this._rand() * HYPO_RESCUE_V_RANGE;
                u[i] = b[i] * v[i];
            }
        }

        // 3. [FIX ANTI-CICLO] Ajuste de moduladores MÁS AGRESIVO.
        // Con FIX A (NeuralArchitect ya no re-aplica moduladores cada govern),
        // este rescate puede ser sostenido. Objetivo: estado "despierto".
        try {
            this.modulators.gaba = Math.max(0.35, this.modulators.gaba - 0.15);
            this.modulators.glutamato = Math.min(0.75, this.modulators.glutamato + 0.15);
            this.modulators.dopamina = Math.min(0.45, this.modulators.dopamina + 0.10);
            this.modulators.noradrenalina = Math.min(0.55, (this.modulators.noradrenalina || 0.3) + 0.08);
            this.modulators.acetilcolina = Math.min(0.55, (this.modulators.acetilcolina || 0.4) + 0.05);
        } catch (_) {}

        this.substrateMemory.record('hypoexcitation_rescue_internal', {
            balance: +balance.toFixed(3),
            meanRate: +meanRate.toFixed(5),
            tick: this.tick,
            sleep: this._sleepModeActive,
            gaba: +this.modulators.gaba.toFixed(3),
            glutamato: +this.modulators.glutamato.toFixed(3),
            reset: 'primed_zone',
        });
    }

    _propagateDelays() {
        const slotIdx = this.delayHead;
        const slot = this.delayBuffer[slotIdx];
        const n = slot.count;

        if (n > 0) {
            const srcArr = slot.srcNeuron;
            const synArr = slot.synIdx;
            const nNeurons = this.nNeurons;

            const v = this.v;
            const alive = this.alive;
            const refractory = this.refractory;
            const lastSpikeTick = this.lastSpikeTick;
            const synDelay = this.synDelay;
            const synDst = this.synDst;
            const synWeight = this.synWeight;
            const synIsInhib = this.synIsInhib;
            const synLastUsed = this.synLastUsed;

            let glutGain = 0.7 + this.modulators.glutamato * 0.3;
            let dopaGain = 0.8 + this.modulators.dopamina * 0.3;
            let gabaGain = 1.0 + this.modulators.gaba * 0.5;
            const cortGain = 1.0 + this.modulators.cortisol * 0.4;

            // [NUEVO V2.7] Safety clamps: si el sustrato lleva tiempo
            // silencioso, no dejar que la sedación hardcodeada de
            // NeuralArchitect (GABA 0.98, glutamato 0.05) mate al
            // sustrato aunque el watchdog falle.
            if (this._silentTicks > 100) {
                gabaGain = Math.min(SILENCE_GABA_GAIN_CEIL, gabaGain);
                glutGain = Math.max(SILENCE_GLUT_GAIN_FLOOR, glutGain);
                dopaGain = Math.max(SILENCE_DOPA_GAIN_FLOOR, dopaGain);
            }

            const tick = this.tick;

            for (let k = 0; k < n; k++) {
                const src = srcArr[k];
                if (src >= nNeurons || !alive[src]) continue;

                const dtSinceSpike = tick - lastSpikeTick[src];
                const synIdx = synArr[k];
                const dSlots = synDelay[synIdx];
                if (dtSinceSpike !== dSlots) continue;

                const dst = synDst[synIdx];
                if (dst >= nNeurons || !alive[dst]) continue;
                if (refractory[dst] > 0) continue;

                let w = synWeight[synIdx];

                if (synIsInhib[synIdx]) {
                    w *= gabaGain;
                } else {
                    w *= glutGain;
                    w *= dopaGain;
                }
                w *= cortGain;

                v[dst] += w * 5;
                synLastUsed[synIdx] = tick;
            }
        }

        this.delayHead = (this.delayHead + 1) % MAX_DELAY_SLOTS;
        const nextSlot = (this.delayHead + MAX_DELAY_SLOTS - 1) % MAX_DELAY_SLOTS;
        this.delayBuffer[nextSlot].count = 0;
    }

    // ============================================================
    // [FIX B.1.2] LEARNING GATE — sueño atenúa, freno E/I
    // [FIX V2.7] floor 0.15; en sleep no aplica 0.3 si meanRate ya es bajo
    // ============================================================
    _computeLearningGate() {
        let gate = 1.0;

        if (this._sleepModeActive) {
            // [FIX V2.7] En sleep, solo atenuar si el sustrato aún
            // tiene actividad. Si está silencioso, no atenuar más.
            const meanRate = this._computeMeanRate();
            if (meanRate > SILENCE_MEAN_RATE_THRESHOLD) {
                gate *= 0.3;
            }
        }

        if (this.modulators.dopamina > 0.6) gate *= 1.5;
        else if (this.modulators.dopamina < 0.3) gate *= 1.0;
        if (this.modulators.acetilcolina > 0.6) gate *= 1.2;
        if (this.modulators.cortisol > 0.7) gate *= 0.4;
        if (this.modulators.noradrenalina > 0.7) gate *= 1.3;
        if (this.modulators.gaba > 0.7) gate *= 1.2;

        if (this._cachedEIBalance > 0.65) {
            const excess = this._cachedEIBalance - 0.65;
            gate *= Math.max(0.1, 1 - excess * 2);
        }

        // [FIX V2.7] floor 0.15 (antes 0.1)
        return Math.max(0.15, Math.min(5.0, gate));
    }

    // ============================================================
    // [FIX B.1.1] STDP EN DOS FASES CON synBySrc + CAPS POR TICK
    // ============================================================
    _applySTDP() {
        const result = {
            strengthened: 0,
            weakened: 0,
            significant: 0,
            causalEvents: 0,
            anticausalEvents: 0,
            gate: 1.0,
        };

        const spikes = this.spikesCurrent;
        if (spikes.length === 0) return result;
        if (this.nSynapses === 0) return result;

        const gate = this._computeLearningGate();
        result.gate = +gate.toFixed(3);

        const positiveGate = gate;
        const negativeGate = 1 / Math.max(1, gate);

        const tick = this.tick;
        const lastSpikeTick = this.lastSpikeTick;
        const synByDst = this.synByDst;
        const synBySrc = this.synBySrc;
        const synSrc = this.synSrc;
        const synDst = this.synDst;
        const preTrace = this.preTrace;
        const postTrace = this.postTrace;

        let strengthenedThisTick = 0;
        let weakenedThisTick = 0;

        // ============================================================
        // FASE 1: LTP — post disparó, pre disparó antes en ventana
        // ============================================================
        for (let si = 0; si < spikes.length; si++) {
            if (strengthenedThisTick >= MAX_STRENGTHENED_PER_TICK) {
                this._stdpStrengthBlockedByCap++;
                break;
            }
            const dst = spikes[si];
            const syns = synByDst.get(dst);
            if (!syns || syns.length === 0) continue;

            const postSpikeTick = tick;
            const synLen = syns.length;

            for (let i = 0; i < synLen; i++) {
                if (strengthenedThisTick >= MAX_STRENGTHENED_PER_TICK) {
                    this._stdpStrengthBlockedByCap++;
                    break;
                }
                const k = syns[i];
                const src = synSrc[k];
                const preSpikeTick = lastSpikeTick[src];
                if (preSpikeTick < 0) continue;

                const dt = postSpikeTick - preSpikeTick;
                if (dt === 0 || dt > STDP_WINDOW_TICKS) continue;

                const preT = preTrace[src];
                const causalFactor = Math.exp(-dt / TAU_STDP_PRE);
                const delta = STDP_A_PLUS * (preT + causalFactor) * positiveGate;

                if (this._applyWeightDelta(k, delta, result)) {
                    strengthenedThisTick++;
                }
                result.causalEvents++;
            }
        }

        // ============================================================
        // FASE 2: LTD — pre disparó, post disparó antes en ventana
        // ============================================================
        for (let si = 0; si < spikes.length; si++) {
            if (weakenedThisTick >= MAX_WEAKENED_PER_TICK) {
                this._stdpWeakBlockedByCap++;
                break;
            }
            const src = spikes[si];
            const syns = synBySrc.get(src);
            if (!syns || syns.length === 0) continue;

            const preSpikeTick = tick;
            const synLen = syns.length;

            for (let i = 0; i < synLen; i++) {
                if (weakenedThisTick >= MAX_WEAKENED_PER_TICK) {
                    this._stdpWeakBlockedByCap++;
                    break;
                }
                const k = syns[i];
                const dst = synDst[k];
                const postSpikeTick = lastSpikeTick[dst];
                if (postSpikeTick < 0) continue;

                const dt = preSpikeTick - postSpikeTick;
                if (dt === 0 || dt > STDP_WINDOW_TICKS) continue;

                const postT = postTrace[dst];
                const anticausalFactor = Math.exp(-dt / TAU_STDP_POST);
                const delta = -STDP_A_MINUS * (postT + anticausalFactor) * negativeGate;

                if (this._applyWeightDelta(k, delta, result)) {
                    weakenedThisTick++;
                }
                result.anticausalEvents++;
            }
        }

        if (result.significant > 0 || result.causalEvents > 0 || result.anticausalEvents > 0) {
            this.substrateMemory.record('learning_event', {
                strengthened: result.strengthened,
                weakened: result.weakened,
                significant: result.significant,
                causalEvents: result.causalEvents,
                anticausalEvents: result.anticausalEvents,
                totalSpikes: spikes.length,
                gate: +gate.toFixed(3),
            });
        }

        return result;
    }

    _applyWeightDelta(k, delta, result) {
        if (delta === 0) return false;
        const oldW = this.synWeight[k];
        let w = oldW + delta;
        if (w > W_MAX) w = W_MAX;
        if (w < -W_MAX) w = -W_MAX;
        if (w > -0.001 && w < 0.001) w = w >= 0 ? 0.001 : -0.001;
        this.synWeight[k] = w;

        if (delta > 0) result.strengthened++;
        else if (delta < 0) result.weakened++;
        if (Math.abs(w - oldW) > 0.01) result.significant++;

        return Math.abs(w - oldW) > 0;
    }

    // ============================================================
    // [FIX 1 V2.6] HOMEOSTASIS CON CLAMPS SUAVES
    // [FIX V2.7] deadband 0.15 + V-floor rescue
    // ============================================================
    _selectiveHomeostasis() {
        // [FIX ANTI-AHOGO] No homeostatear si:
        //  1) Post-pruning cooldown activo (dar tiempo a estabilizar)
        //  2) El sustrato está en silencio (pesos irrelevantes sin spikes)
        if (this._postPruneCooldownTicks > 0) {
            this._postPruneCooldownTicks--;
            return;
        }
        if (this._silentTicks > 50) {
            // El sustrato está mudo: reescalar pesos solo lo empeora.
            // Aplicar solo V-floor rescue (que intenta despertarlo).
            this._applyVFloorRescue();
            return;
        }

        const weights = new Float32Array(this.nSynapses);
        let sumW = 0;
        for (let k = 0; k < this.nSynapses; k++) {
            weights[k] = Math.abs(this.synWeight[k]);
            sumW += weights[k];
        }

        const targetSum = this.nSynapses * 0.3;
        const deviation = Math.abs(sumW - targetSum) / Math.max(1, targetSum);

        const balance = this._computeEIBalance();
        const imbalance = balance - 0.5;
        // [FIX V2.7] deadband 0.10 → 0.15
        const needsAsymmetricFix = Math.abs(imbalance) > HOMEOSTASIS_ASYM_DEADBAND;

        if (deviation < 0.20 && !needsAsymmetricFix) {
            this._applySaturatedReduction();
            this._resetOveractiveU();
            // [NUEVO V2.7] V-floor rescue también en el fast path
            this._applyVFloorRescue();
            return;
        }

        const importances = new Float32Array(this.nSynapses);
        let totalImportance = 0;

        for (let k = 0; k < this.nSynapses; k++) {
            const src = this.synSrc[k];
            const dst = this.synDst[k];
            const srcSpikes = this.spikeCount[src] || 0;
            const dstSpikes = this.spikeCount[dst] || 0;
            const usage = Math.log2(Math.min(srcSpikes, dstSpikes) + 1);
            let importance = usage * 0.5 + weights[k] * 0.5;
            // [FIX] Piso de protección: sinapsis con peso > 0.3 son
            // "fuertes" y no deben debilitarse aunque no se usen.
            if (weights[k] > 0.3) importance = Math.max(importance, 1.0);
            importances[k] = importance;
            totalImportance += importance;
        }

        const maxImportance = totalImportance / Math.max(1, this.nSynapses) * 5;
        const scaleNeeded = sumW > 0 ? targetSum / sumW : 1;
        const reductionTarget = 1 - scaleNeeded;

        const clampedImbalance = Math.max(-0.5, Math.min(0.5, imbalance));
        let excFactor = 1 - clampedImbalance * HOMEOSTASIS_ASYMMETRIC_STRENGTH * 2;
        let inhFactor = 1 + clampedImbalance * HOMEOSTASIS_ASYMMETRIC_STRENGTH * 2;

        // ============================================================
        // [FIX 1 V2.6] CLAMPS SUAVES: [0.8, 1.2]
        // ============================================================
        if (excFactor < HOMEOSTASIS_ASYM_FACTOR_MIN) {
            excFactor = HOMEOSTASIS_ASYM_FACTOR_MIN;
            this._homeostasisClampHitsLow++;
        }
        if (excFactor > HOMEOSTASIS_ASYM_FACTOR_MAX) {
            excFactor = HOMEOSTASIS_ASYM_FACTOR_MAX;
            this._homeostasisClampHitsHigh++;
        }
        if (inhFactor < HOMEOSTASIS_ASYM_FACTOR_MIN) {
            inhFactor = HOMEOSTASIS_ASYM_FACTOR_MIN;
            this._homeostasisClampHitsLow++;
        }
        if (inhFactor > HOMEOSTASIS_ASYM_FACTOR_MAX) {
            inhFactor = HOMEOSTASIS_ASYM_FACTOR_MAX;
            this._homeostasisClampHitsHigh++;
        }

        for (let k = 0; k < this.nSynapses; k++) {
            const imp = importances[k];
            const normImp = Math.min(1, Math.max(0, imp / Math.max(0.01, maxImportance)));
            const baseScale = 1 - reductionTarget * (1 - normImp);
            const isInhib = this.synIsInhib[k] === 1;
            const asymFactor = isInhib ? inhFactor : excFactor;
            let scaleFactor = baseScale * asymFactor;
            if (scaleFactor < HOMEOSTASIS_SCALE_MIN) scaleFactor = HOMEOSTASIS_SCALE_MIN;
            if (scaleFactor > HOMEOSTASIS_SCALE_MAX) scaleFactor = HOMEOSTASIS_SCALE_MAX;
            let w = this.synWeight[k] * scaleFactor;
            if (w > W_MAX) w = W_MAX;
            if (w < -W_MAX) w = -W_MAX;
            this.synWeight[k] = w;
        }

        this.substrateMemory.record('homeostasis', {
            sumBefore: +sumW.toFixed(1),
            sumAfter: +(sumW * scaleNeeded).toFixed(1),
            deviation: +deviation.toFixed(3),
            balance: +balance.toFixed(3),
            imbalance: +imbalance.toFixed(3),
            excFactor: +excFactor.toFixed(3),
            inhFactor: +inhFactor.toFixed(3),
            asymmetricApplied: needsAsymmetricFix,
        });

        this._applySaturatedReduction();

        this._resetOveractiveU();

        // [NUEVO V2.7] V-floor rescue
        this._applyVFloorRescue();
    }

    // [NUEVO V2.7] Rescate de neuronas atrapadas en V_MIN
    _applyVFloorRescue() {
        let stuckCount = 0;
        const v = this.v;
        const alive = this.alive;
        const n = this.nNeurons;

        for (let i = 0; i < n; i++) {
            if (!alive[i]) continue;
            if (v[i] <= V_FLOOR_STUCK_THRESHOLD) stuckCount++;
        }

        if (stuckCount < n * V_FLOOR_RESCUE_RATIO) return;

        // Resetear las atrapadas a V_INIT
        let reset = 0;
        for (let i = 0; i < n; i++) {
            if (!alive[i]) continue;
            if (v[i] <= V_FLOOR_STUCK_THRESHOLD) {
                v[i] = V_INIT + this._rand() * 6 - 3;
                this.u[i] = this.b[i] * v[i];
                reset++;
            }
        }

        if (reset > 0) {
            this._vFloorRescues++;
            this.substrateMemory.record('v_floor_rescue', {
                stuckCount: reset,
                tick: this.tick,
                sleep: this._sleepModeActive,
            });
        }
    }

    // ============================================================
    // [FIX B.1.4] REDUCCIÓN DE SINAPSIS SATURADAS
    // ============================================================
    _applySaturatedReduction() {
        let saturated = 0;
        for (let k = 0; k < this.nSynapses; k++) {
            if (Math.abs(this.synWeight[k]) > 0.95) {
                this.synWeight[k] *= 0.85;
                saturated++;
            }
        }
        if (saturated > 0) {
            this.substrateMemory.record('saturated_reduction', { saturated });
        }
        return saturated;
    }

    _resetOveractiveU() {
        const threshold = 2000;
        const v = this.v;
        const u = this.u;
        const spikeCount = this.spikeCount;
        const alive = this.alive;
        const b = this.b;
        const n = this.nNeurons;

        let resetCount = 0;
        for (let i = 0; i < n; i++) {
            if (!alive[i]) continue;
            if (spikeCount[i] < threshold) continue;
            const targetU = b[i] * Math.max(V_MIN, Math.min(0, v[i]));
            u[i] = u[i] * 0.5 + targetU * 0.5;
            spikeCount[i] = Math.floor(spikeCount[i] * 0.7);
            resetCount++;
        }

        if (resetCount > 0) {
            this.substrateMemory.record('u_reset', { resetCount });
        }

        return resetCount;
    }

    _coordinateByBand() {
        const mod = this.oscillationDirector.getModulations();
        const strength = Math.min(1, this.oscillationDirector.strength * 5);
        if (strength < 0.1) return;

        for (const [popName, factor] of Object.entries(mod)) {
            const pop = this.populations.get(popName);
            if (!pop) continue;

            const v = this.v;
            const alive = this.alive;
            const delta = factor * strength * 0.5;

            for (let i = pop.start; i < pop.end; i++) {
                if (!alive[i]) continue;
                v[i] += delta;
            }
        }
    }

    _updateActivity() {
        for (const [, act] of this.activity) {
            act.spikesThisTick = 0;
        }

        if (!this._neuronToPop || this._neuronToPop.length < this.nNeurons) {
            this._rebuildNeuronToPop();
        }
        const n2p = this._neuronToPop;
        const spikesCurrent = this.spikesCurrent;

        for (let si = 0; si < spikesCurrent.length; si++) {
            const idx = spikesCurrent[si];
            const popName = n2p[idx];
            if (popName) {
                const act = this.activity.get(popName);
                if (act) act.spikesThisTick++;
            }
        }

        const alpha = 0.05;
        const oneMinusAlpha = 1 - alpha;
        const tick = this.tick;

        let excRate = 0, inhRate = 0, excN = 0, inhN = 0;

        for (const [name, pop] of this.populations) {
            const act = this.activity.get(name);
            const rate = act.spikesThisTick / pop.count;
            act.rate = rate;
            act.rateEMA = act.rateEMA * oneMinusAlpha + rate * alpha;

            if (pop.inhibitory) {
                inhRate += act.rateEMA;
                inhN++;
            } else {
                excRate += act.rateEMA;
                excN++;
            }

            act._windowQueue.push(act.spikesThisTick);
            if (act._windowQueue.length > act._windowCapacity) act._windowQueue.shift();
            act.spikesWindow = act._windowQueue.reduce((a, b) => a + b, 0);

            if (tick % 10 === 0) {
                let sumV = 0, cnt = 0;
                const step = Math.max(1, Math.floor(pop.count / 100));
                const v = this.v;
                for (let i = pop.start; i < pop.end; i += step) {
                    sumV += v[i];
                    cnt++;
                }
                act.meanV = cnt > 0 ? sumV / cnt : V_INIT;
            }
        }

        excRate = excN > 0 ? excRate / excN : 0;
        inhRate = inhN > 0 ? inhRate / inhN : 0;
        const total = excRate + inhRate + 1e-9;
        this._cachedEIBalance = excRate / total;

        const totalRate = spikesCurrent.length / Math.max(1, this.nNeurons);
        if (totalRate > this.peakSpikeRate) this.peakSpikeRate = totalRate;
    }

    _rebuildNeuronToPop() {
        const arr = new Array(this.nNeurons).fill(null);
        for (const [name, pop] of this.populations) {
            for (let i = pop.start; i < pop.end; i++) {
                arr[i] = name;
            }
        }
        this._neuronToPop = arr;
    }

    setModulators(mods) {
        for (const k of Object.keys(mods)) {
            if (this.modulators[k] !== undefined) {
                const v = mods[k];
                this.modulators[k] = Math.max(0, Math.min(1, v));
            }
        }
    }

    getPopulationActivity(name) { return this.activity.get(name) || null; }

    getAllActivity() {
        const out = {};
        for (const [name, act] of this.activity) {
            out[name] = {
                rate: +act.rate.toFixed(4),
                rateEMA: +act.rateEMA.toFixed(4),
                meanV: +act.meanV.toFixed(2),
                spikesWindow: act.spikesWindow
            };
        }
        return out;
    }

    estimateOscillations() {
        const recent = [];
        for (const [, act] of this.activity) recent.push(act.rateEMA);
        const mean = recent.reduce((a, b) => a + b, 0) / Math.max(1, recent.length);
        const variance = recent.reduce((s, r) => s + Math.pow(r - mean, 2), 0) / Math.max(1, recent.length);
        return {
            meanRate: +mean.toFixed(4),
            variance: +variance.toFixed(6),
            stability: variance < 0.001 ? 'stable' : variance < 0.01 ? 'oscillating' : 'chaotic'
        };
    }

    findSilentNeurons(minSpikesThreshold = 5) {
        const silent = [];
        for (let i = 0; i < this.nNeurons; i++) {
            if (!this.alive[i]) continue;
            if (this.spikeCount[i] < minSpikesThreshold) silent.push(i);
        }
        return silent;
    }

    findOveractiveNeurons(maxSpikesThreshold = 1000) {
        const overactive = [];
        for (let i = 0; i < this.nNeurons; i++) {
            if (!this.alive[i]) continue;
            if (this.spikeCount[i] > maxSpikesThreshold) overactive.push(i);
        }
        return overactive;
    }

    findFunctionalClusters() {
        const clusters = [];
        for (const [name, pop] of this.populations) {
            clusters.push({
                name, size: pop.count, type: pop.type, inhibitory: pop.inhibitory
            });
        }
        return clusters;
    }

    getExperientialState() { return this.experiential.getAggregate(this.nNeurons); }
    narrate() { return this.substrateMemory.narrate(); }
    getOscillationState() { return this.oscillationDirector.getState(); }

    getStats() {
        let inhibitoryCount = 0;
        for (let i = 0; i < this.nNeurons; i++) {
            if (this.alive[i] && this.isInhibitory[i] === 1) inhibitoryCount++;
        }

        return {
            tick: this.tick,
            nNeurons: this.nNeurons,
            nSynapses: this.nSynapses,
            totalSpikes: this.totalSpikes,
            peakSpikeRate: +this.peakSpikeRate.toFixed(4),
            spikesThisTick: this.spikesCurrent.length,
            populations: this.populations.size,
            maxNeurons: this.maxNeurons,
            maxSynapses: this.maxSynapses,
            memoryEstimateMB: this._estimateMemoryMB(),
            synapticIndexSize: this.synByDst.size,
            synapticSrcIndexSize: this.synBySrc.size,
            modulators: { ...this.modulators },
            experiential: this.getExperientialState(),
            oscillation: this.getOscillationState(),
            narrative: this.narrate(),
            substrateEvents: this.substrateMemory.recent(null, 3),
            internalRescues: this._internalRescues,
            lastInternalRescueTick: this._lastInternalRescueTick,
            // [NUEVO V2.7] Hipoexcitación
            hypoexcitationRescues: this._internalHypoexcitations,
            lastHypoexcitationTick: this._lastHypoexcitationTick,
            vFloorRescues: this._vFloorRescues,
            silentTicks: this._silentTicks,
            noiseClamps: this._noiseClamps,
            noiseCompensations: this._noiseCompensations,
            sleepModeActive: this._sleepModeActive,
            cachedEIBalance: +this._cachedEIBalance.toFixed(3),
            inhibitoryNeuronsCount: inhibitoryCount,
            tonicInhibitionApplications: this._tonicInhibitionApplications,
            tonicInhibitionTotal: +this._tonicInhibitionTotal.toFixed(2),

            learningGate: +this._computeLearningGate().toFixed(3),
            stdp: {
                last: { ...this._lastSTDPMetrics },
                cumulative: { ...this._cumulativeSTDP },
            },
            stdpBlockedByCap: {
                strengthened: this._stdpStrengthBlockedByCap,
                weakened: this._stdpWeakBlockedByCap,
            },
            strengthened: this._lastSTDPMetrics.strengthened,
            weakened: this._lastSTDPMetrics.weakened,

            // [FIX 1 V2.6] Diagnóstico de clamp de homeostasis
            homeostasisClamps: {
                hitsHigh: this._homeostasisClampHitsHigh,
                hitsLow: this._homeostasisClampHitsLow,
                factorMin: HOMEOSTASIS_ASYM_FACTOR_MIN,
                factorMax: HOMEOSTASIS_ASYM_FACTOR_MAX,
                deadband: HOMEOSTASIS_ASYM_DEADBAND,
            },
        };
    }

    // ============================================================
    // [NUEVO] PRUNING SINÁPTICO — poda débiles + viejas
    // ============================================================
    // Cuando el sustrato supera el 85% de capacidad, elimina sinapsis
    // débiles (weight bajo) Y viejas (lastUsed antiguo). Libera espacio
    // para STDP, reduce RAM, y desbloquea el aprendizaje.
    // Protege sinapsis inhibitorias (necesarias para balance E/I).
    _pruneWeakSynapses(ratio = 0.05) {
        const n = this.nSynapses;
        if (n < 1000) return { pruned: 0, reason: 'too_few' };

        const toRemove = Math.floor(n * ratio);
        if (toRemove < 100) return { pruned: 0, reason: 'below_threshold' };

        const now = this.tick;
        const STALE_TICKS = 500;
        const HIST_BINS = 256;

        // Fase 1: scoring
        const scores = new Float32Array(n);
        let minScore = Infinity, maxScore = -Infinity;
        for (let k = 0; k < n; k++) {
            const w = this.synWeight[k];
            const age = now - (this.synLastUsed[k] || 0);
            let s = (1 - w) + Math.min(1, age / STALE_TICKS) * 0.5;
            if (this.synIsInhib[k]) s *= 0.5;   // proteger inhibitorias
            scores[k] = s;
            if (s < minScore) minScore = s;
            if (s > maxScore) maxScore = s;
        }

        // Fase 2: histograma para encontrar cutoff
        const hist = new Uint32Array(HIST_BINS);
        const range = Math.max(1e-6, maxScore - minScore);
        for (let k = 0; k < n; k++) {
            const bin = Math.min(HIST_BINS - 1, Math.floor((scores[k] - minScore) / range * HIST_BINS));
            hist[bin]++;
        }
        let acc = 0, cutoffBin = HIST_BINS;
        for (let b = HIST_BINS - 1; b >= 0; b--) {
            if (acc + hist[b] >= toRemove) { cutoffBin = b; break; }
            acc += hist[b];
        }
        const cutoffScore = minScore + (cutoffBin / HIST_BINS) * range;

        // Fase 3: marcar
        const keep = new Uint8Array(n);
        let removed = 0;
        for (let k = 0; k < n; k++) {
            if (scores[k] >= cutoffScore && removed < toRemove) {
                keep[k] = 0; removed++;
            } else keep[k] = 1;
        }
        if (removed === 0) return { pruned: 0, reason: 'nothing_selected' };

        // Fase 4: compactar arrays en sitio
        let write = 0;
        for (let k = 0; k < n; k++) {
            if (keep[k]) {
                if (write !== k) {
                    this.synWeight[write]   = this.synWeight[k];
                    this.synDst[write]      = this.synDst[k];
                    this.synSrc[write]      = this.synSrc[k];
                    this.synDelay[write]    = this.synDelay[k];
                    this.synIsInhib[write]  = this.synIsInhib[k];
                    this.synLastUsed[write] = this.synLastUsed[k];
                }
                write++;
            }
        }

        // Fase 5: reconstruir índices
        this.synByDst.clear();
        this.synBySrc.clear();
        for (let k = 0; k < write; k++) {
            const dst = this.synDst[k];
            const src = this.synSrc[k];
            let a = this.synByDst.get(dst);
            if (!a) { a = []; this.synByDst.set(dst, a); }
            a.push(k);
            let b = this.synBySrc.get(src);
            if (!b) { b = []; this.synBySrc.set(src, b); }
            b.push(k);
        }

        const oldN = this.nSynapses;
        this.nSynapses = write;
        const freed = oldN - write;

        try {
            this.substrateMemory.record('synaptic_pruning', {
                removed: freed, remaining: write, ratio: +ratio.toFixed(3),
                capacity: this.maxSynapses, tick: this.tick,
            });
        } catch (_) {}

        // [FIX] cooldown: no homeostatear durante 500 ticks tras pruning
        this._postPruneCooldownTicks = 500;
        console.log(`[Pruning] Eliminadas ${freed} sinapsis (${(freed/oldN*100).toFixed(1)}%) · ${write}/${this.maxSynapses} (${(write/this.maxSynapses*100).toFixed(1)}%) · cooldown=500t`);
        return { pruned: freed, remaining: write, oldN };
    }

    _estimateMemoryMB() {
        const bytesPerNeuron = 4 * 7 + 1 * 4 + 4 * 3 + 8;
        const bytesPerSyn = 4 + 4 + 4 + 1 + 1 + 4;
        const base = this.nNeurons * bytesPerNeuron + this.nSynapses * bytesPerSyn * 1.1;
        return +(base / (1024 * 1024)).toFixed(2);
    }

    reset() {
        for (let i = 0; i < this.nNeurons; i++) {
            this.v[i] = V_INIT;
            this.u[i] = 0;
            this.refractory[i] = 0;
            this.preTrace[i] = 0;
            this.postTrace[i] = 0;
            this.lastSpikeTick[i] = -1000000;
            this.spikeCount[i] = 0;
        }
        this.spikesCurrent = [];
        this.spikesPrevious = [];
        this.tick = 0;
        this.totalSpikes = 0;
        this.peakSpikeRate = 0;
        // [NUEVO V2.7]
        this._lastSpikeTick = 0;
        this._silentTicks = 0;

        this._rebuildSynapticIndex();

        for (const act of this.activity.values()) {
            act.rate = 0;
            act.rateEMA = 0;
            act.spikesThisTick = 0;
            act.spikesWindow = 0;
            act._windowQueue = [];
        }

        this.experiential.reset(this.nNeurons);
        this.oscillationDirector = new OscillationDirector();
        this.substrateMemory = new SubstrateMemory();

        this._internalRescues = 0;
        this._lastInternalRescueTick = 0;
        // [NUEVO V2.7]
        this._internalHypoexcitations = 0;
        this._lastHypoexcitationTick = 0;
        this._vFloorRescues = 0;

        this._noiseClamps = 0;
        this._noiseCompensations = 0;

        this._sleepModeActive = false;
        this._cachedEIBalance = 0.5;
        this._tonicInhibitionApplications = 0;
        this._tonicInhibitionTotal = 0;

        this._lastSTDPMetrics = {
            strengthened: 0, weakened: 0, significant: 0,
            causalEvents: 0, anticausalEvents: 0, gate: 1.0,
        };
        this._cumulativeSTDP = {
            strengthened: 0, weakened: 0, significant: 0,
            causalEvents: 0, anticausalEvents: 0,
        };
        this._stdpStrengthBlockedByCap = 0;
        this._stdpWeakBlockedByCap = 0;

        // [FIX 1 V2.6] Reset de contadores de clamp
        this._homeostasisClampHitsHigh = 0;
        this._homeostasisClampHitsLow = 0;
    }
}
