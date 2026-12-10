// src/modules/ActionLedger.js
// V5.2 — ActionLedger: autoría real y compromisos constitutivos (P1.2).
//
// CAMBIOS V5.2 (FIX CRÍTICO P1.2 — LEDGER VACÍO):
//   - [FIX CRÍTICO] `_onSystemEvent()` ahora registra MUCHO más:
//       · `hp_plan_completed` → ACTION con category 'plan_completed'
//       · `selfcore_deliberation_completed` → ACTION con category 'deliberation'
//       · `selfcore_decision` → DECLARATION con category 'decision'
//       · `yo_action_dispatched` → ACTION con category 'yo_action' (defensivo)
//       · `hp_plan_failed` → ACTION con category 'plan_failed' (diagnóstico)
//     Antes solo escuchaba 3 eventos: `core_value_refusal`,
//     `initiative_spoken` (solo self_talk forced), y
//     `stake_lost_irreversibly`. Con 466 iniciativas y 137 deliberaciones
//     en 20h, signedEntries era solo 20.
//   - [FIX CRÍTICO] `initiative_spoken` ahora se registra SIEMPRE:
//       · Si es self_talk + forced → DECLARATION (como antes)
//       · Si es cualquier otra → ACTION con category 'initiative'
//     Reorganizado con `if/else` para evitar doble registro.
//   - [FIX] Nuevo `_lastRecordedEvents` con throttle de 1s por
//     (type + category + description) para evitar spam si un módulo
//     emite el mismo evento en ráfaga (ej. selfcore_decision por cada
//     ciclo).
//   - [FIX] Nuevos contadores: `entriesByCategory` y `entriesByType`
//     (últimos 1000 entries) para diagnóstico visible en `getState()`.
//   - [FIX] `metrics.salErrors` se mantiene (compatibilidad).
//   - [FIX] `metrics.totalByCategory` nuevo.
//
// CAMBIOS V5.1 (conservados): record() notifica a SAL, getState
//   expone integración con la capa de razonamiento.
// CAMBIOS V5.0 (conservados): ENTRY_TYPES, CONSTRAINT_TYPES,
//   CommitmentRegistry.

import { systemCore } from '../core/SystemCore.js';

const ENTRY_TYPES = Object.freeze({
    ACTION: 'action',
    COMMITMENT: 'commitment',
    DECLARATION: 'declaration',
    REFUSAL: 'refusal',
    MODULATION: 'modulation',
});

const CONSTRAINT_TYPES = Object.freeze({
    NEVER: 'never',
    ALWAYS: 'always',
    PREFER: 'prefer',
    AVOID: 'avoid',
});

// ============================================================
// [FIX P1.2] THROTTLE DE EVENTOS REPETIDOS
// ============================================================
const RECORD_THROTTLE_MS = 1000;

class LedgerEntry {
    constructor({ type, actor, category, description, context, constraints, at }) {
        this.id = `entry_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.type = type;
        this.actor = actor;
        this.category = category;
        this.description = description;
        this.context = context || null;
        this.constraints = constraints || [];
        this.at = at || Date.now();
        this.simTime = systemCore.systemTime;
        this.signature = null;
        this.reverted = false;
        this.revertedAt = null;
        this.revertedReason = null;
    }

    sign(identityName) {
        const d = new Date(this.at);
        this.signature = `Yo, ${identityName}, el ${d.toLocaleString('es-ES')}, firmé: ${this.description}.`;
        return this.signature;
    }

    revert(reason) {
        this.reverted = true;
        this.revertedAt = Date.now();
        this.revertedReason = reason;
    }

    toJSON() {
        return {
            id: this.id,
            type: this.type,
            actor: this.actor,
            category: this.category,
            description: this.description,
            constraints: this.constraints,
            at: this.at,
            simTime: this.simTime,
            signature: this.signature,
            reverted: this.reverted,
            revertedAt: this.revertedAt,
            revertedReason: this.revertedReason,
        };
    }
}

class CommitmentRegistry {
    constructor() {
        this.commitments = new Map();
    }

    register(entry) {
        if (entry.type !== ENTRY_TYPES.COMMITMENT) return;
        for (const constraint of entry.constraints) {
            const key = `${constraint.type}:${constraint.key}`;
            const existing = this.commitments.get(key);
            if (existing) {
                existing.entries.push(entry.id);
                existing.strength = Math.min(1, existing.strength + 0.1);
            } else {
                this.commitments.set(key, {
                    key,
                    type: constraint.type,
                    value: constraint.value,
                    reason: constraint.reason,
                    entries: [entry.id],
                    createdAt: entry.at,
                    strength: 0.5,
                });
            }
        }
    }

    check(action) {
        if (!action) return { allowed: true, conflicts: [] };
        const conflicts = [];

        for (const commitment of this.commitments.values()) {
            const conflict = this._checkConflict(commitment, action);
            if (conflict) conflicts.push(conflict);
        }

        return { allowed: conflicts.length === 0, conflicts };
    }

    _checkConflict(commitment, action) {
        const cat = action.category || action.type;
        if (commitment.key !== `category:${cat}` && commitment.key !== `global`) {
            return null;
        }

        if (commitment.type === CONSTRAINT_TYPES.NEVER) {
            if (this._matchesValue(action, commitment.value)) {
                return { commitment, reason: 'never_violated', severity: commitment.strength };
            }
        }
        if (commitment.type === CONSTRAINT_TYPES.AVOID) {
            if (this._matchesValue(action, commitment.value)) {
                return { commitment, reason: 'avoid_violated', severity: commitment.strength * 0.7 };
            }
        }
        if (commitment.type === CONSTRAINT_TYPES.ALWAYS) {
            if (!this._matchesValue(action, commitment.value)) {
                return { commitment, reason: 'always_violated', severity: commitment.strength * 0.5 };
            }
        }
        return null;
    }

    _matchesValue(action, value) {
        if (!value) return false;
        const aStr = JSON.stringify(action).toLowerCase();
        return aStr.includes(String(value).toLowerCase());
    }

    getActive() {
        return Array.from(this.commitments.values());
    }

    getByKey(key) {
        return this.commitments.get(key);
    }

    clear() {
        this.commitments.clear();
    }
}

export class ActionLedger {
    constructor() {
        this.entries = [];
        this.maxEntries = 1000;
        this.commitments = new CommitmentRegistry();
        this.identityName = 'Cerebro Digital';
        this._lastRecordedEvents = new Map();
        this.config = {};

        this.metrics = {
            totalRecorded: 0,
            totalSigned: 0,
            totalCommitments: 0,
            totalRefusals: 0,
            totalDeclarations: 0,
            totalActions: 0,
            totalReverts: 0,
            totalByCategory: {},
            salNotified: 0,
            salErrors: 0,
            // [FIX P1.2] Throttle stats
            throttledRecordSkips: 0,
        };
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        this.identityName = characterConfig?.nombre || 'Cerebro Digital';

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        systemCore.logSystem(
            '✍️ ActionLedger V5.2 inicializado — el sistema firma sus actos ' +
            '(P1.2: planes + deliberaciones + decisiones + iniciativa no-forzada)'
        );
    }

    // ============================================================
    // [FIX P1.2] _onSystemEvent AMPLIADO
    // ============================================================
    _onSystemEvent(event) {
        if (!event || !event.type) return;

        // -------- Refusal por valor core (ya existía) --------
        if (event.type === 'core_value_refusal' && event.data) {
            const ref = event.data;
            this.record({
                type: ENTRY_TYPES.REFUSAL,
                actor: 'self',
                category: ref.value,
                description: `Me negué a ${ref.action} por ${ref.value}`,
                context: { reason: ref.reason },
            });
        }

        // ============================================================
        // [FIX P1.2] initiative_spoken — todas las iniciativas
        // ============================================================
        // Antes solo se registraba si era self_talk Y forced.
        // Ahora se registran TODAS:
        //   · self_talk + forced → DECLARATION (ya existente)
        //   · self_talk + NO forced → ACTION
        //   · outreach (cualquier tipo) → ACTION
        // ============================================================
        if (event.type === 'initiative_spoken' && event.data) {
            const init = event.data;
            const text = String(init.text || '').substring(0, 80);
            if (text.length > 5) {
                if (init.type === 'self_talk' && init.forced) {
                    // Declaración forzada (ya existente)
                    this.record({
                        type: ENTRY_TYPES.DECLARATION,
                        actor: 'self',
                        category: 'forced_speech',
                        description: `Dije algo por voluntad: ${text}`,
                        context: { trigger: init.trigger },
                    });
                } else {
                    // [FIX P1.2] Cualquier otra iniciativa
                    this.record({
                        type: ENTRY_TYPES.ACTION,
                        actor: 'self',
                        category: 'initiative',
                        description: `Dije: ${text}`,
                        context: {
                            trigger: init.trigger,
                            type: init.type,
                            dominantPressure: init.dominantPressure,
                            emotion: init.emotion,
                        },
                    });
                }
            }
        }

        // -------- Stake perdido (ya existía) --------
        if (event.type === 'stake_lost_irreversibly' && event.data) {
            const loss = event.data;
            this.record({
                type: ENTRY_TYPES.COMMITMENT,
                actor: 'self',
                category: 'loss_acknowledged',
                description: `Reconocí la pérdida de ${loss.label}`,
                constraints: [{
                    type: CONSTRAINT_TYPES.NEVER,
                    key: 'global',
                    value: `loss:${loss.id}`,
                    reason: 'pérdida_irreversible',
                }],
            });
        }

        // ============================================================
        // [FIX P1.2] hp_plan_completed — PLANES COMPLETADOS
        // ============================================================
        if (event.type === 'hp_plan_completed' && event.data) {
            const d = event.data;
            const planIdShort = (d.planId || 'unknown').substring(0, 40);
            const goalDesc = d.goal?.description || d.goal?.type || 'meta';
            this.record({
                type: ENTRY_TYPES.ACTION,
                actor: 'self',
                category: 'plan_completed',
                description: `Completé un plan para "${goalDesc}": ${planIdShort}…`,
                context: {
                    planId: d.planId,
                    goalId: d.goal?.id,
                    stepsCompleted: d.stepsCompleted,
                    durationMs: d.durationMs,
                    dryRun: d.dryRun || false,
                },
            });
        }

        // ============================================================
        // [FIX P1.2] hp_plan_failed — PLANES FALLIDOS (diagnóstico)
        // ============================================================
        if (event.type === 'hp_plan_failed' && event.data) {
            const d = event.data;
            this.record({
                type: ENTRY_TYPES.ACTION,
                actor: 'self',
                category: 'plan_failed',
                description: `Falló un plan: ${d.reason || 'unknown'}`,
                context: {
                    planId: d.planId,
                    goalId: d.goal?.id,
                    reason: d.reason,
                },
            });
        }

        // ============================================================
        // [FIX P1.2] selfcore_deliberation_completed — DELIBERACIONES
        // ============================================================
        if (event.type === 'selfcore_deliberation_completed' && event.data) {
            const d = event.data;
            const mode = d.mode || 'unknown';
            const conf = typeof d.confidence === 'number'
                ? Math.round(d.confidence * 100)
                : 0;
            this.record({
                type: ENTRY_TYPES.ACTION,
                actor: 'self',
                category: 'deliberation',
                description: `Deliberé (${mode}, confianza ${conf}%)`,
                context: {
                    mode,
                    confidence: d.confidence,
                    traceId: d.traceId,
                    durationMs: d.durationMs,
                },
            });
        }

        // ============================================================
        // [FIX P1.2] selfcore_decision — DECISIONES
        // ============================================================
        if (event.type === 'selfcore_decision' && event.data) {
            const d = event.data;
            const option = String(d.option || 'algo').substring(0, 60);
            this.record({
                type: ENTRY_TYPES.DECLARATION,
                actor: 'self',
                category: 'decision',
                description: `Decidí: ${option}`,
                context: {
                    reason: d.reason,
                    score: d.score,
                },
            });
        }

        // ============================================================
        // [FIX P1.2] yo_action_dispatched — ACCIONES DEL YOMOTOR
        // ============================================================
        // Defensivo: si el evento existe, se registra. Si no, no-op.
        if (event.type === 'yo_action_dispatched' && event.data) {
            const d = event.data;
            this.record({
                type: ENTRY_TYPES.ACTION,
                actor: 'self',
                category: 'yo_action',
                description: `Actué: ${d.action || d.intention || 'acción del yo'}`,
                context: {
                    target: d.dispatchedTo || d.target,
                    reason: d.reason,
                },
            });
        }
    }

    /**
     * Registra una entrada en el ledger.
     * [V7.0] Al registrar, notifica a SAL para simbolización.
     * [FIX P1.2] Throttle por (type, category, description) para
     *            evitar spam si un módulo emite el mismo evento en ráfaga.
     */
    record({ type, actor = 'self', category, description, context = null, constraints = [] }) {
        if (!type || !category || !description) return null;

        // [FIX P1.2] Throttle
        const throttleKey = `${type}|${category}|${String(description).slice(0, 60)}`;
        const now = Date.now();
        const lastAt = this._lastRecordedEvents.get(throttleKey) || 0;
        if (now - lastAt < RECORD_THROTTLE_MS) {
            this.metrics.throttledRecordSkips++;
            return null;
        }
        this._lastRecordedEvents.set(throttleKey, now);

        // Limpiar throttle map si crece
        if (this._lastRecordedEvents.size > 500) {
            const cutoff = now - RECORD_THROTTLE_MS * 10;
            for (const [k, at] of this._lastRecordedEvents) {
                if (at < cutoff) this._lastRecordedEvents.delete(k);
            }
        }

        const entry = new LedgerEntry({
            type,
            actor,
            category,
            description,
            context,
            constraints,
        });

        if (actor === 'self') {
            entry.sign(this.identityName);
            this.metrics.totalSigned++;
        }

        this.entries.push(entry);
        if (this.entries.length > this.maxEntries) {
            this.entries.shift();
        }

        this.commitments.register(entry);
        this.metrics.totalRecorded++;

        if (type === ENTRY_TYPES.COMMITMENT) this.metrics.totalCommitments++;
        if (type === ENTRY_TYPES.REFUSAL) this.metrics.totalRefusals++;
        if (type === ENTRY_TYPES.DECLARATION) this.metrics.totalDeclarations++;
        if (type === ENTRY_TYPES.ACTION) this.metrics.totalActions++;

        // [FIX P1.2] Tracking por categoría
        this.metrics.totalByCategory[category] =
            (this.metrics.totalByCategory[category] || 0) + 1;

        if (type === ENTRY_TYPES.COMMITMENT || constraints.length > 0) {
            systemCore.dispatchEvent('commitment_made', {
                id: entry.id,
                description,
                constraints,
            });
        }

        const cont = systemCore.modules.get('continuity');
        if (cont?.markSignificant &&
            actor === 'self' &&
            (type === ENTRY_TYPES.COMMITMENT || type === ENTRY_TYPES.DECLARATION)) {
            cont.markSignificant({
                type: 'ledger',
                description,
                importance: type === ENTRY_TYPES.COMMITMENT ? 0.8 : 0.6,
            });
        }

        this._notifySAL(entry);

        return entry;
    }

    _notifySAL(entry) {
        try {
            const sal = systemCore.modules.get('SAL');
            if (sal?.onActionRecorded) {
                const result = sal.onActionRecorded(entry);
                this.metrics.salNotified++;
                if (result && typeof result.catch === 'function') {
                    result.catch(() => {
                        this.metrics.salErrors++;
                    });
                }
            }
        } catch (err) {
            this.metrics.salErrors++;
        }
    }

    commit({ description, constraints, context = null }) {
        return this.record({
            type: ENTRY_TYPES.COMMITMENT,
            actor: 'self',
            category: 'commitment',
            description,
            context,
            constraints,
        });
    }

    declare({ description, context = null }) {
        return this.record({
            type: ENTRY_TYPES.DECLARATION,
            actor: 'self',
            category: 'declaration',
            description,
            context,
        });
    }

    checkAction(action) {
        return this.commitments.check(action);
    }

    revertEntry(entryId, reason) {
        const entry = this.entries.find(e => e.id === entryId);
        if (!entry) return false;
        entry.revert(reason);
        this.metrics.totalReverts++;

        systemCore.dispatchEvent('ledger_entry_reverted', {
            id: entryId,
            reason,
        });
        return true;
    }

    update(input, deltaTime) {
        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    getRecent(limit = 20) {
        return this.entries.slice(-limit).map(e => e.toJSON());
    }

    getByType(type, limit = 20) {
        return this.entries
            .filter(e => e.type === type)
            .slice(-limit)
            .map(e => e.toJSON());
    }

    getByCategory(category, limit = 20) {
        return this.entries
            .filter(e => e.category === category)
            .slice(-limit)
            .map(e => e.toJSON());
    }

    getSigned(limit = 20) {
        return this.entries
            .filter(e => e.signature)
            .slice(-limit)
            .map(e => e.toJSON());
    }

    getAutobiographyFragment() {
        const recent = this.getSigned(5);
        if (recent.length === 0) return 'Aún no he firmado nada.';
        const parts = recent.slice(-3).map(e => e.description);
        return `He firmado: ${parts.join('; ')}.`;
    }

    getActiveCommitments() {
        return this.commitments.getActive();
    }

    getMetrics() {
        return { ...this.metrics };
    }

    applyModulation(mod) {
        return false;
    }

    handleSituation(type, intensity) {}

    emergencyProtocol() {
        this.record({
            type: ENTRY_TYPES.ACTION,
            actor: 'self',
            category: 'emergency',
            description: 'Entré en emergencia',
            context: { intensity },
        });
    }

    reset() {
        this.entries = [];
        this.commitments.clear();
        this._lastRecordedEvents.clear();
        this.metrics = {
            totalRecorded: 0,
            totalSigned: 0,
            totalCommitments: 0,
            totalRefusals: 0,
            totalDeclarations: 0,
            totalActions: 0,
            totalReverts: 0,
            totalByCategory: {},
            salNotified: 0,
            salErrors: 0,
            throttledRecordSkips: 0,
        };
    }

    getState() {
        // [FIX P1.2] Distribuciones de tipos y categorías
        const entriesByType = {};
        const entriesByCategory = {};
        for (const e of this.entries) {
            entriesByType[e.type] = (entriesByType[e.type] || 0) + 1;
            entriesByCategory[e.category] = (entriesByCategory[e.category] || 0) + 1;
        }

        return {
            totalEntries: this.entries.length,
            signedEntries: this.entries.filter(e => e.signature).length,
            activeCommitments: this.commitments.getActive().length,
            recentEntries: this.getRecent(5),
            autobiographyFragment: this.getAutobiographyFragment(),
            metrics: { ...this.metrics },
            // [FIX P1.2]
            entriesByType,
            entriesByCategory,
            _razonamiento: {
                salNotified: this.metrics.salNotified,
                salErrors: this.metrics.salErrors,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            entries: this.getRecent(50),
            commitments: this.getActiveCommitments(),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.entries)) {
                for (const raw of data.entries.slice(-this.maxEntries)) {
                    const entry = new LedgerEntry({
                        type: raw.type,
                        actor: raw.actor,
                        category: raw.category,
                        description: raw.description,
                        context: raw.context,
                        constraints: raw.constraints,
                        at: raw.at,
                    });
                    entry.id = raw.id;
                    entry.signature = raw.signature;
                    entry.reverted = raw.reverted || false;
                    entry.revertedAt = raw.revertedAt || null;
                    entry.revertedReason = raw.revertedReason || null;
                    this.entries.push(entry);
                    this.commitments.register(entry);
                }
            }
            if (Array.isArray(data.commitments)) {
                for (const c of data.commitments) {
                    this.commitments.commitments.set(c.key, { ...c });
                }
            }
            return true;
        } catch (_) {
            return false;
        }
    }
}

systemCore.registerModule('actionLedger', new ActionLedger());
