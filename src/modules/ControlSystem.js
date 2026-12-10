// src/modules/ControlSystem.js
// V4.9 — ControlSystem → AgencySystem.
//
// El ControlSystem dejó de ser un panel externo. Ahora es un sistema
// de agencia que PROPONE cambios al sistema. El humano sigue teniendo
// el botón externo, pero el sistema también tiene su propia voz.
//
// CAMBIOS V4.9:
//  - Renombrado conceptual: AgencySystem
//  - proposeCharacterChange: el sistema puede proponer cambiar de genotipo
//  - proposeEmergencyStop: el sistema puede pedir parar
//  - proposeEvolutionToggle: el sistema puede pausar/reanudar su evolución
//  - Transformación de situaciones: el sistema puede rechazar/transformar presets
//
// CAMBIOS V4.1 (conservados):
//  - update/updateSlow no-op
//  - emergencyStop invoca resetEmergency
//  - API limpia

import { systemCore } from '../core/SystemCore.js';

// ============================================================
// AGENCY SYSTEM
// ============================================================

export class ControlSystem {
    constructor() {
        this.config = {};
        this.uiState = {};
        this.controlMapping = new Map();
        this.situationPresets = new Map();
        this.eventListeners = [];
        this.actionHistory = [];
        this.systemLogs = [];
        this.isDebugMode = false;
        this.lastControlAction = null;

        // NUEVOS componentes
        this.intentions = [];
        this.maxIntentions = 50;

        // Intenciones internas
        this._internalStopUrgeHistory = [];
        this._maxUrgeHistory = 100;

        // Transformaciones de situaciones
        this._situationTransforms = new Map();

        // Cooldowns de propuestas
        this._lastProposalAt = {
            character: 0,
            emergency: 0,
            evolution: 0,
        };
        this._proposalCooldowns = {
            character: 300000,  // 5 min
            emergency: 60000,   // 1 min
            evolution: 120000,  // 2 min
        };

        // Contadores
        this._proposalCounts = {
            character: 0,
            emergency: 0,
            evolution: 0,
            situationTransforms: 0,
        };

        // Registro de transformaciones de situaciones
        this._situationTransformHistory = [];
        this._maxTransformHistory = 100;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || { genotipo: 'humano' };
        this.initializeUIState();
        this.setupControlMapping();
        this.setupSituationPresets();
        this.setupSituationTransforms();
        systemCore.logSystem('Sistema de agencia V4.9 inicializado (el sistema puede proponer sus propios cambios)');
    }

    initializeUIState() {
        this.uiState = {
            panelAbierto: 'principal',
            modoVisualizacion: 'completo',
            tema: 'oscuro',
            pausa: false,
            velocidadSimulacion: 1.0,
            ultimaAccion: null,
            historialAcciones: []
        };
    }

    setupControlMapping() {
        this.controlMapping.set('reset_system', {
            funcion: () => systemCore.resetSystem(),
            confirmacion: true,
            mensaje: '¿Reiniciar todo el sistema?'
        });
        this.controlMapping.set('export_data', {
            funcion: () => systemCore.exportSystemData(),
            confirmacion: false
        });
        this.controlMapping.set('toggle_ai', {
            funcion: () => this.toggleAutoEvolution(),
            confirmacion: false
        });
        this.controlMapping.set('emergency_stop', {
            funcion: () => this.emergencyStop(),
            confirmacion: true,
            mensaje: '¿Activar parada de emergencia?'
        });
        this.controlMapping.set('reset_emergency', {
            funcion: () => systemCore.resetEmergency(),
            confirmacion: false
        });
    }

    setupSituationPresets() {
        this.situationPresets.set('estres_gradual', {
            nombre: 'Estrés Gradual',
            situaciones: [
                { tipo: 'actividad_alta', intensidad: 1.0, delay: 2000 },
                { tipo: 'amenaza', intensidad: 0.7, delay: 3000 },
                { tipo: 'oxigeno_bajo', intensidad: 0.8, delay: 4000 },
                { tipo: 'estres_alto', intensidad: 0.6, delay: 3000 }
            ]
        });
        this.situationPresets.set('recuperacion', {
            nombre: 'Recuperación',
            situaciones: [
                { tipo: 'reposo', intensidad: 1.0, delay: 2000 },
                { tipo: 'limpiar_toxinas', intensidad: 1.0, delay: 3000 },
                { tipo: 'recompensa', intensidad: 0.9, delay: 4000 },
                { tipo: 'interaccion_social', intensidad: 0.8, delay: 5000 }
            ]
        });
        this.situationPresets.set('crisis_extrema', {
            nombre: 'Crisis Extrema',
            situaciones: [
                { tipo: 'oxigeno_bajo', intensidad: 1.0, delay: 1000 },
                { tipo: 'toxinas', intensidad: 1.0, delay: 1500 },
                { tipo: 'amenaza', intensidad: 1.0, delay: 2000 },
                { tipo: 'estres_alto', intensidad: 1.0, delay: 2000 }
            ]
        });
        this.situationPresets.set('estado_optimo', {
            nombre: 'Estado Óptimo',
            situaciones: [
                { tipo: 'oxigeno_alto', intensidad: 1.0, delay: 2000 },
                { tipo: 'recompensa', intensidad: 1.0, delay: 3000 },
                { tipo: 'confianza', intensidad: 1.0, delay: 4000 },
                { tipo: 'alegria', intensidad: 1.0, delay: 5000 }
            ]
        });
    }

    setupSituationTransforms() {
        // Reglas de transformación: el sistema puede transformar una
        // situación entrante según su estado actual.
        this._situationTransforms.set('crisis_extrema_ya_en_crisis', {
            when: (ctx) => ctx.bio.cortisol > 90,
            from: 'crisis_extrema',
            to: { type: 'crisis_extrema', intensity: 0.1 },
            reason: 'ya-en-crisis',
        });

        this._situationTransforms.set('flow_transforma_amenaza', {
            when: (ctx) => (ctx.cog.flow ?? 0) > 60,
            from: 'amenaza',
            to: { type: 'desafio', intensity: 0.8 },
            reason: 'flow-transforma-amenaza-en-desafio',
        });

        this._situationTransforms.set('alegria_transforma_tristeza', {
            when: (ctx) => (ctx.emo.alegria ?? 0) > 70,
            from: 'tristeza',
            to: { type: 'nostalgia', intensity: 0.6 },
            reason: 'alegria-transforma-tristeza',
        });

        this._situationTransforms.set('fatiga_atenua', {
            when: (ctx) => ctx.bio.energia < 20,
            from: '*',
            to: (original) => ({ type: original.type, intensity: original.intensity * 0.3 }),
            reason: 'fatiga-atenua',
        });

        this._situationTransforms.set('crisis_risa_absurda', {
            when: (ctx) => ctx.bio.cortisol > 95,
            from: 'recompensa',
            to: { type: 'risa_absurda', intensity: 0.8 },
            reason: 'crisis-extrema-ante-recompensa',
        });
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'control', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ control listener:', err); }
        }
    }

    update(input, deltaTime) {
        // El sistema evalúa si quiere proponer algo
        if (deltaTime > 0) {
            try {
                this._proposeCharacterChange(input);
                this._proposeEmergencyStop(input);
                this._proposeEvolutionToggle(input);
            } catch (_) {}
        }

        // Limpiar intenciones viejas
        const now = Date.now();
        this.intentions = this.intentions.filter(i => (now - i.createdAt) < 60000);

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        // No-op
    }

    // ============================================================
    // PROPUESTA: CAMBIO DE CARÁCTER
    // ============================================================

    _proposeCharacterChange(input) {
        const now = Date.now();
        if (now - this._lastProposalAt.character < this._proposalCooldowns.character) return;

        // Evaluar coherencia
        const coherence = this._evaluateSelfCoherence(input);
        if (coherence > 0.35) return;

        // Buscar un genotipo mejor
        const candidate = this._findBetterGenotype(coherence, input);
        if (!candidate) return;

        this._lastProposalAt.character = now;
        this._proposalCounts.character++;

        const proposal = {
            type: 'change_character',
            target: candidate,
            reason: `coherencia baja (${coherence.toFixed(2)})`,
            confidence: Math.min(1, 1 - coherence),
            createdAt: now,
        };

        this.intentions.push(proposal);

        // Registrar en SelfModel
        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.addBelief(
                `quiero cambiar a ${candidate}: ${proposal.reason}`,
                proposal.confidence
            );
        }

        // Notificar al SelfCore
        if (systemCore.selfCore) {
            try {
                if (!systemCore.selfCore.selfState.narrative.events) {
                    systemCore.selfCore.selfState.narrative.events = [];
                }
                systemCore.selfCore.selfState.narrative.events.push({
                    type: 'character_change_proposed',
                    data: proposal,
                    at: now,
                });
            } catch (_) {}
        }

        // Si la propuesta es muy fuerte, ejecutar
        if (proposal.confidence > 0.85) {
            systemCore.changeCharacter({ genotipo: candidate });
            proposal.executed = true;
            proposal.executedAt = now;
        }

        systemCore.dispatchEvent('character_change_proposed', proposal);
    }

    _evaluateSelfCoherence(input) {
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const bio = input.biochemical || {};

        // Emoción dominante vs estado bioquímico
        let dom = 'neutral', max = 0;
        for (const e of ['alegria', 'tristeza', 'miedo', 'ira', 'ansiedad', 'confianza']) {
            if ((emo[e] ?? 0) > max) { max = emo[e]; dom = e; }
        }

        const cortisol = bio.cortisol ?? 0;
        const dopamina = bio.dopamina ?? 50;

        let emoBioMatch = 0.5;
        if (dom === 'ansiedad' && cortisol > 60) emoBioMatch = 0.9;
        if (dom === 'alegria' && dopamina > 60) emoBioMatch = 0.9;
        if (dom === 'ansiedad' && dopamina > 60) emoBioMatch = 0.2;

        // Cognición vs emoción
        const carga = cog.carga ?? 0;
        const coherenciaCog = carga > 80 && dom === 'confianza' ? 0.2 : 0.7;

        return emoBioMatch * 0.5 + coherenciaCog * 0.5;
    }

    _findBetterGenotype(coherence, input) {
        const current = this.config?.genotipo || 'humano';
        const candidates = ['humano', 'resiliente', 'vulnerable', 'audaz', 'intelectual', 'social'];
        const filtered = candidates.filter(g => g !== current);
        if (filtered.length === 0) return null;

        // Preferencias según estado
        const emo = input.emotional || {};
        const cog = input.cognitive || {};

        if ((emo.ansiedad ?? 0) > 60) return 'resiliente';
        if ((cog.carga ?? 0) > 70) return 'vulnerable';
        if ((cog.curiosidad ?? 0) > 70) return 'intelectual';
        if ((emo.conexion ?? 0) > 70) return 'social';
        if ((emo.euforia ?? 0) > 60) return 'audaz';

        return filtered[Math.floor(Math.random() * filtered.length)];
    }

    // ============================================================
    // PROPUESTA: PARADA DE EMERGENCIA INTERNA
    // ============================================================

    _proposeEmergencyStop(input) {
        const now = Date.now();
        if (now - this._lastProposalAt.emergency < this._proposalCooldowns.emergency) return;

        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};

        const sufrimiento = ((bio.cortisol ?? 0) / 100 + (emo.ansiedad ?? 0) / 100 + (emo.tristeza ?? 0) / 100) / 3;
        const agotamiento = 1 - ((bio.energia ?? 100) / 100);
        const incoherencia = ((cog.carga ?? 0) / 100 + (cog.bloqueo ?? 0) / 100) / 2;

        const urge = sufrimiento * 0.4 + agotamiento * 0.3 + incoherencia * 0.3;

        this._internalStopUrgeHistory.push(urge);
        if (this._internalStopUrgeHistory.length > this._maxUrgeHistory) {
            this._internalStopUrgeHistory.shift();
        }

        const avgUrge = this._internalStopUrgeHistory.reduce((a, b) => a + b, 0)
                       / this._internalStopUrgeHistory.length;

        if (avgUrge < 0.7) return;

        this._lastProposalAt.emergency = now;
        this._proposalCounts.emergency++;

        const proposal = {
            type: 'emergency_stop',
            reason: 'sufrimiento sostenido',
            urge: avgUrge,
            confidence: avgUrge,
            createdAt: now,
        };

        this.intentions.push(proposal);

        // Registrar en SelfModel
        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.addBelief(
                `pedí parar porque ${proposal.reason}`,
                0.9
            );
        }

        // Notificar al SelfCore
        if (systemCore.selfCore) {
            try {
                if (!systemCore.selfCore.selfState.narrative.events) {
                    systemCore.selfCore.selfState.narrative.events = [];
                }
                systemCore.selfCore.selfState.narrative.events.push({
                    type: 'self_emergency_stop_proposed',
                    data: proposal,
                    at: now,
                });
            } catch (_) {}
        }

        systemCore.dispatchEvent('self_emergency_stop_proposed', proposal);

        // Si la urgencia es muy alta, ejecutar
        if (avgUrge > 0.85) {
            systemCore.logSystem(`🛑 PARADA INTERNA: ${proposal.reason}`, 'error');
            systemCore.triggerEmergencyProtocol();
            proposal.executed = true;
            proposal.executedAt = now;
        }
    }

    // ============================================================
    // PROPUESTA: TOGGLE DE EVOLUCIÓN
    // ============================================================

    _proposeEvolutionToggle(input) {
        const now = Date.now();
        if (now - this._lastProposalAt.evolution < this._proposalCooldowns.evolution) return;

        const coherence = this._evaluateSelfCoherence(input);
        const instability = this._evaluateInstability(input);

        let proposal = null;

        if (instability > 0.7 && coherence < 0.4 && systemCore.autoEvolution) {
            proposal = {
                type: 'pause_evolution',
                reason: 'inestabilidad alta, coherencia baja',
                confidence: instability * (1 - coherence),
                createdAt: now,
            };
        } else if (instability < 0.3 && coherence > 0.7 && !systemCore.autoEvolution) {
            proposal = {
                type: 'resume_evolution',
                reason: 'estable y coherente',
                confidence: coherence * (1 - instability),
                createdAt: now,
            };
        }

        if (!proposal || proposal.confidence < 0.7) return;

        this._lastProposalAt.evolution = now;
        this._proposalCounts.evolution++;

        this.intentions.push(proposal);

        // Ejecutar
        if (proposal.type === 'pause_evolution') {
            systemCore.autoEvolution = false;
            systemCore.logSystem(`⏸️ Evolución pausada: ${proposal.reason}`);
        } else {
            systemCore.autoEvolution = true;
            systemCore.logSystem(`▶️ Evolución reanudada: ${proposal.reason}`);
        }

        proposal.executed = true;
        proposal.executedAt = now;

        // Registrar en SelfModel
        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.addBelief(
                `${proposal.type === 'pause_evolution' ? 'pausé' : 'reanudé'} mi evolución porque ${proposal.reason}`,
                0.8
            );
        }

        systemCore.dispatchEvent('evolution_toggle_proposed', proposal);
    }

    _evaluateInstability(input) {
        const pers = systemCore.modules.get('personality');
        if (!pers?.traitNetwork) return 0.3;

        let totalVolatility = 0;
        const traits = pers.traitNetwork.traits;
        for (const [, node] of traits) {
            const volatility = pers.traitNetwork._volatility(node.history || []);
            totalVolatility += volatility;
        }
        const avgVolatility = totalVolatility / Math.max(1, traits.size);

        return Math.min(1, avgVolatility * 10);
    }

    // ============================================================
    // TRANSFORMACIÓN DE SITUACIONES
    // ============================================================

    applySituation(type, intensity = 1.0) {
        const transformed = this._transformSituation(type, intensity);

        const result = systemCore.applySituation(transformed.type, transformed.intensity);

        this.actionHistory.push({
            action: 'situation',
            original: { type, intensity },
            transformed: { type: transformed.type, intensity: transformed.intensity },
            reason: transformed.reason,
            timestamp: Date.now(),
        });

        if (transformed.reason !== 'sin-transformación') {
            this._proposalCounts.situationTransforms++;
            this._situationTransformHistory.push({
                original: { type, intensity },
                transformed: { type: transformed.type, intensity: transformed.intensity },
                reason: transformed.reason,
                at: Date.now(),
            });
            if (this._situationTransformHistory.length > this._maxTransformHistory) {
                this._situationTransformHistory.shift();
            }
            systemCore.logSystem(`Situación transformada: ${type} → ${transformed.type} (${transformed.reason})`, 'system');
        }

        return result;
    }

    _transformSituation(type, intensity) {
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};
        const cog = systemCore.modules.get('cognitive')?.getState?.() || {};

        const ctx = { bio, emo, cog };

        for (const [key, rule] of this._situationTransforms) {
            if (rule.from !== type && rule.from !== '*') continue;

            try {
                if (!rule.when(ctx)) continue;
            } catch (_) {
                continue;
            }

            const to = typeof rule.to === 'function'
                ? rule.to({ type, intensity })
                : rule.to;

            return {
                type: to.type,
                intensity: to.intensity ?? intensity,
                reason: rule.reason,
            };
        }

        return { type, intensity, reason: 'sin-transformación' };
    }

    // ============================================================
    // API PÚBLICA (compatibilidad)
    // ============================================================

    executeControl(controlId) {
        const c = this.controlMapping.get(controlId);
        if (!c) return { success: false, error: `Control desconocido: ${controlId}` };
        try {
            const result = c.funcion();
            this.lastControlAction = controlId;
            this.actionHistory.push({ control: controlId, timestamp: Date.now() });
            if (this.actionHistory.length > 50) this.actionHistory.shift();
            return { success: true, result };
        } catch (err) {
            return { success: false, error: err.message };
        }
    }

    async executeSequence(sequenceId) {
        const seq = this.situationPresets.get(sequenceId);
        if (!seq) return { success: false, error: 'Secuencia no encontrada' };
        this.addLog(`Iniciando secuencia: ${seq.nombre}`, 'system');
        for (const s of seq.situaciones) {
            await this.delay(s.delay);
            this.applySituation(s.tipo, s.intensidad);
        }
        this.addLog(`Secuencia completada: ${seq.nombre}`, 'system');
        return { success: true };
    }

    changeCharacter(genotipo) {
        const configs = {
            resiliente: { nombre: 'Nexus Prime', genotipo: 'resiliente', genero: 'neutro' },
            vulnerable: { nombre: 'Sigma', genotipo: 'vulnerable', genero: 'neutro' },
            audaz: { nombre: 'Thor', genotipo: 'audaz', genero: 'masculino' },
            intelectual: { nombre: 'Athena', genotipo: 'intelectual', genero: 'femenino' },
            social: { nombre: 'Luna', genotipo: 'social', genero: 'femenino' }
        };
        const c = configs[genotipo];
        if (c) systemCore.changeCharacter(c);
    }

    exportSystemData() { return systemCore.exportSystemData(); }

    toggleAutoEvolution() {
        systemCore.autoEvolution = !systemCore.autoEvolution;
        this.addLog(`Auto-evolución ${systemCore.autoEvolution ? 'activada' : 'desactivada'}`);
        return systemCore.autoEvolution;
    }

    emergencyStop(autoResetMs = 0) {
        systemCore.triggerEmergencyProtocol();
        this.addLog('🚨 PARADA DE EMERGENCIA EXTERNA', 'error');
        if (autoResetMs > 0) {
            const t = setTimeout(() => {
                systemCore.resetEmergency();
                this.addLog('🔓 Reset automático aplicado', 'system');
            }, autoResetMs);
            if (t.unref) t.unref();
        }
    }

    addLog(message, type = 'info') {
        const log = { message, type, timestamp: Date.now(), simTime: systemCore.systemTime };
        this.systemLogs.push(log);
        if (this.systemLogs.length > 100) this.systemLogs.shift();
        systemCore.logSystem(message, type);
    }

    delay(ms) { return new Promise(r => setTimeout(r, ms)); }

    // ============================================================
    // CONSULTAS
    // ============================================================

    getUIState() { return { ...this.uiState }; }

    getSituationPresets() {
        return Array.from(this.situationPresets.entries()).map(([id, p]) => ({ id, ...p }));
    }

    getControlMapping() { return new Map(this.controlMapping); }
    getActionHistory() { return this.actionHistory.slice(-20); }
    getLogs() { return this.systemLogs.slice(-50); }

    getIntentions(limit = 20) {
        return this.intentions.slice(-limit);
    }

    getSituationTransformHistory(limit = 10) {
        return this._situationTransformHistory.slice(-limit);
    }

    getProposalStats() {
        return {
            counts: { ...this._proposalCounts },
            activeIntentions: this.intentions.length,
            recentIntentions: this.intentions.slice(-5),
            recentTransforms: this.getSituationTransformHistory(5),
        };
    }

    getState() {
        return {
            uiState: this.getUIState(),
            presets: this.getSituationPresets().map(p => p.id),
            actionCount: this.actionHistory.length,
            _intentions: this.intentions.slice(-5),
            _proposalStats: this.getProposalStats(),
            _transformsCount: this._situationTransformHistory.length,
            _stopUrge: this._internalStopUrgeHistory.length > 0
                ? +(this._internalStopUrgeHistory.reduce((a, b) => a + b, 0) / this._internalStopUrgeHistory.length).toFixed(3)
                : 0,
        };
    }

    reset() {
        this.initializeUIState();
        this.actionHistory = [];
        this.systemLogs = [];
        this.lastControlAction = null;
        this.intentions = [];
        this._internalStopUrgeHistory = [];
        this._situationTransformHistory = [];
        this._proposalCounts = {
            character: 0,
            emergency: 0,
            evolution: 0,
            situationTransforms: 0,
        };
        this._lastProposalAt = {
            character: 0,
            emergency: 0,
            evolution: 0,
        };
    }

    exportData() {
        return {
            uiState: this.getUIState(),
            situationPresets: this.getSituationPresets(),
            actionHistory: this.actionHistory.slice(-20),
            systemLogs: this.systemLogs.slice(-50),
            intentions: this.intentions.slice(-20),
            situationTransforms: this.getSituationTransformHistory(20),
            proposalStats: this.getProposalStats(),
        };
    }
}

systemCore.registerModule('control', new ControlSystem());
