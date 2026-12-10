// src/api/LangNeuralRoutes.js
// V1.0 — Exposición HTTP del LanguageNeuralBridge (SNN ↔ Lenguaje).
//
// Endpoints:
//   GET  /lang-neural/state       → estado + métricas del bridge
//   POST /lang-neural             → entrada principal: { word } o { words:[...] } o { text }
//   POST /lang-neural/comprehend  → { word, weight? } → inyecta spikes
//   POST /lang-neural/decode      → decodifica lo pendiente en el buffer
//   POST /lang-neural/flush       → fuerza inyección del buffer al sustrato
//
// Todos devuelven { success: boolean, ... }.

import { languageNeuralBridge } from '../ai/LanguageNeuralBridge.js';
import { systemCore } from '../core/SystemCore.js';

const MAX_WORDS_PER_REQUEST = 200;

function notAttached(res) {
    return res.status(503).json({
        success: false,
        error: 'languageNeuralBridge no está attached al NeuralArchitect',
        hint: 'Verifica que NeuralArchitect.attach() se haya ejecutado y que existan las poblaciones language_input/hidden/output.',
        state: languageNeuralBridge.getState(),
    });
}

function ensureAttached(res) {
    if (!languageNeuralBridge.isAttached) {
        notAttached(res);
        return false;
    }
    return true;
}

function tokenize(text) {
    if (typeof text !== 'string') return [];
    return text
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9áéíóúñü\s]/gi, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 2)
        .slice(0, MAX_WORDS_PER_REQUEST);
}

export function registerLangNeuralRoutes(app, options = {}) {
    const requireAdmin = typeof options.requireAdmin === 'function'
        ? options.requireAdmin
        : (req, res, next) => next();
    // ---------- GET /lang-neural/state ----------
    app.get('/lang-neural/state', (req, res) => {
        try {
            const bridgeState = languageNeuralBridge.getState();
            let architectState = null;
            try {
                if (systemCore?.neuralArchitect?.getState) {
                    architectState = systemCore.neuralArchitect.getState();
                }
            } catch (_) {}
            res.json({
                success: true,
                bridge: bridgeState,
                architect: architectState,
                timestamp: Date.now(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ---------- POST /lang-neural  (entrada principal) ----------
    app.post('/lang-neural', requireAdmin, (req, res) => {
        if (!ensureAttached(res)) return;
        try {
            const body = req.body || {};
            let words = [];
            if (typeof body.text === 'string') {
                words = tokenize(body.text);
            } else if (typeof body.word === 'string') {
                words = [body.word.toLowerCase()];
            } else if (Array.isArray(body.words)) {
                words = body.words
                    .filter(w => typeof w === 'string')
                    .map(w => w.toLowerCase())
                    .slice(0, MAX_WORDS_PER_REQUEST);
            }
            if (words.length === 0) {
                return res.status(400).json({
                    success: false,
                    error: 'Envía { text } o { word } o { words: [] }',
                });
            }

            const weight = Number.isFinite(body.weight) ? body.weight : 1.0;
            for (const w of words) {
                languageNeuralBridge.comprehendToSpikes(w, weight);
            }
            const injected = languageNeuralBridge.flush();
            const decoded = languageNeuralBridge.decodeFromSpikes();

            res.json({
                success: true,
                input: { words, weight },
                injected,
                decoded,
                bridge: languageNeuralBridge.getState(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ---------- POST /lang-neural/comprehend ----------
    app.post('/lang-neural/comprehend', requireAdmin, (req, res) => {
        if (!ensureAttached(res)) return;
        try {
            const { word, weight = 1.0 } = req.body || {};
            if (typeof word !== 'string' || !word.trim()) {
                return res.status(400).json({ success: false, error: '{ word: string } requerido' });
            }
            const ok = languageNeuralBridge.comprehendToSpikes(word.toLowerCase(), weight);
            res.json({
                success: true,
                word,
                accepted: ok,
                bridge: languageNeuralBridge.getState(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ---------- POST /lang-neural/decode ----------
    app.post('/lang-neural/decode', requireAdmin, (req, res) => {
        if (!ensureAttached(res)) return;
        try {
            const decoded = languageNeuralBridge.decodeFromSpikes();
            res.json({
                success: true,
                decoded,
                bridge: languageNeuralBridge.getState(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ---------- POST /lang-neural/flush ----------
    app.post('/lang-neural/flush', requireAdmin, (req, res) => {
        if (!ensureAttached(res)) return;
        try {
            const injected = languageNeuralBridge.flush();
            res.json({
                success: true,
                injected,
                bridge: languageNeuralBridge.getState(),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ---------- GET /lang-neural/debug/probe (diagnóstico) ----------
    app.get('/lang-neural/debug/probe', (req, res) => {
        try {
            const b = languageNeuralBridge;
            const poolIn = b._substrate?.populations?.get('language_input');
            const before = b.wordVectors.size;
            const ok = b.comprehendToSpikes('libertad_probe', 3.0);
            const after = b.wordVectors.size;
            const flushed = b.flush();
            res.json({
                success: true,
                attached: b.isAttached,
                hasSubstrate: !!b._substrate,
                pools: b._substrate?.populations ? Array.from(b._substrate.populations.keys()) : null,
                language_input: poolIn ? { start: poolIn.start, size: poolIn.size } : null,
                wordVectors_before: before,
                comprehend_ok: ok,
                wordVectors_after: after,
                flush_size: flushed ? flushed.size : 0,
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message, stack: err.stack });
        }
    });

    console.log('🧠 LangNeuralRoutes registradas (/lang-neural + /lang-neural/*)');
}

export default registerLangNeuralRoutes;
