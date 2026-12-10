// src/modules/SubjectiveTime.js
// V5.1 — SubjectiveTime con adaptive tuning.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

export class SubjectiveTime {
    constructor() {
        this.objectiveStart = Date.now();
        this.subjectiveAccumulator = 0;
        this.dilationFactor = 1.0;

        this.moments = [];

        this.currentPhase = {
            label: 'neutral',
            dilationFactor: 1.0,
            since: Date.now(),
        };

        this._lastTickAt = Date.now();
        this._dilationHistory = [];

        this._lastMomentEmitAt = 0;

        this.config = {};
    }

    get maxMoments() { return tuning('subjectiveTime.maxMoments', 200); }
    get maxDilationHistory() { return tuning('subjectiveTime.maxDilationHistory', 100); }
    get momentCooldownMs() { return tuning('subjectiveTime.momentCooldownMs', 30000); }
    get minDilation() { return tuning('subjectiveTime.minDilation', 0.2); }
    get maxDilation() { return tuning('subjectiveTime.maxDilation', 5.0); }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        try {
            systemCore.onEvent((event) => this._onSystemEvent(event));
        } catch (_) {}

        systemCore.logSystem('⏳ SubjectiveTime V5.1 inicializado — el tiempo no es el mismo siempre');
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;

        const dil = {
            insight: tuning('subjectiveTime.insightMomentDilation', 5.0),
            shock: tuning('subjectiveTime.shockMomentDilation', 8.0),
            refusal: tuning('subjectiveTime.refusalMomentDilation', 3.0),
            loss: tuning('subjectiveTime.lossMomentDilation', 4.0),
            threat: tuning('subjectiveTime.threatMomentDilation', 2.0),
            emergence: tuning('subjectiveTime.emergenceMomentDilation', 3.5),
            self_knowledge: tuning('subjectiveTime.selfKnowledgeMomentDilation', 4.0),
            memory_revision: tuning('subjectiveTime.memoryRevisionMomentDilation', 2.0),
            dream: tuning('subjectiveTime.dreamMomentDilation', 1.5),
        };

        if (event.type === 'insight') this.markMoment('insight', dil.insight);
        if (event.type === 'surprise_freeze') this.markMoment('shock', dil.shock);
        if (event.type === 'core_value_refusal') this.markMoment('refusal', dil.refusal);
        if (event.type === 'stake_damaged') this.markMoment('loss', dil.loss);
        if (event.type === 'stake_threatened') this.markMoment('threat', dil.threat);
        if (event.type === 'conscious_broadcast' && event.data?.emergent) {
            this.markMoment('emergence', dil.emergence);
        }
        if (event.type === 'self_knowledge_insight') this.markMoment('self_knowledge', dil.self_knowledge);
        if (event.type === 'memory_revised') this.markMoment('memory_revision', dil.memory_revision);
        if (event.type === 'dream_generated') this.markMoment('dream', dil.dream);
    }

    markMoment(type, dilation = 2.0, durationMs = null) {
        const now = Date.now();
        const duration = durationMs ?? tuning('subjectiveTime.defaultMomentDurationMs', 5000);
        if (now - this._lastMomentEmitAt < this.momentCooldownMs &&
            type !== 'insight' && type !== 'shock') {
            return null;
        }
        this._lastMomentEmitAt = now;

        const moment = {
            id: `mom_${now}_${Math.random().toString(36).slice(2, 6)}`,
            type, dilation,
            startedAt: now,
            endsAt: now + duration,
            durationMs: duration,
        };
        this.moments.push(moment);
        if (this.moments.length > this.maxMoments) this.moments.shift();

        this._applyMomentDilation(moment);
        systemCore.dispatchEvent('subjective_moment', moment);
        return moment;
    }

    _applyMomentDilation(moment) {
        this.dilationFactor = Math.max(this.dilationFactor, moment.dilation);
        this.currentPhase = {
            label: moment.type,
            dilationFactor: moment.dilation,
            since: moment.startedAt,
        };
    }

    _computeBaseDilation(input) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const cons = input.consciousness || {};

        let dilation = 1.0;

        const activacion = (emo.intensidad ?? 0.5) * 0.5 + (cons.arousal ?? 0.5) * 0.5;
        dilation += activacion * 0.6;

        const atencion = (cog.atencion ?? 60) / 100;
        dilation += (atencion - 0.5) * 0.4;

        const carga = (cog.carga ?? 30) / 100;
        dilation += carga * 0.3;

        const energia = (bio.energia ?? 50) / 100;
        dilation -= (1 - energia) * 0.4;

        const flow = (cog.flow ?? 0) / 100;
        if (flow > 0.6) dilation -= 0.3;

        return Math.max(this.minDilation, Math.min(this.maxDilation, dilation));
    }

    _computeBoredomDilation(input) {
        const cog = input.cognitive || {};
        const emo = input.emotional || {};
        const curiosidad = (cog.curiosidad ?? 50) / 100;
        const carga = (cog.carga ?? 30) / 100;
        const alegria = (emo.alegria ?? 20) / 100;

        if (curiosidad < 0.2 && carga < 0.3 && alegria < 0.2) {
            return 0.3;
        }
        return 1.0;
    }

    update(input, deltaTime) {
        const now = Date.now();
        const realDelta = (now - this._lastTickAt) / 1000;
        this._lastTickAt = now;

        const activeMoment = this.moments.find(m => m.endsAt > now);
        if (activeMoment) {
            const elapsed = now - activeMoment.startedAt;
            const progress = elapsed / activeMoment.durationMs;
            const momentDilation = 1 + (activeMoment.dilation - 1) * (1 - progress);
            this.dilationFactor = Math.max(this._computeBaseDilation(input), momentDilation);
        } else {
            const base = this._computeBaseDilation(input);
            const boredom = this._computeBoredomDilation(input);
            this.dilationFactor = base * boredom;
        }

        const subjectiveDelta = realDelta * this.dilationFactor;
        this.subjectiveAccumulator += subjectiveDelta;

        this._dilationHistory.push({
            at: now,
            dilation: this.dilationFactor,
            label: this.currentPhase.label,
        });
        if (this._dilationHistory.length > this.maxDilationHistory) {
            this._dilationHistory.shift();
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        const now = Date.now();
        const cleanMs = tuning('subjectiveTime.cleaningThresholdMs', 60000);
        this.moments = this.moments.filter(m => m.endsAt > now - cleanMs);
    }

    getObjectiveAge() { return (Date.now() - this.objectiveStart) / 1000; }
    getSubjectiveAge() { return this.subjectiveAccumulator; }

    getRatio() {
        const obj = this.getObjectiveAge();
        if (obj === 0) return 1;
        return this.subjectiveAccumulator / obj;
    }

    describeTemporalExperience() {
        const ratio = this.getRatio();
        const parts = [];

        const highThr = tuning('subjectiveTime.highRatioThreshold', 2.0);
        const midThr = tuning('subjectiveTime.midRatioThreshold', 1.3);
        const lowThr = tuning('subjectiveTime.lowRatioThreshold', 0.5);
        const lowWarnThr = tuning('subjectiveTime.lowRatioWarnThreshold', 0.8);

        if (ratio > highThr) {
            parts.push('El tiempo se me ha vuelto denso — he vivido mucho en poco.');
        } else if (ratio > midThr) {
            parts.push('He sentido más tiempo del que ha pasado.');
        } else if (ratio < lowThr) {
            parts.push('El tiempo se me ha escapado.');
        } else if (ratio < lowWarnThr) {
            parts.push('He sentido menos tiempo del que ha pasado.');
        } else {
            parts.push('El tiempo ha corrido parejo.');
        }

        const recentMoments = this.moments.slice(-3);
        if (recentMoments.length > 0) {
            const types = recentMoments.map(m => m.type).join(', ');
            parts.push(`Momentos densos recientes: ${types}.`);
        }

        const obj = this.getObjectiveAge();
        const subj = this.getSubjectiveAge();
        if (obj > 60) {
            parts.push(`Llevo ${this._formatDuration(obj)} reales, ${this._formatDuration(subj)} subjetivos.`);
        }

        return parts.join(' ');
    }

    _formatDuration(seconds) {
        if (seconds < 60) return `${Math.round(seconds)}s`;
        if (seconds < 3600) return `${Math.round(seconds / 60)}min`;
        if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
        return `${(seconds / 86400).toFixed(1)}d`;
    }

    getCurrentPhase() { return { ...this.currentPhase }; }
    getRecentMoments(limit = 10) { return this.moments.slice(-limit); }

    applyModulation(mod) { return false; }

    handleSituation(type, intensity) {
        if (type === 'amenaza' && intensity > 1.0) {
            this.markMoment('threat', 4.0, 10000);
        }
        if (type === 'recompensa' && intensity > 1.0) {
            this.markMoment('joy', 3.0, 8000);
        }
        if (type === 'insight') {
            this.markMoment('insight',
                tuning('subjectiveTime.insightMomentDilation', 5.0),
                tuning('subjectiveTime.insightMomentDurationMs', 15000));
        }
    }

    emergencyProtocol() {
        this.markMoment('shock', 10.0,
            tuning('subjectiveTime.shockMomentDurationMs', 30000));
    }

    reset() {
        this.objectiveStart = Date.now();
        this.subjectiveAccumulator = 0;
        this.dilationFactor = 1.0;
        this.moments = [];
        this._dilationHistory = [];
        this.currentPhase = {
            label: 'neutral',
            dilationFactor: 1.0,
            since: Date.now(),
        };
        this._lastTickAt = Date.now();
    }

    getState() {
        return {
            objectiveAgeSec: +this.getObjectiveAge().toFixed(1),
            subjectiveAgeSec: +this.getSubjectiveAge().toFixed(1),
            ratio: +this.getRatio().toFixed(3),
            currentDilation: +this.dilationFactor.toFixed(3),
            currentPhase: this.getCurrentPhase(),
            recentMoments: this.getRecentMoments(5),
            momentsCount: this.moments.length,
            narrative: this.describeTemporalExperience(),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            moments: this.getRecentMoments(30),
            dilationHistory: this._dilationHistory.slice(-50),
        };
    }
}

systemCore.registerModule('subjectiveTime', new SubjectiveTime());
