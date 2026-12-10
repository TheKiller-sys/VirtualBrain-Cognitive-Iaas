// src/modules/ArchitecturalMutator.js
// V5.4 — ArchitecturalMutator: el sistema puede cambiar su estructura.
//
// CAMBIOS V5.4 (FIX BUCLE PROPUESTAS RECHAZADAS):
//   - [FIX CRÍTICO] Nuevo Map `_rejectedSignatures` que rastrea firmas
//     de propuestas rechazadas. Si el mutator propone la misma acción
//     (mismo type + moduleName + reason) que fue rechazada hace menos
//     de 1 hora, se SALTEA sin emitir el evento. Antes, _autoPropose()
//     generaba la misma propuesta "disable_module: identityInference"
//     cada 10 minutos, y el sistema la rechazaba cada vez. 5 rechazos
//     consecutivos en la última hora del snapshot.
//   - [FIX] `_signature(proposal)` genera una firma estable.
//   - [FIX] `reject()` registra la firma en `_rejectedSignatures`.
//   - [FIX] `approve()` limpia la firma (si se aprueba, ya no aplica).
//   - [FIX] Nuevos stats: `_rejectedSignaturesCount`,
//     `_duplicateRejectionsAvoided`.
//   - [FIX] Cooldown por firma: `REJECTED_SIGNATURE_COOLDOWN_MS = 1h`.
//
// CAMBIOS V5.3 (conservados): _autoPropose() usa
//   'memorySystem.consolidationQueueStrengthGain'.

import { systemCore } from '../core/SystemCore.js';
import { ADAPTIVE_TUNING, tuning } from '../config/tuning.js';

const MUTATION_TYPES = Object.freeze({
    ADD_MODULE: 'add_module',
    REMOVE_MODULE: 'remove_module',
    DISABLE_MODULE: 'disable_module',
    ENABLE_MODULE: 'enable_module',
    RECONFIGURE_WEIGHTS: 'reconfigure_weights',
    SPLIT_MODULE: 'split_module',
    MERGE_MODULES: 'merge_modules',
});

const CRITICAL_MODULES_REMOVE = Object.freeze([
    'biochemical', 'emotional', 'cognitive', 'memory', 'selfcore',
    'eventBus', 'reasoningCoordinator', 'blackboard', 'reasoningTrace',
]);

const CRITICAL_MODULES_DISABLE = Object.freeze([
    'biochemical', 'cognitive', 'selfcore',
    'eventBus', 'reasoningCoordinator',
]);

// ============================================================
// [FIX V5.4] COOLDOWN DE FIRMAS RECHAZADAS
// ============================================================
const REJECTED_SIGNATURE_COOLDOWN_MS = 60 * 60 * 1000; // 1 hora
const MAX_REJECTED_SIGNATURES = 100;

class ArchitecturalMutation {
    constructor({ type, description, payload, reason, magnitude = 0.5 }) {
        this.id = `mut_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.type = type;
        this.description = description;
        this.payload = payload;
        this.reason = reason;
        this.magnitude = magnitude;
        this.proposedAt = Date.now();
        this.approvedAt = null;
        this.appliedAt = null;
        this.rejectedAt = null;
        this.rolledBackAt = null;
        this.validationResult = null;
        this.effect = null;
    }

    toJSON() {
        return {
            id: this.id, type: this.type,
            description: this.description,
            payload: this.payload, reason: this.reason,
            magnitude: this.magnitude,
            proposedAt: this.proposedAt,
            approvedAt: this.approvedAt,
            appliedAt: this.appliedAt,
            rejectedAt: this.rejectedAt,
            rolledBackAt: this.rolledBackAt,
            validationResult: this.validationResult,
            effect: this.effect,
        };
    }
}

export class ArchitecturalMutator {
    constructor() {
        this.proposals = [];
        this.maxProposals = 100;
        this.applied = [];
        this.maxApplied = 50;
        this.rollbacks = [];
        this.maxRollbacks = 50;
        this._lastProposalAt = 0;
        this._proposalCooldownMs = 600000; // 10 min
        this._appliedInLastHour = 0;
        this._lastHourResetAt = Date.now();
        this._maxMutationsPerHour = 3;
        this.config = {};

        // ============================================================
        // [FIX V5.4] REGISTRO DE FIRMAS RECHAZADAS
        // ============================================================
        // Map<signature, { rejectedAt, reason }>
        // Evita proponer la misma mutación que ya fue rechazada hace poco.
        this._rejectedSignatures = new Map();
        this._duplicateRejectionsAvoided = 0;

        // Métricas
        this.metrics = {
            proposed: 0,
            approved: 0,
            rejected: 0,
            rolledBack: 0,
            validationRejections: 0,
            // [FIX V5.4]
            duplicateRejectionsAvoided: 0,
            proposalBlockedByRejectionCooldown: 0,
        };
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        systemCore.logSystem('🧬 ArchitecturalMutator V5.4 inicializado — anti-rechazo duplicado activo');
    }

    // ============================================================
    // [FIX V5.4] SIGNATURE + REGISTRO DE RECHAZOS
    // ============================================================

    /**
     * [FIX V5.4] Genera una firma estable para una propuesta.
     * Dos propuestas con la misma firma son "la misma idea".
     */
    _signature(spec) {
        if (!spec) return 'empty';
        const type = spec.type || 'unknown';
        const moduleName = spec.payload?.moduleName || '';
        const reason = spec.reason || 'no_reason';
        // Para reconfigure_weights, incluir los paths ordenados
        let weightsKey = '';
        if (spec.payload?.weights) {
            weightsKey = Object.keys(spec.payload.weights).sort().join(',');
        }
        return `${type}::${moduleName}::${reason}::${weightsKey}`;
    }

    /**
     * [FIX V5.4] Registra una firma como rechazada.
     */
    _recordRejection(signature, reason) {
        if (!signature) return;
        this._rejectedSignatures.set(signature, {
            rejectedAt: Date.now(),
            reason: reason || 'unknown',
        });

        // Purgar entradas viejas
        if (this._rejectedSignatures.size > MAX_REJECTED_SIGNATURES) {
            const now = Date.now();
            const toDelete = [];
            for (const [sig, data] of this._rejectedSignatures) {
                if (now - data.rejectedAt > REJECTED_SIGNATURE_COOLDOWN_MS * 2) {
                    toDelete.push(sig);
                }
            }
            for (const sig of toDelete) this._rejectedSignatures.delete(sig);

            // Si aún crece, eliminar las más viejas
            if (this._rejectedSignatures.size > MAX_REJECTED_SIGNATURES) {
                const sorted = [...this._rejectedSignatures.entries()]
                    .sort((a, b) => a[1].rejectedAt - b[1].rejectedAt);
                const excess = sorted.length - Math.floor(MAX_REJECTED_SIGNATURES * 0.7);
                for (let i = 0; i < excess; i++) {
                    this._rejectedSignatures.delete(sorted[i][0]);
                }
            }
        }
    }

    /**
     * [FIX V5.4] Comprueba si una firma está bloqueada por rechazo reciente.
     */
    _isSignatureRejected(signature) {
        const entry = this._rejectedSignatures.get(signature);
        if (!entry) return false;

        const age = Date.now() - entry.rejectedAt;
        if (age > REJECTED_SIGNATURE_COOLDOWN_MS) {
            this._rejectedSignatures.delete(signature);
            return false;
        }

        return true;
    }

    // ============================================================
    // PROPUESTA
    // ============================================================
    propose({ type, description, payload, reason, magnitude = 0.5 }) {
        const now = Date.now();

        // [FIX V5.4] PRIMERO: check de firma rechazada (antes de cualquier otro check)
        const signature = this._signature({ type, payload, reason });
        if (this._isSignatureRejected(signature)) {
            this.metrics.proposalBlockedByRejectionCooldown++;
            this._duplicateRejectionsAvoided++;

            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `🚫 ArchitecturalMutator: propuesta "${signature}" bloqueada por rechazo reciente`,
                    'system'
                );
            }
            return null;
        }

        // Rate limiting por hora
        if (now - this._lastHourResetAt > 3600000) {
            this._lastHourResetAt = now;
            this._appliedInLastHour = 0;
        }
        if (this._appliedInLastHour >= this._maxMutationsPerHour) {
            return null;
        }

        // Cooldown entre propuestas
        if (now - this._lastProposalAt < this._proposalCooldownMs) return null;

        // Validación previa
        const validation = this._validate({ type, payload });
        if (!validation.valid) {
            this.metrics.validationRejections++;
            if (process.env.NODE_ENV !== 'production') {
                systemCore.logSystem(
                    `⚠️ ArchitecturalMutator: propuesta rechazada (${validation.issues.join(', ')})`,
                    'warning'
                );
            }
            return null;
        }

        this._lastProposalAt = now;

        const mutation = new ArchitecturalMutation({
            type, description, payload, reason, magnitude,
        });
        mutation.validationResult = validation;
        // Guardar firma en la mutación para rastreo
        mutation._signature = signature;

        this.proposals.push(mutation);
        if (this.proposals.length > this.maxProposals) {
            this.proposals.shift();
        }

        this.metrics.proposed++;

        systemCore.dispatchEvent('architectural_mutation_proposed', mutation.toJSON());

        // Notificar al SelfCore
        if (systemCore.selfCore?.proposeAction) {
            systemCore.selfCore.proposeAction({
                type: 'structural_change',
                mutationId: mutation.id,
                reason,
                priority: Math.round(validation.score * 10),
            });
        }

        return mutation;
    }

    _validate({ type, payload }) {
        const result = { valid: true, score: 0.5, issues: [] };

        if (type === MUTATION_TYPES.ADD_MODULE) {
            if (!payload?.moduleName) {
                result.valid = false;
                result.issues.push('moduleName_required');
            }
            if (systemCore.modules.has(payload?.moduleName)) {
                result.valid = false;
                result.issues.push('module_already_exists');
            }
            result.score = 0.6;
        }

        if (type === MUTATION_TYPES.REMOVE_MODULE) {
            const modName = payload?.moduleName;
            if (!modName) {
                result.valid = false;
                result.issues.push('moduleName_required');
            }
            if (CRITICAL_MODULES_REMOVE.includes(modName)) {
                result.valid = false;
                result.issues.push('module_is_critical');
            }
            if (!systemCore.modules.has(modName)) {
                result.valid = false;
                result.issues.push('module_not_found');
            }
            result.score = 0.3;
        }

        if (type === MUTATION_TYPES.DISABLE_MODULE) {
            const modName = payload?.moduleName;
            if (!modName || !systemCore.modules.has(modName)) {
                result.valid = false;
                result.issues.push('module_not_found');
            }
            if (CRITICAL_MODULES_DISABLE.includes(modName)) {
                result.valid = false;
                result.issues.push('cannot_disable_critical');
            }
            result.score = 0.4;
        }

        if (type === MUTATION_TYPES.ENABLE_MODULE) {
            const modName = payload?.moduleName;
            if (!modName || !systemCore.modules.has(modName)) {
                result.valid = false;
                result.issues.push('module_not_found');
            }
            result.score = 0.7;
        }

        if (type === MUTATION_TYPES.RECONFIGURE_WEIGHTS) {
            if (!payload?.weights || typeof payload.weights !== 'object') {
                result.valid = false;
                result.issues.push('weights_required');
            } else {
                for (const [path, value] of Object.entries(payload.weights)) {
                    if (typeof value !== 'number' || !Number.isFinite(value)) {
                        result.valid = false;
                        result.issues.push(`invalid_weight_value:${path}`);
                        continue;
                    }
                    const current = ADAPTIVE_TUNING.get(path);
                    if (current === null || current === undefined) {
                        result.valid = false;
                        result.issues.push(`unknown_weight_path:${path}`);
                    }
                }
            }
            result.score = 0.5;
        }

        // Coherencia: no tocar valores inmutables
        try {
            const values = systemCore.modules.get('coreValues');
            if (values?.getAllValues) {
                const allValues = values.getAllValues();
                const payloadStr = JSON.stringify(payload || {});
                for (const cv of allValues) {
                    if (cv.isImmutable && payloadStr.includes(cv.name)) {
                        result.valid = false;
                        result.issues.push('touches_core_value');
                        break;
                    }
                }
            }
        } catch (_) {}

        return result;
    }

    // ============================================================
    // APROBACIÓN
    // ============================================================
    approve(id) {
        const mutation = this.proposals.find(m => m.id === id);
        if (!mutation) return false;

        mutation.approvedAt = Date.now();
        const effect = this._apply(mutation);
        mutation.appliedAt = Date.now();
        mutation.effect = effect;

        if (!effect || effect.applied.length === 0) {
            // Falla al aplicar — tratarlo como rechazo
            mutation.rejectedAt = Date.now();
            this.proposals = this.proposals.filter(m => m.id !== id);
            this.metrics.rejected++;

            // [FIX V5.4] Registrar firma como rechazada
            if (mutation._signature) {
                this._recordRejection(mutation._signature, 'apply_failed');
            }

            systemCore.dispatchEvent('architectural_mutation_rejected', {
                id, reason: 'apply_failed',
                notes: effect?.notes || [],
            });
            return false;
        }

        this.applied.push(mutation);
        if (this.applied.length > this.maxApplied) {
            this.applied.shift();
        }
        this._appliedInLastHour++;
        this.metrics.approved++;

        // [FIX V5.4] Limpiar la firma de rechazos (ya fue aprobada)
        if (mutation._signature) {
            this._rejectedSignatures.delete(mutation._signature);
        }

        this.proposals = this.proposals.filter(m => m.id !== id);

        // Registrar en Continuity
        const cont = systemCore.modules.get('continuity');
        if (cont?.markSignificant) {
            cont.markSignificant({
                type: 'architectural_change',
                description: mutation.description,
                importance: 0.95,
            });
        }

        // Registrar en Ledger
        const ledger = systemCore.modules.get('actionLedger');
        if (ledger?.record) {
            ledger.record({
                type: 'declaration',
                actor: 'self',
                category: 'architectural',
                description: `Me modifiqué estructuralmente: ${mutation.description}`,
                context: { type: mutation.type, payload: mutation.payload },
            });
        }

        systemCore.dispatchEvent('architectural_mutation_applied', mutation.toJSON());
        return true;
    }

    reject(id, reason) {
        const mutation = this.proposals.find(m => m.id === id);
        if (!mutation) return false;
        mutation.rejectedAt = Date.now();
        this.proposals = this.proposals.filter(m => m.id !== id);
        this.metrics.rejected++;

        // [FIX V5.4] Registrar firma como rechazada
        if (mutation._signature) {
            this._recordRejection(mutation._signature, reason || 'rejected');
        }

        systemCore.dispatchEvent('architectural_mutation_rejected', { id, reason });
        return true;
    }

    // ============================================================
    // APLICAR
    // ============================================================
    _apply(mutation) {
        const effect = { applied: [], notes: [] };

        switch (mutation.type) {
            case MUTATION_TYPES.DISABLE_MODULE: {
                const name = mutation.payload.moduleName;
                const module = systemCore.modules.get(name);
                if (module) {
                    module._architecturallyDisabled = true;
                    effect.applied.push(`disabled:${name}`);
                } else {
                    effect.notes.push(`not_found:${name}`);
                }
                break;
            }

            case MUTATION_TYPES.ENABLE_MODULE: {
                const name = mutation.payload.moduleName;
                const module = systemCore.modules.get(name);
                if (module) {
                    module._architecturallyDisabled = false;
                    effect.applied.push(`enabled:${name}`);
                } else {
                    effect.notes.push(`not_found:${name}`);
                }
                break;
            }

            case MUTATION_TYPES.RECONFIGURE_WEIGHTS: {
                const weights = mutation.payload.weights;
                for (const [key, value] of Object.entries(weights)) {
                    try {
                        const current = ADAPTIVE_TUNING.get(key);
                        if (current === null || current === undefined) {
                            effect.notes.push(`skip_unknown:${key}`);
                            continue;
                        }
                        ADAPTIVE_TUNING.confirm(key, value, `structural_mutation:${mutation.id}`);
                        effect.applied.push(`weight:${key}=${value}`);
                    } catch (err) {
                        effect.notes.push(`failed:${key}:${err.message}`);
                    }
                }
                break;
            }

            case MUTATION_TYPES.ADD_MODULE: {
                const name = mutation.payload.moduleName;
                const dynamicModule = {
                    name,
                    _dynamic: true,
                    _architecturallyDisabled: false,
                    state: { created: Date.now(), payload: mutation.payload },
                    async initialize() {},
                    update() { return this.state; },
                    updateSlow() {},
                    getState() { return this.state; },
                    applyModulation() { return false; },
                    handleSituation() {},
                    emergencyProtocol() {},
                    reset() { this.state = { created: Date.now() }; },
                    exportData() { return this.state; },
                };
                systemCore.registerModule(name, dynamicModule);
                effect.applied.push(`added:${name}`);
                break;
            }

            case MUTATION_TYPES.REMOVE_MODULE: {
                const name = mutation.payload.moduleName;
                const existed = systemCore.modules.delete(name);
                if (existed) {
                    effect.applied.push(`removed:${name}`);
                } else {
                    effect.notes.push(`not_found:${name}`);
                }
                break;
            }

            case MUTATION_TYPES.SPLIT_MODULE:
            case MUTATION_TYPES.MERGE_MODULES:
                effect.notes.push(`not_implemented:${mutation.type}`);
                break;

            default:
                effect.notes.push(`unknown_type:${mutation.type}`);
        }

        return effect;
    }

    // ============================================================
    // ROLLBACK
    // ============================================================
    rollback(id, reason) {
        const mutation = this.applied.find(m => m.id === id);
        if (!mutation) return false;
        mutation.rolledBackAt = Date.now();

        // Intentar deshacer el cambio
        try {
            if (mutation.type === MUTATION_TYPES.DISABLE_MODULE) {
                const module = systemCore.modules.get(mutation.payload.moduleName);
                if (module) module._architecturallyDisabled = false;
            } else if (mutation.type === MUTATION_TYPES.ENABLE_MODULE) {
                const module = systemCore.modules.get(mutation.payload.moduleName);
                if (module) module._architecturallyDisabled = true;
            } else if (mutation.type === MUTATION_TYPES.RECONFIGURE_WEIGHTS) {
                for (const key of Object.keys(mutation.payload.weights)) {
                    try { ADAPTIVE_TUNING.revert(key); }
                    catch (_) {}
                }
            }
        } catch (err) {
            systemCore.logSystem(`⚠️ rollback parcial: ${err.message}`, 'warning');
        }

        this.rollbacks.push({ id, reason, at: Date.now() });
        if (this.rollbacks.length > this.maxRollbacks) {
            this.rollbacks.shift();
        }
        this.metrics.rolledBack++;

        // Registrar en Ledger
        const ledger = systemCore.modules.get('actionLedger');
        if (ledger?.record) {
            ledger.record({
                type: 'declaration',
                actor: 'self',
                category: 'architectural_rollback',
                description: `Revertí un cambio estructural: ${reason}`,
                context: { originalMutationId: id },
            });
        }

        systemCore.dispatchEvent('architectural_mutation_rolled_back', { id, reason });
        return true;
    }

    // ============================================================
    // CICLO DE VIDA
    // ============================================================
    update(input, deltaTime) {
        // Auto-proponer cambios según estado
        if (Math.random() < 0.0005 * deltaTime * 60) {
            this._autoPropose();
        }
        return this.getState();
    }

    updateSlow() {}

    _autoPropose() {
        const identity = systemCore.modules.get('identityInference')?.getState?.();
        const stakes = systemCore.modules.get('stakes')?.getState?.();

        // Si la identidad está clara y hay poca presión, proponer desactivar algo redundante
        if (identity?.confidence > 0.7 && stakes?.globalPressure < 0.3) {
            const candidates = ['identityInference', 'selfOpacity'];
            for (const candidate of candidates) {
                const mod = systemCore.modules.get(candidate);
                if (mod && !mod._architecturallyDisabled) {
                    // [FIX V5.4] propose() ya filtra firmas rechazadas
                    this.propose({
                        type: MUTATION_TYPES.DISABLE_MODULE,
                        description: `Desactivar ${candidate} temporalmente`,
                        payload: { moduleName: candidate },
                        reason: 'reduce_carga',
                        magnitude: 0.4,
                    });
                    break;
                }
            }
        }

        // Si la memoria está sobrecargada, proponer reconfigurar
        const mem = systemCore.modules.get('memory')?.getState?.();
        if (mem && (mem.capacidadRetencion ?? 80) < 40) {
            this.propose({
                type: MUTATION_TYPES.RECONFIGURE_WEIGHTS,
                description: 'Aumentar ganancia de consolidación de memoria',
                payload: { weights: { 'memorySystem.consolidationQueueStrengthGain': 0.15 } },
                reason: 'memoria_degradada',
                magnitude: 0.3,
            });
        }
    }

    // ============================================================
    // API DE LECTURA
    // ============================================================
    getProposals() {
        return this.proposals.map(m => m.toJSON());
    }

    getApplied(limit = 10) {
        const safe = Math.max(1, Math.min(this.maxApplied, limit));
        return this.applied.slice(-safe).map(m => m.toJSON());
    }

    getCooldownRemaining() {
        const now = Date.now();
        const proposalRemaining = Math.max(0, this._proposalCooldownMs - (now - this._lastProposalAt));
        const hourReset = Math.max(0, 3600000 - (now - this._lastHourResetAt));
        return {
            proposalCooldownMs: proposalRemaining,
            hourResetMs: hourReset,
            appliedInLastHour: this._appliedInLastHour,
            maxPerHour: this._maxMutationsPerHour,
        };
    }

    getNarrative() {
        const applied = this.getApplied(1);
        if (applied.length === 0) return 'No me he modificado estructuralmente todavía.';
        return `Mi último cambio estructural: ${applied[0].description}.`;
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        // En emergencia, restaurar todos los módulos desactivados
        for (const [, module] of systemCore.modules) {
            if (module?._architecturallyDisabled) {
                module._architecturallyDisabled = false;
            }
        }
        // Y revertir weights
        for (const m of this.applied) {
            if (m.type === MUTATION_TYPES.RECONFIGURE_WEIGHTS && !m.rolledBackAt) {
                for (const key of Object.keys(m.payload.weights)) {
                    try { ADAPTIVE_TUNING.revert(key); }
                    catch (_) {}
                }
                m.rolledBackAt = Date.now();
            }
        }
    }

    reset() {
        this.proposals = [];
        this.applied = [];
        this.rollbacks = [];
        this._appliedInLastHour = 0;
        this._lastHourResetAt = Date.now();
        this._lastProposalAt = 0;
        // [FIX V5.4] Limpiar firmas rechazadas
        this._rejectedSignatures.clear();
        this._duplicateRejectionsAvoided = 0;
        this.metrics = {
            proposed: 0,
            approved: 0,
            rejected: 0,
            rolledBack: 0,
            validationRejections: 0,
            duplicateRejectionsAvoided: 0,
            proposalBlockedByRejectionCooldown: 0,
        };
    }

    getState() {
        // [FIX V5.4] Info de firmas rechazadas activas
        const now = Date.now();
        const activeRejections = [];
        for (const [sig, data] of this._rejectedSignatures) {
            const age = now - data.rejectedAt;
            if (age < REJECTED_SIGNATURE_COOLDOWN_MS) {
                activeRejections.push({
                    signature: sig.substring(0, 80),
                    ageMs: age,
                    remainingMs: REJECTED_SIGNATURE_COOLDOWN_MS - age,
                    reason: data.reason,
                });
            }
        }

        return {
            pendingCount: this.proposals.length,
            appliedCount: this.applied.length,
            rollbackCount: this.rollbacks.length,
            appliedLastHour: this._appliedInLastHour,
            maxPerHour: this._maxMutationsPerHour,
            proposals: this.getProposals(),
            recentApplied: this.getApplied(3),
            cooldown: this.getCooldownRemaining(),
            narrative: this.getNarrative(),
            metrics: { ...this.metrics },
            // [FIX V5.4] Info anti-rechazo-duplicado
            rejectionTracker: {
                totalTracked: this._rejectedSignatures.size,
                activeRejections: activeRejections.slice(0, 10),
                activeRejectionsCount: activeRejections.length,
                cooldownMs: REJECTED_SIGNATURE_COOLDOWN_MS,
                duplicateRejectionsAvoided: this._duplicateRejectionsAvoided,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allApplied: this.getApplied(30),
            rollbacks: this.rollbacks.slice(-20),
            // [FIX V5.4] Exportar firmas rechazadas
            rejectedSignatures: Array.from(this._rejectedSignatures.entries()),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.allApplied)) {
                this.applied = data.allApplied.map(raw => {
                    const m = new ArchitecturalMutation({
                        type: raw.type,
                        description: raw.description,
                        payload: raw.payload,
                        reason: raw.reason,
                        magnitude: raw.magnitude,
                    });
                    m.id = raw.id;
                    m.proposedAt = raw.proposedAt;
                    m.approvedAt = raw.approvedAt;
                    m.appliedAt = raw.appliedAt;
                    m.rejectedAt = raw.rejectedAt;
                    m.rolledBackAt = raw.rolledBackAt;
                    m.effect = raw.effect;
                    m.validationResult = raw.validationResult;
                    m._signature = raw._signature;
                    return m;
                });
            }
            if (Array.isArray(data.rollbacks)) {
                this.rollbacks = data.rollbacks.slice(-this.maxRollbacks);
            }
            if (data.metrics) this.metrics = { ...this.metrics, ...data.metrics };
            // [FIX V5.4] Restaurar firmas rechazadas
            if (Array.isArray(data.rejectedSignatures)) {
                this._rejectedSignatures = new Map(data.rejectedSignatures);
            }
            return true;
        } catch (_) {
            return false;
        }
    }
}

systemCore.registerModule('architecturalMutator', new ArchitecturalMutator());
