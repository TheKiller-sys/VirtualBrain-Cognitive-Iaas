// src/modules/OtherModel.js
// V5.1 — OtherModel con persistencia completa en DB.
//
// CAMBIOS V5.1:
//  - _restoreFromDatabase(): restaura los agentes de yo_otros_agentes.
//  - _persistAgent(agent) y _persistAll() con flush coordinado.
//  - observe() y _updateRelationship() programan persistencia.
//  - reset() limpia también el estado de persistencia.
//
// CAMBIOS V5.0 (conservados): modelo del otro como agente.

import { systemCore } from '../core/SystemCore.js';

class AgentModel {
    constructor(id, name = null) {
        this.id = id;
        this.name = name || id;
        this.firstSeenAt = Date.now();
        this.lastSeenAt = Date.now();
        this.interactions = 0;

        this.inferred = {
            mood: 'neutral',
            moodConfidence: 0.3,
            intent: 'unknown',
            intentConfidence: 0.2,
            engagement: 0.5,
            trustInMe: 0.4,
            myTrustInThem: 0.5,
            consistency: 0.5,
        };

        this.theoryOfMind = {
            beliefs: new Map(),
            desires: new Map(),
            emotions: new Map(),
        };

        this.patterns = {
            topics: new Map(),
            moods: new Map(),
            intents: new Map(),
            times: new Map(),
        };

        this.relationship = {
            depth: 0.1,
            reciprocity: 0.5,
            lastShiftAt: Date.now(),
            shifts: [],
        };

        this.significantMoments = [];
    }

    observe({ intent, sentiment, mood, entities, messageLength, at }) {
        this.interactions++;
        this.lastSeenAt = at || Date.now();

        if (mood) this._updateMood(mood);
        if (intent) this._updateIntent(intent);
        if (sentiment !== undefined) this._updateSentiment(sentiment);
        if (entities) this._updateTopics(entities);

        const hour = new Date().getHours();
        this.patterns.times.set(hour, (this.patterns.times.get(hour) || 0) + 1);

        this._updateEngagement(messageLength);
        this._updateTheoryOfMind({ intent, sentiment, entities });
        this._updateRelationship();
    }

    _updateMood(mood) {
        this.inferred.mood = mood;
        this.inferred.moodConfidence = Math.min(1, this.inferred.moodConfidence + 0.1);
        this.patterns.moods.set(mood, (this.patterns.moods.get(mood) || 0) + 1);
    }

    _updateIntent(intent) {
        this.inferred.intent = intent;
        this.inferred.intentConfidence = Math.min(1, this.inferred.intentConfidence + 0.08);
        this.patterns.intents.set(intent, (this.patterns.intents.get(intent) || 0) + 1);
    }

    _updateSentiment(sentiment) {
        const target = (sentiment + 1) / 2;
        this.inferred.mood = target > 0.6 ? 'positivo' : target < 0.4 ? 'negativo' : 'neutral';
    }

    _updateTopics(entities) {
        for (const e of entities) {
            this.patterns.topics.set(e, (this.patterns.topics.get(e) || 0) + 1);
        }
    }

    _updateEngagement(messageLength) {
        const engagement = Math.min(1, (messageLength || 0) / 200);
        this.inferred.engagement = this.inferred.engagement * 0.85 + engagement * 0.15;
    }

    _updateTheoryOfMind({ intent, sentiment, entities }) {
        if (entities) {
            for (const e of entities) {
                const belief = this.theoryOfMind.beliefs.get(e) || { weight: 0.3, mentions: 0 };
                belief.mentions++;
                belief.weight = Math.min(1, belief.weight + 0.1);
                this.theoryOfMind.beliefs.set(e, belief);
            }
        }
        if (intent === 'solicitud_ayuda') {
            this.theoryOfMind.desires.set('necesita_ayuda',
                (this.theoryOfMind.desires.get('necesita_ayuda') || 0) + 1);
        }
        if (intent === 'expresion_tristeza') {
            this.theoryOfMind.desires.set('quiere_ser_escuchado',
                (this.theoryOfMind.desires.get('quiere_ser_escuchado') || 0) + 1);
        }
        if (intent === 'peticion_escucha') {
            this.theoryOfMind.desires.set('necesita_desahogarse',
                (this.theoryOfMind.desires.get('necesita_desahogarse') || 0) + 1);
        }
        if (sentiment !== undefined) {
            const emotion = sentiment > 0.3 ? 'positivo'
                          : sentiment < -0.3 ? 'negativo' : 'neutral';
            this.theoryOfMind.emotions.set(emotion,
                (this.theoryOfMind.emotions.get(emotion) || 0) + 1);
        }
    }

    _updateRelationship() {
        const depth = Math.min(1,
            Math.log2(this.interactions + 1) / 8 +
            this.inferred.engagement * 0.2);
        if (depth - this.relationship.depth > 0.05) {
            this.relationship.shifts.push({
                from: this.relationship.depth,
                to: depth,
                at: Date.now(),
                reason: 'crecimiento_natural',
            });
            if (this.relationship.shifts.length > 20) this.relationship.shifts.shift();
        }
        this.relationship.depth = depth;
    }

    recordSignificantMoment(moment) {
        this.significantMoments.push({ ...moment, at: Date.now() });
        if (this.significantMoments.length > 50) this.significantMoments.shift();
    }

    getTopTopics(n = 5) {
        return Array.from(this.patterns.topics.entries())
            .sort((a, b) => b[1] - a[1]).slice(0, n)
            .map(([topic, count]) => ({ topic, count }));
    }

    getTopIntents(n = 5) {
        return Array.from(this.patterns.intents.entries())
            .sort((a, b) => b[1] - a[1]).slice(0, n)
            .map(([intent, count]) => ({ intent, count }));
    }

    getMoodProfile() {
        const moods = Array.from(this.patterns.moods.entries()).sort((a, b) => b[1] - a[1]);
        if (moods.length === 0) return { dominant: 'unknown', distribution: {} };
        return { dominant: moods[0][0], distribution: Object.fromEntries(moods) };
    }

    getTheoryOfMindSummary() {
        const beliefs = Array.from(this.theoryOfMind.beliefs.entries())
            .sort((a, b) => b[1].mentions - a[1].mentions).slice(0, 5);
        const desires = Array.from(this.theoryOfMind.desires.entries())
            .sort((a, b) => b[1] - a[1]).slice(0, 5);
        const emotions = Array.from(this.theoryOfMind.emotions.entries())
            .sort((a, b) => b[1] - a[1]).slice(0, 3);
        return { beliefs, desires, emotions };
    }

    // Serialización plana (Map → objeto)
    toJSON() {
        return {
            id: this.id, name: this.name,
            firstSeenAt: this.firstSeenAt, lastSeenAt: this.lastSeenAt,
            interactions: this.interactions,
            inferred: { ...this.inferred },
            relationship: {
                depth: +this.relationship.depth.toFixed(3),
                reciprocity: this.relationship.reciprocity,
                shiftsCount: this.relationship.shifts.length,
                recentShifts: this.relationship.shifts.slice(-3),
            },
            topTopics: this.getTopTopics(),
            topIntents: this.getTopIntents(),
            moodProfile: this.getMoodProfile(),
            theoryOfMind: this.getTheoryOfMindSummary(),
            significantMoments: this.significantMoments.slice(-5),
        };
    }

    // Serialización completa para persistencia (incluye Maps)
    toPersistenceJSON() {
        return {
            id: this.id,
            name: this.name,
            firstSeenAt: this.firstSeenAt,
            lastSeenAt: this.lastSeenAt,
            interactions: this.interactions,
            inferred: { ...this.inferred },
            theoryOfMind: {
                beliefs: Array.from(this.theoryOfMind.beliefs.entries()),
                desires: Array.from(this.theoryOfMind.desires.entries()),
                emotions: Array.from(this.theoryOfMind.emotions.entries()),
            },
            patterns: {
                topics: Array.from(this.patterns.topics.entries()),
                moods: Array.from(this.patterns.moods.entries()),
                intents: Array.from(this.patterns.intents.entries()),
                times: Array.from(this.patterns.times.entries()),
            },
            relationship: {
                depth: this.relationship.depth,
                reciprocity: this.relationship.reciprocity,
                lastShiftAt: this.relationship.lastShiftAt,
                shifts: this.relationship.shifts.slice(-20),
            },
            significantMoments: this.significantMoments.slice(-20),
        };
    }

    // Reconstruir desde persistencia
    static fromPersistenceJSON(data) {
        if (!data || !data.id) return null;
        const agent = new AgentModel(data.id, data.name);
        agent.firstSeenAt = data.firstSeenAt || Date.now();
        agent.lastSeenAt = data.lastSeenAt || Date.now();
        agent.interactions = data.interactions || 0;

        if (data.inferred) agent.inferred = { ...agent.inferred, ...data.inferred };

        if (data.theoryOfMind) {
            agent.theoryOfMind = {
                beliefs: new Map(data.theoryOfMind.beliefs || []),
                desires: new Map(data.theoryOfMind.desires || []),
                emotions: new Map(data.theoryOfMind.emotions || []),
            };
        }

        if (data.patterns) {
            agent.patterns = {
                topics: new Map(data.patterns.topics || []),
                moods: new Map(data.patterns.moods || []),
                intents: new Map(data.patterns.intents || []),
                times: new Map(data.patterns.times || []),
            };
        }

        if (data.relationship) {
            agent.relationship = {
                depth: data.relationship.depth ?? 0.1,
                reciprocity: data.relationship.reciprocity ?? 0.5,
                lastShiftAt: data.relationship.lastShiftAt || Date.now(),
                shifts: data.relationship.shifts || [],
            };
        }

        agent.significantMoments = data.significantMoments || [];
        return agent;
    }
}

export class OtherModel {
    constructor() {
        this.agents = new Map();
        this.currentAgentId = null;
        this._maxAgents = 50;
        this.config = {};

        // Persistencia
        this._dirtyAgents = new Set();
        this._lastFlushAt = 0;
        this._flushIntervalMs = 20000; // 20s
        this._restoredCount = 0;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        // Restaurar desde DB
        await this._restoreFromDatabase();

        systemCore.logSystem(`👥 OtherModel V5.1 inicializado — ${this.agents.size} agentes (${this._restoredCount} restaurados)`);
    }

    async _restoreFromDatabase() {
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.getAgents !== 'function') return;

        try {
            const rows = await systemCore.database.getAgents(this._maxAgents);
            for (const row of rows) {
                try {
                    const agent = AgentModel.fromPersistenceJSON(row);
                    if (agent) {
                        this.agents.set(agent.id, agent);
                        this._restoredCount++;
                    }
                } catch (_) {}
            }
        } catch (err) {
            systemCore.logSystem(`Error restaurando agentes: ${err.message}`, 'warning');
        }
    }

    getOrCreateAgent(id, name = null) {
        if (!id) id = 'default_user';
        if (!this.agents.has(id)) {
            this.agents.set(id, new AgentModel(id, name));
            if (this.agents.size > this._maxAgents) {
                const oldest = Array.from(this.agents.entries())
                    .sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)[0];
                if (oldest) this.agents.delete(oldest[0]);
            }
            systemCore.dispatchEvent('new_agent_observed', { id, name });
        }
        return this.agents.get(id);
    }

    observe(userId, { intent, sentiment, mood, entities, messageLength }) {
        const agent = this.getOrCreateAgent(userId);
        agent.observe({ intent, sentiment, mood, entities, messageLength, at: Date.now() });
        this.currentAgentId = userId;
        this._dirtyAgents.add(agent.id);
        return agent;
    }

    getAgent(userId) {
        return this.agents.get(userId) || null;
    }

    getCurrentAgent() {
        return this.currentAgentId ? this.agents.get(this.currentAgentId) : null;
    }

    differentiateSelfFromOther(userId) {
        const agent = this.getAgent(userId);
        if (!agent) return null;

        const myIdentity = systemCore.modules.get('identityInference')?.getState?.()?.strongestStatements || [];
        const myValues = systemCore.modules.get('coreValues')?.getAllValues?.() || [];

        return {
            theyAre: {
                id: agent.id,
                inferredMood: agent.inferred.mood,
                inferredIntent: agent.inferred.intent,
                topTopics: agent.getTopTopics(3),
                relationshipDepth: agent.relationship.depth,
            },
            iAm: {
                statements: myIdentity.slice(0, 3),
                values: myValues.slice(0, 3).map(v => v.label || v.name),
            },
            difference: [
                'No soy ellos.',
                'Sus creencias no son las mías.',
                'Su dolor no es mi dolor, pero me importa.',
            ],
        };
    }

    recognize(userId) {
        const agent = this.getAgent(userId);
        if (!agent) return null;
        if (agent.interactions < 3) return null;

        const parts = [];
        parts.push(`Reconozco a ${agent.name}.`);
        if (agent.patterns.topics.size > 0) {
            const top = agent.getTopTopics(1)[0];
            if (top) parts.push(`Suele hablar de ${top.topic}.`);
        }
        if (agent.inferred.mood !== 'neutral') {
            parts.push(`Está de ánimo ${agent.inferred.mood}.`);
        }
        if (agent.relationship.depth > 0.4) {
            parts.push(`Nos conocemos desde hace ${agent.interactions} interacciones.`);
        }
        return parts.join(' ');
    }

    update(input, deltaTime) {
        const current = this.getCurrentAgent();
        if (current) {
            const sinceLast = Date.now() - current.lastSeenAt;
            if (sinceLast > 300000) {
                current.inferred.moodConfidence *= 0.99;
                current.inferred.intentConfidence *= 0.99;
            }
        }

        // Flush periódico
        this._maybeFlush();

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _maybeFlush() {
        const now = Date.now();
        if (now - this._lastFlushAt < this._flushIntervalMs) return;
        this._lastFlushAt = now;
        this._persistAll();
    }

    _persistAll() {
        if (this._dirtyAgents.size === 0) return;
        if (!systemCore.database?.isInitialized) return;

        const ids = Array.from(this._dirtyAgents);
        this._dirtyAgents.clear();

        for (const id of ids) {
            const agent = this.agents.get(id);
            if (!agent) continue;
            this._persistAgent(agent);
        }
    }

    async _persistAgent(agent) {
        if (!agent) return;
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.saveAgent !== 'function') return;

        try {
            await systemCore.database.saveAgent(agent.toPersistenceJSON());
        } catch (err) {
            systemCore.logSystem(`Error persistiendo agente ${agent.id}: ${err.message}`, 'warning');
        }
    }

    // Flush forzado (shutdown)
    async forceFlush() {
        if (!systemCore.database?.isInitialized) return { saved: 0 };
        let saved = 0;
        for (const agent of this.agents.values()) {
            try {
                await this._persistAgent(agent);
                saved++;
            } catch (_) {}
        }
        this._dirtyAgents.clear();
        return { saved };
    }

    getOtherNarrative(userId = null) {
        const agent = userId ? this.getAgent(userId) : this.getCurrentAgent();
        if (!agent) return 'No hay otro con quien hablar ahora mismo.';

        const parts = [];
        parts.push(`El otro es ${agent.name}.`);
        parts.push(`Nos hemos hablado ${agent.interactions} veces.`);

        const tom = agent.getTheoryOfMindSummary();
        if (tom.desires.length > 0) parts.push(`Creo que quiere ${tom.desires[0][0]}.`);
        if (tom.emotions.length > 0) parts.push(`Parece estar ${tom.emotions[0][0]}.`);
        return parts.join(' ');
    }

    applyModulation(mod) { return false; }
    handleSituation(type, intensity) {}
    emergencyProtocol() {}

    reset() {
        this.agents.clear();
        this.currentAgentId = null;
        this._dirtyAgents.clear();
        this._lastFlushAt = 0;
        this._restoredCount = 0;
    }

    getState() {
        return {
            totalAgents: this.agents.size,
            currentAgentId: this.currentAgentId,
            currentAgent: this.getCurrentAgent()?.toJSON() || null,
            otherNarrative: this.getOtherNarrative(),
            restoredCount: this._restoredCount,
            dirtyAgents: this._dirtyAgents.size,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allAgents: Array.from(this.agents.values()).map(a => a.toJSON()),
        };
    }
}

systemCore.registerModule('otherModel', new OtherModel());
