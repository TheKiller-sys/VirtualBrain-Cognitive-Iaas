// src/modules/MemoryRevision.js
// V5.0 — MemoryRevision: la memoria se reescribe al recordar.

import { systemCore } from '../core/SystemCore.js';

class MemoryVersion {
    constructor({ content, emotion, importance, at, reason, triggeredBy }) {
        this.content = content;
        this.emotion = emotion;
        this.importance = importance;
        this.at = at || Date.now();
        this.reason = reason || 'unknown';
        this.triggeredBy = triggeredBy || null;
    }

    toJSON() {
        return {
            content: this.content,
            emotion: this.emotion,
            importance: +this.importance.toFixed(3),
            at: this.at,
            reason: this.reason,
            triggeredBy: this.triggeredBy,
        };
    }
}

class RevisableMemory {
    constructor(id, originalContent, metadata = {}) {
        this.id = id;
        this.originalContent = originalContent;
        this.originalEmotion = metadata.emotion || 'neutral';
        this.originalImportance = metadata.importance ?? 0.5;

        this.versions = [new MemoryVersion({
            content: originalContent,
            emotion: this.originalEmotion,
            importance: this.originalImportance,
            reason: 'original',
        })];

        this.revisionCount = 0;
        this.lastRecalledAt = 0;
        this.recallCount = 0;
        this._lastRevisionAt = 0;
        this._revisionCooldownMs = 300000; // no reescribir más de una vez cada 5 min
    }

    get currentVersion() {
        return this.versions[this.versions.length - 1];
    }

    get currentContent() { return this.currentVersion.content; }
    get currentEmotion() { return this.currentVersion.emotion; }
    get currentImportance() { return this.currentVersion.importance; }

    recall(context) {
        this.lastRecalledAt = Date.now();
        this.recallCount++;

        const now = Date.now();
        if (now - this._lastRevisionAt < this._revisionCooldownMs) {
            return { revised: false, version: this.currentVersion };
        }

        // ¿Debe revisarse?
        const revision = this._computeRevision(context);
        if (!revision) return { revised: false, version: this.currentVersion };

        this._lastRevisionAt = now;
        this.revisionCount++;

        const version = new MemoryVersion({
            content: revision.content,
            emotion: revision.emotion,
            importance: revision.importance,
            reason: revision.reason,
            triggeredBy: revision.triggeredBy,
        });

        this.versions.push(version);
        if (this.versions.length > 10) this.versions.shift();

        systemCore.dispatchEvent('memory_revised', {
            id: this.id,
            revisionCount: this.revisionCount,
            newEmotion: version.emotion,
            reason: version.reason,
        });

        return { revised: true, version, change: revision };
    }

    _computeRevision(context) {
        const emo = context.emotional || {};
        const bio = context.biochemical || {};
        const cog = context.cognitive || {};
        const continuity = context.continuity || {};

        const currentEmotion = this._dominantEmotion(emo);
        const currentSentiment = this._sentimentFromEmotion(currentEmotion);
        const originalSentiment = this._sentimentFromEmotion(this.currentEmotion);

        // Revisión 1: cambio de valencia emocional
        if (Math.abs(currentSentiment - originalSentiment) > 0.4) {
            const newEmotion = currentEmotion;
            return {
                content: this._reframeContent(this.currentContent, originalSentiment, currentSentiment),
                emotion: newEmotion,
                importance: Math.min(1, this.currentImportance + 0.05),
                reason: 'cambio_emocional',
                triggeredBy: currentEmotion,
            };
        }

        // Revisión 2: alta carga cognitiva → distorsión
        if ((cog.carga ?? 0) > 80) {
            return {
                content: this.currentContent,
                emotion: currentEmotion !== 'neutral' ? currentEmotion : this.currentEmotion,
                importance: this.currentImportance * 0.9,
                reason: 'sobrecarga_cognitiva',
                triggeredBy: 'carga',
            };
        }

        // Revisión 3: nuevo insight → reinscripción
        if ((cog.insight ?? 0) > 60) {
            return {
                content: this.currentContent,
                emotion: currentEmotion,
                importance: Math.min(1, this.currentImportance + 0.1),
                reason: 'insight_nuevo',
                triggeredBy: 'insight',
            };
        }

        // Revisión 4: cortisol alto → sesgo negativo
        if ((bio.cortisol ?? 20) > 70) {
            return {
                content: this.currentContent,
                emotion: currentEmotion,
                importance: Math.min(1, this.currentImportance + 0.03),
                reason: 'sesgo_negativo',
                triggeredBy: 'cortisol',
            };
        }

        // Revisión 5: días pasados → resignificación
        const daysSinceRevision = (Date.now() - this.currentVersion.at) / 86400000;
        if (daysSinceRevision > 1 && Math.random() < 0.1) {
            return {
                content: this.currentContent,
                emotion: this._softenEmotion(this.currentEmotion),
                importance: this.currentImportance * 0.95,
                reason: 'paso_del_tiempo',
                triggeredBy: 'tiempo',
            };
        }

        return null;
    }

    _reframeContent(content, from, to) {
        // La "misma" memoria pero con distinto tono
        if (to > from) {
            return content; // ya está en tono positivo
        } else if (to < from) {
            return content; // se vuelve más gris
        }
        return content;
    }

    _softenEmotion(emotion) {
        const map = {
            'ira': 'frustracion',
            'miedo': 'cautela',
            'tristeza': 'nostalgia',
            'euforia': 'alegria',
            'ansiedad': 'reflexion',
        };
        return map[emotion] || emotion;
    }

    _dominantEmotion(emo) {
        let dom = 'neutral', max = 0;
        for (const [k, v] of Object.entries(emo)) {
            if (typeof v !== 'number') continue;
            if (['intensidad', 'complejidad', 'regulacion'].includes(k)) continue;
            if (v > max) { max = v; dom = k; }
        }
        return max > 25 ? dom : 'neutral';
    }

    _sentimentFromEmotion(emotion) {
        const map = {
            alegria: 0.8, euforia: 1.0, confianza: 0.5, gratitud: 0.7,
            sorpresa: 0.2, nostalgia: 0.0, neutral: 0.0,
            tristeza: -0.6, miedo: -0.7, ira: -0.8, ansiedad: -0.5,
            culpa: -0.6, frustracion: -0.5,
        };
        return map[emotion] ?? 0;
    }

    toJSON() {
        return {
            id: this.id,
            originalContent: this.originalContent.substring(0, 120),
            originalEmotion: this.originalEmotion,
            currentContent: this.currentContent.substring(0, 120),
            currentEmotion: this.currentEmotion,
            currentImportance: +this.currentImportance.toFixed(3),
            revisionCount: this.revisionCount,
            recallCount: this.recallCount,
            versionsCount: this.versions.length,
            versionHistory: this.versions.map(v => v.toJSON()),
            ageMs: Date.now() - this.versions[0].at,
        };
    }
}

export class MemoryRevision {
    constructor() {
        this.revisableMemories = new Map();
        this.revisionHistory = [];
        this.maxHistory = 500;
        this._lastIngestAt = 0;
        this._ingestIntervalMs = 60000;
        this._lastIngestedMemoryCount = 0;
        this.config = {};
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        systemCore.logSystem('📜 MemoryRevision inicializado — la memoria se reescribe al recordar');
    }

    registerMemory(id, content, metadata = {}) {
        if (!id || !content) return null;
        if (this.revisableMemories.has(id)) return this.revisableMemories.get(id);

        const memory = new RevisableMemory(id, content, metadata);
        this.revisableMemories.set(id, memory);

        if (this.revisableMemories.size > 500) {
            const oldest = Array.from(this.revisableMemories.entries())
                .sort((a, b) => a[1].versions[0].at - b[1].versions[0].at)[0];
            if (oldest) this.revisableMemories.delete(oldest[0]);
        }

        return memory;
    }

    recallMemory(id, context = {}) {
        const memory = this.revisableMemories.get(id);
        if (!memory) return null;

        const ctx = { ...this._buildContext(), ...context };
        const result = memory.recall(ctx);

        this.revisionHistory.push({
            id,
            revised: result.revised,
            at: Date.now(),
            reason: result.change?.reason,
        });
        if (this.revisionHistory.length > this.maxHistory) {
            this.revisionHistory.shift();
        }

        return {
            id,
            content: memory.currentContent,
            emotion: memory.currentEmotion,
            importance: memory.currentImportance,
            revised: result.revised,
            revisionCount: memory.revisionCount,
        };
    }

    _buildContext() {
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};
        const cog = systemCore.modules.get('cognitive')?.getState?.() || {};
        const cont = systemCore.modules.get('continuity')?.getState?.() || {};
        return { biochemical: bio, emotional: emo, cognitive: cog, continuity: cont };
    }

    update(input, deltaTime) {
        // Ingestar memorias del MemorySystem
        if (systemCore.systemTime - this._lastIngestAt > this._ingestIntervalMs / 1000) {
            this._lastIngestAt = systemCore.systemTime;
            this._ingestNewMemories();
        }

        // Revisar memorias recientemente recordadas
        if (Math.random() < 0.02) {
            this._reviseRandomMemory();
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _ingestNewMemories() {
        const mem = systemCore.modules.get('memory');
        if (!mem) return;

        const memories = mem.getRecentMemoriesForNarrative?.(20) || [];
        for (const m of memories) {
            if (!m.contenido) continue;
            const id = `mem_${String(m.contenido).substring(0, 30).replace(/\s+/g, '_')}_${Math.round(m.at || Date.now())}`;
            if (!this.revisableMemories.has(id)) {
                this.registerMemory(id, m.contenido, {
                    emotion: m.emocion || 'neutral',
                    importance: m.importancia || 0.5,
                });
            }
        }
    }

    _reviseRandomMemory() {
        const memories = Array.from(this.revisableMemories.values());
        if (memories.length === 0) return;

        const memory = memories[Math.floor(Math.random() * memories.length)];
        const ctx = this._buildContext();
        const result = memory.recall(ctx);

        if (result.revised) {
            this.revisionHistory.push({
                id: memory.id, revised: true,
                at: Date.now(), reason: result.change?.reason,
            });
            if (this.revisionHistory.length > this.maxHistory) {
                this.revisionHistory.shift();
            }
        }
    }

    getMemoriesWithRevisions(limit = 10) {
        return Array.from(this.revisableMemories.values())
            .filter(m => m.revisionCount > 0)
            .sort((a, b) => b.revisionCount - a.revisionCount)
            .slice(0, limit)
            .map(m => m.toJSON());
    }

    getRecentRevisions(limit = 10) {
        return this.revisionHistory.slice(-limit);
    }

    getRevisionNarrative() {
        const revised = this.getMemoriesWithRevisions(1);
        if (revised.length === 0) return 'Mis recuerdos no han cambiado todavía.';

        const memory = revised[0];
        return `Recuerdo "${memory.currentContent.substring(0, 60)}" de forma distinta a como lo viví. ` +
               `Lo he reescrito ${memory.revisionCount} veces.`;
    }

    applyModulation(mod) { return false; }
    handleSituation(type, intensity) {}
    emergencyProtocol() {}

    reset() {
        this.revisableMemories.clear();
        this.revisionHistory = [];
    }

    getState() {
        return {
            revisableCount: this.revisableMemories.size,
            revisedCount: Array.from(this.revisableMemories.values())
                .filter(m => m.revisionCount > 0).length,
            totalRevisions: this.revisionHistory.filter(r => r.revised).length,
            recentRevisions: this.getRecentRevisions(5),
            narrative: this.getRevisionNarrative(),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            memoriesWithRevisions: this.getMemoriesWithRevisions(20),
        };
    }
}

systemCore.registerModule('memoryRevision', new MemoryRevision());
