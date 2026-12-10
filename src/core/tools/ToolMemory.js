// src/core/tools/ToolMemory.js — V1.0.0
// Persistencia JSON + API de memoria de tools (aprendizaje).
import fs from 'node:fs';
import path from 'node:path';

const MEMORY_PATH = process.env.TOOL_MEMORY_PATH || '/app/exports/tool-memory.json';
const MAX_INTENTS = 200;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 días

class ToolMemory {
    constructor() {
        this._data = { version: 1, updatedAt: 0, intents: {}, tools: {} };
        this._dirty = false;
        this._loaded = false;
        this._flushTimer = null;
    }

    _ensureLoaded() {
        if (this._loaded) return;
        this._loaded = true;
        try {
            if (fs.existsSync(MEMORY_PATH)) {
                const raw = fs.readFileSync(MEMORY_PATH, 'utf8');
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                    this._data = { version: 1, updatedAt: parsed.updatedAt || 0, intents: parsed.intents || {}, tools: parsed.tools || {} };
                }
            }
        } catch (err) {
            console.warn('[ToolMemory] no pude cargar:', err.message);
        }
    }

    record(intent, toolName, ok, latencyMs) {
        this._ensureLoaded();
        const now = Date.now();
        if (!this._data.tools[toolName]) {
            this._data.tools[toolName] = { ok: 0, fail: 0, latencyEMA: 0, lastAt: 0 };
        }
        const t = this._data.tools[toolName];
        if (ok) t.ok++; else t.fail++;
        if (typeof latencyMs === 'number' && latencyMs >= 0) {
            t.latencyEMA = t.latencyEMA === 0 ? latencyMs : t.latencyEMA * 0.7 + latencyMs * 0.3;
        }
        t.lastAt = now;

        if (intent) {
            if (!this._data.intents[intent]) this._data.intents[intent] = {};
            if (!this._data.intents[intent][toolName]) {
                this._data.intents[intent][toolName] = { ok: 0, fail: 0, lastAt: 0 };
            }
            const i = this._data.intents[intent][toolName];
            if (ok) i.ok++; else i.fail++;
            i.lastAt = now;
        }
        this._data.updatedAt = now;
        this._dirty = true;
        this._scheduleFlush();
    }

    getToolStats(toolName) {
        this._ensureLoaded();
        return this._data.tools[toolName] || null;
    }

    getIntentStats(intent) {
        this._ensureLoaded();
        return this._data.intents[intent] || null;
    }

    getBestForIntent(intent) {
        const stats = this.getIntentStats(intent);
        if (!stats) return null;
        let best = null, bestScore = -Infinity;
        for (const [tool, s] of Object.entries(stats)) {
            const total = s.ok + s.fail;
            if (total < 2) continue;
            const rate = s.ok / total;
            const recency = Math.max(0, 1 - (Date.now() - s.lastAt) / MAX_AGE_MS);
            const score = rate * 0.7 + recency * 0.3;
            if (score > bestScore) { bestScore = score; best = tool; }
        }
        return best;
    }

    _scheduleFlush() {
        if (this._flushTimer) return;
        this._flushTimer = setTimeout(() => { this._flushTimer = null; this._flush(); }, 3000);
        if (this._flushTimer.unref) this._flushTimer.unref();
    }

    _flush() {
        if (!this._dirty) return;
        try {
            fs.mkdirSync(path.dirname(MEMORY_PATH), { recursive: true });
            const tmp = MEMORY_PATH + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this._data, null, 2));
            fs.renameSync(tmp, MEMORY_PATH);
            this._dirty = false;
        } catch (err) {
            console.warn('[ToolMemory] flush falló:', err.message);
        }
    }

    flushSync() { this._flush(); }

    getState() {
        this._ensureLoaded();
        const tools = Object.entries(this._data.tools).map(([name, s]) => {
            const total = s.ok + s.fail;
            return {
                name, ok: s.ok, fail: s.fail, total,
                successRate: total > 0 ? s.ok / total : 0,
                latencyEMA: Math.round(s.latencyEMA),
                lastAt: s.lastAt,
            };
        });
        return {
            version: this._data.version,
            updatedAt: this._data.updatedAt,
            tools,
            intentsCount: Object.keys(this._data.intents).length,
            toolsCount: tools.length,
        };
    }

    reset() {
        this._data = { version: 1, updatedAt: Date.now(), intents: {}, tools: {} };
        this._dirty = true;
        this._flush();
    }
}

export const toolMemory = new ToolMemory();
export default toolMemory;
