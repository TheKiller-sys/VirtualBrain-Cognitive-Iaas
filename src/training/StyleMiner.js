// src/training/StyleMiner.js
// V1.2 — StyleMiner con BOOT ROBUSTO + REINTENTOS + LOGGING.
//
// CAMBIOS V1.2 (FIX STYLEMINER NUNCA ARRANCA):
//   - [FIX CRÍTICO] Boot con REINTENTOS automáticos. Si el archivo
//     corpus.jsonl no existe al arrancar (porque TrainingCorpus aún
//     no lo ha creado), se programa un reintento cada RETRY_INTERVAL_MS
//     durante RETRY_MAX_DURATION_MS. Antes, si el archivo no existía
//     en el momento del boot, StyleMiner quedaba permanentemente
//     desactivado con `bootDone: false` y nunca se recuperaba.
//   - [FIX CRÍTICO] Logging detallado en cada paso del boot: verificación
//     de existencia, tamaño, inicio de lectura, líneas procesadas,
//     errores. Antes fallaba silenciosamente con `catch (_) {}`.
//   - [FIX CRÍTICO] Nuevo método público `triggerMine()` que fuerza
//     una re-lectura completa. Se puede llamar desde API para
//     desbloquear el miner cuando arranca tarde.
//   - [FIX CRÍTICO] `_mineIncremental()` con logging de progreso.
//   - [FIX CRÍTICO] `_mineFromStart()` ahora limpia el estado de
//     boot si el archivo está vacío (0 bytes) en lugar de marcar
//     bootDone: true con 0 ejemplos.
//   - [FIX] Nuevos contadores: `_bootAttempts`, `_bootLastError`,
//     `_bootCompletedAt`, `_bootLog`.
//   - [FIX] Estado expuesto `bootState` con toda la info de diagnóstico.
//   - [FIX] `_byteOffset` se actualiza correctamente incluso cuando el
//     archivo es más pequeño que BOOT_MAX_BYTES.
//
// CAMBIOS V1.1 (conservados): lecturas incrementales, caps duros.
// CAMBIOS V1.0 (conservados): n-gramas con cap, dedup con hash.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const CORPUS_DIR = path.join(ROOT, 'exports', 'training');
const CORPUS_FILE = path.join(CORPUS_DIR, 'corpus.jsonl');

// ============================================================
// CAPS DUROS
// ============================================================
const MAX_NGRAMS_PER_CATEGORY = 5000;
const MAX_FRAGMENT_CHARS = 60;
const MINING_INTERVAL_MS = 5 * 60 * 1000; // 5 min
const BOOT_MAX_LINES = 5000;
const BOOT_MAX_BYTES = 20 * 1024 * 1024; // 20 MB
const FRAGMENT_MIN_CHARS = 6;
const FRAGMENT_MAX_CHARS = 60;

// [FIX V1.2] Configuración de reintentos de boot.
const RETRY_INTERVAL_MS = 30000;      // 30s
const RETRY_MAX_DURATION_MS = 300000; // 5 min máximo

// ============================================================
// HELPERS
// ============================================================
function _normalize(s) {
    if (typeof s !== 'string') return '';
    return s.trim().replace(/\s+/g, ' ').slice(0, MAX_FRAGMENT_CHARS);
}

function _isValidFragment(s) {
    if (!s || typeof s !== 'string') return false;
    const t = s.trim();
    if (t.length < FRAGMENT_MIN_CHARS) return false;
    if (t.length > FRAGMENT_MAX_CHARS) return false;
    if (/^[\d\s.,;:!?¿¡\-–—]*$/.test(t)) return false;
    if (/[{}<>]/.test(t)) return false;
    if (/https?:\/\//i.test(t)) return false;
    return true;
}

function _fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h * 0x01000193) >>> 0;
    }
    return h.toString(36);
}

// ============================================================
// MAPA CON CAP DURO
// ============================================================
class CappedCounter {
    constructor(cap) {
        this.cap = cap;
        this.map = new Map();
    }

    add(key, text) {
        if (!key || !text) return;
        const existing = this.map.get(key);
        if (existing) {
            existing.count++;
            return;
        }
        if (this.map.size >= this.cap) {
            this._prune();
        }
        this.map.set(key, { text, count: 1 });
    }

    _prune() {
        const keep = Math.floor(this.cap * 0.6);
        const sorted = [...this.map.entries()]
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, keep);
        this.map = new Map(sorted);
    }

    top(n = 10) {
        return [...this.map.values()]
            .sort((a, b) => b.count - a.count)
            .slice(0, n);
    }

    pickWeighted() {
        if (this.map.size === 0) return null;
        const entries = [...this.map.values()];
        const total = entries.reduce((s, e) => s + e.count, 0);
        let r = Math.random() * total;
        for (const e of entries) {
            r -= e.count;
            if (r <= 0) return e.text;
        }
        return entries[entries.length - 1].text;
    }

    get size() { return this.map.size; }
    clear() { this.map.clear(); }
}

// ============================================================
// CLASE PRINCIPAL
// ============================================================
export class StyleMiner {
    constructor() {
        this._initialized = false;
        this._bootDone = false;
        this._byteOffset = 0;
        this._linesSeen = 0;
        this._lastMineAt = 0;
        this._mineInterval = null;
        this._retryInterval = null;

        // [FIX V1.2] Estado de boot para diagnóstico.
        this._bootAttempts = 0;
        this._bootLastError = null;
        this._bootCompletedAt = null;
        this._bootLog = [];
        this._bootStartedAt = null;
        this._retryStartedAt = null;

        // Contadores con cap duro.
        this.openings = new CappedCounter(MAX_NGRAMS_PER_CATEGORY);
        this.closings = new CappedCounter(MAX_NGRAMS_PER_CATEGORY);
        this.connectors = new CappedCounter(MAX_NGRAMS_PER_CATEGORY);
        this.registerProfile = new CappedCounter(MAX_NGRAMS_PER_CATEGORY);
        this.toneProfile = new CappedCounter(MAX_NGRAMS_PER_CATEGORY);

        this.stats = {
            totalMined: 0,
            avgOutputChars: 0,
            avgSentenceCount: 0,
            _sumChars: 0,
            _sumSentences: 0,
            byRegister: {},
        };

        this.metrics = {
            miningRuns: 0,
            examplesProcessed: 0,
            bootLinesSkipped: 0,
            ioErrors: 0,
            prunesTriggered: 0,
            // [FIX V1.2]
            manualTriggers: 0,
            retryAttempts: 0,
            successfulRetries: 0,
        };
    }

    _logBoot(message, level = 'info') {
        const entry = {
            at: Date.now(),
            level,
            message,
        };
        this._bootLog.push(entry);
        if (this._bootLog.length > 50) {
            this._bootLog.shift();
        }
        const prefix = level === 'error' ? '❌'
                     : level === 'warn' ? '⚠️'
                     : level === 'success' ? '✅'
                     : '🎨';
        console.log(`${prefix} StyleMiner: ${message}`);
    }

    // ============================================================
    // INICIALIZACIÓN CON REINTENTOS
    // ============================================================
    async initialize() {
        this._bootStartedAt = Date.now();
        this._logBoot('Iniciando initialize()');

        // Crear directorio si no existe.
        try {
            if (!fs.existsSync(CORPUS_DIR)) {
                fs.mkdirSync(CORPUS_DIR, { recursive: true });
                this._logBoot(`Directorio creado: ${path.relative(ROOT, CORPUS_DIR)}`);
            }
        } catch (err) {
            this._logBoot(`No se pudo crear directorio: ${err.message}`, 'error');
        }

        // Intentar boot inmediato.
        const booted = await this._tryBoot();

        if (!booted) {
            // [FIX V1.2] Arrancar retry loop.
            this._startRetryLoop();
        }

        // [FIX V1.2] Intervalo de re-mining (siempre se programa).
        this._mineInterval = setInterval(() => {
            this._mineIncremental().catch((err) => {
                this._logBoot(`_mineIncremental falló: ${err.message}`, 'warn');
            });
        }, MINING_INTERVAL_MS);
        if (this._mineInterval.unref) this._mineInterval.unref();

        this._initialized = true;

        this._logBoot(
            `StyleMiner inicializado · ` +
            `bootDone=${this._bootDone} · ` +
            `ejemplos=${this.stats.totalMined} · ` +
            `openings=${this.openings.size}/${MAX_NGRAMS_PER_CATEGORY} · ` +
            `closings=${this.closings.size}/${MAX_NGRAMS_PER_CATEGORY} · ` +
            `connectors=${this.connectors.size}/${MAX_NGRAMS_PER_CATEGORY} · ` +
            `byteOffset=${this._byteOffset}`,
            'success'
        );

        return true;
    }

    /**
     * [FIX V1.2] Intenta el boot. Devuelve true si tuvo éxito.
     * No lanza excepciones: registra errores y devuelve false.
     */
    async _tryBoot() {
        this._bootAttempts++;

        this._logBoot(`Intento de boot #${this._bootAttempts}`);

        // Verificar existencia del archivo.
        if (!fs.existsSync(CORPUS_FILE)) {
            this._bootLastError = `corpus.jsonl no existe en ${path.relative(ROOT, CORPUS_FILE)}`;
            this._logBoot(this._bootLastError, 'warn');
            return false;
        }

        // Verificar que tiene contenido.
        let stat;
        try {
            stat = fs.statSync(CORPUS_FILE);
        } catch (err) {
            this._bootLastError = `statSync falló: ${err.message}`;
            this._logBoot(this._bootLastError, 'error');
            return false;
        }

        if (stat.size === 0) {
            this._bootLastError = `corpus.jsonl está vacío (0 bytes)`;
            this._logBoot(this._bootLastError, 'warn');
            return false;
        }

        this._logBoot(`corpus.jsonl encontrado: ${stat.size} bytes (${(stat.size / 1024).toFixed(1)} KB)`);

        // Intentar minar.
        try {
            const result = await this._mineFromStart();

            if (result.processed === 0 && result.errors > 0) {
                this._bootLastError = `boot procesó 0 ejemplos con ${result.errors} errores`;
                this._logBoot(this._bootLastError, 'error');
                return false;
            }

            this._bootDone = true;
            this._bootCompletedAt = Date.now();
            this._bootLastError = null;
            this._logBoot(
                `Boot exitoso: ${result.processed} líneas procesadas, ` +
                `${this.stats.totalMined} ejemplos minados`,
                'success'
            );
            return true;
        } catch (err) {
            this._bootLastError = err.message;
            this._logBoot(`_mineFromStart lanzó excepción: ${err.message}`, 'error');
            return false;
        }
    }

    /**
     * [FIX V1.2] Arranca el retry loop. Cada RETRY_INTERVAL_MS intenta
     * el boot de nuevo. Se detiene tras RETRY_MAX_DURATION_MS o cuando
     * tiene éxito.
     */
    _startRetryLoop() {
        if (this._retryInterval) return;

        this._retryStartedAt = Date.now();
        this._logBoot(
            `Arrancando retry loop (cada ${RETRY_INTERVAL_MS / 1000}s ` +
            `durante ${RETRY_MAX_DURATION_MS / 60000}min)`
        );

        this._retryInterval = setInterval(async () => {
            const elapsed = Date.now() - this._retryStartedAt;

            if (elapsed > RETRY_MAX_DURATION_MS) {
                this._logBoot(
                    `Retry loop terminado: ${RETRY_MAX_DURATION_MS / 60000}min sin éxito. ` +
                    `Último error: ${this._bootLastError || 'unknown'}`,
                    'error'
                );
                this._stopRetryLoop();
                return;
            }

            this.metrics.retryAttempts++;
            const booted = await this._tryBoot();

            if (booted) {
                this.metrics.successfulRetries++;
                this._stopRetryLoop();
            }
        }, RETRY_INTERVAL_MS);

        if (this._retryInterval.unref) this._retryInterval.unref();
    }

    _stopRetryLoop() {
        if (this._retryInterval) {
            clearInterval(this._retryInterval);
            this._retryInterval = null;
        }
    }

    // ============================================================
    // [FIX V1.2] TRIGGER MANUAL
    // ============================================================
    /**
     * Fuerza una re-lectura completa del corpus. Se puede llamar desde
     * API para desbloquear el miner si arranca tarde.
     *
     * Si el boot ya había tenido éxito, hace un incremental desde el
     * byte offset actual. Si no, hace un boot completo.
     */
    async triggerMine() {
        this.metrics.manualTriggers++;

        if (!fs.existsSync(CORPUS_FILE)) {
            return {
                ok: false,
                reason: 'file_not_found',
                path: path.relative(ROOT, CORPUS_FILE),
            };
        }

        const stat = fs.statSync(CORPUS_FILE);
        if (stat.size === 0) {
            return {
                ok: false,
                reason: 'empty_file',
                size: 0,
            };
        }

        try {
            if (this._bootDone) {
                // Incremental desde el offset actual.
                await this._mineIncremental();
                return {
                    ok: true,
                    mode: 'incremental',
                    totalMined: this.stats.totalMined,
                    byteOffset: this._byteOffset,
                    fileSize: stat.size,
                };
            } else {
                // Boot completo.
                const booted = await this._tryBoot();
                return {
                    ok: booted,
                    mode: 'full_boot',
                    totalMined: this.stats.totalMined,
                    byteOffset: this._byteOffset,
                    fileSize: stat.size,
                    error: booted ? null : this._bootLastError,
                };
            }
        } catch (err) {
            return {
                ok: false,
                reason: err.message,
            };
        }
    }

    // ============================================================
    // MINING — BOOT
    // ============================================================
    async _mineFromStart() {
        const result = { processed: 0, errors: 0, linesRead: 0 };

        if (!fs.existsSync(CORPUS_FILE)) {
            return result;
        }

        const stat = fs.statSync(CORPUS_FILE);
        const endByte = Math.min(stat.size, BOOT_MAX_BYTES);

        this._logBoot(`_mineFromStart: leyendo hasta ${endByte} bytes`);

        const readline = await import('readline');
        const fileStream = fs.createReadStream(CORPUS_FILE, {
            encoding: 'utf8',
            start: 0,
            end: endByte - 1,  // end es inclusivo en createReadStream.
        });
        const rl = readline.createInterface({
            input: fileStream,
            crlfDelay: Infinity,
        });

        let processed = 0;
        let errors = 0;

        for await (const line of rl) {
            result.linesRead++;

            if (processed >= BOOT_MAX_LINES) {
                this.metrics.bootLinesSkipped++;
                continue;
            }

            const t = line.trim();
            if (!t) continue;

            let parsed;
            try {
                parsed = JSON.parse(t);
            } catch (_) {
                errors++;
                continue;
            }

            this._processExample(parsed);
            processed++;
        }

        result.processed = processed;
        result.errors = errors;

        // [FIX V1.2] Actualizar offset correctamente incluso si el archivo
        // es más pequeño que BOOT_MAX_BYTES.
        try {
            if (stat.size <= BOOT_MAX_BYTES) {
                // Leímos todo el archivo.
                this._byteOffset = stat.size;
            } else {
                // Leímos solo hasta BOOT_MAX_BYTES.
                this._byteOffset = BOOT_MAX_BYTES;
            }
        } catch (_) {
            this._byteOffset = 0;
        }

        this.metrics.miningRuns++;

        return result;
    }

    // ============================================================
    // MINING — INCREMENTAL
    // ============================================================
    async _mineIncremental() {
        if (!fs.existsSync(CORPUS_FILE)) {
            return;
        }

        let stat;
        try {
            stat = fs.statSync(CORPUS_FILE);
        } catch (_) {
            this.metrics.ioErrors++;
            return;
        }

        // Si el archivo se rotó (más pequeño que el offset guardado).
        if (stat.size < this._byteOffset) {
            this._logBoot(`Archivo rotado detectado: ${stat.size} < ${this._byteOffset}. Reset.`);
            this._byteOffset = 0;
            this.openings.clear();
            this.closings.clear();
            this.connectors.clear();
            this.registerProfile.clear();
            this.toneProfile.clear();
            this.stats._sumChars = 0;
            this.stats._sumSentences = 0;
            this.stats.totalMined = 0;
        }

        if (stat.size === this._byteOffset) {
            return;
        }

        const start = this._byteOffset;
        const end = stat.size;

        try {
            const fd = fs.openSync(CORPUS_FILE, 'r');
            const size = end - start;
            const buf = Buffer.alloc(size);
            fs.readSync(fd, buf, 0, size, start);
            fs.closeSync(fd);

            const text = buf.toString('utf8');
            const lines = text.split('\n');
            const lastLine = lines.pop();

            let processed = 0;
            for (const line of lines) {
                const t = line.trim();
                if (!t) continue;
                let parsed;
                try {
                    parsed = JSON.parse(t);
                } catch (_) {
                    continue;
                }
                this._processExample(parsed);
                processed++;
            }

            // Avanzar offset dejando la última línea fuera hasta el próximo mine.
            if (lastLine && lastLine.length > 0) {
                const lastNewlinePos = text.lastIndexOf('\n');
                if (lastNewlinePos >= 0) {
                    this._byteOffset = start + Buffer.byteLength(
                        text.slice(0, lastNewlinePos + 1),
                        'utf8'
                    );
                }
            } else {
                this._byteOffset = end;
            }

            this.metrics.miningRuns++;
            this._lastMineAt = Date.now();

            if (processed > 0) {
                this._logBoot(`Incremental: ${processed} líneas nuevas procesadas (offset=${this._byteOffset})`);
            }
        } catch (err) {
            this.metrics.ioErrors++;
            this._logBoot(`_mineIncremental error: ${err.message}`, 'warn');
        }
    }

    // ============================================================
    // PROCESAMIENTO DE UN EJEMPLO
    // ============================================================
    _processExample(ex) {
        if (!ex || typeof ex.output !== 'string') return;
        if (ex.kind !== 'llm_response' && ex.kind !== 'composer_response') return;

        const output = ex.output.trim();
        if (output.length < 20) return;

        const register = ex.register || 'neutral';
        const mode = ex.mode || 'unknown';

        this.stats.totalMined++;
        this.stats._sumChars += output.length;
        this.stats.avgOutputChars = Math.round(
            this.stats._sumChars / this.stats.totalMined
        );

        const sentences = output.split(/(?<=[.!?…])\s+/).filter(s => s.trim().length > 0);
        this.stats._sumSentences += sentences.length;
        this.stats.avgSentenceCount = +(
            this.stats._sumSentences / this.stats.totalMined
        ).toFixed(2);

        this.stats.byRegister[register] =
            (this.stats.byRegister[register] || 0) + 1;

        // --- 1. Aperturas ---
        if (sentences.length > 0) {
            const first = _normalize(sentences[0]);
            if (_isValidFragment(first)) {
                this.openings.add(_fnv1a(register + '|' + first), first);
            }
        }

        // --- 2. Cierres ---
        if (sentences.length > 1) {
            const last = _normalize(sentences[sentences.length - 1]);
            if (_isValidFragment(last)) {
                this.closings.add(_fnv1a(register + '|' + last), last);
            }
        }

        // --- 3. Conectores (n-gramas comunes en medio) ---
        if (sentences.length >= 2) {
            const middle = sentences.slice(1, -1);
            for (const s of middle.slice(0, 3)) {
                const trimmed = s.trim();
                if (trimmed.length < 6 || trimmed.length > 40) continue;
                const norm = _normalize(trimmed);
                if (_isValidFragment(norm)) {
                    this.connectors.add(_fnv1a(norm), norm);
                }
            }
        }

        // --- 4. Perfil por register ---
        this.registerProfile.add(_fnv1a(register), register);

        // --- 5. Perfil por mode ---
        this.toneProfile.add(_fnv1a(mode), mode);

        this.metrics.examplesProcessed++;
    }

    // ============================================================
    // API DE CONSULTA (para el composer)
    // ============================================================
    suggestOpening(register = null, tone = null) {
        if (this.openings.size < 5) return null;
        return this.openings.pickWeighted();
    }

    suggestClosing(register = null, tone = null) {
        if (this.closings.size < 5) return null;
        return this.closings.pickWeighted();
    }

    suggestConnector() {
        if (this.connectors.size < 5) return null;
        return this.connectors.pickWeighted();
    }

    getStyleProfile() {
        return {
            totalExamples: this.stats.totalMined,
            avgOutputChars: this.stats.avgOutputChars,
            avgSentenceCount: this.stats.avgSentenceCount,
            dominantRegister: this._dominantOf(this.stats.byRegister),
            topOpenings: this.openings.top(5),
            topClosings: this.closings.top(5),
            topConnectors: this.connectors.top(5),
        };
    }

    _dominantOf(counts) {
        const entries = Object.entries(counts || {});
        if (entries.length === 0) return null;
        entries.sort((a, b) => b[1] - a[1]);
        return entries[0][0];
    }

    // ============================================================
    // CICLO DE VIDA
    // ============================================================
    update() { return this.getStats(); }
    updateSlow() {}

    // ============================================================
    // [FIX V1.2] ESTADO CON DIAGNÓSTICO COMPLETO
    // ============================================================
    getStats() {
        return {
            initialized: this._initialized,
            bootDone: this._bootDone,
            bootState: {
                attempts: this._bootAttempts,
                lastError: this._bootLastError,
                completedAt: this._bootCompletedAt,
                startedAt: this._bootStartedAt,
                retryActive: this._retryInterval !== null,
                retryStartedAt: this._retryStartedAt,
                recentBootLog: this._bootLog.slice(-10),
            },
            byteOffset: this._byteOffset,
            totalMined: this.stats.totalMined,
            avgOutputChars: this.stats.avgOutputChars,
            avgSentenceCount: this.stats.avgSentenceCount,
            byRegister: { ...this.stats.byRegister },
            counters: {
                openings: this.openings.size,
                closings: this.closings.size,
                connectors: this.connectors.size,
                registers: this.registerProfile.size,
                tones: this.toneProfile.size,
            },
            caps: {
                perCategory: MAX_NGRAMS_PER_CATEGORY,
            },
            metrics: { ...this.metrics },
            lastMineAt: this._lastMineAt,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this.openings.clear();
        this.closings.clear();
        this.connectors.clear();
        this.registerProfile.clear();
        this.toneProfile.clear();
    }

    async shutdown() {
        this._stopRetryLoop();
        if (this._mineInterval) {
            clearInterval(this._mineInterval);
            this._mineInterval = null;
        }
    }

    reset() {
        this._stopRetryLoop();
        this.openings.clear();
        this.closings.clear();
        this.connectors.clear();
        this.registerProfile.clear();
        this.toneProfile.clear();
        this._byteOffset = 0;
        this._linesSeen = 0;
        this._bootDone = false;
        this._bootAttempts = 0;
        this._bootLastError = null;
        this._bootCompletedAt = null;
        this._bootLog = [];
        this._bootStartedAt = null;
        this._retryStartedAt = null;
        this.stats = {
            totalMined: 0,
            avgOutputChars: 0,
            avgSentenceCount: 0,
            _sumChars: 0,
            _sumSentences: 0,
            byRegister: {},
        };
        this.metrics = {
            miningRuns: 0,
            examplesProcessed: 0,
            bootLinesSkipped: 0,
            ioErrors: 0,
            prunesTriggered: 0,
            manualTriggers: 0,
            retryAttempts: 0,
            successfulRetries: 0,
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
const styleMiner = new StyleMiner();

systemCore.registerModule('styleMiner', styleMiner);

export default styleMiner;
