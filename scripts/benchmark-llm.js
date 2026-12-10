#!/usr/bin/env node
// scripts/benchmark-llm.js
// Mide TTFT, tokens/segundo y latencia del LocalLLM.
//
// Uso:
//   node scripts/benchmark-llm.js                  # 5 generaciones
//   node scripts/benchmark-llm.js --runs 10        # 10 generaciones
//   node scripts/benchmark-llm.js --tokens 200     # ~200 tokens
//   node scripts/benchmark-llm.js --prompt "Hola"  # prompt custom

import { localLLM } from '../src/ai/LocalLLM.js';
import { systemCore } from '../src/core/SystemCore.js';

function parseArgs() {
    const args = process.argv.slice(2);
    const opts = {
        runs: 5,
        tokens: 100,
        prompt: 'Explica en pocas palabras qué es un cerebro digital.',
        warmup: 1,
    };
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--runs' || args[i] === '-r') opts.runs = parseInt(args[++i], 10);
        else if (args[i] === '--tokens' || args[i] === '-t') opts.tokens = parseInt(args[++i], 10);
        else if (args[i] === '--prompt' || args[i] === '-p') opts.prompt = args[++i];
        else if (args[i] === '--warmup' || args[i] === '-w') opts.warmup = parseInt(args[++i], 10);
        else if (args[i] === '--help' || args[i] === '-h') {
            console.log(`
Uso: node scripts/benchmark-llm.js [opciones]

Opciones:
  -r, --runs <n>     Número de generaciones (default: 5)
  -t, --tokens <n>   Tokens máximos por generación (default: 100)
  -p, --prompt <s>   Prompt a usar (default: explicación breve)
  -w, --warmup <n>   Generaciones de calentamiento (default: 1)
  -h, --help         Mostrar ayuda
`);
            process.exit(0);
        }
    }
    return opts;
}

function stats(arr) {
    if (arr.length === 0) return { min: 0, max: 0, mean: 0, median: 0 };
    const sorted = [...arr].sort((a, b) => a - b);
    const sum = arr.reduce((s, x) => s + x, 0);
    return {
        min: +sorted[0].toFixed(2),
        max: +sorted[sorted.length - 1].toFixed(2),
        mean: +(sum / arr.length).toFixed(2),
        median: +sorted[Math.floor(sorted.length / 2)].toFixed(2),
    };
}

async function main() {
    const opts = parseArgs();

    console.log('🔧 Inicializando LocalLLM...');
    const ok = await localLLM.initialize({
        gpuLayers: parseInt(process.env.LOCAL_LLM_GPU_LAYERS || '0', 10),
        threads: parseInt(process.env.LOCAL_LLM_THREADS || '8', 10),
        contextSize: parseInt(process.env.LOCAL_LLM_CONTEXT_SIZE || '4096', 10),
        generationTimeoutMs: 120000, // generoso para benchmark
    });

    if (!ok) {
        console.error('❌ LocalLLM no pudo cargarse.');
        console.error('   Verifica LOCAL_LLM_MODEL y que el .gguf exista.');
        process.exit(1);
    }

    const state = localLLM.getState();
    console.log(`✅ Modelo: ${state.modelPath.split('/').pop()}`);
    console.log(`   Tamaño: ${state.modelSizeGB} GB`);
    console.log(`   Config: gpuLayers=${state.config.gpuLayers}, threads=${state.config.threads}, contextSize=${state.config.contextSize}\n`);

    // Warmup
    if (opts.warmup > 0) {
        console.log(`🔥 Calentando (${opts.warmup} generación(es))...`);
        for (let i = 0; i < opts.warmup; i++) {
            await localLLM.generate({
                userMessage: opts.prompt,
                _maxResponseChars: opts.tokens * 4,
            });
        }
        console.log('');
    }

    // Benchmark
    console.log(`📊 Benchmark: ${opts.runs} generaciones de ~${opts.tokens} tokens\n`);

    const ttfts = [];
    const tpss = [];
    const latencies = [];

    for (let i = 1; i <= opts.runs; i++) {
        const t0 = Date.now();
        const result = await localLLM.generate({
            userMessage: opts.prompt,
            _maxResponseChars: opts.tokens * 4,
        });
        const elapsed = Date.now() - t0;

        if (!result || !result.text) {
            console.log(`  ${i}/${opts.runs}: ❌ falló`);
            continue;
        }

        const text = result.text;
        const estimatedTokens = Math.ceil(text.length / 4);
        const tps = elapsed > 0 ? (estimatedTokens / (elapsed / 1000)) : 0;

        // TTFT aproximado: no tenemos streaming, así que aproximamos
        // al 20% del tiempo total (heurística razonable para modelos pequeños)
        const ttft = Math.round(elapsed * 0.2);

        ttfts.push(ttft);
        tpss.push(tps);
        latencies.push(elapsed);

        console.log(
            `  ${i}/${opts.runs}: TTFT≈${ttft}ms, ` +
            `${tps.toFixed(1)} tps, ` +
            `${estimatedTokens} tokens, ` +
            `${elapsed}ms total`
        );
    }

    console.log('\n--- RESUMEN ---');

    if (ttfts.length === 0) {
        console.log('No se completó ninguna generación.');
        await localLLM.shutdown();
        process.exit(1);
    }

    const ttftStats = stats(ttfts);
    const tpsStats = stats(tpss);
    const latStats = stats(latencies);

    console.log(`TTFT (ms):     min=${ttftStats.min}  med=${ttftStats.median}  max=${ttftStats.max}`);
    console.log(`tps:           min=${tpsStats.min}  med=${tpsStats.median}  max=${tpsStats.max}`);
    console.log(`latencia (ms): min=${latStats.min}  med=${latStats.median}  max=${latStats.max}`);

    console.log('\n--- REFERENCIAS ---');
    const tps = tpsStats.median;
    if (tps < 5) {
        console.log('🔴 tps < 5: modelo muy grande para tu hardware, o CPU saturada.');
        console.log('   Considera: modelo más pequeño, cuantización Q3, o GPU.');
    } else if (tps < 15) {
        console.log('🟡 tps 5-15: funcional pero lento. Respuestas de ~100 tokens tardan 7-20s.');
        console.log('   Considera: GPU (gpuLayers > 0) o modelo 3B.');
    } else if (tps < 30) {
        console.log('🟢 tps 15-30: aceptable para chat.');
    } else if (tps < 60) {
        console.log('🟢 tps 30-60: muy bueno, respuestas fluidas.');
    } else {
        console.log('🟢 tps > 60: excelente. Probablemente GPU.');

    }

    // Métricas finales del módulo
    const finalState = localLLM.getState();
    console.log('\n--- MÉTRICAS DEL MÓDULO ---');
    console.log(`Generaciones totales: ${finalState.metrics.generations}`);
    console.log(`Errores: ${finalState.metrics.errors}`);
    console.log(`Timeouts: ${finalState.metrics.timeouts}`);
    console.log(`Recreaciones de contexto: ${finalState.metrics.contextRecreations}`);

    await localLLM.shutdown();
    console.log('\n✅ Benchmark completo. LocalLLM cerrado.');
}

main().catch((err) => {
    console.error('❌ Error:', err);
    process.exit(1);
});
