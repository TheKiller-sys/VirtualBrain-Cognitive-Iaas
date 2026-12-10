#!/usr/bin/env node
import fs from 'fs';
import path from 'path';

const ROOT = '/srv/cerebro';
const TS = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 15);

function read(p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); }
function write(p, c) { fs.writeFileSync(path.join(ROOT, p), c, 'utf8'); }
function backup(p) {
    const src = path.join(ROOT, p);
    const dst = `${src}.bak.patch.${TS}`;
    fs.copyFileSync(src, dst);
    console.log(`  backup → ${dst}`);
}

function replaceOnce(file, search, replacement, label) {
    let c = read(file);
    if (!c.includes(search)) {
        console.error(`  ✗ ${label}: NO se encontró el texto original en ${file}. Saltando.`);
        return false;
    }
    if (c.includes(replacement.slice(0, 60))) {
        console.log(`  = ${label}: ya aplicado.`);
        return true;
    }
    backup(file);
    c = c.replace(search, replacement);
    write(file, c);
    console.log(`  ✓ ${label}: aplicado.`);
    return true;
}

// ------------------------------------------------------------
// PARCHE A — SelfCore._flushSelfCore
// ------------------------------------------------------------
console.log('\n[PARCHE A] SelfCore._flushSelfCore');
const selfCorePath = 'src/core/SelfCore.js';
const oldFlush = `    async _flushSelfCore() {
        if (!systemCore.database?.isInitialized) return;
        if (tuning('selfcore.persistToDb', true) === false) return;

        const now = Date.now();
        if (now - this._lastSelfCorePersistAt < this._selfCorePersistIntervalMs) return;
        this._lastSelfCorePersistAt = now;

        try {
            const state = this.exportState();
            const json = JSON.stringify(state);

            await systemCore.database.saveSnapshot('selfcore_state', json, {
                timestamp: now,
                simTime: systemCore.systemTime,
                metadata: {
                    selfIntensity: state.selfIntensity,
                    coherence: state.coherence,
                    totalCycles: state.totalCycles,
                    totalDeliberations: state.totalDeliberations,
                },
            });
        } catch (err) {
            systemCore.logSystem(\`Error persistiendo SelfCore: \${err.message}\`, 'warning');
        }
    }`;

const newFlush = `    async _flushSelfCore() {
        if (!systemCore.database?.isInitialized) return;
        if (tuning('selfcore.persistToDb', true) === false) return;

        const now = Date.now();
        if (now - this._lastSelfCorePersistAt < this._selfCorePersistIntervalMs) return;
        this._lastSelfCorePersistAt = now;

        try {
            let state = this.exportState();
            state = this._pruneStateForPersistence(state);

            let json;
            try {
                json = JSON.stringify(state);
            } catch (err) {
                state = this._pruneStateForPersistence(state, { aggressive: true });
                try {
                    json = JSON.stringify(state);
                } catch (err2) {
                    systemCore.logSystem(
                        \`⚠️ SelfCore no serializable incluso tras poda agresiva (\${err2.message}); se omite esta persistencia\`,
                        'warning'
                    );
                    return;
                }
            }

            await systemCore.database.saveSnapshot('selfcore_state', json, {
                timestamp: now,
                simTime: systemCore.systemTime,
                metadata: {
                    selfIntensity: state.selfIntensity,
                    coherence: state.coherence,
                    totalCycles: state.totalCycles,
                    totalDeliberations: state.totalDeliberations,
                },
            });
        } catch (err) {
            systemCore.logSystem(\`Error persistiendo SelfCore: \${err.message}\`, 'warning');
        }
    }

    _pruneStateForPersistence(state, { aggressive = false } = {}) {
        if (!state || typeof state !== 'object') return state;
        const MAX_EVENTS = aggressive ? 50 : 200;
        const MAX_BELIEFS = aggressive ? 10 : 30;
        const MAX_QUESTIONS = aggressive ? 5 : 10;
        const MAX_OBSERVATIONS = aggressive ? 20 : 50;
        const MAX_LOOPS = aggressive ? 10 : 20;
        const MAX_CHAPTER_EVT = aggressive ? 20 : 50;
        const MAX_ACTIONS = aggressive ? 10 : 30;
        const MAX_CHAPTERS = aggressive ? 2 : 5;
        const out = { ...state };
        if (out.narrative) {
            const n = { ...out.narrative };
            if (Array.isArray(n.events)) n.events = n.events.slice(-MAX_EVENTS);
            if (Array.isArray(n.beliefs)) n.beliefs = n.beliefs.slice(-MAX_BELIEFS);
            if (Array.isArray(n.openQuestions)) n.openQuestions = n.openQuestions.slice(-MAX_QUESTIONS);
            if (Array.isArray(n.chapters)) n.chapters = n.chapters.slice(-MAX_CHAPTERS);
            if (n.currentChapter?.events && Array.isArray(n.currentChapter.events)) {
                n.currentChapter = { ...n.currentChapter, events: n.currentChapter.events.slice(-MAX_CHAPTER_EVT) };
            }
            out.narrative = n;
        }
        if (out.introspection) {
            const i = { ...out.introspection };
            if (Array.isArray(i.recentLoops)) i.recentLoops = i.recentLoops.slice(-MAX_LOOPS);
            if (Array.isArray(i.observations)) i.observations = i.observations.slice(-MAX_OBSERVATIONS);
            out.introspection = i;
        }
        if (Array.isArray(out.recentActions)) out.recentActions = out.recentActions.slice(-MAX_ACTIONS);
        return out;
    }`;

replaceOnce(selfCorePath, oldFlush, newFlush, 'A:_flushSelfCore+poda');

// ------------------------------------------------------------
// PARCHE B — YoPersistence.save
// ------------------------------------------------------------
console.log('\n[PARCHE B] YoPersistence.save');
const yoPath = 'src/core/YoPersistence.js';

// B.1 — reemplazar las 3 líneas del stringify
const oldStr = `            const snapshot = this._captureSnapshot();
            const json = JSON.stringify(snapshot);
            const sizeBytes = json.length;`;
const newStr = `            let snapshot = this._captureSnapshot();
            snapshot = this._pruneSnapshot(snapshot);

            let json;
            try {
                json = JSON.stringify(snapshot);
            } catch (err) {
                snapshot = this._pruneSnapshot(snapshot, { aggressive: true });
                json = JSON.stringify(snapshot);
            }
            const sizeBytes = json.length;`;
replaceOnce(yoPath, oldStr, newStr, 'B1:save()-poda');

// B.2 — inyectar _pruneSnapshot antes de _truncateSnapshot
const anchor = `    _truncateSnapshot(snapshot) {`;
const injection = `    _pruneSnapshot(snapshot, { aggressive = false } = {}) {
        if (!snapshot || typeof snapshot !== 'object') return snapshot;
        const out = { ...snapshot };
        if (out.modules && typeof out.modules === 'object') {
            const mods = {};
            for (const [k, v] of Object.entries(out.modules)) {
                if (k === '_selfCore' && v && typeof v === 'object') mods[k] = this._pruneSelfCore(v, aggressive);
                else if (k === '_internalAI' && v && typeof v === 'object') mods[k] = this._pruneInternalAI(v, aggressive);
                else mods[k] = this._pruneGeneric(v, aggressive);
            }
            out.modules = mods;
        }
        return out;
    }

    _pruneSelfCore(selfCore, aggressive) {
        const s = { ...selfCore };
        const MAX = { events: aggressive?50:200, beliefs: aggressive?10:30, openQuestions: aggressive?5:10, observations: aggressive?20:50, recentLoops: aggressive?10:20, recentActions: aggressive?10:30, chapters: aggressive?2:5 };
        if (s.narrative) {
            const n = { ...s.narrative };
            if (Array.isArray(n.events)) n.events = n.events.slice(-MAX.events);
            if (Array.isArray(n.beliefs)) n.beliefs = n.beliefs.slice(-MAX.beliefs);
            if (Array.isArray(n.openQuestions)) n.openQuestions = n.openQuestions.slice(-MAX.openQuestions);
            if (Array.isArray(n.chapters)) n.chapters = n.chapters.slice(-MAX.chapters);
            if (n.currentChapter?.events) n.currentChapter = { ...n.currentChapter, events: n.currentChapter.events.slice(-50) };
            s.narrative = n;
        }
        if (s.introspection) {
            const i = { ...s.introspection };
            if (Array.isArray(i.observations)) i.observations = i.observations.slice(-MAX.observations);
            if (Array.isArray(i.recentLoops)) i.recentLoops = i.recentLoops.slice(-MAX.recentLoops);
            s.introspection = i;
        }
        if (Array.isArray(s.recentActions)) s.recentActions = s.recentActions.slice(-MAX.recentActions);
        return s;
    }

    _pruneInternalAI(ai, aggressive) {
        const out = { ...ai };
        if (out.kg) {
            out.kg = { ...out.kg, nodes: Array.isArray(out.kg.nodes) ? out.kg.nodes.slice(-(aggressive?20:100)) : [], edges: Array.isArray(out.kg.edges) ? out.kg.edges.slice(-(aggressive?20:100)) : [] };
        }
        return out;
    }

    _pruneGeneric(state, aggressive) {
        if (!state || typeof state !== 'object') return state;
        const out = { ...state };
        const limit = aggressive ? 10 : 50;
        for (const [k, v] of Object.entries(out)) {
            if (Array.isArray(v) && v.length > limit) out[k] = v.slice(-limit);
        }
        return out;
    }

    _truncateSnapshot(snapshot) {`;
replaceOnce(yoPath, anchor, injection, 'B2:helpers-poda');

// ------------------------------------------------------------
// PARCHE C — SNNLanguageModel.getState
// ------------------------------------------------------------
console.log('\n[PARCHE C] SNNLanguageModel.getState');
const snnPath = 'src/ai/SNNLanguageModel.js';
const snnAnchor = `    getMetrics() {`;
const snnInjection = `    getState() {
        const m = this.getMetrics();
        return {
            initialized: true,
            vocabSize: m.vocabSize,
            sequencesTrained: m.sequencesTrained,
            transitionsTrained: m.transitionsTrained,
            top1Rate: m.top1Rate,
            top5Rate: m.top5Rate,
            dopamina: m.dopamina,
            isTraining: m.isTraining,
            lastPrediction: this._lastPrediction
                ? { word: this._lastPrediction.word, chosen: this._lastPrediction.chosen }
                : null,
        };
    }

    getMetrics() {`;
replaceOnce(snnPath, snnAnchor, snnInjection, 'C:SNN-getState');

console.log('\n✅ Parches de código aplicados (A, B, C).');
console.log('   Para el compose (D), ejecuta los sed del bloque siguiente.');
