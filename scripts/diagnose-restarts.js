// scripts/diagnose-restarts.js
// Uso: node scripts/diagnose-restarts.js
//      node scripts/diagnose-restarts.js --json   (output JSON)
//      node scripts/diagnose-restarts.js --full   (todo el historial)

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const TRACKER_FILE = process.env.BOOT_TRACKER_FILE
    || path.join(ROOT, '.cerebro-boot-tracker.json');

const CRASH_WINDOW_MS = 30000;
const SHORT_SESSION_MS = 5 * 60 * 1000;      // 5 min
const NORMAL_SESSION_MS = 60 * 60 * 1000;    // 1 hora

// ============================================================
// COLORES ANSI
// ============================================================
const C = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    magenta: '\x1b[35m',
    cyan: '\x1b[36m',
};

function color(c, s) { return `${c}${s}${C.reset}`; }
function header(s) { return `\n${color(C.bold + C.cyan, s)}\n${color(C.cyan, '─'.repeat(s.length))}`; }
function fmtDate(ms) {
    if (!ms) return '—';
    return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}
function fmtDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

// ============================================================
// CARGA DEL TRACKER
// ============================================================
function loadTracker() {
    if (!fs.existsSync(TRACKER_FILE)) {
        console.error(color(C.red, `❌ No se encontró el tracker: ${TRACKER_FILE}`));
        console.error(color(C.dim, `   El servidor debe haber arrancado al menos una vez para crearlo.`));
        console.error(color(C.dim, `   Si usas BOOT_TRACKER_FILE, revisa la variable de entorno.`));
        process.exit(1);
    }

    let raw;
    try {
        raw = fs.readFileSync(TRACKER_FILE, 'utf8');
    } catch (e) {
        console.error(color(C.red, `❌ No se pudo leer el tracker: ${e.message}`));
        process.exit(1);
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        console.error(color(C.red, `❌ El tracker no es JSON válido: ${e.message}`));
        console.error(color(C.dim, `   Archivo: ${TRACKER_FILE}`));
        console.error(color(C.dim, `   Primeros 200 chars: ${raw.substring(0, 200)}`));
        process.exit(1);
    }

    return {
        launches: Array.isArray(parsed.launches) ? parsed.launches : [],
        crashes: Array.isArray(parsed.crashes) ? parsed.crashes : [],
        errors: Array.isArray(parsed.errors) ? parsed.errors : [],
        lastShutdown: parsed.lastShutdown || null,
        lastError: parsed.lastError || null,
    };
}

// ============================================================
// ANÁLISIS
// ============================================================

/**
 * Clasifica cada transición entre launches consecutivos.
 */
function classifyRestarts(launches) {
    const restarts = [];

    for (let i = 1; i < launches.length; i++) {
        const prev = launches[i - 1];
        const curr = launches[i];
        const gap = (curr.at || 0) - (prev.at || 0);

        let category = 'unknown';
        let severity = 'info';

        if (gap < 5000) {
            category = 'crash_immediate';
            severity = 'critical';
        } else if (gap < CRASH_WINDOW_MS) {
            category = 'crash_fast';
            severity = 'critical';
        } else if (gap < SHORT_SESSION_MS) {
            category = 'crash_session_short';
            severity = 'warning';
        } else if (gap < NORMAL_SESSION_MS) {
            category = 'session_medium';
            severity = 'info';
        } else {
            category = 'session_normal';
            severity = 'ok';
        }

        restarts.push({
            index: i,
            from: prev,
            to: curr,
            gapMs: gap,
            category,
            severity,
        });
    }

    return restarts;
}

/**
 * Para cada launch, determina cómo terminó:
 *   - shutdown ordenado (lastShutdown)
 *   - error fatal (lastError)
 *   - muerte silenciosa (ni uno ni otro)
 */
function analyzeSessionEndings(tracker) {
    const { launches, lastShutdown, lastError, errors } = tracker;
    if (launches.length === 0) return [];

    const sessions = [];

    for (let i = 0; i < launches.length; i++) {
        const launch = launches[i];
        const nextLaunch = launches[i + 1];

        // Buscar shutdown que corresponda a este bootId
        const shutdownForThis = (lastShutdown && lastShutdown.bootId === launch.id)
            ? lastShutdown : null;

        // Buscar errores que correspondan a este bootId
        const errorsForThis = errors.filter(e => e.bootId === launch.id);

        // Buscar lastError para este bootId
        const lastErrorForThis = (lastError && lastError.bootId === launch.id)
            ? lastError : null;

        let ending = 'unknown';
        let endingDetail = null;

        if (shutdownForThis) {
            ending = 'graceful';
            endingDetail = shutdownForThis.reason;
        } else if (lastErrorForThis) {
            ending = lastErrorForThis.fatal ? 'fatal_error' : 'error';
            endingDetail = lastErrorForThis.message;
        } else if (errorsForThis.length > 0) {
            ending = 'error';
            endingDetail = errorsForThis[errorsForThis.length - 1].message;
        } else if (nextLaunch) {
            ending = 'silent_death';
            endingDetail = 'sin shutdown ni error registrado';
        } else if (!nextLaunch) {
            ending = 'still_alive_or_last';
            endingDetail = 'última entrada del tracker';
        }

        sessions.push({
            launch,
            ending,
            endingDetail,
            errors: errorsForThis,
            shutdown: shutdownForThis,
            nextLaunch,
        });
    }

    return sessions;
}

/**
 * Agrupa errores por mensaje para ver patrones.
 */
function groupErrors(errors) {
    const groups = new Map();
    for (const e of errors) {
        const key = (e.message || 'unknown').substring(0, 80);
        const g = groups.get(key) || { message: key, count: 0, fatal: 0, lastAt: 0, examples: [] };
        g.count++;
        if (e.fatal) g.fatal++;
        g.lastAt = Math.max(g.lastAt, e.at || 0);
        if (g.examples.length < 2) g.examples.push(e);
        groups.set(key, g);
    }
    return [...groups.values()].sort((a, b) => b.count - a.count);
}

// ============================================================
// INFORME
// ============================================================
function printReport(tracker, options = {}) {
    const { launches, crashes, errors, lastShutdown, lastError } = tracker;
    const { restarts, sessions, errorGroups } = {
        restarts: classifyRestarts(launches),
        sessions: analyzeSessionEndings(tracker),
        errorGroups: groupErrors(errors),
    };

    // ---------- CABECERA ----------
    console.log(color(C.bold + C.magenta, '\n╔══════════════════════════════════════════════════════════╗'));
    console.log(color(C.bold + C.magenta, '║   DIAGNÓSTICO DE REINICIOS — CEREBRO DIGITAL            ║'));
    console.log(color(C.bold + C.magenta, '╚══════════════════════════════════════════════════════════╝'));
    console.log(color(C.dim, `   Tracker: ${TRACKER_FILE}`));
    console.log(color(C.dim, `   Tamaño:  ${(fs.statSync(TRACKER_FILE).size / 1024).toFixed(1)} KB`));

    // ---------- RESUMEN ----------
    console.log(header('📊 RESUMEN GENERAL'));
    console.log(`   ${color(C.bold, 'Total arranques:')}   ${launches.length}`);
    console.log(`   ${color(C.bold, 'Crashes detectados:')} ${crashes.length}`);
    console.log(`   ${color(C.bold, 'Errores registrados:')} ${errors.length}`);

    if (launches.length === 0) {
        console.log(color(C.yellow, '\n   ⚠️  El tracker no tiene arranques. Nada que analizar.'));
        return;
    }

    const first = launches[0];
    const last = launches[launches.length - 1];
    const spanMs = (last.at || 0) - (first.at || 0);
    console.log(`   ${color(C.bold, 'Primer arranque:')}    ${fmtDate(first.at)}`);
    console.log(`   ${color(C.bold, 'Último arranque:')}    ${fmtDate(last.at)}`);
    console.log(`   ${color(C.bold, 'Ventana total:')}      ${fmtDuration(spanMs)}`);

    if (spanMs > 0) {
        const restartsPerHour = (restarts.length / (spanMs / 3600000)).toFixed(2);
        const color2 = restartsPerHour > 6 ? C.red
                    : restartsPerHour > 2 ? C.yellow : C.green;
        console.log(`   ${color(C.bold, 'Reinicios/hora:')}      ${color(color2, restartsPerHour)}`);
    }

    // ---------- ÚLTIMO SHUTDOWN ----------
    if (lastShutdown) {
        console.log(header('🔻 ÚLTIMO SHUTDOWN'));
        console.log(`   Boot ID:     ${color(C.dim, lastShutdown.bootId || '—')}`);
        console.log(`   Razón:       ${formatReason(lastShutdown.reason)}`);
        console.log(`   Exit code:   ${lastShutdown.exitCode}`);
        console.log(`   Uptime:      ${fmtDuration((lastShutdown.uptime || 0) * 1000)}`);
        console.log(`   Ciclos:      ${lastShutdown.cycles || 0}`);
        console.log(`   Cuando:      ${fmtDate(lastShutdown.at)}`);
    } else {
        console.log(header('🔻 ÚLTIMO SHUTDOWN'));
        console.log(color(C.yellow, '   ⚠️  NO HAY SHUTDOWN REGISTRADO.'));
        console.log(color(C.dim, '   Esto significa que el proceso murió SIN ejecutar shutdown().'));
        console.log(color(C.dim, '   Causas posibles: SIGKILL, OOM killer, segfault, apagón.'));
    }

    // ---------- ÚLTIMO ERROR ----------
    if (lastError) {
        console.log(header('💥 ÚLTIMO ERROR'));
        const fatalColor = lastError.fatal ? C.red : C.yellow;
        console.log(`   Fatal:   ${color(fatalColor, lastError.fatal ? 'SÍ' : 'no')}`);
        console.log(`   Boot ID: ${color(C.dim, lastError.bootId || '—')}`);
        console.log(`   Mensaje: ${color(fatalColor, lastError.message || '—')}`);
        console.log(`   Cuando:  ${fmtDate(lastError.at)}`);
        if (lastError.stack && options.full) {
            console.log(color(C.dim, '   Stack:'));
            for (const line of (lastError.stack || '').split('\n').slice(0, 5)) {
                console.log(color(C.dim, `     ${line}`));
            }
        }
    }

    // ---------- PATRONES DE REINICIO ----------
    console.log(header('🔁 PATRONES DE REINICIO'));

    const byCategory = {};
    for (const r of restarts) {
        byCategory[r.category] = (byCategory[r.category] || 0) + 1;
    }

    const categoriesOrdered = [
        ['crash_immediate', 'Crash inmediato (<5s)', C.red],
        ['crash_fast', 'Crash rápido (<30s)', C.red],
        ['crash_session_short', 'Sesión corta (<5min)', C.yellow],
        ['session_medium', 'Sesión media (<1h)', C.cyan],
        ['session_normal', 'Sesión normal (>1h)', C.green],
    ];

    for (const [key, label, c] of categoriesOrdered) {
        if (byCategory[key]) {
            console.log(`   ${color(c, '●')} ${label}: ${color(C.bold, String(byCategory[key]))}`);
        }
    }

    // ---------- DIAGNÓSTICO ----------
    console.log(header('🎯 DIAGNÓSTICO'));

    const diagnosis = makeDiagnosis({ restarts, sessions, lastShutdown, lastError, errorGroups });

    for (const d of diagnosis) {
        console.log(`\n   ${d.icon} ${color(d.color + C.bold, d.title)}`);
        for (const line of d.lines) {
            console.log(`      ${line}`);
        }
    }

    // ---------- ERRORES AGRUPADOS ----------
    if (errorGroups.length > 0) {
        console.log(header('📋 ERRORES MÁS FRECUENTES'));
        for (const g of errorGroups.slice(0, 10)) {
            const fatal = g.fatal > 0 ? color(C.red, ` [${g.fatal} fatales]`) : '';
            console.log(`   ${color(C.bold, `×${g.count}`)} ${color(C.dim, fmtDate(g.lastAt))}${fatal}`);
            console.log(`      ${color(C.yellow, g.message)}`);
        }
    }

    // ---------- ÚLTIMAS SESIONES ----------
    console.log(header('📜 ÚLTIMAS SESIONES'));
    const limit = options.full ? sessions.length : Math.min(10, sessions.length);
    const recent = sessions.slice(-limit);

    for (const s of recent) {
        const launchAt = fmtDate(s.launch.at);
        const endingIcon = {
            graceful: color(C.green, '✓'),
            fatal_error: color(C.red, '✗'),
            error: color(C.yellow, '!'),
            silent_death: color(C.red, '💀'),
            still_alive_or_last: color(C.blue, '·'),
            unknown: color(C.dim, '?'),
        }[s.ending] || '?';

        const duration = s.nextLaunch
            ? fmtDuration((s.nextLaunch.at || 0) - (s.launch.at || 0))
            : '(en curso)';

        console.log(`   ${endingIcon} ${color(C.dim, launchAt)} ${color(C.bold, s.launch.id)}`);
        console.log(`      duración: ${duration} · final: ${s.ending}${s.endingDetail ? ` (${s.endingDetail})` : ''}`);
        if (s.errors.length > 0) {
            console.log(`      errores: ${s.errors.length} (último: ${color(C.yellow, s.errors[s.errors.length - 1].message?.substring(0, 60))})`);
        }
    }

    // ---------- RECOMENDACIONES ----------
    console.log(header('💡 RECOMENDACIONES'));
    const recs = makeRecommendations({ restarts, lastShutdown, lastError, errorGroups });
    for (const r of recs) {
        console.log(`   ${r}`);
    }

    console.log('');
}

function formatReason(reason) {
    if (!reason) return color(C.dim, '(sin razón)');
    const map = {
        'SIGINT': color(C.cyan, 'SIGINT — Ctrl+C o cierre de terminal'),
        'SIGTERM': color(C.yellow, 'SIGTERM — systemd/pm2/docker stop'),
        'SIGUSR2': color(C.magenta, 'SIGUSR2 — nodemon reload'),
    };
    if (map[reason]) return map[reason];
    if (reason.startsWith('uncaughtException')) {
        return color(C.red, `💥 ${reason}`);
    }
    if (reason.startsWith('shutdown:')) {
        return color(C.yellow, reason);
    }
    return reason;
}

function makeDiagnosis({ restarts, sessions, lastShutdown, lastError, errorGroups }) {
    const out = [];

    const total = restarts.length;
    if (total === 0) {
        out.push({
            icon: '✅', color: C.green,
            title: 'Sin reinicios detectados',
            lines: ['El tracker solo tiene un arranque. No hay nada que diagnosticar todavía.'],
        });
        return out;
    }

    const crashes = restarts.filter(r =>
        r.category === 'crash_immediate' ||
        r.category === 'crash_fast' ||
        r.category === 'crash_session_short'
    );

    const silentDeaths = sessions.filter(s => s.ending === 'silent_death');

    // ---- Diagnóstico 1: muertes silenciosas ----
    if (silentDeaths.length > 0) {
        out.push({
            icon: '💀', color: C.red,
            title: `${silentDeaths.length} muertes silenciosas detectadas`,
            lines: [
                'El proceso murió sin ejecutar shutdown() ni registrar error.',
                '',
                'Causas más probables:',
                '  · OOM killer del sistema operativo (revisa: ' + color(C.cyan, 'dmesg | grep -i "killed process"') + ')',
                '  · SIGKILL externo (docker stop -t 0, kill -9, pm2 delete)',
                '  · Segfault en módulo nativo (sqlite3, bcrypt)',
                '  · Apagón o reinicio del sistema',
                '',
                'Próximos pasos:',
                '  1. Ejecuta ' + color(C.cyan, 'dmesg -T | tail -100') + ' y busca "Out of memory" o "Killed process"',
                '  2. Si usas systemd: ' + color(C.cyan, 'journalctl -u <nombre-servicio> -n 200') + '',
                '  3. Si usas pm2: ' + color(C.cyan, 'pm2 logs --lines 200') + '',
                '  4. Activa ' + color(C.cyan, 'watch-restarts.js') + ' (abajo) para capturar la próxima muerte',
            ],
        });
    }

    // ---- Diagnóstico 2: errores fatales ----
    const fatalErrors = errorGroups.filter(g => g.fatal > 0);
    if (fatalErrors.length > 0) {
        const top = fatalErrors[0];
        out.push({
            icon: '💥', color: C.red,
            title: `Errores fatales recurrentes: ${top.message}`,
            lines: [
                `Ocurrió ${top.fatal} ${top.fatal === 1 ? 'vez' : 'veces'}.`,
                '',
                'Causas típicas:',
                '  · "heap out of memory" → aumentar ' + color(C.cyan, '--max-old-space-size=4096') + ' en el script',
                '  · "Maximum call stack" → recursión infinita en algún módulo',
                '  · "EADDRINUSE" → el puerto ya está en uso (otra instancia corriendo)',
                '',
                'Próximos pasos:',
                '  1. Ejecuta con ' + color(C.cyan, '--max-old-space-size=4096') + ' y observa si el error cambia',
                '  2. Activa el ' + color(C.cyan, 'heap watchdog') + ' (ya lo tienes en server.js)',
                '  3. Revisa ' + color(C.cyan, '/api/life') + ' para ver heap actual',
            ],
        });
    }

    // ---- Diagnóstico 3: reinicios por señal externa ----
    const sigterm = sessions.filter(s => s.shutdown?.reason === 'SIGTERM');
    const sigusr2 = sessions.filter(s => s.shutdown?.reason === 'SIGUSR2');

    if (sigterm.length > 0) {
        out.push({
            icon: '📡', color: C.yellow,
            title: `${sigterm.length} reinicios por SIGTERM`,
            lines: [
                'Alguien o algo externo está parando el proceso.',
                '',
                'Causas:',
                '  · systemd restart policy (' + color(C.cyan, 'systemctl status cerebro') + ')',
                '  · pm2 restart programado o por crash',
                '  · docker stop / docker compose restart',
                '  · Un supervisor que tiene un timeout o healthcheck agresivo',
            ],
        });
    }

    if (sigusr2.length > 0) {
        out.push({
            icon: '🔄', color: C.magenta,
            title: `${sigusr2.length} reinicios por SIGUSR2 (nodemon)`,
            lines: [
                'Nodemon está reiniciando por cambios en archivos.',
                '',
                'Causas posibles:',
                '  · El tracker ' + color(C.cyan, '.cerebro-boot-tracker.json') + ' está siendo vigilado',
                '  · Algún archivo en src/ se modifica en runtime (logs, JSON de estado)',
                '  · El intervalo de cambio es muy agresivo',
                '',
                'Solución:',
                '  · Añade ' + color(C.cyan, '".cerebro-boot-tracker.json"') + ' al ignore de nodemon.json',
                '  · O usa ' + color(C.cyan, 'npm run dev') + ' (sin watch) para descartar',
            ],
        });
    }

    // ---- Diagnóstico 4: sesiones muy cortas ----
    const shortSessions = sessions.filter(s => {
        if (!s.nextLaunch) return false;
        const d = s.nextLaunch.at - s.launch.at;
        return d < SHORT_SESSION_MS;
    });

    if (shortSessions.length > 3 && shortSessions.length === total) {
        out.push({
            icon: '♻️', color: C.red,
            title: 'TODAS las sesiones duran menos de 5 minutos',
            lines: [
                'El sistema no está arrancando del todo. Muere antes de estabilizarse.',
                '',
                'Sospechas:',
                '  · startBrain() está lanzando una excepción que no ves',
                '  · Algún módulo tarda demasiado y el watchdog lo mata',
                '  · Deadlock en el bucle de updates',
                '',
                'Próximos pasos:',
                '  1. Arranca a mano: ' + color(C.cyan, 'node --expose-gc server.js') + ' y mira la consola completa',
                '  2. Añade ' + color(C.cyan, 'VERBOSE_LOGS=true') + ' al entorno',
                '  3. Revisa ' + color(C.cyan, '/api/life') + ' justo antes de que muera',
            ],
        });
    }

    // ---- Diagnóstico 5: muchos reinicios en total ----
    const firstLaunch = sessions[0]?.launch;
    const lastLaunch = sessions[sessions.length - 1]?.launch;
    if (firstLaunch && lastLaunch) {
        const spanH = (lastLaunch.at - firstLaunch.at) / 3600000;
        const rate = total / Math.max(1, spanH);
        if (rate > 4) {
            out.push({
                icon: '🚨', color: C.red,
                title: `Ritmo de reinicios anormal: ${rate.toFixed(1)}/hora`,
                lines: [
                    'Esto no es un bug — es un patrón. El sistema se está reiniciando constantemente.',
                    '',
                    'Prioridades:',
                    '  1. Ver las últimas 20 sesiones arriba',
                    '  2. Mirar si hay un patrón temporal (cada X minutos)',
                    '  3. Si es periódico → watchdog, healthcheck, o cron',
                    '  4. Si es aleatorio → OOM, memory leak, o error aleatorio',
                ],
            });
        }
    }

    if (out.length === 0) {
        out.push({
            icon: '✅', color: C.green,
            title: 'Sin patrones anómalos detectados',
            lines: [
                'El sistema se ha reiniciado ' + total + ' veces, pero las causas no sugieren un problema.',
                'Si sigues notando reinicios inesperados, activa watch-restarts.js para capturar el próximo.',
            ],
        });
    }

    return out;
}

function makeRecommendations({ restarts, lastShutdown, lastError, errorGroups }) {
    const out = [];
    const total = restarts.length;

    if (total === 0) {
        out.push('   · No hay datos suficientes. Deja correr el sistema y vuelve a ejecutar.');
        return out;
    }

    if (!lastShutdown) {
        out.push('   ' + color(C.red, '⚠️') + ' Activa watch-restarts.js para capturar la próxima muerte silenciosa.');
    }

    const fatal = errorGroups.filter(g => g.fatal > 0);
    if (fatal.length > 0) {
        out.push('   · Aumenta el heap: ' + color(C.cyan, 'NODE_OPTIONS="--max-old-space-size=4096"'));
    }

    const silent = restarts.filter(r => r.category === 'crash_immediate' || r.category === 'crash_fast');
    if (silent.length > 3) {
        out.push('   · Muchos crashes rápidos. Revisa si el puerto 3000 está ocupado antes de arrancar.');
        out.push('     ' + color(C.cyan, 'lsof -i :3000') + '  o  ' + color(C.cyan, 'netstat -tlnp | grep 3000'));
    }

    out.push('   · Revisa ' + color(C.cyan, '/api/life') + ' en vivo para ver el estado actual.');
    out.push('   · Ejecuta ' + color(C.cyan, 'watch-restarts.js') + ' en paralelo para monitoreo continuo.');

    return out;
}

// ============================================================
// MODO JSON
// ============================================================
function runJsonMode(tracker) {
    const { launches, crashes, errors, lastShutdown, lastError } = tracker;
    const restarts = classifyRestarts(launches);
    const sessions = analyzeSessionEndings(tracker);
    const errorGroups = groupErrors(errors);

    const output = {
        at: Date.now(),
        trackerFile: TRACKER_FILE,
        summary: {
            totalLaunches: launches.length,
            totalCrashes: crashes.length,
            totalErrors: errors.length,
            firstLaunchAt: launches[0]?.at || null,
            lastLaunchAt: launches[launches.length - 1]?.at || null,
        },
        lastShutdown,
        lastError,
        restartCategories: restarts.reduce((acc, r) => {
            acc[r.category] = (acc[r.category] || 0) + 1;
            return acc;
        }, {}),
        errorGroups,
        sessions: sessions.map(s => ({
            launchId: s.launch.id,
            launchAt: s.launch.at,
            ending: s.ending,
            endingDetail: s.endingDetail,
            errorCount: s.errors.length,
            duration: s.nextLaunch ? (s.nextLaunch.at - s.launch.at) : null,
        })),
    };

    console.log(JSON.stringify(output, null, 2));
}

// ============================================================
// MAIN
// ============================================================
function main() {
    const args = process.argv.slice(2);
    const jsonMode = args.includes('--json');
    const fullMode = args.includes('--full');

    const tracker = loadTracker();

    if (jsonMode) {
        runJsonMode(tracker);
    } else {
        printReport(tracker, { full: fullMode });
    }
}

main();
