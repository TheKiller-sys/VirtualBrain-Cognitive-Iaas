// src/core/ScriptRunner.js
// ============================================================
// SCRIPT RUNNER — Ejecuta scripts del proyecto desde el dashboard
// ============================================================
//
// V1.1 (FIX SCRIPTS NO ARRANCAN):
//   - [FIX] Añadido _initialOutputTimeoutMs: si un script no produce
//     NINGUNA salida en 15s, se considera colgado y se mata.
//   - [FIX] _attachStdout: añadido handler de 'close' para capturar
//     todo el output incluso en exit abrupto.
//   - [FIX] Logging de la ruta exacta donde se busca cada script.
//   - [FIX] Timeout del export-db subido a 10 min (antes 2 min).
//   - [FIX] safeArgs más permisivo con strings vacíos.
//
// V1.0: whitelist, spawn sin shell, timeout, ring buffer de output.

import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { EventEmitter } from 'events';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

// ============================================================
// REGISTRO DE SCRIPTS
// ============================================================
export const SCRIPT_REGISTRY = Object.freeze({
    // ---------- Diagnóstico ----------
    'diagnose-restarts': {
        id: 'diagnose-restarts',
        name: 'Diagnóstico de reinicios',
        description: 'Analiza el tracker de arranques y clasifica cada reinicio.',
        icon: '🔍',
        severity: 'safe',
        category: 'diagnóstico',
        timeoutMs: 30000,
        initialOutputTimeoutMs: 15000,
        args: [
            { flag: '--json', label: 'Salida JSON', type: 'boolean' },
            { flag: '--full', label: 'Historial completo', type: 'boolean' },
        ],
    },

    // ---------- Análisis ----------
    'analyze-db': {
        id: 'analyze-db',
        name: 'Análisis profundo de BD',
        description: 'Crecimiento, emociones, correlaciones, patrones, memoria, personalidad.',
        icon: '🔬',
        severity: 'safe',
        category: 'análisis',
        timeoutMs: 120000,
        initialOutputTimeoutMs: 20000,
        args: [],
    },
    'query-db': {
        id: 'query-db',
        name: 'Consultas avanzadas',
        description: 'Estado, resumen emocional, rendimiento cognitivo, memorias, tendencias.',
        icon: '🔎',
        severity: 'safe',
        category: 'análisis',
        timeoutMs: 120000,
        initialOutputTimeoutMs: 20000,
        args: [],
    },

    // ---------- Mantenimiento ----------
    'backup-db': {
        id: 'backup-db',
        name: 'Backup de BD',
        description: 'Crea un backup con timestamp en database/backups/.',
        icon: '💾',
        severity: 'safe',
        category: 'mantenimiento',
        timeoutMs: 180000,
        initialOutputTimeoutMs: 20000,
        args: [],
    },
    'optimize-db': {
        id: 'optimize-db',
        name: 'Optimizar BD',
        description: 'ANALYZE + REINDEX + VACUUM. Puede tardar.',
        icon: '⚡',
        severity: 'warning',
        category: 'mantenimiento',
        timeoutMs: 600000,
        initialOutputTimeoutMs: 30000,
        args: [],
    },

    // ---------- Export/Import ----------
    'export-db': {
        id: 'export-db',
        name: 'Exportar BD a JSON',
        description: 'Exporta tablas a un archivo JSON en exports/.',
        icon: '📤',
        severity: 'safe',
        category: 'datos',
        timeoutMs: 600000,          // 10 min
        initialOutputTimeoutMs: 20000,
        args: [
            { flag: '--limit', label: 'Límite por tabla', type: 'number', default: 1000, min: 1, max: 50000 },
            { flag: '--output', label: 'Nombre del archivo (opcional)', type: 'string' },
        ],
    },
    'import-db': {
        id: 'import-db',
        name: 'Importar BD desde JSON',
        description: 'Importa desde un archivo JSON. NO borra datos existentes.',
        icon: '📥',
        severity: 'warning',
        category: 'datos',
        timeoutMs: 600000,
        initialOutputTimeoutMs: 20000,
        args: [
            { flag: '--file', label: 'Archivo JSON', type: 'file', required: true, listDir: 'exports' },
        ],
    },

    // ---------- Peligrosos ----------
    'init-db': {
        id: 'init-db',
        name: 'Inicializar BD desde cero',
        description: 'Crea tablas, vistas e inserta datos de ejemplo. NO borra datos.',
        icon: '🌱',
        severity: 'danger',
        category: 'peligroso',
        timeoutMs: 300000,
        initialOutputTimeoutMs: 30000,
        args: [],
    },
});

export const NON_RUNNABLE = Object.freeze([
    { id: 'monitor-db', reason: 'Corre indefinidamente, requiere TTY.' },
    { id: 'watch-restarts', reason: 'Corre indefinidamente, requiere TTY.' },
]);

// ============================================================
// UTILIDADES
// ============================================================
function safeArgs(spec, provided) {
    if (!spec || !Array.isArray(spec)) return [];
    const out = [];
    for (const s of spec) {
        if (!s.flag) continue;
        const key = s.flag.replace(/^--/, '');
        const v = provided?.[s.flag] ?? provided?.[key];
        if (v === undefined || v === null) {
            if (s.required) throw new Error(`Falta argumento requerido: ${s.flag}`);
            if (s.default !== undefined) out.push(s.flag, String(s.default));
            continue;
        }
        if (s.type === 'boolean') {
            if (v === true || v === 'true' || v === '1' || v === 1) out.push(s.flag);
        } else if (s.type === 'number') {
            const n = Number(v);
            if (!Number.isFinite(n)) throw new Error(`Argumento ${s.flag}: número inválido`);
            if (s.min !== undefined && n < s.min) throw new Error(`Argumento ${s.flag}: < ${s.min}`);
            if (s.max !== undefined && n > s.max) throw new Error(`Argumento ${s.flag}: > ${s.max}`);
            out.push(s.flag, String(n));
        } else if (s.type === 'file') {
            const baseDir = s.listDir ? path.join(ROOT, s.listDir) : ROOT;
            const resolved = path.isAbsolute(v) ? v : path.resolve(baseDir, v);
            if (!resolved.startsWith(baseDir)) {
                throw new Error(`Argumento ${s.flag}: archivo fuera de ${s.listDir}/`);
            }
            out.push(s.flag, resolved);
        } else {
            const str = String(v);
            if (str.length === 0) continue;
            out.push(s.flag, str);
        }
    }
    return out;
}

// ============================================================
// SCRIPT RUNNER
// ============================================================
export class ScriptRunner extends EventEmitter {
    constructor(options = {}) {
        super();
        this.scriptDir = options.scriptDir || path.join(ROOT, 'scripts');
        this.maxHistory = options.maxHistory ?? 50;
        this.maxOutputLines = options.maxOutputLines ?? 5000;
        this.maxOutputBytes = options.maxOutputBytes ?? 5 * 1024 * 1024;
        this.maxConcurrent = options.maxConcurrent ?? 2;

        this.jobs = new Map();
        this.jobOrder = [];
        this._counter = 0;

        // [FIX V1.1] Logging de diagnóstico al construir
        console.log(`🔧 ScriptRunner inicializado`);
        console.log(`   ROOT:       ${ROOT}`);
        console.log(`   scriptDir:  ${this.scriptDir}`);
        console.log(`   Existe:     ${fs.existsSync(this.scriptDir) ? '✅' : '❌ NO EXISTE'}`);
        if (fs.existsSync(this.scriptDir)) {
            try {
                const files = fs.readdirSync(this.scriptDir);
                console.log(`   Contenido:  ${files.length} archivos (${files.slice(0, 10).join(', ')}${files.length > 10 ? '…' : ''})`);
            } catch (_) {}
        }
    }

    list() {
        const available = Object.values(SCRIPT_REGISTRY).map(s => {
            const scriptPath = path.join(this.scriptDir, `${s.id}.js`);
            const exists = fs.existsSync(scriptPath);
            if (!exists) {
                // [FIX V1.1] Logging por cada script no encontrado
                console.warn(`⚠️ ScriptRunner: script "${s.id}" NO ENCONTRADO en ${scriptPath}`);
            }
            return {
                ...s,
                available: exists,
                _path: scriptPath,
            };
        });

        return {
            scripts: available,
            nonRunnable: NON_RUNNABLE,
        };
    }

    async run(scriptId, options = {}) {
        const spec = SCRIPT_REGISTRY[scriptId];
        if (!spec) throw new Error(`Script no permitido: ${scriptId}`);

        const scriptPath = path.join(this.scriptDir, `${scriptId}.js`);
        if (!fs.existsSync(scriptPath)) {
            throw new Error(`Archivo no encontrado: ${scriptPath}`);
        }

        const running = [...this.jobs.values()].filter(j => j.status === 'running');
        if (running.length >= this.maxConcurrent) {
            throw new Error(`Demasiados scripts en ejecución (max ${this.maxConcurrent})`);
        }

        if (spec.severity === 'warning' && options.confirm !== true) {
            throw new Error('Este script requiere confirmación');
        }
        if (spec.severity === 'danger' && options.confirm !== 'CONFIRM') {
            throw new Error('Este script requiere confirmación explícita ("CONFIRM")');
        }

        let args;
        try {
            args = safeArgs(spec.args, options.args || {});
        } catch (e) {
            throw new Error(`Argumentos inválidos: ${e.message}`);
        }

        const jobId = `job_${Date.now()}_${++this._counter}`;
        const job = {
            id: jobId,
            scriptId,
            name: spec.name,
            icon: spec.icon,
            severity: spec.severity,
            category: spec.category,
            args,
            status: 'running',
            startedAt: Date.now(),
            endedAt: null,
            durationMs: null,
            exitCode: null,
            signal: null,
            error: null,
            lines: [],
            bytes: 0,
            truncated: false,
            _child: null,
            _initialOutputTimer: null,
            _firstOutputAt: null,
        };
        this.jobs.set(jobId, job);
        this.jobOrder.push(jobId);
        while (this.jobOrder.length > this.maxHistory) {
            const old = this.jobOrder.shift();
            this.jobs.delete(old);
        }

        const env = {
            ...process.env,
            NODE_ENV: process.env.NODE_ENV || 'development',
            FORCE_COLOR: '0',
            NO_COLOR: '1',
        };

        let child;
        try {
            child = spawn(process.execPath, [scriptPath, ...args], {
                cwd: ROOT,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (err) {
            job.status = 'failed';
            job.error = err.message;
            job.endedAt = Date.now();
            job.durationMs = job.endedAt - job.startedAt;
            this.emit('finished', job);
            throw err;
        }

        job._child = child;
        console.log(`▶️ ScriptRunner: lanzado "${scriptId}" (job ${jobId}, pid ${child.pid}) args=[${args.join(' ')}]`);

        this._attachStdout(job, child.stdout, 'stdout');
        this._attachStdout(job, child.stderr, 'stderr');

        // [FIX V1.1] Timeout inicial: si no hay output en N ms, matar
        const initialTimeout = spec.initialOutputTimeoutMs || 20000;
        job._initialOutputTimer = setTimeout(() => {
            if (job.status === 'running' && job._firstOutputAt === null) {
                this._appendLine(job, `\n[runner] ⏱️ Sin output en ${initialTimeout}ms, matando proceso...`);
                job.error = `Sin output inicial (${initialTimeout}ms)`;
                try { child.kill('SIGTERM'); } catch (_) {}
                setTimeout(() => {
                    if (job.status === 'running') {
                        try { child.kill('SIGKILL'); } catch (_) {}
                    }
                }, 3000).unref?.();
            }
        }, initialTimeout);
        if (job._initialOutputTimer.unref) job._initialOutputTimer.unref();

        // Timeout total
        const timeoutMs = spec.timeoutMs || 60000;
        const timeout = setTimeout(() => {
            if (job.status === 'running') {
                this._appendLine(job, `\n[runner] ⏱️ Timeout de ${timeoutMs}ms alcanzado, matando proceso...`);
                job.error = `Timeout (${timeoutMs}ms)`;
                try { child.kill('SIGTERM'); } catch (_) {}
                setTimeout(() => {
                    if (job.status === 'running') {
                        try { child.kill('SIGKILL'); } catch (_) {}
                    }
                }, 3000).unref?.();
            }
        }, timeoutMs);
        if (timeout.unref) timeout.unref();
        job._timeout = timeout;

        child.on('exit', (code, signal) => {
            clearTimeout(timeout);
            if (job._initialOutputTimer) clearTimeout(job._initialOutputTimer);
            job.status = (code === 0) ? 'completed' : 'failed';
            job.exitCode = code;
            job.signal = signal;
            job.endedAt = Date.now();
            job.durationMs = job.endedAt - job.startedAt;
            job._child = null;

            this._appendLine(job, `\n[runner] Proceso terminado con código ${code}${signal ? ` (señal ${signal})` : ''} en ${job.durationMs}ms`);
            console.log(`⏹️ ScriptRunner: job ${jobId} terminó (code=${code}, signal=${signal}, ${job.durationMs}ms)`);

            this.emit('finished', job);
        });

        child.on('error', (err) => {
            clearTimeout(timeout);
            if (job._initialOutputTimer) clearTimeout(job._initialOutputTimer);
            job.status = 'failed';
            job.error = err.message;
            job.endedAt = Date.now();
            job.durationMs = job.endedAt - job.startedAt;
            job._child = null;
            this._appendLine(job, `\n[runner] Error: ${err.message}`);
            console.error(`❌ ScriptRunner: job ${jobId} error: ${err.message}`);
            this.emit('finished', job);
        });

        this.emit('started', job);
        return jobId;
    }

    _attachStdout(job, stream, kind) {
        if (!stream) return;
        let buffer = '';

        const flush = (line) => {
            if (job._firstOutputAt === null) {
                job._firstOutputAt = Date.now();
                if (job._initialOutputTimer) {
                    clearTimeout(job._initialOutputTimer);
                    job._initialOutputTimer = null;
                }
            }
            this._appendLine(job, line);
        };

        stream.on('data', (chunk) => {
            if (job.truncated) return;
            buffer += chunk.toString('utf8');
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) flush(line);
        });

        // [FIX V1.1] 'end' + 'close' para capturar todo
        stream.on('end', () => {
            if (buffer && !job.truncated) {
                flush(buffer);
                buffer = '';
            }
        });

        stream.on('close', () => {
            if (buffer && !job.truncated) {
                flush(buffer);
                buffer = '';
            }
        });

        stream.on('error', (err) => {
            this._appendLine(job, `[runner] stream ${kind} error: ${err.message}`);
        });
    }

    _appendLine(job, line) {
        if (job.truncated) return;
        const clean = String(line).replace(/\x1b\[[0-9;]*m/g, '');
        const bytes = Buffer.byteLength(clean, 'utf8') + 1;

        if (job.bytes + bytes > this.maxOutputBytes ||
            job.lines.length >= this.maxOutputLines) {
            job.truncated = true;
            const msg = `[runner] Output truncado (${job.lines.length} líneas, ${(job.bytes / 1024).toFixed(0)}KB)`;
            job.lines.push(msg);
            this.emit('output', { jobId: job.id, line: msg });
            return;
        }

        job.bytes += bytes;
        job.lines.push(clean);
        this.emit('output', { jobId: job.id, line: clean });
    }

    getJob(jobId) {
        return this.jobs.get(jobId) || null;
    }

    getJobPublic(jobId) {
        const job = this.jobs.get(jobId);
        if (!job) return null;
        const { _child, _timeout, _initialOutputTimer, ...pub } = job;
        return pub;
    }

    listJobs(limit = 20) {
        return this.jobOrder.slice(-limit).reverse().map(id => {
            const j = this.jobs.get(id);
            if (!j) return null;
            const { _child, _timeout, _initialOutputTimer, lines, ...pub } = j;
            return {
                ...pub,
                lineCount: lines.length,
            };
        }).filter(Boolean);
    }

    killJob(jobId) {
        const job = this.jobs.get(jobId);
        if (!job || job.status !== 'running') return false;
        try {
            job._child?.kill('SIGTERM');
            setTimeout(() => {
                if (job.status === 'running') {
                    try { job._child?.kill('SIGKILL'); } catch (_) {}
                }
            }, 3000).unref?.();
            return true;
        } catch (_) {
            return false;
        }
    }

    clearHistory() {
        for (const [id, job] of this.jobs) {
            if (job.status === 'running') continue;
            this.jobs.delete(id);
        }
        this.jobOrder = this.jobOrder.filter(id => this.jobs.has(id));
    }

    getState() {
        const running = [...this.jobs.values()].filter(j => j.status === 'running').length;
        return {
            jobsKept: this.jobs.size,
            running,
            maxConcurrent: this.maxConcurrent,
            maxHistory: this.maxHistory,
            scriptDir: this.scriptDir,
            scriptDirExists: fs.existsSync(this.scriptDir),
        };
    }
}

export const scriptRunner = new ScriptRunner();
