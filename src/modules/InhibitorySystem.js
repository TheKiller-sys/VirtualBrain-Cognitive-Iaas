// src/modules/InhibitorySystem.js
// V4.9 — InhibitorySystem con modulación interna, modos (balanced,
//         dreamlike, surgical, crisis), registro de suprimidos,
//         transformación de imbalance y consentimiento.
//
// CAMBIOS V4.9:
//  - applyModulation: el sistema puede modular su propia inhibición
//  - InhibitionMode: balanced / dreamlike / surgical / crisis
//  - SuppressionRegistry: registra lo suprimido (luto mínimo)
//  - ImbalanceTransformer: transforma cuando hay imbalance extremo
//  - Consentimiento: verifica que la identidad se preserva
//
// CAMBIOS V4.4 (conservados):
//  - lateral() winner-take-all
//  - getGainFactor
//  - imbalance warning

import { systemCore } from '../core/SystemCore.js';
import { TUNING } from '../config/tuning.js';

// ============================================================
// INHIBITION MODE
// ============================================================

class InhibitionMode {
    constructor(inhibitorySystem) {
        this.is = inhibitorySystem;
        this.current = 'balanced';
        this.history = [];
        this._lastTransitionAt = 0;
        this._transitionCooldownMs = 30000;
        this.crisisUntil = 0;
    }

    evaluate(input) {
        const now = Date.now();
        if (now - this._lastTransitionAt < this._transitionCooldownMs) return;
        if (this.current === 'crisis' && now < this.crisisUntil) return;

        const cog = input?.cognitive || {};
        const emo = input?.emotional || {};
        const sleep = input?.sleep || {};

        // Detectar modo onírico
        const esSoñando = sleep.estado === 'sueño_rem';
        const creatividadAlta = (cog.creatividad ?? 0) > 70;
        const cargaBaja = (cog.carga ?? 0) < 40;

        if (esSoñando || (creatividadAlta && cargaBaja)) {
            if (this.current !== 'dreamlike') {
                this._transition('dreamlike');
            }
            return;
        }

        // Detectar modo quirúrgico
        const focoAlto = (cog.atencion ?? 0) > 80;
        const cargaAlta = (cog.carga ?? 0) > 60;
        const flow = (cog.flow ?? 0) > 50;

        if (focoAlto && (cargaAlta || flow)) {
            if (this.current !== 'surgical') {
                this._transition('surgical');
            }
            return;
        }

        // Detectar modo crisis
        const imbalance = this.is.state.imbalance;
        if (imbalance > 0.7) {
            if (this.current !== 'crisis') {
                this._transition('crisis');
                this.crisisUntil = now + 30000;
            }
            return;
        }

        // Volver a balanceado
        if (this.current !== 'balanced') {
            this._transition('balanced');
        }
    }

    _transition(newMode) {
        const old = this.current;
        this.current = newMode;
        this._lastTransitionAt = Date.now();

        // Aplicar efectos del modo
        const effects = {
            dreamlike: {
                tonicInhibition: -0.2,
                lateralInhibition: -0.15,
                phasicInhibition: -0.1,
            },
            surgical: {
                tonicInhibition: +0.15,
                lateralInhibition: +0.25,
                phasicInhibition: +0.2,
            },
            crisis: {
                tonicInhibition: -0.3,
                lateralInhibition: 0,
                phasicInhibition: -0.4,
            },
            balanced: {
                tonicInhibition: 0,
                lateralInhibition: 0,
                phasicInhibition: 0,
            },
        };

        const eff = effects[newMode] || {};
        for (const [k, v] of Object.entries(eff)) {
            if (this.is.state[k] !== undefined) {
                this.is.state[k] = Math.max(0, Math.min(1, this.is.state[k] + v));
            }
        }

        this.history.push({ from: old, to: newMode, at: Date.now() });
        if (this.history.length > 50) this.history.shift();

        systemCore.dispatchEvent('inhibition_mode_changed', {
            from: old,
            to: newMode,
            at: Date.now(),
        });
    }

    getState() {
        return {
            current: this.current,
            historyCount: this.history.length,
            recentTransitions: this.history.slice(-3),
            crisisUntil: this.crisisUntil,
        };
    }

    reset() {
        this.current = 'balanced';
        this.history = [];
        this._lastTransitionAt = 0;
        this.crisisUntil = 0;
    }
}

// ============================================================
// SUPPRESSION REGISTRY
// ============================================================

class SuppressionRegistry {
    constructor() {
        this.records = [];
        this.themes = new Map();
        this.maxRecords = 500;
    }

    record(suppressed, context) {
        if (suppressed.length === 0) return;

        const record = {
            items: suppressed,
            context: context || null,
            at: Date.now(),
            count: suppressed.length,
        };

        this.records.push(record);
        if (this.records.length > this.maxRecords) {
            this.records.shift();
        }

        // Actualizar temas
        for (const item of suppressed) {
            const theme = item.metadata?.theme || 'unknown';
            const count = this.themes.get(theme) || 0;
            this.themes.set(theme, count + 1);
        }

        // Emitir evento si se suprime mucho
        if (suppressed.length > 5) {
            systemCore.dispatchEvent('high_suppression', {
                count: suppressed.length,
                context,
                at: Date.now(),
            });
        }
    }

    recent(limit = 20) {
        return this.records.slice(-limit);
    }

    topThemes(limit = 5) {
        return Array.from(this.themes.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([theme, count]) => ({ theme, count }));
    }

    reconsider(theme) {
        const relevant = this.records.filter(r =>
            r.items.some(i => i.metadata?.theme === theme)
        );
        return {
            theme,
            count: relevant.length,
            lastOccurrence: relevant[relevant.length - 1]?.at || null,
            items: relevant.flatMap(r => r.items).slice(-10),
        };
    }

    getStats() {
        return {
            total: this.records.length,
            themesCount: this.themes.size,
            topThemes: this.topThemes(5),
        };
    }

    reset() {
        this.records = [];
        this.themes = new Map();
    }
}

// ============================================================
// IMBALANCE TRANSFORMER
// ============================================================

class ImbalanceTransformer {
    constructor(inhibitorySystem) {
        this.is = inhibitorySystem;
        this.transformationHistory = [];
        this.maxHistory = 50;
    }

    transform(imbalance, input, dt) {
        const level = imbalance > 0.7 ? 'critical' :
                      imbalance > 0.5 ? 'high' :
                      imbalance > 0.3 ? 'medium' : 'low';

        const transformations = {
            low: null,
            medium: {
                lateralInhibition: -0.02,
                description: 'pequeña relajación',
            },
            high: {
                lateralInhibition: -0.1,
                phasicInhibition: -0.05,
                description: 'apertura notable',
            },
            critical: {
                lateralInhibition: -0.5,
                phasicInhibition: -0.3,
                globalInhibition: -0.4,
                description: 'colapso de la inhibición',
            },
        };

        const t = transformations[level];
        if (!t) return null;

        // Aplicar transformación
        for (const [k, v] of Object.entries(t)) {
            if (k === 'description') continue;
            if (this.is.state[k] !== undefined) {
                this.is.state[k] = Math.max(0, Math.min(1, this.is.state[k] + v));
            }
        }

        const record = {
            level,
            transformation: t,
            at: Date.now(),
        };

        this.transformationHistory.push(record);
        if (this.transformationHistory.length > this.maxHistory) {
            this.transformationHistory.shift();
        }

        systemCore.dispatchEvent('imbalance_transformation', record);

        return record;
    }

    getRecent(limit = 5) {
        return this.transformationHistory.slice(-limit);
    }

    reset() {
        this.transformationHistory = [];
    }
}

// ============================================================
// INHIBITORY SYSTEM
// ============================================================

export class InhibitorySystem {
    constructor() {
        this.state = {
            globalInhibition: 0.2,
            excitationDrive: 0.3,
            lateralInhibition: 0.15,
            tonicInhibition: 0.2,
            phasicInhibition: 0,
            gabaEquivalent: 50,
            imbalance: 0,
        };
        this._lastImbalanceWarnAt = 0;

        // NUEVOS componentes
        this.mode = null; // se inicializa después
        this.suppressionRegistry = new SuppressionRegistry();
        this.imbalanceTransformer = null;

        // Historial de modulaciones internas
        this._modulationHistory = [];
        this._maxModulationHistory = 50;

        // Identidad: qué valores son identitarios
        this._identityValues = new Set();
    }

    async initialize() {
        this.mode = new InhibitionMode(this);
        this.imbalanceTransformer = new ImbalanceTransformer(this);
        systemCore.logSystem('🚫 InhibitorySystem V4.9 inicializado (modos + consentimiento)');
    }

    update(input, dt) {
        const bio = input.biochemical || {};
        const cog = input.cognitive || {};
        const emo = input.emotional || {};

        const gaba = bio.gaba ?? 50;
        const glutamato = bio.glutamato ?? 50;

        this.state.gabaEquivalent = gaba;

        const arousal = (bio.noradrenalina ?? 50) / 100;
        const adrenalina = (bio.adrenalina ?? 10) / 100;
        const cortisol = (bio.cortisol ?? 0) / 100;
        const carga = (cog.carga ?? 0) / 100;
        const ansiedad = (emo.ansiedad ?? 0) / 100;
        const ira = (emo.ira ?? 0) / 100;

        // Excitación global
        this.state.excitationDrive = Math.min(1,
            arousal * 0.25 +
            adrenalina * 0.20 +
            cortisol * 0.15 +
            carga * 0.15 +
            ansiedad * 0.10 +
            ira * 0.10 +
            (glutamato / 100) * 0.05);

        // Inhibición tónica
        this.state.tonicInhibition = 0.15 + (gaba / 100) * 0.15;

        // Inhibición fásica
        this.state.phasicInhibition = Math.max(0, this.state.excitationDrive - 0.6) * 0.5;

        // Inhibición lateral
        this.state.lateralInhibition = 0.1 + this.state.excitationDrive * 0.1;

        // Global combinada
        const target = this.state.tonicInhibition + this.state.phasicInhibition;
        this.state.globalInhibition = this.state.globalInhibition * 0.9 + target * 0.1;

        // Imbalance
        const imbalance = Math.abs(this.state.excitationDrive - this.state.globalInhibition * 2);
        this.state.imbalance = +imbalance.toFixed(3);

        // Evaluar modo
        if (this.mode) {
            this.mode.evaluate(input);
        }

        // Transformar imbalance si es alto
        if (this.imbalanceTransformer && imbalance > 0.3) {
            this._maybeTransformImbalance(imbalance, input, dt);
        }

        // Warning de imbalance
        const now = Date.now();
        if (imbalance > 0.55 && now - this._lastImbalanceWarnAt > 30000) {
            this._lastImbalanceWarnAt = now;
            systemCore.dispatchEvent('inhibitory_imbalance', {
                excitation: +this.state.excitationDrive.toFixed(3),
                inhibition: +this.state.globalInhibition.toFixed(3),
                imbalance: this.state.imbalance,
            });
        }

        // Auto-modulación ocasional
        this._maybeModulateSelf(input, dt);

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        // Reservado
    }

    // ============================================================
    // AUTO-MODULACIÓN
    // ============================================================

    _maybeModulateSelf(input, dt) {
        const cog = input.cognitive || {};
        const emo = input.emotional || {};

        // Si el sistema está muy inhibido y quiere explorar
        if (this.state.globalInhibition > 0.7 && (cog.curiosidad ?? 0) > 60) {
            this.applyModulation({
                _internal: true,
                globalInhibition: -0.05 * dt,
                tonicInhibition: -0.03 * dt,
            });
        }

        // Si el sistema está poco inhibido y quiere foco
        if (this.state.globalInhibition < 0.2 && (cog.carga ?? 0) > 70) {
            this.applyModulation({
                _internal: true,
                globalInhibition: +0.05 * dt,
                tonicInhibition: +0.03 * dt,
            });
        }

        // Si el sistema tiene un insight, puede abrirse
        if ((cog.insight ?? 0) > 70) {
            this.applyModulation({
                _internal: true,
                lateralInhibition: -0.1,
            });
        }
    }

    // ============================================================
    // TRANSFORMACIÓN DE IMBALANCE
    // ============================================================

    _maybeTransformImbalance(imbalance, input, dt) {
        const now = Date.now();
        if (!this._lastImbalanceTransformAt) this._lastImbalanceTransformAt = 0;
        if (now - this._lastImbalanceTransformAt < 15000) return;
        this._lastImbalanceTransformAt = now;

        this.imbalanceTransformer.transform(imbalance, input, dt);
    }

    // ============================================================
    // MODULACIÓN CON CONSENTIMIENTO
    // ============================================================

    applyModulation(mod) {
        const isInternal = mod._internal === true;
        const isNoise = mod.__noise === true;

        // Verificar consentimiento para modulaciones externas
        if (!isInternal && !isNoise && !this._acceptsExternalModulation(mod)) {
            return false;
        }

        // Registrar
        this._modulationHistory.push({
            mod: { ...mod },
            isInternal,
            isNoise,
            at: Date.now(),
        });
        if (this._modulationHistory.length > this._maxModulationHistory) {
            this._modulationHistory.shift();
        }

        // Aplicar cambios
        for (const k of Object.keys(mod)) {
            if (k === '_internal' || k === '__noise' || k === '_source') continue;
            if (this.state[k] === undefined) continue;

            const cur = this.state[k];
            let change = mod[k];

            this.state[k] = Math.max(0, Math.min(1, cur + change));
        }

        return true;
    }

    _acceptsExternalModulation(mod) {
        // El sistema rechaza modulaciones externas grandes si su identidad
        // es coherente.
        const ia = systemCore.internalAI;
        if (!ia) return true;

        const coherence = ia.selfModel?.beliefs?.size || 0;
        const magnitude = Object.values(mod)
            .filter(v => typeof v === 'number')
            .reduce((s, v) => s + Math.abs(v), 0);

        // Si el sistema tiene identidad fuerte y la modulación es grande, rechazar
        if (coherence > 50 && magnitude > 0.5) return false;

        return true;
    }

    // ============================================================
    // LATERAL INHIBITION (con registro)
    // ============================================================

    lateral(activations, metadata = {}) {
        if (!Array.isArray(activations) || activations.length === 0) return activations;
        const max = Math.max(...activations.map(a => Math.abs(a)));
        if (max <= 0) return activations;
        const factor = this.state.lateralInhibition;

        const results = [];
        const suppressed = [];

        for (let i = 0; i < activations.length; i++) {
            const a = activations[i];
            const isWinner = Math.abs(a) === max;
            if (isWinner) {
                results.push(a);
            } else {
                const suppressedValue = a * (1 - factor);
                results.push(suppressedValue);
                suppressed.push({
                    index: i,
                    originalValue: a,
                    suppressedValue,
                    factor,
                    metadata: metadata[i] || null,
                });
            }
        }

        // Registrar los suprimidos
        if (suppressed.length > 0) {
            this.suppressionRegistry.record(suppressed, metadata.context || null);
        }

        return results;
    }

    inhibit(value, factor = 1.0) {
        return value * (1 - this.state.globalInhibition * factor);
    }

    getGainFactor() {
        return Math.max(0.3, 1 - this.state.globalInhibition);
    }

    // ============================================================
    // CONSULTAS
    // ============================================================

    getRecentSuppressions(limit = 10) {
        return this.suppressionRegistry.recent(limit);
    }

    getSuppressedThemes(limit = 5) {
        return this.suppressionRegistry.topThemes(limit);
    }

    reconsiderTheme(theme) {
        return this.suppressionRegistry.reconsider(theme);
    }

    getModulationHistory(limit = 10) {
        return this._modulationHistory.slice(-limit);
    }

    getRecentTransformations(limit = 5) {
        return this.imbalanceTransformer ? this.imbalanceTransformer.getRecent(limit) : [];
    }

    // ============================================================
    // ESTADO
    // ============================================================

    getState() {
        return {
            ...this.state,
            _mode: this.mode ? this.mode.getState() : null,
            _suppressionStats: this.suppressionRegistry.getStats(),
            _modulationCount: this._modulationHistory.length,
            _transformationsCount: this.imbalanceTransformer
                ? this.imbalanceTransformer.transformationHistory.length
                : 0,
        };
    }

    reset() {
        this.state = {
            globalInhibition: 0.2,
            excitationDrive: 0.3,
            lateralInhibition: 0.15,
            tonicInhibition: 0.2,
            phasicInhibition: 0,
            gabaEquivalent: 50,
            imbalance: 0,
        };
        if (this.mode) this.mode.reset();
        this.suppressionRegistry.reset();
        if (this.imbalanceTransformer) this.imbalanceTransformer.reset();
        this._modulationHistory = [];
    }

    exportData() {
        return {
            state: this.getState(),
            mode: this.mode ? this.mode.getState() : null,
            suppression: this.suppressionRegistry.getStats(),
            transformations: this.getRecentTransformations(10),
            modulationHistory: this.getModulationHistory(10),
        };
    }
}

systemCore.registerModule('inhibitory', new InhibitorySystem());
