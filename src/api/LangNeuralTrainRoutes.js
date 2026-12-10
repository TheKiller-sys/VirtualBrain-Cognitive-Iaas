// src/api/LangNeuralTrainRoutes.js
// Rutas HTTP del SNNLanguageModel.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import readline from 'readline';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');
const CORPUS_FILE = path.join(ROOT, 'exports', 'training', 'corpus.jsonl');

function tokenize(text) {
    if (typeof text !== 'string' || !text) return [];
    return text
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9áéíóúñü\s]/gi, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 2 && w.length <= 40);
}

async function readCorpusLines({ limit = null, maxLines = Infinity } = {}) {
    if (!fs.existsSync(CORPUS_FILE)) return [];
    const rl = readline.createInterface({
        input: fs.createReadStream(CORPUS_FILE, { encoding: 'utf8' }),
        crlfDelay: Infinity,
    });
    const lines = [];
    let n = 0;
    for await (const line of rl) {
        n++;
        if (limit && n > limit) break;
        if (n > maxLines) break;
        let ex;
        try { ex = JSON.parse(line); } catch (_) { continue; }
        const text = [ex.output, ex.userMessage, ex.deliberation, ex.plan, ex.input]
            .filter(s => typeof s === 'string')
            .join(' ');
        if (text) lines.push(text);
    }
    return lines;
}

export function registerLangNeuralTrainRoutes(app, options = {}) {
    const requireAdmin = typeof options.requireAdmin === 'function'
        ? options.requireAdmin : (req, res, next) => next();
    const getModel = () => {
        try {
            const m = options.snnLM;
            if (typeof m === 'function') return m();
            return m || null;
        } catch (_) { return null; }
    };

    // POST /lang-neural/train
    app.post('/lang-neural/train', async (req, res) => {
        try {
            const model = getModel();
            if (!model) return res.status(503).json({ success: false, error: 'SNNLanguageModel no disponible' });
            if (model.isTraining) return res.status(409).json({ success: false, error: 'Ya hay entrenamiento en curso', status: model.getTrainingStatus() });

            const body = req.body || {};
            const source = String(body.source || 'corpus').toLowerCase();
            const limit = Number.isFinite(body.limit) ? body.limit : null;
            const epochs = Number.isFinite(body.epochs) ? body.epochs : 1;
            const ticksPerWord = Number.isFinite(body.ticksPerWord) ? body.ticksPerWord : 5;

            let lines = [];
            if (source === 'corpus') {
                lines = await readCorpusLines({ limit });
            } else if (source === 'frases' && Array.isArray(body.frases)) {
                lines = body.frases;
            } else {
                return res.status(400).json({ success: false, error: 'source inválido o frases ausentes' });
            }

            const r = model.startTraining({ lines, epochs, ticksPerWord, limit });
            res.json({ success: true, ...r, linesLoaded: lines.length });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // POST /lang-neural/train/cancel
    app.post('/lang-neural/train/cancel', (req, res) => {
        const model = getModel();
        if (!model) return res.status(503).json({ success: false, error: 'SNNLanguageModel no disponible' });
        model.stopTraining();
        res.json({ success: true, message: 'Cancelación solicitada' });
    });

    // GET /lang-neural/train/status
    app.get('/lang-neural/train/status', (req, res) => {
        const model = getModel();
        if (!model) return res.status(503).json({ success: false, error: 'SNNLanguageModel no disponible' });
        res.json({ success: true, status: model.getTrainingStatus(), metrics: model.getMetrics() });
    });

    // POST /lang-neural/predict
    app.post('/lang-neural/predict', (req, res) => {
        const model = getModel();
        if (!model) return res.status(503).json({ success: false, error: 'SNNLanguageModel no disponible' });
        const { word, topK = 5, ticks = 5 } = req.body || {};
        if (typeof word !== 'string' || !word) return res.status(400).json({ success: false, error: 'word requerido' });
        const r = model.predictNext(word, { topK, ticks });
        res.json({ success: true, ...r });
    });

    // POST /lang-neural/evaluate
    app.post('/lang-neural/evaluate', async (req, res) => {
        try {
            const model = getModel();
            if (!model) return res.status(503).json({ success: false, error: 'SNNLanguageModel no disponible' });
            const body = req.body || {};
            const limit = Number.isFinite(body.limit) ? body.limit : 200;
            const lines = await readCorpusLines({ limit });
            const r = await model.evaluate(lines, { maxSequences: limit });
            res.json({ success: true, ...r });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // POST /lang-neural/checkpoint
    app.post('/lang-neural/checkpoint', async (req, res) => {
        try {
            const model = getModel();
            if (!model) return res.status(503).json({ success: false, error: 'SNNLanguageModel no disponible' });
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            const file = path.join(ROOT, 'exports', 'lang-neural', `checkpoint-${ts}.json`);
            const r = await model.saveCheckpoint(file);
            res.json({ success: true, ...r });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // POST /lang-neural/load
    app.post('/lang-neural/load', async (req, res) => {
        try {
            const model = getModel();
            if (!model) return res.status(503).json({ success: false, error: 'SNNLanguageModel no disponible' });
            const { path: p } = req.body || {};
            if (!p) return res.status(400).json({ success: false, error: 'path requerido' });
            const r = await model.loadCheckpoint(p);
            res.json({ success: true, ...r });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // ---------- /lang-neural/auto/* ----------
    app.get('/lang-neural/auto/status', (req, res) => {
        const mod = (options.getAutoIngest && options.getAutoIngest()) || null;
        if (!mod) return res.status(503).json({ success: false, error: 'AutoIngest no disponible' });
        res.json({ success: true, status: mod.getStatus() });
    });

    app.post('/lang-neural/auto/bootstrap', async (req, res) => {
        const mod = (options.getAutoIngest && options.getAutoIngest()) || null;
        if (!mod) return res.status(503).json({ success: false, error: 'AutoIngest no disponible' });
        const { limit = null } = req.body || {};
        try {
            const r = await mod.bootstrap({ limit });
            res.json({ success: true, ...r });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/lang-neural/auto/start', (req, res) => {
        const mod = (options.getAutoIngest && options.getAutoIngest()) || null;
        if (!mod) return res.status(503).json({ success: false, error: 'AutoIngest no disponible' });
        const { intervalMs = 10000 } = req.body || {};
        res.json({ success: true, ...mod.startWatching({ intervalMs }) });
    });

    app.post('/lang-neural/auto/stop', (req, res) => {
        const mod = (options.getAutoIngest && options.getAutoIngest()) || null;
        if (!mod) return res.status(503).json({ success: false, error: 'AutoIngest no disponible' });
        res.json({ success: true, ...mod.stopWatching() });
    });

    app.post('/lang-neural/auto/checkpoint', async (req, res) => {
        const mod = (options.getAutoIngest && options.getAutoIngest()) || null;
        if (!mod) return res.status(503).json({ success: false, error: 'AutoIngest no disponible' });
        try {
            const r = await mod.saveCheckpoint();
            res.json({ success: true, ...r });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    console.log('🧠 LangNeuralTrainRoutes registradas (/lang-neural/train, /predict, /evaluate, /checkpoint, /load)');
}

export default registerLangNeuralTrainRoutes;
