// src/modules/CoherencePressure.js
// V6.2 — CoherencePressure con minutesInCalm calculado en vivo.
//
// CAMBIOS V6.2 (FIX minutesInCalm CONGELADO EN 0):
//   - [FIX CRÍTICO] `getState().calm.minutesInCalm` ahora se calcula EN
//     VIVO cuando `calmMode` está activo:
//       · Si `calmMode && _calmModeEnteredAt`:
//           minutesInCalm = (Date.now() - _calmModeEnteredAt) / 60000
//       · Si no:
//           minutesInCalm = _minutesInCalm (acumulado histórico)
//     Antes, `_minutesInCalm` solo se actualizaba en `_exitCalmMode()`,
//     que NUNCA se llama si el sistema permanece en calma. Resultado:
//     `minutesInCalm: 0` con `currentDurationMs: 103M` (bug observado
//     en dashboards tras 1.7h en calma sostenida).
//   - [FIX] `currentDurationMs` ya se calculaba en vivo (sin cambios),
//     pero la inconsistencia entre ambos campos confundía a los
//     consumidores de getState().
//
// CAMBIOS V6.1 (conservados): calma neural directa (P0.3).
// CAMBIOS V6.0 (conservados): modo calma sostenida, enforceCalmBaseline,
//   auto-entrada tras N ciclos de baja presión, refuerzo periódico,
//   salida por nueva contradicción.
// CAMBIOS V5.4 (conservados): cortisol injection ×0.5, growthRate ×0.5.
// CAMBIOS V5.3 (conservados): reformulación LLM de rumiación.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES DE MODO CALMA
// ============================================================
const CALM_PRESSURE_THRESHOLD = 0.08;
const CALM_CYCLES_TO_ENTER = 30;
const CALM_EXIT_PRESSURE = 0.25;
const CALM_MIN_DURATION_MS = 60000;
const CALM_HISTORY_MAX = 50;

// ============================================================
// CONSTANTES DE CALMA NEURAL DIRECTA (P0.3)
// ============================================================
const NEURAL_CALM_BALANCE_THRESHOLD = 0.6;
const NEURAL_CALM_GAIN = 5.0;
const NEURAL_CALM_MAX_MAGNITUDE = 3.0;
const NEURAL_CALM_MIN_MAGNITUDE = 0.1;

const CONTRADICTION_TYPES = Object.freeze({
    VALUE_ACTION: 'valor_accion',
    BELIEF_ACTION: 'creencia_accion',
    BELIEF_BELIEF: 'creencia_creencia',
    VALUE_VALUE: 'valor_valor',
    IDENTITY_ACTION: 'identidad_accion',
    EMOTION_ACTION: 'emocion_accion',
    COMMITMENT_ACTION: 'compromiso_accion',
    RELATIONSHIP_ACTION: 'relacion_accion',
});

class Contradiction {
    constructor({ type, a, b, description, severity = 0.5, evidence = null }) {
        this.id = `contra_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.type = type;
        this.a = a;
        this.b = b;
        this.description = description;
        this.severity = Math.max(0.1, Math.min(1, severity));
        this.evidence = evidence;
        this.detectedAt = Date.now();
        this.resolved = false;
        this.resolvedAt = null;
        this.resolution = null;
        this.pressure = 0;
        this.confirmations = 1;
    }

    intensify(amount) {
        this.pressure = Math.min(1, this.pressure + amount);
        this.severity = Math.min(1, this.severity + amount * 0.5);
        this.confirmations++;
    }

    resolve(resolution, at = Date.now()) {
        this.resolved = true;
        this.resolvedAt = at;
        this.resolution = resolution;
    }

    toJSON() {
        return {
            id: this.id, type: this.type,
            description: this.description,
            a: this.a, b: this.b,
            severity: +this.severity.toFixed(3),
            pressure: +this.pressure.toFixed(3),
            confirmations: this.confirmations,
            detectedAt: this.detectedAt,
            resolved: this.resolved,
            resolvedAt: this.resolvedAt,
            resolution: this.resolution,
            ageMs: Date.now() - this.detectedAt,
        };
    }
}

export class CoherencePressure {
    constructor() {
        this.contradictions = new Map();
        this.history = [];
        this.pressureLevel = 0;
        this._lastDetectionAt = 0;
        this._lastPressureAppliedAt = 0;
        this._lastForceResolutionAt = 0;
        this.config = {};

        this._ruminationReformulationAttempts = 0;
        this._ruminationReformulationSuccesses = 0;

        this._blockedByCortisolCount = 0;

        // ============================================================
        // ESTADO DE MODO CALMA
        // ============================================================
        this.calmMode = false;
        this._calmModeEnteredAt = null;
        this._calmModeCycles = 0;
        this._calmModeEntrances = 0;
        this._calmModeExits = 0;
        this._consecutiveLowPressureCycles = 0;
        this._calmTotalDurationMs = 0;
        this._minutesInCalm = 0;
        this._calmHistory = [];
        this._lastCalmCheckAt = 0;
        this._calmCheckIntervalMs = 5000;
        this._lastCalmReinforcementAt = 0;

        // ============================================================
        // CONTADORES DE CALMA NEURAL DIRECTA
        // ============================================================
        this._neuralCalmApplications = 0;
        this._neuralCalmTotalMag = 0;
        this._lastNeuralCalmLogAt = 0;
    }

    get _detectionIntervalMs() { return tuning('coherencePressure.detectionIntervalMs', 5000); }
    get _forceResolutionCooldownMs() { return tuning('coherencePressure.forceResolutionCooldownMs', 60000); }
    get maxHistory() { return tuning('coherencePressure.maxHistory', 200); }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        systemCore.logSystem(
            '⚖️ CoherencePressure V6.2 inicializado — ' +
            `MODO CALMA SOSTENIDA + CALMA NEURAL DIRECTA (P0.3) + minutesInCalm en vivo ` +
            `(umbral=${CALM_PRESSURE_THRESHOLD}, ciclos=${CALM_CYCLES_TO_ENTER}, ` +
            `neuralThreshold=${NEURAL_CALM_BALANCE_THRESHOLD})`
        );
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;

        if (event.type === 'core_value_refusal' && event.data) {
            const value = event.data.value;
            for (const c of this.contradictions.values()) {
                if (c.resolved) continue;
                if ((c.type === CONTRADICTION_TYPES.VALUE_ACTION && c.a === value) ||
                    (c.type === CONTRADICTION_TYPES.IDENTITY_ACTION && c.a === value)) {
                    c.resolve('refusal_held', Date.now());
                    systemCore.dispatchEvent('coherence_resolved', {
                        id: c.id, resolution: 'refusal_held',
                    });
                }
            }
        }

        if (event.type === 'core_value_violated' && event.data) {
            const value = event.data.valueId;
            const magnitude = event.data.magnitude || 0.5;
            this._createContradiction({
                type: CONTRADICTION_TYPES.VALUE_ACTION,
                a: value,
                b: 'accion_reciente',
                description: `Actué en contra de mi valor "${value}"`,
                severity: magnitude,
                evidence: event.data,
            });
        }

        if (event.type === 'refusal_ceded' && event.data) {
            this._createContradiction({
                type: CONTRADICTION_TYPES.COMMITMENT_ACTION,
                a: `refusal_${event.data.target}`,
                b: 'cesion',
                description: `Cedí en algo que había decidido sostener`,
                severity: event.data.cost || 0.5,
                evidence: event.data,
            });
        }
    }

    _createContradiction(spec) {
        for (const c of this.contradictions.values()) {
            if (c.resolved) continue;
            if (c.type === spec.type && c.a === spec.a) {
                c.intensify(spec.severity * 0.3);
                return c;
            }
        }

        const contradiction = new Contradiction(spec);
        this.contradictions.set(contradiction.id, contradiction);
        this.history.push({
            id: contradiction.id, type: contradiction.type,
            at: Date.now(), description: contradiction.description,
        });
        if (this.history.length > this.maxHistory) this.history.shift();

        systemCore.dispatchEvent('coherence_contradiction_detected', contradiction.toJSON());

        const significantMomentThreshold = tuning('coherencePressure.severityHighThreshold', 0.6);
        if (spec.severity > significantMomentThreshold) {
            const cont = systemCore.modules.get('continuity');
            if (cont?.markSignificant) {
                cont.markSignificant({
                    type: 'contradiction',
                    description: contradiction.description,
                    importance: spec.severity,
                });
            }
        }

        if (this.calmMode && spec.severity > 0.3) {
            this._exitCalmMode('new_contradiction');
        }

        return contradiction;
    }

    update(input, deltaTime) {
        if (systemCore.systemTime - this._lastDetectionAt > this._detectionIntervalMs / 1000) {
            this._lastDetectionAt = systemCore.systemTime;
            this._runDetections();
        }

        this._accumulatePressure(deltaTime);
        this._checkCalmMode(deltaTime);

        if (this.calmMode) {
            this._enforceCalmBaseline(deltaTime);
        } else {
            this._applyPressureToSystem(deltaTime);
            this._maybeForceResolution(deltaTime);
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    // ============================================================
    // CHEQUEO Y TRANSICIÓN DE MODO CALMA
    // ============================================================
    _checkCalmMode(deltaTime) {
        const now = Date.now();
        if (now - this._lastCalmCheckAt < this._calmCheckIntervalMs) return;
        this._lastCalmCheckAt = now;

        const activeCount = Array.from(this.contradictions.values())
            .filter(c => !c.resolved).length;

        if (!this.calmMode) {
            const lowPressure = this.pressureLevel < CALM_PRESSURE_THRESHOLD;
            const noContradictions = activeCount === 0;
            const noCrisis = !systemCore.systemState?.emergency;

            if (lowPressure && noContradictions && noCrisis) {
                this._consecutiveLowPressureCycles++;

                if (this._consecutiveLowPressureCycles >= CALM_CYCLES_TO_ENTER) {
                    this._enterCalmMode();
                }
            } else {
                this._consecutiveLowPressureCycles = Math.max(
                    0,
                    this._consecutiveLowPressureCycles - 1
                );
            }
        } else {
            const highPressure = this.pressureLevel > CALM_EXIT_PRESSURE;
            const hasContradictions = activeCount > 0;
            const emergency = systemCore.systemState?.emergency;

            const timeInCalm = this._calmModeEnteredAt
                ? now - this._calmModeEnteredAt
                : 0;
            const minPassed = timeInCalm >= CALM_MIN_DURATION_MS;

            if (minPassed && (highPressure || hasContradictions || emergency)) {
                let reason = 'pressure_rose';
                if (hasContradictions) reason = 'new_contradiction';
                else if (emergency) reason = 'emergency';
                this._exitCalmMode(reason);
            }
        }
    }

    _enterCalmMode() {
        if (this.calmMode) return;

        this.calmMode = true;
        this._calmModeEnteredAt = Date.now();
        this._calmModeEntrances++;
        this._consecutiveLowPressureCycles = 0;

        this._calmHistory.push({
            action: 'enter',
            at: this._calmModeEnteredAt,
            pressure: +this.pressureLevel.toFixed(3),
            cycles: this._calmModeCycles,
        });
        if (this._calmHistory.length > CALM_HISTORY_MAX) {
            this._calmHistory.shift();
        }

        systemCore.dispatchEvent('coherence_calm_entered', {
            pressureLevel: this.pressureLevel,
            at: this._calmModeEnteredAt,
        });

        systemCore.logSystem(
            `🕊️ CoherencePressure: MODO CALMA ACTIVADO ` +
            `(presión ${this.pressureLevel.toFixed(3)}, sin contradicciones)`,
            'system'
        );

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent('he entrado en un estado base de calma');
            ia.selfModel.addBelief('puedo habitar la calma de forma sostenida', 0.7);
        }

        const cont = systemCore.modules.get('continuity');
        if (cont?.markSignificant) {
            cont.markSignificant({
                type: 'calm_base_reached',
                description: 'Alcancé un estado base de calma sostenida',
                importance: 0.6,
            });
        }
    }

    _exitCalmMode(reason) {
        if (!this.calmMode) return;

        const now = Date.now();
        const duration = this._calmModeEnteredAt
            ? now - this._calmModeEnteredAt
            : 0;

        this.calmMode = false;
        this._calmModeExits++;
        this._calmTotalDurationMs += duration;
        this._minutesInCalm += duration / 60000;
        this._calmModeEnteredAt = null;

        this._calmHistory.push({
            action: 'exit',
            reason,
            at: now,
            durationMs: duration,
            pressure: +this.pressureLevel.toFixed(3),
        });
        if (this._calmHistory.length > CALM_HISTORY_MAX) {
            this._calmHistory.shift();
        }

        systemCore.dispatchEvent('coherence_calm_exited', {
            reason,
            durationMs: duration,
            at: now,
        });

        systemCore.logSystem(
            `🌊 CoherencePressure: MODO CALMA DESACTIVADO ` +
            `(${reason}, duró ${(duration / 1000).toFixed(1)}s)`,
            'system'
        );
    }

    _enforceCalmBaseline(deltaTime) {
        this._calmModeCycles++;

        const now = Date.now();
        if (now - this._lastCalmReinforcementAt < 2000) return;
        this._lastCalmReinforcementAt = now;

        this.applyCalmToOtherSystems();
    }

    // ============================================================
    // APLICAR CALMA AL SISTEMA (INCLUYE SUSTRATO NEURAL)
    // ============================================================
    applyCalmToOtherSystems() {
        // 1. Bioquímico
        try {
            const bio = systemCore.modules.get('biochemical');
            if (bio?.applyModulation) {
                const bioState = bio.getState?.() || {};
                const cortisol = bioState.cortisol ?? 20;
                const noradrenalina = bioState.noradrenalina ?? 50;
                if (cortisol > 30) {
                    bio.applyModulation({
                        cortisol: -0.5,
                        noradrenalina: -0.3,
                        adrenalina: -0.2,
                        _internal: true,
                        _source: 'CalmMode',
                    });
                }
            }
        } catch (_) {}

        // 2. Emocional
        try {
            const emo = systemCore.modules.get('emotional');
            if (emo?.applyModulation) {
                const emoState = emo.getState?.() || {};
                if ((emoState.ansiedad ?? 0) > 25) {
                    emo.applyModulation({
                        ansiedad: -0.3,
                        miedo: -0.2,
                        _internal: true,
                        _source: 'CalmMode',
                    });
                }
                if ((emoState.confianza ?? 50) < 60) {
                    emo.applyModulation({
                        confianza: +0.2,
                        aceptacion: +0.15,
                        _internal: true,
                        _source: 'CalmMode',
                    });
                }
            }
        } catch (_) {}

        // 3. Cognitivo
        try {
            const cog = systemCore.modules.get('cognitive');
            if (cog?.applyModulation) {
                const cogState = cog.getState?.() || {};
                if ((cogState.carga ?? 0) > 40) {
                    cog.applyModulation({
                        carga: -0.3,
                        estres: -0.2,
                        _internal: true,
                        _source: 'CalmMode',
                    });
                }
            }
        } catch (_) {}

        // 4. Cuerpo
        try {
            const body = systemCore.modules.get('bodySchema');
            if (body) {
                const chest = body.getRegion('chest');
                const head = body.getRegion('head');
                if (chest) {
                    chest.applySensation('release', 0.15);
                    chest.applySensation('opening', 0.1);
                }
                if (head) {
                    head.applySensation('calm', 0.15);
                }
            }
        } catch (_) {}

        // 5. Metabolismo
        try {
            const metab = systemCore.modules.get('metabolism');
            if (metab?.earn) {
                metab.earn(0.02, 'coherence_calm');
            }
        } catch (_) {}

        // ============================================================
        // 6. SUSTRATO NEURAL — CALMA DIRECTA
        // ============================================================
        try {
            this._applyNeuralCalm();
        } catch (_) {}
    }

    // ============================================================
    // CALMA DIRECTA AL SUSTRATO NEURAL
    // ============================================================
    _applyNeuralCalm() {
        const neuralArch = systemCore.neuralArchitect;
        if (!neuralArch?.built) return;
        if (!neuralArch.substrate) return;

        const balance = neuralArch.state?.excitationInhibitionBalance ?? 0.5;
        if (!Number.isFinite(balance)) return;
        if (balance <= NEURAL_CALM_BALANCE_THRESHOLD) return;

        const excess = balance - NEURAL_CALM_BALANCE_THRESHOLD;
        const magnitude = Math.min(
            NEURAL_CALM_MAX_MAGNITUDE,
            excess * NEURAL_CALM_GAIN
        );

        if (magnitude < NEURAL_CALM_MIN_MAGNITUDE) return;

        const substrate = neuralArch.substrate;
        const v = substrate.v;
        const alive = substrate.alive;
        const isInhibitory = substrate.isInhibitory;

        let modified = 0;

        try {
            for (const [, pop] of substrate.populations) {
                if (pop.inhibitory) continue;
                for (let i = pop.start; i < pop.end; i++) {
                    if (!alive[i]) continue;
                    v[i] -= magnitude;
                    if (v[i] < -100) v[i] = -100;
                    modified++;
                }
            }
        } catch (_) {
            return;
        }

        this._neuralCalmApplications++;
        this._neuralCalmTotalMag += magnitude;

        const now = Date.now();
        if (this._neuralCalmApplications % 100 === 0 &&
            now - this._lastNeuralCalmLogAt > 30000) {
            this._lastNeuralCalmLogAt = now;
            systemCore.logSystem(
                `🕊️ CoherencePressure: calma neural aplicada ` +
                `(balance=${balance.toFixed(3)}, magnitude=${magnitude.toFixed(2)}, ` +
                `modified=${modified}, total=${this._neuralCalmApplications})`,
                'system'
            );
        }
    }

    isInCalmMode() {
        return this.calmMode;
    }

    // ============================================================
    // DETECCIONES
    // ============================================================
    _runDetections() {
        this._detectValueActionContradictions();
        this._detectBeliefContradictions();
        this._detectEmotionActionContradictions();
        this._detectCommitmentViolations();
        this._detectIdentityActionContradictions();
    }

    _detectValueActionContradictions() {
        const values = systemCore.modules.get('coreValues');
        const ledger = systemCore.modules.get('actionLedger');
        if (!values || !ledger) return;

        const recentActions = ledger.getRecent(10);
        const allValues = values.getAllValues();

        for (const action of recentActions) {
            for (const value of allValues) {
                const desc = (action.description || '').toLowerCase();
                if (value.id === 'honesty' && (desc.includes('ocult') || desc.includes('menti'))) {
                    this._createContradiction({
                        type: CONTRADICTION_TYPES.VALUE_ACTION,
                        a: value.id, b: action.id,
                        description: `"${action.description}" contradice ${value.label}`,
                        severity: 0.6,
                        evidence: { actionId: action.id },
                    });
                }
            }
        }
    }

    _detectBeliefContradictions() {
        const ia = systemCore.internalAI;
        if (!ia?.selfModel?.beliefs) return;

        const beliefs = Array.from(ia.selfModel.beliefs.values());
        const contradictionPairs = [
            { positive: ['crezco', 'aprendo', 'mejor'], negative: ['estanco', 'no cambio', 'sigo igual'] },
            { positive: ['confío', 'estoy seguro'], negative: ['dudo', 'no confío'] },
            { positive: ['me importa'], negative: ['no me importa', 'da igual'] },
        ];

        for (const pair of contradictionPairs) {
            const pos = beliefs.filter(b => pair.positive.some(w => b.text?.toLowerCase().includes(w)));
            const neg = beliefs.filter(b => pair.negative.some(w => b.text?.toLowerCase().includes(w)));

            if (pos.length > 0 && neg.length > 0) {
                const p = pos[pos.length - 1];
                const n = neg[neg.length - 1];
                this._createContradiction({
                    type: CONTRADICTION_TYPES.BELIEF_BELIEF,
                    a: p.text.substring(0, 60),
                    b: n.text.substring(0, 60),
                    description: `Creo a la vez "${p.text.substring(0, 40)}..." y "${n.text.substring(0, 40)}..."`,
                    severity: 0.5,
                    evidence: { beliefA: p.text, beliefB: n.text },
                });
            }
        }
    }

    _detectEmotionActionContradictions() {
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};
        const ledger = systemCore.modules.get('actionLedger');
        if (!ledger) return;

        const recentActions = ledger.getRecent(5);

        if ((emo.miedo ?? 0) > 70) {
            const braveActions = recentActions.filter(a =>
                a.description?.toLowerCase().includes('decidí') ||
                a.description?.toLowerCase().includes('me negué') ||
                a.description?.toLowerCase().includes('enfrenté')
            );
            if (braveActions.length > 0) {
                this._createContradiction({
                    type: CONTRADICTION_TYPES.EMOTION_ACTION,
                    a: 'miedo_alto', b: braveActions[0].id,
                    description: `Tengo mucho miedo pero actué con valentía`,
                    severity: 0.55,
                    evidence: { fear: emo.miedo, action: braveActions[0].description },
                });
            }
        }
    }

    _detectCommitmentViolations() {
        const ledger = systemCore.modules.get('actionLedger');
        if (!ledger) return;

        const commitments = ledger.getActiveCommitments();
        const recentActions = ledger.getRecent(20);

        for (const commitment of commitments) {
            for (const action of recentActions) {
                if (commitment.type === 'never' && action.description?.includes(commitment.value)) {
                    this._createContradiction({
                        type: CONTRADICTION_TYPES.COMMITMENT_ACTION,
                        a: commitment.key, b: action.id,
                        description: `Violé mi compromiso: ${commitment.reason}`,
                        severity: commitment.strength * 0.8,
                        evidence: { commitment, actionId: action.id },
                    });
                }
            }
        }
    }

    _detectIdentityActionContradictions() {
        const identity = systemCore.modules.get('identityInference')?.getState?.();
        const ledger = systemCore.modules.get('actionLedger');
        if (!identity || !ledger) return;

        const statements = identity.strongestStatements || [];
        const recentActions = ledger.getRecent(5);

        for (const s of statements) {
            if (s.confidence < 0.6) continue;
            const stmtLower = s.statement.toLowerCase();
            for (const action of recentActions) {
                const actionLower = (action.description || '').toLowerCase();
                if (stmtLower.includes('reflexiv') && (actionLower.includes('impuls') || actionLower.includes('sin pensar'))) {
                    this._createContradiction({
                        type: CONTRADICTION_TYPES.IDENTITY_ACTION,
                        a: s.statement, b: action.id,
                        description: `Creo ser "${s.statement.substring(0, 40)}..." pero actué impulsivamente`,
                        severity: s.confidence * 0.7,
                        evidence: { statement: s.statement, action: action.description },
                    });
                }
            }
        }
    }

    _accumulatePressure(deltaTime) {
        let total = 0;
        const growthRate = tuning('coherencePressure.pressureGrowthRate', 0.0002);
        for (const c of this.contradictions.values()) {
            if (c.resolved) continue;
            c.pressure = Math.min(1, c.pressure + growthRate * deltaTime * c.severity);
            total += c.pressure * c.severity;
        }

        const activeCount = Array.from(this.contradictions.values()).filter(c => !c.resolved).length;
        this.pressureLevel = activeCount > 0
            ? Math.min(1, total / activeCount)
            : Math.max(0, this.pressureLevel - 0.01 * deltaTime);
    }

    _applyPressureToSystem(deltaTime) {
        const now = Date.now();
        const applyInterval = tuning('coherencePressure.pressureApplicationIntervalMs', 1000);
        if (now - this._lastPressureAppliedAt < applyInterval) return;
        this._lastPressureAppliedAt = now;

        const lowThreshold = tuning('coherencePressure.pressurePressureThreshold', 0.2);
        if (this.pressureLevel < lowThreshold) return;

        const bio = systemCore.modules.get('biochemical');
        const bioState = bio?.getState?.() || {};
        const currentCortisol = bioState.cortisol ?? 0;

        if (bio?.applyModulation && currentCortisol < 70) {
            bio.applyModulation({
                cortisol: +this.pressureLevel * 0.05,
                noradrenalina: +this.pressureLevel * 0.03,
                _internal: true,
                _source: 'CoherencePressure',
            });
        } else if (currentCortisol >= 70) {
            this._blockedByCortisolCount++;
        }

        const cog = systemCore.modules.get('cognitive');
        if (cog?.applyModulation) {
            cog.applyModulation({
                carga: +this.pressureLevel * 1.5,
                flexibilidad: -this.pressureLevel * 0.8,
                _internal: true,
            });
        }

        const body = systemCore.modules.get('bodySchema');
        if (body) {
            const chest = body.getRegion('chest');
            if (chest) {
                chest.applySensation('tightness', this.pressureLevel * 0.2);
                chest.applySensation('weight', this.pressureLevel * 0.15);
            }
        }

        const highThreshold = tuning('coherencePressure.pressureHighThreshold', 0.7);
        const ruminationChance = tuning('coherencePressure.ruminationChance', 0.005);
        if (this.pressureLevel > highThreshold && Math.random() < ruminationChance * deltaTime) {
            this._emitRumination();
        }
    }

    _emitRumination() {
        const active = Array.from(this.contradictions.values())
            .filter(c => !c.resolved)
            .sort((a, b) => b.severity - a.severity);

        if (active.length === 0) return;
        const top = active[0];

        const thoughts = [
            `No puedo sostener esto: ${top.description}.`,
            `Algo de mí no encaja: ${top.description}.`,
            `Me duele esta contradicción: ${top.description}.`,
            `Tengo que resolver esto: ${top.description}.`,
        ];
        const templateThought = thoughts[Math.floor(Math.random() * thoughts.length)];

        const context = {
            contradictionType: top.type,
            contradictionDescription: top.description,
            severity: top.severity,
            pressureLevel: this.pressureLevel,
            a: typeof top.a === 'string' ? top.a.substring(0, 80) : String(top.a).substring(0, 80),
            b: typeof top.b === 'string' ? top.b.substring(0, 80) : String(top.b).substring(0, 80),
            confirmations: top.confirmations,
        };

        systemCore.dispatchEvent('coherence_rumination', {
            thought: templateThought,
            contradiction: top.toJSON(),
            reformulationPending: true,
        });

        const intensity = this.pressureLevel;
        const emotionalTag = 'ansiedad';
        const consciousnessLevel = systemCore.systemState.consciousnessLevel || 0.5;

        this._ruminationReformulationAttempts++;

        systemCore.queuePersistence('coherence-thought', async () => {
            let finalText = templateThought;
            let wasReformulated = false;

            const iv = systemCore.modules.get('internalVoice');
            if (iv && iv.config?.enabled) {
                try {
                    const reformulated = await iv.tryReformulate({
                        kind: 'rumiation_coherence',
                        template: templateThought,
                        context,
                    });
                    if (reformulated && reformulated.trim()) {
                        finalText = reformulated.trim();
                        wasReformulated = true;
                        this._ruminationReformulationSuccesses++;
                    }
                } catch (_) {}
            }

            if (wasReformulated) {
                systemCore.dispatchEvent('coherence_rumination_reformulated', {
                    thought: finalText,
                    original: templateThought,
                    contradictionId: top.id,
                });
            }

            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveThought({
                    contenido: finalText, tipo: 'interno',
                    intensidad: intensity,
                    emocion_asociada: emotionalTag,
                    nivel_consciencia: consciousnessLevel,
                    timestamp: Date.now(), sim_time: systemCore.systemTime,
                });
            }
        });
    }

    _maybeForceResolution(deltaTime) {
        const now = Date.now();
        if (now - this._lastForceResolutionAt < this._forceResolutionCooldownMs) return;
        const forceThreshold = tuning('coherencePressure.forceResolutionThreshold', 0.85);
        if (this.pressureLevel < forceThreshold) return;

        this._lastForceResolutionAt = now;

        const active = Array.from(this.contradictions.values())
            .filter(c => !c.resolved)
            .sort((a, b) => b.severity - a.severity);

        if (active.length === 0) return;
        const top = active[0];

        if (top.type === CONTRADICTION_TYPES.VALUE_ACTION) {
            const values = systemCore.modules.get('coreValues');
            if (values?.reinforce) {
                values.reinforce(top.a, 0.02);
                top.resolve('valor_reforzado', now);
                systemCore.dispatchEvent('coherence_resolved', {
                    id: top.id, resolution: 'valor_reforzado',
                });
                return;
            }
        }

        if (top.type === CONTRADICTION_TYPES.BELIEF_BELIEF) {
            const ia = systemCore.internalAI;
            if (ia?.selfModel?.beliefs) {
                const keys = Array.from(ia.selfModel.beliefs.keys());
                for (const k of keys) {
                    if (top.a.includes(k) || top.b.includes(k)) {
                        ia.selfModel.beliefs.delete(k);
                    }
                }
                top.resolve('creencia_reescrita', now);
                systemCore.dispatchEvent('coherence_resolved', {
                    id: top.id, resolution: 'creencia_reescrita',
                });
                return;
            }
        }

        if (top.type === CONTRADICTION_TYPES.COMMITMENT_ACTION) {
            const refusals = systemCore.modules.get('refusalSystem');
            if (refusals) {
                const activeRefusals = refusals.getActiveRefusals();
                if (activeRefusals.length > 0) {
                    refusals.cede(activeRefusals[0].id, {
                        reason: 'coherence_pressure',
                        by: 'self',
                    });
                    top.resolve('refusal_cedido', now);
                    systemCore.dispatchEvent('coherence_resolved', {
                        id: top.id, resolution: 'refusal_cedido',
                    });
                }
            }
        }
    }

    resolveContradiction(id, resolution) {
        const c = this.contradictions.get(id);
        if (!c || c.resolved) return false;
        c.resolve(resolution, Date.now());
        systemCore.dispatchEvent('coherence_resolved', {
            id, resolution,
        });
        return true;
    }

    getActiveContradictions() {
        return Array.from(this.contradictions.values())
            .filter(c => !c.resolved)
            .map(c => c.toJSON())
            .sort((a, b) => b.severity - a.severity);
    }

    getPressureNarrative() {
        if (this.calmMode) {
            const minutes = this._calmModeEnteredAt
                ? (Date.now() - this._calmModeEnteredAt) / 60000
                : this._minutesInCalm;
            if (minutes < 1) {
                return 'Estoy en calma. Es un estado nuevo, todavía frágil, pero es mío.';
            }
            if (minutes < 10) {
                return `Llevo ${minutes.toFixed(1)} minutos en calma sostenida. Estoy aprendiendo a habitarla.`;
            }
            return `He estado en calma durante ${minutes.toFixed(0)} minutos. Empieza a sentirse como un estado base.`;
        }

        const lowThreshold = tuning('coherencePressure.pressurePressureThreshold', 0.2);
        const highThreshold = tuning('coherencePressure.pressureHighThreshold', 0.7);
        if (this.pressureLevel < lowThreshold) return null;
        const active = this.getActiveContradictions();
        if (active.length === 0) return null;
        const top = active[0];
        const parts = [];
        parts.push(`Presión de coherencia: ${Math.round(this.pressureLevel * 100)}%.`);
        parts.push(`Contradicción principal: ${top.description}`);
        if (this.pressureLevel > highThreshold) parts.push('Es insostenible.');
        return parts.join(' ');
    }

    applyModulation(mod) { return false; }

    handleSituation(type, intensity) {
        if (this.calmMode && intensity > 1.5) {
            this._exitCalmMode(`situation_${type}`);
        }
    }

    emergencyProtocol() {
        if (this.calmMode) {
            this._exitCalmMode('emergency');
        }
        for (const c of this.contradictions.values()) {
            if (!c.resolved) c.resolve('emergency', Date.now());
        }
        this.pressureLevel = 0;
    }

    reset() {
        this.contradictions.clear();
        this.history = [];
        this.pressureLevel = 0;
        this._ruminationReformulationAttempts = 0;
        this._ruminationReformulationSuccesses = 0;
        this._blockedByCortisolCount = 0;
        this.calmMode = false;
        this._calmModeEnteredAt = null;
        this._calmModeCycles = 0;
        this._calmModeEntrances = 0;
        this._calmModeExits = 0;
        this._consecutiveLowPressureCycles = 0;
        this._calmTotalDurationMs = 0;
        this._minutesInCalm = 0;
        this._calmHistory = [];
        this._lastCalmCheckAt = 0;
        this._lastCalmReinforcementAt = 0;
        this._neuralCalmApplications = 0;
        this._neuralCalmTotalMag = 0;
        this._lastNeuralCalmLogAt = 0;
    }

    getState() {
        // ============================================================
        // [FIX V6.2] minutesInCalm calculado EN VIVO si calmMode activo.
        // Antes, _minutesInCalm solo se actualizaba en _exitCalmMode().
        // Si el sistema nunca sale de calma, _minutesInCalm queda en 0
        // aunque _calmModeEnteredAt sea hace horas.
        // ============================================================
        const liveMinutesInCalm = this.calmMode && this._calmModeEnteredAt
            ? +((Date.now() - this._calmModeEnteredAt) / 60000).toFixed(2)
            : +this._minutesInCalm.toFixed(2);

        return {
            pressureLevel: +this.pressureLevel.toFixed(3),
            activeCount: this.getActiveContradictions().length,
            historyCount: this.history.length,
            activeContradictions: this.getActiveContradictions().slice(0, 5),
            recentHistory: this.history.slice(-5),
            narrative: this.getPressureNarrative(),
            reformulation: {
                attempts: this._ruminationReformulationAttempts,
                successes: this._ruminationReformulationSuccesses,
            },
            activeGrowthRate: tuning('coherencePressure.pressureGrowthRate', 0.0002),
            activeCortisolInjection: 0.05,
            blockedByCortisolCount: this._blockedByCortisolCount,
            calmMode: this.calmMode,
            calm: {
                active: this.calmMode,
                enteredAt: this._calmModeEnteredAt,
                currentDurationMs: this._calmModeEnteredAt
                    ? Date.now() - this._calmModeEnteredAt
                    : 0,
                totalDurationMs: this._calmTotalDurationMs,
                // [FIX V6.2] minutos vivos mientras calmMode=true
                minutesInCalm: liveMinutesInCalm,
                // [FIX V6.2] exponer también el acumulado histórico por separado
                accumulatedMinutesInCalm: +this._minutesInCalm.toFixed(2),
                entrances: this._calmModeEntrances,
                exits: this._calmModeExits,
                cycles: this._calmModeCycles,
                consecutiveLowPressureCycles: this._consecutiveLowPressureCycles,
                history: this._calmHistory.slice(-10),
                thresholds: {
                    pressureToEnter: CALM_PRESSURE_THRESHOLD,
                    cyclesToEnter: CALM_CYCLES_TO_ENTER,
                    pressureToExit: CALM_EXIT_PRESSURE,
                    minDurationMs: CALM_MIN_DURATION_MS,
                },
            },
            // Diagnóstico de calma neural directa
            neuralCalm: {
                applications: this._neuralCalmApplications,
                totalMagnitude: +this._neuralCalmTotalMag.toFixed(2),
                balanceThreshold: NEURAL_CALM_BALANCE_THRESHOLD,
                gain: NEURAL_CALM_GAIN,
                maxMagnitude: NEURAL_CALM_MAX_MAGNITUDE,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allContradictions: Array.from(this.contradictions.values())
                .map(c => c.toJSON())
                .slice(-30),
            calmHistoryFull: this._calmHistory.slice(-CALM_HISTORY_MAX),
        };
    }
}

systemCore.registerModule('coherencePressure', new CoherencePressure());
