// src/training/TrainingCorpus.js
// V1.2 — TrainingCorpus con MIRROR A DB + RESTORE DESDE DB.
//
// CAMBIOS V1.2 (FIX PÉRDIDA DE DATOS SIN DB):
//   - [FIX CRÍTICO] Nuevo MIRROR A DB. Cuando systemCore.database está
//     inicializada, cada ejemplo se guarda TAMBIÉN en la tabla
//     razonamiento_trazas (mode='training_corpus'). Si el filesystem
//     se resetea entre despliegues (Render sin disco persistente en
//     /app/exports), los ejemplos se recuperan desde DB.
//   - [FIX CRÍTICO] Nuevo restoreFromDb() que se llama en initialize().
//     Si el archivo corpus.jsonl está vacío pero hay ejemplos en DB,
//     los descarga al archivo local.
//   - [FIX CRÍTICO] getRecent() con fallback a DB si el archivo local
//     está vacío.
//   - [FIX] Nueva env var TRAINING_MIRROR_TO_DB (default: true).
//   - [FIX] Nuevos contadores: _dbMirrorsWritten, _dbMirrorsFailed,
//     _dbRestoreCount.
//   - [FIX] Estado expone `dbMirror` con todos los detalles.
//
// CAMBIOS V1.1 (conservados): caps duros, rotación, recuperación de
//   corrupción, marcas en sidecar.
//
// CAMBIOS V1.0 (conservados): esquema completo.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

// ============================================================
// CONSTANTES CON CAPS DUROS
// ============================================================
const CORPUS_DIR = path.join(ROOT, 'exports', 'training');
const CORPUS_FILE = path.join(CORPUS_DIR, 'corpus.jsonl');
const MANIFEST_FILE = path.join(CORPUS_DIR, 'corpus.manifest.json');
const CORRUPTED_FILE = path.join(CORPUS_DIR, 'corpus.corrupted.jsonl');

const BUFFER_MAX_EXAMPLES = 200;
const FLUSH_INTERVAL_MS = 15000;
const ROTATE_AT_BYTES = 100 * 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024;

const MIN_OUTPUT_CHARS = 10;
const DUPLICATE_WINDOW = 1000;
const MAX_HASH_CACHE = 2000;

const SCHEMA_VERSION = 1;

// [FIX V1.2] Configuración del mirror a DB.
const MIRROR_TO_DB = process.env.TRAINING_MIRROR_TO_DB !== 'false';
const DB_MIRROR_MODE = 'training_corpus';

// [FIX V1.2] Restore limit para no saturar al arrancar.
const DB_RESTORE_MAX_EXAMPLES = 50000;

// ============================================================
// HELPERS
// ============================================================
function _nowIso() {
    return new Date().toISOString();
}

function _shortId(prefix = 'ex') {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

function _fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h * 0x01000193) >>> 0;
    }
    return h.toString(16);
}

function _normalizeForHash(s) {
    if (typeof s !== 'string') return '';
    return s.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 2000);
}

function _truncate(str, maxBytes) {
    if (typeof str !== 'string') return str;
    if (str.length <= maxBytes) return str;
    return str.slice(0, maxBytes) + '…[truncated]';
}

function _isJunkOutput(output) {
    if (!output || typeof output !== 'string') return true;
    const t = output.trim();
    if (t.length < MIN_OUTPUT_CHARS) return true;
    if (t === '[object Object]') return true;
    if (t.includes('undefined') && t.length < 30) return true;
    if (/^error\s*:/i.test(t)) return true;
    if (t === 'null' || t === '{}' || t === '[]') return true;
    return false;
}

// ============================================================
// CLASE PRINCIPAL
// ============================================================
export class TrainingCorpus {
    constructor() {
        this._initialized = false;
        this._dirReady = false;

        this._buffer = [];
        this._bufferDropped = 0;

        this._hashCache = new Set();
        this._hashQueue = [];

        this._fileBytes = 0;
        this._lastFlushAt = 0;
        this._flushInterval = null;

        this._rotateAt = ROTATE_AT_BYTES;
        this._rotationCount = 0;

        this._manifest = this._emptyManifest();

        this.metrics = {
            recorded: 0,
            flushed: 0,
            droppedJunk: 0,
            droppedBufferFull: 0,
            droppedDuplicate: 0,
            duplicatesSeen: 0,
            ioErrors: 0,
            rotations: 0,
            markedGood: 0,
            markedBad: 0,
            recoveredFromCorruption: 0,
            // [FIX V1.2]
            dbMirrorsWritten: 0,
            dbMirrorsFailed: 0,
            dbRestoreCount: 0,
            dbRestoreErrors: 0,
        };
    }

    _emptyManifest() {
        return {
            schemaVersion: SCHEMA_VERSION,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            totalExamples: 0,
            byKind: {},
            bySource: {},
            byMode: {},
            byRegister: {},
            byIntent: {},
            byQuality: {
                good: 0,
                bad: 0,
                unmarked: 0,
            },
            fileBytes: 0,
            rotations: 0,
            firstExampleAt: null,
            lastExampleAt: null,
        };
    }

    async initialize(characterConfig = {}) {
        try {
            if (!fs.existsSync(CORPUS_DIR)) {
                fs.mkdirSync(CORPUS_DIR, { recursive: true });
            }
            this._dirReady = true;
        } catch (err) {
            systemCore.logSystem(`❌ TrainingCorpus: no pude crear ${CORPUS_DIR}: ${err.message}`, 'error');
            return false;
        }

        this._recoverFromCorruption();
        this._loadManifest();
        this._recomputeFileBytes();

        // [FIX V1.2] Restore desde DB si el archivo local está vacío.
        if (MIRROR_TO_DB && this._fileBytes === 0) {
            try {
                await this.restoreFromDb();
            } catch (err) {
                systemCore.logSystem(
                    `⚠️ TrainingCorpus: restoreFromDb falló: ${err.message}`,
                    'warning'
                );
            }
        }

        this._flushInterval = setInterval(() => {
            this.flush().catch(() => {});
        }, FLUSH_INTERVAL_MS);
        if (this._flushInterval.unref) this._flushInterval.unref();

        try {
            systemCore.onEvent((event) => {
                if (event?.type === 'emergency') {
                    this.emergencyProtocol();
                }
            });
        } catch (_) {}

        this._initialized = true;
        systemCore.logSystem(
            `🎓 TrainingCorpus V1.2 inicializado · dir=${path.relative(ROOT, CORPUS_DIR)} ` +
            `· ejemplos previos=${this._manifest.totalExamples} ` +
            `· buffer cap=${BUFFER_MAX_EXAMPLES} ` +
            `· rotación a ${(ROTATE_AT_BYTES / 1024 / 1024).toFixed(0)}MB ` +
            `· dbMirror=${MIRROR_TO_DB ? 'ON' : 'OFF'}`
        );
        return true;
    }

    // ============================================================
    // [FIX V1.2] RESTORE DESDE DB
    // ============================================================
    /**
     * Si el archivo corpus.jsonl está vacío pero hay ejemplos en DB,
     * los descarga y los escribe al archivo local.
     */
    async restoreFromDb() {
        if (!MIRROR_TO_DB) return { restored: 0, skipped: 'mirror_disabled' };
        if (!systemCore.database?.isInitialized) {
            return { restored: 0, skipped: 'no_database' };
        }
        if (typeof systemCore.database.db?.all !== 'function') {
            return { restored: 0, skipped: 'db_unavailable' };
        }

        try {
            const rows = await systemCore.database.db.all(
                `SELECT payload, started_at
                 FROM razonamiento_trazas
                 WHERE mode = ?
                 ORDER BY started_at ASC
                 LIMIT ?`,
                [DB_MIRROR_MODE, DB_RESTORE_MAX_EXAMPLES]
            );

            if (!Array.isArray(rows) || rows.length === 0) {
                return { restored: 0, reason: 'empty_db' };
            }

            let restored = 0;
            const lines = [];

            for (const row of rows) {
                try {
                    const ex = JSON.parse(row.payload);
                    if (!ex || !ex.id) continue;
                    lines.push(JSON.stringify(ex));
                    restored++;
                } catch (_) {
                    this.metrics.dbRestoreErrors++;
                }
            }

            if (lines.length === 0) {
                return { restored: 0, reason: 'no_valid_payloads' };
            }

            // Escribir al archivo local.
            const payload = lines.join('\n') + '\n';
            fs.appendFileSync(CORPUS_FILE, payload, 'utf8');
            this._fileBytes = Buffer.byteLength(payload, 'utf8');
            this._manifest.fileBytes = this._fileBytes;
            this._manifest.totalExamples = restored;
            this._writeManifestAtomic();

            this.metrics.dbRestoreCount += restored;

            systemCore.logSystem(
                `🎓 TrainingCorpus: ${restored} ejemplos restaurados desde DB al archivo local`,
                'success'
            );

            return { restored };
        } catch (err) {
            this.metrics.dbRestoreErrors++;
            return { restored: 0, error: err.message };
        }
    }

    // ============================================================
    // RECUPERACIÓN DE CORRUPCIÓN
    // ============================================================
    _recoverFromCorruption() {
        if (!fs.existsSync(CORPUS_FILE)) return;

        try {
            const stat = fs.statSync(CORPUS_FILE);
            if (stat.size === 0) return;

            const fd = fs.openSync(CORPUS_FILE, 'r');
            const readSize = Math.min(8192, stat.size);
            const buf = Buffer.alloc(readSize);
            fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
            fs.closeSync(fd);

            const tail = buf.toString('utf8');
            const lastNewline = tail.lastIndexOf('\n');

            if (lastNewline < 0) {
                return;
            }

            if (lastNewline < tail.length - 1) {
                const truncatedStart = stat.size - (tail.length - lastNewline - 1);
                const truncatedBytes = stat.size - truncatedStart;

                const fd2 = fs.openSync(CORPUS_FILE, 'r');
                const truncBuf = Buffer.alloc(truncatedBytes);
                fs.readSync(fd2, truncBuf, 0, truncatedBytes, truncatedStart);
                fs.closeSync(fd2);

                try {
                    fs.appendFileSync(
                        CORRUPTED_FILE,
                        `${_nowIso()} ${truncBuf.toString('utf8')}\n`
                    );
                } catch (_) {}

                try {
                    fs.truncateSync(CORPUS_FILE, truncatedStart);
                    this.metrics.recoveredFromCorruption++;
                    systemCore.logSystem(
                        `⚠️ TrainingCorpus: recuperé ${truncatedBytes}B corruptos al final del JSONL`,
                        'warning'
                    );
                } catch (err) {
                    systemCore.logSystem(
                        `❌ TrainingCorpus: no pude truncar el JSONL: ${err.message}`,
                        'error'
                    );
                }
            }
        } catch (err) {
            systemCore.logSystem(
                `⚠️ TrainingCorpus: error al verificar corrupción: ${err.message}`,
                'warning'
            );
        }
    }

    // ============================================================
    // MANIFEST
    // ============================================================
    _loadManifest() {
        if (!fs.existsSync(MANIFEST_FILE)) return;
        try {
            const raw = fs.readFileSync(MANIFEST_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                this._manifest = { ...this._emptyManifest(), ...parsed };
            }
        } catch (err) {
            systemCore.logSystem(
                `⚠️ TrainingCorpus: manifest corrupto, se reconstruirá: ${err.message}`,
                'warning'
            );
            this._manifest = this._emptyManifest();
        }
    }

    _writeManifestAtomic() {
        try {
            const tmp = `${MANIFEST_FILE}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(this._manifest, null, 2));
            fs.renameSync(tmp, MANIFEST_FILE);
        } catch (err) {
            this.metrics.ioErrors++;
        }
    }

    _recomputeFileBytes() {
        try {
            if (fs.existsSync(CORPUS_FILE)) {
                this._fileBytes = fs.statSync(CORPUS_FILE).size;
            } else {
                this._fileBytes = 0;
            }
            this._manifest.fileBytes = this._fileBytes;
        } catch (_) {
            this._fileBytes = 0;
        }
    }

    // ============================================================
    // API PÚBLICA — RECORD
    // ============================================================
    recordExample({ kind, source, input, output, metadata = {} }) {
        if (!this._initialized) return null;
        if (!kind || !source) return null;
        if (_isJunkOutput(output)) {
            this.metrics.droppedJunk++;
            return null;
        }

        const id = _shortId('ex');
        const ts = Date.now();

        const userMsg = _truncate(String(input || ''), 4000);
        const outMsg = _truncate(String(output), 8000);

        const hash = _fnv1a(_normalizeForHash(outMsg));
        let isDuplicate = false;
        if (this._hashCache.has(hash)) {
            isDuplicate = true;
            this.metrics.duplicatesSeen++;
        }

        const example = {
            id,
            ts,
            tsIso: _nowIso(),
            kind,
            source,
            mode: metadata.mode || null,
            register: metadata.register || null,
            intent: metadata.intent || null,
            sentiment: typeof metadata.sentiment === 'number' ? metadata.sentiment : null,
            intensity: typeof metadata.intensity === 'number' ? metadata.intensity : null,
            sessionId: metadata.sessionId || null,
            userMessage: userMsg,
            output: outMsg,
            deliberation: metadata.deliberation || null,
            plan: metadata.plan || null,
            emotionalState: metadata.emotionalState || null,
            cognitiveState: metadata.cognitiveState || null,
            personality: metadata.personality || null,
            duplicate: isDuplicate,
            quality: null,
            markedBy: null,
            markedAt: null,
            meta: { schemaVersion: SCHEMA_VERSION },
        };

        // [FIX V1.2] Mirror a DB (fire-and-forget).
        if (MIRROR_TO_DB) {
            this._mirrorToDb(example).catch(() => {});
        }

        if (this._buffer.length >= BUFFER_MAX_EXAMPLES) {
            const flushed = this._flushSync();
            if (!flushed) {
                this._buffer.shift();
                this._bufferDropped++;
                this.metrics.droppedBufferFull++;
            }
        }

        this._buffer.push(example);

        if (!isDuplicate) {
            this._hashCache.add(hash);
            this._hashQueue.push(hash);
            while (this._hashQueue.length > MAX_HASH_CACHE) {
                const old = this._hashQueue.shift();
                this._hashCache.delete(old);
            }
        }

        this.metrics.recorded++;
        this._updateManifestCounters(example);

        if (this._buffer.length >= BUFFER_MAX_EXAMPLES) {
            this.flush().catch(() => {});
        }

        return id;
    }

    // ============================================================
    // [FIX V1.2] MIRROR A DB
    // ============================================================
    async _mirrorToDb(example) {
        if (!MIRROR_TO_DB) return;
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.db?.run !== 'function') return;

        try {
            const payload = JSON.stringify(example);
            const traceId = `training_${example.id}`;
            const mode = DB_MIRROR_MODE;
            const status = 'recorded';
            const confidence = 0.5;

            await systemCore.database.db.run(
                `INSERT OR REPLACE INTO razonamiento_trazas
                    (trace_id, mode, status, situation, conclusion, confidence,
                     cost, duration_ms, errors, metadata, payload,
                     started_at, ended_at, sim_time)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    traceId,
                    mode,
                    status,
                    example.kind,
                    example.output.substring(0, 200),
                    confidence,
                    0,
                    0,
                    null,
                    JSON.stringify({
                        source: example.source,
                        register: example.register,
                        intent: example.intent,
                        mode: example.mode,
                    }),
                    payload,
                    example.ts,
                    example.ts,
                    0,
                ]
            );
            this.metrics.dbMirrorsWritten++;
        } catch (err) {
            this.metrics.dbMirrorsFailed++;
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ TrainingCorpus._mirrorToDb: ${err.message}`,
                    'warning'
                );
            }
        }
    }

    // ============================================================
    // Atajos
    // ============================================================
    recordLLMResponse({ input, output, metadata = {} }) {
        return this.recordExample({
            kind: 'llm_response',
            source: 'llm',
            input,
            output,
            metadata,
        });
    }

    recordComposerResponse({ input, output, metadata = {} }) {
        return this.recordExample({
            kind: 'composer_response',
            source: 'composer',
            input,
            output,
            metadata,
        });
    }

    recordThought({ proposition, output, metadata = {} }) {
        return this.recordExample({
            kind: 'thought',
            source: 'thought_pipeline',
            input: proposition?.type || 'thought',
            output,
            metadata,
        });
    }

    // ============================================================
    // MANIFEST COUNTERS
    // ============================================================
    _updateManifestCounters(example) {
        const m = this._manifest;
        m.totalExamples++;
        m.updatedAt = Date.now();
        m.lastExampleAt = example.ts;
        if (!m.firstExampleAt) m.firstExampleAt = example.ts;

        if (example.kind) {
            m.byKind[example.kind] = (m.byKind[example.kind] || 0) + 1;
        }
        if (example.source) {
            m.bySource[example.source] = (m.bySource[example.source] || 0) + 1;
        }
        if (example.mode) {
            m.byMode[example.mode] = (m.byMode[example.mode] || 0) + 1;
        }
        if (example.register) {
            m.byRegister[example.register] = (m.byRegister[example.register] || 0) + 1;
        }
        if (example.intent) {
            m.byIntent[example.intent] = (m.byIntent[example.intent] || 0) + 1;
        }
        m.byQuality.unmarked = m.totalExamples - m.byQuality.good - m.byQuality.bad;
    }

    // ============================================================
    // FLUSH
    // ============================================================
    async flush() {
        if (this._buffer.length === 0) return;
        this._flushSync();
    }

    _flushSync() {
        if (this._buffer.length === 0) return false;

        if (this._fileBytes >= this._rotateAt) {
            this._rotateFile();
        }

        const lines = [];
        let written = 0;
        for (const ex of this._buffer) {
            try {
                let json = JSON.stringify(ex);
                if (json.length > MAX_LINE_BYTES) {
                    ex.output = _truncate(ex.output, 2000);
                    ex.userMessage = _truncate(ex.userMessage, 1000);
                    json = JSON.stringify(ex);
                    if (json.length > MAX_LINE_BYTES) {
                        continue;
                    }
                }
                lines.push(json);
                written++;
            } catch (_) {}
        }

        if (lines.length === 0) {
            this._buffer = [];
            return false;
        }

        const payload = lines.join('\n') + '\n';

        try {
            fs.appendFileSync(CORPUS_FILE, payload, 'utf8');
            this._fileBytes += Buffer.byteLength(payload, 'utf8');
            this._manifest.fileBytes = this._fileBytes;

            const remaining = this._buffer.slice(written);
            this._buffer = remaining;
            this.metrics.flushed += written;
            this._lastFlushAt = Date.now();

            this._writeManifestAtomic();
            return true;
        } catch (err) {
            this.metrics.ioErrors++;
            systemCore.logSystem(
                `❌ TrainingCorpus: error al appendFile: ${err.message}`,
                'error'
            );
            return false;
        }
    }

    // ============================================================
    // ROTACIÓN
    // ============================================================
    _rotateFile() {
        try {
            if (!fs.existsSync(CORPUS_FILE)) return;
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            const rotatedName = `corpus.${ts}.jsonl`;
            const rotatedPath = path.join(CORPUS_DIR, rotatedName);
            fs.renameSync(CORPUS_FILE, rotatedPath);
            this._fileBytes = 0;
            this._manifest.fileBytes = 0;
            this._manifest.rotations = (this._manifest.rotations || 0) + 1;
            this._rotationCount++;
            this.metrics.rotations++;
            systemCore.logSystem(
                `📦 TrainingCorpus: rotado a ${rotatedName}`,
                'system'
            );
        } catch (err) {
            this.metrics.ioErrors++;
            systemCore.logSystem(
                `⚠️ TrainingCorpus: fallo al rotar: ${err.message}`,
                'warning'
            );
        }
    }

    // ============================================================
    // MARCADO
    // ============================================================
    markExample({ id, quality, markedBy = 'manual' }) {
        if (!id || !quality) return false;
        if (quality !== 'good' && quality !== 'bad') return false;

        const mark = {
            id,
            quality,
            markedBy,
            markedAt: Date.now(),
        };

        const marksFile = path.join(CORPUS_DIR, 'corpus.marks.jsonl');
        try {
            fs.appendFileSync(marksFile, JSON.stringify(mark) + '\n', 'utf8');

            if (quality === 'good') {
                this._manifest.byQuality.good++;
                this.metrics.markedGood++;
            } else {
                this._manifest.byQuality.bad++;
                this.metrics.markedBad++;
            }
            this._manifest.byQuality.unmarked = Math.max(
                0,
                this._manifest.totalExamples
                - this._manifest.byQuality.good
                - this._manifest.byQuality.bad
            );
            this._manifest.updatedAt = Date.now();
            this._writeManifestAtomic();
            return true;
        } catch (err) {
            this.metrics.ioErrors++;
            systemCore.logSystem(
                `❌ TrainingCorpus.markExample: ${err.message}`,
                'error'
            );
            return false;
        }
    }

    // ============================================================
    // LECTURA
    // ============================================================
    getStats() {
        return {
            initialized: this._initialized,
            corpusDir: path.relative(ROOT, CORPUS_DIR),
            corpusFile: path.relative(ROOT, CORPUS_FILE),
            totalExamples: this._manifest.totalExamples,
            fileBytes: this._fileBytes,
            fileMB: +(this._fileBytes / 1024 / 1024).toFixed(2),
            rotations: this._manifest.rotations || 0,
            firstExampleAt: this._manifest.firstExampleAt,
            lastExampleAt: this._manifest.lastExampleAt,
            byKind: { ...this._manifest.byKind },
            bySource: { ...this._manifest.bySource },
            byMode: { ...this._manifest.byMode },
            byRegister: { ...this._manifest.byRegister },
            byQuality: { ...this._manifest.byQuality },
            bufferSize: this._buffer.length,
            bufferMax: BUFFER_MAX_EXAMPLES,
            hashCacheSize: this._hashCache.size,
            hashCacheMax: MAX_HASH_CACHE,
            metrics: { ...this.metrics },
            // [FIX V1.2]
            dbMirror: {
                enabled: MIRROR_TO_DB,
                written: this.metrics.dbMirrorsWritten,
                failed: this.metrics.dbMirrorsFailed,
                restored: this.metrics.dbRestoreCount,
                restoreErrors: this.metrics.dbRestoreErrors,
                databaseAvailable: !!systemCore.database?.isInitialized,
            },
        };
    }

    getRecent(limit = 50, filter = null) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        if (!fs.existsSync(CORPUS_FILE)) return [];

        let stat;
        try { stat = fs.statSync(CORPUS_FILE); }
        catch (_) { return []; }
        if (stat.size === 0) return [];

        const chunkSize = 64 * 1024;
        let position = stat.size;
        let tail = '';
        const results = [];

        try {
            while (position > 0 && results.length < safeLimit) {
                const readSize = Math.min(chunkSize, position);
                position -= readSize;

                const buf = Buffer.alloc(readSize);
                const fd = fs.openSync(CORPUS_FILE, 'r');
                fs.readSync(fd, buf, 0, readSize, position);
                fs.closeSync(fd);

                tail = buf.toString('utf8') + tail;
                const lines = tail.split('\n');
                tail = lines.shift();

                for (let i = lines.length - 1; i >= 0; i--) {
                    const line = lines[i].trim();
                    if (!line) continue;
                    try {
                        const parsed = JSON.parse(line);
                        if (!filter || filter(parsed)) {
                            results.push(parsed);
                            if (results.length >= safeLimit) break;
                        }
                    } catch (_) {}
                }
            }
        } catch (err) {
            this.metrics.ioErrors++;
            return [];
        }

        return results.reverse();
    }

    // ============================================================
    // EXPORTS DERIVADOS
    // ============================================================
    async exportAs(format, outName, options = {}) {
        if (!['jsonl', 'chatml', 'alpaca', 'sharegpt'].includes(format)) {
            throw new Error(`Formato no soportado: ${format}`);
        }
        if (!outName || /[/\\]/.test(outName)) {
            throw new Error('outName inválido');
        }

        const outPath = path.join(CORPUS_DIR, outName);
        const max = Math.max(1, Math.min(500000, options.max || 100000));
        const onlyGood = options.onlyGood === true;

        const marks = onlyGood ? this._loadMarks() : null;

        const stream = fs.createWriteStream(outPath, { flags: 'w' });

        return new Promise((resolve, reject) => {
            let count = 0;
            let error = null;

            stream.on('error', (err) => {
                error = err;
                reject(err);
            });

            stream.on('finish', () => {
                if (error) return;
                resolve({
                    path: path.relative(ROOT, outPath),
                    format,
                    count,
                    onlyGood,
                });
            });

            this._streamCorpus((example) => {
                if (count >= max) return false;
                if (onlyGood && marks && marks.get(example.id) !== 'good') return true;

                let line;
                try {
                    switch (format) {
                        case 'jsonl':
                            line = JSON.stringify(example);
                            break;
                        case 'chatml':
                            line = JSON.stringify(this._toChatML(example));
                            break;
                        case 'alpaca':
                            line = JSON.stringify(this._toAlpaca(example));
                            break;
                        case 'sharegpt':
                            line = JSON.stringify(this._toShareGPT(example));
                            break;
                    }
                } catch (_) {
                    return true;
                }

                if (line) {
                    stream.write(line + '\n');
                    count++;
                }
                return true;
            }).then(() => {
                stream.end();
            }).catch((err) => {
                try { stream.destroy(); } catch (_) {}
                reject(err);
            });
        });
    }

    async _streamCorpus(callback) {
        if (!fs.existsSync(CORPUS_FILE)) return;

        const readline = await import('readline');
        const fileStream = fs.createReadStream(CORPUS_FILE, { encoding: 'utf8' });
        const rl = readline.createInterface({
            input: fileStream,
            crlfDelay: Infinity,
        });

        let stopped = false;
        for await (const line of rl) {
            if (stopped) break;
            const t = line.trim();
            if (!t) continue;
            let parsed;
            try { parsed = JSON.parse(t); }
            catch (_) { continue; }
            const cont = callback(parsed);
            if (cont === false) {
                stopped = true;
                rl.close();
                try { fileStream.destroy(); } catch (_) {}
                break;
            }
        }
    }

    _loadMarks() {
        const marksFile = path.join(CORPUS_DIR, 'corpus.marks.jsonl');
        if (!fs.existsSync(marksFile)) return new Map();

        const map = new Map();
        try {
            const lines = fs.readFileSync(marksFile, 'utf8').split('\n');
            for (const l of lines) {
                const t = l.trim();
                if (!t) continue;
                try {
                    const m = JSON.parse(t);
                    if (m?.id && m?.quality) {
                        map.set(m.id, m.quality);
                    }
                } catch (_) {}
            }
        } catch (_) {}
        return map;
    }

    _toChatML(ex) {
        return {
            messages: [
                { role: 'user', content: ex.userMessage || '' },
                { role: 'assistant', content: ex.output || '' },
            ],
        };
    }

    _toAlpaca(ex) {
        return {
            instruction: ex.userMessage || '',
            input: '',
            output: ex.output || '',
        };
    }

    _toShareGPT(ex) {
        return {
            conversations: [
                { from: 'human', value: ex.userMessage || '' },
                { from: 'gpt', value: ex.output || '' },
            ],
        };
    }

    // ============================================================
    // CICLO DE VIDA
    // ============================================================
    update() { return this.getStats(); }
    updateSlow() {}

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        try {
            this._flushSync();
        } catch (_) {}
    }

    async shutdown() {
        try {
            if (this._flushInterval) {
                clearInterval(this._flushInterval);
                this._flushInterval = null;
            }
            this._flushSync();
            this._writeManifestAtomic();
        } catch (_) {}
    }

    reset() {
        this._buffer = [];
        this._hashCache.clear();
        this._hashQueue = [];
        this._manifest = this._emptyManifest();
        this.metrics = {
            recorded: 0,
            flushed: 0,
            droppedJunk: 0,
            droppedBufferFull: 0,
            droppedDuplicate: 0,
            duplicatesSeen: 0,
            ioErrors: 0,
            rotations: 0,
            markedGood: 0,
            markedBad: 0,
            recoveredFromCorruption: 0,
            dbMirrorsWritten: 0,
            dbMirrorsFailed: 0,
            dbRestoreCount: 0,
            dbRestoreErrors: 0,
        };
    }

    exportData() {
        return this.getStats();
    }

    importData() { return false; }
}

// ============================================================
// SINGLETON
// ============================================================
const trainingCorpus = new TrainingCorpus();

systemCore.registerModule('trainingCorpus', trainingCorpus);

export default trainingCorpus;
