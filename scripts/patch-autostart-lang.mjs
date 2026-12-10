#!/usr/bin/env node
import fs from 'fs';
import path from 'path';

const ROOT = '/srv/cerebro';
const TS = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 15);

function read(p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); }
function write(p, c) { fs.writeFileSync(path.join(ROOT, p), c, 'utf8'); }
function backup(p) {
    const dst = path.join(ROOT, p + '.bak.autostart.' + TS);
    fs.copyFileSync(path.join(ROOT, p), dst);
    console.log('  backup →', dst);
}
function replaceOnce(file, search, replacement, label) {
    let c = read(file);
    if (!c.includes(search)) {
        console.error('  ✗ ' + label + ': NO se encontró el texto original en ' + file);
        return false;
    }
    if (c.includes(replacement.slice(0, 80))) {
        console.log('  = ' + label + ': ya aplicado.');
        return true;
    }
    backup(file);
    c = c.replace(search, replacement);
    write(file, c);
    console.log('  ✓ ' + label + ': aplicado.');
    return true;
}

// ------------------------------------------------------------
// PARCHE A — SystemCore.js: arranque robusto del auto-ingest
// ------------------------------------------------------------
console.log('\n[PARCHE A] SystemCore.js — auto-ingest robusto');

const fileA = 'src/core/SystemCore.js';
const c = read(fileA);

// Localizar el bloque setImmediate actual (desde "[LangNeuralAutoIngest V1.0]"
// hasta el cierre del try/catch del setImmediate). Buscamos el bloque exacto
// que va desde el comentario hasta el cierre del catch del setImmediate.
const startMarker = '        // [LangNeuralAutoIngest V1.0] Ingesta automática del corpus al bridge';
const endMarker   = "            console.warn('⚠️  LangNeuralAutoIngest no se pudo instanciar:', e.message);\n        }";

const startIdx = c.indexOf(startMarker);
const endIdx   = c.indexOf(endMarker);

if (startIdx === -1 || endIdx === -1) {
    console.error('  ✗ A: no se encontraron los marcadores de inicio/fin del bloque LangNeuralAutoIngest.');
    process.exit(1);
}

const oldBlock = c.slice(startIdx, endIdx + endMarker.length);

const newBlock = `        // [LangNeuralAutoIngest V1.0] Ingesta automática del corpus al bridge
        // [FIX AUTOSTART] Arranque robusto: se ejecuta SIEMPRE, con logs a stdout,
        // fallback a bootstrap si no hay checkpoint, y reintento si falla.
        try {
            if (!this.langNeuralAutoIngest) {
                this.langNeuralAutoIngest = new LangNeuralAutoIngest({
                    bridge: languageNeuralBridge,
                });
                this.modules.set('langNeuralAutoIngest', this.langNeuralAutoIngest);
                process.stdout.write('\\n📚 LangNeuralAutoIngest registrado\\n');

                // [FIX AUTOSTART] Arrancar en cuanto el bucle de eventos esté libre,
                // sin depender de que el sustrato esté listo (el bridge no lo necesita).
                setImmediate(async () => {
                    const log = (msg) => {
                        process.stdout.write('[LangNeuralAutoIngest] ' + msg + '\\n');
                        try { systemCore.logSystem('[LangNeuralAutoIngest] ' + msg, 'info'); } catch (_) {}
                    };
                    const warn = (msg) => {
                        process.stdout.write('[LangNeuralAutoIngest] ⚠️ ' + msg + '\\n');
                        try { systemCore.logSystem('[LangNeuralAutoIngest] ' + msg, 'warning'); } catch (_) {}
                    };

                    try {
                        log('auto-start: iniciando bootstrap');
                        let ck = null;
                        try {
                            ck = await this.langNeuralAutoIngest.loadCheckpoint();
                            log('checkpoint: ' + JSON.stringify(ck));
                        } catch (e) {
                            warn('loadCheckpoint falló (seguimos con bootstrap desde cero): ' + e.message);
                        }

                        // [FIX AUTOSTART] Hacer bootstrap SIEMPRE (con o sin checkpoint).
                        // El bootstrap es idempotente: si hay offset, continúa desde ahí.
                        try {
                            log('bootstrap: arrancando sobre corpus completo');
                            const r = await this.langNeuralAutoIngest.bootstrap({
                                onProgress: ({ processed, words }) => {
                                    if (processed % 500 === 0 || processed < 5) {
                                        log('progreso: ' + processed + ' líneas, ' + words + ' palabras');
                                    }
                                },
                            });
                            log('bootstrap completado: ' + JSON.stringify(r));
                        } catch (e) {
                            warn('bootstrap falló: ' + e.message + ' — reintento en 60s');
                            setTimeout(() => {
                                this.langNeuralAutoIngest.bootstrap().catch(err =>
                                    warn('reintento bootstrap falló: ' + err.message));
                            }, 60000);
                        }

                        // [FIX AUTOSTART] Guardar checkpoint al terminar (si no lo hizo ya).
                        try {
                            const saved = await this.langNeuralAutoIngest.saveCheckpoint();
                            log('checkpoint guardado: ' + JSON.stringify(saved));
                        } catch (e) {
                            warn('saveCheckpoint falló: ' + e.message);
                        }

                        // [FIX AUTOSTART] Arrancar watcher continuo para tail incremental.
                        try {
                            if (typeof this.langNeuralAutoIngest.startWatching === 'function') {
                                this.langNeuralAutoIngest.startWatching(30000);
                                log('watcher continuo arrancado (30s)');
                            }
                        } catch (e) {
                            warn('startWatching falló: ' + e.message);
                        }
                    } catch (e) {
                        warn('auto-start error: ' + (e && e.message ? e.message : String(e)));
                    }
                });
            }
        } catch (e) {
            console.warn('⚠️  LangNeuralAutoIngest no se pudo instanciar:', e.message);
        }`;

// Reemplazar el bloque completo
backup(fileA);
const updated = c.slice(0, startIdx) + newBlock + c.slice(endIdx + endMarker.length);
write(fileA, updated);
console.log('  ✓ A: bloque auto-ingest reemplazado');

// ------------------------------------------------------------
// PARCHE B — LangNeuralAutoIngest.js: saveCheckpoint robusto
// ------------------------------------------------------------
console.log('\n[PARCHE B] LangNeuralAutoIngest.js — saveCheckpoint + startWatching');

const fileB = 'src/ai/LangNeuralAutoIngest.js';
let cb = read(fileB);

// B.1 — Añadir startWatching si no existe
if (!cb.includes('startWatching(')) {
    const saveMarker = '    async saveCheckpoint() {';
    if (cb.includes(saveMarker)) {
        const startWatchingMethod = `    startWatching(intervalMs = 30000) {
        if (this._watchTimer) return { already: true };
        this._watchTimer = setInterval(async () => {
            try {
                await this.tail();
            } catch (e) {
                console.warn('[LangNeuralAutoIngest] tail error:', e.message);
            }
        }, intervalMs);
        if (this._watchTimer.unref) this._watchTimer.unref();
        console.log('[LangNeuralAutoIngest] Watching cada ' + intervalMs + 'ms → ' + this.corpusFile);
        return { watching: true, intervalMs };
    }

    stopWatching() {
        if (this._watchTimer) {
            clearInterval(this._watchTimer);
            this._watchTimer = null;
            return { stopped: true };
        }
        return { stopped: false };
    }

${saveMarker}`;
        backup(fileB);
        cb = cb.replace(saveMarker, startWatchingMethod);
        write(fileB, cb);
        console.log('  ✓ B1: startWatching/stopWatching añadidos');
    } else {
        console.error('  ✗ B1: no se encontró saveCheckpoint()');
    }
} else {
    console.log('  = B1: startWatching ya existe');
}

console.log('\n✅ Parches A y B aplicados.');
console.log('   Reinicia el contenedor para que arranque el bootstrap.');
console.log('   Comando: cd /srv/cerebro && docker compose restart cerebro-digital');
