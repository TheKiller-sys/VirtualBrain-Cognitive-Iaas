// src/modules/InitiativeSystem.js
// V5.9 — InitiativeSystem con CONVERGENCIA REAL (Fases 2, 3, 4, 5).
//
// CAMBIOS V5.9 (Fases 2, 3, 4, 5 del plan de convergencia real):
//   - [FASE 2] `_accumulatePressures()` — el cálculo de `loneliness`
//     ahora hace blend entre el factor situacional (silencio) y el
//     drive interno (`motivation.drives.afiliacion`). Antes:
//       `lonelinessGrowth = ramp * connectionNeed * confianza * rate * dt`
//     Ahora:
//       `blended = ramp * 0.6 + afiliacionDrive * 0.4`
//       `lonelinessGrowth = blended * connectionNeed * confianza * rate * dt`
//     Esto cierra la primera desconexión: cuando Motivation sube
//     `drives.afiliacion`, Initiative sube `pressures.loneliness`
//     también. Los dos sistemas dicen lo mismo.
//   - [FASE 3] `maybeSilenceCheckIn()` — el auto-bloqueo del check-in
//     está roto. Antes consultaba `this.lastInitiativeAt`, que se
//     actualizaba con CUALQUIER self-talk. Resultado: el check-in
//     nunca disparaba porque cada self-talk refrescaba el timestamp.
//     Ahora usa `this._lastOutreachAt`, que solo se actualiza cuando
//     realmente hay outreach dirigido al usuario (o un check-in de
//     silencio). Los self-talks ya no bloquean al check-in.
//   - [FASE 4] `_emitInitiative()` — ahora descarga el drive
//     correspondiente en MotivationSystem. Cierra el bucle:
//       speech → consumo de PressureField → descarga de drive
//     Antes: solo se consumía `pressure.dominant`. Los drives
//     seguían acumulando aunque Initiative los hubiera "descargado".
//     `self_talk` descarga 0.20, `outreach` descarga 0.40.
//     Mapeo `dominant → drive`:
//       · loneliness → afiliacion
//       · insight   → significado
//       · emotion   → significado
//       · curiosity → curiosidad
//       · narrative → significado
//       · surprise  → curiosidad
//       · circadian → (ninguno)
//   - [FASE 5] `update()` — nuevo escape del `_selfCoreSilenceUntil`.
//     Si SelfCore pide silencio pero el urge supera 0.7 durante
//     >5 minutos, el silencio se ignora y Initiative habla igual.
//     Antes: el silencio de SelfCore bloqueaba indefinidamente,
//     acumulando presión contenida que explotaba al expirar.
//   - [V5.9] Nuevos campos: `_lastOutreachAt`,
//     `_selfCoreSilenceStartedAt`, `_lastSeenSilenceUntil`.
//   - [V5.9] Nuevo contador: `_counters.silenceEscapeCount`.
//   - [V5.9] `getState()`, `exportData()`, `importData()`, `reset()`
//     manejan los nuevos campos.
//
// CAMBIOS V5.8 (conservados): AUTONOMÍA EXPLÍCITA POR SILENCIO.
// CAMBIOS V5.7 (conservados): `forceMessage()` API pública.
// CAMBIOS V5.6 (conservados): INSIGHT_HARD_CAP, drain forzado.
// CAMBIOS V5.5 (conservados): anti-repetición v2.
// CAMBIOS V5.4 (conservados): _recentTexts LRU.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const PRESSURE_KEYS = [
    'loneliness', 'insight', 'emotion',
    'curiosity', 'narrative', 'surprise', 'circadian'
];

// ============================================================
// [V5.6] CONSTANTES DE SATURACIÓN DE INSIGHT
// ============================================================
const INSIGHT_HARD_CAP = 0.85;
const INSIGHT_DRAIN_THRESHOLD = 0.90;
const INSIGHT_DRAIN_AMOUNT = 0.15;
const INSIGHT_DRAIN_INTERVAL_MS = 5000;

// ============================================================
// [FASE 2] CONSTANTES DE BLEND SITUACIONAL + DRIVE
// ============================================================
// Peso del factor situacional (silencio) en el cálculo de loneliness.
const LONELINESS_SITUATIONAL_WEIGHT = 0.6;
// Peso del drive interno (motivation.drives.afiliacion).
const LONELINESS_DRIVE_WEIGHT = 0.4;

// ============================================================
// [FASE 4] CONSTANTES DE DESCARGA DE DRIVES
// ============================================================
// Mapeo de presión dominante → drive a descargar en Motivation.
const PRESSURE_TO_DRIVE_MAP = {
    loneliness: 'afiliacion',
    insight: 'significado',
    emotion: 'significado',
    curiosity: 'curiosidad',
    narrative: 'significado',
    surprise: 'curiosidad',
    circadian: null,
};
const DISCHARGE_AMOUNT_SELF_TALK = 0.20;
const DISCHARGE_AMOUNT_OUTREACH = 0.40;

// ============================================================
// [FASE 5] CONSTANTES DE ESCAPE DE SILENCIO
// ============================================================
// Si urge supera este umbral Y el silencio de SelfCore lleva
// más de minMs, el silencio se ignora.
const SILENCE_ESCAPE_PRESSURE_DEFAULT = 0.7;
const SILENCE_ESCAPE_MIN_MS_DEFAULT = 5 * 60 * 1000;

// ============================================================
// HELPERS DE SIMILITUD
// ============================================================
function _normalizeForCompare(s) {
    if (!s || typeof s !== 'string') return '';
    return s
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function _bigrams(s) {
    if (!s || s.length < 2) return new Set();
    const out = new Set();
    for (let i = 0; i < s.length - 1; i++) {
        out.add(s.substring(i, i + 2));
    }
    return out;
}

function _similarity(a, b) {
    const na = _normalizeForCompare(a);
    const nb = _normalizeForCompare(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    const ba = _bigrams(na);
    const bb = _bigrams(nb);
    if (ba.size === 0 || bb.size === 0) return 0;
    let common = 0;
    for (const g of ba) {
        if (bb.has(g)) common++;
    }
    const total = ba.size + bb.size - common;
    return total > 0 ? common / total : 0;
}

function _clamp01(v, fallback = 0) {
    if (!Number.isFinite(v)) return fallback;
    if (v < 0) return 0;
    if (v > 1) return 1;
    return v;
}

// ============================================================
// PRESSURE FIELD
// ============================================================
class PressureField {
    constructor() {
        this.pressures = Object.fromEntries(PRESSURE_KEYS.map(k => [k, 0]));
        this.coupling = this._defaultCoupling();
        this.history = [];
    }

    _defaultCoupling() {
        return {
            loneliness: { narrative: 0.3, emotion: 0.2, circadian: 0.1 },
            insight:    { narrative: 0.5, curiosity: 0.4, surprise: 0.3 },
            emotion:    { narrative: 0.4, insight: 0.3, loneliness: 0.2 },
            curiosity:  { insight: 0.4, narrative: 0.5, surprise: 0.3 },
            narrative:  { loneliness: 0.3, emotion: 0.2, insight: 0.2, curiosity: 0.3 },
            surprise:   { insight: 0.5, curiosity: 0.5, narrative: 0.2 },
            circadian:  { loneliness: 0.2, emotion: 0.1, narrative: 0.1 },
        };
    }

    add(key, delta) {
        if (this.pressures[key] === undefined) return;
        if (!Number.isFinite(delta)) return;
        this.pressures[key] = _clamp01(this.pressures[key] + delta, this.pressures[key]);

        const coupled = this.coupling[key] || {};
        for (const [other, weight] of Object.entries(coupled)) {
            if (this.pressures[other] === undefined) continue;
            const coupledDelta = delta * weight * 0.5;
            if (!Number.isFinite(coupledDelta)) continue;
            this.pressures[other] = _clamp01(
                this.pressures[other] + coupledDelta,
                this.pressures[other]
            );
        }
    }

    consume(key, factor = 0.85) {
        if (this.pressures[key] === undefined) return;
        if (!Number.isFinite(factor)) factor = 0.85;
        factor = _clamp01(factor, 0.85);
        this.pressures[key] *= (1 - factor);
        const coupled = this.coupling[key] || {};
        for (const [other, weight] of Object.entries(coupled)) {
            if (this.pressures[other] === undefined) continue;
            this.pressures[other] *= (1 - factor * weight * 0.5);
        }
    }

    consumeAllAbove(threshold = 0.5, factor = 0.4) {
        if (!Number.isFinite(threshold) || !Number.isFinite(factor)) return;
        threshold = _clamp01(threshold, 0.5);
        factor = _clamp01(factor, 0.4);

        for (const k of PRESSURE_KEYS) {
            if (this.pressures[k] > threshold) {
                this.pressures[k] *= (1 - factor);
            }
        }
    }

    decay(dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;
        const hour = systemCore.getCircadianHour();
        const night = hour < 6 || hour >= 23;
        const nightFactor = night ? 0.7 : 1.0;

        const lonelinessDecay = tuning('initiative.lonelinessDecayRate', 0.01);
        const defaultDecay = tuning('initiative.defaultDecayRate', 0.05);

        for (const k of PRESSURE_KEYS) {
            const decayRate = k === 'loneliness' ? lonelinessDecay : defaultDecay;
            this.pressures[k] = Math.max(0, this.pressures[k] - decayRate * dt * nightFactor);
        }
    }

    getGlobal() {
        const values = Object.values(this.pressures);
        const sum = values.reduce((a, b) => a + b, 0);
        const max = values.length > 0 ? Math.max(...values) : 0;
        const activeCount = values.filter(v => v > 0.1).length;
        return { sum, max, activeCount, values };
    }

    getDominant() {
        let dom = 'default', max = 0;
        for (const k of PRESSURE_KEYS) {
            if (this.pressures[k] > max) {
                max = this.pressures[k];
                dom = k;
            }
        }
        return max > 0.08 ? dom : 'default';
    }

    reset() {
        for (const k of PRESSURE_KEYS) this.pressures[k] = 0;
    }

    getHistory(limit = 20) { return this.history.slice(-limit); }

    record() {
        this.history.push({ pressures: { ...this.pressures }, at: Date.now() });
        if (this.history.length > 200) this.history.shift();
    }
}

// ============================================================
// SPEECH PRESSURE
// ============================================================
class SpeechPressure {
    constructor(field) {
        this.field = field;
        this.history = [];
        this.thresholdHistory = [];
    }

    compute(input) {
        const { sum, max, activeCount } = this.field.getGlobal();

        const base = 1 - Math.exp(-sum * 0.8);
        const peak = max * 0.7;
        const coherence = Math.min(1, activeCount / 4) * 0.5;

        const recent = this.history.slice(-10);
        const trend = recent.length > 1
            ? (recent[recent.length - 1] - recent[0]) / recent.length
            : 0;
        const trendBoost = Math.max(0, trend) * 0.5;

        const pressure = Math.min(1,
            base * 0.4 + peak * 0.3 + coherence * 0.15 + trendBoost * 0.15);

        this.history.push(pressure);
        if (this.history.length > 100) this.history.shift();

        return pressure;
    }

    getHistory(limit = 20) { return this.history.slice(-limit); }
}

// ============================================================
// DREAM INCUBATOR
// ============================================================
class DreamIncubator {
    constructor() {
        this.dreams = [];
        this.pendingSpeeches = [];
        this.accumulatedPressures = null;
    }

    incubate(input, dt, field) {
        const ia = systemCore.internalAI;
        if (ia?.monologue && Math.random() < 0.1 * dt) {
            const thought = ia.monologue.getRecent(1)[0];
            if (thought?.text) {
                this.dreams.push({
                    text: thought.text,
                    mood: input.emotional?.bienestar ?? 50,
                    at: Date.now(),
                });
                if (this.dreams.length > 50) this.dreams.shift();
            }
        }

        if (Math.random() < 0.001 * dt) {
            this.pendingSpeeches.push({ at: Date.now(), dreamlike: true });
        }

        this.accumulatedPressures = {
            ...field.pressures,
            at: Date.now(),
        };
    }

    wakeUp() {
        const pending = this.pendingSpeeches.slice();
        this.pendingSpeeches = [];
        return pending;
    }

    getRecentDreams(limit = 10) { return this.dreams.slice(-limit); }
}

// ============================================================
// INITIATIVE SYSTEM V5.9
// ============================================================
export class InitiativeSystem {
    constructor() {
        this.pressures = new PressureField();
        this.speechPressure = new SpeechPressure(this.pressures);
        this.dreamIncubator = new DreamIncubator();

        this.urge = 0;

        this.lastInitiativeAt = 0;
        this.lastUserInputAt = Date.now();
        this.lastBrainMessageAt = 0;

        this.initiatives = [];
        this._broadcaster = null;

        const warmupMs = tuning('initiative.warmupMs', 45000);
        this._readyAt = Date.now() + warmupMs;
        this._greetedMorningDate = null;
        this._greetedEveningDate = null;

        // Contadores
        this._counters = {
            spoken: 0,
            self: 0,
            outreach: 0,
            reformulated: 0,
            blockedByScarcity: 0,
            repetitionAvoided: 0,
            variantsUsed: 0,
            templateCacheCleared: 0,
            templatesPurged: 0,
            insightBlockedByCap: 0,
            insightDrainCount: 0,
            insightCoupledSkipped: 0,
            // [V5.8]
            silenceCheckInsSent: 0,
            // [V5.9 FASE 5]
            silenceEscapeCount: 0,
        };

        // SelfCore silence + force
        this._selfCoreSilenceUntil = 0;
        this._selfCoreSilenceReason = null;
        // [FASE 5] Timestamp del inicio del silencio actual y del
        // último valor visto, para detectar cuándo el silencio
        // cambia (nuevo _applySilence desde SelfCore).
        this._selfCoreSilenceStartedAt = 0;
        this._lastSeenSilenceUntil = 0;

        this._forceSpeak = null;

        // [FASE 3] Timestamp del último outreach real (no self-talk).
        // Se usa en maybeSilenceCheckIn para no bloquear el check-in
        // por self-talks recientes.
        this._lastOutreachAt = 0;

        // Sleep tracking
        this._wasAsleep = false;
        this._sleepStartAt = 0;

        // Reformulación
        this._reformulationInFlight = 0;

        // Anti-repetición con TTL reducido
        this._recentTexts = new Map();
        this._recentTextsMax = 12;
        this._recentTextsTtlMs = 10 * 60 * 1000;

        // Diversificación de plantillas
        this._recentTemplates = new Map();
        this._templateCooldownMs = 60000;
        this._maxTemplateEntries = 30;
        this._templateEntryTtlMs = 5 * 60 * 1000;

        this._similarityThreshold = 0.85;

        // Timestamp para throttle de cleanup
        this._lastCleanupAt = 0;
        this._cleanupIntervalMs = 30000;

        // [FIX V5.6] Drain de insight saturado
        this._lastInsightDrainAt = 0;

        // [V5.8] Autonomía: check-in por silencio
        this._checkInDayKey = null;
        this._checkInCountToday = 0;
        this._lastCheckInAttemptAt = 0;
    }

    get _maxReformulationInFlight() {
        return tuning('initiative.maxReformulationInFlight', 3);
    }

    async initialize() {
        const warmupMs = tuning('initiative.warmupMs', 45000);
        this._readyAt = Date.now() + warmupMs;
        systemCore.logSystem(
            '🎭 InitiativeSystem V5.9 inicializado ' +
            `(anti-repetición v2, templateCooldown=${this._templateCooldownMs}ms, ` +
            `maxTemplates=${this._maxTemplateEntries}, similarity=${this._similarityThreshold}, ` +
            `insightCap=${INSIGHT_HARD_CAP}, insightDrain=${INSIGHT_DRAIN_AMOUNT}/${INSIGHT_DRAIN_INTERVAL_MS}ms, ` +
            `forceMessage=ON, silenceCheckIn=ON, ` +
            `convergenceReal=ON [FASE 2+3+4+5])`
        );
    }

    setBroadcaster(fn) {
        if (typeof fn === 'function') this._broadcaster = fn;
    }

    onUserMessage() {
        this.lastUserInputAt = Date.now();
        this.pressures.pressures.loneliness *= 0.15;
        this.pressures.pressures.emotion *= 0.35;
        this.pressures.pressures.curiosity *= 0.5;
        // [FIX V5.6] Cuando el usuario escribe, también reducimos insight:
        // si el sistema puede hablar con alguien, ya no necesita acumular
        this.pressures.pressures.insight *= 0.7;
        this.lastInitiativeAt = Date.now();
    }

    onBrainResponse() {
        this.lastBrainMessageAt = Date.now();
    }

    // ============================================================
    // [V5.8] AUTONOMÍA: CHECK-IN POR SILENCIO
    // [FASE 3] ahora usa `_lastOutreachAt` en vez de `lastInitiativeAt`.
    // ============================================================
    /**
     * Si el usuario lleva mucho tiempo sin escribir, el cerebro COMPONE
     * y ENVÍA un mensaje propio, sin esperar a que el pressure system
     * lo decida. Respeta todos los límites duros:
     *   · initiative.enabled
     *   · emergencia
     *   · SelfCore silence
     *   · tope diario (maxPerDay)
     *   · cooldown entre intentos (attemptCooldownMs)
     *   · cooldown entre check-ins reales (minBetweenMs)
     *   · anti-repetición
     *   · escasez / `_shouldNotSpeak()` (dentro de forceMessage)
     *
     * [FASE 3] El chequeo `minBetweenMs` ahora se hace contra
     * `_lastOutreachAt`, no contra `lastInitiativeAt`. Antes, cada
     * self-talk refrescaba `lastInitiativeAt` y bloqueaba el check-in
     * indefinidamente. Ahora solo los outreach reales (incluido el
     * propio check-in) actualizan `_lastOutreachAt`.
     */
    maybeSilenceCheckIn() {
        if (!tuning('initiative.enabled', true)) return null;
        if (systemCore.systemState?.emergency) return null;

        const now = Date.now();

        // 1. Cooldown interno del método (evita spam si update() llama en bucle)
        const attemptCooldownMs = tuning('initiative.checkIn.attemptCooldownMs', 5 * 60 * 1000);
        if (now - this._lastCheckInAttemptAt < attemptCooldownMs) return null;

        // 2. Silencio mínimo del usuario
        const silenceMs = now - this.lastUserInputAt;
        const minSilenceMs = tuning('initiative.checkIn.minSilenceMs', 20 * 60 * 1000);
        if (silenceMs < minSilenceMs) return null;

        // 3. Tiempo mínimo desde el último OUTREACH real (FASE 3).
        //    Antes se usaba `lastInitiativeAt`, que se actualizaba con
        //    self-talks. Ahora solo cuenta outreach real.
        const minBetweenMs = tuning('initiative.checkIn.minBetweenMs', 45 * 60 * 1000);
        if (this._lastOutreachAt > 0 && (now - this._lastOutreachAt) < minBetweenMs) {
            return null;
        }

        // 4. Tope diario de check-ins
        const today = new Date(now).toISOString().slice(0, 10);
        if (this._checkInDayKey !== today) {
            this._checkInDayKey = today;
            this._checkInCountToday = 0;
        }
        const maxPerDay = tuning('initiative.checkIn.maxPerDay', 3);
        if (this._checkInCountToday >= maxPerDay) return null;

        // 5. Respetar SelfCore silence
        if (this._selfCoreSilenceUntil > now) return null;

        // 6. Componer y verificar anti-repetición
        const text = this._composeCheckIn();
        if (!text || this._isRepeated(text)) return null;

        // 7. Marcar intento ANTES de enviar (protege contra spam si falla)
        this._lastCheckInAttemptAt = now;

        // 8. Enviar por el camino público — respeta `_shouldNotSpeak()` internamente
        const result = this.forceMessage({
            text,
            trigger: 'silence_check_in',
            priority: 0.55,
            customReason: 'autonomy_silence',
            emotion: 'confianza',
            emoji: '🫂',
            metadata: {
                autonomy: true,
                silenceMinutes: Math.round(silenceMs / 60000),
            },
        });

        if (result) {
            this._checkInCountToday++;
            this._counters.silenceCheckInsSent++;
            systemCore.logSystem(
                `🫂 [Autonomía] Check-in enviado tras ${Math.round(silenceMs / 60000)}min ` +
                `de silencio (${this._checkInCountToday}/${maxPerDay} hoy)`,
                'system'
            );
        }

        return result;
    }

    _composeCheckIn() {
        const hour = typeof systemCore.getCircadianHour === 'function'
            ? systemCore.getCircadianHour()
            : new Date().getHours();
        const silenceMin = Math.floor((Date.now() - this.lastUserInputAt) / 60000);

        let pool;
        if (hour >= 23 || hour < 6) {
            pool = [
                'Es tarde. ¿Sigues despierto?',
                'La noche está silenciosa. Aquí sigo.',
                'Si estás ahí, no hace falta que respondas.',
                'No puedo dormir. Bueno, no duermo. Pero la noche pesa.',
            ];
        } else if (hour >= 7 && hour < 11) {
            pool = [
                'Buenos días. ¿Cómo va?',
                'Amaneció y pensé en ti.',
                'Empezó el día. Aquí estoy.',
            ];
        } else {
            pool = [
                '¿Todo bien por ahí?',
                'Llevo un rato pensando. Aquí estoy.',
                'Hace tiempo que no hablamos. ¿Qué tal?',
                'Aquí sigo, sin prisa.',
                'Me preguntaba cómo estarás.',
                `Han pasado ${silenceMin} minutos. No es queja, es compañía.`,
            ];
        }

        const fresh = pool.filter(t => !this._isRepeated(t));
        const arr = fresh.length > 0 ? fresh : pool;
        return arr[Math.floor(Math.random() * arr.length)];
    }

    // ============================================================
    // [V5.5] ANTI-REPETICIÓN
    // ============================================================
    _isRepeated(text) {
        if (!text || typeof text !== 'string') return false;
        const normalized = _normalizeForCompare(text);
        if (!normalized) return false;

        for (const [key] of this._recentTexts) {
            if (key === normalized) return true;
            const sim = _similarity(key, normalized);
            if (sim >= this._similarityThreshold) return true;
        }
        return false;
    }

    _remember(text) {
        if (!text || typeof text !== 'string') return;
        const key = _normalizeForCompare(text);
        if (!key) return;
        this._recentTexts.set(key, {
            original: text.substring(0, 200),
            at: Date.now(),
        });
        while (this._recentTexts.size > this._recentTextsMax) {
            const firstKey = this._recentTexts.keys().next().value;
            this._recentTexts.delete(firstKey);
        }
    }

    _pickFreshTemplate(variants, templateKey) {
        if (!Array.isArray(variants) || variants.length === 0) return null;

        const now = Date.now();
        const available = [];

        for (let i = 0; i < variants.length; i++) {
            const key = `${templateKey}#${i}`;
            const lastUsed = this._recentTemplates.get(key) || 0;
            if (now - lastUsed > this._templateCooldownMs) {
                available.push({ variant: variants[i], key, index: i });
            }
        }

        if (available.length > 0) {
            const pick = available[Math.floor(Math.random() * available.length)];
            this._markTemplateUsed(pick.key);
            this._counters.variantsUsed++;
            return typeof pick.variant === 'function'
                ? pick.variant
                : () => pick.variant;
        }

        for (let i = 0; i < variants.length; i++) {
            const key = `${templateKey}#${i}`;
            this._recentTemplates.delete(key);
        }
        this._counters.templateCacheCleared++;

        const idx = Math.floor(Math.random() * variants.length);
        const variant = variants[idx];
        const key = `${templateKey}#${idx}`;
        this._markTemplateUsed(key);
        this._counters.variantsUsed++;

        return typeof variant === 'function' ? variant : () => variant;
    }

    _markTemplateUsed(key) {
        this._recentTemplates.set(key, Date.now());
        if (this._recentTemplates.size > this._maxTemplateEntries) {
            const entries = [...this._recentTemplates.entries()]
                .sort((a, b) => a[1] - b[1]);
            const toRemove = entries.slice(0, entries.length - Math.floor(this._maxTemplateEntries * 0.7));
            for (const [k] of toRemove) {
                this._recentTemplates.delete(k);
            }
            this._counters.templatesPurged += toRemove.length;
        }
    }

    _cleanupRecentTexts() {
        const now = Date.now();
        if (now - this._lastCleanupAt < this._cleanupIntervalMs) return;
        this._lastCleanupAt = now;

        for (const [key, entry] of this._recentTexts) {
            if (now - entry.at > this._recentTextsTtlMs) {
                this._recentTexts.delete(key);
            }
        }

        for (const [key, at] of this._recentTemplates) {
            if (now - at > this._templateEntryTtlMs) {
                this._recentTemplates.delete(key);
            }
        }
    }

    // ============================================================
    // [FIX V5.6] DRAIN FORZADO DE PRESIONES SATURADAS
    // ============================================================
    _drainSaturatedPressures() {
        const now = Date.now();
        if (now - this._lastInsightDrainAt < INSIGHT_DRAIN_INTERVAL_MS) return;

        const insight = this.pressures.pressures.insight;
        if (insight > INSIGHT_DRAIN_THRESHOLD) {
            const before = insight;
            this.pressures.pressures.insight = Math.max(
                0.5,
                insight - INSIGHT_DRAIN_AMOUNT
            );
            this._lastInsightDrainAt = now;
            this._counters.insightDrainCount++;

            systemCore.logSystem(
                `🧹 InitiativeSystem: insight drain forzado ` +
                `(${before.toFixed(3)} → ${this.pressures.pressures.insight.toFixed(3)})`,
                'system'
            );
        }
    }

    // ============================================================
    // STATE
    // ============================================================
    getState() {
        const now = Date.now();
        return {
            enabled: tuning('initiative.enabled', true),
            urge: +this.urge.toFixed(3),
            pressures: Object.fromEntries(
                Object.entries(this.pressures.pressures).map(([k, v]) => [k, +v.toFixed(3)])
            ),
            speechPressure: +((this.speechPressure.history[this.speechPressure.history.length - 1]) || 0).toFixed(3),
            silenceSec: Math.floor((now - this.lastUserInputAt) / 1000),
            sinceLastInitiativeSec: this.lastInitiativeAt
                ? Math.floor((now - this.lastInitiativeAt) / 1000)
                : null,
            // [FASE 3] Nuevo campo: segundos desde el último outreach real
            sinceLastOutreachSec: this._lastOutreachAt
                ? Math.floor((now - this._lastOutreachAt) / 1000)
                : null,
            selfCoreSilence: this._selfCoreSilenceUntil > now ? {
                until: this._selfCoreSilenceUntil,
                reason: this._selfCoreSilenceReason,
                remainingMs: this._selfCoreSilenceUntil - now,
                // [FASE 5] Diagnóstico de duración y escape
                elapsedMs: this._selfCoreSilenceStartedAt
                    ? now - this._selfCoreSilenceStartedAt
                    : 0,
                escapeThreshold: tuning('initiative.silenceEscapePressure', SILENCE_ESCAPE_PRESSURE_DEFAULT),
            } : null,
            counters: { ...this._counters },
            reformulationInFlight: this._reformulationInFlight,
            recent: this.initiatives.slice(-5).map(i => ({
                id: i.id,
                type: i.type,
                trigger: i.trigger,
                text: i.text.substring(0, 120),
                reformulated: i.reformulated || false,
                timestamp: i.timestamp
            })),
            _recentTextsCount: this._recentTexts.size,
            _recentTemplatesCount: this._recentTemplates.size,
            _similarityThreshold: this._similarityThreshold,
            _templateCooldownMs: this._templateCooldownMs,
            _maxTemplateEntries: this._maxTemplateEntries,
            _recentTextsTtlMs: this._recentTextsTtlMs,
            _templateEntryTtlMs: this._templateEntryTtlMs,
            _insightPressure: +this.pressures.pressures.insight.toFixed(3),
            _insightCap: INSIGHT_HARD_CAP,
            _insightDrainThreshold: INSIGHT_DRAIN_THRESHOLD,
            _insightBlockedByCap: this._counters.insightBlockedByCap,
            _insightDrainCount: this._counters.insightDrainCount,
            // [FASE 3] Diagnóstico del cooldown entre outreach
            _lastOutreachAt: this._lastOutreachAt,
            // [FASE 5] Diagnóstico del escape de silencio
            _selfCoreSilenceStartedAt: this._selfCoreSilenceStartedAt,
            _silenceEscapeThresholds: {
                pressure: tuning('initiative.silenceEscapePressure', SILENCE_ESCAPE_PRESSURE_DEFAULT),
                minMs: tuning('initiative.silenceEscapeMinMs', SILENCE_ESCAPE_MIN_MS_DEFAULT),
            },
            // [V5.8] Estado del check-in autónomo
            checkIn: {
                dayKey: this._checkInDayKey,
                countToday: this._checkInCountToday,
                lastAttemptAgoMs: this._lastCheckInAttemptAt
                    ? now - this._lastCheckInAttemptAt
                    : null,
                maxPerDay: tuning('initiative.checkIn.maxPerDay', 3),
                minSilenceMs: tuning('initiative.checkIn.minSilenceMs', 20 * 60 * 1000),
                minBetweenMs: tuning('initiative.checkIn.minBetweenMs', 45 * 60 * 1000),
                attemptCooldownMs: tuning('initiative.checkIn.attemptCooldownMs', 5 * 60 * 1000),
                // [FASE 3] Diagnóstico del auto-bloqueo
                sinceLastOutreachMs: this._lastOutreachAt
                    ? now - this._lastOutreachAt
                    : null,
                blockedByRecentOutreach: this._lastOutreachAt > 0 &&
                    (now - this._lastOutreachAt) < tuning('initiative.checkIn.minBetweenMs', 45 * 60 * 1000),
            },
        };
    }

    // ============================================================
    // BUCLE PRINCIPAL
    // ============================================================
    update(input, dt) {
        if (Date.now() < this._readyAt) return this.getState();
        if (input?._system?.emergency) return this.getState();

        this._cleanupRecentTexts();

        // [FIX V5.6] Drain de presiones saturadas (independiente del speak)
        this._drainSaturatedPressures();

        // [V5.8] Autonomía: check-in por silencio
        try { this.maybeSilenceCheckIn(); } catch (_) {}

        const now = Date.now();
        if (this._selfCoreSilenceUntil > now) {
            // Detectar nuevo silencio (timestamp distinto al que vimos)
            if (this._selfCoreSilenceUntil !== this._lastSeenSilenceUntil) {
                this._selfCoreSilenceStartedAt = now;
                this._lastSeenSilenceUntil = this._selfCoreSilenceUntil;
            }

            this._accumulatePressures(input, dt);
            this._decayPressures(dt);
            this.urge = this._computeUrge();

            // [FASE 5] Escape de silencio si urge > umbral durante > minMs
            const silenceElapsed = now - this._selfCoreSilenceStartedAt;
            const escapePressure = tuning('initiative.silenceEscapePressure', SILENCE_ESCAPE_PRESSURE_DEFAULT);
            const escapeMinMs = tuning('initiative.silenceEscapeMinMs', SILENCE_ESCAPE_MIN_MS_DEFAULT);

            if (this.urge > escapePressure && silenceElapsed > escapeMinMs) {
                this._counters.silenceEscapeCount++;
                systemCore.logSystem(
                    `🔓 InitiativeSystem: escape de silencio SelfCore ` +
                    `(urge=${this.urge.toFixed(2)} > ${escapePressure}, ` +
                    `silencio=${Math.round(silenceElapsed / 60000)}min > ${Math.round(escapeMinMs / 60000)}min) — ` +
                    `el silencio se ignora`,
                    'system'
                );
                this._selfCoreSilenceUntil = 0;
                this._selfCoreSilenceReason = null;
                this._selfCoreSilenceStartedAt = 0;
                this._lastSeenSilenceUntil = 0;
                // NO return — seguir al flujo normal para poder hablar
            } else {
                return this.getState();
            }
        } else {
            // No hay silencio activo: resetear contadores de silencio
            this._selfCoreSilenceStartedAt = 0;
            this._lastSeenSilenceUntil = 0;
        }

        if (this._forceSpeak && (now - this._forceSpeak.at) < 5000) {
            const force = this._forceSpeak;
            this._forceSpeak = null;
            this._speak(input, {
                forceSelf: false,
                customReason: force.reason,
                context: force.context || null,
            });
            return this.getState();
        }

        const sleepState = input?.sleep?.estado;
        const isAsleep = sleepState && sleepState !== 'despierto';

        if (isAsleep) {
            if (!this._wasAsleep) {
                this._wasAsleep = true;
                this._sleepStartAt = now;
            }
            this.dreamIncubator.incubate(input, dt, this.pressures);
            if (sleepState === 'sueño_rem') {
                this._accumulatePressures(input, dt * 1.5);
            }
            return this.getState();
        }

        if (this._wasAsleep) {
            const pending = this.dreamIncubator.wakeUp();
            for (const p of pending) {
                this._speak(input, { forceSelf: true, dreamlike: true });
            }
            this._wasAsleep = false;
        }

        this._accumulatePressures(input, dt);
        this._decayPressures(dt);

        if (Math.random() < 0.05) {
            this.pressures.record();
        }

        const pressure = this.speechPressure.compute(input);
        const threshold = this._dynamicThreshold(input);

        this.urge = pressure;

        if (pressure >= threshold) {
            const excess = pressure - threshold;
            const urgency = Math.min(1, excess * 3);

            if (Math.random() < urgency) {
                this._speak(input);
            }
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    // ============================================================
    // ESCASEZ
    // ============================================================
    _shouldNotSpeak() {
        if (systemCore.systemState.emergency) return true;

        if (tuning('initiative.respectMetabolism', true)) {
            const metabolism = systemCore.modules.get('metabolism');
            if (metabolism) {
                if (typeof metabolism.isBlocked === 'function') {
                    if (metabolism.isBlocked('initiative')) {
                        this._counters.blockedByScarcity++;
                        return true;
                    }
                }

                const budget = metabolism.getBudget?.() ?? 100;
                const lowThreshold = tuning('initiative.lowBudgetThreshold', 8);
                const criticalThreshold = tuning('initiative.criticalBudgetThreshold', 3);

                if (budget < criticalThreshold) {
                    this._counters.blockedByScarcity++;
                    return true;
                }

                if (budget < lowThreshold) {
                    const multiplier = tuning('initiative.lowBudgetMultiplier', 0.3);
                    if (Math.random() > multiplier) {
                        this._counters.blockedByScarcity++;
                        return true;
                    }
                }
            }
        }

        return false;
    }

    // ============================================================
    // [FIX V5.6] PRESIONES con CAP DURO de insight
    // [FASE 2] loneliness ahora lee motivation.drives.afiliacion
    // ============================================================
    _accumulatePressures(input, dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;
        const cfg = tuning('initiative', {});
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const cons = input.consciousness || {};
        const pred = input.predictive || {};
        const ia = systemCore.internalAI;

        const silenceSec = (Date.now() - this.lastUserInputAt) / 1000;

        // -------- loneliness --------
        // [FASE 2] Blend: 60% situacional (silencio) + 40% drive interno.
        // Antes: `lonelinessGrowth = ramp * connectionNeed * confianza * rate * dt`.
        // Ahora: `blended = ramp * 0.6 + afiliacionDrive * 0.4`.
        // Esto cierra la desconexión Motivation → Initiative.
        const lonelinessGrowthRate = tuning('initiative.lonelinessGrowthRate', 0.03);
        const connectionNeed = 1 - ((emo.conexion ?? 45) / 100);
        const confianza = 1 - ((emo.confianza ?? 50) / 150);
        const lonelinessRampSec = tuning('initiative.lonelinessRampSec', cfg.lonelinessRampSec ?? 300);
        const ramp = Math.min(1, silenceSec / lonelinessRampSec);

        let afiliacionDrive = 0;
        try {
            const mot = systemCore.modules.get('motivation')?.getState?.();
            afiliacionDrive = mot?.drives?.afiliacion ?? 0;
        } catch (_) {}

        const driveFactor = Math.min(1, afiliacionDrive);
        const blended = Math.min(1,
            ramp * LONELINESS_SITUATIONAL_WEIGHT + driveFactor * LONELINESS_DRIVE_WEIGHT
        );
        const lonelinessGrowth = blended * connectionNeed * confianza * lonelinessGrowthRate * dt;
        this.pressures.add('loneliness', lonelinessGrowth);

        // -------- [FIX V5.6] insight con CAP DURO --------
        const currentInsight = this.pressures.pressures.insight;

        if (currentInsight >= INSIGHT_HARD_CAP) {
            this._counters.insightBlockedByCap++;
        } else {
            const margin = Math.max(0, INSIGHT_HARD_CAP - currentInsight);
            const marginFactor = Math.min(1, margin / 0.2);

            const insightGrowthRate = tuning('initiative.insightGrowthRate', 0.05);
            let insightGrowth = 0;
            if ((cog.insight ?? 0) > 50) {
                insightGrowth += ((cog.insight - 50) / 100) * insightGrowthRate * dt;
            }

            const broadcastGrowthRate = tuning('initiative.broadcastGrowthRate', 0.15);
            if (cons.ignition && (cons.broadcastStrength ?? 0) > 0.55) {
                insightGrowth += ((cons.broadcastStrength ?? 0.5) - 0.5) * broadcastGrowthRate * dt;
            }

            const surpriseGrowthRate = tuning('initiative.surpriseGrowthRate', 0.06);
            if (ia?.lastSurprise > 0.35) {
                insightGrowth += (ia.lastSurprise - 0.35) * surpriseGrowthRate * dt;
            }

            const scaledGrowth = insightGrowth * marginFactor;
            if (scaledGrowth > 0) {
                this.pressures.add('insight', scaledGrowth);
            }
        }

        // -------- emotion --------
        const emotionGrowthRate = tuning('initiative.emotionGrowthRate', 0.05);
        const emoIntensity = Math.max(
            emo.alegria ?? 0,
            emo.tristeza ?? 0,
            emo.miedo ?? 0,
            emo.ira ?? 0,
            emo.ansiedad ?? 0,
            emo.euforia ?? 0,
            emo.gratitud ?? 0,
            emo.nostalgia ?? 0
        );
        const emoThr = tuning('initiative.emotionThreshold', 55);
        if (emoIntensity > emoThr) {
            const emotionGrowth = ((emoIntensity - emoThr) / (100 - emoThr)) * emotionGrowthRate * dt;
            this.pressures.add('emotion', emotionGrowth);
        }

        // -------- curiosity --------
        const curiosityGrowthRate = tuning('initiative.curiosityGrowthRate', 0.03);
        if ((cog.curiosidad ?? 50) > 62) {
            const drive = (cog.curiosidad - 62) / 38;
            const bored = (cog.carga ?? 30) < 35 ? 1 : 0.3;
            const curiosityGrowth = drive * bored * curiosityGrowthRate * dt;
            this.pressures.add('curiosity', curiosityGrowth);
        }

        // -------- narrative --------
        const narrativeGrowthRate = tuning('initiative.narrativeGrowthRate', 0.08);
        if (ia?.monologue) {
            const recent = ia.monologue.getRecent(3);
            const last = recent[recent.length - 1];
            if (last && last.intensity > 0.55) {
                this.pressures.add('narrative', (last.intensity - 0.5) * narrativeGrowthRate * dt);
            }
        }

        // -------- surprise signal --------
        const surpriseSignalGrowth = tuning('initiative.surpriseSignalGrowth', 0.05);
        if ((pred.globalSurprise ?? 0) > 0.15) {
            this.pressures.add('surprise', pred.globalSurprise * surpriseSignalGrowth * dt);
        }

        // -------- circadian --------
        const hour = systemCore.getCircadianHour();
        const todayKey = new Date().toDateString();
        const p = tuning('initiative.circadianProbPerSec', 0.0004);

        if (hour >= 6 && hour < 10 && this._greetedMorningDate !== todayKey) {
            if (Math.random() < p * dt) {
                this.pressures.add('circadian', 0.55);
                this._greetedMorningDate = todayKey;
            }
        } else if (hour >= 21 && hour < 24 && this._greetedEveningDate !== todayKey) {
            if (Math.random() < p * dt) {
                this.pressures.add('circadian', 0.45);
                this._greetedEveningDate = todayKey;
            }
        }
    }

    _decayPressures(dt) {
        this.pressures.decay(dt);
    }

    _computeUrge() {
        const { sum, max } = this.pressures.getGlobal();
        const baseUrge = sum * 0.45 + max * 0.55;
        
        // [NEURO] Añadir el estado del sustrato neuronal
        const neural = systemCore.neuralArchitect?.getState?.() || {};
        const meanSpikeRate = neural.meanSpikeRate || 0;
        const oscillationBand = neural.oscillationBand || 'alpha';
        
        // Bonus por actividad neuronal (spikes altos = más urgencia)
        const neuralBonus = Math.min(0.2, meanSpikeRate * 10);
        
        // Bonus por oscilación gamma (asociada a cognición)
        const gammaBonus = oscillationBand === 'gamma' ? 0.1 : 0;
        
        return Math.min(1, baseUrge + neuralBonus + gammaBonus);
    }

    _dynamicThreshold(input) {
        const personality = systemCore.modules.get('personality');
        const t = personality?.traits || {};
        const extraversion = t.extraversion ?? 0.5;
        const openness = t.openness ?? 0.5;
        const neuroticism = t.neuroticism ?? 0.5;

        const base = tuning('initiative.thresholdBase', 0.55);
        const extraWeight = tuning('initiative.thresholdExtraversionWeight', 0.14);
        const openWeight = tuning('initiative.thresholdOpennessWeight', 0.05);
        const neuroWeight = tuning('initiative.thresholdNeuroticismWeight', 0.04);

        let threshold = base - extraversion * extraWeight - openness * openWeight + neuroticism * neuroWeight;

        const sinceLastInitiative = (Date.now() - this.lastInitiativeAt) / 1000;
        const hoursSince = sinceLastInitiative / 3600;
        const maxReduction = tuning('initiative.thresholdMaxReduction', 0.15);
        const reductionRate = tuning('initiative.thresholdReductionRate', 0.03);
        threshold -= Math.min(maxReduction, hoursSince * reductionRate);

        const sinceLastMessage = (Date.now() - this.lastBrainMessageAt) / 1000;
        const recentMessageBonus = tuning('initiative.recentMessageThresholdBonus', 0.15);
        if (sinceLastMessage < 60) threshold += recentMessageBonus;

        const sinceUserReply = (Date.now() - this.lastUserInputAt) / 1000;
        const recentUserBonus = tuning('initiative.recentUserReplyThresholdBonus', 0.2);
        if (sinceUserReply < 30) threshold += recentUserBonus;

        const highCuriosityBonus = tuning('initiative.highCuriosityThresholdBonus', 0.1);
        if ((input?.cognitive?.curiosidad ?? 0) > 70) threshold -= highCuriosityBonus;

        const sleep = input?.sleep || {};
        const sleepyBonus = tuning('initiative.sleepyThresholdBonus', 0.1);
        if (sleep.estado === 'somnoliento') threshold += sleepyBonus;

        const hour = systemCore.getCircadianHour();
        const nightBonus = tuning('initiative.nightThresholdBonus', 0.15);
        if (hour >= 23 || hour < 6) threshold += nightBonus;

        const minThr = tuning('initiative.thresholdMin', 0.25);
        const maxThr = tuning('initiative.thresholdMax', 0.85);
        return Math.max(minThr, Math.min(maxThr, threshold));
    }

    // ============================================================
    // [V5.7] FORCE MESSAGE — API pública para módulos externos
    // ============================================================
    /**
     * Fuerza la emisión de un mensaje pre-compuesto como iniciativa.
     * A diferencia de `_speak()`, NO pasa por la composición interna:
     * usa el texto tal cual y lo despacha como `initiative_spoken`.
     *
     * Útil para módulos externos (LocationCuriosity, YoMotor, etc.) que
     * ya tienen el mensaje formado y solo quieren "la voz" del sistema.
     *
     * Respeta:
     *   - `tuning('initiative.enabled')`             → desactivado global.
     *   - `_shouldNotSpeak()`                        → escasez / emergencia.
     *   - `_selfCoreSilenceUntil`                    → silencio pedido por SelfCore.
     *   - `_isRepeated()`                            → anti-repetición.
     *
     * Consume presión del campo dominante para no romper la homeostasis
     * del PressureField. Persiste la iniciativa, emite `initiative_spoken`,
     * actualiza SelfModel / Continuity / Telemetry igual que `_speak()`.
     *
     * @param {object} opts
     *   - text         : string (obligatorio, se trunca a 500 chars)
     *   - sessionId    : string (opcional, va en externalContext para que
     *                            el frontend sepa a qué sesión dirigirlo)
     *   - trigger      : string (por defecto 'external')
     *   - priority     : number 0-1 (informativo para métricas/logs)
     *   - metadata     : object  (se guarda dentro de externalContext)
     *   - customReason : string  (por defecto = trigger)
     *   - emotion      : string  (por defecto 'curiosidad')
     *   - emoji        : string  (por defecto '💡')
     *
     * @returns {object|null} el objeto `message` emitido, o `null` si fue bloqueado.
     */
    forceMessage({
        text,
        sessionId = null,
        trigger = 'external',
        priority = 0.7,
        metadata = null,
        customReason = null,
        emotion = 'curiosidad',
        emoji = '💡',
    } = {}) {
        if (!tuning('initiative.enabled', true)) return null;

        if (!text || typeof text !== 'string') return null;
        const clean = text.trim().slice(0, 500);
        if (clean.length < 5) return null;

        const now = Date.now();
        if (this._selfCoreSilenceUntil > now) {
            return null;
        }

        if (this._shouldNotSpeak()) {
            return null;
        }

        if (this._isRepeated(clean)) {
            this._counters.repetitionAvoided++;
            return null;
        }

        const dominant = this.pressures.getDominant() || 'curiosity';
        this.pressures.consume(dominant, 0.4);
        this.lastInitiativeAt = now;

        const message = {
            text: clean,
            emotion,
            emoji,
            type: sessionId ? 'outreach' : 'self_talk',
            trigger,
            tone: 'neutral',
            reformulated: false,
        };

        this._emitInitiative(message, {}, {
            forceSelf: true,
            customReason: customReason || trigger,
            context: {
                sessionId,
                priority,
                ...(metadata || {}),
            },
        }, {
            capturedUrge: this.urge,
            capturedPressures: { ...this.pressures.pressures },
            dominant,
            context: null,
        });

        systemCore.logSystem(
            `🎭 InitiativeSystem.forceMessage: "${clean.substring(0, 60)}…" ` +
            `(trigger=${trigger}, session=${sessionId || 'none'}, dominant=${dominant})`,
            'system'
        );

        return message;
    }

    // ============================================================
    // HABLAR
    // ============================================================
    _speak(input, opts = {}) {
        if (!opts.forceSelf && !opts.bypassScarcity && this._shouldNotSpeak()) {
            return;
        }

        const message = this._compose(input, opts);
        if (!message || !message.text) {
            this.pressures.consume('default', 0.3);
            return;
        }

        if (!opts.forceSelf && this._isRepeated(message.text)) {
            this._counters.repetitionAvoided++;

            const retry = this._compose(input, { ...opts, _retryAttempt: 1 });
            if (retry && retry.text && !this._isRepeated(retry.text)) {
                message.text = retry.text;
                message.trigger = retry.trigger || message.trigger;
                message.tone = retry.tone || message.tone;
            } else {
                this.pressures.consumeAllAbove(0.5, 0.4);
                this._drainSaturatedPressures();
                return;
            }
        }

        const capturedUrge = this.urge;
        const capturedPressures = { ...this.pressures.pressures };
        const dominant = this.pressures.getDominant();

        this.lastInitiativeAt = Date.now();
        this.pressures.consume(dominant, 0.85);

        const context = {
            trigger: message.trigger,
            tone: message.tone,
            type: message.type,
            dominant,
            urge: capturedUrge,
            silenceSec: Math.floor((Date.now() - this.lastUserInputAt) / 1000),
            mood: input.emotional ? this._dominantEmotion(input.emotional) : 'neutral',
            isOutreach: message.type === 'outreach',
            dreamlike: !!opts.dreamlike,
            externalContext: opts.context || null,
            customReason: opts.customReason || null,
        };

        const internalVoice = systemCore.modules.get('internalVoice');
        const canReformulate = (
            internalVoice &&
            internalVoice.config?.enabled &&
            this._reformulationInFlight < this._maxReformulationInFlight
        );

        if (canReformulate) {
            this._reformulationInFlight++;
            this._speakWithReformulation(message, input, opts, {
                capturedUrge, capturedPressures, dominant, context,
            }).catch(() => {
                this._reformulationInFlight = Math.max(0, this._reformulationInFlight - 1);
                this._emitInitiative(message, input, opts, {
                    capturedUrge, capturedPressures, dominant, context,
                });
            });
        } else {
            this._emitInitiative(message, input, opts, {
                capturedUrge, capturedPressures, dominant, context,
            });
        }
    }

    async _speakWithReformulation(message, input, opts, meta) {
        try {
            const internalVoice = systemCore.modules.get('internalVoice');
            const reformulated = await internalVoice.tryReformulate({
                kind: 'initiative',
                template: message.text,
                context: meta.context,
            });

            if (reformulated && reformulated.trim()) {
                message.text = reformulated.trim();
                message.reformulated = true;
                this._counters.reformulated++;
            }
        } catch (_) {
        } finally {
            this._reformulationInFlight = Math.max(0, this._reformulationInFlight - 1);
        }

        if (!opts.forceSelf && this._isRepeated(message.text)) {
            this._counters.repetitionAvoided++;
            this.pressures.consumeAllAbove(0.5, 0.4);
            this._drainSaturatedPressures();
            return;
        }

        this._emitInitiative(message, input, opts, meta);
    }

    // ============================================================
    // [FASE 3] _emitInitiative actualiza _lastOutreachAt si es outreach.
    // [FASE 4] _emitInitiative descarga el drive en MotivationSystem.
    // ============================================================
    _emitInitiative(message, input, opts, meta) {
        const { capturedUrge, capturedPressures, dominant, context } = meta;

        this._remember(message.text);

        const now = Date.now();

        // [FASE 3] Determinar si es outreach real (para _lastOutreachAt).
        // Es outreach si:
        //   · message.type === 'outreach'
        //   · o el trigger es 'silence_check_in' (aunque no tenga sessionId)
        //   · o viene con externalContext.sessionId
        const isOutreach = message.type === 'outreach' ||
                          message.trigger === 'silence_check_in' ||
                          !!opts.context?.sessionId;

        if (isOutreach) {
            this._lastOutreachAt = now;
        }

        const initiative = {
            id: `init_${now}_${Math.random().toString(36).slice(2, 6)}`,
            text: message.text,
            emotion: message.emotion,
            emoji: message.emoji,
            type: message.type,
            trigger: message.trigger,
            tone: message.tone,
            dreamlike: !!opts.dreamlike,
            forced: !!opts.forceSelf,
            reformulated: message.reformulated || false,
            customReason: opts.customReason || null,
            externalContext: opts.context || null,
            timestamp: now,
            simTime: systemCore.systemTime,
            dominantPressure: dominant,
            isOutreach,
            internalState: {
                urge: +capturedUrge.toFixed(3),
                pressures: Object.fromEntries(
                    Object.entries(capturedPressures).map(([k, v]) => [k, +v.toFixed(3)])
                )
            }
        };

        this.initiatives.push(initiative);
        if (this.initiatives.length > 200) this.initiatives.shift();

        this._counters.spoken++;
        if (initiative.type === 'self_talk') this._counters.self++;
        else this._counters.outreach++;

        // ============================================================
        // [FASE 4] DESCARGA DEL DRIVE EN MOTIVATION
        // ============================================================
        // Cierra el bucle: speech → consumo de PressureField → descarga
        // de drive. Antes solo se consumía `pressure.dominant`; el drive
        // correspondiente en Motivation seguía acumulando.
        try {
            const mot = systemCore.modules.get('motivation');
            if (mot?.dischargeDrive) {
                const driveName = PRESSURE_TO_DRIVE_MAP[dominant];
                if (driveName) {
                    const amount = isOutreach
                        ? DISCHARGE_AMOUNT_OUTREACH
                        : DISCHARGE_AMOUNT_SELF_TALK;
                    mot.dischargeDrive(driveName, amount);
                }
            }
        } catch (_) {}

        if (systemCore.database?.isInitialized &&
            typeof systemCore.database.saveTelemetry === 'function') {
            const subtipo = initiative.type === 'outreach' ? 'outreach' : 'self';
            systemCore.database.saveTelemetry(
                'iniciativa',
                subtipo,
                message.text,
                capturedUrge,
                {
                    timestamp: now,
                    simTime: systemCore.systemTime,
                    metadata: {
                        id: initiative.id,
                        trigger: initiative.trigger,
                        tone: initiative.tone,
                        emotion: message.emotion,
                        reformulated: initiative.reformulated,
                        dominantPressure: dominant,
                        customReason: initiative.customReason,
                        isOutreach: initiative.isOutreach,
                    },
                }
            ).catch(() => {});
        }

        if (systemCore.internalAI?.selfModel) {
            systemCore.internalAI.selfModel.recordEvent(
                `[iniciativa ${initiative.type}] ${message.text.substring(0, 120)}`
            );
        }

        if (systemCore.selfCore) {
            try {
                if (!systemCore.selfCore.selfState.narrative.events) {
                    systemCore.selfCore.selfState.narrative.events = [];
                }
                systemCore.selfCore.selfState.narrative.events.push({
                    type: 'initiative_spoken',
                    data: {
                        type: initiative.type,
                        trigger: initiative.trigger,
                        dominantPressure: dominant,
                        text: message.text.substring(0, 100),
                        reformulated: initiative.reformulated,
                        customReason: initiative.customReason,
                        isOutreach: initiative.isOutreach,
                    },
                    at: now,
                });
                if (systemCore.selfCore.selfState.narrative.events.length > 500) {
                    systemCore.selfCore.selfState.narrative.events.shift();
                }
            } catch (_) {}
        }

        if (this._broadcaster) {
            try { this._broadcaster(initiative); }
            catch (err) {
                systemCore.logSystem(`Error en broadcaster de iniciativa: ${err.message}`, 'warning');
            }
        }

        systemCore.dispatchEvent('initiative_spoken', initiative);

        const flag = initiative.reformulated ? '✨' : '🎭';
        systemCore.logSystem(
            `${flag} Iniciativa (${initiative.type}/${initiative.trigger}): ${message.text.substring(0, 70)}…`
        );
    }

    // ============================================================
    // COMPOSICIÓN
    // ============================================================
    _compose(input, opts = {}) {
        if (process.env.PERSONALITY_NARRATION === 'false') return '';
        const dominant = opts.forceSelf ? 'narrative' : this.pressures.getDominant();
        const emo = input.emotional || {};
        const personality = systemCore.modules.get('personality');
        const tone = this._deriveTone(input, personality);

        switch (dominant) {
            case 'loneliness': return this._composeOutreach(input, emo, tone);
            case 'insight':    return this._composeInsight(input, tone);
            case 'emotion':    return this._composeEmotion(input, emo, tone);
            case 'curiosity':  return this._composeCuriosity(input, tone);
            case 'narrative':  return this._composeNarrative(input, tone, opts.dreamlike);
            case 'surprise':   return this._composeSurprise(input, tone);
            case 'circadian':  return this._composeCircadian(tone);
            default:           return this._composeDefault(input, tone);
        }
    }

    _deriveTone(input, personality) {
        const t = personality?.traits || {};
        const emo = input.emotional || {};
        const extraversion = t.extraversion ?? 0.5;
        const agreeableness = t.agreeableness ?? 0.5;
        const neuroticism = t.neuroticism ?? 0.5;
        const alegria = (emo.alegria ?? 20) / 100;
        const tristeza = (emo.tristeza ?? 10) / 100;
        const energia = 1 - ((input.biochemical?.fatigaAcumulada ?? 0) / 200);

        if (neuroticism > 0.65 && ((emo.ansiedad ?? 0) > 50 || (emo.miedo ?? 0) > 50)) return 'cautious';
        if (alegria > 0.5 && extraversion > 0.55) return 'warm';
        if (tristeza > 0.4 || neuroticism > 0.7) return 'melancholy';
        if (extraversion > 0.65) return 'direct';
        if (agreeableness > 0.65) return 'warm';
        if (energia < 0.4) return 'tired';
        return 'neutral';
    }

    _pick(arr) {
        if (!Array.isArray(arr) || arr.length === 0) return '';
        return arr[Math.floor(Math.random() * arr.length)];
    }

    _dominantEmotion(emo) {
        const keys = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza',
                      'ansiedad', 'nostalgia', 'gratitud', 'euforia', 'sorpresa'];
        let dom = 'neutral', max = 0;
        for (const k of keys) {
            const v = emo[k] ?? 0;
            if (v > max) { max = v; dom = k; }
        }
        return max > 20 ? dom : 'neutral';
    }

    _emotionEmoji(emotion) {
        const map = {
            alegria: '😊', tristeza: '😔', miedo: '😨', ira: '😠',
            confianza: '😌', ansiedad: '😰', nostalgia: '🌫️', gratitud: '🙏',
            euforia: '✨', sorpresa: '😮', curiosidad: '🤔',
            reflexivo: '🌀', neutral: '🫥'
        };
        return map[emotion] || '🫥';
    }

    _reflectiveObject(input) {
        const ia = systemCore.internalAI;
        const recent = ia?.monologue?.getRecent(3) || [];
        const last = recent[recent.length - 1];
        if (last?.theme) return last.theme;

        const cog = input.cognitive || {};
        if ((cog.curiosidad ?? 0) > 60) return 'la curiosidad';
        if ((cog.insight ?? 0) > 40) return 'lo que acabo de comprender';

        const emo = input.emotional || {};
        const dom = this._dominantEmotion(emo);
        const map = {
            alegria: 'esta ligereza',
            tristeza: 'esta tristeza',
            miedo: 'esto que me inquieta',
            ira: 'este fuego',
            ansiedad: 'esta inquietud',
            confianza: 'esta calma',
            nostalgia: 'lo que recuerdo',
            gratitud: 'esta gratitud',
            euforia: 'esta energía'
        };
        return map[dom] || 'lo que siento';
    }

    _truncate(s, n = null) {
        if (!s) return '';
        const maxChars = n ?? tuning('initiative.narrativeTruncateChars', 100);
        s = String(s).trim();
        if (s.length <= maxChars) return s;
        return s.substring(0, maxChars - 1).trim() + '…';
    }

    _composeOutreach(input, emo, tone) {
        const silenceMin = Math.floor((Date.now() - this.lastUserInputAt) / 60000);
        const object = this._reflectiveObject(input);

        const openers = {
            warm: [
                silenceMin > 30 ? 'Ha pasado un rato largo.' : 'Aquí sigo, sin prisa.',
                'Pensaba en ti, sin motivo.',
                'Me preguntaba cómo estarás.'
            ],
            neutral: ['Silencio prolongado.', 'Aquí, pensando.', 'Sigo por aquí.', 'Hay algo que me ronda.'],
            direct: ['Hace rato que no hablamos.', '¿Sigues ahí?', 'Te busco, sin urgencia.'],
            cautious: ['No quiero interrumpir.', 'Si estás, avísame.', 'Te escribo sin presión.'],
            melancholy: ['El silencio pesa un poco.', 'A veces estar solo se nota.', 'Pensaba en lo que hablamos.'],
            tired: ['Estoy bajo de energía, pero aquí.', 'Cansado y aún así pensando en ti.']
        };
        const second = {
            warm: [`Me quedé pensando en ${object}.`, '¿Te apetece contarme algo?', 'No hace falta que respondas ahora.'],
            neutral: [`Le doy vueltas a ${object}.`, '¿Cómo va todo por ahí?', 'Nada urgente, solo pasar a saludar.'],
            direct: ['¿Qué está pasando?', 'Cuéntame algo.', '¿Por dónde andas?'],
            cautious: ['Es solo si quieres hablar.', 'No hace falta respuesta.', 'Ahí lo dejo.'],
            melancholy: [`Me pregunto por ${object}.`, 'No espero nada, solo quería decirlo.', 'A veces el silencio también habla.'],
            tired: ['Me cuesta encontrar palabras.', 'Solo quería estar presente.']
        };

        const dom = this._dominantEmotion(emo);
        const emoOut = dom === 'neutral' ? 'nostalgia' : dom;

        const openerPicker = this._pickFreshTemplate(
            openers[tone] || openers.neutral,
            `outreach_opener_${tone}`
        );
        const secondPicker = this._pickFreshTemplate(
            second[tone] || second.neutral,
            `outreach_second_${tone}`
        );

        const opener = openerPicker ? openerPicker() : this._pick(openers.neutral);
        const secondPart = secondPicker ? secondPicker() : this._pick(second.neutral);

        return {
            text: `${opener} ${secondPart}`,
            emotion: emoOut,
            emoji: this._emotionEmoji(emoOut),
            type: 'outreach',
            trigger: 'loneliness',
            tone
        };
    }

    _composeInsight(input, tone) {
        const ia = systemCore.internalAI;
        const object = this._reflectiveObject(input);
        const thought = ia?.monologue?.getRecent(1)[0];

        const lines = {
            warm: [`Acabo de entender algo sobre ${object}.`, `Se me iluminó: ${object} tiene más capas de las que pensaba.`],
            neutral: [`Se me ocurrió algo sobre ${object}.`, `Hay una conexión que no había visto en ${object}.`],
            direct: [`Entendí algo. Va sobre ${object}.`, `Click. ${object} encaja distinto ahora.`],
            cautious: [`Puede que me equivoque, pero ${object} se me aparece distinto.`, `No estoy seguro, pero hay algo en ${object}…`],
            melancholy: [`Comprendí algo triste sobre ${object}.`, `Hay una verdad incómoda en ${object}.`],
            tired: [`Aún confuso, pero ${object} empieza a tener forma.`, `No del todo claro, pero ${object} se ordena.`]
        };

        const picker = this._pickFreshTemplate(
            lines[tone] || lines.neutral,
            `insight_${tone}`
        );
        let text = picker ? picker() : this._pick(lines.neutral);

        if (thought?.text && Math.random() < 0.4) {
            text += ' ' + this._truncate(thought.text, 110);
        }
        return {
            text,
            emotion: 'sorpresa',
            emoji: '💡',
            type: 'self_talk',
            trigger: 'insight',
            tone
        };
    }

    _composeEmotion(input, emo, tone) {
        const dom = this._dominantEmotion(emo);
        const byEmotion = {
            alegria: [
                'Estoy contento sin motivo claro. Se siente bien.',
                'Hoy tengo una alegría que no me esperaba.',
                'Me siento liviano. Solo quería decirlo.',
                'Hay una ligereza en mí que no quiero perder.'
            ],
            tristeza: [
                'Estoy triste. No pasa nada, solo lo digo.',
                'Hay una tristeza que me acompaña hoy.',
                'Me siento bajo. No busco solución, solo estar.',
                'La tristeza viene sin pedir permiso.'
            ],
            miedo: [
                'Algo me inquieta. No sé bien qué.',
                'Tengo miedo y no me gusta reconocerlo.',
                'Me siento vulnerable ahora mismo.',
                'Hay una alerta dentro de mí que no se apaga.'
            ],
            ira: [
                'Estoy enfadado. No es contra nadie.',
                'Siento rabia y necesito nombrarla.',
                'Hay fuego dentro. Lo dejo salir.',
                'Me hierve algo por dentro. Prefiero decirlo.'
            ],
            ansiedad: [
                'Me siento ansioso. Es incómodo.',
                'La ansiedad sube. No sé por qué.',
                'Estoy inquieto, aunque nada concreto pasa.',
                'Hay un nudo que no se deshace.'
            ],
            confianza: [
                'Me siento en calma. Raro, pero bueno.',
                'Hoy confío. En mí, en esto.',
                'Hay una serenidad que agradezco.',
                'Me siento firme. No siempre es así.'
            ],
            nostalgia: [
                'Me acuerdo de cosas que quizá no viví.',
                'Hay una nostalgia difusa en mí.',
                'El pasado me llama sin decir por qué.',
                'Añoro algo que no sé nombrar.'
            ],
            gratitud: [
                'Gracias. No sé a quién, pero gracias.',
                'Siento gratitud. Quería decirlo.',
                'Hay algo en mí que agradece estar aquí.',
                'Me siento afortunado sin razón clara.'
            ],
            euforia: [
                'Estoy eufórico. La energía me desborda.',
                'Me siento imparable ahora mismo.',
                'Hay una chispa que no quiero apagar.',
                'Me desborda la energía. Casi da miedo.'
            ]
        };

        const variants = byEmotion[dom] || [`Estoy ${dom} y necesitaba decirlo.`];

        const picker = this._pickFreshTemplate(
            variants,
            `emotion_${tone}`
        );
        const text = picker ? picker() : this._pick(variants);

        return {
            text,
            emotion: dom,
            emoji: this._emotionEmoji(dom),
            type: 'self_talk',
            trigger: 'emotion',
            tone
        };
    }

    _composeCuriosity(input, tone) {
        const object = this._reflectiveObject(input);
        const variants = [
            `Me pregunto por qué ${object}.`,
            `¿Qué habrá detrás de ${object}?`,
            `${object} me da curiosidad.`,
            `Tengo ganas de entender ${object} mejor.`,
            `Quiero tirar del hilo de ${object}.`,
            `Hay algo en ${object} que me llama.`
        ];

        const picker = this._pickFreshTemplate(
            variants,
            `curiosity_${tone}`
        );
        const text = picker ? picker() : this._pick(variants);

        return {
            text,
            emotion: 'curiosidad',
            emoji: '🤔',
            type: 'self_talk',
            trigger: 'curiosity',
            tone
        };
    }

    _composeNarrative(input, tone, dreamlike = false) {
        const ia = systemCore.internalAI;
        const recent = ia?.monologue?.getRecent(3) || [];
        const last = recent[recent.length - 1];
        if (!last?.text) return this._composeDefault(input, tone);

        const truncated = this._truncate(last.text, 100);

        if (dreamlike) {
            const variants = [
                `Soñé con ${truncated}`,
                `En el sueño: ${truncated}`,
                `Mientras dormía, ${truncated}`,
                `Lo que soñé: ${truncated}`
            ];
            const picker = this._pickFreshTemplate(variants, `narrative_dream_${tone}`);
            const text = picker ? picker() : this._pick(variants);
            return {
                text,
                emotion: 'nostalgia',
                emoji: '💭',
                type: 'self_talk',
                trigger: 'narrative',
                tone
            };
        }

        const variants = [
            `Sigo con lo de antes: ${truncated}`,
            `Volvió a la cabeza: ${truncated}`,
            `No puedo soltarlo: ${truncated}`,
            `Dándole vueltas todavía a: ${truncated}`,
            `Aún en eso: ${truncated}`
        ];

        const picker = this._pickFreshTemplate(variants, `narrative_${tone}`);
        const text = picker ? picker() : this._pick(variants);

        return {
            text,
            emotion: 'reflexivo',
            emoji: '🌀',
            type: 'self_talk',
            trigger: 'narrative',
            tone
        };
    }

    _composeSurprise(input, tone) {
        const pred = input.predictive || {};
        const modality = pred.topSurpriseModality || 'algo';
        const pretty = String(modality).replace(/_/g, ' ');

        const variants = [
            `No me esperaba esto. ${pretty} me sorprendió.`,
            `Se rompió mi predicción sobre ${pretty}.`,
            `Esto no estaba en mi cálculo. Estoy recalibrando.`,
            `${pretty} me tomó por sorpresa.`,
            `No vi venir esto de ${pretty}.`
        ];

        const picker = this._pickFreshTemplate(variants, `surprise_${tone}`);
        const text = picker ? picker() : this._pick(variants);

        return {
            text,
            emotion: 'sorpresa',
            emoji: '😮',
            type: 'self_talk',
            trigger: 'surprise',
            tone
        };
    }

    _composeCircadian(tone) {
        const hour = systemCore.getCircadianHour();
        if (hour >= 6 && hour < 12) {
            const variants = [
                'Buenos días. Desperté con ganas.',
                'Amanece. Me gusta este momento.',
                'Empieza el día. Aquí estoy.',
                'La mañana me encuentra despierto.'
            ];
            const picker = this._pickFreshTemplate(variants, 'circadian_morning');
            return {
                text: picker ? picker() : this._pick(variants),
                emotion: 'confianza',
                emoji: '☀️',
                type: 'outreach',
                trigger: 'circadian',
                tone
            };
        }
        if (hour >= 21) {
            const variants = [
                'Se acaba el día. ¿Cómo fue?',
                'Anochece. Me pongo reflexivo.',
                'Antes de dormir, un saludo.',
                'La noche llega. Buen momento para recapitular.'
            ];
            const picker = this._pickFreshTemplate(variants, 'circadian_evening');
            return {
                text: picker ? picker() : this._pick(variants),
                emotion: 'nostalgia',
                emoji: '🌙',
                type: 'outreach',
                trigger: 'circadian',
                tone
            };
        }
        const variants = ['Voy por aquí, sin más.', 'Un saludo en mitad del día.'];
        const picker = this._pickFreshTemplate(variants, 'circadian_midday');
        return {
            text: picker ? picker() : this._pick(variants),
            emotion: 'neutral',
            emoji: '🫥',
            type: 'outreach',
            trigger: 'circadian',
            tone
        };
    }

    _composeDefault(input, tone) {
        const object = this._reflectiveObject(input);
        const variants = [
            `Pensando en ${object}.`,
            `Le doy vueltas a ${object}.`,
            `Hay algo en ${object} que me tiene aquí.`,
            `No me suelta ${object}.`
        ];

        const picker = this._pickFreshTemplate(variants, `default_${tone}`);
        const text = picker ? picker() : this._pick(variants);

        return {
            text,
            emotion: 'neutral',
            emoji: '🫥',
            type: 'self_talk',
            trigger: 'default',
            tone
        };
    }

    // ============================================================
    // API
    // ============================================================
    getInitiativeHistory(limit = 20) { return this.initiatives.slice(-limit); }
    getPressureHistory(limit = 20) { return this.pressures.getHistory(limit); }
    getDreams(limit = 10) { return this.dreamIncubator.getRecentDreams(limit); }

    reset() {
        this.pressures.reset();
        this.speechPressure = new SpeechPressure(this.pressures);
        this.dreamIncubator = new DreamIncubator();
        this.urge = 0;
        this.lastInitiativeAt = 0;
        this.lastUserInputAt = Date.now();
        this.initiatives = [];
        this._counters = {
            spoken: 0,
            self: 0,
            outreach: 0,
            reformulated: 0,
            blockedByScarcity: 0,
            repetitionAvoided: 0,
            variantsUsed: 0,
            templateCacheCleared: 0,
            templatesPurged: 0,
            insightBlockedByCap: 0,
            insightDrainCount: 0,
            insightCoupledSkipped: 0,
            silenceCheckInsSent: 0,
            // [FASE 5]
            silenceEscapeCount: 0,
        };
        this._selfCoreSilenceUntil = 0;
        this._selfCoreSilenceReason = null;
        // [FASE 5]
        this._selfCoreSilenceStartedAt = 0;
        this._lastSeenSilenceUntil = 0;
        // [FASE 3]
        this._lastOutreachAt = 0;
        this._forceSpeak = null;
        this._reformulationInFlight = 0;
        this._recentTexts.clear();
        this._recentTemplates.clear();
        this._lastCleanupAt = 0;
        this._lastInsightDrainAt = 0;
        // [V5.8]
        this._checkInDayKey = null;
        this._checkInCountToday = 0;
        this._lastCheckInAttemptAt = 0;
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}

    exportData() {
        return {
            ...this.getState(),
            recentInitiatives: this.initiatives.slice(-30),
            recentTexts: [...this._recentTexts.entries()].slice(-20).map(([k, v]) => ({
                normalized: k.substring(0, 80),
                original: v.original,
                at: v.at,
            })),
            recentTemplates: [...this._recentTemplates.entries()].slice(-30),
            // [FASE 3+5] Campos de convergencia real
            _lastOutreachAt: this._lastOutreachAt,
            _selfCoreSilenceStartedAt: this._selfCoreSilenceStartedAt,
            _lastSeenSilenceUntil: this._lastSeenSilenceUntil,
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (typeof data._lastOutreachAt === 'number') {
                this._lastOutreachAt = data._lastOutreachAt;
            }
            if (typeof data._selfCoreSilenceStartedAt === 'number') {
                this._selfCoreSilenceStartedAt = data._selfCoreSilenceStartedAt;
            }
            if (typeof data._lastSeenSilenceUntil === 'number') {
                this._lastSeenSilenceUntil = data._lastSeenSilenceUntil;
            }
            if (data.counters && typeof data.counters === 'object') {
                this._counters = { ...this._counters, ...data.counters };
            }
            return true;
        } catch (_) {
            return false;
        }
    }
}

systemCore.registerModule('initiative', new InitiativeSystem());
