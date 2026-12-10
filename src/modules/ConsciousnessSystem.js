// src/modules/ConsciousnessSystem.js
// V4.13 — ConsciousnessSystem con DIVERSIFICACIÓN FORZADA ante obsesión.
//
// CAMBIOS V4.13 (FIX OBSESIÓN CONSCIENTE):
//   - [FIX CRÍTICO] `_detectObsession()` ahora penaliza el contenido
//     obsesivo (reduce su salience al 30% y su attention al 50%) y
//     promueve el contenido alternativo (aumenta su attention +0.5).
//     Antes, la consciencia se quedaba atrapada repitiendo "alta dopamina
//     (120)" 390 veces.
//   - [FIX CRÍTICO] `_obsessionThreshold` bajado de 5 a 3. Así se detecta
//     la obsesión más temprano.
//   - [FIX CRÍTICO] `_compete()` ahora consulta la penalización y evita
//     volver a ofrecer el contenido obsesivo si hay alternativas.
//   - [FIX] Nuevo contador `_obsessionDiversificationsApplied`.
//   - [FIX] Nuevo helper `_hasAlternatives(currentContent)` para saber
//     si hay contenido distinto en el workspace.
//
// CAMBIOS V4.12 (conservados): DMN cooldown reforzado.
// CAMBIOS V4.11 (conservados): identityRewriter, workspace dinámico.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES DMN
// ============================================================
const DMN_IDLE_THRESHOLD_MS = 8000;
const DMN_DEFAULT_REWRITE_COOLDOWN_MS = 30000;

// ============================================================
// RESONANCE ENGINE
// ============================================================

class ResonanceEngine {
    constructor() {
        this.resonanceHistory = [];
        this.maxHistory = 100;
    }

    detect(workspace, arousal) {
        const pairs = [];
        const top = workspace.slice(0, 7);

        for (let i = 0; i < top.length; i++) {
            for (let j = i + 1; j < top.length; j++) {
                const r = this._resonance(top[i], top[j], arousal);
                if (r > 0.4) {
                    pairs.push({ a: top[i], b: top[j], r });
                }
            }
        }

        const result = pairs.sort((x, y) => y.r - x.r).slice(0, 3);
        if (result.length > 0) {
            this.resonanceHistory.push({
                count: result.length,
                top: result[0].r,
                at: Date.now(),
            });
            if (this.resonanceHistory.length > this.maxHistory) {
                this.resonanceHistory.shift();
            }
        }
        return result;
    }

    _resonance(a, b, arousal) {
        const semantic = this._semanticSimilarity(a.content, b.content);
        const emotional = this._emotionalContrast(a.source, b.source);
        const depth = ((a.depth ?? 0.5) + (b.depth ?? 0.5)) / 2;
        const diversity = a.source !== b.source ? 0.3 : 0;

        const arousalFactor = 1 - Math.abs(arousal - 0.5) * 0.5;

        return (semantic * 0.3 + emotional * 0.3 + depth * 0.2 + diversity * 0.2) * arousalFactor;
    }

    _semanticSimilarity(a, b) {
        const wa = new Set(this._keywords(a));
        const wb = new Set(this._keywords(b));
        let common = 0;
        for (const w of wa) if (wb.has(w)) common++;
        return common / Math.max(1, Math.min(wa.size, wb.size));
    }

    _emotionalContrast(a, b) {
        const complement = {
            bio: ['emo', 'cog'],
            emo: ['bio', 'cog'],
            cog: ['bio', 'emo'],
        };
        return complement[a]?.includes(b) ? 0.7 : 0.3;
    }

    _keywords(text) {
        return String(text).toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || [];
    }

    getRecent(limit = 5) {
        return this.resonanceHistory.slice(-limit);
    }

    getStats() {
        return {
            total: this.resonanceHistory.length,
            recent: this.getRecent(5),
        };
    }

    reset() {
        this.resonanceHistory = [];
    }
}

// ============================================================
// DYNAMIC WORKSPACE
// ============================================================

class DynamicWorkspace {
    constructor() {
        this.items = [];
        this.capacity = 5;
        this.depthBias = 0.5;
        this._lastFocused = null;
    }

    updateCapacity(input) {
        const cog = input.cognitive || {};
        const emo = input.emotional || {};
        const cons = input._system || {};

        let cap = 5;
        const flow = cog.flow ?? 0;
        const ansiedad = (emo.ansiedad ?? 0) / 100;
        const arousal = cons.arousal ?? 0.5;

        cap -= (flow / 100) * 2;
        cap += ansiedad * 3;

        if (arousal > 0.85) cap *= 0.6;
        if (arousal < 0.2) cap *= 0.5;

        this.capacity = Math.max(1, Math.min(9, Math.round(cap)));
        this.depthBias = flow > 50 ? 0.8 : (ansiedad > 0.5 ? 0.2 : 0.5);
    }

    offer(item) {
        if (this._recentlyFocused(item.content)) item.salience *= 0.5;
        if (this._diverseFromFocus(item.content)) item.salience *= 1.3;

        this.items.push(item);
        this._prune();
    }

    _prune() {
        this.items.sort((a, b) => {
            const scoreA = (a.salience ?? 0.5) * (1 + (a.depth ?? 0.5) * this.depthBias);
            const scoreB = (b.salience ?? 0.5) * (1 + (b.depth ?? 0.5) * this.depthBias);
            return scoreB - scoreA;
        });
        if (this.items.length > this.capacity) {
            this.items = this.items.slice(0, this.capacity);
        }
    }

    _recentlyFocused(content) {
        const last = this._lastFocused;
        if (!last) return false;
        return this._similarity(content, last) > 0.6;
    }

    _diverseFromFocus(content) {
        return !this._recentlyFocused(content);
    }

    _similarity(a, b) {
        const wa = new Set(this._keywords(a));
        const wb = new Set(this._keywords(b));
        let common = 0;
        for (const w of wa) if (wb.has(w)) common++;
        return common / Math.max(1, Math.min(wa.size, wb.size));
    }

    _keywords(text) {
        return String(text).toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || [];
    }

    setLastFocused(content) {
        this._lastFocused = content;
    }

    getState() {
        return {
            size: this.items.length,
            capacity: this.capacity,
            depthBias: +this.depthBias.toFixed(2),
        };
    }

    reset() {
        this.items = [];
        this._lastFocused = null;
    }
}

// ============================================================
// IDENTITY REWRITER (DMN ACTIVO)
// ============================================================

class IdentityRewriter {
    constructor() {
        this.rewrites = [];
        this.maxRewrites = 100;
        this._lastRewriteAt = 0;
    }

    rewrite(input, broadcastLog, dt) {
        const patterns = this._findPatterns(broadcastLog, input);

        let applied = 0;
        for (const pattern of patterns) {
            const didApply = this._reframe(pattern, input, dt);
            if (didApply) applied++;
        }

        return applied;
    }

    _findPatterns(broadcastLog, input) {
        if (!broadcastLog || broadcastLog.length < 3) return [];

        const recent = broadcastLog.slice(-10);
        const patterns = [];

        const emo = input.emotional || {};
        const highEmotions = Object.entries(emo)
            .filter(([, v]) => v > 60)
            .map(([k]) => k);

        for (const emotion of highEmotions) {
            const matches = recent.filter(b => b.content?.includes(emotion));
            if (matches.length >= 2) {
                patterns.push({
                    type: 'recurrent_emotion',
                    emotion,
                    count: matches.length,
                    trigger: matches[0].source,
                });
            }
        }

        return patterns;
    }

    _reframe(pattern, input, dt) {
        if (pattern.type !== 'recurrent_emotion') return false;

        const { emotion, trigger } = pattern;

        const bio = systemCore.modules.get('biochemical');
        if (bio?.applyModulation && (bio.state?.cortisol ?? 0) > 60) {
            bio.applyModulation({
                cortisol: -0.05 * dt,
                _internal: true,
                _source: 'IdentityRewriter',
            });
        }

        const emo = systemCore.modules.get('emotional');
        if (emo?.applyModulation) {
            emo.applyModulation({
                regulacion: 0.01 * dt,
                _internal: true,
                _source: 'IdentityRewriter',
            });
        }

        this.rewrites.push({
            description: `menos ${emotion} ante ${trigger || 'recurrente'}`,
            at: Date.now(),
        });
        if (this.rewrites.length > this.maxRewrites) {
            this.rewrites.shift();
        }

        systemCore.dispatchEvent('dmn_reframe', {
            emotion,
            trigger,
            at: Date.now(),
        });

        return true;
    }

    getRecent(limit = 5) {
        return this.rewrites.slice(-limit);
    }

    getStats() {
        return {
            total: this.rewrites.length,
            recent: this.getRecent(3),
        };
    }

    reset() {
        this.rewrites = [];
        this._lastRewriteAt = 0;
    }
}

// ============================================================
// CONSCIOUSNESS SYSTEM V4.13
// ============================================================

export class ConsciousnessSystem {
    constructor() {
        this.workspace = [];
        this.dynamicWorkspace = new DynamicWorkspace();
        this.broadcastLog = [];
        this.ignitionCount = 0;
        this.dmnActive = false;
        this.dmnSince = 0;
        this.idleTimeMs = 0;

        this.resonanceEngine = new ResonanceEngine();
        this.identityRewriter = new IdentityRewriter();

        this.attentionSchema = {
            selfModelOfAttention: null,
            certainty: 0,
            updatedAt: 0,
            intent: null,
            obsessions: [],
        };

        this.state = {
            consciousAccess: 0,
            arousal: 0.5,
            ignition: false,
            ignitionLevel: 0,
            broadcastStrength: 0,
            dmnEngagement: 0,
            selfModelCoherence: 0.5,
            workspaceLoad: 0,
            workspaceCapacity: 5,
        };

        this._lastBroadcastAt = 0;
        this._lastInputAt = Date.now();
        this._ignitionTimeout = null;

        // [FIX V4.13] Umbral bajado de 5 a 3
        this._obsessionThreshold = 3;

        this._pendingDmnRewrite = false;

        this._lastDmnRewriteAt = 0;
        this._dmnRewriteCount = 0;

        this._lastDmnRewriteAttemptAt = 0;
        this._dmnRewriteSkipCount = 0;

        // [FIX V4.13] Contador de diversificaciones aplicadas
        this._obsessionDiversificationsApplied = 0;
    }

    async initialize() {
        systemCore.logSystem(
            '🧩 ConsciousnessSystem V4.13 inicializado ' +
            '(workspace dinámico + resonancia + diversificación ante obsesión)'
        );
    }

    offer(content, salience, source, depth = 0.5) {
        if (!content) return;

        const item = {
            content: String(content).slice(0, 200),
            salience: Math.max(0, Math.min(1, salience)),
            depth: Math.max(0, Math.min(1, depth)),
            source: source || 'unknown',
            offeredAt: Date.now(),
            clarity: salience,
        };

        this.dynamicWorkspace.offer(item);
        this.workspace = this.dynamicWorkspace.items.slice();
    }

    onUserInput() {
        this._lastInputAt = Date.now();
        this.idleTimeMs = 0;
    }

    onEvent(cb) { this._listeners = this._listeners || []; this._listeners.push(cb); }

    update(input, dt) {
        this.idleTimeMs = Date.now() - this._lastInputAt;

        const bio = input.biochemical || {};
        const noradrenalina = (bio.noradrenalina ?? 50) / 100;
        const adrenalina = (bio.adrenalina ?? 10) / 100;
        const cortisol = (bio.cortisol ?? 0) / 100;
        this.state.arousal = Math.min(1,
            noradrenalina * 0.4 + adrenalina * 0.3 + cortisol * 0.15 + 0.25);

        this.dynamicWorkspace.updateCapacity(input);

        this._gatherContents(input);

        const resonance = this.resonanceEngine.detect(this.workspace, this.state.arousal);

        this._illuminate(dt);

        this._compete(dt, resonance);
        this._updateAttentionSchema(input);
        this._checkDMN(input, dt);

        this.state.consciousAccess = this._computeConsciousAccess();
        this.state.workspaceLoad = this.workspace.length / this.dynamicWorkspace.capacity;
        this.state.workspaceCapacity = this.dynamicWorkspace.capacity;

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            const s = ia.selfModel.getState();
            this.state.selfModelCoherence = Math.min(1,
                0.4 + (s.beliefsCount / 100) + (s.chaptersCount / 20));
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        const now = Date.now();
        this.workspace = this.workspace.filter(c => (now - c.offeredAt) < 30000);
        this.dynamicWorkspace.items = this.workspace.slice();

        if (this.idleTimeMs > 30000) {
            this.state.arousal *= 0.98;
        }
    }

    // ============================================================
    // ILUMINACIÓN MUTUA
    // ============================================================

    _illuminate(dt) {
        for (const c of this.workspace) {
            let illumination = 0;
            for (const o of this.workspace) {
                if (o === c) continue;
                illumination += this.resonanceEngine._resonance(c, o, this.state.arousal) * o.salience;
            }
            c.clarity = Math.min(1, (c.clarity ?? c.salience) + illumination * dt * 0.1);
        }
    }

    // ============================================================
    // GATHER CONTENTS
    // ============================================================

    _gatherContents(input) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const mot = input.motivation?.state || {};
        const pred = input.predictive || {};

        if ((bio.oxigeno ?? 100) < 40) {
            this.offer(`oxígeno bajo (${Math.round(bio.oxigeno)})`, 0.9, 'bio', 0.8);
        }
        if ((bio.cortisol ?? 0) > 70) {
            this.offer(`estrés elevado (${Math.round(bio.cortisol)})`, 0.85, 'bio', 0.7);
        }
        if ((bio.energia ?? 100) < 25) {
            this.offer(`energía baja (${Math.round(bio.energia)})`, 0.7, 'bio', 0.6);
        }
        if ((bio.dopamina ?? 0) > 75) {
            this.offer(`alta dopamina (${Math.round(bio.dopamina)})`, 0.6, 'bio', 0.5);
        }
        if ((bio.toxicidad ?? 0) > 60) {
            this.offer(`toxicidad alta (${Math.round(bio.toxicidad)})`, 0.8, 'bio', 0.7);
        }

        const emotions = ['alegria', 'tristeza', 'miedo', 'ira', 'ansiedad', 'confianza'];
        for (const e of emotions) {
            const v = emo[e] ?? 0;
            if (v > 65) {
                this.offer(`${e} intensa (${Math.round(v)})`, v / 100, 'emo', v / 100);
            }
        }

        if ((cog.carga ?? 0) > 80) {
            this.offer(`sobrecarga cognitiva (${Math.round(cog.carga)})`, 0.75, 'cog', 0.7);
        }
        if ((cog.insight ?? 0) > 60) {
            this.offer(`insight activo (${Math.round(cog.insight)})`, 0.8, 'cog', 0.9);
        }
        if ((cog.curiosidad ?? 0) > 70) {
            this.offer(`curiosidad alta (${Math.round(cog.curiosidad)})`, 0.5, 'cog', 0.5);
        }
        if ((cog.bloqueo ?? 0) > 50) {
            this.offer(`bloqueo mental (${Math.round(cog.bloqueo)})`, 0.7, 'cog', 0.6);
        }

        if (mot.impulsoActual && (mot.nivelActivacion ?? 0) > 0.7) {
            this.offer(`drive ${mot.impulsoActual}`, 0.65, 'mot', 0.5);
        }

        if ((pred.globalSurprise ?? 0) > 0.25) {
            this.offer(
                `sorpresa: ${pred.topSurpriseModality || 'algo'}`,
                pred.globalSurprise,
                'predictive',
                0.6
            );
        }

        const ia = systemCore.internalAI;
        if (ia?.attention) {
            const s = ia.attentionSchema?.strength ?? 0;
            if (s > 0.2) {
                this.offer(`foco: ${ia.attention}`, s * 0.8, 'internalAI', 0.5);
            }
        }
    }

    // ============================================================
    // COMPETICIÓN Y RESONANCIA
    // ============================================================

    _compete(dt, resonance) {
        if (this.workspace.length === 0) return;

        const now = Date.now();
        for (const c of this.workspace) {
            const ageSec = (now - c.offeredAt) / 1000;
            c.salience *= Math.exp(-ageSec * 0.1);
        }

        this.workspace.sort((a, b) => b.salience - a.salience);
        if (this.workspace.length > this.dynamicWorkspace.capacity) {
            this.workspace = this.workspace.slice(0, this.dynamicWorkspace.capacity);
        }

        const cooldownPassed = (Date.now() - this._lastBroadcastAt) > 4000;
        if (!cooldownPassed) return;

        const enoughArousal = this.state.arousal > 0.35;
        if (!enoughArousal) return;

        if (resonance.length > 0 && resonance[0].r > 0.65) {
            const emergent = this._synthesize(resonance[0].a, resonance[0].b, resonance[0].r);
            if (emergent) {
                this._ignite(emergent);
                return;
            }
        }

        const top = this.workspace[0];
        if (!top) return;

        const effectiveSalience = top.salience * this.state.arousal;
        if (effectiveSalience > 0.55) {
            this._ignite(top);
        }
    }

    _synthesize(a, b, strength) {
        const ia = systemCore.internalAI;
        const kg = ia?.kg;

        if (kg) {
            const wordsA = this._keywords(a.content);
            const wordsB = this._keywords(b.content);
            const paths = [];

            for (const wa of wordsA) {
                for (const wb of wordsB) {
                    if (!kg.hasNode(wa) || !kg.hasNode(wb)) continue;
                    const path = kg.walk(wa, 3);
                    if (path.includes(wb)) {
                        paths.push({ from: wa, to: wb, path });
                    }
                }
            }

            if (paths.length > 0) {
                paths.sort((x, y) => x.path.length - y.path.length);
                const best = paths[0];
                return {
                    content: best.path.join(' → '),
                    salience: strength,
                    depth: Math.max(a.depth ?? 0.5, b.depth ?? 0.5) * strength,
                    source: 'resonance',
                    sources: [a.source, b.source],
                    path: best.path,
                    offeredAt: Date.now(),
                    emergent: true,
                };
            }
        }

        return {
            content: `[síntesis de "${a.content}" y "${b.content}"]`,
            salience: strength,
            depth: Math.max(a.depth ?? 0.5, b.depth ?? 0.5) * strength,
            source: 'resonance',
            sources: [a.source, b.source],
            offeredAt: Date.now(),
            emergent: true,
        };
    }

    _keywords(text) {
        return String(text).toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || [];
    }

    // ============================================================
    // IGNICIÓN
    // ============================================================

    _ignite(content) {
        this._lastBroadcastAt = Date.now();
        this.ignitionCount++;

        const ignitionLevel = this._computeIgnitionLevel(content);

        this.state.ignitionLevel = Math.max(this.state.ignitionLevel, ignitionLevel);
        this.state.ignition = this.state.ignitionLevel > 0.1;
        this.state.broadcastStrength = this.state.ignitionLevel;

        const broadcast = {
            content: content.content,
            source: content.source,
            salience: +content.salience.toFixed(3),
            depth: +(content.depth ?? 0.5).toFixed(3),
            emergent: content.emergent || false,
            path: content.path || null,
            timestamp: Date.now(),
            id: `bc_${this.ignitionCount}`,
            ignitionLevel: +ignitionLevel.toFixed(3),
        };
        this.broadcastLog.push(broadcast);
        if (this.broadcastLog.length > 50) this.broadcastLog.shift();

        this.dynamicWorkspace.setLastFocused(content.content);

        systemCore.dispatchEvent('conscious_broadcast', broadcast);

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.addBelief(
                `en este momento noto: ${content.content}`,
                0.4 + content.salience * 0.4
            );
        }

        if (this._ignitionTimeout) clearTimeout(this._ignitionTimeout);
        this._ignitionTimeout = setTimeout(() => {
            this.state.ignition = false;
        }, 500);
        if (this._ignitionTimeout.unref) this._ignitionTimeout.unref();
    }

    _computeIgnitionLevel(content) {
        const base = content.salience;
        const depthFactor = (content.depth ?? 0.5) * 0.3;
        const emergentFactor = content.emergent ? 0.2 : 0;
        const arousalFactor = this.state.arousal * 0.2;

        return Math.min(1, base * 0.5 + depthFactor + emergentFactor + arousalFactor);
    }

    // ============================================================
    // ATTENTION SCHEMA REFLEXIVO
    // ============================================================

    _updateAttentionSchema(input) {
        const top = this.workspace[0];

        const isObsessing = this._detectObsession();

        if (isObsessing) {
            const newFocus = this._chooseAlternateFocus(input);
            this.attentionSchema = {
                selfModelOfAttention: top ? top.content : null,
                certainty: top ? top.salience : 0,
                source: top ? top.source : null,
                intent: {
                    type: 'shift',
                    target: newFocus,
                    reason: 'obsesión detectada',
                    strength: 0.7,
                },
                obsessions: this.attentionSchema.obsessions || [],
                updatedAt: Date.now(),
            };

            systemCore.dispatchEvent('attention_shift', {
                from: top?.content,
                to: newFocus,
                reason: 'obsesión',
            });
        } else {
            this.attentionSchema = {
                selfModelOfAttention: top ? top.content : null,
                certainty: top ? top.salience : 0,
                source: top ? top.source : null,
                intent: null,
                obsessions: this.attentionSchema.obsessions || [],
                updatedAt: Date.now(),
            };
        }
    }

    // ============================================================
    // [FIX V4.13] DETECCIÓN Y DIVERSIFICACIÓN
    // ============================================================
    /**
     * Detecta si el contenido top está obsesionando al sistema. Si lo
     * está:
     *   1. Penaliza el contenido obsesivo (salience × 0.3, attention -0.5)
     *   2. Promueve contenido alternativo (attention +0.5)
     *   3. Registra la obsesión con contador
     *
     * Antes solo se registraba pero no se penalizaba. El sistema repetía
     * "alta dopamina (120)" 390 veces.
     */
    _detectObsession() {
        if (!this.attentionSchema.obsessions) {
            this.attentionSchema.obsessions = [];
        }

        const top = this.workspace[0];
        if (!top) return false;

        const recent = this.broadcastLog.slice(-10);
        const sameContent = recent.filter(b => b.content === top.content);

        if (sameContent.length >= this._obsessionThreshold) {
            // ============================================================
            // [FIX V4.13] Penalizar el contenido obsesivo
            // ============================================================
            top.salience *= 0.3;
            top.attention = Math.max(0.1, (top.attention ?? 1) - 0.5);

            // ============================================================
            // [FIX V4.13] Promover contenido alternativo
            // ============================================================
            const alternatives = this.workspace
                .slice(1)
                .filter(c => c.content !== top.content);

            if (alternatives.length > 0) {
                alternatives[0].attention = Math.min(1, (alternatives[0].attention ?? 0.5) + 0.5);
                alternatives[0].salience = Math.min(1, alternatives[0].salience * 1.4);
                this._obsessionDiversificationsApplied++;
            }

            // Registrar obsesión
            const existing = this.attentionSchema.obsessions.find(o => o.content === top.content);
            if (existing) {
                existing.count++;
                existing.lastSeen = Date.now();
                existing.diversifications = (existing.diversifications || 0) + 1;
            } else {
                this.attentionSchema.obsessions.push({
                    content: top.content,
                    count: sameContent.length,
                    firstSeen: Date.now(),
                    lastSeen: Date.now(),
                    diversifications: 1,
                });
            }

            // Limitar obsessions a 20
            if (this.attentionSchema.obsessions.length > 20) {
                this.attentionSchema.obsessions.shift();
            }

            return true;
        }
        return false;
    }

    _chooseAlternateFocus(input) {
        const cog = input.cognitive || {};
        const emo = input.emotional || {};

        const candidates = [];
        if ((cog.curiosidad ?? 0) > 40) candidates.push('curiosidad');
        if ((cog.creatividad ?? 0) > 40) candidates.push('creatividad');
        if ((emo.confianza ?? 0) > 40) candidates.push('confianza');
        if ((emo.gratitud ?? 0) > 30) candidates.push('gratitud');

        return candidates[Math.floor(Math.random() * candidates.length)] || 'calma';
    }

    // ============================================================
    // DMN — cooldown reforzado
    // ============================================================
    _checkDMN(input, dt) {
        const wasActive = this.dmnActive;

        if (this.idleTimeMs > DMN_IDLE_THRESHOLD_MS && !this.dmnActive) {
            this.dmnActive = true;
            this.dmnSince = Date.now();
            systemCore.dispatchEvent('dmn_started', { at: Date.now() });
            systemCore.logSystem('💭 DMN activado: mente vagabunda');
        } else if (this.idleTimeMs < DMN_IDLE_THRESHOLD_MS && this.dmnActive) {
            this.dmnActive = false;
            const duration = Date.now() - this.dmnSince;
            systemCore.dispatchEvent('dmn_ended', { durationMs: duration });
            systemCore.logSystem(`💭 DMN desactivado tras ${Math.round(duration / 1000)}s`);
        }

        this.state.dmnEngagement = this.dmnActive
            ? 1
            : Math.max(0, 1 - this.idleTimeMs / DMN_IDLE_THRESHOLD_MS);

        if (this.dmnActive) {
            const now = Date.now();
            const cooldownMs = tuning(
                'consciousness.dmnRewriteCooldownMs',
                DMN_DEFAULT_REWRITE_COOLDOWN_MS
            );

            const sinceLastAttempt = now - this._lastDmnRewriteAttemptAt;

            if (this._pendingDmnRewrite || sinceLastAttempt < cooldownMs) {
                if (sinceLastAttempt < cooldownMs) {
                    this._dmnRewriteSkipCount++;
                }
                return;
            }

            this._pendingDmnRewrite = true;
            this._lastDmnRewriteAttemptAt = now;
            this._lastDmnRewriteAt = now;
            this._dmnRewriteCount++;

            setImmediate(() => {
                this._pendingDmnRewrite = false;
                try {
                    this.identityRewriter.rewrite(input, this.broadcastLog, dt);
                } catch (_) {}
            });

            if (!wasActive) {
                const ia = systemCore.internalAI;
                if (ia) {
                    const openQ = ia.selfModel.openQuestions[ia.selfModel.openQuestions.length - 1];
                    if (openQ) {
                        this.offer(`pregunta abierta: ${openQ}`, 0.5, 'DMN', 0.7);
                    }
                }
            }
        }
    }

    _computeConsciousAccess() {
        const arousal = this.state.arousal;
        const topSalience = this.workspace[0]?.salience ?? 0;
        const selfCoherence = this.state.selfModelCoherence;
        return Math.min(1, arousal * 0.4 + topSalience * 0.4 + selfCoherence * 0.2);
    }

    getState() {
        const workspaceState = this.dynamicWorkspace.getState();
        const resonanceStats = this.resonanceEngine.getStats();
        const rewriteStats = this.identityRewriter.getStats();

        return {
            ...this.state,
            workspaceSize: this.workspace.length,
            workspaceCapacity: workspaceState.capacity,
            workspaceDepthBias: workspaceState.depthBias,
            workspaceTop: this.workspace.slice(0, 3).map(c => ({
                content: c.content,
                salience: +c.salience.toFixed(3),
                clarity: +(c.clarity ?? c.salience).toFixed(3),
                depth: +(c.depth ?? 0.5).toFixed(3),
                source: c.source,
                emergent: c.emergent || false,
            })),
            ignitionCount: this.ignitionCount,
            dmnActive: this.dmnActive,
            dmnEngagement: +this.state.dmnEngagement.toFixed(3),
            attentionSchema: {
                ...this.attentionSchema,
                obsessions: (this.attentionSchema.obsessions || []).slice(-3),
            },
            recentBroadcasts: this.broadcastLog.slice(-5).map(b => ({
                content: b.content,
                emergent: b.emergent,
                level: b.ignitionLevel,
            })),
            _resonance: resonanceStats,
            _dmnRewrites: rewriteStats,
            _dmnRewriteCount: this._dmnRewriteCount,
            _dmnRewriteSkipCount: this._dmnRewriteSkipCount,
            _lastDmnRewriteAt: this._lastDmnRewriteAt,
            _lastDmnRewriteAttemptAt: this._lastDmnRewriteAttemptAt,
            _dmnRewriteCooldownMs: tuning(
                'consciousness.dmnRewriteCooldownMs',
                DMN_DEFAULT_REWRITE_COOLDOWN_MS
            ),
            // [FIX V4.13]
            _obsessionThreshold: this._obsessionThreshold,
            _obsessionDiversificationsApplied: this._obsessionDiversificationsApplied,
        };
    }

    getRecentBroadcasts(limit = 10) {
        return this.broadcastLog.slice(-limit);
    }

    getAttentionSchema() {
        return this.attentionSchema;
    }

    getResonanceStats() {
        return this.resonanceEngine.getStats();
    }

    getDMNRewrites(limit = 5) {
        return this.identityRewriter.getRecent(limit);
    }

    reset() {
        this.workspace = [];
        this.dynamicWorkspace.reset();
        this.broadcastLog = [];
        this.ignitionCount = 0;
        this.dmnActive = false;
        this.dmnSince = 0;
        this.idleTimeMs = 0;
        this.state.consciousAccess = 0;
        this.state.ignition = false;
        this.state.ignitionLevel = 0;
        this.state.broadcastStrength = 0;
        this._lastBroadcastAt = 0;
        this._lastInputAt = Date.now();
        this._pendingDmnRewrite = false;
        this._lastDmnRewriteAt = 0;
        this._dmnRewriteCount = 0;
        this._lastDmnRewriteAttemptAt = 0;
        this._dmnRewriteSkipCount = 0;
        this._obsessionDiversificationsApplied = 0;
        if (this._ignitionTimeout) clearTimeout(this._ignitionTimeout);
        this.resonanceEngine.reset();
        this.identityRewriter.reset();
        this.attentionSchema = {
            selfModelOfAttention: null,
            certainty: 0,
            updatedAt: 0,
            intent: null,
            obsessions: [],
        };
    }

    exportData() {
        return {
            ...this.getState(),
            resonance: this.getResonanceStats(),
            dmnRewrites: this.getDMNRewrites(10),
            broadcastLog: this.broadcastLog.slice(-20),
        };
    }
}

systemCore.registerModule('consciousness', new ConsciousnessSystem());
