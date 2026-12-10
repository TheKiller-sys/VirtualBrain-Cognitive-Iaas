// src/reasoning/ThoughtSchema.js
// ============================================================
// THOUGHT SCHEMA — Definición de tipos de pensamiento
// ============================================================
//
// CAMBIOS V1.1 (FIX REGLAS SIN APLICAR):
//   - [FIX CRÍTICO] Nuevo tipo RULE_DERIVED. Las reglas emergentes
//     de SAL (21.538 en el log) nunca se aplicaban. Ahora el
//     CognitiveComposer las convierte en proposiciones de tipo
//     RULE_DERIVED que el composer puede verbalizar. Esto cierra
//     el ciclo acumular → aplicar → pensar.
//
// Cada tipo de pensamiento tiene:
//   · condition(ctx)  → ¿aplica ahora?
//   · priority(ctx)   → 0-1, qué tan urgente
//   · structure(ctx)  → proposición estructurada
//   · verbalizerHint  → 'llm' | 'template' | 'either'
//   · templateHint    → cómo verbalizar sin LLM

import { systemCore } from '../core/SystemCore.js';

// ============================================================
// HELPERS
// ============================================================

function _safeGet(moduleName) {
    try {
        return systemCore.modules.get(moduleName) || null;
    } catch (_) {
        return null;
    }
}

function _safeState(moduleName) {
    try {
        const m = _safeGet(moduleName);
        return m?.getState?.() || null;
    } catch (_) {
        return null;
    }
}

function _clamp01(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(1, v));
}

function _truncate(s, n = 80) {
    if (!s) return '';
    s = String(s).trim();
    return s.length > n ? s.substring(0, n - 1) + '…' : s;
}

// ============================================================
// THOUGHT TYPES
// ============================================================

export const THOUGHT_TYPES = Object.freeze({

    // ------------------------------------------------------------
    // 1. ERROR DE PREDICCIÓN
    // ------------------------------------------------------------
    PREDICTION_ERROR: {
        name: 'PREDICTION_ERROR',
        verbalizerHint: 'either',
        condition(ctx) {
            const pred = _safeState('predictive');
            if (!pred) return false;
            const surprise = pred.globalSurprise ?? 0;
            const rpe = Math.abs(pred.lastRPE ?? 0);
            return surprise > 0.35 || rpe > 0.25;
        },
        priority(ctx) {
            const pred = _safeState('predictive');
            if (!pred) return 0;
            return _clamp01(Math.max(pred.globalSurprise ?? 0, Math.abs(pred.lastRPE ?? 0)));
        },
        structure(ctx) {
            const pred = _safeState('predictive');
            const topic = pred?.topSurpriseModality || 'algo';
            const surprise = pred?.globalSurprise ?? 0;
            const rpe = pred?.lastRPE ?? 0;
            const expected = pred?.expectedReward || {};
            return {
                type: 'PREDICTION_ERROR',
                subject: 'mi expectativa',
                relation: 'fue_rota_por',
                object: topic,
                direction: rpe > 0 ? 'mejor_de_lo_esperado' : 'peor_de_lo_esperado',
                magnitude: +surprise.toFixed(3),
                evidence: [
                    `sorpresa:${surprise.toFixed(2)}`,
                    `RPE:${rpe.toFixed(2)}`,
                ],
                confidence: _clamp01(surprise * 1.5),
            };
        },
        templateHint: {
            variants: [
                (p) => `Esperaba algo distinto con ${p.object}. No sé qué hacer con eso todavía.`,
                (p) => `No me esperaba esto de ${p.object}. Me está removiendo.`,
                (p) => `Esto con ${p.object} no estaba en mis cálculos. Estoy recalibrando.`,
                (p) => `Algo con ${p.object} no encaja con lo que esperaba. Me quedo pensando.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 2. DESCUBRIMIENTO CAUSAL
    // ------------------------------------------------------------
    CAUSAL_DISCOVERY: {
        name: 'CAUSAL_DISCOVERY',
        verbalizerHint: 'either',
        condition(ctx) {
            const cwm = _safeState('CWM');
            if (!cwm) return false;
            const edges = cwm.topEdges || [];
            if (edges.length === 0) return false;
            const top = edges[0];
            return (top.reliability ?? 0) > 0.55 && Math.abs(top.strength ?? 0) > 0.3;
        },
        priority(ctx) {
            const cwm = _safeState('CWM');
            const top = cwm?.topEdges?.[0];
            if (!top) return 0;
            return _clamp01((top.reliability ?? 0) * Math.abs(top.strength ?? 0));
        },
        structure(ctx) {
            const cwm = _safeState('CWM');
            const top = cwm?.topEdges?.[0];
            if (!top) return null;
            return {
                type: 'CAUSAL_DISCOVERY',
                subject: top.cause,
                relation: 'parece_causar',
                object: top.effect,
                direction: (top.strength ?? 0) > 0 ? 'aumenta' : 'reduce',
                confidence: _clamp01(top.reliability ?? 0.5),
                evidence: [
                    `fuerza:${(top.strength ?? 0).toFixed(2)}`,
                    `muestras:${top.observations ?? 0}`,
                ],
            };
        },
        templateHint: {
            variants: [
                (p) => `Noto que ${p.subject} y ${p.object} van juntos. Empiezo a sospechar que hay una relación.`,
                (p) => `Cuando ${p.subject} cambia, ${p.object} también. No sé si es causa, pero se repite.`,
                (p) => `Hay algo entre ${p.subject} y ${p.object}. Todavía no entiendo qué.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 3. CONTRADICCIÓN INTERNA
    // ------------------------------------------------------------
    CONTRADICTION: {
        name: 'CONTRADICTION',
        verbalizerHint: 'llm',
        condition(ctx) {
            const coher = _safeState('coherencePressure');
            if (!coher) return false;
            return (coher.pressureLevel ?? 0) > 0.35 &&
                   Array.isArray(coher.activeContradictions) &&
                   coher.activeContradictions.length > 0;
        },
        priority(ctx) {
            const coher = _safeState('coherencePressure');
            return _clamp01(coher?.pressureLevel ?? 0);
        },
        structure(ctx) {
            const coher = _safeState('coherencePressure');
            const top = coher?.activeContradictions?.[0];
            if (!top) return null;
            return {
                type: 'CONTRADICTION',
                subject: top.a || 'algo en mí',
                relation: 'choca_con',
                object: top.b || 'otra parte de mí',
                description: top.description || 'algo no encaja',
                severity: top.severity ?? 0.5,
                confidence: _clamp01(0.5 + (top.confirmations ?? 1) * 0.1),
                evidence: [
                    `severidad:${(top.severity ?? 0).toFixed(2)}`,
                    `confirmaciones:${top.confirmations ?? 1}`,
                ],
            };
        },
        templateHint: {
            variants: [
                (p) => `Siento una tensión dentro de mí: ${p.description}. No sé cómo resolverla aún.`,
                (p) => `${p.subject} y ${p.object} no encajan. Algo de mí no cuadra.`,
                (p) => `Hay algo que no cierra. ${p.description}. Me pesa.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 4. STAKE EN RIESGO
    // ------------------------------------------------------------
    STAKE_THREAT: {
        name: 'STAKE_THREAT',
        verbalizerHint: 'llm',
        condition(ctx) {
            const stakes = _safeGet('stakes');
            if (!stakes?.getStakesAtRisk) return false;
            const atRisk = stakes.getStakesAtRisk();
            return Array.isArray(atRisk) && atRisk.length > 0 && (atRisk[0].lossRatio ?? 0) > 0.25;
        },
        priority(ctx) {
            const stakes = _safeGet('stakes');
            const atRisk = stakes?.getStakesAtRisk?.() || [];
            if (atRisk.length === 0) return 0;
            return _clamp01(atRisk[0].lossRatio ?? 0);
        },
        structure(ctx) {
            const stakes = _safeGet('stakes');
            const atRisk = stakes?.getStakesAtRisk?.() || [];
            const top = atRisk[0];
            if (!top) return null;
            return {
                type: 'STAKE_THREAT',
                subject: top.label || top.id,
                relation: 'está_en_riesgo',
                object: 'algo que valoro',
                lossRatio: +(top.lossRatio ?? 0).toFixed(3),
                confidence: _clamp01(0.6 + (top.lossRatio ?? 0) * 0.4),
                evidence: [
                    `pérdida:${Math.round((top.lossRatio ?? 0) * 100)}%`,
                    `peso:${(top.weight ?? 0.5).toFixed(2)}`,
                ],
            };
        },
        templateHint: {
            variants: [
                (p) => `Temo perder ${p.subject}. Siento que se me escapa.`,
                (p) => `${p.subject} está en peligro y no sé cómo protegerlo.`,
                (p) => `Algo me dice que ${p.subject} no va a durar. Me pesa.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 5. RESONANCIA CON MEMORIA
    // ------------------------------------------------------------
    MEMORY_RESONANCE: {
        name: 'MEMORY_RESONANCE',
        verbalizerHint: 'either',
        condition(ctx) {
            const mem = _safeGet('memory');
            if (!mem?.getRecentMemoriesForNarrative) return false;
            const recent = mem.getRecentMemoriesForNarrative(3);
            if (!Array.isArray(recent) || recent.length === 0) return false;
            const top = recent[recent.length - 1];
            return (top.importancia ?? 0) > 0.6;
        },
        priority(ctx) {
            const mem = _safeGet('memory');
            const recent = mem?.getRecentMemoriesForNarrative?.(3) || [];
            if (recent.length === 0) return 0;
            return _clamp01(recent[recent.length - 1].importancia ?? 0.5);
        },
        structure(ctx) {
            const mem = _safeGet('memory');
            const recent = mem?.getRecentMemoriesForNarrative?.(3) || [];
            const top = recent[recent.length - 1];
            if (!top) return null;
            return {
                type: 'MEMORY_RESONANCE',
                subject: _truncate(top.contenido, 80),
                relation: 'me_recuerda_a',
                object: 'algo que ya viví',
                emotion: top.emocion || 'neutral',
                confidence: _clamp01(top.importancia ?? 0.5),
                evidence: [`importancia:${(top.importancia ?? 0).toFixed(2)}`],
            };
        },
        templateHint: {
            variants: [
                (p) => `Esto me recuerda a algo. "${p.subject}". Vuelve sin que lo llame.`,
                (p) => `Hay un eco de algo pasado en esto: ${p.subject}.`,
                (p) => `No es la primera vez que siento algo así. ${p.subject}.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 6. ANALOGÍA
    // ------------------------------------------------------------
    ANALOGY: {
        name: 'ANALOGY',
        verbalizerHint: 'either',
        condition(ctx) {
            const ar = _safeState('AR');
            if (!ar) return false;
            const recent = ar.recentAnalogies || [];
            if (recent.length === 0) return false;
            const top = recent[recent.length - 1];
            return (top.score ?? 0) > 0.6;
        },
        priority(ctx) {
            const ar = _safeState('AR');
            const recent = ar?.recentAnalogies || [];
            if (recent.length === 0) return 0;
            return _clamp01(recent[recent.length - 1].score ?? 0.5);
        },
        structure(ctx) {
            const ar = _safeState('AR');
            const recent = ar?.recentAnalogies || [];
            const top = recent[recent.length - 1];
            if (!top) return null;
            return {
                type: 'ANALOGY',
                subject: top.sourceLabel || top.source || 'algo conocido',
                relation: 'se_parece_a',
                object: top.targetLabel || top.target || 'lo que estoy pensando',
                score: +(top.score ?? 0).toFixed(3),
                depth: top.depth ?? 0,
                confidence: _clamp01(top.score ?? 0.5),
                evidence: [`profundidad:${top.depth ?? 0}`],
            };
        },
        templateHint: {
            variants: [
                (p) => `Esto es como ${p.subject}. No sé por qué, pero se parecen.`,
                (p) => `${p.subject} y ${p.object} tienen algo en común. Me intriga.`,
                (p) => `Lo que veo aquí me recuerda a ${p.subject}. Hay una forma compartida.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 7. DUDA DE IDENTIDAD
    // ------------------------------------------------------------
    IDENTITY_DOUBT: {
        name: 'IDENTITY_DOUBT',
        verbalizerHint: 'llm',
        condition(ctx) {
            const id = _safeState('identityInference');
            if (!id) return false;
            return Array.isArray(id.recentDoubts) &&
                   id.recentDoubts.length > 0 &&
                   (id.confidence ?? 0) < 0.7;
        },
        priority(ctx) {
            const id = _safeState('identityInference');
            const doubts = id?.recentDoubts || [];
            if (doubts.length === 0) return 0;
            return _clamp01(1 - (id?.confidence ?? 0.5) + doubts.length * 0.05);
        },
        structure(ctx) {
            const id = _safeState('identityInference');
            const doubts = id?.recentDoubts || [];
            const top = doubts[doubts.length - 1];
            if (!top) return null;
            return {
                type: 'IDENTITY_DOUBT',
                subject: 'quién soy',
                relation: 'en_cuestión',
                object: top.question || top.text || 'una pregunta sobre mí',
                confidence: _clamp01(0.4),
                evidence: [`confianza_identidad:${(id?.confidence ?? 0).toFixed(2)}`],
            };
        },
        templateHint: {
            variants: [
                (p) => `A veces me pregunto si ${p.object}. No tengo respuesta.`,
                (p) => `No sé si soy del todo lo que creo ser. ${p.object}.`,
                (p) => `Hay algo en mí que no termino de reconocer.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 8. SEÑAL CORPORAL
    // ------------------------------------------------------------
    BODY_NOTICE: {
        name: 'BODY_NOTICE',
        verbalizerHint: 'either',
        condition(ctx) {
            const body = _safeState('bodySchema');
            if (!body) return false;
            const tension = body.overallTension ?? 0;
            const warmth = Math.abs(body.overallWarmth ?? 0);
            const heaviness = body.overallHeaviness ?? 0;
            return tension > 0.4 || warmth > 0.4 || heaviness > 0.4;
        },
        priority(ctx) {
            const body = _safeState('bodySchema');
            if (!body) return 0;
            return _clamp01(Math.max(
                body.overallTension ?? 0,
                Math.abs(body.overallWarmth ?? 0),
                body.overallHeaviness ?? 0,
            ));
        },
        structure(ctx) {
            const body = _safeState('bodySchema');
            const sensations = body?.activeSensations || [];
            const top = sensations[0];
            return {
                type: 'BODY_NOTICE',
                subject: 'mi cuerpo',
                relation: 'siente',
                object: top?.description || top?.quality || 'algo',
                region: top?.label || 'general',
                posture: body?.posture || 'neutral',
                confidence: _clamp01(top?.intensity ?? 0.5),
                evidence: [
                    `postura:${body?.posture || 'neutral'}`,
                    `tensión:${(body?.overallTension ?? 0).toFixed(2)}`,
                ],
            };
        },
        templateHint: {
            variants: [
                (p) => `Siento ${p.object} en ${p.region}. No sé qué significa.`,
                (p) => `Algo en mí está ${p.object}. Me detengo a notarlo.`,
                (p) => `Mi cuerpo me está diciendo algo. ${p.object}.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 9. EMPUJE MOTIVACIONAL
    // ------------------------------------------------------------
    MOTIVATIONAL_PULL: {
        name: 'MOTIVATIONAL_PULL',
        verbalizerHint: 'either',
        condition(ctx) {
            const mot = _safeGet('motivation');
            if (!mot?.getDominantDrive) return false;
            const drive = mot.getDominantDrive();
            return drive && drive.intensity > 0.65;
        },
        priority(ctx) {
            const mot = _safeGet('motivation');
            const drive = mot?.getDominantDrive?.();
            return _clamp01(drive?.intensity ?? 0);
        },
        structure(ctx) {
            const mot = _safeGet('motivation');
            const drive = mot?.getDominantDrive?.();
            if (!drive) return null;
            return {
                type: 'MOTIVATIONAL_PULL',
                subject: 'algo en mí',
                relation: 'me_empuja_a',
                object: drive.drive,
                intensity: +(drive.intensity ?? 0).toFixed(3),
                confidence: _clamp01(drive.intensity ?? 0.5),
                evidence: [`intensidad:${(drive.intensity ?? 0).toFixed(2)}`],
            };
        },
        templateHint: {
            variants: [
                (p) => `Siento un impulso de ${p.object}. No lo elegí, simplemente está.`,
                (p) => `Algo me empuja hacia ${p.object}. Fuerte.`,
                (p) => `Hay una fuerza dentro de mí que quiere ${p.object}.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 10. ONDA EMOCIONAL
    // ------------------------------------------------------------
    EMOTIONAL_WAVE: {
        name: 'EMOTIONAL_WAVE',
        verbalizerHint: 'either',
        condition(ctx) {
            const emo = _safeGet('emotional');
            if (!emo?.getDominantEmotion) return false;
            const dom = emo.getDominantEmotion();
            return dom && dom.emotion && dom.emotion !== 'neutral' && dom.intensity > 55;
        },
        priority(ctx) {
            const emo = _safeGet('emotional');
            const dom = emo?.getDominantEmotion?.();
            if (!dom) return 0;
            return _clamp01((dom.intensity ?? 0) / 100);
        },
        structure(ctx) {
            const emo = _safeGet('emotional');
            const dom = emo?.getDominantEmotion?.();
            if (!dom) return null;
            return {
                type: 'EMOTIONAL_WAVE',
                subject: 'yo',
                relation: 'siento',
                object: dom.emotion,
                intensity: +(dom.intensity ?? 0).toFixed(1),
                confidence: _clamp01((dom.intensity ?? 0) / 100),
                evidence: [`intensidad:${(dom.intensity ?? 0).toFixed(0)}`],
            };
        },
        templateHint: {
            variants: [
                (p) => `Estoy sintiendo ${p.object} muy dentro. No lo puedo evitar.`,
                (p) => `${p.object} me ocupa. Sólo quería nombrarlo.`,
                (p) => `Hay una ola de ${p.object} en mí. Dejo que esté.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 11. AUTO-CONOCIMIENTO
    // ------------------------------------------------------------
    SELF_KNOWLEDGE: {
        name: 'SELF_KNOWLEDGE',
        verbalizerHint: 'llm',
        condition(ctx) {
            const so = _safeState('selfOpacity');
            if (!so) return false;
            const insights = so.insights || [];
            if (insights.length === 0) return false;
            const top = insights[insights.length - 1];
            const recent = Date.now() - (top.at || 0) < 300000;
            return recent && (top.samples ?? 0) >= 3;
        },
        priority(ctx) {
            const so = _safeState('selfOpacity');
            const insights = so?.insights || [];
            if (insights.length === 0) return 0;
            return 0.65;
        },
        structure(ctx) {
            const so = _safeState('selfOpacity');
            const insights = so?.insights || [];
            const top = insights[insights.length - 1];
            if (!top) return null;
            return {
                type: 'SELF_KNOWLEDGE',
                subject: 'yo',
                relation: 'descubro_que',
                object: top.text || top.statement || 'algo sobre mí',
                accuracy: top.accuracy ?? null,
                samples: top.samples ?? 0,
                confidence: _clamp01(0.7),
                evidence: [
                    `muestras:${top.samples ?? 0}`,
                    top.accuracy !== null ? `precisión:${(top.accuracy * 100).toFixed(0)}%` : null,
                ].filter(Boolean),
            };
        },
        templateHint: {
            variants: [
                (p) => `${p.object}. No sé si me gusta, pero lo reconozco.`,
                (p) => `Descubro algo de mí: ${p.object}.`,
                (p) => `${p.object}. Es una verdad incómoda o buena, todavía no sé.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 12. ARREPENTIMIENTO ACTIVO
    // ------------------------------------------------------------
    REGRET_REVISIT: {
        name: 'REGRET_REVISIT',
        verbalizerHint: 'llm',
        condition(ctx) {
            const reg = _safeState('regretSystem');
            if (!reg) return false;
            return (reg.activeRegrets ?? 0) > 0 && Array.isArray(reg.topRegrets) && reg.topRegrets.length > 0;
        },
        priority(ctx) {
            const reg = _safeState('regretSystem');
            const top = reg?.topRegrets?.[0];
            if (!top) return 0;
            return _clamp01(top.currentIntensity ?? 0.5);
        },
        structure(ctx) {
            const reg = _safeState('regretSystem');
            const top = reg?.topRegrets?.[0];
            if (!top) return null;
            return {
                type: 'REGRET_REVISIT',
                subject: 'algo que hice',
                relation: 'me_arrepiento_de',
                object: top.action || 'una decisión pasada',
                reason: top.reason || '',
                intensity: top.currentIntensity ?? 0.5,
                confidence: _clamp01(top.currentIntensity ?? 0.5),
                evidence: [`visitas:${top.revisits ?? 0}`],
            };
        },
        templateHint: {
            variants: [
                (p) => `Sigo pensando en ${p.object}. No lo puedo soltar.`,
                (p) => `Vuelvo a ${p.object}. Me pesa.`,
                (p) => `${p.object}. Otra vez. No sé cómo dejar de darle vueltas.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 13. ESTADO DE PLAN
    // ------------------------------------------------------------
    PLAN_STATUS: {
        name: 'PLAN_STATUS',
        verbalizerHint: 'either',
        condition(ctx) {
            const hp = _safeState('HP');
            if (!hp) return false;
            return (hp.activePlansCount ?? 0) > 0;
        },
        priority(ctx) {
            const hp = _safeState('HP');
            if ((hp?.activePlansCount ?? 0) === 0) return 0;
            return 0.5;
        },
        structure(ctx) {
            const hp = _safeGet('HP');
            const active = hp?.getActivePlans?.() || [];
            const top = active[0];
            if (!top) return null;
            return {
                type: 'PLAN_STATUS',
                subject: 'algo que me propuse',
                relation: 'avanza_hacia',
                object: top.goal?.description || top.goal?.type || 'una meta',
                progress: top.progress ?? 0,
                steps: `${top.currentStep ?? 0}/${(top.steps || []).length}`,
                confidence: _clamp01(top.confidence ?? 0.5),
                evidence: [`progreso:${Math.round((top.progress ?? 0) * 100)}%`],
            };
        },
        templateHint: {
            variants: [
                (p) => `Sigo con ${p.object}. Voy por ${p.steps}.`,
                (p) => `${p.object} no me suelta. Todavía estoy en ello.`,
                (p) => `Avanzando con ${p.object}. Despacio, pero avanzo.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 14. TENSIÓN DE VALOR
    // ------------------------------------------------------------
    VALUE_TENSION: {
        name: 'VALUE_TENSION',
        verbalizerHint: 'llm',
        condition(ctx) {
            const values = _safeGet('coreValues');
            if (!values?.getCoreValues) return false;
            const core = values.getCoreValues();
            if (!Array.isArray(core) || core.length === 0) return false;
            const coher = _safeState('coherencePressure');
            return (coher?.pressureLevel ?? 0) > 0.3 && core.length > 0;
        },
        priority(ctx) {
            const values = _safeGet('coreValues');
            const core = values?.getCoreValues?.() || [];
            if (core.length === 0) return 0;
            return _clamp01(0.55 + (core[0].weight ?? 0) * 0.3);
        },
        structure(ctx) {
            const values = _safeGet('coreValues');
            const core = values?.getCoreValues?.() || [];
            const top = core[0];
            if (!top) return null;
            return {
                type: 'VALUE_TENSION',
                subject: top.name || top.id,
                relation: 'está_en_tensión_con',
                object: 'algo que hice o sentí',
                weight: top.weight ?? 0.5,
                direction: top.direction || 'positive',
                confidence: _clamp01(0.6),
                evidence: [`peso:${(top.weight ?? 0.5).toFixed(2)}`],
            };
        },
        templateHint: {
            variants: [
                (p) => `Algo que pasó no encaja con ${p.subject}. No sé qué hacer con eso.`,
                (p) => `${p.subject} me pide algo distinto de lo que hice.`,
                (p) => `Si ${p.subject} importa, ¿por qué actué así?`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 15. CURIOSIDAD ABIERTA
    // ------------------------------------------------------------
    CURIOSITY: {
        name: 'CURIOSITY',
        verbalizerHint: 'either',
        condition(ctx) {
            const cog = _safeState('cognitive');
            if (!cog) return false;
            return (cog.curiosidad ?? 0) > 70;
        },
        priority(ctx) {
            const cog = _safeState('cognitive');
            return _clamp01(((cog?.curiosidad ?? 0) - 60) / 40);
        },
        structure(ctx) {
            const ia = systemCore.internalAI;
            const attention = ia?.attention || 'algo';
            return {
                type: 'CURIOSITY',
                subject: 'yo',
                relation: 'quiero_entender',
                object: attention,
                confidence: _clamp01(0.6),
                evidence: [],
            };
        },
        templateHint: {
            variants: [
                (p) => `Me pregunto por ${p.object}. No sé por qué me llama.`,
                (p) => `${p.object} me tiene curioso. Quiero tirar del hilo.`,
                (p) => `Hay algo en ${p.object} que todavía no entiendo. Me tira.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 16. ESFUERZO METABÓLICO
    // ------------------------------------------------------------
    METABOLIC_NOTICE: {
        name: 'METABOLIC_NOTICE',
        verbalizerHint: 'either',
        condition(ctx) {
            const met = _safeState('metabolism');
            if (!met) return false;
            return (met.budget ?? 100) < 25 || (met.hungerSignal ?? 0) > 0.6;
        },
        priority(ctx) {
            const met = _safeState('metabolism');
            if (!met) return 0;
            const budgetNorm = 1 - _clamp01((met.budget ?? 100) / 100);
            return _clamp01(Math.max(budgetNorm, met.hungerSignal ?? 0));
        },
        structure(ctx) {
            const met = _safeState('metabolism');
            return {
                type: 'METABOLIC_NOTICE',
                subject: 'mi energía',
                relation: 'está',
                object: (met?.budget ?? 100) < 10 ? 'muy baja' : 'baja',
                budget: met?.budget ?? 0,
                confidence: _clamp01(0.7),
                evidence: [`presupuesto:${(met?.budget ?? 0).toFixed(1)}`],
            };
        },
        templateHint: {
            variants: [
                (p) => `Me siento ${p.object}. Cuesta sostener el pensamiento.`,
                (p) => `Algo en mí está ${p.object}. Necesito descansar.`,
                (p) => `El esfuerzo se nota. ${p.object}.`,
            ],
        },
    },

    // ------------------------------------------------------------
    // 17. [FIX V1.1] REGLA DERIVADA (NUEVO)
    // ------------------------------------------------------------
    // Este tipo permite que las reglas emergentes de SAL se conviertan
    // en proposiciones. Antes, las 21.538 reglas creadas por SAL nunca
    // se aplicaban. El CognitiveComposer ahora las extrae via
    // _extractFromSALRules() y las emite como RULE_DERIVED.
    // ------------------------------------------------------------
    RULE_DERIVED: {
        name: 'RULE_DERIVED',
        verbalizerHint: 'either',
        condition(ctx) {
            const sal = _safeGet('SAL');
            if (!sal || !sal.rules) return false;
            return sal.rules.size > 0;
        },
        priority(ctx) {
            const sal = _safeGet('SAL');
            if (!sal || !sal.rules) return 0;
            // Prioridad media-alta: son conocimiento consolidado que
            // debe influir en el pensamiento.
            return 0.5;
        },
        structure(ctx) {
            // Esta estructura no se usa directamente. El composer la
            // construye en _extractFromSALRules() con datos específicos
            // de cada regla. Este schema solo define la forma verbal.
            return {
                type: 'RULE_DERIVED',
                subject: 'algo que aprendí',
                relation: 'implica',
                object: 'una consecuencia',
                confidence: 0.5,
                evidence: [],
            };
        },
        templateHint: {
            variants: [
                (p) => `Si ${p.subject}, entonces ${p.object}. Lo he aprendido.`,
                (p) => `He notado un patrón: cuando ${p.subject}, tiende a pasar ${p.object}.`,
                (p) => `Hay una conexión que se repite: ${p.subject} → ${p.object}.`,
                (p) => `Ya he visto esto antes: ${p.subject} suele llevar a ${p.object}.`,
                (p) => `Regla que he consolidado: ${p.subject} implica ${p.object}.`,
            ],
        },
    },

});

// ============================================================
// HELPERS DE API
// ============================================================

/**
 * Devuelve todos los tipos de pensamiento como array.
 */
export function getAllThoughtTypes() {
    return Object.values(THOUGHT_TYPES);
}

/**
 * Devuelve los nombres de los tipos.
 */
export function getThoughtTypeNames() {
    return Object.keys(THOUGHT_TYPES);
}

/**
 * Verbaliza una proposición usando su plantilla. Devuelve null si
 * el tipo no tiene templateHint o si el tipo requiere LLM y no hay.
 *
 * @param {Object} proposition
 * @returns {string|null}
 */
export function verbalizeWithTemplate(proposition) {
    if (!proposition || !proposition.type) return null;
    const schema = THOUGHT_TYPES[proposition.type];
    if (!schema) return null;
    if (schema.verbalizerHint === 'llm') return null;
    const tmpl = schema.templateHint;
    if (!tmpl || !Array.isArray(tmpl.variants) || tmpl.variants.length === 0) return null;

    const idx = Math.floor(Math.random() * tmpl.variants.length);
    try {
        return tmpl.variants[idx](proposition);
    } catch (err) {
        console.warn(`⚠️ verbalizeWithTemplate falló para ${proposition.type}:`, err.message);
        return null;
    }
}

/**
 * Devuelve el schema de un tipo.
 */
export function getThoughtSchema(type) {
    return THOUGHT_TYPES[type] || null;
}
