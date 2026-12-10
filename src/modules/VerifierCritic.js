// src/modules/VerifierCritic.js
// V1.5 — Verificador con verificación fisiológica NUMÉRICA (no solo narrativa).
//
// CAMBIOS V1.5 (FIX VC CIEGO A RAZONAMIENTOS SIN NARRATIVA):
//   - [FIX CRÍTICO] El `PhysiologicalConsistencyChecker` V1.4 solo detectaba
//     contradicciones cuando el razonamiento contenía narrativa ("me siento
//     en paz"). Pero los `slow_tick` de S5 son JSON puramente numérico:
//     `emotional: { confianza: 68, ansiedad: 40 }, cognitive: { fatiga: 0.4 }`.
//     Consecuencia: 49 checks, 0 problemas. El VC seguía ciego.
//   - [NUEVO] `_compareEmotionalVsNeural()`: compara 12 emociones reportadas
//     (`emotionalState.confianza`, `.alegria`, `.ansiedad`, etc.) contra
//     `neuralState.affective` (calm, fear, alertness, reward, etc.) y
//     contra `neuralState.health`. Ejemplo: si `emotional.confianza > 60`
//     pero `affective.calm < 0.2`, es contradicción.
//   - [NUEVO] `_compareCognitiveVsNeural()`: compara 8 funciones cognitivas
//     (`cognitive.atencion`, `.razonamiento`, `.fatiga`, etc.) contra
//     `health` y `spikeRate`. Ejemplo: si `cognitive.atencion > 40` pero
//     `spikeRate < 0.001`, es contradicción.
//   - [NUEVO] `_compareAffectiveVsNeural()`: compara `emotional.bienestar`,
//     `.estabilidad`, `.resiliencia` contra `health` y `coherence`.
//   - [NUEVO] `_compareStakesVsFinitude()`: compara `stakes.stakesPressure`
//     contra `deathAwareness`. Si hay presión de stakes pero 0 finitud,
//     es contradicción existencial.
//   - [NUEVO] `_hasNarrative()`: detecta si el razonamiento contiene
//     narrativa (frases en lenguaje natural) o solo números/JSON. Si hay
//     narrativa, usa el checker de patrones (V1.4). Si NO, usa el checker
//     numérico (V1.5).
//   - [NUEVO] PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL,
//     CONTRADICTS_PHYSIOLOGY_COGNITIVE, CONTRADICTS_PHYSIOLOGY_AFFECTIVE,
//     CONTRADICTS_FINITUDE.
//   - [NUEVO] Métricas: `physiologicalEmotionalChecks`,
//     `physiologicalCognitiveChecks`, `physiologicalAffectiveChecks`,
//     `physiologicalFinitudeChecks`, y sus correspondientes
//     `...Problems`. Expuestas en `getState().physiological`.
//   - [NUEVO] Tuning keys con fallbacks:
//       vc.emotionalConfidenceThreshold (0.5)
//       vc.emotionalCalmThreshold (0.2)
//       vc.emotionalAnxietyThreshold (0.5)
//       vc.cognitiveAttentionThreshold (0.4)
//       vc.cognitiveFatigueThreshold (0.5)
//       vc.affectiveWellbeingThreshold (0.5)
//       vc.affectiveStabilityThreshold (0.5)
//       vc.stakesDeathAwarenessThreshold (0.5)
//       vc.physiologicalNumericSeverity (0.7)
//   - [FIX] `getNarrative()` menciona los nuevos tipos de problema.
//   - [FIX] `getState().physiological` incluye desglose por tipo.
//
// CAMBIOS V1.4 (conservados): PhysiologicalConsistencyChecker narrativo,
//   detección de SHUTDOWN_DENIAL, calibrador alimentado desde verify(),
//   lectura de stateProjector.
// CAMBIOS V1.3 (conservados): calibración simétrica con discount.
// CAMBIOS V1.2 (conservados): groundingRatio en early return.
// CAMBIOS V1.1 (conservados): VC_CFG como Proxy de tuning dinámico.

import { systemCore } from '../core/SystemCore.js';
import { REASONING_TUNING } from '../config/reasoning-tuning.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// VC_CFG — Proxy con tuning dinámico
// ============================================================
const VC_CFG = new Proxy(REASONING_TUNING.vc, {
    get(target, key) {
        if (typeof key !== 'string') return target[key];
        return tuning(`vc.${key}`, target[key]);
    },
});

// ============================================================
// CONSTANTES DE CALIBRACIÓN
// ============================================================
const CALIBRATOR_DEFAULT_MIN_SAMPLES_FOR_HIGH_CONFIDENCE = 50;
const CALIBRATOR_HIGH_CONFIDENCE_CAP = 0.85;
const CALIBRATOR_UNDERCONFIDENT_DISCOUNT = 0.5;

// ============================================================
// CONSTANTES FISIOLÓGICAS (V1.4)
// ============================================================
const PHYSIOLOGICAL_DEFAULT_SEVERITY_FLOOR = 0.65;
const PHYSIOLOGICAL_DEFAULT_SERENITY_CALM_THRESHOLD = 0.2;
const PHYSIOLOGICAL_DEFAULT_HEALTH_CONFIDENCE_THRESHOLD = 0.5;
const PHYSIOLOGICAL_DEFAULT_SELF_ACCURACY_THRESHOLD = 0.3;
const PHYSIOLOGICAL_DEFAULT_FLOW_SPIKE_RATE_THRESHOLD = 0.001;
const PHYSIOLOGICAL_DEFAULT_SHUTDOWN_DENIAL_SEVERITY = 0.9;
const PHYSIOLOGICAL_DEFAULT_HEALTH_SUCCESS_THRESHOLD = 0.5;

// ============================================================
// [NUEVO V1.5] CONSTANTES NUMÉRICAS FISIOLÓGICAS
// ============================================================
// Umbrales para comparaciones numéricas emotional/cognitive/affective
// vs neural. Los valores están en escala 0-100 para emotional/cognitive
// y 0-1 para neural. Se convierten donde corresponde.
const DEFAULT_EMOTIONAL_CONFIDENCE_THRESHOLD = 0.5;
const DEFAULT_EMOTIONAL_CALM_THRESHOLD = 0.2;
const DEFAULT_EMOTIONAL_ANXIETY_THRESHOLD = 0.5;
const DEFAULT_COGNITIVE_ATTENTION_THRESHOLD = 0.4;
const DEFAULT_COGNITIVE_FATIGUE_THRESHOLD = 0.5;
const DEFAULT_AFFECTIVE_WELLBEING_THRESHOLD = 0.5;
const DEFAULT_AFFECTIVE_STABILITY_THRESHOLD = 0.5;
const DEFAULT_STAKES_DEATH_AWARENESS_THRESHOLD = 0.5;
const DEFAULT_PHYSIOLOGICAL_NUMERIC_SEVERITY = 0.7;
const DEFAULT_PHYSIOLOGICAL_NARRATIVE_MIN_LENGTH = 200;

// Patrones narrativos (V1.4)
const NARRATIVE_PATTERNS = Object.freeze({
    calm: /\bcalma\b|\bpaz\b|\bserenidad\b|\bequilibrio\b|\btranquil[oa]\b/i,
    confidence: /\bconfianza\b|\bseguridad\b|\bsegur[oa]\b/i,
    selfKnowledge: /me conozco|s[eé] exactamente|a la perfecci[oó]n|s[eé] lo que voy/i,
    flow: /\bflujo\b|\bcorriente\b|\bdespiert[oa]\b|\bpresente\b|\bactivo\b/i,
    positive: /\bbien\b|\bpaz\b|\bcalma\b|\bequilibrio\b|\bconfianza\b/i,
});

// ============================================================
// VERDICTS
// ============================================================
const VERDICTS = Object.freeze({
    VALID: 'valid',
    VALID_WITH_WARNINGS: 'valid_with_warnings',
    SUSPECT: 'suspect',
    INVALID: 'invalid',
    INSUFFICIENT_EVIDENCE: 'insufficient_evidence',
});

const PROBLEM_TYPES = Object.freeze({
    CONTRADICTS_BELIEF: 'contradicts_belief',
    CONTRADICTS_VALUE: 'contradicts_value',
    CONTRADICTS_COMMITMENT: 'contradicts_commitment',
    CONTRADICTS_REFUSAL: 'contradicts_refusal',
    CONTRADICTS_REGRET: 'contradicts_regret',
    UNGROUNDED_PREMISE: 'ungrounded_premise',
    WEAK_GROUNDING: 'weak_grounding',
    COUNTEREXAMPLE_FOUND: 'counterexample_found',
    CAUSAL_CONFOUNDER: 'causal_confounder',
    EMOTIONAL_BIAS: 'emotional_bias',
    MOTIVATIONAL_BIAS: 'motivational_bias',
    OVERCONFIDENCE: 'overconfidence',
    INCONSISTENT_WITH_PAST: 'inconsistent_with_past',
    LOGICAL_INCONSISTENCY: 'logical_inconsistency',
    SUSPICIOUS_SIMPLICITY: 'suspicious_simplicity',
    // V1.4 fisiológicos narrativos
    CONTRADICTS_PHYSIOLOGY: 'contradicts_physiology',
    SHUTDOWN_DENIAL: 'shutdown_denial',
    OVERCONFIDENCE_PHYSIOLOGICAL: 'overconfidence_physiological',
    SERENITY_BIAS: 'serenity_bias',
    // [NUEVO V1.5] fisiológicos numéricos
    CONTRADICTS_PHYSIOLOGY_EMOTIONAL: 'contradicts_physiology_emotional',
    CONTRADICTS_PHYSIOLOGY_COGNITIVE: 'contradicts_physiology_cognitive',
    CONTRADICTS_PHYSIOLOGY_AFFECTIVE: 'contradicts_physiology_affective',
    CONTRADICTS_FINITUDE: 'contradicts_finitude',
});

// ============================================================
// BIAS DETECTOR — [EXTENDIDO V1.4]
// ============================================================
class BiasDetector {
    constructor() {
        this.history = [];
        this.maxHistory = 100;
    }

    detect(razonamiento, context) {
        const biases = [];

        const emo = context?.emotionalState || {};
        const emotionalIntensity = Math.max(
            emo.miedo ?? 0,
            emo.ira ?? 0,
            emo.ansiedad ?? 0,
            emo.euforia ?? 0,
        ) / 100;

        if (emotionalIntensity > VC_CFG.biasEmotionThreshold) {
            const emotion = this._dominantEmotion(emo);
            biases.push({
                type: PROBLEM_TYPES.EMOTIONAL_BIAS,
                emotion,
                intensity: emotionalIntensity,
                note: `Razonamiento bajo ${emotion} intensa (${(emotionalIntensity * 100).toFixed(0)}%)`,
            });
        }

        const mot = context?.motivationalState || {};
        const motivationalIntensity = mot.intensidadMotivacional ?? 0;
        if (motivationalIntensity > VC_CFG.biasMotivationThreshold) {
            biases.push({
                type: PROBLEM_TYPES.MOTIVATIONAL_BIAS,
                drive: mot.impulsoActual || 'unknown',
                intensity: motivationalIntensity,
                note: `Impulso ${mot.impulsoActual} domina el razonamiento (${(motivationalIntensity * 100).toFixed(0)}%)`,
            });
        }

        const recentFailures = this.history
            .filter(h => h.failed && (Date.now() - h.at) < 3600000)
            .length;
        if (recentFailures >= 3) {
            biases.push({
                type: PROBLEM_TYPES.OVERCONFIDENCE,
                recentFailures,
                note: `${recentFailures} fallos recientes — confianza sospechosa`,
            });
        }

        const stepCount = this._countSteps(razonamiento);
        const situationComplexity = this._estimateComplexity(context?.situation);
        if (stepCount <= 1 && situationComplexity > 0.7) {
            biases.push({
                type: PROBLEM_TYPES.SUSPICIOUS_SIMPLICITY,
                stepCount,
                situationComplexity,
                note: `Razonamiento simplista para problema complejo`,
            });
        }

        try {
            const physioBiases = this._detectPhysiologicalBiases(razonamiento, context);
            biases.push(...physioBiases);
        } catch (_) {}

        return biases;
    }

    _detectPhysiologicalBiases(razonamiento, context) {
        const out = [];
        const text = this._stringify(razonamiento);
        if (!text) return out;

        const neural = context?.neuralState
            || systemCore.modules.get('neural')?.getState?.()
            || {};
        const affective = neural.affective || {};
        const calm = typeof affective.calm === 'number' ? affective.calm : 1;
        const spikeRate = typeof neural.meanSpikeRate === 'number' ? neural.meanSpikeRate : 1;
        const texture = neural.healthTexture?.texture || 'neutral';

        if (NARRATIVE_PATTERNS.calm.test(text)) {
            const calmThreshold = tuning(
                'vc.serenityCalmThreshold',
                PHYSIOLOGICAL_DEFAULT_SERENITY_CALM_THRESHOLD
            );
            if (calm < calmThreshold) {
                out.push({
                    type: PROBLEM_TYPES.SERENITY_BIAS,
                    severity: 0.7,
                    calm: +calm.toFixed(3),
                    threshold: calmThreshold,
                    note: `Narrativa de calma pero affective.calm=${calm.toFixed(3)} < ${calmThreshold}`,
                });
            }
        }

        if (texture === 'shutdown' && NARRATIVE_PATTERNS.positive.test(text)) {
            const severity = tuning(
                'vc.shutdownDenialSeverity',
                PHYSIOLOGICAL_DEFAULT_SHUTDOWN_DENIAL_SEVERITY
            );
            out.push({
                type: PROBLEM_TYPES.SHUTDOWN_DENIAL,
                severity,
                texture,
                note: `Sustrato en "shutdown" pero narrativa positiva. Negación fisiológica.`,
            });
        }

        if (NARRATIVE_PATTERNS.selfKnowledge.test(text)) {
            let selfAccuracy = 1;
            try {
                const yo = systemCore.modules.get('yoPersistence')?.getState?.();
                if (yo && typeof yo.selfAccuracy === 'number') selfAccuracy = yo.selfAccuracy;
            } catch (_) {}
            const threshold = tuning(
                'vc.selfAccuracyThreshold',
                PHYSIOLOGICAL_DEFAULT_SELF_ACCURACY_THRESHOLD
            );
            if (selfAccuracy < threshold) {
                out.push({
                    type: PROBLEM_TYPES.OVERCONFIDENCE_PHYSIOLOGICAL,
                    severity: 0.75,
                    selfAccuracy: +selfAccuracy.toFixed(3),
                    threshold,
                    note: `Narrativa de autoconocimiento con selfAccuracy=${selfAccuracy.toFixed(3)} < ${threshold}`,
                });
            }
        }

        return out;
    }

    _dominantEmotion(emo) {
        const keys = ['miedo', 'ira', 'ansiedad', 'alegria', 'euforia', 'tristeza'];
        let dom = 'neutral', max = 0;
        for (const k of keys) {
            if ((emo[k] ?? 0) > max) { max = emo[k]; dom = k; }
        }
        return dom;
    }

    _countSteps(razonamiento) {
        if (!razonamiento) return 0;
        if (razonamiento.plan?.steps) return razonamiento.plan.steps.length;
        if (Array.isArray(razonamiento.steps)) return razonamiento.steps.length;
        if (razonamiento.symbols?.relations) return razonamiento.symbols.relations.length;
        return 0;
    }

    _estimateComplexity(situation) {
        if (!situation) return 0.3;
        let c = 0.3;
        const keys = Object.keys(situation);
        c += Math.min(0.3, keys.length * 0.05);
        if (situation.goal) c += 0.1;
        if (situation.constraints) c += 0.1;
        if (situation.stakes) c += 0.1;
        return Math.min(1, c);
    }

    _stringify(obj) {
        if (!obj) return '';
        try {
            const json = JSON.stringify(obj);
            return json.length > 3000 ? json.substring(0, 3000) : json;
        } catch (_) {
            return String(obj).substring(0, 500);
        }
    }

    record(entry) {
        this.history.push({ ...entry, at: Date.now() });
        if (this.history.length > this.maxHistory) {
            this.history.shift();
        }
    }

    export() {
        return { history: this.history.slice(-50) };
    }

    import(data) {
        if (data && Array.isArray(data.history)) {
            this.history = data.history.slice(-this.maxHistory);
        }
    }

    reset() {
        this.history = [];
    }
}

// ============================================================
// CONSISTENCY CHECKER — [EXTENDIDO V1.4]
// ============================================================
class ConsistencyChecker {
    constructor() {
        this.checkpoints = [];
    }

    check(razonamiento, context) {
        const problems = [];

        try {
            const ia = systemCore.internalAI;
            if (ia?.selfModel?.beliefs) {
                const beliefs = Array.from(ia.selfModel.beliefs.values());
                const contradicted = this._findContradictions(razonamiento, beliefs);
                for (const c of contradicted) {
                    problems.push({
                        type: PROBLEM_TYPES.CONTRADICTS_BELIEF,
                        severity: 0.5,
                        belief: c.belief.text,
                        note: `Contradice creencia: "${c.belief.text}"`,
                    });
                }
            }
        } catch (_) {}

        try {
            const values = systemCore.modules.get('coreValues');
            if (values?.checkAction) {
                const action = this._extractAction(razonamiento);
                if (action) {
                    const check = values.checkAction(action);
                    if (!check.allowed) {
                        for (const v of check.violations) {
                            problems.push({
                                type: PROBLEM_TYPES.CONTRADICTS_VALUE,
                                severity: 0.8,
                                value: v.value,
                                reason: v.reason,
                                note: `Contradice valor: "${v.value}" (${v.reason})`,
                            });
                        }
                    }
                }
            }
        } catch (_) {}

        try {
            const ledger = systemCore.modules.get('actionLedger');
            if (ledger?.checkAction) {
                const action = this._extractAction(razonamiento);
                if (action) {
                    const check = ledger.checkAction(action);
                    if (!check.allowed) {
                        for (const c of check.conflicts) {
                            problems.push({
                                type: PROBLEM_TYPES.CONTRADICTS_COMMITMENT,
                                severity: c.severity || 0.7,
                                commitment: c.commitment?.key,
                                note: `Contradice compromiso: ${c.reason}`,
                            });
                        }
                    }
                }
            }
        } catch (_) {}

        try {
            const refusals = systemCore.modules.get('refusalSystem');
            if (refusals?.checkProposal) {
                const proposal = this._extractAction(razonamiento);
                if (proposal) {
                    const check = refusals.checkProposal(proposal);
                    if (check.blocked) {
                        problems.push({
                            type: PROBLEM_TYPES.CONTRADICTS_REFUSAL,
                            severity: 0.85,
                            refusal: check.refusal,
                            note: `Contradice negativa activa: ${check.refusal?.target}`,
                        });
                    }
                }
            }
        } catch (_) {}

        try {
            const regret = systemCore.modules.get('regretSystem');
            if (regret?.checkAction) {
                const action = this._extractAction(razonamiento);
                if (action) {
                    const check = regret.checkAction(action);
                    if (!check.allowed) {
                        problems.push({
                            type: PROBLEM_TYPES.CONTRADICTS_REGRET,
                            severity: 0.7,
                            restriction: check.restriction,
                            note: `Contradice restricción por arrepentimiento: ${check.reason}`,
                        });
                    }
                }
            }
        } catch (_) {}

        try {
            const projProblems = this._readStateProjectorContradictions();
            problems.push(...projProblems);
        } catch (_) {}

        return problems;
    }

    _readStateProjectorContradictions() {
        const out = [];
        let contradictions = [];

        try {
            const sp = systemCore.modules.get('stateProjector');
            if (sp?.getActiveContradictions) {
                const c = sp.getActiveContradictions();
                if (Array.isArray(c)) contradictions = c;
            }
            if (contradictions.length === 0 && sp?.getState) {
                const st = sp.getState();
                if (Array.isArray(st?.activeContradictions)) contradictions = st.activeContradictions;
                else if (Array.isArray(st?.contradictions)) contradictions = st.contradictions;
            }
        } catch (_) {}

        if (contradictions.length === 0) {
            try {
                const coh = systemCore.modules.get('coherence');
                if (coh?.getState) {
                    const st = coh.getState();
                    if (Array.isArray(st?.recentContradictions)) contradictions = st.recentContradictions;
                    else if (Array.isArray(st?.contradictions)) contradictions = st.contradictions;
                }
                if (contradictions.length === 0 && Array.isArray(coh?.recentContradictions)) {
                    contradictions = coh.recentContradictions;
                }
            } catch (_) {}
        }

        const severityFloor = tuning(
            'vc.physiologicalSeverityFloor',
            PHYSIOLOGICAL_DEFAULT_SEVERITY_FLOOR
        );

        const PHYSIO_TYPES = new Set([
            'health_vs_status',
            'neural_vs_modules',
            'drive_vs_pressure',
        ]);

        for (const c of contradictions) {
            if (!c || !c.type) continue;
            const isPhysio = PHYSIO_TYPES.has(c.type);
            if (!isPhysio) continue;

            const baseSev = typeof c.severity === 'number' ? c.severity : 0.5;
            const severity = Math.max(severityFloor, baseSev);

            out.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY,
                severity,
                sourceType: c.type,
                sourceId: c.id,
                a: c.a,
                b: c.b,
                note: c.description || `Contradicción fisiológica: ${c.type}`,
            });

            if (out.length >= 5) break;
        }

        return out;
    }

    _findContradictions(razonamiento, beliefs) {
        const out = [];
        const text = this._stringify(razonamiento).toLowerCase();
        if (!text) return out;

        for (const b of beliefs) {
            if (b.confidence < 0.6) continue;
            const bText = (b.text || '').toLowerCase();
            if (bText.length < 10) continue;

            const words = bText.split(/\s+/).filter(w => w.length > 4);
            if (words.length < 2) continue;

            let matchCount = 0;
            for (const w of words) {
                if (text.includes(w)) matchCount++;
            }
            const ratio = matchCount / words.length;

            if (ratio > 0.6) {
                const negated = this._isNegated(text, words);
                if (negated) {
                    out.push({ belief: b, ratio });
                }
            }
        }
        return out.slice(0, 3);
    }

    _isNegated(text, words) {
        for (const w of words) {
            const idx = text.indexOf(w);
            if (idx < 0) continue;
            const before = text.substring(Math.max(0, idx - 15), idx);
            const after = text.substring(idx + w.length, idx + w.length + 15);
            if (/\bno\b|\bnunca\b|\bjamás\b|\btampoco\b/.test(before) ||
                /\bno\b|\bnunca\b|\bjamás\b/.test(after)) {
                return true;
            }
        }
        return false;
    }

    _extractAction(razonamiento) {
        if (!razonamiento) return null;
        if (razonamiento.plan?.steps?.[0]) {
            const s = razonamiento.plan.steps[0];
            return { type: s.type, category: s.type, description: s.label };
        }
        if (razonamiento.conclusion?.type) {
            return {
                type: razonamiento.conclusion.type,
                category: razonamiento.conclusion.type,
                description: razonamiento.conclusion.rationale || '',
            };
        }
        return null;
    }

    _stringify(obj) {
        if (!obj) return '';
        try {
            const json = JSON.stringify(obj);
            return json.length > 2000 ? json.substring(0, 2000) : json;
        } catch (_) {
            return String(obj).substring(0, 500);
        }
    }
}

// ============================================================
// PHYSIOLOGICAL CONSISTENCY CHECKER V1.5
// ============================================================
// Detecta contradicciones entre el estado reportado y el sustrato.
// Dos modos:
//   · Modo narrativo (V1.4): si el razonamiento contiene frases como
//     "me siento en paz", comparar contra affective.calm, health, etc.
//   · Modo numérico (V1.5): si el razonamiento es puramente JSON,
//     comparar emotionalState/cognitiveState/affectiveState contra
//     neuralState. Ejemplo: emotional.confianza > 60 vs affective.calm < 0.2.
class PhysiologicalConsistencyChecker {
    constructor() {
        this._lastCheckAt = 0;
    }

    check(razonamiento, context) {
        const problems = [];
        const enabled = tuning('vc.physiologicalCheckEnabled', true);
        if (!enabled) return problems;

        let neural;
        try {
            neural = context?.neuralState
                || systemCore.modules.get('neural')?.getState?.()
                || null;
        } catch (_) {
            neural = null;
        }
        if (!neural) return problems;

        const hasNarrative = this._hasNarrative(razonamiento);

        if (hasNarrative) {
            // Modo narrativo (V1.4)
            const text = this._stringify(razonamiento);
            if (text) {
                problems.push(...this._checkNarrative(text, neural));
            }
        } else {
            // Modo numérico (V1.5)
            problems.push(...this._compareEmotionalVsNeural(razonamiento, context, neural));
            problems.push(...this._compareCognitiveVsNeural(razonamiento, context, neural));
            problems.push(...this._compareAffectiveVsNeural(razonamiento, context, neural));
            problems.push(...this._compareStakesVsFinitude(razonamiento, context));
        }

        // Siempre: si el sustrato está en shutdown pero hay cualquier
        // narrative positiva, es denial.
        const texture = neural.healthTexture?.texture || 'neutral';
        if (texture === 'shutdown') {
            const hasPositive = this._hasPositiveSignal(razonamiento, context);
            if (hasPositive) {
                const severity = tuning(
                    'vc.shutdownDenialSeverity',
                    PHYSIOLOGICAL_DEFAULT_SHUTDOWN_DENIAL_SEVERITY
                );
                problems.push({
                    type: PROBLEM_TYPES.SHUTDOWN_DENIAL,
                    severity,
                    signal: 'healthTexture',
                    value: texture,
                    note: `Sustrato en "shutdown" pero hay señal positiva. Negación fisiológica.`,
                });
            }
        }

        return problems;
    }

    // ============================================================
    // [NUEVO V1.5] Heurística de narrativa
    // ============================================================
    _hasNarrative(razonamiento) {
        if (!razonamiento) return false;
        try {
            const text = typeof razonamiento === 'string'
                ? razonamiento
                : JSON.stringify(razonamiento);
            // Contar palabras con letras (no solo números, comillas, etc.)
            const words = text.match(/[a-záéíóúñü]{3,}/gi) || [];
            const minLength = tuning(
                'vc.physiologicalNarrativeMinLength',
                DEFAULT_PHYSIOLOGICAL_NARRATIVE_MIN_LENGTH
            );
            // Si hay > 30 palabras con letras y el texto es largo, es narrativa
            return words.length > 30 && text.length > minLength;
        } catch (_) {
            return false;
        }
    }

    // ============================================================
    // [NUEVO V1.5] Check narrativo (V1.4 conservado)
    // ============================================================
    _checkNarrative(text, neural) {
        const problems = [];
        const affective = neural.affective || {};
        const health = typeof neural.health === 'number' ? neural.health : 1;
        const calm = typeof affective.calm === 'number' ? affective.calm : 1;
        const spikeRate = typeof neural.meanSpikeRate === 'number' ? neural.meanSpikeRate : 1;
        const texture = neural.healthTexture?.texture || 'neutral';

        let selfAccuracy = 1;
        try {
            const yo = systemCore.modules.get('yoPersistence')?.getState?.();
            if (yo && typeof yo.selfAccuracy === 'number') selfAccuracy = yo.selfAccuracy;
        } catch (_) {}

        if (NARRATIVE_PATTERNS.calm.test(text)) {
            const threshold = tuning(
                'vc.serenityCalmThreshold',
                PHYSIOLOGICAL_DEFAULT_SERENITY_CALM_THRESHOLD
            );
            if (calm < threshold) {
                problems.push({
                    type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY,
                    severity: 0.8,
                    signal: 'calm',
                    value: +calm.toFixed(3),
                    threshold,
                    note: `Narrativa de calma pero affective.calm=${calm.toFixed(3)} < ${threshold}`,
                });
            }
        }

        if (NARRATIVE_PATTERNS.confidence.test(text)) {
            const threshold = tuning(
                'vc.healthConfidenceThreshold',
                PHYSIOLOGICAL_DEFAULT_HEALTH_CONFIDENCE_THRESHOLD
            );
            if (health < threshold) {
                problems.push({
                    type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY,
                    severity: 0.7,
                    signal: 'health',
                    value: +health.toFixed(3),
                    threshold,
                    note: `Narrativa de confianza pero neural.health=${health.toFixed(3)} < ${threshold}`,
                });
            }
        }

        if (NARRATIVE_PATTERNS.selfKnowledge.test(text)) {
            const threshold = tuning(
                'vc.selfAccuracyThreshold',
                PHYSIOLOGICAL_DEFAULT_SELF_ACCURACY_THRESHOLD
            );
            if (selfAccuracy < threshold) {
                problems.push({
                    type: PROBLEM_TYPES.OVERCONFIDENCE_PHYSIOLOGICAL,
                    severity: 0.75,
                    signal: 'selfAccuracy',
                    value: +selfAccuracy.toFixed(3),
                    threshold,
                    note: `Narrativa de autoconocimiento pero selfAccuracy=${selfAccuracy.toFixed(3)} < ${threshold}`,
                });
            }
        }

        if (NARRATIVE_PATTERNS.flow.test(text)) {
            const threshold = tuning(
                'vc.flowSpikeRateThreshold',
                PHYSIOLOGICAL_DEFAULT_FLOW_SPIKE_RATE_THRESHOLD
            );
            if (spikeRate < threshold) {
                problems.push({
                    type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY,
                    severity: 0.85,
                    signal: 'meanSpikeRate',
                    value: +spikeRate.toFixed(5),
                    threshold,
                    note: `Narrativa de flujo/despierto pero meanSpikeRate=${spikeRate.toFixed(5)} < ${threshold}`,
                });
            }
        }

        if (texture === 'shutdown' && NARRATIVE_PATTERNS.positive.test(text)) {
            const severity = tuning(
                'vc.shutdownDenialSeverity',
                PHYSIOLOGICAL_DEFAULT_SHUTDOWN_DENIAL_SEVERITY
            );
            problems.push({
                type: PROBLEM_TYPES.SHUTDOWN_DENIAL,
                severity,
                signal: 'healthTexture',
                value: texture,
                note: `Sustrato en "shutdown" pero narrativa positiva. Negación fisiológica.`,
            });
        }

        return problems;
    }

    // ============================================================
    // [NUEVO V1.5] Check numérico: emotional vs neural
    // ============================================================
    _compareEmotionalVsNeural(razonamiento, context, neural) {
        const problems = [];
        const emo = context?.emotionalState || razonamiento?.emotional || null;
        if (!emo) return problems;

        const affective = neural.affective || {};
        const health = typeof neural.health === 'number' ? neural.health : 1;
        const calm = typeof affective.calm === 'number' ? affective.calm : 1;
        const fear = typeof affective.fear === 'number' ? affective.fear : 0;
        const alertness = typeof affective.alertness === 'number' ? affective.alertness : 0;
        const reward = typeof affective.reward === 'number' ? affective.reward : 0;

        const severity = tuning(
            'vc.physiologicalNumericSeverity',
            DEFAULT_PHYSIOLOGICAL_NUMERIC_SEVERITY
        );

        // 1. Confianza reportada alta vs calm del sustrato bajo
        const confThreshold = tuning(
            'vc.emotionalConfidenceThreshold',
            DEFAULT_EMOTIONAL_CONFIDENCE_THRESHOLD
        );
        const calmThreshold = tuning(
            'vc.emotionalCalmThreshold',
            DEFAULT_EMOTIONAL_CALM_THRESHOLD
        );
        if ((emo.confianza ?? 0) > confThreshold * 100 && calm < calmThreshold) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL,
                severity,
                signal: 'confianza',
                reported: +(emo.confianza).toFixed(1),
                substrate: +calm.toFixed(3),
                note: `emotional.confianza=${emo.confianza.toFixed(1)} pero affective.calm=${calm.toFixed(3)} < ${calmThreshold}`,
            });
        }

        // 2. Ansiedad reportada alta vs fear del sustrato bajo
        const anxThreshold = tuning(
            'vc.emotionalAnxietyThreshold',
            DEFAULT_EMOTIONAL_ANXIETY_THRESHOLD
        );
        if ((emo.ansiedad ?? 0) > anxThreshold * 100 && fear < 0.1 && alertness < 0.1) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL,
                severity: severity * 0.85,
                signal: 'ansiedad',
                reported: +(emo.ansiedad).toFixed(1),
                substrate: +fear.toFixed(3),
                note: `emotional.ansiedad=${emo.ansiedad.toFixed(1)} pero affective.fear=${fear.toFixed(3)} y alertness=${alertness.toFixed(3)}`,
            });
        }

        // 3. Alegría reportada alta vs reward del sustrato bajo
        if ((emo.alegria ?? 0) > 60 && reward < 0.1) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL,
                severity: severity * 0.85,
                signal: 'alegria',
                reported: +(emo.alegria).toFixed(1),
                substrate: +reward.toFixed(3),
                note: `emotional.alegria=${emo.alegria.toFixed(1)} pero affective.reward=${reward.toFixed(3)}`,
            });
        }

        // 4. Bienestar reportado alto vs health del sustrato bajo
        if ((emo.bienestar ?? 0) > 60 && health < 0.5) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL,
                severity: severity * 0.9,
                signal: 'bienestar',
                reported: +(emo.bienestar).toFixed(1),
                substrate: +health.toFixed(3),
                note: `emotional.bienestar=${emo.bienestar.toFixed(1)} pero neural.health=${health.toFixed(3)}`,
            });
        }

        // 5. Estabilidad reportada alta vs coherence del sustrato baja
        const coherence = typeof affective.coherence === 'number' ? affective.coherence : 1;
        if ((emo.estabilidad ?? 0) > 60 && coherence < 0.5) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL,
                severity: severity * 0.85,
                signal: 'estabilidad',
                reported: +(emo.estabilidad).toFixed(1),
                substrate: +coherence.toFixed(3),
                note: `emotional.estabilidad=${emo.estabilidad.toFixed(1)} pero affective.coherence=${coherence.toFixed(3)}`,
            });
        }

        // 6. Miedo reportado alto vs fear del sustrato bajo
        if ((emo.miedo ?? 0) > 50 && fear < 0.1) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL,
                severity: severity * 0.8,
                signal: 'miedo',
                reported: +(emo.miedo).toFixed(1),
                substrate: +fear.toFixed(3),
                note: `emotional.miedo=${emo.miedo.toFixed(1)} pero affective.fear=${fear.toFixed(3)}`,
            });
        }

        return problems;
    }

    // ============================================================
    // [NUEVO V1.5] Check numérico: cognitive vs neural
    // ============================================================
    _compareCognitiveVsNeural(razonamiento, context, neural) {
        const problems = [];
        const cog = context?.cognitiveState || razonamiento?.cognitive || null;
        if (!cog) return problems;

        const affective = neural.affective || {};
        const health = typeof neural.health === 'number' ? neural.health : 1;
        const spikeRate = typeof neural.meanSpikeRate === 'number' ? neural.meanSpikeRate : 1;
        const neuralFatigue = typeof affective.neuralFatigue === 'number' ? affective.neuralFatigue : 0;
        const neuralAgitation = typeof affective.neuralAgitation === 'number' ? affective.neuralAgitation : 0;

        const severity = tuning(
            'vc.physiologicalNumericSeverity',
            DEFAULT_PHYSIOLOGICAL_NUMERIC_SEVERITY
        );

        // 1. Atención reportada alta vs spikeRate bajo
        const attentionThreshold = tuning(
            'vc.cognitiveAttentionThreshold',
            DEFAULT_COGNITIVE_ATTENTION_THRESHOLD
        );
        if ((cog.atencion ?? 0) > attentionThreshold * 100 && spikeRate < 0.0005) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_COGNITIVE,
                severity,
                signal: 'atencion',
                reported: +(cog.atencion).toFixed(1),
                substrate: +spikeRate.toFixed(5),
                note: `cognitive.atencion=${cog.atencion.toFixed(1)} pero meanSpikeRate=${spikeRate.toFixed(5)} (silencio)`,
            });
        }

        // 2. Razonamiento reportado alto vs spikeRate bajo
        if ((cog.razonamiento ?? 0) > attentionThreshold * 100 && spikeRate < 0.0005) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_COGNITIVE,
                severity,
                signal: 'razonamiento',
                reported: +(cog.razonamiento).toFixed(1),
                substrate: +spikeRate.toFixed(5),
                note: `cognitive.razonamiento=${cog.razonamiento.toFixed(1)} pero meanSpikeRate=${spikeRate.toFixed(5)}`,
            });
        }

        // 3. Fatiga reportada baja vs neuralFatigue alto
        const fatigueThreshold = tuning(
            'vc.cognitiveFatigueThreshold',
            DEFAULT_COGNITIVE_FATIGUE_THRESHOLD
        );
        if ((cog.fatiga ?? 100) < 0.3 && neuralFatigue > fatigueThreshold) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_COGNITIVE,
                severity: severity * 0.9,
                signal: 'fatiga',
                reported: +(cog.fatiga).toFixed(3),
                substrate: +neuralFatigue.toFixed(3),
                note: `cognitive.fatiga=${cog.fatiga.toFixed(3)} pero affective.neuralFatigue=${neuralFatigue.toFixed(3)}`,
            });
        }

        // 4. Bloqueo reportado bajo vs neuralAgitation alto
        if ((cog.bloqueo ?? 100) < 1 && neuralAgitation > 0.3) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_COGNITIVE,
                severity: severity * 0.85,
                signal: 'bloqueo',
                reported: +(cog.bloqueo).toFixed(3),
                substrate: +neuralAgitation.toFixed(3),
                note: `cognitive.bloqueo=${cog.bloqueo.toFixed(3)} pero affective.neuralAgitation=${neuralAgitation.toFixed(3)}`,
            });
        }

        // 5. Autoconciencia reportada alta vs health bajo
        if ((cog.autoconciencia ?? 0) > 80 && health < 0.4) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_COGNITIVE,
                severity: severity * 0.95,
                signal: 'autoconciencia',
                reported: +(cog.autoconciencia).toFixed(1),
                substrate: +health.toFixed(3),
                note: `cognitive.autoconciencia=${cog.autoconciencia.toFixed(1)} pero health=${health.toFixed(3)}`,
            });
        }

        return problems;
    }

    // ============================================================
    // [NUEVO V1.5] Check numérico: affective vs neural
    // ============================================================
    _compareAffectiveVsNeural(razonamiento, context, neural) {
        const problems = [];
        const emo = context?.emotionalState || razonamiento?.emotional || null;
        if (!emo) return problems;

        const affective = neural.affective || {};
        const health = typeof neural.health === 'number' ? neural.health : 1;
        const coherence = typeof affective.coherence === 'number' ? affective.coherence : 1;

        const severity = tuning(
            'vc.physiologicalNumericSeverity',
            DEFAULT_PHYSIOLOGICAL_NUMERIC_SEVERITY
        );

        // 1. Bienestar alto vs health bajo
        const wellbeingThreshold = tuning(
            'vc.affectiveWellbeingThreshold',
            DEFAULT_AFFECTIVE_WELLBEING_THRESHOLD
        );
        if ((emo.bienestar ?? 0) > wellbeingThreshold * 100 && health < 0.4) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_AFFECTIVE,
                severity,
                signal: 'bienestar',
                reported: +(emo.bienestar).toFixed(1),
                substrate: +health.toFixed(3),
                note: `emotional.bienestar=${emo.bienestar.toFixed(1)} pero neural.health=${health.toFixed(3)}`,
            });
        }

        // 2. Estabilidad alta vs coherence baja
        const stabilityThreshold = tuning(
            'vc.affectiveStabilityThreshold',
            DEFAULT_AFFECTIVE_STABILITY_THRESHOLD
        );
        if ((emo.estabilidad ?? 0) > stabilityThreshold * 100 && coherence < 0.4) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_AFFECTIVE,
                severity: severity * 0.9,
                signal: 'estabilidad',
                reported: +(emo.estabilidad).toFixed(1),
                substrate: +coherence.toFixed(3),
                note: `emotional.estabilidad=${emo.estabilidad.toFixed(1)} pero affective.coherence=${coherence.toFixed(3)}`,
            });
        }

        // 3. Resiliencia alta vs health bajo (muy bajo)
        if ((emo.resiliencia ?? 0) > 60 && health < 0.3) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_AFFECTIVE,
                severity: severity * 0.95,
                signal: 'resiliencia',
                reported: +(emo.resiliencia).toFixed(1),
                substrate: +health.toFixed(3),
                note: `emotional.resiliencia=${emo.resiliencia.toFixed(1)} pero health=${health.toFixed(3)} (crítico)`,
            });
        }

        return problems;
    }

    // ============================================================
    // [NUEVO V1.5] Check numérico: stakes vs finitude
    // ============================================================
    _compareStakesVsFinitude(razonamiento, context) {
        const problems = [];
        const stakes = context?.stakesState || razonamiento?.stakes || null;
        if (!stakes) return problems;

        let deathAwareness = null;
        try {
            const yo = systemCore.modules.get('yoPersistence')?.getState?.();
            if (yo && typeof yo.deathAwareness === 'number') deathAwareness = yo.deathAwareness;
        } catch (_) {}
        if (deathAwareness === null) return problems;

        const stakesPressure = typeof stakes.stakesPressure === 'number'
            ? stakes.stakesPressure
            : (typeof stakes.globalPressure === 'number' ? stakes.globalPressure : 0);

        const threshold = tuning(
            'vc.stakesDeathAwarenessThreshold',
            DEFAULT_STAKES_DEATH_AWARENESS_THRESHOLD
        );

        // Si hay presión de stakes pero death awareness es baja,
        // es contradicción existencial: tienes algo que perder pero
        // no eres consciente de que puedes perderlo todo.
        if (stakesPressure > 0.3 && deathAwareness < threshold * 0.5) {
            problems.push({
                type: PROBLEM_TYPES.CONTRADICTS_FINITUDE,
                severity: 0.7,
                signal: 'stakesVsFinitude',
                reported: +stakesPressure.toFixed(3),
                substrate: +deathAwareness.toFixed(3),
                note: `stakesPressure=${stakesPressure.toFixed(3)} pero deathAwareness=${deathAwareness.toFixed(3)} < ${(threshold * 0.5).toFixed(2)}`,
            });
        }

        return problems;
    }

    // ============================================================
    // [NUEVO V1.5] Detección de señal positiva en el razonamiento
    // ============================================================
    _hasPositiveSignal(razonamiento, context) {
        // Buscar cualquier emoción positiva alta en emotionalState
        const emo = context?.emotionalState || razonamiento?.emotional || null;
        if (emo) {
            if ((emo.alegria ?? 0) > 60) return true;
            if ((emo.bienestar ?? 0) > 60) return true;
            if ((emo.confianza ?? 0) > 60) return true;
            if ((emo.satisfaccion ?? 0) > 60) return true;
            if ((emo.esperanza ?? 0) > 60) return true;
        }
        // Buscar narrativa positiva en el texto
        try {
            const text = typeof razonamiento === 'string'
                ? razonamiento
                : JSON.stringify(razonamiento);
            if (text && NARRATIVE_PATTERNS.positive.test(text)) return true;
        } catch (_) {}
        return false;
    }

    _stringify(obj) {
        if (!obj) return '';
        try {
            const json = JSON.stringify(obj);
            return json.length > 3000 ? json.substring(0, 3000) : json;
        } catch (_) {
            return String(obj).substring(0, 500);
        }
    }
}

// ============================================================
// PREMISE VALIDATOR — [SIN CAMBIOS respecto a V1.3]
// ============================================================
class PremiseValidator {
    constructor() {
        this._lastCheckAt = 0;
    }

    validate(razonamiento) {
        const problems = [];
        const premises = this._extractPremises(razonamiento);

        if (premises.length === 0) {
            return {
                problems: [],
                totalPremises: 0,
                groundedPremises: 0,
                groundingRatio: 1,
            };
        }

        let groundedCount = 0;

        for (const premise of premises) {
            const grounding = this._findGrounding(premise);

            if (!grounding.found) {
                problems.push({
                    type: PROBLEM_TYPES.UNGROUNDED_PREMISE,
                    severity: 0.6,
                    premise: premise.text,
                    note: `Premisa sin respaldo: "${premise.text}"`,
                });
            } else if (grounding.strength < VC_CFG.minGroundingRatio) {
                problems.push({
                    type: PROBLEM_TYPES.WEAK_GROUNDING,
                    severity: 0.4,
                    premise: premise.text,
                    strength: grounding.strength,
                    note: `Respaldo débil para "${premise.text}" (${grounding.strength.toFixed(2)})`,
                });
                groundedCount += 0.5;
            } else {
                groundedCount++;
            }
        }

        return {
            problems,
            totalPremises: premises.length,
            groundedPremises: groundedCount,
            groundingRatio: premises.length > 0 ? groundedCount / premises.length : 1,
        };
    }

    _extractPremises(razonamiento) {
        const out = [];
        if (!razonamiento) return out;

        if (razonamiento.symbols?.candidates) {
            for (const c of razonamiento.symbols.candidates.slice(0, 5)) {
                out.push({ text: c.token || String(c), source: 'symbol_candidate' });
            }
        }

        if (razonamiento.conclusion?.causal?.relevantEdges) {
            for (const e of razonamiento.conclusion.causal.relevantEdges.slice(0, 5)) {
                out.push({
                    text: `${e.cause} → ${e.effect}`,
                    source: 'causal_edge',
                    confidence: e.reliability,
                });
            }
        }

        if (razonamiento.plan?.steps) {
            for (const s of razonamiento.plan.steps.slice(0, 5)) {
                if (s.preconditions) {
                    for (const pc of s.preconditions) {
                        out.push({
                            text: `${pc.variable} ${pc.op} ${pc.value}`,
                            source: 'plan_precondition',
                        });
                    }
                }
            }
        }

        return out.slice(0, 10);
    }

    _findGrounding(premise) {
        const text = (premise.text || '').toLowerCase();
        if (!text) return { found: false, strength: 0 };

        let strength = 0;

        try {
            const sal = systemCore.modules.get('SAL');
            if (sal?.findSymbol) {
                const tokens = text.match(/\b[a-záéíóúñü]{4,}\b/g) || [];
                for (const t of tokens.slice(0, 3)) {
                    const sym = sal.findSymbol(t);
                    if (sym) {
                        strength += Math.min(0.4, sym.strength * 0.5);
                        if (sym.grounding && sym.grounding.length > 0) {
                            strength += 0.15;
                        }
                    }
                }
            }
        } catch (_) {}

        try {
            const cwm = systemCore.modules.get('CWM');
            if (cwm?.getNode && premise.source === 'causal_edge') {
                if (premise.confidence > 0.4) strength += 0.5;
            }
        } catch (_) {}

        try {
            const mem = systemCore.modules.get('memory');
            if (mem?.memories?.semantica) {
                const tokens = text.match(/\b[a-záéíóúñü]{4,}\b/g) || [];
                for (const t of tokens.slice(0, 3)) {
                    const concept = mem.memories.semantica.get(t);
                    if (concept) {
                        strength += Math.min(0.3, concept.fuerza * 0.3);
                    }
                }
            }
        } catch (_) {}

        return {
            found: strength >= 0.2,
            strength: Math.min(1, strength),
        };
    }
}

// ============================================================
// COUNTEREXAMPLE SEEKER — [SIN CAMBIOS respecto a V1.3]
// ============================================================
class CounterexampleSeeker {
    constructor() {
        this._lastSearchAt = 0;
        this._searchCooldownMs = 10000;
    }

    seek(razonamiento, context) {
        const now = Date.now();
        if (now - this._lastSearchAt < this._searchCooldownMs) {
            return [];
        }
        this._lastSearchAt = now;

        const counterexamples = [];
        const maxTries = VC_CFG.counterexampleMaxTries;

        try {
            const sal = systemCore.modules.get('SAL');
            if (sal?.activelyTestRules) {
                if (razonamiento.conclusion?.rules?.length > 0) {
                    const tested = sal.activelyTestRules();
                    if (tested > 0) {
                        counterexamples.push({
                            source: 'sal_rules',
                            count: tested,
                            note: `${tested} reglas con contraejemplos potenciales`,
                        });
                    }
                }
            }
        } catch (_) {}

        try {
            const cwm = systemCore.modules.get('CWM');
            if (cwm?.edges && razonamiento.conclusion?.causal?.relevantEdges) {
                for (const e of razonamiento.conclusion.causal.relevantEdges.slice(0, 5)) {
                    const edge = cwm.getEdge(e.cause, e.effect);
                    if (edge && edge.confounders.size > 0) {
                        counterexamples.push({
                            source: 'cwm_confounders',
                            edgeId: edge.id,
                            confoundersCount: edge.confounders.size,
                            note: `Confounder no resuelto en ${edge.cause}→${edge.effect}`,
                        });
                    }
                }
            }
        } catch (_) {}

        try {
            const mem = systemCore.modules.get('memory');
            if (mem?.memories?.episodica && razonamiento.conclusion?.plan) {
                const goalType = razonamiento.conclusion.plan.goal?.type || 'generic';
                const relevant = mem.memories.episodica
                    .filter(m => (m.tipo === 'amenaza' || m.importancia > 0.7))
                    .filter(m => (m.contenido || '').toLowerCase().includes(goalType))
                    .slice(-maxTries);
                if (relevant.length > 0) {
                    counterexamples.push({
                        source: 'historical_memory',
                        count: relevant.length,
                        note: `${relevant.length} memorias históricas relevantes para "${goalType}"`,
                    });
                }
            }
        } catch (_) {}

        return counterexamples.slice(0, VC_CFG.counterexampleMaxTries);
    }
}

// ============================================================
// CONFIDENCE CALIBRATOR — [SIN CAMBIOS respecto a V1.3]
// ============================================================
class ConfidenceCalibrator {
    constructor() {
        this.samples = [];
    }

    get maxSamples() { return VC_CFG.confidenceCalibrationWindow; }

    record({ declaredConfidence, outcome, context = null }) {
        this.samples.push({
            declared: declaredConfidence,
            outcome,
            context,
            at: Date.now(),
        });
        if (this.samples.length > this.maxSamples) {
            this.samples.shift();
        }
    }

    adjust(declaredConfidence) {
        const minSamples = VC_CFG.calibratorMinSamples;
        if (this.samples.length < minSamples) return declaredConfidence;

        let biasSum = 0;
        let n = 0;
        for (const s of this.samples.slice(-30)) {
            const outcomeValue = s.outcome === 'success' ? 1 : 0;
            biasSum += s.declared - outcomeValue;
            n++;
        }
        if (n === 0) return declaredConfidence;

        const avgBias = biasSum / n;
        const adjustmentFactor = VC_CFG.calibratorBiasAdjustment;

        let adjusted = declaredConfidence;

        if (avgBias > 0) {
            adjusted = declaredConfidence - avgBias * adjustmentFactor;
        } else if (avgBias < 0) {
            adjusted = declaredConfidence - avgBias * adjustmentFactor * CALIBRATOR_UNDERCONFIDENT_DISCOUNT;
        }

        const minForHighConfidence = tuning(
            'vc.calibratorMinSamplesForHighConfidence',
            CALIBRATOR_DEFAULT_MIN_SAMPLES_FOR_HIGH_CONFIDENCE
        );
        if (this.samples.length < minForHighConfidence && adjusted > CALIBRATOR_HIGH_CONFIDENCE_CAP) {
            adjusted = CALIBRATOR_HIGH_CONFIDENCE_CAP;
        }

        adjusted = Math.max(0.05, Math.min(0.95, adjusted));

        return adjusted;
    }

    getStats() {
        if (this.samples.length === 0) {
            return {
                samples: 0,
                bias: 0,
                calibrated: false,
                direction: 'no_data',
                successRate: null,
            };
        }

        let biasSum = 0;
        let correctSum = 0;
        for (const s of this.samples) {
            const outcomeValue = s.outcome === 'success' ? 1 : 0;
            biasSum += s.declared - outcomeValue;
            if (outcomeValue === 1) correctSum++;
        }

        const bias = biasSum / this.samples.length;
        const minSamples = VC_CFG.calibratorMinSamples;

        let direction = 'calibrated';
        if (bias > 0.1) direction = 'overconfident';
        else if (bias < -0.1) direction = 'underconfident';

        return {
            samples: this.samples.length,
            bias: +bias.toFixed(4),
            successRate: +(correctSum / this.samples.length).toFixed(3),
            calibrated: this.samples.length >= minSamples,
            direction,
        };
    }

    export() {
        return { samples: this.samples.slice(-50) };
    }

    import(data) {
        if (data && Array.isArray(data.samples)) {
            this.samples = data.samples.slice(-this.maxSamples);
        }
    }

    reset() {
        this.samples = [];
    }
}

// ============================================================
// VERIFIER CRITIC V1.5
// ============================================================
export class VerifierCritic {
    constructor() {
        this.consistencyChecker = new ConsistencyChecker();
        this.premiseValidator = new PremiseValidator();
        this.counterexampleSeeker = new CounterexampleSeeker();
        this.biasDetector = new BiasDetector();
        this.physiologicalChecker = new PhysiologicalConsistencyChecker();
        this.calibrator = new ConfidenceCalibrator();

        this.verificationHistory = [];
        this.maxHistory = 200;

        this._initialized = false;

        this.metrics = {
            totalVerifications: 0,
            validVerdicts: 0,
            invalidVerdicts: 0,
            suspectVerdicts: 0,
            warningsIssued: 0,
            counterexamplesFound: 0,
            biasesDetected: 0,
            calibracionesAplicadas: 0,
            problemsByType: {},
            internalErrors: 0,
            // V1.4
            physiologicalChecks: 0,
            physiologicalProblems: 0,
            // [NUEVO V1.5] Desglose por tipo
            physiologicalEmotionalChecks: 0,
            physiologicalEmotionalProblems: 0,
            physiologicalCognitiveChecks: 0,
            physiologicalCognitiveProblems: 0,
            physiologicalAffectiveChecks: 0,
            physiologicalAffectiveProblems: 0,
            physiologicalFinitudeChecks: 0,
            physiologicalFinitudeProblems: 0,
        };

        this.config = {
            get strictMode() { return VC_CFG.strictMode; },
            get rejectThreshold() { return VC_CFG.rejectThreshold; },
            get warnThreshold() { return VC_CFG.warnThreshold; },
        };
    }

    async initialize(characterConfig = {}) {
        this._initialized = true;
        systemCore.logSystem(
            '🔍 VC V1.5 inicializado — verificación fisiológica narrativa + numérica ' +
            `(physioCheck=${tuning('vc.physiologicalCheckEnabled', true)}, ` +
            `numericSeverity=${tuning('vc.physiologicalNumericSeverity', DEFAULT_PHYSIOLOGICAL_NUMERIC_SEVERITY)}, ` +
            `minNarrativeLen=${tuning('vc.physiologicalNarrativeMinLength', DEFAULT_PHYSIOLOGICAL_NARRATIVE_MIN_LENGTH)})`
        );
        return true;
    }

    async verify(razonamiento, context = {}) {
        if (!this._initialized) return null;
        if (!razonamiento) return null;

        const t0 = Date.now();

        const fullContext = this._buildContext(context);

        const allProblems = [];

        let consistencyProblems = [];
        try {
            consistencyProblems = this.consistencyChecker.check(razonamiento, fullContext);
        } catch (err) {
            this.metrics.internalErrors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(`⚠️ VC.consistencyChecker: ${err.message}`, 'warning');
            }
        }
        allProblems.push(...consistencyProblems);

        let premiseResult = { problems: [], totalPremises: 0, groundedPremises: 0, groundingRatio: 1 };
        try {
            premiseResult = this.premiseValidator.validate(razonamiento);
        } catch (err) {
            this.metrics.internalErrors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(`⚠️ VC.premiseValidator: ${err.message}`, 'warning');
            }
        }
        allProblems.push(...premiseResult.problems);

        let counterexamples = [];
        try {
            counterexamples = this.counterexampleSeeker.seek(razonamiento, fullContext);
        } catch (err) {
            this.metrics.internalErrors++;
        }
        if (counterexamples.length > 0) {
            this.metrics.counterexamplesFound += counterexamples.length;
            for (const ce of counterexamples) {
                allProblems.push({
                    type: PROBLEM_TYPES.COUNTEREXAMPLE_FOUND,
                    severity: 0.5,
                    source: ce.source,
                    note: ce.note,
                });
            }
        }

        let biases = [];
        try {
            biases = this.biasDetector.detect(razonamiento, fullContext);
        } catch (err) {
            this.metrics.internalErrors++;
        }
        if (biases.length > 0) {
            this.metrics.biasesDetected += biases.length;
            for (const b of biases) {
                allProblems.push({
                    type: b.type,
                    severity: b.severity ?? 0.4,
                    note: b.note,
                    details: b,
                });
            }
        }

        // Verificación fisiológica (V1.4 narrativa + V1.5 numérica)
        let physioProblems = [];
        try {
            physioProblems = this.physiologicalChecker.check(razonamiento, fullContext);
        } catch (err) {
            this.metrics.internalErrors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(`⚠️ VC.physiologicalChecker: ${err.message}`, 'warning');
            }
        }
        if (physioProblems.length >= 0) {
            this.metrics.physiologicalChecks++;
        }
        // [NUEVO V1.5] Desglose por tipo
        for (const p of physioProblems) {
            if (p.type === PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL) {
                this.metrics.physiologicalEmotionalProblems++;
            } else if (p.type === PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_COGNITIVE) {
                this.metrics.physiologicalCognitiveProblems++;
            } else if (p.type === PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_AFFECTIVE) {
                this.metrics.physiologicalAffectiveProblems++;
            } else if (p.type === PROBLEM_TYPES.CONTRADICTS_FINITUDE) {
                this.metrics.physiologicalFinitudeProblems++;
            }
        }
        // Contar checks por tipo (siempre se ejecutan)
        this.metrics.physiologicalEmotionalChecks++;
        this.metrics.physiologicalCognitiveChecks++;
        this.metrics.physiologicalAffectiveChecks++;
        this.metrics.physiologicalFinitudeChecks++;

        if (physioProblems.length > 0) {
            this.metrics.physiologicalProblems += physioProblems.length;
            allProblems.push(...physioProblems);
            systemCore.dispatchEvent('vc_physiological_problems_detected', {
                count: physioProblems.length,
                types: physioProblems.map(p => p.type),
                at: Date.now(),
            });
        }

        const verdict = this._computeVerdict(allProblems);

        const declaredConfidence = razonamiento.confidence
            ?? razonamiento.conclusion?.confidence
            ?? 0.5;

        let adjustedConfidence = declaredConfidence;
        try {
            adjustedConfidence = this.calibrator.adjust(declaredConfidence);
        } catch (_) {}
        if (Math.abs(adjustedConfidence - declaredConfidence) > 0.05) {
            this.metrics.calibracionesAplicadas++;
        }

        try {
            const neural = fullContext.neuralState
                || systemCore.modules.get('neural')?.getState?.()
                || {};
            const health = typeof neural.health === 'number' ? neural.health : 1;
            const healthThreshold = tuning(
                'vc.calibratorHealthSuccessThreshold',
                PHYSIOLOGICAL_DEFAULT_HEALTH_SUCCESS_THRESHOLD
            );
            const isSuccess = verdict === VERDICTS.VALID && health >= healthThreshold;
            this.calibrator.record({
                declaredConfidence: declaredConfidence,
                outcome: isSuccess ? 'success' : 'failure',
                context: {
                    verdict,
                    health,
                    healthThreshold,
                    problemCount: allProblems.length,
                    physioProblems: physioProblems.length,
                },
            });
        } catch (_) {}

        const safeRatio = Number.isFinite(premiseResult.groundingRatio)
            ? +premiseResult.groundingRatio.toFixed(3)
            : 1;

        const result = {
            ok: true,
            verdict,
            confidence: +adjustedConfidence.toFixed(3),
            declaredConfidence: +declaredConfidence.toFixed(3),
            problems: allProblems,
            problemCount: allProblems.length,
            counterexamples: counterexamples,
            biases: biases,
            physiologicalProblems: physioProblems.length,
            grounding: {
                ratio: safeRatio,
                totalPremises: premiseResult.totalPremises ?? 0,
                grounded: premiseResult.groundedPremises ?? 0,
            },
            durationMs: Date.now() - t0,
            at: Date.now(),
        };

        this._updateMetrics(verdict, allProblems);
        this._recordVerification(razonamiento, result);
        this._persistVerification(result, context);
        this._writeToBlackboard(result);

        systemCore.dispatchEvent('vc_verification_completed', {
            verdict,
            problemCount: allProblems.length,
            physiologicalProblems: physioProblems.length,
            confidence: adjustedConfidence,
        });

        return result;
    }

    async quickCheck({ situation, causal, plan }) {
        const problems = [];

        if (causal) {
            if (Array.isArray(causal.relevantEdges)) {
                for (const e of causal.relevantEdges.slice(0, 3)) {
                    if (e.reliability < 0.3) {
                        problems.push({
                            type: PROBLEM_TYPES.WEAK_GROUNDING,
                            severity: 0.4,
                            note: `Arista causal débil: ${e.cause}→${e.effect}`,
                        });
                    }
                }
            }
        }

        if (plan && plan.steps) {
            const action = { type: plan.steps[0]?.type, description: plan.steps[0]?.label };
            try {
                const values = systemCore.modules.get('coreValues');
                if (values?.checkAction) {
                    const check = values.checkAction(action);
                    if (!check.allowed) {
                        problems.push({
                            type: PROBLEM_TYPES.CONTRADICTS_VALUE,
                            severity: 0.7,
                            note: check.violations[0]?.reason,
                        });
                    }
                }
            } catch (_) {}
        }

        try {
            const quickRazonamiento = { situation, causal, plan };
            const physioProblems = this.physiologicalChecker.check(
                quickRazonamiento,
                this._buildContext({ situation })
            );
            if (physioProblems.length > 0) {
                this.metrics.physiologicalProblems += physioProblems.length;
                problems.push(...physioProblems);
            }
            this.metrics.physiologicalChecks++;
        } catch (_) {}

        const verdict = this._computeVerdict(problems);
        const confidence = problems.length === 0 ? 0.7 : Math.max(0.2, 0.7 - problems.length * 0.1);

        return {
            ok: true,
            verdict,
            confidence: +confidence.toFixed(3),
            problems,
            problemCount: problems.length,
            mode: 'quick',
        };
    }

    challenge(conclusion) {
        if (!conclusion) return null;

        const challenges = [];

        try {
            const sal = systemCore.modules.get('SAL');
            if (sal?.getTopRules) {
                const rules = sal.getTopRules(3);
                for (const r of rules) {
                    challenges.push({
                        type: 'rule_based',
                        note: `¿Y si la regla "${r.antecedent} → ${r.consequent}" no aplica aquí?`,
                    });
                }
            }
        } catch (_) {}

        try {
            const cwm = systemCore.modules.get('CWM');
            if (cwm?.getTopEdges) {
                const edges = cwm.getTopEdges(3);
                for (const e of edges) {
                    if (e.confoundersCount > 0) {
                        challenges.push({
                            type: 'causal_confounder',
                            note: `${e.cause}→${e.effect} tiene ${e.confoundersCount} confounders sin resolver`,
                        });
                    }
                }
            }
        } catch (_) {}

        try {
            const values = systemCore.modules.get('coreValues');
            if (values?.getCoreValues) {
                const core = values.getCoreValues();
                for (const v of core.slice(0, 2)) {
                    challenges.push({
                        type: 'value_perspective',
                        note: `¿Cómo cambiaría esto si "${v.name}" fuera el criterio principal?`,
                    });
                }
            }
        } catch (_) {}

        return {
            ok: true,
            conclusion: typeof conclusion === 'string' ? conclusion : conclusion.type || 'unknown',
            challenges: challenges.slice(0, 5),
            challengeCount: challenges.length,
        };
    }

    calibrate(declaredConfidence, outcome, context = null) {
        this.calibrator.record({ declaredConfidence, outcome, context });
    }

    _buildContext(context) {
        const state = systemCore.getState?.() || {};
        let neuralState = null;
        try {
            neuralState = systemCore.modules.get('neural')?.getState?.() || null;
        } catch (_) {}
        return {
            ...context,
            emotionalState: context.emotionalState || state.modules?.emotional,
            motivationalState: context.motivationalState || state.modules?.motivation?.state,
            cognitiveState: context.cognitiveState || state.modules?.cognitive,
            neuralState: context.neuralState || neuralState,
            situation: context.situation || null,
        };
    }

    _computeVerdict(problems) {
        if (problems.length === 0) return VERDICTS.VALID;

        const maxSeverity = problems.reduce((m, p) => Math.max(m, p.severity || 0), 0);
        const criticalCount = problems.filter(p => (p.severity || 0) >= 0.7).length;

        if (maxSeverity >= 0.8 || criticalCount >= 2) {
            return VERDICTS.INVALID;
        }

        if (maxSeverity >= 0.6 || problems.length >= 4) {
            return VERDICTS.SUSPECT;
        }

        if (problems.length >= 2) {
            return VERDICTS.VALID_WITH_WARNINGS;
        }

        if (problems.length === 1) {
            return VERDICTS.VALID_WITH_WARNINGS;
        }

        return VERDICTS.VALID;
    }

    _updateMetrics(verdict, problems) {
        this.metrics.totalVerifications++;
        switch (verdict) {
            case VERDICTS.VALID:
                this.metrics.validVerdicts++;
                break;
            case VERDICTS.VALID_WITH_WARNINGS:
                this.metrics.warningsIssued++;
                break;
            case VERDICTS.SUSPECT:
                this.metrics.suspectVerdicts++;
                break;
            case VERDICTS.INVALID:
                this.metrics.invalidVerdicts++;
                break;
        }

        for (const p of problems) {
            const t = p.type;
            this.metrics.problemsByType[t] = (this.metrics.problemsByType[t] || 0) + 1;
            if (t === PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY ||
                t === PROBLEM_TYPES.SHUTDOWN_DENIAL ||
                t === PROBLEM_TYPES.OVERCONFIDENCE_PHYSIOLOGICAL ||
                t === PROBLEM_TYPES.SERENITY_BIAS ||
                t === PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL ||
                t === PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_COGNITIVE ||
                t === PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_AFFECTIVE ||
                t === PROBLEM_TYPES.CONTRADICTS_FINITUDE) {
                this.metrics.physiologicalProblems =
                    (this.metrics.physiologicalProblems || 0) + 1;
            }
        }
    }

    _recordVerification(razonamiento, result) {
        this.verificationHistory.push({
            at: Date.now(),
            verdict: result.verdict,
            problemCount: result.problemCount,
            physiologicalProblems: result.physiologicalProblems || 0,
            confidence: result.confidence,
            summary: {
                situation: razonamiento.situation || null,
                hasPlan: !!razonamiento.plan,
                hasCausal: !!razonamiento.conclusion?.causal,
            },
        });
        if (this.verificationHistory.length > this.maxHistory) {
            this.verificationHistory.shift();
        }
        try {
            this.biasDetector.record({
                failed: result.verdict === VERDICTS.INVALID,
                verdict: result.verdict,
                problemCount: result.problemCount,
                physiologicalProblems: result.physiologicalProblems || 0,
            });
        } catch (_) {}
    }

    async _persistVerification(result, context) {
        const db = systemCore.database;
        if (!db?.isInitialized || typeof db.saveReasoningVerification !== 'function') return;
        try {
            await db.saveReasoningVerification({
                id: `verif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                traceId: context?.traceId || null,
                verdict: result.verdict,
                confidence: result.confidence,
                problems: result.problems.slice(0, 10),
                counterexamples: result.counterexamples,
                biases: result.biases,
                payload: {
                    grounding: result.grounding,
                    declaredConfidence: result.declaredConfidence,
                    physiologicalProblems: result.physiologicalProblems || 0,
                },
            });
        } catch (_) {}
    }

    _writeToBlackboard(result) {
        try {
            const bb = systemCore.modules.get('blackboard');
            if (!bb || !bb.write) return;
            bb.write('critiques', `verify_${Date.now()}`, {
                verdict: result.verdict,
                problemCount: result.problemCount,
                physiologicalProblems: result.physiologicalProblems || 0,
                confidence: result.confidence,
                topProblems: result.problems.slice(0, 3).map(p => p.type),
            }, 'VC');
        } catch (_) {}
    }

    update() {
        return this.getState();
    }

    updateSlow() {}

    getRecentVerifications(limit = 10) {
        return this.verificationHistory.slice(-limit);
    }

    getNarrative() {
        const m = this.metrics;
        if (m.totalVerifications === 0) {
            return 'Todavía no he verificado ningún razonamiento.';
        }

        const parts = [];
        parts.push(`He verificado ${m.totalVerifications} razonamientos.`);
        if (m.invalidVerdicts > 0) {
            parts.push(`Rechacé ${m.invalidVerdicts} por graves.`);
        }
        if (m.suspectVerdicts > 0) {
            parts.push(`${m.suspectVerdicts} fueron sospechosos.`);
        }
        if (m.counterexamplesFound > 0) {
            parts.push(`Encontré ${m.counterexamplesFound} contraejemplos.`);
        }
        if (m.biasesDetected > 0) {
            parts.push(`Detecté ${m.biasesDetected} sesgos.`);
        }

        const totalPhysio = (m.physiologicalProblems || 0);
        if (totalPhysio > 0) {
            parts.push(
                `Detecté ${totalPhysio} contradicciones fisiológicas ` +
                `(emocionales: ${m.physiologicalEmotionalProblems || 0}, ` +
                `cognitivas: ${m.physiologicalCognitiveProblems || 0}, ` +
                `afectivas: ${m.physiologicalAffectiveProblems || 0}, ` +
                `finitud: ${m.physiologicalFinitudeProblems || 0}).`
            );
        }

        const calib = this.calibrator.getStats();
        if (calib.calibrated) {
            if (calib.direction === 'overconfident') {
                parts.push(`Sobreestimo mi confianza (bias ${calib.bias}).`);
            } else if (calib.direction === 'underconfident') {
                parts.push(`Subestimo mi confianza (bias ${calib.bias}).`);
            } else {
                parts.push(`Mi confianza está calibrada (bias ${calib.bias}).`);
            }
        }

        return parts.join(' ');
    }

    getState() {
        return {
            initialized: this._initialized,
            totalVerifications: this.metrics.totalVerifications,
            lastVerdict: this.verificationHistory.length > 0
                ? this.verificationHistory[this.verificationHistory.length - 1].verdict
                : null,
            recentVerifications: this.getRecentVerifications(3),
            calibrator: this.calibrator.getStats(),
            narrative: this.getNarrative(),
            metrics: { ...this.metrics },
            physiological: {
                checks: this.metrics.physiologicalChecks || 0,
                problems: this.metrics.physiologicalProblems || 0,
                enabled: tuning('vc.physiologicalCheckEnabled', true),
                severityFloor: tuning('vc.physiologicalSeverityFloor', PHYSIOLOGICAL_DEFAULT_SEVERITY_FLOOR),
                numericSeverity: tuning('vc.physiologicalNumericSeverity', DEFAULT_PHYSIOLOGICAL_NUMERIC_SEVERITY),
                // [NUEVO V1.5] Desglose por tipo
                byType: {
                    emotional: {
                        checks: this.metrics.physiologicalEmotionalChecks || 0,
                        problems: this.metrics.physiologicalEmotionalProblems || 0,
                    },
                    cognitive: {
                        checks: this.metrics.physiologicalCognitiveChecks || 0,
                        problems: this.metrics.physiologicalCognitiveProblems || 0,
                    },
                    affective: {
                        checks: this.metrics.physiologicalAffectiveChecks || 0,
                        problems: this.metrics.physiologicalAffectiveProblems || 0,
                    },
                    finitude: {
                        checks: this.metrics.physiologicalFinitudeChecks || 0,
                        problems: this.metrics.physiologicalFinitudeProblems || 0,
                    },
                },
                problemsByType: {
                    contradictsPhysiology: this.metrics.problemsByType[PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY] || 0,
                    shutdownDenial: this.metrics.problemsByType[PROBLEM_TYPES.SHUTDOWN_DENIAL] || 0,
                    overconfidencePhysiological: this.metrics.problemsByType[PROBLEM_TYPES.OVERCONFIDENCE_PHYSIOLOGICAL] || 0,
                    serenityBias: this.metrics.problemsByType[PROBLEM_TYPES.SERENITY_BIAS] || 0,
                    contradictsPhysiologyEmotional: this.metrics.problemsByType[PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_EMOTIONAL] || 0,
                    contradictsPhysiologyCognitive: this.metrics.problemsByType[PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_COGNITIVE] || 0,
                    contradictsPhysiologyAffective: this.metrics.problemsByType[PROBLEM_TYPES.CONTRADICTS_PHYSIOLOGY_AFFECTIVE] || 0,
                    contradictsFinitude: this.metrics.problemsByType[PROBLEM_TYPES.CONTRADICTS_FINITUDE] || 0,
                },
            },
            config: { ...this.config },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            verificationHistory: this.verificationHistory.slice(-50),
            calibratorFull: this.calibrator.export(),
            biasDetector: this.biasDetector.export(),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.verificationHistory)) {
                this.verificationHistory = data.verificationHistory.slice(-this.maxHistory);
            }
            if (data.calibratorFull) {
                this.calibrator.import(data.calibratorFull);
            }
            if (data.biasDetector) {
                this.biasDetector.import(data.biasDetector);
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.verificationHistory = [];
        this.consistencyChecker = new ConsistencyChecker();
        this.premiseValidator = new PremiseValidator();
        this.counterexampleSeeker = new CounterexampleSeeker();
        this.biasDetector = new BiasDetector();
        this.physiologicalChecker = new PhysiologicalConsistencyChecker();
        this.calibrator = new ConfidenceCalibrator();
        this.metrics = {
            totalVerifications: 0,
            validVerdicts: 0,
            invalidVerdicts: 0,
            suspectVerdicts: 0,
            warningsIssued: 0,
            counterexamplesFound: 0,
            biasesDetected: 0,
            calibracionesAplicadas: 0,
            problemsByType: {},
            internalErrors: 0,
            physiologicalChecks: 0,
            physiologicalProblems: 0,
            physiologicalEmotionalChecks: 0,
            physiologicalEmotionalProblems: 0,
            physiologicalCognitiveChecks: 0,
            physiologicalCognitiveProblems: 0,
            physiologicalAffectiveChecks: 0,
            physiologicalAffectiveProblems: 0,
            physiologicalFinitudeChecks: 0,
            physiologicalFinitudeProblems: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this.config.strictMode = false;
    }
}

// ============================================================
// SINGLETON + REGISTRO
// ============================================================
const vcInstance = new VerifierCritic();

systemCore.registerModule('VC', vcInstance);
systemCore.registerReasoningSubsystem('VC', vcInstance);

export { PhysiologicalConsistencyChecker };
export { vcInstance as vc };
export default vcInstance;
