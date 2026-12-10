// src/api/LangNeuralCorpus.js
// V1.0 — Ingesta masiva del corpus/training/miner al LanguageNeuralBridge.
//
// Fuentes:
//   - corpus:   exports/training/corpus.jsonl (streaming, JSON Lines)
//   - training: trainingCorpus.getRecent(limit) (vía API del módulo)
//   - miner:    styleMiner.getStyleProfile() + triggerMine()
//   - all:      las tres en orden
//
// El ingest corre en background. Consulta /lang-neural/ingest/status.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import readline from 'readline';
import { languageNeuralBridge } from '../ai/LanguageNeuralBridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const CORPUS_FILE = path.join(ROOT, 'exports', 'training', 'corpus.jsonl');
const DEFAULT_WEIGHT = 3.0;           // supera MIN_DECODE_SCORE=3 en 1 pasada
const DEFAULT_BATCH_SIZE = 500;       // palabras por lote (flush periódico)
const MAX_WORDS_PER_LINE = 200;

// ---------- estado global del ingest (uno a la vez) ----------
let _ingest = null;

function _newIngest(source, opts) {
    return {
        source,
        startedAt: Date.now(),
        finishedAt: null,
        running: true,
        totalLines: 0,
        processedLines: 0,
        wordsIngested: 0,
        uniqueWords: 0,
        decodeAccepted: 0,
        decodeRejected: 0,
        error: null,
        options: { ...opts },
        log: [],
    };
}

function _log(ingest, msg) {
    const line = `[${new Date().toISOString()}] ${msg}`;
    ingest.log.push(line);
    if (ingest.log.length > 200) ingest.log.shift();
    console.log('[LangNeural/ingest]', msg);
}

function tokenize(text) {
    if (typeof text !== 'string' || !text) return [];
    return text
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9áéíóúñü\s]/gi, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 2 && w.length <= 40)
        .slice(0, MAX_WORDS_PER_LINE);
}

function _extractTextFromExample(ex) {
    // Campos que nos interesan del corpus.jsonl
    const parts = [];
    if (typeof ex.output === 'string') parts.push(ex.output);
    if (typeof ex.userMessage === 'string') parts.push(ex.userMessage);
    if (typeof ex.deliberation === 'string') parts.push(ex.deliberation);
    if (typeof ex.plan === 'string') parts.push(ex.plan);
    if (typeof ex.input === 'string') parts.push(ex.input);
    return parts.join(' ');
}

// ---------- ingest desde corpus.jsonl (streaming) ----------
async function _ingestCorpus(ingest, opts) {
    if (!fs.existsSync(CORPUS_FILE)) {
        throw new Error(`corpus.jsonl no existe en ${CORPUS_FILE}`);
    }
    _log(ingest, `Abriendo ${CORPUS_FILE}`);

    const rl = readline.createInterface({
        input: fs.createReadStream(CORPUS_FILE, { encoding: 'utf8' }),
        crlfDelay: Infinity,
    });

    let pendingBatch = [];
    let lineIdx = 0;
    const weight = opts.weight;

    for await (const line of rl) {
        if (!ingest.running) break;
        lineIdx++;
        if (opts.limit && lineIdx > opts.limit) break;

        let ex;
        try { ex = JSON.parse(line); } catch (_) { continue; }

        const text = _extractTextFromExample(ex);
        const words = tokenize(text);
        if (words.length === 0) continue;

        pendingBatch.push(...words);
        ingest.processedLines++;

        if (pendingBatch.length >= DEFAULT_BATCH_SIZE) {
            _flushBatch(ingest, pendingBatch, weight);
            pendingBatch = [];
            // Cede el event loop cada lote
            await new Promise(r => setImmediate(r));
        }

        if (lineIdx % 500 === 0) {
            _log(ingest, `Línea ${lineIdx} · palabras ${ingest.wordsIngested} · únicas ${ingest.uniqueWords}`);
        }
    }

    if (pendingBatch.length > 0) _flushBatch(ingest, pendingBatch, weight);

    _log(ingest, `Corpus procesado: ${ingest.processedLines}/${lineIdx} líneas · ${ingest.wordsIngested} palabras`);
}

// ---------- ingest desde TrainingCorpus.getRecent ----------
async function _ingestTraining(ingest, opts, trainingCorpus) {
    if (!trainingCorpus || typeof trainingCorpus.getRecent !== 'function') {
        throw new Error('trainingCorpus no disponible o sin getRecent()');
    }
    const limit = opts.limit || 5000;
    _log(ingest, `trainingCorpus.getRecent(${limit})…`);
    const examples = trainingCorpus.getRecent(limit) || [];
    _log(ingest, `Obtenidos ${examples.length} ejemplos`);
    _ingestExamples(ingest, examples, opts.weight);
}

// ---------- ingest desde StyleMiner ----------
async function _ingestMiner(ingest, opts, styleMiner) {
    if (!styleMiner || typeof styleMiner.getStyleProfile !== 'function') {
        throw new Error('styleMiner no disponible o sin getStyleProfile()');
    }
    _log(ingest, 'styleMiner.getStyleProfile()…');
    const profile = styleMiner.getStyleProfile() || {};
    const parts = [];
    if (Array.isArray(profile.openings)) parts.push(profile.openings.join(' '));
    if (Array.isArray(profile.closings)) parts.push(profile.closings.join(' '));
    if (Array.isArray(profile.connectors)) parts.push(profile.connectors.join(' '));
    if (typeof profile.dominantRegister === 'string') parts.push(profile.dominantRegister);
    const text = parts.join(' ');
    const words = tokenize(text);
    if (words.length === 0) {
        _log(ingest, 'StyleMiner sin perfil útil (sin n-gramas aún)');
        return;
    }
    _flushBatch(ingest, words, opts.weight);
    _log(ingest, `Miner: ${words.length} palabras ingestadas del perfil de estilo`);
}

// ---------- helpers comunes ----------
function _flushBatch(ingest, words, weight) {
    for (const w of words) {
        if (!w) continue;
        languageNeuralBridge.comprehendToSpikes(w, weight);
        ingest.wordsIngested++;
    }
    // Cada flush dispara el procesamiento del buffer
    try {
        const injected = languageNeuralBridge.flush();
        if (injected) ingest.injectedBatches = (ingest.injectedBatches || 0) + 1;
        const decoded = languageNeuralBridge.decodeFromSpikes();
        if (decoded) ingest.decodeAccepted++;
        else ingest.decodeRejected++;
    } catch (_) {}
    const state = languageNeuralBridge.getState();
    ingest.uniqueWords = state.vocabSize;
}

function _ingestExamples(ingest, examples, weight) {
    let batch = [];
    for (const ex of examples) {
        const text = _extractTextFromExample(ex);
        const words = tokenize(text);
        if (!words.length) continue;
        batch.push(...words);
        ingest.processedLines++;
        if (batch.length >= DEFAULT_BATCH_SIZE) {
            _flushBatch(ingest, batch, weight);
            batch = [];
        }
    }
    if (batch.length) _flushBatch(ingest, batch, weight);
}

// ---------- runner principal (background) ----------
async function _runIngest(source, opts, deps) {
    const ingest = _newIngest(source, opts);
    _ingest = ingest;
    _log(ingest, `INICIO source=${source} limit=${opts.limit || '∞'} weight=${opts.weight}`);
    try {
        if (source === 'corpus' || source === 'all') {
            await _ingestCorpus(ingest, opts);
        }
        if (source === 'training' || source === 'all') {
            await _ingestTraining(ingest, opts, deps.trainingCorpus);
        }
        if (source === 'miner' || source === 'all') {
            await _ingestMiner(ingest, opts, deps.styleMiner);
        }
        _log(ingest, `FIN OK · ${ingest.wordsIngested} palabras · vocab=${ingest.uniqueWords}`);
    } catch (err) {
        ingest.error = err.message;
        _log(ingest, `ERROR: ${err.message}`);
    } finally {
        ingest.running = false;
        ingest.finishedAt = Date.now();
    }
}

// ---------- API pública ----------
export function registerLangNeuralCorpusRoutes(app, options = {}) {
    const deps = {
        trainingCorpus: options.trainingCorpus || null,
        styleMiner: options.styleMiner || null,
        requireAdmin: typeof options.requireAdmin === 'function'
            ? options.requireAdmin
            : (req, res, next) => next(),
    };

    // POST /lang-neural/ingest
    app.post('/lang-neural/ingest', deps.requireAdmin, async (req, res) => {
        try {
            if (_ingest && _ingest.running) {
                return res.status(409).json({
                    success: false,
                    error: 'Ya hay un ingest corriendo',
                    status: _ingest,
                });
            }
            const body = req.body || {};
            const source = String(body.source || 'corpus').toLowerCase();
            if (!['corpus', 'training', 'miner', 'all'].includes(source)) {
                return res.status(400).json({
                    success: false,
                    error: `source inválido: ${source}. Usa: corpus|training|miner|all`,
                });
            }
            const opts = {
                limit: Number.isFinite(body.limit) ? body.limit : null,
                weight: Number.isFinite(body.weight) ? body.weight : DEFAULT_WEIGHT,
            };
            // Lanza en background
            setImmediate(() => { _runIngest(source, opts, deps).catch(() => {}); });
            // Da 100ms para que _ingest se cree
            await new Promise(r => setTimeout(r, 100));
            res.json({
                success: true,
                message: `Ingest lanzado: ${source}`,
                status: _ingest,
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // GET /lang-neural/ingest/status
    app.get('/lang-neural/ingest/status', (req, res) => {
        if (!_ingest) {
            return res.json({ success: true, running: false, message: 'Sin ingest en curso' });
        }
        const durationMs = (_ingest.finishedAt || Date.now()) - _ingest.startedAt;
        res.json({
            success: true,
            running: _ingest.running,
            source: _ingest.source,
            startedAt: _ingest.startedAt,
            finishedAt: _ingest.finishedAt,
            durationMs,
            processedLines: _ingest.processedLines,
            totalLines: _ingest.totalLines,
            wordsIngested: _ingest.wordsIngested,
            uniqueWords: _ingest.uniqueWords,
            decodeAccepted: _ingest.decodeAccepted,
            decodeRejected: _ingest.decodeRejected,
            error: _ingest.error,
            options: _ingest.options,
            bridge: languageNeuralBridge.getState(),
            log: _ingest.log.slice(-20),
        });
    });

    // POST /lang-neural/ingest/cancel
    app.post('/lang-neural/ingest/cancel', deps.requireAdmin, (req, res) => {
        if (!_ingest || !_ingest.running) {
            return res.json({ success: true, message: 'No hay ingest corriendo' });
        }
        _ingest.running = false;
        res.json({ success: true, message: 'Cancelación solicitada' });
    });

    console.log('📚 LangNeuralCorpus: rutas /lang-neural/ingest* registradas');
}

export default registerLangNeuralCorpusRoutes;
