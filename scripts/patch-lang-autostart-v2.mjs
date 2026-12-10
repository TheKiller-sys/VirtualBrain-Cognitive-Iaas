#!/usr/bin/env node
import fs from 'fs';
import path from 'path';

const ROOT = '/srv/cerebro';
const TS = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 15);
const FILE = 'src/core/SystemCore.js';

function backup(p) {
    const dst = path.join(ROOT, p + '.bak.autostart_v2.' + TS);
    fs.copyFileSync(path.join(ROOT, p), dst);
    console.log('backup →', dst);
}

let c = fs.readFileSync(path.join(ROOT, FILE), 'utf8');

// ============================================================
// PARTE 1: Limpiar el bloque del constructor (193-230)
// ============================================================
// Buscar desde "// [SNN-LM V1.0] Modelo de lenguaje sobre spikes" (primera ocurrencia)
// hasta el cierre del try/catch del SNNLanguageModel.
// El bloque actual es (mal anidado):
//   try {
//       if (...) {
//           this.snnLanguageModel = new SNNLanguageModel({...});
//           this.modules.set(...);
//   // [LangNeuralAutoIngest V1.0] ...   ← parche dentro del if
//   try { ... } catch (e) { ... }
//           console.log('🧠 SNNLanguageModel registrado...');
//       }
//   } catch (e) { ... }

const startMarker = '// [SNN-LM V1.0] Modelo de lenguaje sobre spikes';
const firstOccurrence = c.indexOf(startMarker);
if (firstOccurrence === -1) {
    console.error('No se encontró el marcador inicial');
    process.exit(1);
}

// Buscar el final del bloque: el catch del SNNLanguageModel
const afterStart = c.indexOf('// [LangNeuralAutoIngest V1.0]', firstOccurrence);
if (afterStart === -1) {
    console.error('No se encontró el bloque LangNeuralAutoIngest en el constructor');
    process.exit(1);
}

// Buscar el cierre del catch del SNNLanguageModel después del bloque LangNeural
const snnCatchMarker = "console.warn('⚠️  SNNLanguageModel no se pudo instanciar:', e.message);";
const snnCatchIdx = c.indexOf(snnCatchMarker, afterStart);
if (snnCatchIdx === -1) {
    console.error('No se encontró el catch del SNNLanguageModel');
    process.exit(1);
}

// El cierre real del catch es el siguiente "}" después del warn
const closeBraceIdx = c.indexOf('\n        }', snnCatchIdx);
if (closeBraceIdx === -1) {
    console.error('No se encontró el cierre del catch');
    process.exit(1);
}

const blockEnd = closeBraceIdx + '\n        }'.length;
const blockToReplace = c.slice(firstOccurrence, blockEnd);

console.log('Bloque a reemplazar (longitud ' + blockToReplace.length + ' chars)');
console.log('--- Primeras 3 líneas ---');
console.log(blockToReplace.split('\n').slice(0, 3).join('\n'));
console.log('--- Últimas 3 líneas ---');
console.log(blockToReplace.split('\n').slice(-3).join('\n'));

// Bloque nuevo: SNN limpio + LangNeural en try/catch separado
const newBlock = `// [SNN-LM V1.0] Modelo de lenguaje sobre spikes
        try {
            if (this.neuralArchitect && this.neuralArchitect.substrate && !this.snnLanguageModel) {
                this.snnLanguageModel = new SNNLanguageModel({
                    architect: this.neuralArchitect,
                    substrate: this.neuralArchitect.substrate,
                });
                this.modules.set('snnLanguageModel', this.snnLanguageModel);
                console.log('🧠 SNNLanguageModel registrado (arquitecto=' + !!this.neuralArchitect + ', substrate=' + !!this.neuralArchitect.substrate + ')');
            }
        } catch (e) {
            console.warn('⚠️  SNNLanguageModel no se pudo instanciar:', e.message);
        }

        // [LangNeuralAutoIngest V1.0] Ingesta automática del corpus al bridge
        // [FIX AUTOSTART v2] Bloque separado, fuera del if del SNN.
        try {
            if (!this.langNeuralAutoIngest) {
                this.langNeuralAutoIngest = new LangNeuralAutoIngest({
                    bridge: languageNeuralBridge,
                });
                this.modules.set('langNeuralAutoIngest', this.langNeuralAutoIngest);
                console.log('📚 LangNeuralAutoIngest registrado');
            }
        } catch (e) {
            console.warn('⚠️  LangNeuralAutoIngest no se pudo instanciar:', e.message);
        }

        // [FIX AUTOSTART v2] Arrancar bootstrap fuera del if, con flag por proceso.
        if (this.langNeuralAutoIngest && !this._langAutoStarted) {
            this._langAutoStarted = true;
            setImmediate(async () => {
                const log = (msg) => console.log('[LangNeuralAutoIngest] ' + msg);
                const warn = (msg) => console.warn('[LangNeuralAutoIngest] ⚠️ ' + msg);
                try {
                    log('auto-start: iniciando bootstrap');
                    try {
                        const ck = await this.langNeuralAutoIngest.loadCheckpoint();
                        log('checkpoint: ' + JSON.stringify(ck));
                    } catch (e) {
                        warn('loadCheckpoint falló: ' + e.message);
                    }
                    try {
                        const r = await this.langNeuralAutoIngest.bootstrap({
                            onProgress: ({ processed, words }) => {
                                if (processed % 500 === 0 || processed < 5) {
                                    log('progreso: ' + processed + ' líneas, ' + words + ' palabras');
                                }
                            },
                        });
                        log('bootstrap completado: ' + JSON.stringify(r));
                    } catch (e) {
                        warn('bootstrap falló: ' + e.message);
                    }
                    try {
                        const saved = await this.langNeuralAutoIngest.saveCheckpoint();
                        log('checkpoint guardado: ' + JSON.stringify(saved));
                    } catch (e) {
                        warn('saveCheckpoint falló: ' + e.message);
                    }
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
        }`;

backup(FILE);
c = c.slice(0, firstOccurrence) + newBlock + c.slice(blockEnd);
console.log('✓ Constructor parcheado');

// ============================================================
// PARTE 2: Añadir LangNeuralAutoIngest al segundo bloque (donde neuralArchitect existe)
// ============================================================
// Buscar el segundo bloque del SNNLanguageModel (el de initializeSystem)
const secondMarker = "this.modules.set('snnLanguageModel', this.snnLanguageModel);\n                console.log('🧠 SNNLanguageModel registrado (arquitecto=' + !!this.neuralArchitect + ', substrate=' + !!this.neuralArchitect.substrate + ')');\n            }\n        } catch (e) {\n            console.warn('⚠️  SNNLanguageModel no se pudo instanciar:', e.message);\n        }";

const secondIdx = c.indexOf(secondMarker);
if (secondIdx === -1) {
    console.warn('⚠️  No se encontró el segundo bloque del SNN. Saltando Parte 2.');
} else {
    console.log('✓ Segundo bloque encontrado. Añadiendo LangNeuralAutoIngest después.');
    const secondEnd = secondIdx + secondMarker.length;
    const afterSecondBlock = `

                    // [FIX AUTOSTART v2] LangNeuralAutoIngest en el segundo bloque,
                    // donde neuralArchitect ya existe. Bloque separado del SNN.
                    try {
                        if (!this.langNeuralAutoIngest) {
                            this.langNeuralAutoIngest = new LangNeuralAutoIngest({
                                bridge: languageNeuralBridge,
                            });
                            this.modules.set('langNeuralAutoIngest', this.langNeuralAutoIngest);
                            console.log('📚 LangNeuralAutoIngest registrado (post-initializeSystem)');
                        }
                    } catch (e) {
                        console.warn('⚠️  LangNeuralAutoIngest no se pudo instanciar (post-init):', e.message);
                    }

                    if (this.langNeuralAutoIngest && !this._langAutoStarted) {
                        this._langAutoStarted = true;
                        setImmediate(async () => {
                            const log = (msg) => console.log('[LangNeuralAutoIngest] ' + msg);
                            const warn = (msg) => console.warn('[LangNeuralAutoIngest] ⚠️ ' + msg);
                            try {
                                log('auto-start: iniciando bootstrap');
                                try {
                                    const ck = await this.langNeuralAutoIngest.loadCheckpoint();
                                    log('checkpoint: ' + JSON.stringify(ck));
                                } catch (e) {
                                    warn('loadCheckpoint falló: ' + e.message);
                                }
                                try {
                                    const r = await this.langNeuralAutoIngest.bootstrap({
                                        onProgress: ({ processed, words }) => {
                                            if (processed % 500 === 0 || processed < 5) {
                                                log('progreso: ' + processed + ' líneas, ' + words + ' palabras');
                                            }
                                        },
                                    });
                                    log('bootstrap completado: ' + JSON.stringify(r));
                                } catch (e) {
                                    warn('bootstrap falló: ' + e.message);
                                }
                                try {
                                    const saved = await this.langNeuralAutoIngest.saveCheckpoint();
                                    log('checkpoint guardado: ' + JSON.stringify(saved));
                                } catch (e) {
                                    warn('saveCheckpoint falló: ' + e.message);
                                }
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
                    }`;
    c = c.slice(0, secondEnd) + afterSecondBlock + c.slice(secondEnd);
    console.log('✓ Segundo bloque parcheado');
}

fs.writeFileSync(path.join(ROOT, FILE), c, 'utf8');
console.log('\n✅ SystemCore.js parcheado correctamente.');
console.log('   Siguiente:');
console.log('   1. node --check src/core/SystemCore.js');
console.log('   2. docker compose restart cerebro');
console.log('   3. docker compose logs cerebro --tail=100');
