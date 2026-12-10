// src/ai/LangNeuralAutoIngest.js
// V1.0 — Ingesta automática y continua del corpus al LanguageNeuralBridge.
//
// · bootstrap(): al arrancar, lee corpus.jsonl entero en background
// · startWatching(): cada N ms mira si el archivo creció (tail incremental)
// · saveCheckpoint()/loadCheckpoint(): vocabulario + offset persistidos
//
// No bloquea el arranque del server: todo corre en setImmediate y lotes.

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';
import { languageNeuralBridge } from './LanguageNeuralBridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const CORPUS_FILE = path.join(ROOT, 'exports', 'training', 'corpus.jsonl');
const CHECKPOINT_DIR = path.join(ROOT, 'exports', 'lang-neural');
const CHECKPOINT_FILE = path.join(CHECKPOINT_DIR, 'vocab-checkpoint.json');

const DEFAULT_WEIGHT = 3.0;
const MAX_WORDS_PER_LINE = 200;
const BATCH_WORDS = 50000;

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

function extractText(ex) {
    const parts = [];
    if (typeof ex.output === 'string') parts.push(ex.output);
    if (typeof ex.userMessage === 'string') parts.push(ex.userMessage);
    if (typeof ex.deliberation === 'string') parts.push(ex.deliberation);
    if (typeof ex.plan === 'string') parts.push(ex.plan);
    if (typeof ex.input === 'string') parts.push(ex.input);
    return parts.join(' ');
}

export class LangNeuralAutoIngest {
    constructor({ bridge = languageNeuralBridge, corpusFile = CORPUS_FILE, weight = DEFAULT_WEIGHT } = {}) {
        this.bridge = bridge;
        this.corpusFile = corpusFile;
        this.weight = weight;

        this._offset = 0;            // bytes ya procesados
        this._watchTimer = null;
        this._running = false;
        this._stats = {
            bootstrapped: false,
            lastBootstrapAt: null,
            lastWatchAt: null,
            linesProcessed: 0,
            wordsIngested: 0,
            errors: 0,
            lastError: null,
        };
    }

    // ---------- checkpoint ----------
    async loadCheckpoint() {
        try {
            if (!fs.existsSync(CHECKPOINT_FILE)) return { loaded: false };
            const raw = JSON.parse(fs.readFileSync(CHECKPOINT_FILE, 'utf8'));
            this.bridge.wordVectors = new Map(
                (raw.vocab || []).map(([w, v]) => [
                    w,
                    v instanceof Uint8Array ? v :
                    Array.isArray(v) ? new Uint8Array(v) :
                    (v && typeof v === 'object') ? new Uint8Array(Object.values(v)) :
                    new Uint8Array(128)
                ])
            );
            this.bridge.wordFreq    = new Map(raw.wordFreq || []);
            this._offset = raw.offset || 0;
            this._stats = Object.assign(this._stats, raw.stats || {});

            // [FIX] Cargar transiciones en el SNN
            if (raw.transitions && Array.isArray(raw.transitions)) {
                try {
                    const { systemCore } = await import('../core/SystemCore.js');
                    const snn = systemCore?.snnLanguageModel || systemCore?.modules?.get?.('snnLanguageModel');
                    if (snn) {
                        snn._transitions = new Map(raw.transitions);
                        console.log(`[LangNeuralAutoIngest] Cargadas ${snn._transitions.size} transiciones en SNN`);
                    } else {
                        console.warn('[LangNeuralAutoIngest] SNN no disponible para cargar transiciones');
                    }
                } catch (e) {
                    console.warn('[LangNeuralAutoIngest] Error cargando transiciones:', e.message);
                }
            }

            console.log(`[LangNeuralAutoIngest] Checkpoint cargado: vocab=${this.bridge.wordVectors.size}, offset=${this._offset}, transitions=${raw.transitions?.length || 0}`);
            return { loaded: true, vocabSize: this.bridge.wordVectors.size, offset: this._offset, transitions: raw.transitions?.length || 0 };
        } catch (e) {
            console.warn('[LangNeuralAutoIngest] loadCheckpoint error:', e.message);
            return { loaded: false, error: e.message };
        }
    }

    async saveCheckpoint() {
        try {
            if (!fs.existsSync(CHECKPOINT_DIR)) fs.mkdirSync(CHECKPOINT_DIR, { recursive: true });
            const data = {
                savedAt: Date.now(),
                offset: this._offset,
                vocab: Array.from(this.bridge.wordVectors.entries()).map(([w, v]) => [
                    w,
                    v instanceof Uint8Array ? Array.from(v) : 
                    (Array.isArray(v) ? v : 
                    (v && typeof v === 'object' ? Object.values(v) : []))
                ]),
                wordFreq: Array.from(this.bridge.wordFreq.entries()),
                stats: this._stats,
            };
            fs.writeFileSync(CHECKPOINT_FILE, JSON.stringify(data));
            console.log(`[LangNeuralAutoIngest] Checkpoint guardado: vocab=${this.bridge.wordVectors.size}, offset=${this._offset}`);
            return { path: CHECKPOINT_FILE, bytes: fs.statSync(CHECKPOINT_FILE).size };
        } catch (e) {
            console.warn('[LangNeuralAutoIngest] saveCheckpoint error:', e.message);
            return { error: e.message };
        }
    }

    // ---------- bootstrap ----------
    async bootstrap({ limit = null, onProgress = null } = {}) {
        if (this._running) return { skipped: true, reason: 'already_running' };

        // [FIX AUTOSTART v3] Esperar a que el bridge esté attached antes de procesar
        if (!this.bridge.isAttached) {
            console.log('[LangNeuralAutoIngest] bridge no attached, esperando hasta 60s...');
            const deadline = Date.now() + 60000;
            while (!this.bridge.isAttached && Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 1000));
            }
            if (!this.bridge.isAttached) {
                console.warn('[LangNeuralAutoIngest] bridge sigue sin attached tras 60s, abortando bootstrap');
                return { ok: false, error: 'bridge_not_attached' };
            }
            console.log('[LangNeuralAutoIngest] bridge attached, continuando bootstrap');
        }

        if (!fs.existsSync(this.corpusFile)) {
            console.warn(`[LangNeuralAutoIngest] corpus no existe: ${this.corpusFile}`);
            return { ok: false, error: 'corpus_not_found' };
        }
        this._running = true;
        this._stats.bootstrapped = true;
        this._stats.lastBootstrapAt = Date.now();

        try {
            const rl = readline.createInterface({
                input: fs.createReadStream(this.corpusFile, { encoding: 'utf8', start: 0 }),
                crlfDelay: Infinity,
            });

            let processed = 0, words = 0, batch = [];
            let bytesConsumed = 0;

            for await (const line of rl) {
                if (!this._running) break;
                processed++;
                if (limit && processed > limit) break;
                bytesConsumed += Buffer.byteLength(line, 'utf8') + 1;

                let ex; try { ex = JSON.parse(line); } catch (_) { continue; }
                const text = extractText(ex);
                const tokens = tokenize(text);
                if (!tokens.length) continue;

                batch.push(...tokens);
                if (batch.length >= BATCH_WORDS) {
                    this._flushBatch(batch);
                    words += batch.length;
                    batch = [];
                    await new Promise(r => setImmediate(r));
                    if (onProgress && processed % 500 === 0) onProgress({ processed, words });
                }
            }
            if (batch.length) { this._flushBatch(batch); words += batch.length; }

            this._offset = bytesConsumed;
            this._stats.linesProcessed += processed;
            this._stats.wordsIngested += words;

            console.log(`[LangNeuralAutoIngest] Bootstrap completado: ${processed} líneas, ${words} palabras, vocab=${this.bridge.wordVectors.size}`);
            return { ok: true, processed, words, vocabSize: this.bridge.wordVectors.size };
        } catch (e) {
            this._stats.errors++;
            this._stats.lastError = e.message;
            console.warn('[LangNeuralAutoIngest] bootstrap error:', e.message);
            return { ok: false, error: e.message };
        } finally {
            this._running = false;
        }
    }

    // ---------- tail incremental ----------
    async _tailOnce() {
        if (!this.bridge.isAttached) return { added: 0, reason: 'bridge_not_attached' };
        if (!fs.existsSync(this.corpusFile)) return { added: 0 };
        const stat = fs.statSync(this.corpusFile);
        if (stat.size <= this._offset) return { added: 0 };

        const stream = fs.createReadStream(this.corpusFile, {
            encoding: 'utf8',
            start: this._offset,
            end: stat.size - 1,
        });
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        let added = 0, words = 0, batch = [];
        let consumed = 0;

        for await (const line of rl) {
            consumed += Buffer.byteLength(line, 'utf8') + 1;
            let ex; try { ex = JSON.parse(line); } catch (_) { continue; }
            const text = extractText(ex);
            const tokens = tokenize(text);
            if (!tokens.length) continue;
            batch.push(...tokens);
            added++;
            if (batch.length >= BATCH_WORDS) {
                this._flushBatch(batch);
                words += batch.length;
                batch = [];
                await new Promise(r => setImmediate(r));
            }
        }
        if (batch.length) { this._flushBatch(batch); words += batch.length; }

        this._offset += consumed;
        if (added > 0) {
            this._stats.linesProcessed += added;
            this._stats.wordsIngested += words;
            console.log(`[LangNeuralAutoIngest] Tail: +${added} líneas, +${words} palabras, vocab=${this.bridge.wordVectors.size}`);
        }
        return { added, words, vocabSize: this.bridge.wordVectors.size };
    }

    startWatching({ intervalMs = 10000 } = {}) {
        if (this._watchTimer) return { started: false, reason: 'already_watching' };
        this._watchTimer = setInterval(async () => {
            try {
                await this._tailOnce();
                this._stats.lastWatchAt = Date.now();
            } catch (e) {
                this._stats.errors++;
                this._stats.lastError = e.message;
            }
        }, intervalMs);
        console.log(`[LangNeuralAutoIngest] Watching cada ${intervalMs}ms → ${this.corpusFile}`);
        return { started: true, intervalMs };
    }

    stopWatching() {
        if (this._watchTimer) { clearInterval(this._watchTimer); this._watchTimer = null; }
        return { stopped: true };
    }

    // ---------- helpers ----------
    _flushBatch(words) {
        this._flushCalls = (this._flushCalls || 0) + 1;
        this._flushSkipped = this._flushSkipped || 0;
        this._flushOk = this._flushOk || 0;
        this._flushFail = this._flushFail || 0;

        if (!this.bridge.isAttached) {
            this._flushSkipped++;
            if (this._flushSkipped <= 3 || this._flushSkipped % 100 === 0) {
                console.warn(`[LangNeuralAutoIngest] _flushBatch SKIP (bridge no attached) calls=${this._flushCalls} skipped=${this._flushSkipped} vocab=${this.bridge.wordVectors.size}`);
            }
            return;
        }
        for (const w of words) {
            try {
                const r = this.bridge.comprehendToSpikes(w, this.weight);
                if (r) this._flushOk++; else this._flushFail++;
            } catch (e) { this._flushFail++; }
        }
        try { this.bridge.flush(); } catch (_) {}
        if (this._flushCalls % 10 === 0 || this._flushOk + this._flushFail <= 10) {
            console.warn(`[LangNeuralAutoIngest] _flushBatch calls=${this._flushCalls} ok=${this._flushOk} fail=${this._flushFail} skipped=${this._flushSkipped} vocab=${this.bridge.wordVectors.size}`);
        }
    }

    getStatus() {
        return {
            running: this._running,
            watching: !!this._watchTimer,
            offset: this._offset,
            corpusFile: this.corpusFile,
            vocabSize: this.bridge.wordVectors.size,
            bridgeAttached: this.bridge.isAttached,
            stats: { ...this._stats },
        };
    }
}

export default LangNeuralAutoIngest;
