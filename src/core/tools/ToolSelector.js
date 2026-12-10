// src/core/tools/ToolSelector.js — V1.0.0
// Selector de tools basado en ToolMemory + heurísticas de intent.
// NO ejecuta tools: solo rankea y explica. El Dispatcher decide.
import { toolMemory } from './ToolMemory.js';

// Mapa heurístico intent → tools preferidas (orden = prioridad).
// Se usa como "prior" cuando ToolMemory aún no tiene stats del intent.
const INTENT_TOOL_HINTS = Object.freeze({
    weather:        ['get_weather'],
    clima:          ['get_weather'],
    news:           ['get_news'],
    noticias:       ['get_news'],
    search:         ['web_search'],
    busqueda:       ['web_search'],
    calendar:       ['calendar_list_events'],
    calendario:     ['calendar_list_events'],
    notion:         ['notion_query'],
    recordatorio:   ['calendar_list_events', 'notion_query'],
    reminder:       ['calendar_list_events', 'notion_query'],
});

const DEFAULT_WEIGHT_MEMORY  = 0.55; // peso de stats históricas
const DEFAULT_WEIGHT_HINT    = 0.30; // peso del mapa heurístico
const DEFAULT_WEIGHT_CTX     = 0.15; // peso de hints del clasificador (an.toolHints)
const MIN_SAMPLES_FOR_MEMORY = 2;    // stats con <2 muestras no pesan

class ToolSelector {
    constructor() {
        this._decisions = []; // últimas decisiones (debug)
        this._maxDecisions = 200;
    }

    /**
     * Rankea tools para un intent dado.
     * @param {string} intent
     * @param {Array<{name:string,configured?:boolean,circuitOpen?:boolean}>} availableTools
     * @param {Object} opts — { toolHints?: string[], sessionId?: string }
     * @returns {Array<{tool:string,score:number,reason:string,breakdown:object}>}
     */
    selectForIntent(intent, availableTools, opts = {}) {
        const intentKey = String(intent || 'unknown').toLowerCase().trim();
        const tools = Array.isArray(availableTools) ? availableTools : [];
        const hints = Array.isArray(opts.toolHints) ? opts.toolHints.map(h => String(h).toLowerCase()) : [];
        const staticHints = INTENT_TOOL_HINTS[intentKey] || [];
        const intentStats = toolMemory.getIntentStats(intentKey) || {};

        const results = [];
        for (const tool of tools) {
            if (!tool || !tool.name) continue;
            const name = tool.name;
            const lname = name.toLowerCase();
            const breakdown = { memory: 0, hint: 0, ctx: 0, penalty: 0 };

            // (1) Memoria histórica
            const st = intentStats[name] || null;
            const total = st ? (st.ok + st.fail) : 0;
            if (st && total >= MIN_SAMPLES_FOR_MEMORY) {
                const rate = st.ok / total;
                const recency = Math.max(0, 1 - (Date.now() - (st.lastAt || 0)) / (30 * 24 * 60 * 60 * 1000));
                breakdown.memory = (rate * 0.75 + recency * 0.25) * DEFAULT_WEIGHT_MEMORY;
            }

            // (2) Mapa heurístico del intent
            const hintRank = staticHints.indexOf(lname);
            if (hintRank >= 0) {
                const hintScore = hintRank === 0 ? 1.0 : hintRank === 1 ? 0.7 : 0.4;
                breakdown.hint = hintScore * DEFAULT_WEIGHT_HINT;
            }

            // (3) Hints del clasificador (an.toolHints)
            const ctxRank = hints.indexOf(lname);
            if (ctxRank >= 0) {
                const ctxScore = ctxRank === 0 ? 1.0 : ctxRank === 1 ? 0.6 : 0.3;
                breakdown.ctx = ctxScore * DEFAULT_WEIGHT_CTX;
            }

            // (4) Penalizaciones
            if (tool.configured === false) breakdown.penalty -= 0.5;
            if (tool.circuitOpen === true) breakdown.penalty -= 1.0;

            const score = breakdown.memory + breakdown.hint + breakdown.ctx + breakdown.penalty;
            if (score <= 0 && !st && hintRank < 0 && ctxRank < 0) continue;

            const reason = this._reasonFor(breakdown, st, hintRank, ctxRank);
            results.push({ tool: name, score: Number(score.toFixed(4)), reason, breakdown });
        }

        results.sort((a, b) => b.score - a.score);
        this._rememberDecision(intentKey, results, opts.sessionId);
        return results;
    }

    _reasonFor(b, st, hintRank, ctxRank) {
        const parts = [];
        if (b.memory > 0 && st) parts.push(`memory:${((st.ok / (st.ok + st.fail)) * 100).toFixed(0)}%`);
        if (hintRank >= 0) parts.push(`intentHint:#${hintRank}`);
        if (ctxRank >= 0) parts.push(`ctxHint:#${ctxRank}`);
        if (b.penalty < 0) parts.push(`penalty:${b.penalty}`);
        return parts.join(' | ') || 'no_signal';
    }

    explainSelection(intent, availableTools, opts = {}) {
        return {
            intent: String(intent || 'unknown'),
            generatedAt: Date.now(),
            ranking: this.selectForIntent(intent, availableTools, opts),
        };
    }

    /**
     * Llamado por ToolDispatcher tras ejecutar una tool.
     * Registra stats + guarda la decisión (observabilidad).
     */
    observeResult(intent, toolName, ok, latencyMs) {
        try {
            toolMemory.record(intent, toolName, !!ok, typeof latencyMs === 'number' ? latencyMs : 0);
            return true;
        } catch (err) {
            console.warn('[ToolSelector] observeResult falló:', err.message);
            return false;
        }
    }

    _rememberDecision(intent, ranking, sessionId) {
        this._decisions.push({
            at: Date.now(), intent, sessionId: sessionId || null,
            top: ranking.slice(0, 3).map(r => ({ tool: r.tool, score: r.score })),
        });
        if (this._decisions.length > this._maxDecisions) this._decisions.shift();
    }

    getRecentDecisions(n = 20) { return this._decisions.slice(-n).reverse(); }

    getState() {
        return {
            intentHintsCount: Object.keys(INTENT_TOOL_HINTS).length,
            decisionsCount: this._decisions.length,
            weights: {
                memory: DEFAULT_WEIGHT_MEMORY,
                hint: DEFAULT_WEIGHT_HINT,
                ctx: DEFAULT_WEIGHT_CTX,
            },
        };
    }
}

export const toolSelector = new ToolSelector();
export default toolSelector;
