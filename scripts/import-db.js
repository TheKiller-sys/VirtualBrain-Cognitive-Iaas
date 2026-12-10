#!/usr/bin/env node
// scripts/import-db.js
// V2.0 — Importación de base de datos desde JSON
// con soporte para "subir" el archivo de varias formas.
//
// ┌──────────────────────────────────────────────────────────────┐
// │  FORMAS DE USO                                               │
// ├──────────────────────────────────────────────────────────────┤
// │  1) Ruta como argumento (compatibilidad con V1):             │
// │       node scripts/import-db.js exports/cerebro.json         │
// │                                                              │
// │  2) Flag --file:                                             │
// │       node scripts/import-db.js --file exports/cerebro.json  │
// │                                                              │
// │  3) Pipe / stdin (ideal para archivos grandes):              │
// │       cat exports/cerebro.json | node scripts/import-db.js   │
// │                                                              │
// │  4) Modo interactivo (arrastrar y soltar):                   │
// │       node scripts/import-db.js                              │
// │     → te pide la ruta. Arrastra el archivo al terminal.      │
// │                                                              │
// │  5) Añade --yes / -y para no pedir confirmación (CI).        │
// └──────────────────────────────────────────────────────────────┘

import { DatabaseManager } from '../src/core/DatabaseManager.js';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import readline from 'readline';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

// Aviso de memoria a partir de este tamaño
const LARGE_FILE_WARN_MB = 100;

// ------------------------------------------------------------------
// Resolver la fuente del archivo
// ------------------------------------------------------------------
async function resolveInput() {
    const argv = process.argv.slice(2);
    const assumeYes = argv.includes('--yes') || argv.includes('-y');

    // 1) --file <path>
    const fi = argv.indexOf('--file');
    if (fi >= 0) {
        const p = argv[fi + 1];
        if (!p) throw new Error('Falta la ruta después de --file');
        return { kind: 'path', value: normalizePath(p), assumeYes };
    }

    // 2) primer argumento posicional que no sea un flag
    const positional = argv.find(a => !a.startsWith('-'));
    if (positional) {
        return { kind: 'path', value: normalizePath(positional), assumeYes };
    }

    // 3) stdin (pipe o redirección)
    if (!process.stdin.isTTY) return { kind: 'stdin', assumeYes };

    // 4) interactivo (arrastrar y soltar)
    return { kind: 'interactive', assumeYes };
}

function normalizePath(p) {
    let s = String(p).trim().replace(/^['"]|['"]$/g, '');
    if (s.startsWith('file://')) {
        try { s = fileURLToPath(s); } catch { /* ignore */ }
    }
    return path.isAbsolute(s) ? s : path.resolve(process.cwd(), s);
}

function promptPath() {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => {
        rl.question(
            '\n📎 Arrastra el archivo .json al terminal (o pega la ruta) y pulsa Enter:\n> ',
            a => { rl.close(); resolve(normalizePath(a)); }
        );
    });
}

async function readStdin() {
    return new Promise((resolve, reject) => {
        const chunks = [];
        process.stdin.on('data', c => chunks.push(c));
        process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
        process.stdin.on('error', reject);
    });
}

// ------------------------------------------------------------------
// Cargar y validar JSON
// ------------------------------------------------------------------
async function loadJson(input) {
    let buffer, display;

    if (input.kind === 'stdin') {
        display = '<stdin>';
        console.log('📥 Leyendo desde stdin...');
        buffer = await readStdin();
    } else {
        let p = input.value;
        if (input.kind === 'interactive') p = await promptPath();

        if (!p) throw new Error('No se indicó ningún archivo');
        if (!fs.existsSync(p)) throw new Error(`Archivo no encontrado: ${p}`);
        if (fs.statSync(p).isDirectory()) throw new Error(`Es un directorio, no un archivo: ${p}`);

        const size = fs.statSync(p).size;
        if (size === 0) throw new Error(`Archivo vacío: ${p}`);

        const sizeMB = size / (1024 * 1024);
        display = path.relative(ROOT, p) || p;

        if (sizeMB > LARGE_FILE_WARN_MB) {
            console.warn(
                `⚠️  Archivo grande: ${sizeMB.toFixed(1)} MB. ` +
                `Se cargará en memoria; si supera ~1-2 GB podría fallar por OOM.`
            );
        }

        console.log(`📂 Leyendo ${display} (${sizeMB.toFixed(2)} MB)...`);
        buffer = await fs.promises.readFile(p);
    }

    // Quita BOM si el archivo viene de Windows / algunos exportadores
    let text = buffer.toString('utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

    console.log('🧩 Parseando JSON...');
    let data;
    try {
        data = JSON.parse(text);
    } catch (err) {
        throw new Error(`JSON inválido: ${err.message}`);
    }

    if (!data || typeof data !== 'object' || !data.tables || typeof data.tables !== 'object') {
        throw new Error('Formato inesperado: falta la propiedad "tables"');
    }

    return { data, display };
}

// ------------------------------------------------------------------
// Main
// ------------------------------------------------------------------
async function main() {
    console.log('═'.repeat(63));
    console.log('  📥 IMPORTAR BASE DE DATOS DESDE JSON');
    console.log('═'.repeat(63));

    const input = await resolveInput();
    const { data, display } = await loadJson(input);

    const tableCount = Object.keys(data.tables).length;

    console.log('');
    console.log(`  📄 Archivo:       ${display}`);
    console.log(`  📋 Tablas/vistas: ${tableCount}`);
    if (data.exportedAt)    console.log(`  🕒 Exportado:     ${data.exportedAt}`);
    if (data.limitPerTable) console.log(`  🔢 Límite/tabla:  ${data.limitPerTable}`);
    if (data.maxFieldBytes) console.log(`  ✂️  Máx/campo:      ${data.maxFieldBytes} bytes`);
    console.log('');

    const db = new DatabaseManager();
    await db.initialize();

    // Confirmación si la BD ya tiene datos (evita sobreescribir sin querer)
    if (process.stdin.isTTY && !input.assumeYes) {
        const m0 = await db.getMetrics().catch(() => null);
        if (m0 && m0.tableCount > 0 && m0.databaseSize > 0) {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            const ok = await new Promise(res => {
                rl.question(
                    `  ⚠️  La BD actual tiene ${m0.tableCount} tablas ` +
                    `(${(m0.databaseSize / 1024 / 1024).toFixed(2)} MB). ` +
                    `¿Sobreescribir? (s/N): `,
                    a => { rl.close(); res(/^s/i.test(a.trim())); }
                );
            });
            if (!ok) {
                console.log('\n  ❌ Importación cancelada.');
                await db.close();
                return;
            }
        }
    }

    console.log('  ⏳ Importando...');
    const t0 = Date.now();

    await db.importFromJSON(data);

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    const metrics = await db.getMetrics();
    await db.close();

    console.log('');
    console.log('═'.repeat(63));
    console.log('  ✅ IMPORTACIÓN COMPLETADA');
    console.log(`  Tablas:   ${metrics.tableCount}`);
    if (metrics.viewCount != null) console.log(`  Vistas:   ${metrics.viewCount}`);
    console.log(`  Tamaño:   ${(metrics.databaseSize / 1024 / 1024).toFixed(2)} MB`);
    console.log(`  Duración: ${elapsed}s`);
    console.log('═'.repeat(63));
}

main().catch(err => {
    console.error('\n❌ Error:', err.message);
    if (process.env.DEBUG) console.error(err.stack);
    process.exit(1);
});
