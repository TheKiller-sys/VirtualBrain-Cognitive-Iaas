// src/ai/NarrativeLLMService.js
// V1.0 — Genera narrativas con LLM en background.
// Los módulos consumen del caché (sync, 0 latencia).
// Si el LLM falla, mantiene el caché anterior o devuelve null
// (y el módulo cae a su plantilla original).

import { LLMBridge } from '../conversation/LLMBridge.js';
import { systemCore } from '../core/SystemCore.js';

const REFRESH_MS = parseInt(process.env.NARRATIVE_REFRESH_MS || '60000', 10);
const ENABLED = process.env.NARRATIVE_LLM !== 'false';
const MODEL = process.env.LLM_NARRATIVE_MODEL || process.env.LLM_MODEL || 'openai/gpt-oss-20b';
const MAX_CHARS = 90;

class NarrativeLLMService {
    constructor() {
        this._cache = {};
        this._timer = null;
        this._llm = null;
        this._inflight = false;
        this._stats = { refreshes: 0, failures: 0, lastAt: 0, lastError: null };
    }

    _getLLM() {
        if (!this._llm) this._llm = new LLMBridge();
        return this._llm;
    }

    get(key) {
        return this._cache[key] || null;
    }

    async refresh(force = false) {
        console.log('[NarrativeLLM] refresh() INICIO');
        if (!ENABLED) { console.log('[NarrativeLLM] no ENABLED'); return; }
        if (this._inflight && !force) { console.log('[NarrativeLLM] ya inflight'); return; }
        this._inflight = true;
        try {
            const state = this._collectState();
            console.log('[NarrativeLLM] state keys=', Object.keys(state || {}));
            if (!state || Object.keys(state).length === 0) {
                console.warn('[NarrativeLLM] refresh(): sin estado útil');
                this._inflight = false;
                return;
            }
            const prompt = this._buildPrompt(state);
            console.log('[NarrativeLLM] prompt len=', prompt.length, '· llamando LLM directo...');
            const r = await this._callLLMDirect(prompt);
            console.log('[NarrativeLLM] LLM respondió:', r ? ('text len=' + String(r).length) : 'null');
            if (r) {
                const parsed = this._parseJSON(r);
                if (parsed) {
                    for (const k of Object.keys(parsed)) {
                        if (typeof parsed[k] === 'string' && parsed[k].trim()) {
                            this._cache[k] = parsed[k].trim().slice(0, MAX_CHARS);
                        }
                    }
                    this._stats.refreshes++;
                    this._stats.lastAt = Date.now();
                    console.log('[NarrativeLLM] refresh() OK · keys=' + Object.keys(parsed).join(',') + ' · cacheSize=' + Object.keys(this._cache).length);
                }
            }
        } catch (e) {
            this._stats.failures++;
            this._stats.lastError = e.message;
            console.error('[NarrativeLLM] refresh() ERROR · ' + e.message);
        } finally {
            this._inflight = false;
        }
    }

    _collectState() {
        const out = {};
        try {
            const causal = systemCore.modules.get('CWM');
            if (causal?.getState) out.causal = causal.getState();
        } catch (_) {}
        try {
            const mot = systemCore.modules.get('motivation');
            if (mot?.getState) out.motivation = mot.getState();
        } catch (_) {}
        try {
            const self = systemCore.modules.get('selfCore');
            if (self?.getState) out.self = self.getState();
        } catch (_) {}
        try {
            const stakes = systemCore.modules.get('stakes');
            if (stakes?.getState) out.stakes = stakes.getState();
        } catch (_) {}
        try {
            const vol = systemCore.modules.get('volition');
            if (vol?.getState) out.volition = vol.getState();
        } catch (_) {}
        return out;
    }

    _buildPrompt(state) {
        // Resumen de solo claves de primer nivel (evita que el LLM reformule
        // todo el arbol JSON y devuelva 4000+ chars en vez de 4 frases).
        const summary = {};
        for (const key of Object.keys(state || {})) {
            const v = state[key];
            if (v && typeof v === 'object') {
                if (v.narrative && typeof v.narrative === 'string' && v.narrative.trim()) {
                    summary[key] = v.narrative;
                } else if (v.description && typeof v.description === 'string') {
                    summary[key] = v.description;
                } else {
                    summary[key] = '(estado interno compuesto)';
                }
            } else {
                summary[key] = v;
            }
        }
        const keys = Object.keys(summary);
        const lines = [
            'Eres el modulo narrativo interno de un sistema cognitivo.',
            'Recibes un objeto con estado interno y devuelves OTRO objeto',
            'con EXACTAMENTE estas claves de primer nivel: ' + keys.join(', ') + '.',
            'Cada valor es una frase corta (max 90 chars) en primera persona,',
            'en espanol, natural, sin jerga tecnica, sin numeros, sin anidar objetos.',
            'Si una clave no tiene sentido narrar, devuelve "".',
            '',
            'Estado (resumen):',
            JSON.stringify(summary).slice(0, 3000),
            '',
            'Devuelve SOLO el JSON plano, sin markdown, sin explicacion.',
        ];
        return lines.join(String.fromCharCode(10));
    }

    _parseJSON(text) {
        try {
            const clean = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
            return JSON.parse(clean);
        } catch (_) {
            return null;
        }
    }

    start() {
        console.log('[NarrativeLLM] start() llamado · ENABLED=' + ENABLED + ' · REFRESH_MS=' + REFRESH_MS);
        if (!ENABLED) {
            console.log('🧠 NarrativeLLMService DESACTIVADO (NARRATIVE_LLM=false)');
            return;
        }
        if (this._timer) return;
        setTimeout(() => this.refresh(), 15000);
        this._timer = setInterval(() => this.refresh(), REFRESH_MS);
        console.log(`🧠 NarrativeLLMService activo · ${REFRESH_MS}ms · modelo ${MODEL}`);
    }

    stop() {
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
    }

    getStats() {
        return { ...this._stats, cacheSize: Object.keys(this._cache).length, enabled: ENABLED, model: MODEL, refreshMs: REFRESH_MS };
    }

    async _callLLMDirect(prompt) {
        try {
            const llm = this._getLLM ? this._getLLM() : null;
            if (!llm) {
                console.warn('[NarrativeLLM] _callLLMDirect: no hay cliente LLM');
                return null;
            }
            console.log('[NarrativeLLM] _callLLMDirect · llm=', typeof llm, '· calling generate...');
            const r = await llm.generate({
                userMessage: prompt,
                _model: MODEL,
                _maxResponseChars: 1200,
                _isInternal: true,
            });
            console.log('[NarrativeLLM] _callLLMDirect · r=', r ? JSON.stringify(r).slice(0,300) : 'NULL');
            if (!r) return null;
            const text = (typeof r === 'string') ? r
                       : (r.text || r.content || r.message || '');
            console.log('[NarrativeLLM] _callLLMDirect · text len=', text ? String(text).length : 0);
            if (!text || !String(text).trim()) return null;
            return String(text);
        } catch (e) {
            console.error('[NarrativeLLM] _callLLMDirect ERROR:', e.message);
            return null;
        }
    }
}

export const narrativeLLMService = new NarrativeLLMService();
