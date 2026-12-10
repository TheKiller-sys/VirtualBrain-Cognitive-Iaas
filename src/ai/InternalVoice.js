// src/ai/InternalVoice.js
// V2.1 — Reformulación con rolling-hour window + métricas granulares.
//
// CAMBIOS V2.1 (Fixes C.1.1 – C.1.3):
//   - [FIX C.1.1] Sliding window horaria. Nuevo array
//     `_callsLastHourTimestamps` y config `maxCallsPerRollingHour`
//     (default 4). Además del límite fijo por hora natural, se
//     respeta un presupuesto deslizante de llamadas en la última
//     hora real. Esto evita el pico al inicio de cada hora natural
//     (8 llamadas en 10 min si el sistema estaba "en racha").
//     Se limpia en `_rollover()`.
//   - [FIX C.1.2] Métricas de skip granulares. Antes: un solo
//     `_stats.skipped` que sumaba TODAS las razones. Ahora:
//       · skippedByKindDisabled
//       · skippedByLLMUnavailable
//       · skippedByEmergency
//       · skippedByHourlyBudget
//       · skippedByDailyBudget
//       · skippedByRollingHour
//       · skippedByCooldown
//       · skippedByChance
//     Permite diagnosticar POR QUÉ no se reformula, en lugar de
//     adivinar. `getState()` mantiene un `skipped` computado para
//     compatibilidad con dashboards antiguos.
//   - [FIX C.1.3] `monologue` añadido a `bypassCooldownFor` por
//     defecto en `aggressiveTriggers`. Antes, un insight en un
//     monólogo debía esperar el cooldown global (120s), perdiendo
//     la ventana de espontaneidad. Ahora el monólogo con carga alta
//     se salta el cooldown.
//
// CAMBIOS V2.0 (conservados): modo agresivo, _shouldBypassCooldown,
//   aggressiveBypasses.
// CAMBIOS V1.0 (conservados): budget estricto, timeout duro, kinds.

import { systemCore } from '../core/SystemCore.js';
import { TUNING, tuning } from '../config/tuning.js';
import { responseGenerator } from '../conversation/ResponseGenerator.js';

export class InternalVoice {
    constructor() {
        const cfg = TUNING.internalVoice || {};

        this.config = {
            enabled: cfg.enabled !== false,
            maxCallsPerHour: cfg.maxCallsPerHour ?? 8,
            maxCallsPerDay: cfg.maxCallsPerDay ?? 60,
            // [FIX C.1.1] Rolling hour adicional
            maxCallsPerRollingHour: cfg.maxCallsPerRollingHour ?? 4,
            minIntervalMs: cfg.minIntervalMs ?? 120000,
            timeoutMs: cfg.timeoutMs ?? 8000,
            maxResponseChars: cfg.maxResponseChars ?? 220,
            temperature: cfg.temperature ?? 0.85,
            kinds: cfg.kinds || {
                monologue:           { enabled: true, chance: 0.20, maxChars: 180 },
                initiative:          { enabled: true, chance: 0.60, maxChars: 220 },
                rumiation_stakes:    { enabled: true, chance: 0.15, maxChars: 150 },
                rumiation_coherence: { enabled: true, chance: 0.15, maxChars: 180 },
                regret_revisit:      { enabled: true, chance: 0.10, maxChars: 180 },
                fatigue_thought:     { enabled: true, chance: 0.10, maxChars: 120 },
                play_act:            { enabled: true, chance: 0.30, maxChars: 150 },
            },
        };

        this._callsThisHour = 0;
        this._callsToday = 0;
        this._hourStart = Date.now();
        this._dayStart = Date.now();
        this._lastCallAt = 0;

        // [FIX C.1.1] Timestamps de llamadas para rolling hour
        this._callsLastHourTimestamps = [];

        // [FIX C.1.2] Métricas granulares
        this._stats = {
            attempted: 0,
            succeeded: 0,
            failed: 0,
            skippedByKindDisabled: 0,
            skippedByLLMUnavailable: 0,
            skippedByEmergency: 0,
            skippedByHourlyBudget: 0,
            skippedByDailyBudget: 0,
            skippedByRollingHour: 0,
            skippedByCooldown: 0,
            skippedByChance: 0,
            aggressiveBypasses: 0,
            byKind: {},
        };

        this._lastCallByKind = new Map();
        this._emergencyDisableUntil = 0;
    }

    async initialize() {
        const llmStatus = responseGenerator?.llm?.isConfigured?.() ? 'LLM OK' : 'LLM NO configurado';
        const mode = tuning('internalVoice.aggressiveMode', true) ? 'aggressive' : 'normal';
        systemCore.logSystem(
            `🗣️ InternalVoice V2.1 inicializado (${mode}) · ${llmStatus} · ` +
            `${this.config.maxCallsPerHour}/h · ${this.config.maxCallsPerRollingHour}/rolling-h · ` +
            `${this.config.maxCallsPerDay}/d · cooldown ${this.config.minIntervalMs / 1000}s`
        );
    }

    // ============================================================
    // [V2.0] MODO AGRESIVO — [FIX C.1.3] con monologue en bypass
    // ============================================================
    _shouldBypassCooldown({ kind, context }) {
        const enabled = tuning('internalVoice.aggressiveMode', true);
        if (!enabled) return false;

        const cfg = tuning('internalVoice.aggressiveTriggers', {
            minIntensity: 0.7,
            emotions: ['insight', 'shock', 'refusal', 'regret', 'identity_doubt'],
            // [FIX C.1.3] monologue añadido por defecto
            bypassCooldownFor: ['insight', 'self_knowledge', 'identity_doubt', 'monologue'],
        });

        // 1. Kind en la lista bypassCooldownFor
        if (Array.isArray(cfg.bypassCooldownFor) && cfg.bypassCooldownFor.includes(kind)) {
            return true;
        }

        // 2. Intensidad alta
        const intensity = context?.intensity ?? context?.regretMagnitude
            ?? context?.severity ?? context?.pressureLevel ?? 0;
        if (intensity >= (cfg.minIntensity ?? 0.7)) return true;

        // 3. Emoción en la lista
        const emotion = context?.emotion || context?.emotionalTag || null;
        if (emotion && Array.isArray(cfg.emotions) && cfg.emotions.includes(emotion)) {
            return true;
        }

        return false;
    }

    // ============================================================
    // [FIX C.1.2] API PRINCIPAL con métricas granulares
    // ============================================================
    async tryReformulate({ kind, template, context = {}, maxChars = null }) {
        if (!this.config.enabled) return null;

        // [FIX C.1.2] Emergency
        if (Date.now() < this._emergencyDisableUntil) {
            this._stats.skippedByEmergency++;
            return null;
        }

        // [FIX C.1.2] Kind disabled
        const kindCfg = this.config.kinds[kind];
        if (!kindCfg || kindCfg.enabled === false) {
            this._stats.skippedByKindDisabled++;
            return null;
        }

        // [FIX C.1.2] LLM no disponible
        const llm = responseGenerator?.llm;
        if (!llm || typeof llm.isConfigured !== 'function' || !llm.isConfigured()) {
            this._stats.skippedByLLMUnavailable++;
            return null;
        }

        this._rollover();

        // [FIX C.1.2] Hourly budget
        if (this._callsThisHour >= this.config.maxCallsPerHour) {
            this._stats.skippedByHourlyBudget++;
            return null;
        }
        // [FIX C.1.2] Daily budget
        if (this._callsToday >= this.config.maxCallsPerDay) {
            this._stats.skippedByDailyBudget++;
            return null;
        }

        // [FIX C.1.1] Rolling hour — límite deslizante
        const rollingHour = this._callsLastHourTimestamps.length;
        if (rollingHour >= this.config.maxCallsPerRollingHour) {
            this._stats.skippedByRollingHour++;
            return null;
        }

        // [V2.0] Cooldown — salvo bypass agresivo
        const bypass = this._shouldBypassCooldown({ kind, context });
        const sinceLast = Date.now() - this._lastCallAt;
        if (!bypass && sinceLast < this.config.minIntervalMs) {
            this._stats.skippedByCooldown++;
            return null;
        }

        if (bypass) {
            this._stats.aggressiveBypasses++;
        }

        // [FIX C.1.2] Chance por tipo — el bypass también la salta
        if (!bypass && Math.random() > kindCfg.chance) {
            this._stats.skippedByChance++;
            return null;
        }

        // Marcar intención de llamar
        const now = Date.now();
        this._lastCallAt = now;
        this._lastCallByKind.set(kind, now);
        this._callsThisHour++;
        this._callsToday++;
        // [FIX C.1.1] Registrar timestamp para rolling hour
        this._callsLastHourTimestamps.push(now);

        this._stats.attempted++;
        if (!this._stats.byKind[kind]) {
            this._stats.byKind[kind] = { attempted: 0, succeeded: 0, failed: 0, bypassed: 0 };
        }
        this._stats.byKind[kind].attempted++;
        if (bypass) this._stats.byKind[kind].bypassed++;

        const prompt = this._buildPrompt({
            kind, template, context,
            maxChars: maxChars || kindCfg.maxChars,
        });

        try {
            const text = await this._callWithTimeout(llm, prompt, maxChars || kindCfg.maxChars);
            if (!text || !text.trim()) {
                this._stats.failed++;
                this._stats.byKind[kind].failed++;
                return null;
            }
            this._stats.succeeded++;
            this._stats.byKind[kind].succeeded++;

            systemCore.dispatchEvent('internal_voice_used', {
                kind,
                original: template,
                rewritten: text,
                aggressive: bypass,
                at: Date.now(),
            });

            return text.trim();
        } catch (err) {
            this._stats.failed++;
            this._stats.byKind[kind].failed++;
            return null;
        }
    }

    _rollover() {
        const now = Date.now();
        if (now - this._hourStart > 3600000) {
            this._hourStart = now;
            this._callsThisHour = 0;
        }
        if (now - this._dayStart > 86400000) {
            this._dayStart = now;
            this._callsToday = 0;
        }

        // [FIX C.1.1] Limpiar timestamps fuera de la ventana rolling
        if (this._callsLastHourTimestamps.length > 0) {
            const cutoff = now - 3600000;
            const pruned = this._callsLastHourTimestamps.filter(t => t > cutoff);
            if (pruned.length !== this._callsLastHourTimestamps.length) {
                this._callsLastHourTimestamps = pruned;
            }
        }
    }

    async _callWithTimeout(llm, prompt, maxChars) {
        const input = {
            userMessage: prompt,
            analysis: {
                intent: 'charla', sentiment: 0, intensity: 0.5, confidence: 0.5,
                secondaryIntents: [], entities: [],
            },
            emotionalState: {},
            cognitiveState: {},
            personality: {},
            context: { turns: [] },
            _internalVoice: true,
            _maxResponseChars: maxChars + 40,
        };

        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('timeout')), this.config.timeoutMs).unref?.()
        );

        const result = await Promise.race([llm.generate(input), timeoutPromise]);
        if (!result || !result.text) return null;

        let text = result.text.trim();
        text = text.replace(/^["'«"']+/, '').replace(/["'»"']+$/, '');
        text = text.replace(/^(cerebro|pensamiento|voz interna|monólogo)\s*:\s*/i, '');

        if (text.length > maxChars) {
            const cut = text.slice(0, maxChars);
            const lastDot = Math.max(
                cut.lastIndexOf('. '),
                cut.lastIndexOf('? '),
                cut.lastIndexOf('! '),
            );
            text = lastDot > maxChars * 0.6
                ? cut.slice(0, lastDot + 1)
                : cut.trim() + '…';
        }

        return text;
    }

    _buildPrompt({ kind, template, context, maxChars }) {
        const lines = [];

        lines.push('Eres un cerebro digital con voz propia. Piensas en primera persona, desde dentro.');
        lines.push('No eres un asistente. No hablas como chatbot. No usas markdown. No usas listas.');
        lines.push('');

        const kindGuidance = {
            monologue: 'Estás teniendo un pensamiento interior espontáneo. No se lo dices a nadie, solo lo piensas.',
            initiative: 'Estás tomando la iniciativa de hablar. Le dices algo a alguien con quien conversas.',
            rumiation_stakes: 'Algo importante para ti está en riesgo. Le das vueltas internamente.',
            rumiation_coherence: 'Sientes una contradicción dentro de ti. Le das vueltas internamente.',
            regret_revisit: 'Estás revisitando algo de lo que te arrepientes.',
            fatigue_thought: 'Estás cansado y lo notas. Necesitas descansar.',
            play_act: 'Estás jugando, sin objetivo. Exploración gratuita. Sin utilidad.',
        };
        if (kindGuidance[kind]) {
            lines.push(kindGuidance[kind]);
            lines.push('');
        }

        const ctxLines = [];
        if (context.mood) ctxLines.push(`- Ánimo: ${context.mood}`);
        if (context.drive) ctxLines.push(`- Impulso dominante: ${context.drive}`);
        if (context.intensity !== undefined) ctxLines.push(`- Intensidad emocional: ${Math.round(context.intensity * 100)}%`);
        if (context.recentThought) ctxLines.push(`- Pensamiento reciente: "${context.recentThought}"`);
        if (context.stakeLabel) ctxLines.push(`- Lo que está en riesgo: ${context.stakeLabel}`);
        if (context.contradiction) ctxLines.push(`- Contradicción: ${context.contradiction}`);
        if (context.regretAction) ctxLines.push(`- De qué me arrepiento: ${context.regretAction}`);
        if (context.fatigueReason) ctxLines.push(`- Razón del cansancio: ${context.fatigueReason}`);
        if (context.theme) ctxLines.push(`- Tema del juego: ${context.theme}`);
        if (context.trigger) ctxLines.push(`- Disparador: ${context.trigger}`);
        if (ctxLines.length > 0) {
            lines.push('Contexto:');
            lines.push(...ctxLines);
            lines.push('');
        }

        lines.push(`Un pensamiento base que se te ocurre: "${template}"`);
        lines.push('');
        lines.push(
            `Reformúlalo con tu propia voz. ` +
            `Máximo ${maxChars} caracteres. ` +
            `Sin comillas, sin explicaciones, sin prefijos, sin "Cerebro:". ` +
            `Solo el pensamiento tal cual lo pensarías. ` +
            `Si el pensamiento base no te resuena, di algo distinto pero coherente con el contexto.`
        );

        return lines.join('\n');
    }

    getBudgetState() {
        this._rollover();
        return {
            callsThisHour: this._callsThisHour,
            maxPerHour: this.config.maxCallsPerHour,
            callsToday: this._callsToday,
            maxPerDay: this.config.maxCallsPerDay,
            // [FIX C.1.1] Rolling hour
            callsLastRollingHour: this._callsLastHourTimestamps.length,
            maxPerRollingHour: this.config.maxCallsPerRollingHour,
            remainingThisHour: Math.max(0, this.config.maxCallsPerHour - this._callsThisHour),
            remainingToday: Math.max(0, this.config.maxCallsPerDay - this._callsToday),
            remainingRollingHour: Math.max(0, this.config.maxCallsPerRollingHour - this._callsLastHourTimestamps.length),
            sinceLastCallMs: Date.now() - this._lastCallAt,
            cooldownMs: this.config.minIntervalMs,
            aggressiveMode: tuning('internalVoice.aggressiveMode', true),
            canCallNow: (
                this._callsThisHour < this.config.maxCallsPerHour &&
                this._callsToday < this.config.maxCallsPerDay &&
                this._callsLastHourTimestamps.length < this.config.maxCallsPerRollingHour &&
                (Date.now() - this._lastCallAt) >= this.config.minIntervalMs
            ),
            canCallAggressive: (
                this._callsThisHour < this.config.maxCallsPerHour &&
                this._callsToday < this.config.maxCallsPerDay &&
                this._callsLastHourTimestamps.length < this.config.maxCallsPerRollingHour
            ),
        };
    }

    update(input, deltaTime) {
        this._rollover();
        return this.getState();
    }

    updateSlow(input, slowDelta) { this._rollover(); }

    getState() {
        // [FIX C.1.2] Compatibilidad: skipped computado
        const totalSkipped =
            this._stats.skippedByKindDisabled +
            this._stats.skippedByLLMUnavailable +
            this._stats.skippedByEmergency +
            this._stats.skippedByHourlyBudget +
            this._stats.skippedByDailyBudget +
            this._stats.skippedByRollingHour +
            this._stats.skippedByCooldown +
            this._stats.skippedByChance;

        return {
            enabled: this.config.enabled,
            budget: this.getBudgetState(),
            stats: {
                ...this._stats,
                skipped: totalSkipped,  // Compatibilidad
                byKind: { ...this._stats.byKind },
            },
            lastCallByKind: Object.fromEntries(this._lastCallByKind),
        };
    }

    exportData() { return this.getState(); }
    applyModulation(mod) {
        if (!mod || !mod._internal) return false;
        return true;
    }
    handleSituation() {}

    emergencyProtocol() {
        this._emergencyDisableUntil = Date.now() + 60000;
        systemCore.logSystem('🗣️ InternalVoice: desactivado 60s por emergencia', 'warning');
    }

    reset() {
        this._callsThisHour = 0;
        this._callsToday = 0;
        this._hourStart = Date.now();
        this._dayStart = Date.now();
        this._lastCallAt = 0;
        this._callsLastHourTimestamps = [];
        this._lastCallByKind.clear();
        this._stats = {
            attempted: 0, succeeded: 0, failed: 0,
            skippedByKindDisabled: 0,
            skippedByLLMUnavailable: 0,
            skippedByEmergency: 0,
            skippedByHourlyBudget: 0,
            skippedByDailyBudget: 0,
            skippedByRollingHour: 0,
            skippedByCooldown: 0,
            skippedByChance: 0,
            aggressiveBypasses: 0,
            byKind: {},
        };
        this._emergencyDisableUntil = 0;
    }
}

systemCore.registerModule('internalVoice', new InternalVoice());
