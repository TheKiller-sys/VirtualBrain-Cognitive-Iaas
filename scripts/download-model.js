#!/usr/bin/env node
// scripts/download-model.js
// Descarga modelos GGUF desde HuggingFace a ./models/.
//
// Uso:
//   node scripts/download-model.js                    # modelo default (3B)
//   node scripts/download-model.js --model 8b         # llama-3.1-8b
//   node scripts/download-model.js --model qwen2.5-7b # qwen2.5-7b (mejor español)
//   node scripts/download-model.js --list             # listar disponibles

import fs from 'fs';
import path from 'path';
import https from 'https';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const MODELS_DIR = path.join(ROOT, 'models');

const MODELS = {
    'llama-3.2-3b': {
        name: 'llama-3.2-3b-instruct-q4_k_m.gguf',
        url: 'https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/main/Llama-3.2-3B-Instruct-Q4_K_M.gguf',
        sizeGB: 2.0,
        desc: 'Llama 3.2 3B — rápido en CPU, calidad básica',
    },
    'llama-3.1-8b': {
        name: 'llama-3.1-8b-instruct-q4_k_m.gguf',
        url: 'https://huggingface.co/bartowski/Meta-Llama-3.1-8B-Instruct-GGUF/resolve/main/Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf',
        sizeGB: 5.0,
        desc: 'Llama 3.1 8B — buena calidad general, ~5 GB',
    },
    'qwen2.5-7b': {
        name: 'qwen2.5-7b-instruct-q4_k_m.gguf',
        url: 'https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF/resolve/main/Qwen2.5-7B-Instruct-Q4_K_M.gguf',
        sizeGB: 4.7,
        desc: 'Qwen 2.5 7B — excelente español, ~4.7 GB',
    },
    'qwen2.5-14b': {
        name: 'qwen2.5-14b-instruct-q4_k_m.gguf',
        url: 'https://huggingface.co/bartowski/Qwen2.5-14B-Instruct-GGUF/resolve/main/Qwen2.5-14B-Instruct-Q4_K_M.gguf',
        sizeGB: 9.0,
        desc: 'Qwen 2.5 14B — muy buena calidad, requiere 12GB+ RAM/VRAM',
    },
    'mistral-nemo-12b': {
        name: 'mistral-nemo-12b-instruct-q4_k_m.gguf',
        url: 'https://huggingface.co/bartowski/Mistral-Nemo-Instruct-2407-GGUF/resolve/main/Mistral-Nemo-Instruct-2407-Q4_K_M.gguf',
        sizeGB: 7.5,
        desc: 'Mistral Nemo 12B — buen equilibrio calidad/velocidad',
    },
};

function parseArgs() {
    const args = process.argv.slice(2);
    const opts = { model: 'llama-3.2-3b', list: false, force: false };

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--list' || args[i] === '-l') opts.list = true;
        else if (args[i] === '--force' || args[i] === '-f') opts.force = true;
        else if (args[i] === '--model' || args[i] === '-m') opts.model = args[++i];
        else if (args[i] === '--help' || args[i] === '-h') opts.help = true;
    }
    return opts;
}

function printHelp() {
    console.log(`
Uso: node scripts/download-model.js [opciones]

Opciones:
  -m, --model <name>   Modelo a descargar (default: llama-3.2-3b)
  -l, --list           Listar modelos disponibles
  -f, --force          Sobrescribir si ya existe
  -h, --help           Mostrar esta ayuda

Modelos disponibles: ver --list
`);
}

function listModels() {
    console.log('\nModelos disponibles:\n');
    for (const [key, info] of Object.entries(MODELS)) {
        console.log(`  ${key.padEnd(22)} ${info.sizeGB.toFixed(1)} GB   ${info.desc}`);
        console.log(`  ${' '.repeat(22)} → ${info.name}\n`);
    }
}

function ensureModelsDir() {
    if (!fs.existsSync(MODELS_DIR)) {
        fs.mkdirSync(MODELS_DIR, { recursive: true });
        console.log(`📁 Creado directorio: ${MODELS_DIR}`);
    }
}

function downloadFile(url, dest, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
        if (maxRedirects < 0) {
            return reject(new Error('Demasiadas redirecciones'));
        }

        https.get(url, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                return downloadFile(res.headers.location, dest, maxRedirects - 1)
                    .then(resolve)
                    .catch(reject);
            }

            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode} para ${url}`));
            }

            const total = parseInt(res.headers['content-length'] || '0', 10);
            let downloaded = 0;
            let lastLog = Date.now();

            const file = fs.createWriteStream(dest);

            res.on('data', (chunk) => {
                downloaded += chunk.length;
                const now = Date.now();
                if (now - lastLog > 1000) {
                    const pct = total > 0 ? ((downloaded / total) * 100).toFixed(1) : '?';
                    const mb = (downloaded / (1024 * 1024)).toFixed(1);
                    const totalMb = total > 0 ? (total / (1024 * 1024)).toFixed(1) : '?';
                    process.stdout.write(`\r  ⏳ ${mb}/${totalMb} MB (${pct}%)`);
                    lastLog = now;
                }
            });

            res.pipe(file);

            file.on('finish', () => {
                file.close();
                process.stdout.write('\n');
                resolve();
            });

            file.on('error', (err) => {
                fs.unlink(dest, () => {});
                reject(err);
            });
        }).on('error', reject);
    });
}

async function main() {
    const opts = parseArgs();

    if (opts.help) {
        printHelp();
        return;
    }

    if (opts.list) {
        listModels();
        return;
    }

    const model = MODELS[opts.model];
    if (!model) {
        console.error(`❌ Modelo desconocido: ${opts.model}`);
        console.error(`   Modelos disponibles: ${Object.keys(MODELS).join(', ')}`);
        process.exit(1);
    }

    ensureModelsDir();
    const dest = path.join(MODELS_DIR, model.name);

    if (fs.existsSync(dest) && !opts.force) {
        const size = (fs.statSync(dest).size / (1024 * 1024 * 1024)).toFixed(2);
        console.log(`✅ Ya existe: ${dest} (${size} GB)`);
        console.log('   Usa --force para sobrescribir.');
        return;
    }

    console.log(`\n📥 Descargando ${opts.model} (${model.sizeGB.toFixed(1)} GB)`);
    console.log(`   Descripción: ${model.desc}`);
    console.log(`   Destino: ${dest}\n`);

    const start = Date.now();

    try {
        await downloadFile(model.url, dest);
        const elapsed = ((Date.now() - start) / 1000).toFixed(1);
        const size = (fs.statSync(dest).size / (1024 * 1024 * 1024)).toFixed(2);
        console.log(`\n✅ Descarga completa en ${elapsed}s (${size} GB)`);
        console.log(`\nAñade a tu .env:`);
        console.log(`LOCAL_LLM_MODEL=${path.relative(ROOT, dest)}\n`);
    } catch (err) {
        console.error(`\n❌ Error: ${err.message}`);
        if (fs.existsSync(dest)) {
            fs.unlinkSync(dest);
        }
        process.exit(1);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
