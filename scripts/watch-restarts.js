// scripts/watch-restarts.js
// Uso: node scripts/watch-restarts.js
//
// Vigila el tracker de arranques y reporta CADA cambio en vivo.
// Deja esto corriendo en una terminal mientras el cerebro corre en otra.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const TRACKER_FILE = process.env.BOOT_TRACKER_FILE
    || path.join(ROOT, '.cerebro-boot-tracker.json');

const POLL_INTERVAL_MS = 2000;
const CEREBRO_URL = process.env.CEREBRO_URL || 'http://localhost:3000';

const C = {
    reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
    red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
    blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m',
};

function color(c, s) { return `${c}${s}${C.reset}`; }
function ts() { return new Date().toISOString().substring(11, 23); }
function log(c, msg) { console.log(`${color(C.dim, ts())} ${color(c, msg)}`); }

let lastState = {
    launchCount: 0,
    crashCount: 0,
    errorCount: 0,
    lastLaunchAt: 0,
    lastShutdown: null,
    lastError: null,
    heartbeats: 0,
};

function readTracker() {
    try {
        if (!fs.existsSync(TRACKER_FILE)) return null;
        const raw = fs.readFileSync(TRACKER_FILE, 'utf8');
        return JSON.parse(raw);
    } catch (_) {
        return null;
    }
}

async function checkHealth() {
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 3000);
        const r = await fetch(`${CEREBRO_URL}/api/health`, { signal: ctrl.signal });
        clearTimeout(timer);
        if (!r.ok) return { alive: true, status: `HTTP ${r.status}` };
        const data = await r.json();
        return {
            alive: true,
            status: data.status,
            stability: data.stability,
            cycles: data.cycles,
            uptimeSec: data.life?.uptimeSec,
            heapMB: data.health?.heapMB,
        };
    } catch (e) {
        return { alive: false, error: e.message };
    }
}

async function tick() {
    const tracker = readTracker();
    if (!tracker) {
        lastState.heartbeats++;
        if (lastState.heartbeats % 15 === 0) {
            log(C.dim, `(esperando tracker en ${TRACKER_FILE}...)`);
        }
        return;
    }

    const launches = tracker.launches || [];
    const crashes = tracker.crashes || [];
    const errors = tracker.errors || [];

    // ---------- Nuevo arranque ----------
    if (launches.length > lastState.launchCount) {
        const newLaunches = launches.slice(lastState.launchCount);
        for (const l of newLaunches) {
            log(C.green, `🚀 NUEVO ARRANQUE: ${l.id}`);
            console.log(`   ${color(C.dim, 'pid:')} ${l.pid}  ${color(C.dim, 'node:')} ${l.node}  ${color(C.dim, 'env:')} ${l.env}`);
            if (lastState.lastLaunchAt > 0) {
                const gap = l.at - lastState.lastLaunchAt;
                const gapStr = gap < 1000 ? `${gap}ms` : `${(gap / 1000).toFixed(1)}s`;
                const col = gap < 30000 ? C.red : (gap < 300000 ? C.yellow : C.green);
                console.log(`   ${color(C.dim, 'gap desde anterior:')} ${color(col, gapStr)}`);
            }
            lastState.lastLaunchAt = l.at;
        }
        lastState.launchCount = launches.length;
    }

    // ---------- Nuevo crash ----------
    if (crashes.length > lastState.crashCount) {
        const newCrashes = crashes.slice(lastState.crashCount);
        for (const c of newCrashes) {
            log(C.red, `💥 CRASH DETECTADO`);
            console.log(`   ${color(C.dim, 'prev boot:')} ${c.prevBootId}`);
            console.log(`   ${color(C.dim, 'prev pid:')} ${c.prevPid}`);
            console.log(`   ${color(C.dim, 'gap:')} ${c.gapMs}ms`);
        }
        lastState.crashCount = crashes.length;
    }

    // ---------- Nuevo error ----------
    if (errors.length > lastState.errorCount) {
        const newErrors = errors.slice(lastState.errorCount);
        for (const e of newErrors) {
            const col = e.fatal ? C.red : C.yellow;
            log(col, `❌ ERROR ${e.fatal ? 'FATAL' : ''}: ${e.message?.substring(0, 100)}`);
            if (e.stack) {
                const stack = Array.isArray(e.stack) ? e.stack : String(e.stack).split('\n');
                for (const line of stack.slice(0, 3)) {
                    console.log(`   ${color(C.dim, line)}`);
                }
            }
        }
        lastState.errorCount = errors.length;
    }

    // ---------- Último shutdown ----------
    const ls = tracker.lastShutdown;
    if (ls && (!lastState.lastShutdown || ls.at !== lastState.lastShutdown.at)) {
        const col = ls.exitCode === 0 ? C.green : C.red;
        log(col, `🔻 SHUTDOWN: ${ls.reason} (exit ${ls.exitCode})`);
        console.log(`   ${color(C.dim, 'uptime:')} ${(ls.uptime || 0).toFixed(1)}s  ${color(C.dim, 'ciclos:')} ${ls.cycles}`);
        lastState.lastShutdown = ls;
    }

    // ---------- Último error ----------
    const le = tracker.lastError;
    if (le && (!lastState.lastError || le.at !== lastState.lastError.at)) {
        log(C.red, `💥 LAST ERROR: ${le.message?.substring(0, 100)}`);
        lastState.lastError = le;
    }
}

async function heartbeat() {
    const h = await checkHealth();
    if (h.alive) {
        lastState.heartbeats++;
        if (lastState.heartbeats % 30 === 0) {
            // Cada minuto, log de salud
            const heap = h.heapMB ? `${h.heapMB}MB` : '?';
            const cycles = h.cycles ?? '?';
            const stab = h.stability ? (h.stability * 100).toFixed(0) + '%' : '?';
            log(C.blue, `❤️  health=${h.status} heap=${heap} ciclos=${cycles} estabilidad=${stab}`);
        }
    } else {
        log(C.red, `💔 CEREBRO NO RESPONDE: ${h.error}`);
        console.log(`   ${color(C.dim, 'Verifica:')} ${color(C.cyan, CEREBRO_URL + '/api/health')}`);
    }
}

// ============================================================
// ARRANQUE
// ============================================================
function main() {
    console.log(color(C.bold + C.magenta, '\n╔══════════════════════════════════════════════════════════╗'));
    console.log(color(C.bold + C.magenta, '║   WATCH-RESTARTS — Vigilancia en vivo                   ║'));
    console.log(color(C.bold + C.magenta, '╚══════════════════════════════════════════════════════════╝'));
    console.log(color(C.dim, `   Tracker:  ${TRACKER_FILE}`));
    console.log(color(C.dim, `   Cerebro:  ${CEREBRO_URL}`));
    console.log(color(C.dim, `   Poll:     cada ${POLL_INTERVAL_MS}ms`));
    console.log(color(C.dim, `   Ctrl+C para salir\n`));

    // Estado inicial
    const initial = readTracker();
    if (initial) {
        lastState.launchCount = (initial.launches || []).length;
        lastState.crashCount = (initial.crashes || []).length;
        lastState.errorCount = (initial.errors || []).length;
        lastState.lastLaunchAt = initial.launches?.[initial.launches.length - 1]?.at || 0;
        lastState.lastShutdown = initial.lastShutdown;
        lastState.lastError = initial.lastError;
        log(C.green, `📊 Estado inicial: ${lastState.launchCount} arranques, ${lastState.crashCount} crashes, ${lastState.errorCount} errores`);
    } else {
        log(C.yellow, '⚠️  Tracker no existe todavía');
    }

    // Loop principal
    setInterval(tick, POLL_INTERVAL_MS);
    setInterval(heartbeat, 5000);

    // Heartbeat inicial
    setTimeout(heartbeat, 500);
}

main();
