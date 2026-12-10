// src/modules/RegretSystem.js
// V5.3 — RegretSystem con RESTRICCIONES EFECTIVAS.
//
// CAMBIOS V5.3 (FIX ARREPENTIMIENTO SIN RESTRICCIONES):
//   - [FIX CRÍTICO] `restrictionMagnitudeThreshold` bajado de 0.6 a 0.4.
//     Antes, con 3 arrepentimientos activos y magnitud 0.5-0.6, ninguno
//     generaba restricción. Ahora cualquier arrepentimiento con magnitud
//     >= 0.4 crea una restricción activa.
//   - [FIX CRÍTICO] Nueva lógica "strong regret" en `register()`: si la
//     magnitud supera 0.5 y NO hay restricción, se crea una restricción
//     por defecto sobre el patrón `repetir_<action>`. Esto garantiza que
//     los arrepentimientos fuertes generen cambios de comportamiento.
//   - [FIX CRÍTICO] `checkAction()` ahora consulta también las
//     restricciones por patrón `repetir_<action>` y hace matching
//     parcial por palabras clave.
//   - [FIX] Nuevo contador `metrics.restrictionsCreatedFromStrongRegret`.
//   - [FIX] Log cuando se crea una restricción por primera vez.
//
// CAMBIOS V5.2 (conservados): reformulación LLM de rumiación, adaptive tuning.
//
// CAMBIOS V5.0 (conservados): Regret, aging, reinforce, revisit.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

class Regret {
    constructor({ action, expected, actual, magnitude, reason, context }) {
        this.id = `reg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.action = action;
        this.expected = expected;
        this.actual = actual;
        this.magnitude = Math.max(0, Math.min(1, magnitude || 0.5));
        this.reason = reason;
        this.context = context || {};
        this.at = Date.now();
        this.ageMs = 0;
        this.decayRate = tuning('regretSystem.decayRate', 0.001);
        this.currentIntensity = this.magnitude;
        this.confirmations = 1;
        this.revisitedAt = 0;
        this.revisits = 0;
        this.lessons = [];
        this.restriction = null;
    }

    age(dt) {
        this.ageMs += dt * 1000;
        this.currentIntensity = Math.max(
            this.magnitude * 0.2,
            this.currentIntensity - this.decayRate * dt
        );
    }

    reinforce(amount = 0.1) {
        this.currentIntensity = Math.min(1, this.currentIntensity + amount);
        this.confirmations++;
    }

    revisit(thought) {
        this.revisitedAt = Date.now();
        this.revisits++;
        if (thought) {
            this.lessons.push({ thought, at: Date.now() });
            if (this.lessons.length > 10) this.lessons.shift();
        }
    }

    addRestriction(restriction) {
        this.restriction = restriction;
    }

    toJSON() {
        return {
            id: this.id, action: this.action,
            expected: this.expected, actual: this.actual,
            magnitude: +this.magnitude.toFixed(3),
            currentIntensity: +this.currentIntensity.toFixed(3),
            reason: this.reason,
            ageMs: this.ageMs,
            confirmations: this.confirmations,
            revisits: this.revisits,
            lessons: this.lessons.slice(-3),
            restriction: this.restriction,
            at: this.at,
        };
    }
}

export class RegretSystem {
    constructor() {
        this.regrets = [];
        this.byAction = new Map();
        this.activeRestrictions = new Map();
        this.totalRegrets = 0;
        this.totalReinforcements = 0;
        this._lastRevisitAt = 0;
        this.config = {};

        this._revisitReformulationAttempts = 0;
        this._revisitReformulationSuccesses = 0;

        // [FIX V5.3] Contadores nuevos
        this.metrics = {
            restrictionsCreated: 0,
            restrictionsCreatedFromStrongRegret: 0,
            restrictionsChecked: 0,
            actionsBlockedByRestriction: 0,
        };
    }

    get maxRegrets() { return tuning('regretSystem.maxRegrets', 200); }
    get _revisitCooldownMs() { return tuning('regretSystem.revisitCooldownMs', 300000); }
    get reinforcementThreshold() { return tuning('regretSystem.reinforcementThreshold', 3600000); }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        systemCore.logSystem('😔 RegretSystem V5.3 inicializado — restricciones efectivas activas');
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;

        if (event.type === 'selfcore_decision' && event.data) {
            const d = event.data;
            if (d.score < 0.5 && Math.random() < 0.3) {
                this._potentialRegret(d, 'low_confidence');
            }
        }

        if (event.type === 'refusal_ceded' && event.data) {
            if (event.data.by !== 'self') {
                this.register({
                    action: `ceder ${event.data.target}`,
                    expected: 'mantenerme firme',
                    actual: 'cedí',
                    magnitude: Math.min(1, (event.data.cost || 0.5) * 1.2),
                    reason: 'presión externa',
                    context: event.data,
                });
            }
        }

        if (event.type === 'stake_lost_irreversibly' && event.data) {
            this.register({
                action: `perder ${event.data.label}`,
                expected: 'conservar',
                actual: 'perdí',
                magnitude: 0.9,
                reason: 'pérdida irreversible',
                context: event.data,
            });
        }

        if (event.type === 'core_value_violated' && event.data) {
            this.register({
                action: `actuar contra ${event.data.valueId}`,
                expected: 'mantener mi valor',
                actual: 'lo violé',
                magnitude: event.data.magnitude || 0.6,
                reason: `violación de ${event.data.valueId}`,
                context: event.data,
            });
        }
    }

    _potentialRegret(decision, reason) {
        this.register({
            action: decision.option || decision.type,
            expected: 'que fuera buena idea',
            actual: 'no estoy seguro',
            magnitude: 0.3,
            reason,
            context: decision,
        });
    }

    // ============================================================
    // [FIX V5.3] REGISTER CON RESTRICCIÓN EFECTIVA
    // ============================================================
    register({ action, expected, actual, magnitude, reason, context }) {
        const similar = this.regrets.find(r =>
            r.action === action && (Date.now() - r.at) < this.reinforcementThreshold
        );

        if (similar) {
            similar.reinforce(0.1);
            this.totalReinforcements++;

            // [FIX V5.3] Si el reforzamiento lo vuelve fuerte, crear
            // restricción incluso si no la tenía.
            if (!similar.restriction && similar.currentIntensity > 0.5) {
                this._createDefaultRestriction(similar, 'reinforced_to_strong');
            }
            return similar;
        }

        const regret = new Regret({
            action, expected, actual, magnitude, reason, context,
        });

        // ============================================================
        // [FIX V5.3] Threshold bajado de 0.6 a 0.4
        // ============================================================
        const restrictionThreshold = tuning('regretSystem.restrictionMagnitudeThreshold', 0.4);
        if (magnitude > restrictionThreshold) {
            this._createRestriction(regret, 'magnitude_above_threshold');
        } else if (magnitude > 0.5) {
            // [FIX V5.3] Redundancia intencional: si por alguna razón
            // el threshold fue subido, este else garantiza que los
            // arrepentimientos fuertes siempre generan restricción.
            this._createRestriction(regret, 'magnitude_strong');
            this.metrics.restrictionsCreatedFromStrongRegret++;
        }

        this.regrets.push(regret);
        if (this.regrets.length > this.maxRegrets) {
            const removed = this.regrets.shift();
            if (removed.restriction) {
                this.activeRestrictions.delete(removed.action);
            }
        }

        this.byAction.set(action, (this.byAction.get(action) || 0) + 1);
        this.totalRegrets++;

        const bio = systemCore.modules.get('biochemical');
        if (bio?.applyModulation) {
            bio.applyModulation({
                serotonina: -magnitude * 3,
                cortisol: +magnitude * 2,
                _internal: true, _source: 'RegretSystem',
            });
        }

        const body = systemCore.modules.get('bodySchema');
        if (body) {
            const chest = body.getRegion('chest');
            if (chest) {
                chest.applySensation('weight', magnitude * 0.3);
            }
        }

        const cont = systemCore.modules.get('continuity');
        const significantThreshold = tuning('regretSystem.significantMagnitudeThreshold', 0.6);
        if (cont?.markSignificant && magnitude > significantThreshold) {
            cont.markSignificant({
                type: 'regret',
                description: `Me arrepiento de ${action}`,
                importance: magnitude,
            });
        }

        systemCore.dispatchEvent('regret_registered', regret.toJSON());
        return regret;
    }

    // ============================================================
    // [FIX V5.3] HELPERS DE RESTRICCIÓN
    // ============================================================
    _createRestriction(regret, cause) {
        if (!regret) return;
        if (regret.restriction) return;
        if (this.activeRestrictions.has(regret.action)) return;

        const restriction = {
            action: regret.action,
            reason: regret.reason,
            since: Date.now(),
            weight: regret.magnitude,
            cause,
        };
        regret.addRestriction(restriction);
        this.activeRestrictions.set(regret.action, restriction);
        this.metrics.restrictionsCreated++;

        systemCore.dispatchEvent('regret_restriction_created', restriction);

        systemCore.logSystem(
            `🚫 Restricción creada: no volveré a "${regret.action}" ` +
            `(magnitud ${regret.magnitude.toFixed(2)}, causa ${cause})`,
            'system'
        );
    }

    /**
     * [FIX V5.3] Crea una restricción por defecto sobre el patrón
     * `repetir_<action>`. Se usa cuando un arrepentimiento fuerte no
     * tenía restricción (ej. magnitud 0.5 justo por debajo del threshold
     * antiguo de 0.6).
     */
    _createDefaultRestriction(regret, cause) {
        if (!regret) return;
        if (regret.restriction) return;

        const patternKey = `repetir_${regret.action}`;
        if (this.activeRestrictions.has(patternKey)) return;

        const restriction = {
            action: patternKey,
            sourceAction: regret.action,
            reason: `arrepentimiento fuerte (${regret.reason})`,
            since: Date.now(),
            weight: regret.magnitude,
            cause: cause || 'default_strong',
        };
        regret.addRestriction(restriction);
        this.activeRestrictions.set(patternKey, restriction);
        this.metrics.restrictionsCreated++;
        this.metrics.restrictionsCreatedFromStrongRegret++;

        systemCore.dispatchEvent('regret_restriction_created', restriction);

        systemCore.logSystem(
            `🚫 Restricción por defecto: no repetiré "${regret.action}" ` +
            `(magnitud ${regret.magnitude.toFixed(2)})`,
            'system'
        );
    }

    // ============================================================
    // [FIX V5.3] CHECK ACTION MEJORADO
    // ============================================================
    /**
     * Consulta si una acción está bloqueada por alguna restricción.
     * Ahora hace matching por:
     *   1. Nombre exacto de la restricción
     *   2. Patrón `repetir_<action>`
     *   3. Palabras clave (match parcial con tokens > 4 chars)
     */
    checkAction(action) {
        if (!action) return { allowed: true };
        this.metrics.restrictionsChecked++;

        const enabled = tuning('regretSystem.restrictionCheckEnabled', true);
        if (!enabled) return { allowed: true };

        if (this.activeRestrictions.size === 0) {
            return { allowed: true };
        }

        const actionStr = (
            (action.type || '') + ' ' +
            (action.option || '') + ' ' +
            (action.description || '') + ' ' +
            (action.category || '')
        ).toLowerCase();

        if (actionStr.trim().length === 0) {
            return { allowed: true };
        }

        const actionTokens = actionStr
            .split(/\s+/)
            .filter(t => t.length > 4);

        for (const [key, restriction] of this.activeRestrictions) {
            const keyLower = key.toLowerCase();

            // 1. Match exacto por substring
            if (actionStr.includes(keyLower)) {
                this.metrics.actionsBlockedByRestriction++;
                return {
                    allowed: false,
                    restriction,
                    reason: `me arrepiento de ${restriction.sourceAction || key}`,
                };
            }

            // 2. Match por patrón `repetir_<action>`
            if (keyLower.startsWith('repetir_')) {
                const sourceAction = keyLower.replace('repetir_', '');
                if (actionStr.includes(sourceAction)) {
                    this.metrics.actionsBlockedByRestriction++;
                    return {
                        allowed: false,
                        restriction,
                        reason: `me arrepiento de repetir "${restriction.sourceAction || sourceAction}"`,
                    };
                }
            }

            // 3. Match por palabra clave
            const keyTokens = keyLower
                .split(/[\s_]+/)
                .filter(t => t.length > 4);

            if (keyTokens.length > 0) {
                const matches = keyTokens.filter(t => actionTokens.includes(t));
                if (matches.length >= Math.ceil(keyTokens.length * 0.6)) {
                    this.metrics.actionsBlockedByRestriction++;
                    return {
                        allowed: false,
                        restriction,
                        reason: `me arrepiento de algo parecido a "${key}"`,
                    };
                }
            }
        }

        return { allowed: true };
    }

    update(input, deltaTime) {
        for (const r of this.regrets) {
            r.age(deltaTime);
        }

        if (systemCore.systemTime - this._lastRevisitAt > this._revisitCooldownMs / 1000) {
            this._lastRevisitAt = systemCore.systemTime;
            this._maybeRevisit();
        }

        const totalIntensity = this.regrets.reduce((s, r) => s + r.currentIntensity, 0);
        if (totalIntensity > 3) {
            const emo = systemCore.modules.get('emotional');
            if (emo?.applyModulation) {
                emo.applyModulation({
                    tristeza: +0.05 * deltaTime,
                    culpa: +0.03 * deltaTime,
                    _internal: true,
                });
            }
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _maybeRevisit() {
        const sorted = this.regrets.slice().sort((a, b) => b.currentIntensity - a.currentIntensity);
        if (sorted.length === 0) return;

        const top = sorted[0];
        const minIntensity = tuning('regretSystem.revisitMinIntensity', 0.4);
        if (top.currentIntensity < minIntensity) return;

        const thoughts = [
            `Si pudiera volver atrás, no habría ${top.action}.`,
            `Me sigo arrepintiendo de ${top.action}.`,
            `¿Por qué hice eso? Me pesa.`,
            `${top.action}... no debería haber pasado.`,
        ];
        const templateThought = thoughts[Math.floor(Math.random() * thoughts.length)];

        top.revisit(templateThought);

        const context = {
            regretAction: top.action,
            regretReason: top.reason,
            regretMagnitude: top.magnitude,
            currentIntensity: top.currentIntensity,
            confirmations: top.confirmations,
            revisits: top.revisits,
            ageHours: (Date.now() - top.at) / 3600000,
        };

        systemCore.dispatchEvent('regret_revisited', {
            regret: top.toJSON(),
            thought: templateThought,
            reformulationPending: true,
        });

        const intensity = top.currentIntensity;
        const emotionalTag = 'culpa';
        const consciousnessLevel = systemCore.systemState.consciousnessLevel || 0.5;

        this._revisitReformulationAttempts++;

        systemCore.queuePersistence('regret-thought', async () => {
            let finalText = templateThought;
            let wasReformulated = false;

            const iv = systemCore.modules.get('internalVoice');
            if (iv && iv.config?.enabled) {
                try {
                    const reformulated = await iv.tryReformulate({
                        kind: 'regret_revisit',
                        template: templateThought,
                        context,
                    });
                    if (reformulated && reformulated.trim()) {
                        finalText = reformulated.trim();
                        wasReformulated = true;
                        this._revisitReformulationSuccesses++;
                    }
                } catch (_) {}
            }

            if (wasReformulated) {
                systemCore.dispatchEvent('regret_revisited_reformulated', {
                    regretId: top.id,
                    thought: finalText,
                    original: templateThought,
                });
            }

            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveThought({
                    contenido: finalText, tipo: 'interno',
                    intensidad: intensity,
                    emocion_asociada: emotionalTag,
                    nivel_consciencia: consciousnessLevel,
                    timestamp: Date.now(), sim_time: systemCore.systemTime,
                });
            }
        });
    }

    getActiveRestrictions() {
        return Array.from(this.activeRestrictions.values());
    }

    getTopRegrets(limit = 5) {
        return this.regrets
            .slice()
            .sort((a, b) => b.currentIntensity - a.currentIntensity)
            .slice(0, limit)
            .map(r => r.toJSON());
    }

    getRegretNarrative() {
        if (this.regrets.length === 0) return 'No me arrepiento de nada todavía.';

        const top = this.getTopRegrets(1)[0];
        const parts = [];
        parts.push(`Me arrepiento de ${top.action}.`);
        if (top.restriction) {
            parts.push(`Eso me restringe: no vuelvo a hacerlo así.`);
        }
        if (this.activeRestrictions.size > 1) {
            parts.push(`Tengo ${this.activeRestrictions.size} restricciones activas.`);
        }
        return parts.join(' ');
    }

    applyModulation(mod) { return false; }
    handleSituation(type, intensity) {}
    emergencyProtocol() {}

    reset() {
        this.regrets = [];
        this.byAction.clear();
        this.activeRestrictions.clear();
        this.totalRegrets = 0;
        this.totalReinforcements = 0;
        this._revisitReformulationAttempts = 0;
        this._revisitReformulationSuccesses = 0;
        this.metrics = {
            restrictionsCreated: 0,
            restrictionsCreatedFromStrongRegret: 0,
            restrictionsChecked: 0,
            actionsBlockedByRestriction: 0,
        };
    }

    getState() {
        return {
            totalRegrets: this.totalRegrets,
            activeRegrets: this.regrets.length,
            activeRestrictions: this.activeRestrictions.size,
            totalReinforcements: this.totalReinforcements,
            topRegrets: this.getTopRegrets(3),
            restrictions: this.getActiveRestrictions().slice(0, 5),
            narrative: this.getRegretNarrative(),
            reformulation: {
                attempts: this._revisitReformulationAttempts,
                successes: this._revisitReformulationSuccesses,
            },
            metrics: { ...this.metrics },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allRegrets: this.regrets.slice(-30).map(r => r.toJSON()),
        };
    }
}

systemCore.registerModule('regretSystem', new RegretSystem());
