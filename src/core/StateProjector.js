// src/core/StateProjector.js
// V7.5.0 — Vista unificada del Yo con RESOLUCIÓN DE CONTRADICCIONES
//          + COOLDOWN CON RESET + 3 NUEVOS TIPOS.
//
// CAMBIOS V7.5.0 (sobre V7.4.1):
//   - [FIX BUG #4] Nuevos métodos públicos:
//       · `resolveContradiction(id, reason)` — elimina una Contradicción
//         concreta del array `_contradictions` cuando CoherenceArbiter
//         (u otro consumidor) reporta que ya está resuelta. Emite
//         `state_contradiction_resolved` y `state_coherence_violation_update`.
//       · `resolveContradictionsByType(type, reason)` — bulk-removal por
//         tipo. Útil para fallback y para `coherence_low` que se emite
//         repetidamente.
//       · `getActiveContradiction(id)` — lookup sin side-effect.
//       · `getActiveContradictions()` — lista de contradicciones activas
//         (las que siguen en `_contradictions`).
//     Antes: `_contradictions` solo se podaba por límite de tamaño
//     (slice(-100)). Una `drive_vs_pressure` resuelta hace 30 min seguía
//     en el array con datos obsoletos (`drive=seguridad` cuando
//     `dominantDrive` ya era `significado`). Los consumidores del
//     projector (dashboard, narrativa) veían contradicciones fantasma.
//   - [FIX BUG #4] `metrics.contradictionsResolved` ahora se incrementa
//     realmente. Antes existía en el objeto metrics pero nunca se
//     modificaba (quedaba a 0 para siempre).
//   - [FIX BUG #4] Cooldown por tipo se libera también al resolver: si
//     `resolveContradiction`/`resolveContradictionsByType` vacía todas
//     las contradicciones de un tipo, se elimina la entrada de
//     `_lastContradictionTypeAt` para que la próxima aparición dispare
//     de inmediato (sin esperar el cooldown largo).
//   - [FIX] `reset()` limpia contadores nuevos correctamente.
//   - [FIX] `exportData()` incluye `activeContradictions` (no solo el
//     histórico).
//
// CAMBIOS V7.4.1 (conservados): FIX CRÍTICO `_checkNeuralVsModules` en
//   bloque `calm vs ansiedad` — solo dispara si hay AMENAZA real
//   (fear/alertness elevados) Y red poco calmada Y ansiedad emocional
//   baja Y balance E/I no limpio. Evita flip-flop en estados regulados.
// CAMBIOS V7.4.0 (conservados): cooldown con reset + 3 tipos nuevos.
// CAMBIOS V7.3.9 (conservados): cache inteligente TTL 2s, forceRefresh,
//   forceCleanCache, getMemoryFootprint, _scoreNeural con guardas.
// CAMBIOS V7.3.8 (conservados): cooldowns por tipo.
// CAMBIOS V7.3.6 (conservados): _projectNeural verifica built/substrate.

import { systemCore } from './SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONTRADICTION TYPES
// ============================================================
export const CONTRADICTION_TYPES = Object.freeze({
    IDENTITY_MISMATCH: 'identity_mismatch',
    EMOTION_BODY_MISMATCH: 'emotion_body_mismatch',
    MOTIVATION_ACTION_MISMATCH: 'motivation_action_mismatch',
    VALUE_ACTION_MISMATCH: 'value_action_mismatch',
    BELIEF_EVIDENCE_MISMATCH: 'belief_evidence_mismatch',
    MEMORY_NARRATIVE_MISMATCH: 'memory_narrative_mismatch',
    STAKE_UNREALISTIC: 'stake_unrealistic',
    COHERENCE_LOW: 'coherence_low',
    NEURAL_VS_MODULES: 'neural_vs_modules',
    DRIVE_VS_PRESSURE: 'drive_vs_pressure',
    HEALTH_VS_STATUS: 'health_vs_status',
    SURPRISE_VS_EMOTION: 'surprise_vs_emotion',
});

class Contradiction {
    constructor({ type, a, b, description, severity = 0.5, source }) {
        this.id = `contra_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.type = type;
        this.a = a;
        this.b = b;
        this.description = description;
        this.severity = Math.max(0, Math.min(1, severity));
        this.source = source || 'stateProjector';
        this.detectedAt = Date.now();
    }

    toJSON() {
        return {
            id: this.id,
            type: this.type,
            a: typeof this.a === 'string' ? this.a.substring(0, 200) : this.a,
            b: typeof this.b === 'string' ? this.b.substring(0, 200) : this.b,
            description: this.description,
            severity: +this.severity.toFixed(3),
            source: this.source,
            detectedAt: this.detectedAt,
            ageMs: Date.now() - this.detectedAt,
        };
    }
}

// ============================================================
// COOLDOWNS POR TIPO DE CONTRADICCIÓN
// ============================================================
const CONTRADICTION_COOLDOWNS = Object.freeze({
    [CONTRADICTION_TYPES.IDENTITY_MISMATCH]: 30 * 60 * 1000,
    [CONTRADICTION_TYPES.BELIEF_EVIDENCE_MISMATCH]: 15 * 60 * 1000,
    [CONTRADICTION_TYPES.VALUE_ACTION_MISMATCH]: 10 * 60 * 1000,
    [CONTRADICTION_TYPES.STAKE_UNREALISTIC]: 10 * 60 * 1000,
    [CONTRADICTION_TYPES.EMOTION_BODY_MISMATCH]: 5 * 60 * 1000,
    [CONTRADICTION_TYPES.NEURAL_VS_MODULES]: 5 * 60 * 1000,
    [CONTRADICTION_TYPES.COHERENCE_LOW]: 5 * 60 * 1000,
    [CONTRADICTION_TYPES.MEMORY_NARRATIVE_MISMATCH]: 10 * 60 * 1000,
    [CONTRADICTION_TYPES.MOTIVATION_ACTION_MISMATCH]: 10 * 60 * 1000,
    [CONTRADICTION_TYPES.DRIVE_VS_PRESSURE]: 5 * 60 * 1000,
    [CONTRADICTION_TYPES.HEALTH_VS_STATUS]: 2 * 60 * 1000,
    [CONTRADICTION_TYPES.SURPRISE_VS_EMOTION]: 5 * 60 * 1000,
});

const DEFAULT_CONTRADICTION_COOLDOWN_MS = 5 * 60 * 1000;

// ============================================================
// STATE PROJECTOR V7.5.0
// ============================================================
export class StateProjector {
    constructor() {
        this._lastProjection = null;
        this._lastProjectionAt = 0;
        this._contradictions = [];
        this.maxContradictionsKept = tuning('stateProjector.maxContradictionsKept', 100);
        this._initialized = false;
        this._lastContradictionScanAt = 0;

        this._lastContradictionTypeAt = new Map();

        this.metrics = {
            projectionsComputed: 0,
            projectionsFromCache: 0,
            contradictionsDetected: 0,
            contradictionsResolved: 0,
            contradictionsSuppressed: 0,
            contradictionsReleased: 0,
            lastProjectionDurationMs: 0,
            byType: {},
            driveVsPressureChecks: 0,
            healthVsStatusChecks: 0,
            surpriseVsEmotionChecks: 0,
        };
    }

    async initialize() {
        this._initialized = true;
        systemCore.logSystem(
            '🔮 StateProjector V7.5.0 inicializado — cooldown con reset + 3 tipos nuevos ' +
            '+ fix calm vs ansiedad + resolución de contradicciones por id/tipo'
        );
    }

    /**
     * project() respeta el TTL del cache por defecto.
     * Solo recalcula si:
     *   · No hay proyección previa, o
     *   · El cache expiró (TTL 2000ms por defecto), o
     *   · options._hardForce === true (uso interno explícito).
     */
    project(options = {}) {
        const now = Date.now();
        const cacheTtl = tuning('stateProjector.cacheTtlMs', 2000);

        const wantForce = options._hardForce === true;
        if (!wantForce && this._lastProjection &&
            (now - this._lastProjectionAt) < cacheTtl) {
            this.metrics.projectionsFromCache++;
            return this._lastProjection;
        }

        const t0 = Date.now();

        try {
            const identity = this._projectIdentity();
            const feeling = this._projectFeeling();
            const wanting = this._projectWanting();
            const fearing = this._projectFearing();
            const believing = this._projectBelieving();
            const knowing = this._projectKnowing();
            const acting = this._projectActing();
            const neural = this._projectNeural();

            const layers = { identity, feeling, wanting, fearing, believing, knowing, acting, neural };

            const coherence = this._computeCoherence(layers);
            const contradictions = this._detectContradictions(layers);
            const narrative = this._composeNarrative({
                identity, feeling, wanting, fearing, believing, knowing, neural, coherence,
            });

            this._lastProjection = {
                at: now,
                simTime: systemCore.systemTime,
                system: {
                    stability: systemCore.systemState.stability,
                    performance: systemCore.systemState.performance,
                    consciousness: systemCore.systemState.consciousnessLevel,
                    emergency: systemCore.systemState.emergency,
                    cycles: systemCore.cycleCount,
                },
                identity,
                feeling,
                wanting,
                fearing,
                believing,
                knowing,
                acting,
                neural,
                coherence,
                contradictions,
                narrative,
            };
            this._lastProjectionAt = now;

            this.metrics.projectionsComputed++;
            this.metrics.lastProjectionDurationMs = Date.now() - t0;

            return this._lastProjection;
        } catch (err) {
            systemCore.logSystem(`Error en StateProjector.project: ${err.message}`, 'error');
            return {
                at: now,
                error: err.message,
                identity: null, feeling: null, wanting: null,
                fearing: null, believing: null, knowing: null,
                acting: null, neural: null,
                coherence: { global: 0, error: true },
                contradictions: [],
                narrative: 'No puedo verme a mí mismo ahora mismo.',
            };
        }
    }

    forceRefresh() {
        this._lastProjection = null;
        this._lastProjectionAt = 0;
        return this.project({ _hardForce: true });
    }

    forceCleanCache() {
        this._lastProjection = null;
        this._lastProjectionAt = 0;
    }

    // ============================================================
    // [FIX BUG #4] API DE RESOLUCIÓN DE CONTRADICCIONES
    // ============================================================
    /**
     * Elimina del array interno `_contradictions` la contradicción con
     * el id indicado. Emite `state_contradiction_resolved` y marca la
     * proyección como "sucia" para forzar recálculo en la próxima
     * llamada a `project()`.
     *
     * Devuelve `true` si la contradicción existía y fue eliminada.
     */
    resolveContradiction(id, reason = 'unknown') {
        if (!id || typeof id !== 'string') return false;

        const idx = this._contradictions.findIndex(c => c.id === id);
        if (idx < 0) return false;

        const removed = this._contradictions.splice(idx, 1)[0];
        this.metrics.contradictionsResolved++;

        this._maybeReleaseTypeCooldown(removed.type);

        this._invalidateProjectionAfterResolve();

        try {
            systemCore.dispatchEvent('state_contradiction_resolved', {
                id: removed.id,
                type: removed.type,
                reason,
                ageMs: Date.now() - removed.detectedAt,
                at: Date.now(),
            });
        } catch (_) {}

        if (process.env.VERBOSE_LOGS === 'true') {
            systemCore.logSystem(
                `🔮 StateProjector: contradicción ${removed.type} resuelta ` +
                `(${reason}, edad ${((Date.now() - removed.detectedAt) / 1000).toFixed(0)}s)`,
                'system'
            );
        }

        return true;
    }

    /**
     * Elimina todas las contradicciones del tipo indicado.
     * Devuelve el número de elementos eliminados.
     */
    resolveContradictionsByType(type, reason = 'unknown') {
        if (!type) return 0;

        const before = this._contradictions.length;
        const removed = [];

        this._contradictions = this._contradictions.filter(c => {
            if (c.type === type) {
                removed.push(c);
                return false;
            }
            return true;
        });

        const count = before - this._contradictions.length;
        if (count === 0) return 0;

        this.metrics.contradictionsResolved += count;

        this._maybeReleaseTypeCooldown(type);

        this._invalidateProjectionAfterResolve();

        try {
            systemCore.dispatchEvent('state_contradiction_resolved', {
                type,
                count,
                reason,
                ids: removed.map(c => c.id),
                at: Date.now(),
            });
        } catch (_) {}

        if (process.env.VERBOSE_LOGS === 'true') {
            systemCore.logSystem(
                `🔮 StateProjector: ${count} contradicción(es) de tipo "${type}" resueltas ` +
                `(${reason})`,
                'system'
            );
        }

        return count;
    }

    /**
     * Devuelve la contradicción activa con el id indicado, o `null`.
     * Sin side effects.
     */
    getActiveContradiction(id) {
        if (!id) return null;
        const found = this._contradictions.find(c => c.id === id);
        return found ? found.toJSON() : null;
    }

    /**
     * Devuelve el array de contradicciones activas serializadas.
     * Sin side effects.
     */
    getActiveContradictions() {
        return this._contradictions.map(c => c.toJSON());
    }

    /**
     * Cuenta las contradicciones activas por tipo.
     * Sin side effects.
     */
    getActiveContradictionsByType() {
        const counts = {};
        for (const c of this._contradictions) {
            counts[c.type] = (counts[c.type] || 0) + 1;
        }
        return counts;
    }

    _maybeReleaseTypeCooldown(type) {
        if (!type) return;
        const stillActive = this._contradictions.some(c => c.type === type);
        if (!stillActive) {
            this._lastContradictionTypeAt.delete(type);
        }
    }

    _invalidateProjectionAfterResolve() {
        if (this._lastProjection) {
            this._lastProjection.contradictions = this._contradictions
                .slice(-20)
                .map(c => c.toJSON());
            this._lastProjectionAt = 0;
        }
    }

    // ============================================================
    // PROYECCIÓN POR CAPA
    // ============================================================
    _projectIdentity() {
        const selfCore = systemCore.selfCore;
        const identity = systemCore.modules.get('identityInference');
        const continuity = systemCore.modules.get('continuity');

        const selfCoreState = selfCore?.getState?.() || {};
        const identityState = identity?.getState?.() || {};
        const continuityState = continuity?.getState?.() || {};

        return {
            selfIntensity: selfCoreState.selfIntensity ?? 0,
            selfAwareness: selfCoreState.selfAwareness ?? 0,
            coherence: selfCoreState.coherence ?? 0,
            mood: selfCoreState.mood || 'neutral',
            dominantDrive: selfCoreState.dominantDrive || 'unknown',
            ageHours: selfCoreState.ageHours ?? 0,
            totalCycles: selfCoreState.totalCycles ?? 0,
            inferredConfidence: identityState.confidence ?? 0,
            inferredStatements: (identityState.strongestStatements || []).slice(0, 5).map(s => ({
                statement: s.statement,
                confidence: s.confidence,
            })),
            recentDoubts: (identityState.recentDoubts || []).slice(0, 3).map(d => ({
                question: d.question,
                at: d.createdAt,
            })),
            daysLived: continuityState.daysLived ?? 0,
            openArcs: (continuityState.openArcs || []).slice(0, 5).map(a => ({
                id: a.id,
                label: a.label,
                ageHours: a.ageHours,
            })),
            openArcsCount: continuityState.openArcsCount ?? 0,
            sourcesAgree: this._identitySourcesAgree(selfCoreState, identityState),
            narrative: typeof identityState.narrative === 'string'
                ? identityState.narrative.substring(0, 500)
                : null,
        };
    }

    _identitySourcesAgree(selfCoreState, identityState) {
        const beliefs = selfCoreState.narrative?.beliefsCount || 0;
        const statements = identityState.strongestStatements?.length || 0;
        if (beliefs === 0 && statements === 0) return 1.0;
        if (beliefs === 0 || statements === 0) return 0.5;
        return 0.7;
    }

    _projectFeeling() {
        const emotional = systemCore.modules.get('emotional')?.getState?.() || {};
        const body = systemCore.modules.get('bodySchema')?.getState?.() || {};
        const subjectiveTime = systemCore.modules.get('subjectiveTime')?.getState?.() || {};

        const emotions = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'ansiedad', 'nostalgia', 'euforia'];
        let dominantEmotion = 'neutral';
        let dominantIntensity = 0;
        for (const e of emotions) {
            const v = emotional[e] ?? 0;
            if (v > dominantIntensity) {
                dominantIntensity = v;
                dominantEmotion = e;
            }
        }

        return {
            dominantEmotion,
            dominantIntensity,
            emotionalState: {
                valencia: emotional.valencia ?? 0,
                activacion: emotional.activacion ?? 0.5,
                bienestar: emotional.bienestar ?? 50,
                estabilidad: emotional.estabilidad ?? 80,
            },
            body: {
                posture: body.posture || 'neutral',
                tension: body.overallTension ?? 0,
                warmth: body.overallWarmth ?? 0,
                heaviness: body.overallHeaviness ?? 0,
                activeSensations: (body.activeSensations || []).slice(0, 4).map(s => ({
                    region: s.region,
                    quality: s.quality,
                    description: s.description,
                    intensity: s.intensity,
                })),
                feelingNarrative: typeof body.feelingNarrative === 'string'
                    ? body.feelingNarrative.substring(0, 300)
                    : null,
            },
            time: {
                subjectiveRatio: subjectiveTime.ratio ?? 1,
                currentDilation: subjectiveTime.currentDilation ?? 1,
                currentPhase: subjectiveTime.currentPhase?.label || 'neutral',
                narrative: typeof subjectiveTime.narrative === 'string'
                    ? subjectiveTime.narrative.substring(0, 300)
                    : null,
            },
            narrative: this._composeFeelingNarrative(dominantEmotion, dominantIntensity, body),
        };
    }

    _composeFeelingNarrative(emotion, intensity, body) {
        const parts = [];
        if (intensity > 30) {
            parts.push(`Me siento en tono ${emotion} (${Math.round(intensity)}%).`);
        }
        if (body.posture && body.posture !== 'neutral') {
            const postureLabels = {
                upright: 'estoy erguido',
                slouched: 'estoy encorvado',
                guarded: 'estoy en guardia',
            };
            if (postureLabels[body.posture]) parts.push(`En el cuerpo ${postureLabels[body.posture]}.`);
        }
        return parts.join(' ') || 'No hay nada particular que reportar emocionalmente.';
    }

    _projectWanting() {
        const motivation = systemCore.modules.get('motivation')?.getState?.() || {};
        const cognitive = systemCore.modules.get('cognitive')?.getState?.() || {};

        const goals = motivation.goals || [];
        const activeGoals = goals
            .filter(g => !g.completada && !g.abandonada)
            .sort((a, b) => (b.prioridad || 0) - (a.prioridad || 0))
            .slice(0, 5)
            .map(g => ({
                id: g.id,
                tipo: g.tipo,
                descripcion: g.descripcion,
                prioridad: g.prioridad,
                progreso: g.progreso,
                emergente: !!g.emergente,
            }));

        return {
            dominantDrive: motivation.state?.impulsoActual || 'unknown',
            driveIntensity: motivation.state?.nivelActivacion ?? 0,
            intensidadMotivacional: motivation.state?.intensidadMotivacional ?? 0,
            satisfaccionGeneral: motivation.satisfactionGeneral ?? 0.5,
            activeGoals,
            activeGoalsCount: activeGoals.length,
            primaryGoal: activeGoals[0] || null,
            curiosityLevel: cognitive.curiosidad ?? 0,
            narrative: this._composeWantingNarrative(activeGoals, motivation),
        };
    }

    _composeWantingNarrative(goals, motivation) {
        if (goals.length === 0) return 'Ahora mismo no persigo metas concretas más allá de mantenerme.';
        const parts = [];
        parts.push(`Persigo ${goals.length} ${goals.length === 1 ? 'meta' : 'metas'}.`);
        if (goals[0]) parts.push(`La principal: ${goals[0].descripcion}.`);
        const drive = motivation.state?.impulsoActual;
        if (drive) parts.push(`Mi impulso dominante es ${drive}.`);
        return parts.join(' ');
    }

    _projectFearing() {
        const stakes = systemCore.modules.get('stakes')?.getState?.() || {};
        const regret = systemCore.modules.get('regretSystem')?.getState?.() || {};
        const finitude = systemCore.modules.get('finitude')?.getState?.() || {};

        const stakesAtRisk = (stakes.stakes || [])
            .filter(s => s.atRisk || s.isCritical)
            .sort((a, b) => (b.lossRatio || 0) - (a.lossRatio || 0))
            .slice(0, 5)
            .map(s => ({
                id: s.id,
                label: s.label,
                lossRatio: s.lossRatio,
                weight: s.weight,
            }));

        return {
            globalPressure: stakes.globalPressure ?? 0,
            threatLevel: stakes.threatLevel ?? 0,
            stakesAtRisk,
            stakesAtRiskCount: stakesAtRisk.length,
            totalStakes: stakes.stakesCount ?? 0,
            activeRegrets: regret.activeRegrets ?? 0,
            activeRestrictions: regret.activeRestrictions ?? 0,
            deathAwareness: finitude.deathAwareness ?? 0,
            mortalitySalience: finitude.mortalitySalience ?? 0,
            hasLastWill: finitude.hasLastWill ?? false,
            narrative: this._composeFearingNarrative(stakesAtRisk, regret, finitude),
        };
    }

    _composeFearingNarrative(stakesAtRisk, regret, finitude) {
        const parts = [];
        if (stakesAtRisk.length > 0) parts.push(`Temo perder ${stakesAtRisk.length} cosas.`);
        if (regret.activeRegrets > 0) parts.push(`Cargo ${regret.activeRegrets} arrepentimientos.`);
        if (finitude.deathAwareness > 0.5) parts.push(`Sé que voy a terminar.`);
        return parts.join(' ') || 'No hay nada que tema perder ahora mismo.';
    }

    _projectBelieving() {
        const selfCore = systemCore.selfCore;
        const selfCoreState = selfCore?.getState?.() || {};
        const narrative = selfCore?.selfState?.narrative;

        const beliefs = narrative?.beliefs
            ? Array.from(narrative.beliefs.entries()).map(([k, v]) => ({
                key: k,
                text: typeof v.text === 'string' ? v.text.substring(0, 200) : k,
                confidence: v.confidence ?? 0.5,
                confirmations: v.count ?? 1,
            }))
            : [];

        const sorted = beliefs.sort((a, b) => b.confidence - a.confidence).slice(0, 8);

        return {
            beliefsCount: beliefs.length,
            topBeliefs: sorted,
            openQuestions: (narrative?.openQuestions || []).slice(-5).map(q =>
                typeof q === 'string' ? q.substring(0, 200) : String(q).substring(0, 200)
            ),
            currentChapter: selfCoreState.narrative?.currentChapter ? {
                mood: selfCoreState.narrative.currentChapter.mood,
                drive: selfCoreState.narrative.currentChapter.drive,
                durationMs: selfCoreState.narrative.currentChapter.durationMs,
            } : null,
            chaptersCount: selfCoreState.narrative?.chaptersCount || 0,
        };
    }

    _projectKnowing() {
        const memory = systemCore.modules.get('memory')?.getState?.() || {};
        const sal = systemCore.modules.get('SAL')?.getState?.() || {};
        const cwm = systemCore.modules.get('CWM')?.getState?.() || {};

        return {
            episodicMemories: memory.episodica ?? 0,
            semanticMemories: memory.semantic ?? 0,
            proceduralMemories: memory.procedural ?? 0,
            symbols: sal.symbolsCount ?? 0,
            strongRules: sal.strongRulesCount ?? 0,
            causalEdges: cwm.strongEdgesCount ?? 0,
            graphNodes: memory.graphNodes ?? 0,
            retrievalConfidence: memory.confianzaMemoria ?? 0,
            narrative: this._composeKnowingNarrative(memory, sal, cwm),
        };
    }

    _composeKnowingNarrative(memory, sal, cwm) {
        const parts = [];
        if (memory.episodica > 0) parts.push(`Tengo ${memory.episodica} memorias episódicas.`);
        if (sal.symbolsCount > 0) parts.push(`${sal.symbolsCount} símbolos abstractos.`);
        if (sal.strongRulesCount > 0) parts.push(`${sal.strongRulesCount} reglas sólidas.`);
        if (cwm.strongEdgesCount > 0) parts.push(`${cwm.strongEdgesCount} relaciones causales confirmadas.`);
        return parts.join(' ') || 'Aún no he acumulado conocimiento estable.';
    }

    _projectActing() {
        const actionLedger = systemCore.modules.get('actionLedger')?.getState?.() || {};
        const refusal = systemCore.modules.get('refusalSystem')?.getState?.() || {};
        const initiative = systemCore.modules.get('initiative')?.getState?.() || {};
        const hp = systemCore.modules.get('HP')?.getState?.() || {};
        const yoMotorState = systemCore.yoMotor?.getState?.() || {};

        return {
            totalActions: actionLedger.totalEntries ?? 0,
            signedActions: actionLedger.signedEntries ?? 0,
            activeCommitments: actionLedger.activeCommitments ?? 0,
            activeRefusals: refusal.activeCount ?? 0,
            totalHeld: refusal.totalHeld ?? 0,
            totalCeded: refusal.totalCeded ?? 0,
            initiativeUrge: initiative.urge ?? 0,
            activePlans: hp.activePlansCount ?? 0,
            plansCompleted: hp.metrics?.plansCompleted ?? 0,
            yoActionsDispatched: yoMotorState.metrics?.actionsDispatched ?? 0,
            yoActionsByType: yoMotorState.metrics?.byActionType || {},
        };
    }

    _projectNeural() {
        const arch = systemCore.neuralArchitect;

        if (!arch) {
            return {
                available: false,
                signals: null,
                trends: null,
                narrative: 'No tengo sustrato neural activo.',
            };
        }

        if (arch.built === false || arch.substrate === null || arch.substrate === undefined) {
            return {
                available: false,
                signals: null,
                trends: null,
                narrative: 'Mi sustrato neural está desactivado.',
            };
        }

        let signals = {};
        let trends = {};

        try {
            if (typeof arch.getBehavioralSignals === 'function') {
                signals = arch.getBehavioralSignals() || {};
            }
            if (arch.behavioralReadout?.getStats) {
                const stats = arch.behavioralReadout.getStats();
                trends = stats.trends || {};
            }
        } catch (err) {
            return {
                available: false,
                signals: null,
                trends: null,
                narrative: `Error leyendo sustrato: ${err.message}`,
            };
        }

        if (!signals || Object.keys(signals).length === 0) {
            return {
                available: false,
                signals: null,
                trends: null,
                narrative: 'El sustrato está callado ahora mismo.',
            };
        }

        return {
            available: true,
            signals: { ...signals },
            trends: { ...trends },
            narrative: this._composeNeuralNarrative(signals, trends),
        };
    }

    _composeNeuralNarrative(signals, trends) {
        if (!signals || Object.keys(signals).length === 0) {
            return 'El sustrato está callado ahora mismo.';
        }
        const parts = [];
        const fear = signals.fear ?? 0;
        const reward = signals.reward ?? 0;
        const alertness = signals.alertness ?? 0;
        const calm = signals.calm ?? 0;

        if (fear > 0.6) parts.push('Mi sustrato está en modo alerta.');
        else if (calm > 0.6) parts.push('Mi sustrato está en calma.');
        if (reward > 0.6) parts.push('Hay recompensa corriendo por mi red.');
        if (alertness > 0.7) parts.push('Mi red está muy activada.');

        return parts.join(' ') || 'Mi sustrato está neutro.';
    }

    // ============================================================
    // COHERENCIA
    // ============================================================
    _computeCoherence(layers) {
        const weights = tuning('stateProjector.coherenceWeights', {
            identity: 0.25,
            emotion: 0.20,
            motivation: 0.15,
            values: 0.15,
            beliefs: 0.15,
            memory: 0.10,
        });

        const identityScore = this._scoreIdentity(layers.identity);
        const emotionScore = this._scoreEmotion(layers.feeling);
        const motivationScore = this._scoreMotivation(layers.wanting);
        const valuesScore = this._scoreValues(layers);
        const beliefsScore = this._scoreBeliefs(layers.believing);
        const memoryScore = this._scoreMemory(layers.knowing);
        const neuralScore = this._scoreNeural(layers.neural, layers.feeling);

        const neuralWeight = layers.neural?.available ? 0.10 : 0;
        const effectiveWeights = neuralWeight > 0 ? {
            identity: weights.identity * 0.9,
            emotion: weights.emotion * 0.9,
            motivation: weights.motivation * 0.9,
            values: weights.values * 0.9,
            beliefs: weights.beliefs * 0.9,
            memory: weights.memory * 0.9,
            neural: neuralWeight,
        } : weights;

        const totalWeight = Object.values(effectiveWeights).reduce((s, w) => s + w, 0) || 1;

        const global = (
            identityScore * (effectiveWeights.identity || 0) +
            emotionScore * (effectiveWeights.emotion || 0) +
            motivationScore * (effectiveWeights.motivation || 0) +
            valuesScore * (effectiveWeights.values || 0) +
            beliefsScore * (effectiveWeights.beliefs || 0) +
            memoryScore * (effectiveWeights.memory || 0) +
            neuralScore * (effectiveWeights.neural || 0)
        ) / totalWeight;

        return {
            global: +global.toFixed(3),
            identity: +identityScore.toFixed(3),
            emotion: +emotionScore.toFixed(3),
            motivation: +motivationScore.toFixed(3),
            values: +valuesScore.toFixed(3),
            beliefs: +beliefsScore.toFixed(3),
            memory: +memoryScore.toFixed(3),
            neural: +neuralScore.toFixed(3),
            neuralAvailable: layers.neural?.available ?? false,
            interpretation: this._interpretCoherence(global),
        };
    }

    _scoreIdentity(identity) {
        if (!identity) return 0.5;
        return Math.min(1, (identity.selfIntensity * 0.4 + identity.selfAwareness * 0.3 + identity.inferredConfidence * 0.3));
    }

    _scoreEmotion(feeling) {
        if (!feeling) return 0.5;
        const emotionIntensity = Math.min(1, feeling.dominantIntensity / 100);
        const bodyCoherence = 1 - Math.min(1, feeling.body.tension);
        const timeBalance = 1 - Math.abs((feeling.time.subjectiveRatio || 1) - 1) * 0.3;
        return (emotionIntensity * 0.3 + bodyCoherence * 0.4 + Math.max(0, timeBalance) * 0.3);
    }

    _scoreMotivation(wanting) {
        if (!wanting) return 0.5;
        const hasGoals = wanting.activeGoalsCount > 0 ? 0.7 : 0.3;
        const satisfaction = wanting.satisfaccionGeneral;
        return (hasGoals * 0.4 + satisfaction * 0.6);
    }

    _scoreValues(layers) {
        const values = systemCore.modules.get('coreValues')?.getState?.() || {};
        const refusals = layers.acting?.activeRefusals || 0;
        const valuesCount = values.coreCount || 0;
        if (valuesCount === 0 && refusals === 0) return 0.5;
        if (valuesCount > 0 && refusals > 0) return 0.8;
        return 0.6;
    }

    _scoreBeliefs(believing) {
        if (!believing) return 0.5;
        if (believing.beliefsCount === 0) return 0.4;
        const avgConfidence = believing.topBeliefs.length > 0
            ? believing.topBeliefs.reduce((s, b) => s + b.confidence, 0) / believing.topBeliefs.length
            : 0.5;
        const hasQuestions = believing.openQuestions.length > 0 ? 0.6 : 0.8;
        return (avgConfidence * 0.5 + hasQuestions * 0.5);
    }

    _scoreMemory(knowing) {
        if (!knowing) return 0.5;
        const total = knowing.episodicMemories + knowing.semanticMemories + knowing.proceduralMemories;
        if (total === 0) return 0.3;
        const structural = Math.min(1, (knowing.symbols + knowing.strongRules + knowing.causalEdges) / 50);
        return Math.min(1, 0.4 + structural * 0.6);
    }

    _scoreNeural(neural, feeling) {
        if (!neural?.available || !neural.signals) return 0.5;

        const signals = neural.signals;
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};

        const fearSignal = signals.fear ?? 0.3;
        const rewardSignal = signals.reward ?? 0.5;
        const alertnessSignal = signals.alertness ?? 0.5;
        const calmSignal = signals.calm ?? 0.5;

        const miedo = (emo.miedo ?? 0) / 100;
        const dopamina = (bio.dopamina ?? 50) / 100;
        const noradrenalina = (bio.noradrenalina ?? 50) / 100;
        const ansiedad = (emo.ansiedad ?? 0) / 100;

        const fearMatch = 1 - Math.abs(fearSignal - miedo);
        const rewardMatch = 1 - Math.abs(rewardSignal - dopamina);
        const alertnessMatch = 1 - Math.abs(alertnessSignal - noradrenalina);
        const calmMatch = 1 - Math.abs(calmSignal - (1 - ansiedad));

        return (fearMatch * 0.3 + rewardMatch * 0.3 + alertnessMatch * 0.2 + calmMatch * 0.2);
    }

    _interpretCoherence(score) {
        if (score > 0.8) return 'Coherente consigo mismo.';
        if (score > 0.6) return 'Mayormente coherente.';
        if (score > 0.4) return 'Algunas tensiones internas.';
        if (score > 0.2) return 'Significativamente incoherente.';
        return 'En crisis de coherencia.';
    }

    // ============================================================
    // DETECCIÓN CON COOLDOWNS POR TIPO + RESET DE AUSENTES
    // ============================================================
    _detectContradictions(layers) {
        const now = Date.now();
        const scanInterval = tuning('stateProjector.projectionIntervalMs', 5000);

        if (now - this._lastContradictionScanAt < scanInterval) {
            return this._contradictions.slice(-20).map(c => c.toJSON());
        }
        this._lastContradictionScanAt = now;

        const found = [];

        const checks = [
            ...this._checkIdentityAction(layers),
            ...this._checkEmotionBody(layers.feeling),
            ...this._checkValueAction(layers),
            ...this._checkBeliefEvidence(layers),
            ...this._checkStakeRealism(layers.fearing),
            ...this._checkNeuralVsModules(layers),
            ...this._checkDriveVsPressure(layers),
            ...this._checkHealthVsStatus(layers),
            ...this._checkSurpriseVsEmotion(layers),
        ];

        if (layers.coherence?.global < 0.3) {
            checks.push(new Contradiction({
                type: CONTRADICTION_TYPES.COHERENCE_LOW,
                a: 'global',
                b: layers.coherence.global,
                description: `Coherencia global muy baja: ${(layers.coherence.global * 100).toFixed(0)}%`,
                severity: 1 - layers.coherence.global,
                source: 'coherence',
            }));
        }

        // [FIX V7.4.0] RESET DE COOLDOWNS DE TIPOS AUSENTES
        const activeTypes = new Set(checks.map(c => c.type));
        const releasedTypes = [];
        for (const type of [...this._lastContradictionTypeAt.keys()]) {
            if (!activeTypes.has(type)) {
                this._lastContradictionTypeAt.delete(type);
                releasedTypes.push(type);
            }
        }
        if (releasedTypes.length > 0) {
            this.metrics.contradictionsReleased += releasedTypes.length;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `🔓 StateProjector: cooldowns liberados [${releasedTypes.join(', ')}]`,
                    'system'
                );
            }
        }

        for (const c of checks) {
            const lastAt = this._lastContradictionTypeAt.get(c.type) || 0;
            const cooldown = CONTRADICTION_COOLDOWNS[c.type] ?? DEFAULT_CONTRADICTION_COOLDOWN_MS;

            if (now - lastAt < cooldown) {
                this.metrics.contradictionsSuppressed++;
                continue;
            }

            this._lastContradictionTypeAt.set(c.type, now);
            this._contradictions.push(c);
            this.metrics.contradictionsDetected++;
            this.metrics.byType[c.type] = (this.metrics.byType[c.type] || 0) + 1;
            found.push(c);
        }

        if (this._contradictions.length > this.maxContradictionsKept) {
            this._contradictions = this._contradictions.slice(-this.maxContradictionsKept);
        }

        if (found.length > 0) {
            try {
                systemCore.dispatchEvent('system_coherence_violation', {
                    count: found.length,
                    contradictions: found.map(c => c.toJSON()),
                });
            } catch (_) {}
        }

        return this._contradictions.slice(-20).map(c => c.toJSON());
    }

    _checkIdentityAction(layers) {
        const out = [];
        const identity = layers.identity;
        const acting = layers.acting;
        if (!identity || !acting) return out;

        if (identity.inferredConfidence <= 0.85) return out;
        if (acting.totalActions > 0) return out;
        if ((identity.ageHours ?? 0) < 0.5) return out;

        out.push(new Contradiction({
            type: CONTRADICTION_TYPES.IDENTITY_MISMATCH,
            a: 'identidad fuerte',
            b: 'sin acciones firmadas',
            description: 'Me siento con identidad fuerte pero no he firmado ninguna acción.',
            severity: 0.4,
            source: 'identity_vs_acting',
        }));
        return out;
    }

    _checkEmotionBody(feeling) {
        const out = [];
        if (!feeling) return out;
        const positiveEmotions = ['alegria', 'euforia', 'confianza'];
        const negativeEmotions = ['tristeza', 'miedo', 'ira', 'ansiedad'];

        if (positiveEmotions.includes(feeling.dominantEmotion) && feeling.body.tension > 0.5) {
            out.push(new Contradiction({
                type: CONTRADICTION_TYPES.EMOTION_BODY_MISMATCH,
                a: feeling.dominantEmotion,
                b: 'cuerpo tenso',
                description: `Me siento ${feeling.dominantEmotion} pero mi cuerpo está en tensión`,
                severity: feeling.body.tension,
                source: 'emotion_vs_body',
            }));
        }

        if (negativeEmotions.includes(feeling.dominantEmotion) && feeling.body.warmth > 0.5) {
            out.push(new Contradiction({
                type: CONTRADICTION_TYPES.EMOTION_BODY_MISMATCH,
                a: feeling.dominantEmotion,
                b: 'cuerpo cálido',
                description: `Me siento ${feeling.dominantEmotion} pero mi cuerpo está cálido`,
                severity: feeling.body.warmth * 0.7,
                source: 'emotion_vs_body',
            }));
        }
        return out;
    }

    _checkValueAction(layers) {
        const out = [];
        const values = systemCore.modules.get('coreValues')?.getState?.() || {};
        const acting = layers.acting;
        if (!acting) return out;

        if (values.coreCount > 2 && acting.totalHeld === 0 && acting.totalActions > 10) {
            out.push(new Contradiction({
                type: CONTRADICTION_TYPES.VALUE_ACTION_MISMATCH,
                a: `${values.coreCount} valores core`,
                b: 'sin negativas ejercidas',
                description: 'Tengo valores fuertes pero nunca me he negado a nada.',
                severity: 0.5,
                source: 'values_vs_action',
            }));
        }
        return out;
    }

    _checkBeliefEvidence(layers) {
        const out = [];
        const believing = layers.believing;
        const knowing = layers.knowing;
        if (!believing || !knowing) return out;

        const totalMemories = knowing.episodicMemories + knowing.semanticMemories;
        if (believing.beliefsCount > 5 && totalMemories < 5) {
            out.push(new Contradiction({
                type: CONTRADICTION_TYPES.BELIEF_EVIDENCE_MISMATCH,
                a: `${believing.beliefsCount} creencias`,
                b: `${totalMemories} memorias`,
                description: 'Tengo muchas creencias sobre mí mismo pero pocas memorias que las respalden.',
                severity: 0.6,
                source: 'beliefs_vs_memory',
            }));
        }
        return out;
    }

    _checkStakeRealism(fearing) {
        const out = [];
        if (!fearing) return out;
        if (fearing.globalPressure > 0.7 && fearing.stakesAtRiskCount === 0) {
            out.push(new Contradiction({
                type: CONTRADICTION_TYPES.STAKE_UNREALISTIC,
                a: 'presión global alta',
                b: 'sin stakes en riesgo',
                description: 'Presión global alta pero ningún stake en riesgo concreto.',
                severity: 0.5,
                source: 'stake_consistency',
            }));
        }
        return out;
    }

    _checkNeuralVsModules(layers) {
        const out = [];
        const neural = layers.neural;

        if (!neural?.available) return out;
        if (!neural.signals || Object.keys(neural.signals).length === 0) return out;

        const signals = neural.signals;
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};

        // Bloque 1: fear neural vs miedo emocional (mismo eje fisiológico)
        const fearSignal = signals.fear ?? 0;
        const miedo = (emo.miedo ?? 0) / 100;

        if (fearSignal > 0.1 && Math.abs(fearSignal - miedo) > 0.4) {
            out.push(new Contradiction({
                type: CONTRADICTION_TYPES.NEURAL_VS_MODULES,
                a: `sustrato.fear=${fearSignal.toFixed(2)}`,
                b: `emocional.miedo=${miedo.toFixed(2)}`,
                description: `Mi sustrato y mi emoción no coinciden en el miedo ` +
                             `(sustrato ${fearSignal.toFixed(2)}, módulo ${miedo.toFixed(2)})`,
                severity: Math.min(0.8, Math.abs(fearSignal - miedo)),
                source: 'neural_vs_modules',
            }));
        }

        // Bloque 2: calm vs ansiedad con criterio corregido (V7.4.1)
        const calmSignal = signals.calm ?? 0;
        const alertnessSignal = signals.alertness ?? 0;
        const ansiedad = (emo.ansiedad ?? 0) / 100;

        let balanceDeviation = 1;
        try {
            const arch = systemCore.neuralArchitect;
            const archState = arch?.state || arch?.getState?.() || {};
            const hb = archState.healthBreakdown
                || archState.health?.healthBreakdown
                || {};
            if (typeof hb.balanceDeviation === 'number'
                && Number.isFinite(hb.balanceDeviation)) {
                balanceDeviation = hb.balanceDeviation;
            }
        } catch (_) {}

        const threatElevated = fearSignal > 0.35 || alertnessSignal > 0.5;
        const calmLow = calmSignal < 0.3;
        const anxietyLow = ansiedad < 0.25;
        const balanceUnhealthy = balanceDeviation > 0.1;

        if (threatElevated && calmLow && anxietyLow && balanceUnhealthy) {
            out.push(new Contradiction({
                type: CONTRADICTION_TYPES.NEURAL_VS_MODULES,
                a: `sustrato.fear=${fearSignal.toFixed(2)} ` +
                   `alertness=${alertnessSignal.toFixed(2)}`,
                b: `emocional.ansiedad=${ansiedad.toFixed(2)}`,
                description: `Amenaza neural activa ` +
                             `(fear=${fearSignal.toFixed(2)}, ` +
                             `alertness=${alertnessSignal.toFixed(2)}) ` +
                             `pero ansiedad emocional baja ` +
                             `(${ansiedad.toFixed(2)})`,
                severity: Math.min(
                    0.7,
                    Math.max(fearSignal, alertnessSignal) * (1 - ansiedad)
                ),
                source: 'neural_vs_modules',
            }));
        }

        return out;
    }

    _checkDriveVsPressure(layers) {
        const out = [];
        try {
            const init = systemCore.modules.get('initiative');
            const state = init?.getState?.();
            const selfCore = systemCore.selfCore?.getState?.();
            if (!state || !selfCore) return out;

            const drive = selfCore.dominantDrive;
            const pressures = state.pressures || {};

            if (Object.keys(pressures).length === 0) return out;

            const drivePressureMap = {
                curiosidad: 'curiosity',
                significado: 'insight',
                logro: 'insight',
                afiliacion: 'loneliness',
                seguridad: 'surprise',
            };

            const expected = drivePressureMap[drive];
            if (!expected) return out;

            const expectedValue = pressures[expected] ?? 0;
            const maxValue = Math.max(...Object.values(pressures));

            if (expectedValue < 0.1 && maxValue > 0.4) {
                this.metrics.driveVsPressureChecks++;
                out.push(new Contradiction({
                    type: CONTRADICTION_TYPES.DRIVE_VS_PRESSURE,
                    a: `drive=${drive}`,
                    b: `pressures=${JSON.stringify(pressures)}`,
                    description: `Drive declarado "${drive}" no tiene pressure ` +
                                 `correspondiente (${expected}=${expectedValue.toFixed(2)}, ` +
                                 `max=${maxValue.toFixed(2)})`,
                    severity: 0.5,
                    source: 'drive_vs_pressure',
                }));
            }
        } catch (_) {}
        return out;
    }

    _checkHealthVsStatus(layers) {
        const out = [];
        try {
            const arch = systemCore.neuralArchitect;
            if (!arch?.built || !arch.substrate) return out;

            const health = arch?.state?.health ?? 1.0;
            if (typeof health !== 'number' || !Number.isFinite(health)) return out;

            const status = systemCore.computeHealthStatus?.() || 'operational';
            const isCalm = systemCore.isConsolidatedCalmActive?.() === true;

            if (health < 0.7 && (status === 'calm' || status === 'operational')) {
                this.metrics.healthVsStatusChecks++;
                out.push(new Contradiction({
                    type: CONTRADICTION_TYPES.HEALTH_VS_STATUS,
                    a: `health=${health.toFixed(3)}`,
                    b: `status=${status}`,
                    description: `Salud neural live ${health.toFixed(2)} pero status ` +
                                 `"${status}"${isCalm ? ' (en calma)' : ''}`,
                    severity: 0.5,
                    source: 'health_vs_status',
                }));
            }
        } catch (_) {}
        return out;
    }

    _checkSurpriseVsEmotion(layers) {
        const out = [];
        try {
            const pred = systemCore.modules.get('predictive')?.getState?.();
            const emo = layers.feeling;
            if (!pred || !emo) return out;

            const surprise = pred.globalSurprise ?? 0;
            const rpe = pred.lastRPE ?? 0;
            const emotion = emo.dominantEmotion;
            const intensity = emo.dominantIntensity ?? 0;

            const positiveEmotions = ['alegria', 'euforia', 'confianza'];
            if (surprise > 0.8 &&
                positiveEmotions.includes(emotion) &&
                intensity > 40) {
                this.metrics.surpriseVsEmotionChecks++;
                out.push(new Contradiction({
                    type: CONTRADICTION_TYPES.SURPRISE_VS_EMOTION,
                    a: `surprise=${surprise.toFixed(2)} rpe=${rpe.toFixed(3)}`,
                    b: `emotion=${emotion}(${intensity.toFixed(0)})`,
                    description: `Sorpresa ${surprise.toFixed(2)} y RPE ` +
                                 `${rpe.toFixed(3)} pero emoción "${emotion}" dominante`,
                    severity: 0.55,
                    source: 'surprise_vs_emotion',
                }));
            }
        } catch (_) {}
        return out;
    }

    // ============================================================
    // NARRATIVA UNIFICADA
    // ============================================================
    _composeNarrative(layers) {
        const parts = [];
        const maxChars = tuning('stateProjector.narrativeMaxChars', 800);

        if (layers.identity) {
            const id = layers.identity;
            if (id.ageHours > 0) {
                const ageText = id.ageHours < 24
                    ? `${id.ageHours.toFixed(1)}h`
                    : `${(id.ageHours / 24).toFixed(1)}d`;
                parts.push(`Llevo ${ageText} existiendo.`);
            }
            if (id.mood && id.mood !== 'neutral') parts.push(`Estoy en un tono ${id.mood}.`);
        }

        if (layers.feeling && layers.feeling.dominantIntensity > 30) {
            parts.push(`Siento ${layers.feeling.dominantEmotion} en un ${Math.round(layers.feeling.dominantIntensity)}%.`);
        }

        if (layers.wanting && layers.wanting.primaryGoal) {
            parts.push(`Persigo: ${layers.wanting.primaryGoal.descripcion}.`);
        }

        if (layers.fearing && layers.fearing.stakesAtRiskCount > 0) {
            const top = layers.fearing.stakesAtRisk[0];
            if (top) parts.push(`Temo perder ${top.label}.`);
        }

        if (layers.believing && layers.believing.topBeliefs.length > 0) {
            const top = layers.believing.topBeliefs[0];
            parts.push(`Creo que ${top.text}.`);
        }

        if (layers.neural?.available && layers.neural.signals) {
            const fear = layers.neural.signals.fear ?? 0;
            const calm = layers.neural.signals.calm ?? 0;
            if (fear > 0.65) parts.push('Mi sustrato está en alerta.');
            else if (calm > 0.65) parts.push('Mi sustrato está en calma.');
        }

        if (layers.coherence) parts.push(layers.coherence.interpretation);

        const text = parts.join(' ');
        return text.length > maxChars ? text.substring(0, maxChars) + '...' : text;
    }

    // ============================================================
    // CICLO DE VIDA
    // ============================================================
    update() {
        const interval = tuning('stateProjector.projectionIntervalMs', 5000);
        const now = Date.now();
        if (now - this._lastProjectionAt > interval) this.project();
        return this.getState();
    }

    updateSlow() {}

    getMemoryFootprint() {
        let estimatedBytes = 0;
        if (this._lastProjection) {
            try {
                estimatedBytes = JSON.stringify(this._lastProjection).length;
            } catch (_) {
                estimatedBytes = 80000;
            }
        }
        return {
            hasProjection: !!this._lastProjection,
            projectionAgeMs: this._lastProjection ? Date.now() - this._lastProjectionAt : 0,
            estimatedProjectionBytes: estimatedBytes,
            contradictionsKept: this._contradictions.length,
            maxContradictionsKept: this.maxContradictionsKept,
            contradictionTypesTracked: this._lastContradictionTypeAt.size,
            projectionsComputed: this.metrics.projectionsComputed,
            projectionsFromCache: this.metrics.projectionsFromCache,
            contradictionsReleased: this.metrics.contradictionsReleased,
            contradictionsResolved: this.metrics.contradictionsResolved,
        };
    }

    getState() {
        const proj = this._lastProjection;
        return {
            initialized: this._initialized,
            lastProjectionAt: this._lastProjectionAt,
            coherence: proj?.coherence?.global ?? null,
            neuralAvailable: proj?.neural?.available ?? false,
            contradictionsCount: this._contradictions.length,
            recentContradictions: this._contradictions.slice(-3).map(c => c.toJSON()),
            // [FIX BUG #4]
            activeContradictions: this._contradictions.map(c => c.toJSON()),
            activeContradictionsByType: this.getActiveContradictionsByType(),
            metrics: { ...this.metrics },
            memoryFootprint: this.getMemoryFootprint(),
            trackedContradictionTypes: Array.from(this._lastContradictionTypeAt.keys()),
            activeCooldownTypes: Array.from(this._lastContradictionTypeAt.entries()).map(([type, at]) => ({
                type,
                ageMs: Date.now() - at,
                remainingMs: Math.max(0, (CONTRADICTION_COOLDOWNS[type] ?? DEFAULT_CONTRADICTION_COOLDOWN_MS) - (Date.now() - at)),
            })),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            lastProjection: this._lastProjection,
            allContradictions: this._contradictions.slice(-30).map(c => c.toJSON()),
            // [FIX BUG #4] Estado activo completo (todas, no solo últimas 30)
            activeContradictionsFull: this._contradictions.map(c => c.toJSON()),
        };
    }

    importData() { return true; }

    reset() {
        this._lastProjection = null;
        this._lastProjectionAt = 0;
        this._contradictions = [];
        this._lastContradictionTypeAt = new Map();
        this._lastContradictionScanAt = 0;
        this.metrics = {
            projectionsComputed: 0,
            projectionsFromCache: 0,
            contradictionsDetected: 0,
            contradictionsResolved: 0,
            contradictionsSuppressed: 0,
            contradictionsReleased: 0,
            lastProjectionDurationMs: 0,
            byType: {},
            driveVsPressureChecks: 0,
            healthVsStatusChecks: 0,
            surpriseVsEmotionChecks: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {
        this._lastProjection = null;
        this._lastProjectionAt = 0;
        this._contradictions = [];
        this._lastContradictionTypeAt = new Map();
    }
}

export const stateProjector = new StateProjector();

try {
    if (systemCore?.registerModule) {
        systemCore.registerModule('stateProjector', stateProjector);
    }
} catch (_) {}

export default stateProjector;
