#!/usr/bin/env node
// scripts/export-db.js
// V2.0 — Export con STREAMING para no acumular todo en memoria.
//
// CAMBIOS V2.0 (FIX SIGKILL POR OOM):
//   - [FIX CRÍTICO] Escritura incremental con fs.createWriteStream.
//     Cada tabla se escribe al fichero y se libera de memoria ANTES
//     de pasar a la siguiente. Antes se acumulaba TODO en un objeto
//     `data` y solo al final se serializaba → 2GB+ de RAM fácil.
//   - [FIX CRÍTICO] Truncado de campos > 64KB. `sistema_snapshots`
//     tiene payloads de ~650KB cada uno. 1000 filas × 650KB = 650MB
//     solo de esa tabla.
//   - [FIX CRÍTICO] LARGE_PAYLOAD_TABLES: límites más bajos para
//     tablas conocidas por tener filas gigantes.
//   - [FIX] Acepta nombres con acentos/ñ (sueno_sueños).
//   - [FIX] Log en vivo por tabla con fetchMs y ratio de truncado.
//   - [FIX] Backpressure real: espera a drain del stream.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

// ============================================================
// CONFIG
// ============================================================
const args = process.argv.slice(2);
function getArg(name, def = null) {
    const idx = args.indexOf(name);
    if (idx < 0) return def;
    return args[idx + 1] ?? def;
}

const LIMIT = parseInt(getArg('--limit', '1000'), 10);
const OUTPUT_NAME = getArg('--output', null);
const MAX_FIELD_BYTES = parseInt(getArg('--max-field-bytes', '65536'), 10);
const DB_PATH = process.env.DATABASE_PATH || path.join(ROOT, 'database', 'cerebro.db');

// Tablas conocidas por tener filas muy grandes — límites más bajos.
// Si añades tablas nuevas con payloads grandes, agrégalas aquí.
const LARGE_PAYLOAD_TABLES = new Map([
    ['sistema_snapshots', 100],       // payloads de estado completo, ~650KB/fila
    ['cognitivo_pensamientos', 500],  // pensamientos largos
    ['memoria_episodica', 500],
    ['sistema_testamentos', 50],
    ['razonamiento_trazas', 200],
    ['razonamiento_planes', 200],
    ['razonamiento_verificaciones', 200],
    ['internal_kg_edges', 500],
    ['internal_kg_nodes', 500],
]);

// ============================================================
// VALIDACIÓN
// ============================================================
function _isValidTableName(name) {
    // Acepta letras (incluyendo acentos y ñ), números y guión bajo.
    // Antes rechazaba "sueno_sueños" por la ñ.
    return typeof name === 'string' &&
           /^[a-zA-Z_áéíóúñüÁÉÍÓÚÑÜ][a-zA-Z0-9_áéíóúñüÁÉÍÓÚÑÜ]*$/.test(name);
}

// ============================================================
// TRUNCADO DE CAMPOS
// ============================================================
function _truncateValue(v, maxBytes) {
    if (v === null || v === undefined) return v;

    if (typeof v === 'string') {
        if (v.length > maxBytes) {
            return v.substring(0, maxBytes) + `…[truncado ${v.length - maxBytes} chars]`;
        }
        return v;
    }

    if (typeof v === 'number' || typeof v === 'boolean') return v;

    if (Buffer.isBuffer(v)) {
        return `[Buffer ${v.length} bytes]`;
    }

    // Objetos: se serializan tal cual (raro en SQLite, pero por si acaso)
    return v;
}

function _truncateRow(row) {
    const out = {};
    for (const [k, v] of Object.entries(row)) {
        out[k] = _truncateValue(v, MAX_FIELD_BYTES);
    }
    return out;
}

// ============================================================
// MAIN
// ============================================================
async function main() {
    const t0 = Date.now();

    console.log('═'.repeat(63));
    console.log('  📤 EXPORTAR BASE DE DATOS A JSON (V2.0 — streaming)');
    console.log('═'.repeat(63));

    if (!fs.existsSync(DB_PATH)) {
        console.error(`❌ DB no encontrada en: ${DB_PATH}`);
        process.exit(1);
    }

    const stat = fs.statSync(DB_PATH);
    const dbSizeMB = stat.size / 1024 / 1024;

    const exportsDir = path.join(ROOT, 'exports');
    if (!fs.existsSync(exportsDir)) fs.mkdirSync(exportsDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outputFile = OUTPUT_NAME
        ? path.join(exportsDir, OUTPUT_NAME)
        : path.join(exportsDir, `cerebro_export_${timestamp}.json`);

    console.log(`  Límite por tabla:    ${LIMIT}`);
    console.log(`  Máx. bytes por campo: ${MAX_FIELD_BYTES} (${(MAX_FIELD_BYTES / 1024).toFixed(0)} KB)`);
    console.log(`  📁 Ruta DB:          ${DB_PATH}`);
    console.log(`  📊 Tamaño DB:        ${dbSizeMB.toFixed(2)} MB`);
    console.log(`  📤 Destino:          ${path.relative(ROOT, outputFile)}`);
    console.log('');

    // ---------- Abrir DB en READONLY ----------
    const db = await open({
        filename: DB_PATH,
        driver: sqlite3.Database,
        mode: sqlite3.OPEN_READONLY,
    });
    console.log('  🔓 Base de datos abierta en modo READONLY');

    // ---------- Listar tablas y vistas ----------
    const objects = await db.all(`
        SELECT name, type FROM sqlite_master
        WHERE type IN ('table', 'view')
        AND name NOT LIKE 'sqlite_%'
        ORDER BY type DESC, name ASC
    `);

    const tables = objects.filter(o => o.type === 'table' && _isValidTableName(o.name));
    const views = objects.filter(o => o.type === 'view' && _isValidTableName(o.name));
    const skipped = objects.filter(o => !_isValidTableName(o.name));

    console.log(`  🔍 Encontrados: ${objects.length} objetos (${tables.length} tablas + ${views.length} vistas)`);
    if (skipped.length > 0) {
        console.log(`  ⚠️  Saltados ${skipped.length} por nombre inválido:`);
        for (const s of skipped) console.log(`     - ${s.name}`);
    }
    console.log('');

    // ---------- Stream de escritura ----------
    const ws = fs.createWriteStream(outputFile, { encoding: 'utf8' });

    // Helper para escribir con backpressure
    function writeChunk(chunk) {
        return new Promise((resolve, reject) => {
            const ok = ws.write(chunk);
            if (ok) return resolve();
            ws.once('drain', resolve);
            ws.once('error', reject);
        });
    }

    // Cabecera del JSON
    await writeChunk('{\n');
    await writeChunk(`  "exportedAt": "${new Date().toISOString()}",\n`);
    await writeChunk(`  "limitPerTable": ${LIMIT},\n`);
    await writeChunk(`  "maxFieldBytes": ${MAX_FIELD_BYTES},\n`);
    await writeChunk(`  "dbSizeMB": ${dbSizeMB.toFixed(2)},\n`);
    await writeChunk(`  "tables": {\n`);

    let firstTable = true;
    let totalRows = 0;
    let totalTruncatedFields = 0;

    // ---------- Procesar cada tabla ----------
    const allObjects = [...tables, ...views];
    for (let i = 0; i < allObjects.length; i++) {
        const { name, type } = allObjects[i];

        // ¿Cuántas filas reales tiene?
        let realCount = 0;
        try {
            const c = await db.get(`SELECT COUNT(*) AS c FROM "${name}"`);
            realCount = c?.c ?? 0;
        } catch (_) {}

        // ¿Cuántas vamos a exportar?
        const effectiveLimit = LARGE_PAYLOAD_TABLES.has(name)
            ? Math.min(LIMIT, LARGE_PAYLOAD_TABLES.get(name))
            : LIMIT;

        let rows = [];
        let fetchMs = 0;
        try {
            const ft0 = Date.now();
            rows = await db.all(`SELECT * FROM "${name}" LIMIT ${effectiveLimit}`);
            fetchMs = Date.now() - ft0;
        } catch (err) {
            console.log(`  ⚠️  ${name.padEnd(42)} ERROR: ${err.message}`);
            rows = [];
        }

        // Contar campos truncados (diagnóstico) y truncar
        let truncatedInTable = 0;
        const cleanRows = rows.map(row => {
            const r = _truncateRow(row);
            for (const [k, v] of Object.entries(r)) {
                if (typeof v === 'string' && v.includes('…[truncado')) {
                    truncatedInTable++;
                }
            }
            return r;
        });
        totalTruncatedFields += truncatedInTable;

        // Serializar (solo esta tabla — se libera después)
        let tableJson;
        try {
            tableJson = JSON.stringify(cleanRows, null, 2);
        } catch (err) {
            console.log(`  ⚠️  ${name.padEnd(42)} JSON.stringify falló: ${err.message}`);
            tableJson = '[]';
        }

        // Escribir al stream
        const prefix = firstTable ? '' : ',\n';
        await writeChunk(`${prefix}    "${name}": ${tableJson}`);
        firstTable = false;

        totalRows += cleanRows.length;

        // Log compacto por tabla
        const icon = type === 'view' ? '👁️ ' : '📋';
        const ratio = realCount > 0 ? ` (de ${realCount})` : '';
        const truncNote = truncatedInTable > 0 ? `  ✂️ ${truncatedInTable} campos truncados` : '';
        console.log(
            `  ${icon} ${name.padEnd(42)} ${String(cleanRows.length).padStart(5)} filas${ratio}  (${fetchMs}ms)${truncNote}`
        );

        // Liberar memoria explícitamente
        rows = null;
    }

    // Cerrar JSON
    await writeChunk('\n  }\n}\n');

    // Cerrar stream
    await new Promise((resolve, reject) => {
        ws.end((err) => err ? reject(err) : resolve());
    });

    await db.close();

    const totalMs = Date.now() - t0;
    const finalSize = fs.statSync(outputFile).size;

    console.log('');
    console.log('═'.repeat(63));
    console.log(`  ✅ EXPORT COMPLETADO`);
    console.log(`  Archivo:          ${path.relative(ROOT, outputFile)}`);
    console.log(`  Tamaño final:     ${(finalSize / 1024 / 1024).toFixed(2)} MB`);
    console.log(`  Filas totales:    ${totalRows.toLocaleString()}`);
    console.log(`  Objetos:          ${tables.length} tablas + ${views.length} vistas`);
    console.log(`  Campos truncados: ${totalTruncatedFields}`);
    console.log(`  Duración:         ${(totalMs / 1000).toFixed(1)}s`);
    console.log('═'.repeat(63));
}

main().catch(err => {
    console.error('❌ Error fatal:', err.message);
    console.error(err.stack);
    process.exit(1);
});
