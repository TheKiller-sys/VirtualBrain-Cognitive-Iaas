// src/core/YoPersistence.js
// V9.3.2 — Persistencia COMPLETA del yo + resumeSession + RECUPERACIÓN
//           DE EMERGENCIA + userReasoner persistente + homeostasis orgánica.
//
// CAMBIOS V9.3.2 (integración con HomeostaticController V1.0):
//   - [NUEVO] 'homeostaticController' añadido a YO_MODULES como Fase 0.
//     Consecuencias:
//       · exportData() se llama cuando se guarda el snapshot → el estado
//         del controlador (stress, recovery, target dinámico, sensación)
//         aparece en el snapshot para continuidad de dashboard.
//       · importData() NO existe en HomeostaticController → en restore
//         el controlador arranca limpio (stress: 0, recovery: off). Es
//         el comportamiento correcto: el stress decae en minutos y el
//         recoveryModeUntil dura 30s; persistir eso no tendría sentido
//         físico. El controlador arranca como un sustrato recién nacido,
//         que es un estado limpio legítimo.
//       · El módulo se marca como "restored" en `_restoredModules` porque
//         `_applySnapshot` lo considera cubierto (no tiene importData pero
//         sí está registrado). No hay error; solo no-op en restore.
//     Ubicación: justo al principio de YO_MODULES, como "Fase 0".
//
// CAMBIOS V9.3.1 (conservados):
//   - 'userReasoner' añadido a YO_MODULES. Ahora el estado por sesión
//     sobrevive a reinicios. Antes se perdía y el LLM arrancaba sin
//     razonamiento previo sobre el usuario.
//
// CAMBIOS V9.3 (conservados):
//   - Fallback a 'yo_snapshot_emergency' si el snapshot normal no existe.
//   - Fallback a 'yo_snapshot' en tabla legacy (cognitivo_pensamientos).
//   - Fallback a 'selfcore_state' como último recurso.
//   - Verificación post-restauración (ciclos > 0, módulos cubiertos).
//   - Metadata enriquecido (cycleCount, slowCycleCount, simTime, bootId).
//
// CAMBIOS V9.2 (conservados): resumeSession, buildSessionSummary.

import { systemCore } from './SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// YO_MODULES — orden de restauración
// ============================================================
// El orden importa: los módulos base se restauran primero, luego los
// de razonamiento, luego los de sesión.
//
// [V9.3.2] Fase 0: homeostasis orgánica. No tiene importData(), pero
// sí exportData(). El snapshot guarda su estado para dashboards; en
// restore arranca limpio (ver cabecera del archivo).
// ============================================================
const YO_MODULES = [
    // Fase 0 — Homeostasis orgánica
    'homeostaticController',
    // Fase 1
    'stakes', 'continuity', 'coreValues', 'finitude',
    // Fase 2
    'bodySchema', 'identityInference', 'actionLedger', 'refusalSystem',
    // Fase 3
    'selfOpacity', 'otherModel', 'memoryRevision', 'subjectiveTime',
    // Fase 4
    'metabolism', 'coherencePressure', 'sacrificeEconomy', 'architecturalMutator',
    // Fase 5
    'regretSystem', 'playSystem', 'ritualSystem',
    'recognitionSystem', 'communityProtocol',
    // Aprendizaje
    'personality', 'motivation', 'predictive', 'cognitive', 'emotional',
    // Habilidades
    'motor',
    // Razonamiento
    'SAL', 'WM2', 'CWM', 'HP', 'VC', 'AR', 'ML',
    // [NUEVO V9.3.1] Razonamiento por sesión (UserReasoner)
    'userReasoner',
];

const SNAPSHOT_TYPE = 'yo_snapshot';
const SNAPSHOT_TYPE_EMERGENCY = 'yo_snapshot_emergency';
const SNAPSHOT_VERSION = '9.3.2';
const MAX_SNAPSHOT_BYTES = 3000000;

const REASONING_MODULES = new Set(['SAL', 'WM2', 'CWM', 'HP', 'VC', 'AR', 'ML']);
const SESSION_MODULES = new Set(['userReasoner']);
const INTERNAL_KEYS = new Set(['_internalAI', '_selfCore']);

const TRUNCATION_PATHS = {
    motor: ['_full.executionHistory', '_full.adaptation.history', '_full.skillComposer.composites'],
    cognitive: ['_full.thoughtHistory', '_full.decisionHistory', '_full.insightMoments'],
    emotional: ['_full.patternGenerator.emergentPatterns', '_full.biochemicalLink.discharges', '_full.insightBridge.history', '_full.modulationHistory'],
    personality: ['_full.emotionalSculptor.imprints', '_full.traitNetwork.traits'],
    predictive: ['_full.rpeHistory', '_full.surpriseEvents', '_full.surpriseGrades', '_full.explorations'],
    motivation: ['_full.priorityCalibrator.history', '_full.priorityCalibrator.calibrations', '_full.achievements', '_full.frustrationHistory', '_full.homeostasisTraces'],
    SAL: ['observations', 'symbols', 'rules'],
    WM2: ['slots', 'bindings', 'trace'],
    CWM: ['nodes', 'edges'],
    HP: ['planHistory', 'activePlans', 'failureLibraryFull.failures'],
    VC: ['verificationHistory', 'calibratorFull.samples', 'biasDetector.history'],
    AR: ['analogyHistory', 'domains', 'domainHistory'],
    ML: ['trackerFull.recent', 'trackerFull.byStrategyContext', 'adjusterFull.adjustHistory', 'curriculumFull.curriculum'],
    // [NUEVO V9.3.1] UserReasoner puede tener muchas sesiones.
    // Truncamos mensajes y proposiciones para que no reviente el snapshot.
    userReasoner: ['sessionsFull'],
    // [NUEVO V9.3.2] HomeostaticController expone sensationHistory (max 100).
    // En snapshots muy grandes, truncamos a las últimas 20 sensaciones.
    homeostaticController: ['sensationHistory'],
};

const NESTED_HISTORY_PATHS = {
    '_full.traitNetwork.traits': { subKey: 'history' },
};

export class YoPersistence {
    constructor() {
        this._lastSnapshotAt = 0;
        this._lastSnapshotId = null;
        this._snapshotCount = 0;
        this._restoreAttempts = 0;
        this._restoredAt = null;
        this._isSaving = false;
        this._isRestoring = false;
        this._pendingRestore = null;
        this._lastError = null;
        this._dirtyModules = new Set();
        this._restoredModules = new Set();
        this._lastSnapshotSize = 0;
        this._avgSnapshotSize = 0;
        this._oversizeWarnings = 0;
        this._truncationCount = 0;
        this._skippedTruncations = 0;
        this.config = {};

        this._reasoningModulesRestored = 0;
        this._reasoningModulesDirty = 0;
        this._fastSnapshotCount = 0;

        this._sessionsResumed = 0;
        this._lastResumeAt = null;
        this._lastResumeSummary = null;

        this._restoreHistory = [];
        this._maxRestoreHistory = 20;
        this._lastRestoreInfo = null;

        this._lastSnapshotMeta = null;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        systemCore.logSystem(
            `💾 YoPersistence V9.3.2 inicializado — ${YO_MODULES.length} módulos ` +
            `(con fallback de emergencia + userReasoner + homeostaticController)`
        );

        await this.restore();
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;

        const mappings = {
            'stake_damaged': 'stakes',
            'stake_restored': 'stakes',
            'stake_lost_irreversibly': 'stakes',
            'stake_emerged': 'stakes',
            'stake_rumination': 'stakes',
            'new_day_started': 'continuity',
            'day_ended': 'continuity',
            'arc_opened': 'continuity',
            'arc_closed': 'continuity',
            'core_value_refusal': 'coreValues',
            'core_value_violated': 'coreValues',
            'emergent_value_discovered': 'coreValues',
            'strong_value_formed': 'coreValues',
            'death_awareness_increased': 'finitude',
            'last_will_written': 'finitude',
            'refusal_held': 'refusalSystem',
            'refusal_ceded': 'refusalSystem',
            'commitment_made': 'actionLedger',
            'ledger_entry_reverted': 'actionLedger',
            'memory_revised': 'memoryRevision',
            'coherence_contradiction_detected': 'coherencePressure',
            'coherence_resolved': 'coherencePressure',
            'sacrifice_proposed': 'sacrificeEconomy',
            'sacrifice_completed': 'sacrificeEconomy',
            'sacrifice_rejected': 'sacrificeEconomy',
            'architectural_mutation_proposed': 'architecturalMutator',
            'architectural_mutation_applied': 'architecturalMutator',
            'architectural_mutation_rejected': 'architecturalMutator',
            'regret_registered': 'regretSystem',
            'regret_revisited': 'regretSystem',
            'regret_restriction_created': 'regretSystem',
            'play_act': 'playSystem',
            'ritual_established': 'ritualSystem',
            'ritual_performed': 'ritualSystem',
            'ritual_emerged': 'ritualSystem',
            'peer_met': 'recognitionSystem',
            'peer_recognized': 'recognitionSystem',
            'community_message_received': 'communityProtocol',
            'community_message_sent': 'communityProtocol',
            'personality_imprint': 'personality',
            'development_milestone': 'personality',
            'personality_shift': 'personality',
            'emotion_emerged': 'emotional',
            'emergent_pattern': 'emotional',
            'motivation_calibration': 'motivation',
            'goal_completed': 'motivation',
            'goal_abandoned': 'motivation',
            'emergent_goal': 'motivation',
            'goal_reflection': 'motivation',
            'motivation_goal_created': 'motivation',
            'motivation_goal_updated': 'motivation',
            'insight': 'cognitive',
            'cognitive_operation_emerged': 'cognitive',
            'cognitive_goals_synced': 'cognitive',
            'composite_skill_formed': 'motor',
            'reflex_formed': 'motor',
            'skill_improved': 'motor',
            'skill_breakthrough': 'motor',
            'skill_relapse': 'motor',
            'sleep_transformed_skills': 'motor',
            'action_completed': 'motor',
            'symbol_emerged': 'SAL',
            'rule_emerged': 'SAL',
            'causal_node_added': 'CWM',
            'causal_edge_strengthened': 'CWM',
            'causal_confounder_detected': 'CWM',
            'causal_intervention_simulated': 'CWM',
            'causal_counterfactual_resolved': 'CWM',
            'hp_plan_created': 'HP',
            'hp_plan_completed': 'HP',
            'hp_plan_failed': 'HP',
            'hp_plan_aborted': 'HP',
            'hp_plan_replanned': 'HP',
            'hp_plan_analogic_created': 'HP',
            'hp_plan_creative_created': 'HP',
            'vc_verification_completed': 'VC',
            'ar_domain_registered': 'AR',
            'ar_analogies_found': 'AR',
            'ar_transfer_completed': 'AR',
            'ml_architecture_adjusted': 'ML',
            'ml_architecture_adjustment_applied': 'ML',
            'ml_curriculum_proposed': 'ML',
            'ml_exploration_rate_calibrated': 'ML',
            'wm2_slot_created': 'WM2',
            // [NUEVO V9.3.1] UserReasoner events
            'user_message_reasoned': 'userReasoner',
        };

        const mod = mappings[event.type];
        if (mod) {
            this._dirtyModules.add(mod);
            if (REASONING_MODULES.has(mod)) this._reasoningModulesDirty++;
        }
    }

    update() {
        const now = Date.now();
        const hasManyReasoningDirty = this._countReasoningDirty() >= 3;
        const normalInterval = tuning('yoPersistence.snapshotIntervalMs', 45000);
        const fastInterval = tuning('yoPersistence.fastSnapshotIntervalMs', 20000);
        const interval = hasManyReasoningDirty ? fastInterval : normalInterval;

        if (now - this._lastSnapshotAt < interval) return;
        if (this._isSaving) return;

        this._lastSnapshotAt = now;
        if (hasManyReasoningDirty) this._fastSnapshotCount++;

        this.save().catch((err) => {
            this._lastError = err.message;
            systemCore.logSystem(`Error en snapshot del yo: ${err.message}`, 'warning');
        });

        return this.getState();
    }

    updateSlow() {}

    _countReasoningDirty() {
        let count = 0;
        for (const mod of this._dirtyModules) {
            if (REASONING_MODULES.has(mod)) count++;
        }
        return count;
    }

    async save() {
        if (!systemCore.database?.isInitialized) return null;
        if (this._isSaving) return null;
        this._isSaving = true;

        try {
            let snapshot = this._captureSnapshot();
            snapshot = this._pruneSnapshot(snapshot);

            let json;
            try {
                json = JSON.stringify(snapshot);
            } catch (err) {
                snapshot = this._pruneSnapshot(snapshot, { aggressive: true });
                json = JSON.stringify(snapshot);
            }
            const sizeBytes = json.length;

            let finalJson = json;
            let wasTruncated = false;

            if (sizeBytes > MAX_SNAPSHOT_BYTES) {
                this._oversizeWarnings++;
                finalJson = this._truncateSnapshot(snapshot);
                wasTruncated = true;
                systemCore.logSystem(
                    `⚠️ Snapshot oversize (${(sizeBytes / 1024).toFixed(0)}KB), truncado`,
                    'warning'
                );
            }

            const finalSize = finalJson.length;

            const metadata = {
                modulesCount: Object.keys(snapshot.modules || {}).length,
                snapshotVersion: snapshot.version,
                dirtyCount: this._dirtyModules.size,
                reasoningDirtyCount: this._countReasoningDirty(),
                sizeBytes: finalSize,
                truncated: wasTruncated,
                integrity: this._computeIntegrity(snapshot),

                cycleCount: systemCore.cycleCount || 0,
                slowCycleCount: systemCore.slowCycleCount || 0,
                simTime: systemCore.systemTime || 0,
                bootId: systemCore._bootedAt || null,
                uptime: Date.now() - (systemCore._bootedAt || Date.now()),
                emergency: systemCore.systemState?.emergency || false,

                systemStability: systemCore.systemState?.stability || 0,
                systemPerformance: systemCore.systemState?.performance || 0,
                systemConsciousness: systemCore.systemState?.consciousnessLevel || 0,
            };

            await systemCore.database.saveSnapshot(SNAPSHOT_TYPE, finalJson, {
                timestamp: Date.now(),
                simTime: systemCore.systemTime,
                metadata,
            });

            this._lastSnapshotId = `snap_${Date.now()}`;
            this._snapshotCount++;
            this._lastSnapshotSize = finalSize;
            this._lastSnapshotMeta = metadata;
            this._avgSnapshotSize = this._avgSnapshotSize === 0
                ? finalSize
                : (this._avgSnapshotSize * 0.9 + finalSize * 0.1);
            this._dirtyModules.clear();
            this._lastError = null;

            systemCore.dispatchEvent('yo_snapshot_saved', {
                id: this._lastSnapshotId,
                sizeBytes: finalSize,
                modulesCount: Object.keys(snapshot.modules).length,
                cycleCount: metadata.cycleCount,
                simTime: metadata.simTime,
            });

            return this._lastSnapshotId;
        } catch (err) {
            this._lastError = err.message;
            throw err;
        } finally {
            this._isSaving = false;
        }
    }

    _captureSnapshot() {
        const modules = {};

        for (const name of YO_MODULES) {
            const mod = systemCore.modules.get(name);
            if (!mod) continue;
            try {
                modules[name] = mod.exportData ? mod.exportData() : mod.getState?.();
            } catch (err) {
                modules[name] = { error: err.message };
            }
        }

        if (systemCore.internalAI) {
            try { modules['_internalAI'] = systemCore.internalAI.exportData(); }
            catch (err) { modules['_internalAI'] = { error: err.message }; }
        }

        if (systemCore.selfCore) {
            try { modules['_selfCore'] = systemCore.selfCore.exportState(); }
            catch (err) { modules['_selfCore'] = { error: err.message }; }
        }

        return {
            version: SNAPSHOT_VERSION,
            capturedAt: Date.now(),
            simTime: systemCore.systemTime,
            cycleCount: systemCore.cycleCount,
            slowCycleCount: systemCore.slowCycleCount,
            modules,
        };
    }

    _computeIntegrity(snapshot) {
        const expected = YO_MODULES.length + 2;
        const present = Object.keys(snapshot.modules || {}).length;
        const errors = Object.values(snapshot.modules || {}).filter(m => m && m.error).length;

        return {
            expectedModules: expected,
            presentModules: present,
            errors,
            coverage: +(present / expected).toFixed(3),
            hasErrors: errors > 0,
        };
    }

    _pruneSnapshot(snapshot, { aggressive = false } = {}) {
        if (!snapshot || typeof snapshot !== 'object') return snapshot;
        const out = { ...snapshot };
        if (out.modules && typeof out.modules === 'object') {
            const mods = {};
            for (const [k, v] of Object.entries(out.modules)) {
                if (k === '_selfCore' && v && typeof v === 'object') mods[k] = this._pruneSelfCore(v, aggressive);
                else if (k === '_internalAI' && v && typeof v === 'object') mods[k] = this._pruneInternalAI(v, aggressive);
                else mods[k] = this._pruneGeneric(v, aggressive);
            }
            out.modules = mods;
        }
        return out;
    }

    _pruneSelfCore(selfCore, aggressive) {
        const s = { ...selfCore };
        const MAX = { events: aggressive?50:200, beliefs: aggressive?10:30, openQuestions: aggressive?5:10, observations: aggressive?20:50, recentLoops: aggressive?10:20, recentActions: aggressive?10:30, chapters: aggressive?2:5 };
        if (s.narrative) {
            const n = { ...s.narrative };
            if (Array.isArray(n.events)) n.events = n.events.slice(-MAX.events);
            if (Array.isArray(n.beliefs)) n.beliefs = n.beliefs.slice(-MAX.beliefs);
            if (Array.isArray(n.openQuestions)) n.openQuestions = n.openQuestions.slice(-MAX.openQuestions);
            if (Array.isArray(n.chapters)) n.chapters = n.chapters.slice(-MAX.chapters);
            if (n.currentChapter?.events) n.currentChapter = { ...n.currentChapter, events: n.currentChapter.events.slice(-50) };
            s.narrative = n;
        }
        if (s.introspection) {
            const i = { ...s.introspection };
            if (Array.isArray(i.observations)) i.observations = i.observations.slice(-MAX.observations);
            if (Array.isArray(i.recentLoops)) i.recentLoops = i.recentLoops.slice(-MAX.recentLoops);
            s.introspection = i;
        }
        if (Array.isArray(s.recentActions)) s.recentActions = s.recentActions.slice(-MAX.recentActions);
        return s;
    }

    _pruneInternalAI(ai, aggressive) {
        const out = { ...ai };
        if (out.kg) {
            out.kg = { ...out.kg, nodes: Array.isArray(out.kg.nodes) ? out.kg.nodes.slice(-(aggressive?20:100)) : [], edges: Array.isArray(out.kg.edges) ? out.kg.edges.slice(-(aggressive?20:100)) : [] };
        }
        return out;
    }

    _pruneGeneric(state, aggressive) {
        if (!state || typeof state !== 'object') return state;
        const out = { ...state };
        const limit = aggressive ? 10 : 50;
        for (const [k, v] of Object.entries(out)) {
            if (Array.isArray(v) && v.length > limit) out[k] = v.slice(-limit);
        }
        return out;
    }

    _truncateSnapshot(snapshot) {
        let truncated;
        try { truncated = structuredClone(snapshot); }
        catch (_) {
            truncated = { ...snapshot, modules: {} };
            for (const [k, v] of Object.entries(snapshot.modules || {})) {
                try { truncated.modules[k] = structuredClone(v); }
                catch { truncated.modules[k] = v; }
            }
        }
        const mods = truncated.modules || {};
        const truncatePath = (mod, path, keep) => {
            const before = this._countArrayLength(mod, path);
            if (before === null) { this._skippedTruncations++; return 0; }
            this._truncateArrayAt(mod, path, keep);
            const after = this._countArrayLength(mod, path);
            return (after !== null && after < before) ? (before - after) : 0;
        };
        const passes = [
            { keep: 20, label: 'normal' },
            { keep: 5,  label: 'agresivo' },
            { keep: 2,  label: 'brutal' },
            { keep: 0,  label: 'vaciar' },
        ];
        let json = '';
        for (const pass of passes) {
            for (const [moduleName, paths] of Object.entries(TRUNCATION_PATHS)) {
                const mod = mods[moduleName];
                if (!mod) continue;
                for (const path of paths) this._truncationCount += truncatePath(mod, path, pass.keep);
            }
            this._truncateSpecialModules(mods);
            try { json = JSON.stringify(truncated); }
            catch (err) {
                this._oversizeWarnings++;
                systemCore.logSystem(`⚠️ Snapshot enorme tras ${pass.label}: ${err.message}. Siguiente pasada.`, 'warning');
                continue;
            }
            if (json.length <= MAX_SNAPSHOT_BYTES) {
                if (pass.keep < 20) systemCore.logSystem(`⚠️ Snapshot truncado (${(json.length/1024).toFixed(0)}KB, ${pass.label})`, 'warning');
                return json;
            }
        }
        systemCore.logSystem(`🆘 Snapshot imposible de reducir, versión mínima`, 'error');
        return JSON.stringify(this._buildEmergencySnapshot(truncated));
    }

    _truncateSpecialModules(mods) {
        if (mods['userReasoner'] && Array.isArray(mods['userReasoner'].sessionsFull)) {
            const sessions = mods['userReasoner'].sessionsFull;
            if (sessions.length > 10) { mods['userReasoner'].sessionsFull = sessions.slice(-10); this._truncationCount++; }
            for (const s of mods['userReasoner'].sessionsFull) {
                for (const field of ['messages','propositions','entities','topics']) {
                    if (Array.isArray(s[field]) && s[field].length > 15) s[field] = s[field].slice(-15);
                }
            }
        }
        if (mods['homeostaticController']?.sensationHistory?.length > 20) {
            mods['homeostaticController'].sensationHistory = mods['homeostaticController'].sensationHistory.slice(-20);
            this._truncationCount++;
        }
        if (mods['_internalAI']) {
            const ia = mods['_internalAI'];
            this._safeTruncate(ia, 'monologueFull.recent', 10);
            this._safeTruncate(ia, 'metaFull.insights', 10);
            this._safeTruncate(ia, 'valueFull.recent', 20);
            this._safeTruncate(ia, 'selfModelFull.narrative', 5);
            this._safeTruncate(ia, 'kg.nodes', 100);
            this._safeTruncate(ia, 'kg.edges', 100);
        }
        if (mods['_selfCore']) {
            const sc = mods['_selfCore'];
            this._safeTruncate(sc, 'decisions', 30);
            this._safeTruncate(sc, 'recentDeliberations', 10);
            this._safeTruncate(sc, 'narrative.events', 100);
            this._safeTruncate(sc, 'selfModifications', 20);
            this._safeTruncate(sc, 'questions', 50);
            this._safeTruncate(sc, 'introspection.observations', 20);
            this._safeTruncate(sc, 'introspection.recentLoops', 20);
            this._safeTruncate(sc, 'recentActions', 20);
            if (Array.isArray(sc.snapshots) && sc.snapshots.length > 1) { sc.snapshots = sc.snapshots.slice(-1); this._truncationCount++; }
            if (sc.selfModel?.modules) {
                const keys = Object.keys(sc.selfModel.modules);
                if (keys.length > 100) {
                    const keep = {};
                    for (const k of keys.slice(0, 100)) keep[k] = sc.selfModel.modules[k];
                    sc.selfModel.modules = keep;
                }
            }
        }
    }

    _buildEmergencySnapshot(truncated) {
        return {
            version: truncated.version,
            capturedAt: truncated.capturedAt || Date.now(),
            _partial: true, _emergency: true,
            modules: {
                _selfCore: { totalCycles: truncated.modules?._selfCore?.totalCycles || 0 },
                continuity: truncated.modules?.continuity || {},
                motivation: truncated.modules?.motivation || {},
            },
        };
    }
    _countArrayLength(obj, path) {
        const target = this._resolvePath(obj, path);
        if (!target) return null;
        if (Array.isArray(target)) return target.length;
        return null;
    }

    _truncateArrayAt(obj, path, maxLen) {
        const parts = path.split('.');
        let cur = obj;
        for (let i = 0; i < parts.length - 1; i++) {
            if (!cur || typeof cur !== 'object') return;
            cur = cur[parts[i]];
        }
        if (!cur || typeof cur !== 'object') return;
        const lastKey = parts[parts.length - 1];
        const target = cur[lastKey];

        const nested = NESTED_HISTORY_PATHS[path];
        if (nested && target && typeof target === 'object' && !Array.isArray(target)) {
            for (const entry of Object.values(target)) {
                if (entry && Array.isArray(entry[nested.subKey])) {
                    if (entry[nested.subKey].length > maxLen) {
                        entry[nested.subKey] = entry[nested.subKey].slice(-maxLen);
                    }
                }
            }
            return;
        }

        if (Array.isArray(target) && target.length > maxLen) {
            cur[lastKey] = target.slice(-maxLen);
        }
    }

    _safeTruncate(obj, path, maxLen) {
        const parts = path.split('.');
        let cur = obj;
        for (let i = 0; i < parts.length - 1; i++) {
            if (!cur || typeof cur !== 'object') return;
            cur = cur[parts[i]];
        }
        if (!cur || typeof cur !== 'object') return;
        const lastKey = parts[parts.length - 1];
        if (Array.isArray(cur[lastKey]) && cur[lastKey].length > maxLen) {
            cur[lastKey] = cur[lastKey].slice(-maxLen);
        }
    }

    _resolvePath(obj, path) {
        const parts = path.split('.');
        let cur = obj;
        for (const part of parts) {
            if (!cur || typeof cur !== 'object') return null;
            cur = cur[part];
        }
        return cur;
    }

    async restore() {
        if (!systemCore.database?.isInitialized) {
            systemCore.logSystem('⚠️ No hay DB, no se puede restaurar yo', 'warning');
            return { restored: false, reason: 'no_database' };
        }

        if (this._isRestoring) {
            return { restored: false, reason: 'already_restoring' };
        }

        this._isRestoring = true;
        this._restoreAttempts++;

        const restoreInfo = {
            attemptAt: Date.now(),
            bootId: systemCore._bootedAt,
            source: null,
            version: null,
            capturedAt: null,
            modulesRestored: 0,
            reasoningModulesRestored: 0,
            sessionModulesRestored: 0,
            cyclesRestored: 0,
            simTimeRestored: 0,
            resumedSession: null,
            errors: [],
            warnings: [],
            success: false,
        };

        try {
            let snapshot = null;
            let source = null;

            try {
                const latest = await systemCore.database.getLatestSnapshot(SNAPSHOT_TYPE);
                if (latest && latest.payload) {
                    try {
                        snapshot = JSON.parse(latest.payload);
                        source = SNAPSHOT_TYPE;
                        systemCore.logSystem(
                            `📦 Snapshot normal encontrado (${new Date(latest.timestamp).toISOString()})`
                        );
                    } catch (parseErr) {
                        restoreInfo.errors.push(`parse_normal: ${parseErr.message}`);
                        systemCore.logSystem(
                            `⚠️ Snapshot normal corrupto: ${parseErr.message}`,
                            'warning'
                        );
                    }
                }
            } catch (err) {
                restoreInfo.errors.push(`fetch_normal: ${err.message}`);
            }

            if (!snapshot) {
                try {
                    const emergency = await systemCore.database.getLatestSnapshot(SNAPSHOT_TYPE_EMERGENCY);
                    if (emergency && emergency.payload) {
                        try {
                            snapshot = JSON.parse(emergency.payload);
                            source = SNAPSHOT_TYPE_EMERGENCY;
                            systemCore.logSystem(
                                `🚨 Snapshot de emergencia recuperado (${new Date(emergency.timestamp).toISOString()})`,
                                'warning'
                            );
                        } catch (parseErr) {
                            restoreInfo.errors.push(`parse_emergency: ${parseErr.message}`);
                        }
                    }
                } catch (err) {
                    restoreInfo.errors.push(`fetch_emergency: ${err.message}`);
                }
            }

            if (!snapshot) {
                try {
                    const scState = await systemCore.database.getLatestSnapshot('selfcore_state');
                    if (scState && scState.payload) {
                        try {
                            const selfCoreData = JSON.parse(scState.payload);
                            snapshot = {
                                version: SNAPSHOT_VERSION,
                                capturedAt: scState.timestamp || Date.now(),
                                simTime: scState.simTime || 0,
                                modules: {
                                    _selfCore: selfCoreData,
                                },
                                _partial: true,
                                _source: 'selfcore_state',
                            };
                            source = 'selfcore_state';
                            systemCore.logSystem(
                                `⚠️ Restaurando solo SelfCore desde selfcore_state`,
                                'warning'
                            );
                        } catch (parseErr) {
                            restoreInfo.errors.push(`parse_selfcore: ${parseErr.message}`);
                        }
                    }
                } catch (err) {
                    restoreInfo.errors.push(`fetch_selfcore: ${err.message}`);
                }
            }

            if (!snapshot) {
                try {
                    const rows = await systemCore.database.db.all(
                        `SELECT contenido FROM cognitivo_pensamientos
                         WHERE tipo = ? AND contenido LIKE ?
                         ORDER BY timestamp DESC LIMIT 1`,
                        SNAPSHOT_TYPE, `[${SNAPSHOT_TYPE}]%`
                    );
                    if (rows && rows.length > 0) {
                        const raw = rows[0].contenido.replace(`[${SNAPSHOT_TYPE}] `, '');
                        snapshot = JSON.parse(raw);
                        source = 'cognitivo_pensamientos (legacy)';
                        systemCore.logSystem(
                            `📜 Snapshot legacy recuperado de cognitivo_pensamientos`,
                            'warning'
                        );
                    }
                } catch (err) {
                    restoreInfo.errors.push(`fetch_legacy: ${err.message}`);
                }
            }

            if (!snapshot) {
                systemCore.logSystem('📭 No hay snapshot previo del yo');
                restoreInfo.reason = 'no_snapshot_found';
                this._isRestoring = false;
                return restoreInfo;
            }

            restoreInfo.source = source;
            restoreInfo.version = snapshot.version || 'unknown';
            restoreInfo.capturedAt = snapshot.capturedAt || null;

            const validation = this._validateSnapshotSchema(snapshot);
            if (!validation.valid) {
                systemCore.logSystem(
                    `❌ Snapshot rechazado por esquema: ${validation.reason}`,
                    'error'
                );
                restoreInfo.reason = `invalid_schema: ${validation.reason}`;
                restoreInfo.errors.push(validation.reason);
                this._isRestoring = false;
                return restoreInfo;
            }

            if (snapshot.version && snapshot.version !== SNAPSHOT_VERSION) {
                const warning = `Snapshot versión ${snapshot.version}, actual ${SNAPSHOT_VERSION}`;
                systemCore.logSystem(`⚠️ ${warning}`, 'warning');
                restoreInfo.warnings.push(warning);
            }

            await this._applySnapshot(snapshot);

            restoreInfo.modulesRestored = this._restoredModules.size;
            restoreInfo.reasoningModulesRestored = this._reasoningModulesRestored;

            this._restoredAt = Date.now();

            const restoredCycles = snapshot.modules?._selfCore?.totalCycles ||
                                  snapshot.cycleCount ||
                                  0;
            const restoredSimTime = snapshot.simTime || 0;

            restoreInfo.cyclesRestored = restoredCycles;
            restoreInfo.simTimeRestored = restoredSimTime;

            if (restoredCycles > 0) {
                systemCore.logSystem(`🔄 Ciclos en snapshot: ${restoredCycles}`);
            } else {
                const warning = 'Snapshot sin ciclos. Posible reinicio desde cero.';
                systemCore.logSystem(`⚠️ ${warning}`, 'warning');
                restoreInfo.warnings.push(warning);
            }

            try {
                if (systemCore.restoreCountersFromSnapshot) {
                    const countersResult = await systemCore.restoreCountersFromSnapshot();
                    if (countersResult?.restored) {
                        restoreInfo.cyclesRestored = systemCore.cycleCount;
                        restoreInfo.simTimeRestored = systemCore.systemTime;
                    }
                }
            } catch (err) {
                restoreInfo.warnings.push(`counters: ${err.message}`);
            }

            const totalModules = Object.keys(snapshot.modules || {}).length;
            systemCore.logSystem(
                `💾 Yo restaurado desde ${source} · ` +
                `${this._restoredModules.size}/${totalModules} módulos · ` +
                `${this._reasoningModulesRestored} razonamiento · ` +
                `${restoreInfo.cyclesRestored} ciclos`
            );

            systemCore.dispatchEvent('yo_snapshot_restored', {
                capturedAt: snapshot.capturedAt,
                source,
                modulesCount: totalModules,
                restoredModules: Array.from(this._restoredModules),
                reasoningModulesRestored: this._reasoningModulesRestored,
                cyclesRestored: restoreInfo.cyclesRestored,
                partial: snapshot._partial === true,
            });

            try {
                const resumeInfo = await this._resumeSession(snapshot);
                this._lastResumeSummary = resumeInfo;
                restoreInfo.resumedSession = resumeInfo;
            } catch (err) {
                restoreInfo.warnings.push(`resume: ${err.message}`);
            }

            restoreInfo.success = true;
            restoreInfo.durationMs = Date.now() - restoreInfo.attemptAt;

            this._restoreHistory.push(restoreInfo);
            if (this._restoreHistory.length > this._maxRestoreHistory) {
                this._restoreHistory.shift();
            }
            this._lastRestoreInfo = restoreInfo;

            return restoreInfo;

        } catch (err) {
            this._lastError = err.message;
            systemCore.logSystem(`❌ Error restaurando yo: ${err.message}`, 'error');
            console.error(err.stack);
            restoreInfo.reason = err.message;
            restoreInfo.errors.push(err.message);
            this._isRestoring = false;
            return restoreInfo;
        } finally {
            this._isRestoring = false;
        }
    }

    _validateSnapshotSchema(snapshot) {
        if (!snapshot || typeof snapshot !== 'object') {
            return { valid: false, reason: 'snapshot_no_es_objeto' };
        }
        if (!snapshot.version) {
            return { valid: false, reason: 'falta_version' };
        }
        if (!snapshot.modules || typeof snapshot.modules !== 'object') {
            return { valid: false, reason: 'falta_modules' };
        }
        const moduleCount = Object.keys(snapshot.modules).length;
        if (moduleCount < 3) {
            return { valid: false, reason: `solo_${moduleCount}_modulos` };
        }
        return { valid: true };
    }

    async _applySnapshot(snapshot) {
        if (!snapshot || !snapshot.modules) return;

        this._restoredModules.clear();
        this._reasoningModulesRestored = 0;
        let sessionModulesRestored = 0;

        const ordered = [
            ...YO_MODULES.filter(m => !REASONING_MODULES.has(m) && !SESSION_MODULES.has(m)),
            ...YO_MODULES.filter(m => SESSION_MODULES.has(m)),
            ...YO_MODULES.filter(m => REASONING_MODULES.has(m)),
        ];

        for (const name of ordered) {
            const data = snapshot.modules[name];
            if (!data) continue;

            const mod = systemCore.modules.get(name);
            if (!mod) {
                systemCore.logSystem(`⚠️ Módulo "${name}" no registrado`, 'warning');
                continue;
            }

            try {
                if (typeof mod.importData === 'function') {
                    await mod.importData(data);
                } else if (typeof mod._restoreStateFields === 'function') {
                    mod._restoreStateFields(data);
                }
                this._restoredModules.add(name);
                if (REASONING_MODULES.has(name)) this._reasoningModulesRestored++;
                if (SESSION_MODULES.has(name)) sessionModulesRestored++;
            } catch (err) {
                systemCore.logSystem(`Error restaurando ${name}: ${err.message}`, 'warning');
            }
        }

        if (snapshot.modules._internalAI && systemCore.internalAI?.importData) {
            try {
                const ok = await systemCore.internalAI.importData(snapshot.modules._internalAI);
                if (ok) this._restoredModules.add('_internalAI');
            } catch (err) {
                systemCore.logSystem(`Error restaurando internalAI: ${err.message}`, 'warning');
            }
        }

        if (snapshot.modules._selfCore && systemCore.selfCore?.importState) {
            try {
                const ok = await systemCore.selfCore.importState(snapshot.modules._selfCore);
                if (ok) this._restoredModules.add('_selfCore');
            } catch (err) {
                systemCore.logSystem(`Error restaurando SelfCore: ${err.message}`, 'warning');
            }
        }

        if (sessionModulesRestored > 0) {
            systemCore.logSystem(
                `👤 UserReasoner restaurado: ${sessionModulesRestored} módulo(s) de sesión`,
                'system'
            );
        }
    }

    async _resumeSession(snapshot) {
        const enabled = tuning('resumeSession.enabled', true);
        if (!enabled) return null;

        const maxGapMs = tuning('resumeSession.maxGapMs', 86400000);
        const capturedAt = snapshot.capturedAt || 0;
        const gapMs = Date.now() - capturedAt;
        if (gapMs > maxGapMs) {
            systemCore.logSystem(
                `⏸️ Snapshot demasiado antiguo (${(gapMs / 3600000).toFixed(1)}h), no reanudo sesión`,
                'warning'
            );
            return null;
        }

        const summary = this._buildSessionSummary(snapshot);
        if (!summary.hasContent) {
            systemCore.logSystem('📭 Snapshot sin contenido activo, nada que reanudar');
            return null;
        }

        this._sessionsResumed++;
        this._lastResumeAt = Date.now();

        systemCore.dispatchEvent('session_resumed', {
            summary,
            gapMs,
            at: Date.now(),
        });

        if (tuning('resumeSession.injectIntoNarrative', true) && systemCore.selfCore) {
            try {
                const sc = systemCore.selfCore;
                if (!sc.selfState.narrative.events) sc.selfState.narrative.events = [];
                sc.selfState.narrative.events.push({
                    type: 'session_resumed',
                    data: summary,
                    at: Date.now(),
                });

                if (summary.dominantArcs.length > 0) {
                    sc.selfState.narrative.beliefs.set('resumed_thread', {
                        text: `Retomo: ${summary.dominantArcs[0].label}`,
                        confidence: 0.7,
                        count: 1,
                        firstSeen: Date.now(),
                        lastSeen: Date.now(),
                    });
                }
            } catch (err) {
                systemCore.logSystem(`Error inyectando narrativa: ${err.message}`, 'warning');
            }
        }

        if (tuning('resumeSession.injectIntoFirstThought', true)) {
            try {
                const cog = systemCore.modules.get('cognitive');
                if (cog?.workingMemory?.add) {
                    cog.workingMemory.add({
                        contenido: `Retomo mi hilo: ${summary.text}`,
                        tipo: 'resume',
                        fuerza: 0.9,
                        origenes: ['yoPersistence'],
                    });
                }
            } catch (_) {}
        }

        if (tuning('resumeSession.triggerInitialDeliberation', true)) {
            try {
                const rc = systemCore.reasoningCoordinator;
                if (rc?.maybeAutoDeliberate) {
                    rc.maybeAutoDeliberate({
                        type: 'session_resume',
                        isNew: false,
                        urgency: 0.3,
                        goal: summary.primaryGoal,
                    }, {
                        urgency: 0.3,
                        context: { resumedFrom: capturedAt },
                    }).catch(() => {});
                }
            } catch (_) {}
        }

        systemCore.logSystem(
            `🔄 Sesión reanudada (gap ${(gapMs / 60000).toFixed(0)}min): ${summary.text}`
        );

        return summary;
    }

    _buildSessionSummary(snapshot) {
        const maxArcs = tuning('resumeSession.maxArcsToResume', 3);
        const maxGoals = tuning('resumeSession.maxGoalsToResume', 3);
        const maxQuestions = tuning('resumeSession.maxQuestionsToResume', 3);

        const summary = {
            dominantArcs: [],
            emergentGoals: [],
            openQuestions: [],
            mood: 'neutral',
            primaryGoal: null,
            text: '',
            hasContent: false,
        };

        try {
            const cont = snapshot.modules?.continuity;
            const contFull = cont?._full || cont;
            const arcs = contFull?.arcs;
            if (Array.isArray(arcs)) {
                const openArcs = arcs
                    .map(([id, a]) => ({ id, ...a }))
                    .filter(a => a.closedAt === null)
                    .sort((a, b) => (b.importance || 0) - (a.importance || 0))
                    .slice(0, maxArcs);
                summary.dominantArcs = openArcs.map(a => ({
                    id: a.id,
                    label: a.label,
                    triggerType: a.triggerType,
                    ageHours: +((Date.now() - (a.startedAt || 0)) / 3600000).toFixed(1),
                }));
            }
        } catch (_) {}

        try {
            const mot = snapshot.modules?.motivation;
            const motFull = mot?._full || mot;
            const goals = motFull?.goals;
            if (Array.isArray(goals)) {
                const active = goals
                    .filter(g => !g.completada && !g.abandonada && g.emergente)
                    .sort((a, b) => (b.prioridad || 0) - (a.prioridad || 0))
                    .slice(0, maxGoals);
                summary.emergentGoals = active.map(g => ({
                    id: g.id,
                    tipo: g.tipo,
                    descripcion: g.descripcion,
                    prioridad: g.prioridad,
                    progreso: g.progreso,
                }));
                if (active.length > 0) summary.primaryGoal = active[0];
            }
        } catch (_) {}

        try {
            const sc = snapshot.modules?._selfCore;
            const questions = sc?.narrative?.openQuestions;
            if (Array.isArray(questions)) {
                summary.openQuestions = questions.slice(-maxQuestions);
            }
            summary.mood = sc?.mood || 'neutral';
        } catch (_) {}

        const parts = [];
        if (summary.dominantArcs.length > 0) {
            parts.push(`Estaba en medio de: ${summary.dominantArcs.map(a => a.label).join(', ')}`);
        }
        if (summary.emergentGoals.length > 0) {
            parts.push(`persiguiendo: ${summary.emergentGoals.map(g => g.descripcion).join(', ')}`);
        }
        if (summary.openQuestions.length > 0) {
            parts.push(`preguntándome: ${summary.openQuestions.slice(0, 2).join('; ')}`);
        }
        if (summary.mood && summary.mood !== 'neutral') {
            parts.push(`con ánimo ${summary.mood}`);
        }

        summary.text = parts.length > 0 ? parts.join('; ') : 'Sin hilo activo reconocible';
        summary.hasContent = summary.dominantArcs.length > 0 ||
                             summary.emergentGoals.length > 0 ||
                             summary.openQuestions.length > 0;

        return summary;
    }

    async forceFlush() {
        this._lastSnapshotAt = 0;
        try { return await this.save(); }
        catch (err) {
            systemCore.logSystem(`forceFlush falló: ${err.message}`, 'error');
            return null;
        }
    }

    getState() {
        const reasoningModules = YO_MODULES.filter(m => REASONING_MODULES.has(m));
        const sessionModules = YO_MODULES.filter(m => SESSION_MODULES.has(m));

        return {
            lastSnapshotAt: this._lastSnapshotAt,
            lastSnapshotId: this._lastSnapshotId,
            snapshotCount: this._snapshotCount,
            restoreAttempts: this._restoreAttempts,
            restoredAt: this._restoredAt,
            isSaving: this._isSaving,
            isRestoring: this._isRestoring,
            dirtyModules: Array.from(this._dirtyModules),
            dirtyReasoningModules: Array.from(this._dirtyModules).filter(m => REASONING_MODULES.has(m)),
            dirtySessionModules: Array.from(this._dirtyModules).filter(m => SESSION_MODULES.has(m)),
            restoredModules: Array.from(this._restoredModules),
            restoredReasoningModules: Array.from(this._restoredModules).filter(m => REASONING_MODULES.has(m)),
            restoredSessionModules: Array.from(this._restoredModules).filter(m => SESSION_MODULES.has(m)),
            reasoningModulesRestored: this._reasoningModulesRestored,
            lastError: this._lastError,
            modulesCovered: YO_MODULES.length,
            reasoningModulesCovered: reasoningModules.length,
            sessionModulesCovered: sessionModules.length,
            snapshotVersion: SNAPSHOT_VERSION,
            snapshotIntervalMs: tuning('yoPersistence.snapshotIntervalMs', 45000),
            fastSnapshotIntervalMs: tuning('yoPersistence.fastSnapshotIntervalMs', 20000),
            fastSnapshotCount: this._fastSnapshotCount,
            lastSnapshotSize: this._lastSnapshotSize,
            avgSnapshotSize: Math.round(this._avgSnapshotSize),
            oversizeWarnings: this._oversizeWarnings,
            truncationCount: this._truncationCount,
            skippedTruncations: this._skippedTruncations,

            sessionsResumed: this._sessionsResumed,
            lastResumeAt: this._lastResumeAt,
            lastResumeSummary: this._lastResumeSummary,

            lastSnapshotMeta: this._lastSnapshotMeta,
            lastRestoreInfo: this._lastRestoreInfo,
            restoreHistoryCount: this._restoreHistory.length,
            recentRestores: this._restoreHistory.slice(-3).map(r => ({
                at: r.attemptAt,
                source: r.source,
                success: r.success,
                modulesRestored: r.modulesRestored,
                cyclesRestored: r.cyclesRestored,
                durationMs: r.durationMs,
            })),
        };
    }

    exportData() { return this.getState(); }
    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this._lastSnapshotAt = 0;
        this.save().catch(() => {});
    }

    reset() {
        this._lastSnapshotAt = 0;
        this._lastSnapshotId = null;
        this._snapshotCount = 0;
        this._restoreAttempts = 0;
        this._restoredAt = null;
        this._dirtyModules.clear();
        this._restoredModules.clear();
        this._lastError = null;
        this._lastSnapshotSize = 0;
        this._avgSnapshotSize = 0;
        this._oversizeWarnings = 0;
        this._truncationCount = 0;
        this._skippedTruncations = 0;
        this._reasoningModulesRestored = 0;
        this._reasoningModulesDirty = 0;
        this._fastSnapshotCount = 0;
        this._sessionsResumed = 0;
        this._lastResumeAt = null;
        this._lastResumeSummary = null;
        this._restoreHistory = [];
        this._lastRestoreInfo = null;
        this._lastSnapshotMeta = null;
    }
}

systemCore.registerModule('yoPersistence', new YoPersistence());
