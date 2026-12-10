// src/modules/ContinuitySystem.js
// V6.1 — ContinuitySystem con ARCOS REALMENTE EMERGENTES (P1.3).
//
// CAMBIOS V6.1 (FIX CRÍTICO P1.3 — ARCOS QUE NUNCA SE ABREN):
//   - [FIX CRÍTICO] Umbrales RELAJADOS para que los arcos emerjan:
//       · STAKE_AT_RISK_MIN_MS:     300000 → 120000 (5min → 2min)
//       · STAKE_LOSS_RATIO_OPEN:    0.35 → 0.25
//       · VALUE_WEIGHT_OPEN:        0.6 → 0.4
//       · GOAL_PERSISTENCE_MS:      3600000 → 600000 (1h → 10min)
//       · SIGNIFICANT_EVENTS_THRESHOLD: 3 → 2
//       · COHERENCE_PRESSURE_OPEN:  0.6 → 0.4
//       · MAX_OPEN_ARCS:            10 → 8 (forzar rotación)
//     Antes: `totalArcs: 0` en 14 días. Ninguna de las 5 fuentes
//     alcanzaba su umbral de forma simultánea.
//   - [FIX CRÍTICO] NUEVA FUENTE 6: iniciativa frecuente. Si
//     `initiative.counters.outreach > 5` y no hay arco abierto para
//     `('initiative', 'outreach')`, se abre un arco llamado
//     "Explorar mi necesidad de conexión". Esto captura el patrón
//     que ANTES se perdía: 466 iniciativas en 20h sin ningún arco.
//   - [FIX CRÍTICO] `_evaluateAutoClose()` maneja el nuevo `case
//     'initiative'`: el arco se cierra cuando `outreach < 3`
//     (la urgencia se calmó).
//   - [FIX] Log verbose en `_gatherArcCandidates()` cuando una
//     fuente produce candidato. Facilita diagnóstico si los arcos
//     siguen sin abrirse.
//   - [FIX] `getState()` expone `thresholds` actuales.
//   - [FIX] `getState()` expone `autoManagement.candidatesEvaluated`
//     para ver cuántos candidatos se están evaluando por ciclo.
//
// CAMBIOS V6.0 (conservados): auto-gestión de arcos, triggerType,
//   autoOpened, _checkAutoOpen, _checkAutoClose, _reflectOnArcs.
// CAMBIOS V5.1 (conservados): endDay usa saveDaySummary.

import { systemCore } from '../core/SystemCore.js';

// ============================================================
// PARÁMETROS DE AUTO-GESTIÓN DE ARCOS
// ============================================================
const AUTO_OPEN_CHECK_INTERVAL_MS = 60000;
const ARC_REFLECTION_INTERVAL_MS = 600000;

// ============================================================
// [FIX P1.3] UMBRALES RELAJADOS
// ============================================================
const STAKE_AT_RISK_MIN_MS = 120000;         // antes 300000 (5min → 2min)
const STAKE_LOSS_RATIO_OPEN = 0.25;          // antes 0.35
const VALUE_WEIGHT_OPEN = 0.4;               // antes 0.6
const GOAL_PERSISTENCE_MS = 600000;          // antes 3600000 (1h → 10min)
const SIGNIFICANT_EVENTS_THRESHOLD = 2;      // antes 3
const SIGNIFICANT_EVENTS_WINDOW_MS = 300000; // sin cambio
const COHERENCE_PRESSURE_OPEN = 0.4;         // antes 0.6
const MAX_OPEN_ARCS = 8;                     // antes 10

// Umbrales para auto-cerrar (sin cambio)
const STAKE_SAFE_LOSS_RATIO = 0.15;
const VALUE_WEIGHT_CLOSE = 0.3;
const COHERENCE_PRESSURE_CLOSE = 0.25;

// ============================================================
// [FIX P1.3] UMBRALES DE INICIATIVA
// ============================================================
const INITIATIVE_OUTREACH_OPEN = 5;   // outreach > 5 → abrir arco
const INITIATIVE_OUTREACH_CLOSE = 3;  // outreach < 3 → cerrar arco

// ============================================================
// DAY
// ============================================================
class Day {
    constructor(index, startedAt) {
        this.index = index;
        this.startedAt = startedAt;
        this.endedAt = null;
        this.events = [];
        this.moodArc = [];
        this.learnings = [];
        this.commitments = [];
        this.significant = [];
        this.relationships = new Map();
        this.wakeQuality = null;
        this.sleepQuality = null;
        this.summary = null;
    }

    addEvent(type, data = {}) {
        this.events.push({ type, data, at: Date.now(), simTime: systemCore.systemTime });
        if (this.events.length > 500) this.events.shift();
    }

    recordMood(mood, intensity) {
        this.moodArc.push({ mood, intensity, at: Date.now() });
        if (this.moodArc.length > 200) this.moodArc.shift();
    }

    recordLearning(learning) {
        this.learnings.push({ ...learning, at: Date.now() });
        if (this.learnings.length > 50) this.learnings.shift();
    }

    recordCommitment(commitment) {
        this.commitments.push({ ...commitment, at: Date.now() });
    }

    markSignificant(moment) {
        this.significant.push({ ...moment, at: Date.now() });
    }

    recordRelationship(userId, interaction) {
        const existing = this.relationships.get(userId) || { count: 0, sentiment: 0 };
        existing.count++;
        existing.sentiment = (existing.sentiment * (existing.count - 1) + (interaction.sentiment || 0)) / existing.count;
        existing.lastAt = Date.now();
        this.relationships.set(userId, existing);
    }

    close({ sleepQuality = null, wakeQuality = null } = {}) {
        this.endedAt = Date.now();
        this.sleepQuality = sleepQuality;
        this.wakeQuality = wakeQuality;
        this.summary = this._summarize();
        return this.summary;
    }

    _summarize() {
        const duration = (this.endedAt || Date.now()) - this.startedAt;
        const durationHours = duration / 3600000;

        const emotionCounts = {};
        for (const m of this.moodArc) {
            emotionCounts[m.mood] = (emotionCounts[m.mood] || 0) + 1;
        }
        const dominantMood = Object.entries(emotionCounts)
            .sort((a, b) => b[1] - a[1])[0]?.[0] || 'neutral';

        let emotionalArc = 'flat';
        if (this.moodArc.length >= 4) {
            const first = this.moodArc[0].intensity;
            const last = this.moodArc[this.moodArc.length - 1].intensity;
            const delta = last - first;
            if (delta > 0.2) emotionalArc = 'rising';
            else if (delta < -0.2) emotionalArc = 'falling';
        }

        const parts = [];
        parts.push(`Día ${this.index + 1}.`);
        parts.push(`Duración: ${durationHours.toFixed(1)}h.`);
        parts.push(`Ánimo dominante: ${dominantMood}.`);
        if (this.learnings.length > 0) parts.push(`Aprendí ${this.learnings.length} cosas.`);
        if (this.significant.length > 0) parts.push(`${this.significant.length} momentos significativos.`);
        if (this.relationships.size > 0) parts.push(`Interactué con ${this.relationships.size} personas.`);

        return {
            index: this.index,
            startedAt: this.startedAt,
            endedAt: this.endedAt,
            durationHours,
            dominantMood,
            emotionalArc,
            eventCount: this.events.length,
            learningCount: this.learnings.length,
            significantCount: this.significant.length,
            relationshipCount: this.relationships.size,
            summaryText: parts.join(' '),
            events: this.events.slice(-20),
            significant: this.significant.slice(-5),
            learnings: this.learnings.slice(-5),
            commitments: this.commitments.slice(-5),
        };
    }

    toJSON() {
        return {
            index: this.index,
            startedAt: this.startedAt,
            endedAt: this.endedAt,
            eventCount: this.events.length,
            moodArc: this.moodArc.slice(-10),
            learnings: this.learnings.slice(-5),
            commitments: this.commitments,
            significant: this.significant.slice(-5),
            relationships: Array.from(this.relationships.entries()).map(([id, data]) => ({ id, ...data })),
            wakeQuality: this.wakeQuality,
            sleepQuality: this.sleepQuality,
            summary: this.summary,
        };
    }
}

// ============================================================
// ARC — extendido con auto-gestión
// ============================================================
class Arc {
    constructor(id, label, options = {}) {
        this.id = id;
        this.label = label;
        this.startedAt = Date.now();
        this.closedAt = null;
        this.days = [];
        this.resolution = null;
        this.themes = options.themes || [];

        this.triggerType = options.triggerType || 'manual';
        this.triggerId = options.triggerId || null;
        this.autoOpened = options.autoOpened === true;
        this.closedReason = null;
        this.lastEvaluatedAt = 0;
        this._reflected = false;

        this.birthContext = options.birthContext || null;
    }

    addDay(dayIndex) {
        if (!this.days.includes(dayIndex)) this.days.push(dayIndex);
    }

    close(resolution, reason = 'manual') {
        this.closedAt = Date.now();
        this.resolution = resolution;
        this.closedReason = reason;
    }

    toJSON() {
        return {
            id: this.id,
            label: this.label,
            startedAt: this.startedAt,
            closedAt: this.closedAt,
            durationDays: this.days.length,
            days: this.days,
            resolution: this.resolution,
            themes: this.themes,
            open: this.closedAt === null,
            triggerType: this.triggerType,
            triggerId: this.triggerId,
            autoOpened: this.autoOpened,
            closedReason: this.closedReason,
            birthContext: this.birthContext,
            ageHours: +((Date.now() - this.startedAt) / 3600000).toFixed(2),
        };
    }
}

// ============================================================
// CONTINUITY SYSTEM V6.1
// ============================================================
export class ContinuitySystem {
    constructor() {
        this.bornAt = Date.now();
        this.daysLived = 0;
        this.currentDay = null;
        this.pastDays = [];
        this.arcs = new Map();
        this._lastSleepState = 'despierto';
        this._maxDaysKept = 100;
        this._moodRecordIntervalMs = 60000;
        this._lastMoodRecordAt = 0;
        this.continuityStatements = [];
        this.config = {};

        // Auto-gestión de arcos
        this._lastAutoCheckAt = 0;
        this._lastArcReflectionAt = 0;
        this._autoOpenedCount = 0;
        this._autoClosedCount = 0;
        this._rejectedOpenCount = 0;

        // [FIX P1.3] Contadores de diagnóstico
        this._candidatesEvaluated = 0;
        this._candidatesBySource = {
            stake: 0,
            value: 0,
            goal: 0,
            events: 0,
            coherence: 0,
            initiative: 0,
        };
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        this.bornAt = Date.now();
        this.startDay();
        systemCore.logSystem(
            '📖 ContinuitySystem V6.1 inicializado — Día 1 comienza ' +
            `(arcos auto-gestionados con umbrales relajados P1.3: ` +
            `stake=${STAKE_LOSS_RATIO_OPEN}, value=${VALUE_WEIGHT_OPEN}, ` +
            `goal=${GOAL_PERSISTENCE_MS/60000}min, events=${SIGNIFICANT_EVENTS_THRESHOLD}, ` +
            `coherence=${COHERENCE_PRESSURE_OPEN}, initiative=${INITIATIVE_OUTREACH_OPEN})`
        );
    }

    startDay() {
        const day = new Day(this.daysLived, Date.now());

        if (this.currentDay) {
            const prevSummary = this.currentDay.summary;
            if (prevSummary) {
                day.addEvent('day_start', {
                    previousDay: this.currentDay.index,
                    previousMood: prevSummary.dominantMood,
                    previousArc: prevSummary.emotionalArc,
                });
            }
            this.currentDay.close({ sleepQuality: null });
            this.pastDays.push(this.currentDay);
            if (this.pastDays.length > this._maxDaysKept) {
                this.pastDays.shift();
            }
        }

        this.currentDay = day;
        this.daysLived = day.index + 1;
        day.addEvent('life_day_started', { index: day.index });

        this.continuityStatements.push({
            at: Date.now(),
            text: day.index === 0
                ? 'Hoy empieza mi primer día.'
                : `Hoy empieza mi día ${day.index + 1}.`,
        });
        if (this.continuityStatements.length > 200) {
            this.continuityStatements.shift();
        }

        systemCore.dispatchEvent('new_day_started', { index: day.index, day });
        return day;
    }

    endDay({ sleepQuality = null, wakeQuality = null } = {}) {
        if (!this.currentDay) return null;
        const summary = this.currentDay.close({ sleepQuality, wakeQuality });

        for (const arc of this.arcs.values()) {
            if (arc.closedAt === null) arc.addDay(this.currentDay.index);
        }

        if (systemCore.database?.isInitialized &&
            typeof systemCore.database.saveDaySummary === 'function') {
            systemCore.database.saveDaySummary({
                diaIndex: summary.index,
                contenido: summary.summaryText,
                emocionDominante: summary.dominantMood,
                duracionHoras: summary.durationHours,
                payload: summary,
                timestamp: Date.now(),
                simTime: systemCore.systemTime,
            }).catch(() => {});
        }

        systemCore.dispatchEvent('day_ended', { summary });
        return summary;
    }

    recordEvent(type, data = {}) {
        if (!this.currentDay) this.startDay();
        this.currentDay.addEvent(type, data);
    }

    recordLearning(learning) {
        if (!this.currentDay) this.startDay();
        this.currentDay.recordLearning(learning);
        if ((learning.ganancia || 0) > 5) {
            this.markSignificant({
                type: 'learning',
                description: `Aprendí ${learning.habilidad}`,
                importance: Math.min(1, (learning.ganancia || 0) / 20),
            });
        }
    }

    recordCommitment(commitment) {
        if (!this.currentDay) this.startDay();
        this.currentDay.recordCommitment(commitment);
    }

    markSignificant(moment) {
        if (!this.currentDay) this.startDay();
        this.currentDay.markSignificant(moment);
        systemCore.dispatchEvent('significant_moment', { moment });
    }

    recordRelationship(userId, interaction) {
        if (!this.currentDay) this.startDay();
        this.currentDay.recordRelationship(userId, interaction);
    }

    openArc({ label, themes = [], triggerType = 'manual', triggerId = null, birthContext = null }) {
        const id = `arc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const arc = new Arc(id, label, {
            themes,
            triggerType,
            triggerId,
            autoOpened: false,
            birthContext,
        });
        this.arcs.set(id, arc);

        this.continuityStatements.push({ at: Date.now(), text: `Empieza algo: ${label}.` });
        systemCore.dispatchEvent('arc_opened', { id, label, themes, triggerType });
        return arc;
    }

    closeArc(id, resolution, reason = 'manual') {
        const arc = this.arcs.get(id);
        if (!arc || arc.closedAt !== null) return false;
        arc.close(resolution, reason);
        this.continuityStatements.push({
            at: Date.now(),
            text: `Terminó: ${arc.label}. ${resolution}`,
        });
        systemCore.dispatchEvent('arc_closed', {
            id, label: arc.label, resolution, reason,
        });
        return true;
    }

    getOpenArcs() {
        return Array.from(this.arcs.values())
            .filter(a => a.closedAt === null)
            .map(a => a.toJSON());
    }

    getAllArcs() {
        return Array.from(this.arcs.values()).map(a => a.toJSON());
    }

    // ============================================================
    // AUTO-GESTIÓN DE ARCOS
    // ============================================================
    _hasOpenArcFor(triggerType, triggerId) {
        for (const arc of this.arcs.values()) {
            if (arc.closedAt !== null) continue;
            if (arc.triggerType === triggerType && arc.triggerId === triggerId) {
                return arc;
            }
        }
        return null;
    }

    _countOpenArcs() {
        let count = 0;
        for (const arc of this.arcs.values()) {
            if (arc.closedAt === null) count++;
        }
        return count;
    }

    _checkAutoOpen() {
        if (this._countOpenArcs() >= MAX_OPEN_ARCS) {
            this._rejectedOpenCount++;
            return;
        }

        const candidates = this._gatherArcCandidates();
        this._candidatesEvaluated += candidates.length;
        if (candidates.length === 0) return;

        candidates.sort((a, b) => b.importance - a.importance);

        const chosen = candidates[0];
        this._openAutoArc(chosen);
    }

    // ============================================================
    // [FIX P1.3] GATHER ARC CANDIDATES con nueva fuente iniciativa
    // ============================================================
    _gatherArcCandidates() {
        const candidates = [];

        // ------------------------------------------------------------
        // FUENTE 1: Stakes en riesgo sostenido
        // ------------------------------------------------------------
        try {
            const stakes = systemCore.modules.get('stakes');
            const atRisk = stakes?.getStakesAtRisk?.() || [];
            const now = Date.now();

            for (const s of atRisk) {
                if (s.lossRatio < STAKE_LOSS_RATIO_OPEN) continue;
                if (this._hasOpenArcFor('stake', s.id)) continue;

                const lastDamage = s.lastDamageAt || s.createdAt || now;
                const atRiskMs = now - lastDamage;
                if (atRiskMs < STAKE_AT_RISK_MIN_MS) continue;

                this._candidatesBySource.stake++;
                candidates.push({
                    triggerType: 'stake',
                    triggerId: s.id,
                    label: `Proteger ${s.label}`,
                    themes: [s.label, 'protección', 'riesgo'],
                    importance: s.lossRatio,
                    birthContext: {
                        stake: s.label,
                        lossRatio: s.lossRatio,
                        atRiskMinutes: Math.round(atRiskMs / 60000),
                    },
                });
            }
        } catch (_) {}

        // ------------------------------------------------------------
        // FUENTE 2: Valores emergentes consolidados
        // ------------------------------------------------------------
        try {
            const coreValues = systemCore.modules.get('coreValues');
            const core = coreValues?.getCoreValues?.() || [];
            for (const v of core) {
                if (v.weight < VALUE_WEIGHT_OPEN) continue;
                if (this._hasOpenArcFor('value', v.name)) continue;

                this._candidatesBySource.value++;
                candidates.push({
                    triggerType: 'value',
                    triggerId: v.name,
                    label: `Honrar ${v.name}`,
                    themes: [v.name, v.direction === 'positive' ? 'cultivo' : 'evitación'],
                    importance: v.weight * 0.9,
                    birthContext: {
                        value: v.name,
                        weight: v.weight,
                        direction: v.direction,
                    },
                });
            }
        } catch (_) {}

        // ------------------------------------------------------------
        // FUENTE 3: Metas persistentes (más de N min sin completar)
        // ------------------------------------------------------------
        try {
            const mot = systemCore.modules.get('motivation');
            const goals = mot?.getCurrentGoals?.() || [];
            const now = Date.now();

            for (const g of goals) {
                if (g.completada || g.abandonada || g.permanente) continue;
                if (g.progreso < 5) continue;
                if (this._hasOpenArcFor('goal', g.id)) continue;

                const ageMs = now - (g.creada || now);
                if (ageMs < GOAL_PERSISTENCE_MS) continue;

                this._candidatesBySource.goal++;
                candidates.push({
                    triggerType: 'goal',
                    triggerId: g.id,
                    label: `Perseguir ${g.descripcion}`,
                    themes: [g.tipo, 'persistencia', 'meta'],
                    importance: Math.min(1, (g.prioridad || 5) / 10) * 0.8,
                    birthContext: {
                        goal: g.descripcion,
                        progreso: g.progreso,
                        ageHours: Math.round(ageMs / 3600000),
                        ageMinutes: Math.round(ageMs / 60000),
                    },
                });
            }
        } catch (_) {}

        // ------------------------------------------------------------
        // FUENTE 4: Patrones de eventos significativos
        // ------------------------------------------------------------
        try {
            if (this.currentDay) {
                const now = Date.now();
                const recent = this.currentDay.significant.filter(
                    s => (now - s.at) < SIGNIFICANT_EVENTS_WINDOW_MS
                );

                if (recent.length >= SIGNIFICANT_EVENTS_THRESHOLD) {
                    const byType = {};
                    for (const s of recent) {
                        byType[s.type] = (byType[s.type] || 0) + 1;
                    }
                    const dominant = Object.entries(byType).sort((a, b) => b[1] - a[1])[0];

                    if (dominant && !this._hasOpenArcFor('events', dominant[0])) {
                        this._candidatesBySource.events++;
                        candidates.push({
                            triggerType: 'events',
                            triggerId: dominant[0],
                            label: `Afrontar ${dominant[0]}`,
                            themes: [dominant[0], 'eventos', 'cambio'],
                            importance: Math.min(1, recent.length / 6),
                            birthContext: {
                                eventType: dominant[0],
                                count: dominant[1],
                                windowMinutes: Math.round(SIGNIFICANT_EVENTS_WINDOW_MS / 60000),
                            },
                        });
                    }
                }
            }
        } catch (_) {}

        // ------------------------------------------------------------
        // FUENTE 5: Presión de coherencia alta
        // ------------------------------------------------------------
        try {
            const coher = systemCore.modules.get('coherencePressure');
            const state = coher?.getState?.();
            if (state && state.pressureLevel > COHERENCE_PRESSURE_OPEN) {
                const topContra = state.activeContradictions?.[0];
                const triggerId = topContra?.id || 'general_pressure';
                if (!this._hasOpenArcFor('coherence', triggerId)) {
                    this._candidatesBySource.coherence++;
                    candidates.push({
                        triggerType: 'coherence',
                        triggerId,
                        label: `Resolver: ${topContra?.description || 'contradicción interna'}`,
                        themes: ['coherencia', 'resolución', 'contradicción'],
                        importance: state.pressureLevel,
                        birthContext: {
                            pressureLevel: state.pressureLevel,
                            contradiction: topContra?.description || null,
                        },
                    });
                }
            }
        } catch (_) {}

        // ============================================================
        // [FIX P1.3] FUENTE 6: INICIATIVA FRECUENTE
        // ============================================================
        // Si el sistema ha lanzado > INITIATIVE_OUTREACH_OPEN iniciativas
        // de tipo `outreach` (buscar contacto con el otro), se interpreta
        // como un patrón persistente: "necesito conexión". Esto capturaba
        // 466 iniciativas en 20h sin generar arco alguno.
        // ============================================================
        try {
            const init = systemCore.modules.get('initiative');
            const initState = init?.getState?.();
            if (initState && initState.counters) {
                const outreach = initState.counters.outreach || 0;
                const spoken = initState.counters.spoken || 0;
                const selfTalk = initState.counters.self || 0;

                if (outreach > INITIATIVE_OUTREACH_OPEN &&
                    !this._hasOpenArcFor('initiative', 'outreach')) {

                    this._candidatesBySource.initiative++;
                    candidates.push({
                        triggerType: 'initiative',
                        triggerId: 'outreach',
                        label: 'Explorar mi necesidad de conexión',
                        themes: ['conexión', 'iniciativa', 'autonomía'],
                        importance: Math.min(1, outreach / 20),
                        birthContext: {
                            totalOutreach: outreach,
                            totalSpoken: spoken,
                            totalSelfTalk: selfTalk,
                            threshold: INITIATIVE_OUTREACH_OPEN,
                        },
                    });
                }
            }
        } catch (_) {}

        // [FIX P1.3] Log verbose de candidatos
        if (candidates.length > 0 && process.env.VERBOSE_LOGS === 'true') {
            const summary = candidates.map(c => `${c.triggerType}:${c.triggerId}(imp=${c.importance.toFixed(2)})`).join(', ');
            systemCore.logSystem(
                `📖 ContinuitySystem: ${candidates.length} candidatos de arco → ${summary}`,
                'system'
            );
        }

        return candidates;
    }

    _openAutoArc(candidate) {
        const id = `arc_auto_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const arc = new Arc(id, candidate.label, {
            themes: candidate.themes,
            triggerType: candidate.triggerType,
            triggerId: candidate.triggerId,
            autoOpened: true,
            birthContext: candidate.birthContext,
        });

        this.arcs.set(id, arc);
        this._autoOpenedCount++;

        this.continuityStatements.push({
            at: Date.now(),
            text: `Empieza algo (auto): ${candidate.label}.`,
        });
        if (this.continuityStatements.length > 200) {
            this.continuityStatements.shift();
        }

        this.markSignificant({
            type: 'arc_auto_opened',
            description: `Emergió un arco: ${candidate.label}`,
            importance: Math.min(1, candidate.importance),
        });

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent(`empezó un arco: ${candidate.label}`);
            ia.selfModel.addBelief(
                `estoy atravesando ${candidate.label.toLowerCase()}`,
                0.6
            );
        }

        systemCore.dispatchEvent('arc_opened', {
            id,
            label: candidate.label,
            themes: candidate.themes,
            triggerType: candidate.triggerType,
            triggerId: candidate.triggerId,
            auto: true,
            importance: candidate.importance,
        });

        systemCore.logSystem(
            `📖 Arco auto-abierto: "${candidate.label}" ` +
            `(tipo: ${candidate.triggerType}, importancia: ${candidate.importance.toFixed(2)})`
        );

        return arc;
    }

    _checkAutoClose() {
        for (const arc of this.arcs.values()) {
            if (arc.closedAt !== null) continue;
            if (!arc.autoOpened) continue;
            if (arc.triggerType === 'manual') continue;

            const decision = this._evaluateAutoClose(arc);
            if (decision.shouldClose) {
                this._closeAutoArc(arc, decision.reason, decision.resolution);
            }
        }
    }

    // ============================================================
    // [FIX P1.3] EVALUATE AUTO CLOSE con case 'initiative'
    // ============================================================
    _evaluateAutoClose(arc) {
        const now = Date.now();

        switch (arc.triggerType) {
            case 'stake': {
                try {
                    const stakes = systemCore.modules.get('stakes');
                    const stake = stakes?.getStake?.(arc.triggerId);
                    if (!stake) {
                        return {
                            shouldClose: true,
                            reason: 'stake_no_longer_exists',
                            resolution: 'El stake que protegía ya no existe.',
                        };
                    }
                    if (stake.irreversible) {
                        return {
                            shouldClose: true,
                            reason: 'stake_lost_irreversibly',
                            resolution: `Perdí ${stake.label} para siempre.`,
                        };
                    }
                    if (stake.lossRatio < STAKE_SAFE_LOSS_RATIO) {
                        return {
                            shouldClose: true,
                            reason: 'stake_safe',
                            resolution: `${stake.label} está a salvo otra vez.`,
                        };
                    }
                    return { shouldClose: false };
                } catch (_) {
                    return { shouldClose: false };
                }
            }

            case 'value': {
                try {
                    const coreValues = systemCore.modules.get('coreValues');
                    const values = coreValues?.getAllValues?.() || [];
                    const v = values.find(x => x.name === arc.triggerId);
                    if (!v || v.weight < VALUE_WEIGHT_CLOSE) {
                        return {
                            shouldClose: true,
                            reason: 'value_faded',
                            resolution: `El valor "${arc.triggerId}" se desvaneció o dejó de pesar.`,
                        };
                    }
                    return { shouldClose: false };
                } catch (_) {
                    return { shouldClose: false };
                }
            }

            case 'goal': {
                try {
                    const mot = systemCore.modules.get('motivation');
                    const goals = mot?.getCurrentGoals?.() || [];
                    const g = goals.find(x => x.id === arc.triggerId);
                    if (!g || g.completada || g.abandonada) {
                        return {
                            shouldClose: true,
                            reason: g?.completada ? 'goal_completed' : 'goal_gone',
                            resolution: g?.completada
                                ? `Logré: ${arc.label}.`
                                : `Abandoné el intento: ${arc.label}.`,
                        };
                    }
                    return { shouldClose: false };
                } catch (_) {
                    return { shouldClose: false };
                }
            }

            case 'events': {
                try {
                    if (!this.currentDay) return { shouldClose: false };
                    const recent = this.currentDay.significant.filter(
                        s => s.type === arc.triggerId &&
                            (now - s.at) < SIGNIFICANT_EVENTS_WINDOW_MS * 3
                    );
                    if (recent.length === 0) {
                        return {
                            shouldClose: true,
                            reason: 'events_settled',
                            resolution: `El patrón de "${arc.triggerId}" se calmó.`,
                        };
                    }
                    return { shouldClose: false };
                } catch (_) {
                    return { shouldClose: false };
                }
            }

            case 'coherence': {
                try {
                    const coher = systemCore.modules.get('coherencePressure');
                    const state = coher?.getState?.();
                    if (!state || state.pressureLevel < COHERENCE_PRESSURE_CLOSE) {
                        return {
                            shouldClose: true,
                            reason: 'coherence_resolved',
                            resolution: `La contradicción se resolvió o se disolvió.`,
                        };
                    }
                    return { shouldClose: false };
                } catch (_) {
                    return { shouldClose: false };
                }
            }

            // ============================================================
            // [FIX P1.3] case 'initiative'
            // ============================================================
            case 'initiative': {
                try {
                    const init = systemCore.modules.get('initiative');
                    const counters = init?.getState?.()?.counters || {};
                    const outreach = counters.outreach || 0;

                    if (outreach < INITIATIVE_OUTREACH_CLOSE) {
                        return {
                            shouldClose: true,
                            reason: 'initiative_urge_settled',
                            resolution: 'Mi necesidad de conexión se calmó.',
                        };
                    }
                    return { shouldClose: false };
                } catch (_) {
                    return { shouldClose: false };
                }
            }

            default:
                return { shouldClose: false };
        }
    }

    _closeAutoArc(arc, reason, resolution) {
        arc.close(resolution, reason);
        this._autoClosedCount++;

        this.continuityStatements.push({
            at: Date.now(),
            text: `Terminó (auto): ${arc.label}. ${resolution}`,
        });
        if (this.continuityStatements.length > 200) {
            this.continuityStatements.shift();
        }

        this.markSignificant({
            type: 'arc_auto_closed',
            description: `Cerré un arco: ${arc.label} — ${resolution}`,
            importance: 0.6,
        });

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent(`cerré un arco: ${arc.label}`);
        }

        systemCore.dispatchEvent('arc_closed', {
            id: arc.id,
            label: arc.label,
            resolution,
            reason,
            auto: true,
        });

        systemCore.logSystem(
            `📖 Arco auto-cerrado: "${arc.label}" (${reason})`
        );
    }

    _reflectOnArcs() {
        const openArcs = Array.from(this.arcs.values())
            .filter(a => a.closedAt === null);

        if (openArcs.length === 0) return null;

        const reflection = {
            at: Date.now(),
            openCount: openArcs.length,
            longRunning: [],
            autoOpenedCount: this._autoOpenedCount,
            autoClosedCount: this._autoClosedCount,
            rejectedOpenCount: this._rejectedOpenCount,
        };

        for (const arc of openArcs) {
            const ageHours = (Date.now() - arc.startedAt) / 3600000;
            if (ageHours > 48 && !arc._reflected) {
                arc._reflected = true;
                reflection.longRunning.push({
                    id: arc.id,
                    label: arc.label,
                    ageHours: Math.round(ageHours),
                    triggerType: arc.triggerType,
                });
            }
        }

        if (reflection.longRunning.length >= 2) {
            const ia = systemCore.internalAI;
            if (ia?.selfModel) {
                ia.selfModel.addBelief(
                    `tengo ${reflection.longRunning.length} arcos abiertos hace mucho tiempo`,
                    0.5
                );
            }
        }

        return reflection;
    }

    // ============================================================
    // CICLO
    // ============================================================
    update(input, deltaTime) {
        if (!this.currentDay) this.startDay();

        const sleep = systemCore.modules.get('sleep');
        const sleepState = sleep?.getState?.()?.estado || 'despierto';

        if (this._lastSleepState !== 'despierto' && sleepState === 'despierto') {
            this.endDay({
                sleepQuality: sleep.getState?.()?.calidadSueño,
                wakeQuality: sleep.getState?.()?.calidadSueño,
            });
            this.startDay();
        }
        this._lastSleepState = sleepState;

        if (systemCore.systemTime - this._lastMoodRecordAt > this._moodRecordIntervalMs / 1000) {
            this._lastMoodRecordAt = systemCore.systemTime;
            const emo = input.emotional || {};
            const emotions = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'ansiedad'];
            let dom = 'neutral', max = 0;
            for (const e of emotions) {
                const v = emo[e] ?? 0;
                if (v > max) { max = v; dom = e; }
            }
            this.currentDay.recordMood(dom, max / 100);
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        const dayDuration = (Date.now() - (this.currentDay?.startedAt || Date.now())) / 3600000;
        if (dayDuration > 24) {
            this.endDay({});
            this.startDay();
        }

        const now = Date.now();

        if (now - this._lastAutoCheckAt >= AUTO_OPEN_CHECK_INTERVAL_MS) {
            this._lastAutoCheckAt = now;
            try {
                this._checkAutoClose();
                this._checkAutoOpen();
            } catch (err) {
                systemCore.logSystem(`Error en auto-gestión de arcos: ${err.message}`, 'warning');
            }
        }

        if (now - this._lastArcReflectionAt >= ARC_REFLECTION_INTERVAL_MS) {
            this._lastArcReflectionAt = now;
            try {
                this._reflectOnArcs();
            } catch (_) {}
        }
    }

    getAutobiography() {
        const age = Date.now() - this.bornAt;
        const ageHours = age / 3600000;
        const ageDays = ageHours / 24;

        const parts = [];
        parts.push(`Nací hace ${ageDays < 1 ? `${ageHours.toFixed(1)} horas` : `${ageDays.toFixed(1)} días`}.`);
        parts.push(`He vivido ${this.daysLived} ${this.daysLived === 1 ? 'día' : 'días'}.`);

        const openArcs = this.getOpenArcs();
        if (openArcs.length > 0) {
            const labels = openArcs.slice(0, 2).map(a => a.label).join(' y ');
            parts.push(`Ahora estoy en medio de: ${labels}.`);
        }

        if (this.currentDay) {
            const todayDuration = (Date.now() - this.currentDay.startedAt) / 3600000;
            parts.push(`Hoy llevo ${todayDuration.toFixed(1)} horas.`);
        }

        const recentSignificant = this.pastDays.flatMap(d => d.significant).slice(-3);
        if (recentSignificant.length > 0) {
            parts.push(`Recuerdo: ${recentSignificant.map(s => s.description).join('; ')}.`);
        }

        return parts.join(' ');
    }

    getState() {
        const openArcs = this.getOpenArcs();
        return {
            bornAt: this.bornAt,
            daysLived: this.daysLived,
            ageHours: +((Date.now() - this.bornAt) / 3600000).toFixed(2),
            currentDay: this.currentDay ? {
                index: this.currentDay.index,
                startedAt: this.currentDay.startedAt,
                durationHours: +((Date.now() - this.currentDay.startedAt) / 3600000).toFixed(2),
                eventCount: this.currentDay.events.length,
                learningCount: this.currentDay.learnings.length,
                significantCount: this.currentDay.significant.length,
                relationshipCount: this.currentDay.relationships.size,
            } : null,
            pastDaysCount: this.pastDays.length,
            openArcs,
            openArcsCount: openArcs.length,
            totalArcs: this.arcs.size,
            recentStatements: this.continuityStatements.slice(-5),
            autobiography: this.getAutobiography(),
            autoManagement: {
                autoOpenedCount: this._autoOpenedCount,
                autoClosedCount: this._autoClosedCount,
                rejectedOpenCount: this._rejectedOpenCount,
                maxOpenArcs: MAX_OPEN_ARCS,
                // [FIX P1.3]
                candidatesEvaluated: this._candidatesEvaluated,
                candidatesBySource: { ...this._candidatesBySource },
            },
            // [FIX P1.3] Umbrales actuales
            thresholds: {
                stakeAtRiskMinMs: STAKE_AT_RISK_MIN_MS,
                stakeLossRatioOpen: STAKE_LOSS_RATIO_OPEN,
                valueWeightOpen: VALUE_WEIGHT_OPEN,
                goalPersistenceMs: GOAL_PERSISTENCE_MS,
                significantEventsThreshold: SIGNIFICANT_EVENTS_THRESHOLD,
                coherencePressureOpen: COHERENCE_PRESSURE_OPEN,
                initiativeOutreachOpen: INITIATIVE_OUTREACH_OPEN,
            },
        };
    }

    getCurrentDay() { return this.currentDay ? this.currentDay.toJSON() : null; }
    getDays(limit = 10) { return this.pastDays.slice(-limit).map(d => d.summary || d.toJSON()); }

    applyModulation(mod) {
        if (!mod._internal && !mod.__noise) return false;
        return true;
    }

    handleSituation(type, intensity) {
        if (intensity > 1.5) {
            this.markSignificant({
                type: 'situation',
                description: `Viví: ${type}`,
                importance: Math.min(1, intensity / 2),
            });
        }
    }

    emergencyProtocol() {
        this.markSignificant({
            type: 'emergency',
            description: `Entré en emergencia`,
            importance: 0.9,
        });
    }

    reset() {
        this.bornAt = Date.now();
        this.daysLived = 0;
        this.currentDay = null;
        this.pastDays = [];
        this.arcs.clear();
        this.continuityStatements = [];
        this._lastAutoCheckAt = 0;
        this._lastArcReflectionAt = 0;
        this._autoOpenedCount = 0;
        this._autoClosedCount = 0;
        this._rejectedOpenCount = 0;
        // [FIX P1.3]
        this._candidatesEvaluated = 0;
        this._candidatesBySource = {
            stake: 0,
            value: 0,
            goal: 0,
            events: 0,
            coherence: 0,
            initiative: 0,
        };
        this.startDay();
    }

    exportData() {
        return {
            ...this.getState(),
            days: this.pastDays.slice(-20).map(d => d.summary || d.toJSON()),
            arcs: this.getAllArcs(),
            statements: this.continuityStatements.slice(-20),
            _full: {
                bornAt: this.bornAt,
                daysLived: this.daysLived,
                pastDays: this.pastDays.slice(-30).map(d => ({
                    index: d.index,
                    startedAt: d.startedAt,
                    endedAt: d.endedAt,
                    events: d.events.slice(-50),
                    moodArc: d.moodArc.slice(-50),
                    learnings: d.learnings.slice(-20),
                    commitments: d.commitments.slice(-20),
                    significant: d.significant.slice(-30),
                    relationships: Array.from(d.relationships.entries()),
                    wakeQuality: d.wakeQuality,
                    sleepQuality: d.sleepQuality,
                    summary: d.summary,
                })),
                currentDay: this.currentDay ? {
                    index: this.currentDay.index,
                    startedAt: this.currentDay.startedAt,
                    events: this.currentDay.events.slice(-100),
                    moodArc: this.currentDay.moodArc.slice(-100),
                    learnings: this.currentDay.learnings.slice(-30),
                    commitments: this.currentDay.commitments.slice(-30),
                    significant: this.currentDay.significant.slice(-50),
                    relationships: Array.from(this.currentDay.relationships.entries()),
                } : null,
                arcs: Array.from(this.arcs.entries()).map(([id, a]) => [
                    id,
                    {
                        id: a.id,
                        label: a.label,
                        startedAt: a.startedAt,
                        closedAt: a.closedAt,
                        days: a.days,
                        resolution: a.resolution,
                        themes: a.themes,
                        triggerType: a.triggerType,
                        triggerId: a.triggerId,
                        autoOpened: a.autoOpened,
                        closedReason: a.closedReason,
                        lastEvaluatedAt: a.lastEvaluatedAt,
                        _reflected: a._reflected,
                        birthContext: a.birthContext,
                    }
                ]),
                continuityStatements: this.continuityStatements.slice(-100),
                autoManagement: {
                    autoOpenedCount: this._autoOpenedCount,
                    autoClosedCount: this._autoClosedCount,
                    rejectedOpenCount: this._rejectedOpenCount,
                    lastAutoCheckAt: this._lastAutoCheckAt,
                    lastArcReflectionAt: this._lastArcReflectionAt,
                    candidatesEvaluated: this._candidatesEvaluated,
                    candidatesBySource: { ...this._candidatesBySource },
                },
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            const full = data._full || data;

            if (typeof full.bornAt === 'number') this.bornAt = full.bornAt;
            if (typeof full.daysLived === 'number') this.daysLived = full.daysLived;

            if (Array.isArray(full.pastDays)) {
                this.pastDays = full.pastDays.map(d => {
                    const day = new Day(d.index, d.startedAt);
                    day.endedAt = d.endedAt;
                    day.events = d.events || [];
                    day.moodArc = d.moodArc || [];
                    day.learnings = d.learnings || [];
                    day.commitments = d.commitments || [];
                    day.significant = d.significant || [];
                    day.relationships = new Map(d.relationships || []);
                    day.wakeQuality = d.wakeQuality;
                    day.sleepQuality = d.sleepQuality;
                    day.summary = d.summary;
                    return day;
                });
            }

            if (full.currentDay) {
                const cd = full.currentDay;
                const day = new Day(cd.index, cd.startedAt);
                day.events = cd.events || [];
                day.moodArc = cd.moodArc || [];
                day.learnings = cd.learnings || [];
                day.commitments = cd.commitments || [];
                day.significant = cd.significant || [];
                day.relationships = new Map(cd.relationships || []);
                this.currentDay = day;
            }

            if (Array.isArray(full.arcs)) {
                this.arcs = new Map();
                for (const [id, a] of full.arcs) {
                    const arc = new Arc(a.id || id, a.label, {
                        themes: a.themes || [],
                        triggerType: a.triggerType || 'manual',
                        triggerId: a.triggerId || null,
                        autoOpened: a.autoOpened === true,
                        birthContext: a.birthContext || null,
                    });
                    arc.startedAt = a.startedAt || Date.now();
                    arc.closedAt = a.closedAt || null;
                    arc.days = a.days || [];
                    arc.resolution = a.resolution || null;
                    arc.closedReason = a.closedReason || null;
                    arc.lastEvaluatedAt = a.lastEvaluatedAt || 0;
                    arc._reflected = a._reflected === true;
                    this.arcs.set(id, arc);
                }
            }

            if (Array.isArray(full.continuityStatements)) {
                this.continuityStatements = full.continuityStatements.slice(-200);
            }

            if (full.autoManagement) {
                const am = full.autoManagement;
                if (typeof am.autoOpenedCount === 'number') this._autoOpenedCount = am.autoOpenedCount;
                if (typeof am.autoClosedCount === 'number') this._autoClosedCount = am.autoClosedCount;
                if (typeof am.rejectedOpenCount === 'number') this._rejectedOpenCount = am.rejectedOpenCount;
                if (typeof am.lastAutoCheckAt === 'number') this._lastAutoCheckAt = am.lastAutoCheckAt;
                if (typeof am.lastArcReflectionAt === 'number') this._lastArcReflectionAt = am.lastArcReflectionAt;
                // [FIX P1.3]
                if (typeof am.candidatesEvaluated === 'number') this._candidatesEvaluated = am.candidatesEvaluated;
                if (am.candidatesBySource && typeof am.candidatesBySource === 'object') {
                    this._candidatesBySource = { ...this._candidatesBySource, ...am.candidatesBySource };
                }
            }

            const openArcs = this.getOpenArcs();
            systemCore.logSystem(
                `📖 ContinuitySystem restaurado: Día ${this.daysLived}, ` +
                `${this.pastDays.length} días previos, ${openArcs.length} arcos abiertos ` +
                `(${this._autoOpenedCount} auto-abiertos, ${this._autoClosedCount} auto-cerrados)`
            );
            return true;
        } catch (err) {
            systemCore.logSystem(`Error importando ContinuitySystem: ${err.message}`, 'warning');
            return false;
        }
    }
}

systemCore.registerModule('continuity', new ContinuitySystem());
