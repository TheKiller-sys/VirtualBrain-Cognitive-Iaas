// src/modules/EnvironmentSystem.js
// V4.10 — EnvironmentSystem con CLAMP DURO de oxígeno.
//
// CAMBIOS V4.10 (FIX OXÍGENO > 100):
//   - [FIX CRÍTICO] Nuevo `_applyHardStateClamps()` que fuerza
//     oxigeno, calidadAire, luz, estabilidad, recursos, previsibilidad,
//     ruido, vibracion a [0, 100] SIEMPRE. Antes oxigeno podía llegar
//     a 109.93 por acumulación de recompensas/pattern effects.
//   - [FIX CRÍTICO] `applyNaturalChanges()` ahora clampea oxigeno
//     explícitamente a [0, 100].
//   - [FIX CRÍTICO] `_clampState()` reforzado: añadido oxigeno a 100
//     como máximo absoluto.
//   - [FIX] `_hardClampCounts` para diagnóstico.
//
// CAMBIOS V4.9 (conservados): SystemMirror, Traces, Mode, LongTermEvents.

import { systemCore } from '../core/SystemCore.js';

// ============================================================
// SYSTEM MIRROR (sin cambios)
// ============================================================
class SystemMirror {
    constructor() {
        this.reflection = {};
        this.history = [];
        this.maxHistory = 100;
    }

    reflect(input) {
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const bio = input.biochemical || {};
        const mot = input.motor || {};

        this.reflection = {
            ruido: (emo.ansiedad ?? 0) + (emo.miedo ?? 0),
            vibracion: (emo.ira ?? 0) + (emo.euforia ?? 0),
            luz: (cog.atencion ?? 50) / 2,
            previsibilidad: (cog.monitoreo ?? 50) / 2,
            temperatura: 20 + ((bio.cortisol ?? 0) - 30) * 0.05,
            oxigeno: (bio.oxigeno ?? 50) * 0.3,
            recursos: 50 + ((mot.fuerza ?? 50) - 50) * 0.5,
        };

        this.history.push({ ...this.reflection, at: Date.now() });
        if (this.history.length > this.maxHistory) this.history.shift();
    }

    apply(env, dt) {
        const weight = 0.01;
        for (const [field, value] of Object.entries(this.reflection)) {
            if (env.state[field] === undefined) continue;
            const target = value;
            const current = env.state[field];
            env.state[field] = current + (target - current) * weight * dt;
        }
    }

    reset() {
        this.reflection = {};
        this.history = [];
    }

    getState() {
        return {
            reflection: { ...this.reflection },
            samples: this.history.length,
        };
    }
}

// ============================================================
// ENVIRONMENTAL TRACES (sin cambios)
// ============================================================
class EnvironmentalTraces {
    constructor() {
        this.traces = [];
        this.maxTraces = 100;
    }

    leave(source, type, intensity, duration = 60000) {
        const trace = {
            id: `trace_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            source,
            type,
            intensity: Math.max(0, Math.min(1, intensity)),
            createdAt: Date.now(),
            expiresAt: Date.now() + duration,
            effects: this._effectsFor(type, intensity),
        };
        this.traces.push(trace);
        if (this.traces.length > this.maxTraces) {
            this.traces.shift();
        }
        return trace;
    }

    apply(env, dt) {
        const now = Date.now();
        this.traces = this.traces.filter(t => t.expiresAt > now);

        for (const trace of this.traces) {
            const age = (now - trace.createdAt) / Math.max(1, trace.expiresAt - trace.createdAt);
            const decay = Math.max(0, 1 - age);
            for (const [field, delta] of Object.entries(trace.effects)) {
                if (env.state[field] !== undefined && typeof env.state[field] === 'number') {
                    env.state[field] = Math.max(0, Math.min(100,
                        env.state[field] + delta * decay * dt));
                }
            }
        }
    }

    _effectsFor(type, intensity) {
        const effects = {
            'panic': { ruido: +5, vibracion: +3, estabilidad: -2 },
            'calm': { ruido: -3, estabilidad: +2, previsibilidad: +1 },
            'joy': { luz: +2, recompensas: +3, estabilidad: +1 },
            'sorrow': { luz: -1, estabilidad: -1, recursos: -1 },
            'insight': { complejidad: -5, previsibilidad: +3, luz: +2 },
            'confusion': { complejidad: +5, previsibilidad: -3, ruido: +2 },
            'movement': { vibracion: +2, ruido: +1 },
            'stillness': { vibracion: -2, ruido: -1, estabilidad: +1 },
        };
        const base = effects[type] || {};
        const scaled = {};
        for (const [k, v] of Object.entries(base)) {
            scaled[k] = v * intensity;
        }
        return scaled;
    }

    getActive(limit = 20) {
        const now = Date.now();
        return this.traces
            .filter(t => t.expiresAt > now)
            .slice(-limit)
            .map(t => ({
                id: t.id,
                source: t.source,
                type: t.type,
                intensity: t.intensity,
                remainingMs: t.expiresAt - now,
            }));
    }

    getStats() {
        const now = Date.now();
        const active = this.traces.filter(t => t.expiresAt > now);
        const byType = {};
        for (const t of active) {
            byType[t.type] = (byType[t.type] || 0) + 1;
        }
        return {
            active: active.length,
            byType,
        };
    }

    reset() {
        this.traces = [];
    }
}

// ============================================================
// ENVIRONMENTAL MODE (sin cambios)
// ============================================================
class EnvironmentalMode {
    constructor() {
        this.mode = 'neutral';
        this.history = [];
        this._lastChangeAt = 0;
        this._changeCooldownMs = 30000;
    }

    evaluate(input) {
        const now = Date.now();
        if (now - this._lastChangeAt < this._changeCooldownMs) return;

        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};

        const estres = ((bio.cortisol ?? 0) + (emo.ansiedad ?? 0)) / 200;
        const calma = ((emo.confianza ?? 0) + (emo.aceptacion ?? 0)) / 200;
        const energia = (bio.energia ?? 50) / 100;
        const insight = (cog.insight ?? 0) / 100;

        let newMode = this.mode;

        if (insight > 0.7 && calma > 0.5) {
            newMode = 'revelatory';
        } else if (estres > 0.7) {
            newMode = 'hostile';
        } else if (calma > 0.7) {
            newMode = 'nurturing';
        } else if (energia < 0.2) {
            newMode = 'withdrawn';
        } else {
            newMode = 'neutral';
        }

        if (newMode !== this.mode) {
            this._transitionTo(newMode);
        }
    }

    _transitionTo(newMode) {
        const old = this.mode;
        this.mode = newMode;
        this._lastChangeAt = Date.now();
        this.history.push({ from: old, to: newMode, at: Date.now() });
        if (this.history.length > 50) this.history.shift();

        systemCore.dispatchEvent('environment_mode_changed', {
            from: old,
            to: newMode,
            at: Date.now(),
        });
    }

    applyTo(env, dt) {
        const effects = {
            hostile: {
                peligro: +10,
                estabilidad: -10,
                toxinas: +5,
            },
            nurturing: {
                peligro: -10,
                estabilidad: +10,
                recursos: +10,
                oxigeno: +5,
            },
            revelatory: {
                previsibilidad: +15,
                complejidad: -10,
                luz: +10,
            },
            withdrawn: {
                luz: -15,
                estabilidad: -5,
                actividadSocial: -20,
            },
            neutral: {},
        };
        const eff = effects[this.mode] || {};
        for (const [k, v] of Object.entries(eff)) {
            if (env.state[k] !== undefined) {
                env.state[k] = Math.max(0, Math.min(100,
                    env.state[k] + v * dt * 0.05));
            }
        }
    }

    getState() {
        return {
            mode: this.mode,
            recentChanges: this.history.slice(-3),
        };
    }

    reset() {
        this.mode = 'neutral';
        this.history = [];
        this._lastChangeAt = 0;
    }
}

// ============================================================
// LONG TERM EVENTS (sin cambios)
// ============================================================
class LongTermEvents {
    constructor() {
        this.events = [];
        this.maxEvents = 5000;
        this.cachedSummary = null;
        this._lastSummaryAt = 0;
    }

    push(event) {
        const last = this.events[this.events.length - 1];
        if (last && last.texto === event.texto && (event.timestamp - last.timestamp) < 5000) {
            last.count = (last.count || 1) + 1;
            last.lastSeen = event.timestamp;
            return;
        }

        this.events.push({
            ...event,
            count: 1,
        });

        if (this.events.length > this.maxEvents) {
            this.events.sort((a, b) => {
                const scoreA = (a.severidad || 0) * 1000 + (a.timestamp || 0) / 1e10;
                const scoreB = (b.severidad || 0) * 1000 + (b.timestamp || 0) / 1e10;
                return scoreB - scoreA;
            });
            this.events = this.events.slice(0, Math.floor(this.maxEvents * 0.8));
        }

        this._lastSummaryAt = 0;
    }

    getRecent(limit = 20) {
        return this.events.slice(-limit);
    }

    getBySeverity(minSeveridad, limit = 20) {
        return this.events
            .filter(e => (e.severidad || 0) >= minSeveridad)
            .slice(-limit);
    }

    getEnvironmentalMemory() {
        const now = Date.now();
        if (this.cachedSummary && now - this._lastSummaryAt < 60000) {
            return this.cachedSummary;
        }

        if (this.events.length === 0) return null;

        const byText = new Map();
        for (const e of this.events) {
            const key = e.texto || 'unknown';
            const existing = byText.get(key) || {
                count: 0,
                totalSeveridad: 0,
                firstSeen: e.timestamp,
                lastSeen: e.timestamp,
            };
            existing.count += e.count || 1;
            existing.totalSeveridad += (e.severidad || 0) * (e.count || 1);
            existing.lastSeen = Math.max(existing.lastSeen, e.timestamp);
            byText.set(key, existing);
        }

        const top = Array.from(byText.entries())
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, 5)
            .map(([texto, data]) => ({
                texto,
                frecuencia: data.count,
                severidadPromedio: data.totalSeveridad / data.count,
                primeraVez: data.firstSeen,
                ultimaVez: data.lastSeen,
            }));

        this.cachedSummary = {
            totalEventos: this.events.length,
            tiposDistintos: byText.size,
            top,
            at: now,
        };
        this._lastSummaryAt = now;
        return this.cachedSummary;
    }

    reset() {
        this.events = [];
        this.cachedSummary = null;
    }
}

// ============================================================
// ENVIRONMENT SYSTEM V4.10
// ============================================================
export class EnvironmentSystem {
    constructor() {
        this.state = {};
        this.config = {};
        this.eventListeners = [];
        this.environmentalPatterns = [];
        this.lastUpdateTime = 0;
        this.environmentHistory = [];
        this.currentPattern = null;

        this._pendingEvents = [];
        this._eventCounter = 0;

        this._lastHistoryAt = -Infinity;
        this._historyIntervalSec = 5;

        this.mirror = new SystemMirror();
        this.traces = new EnvironmentalTraces();
        this.mode = new EnvironmentalMode();
        this.longTermEvents = new LongTermEvents();

        this._tracesEnabled = true;

        // [FIX V4.10]
        this._hardClampCounts = {
            oxigeno: 0,
            luz: 0,
            estabilidad: 0,
            recursos: 0,
            previsibilidad: 0,
            total: 0,
        };
    }

    async initialize(characterConfig) {
        this.config = characterConfig || { genotipo: 'humano' };
        this.initializeState();
        this.setupEnvironmentalPatterns();
        systemCore.logSystem('Sistema de entorno V4.10 inicializado (clamps duros activos)');
    }

    initializeState() {
        this.state = {
            oxigeno: 80,
            toxinas: 10,
            temperatura: 22,
            peligro: 10,
            recompensas: 10,
            humedad: 50,
            presion: 1013,
            luz: 80,
            ruido: 20,
            vibracion: 5,
            calidadAire: 85,
            actividadSocial: 10,
            recursos: 50,
            estabilidad: 80,
            previsibilidad: 70,
            viento: 15,
            lluvia: 0,
            nubosidad: 30,
            eventos: [],
        };
        this.environmentHistory = [];
        this.currentPattern = null;
        this._pendingEvents = [];
        this._eventCounter = 0;
        this.lastUpdateTime = systemCore.systemTime;
        this._lastHistoryAt = -Infinity;
        // [FIX V4.10]
        this._hardClampCounts = {
            oxigeno: 0,
            luz: 0,
            estabilidad: 0,
            recursos: 0,
            previsibilidad: 0,
            total: 0,
        };
    }

    setupEnvironmentalPatterns() {
        this.environmentalPatterns = [
            {
                name: 'día_tranquilo',
                duration: 300,
                effect: (s, dt) => {
                    s.peligro = Math.max(0, s.peligro - 0.3 * dt);
                    s.estabilidad = Math.min(100, s.estabilidad + 0.4 * dt);
                    s.recursos = Math.min(100, s.recursos + 0.2 * dt);
                },
                eventText: 'El ambiente se ha calmado'
            },
            {
                name: 'tormenta',
                duration: 120,
                effect: (s, dt) => {
                    s.peligro = Math.min(100, s.peligro + 0.4 * dt);
                    s.viento = Math.min(100, s.viento + 0.6 * dt);
                    s.lluvia = Math.min(100, s.lluvia + 0.8 * dt);
                    s.temperatura = Math.max(-10, s.temperatura - 0.08 * dt);
                    s.estabilidad = Math.max(0, s.estabilidad - 0.5 * dt);
                },
                eventText: 'Tormenta severa detectada'
            },
            {
                name: 'paraíso',
                duration: 200,
                effect: (s, dt) => {
                    s.oxigeno = Math.min(100, s.oxigeno + 0.5 * dt);
                    s.temperatura += (24 - s.temperatura) * 0.02 * dt;
                    s.peligro = Math.max(0, s.peligro - 0.6 * dt);
                    s.recompensas = Math.min(100, s.recompensas + 0.5 * dt);
                    s.estabilidad = Math.min(100, s.estabilidad + 0.5 * dt);
                },
                eventText: 'Entorno idílico: condiciones óptimas'
            },
            {
                name: 'territorio_hostil',
                duration: 180,
                effect: (s, dt) => {
                    s.toxinas = Math.min(100, s.toxinas + 0.5 * dt);
                    s.peligro = Math.min(100, s.peligro + 0.5 * dt);
                    s.recursos = Math.max(0, s.recursos - 0.3 * dt);
                    s.calidadAire = Math.max(0, s.calidadAire - 0.4 * dt);
                },
                eventText: 'Territorio hostil: toxinas y peligro en aumento'
            },
            {
                name: 'amanecer',
                duration: 90,
                effect: (s, dt) => {
                    s.luz = Math.min(100, s.luz + 1.0 * dt);
                    s.temperatura += 0.05 * dt;
                    s.peligro = Math.max(0, s.peligro - 0.2 * dt);
                },
                eventText: 'Amanecer: la luz comienza a aumentar'
            },
            {
                name: 'anochecer',
                duration: 90,
                effect: (s, dt) => {
                    s.luz = Math.max(0, s.luz - 1.0 * dt);
                    s.temperatura -= 0.05 * dt;
                    s.peligro = Math.min(100, s.peligro + 0.2 * dt);
                },
                eventText: 'Anochecer: la luz disminuye y el peligro aumenta'
            }
        ];
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'environment', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); }
            catch (err) { console.error('❌ env listener:', err); }
        }
    }

    _pushEvent(texto, severidad = 0) {
        const now = Date.now();
        const ev = { texto, severidad, timestamp: now };

        this.state.eventos.push(ev);
        if (this.state.eventos.length > 30) this.state.eventos.shift();

        this._pendingEvents.push(ev);
        if (this._pendingEvents.length > 100) this._pendingEvents.shift();

        this.longTermEvents.push(ev);

        this._eventCounter++;

        if (severidad >= 0.8) {
            this.emitEvent('critical', { type: 'environment_critical', severity: severidad, texto });
        } else if (severidad >= 0.5) {
            this.emitEvent('warning', { type: 'environment_warning', severity: severidad, texto });
        }
    }

    update(input, deltaTime) {
        this.lastUpdateTime = systemCore.systemTime;

        this.mirror.reflect(input);
        this.mirror.apply(this, deltaTime);

        if (this._tracesEnabled) {
            this.traces.apply(this, deltaTime);
        }

        this.applyNaturalChanges(deltaTime);
        this.processEnvironmentalPatterns(deltaTime);

        this.mode.evaluate(input);
        this.mode.applyTo(this, deltaTime);

        // [FIX V4.10] Clamp duro AL FINAL, después de todo lo demás
        this._applyHardStateClamps();

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        if (!this.currentPattern && Math.random() < 0.03 * slowDelta) {
            this._startRandomPattern();
        }
        if (this.lastUpdateTime - this._lastHistoryAt >= this._historyIntervalSec) {
            this._lastHistoryAt = this.lastUpdateTime;
            this.recordHistory();
        }
    }

    // ============================================================
    // [FIX V4.10] CLAMP DURO DE ESTADO
    // ============================================================
    /**
     * Fuerza los campos porcentuales a [0, 100]. Se ejecuta al final
     * de update() para garantizar que el estado nunca salga de rango
     * aunque venga de pattern effects, mirror, traces o mode.applyTo.
     */
    _applyHardStateClamps() {
        const percentFields = [
            'oxigeno', 'luz', 'estabilidad', 'recursos', 'previsibilidad',
            'calidadAire', 'ruido', 'vibracion', 'humedad', 'peligro',
            'recompensas', 'toxinas', 'nubosidad', 'actividadSocial',
            'lluvia', 'viento',
        ];

        for (const field of percentFields) {
            const v = this.state[field];
            if (typeof v !== 'number' || !Number.isFinite(v)) continue;

            if (v > 100) {
                this.state[field] = 100;
                this._hardClampCounts[field] = (this._hardClampCounts[field] || 0) + 1;
                this._hardClampCounts.total++;
            } else if (v < 0) {
                this.state[field] = 0;
                this._hardClampCounts[field] = (this._hardClampCounts[field] || 0) + 1;
                this._hardClampCounts.total++;
            }
        }
    }

    applyNaturalChanges(dt) {
        const t = this.lastUpdateTime;
        const hour = systemCore.getCircadianHour();

        this.state.oxigeno += Math.sin(t * 0.01) * 0.08 * dt;

        const targetTemp = 20 + 5 * Math.sin((hour - 6) * 0.2618);
        this.state.temperatura += (targetTemp - this.state.temperatura) * 0.008 * dt;

        this.state.toxinas *= (1 - 0.0008 * dt);
        this.state.peligro *= (1 - 0.0015 * dt);
        this.state.humedad += Math.sin(t * 0.005) * 0.04 * dt;

        const dayPhase = Math.sin((hour - 6) * 0.2618);
        this.state.luz = 50 + 50 * dayPhase;

        this.state.calidadAire = 100 - this.state.toxinas * 0.5 - this.state.peligro * 0.3;
        this.state.estabilidad = 100 - (this.state.peligro * 0.3 + this.state.toxinas * 0.2);

        this.state.viento += Math.sin(t * 0.008) * 0.02 * dt;
        this.state.lluvia += (Math.sin(t * 0.003) * 0.5 + 0.5) * 0.01 * dt;
        this.state.nubosidad = 30 + 30 * Math.sin(t * 0.004);

        this._clampState();
    }

    _clampState() {
        const c = (v, mn, mx) => Math.max(mn, Math.min(mx, v));
        // [FIX V4.10] oxigeno y luz ahora a [0, 100] estricto
        this.state.oxigeno = c(this.state.oxigeno, 0, 100);
        this.state.temperatura = c(this.state.temperatura, -10, 50);
        this.state.toxinas = c(this.state.toxinas, 0, 100);
        this.state.peligro = c(this.state.peligro, 0, 100);
        this.state.recompensas = c(this.state.recompensas, 0, 100);
        this.state.humedad = c(this.state.humedad, 0, 100);
        this.state.luz = c(this.state.luz, 0, 100);
        this.state.calidadAire = c(this.state.calidadAire, 0, 100);
        this.state.estabilidad = c(this.state.estabilidad, 0, 100);
        this.state.viento = c(this.state.viento, 0, 80);
        this.state.lluvia = c(this.state.lluvia, 0, 100);
        this.state.nubosidad = c(this.state.nubosidad, 0, 100);
        this.state.actividadSocial = c(this.state.actividadSocial, 0, 100);
        this.state.recursos = c(this.state.recursos, 0, 100);
        this.state.ruido = c(this.state.ruido, 0, 100);
        this.state.vibracion = c(this.state.vibracion, 0, 100);
        this.state.previsibilidad = c(this.state.previsibilidad, 0, 100);
    }

    processEnvironmentalPatterns(dt) {
        if (this.currentPattern) {
            this.currentPattern.remainingTime -= dt;

            if (typeof this.currentPattern.effect === 'function') {
                try { this.currentPattern.effect(this.state, dt); }
                catch (err) {
                    systemCore.logSystem(`Error en patrón ${this.currentPattern.name}: ${err.message}`, 'warning');
                }
            }

            if (this.currentPattern.remainingTime <= 0) {
                this._pushEvent(`El patrón "${this.currentPattern.name}" terminó`, 0.2);
                this.emitEvent('pattern_ended', { name: this.currentPattern.name });
                this.currentPattern = null;
            }
            this._clampState();
        }
    }

    _startRandomPattern() {
        const candidates = this.environmentalPatterns.filter(
            p => p.name !== this.currentPattern?.name
        );
        if (candidates.length === 0) return;

        const p = candidates[Math.floor(Math.random() * candidates.length)];
        this.currentPattern = { ...p, remainingTime: p.duration, startSimTime: this.lastUpdateTime };

        if (p.eventText) {
            this._pushEvent(p.eventText, 0.4);
        }
        this.emitEvent('pattern_started', { name: p.name, duration: p.duration });
    }

    recordHistory() {
        this.environmentHistory.push({
            timestamp: Date.now(),
            simTime: this.lastUpdateTime,
            oxigeno: this.state.oxigeno,
            toxinas: this.state.toxinas,
            temperatura: this.state.temperatura,
            peligro: this.state.peligro,
            estabilidad: this.state.estabilidad,
            calidadAire: this.state.calidadAire,
            pattern: this.currentPattern?.name || null,
            mode: this.mode.mode,
        });
        if (this.environmentHistory.length > 1000) this.environmentHistory.shift();
    }

    leaveTrace(source, type, intensity, duration = 60000) {
        return this.traces.leave(source, type, intensity, duration);
    }

    handleSituation(situationType, intensity) {
        const effects = this.getSituationEffects(situationType, intensity);
        for (const k of Object.keys(effects)) {
            if (this.state[k] !== undefined && typeof this.state[k] === 'number') {
                this.state[k] = Math.max(0, Math.min(100, this.state[k] + effects[k]));
            }
        }
        this._clampState();

        const sev = Math.min(1, intensity);
        this._pushEvent(`Situación aplicada: ${situationType}`, sev);
        this.emitEvent('situation_applied', { situation: situationType, intensity, effects });
    }

    getSituationEffects(type, i) {
        const map = {
            'oxigeno_alto': { oxigeno: 30 * i },
            'oxigeno_bajo': { oxigeno: -40 * i, peligro: 10 * i },
            'toxinas': { toxinas: 30 * i, calidadAire: -20 * i },
            'limpiar_toxinas': { toxinas: -40 * i, calidadAire: 20 * i },
            'temperatura_alta': { temperatura: 10 * i },
            'temperatura_baja': { temperatura: -10 * i },
            'amenaza': { peligro: 40 * i, estabilidad: -15 * i },
            'recompensa': { recompensas: 30 * i },
            'actividad_alta': { ruido: 20 * i, vibracion: 15 * i },
            'reposo': { ruido: -20 * i, vibracion: -10 * i },
            'interaccion_social': { actividadSocial: 30 * i },
            'tormenta': { peligro: 30 * i, toxinas: 20 * i, estabilidad: -20 * i, lluvia: 40 * i },
            'desastre': { peligro: 50 * i, estabilidad: -30 * i, recursos: -20 * i },
            'amanecer': { luz: 30 * i, temperatura: 5 * i, peligro: -10 * i },
            'anochecer': { luz: -30 * i, peligro: 10 * i }
        };
        return map[type] || {};
    }

    applyModulation(mod) {
        for (const k of Object.keys(mod)) {
            if (k === '_internal' || k === '_source') continue;
            if (this.state[k] !== undefined && typeof this.state[k] === 'number') {
                this.state[k] = Math.max(0, Math.min(100, this.state[k] + mod[k]));
            }
        }
        // [FIX V4.10] Aplicar clamp final tras modulación
        this._applyHardStateClamps();
    }

    getState() {
        return {
            ...this.state,
            eventos: this.state.eventos.slice(),
            _mirror: this.mirror.getState(),
            _traces: this.traces.getStats(),
            _activeTraces: this.traces.getActive(5),
            _mode: this.mode.getState(),
            _longTermMemory: this.longTermEvents.getEnvironmentalMemory(),
            _eventCount: this._eventCounter,
            // [FIX V4.10]
            _hardClampCounts: { ...this._hardClampCounts },
        };
    }

    getEnvironmentHistory() { return this.environmentHistory.slice(-100); }
    getCurrentPattern() {
        return this.currentPattern
            ? { name: this.currentPattern.name, remainingTime: this.currentPattern.remainingTime }
            : null;
    }

    getTraces() { return this.traces.getActive(20); }
    getMode() { return this.mode.getState(); }
    getEnvironmentalMemory() { return this.longTermEvents.getEnvironmentalMemory(); }
    getLongTermEvents(limit = 20) { return this.longTermEvents.getRecent(limit); }

    emergencyProtocol() {
        this._pushEvent('Protocolo de emergencia activado en el entorno', 0.9);
    }

    reset() {
        this.initializeState();
        this.mirror.reset();
        this.traces.reset();
        this.mode.reset();
        this.longTermEvents.reset();
    }

    exportData() {
        return {
            state: this.getState(),
            currentPattern: this.getCurrentPattern(),
            patternsAvailable: this.environmentalPatterns.map(p => p.name),
            historyLength: this.environmentHistory.length,
            mirror: this.mirror.getState(),
            traces: this.traces.getStats(),
            mode: this.mode.getState(),
            environmentalMemory: this.longTermEvents.getEnvironmentalMemory(),
        };
    }
}

systemCore.registerModule('environment', new EnvironmentSystem());
