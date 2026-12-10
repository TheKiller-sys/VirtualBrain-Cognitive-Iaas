// src/core/BlackboardObserver.js
// V1.0 — El sistema observa su pizarra, extrae patrones, y aprende.
//
// El Blackboard es la memoria de trabajo compartida donde los
// subsistemas de razonamiento (SAL, CWM, WM2, HP, VC) escriben
// durante una deliberación. Este observador:
//
//   1. CAPTURA cada escritura durante un scope.
//   2. EXTRAE features al cerrar el scope (qué se hizo, quién, cuándo).
//   3. ALIMENTA subsistemas persistentes (SAL, CWM, WM2, Memory, SelfCore, ML).
//   4. CORRELACIONA patrones con outcomes posteriores (plan completado/fallido).
//   5. SUGIERE al sistema qué deliberaciones tienden a funcionar.
//
// NO reemplaza a CoherenceArbiter ni a StateProjector. Los complementa:
// ellos miran el estado; este mira el PROCESO de razonamiento.

import { systemCore } from './SystemCore.js';
import { tuning } from '../config/tuning.js';

const HARD_LIMITS = Object.freeze({
    sessionsKept:          parseInt(process.env.BB_OBSERVER_SESSIONS || '200', 10),
    writerCombosMax:       500,
    hypothesisOutcomesMax: 500,
    correlationsMax:       50,
    pendingOutcomeTtlMs:   180000,   // 3 min para que llegue un outcome
    sessionOutcomeWindow:  60000,    // solo linkear si sesión es reciente
    patternAggregateMs:    60000,
    feedbackToMLMs:        300000,   // 5 min
    maxPrePopulateEntries: 3,
});

const OBSERVER_WRITER_TAG = '_blackboard_observer';

// ============================================================
// SESIÓN OBSERVADA
// ============================================================
class ObservedSession {
    constructor(scope, initialKeys, initialVersions) {
        this.id = scope.id;
        this.label = scope.label || 'deliberation';
        this.startedAt = scope.startedAt;
        this.endedAt = null;
        this.durationMs = 0;

        this.initialKeys = initialKeys;         // region -> Set<key>
        this.initialVersions = initialVersions; // region -> Map<key, version>

        this.writes = [];                       // { region, key, writer, at, isNew }
        this.writers = new Set();
        this.regionWrites = new Map();          // region -> count
        this.writerRegionUsage = new Map();     // writer -> Map<region, count>

        this.features = null;
        this.outcome = null;
        this.outcomeSource = null;
        this.outcomeAt = null;
        this.reward = null;
    }

    finalize(scope) {
        this.endedAt = scope.endedAt || Date.now();
        this.durationMs = scope.durationMs || (this.endedAt - this.startedAt);
    }

    toJSON() {
        return {
            id: this.id,
            label: this.label,
            startedAt: this.startedAt,
            endedAt: this.endedAt,
            durationMs: this.durationMs,
            writesCount: this.writes.length,
            writers: [...this.writers],
            regionWrites: Object.fromEntries(this.regionWrites),
            features: this.features,
            outcome: this.outcome,
            outcomeSource: this.outcomeSource,
            reward: this.reward,
        };
    }
}

// ============================================================
// BLACKBOARD OBSERVER
// ============================================================
export class BlackboardObserver {
    constructor() {
        this.sessions = [];
        this._currentSession = null;
        this._pendingOutcomes = new Map(); // sessionId -> { expiresAt, session }

        // Patrones agregados entre sesiones
        this.patterns = {
            writerCooccurrence: new Map(),  // "A+B" -> { count, successes, failures }
            hypothesisHashes:  new Map(),   // hash(texto) -> { text, count, validated }
            conclusionByLabel: new Map(),   // label -> { count, concluded }
            slowSessionOutcomes: { slow: 0, slowSuccess: 0, fast: 0, fastSuccess: 0 },
        };

        // Lo que hemos "aprendido" y podemos afirmar
        this._learnedInsights = [];
        this._maxInsights = 30;

        // Análisis agregado más reciente
        this._lastAnalysis = null;
        this._lastAnalysisAt = 0;
        this._lastFeedbackAt = 0;

        this.metrics = {
            sessionsObserved:    0,
            sessionsAnalyzed:    0,
            ambientWrites:       0,
            salFed:              0,
            cwmFed:              0,
            wm2Fed:              0,
            memoriesFed:         0,
            selfCoreFed:         0,
            mlFed:               0,
            outcomesLinked:      0,
            insightsLearned:     0,
            prePopulationsDone:  0,
            errors:              0,
        };

        this._initialized = false;
    }

    async initialize() {
        const bb = systemCore.modules.get('blackboard');
        if (!bb) {
            systemCore.logSystem('⚠️ BlackboardObserver: blackboard no disponible', 'warning');
            return;
        }

        // Suscripción reactiva a eventos del blackboard
        try { bb.onScopeOpen((scope) => this._onScopeOpen(scope)); }
        catch (e) { this.metrics.errors++; }

        try { bb.onWrite((evt) => this._onWrite(evt)); }
        catch (e) { this.metrics.errors++; }

        try { bb.onScopeClose((scope, snapshot) => this._onScopeClose(scope, snapshot)); }
        catch (e) { this.metrics.errors++; }

        // Suscripción a eventos de outcome (para correlación)
        try {
            systemCore.onEvent((evt) => this._onSystemEvent(evt));
        } catch (_) {}

        this._initialized = true;

        systemCore.logSystem(
            '👁️ BlackboardObserver V1.0 inicializado — el sistema observa su pizarra ' +
            `(limite: ${HARD_LIMITS.sessionsKept} sesiones)`
        );
    }

    // ============================================================
    // FASE 1: OBSERVACIÓN PASIVA
    // ============================================================

    _onScopeOpen(scope) {
        const bb = systemCore.modules.get('blackboard');
        if (!bb) return;

        const initialKeys = new Map();
        const initialVersions = new Map();

        for (const [name, region] of bb.regions) {
            initialKeys.set(name, new Set(region.entries.keys()));
            const versions = new Map();
            for (const [k, e] of region.entries) {
                versions.set(k, e.version);
            }
            initialVersions.set(name, versions);
        }

        this._currentSession = new ObservedSession(scope, initialKeys, initialVersions);
    }

    _onWrite({ region, key, entry }) {
        if (!entry) return;

        // Ignorar nuestras propias escrituras (pre-populación)
        if (entry.writer === OBSERVER_WRITER_TAG) return;

        if (!this._currentSession) {
            this.metrics.ambientWrites++;
            return;
        }

        const session = this._currentSession;
        const writer = entry.writer || 'unknown';

        const isNew = !session.initialKeys.get(region)?.has(key);

        session.writes.push({
            region,
            key,
            writer,
            at: entry.at || Date.now(),
            isNew,
        });

        session.writers.add(writer);

        session.regionWrites.set(region, (session.regionWrites.get(region) || 0) + 1);

        if (!session.writerRegionUsage.has(writer)) {
            session.writerRegionUsage.set(writer, new Map());
        }
        const wr = session.writerRegionUsage.get(writer);
        wr.set(region, (wr.get(region) || 0) + 1);
    }

    // ============================================================
    // FASE 2: ANÁLISIS AL CERRAR
    // ============================================================

    _onScopeClose(scope, _snapshot) {
        if (!this._currentSession) return;

        const session = this._currentSession;
        this._currentSession = null;

        try {
            session.finalize(scope);
            session.features = this._extractFeatures(session);

            this.sessions.push(session);
            if (this.sessions.length > HARD_LIMITS.sessionsKept) {
                this.sessions.shift();
            }

            this.metrics.sessionsObserved++;
            this.metrics.sessionsAnalyzed++;

            // FASE 3: alimentar subsistemas
            this._feedSAL(session);
            this._feedCWM(session);
            this._feedWM2(session);
            this._feedMemory(session);
            this._feedSelfCore(session);
            this._feedML(session);

            // FASE 4: preparar para correlación de outcome
            this._queueOutcomeCheck(session);

            // Evento para el resto del sistema
            systemCore.dispatchEvent('blackboard_session_analyzed', {
                sessionId: session.id,
                label: session.label,
                features: session.features,
                writers: [...session.writers],
                durationMs: session.durationMs,
            });

        } catch (err) {
            this.metrics.errors++;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ BlackboardObserver._onScopeClose: ${err.message}`,
                    'warning'
                );
            }
        }
    }

    _extractFeatures(session) {
        const bb = systemCore.modules.get('blackboard');
        if (!bb) return null;

        // Deltas respecto al estado inicial
        const deltaRegions = {};
        let totalDelta = 0;

        for (const [name, region] of bb.regions) {
            const initialSize = session.initialKeys.get(name)?.size || 0;
            const finalSize = region.entries.size;
            const delta = finalSize - initialSize;
            deltaRegions[name] = delta;
            totalDelta += delta;
        }

        const conclusionRegion = bb.regions.get('conclusion');
        const hasConclusion = conclusionRegion && conclusionRegion.entries.size > 0;

        const hypothesisRegion = bb.regions.get('hypotheses');
        const critiqueRegion = bb.regions.get('critiques');
        const causalRegion = bb.regions.get('causal');
        const planRegion = bb.regions.get('plans');

        return {
            durationMs: session.durationMs,
            writes: session.writes.length,
            newKeysCount: session.writes.filter(w => w.isNew).length,
            updatedKeysCount: session.writes.filter(w => !w.isNew).length,
            writesPerSecond: session.durationMs > 0
                ? +(session.writes.length / (session.durationMs / 1000)).toFixed(3)
                : 0,
            regionsTouched: [...session.regionWrites.keys()],
            regionCount: session.regionWrites.size,
            deltaRegions,
            totalDelta,
            writers: [...session.writers],
            writerCount: session.writers.size,
            hasConclusion,
            conclusionEntries: conclusionRegion?.entries.size || 0,
            hypothesesCount: hypothesisRegion?.entries.size || 0,
            critiquesCount: critiqueRegion?.entries.size || 0,
            causalEntries: causalRegion?.entries.size || 0,
            plansCount: planRegion?.entries.size || 0,
            ratioHypothesisToCritique: (critiqueRegion?.entries.size || 0) > 0
                ? +((hypothesisRegion?.entries.size || 0) / critiqueRegion.entries.size).toFixed(2)
                : null,
            dominantWriter: this._findDominantWriter(session),
        };
    }

    _findDominantWriter(session) {
        let best = null, max = 0;
        for (const [writer, regions] of session.writerRegionUsage) {
            let total = 0;
            for (const c of regions.values()) total += c;
            if (total > max) { max = total; best = writer; }
        }
        return best;
    }

    // ============================================================
    // FASE 3: ALIMENTAR SUBSISTEMAS
    // ============================================================

    _feedSAL(session) {
        try {
            const sal = systemCore.modules.get('SAL');
            if (!sal || typeof sal.registerSymbol !== 'function') return;

            // Las claves de "symbols" se vuelven símbolos reales
            const bb = systemCore.modules.get('blackboard');
            const symbolsRegion = bb?.regions.get('symbols');
            if (!symbolsRegion) return;

            let fed = 0;
            for (const [key, entry] of symbolsRegion.entries) {
                if (typeof key !== 'string') continue;
                if (key.length < 4 || key.length > 40) continue;

                const name = key.toLowerCase().trim();
                if (sal.findSymbol?.(name)) continue;

                sal.registerSymbol(name, {
                    definition: `Observado en blackboard (${entry.writer})`,
                    grounding: {
                        type: 'observation',
                        ref: `bb:${session.id}:${key}`,
                        at: entry.at || Date.now(),
                    },
                    sourceDomain: 'observation',
                });
                fed++;
                if (fed >= 10) break;
            }

            this.metrics.salFed += fed;
        } catch (_) {
            this.metrics.errors++;
        }
    }

    _feedCWM(session) {
        try {
            const cwm = systemCore.modules.get('CWM');
            if (!cwm?.observe) return;

            // Alimentar con las features de la sesión como señales observables.
            // El CWM aprenderá a correlacionar patrones de deliberación con outcomes.
            cwm.observe('bb_region_count',   (session.features?.regionCount || 0) * 10);
            cwm.observe('bb_writes',          session.features?.writes || 0);
            cwm.observe('bb_duration_x100',  Math.min(100, (session.features?.durationMs || 0) / 100));
            cwm.observe('bb_has_conclusion', session.features?.hasConclusion ? 100 : 0);
            cwm.observe('bb_hypotheses',     (session.features?.hypothesesCount || 0) * 20);

            this.metrics.cwmFed += 5;
        } catch (_) {
            this.metrics.errors++;
        }
    }

    _feedWM2(session) {
        try {
            const wm2 = systemCore.modules.get('WM2');
            if (!wm2?.addHypothesis) return;

            // Si la sesión no concluyó pero tenía hipótesis, preservarlas en WM2.
            const f = session.features;
            if (!f) return;
            if (f.hasConclusion) return;
            if (f.hypothesesCount === 0) return;

            const bb = systemCore.modules.get('blackboard');
            const hypRegion = bb?.regions.get('hypotheses');
            if (!hypRegion) return;

            let fed = 0;
            for (const [key] of hypRegion.entries) {
                if (fed >= 3) break;
                wm2.addHypothesis(
                    `[pendiente de ${session.label}] ${String(key).substring(0, 100)}`,
                    { confidence: 0.35, source: 'blackboard_observer' }
                );
                fed++;
            }

            this.metrics.wm2Fed += fed;
        } catch (_) {
            this.metrics.errors++;
        }
    }

    _feedMemory(session) {
        try {
            const mem = systemCore.modules.get('memory');
            if (!mem?.addToWorkingMemory) return;

            const f = session.features;
            if (!f) return;

            // Solo recordar sesiones significativas
            const isSignificant =
                f.hasConclusion ||
                f.durationMs > 20000 ||
                f.hypothesesCount >= 3;

            if (!isSignificant) return;

            const summary = this._composeSessionSummary(session);
            mem.addToWorkingMemory(summary, {
                biochemical: {},
                emotional:   {},
                cognitive:   { atencion: 60, insight: f.hasConclusion ? 50 : 20 },
                severidad:   f.hasConclusion ? 0.35 : 0.6,
            });

            this.metrics.memoriesFed++;
        } catch (_) {
            this.metrics.errors++;
        }
    }

    _composeSessionSummary(session) {
        const f = session.features;
        const parts = [`Deliberé sobre ${session.label}`];
        if (f.writerCount > 0) parts.push(`con ${f.writerCount} módulos`);
        if (f.hypothesesCount > 0) parts.push(`${f.hypothesesCount} hipótesis`);
        if (f.critiquesCount > 0) parts.push(`${f.critiquesCount} críticas`);
        if (f.hasConclusion) parts.push('y llegué a una conclusión');
        else parts.push('sin conclusión clara');
        if (f.durationMs > 0) parts.push(`en ${(f.durationMs / 1000).toFixed(0)}s`);
        return parts.join(' ') + '.';
    }

    _feedSelfCore(session) {
        try {
            const selfCore = systemCore.selfCore;
            if (!selfCore?.proposeAction) return;

            const f = session.features;
            if (!f) return;

            // Evento narrativo: la deliberación es parte de la biografía
            if (f.durationMs > 30000 && f.hasConclusion) {
                selfCore.proposeAction({
                    type: 'record_reflection',
                    reason: 'significant_blackboard_session',
                    metadata: {
                        sessionId: session.id,
                        label: session.label,
                        durationMs: f.durationMs,
                        hasConclusion: true,
                    },
                });
                this.metrics.selfCoreFed++;
            }

            // Alerta: deliberación larga sin conclusión
            if (f.durationMs > 60000 && !f.hasConclusion && f.hypothesesCount >= 5) {
                selfCore.proposeAction({
                    type: 'reflection_needed',
                    reason: 'unresolved_deliberation',
                    metadata: {
                        sessionId: session.id,
                        label: session.label,
                        hypothesisCount: f.hypothesesCount,
                    },
                });
                this.metrics.selfCoreFed++;
            }
        } catch (_) {
            this.metrics.errors++;
        }
    }

    _feedML(session) {
        try {
            const ml = systemCore.modules.get('ML');
            if (!ml?.observeEverything) return;

            const f = session.features;
            if (!f) return;

            // Cada sesión es una "acción" del sistema con resultado parcial
            ml.observeEverything({
                source: 'blackboard',
                action: session.label,
                result: f.hasConclusion ? 'success' : 'partial',
                durationMs: f.durationMs,
                cost: f.writes,
                confidence: f.hasConclusion ? 0.7 : 0.4,
                context: {
                    urgency: 0.5,
                    complexity: Math.min(1, f.regionCount / 8),
                    isNew: false,
                    hasAnalogies: (f.regionsTouched || []).includes('analogies'),
                },
            });

            this.metrics.mlFed++;
        } catch (_) {
            this.metrics.errors++;
        }
    }

    // ============================================================
    // FASE 4: CORRELACIÓN CON OUTCOMES
    // ============================================================

    _queueOutcomeCheck(session) {
        this._pendingOutcomes.set(session.id, {
            expiresAt: Date.now() + HARD_LIMITS.pendingOutcomeTtlMs,
            session,
        });

        // Purgar viejos
        if (this._pendingOutcomes.size > 50) {
            const now = Date.now();
            for (const [id, entry] of this._pendingOutcomes) {
                if (entry.expiresAt < now) this._pendingOutcomes.delete(id);
            }
        }
    }

    _onSystemEvent(evt) {
        if (!evt || !evt.type) return;

        const outcomeMap = {
            'hp_plan_completed':            'success',
            'hp_plan_failed':               'failure',
            'hp_plan_aborted':              'failure',
            'coherence_resolved':           'success',
            'vc_verification_completed':    null, // ambiguo, ignorar
            'emergency_resolved':           'success',
        };

        const outcome = outcomeMap[evt.type];
        if (!outcome) return;

        // Buscar la sesión más reciente (dentro de la ventana)
        const now = Date.now();
        let chosen = null;

        for (const [id, entry] of this._pendingOutcomes) {
            const age = now - entry.session.endedAt;
            if (age < HARD_LIMITS.sessionOutcomeWindow) {
                if (!chosen || entry.session.endedAt > chosen.session.endedAt) {
                    chosen = entry;
                }
            }
        }

        if (!chosen) return;

        this._pendingOutcomes.delete(chosen.session.id);
        this._linkOutcome(chosen.session, outcome, evt.type);
    }

    _linkOutcome(session, outcome, source) {
        session.outcome = outcome;
        session.outcomeSource = source;
        session.outcomeAt = Date.now();
        session.reward = outcome === 'success' ? 1.0 : -0.5;

        this.metrics.outcomesLinked++;

        // Actualizar patrones agregados
        this._updatePatterns(session);

        systemCore.dispatchEvent('blackboard_outcome_linked', {
            sessionId: session.id,
            label: session.label,
            outcome,
            source,
            reward: session.reward,
            features: session.features,
        });
    }

    _updatePatterns(session) {
        const f = session.features;
        if (!f) return;

        // Patrón 1: co-ocurrencia de writers
        if (f.writers.length >= 2) {
            const combo = f.writers.slice().sort().slice(0, 3).join('+');
            const entry = this.patterns.writerCooccurrence.get(combo) || {
                count: 0, successes: 0, failures: 0,
            };
            entry.count++;
            if (session.outcome === 'success') entry.successes++;
            else if (session.outcome === 'failure') entry.failures++;

            this.patterns.writerCooccurrence.set(combo, entry);

            if (this.patterns.writerCooccurrence.size > HARD_LIMITS.writerCombosMax) {
                // Podar los menos frecuentes
                const sorted = [...this.patterns.writerCooccurrence.entries()]
                    .sort((a, b) => b[1].count - a[1].count)
                    .slice(0, Math.floor(HARD_LIMITS.writerCombosMax * 0.7));
                this.patterns.writerCooccurrence = new Map(sorted);
            }
        }

        // Patrón 2: sesiones lentas vs rápidas
        const threshold = tuning('blackboardObserver.slowSessionMs', 30000);
        if (session.durationMs > threshold) {
            this.patterns.slowSessionOutcomes.slow++;
            if (session.outcome === 'success') this.patterns.slowSessionOutcomes.slowSuccess++;
        } else {
            this.patterns.slowSessionOutcomes.fast++;
            if (session.outcome === 'success') this.patterns.slowSessionOutcomes.fastSuccess++;
        }

        // Patrón 3: conclusión por label
        const labelEntry = this.patterns.conclusionByLabel.get(session.label) || {
            count: 0, concluded: 0,
        };
        labelEntry.count++;
        if (f.hasConclusion) labelEntry.concluded++;
        this.patterns.conclusionByLabel.set(session.label, labelEntry);
    }

    // ============================================================
    // FASE 5: AGREGACIÓN Y APRENDIZAJE
    // ============================================================

    update(_input, _deltaTime) {
        if (!this._initialized) return this.getState();

        const now = Date.now();

        // Agregar patrones cada 60s
        if (now - this._lastAnalysisAt > HARD_LIMITS.patternAggregateMs) {
            this._lastAnalysisAt = now;
            this._aggregateAnalysis();
        }

        // Alimentar de vuelta a ML cada 5 min
        if (now - this._lastFeedbackAt > HARD_LIMITS.feedbackToMLMs) {
            this._lastFeedbackAt = now;
            this._feedLearnedPatternsBack();
        }

        // Limpiar outcomes pendientes expirados
        for (const [id, entry] of this._pendingOutcomes) {
            if (entry.expiresAt < now) this._pendingOutcomes.delete(id);
        }

        return this.getState();
    }

    _aggregateAnalysis() {
        const linked = this.sessions.filter(s => s.outcome !== null);
        if (linked.length < 5) return;

        const good = linked.filter(s => s.outcome === 'success');
        const bad = linked.filter(s => s.outcome === 'failure');

        if (good.length === 0 || bad.length === 0) return;

        const avg = (arr, key) => arr.length > 0
            ? arr.reduce((s, x) => s + (x.features?.[key] ?? 0), 0) / arr.length
            : 0;

        const analysis = {
            at: Date.now(),
            totalLinked: linked.length,
            goodCount: good.length,
            badCount: bad.length,
            good: {
                avgDurationMs:  Math.round(avg(good, 'durationMs')),
                avgWrites:      +avg(good, 'writes').toFixed(1),
                avgRegions:     +avg(good, 'regionCount').toFixed(1),
                avgHypotheses:  +avg(good, 'hypothesesCount').toFixed(1),
                avgCritiques:   +avg(good, 'critiquesCount').toFixed(1),
                conclusionRate: +(good.filter(s => s.features?.hasConclusion).length / good.length).toFixed(3),
            },
            bad: {
                avgDurationMs:  Math.round(avg(bad, 'durationMs')),
                avgWrites:      +avg(bad, 'writes').toFixed(1),
                avgRegions:     +avg(bad, 'regionCount').toFixed(1),
                avgHypotheses:  +avg(bad, 'hypothesesCount').toFixed(1),
                avgCritiques:   +avg(bad, 'critiquesCount').toFixed(1),
                conclusionRate: +(bad.filter(s => s.features?.hasConclusion).length / bad.length).toFixed(3),
            },
        };

        this._lastAnalysis = analysis;

        // Extraer insights concretos
        this._extractInsights(analysis);

        systemCore.dispatchEvent('blackboard_analysis', analysis);
    }

    _extractInsights(analysis) {
        const insights = [];

        // Insight 1: presencia de conclusión
        const conclusionGap = analysis.good.conclusionRate - analysis.bad.conclusionRate;
        if (Math.abs(conclusionGap) > 0.3) {
            insights.push({
                type: 'conclusion_presence',
                text: conclusionGap > 0
                    ? `Las deliberaciones que terminan con conclusión tienen ${Math.round(analysis.good.conclusionRate * 100)}% de éxito; las que no, ${Math.round(analysis.bad.conclusionRate * 100)}%.`
                    : `Terminar con conclusión no garantiza éxito: ${Math.round(analysis.bad.conclusionRate * 100)}% de sesiones con conclusión fallan.`,
                confidence: Math.min(1, Math.abs(conclusionGap) * 2),
            });
        }

        // Insight 2: hipótesis vs críticas
        if (analysis.bad.avgHypotheses > analysis.bad.avgCritiques * 3 && analysis.bad.avgHypotheses >= 3) {
            insights.push({
                type: 'hypothesis_without_critique',
                text: `Las sesiones que fallan suelen tener muchas hipótesis (${analysis.bad.avgHypotheses.toFixed(1)}) y pocas críticas (${analysis.bad.avgCritiques.toFixed(1)}). Criticar antes de concluir ayuda.`,
                confidence: 0.7,
            });
        }

        // Insight 3: velocidad
        const slow = this.patterns.slowSessionOutcomes;
        if (slow.slow >= 3 && slow.fast >= 3) {
            const slowRate = slow.slow > 0 ? slow.slowSuccess / slow.slow : 0;
            const fastRate = slow.fast > 0 ? slow.fastSuccess / slow.fast : 0;
            if (Math.abs(slowRate - fastRate) > 0.25) {
                insights.push({
                    type: 'speed',
                    text: slowRate > fastRate
                        ? `Las deliberaciones lentas (>30s) funcionan mejor: ${Math.round(slowRate * 100)}% vs ${Math.round(fastRate * 100)}%.`
                        : `Las deliberaciones rápidas funcionan mejor: ${Math.round(fastRate * 100)}% vs ${Math.round(slowRate * 100)}%.`,
                    confidence: 0.6,
                });
            }
        }

        // Insight 4: región más usada
        for (const [label, data] of this.patterns.conclusionByLabel) {
            if (data.count < 3) continue;
            const rate = data.concluded / data.count;
            if (rate > 0.8) {
                insights.push({
                    type: 'label_efficiency',
                    text: `Las deliberaciones de tipo "${label}" casi siempre concluyen (${Math.round(rate * 100)}%).`,
                    confidence: 0.5,
                });
            }
        }

        // Añadir a insights aprendidos
        for (const insight of insights) {
            const exists = this._learnedInsights.some(i => i.text === insight.text);
            if (!exists) {
                insight.learnedAt = Date.now();
                this._learnedInsights.push(insight);
                this.metrics.insightsLearned++;

                systemCore.dispatchEvent('blackboard_insight_learned', insight);

                // Registrar en SelfModel como creencia emergente
                try {
                    if (systemCore.internalAI?.selfModel?.addBelief) {
                        systemCore.internalAI.selfModel.addBelief(
                            insight.text,
                            insight.confidence
                        );
                    }
                } catch (_) {}
            }
        }

        if (this._learnedInsights.length > this._maxInsights) {
            this._learnedInsights = this._learnedInsights.slice(-this._maxInsights);
        }
    }

    _feedLearnedPatternsBack() {
        if (!this._lastAnalysis) return;

        const ml = systemCore.modules.get('ML');
        if (!ml?.observeEverything) return;

        const a = this._lastAnalysis;
        const conclusionGap = a.good.conclusionRate - a.bad.conclusionRate;

        // Enviar el patrón al meta-learner como observación estratégica
        if (Math.abs(conclusionGap) > 0.3) {
            try {
                ml.observeEverything({
                    source: 'blackboard_pattern',
                    action: 'conclusion_presence',
                    result: conclusionGap > 0 ? 'success' : 'failure',
                    confidence: Math.min(0.9, Math.abs(conclusionGap)),
                    durationMs: 0,
                    cost: 0,
                    context: { urgency: 0.3, complexity: 0.5, isNew: false },
                });
            } catch (_) {}
        }
    }

    // ============================================================
    // FASE 6: PRE-POBLAR SIGUIENTE SESIÓN
    // ============================================================

    /**
     * Se llama DESDE FUERA (por quien orquesta deliberaciones)
     * justo después de `blackboard.openScope(label)`, para inyectar
     * hints aprendidos en la región `hypotheses`.
     *
     * No se autocarga — es una decisión del coordinador.
     */
    prePopulateWithHints(label = null) {
        const bb = systemCore.modules.get('blackboard');
        if (!bb) return 0;

        const hints = this._getRelevantHints(label);
        if (hints.length === 0) return 0;

        let written = 0;
        for (const hint of hints.slice(0, HARD_LIMITS.maxPrePopulateEntries)) {
            try {
                bb.write(
                    'hypotheses',
                    `observer_hint_${written}`,
                    {
                        type: 'learned_hint',
                        source: 'blackboard_observer',
                        text: hint.text,
                        confidence: hint.confidence,
                    },
                    OBSERVER_WRITER_TAG
                );
                written++;
            } catch (_) {}
        }

        if (written > 0) {
            this.metrics.prePopulationsDone++;
            systemCore.dispatchEvent('blackboard_prepopulated', {
                label,
                hintsWritten: written,
            });
        }

        return written;
    }

    _getRelevantHints(label) {
        const hints = [];

        for (const insight of this._learnedInsights) {
            if (insight.confidence >= 0.5) {
                hints.push(insight);
            }
        }

        // Añadir hints específicos del label si aplica
        if (label) {
            const labelData = this.patterns.conclusionByLabel.get(label);
            if (labelData && labelData.count >= 3) {
                const rate = labelData.concluded / labelData.count;
                if (rate < 0.4) {
                    hints.push({
                        text: `Las sesiones tipo "${label}" suelen no concluir. Ser explícito con la conclusión.`,
                        confidence: 0.6,
                    });
                }
            }
        }

        return hints.sort((a, b) => b.confidence - a.confidence);
    }

    // ============================================================
    // INTROSPECCIÓN
    // ============================================================

    getInsights() {
        return this._learnedInsights.slice();
    }

    getLearnedInsightsText() {
        if (this._learnedInsights.length === 0) {
            return 'Todavía no he aprendido nada de mis deliberaciones.';
        }
        return this._learnedInsights
            .slice(-5)
            .map(i => `• ${i.text}`)
            .join('\n');
    }

    getState() {
        return {
            initialized: this._initialized,
            sessionsKept: this.sessions.length,
            pendingOutcomes: this._pendingOutcomes.size,
            metrics: { ...this.metrics },
            lastAnalysis: this._lastAnalysis ? {
                totalLinked: this._lastAnalysis.totalLinked,
                goodRate: +(this._lastAnalysis.goodCount / this._lastAnalysis.totalLinked).toFixed(3),
                badRate: +(this._lastAnalysis.badCount / this._lastAnalysis.totalLinked).toFixed(3),
            } : null,
            learnedInsightsCount: this._learnedInsights.length,
            learnedInsights: this._learnedInsights.slice(-3),
            topWriterCombos: [...this.patterns.writerCooccurrence.entries()]
                .sort((a, b) => b[1].count - a[1].count)
                .slice(0, 5)
                .map(([combo, data]) => ({
                    combo,
                    count: data.count,
                    successRate: data.count > 0
                        ? +(data.successes / data.count).toFixed(3)
                        : 0,
                })),
            slowVsFast: { ...this.patterns.slowSessionOutcomes },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            recentSessions: this.sessions.slice(-20).map(s => s.toJSON()),
            allInsights: this._learnedInsights.slice(),
        };
    }

    // ============================================================
    // [NUEVO V1.1] PERSISTENCIA — llamado desde shutdown en server.js
    // ============================================================

    /**
     * Persiste el estado del observer en un snapshot.
     * Invocado por `server.js → shutdown() → flushes[]`.
     *
     * No falla si no hay DB: solo devuelve false y no rompe el shutdown.
     * Gracias a esto, los insights y patrones aprendidos sobreviven
     * reinicios, y pueden recuperarse consultando el último snapshot
     * `blackboard_observer` si en el futuro se quiere rehidratar.
     */
    async forceFlush() {
        try {
            if (!systemCore?.database?.isInitialized) return false;
            if (typeof systemCore.database.saveSnapshot !== 'function') return false;

            await systemCore.database.saveSnapshot(
                'blackboard_observer',
                JSON.stringify(this.exportData()),
                {
                    timestamp: Date.now(),
                    simTime: systemCore.systemTime || 0,
                    metadata: {
                        sessionsKept: this.sessions.length,
                        insightsLearned: this._learnedInsights.length,
                        outcomesLinked: this.metrics.outcomesLinked,
                        linkedSessions: this.sessions.filter(s => s.outcome !== null).length,
                    },
                }
            );
            return true;
        } catch (_) {
            this.metrics.errors++;
            return false;
        }
    }

    reset() {
        this.sessions = [];
        this._currentSession = null;
        this._pendingOutcomes.clear();
        this.patterns = {
            writerCooccurrence: new Map(),
            hypothesisHashes: new Map(),
            conclusionByLabel: new Map(),
            slowSessionOutcomes: { slow: 0, slowSuccess: 0, fast: 0, fastSuccess: 0 },
        };
        this._learnedInsights = [];
        this._lastAnalysis = null;
        this._lastAnalysisAt = 0;
        this._lastFeedbackAt = 0;
        this.metrics = {
            sessionsObserved: 0, sessionsAnalyzed: 0, ambientWrites: 0,
            salFed: 0, cwmFed: 0, wm2Fed: 0, memoriesFed: 0,
            selfCoreFed: 0, mlFed: 0, outcomesLinked: 0,
            insightsLearned: 0, prePopulationsDone: 0, errors: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {
        this._pendingOutcomes.clear();
    }
}

export const blackboardObserver = new BlackboardObserver();
