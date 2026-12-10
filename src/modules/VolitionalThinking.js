// src/modules/VolitionalThinking.js
// V1.0 — Volición de pensamiento.
// El sistema DECIDE qué pensar, no solo reacciona.
// Combina InitiativeSystem + Motivation + Predictive + SAL + Emotional.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const VOLITION_PROB = 0.8;              // 80% volitivo, 20% reactivo
const MIN_INTERVAL_MS = 45000;          // No decidir más seguido que esto
const TOPIC_MEMORY_SIZE = 20;           // Recordar últimos 20 temas

const PRESSURE_TO_TOPIC = Object.freeze({
    curiosity:  'explorar_novedad',
    insight:    'buscar_comprension',
    emotion:    'procesar_emocion',
    loneliness: 'buscar_conexion',
    narrative:  'continuar_historia',
    surprise:   'investigar_sorpresa',
    circadian:  'respetar_ritmo',
});

export class VolitionalThinking {
    constructor() {
        this._lastDecisionAt = 0;
        this._recentTopics = [];
        this._lastChosenTopic = null;
        this._lastChosenReason = null;
        this._lastCandidates = [];

        this.metrics = {
            decisionsMade: 0,
            topicsForced: 0,
            decisionsSkippedEmergency: 0,
            decisionsSkippedInterval: 0,
            reactivePicks: 0,
            volitionalPicks: 0,
            softmaxRolls: 0,
        };

        this._initLog = '🧠 VolitionalThinking listo';
    }

    getState() {
        return {
            lastChosenTopic: this._lastChosenTopic,
            lastChosenReason: this._lastChosenReason,
            lastCandidates: this._lastCandidates.slice(0, 5),
            recentTopics: this._recentTopics.slice(-TOPIC_MEMORY_SIZE),
            metrics: { ...this.metrics },
        };
    }

    update(input, deltaTime) {
        const now = Date.now();

        // Emergency: no decidir
        if (systemCore.systemState?.emergency) {
            this.metrics.decisionsSkippedEmergency++;
            return;
        }

        // Rate limiting
        if (now - this._lastDecisionAt < MIN_INTERVAL_MS) {
            this.metrics.decisionsSkippedInterval++;
            return;
        }

        this._lastDecisionAt = now;
        this._decide();
    }

    updateSlow() {}

    forceTopic(topic) {
        if (!topic || typeof topic !== 'string') return false;
        this.metrics.topicsForced++;
        this._emitIntent(topic, 'forced_by_admin');
        return true;
    }

    // ============================================================
    // DECISIÓN PRINCIPAL
    // ============================================================

    _decide() {
        const dice = Math.random();

        // 20% reactivo: dejar que el pipeline haga lo suyo
        if (dice > VOLITION_PROB) {
            this.metrics.reactivePicks++;
            this._emitIntent(null, 'reactive');
            return;
        }

        // 80% volitivo: elegir tema
        const candidates = this._generateCandidates();
        if (candidates.length === 0) {
            this._emitIntent(null, 'no_candidates');
            return;
        }

        const chosen = this._softmaxSelect(candidates);
        this.metrics.volitionalPicks++;
        this.metrics.decisionsMade++;
        this._lastChosenTopic = chosen.topic;
        this._lastChosenReason = chosen.reason;
        this._lastCandidates = candidates.slice(0, 8);
        this._recentTopics.push(chosen.topic);
        if (this._recentTopics.length > TOPIC_MEMORY_SIZE) {
            this._recentTopics.shift();
        }

        this._emitIntent(chosen.topic, chosen.reason);
    }

    _generateCandidates() {
        const candidates = [];

        // 1. Presiones dominantes
        try {
            const initiative = systemCore.modules.get('initiative');
            const pressures = initiative?.pressures?.pressures || {};
            for (const [key, value] of Object.entries(pressures)) {
                if (value > 0.15 && PRESSURE_TO_TOPIC[key]) {
                    candidates.push({
                        topic: PRESSURE_TO_TOPIC[key],
                        score: value * 1.0,
                        reason: `presion_${key}=${value.toFixed(2)}`,
                    });
                }
            }
        } catch (_) {}

        // 2. Conceptos calientes en SAL
        try {
            const sal = systemCore.modules.get('sal');
            const symbols = sal?.symbols;
            if (symbols && typeof symbols.values === 'function') {
                const arr = [...symbols.values()]
                    .filter(s => (s.strength || 0) > 0.4)
                    .sort((a, b) => (b.strength || 0) - (a.strength || 0))
                    .slice(0, 3);
                for (const s of arr) {
                    candidates.push({
                        topic: `concepto:${s.name || s.id}`,
                        score: (s.strength || 0.5) * 0.7,
                        reason: `sal_hot_${s.name || s.id}`,
                    });
                }
            }
        } catch (_) {}

        // 3. Topics de alto error de predicción
        try {
            const predictive = systemCore.modules.get('predictive');
            const errors = predictive?.errors;
            if (errors && typeof errors.forEach === 'function') {
                const arr = [];
                errors.forEach((err, key) => {
                    if (Math.abs(err) > 0.3) arr.push({ key, err });
                });
                arr.sort((a, b) => Math.abs(b.err) - Math.abs(a.err));
                for (const e of arr.slice(0, 2)) {
                    candidates.push({
                        topic: `analizar:${e.key}`,
                        score: Math.min(1, Math.abs(e.err)) * 0.9,
                        reason: `error_prediccion_${e.key}=${e.err.toFixed(2)}`,
                    });
                }
            }
        } catch (_) {}

        // 4. Emoción alta
        try {
            const emotional = systemCore.modules.get('emotional');
            const state = emotional?.state || emotional?.getState?.() || {};
            const emoKeys = ['ansiedad', 'tristeza', 'alegria', 'ira', 'curiosidad'];
            for (const k of emoKeys) {
                const v = state[k];
                if (typeof v === 'number' && v > 60) {
                    candidates.push({
                        topic: `emocion:${k}`,
                        score: (v / 100) * 0.6,
                        reason: `emocion_alta_${k}=${v.toFixed(0)}`,
                    });
                }
            }
        } catch (_) {}

        // 5. Penalizar repetición
        for (const c of candidates) {
            const repeats = this._recentTopics.filter(t => t === c.topic).length;
            if (repeats > 0) {
                c.score *= Math.pow(0.4, repeats);
                c.reason += ` (repetido x${repeats})`;
            }
        }

        // Filtrar y ordenar
        return candidates
            .filter(c => c.score > 0.1)
            .sort((a, b) => b.score - a.score);
    }

    _softmaxSelect(candidates) {
        this.metrics.softmaxRolls++;
        // Softmax con temperatura: no siempre el mismo
        const temp = 0.3;
        const maxScore = Math.max(...candidates.map(c => c.score));
        const exps = candidates.map(c => Math.exp((c.score - maxScore) / temp));
        const sum = exps.reduce((a, b) => a + b, 0);
        const probs = exps.map(e => e / sum);

        let r = Math.random();
        for (let i = 0; i < probs.length; i++) {
            r -= probs[i];
            if (r <= 0) return candidates[i];
        }
        return candidates[candidates.length - 1];
    }

    _emitIntent(topic, reason) {
        try {
            systemCore.dispatchEvent('thinking_intent', {
                topic,
                reason,
                at: Date.now(),
                candidates: this._lastCandidates.slice(0, 5),
            });
            systemCore.eventBus?.emit?.('thinking_intent', {
                topic,
                reason,
                at: Date.now(),
            });
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn('⚠️ _emitIntent:', err.message);
            }
        }
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

// systemCore.registerModule('volition', new VolitionalThinking());
