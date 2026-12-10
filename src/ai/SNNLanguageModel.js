// src/ai/SNNLanguageModel.js
// V1.0 — SNN-LM: modelo de lenguaje sobre Spiking Neural Network.
//
// Aprende transiciones (w_t → w_{t+1}) usando el sustrato existente:
//   1. languageNeuralBridge.comprehendToSpikes(w_t) → corrientes
//   2. languageNeuralBridge.flush() → Map<neuronIdx, current>
//   3. substrate.step(null, currents) × K ticks
//   4. languageNeuralBridge.decodeFromSpikes() → ŵ
//   5. feedback(ŵ === w_{t+1}) → modula dopamina → modula gate STDP
//
// NO sustituye al LanguageSystem. Lo complementa.
// NO sustituye al LanguageNeuralBridge. Lo usa.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { languageNeuralBridge } from './LanguageNeuralBridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_TICKS_PER_WORD = 5;
const DOPA_UP   = 0.15;
const DOPA_DOWN = 0.10;
const DOPA_MIN  = 0.10;
const DOPA_MAX  = 0.90;

function tokenize(text) {
    if (typeof text !== 'string' || !text) return [];
    return text
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9áéíóúñü\s]/gi, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 2 && w.length <= 40);
}

export class SNNLanguageModel {
    constructor({ architect, substrate } = {}) {
        this._architect = architect || null;
        this._substrate = substrate || (architect?.substrate) || null;

        if (!this._substrate) {
            throw new Error('SNNLanguageModel: substrate requerido');
        }

        // [FASE 1] Registro explícito de transiciones (para SAL/CWM)
        this._transitions = new Map();  // "from|to" -> { from, to, count }
        this._semanticEmbeddings = new Map();  // [MEJORA 3] word -> Uint8Array(128)

        this.metrics = {
            sequencesTrained: 0,
            transitionsTrained: 0,
            top1Correct: 0,
            top1Total: 0,
            top5Correct: 0,
            top5Total: 0,
            perEpoch: [],
        };

        this._training = null;
        this._lastPrediction = null;

        // [FIX] Cargar checkpoint automáticamente en el constructor
        this._loadCheckpointSync();
    }

    // [FIX] Cargar checkpoint síncronamente
    _loadCheckpointSync() {
        try {
            const path = '/app/exports/lang-neural/vocab-checkpoint.json';
            if (fs.existsSync(path)) {
                const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
                if (raw.transitions && Array.isArray(raw.transitions)) {
                    this._transitions = new Map(raw.transitions);
                    console.log(`[SNNLanguageModel] Cargadas ${this._transitions.size} transiciones en constructor`);
                }
            }
        } catch (e) {
            console.warn('[SNNLanguageModel] Error cargando checkpoint en constructor:', e.message);
        }
    }

    get isTraining() { return this._training?.running === true; }

    // ============================================================
    // CORE: predice la siguiente palabra dado un contexto
    // ============================================================
    _predictFromWord(word, { topK = 5, ticks = DEFAULT_TICKS_PER_WORD } = {}) {
        console.log('[PREDICT] called for word:', word);
        // 1. Codificar la palabra → spikes (buffer interno del bridge)
        const ok = languageNeuralBridge.comprehendToSpikes(word, 20.0, 2000);
        console.log('[PREDICT] comprehendToSpikes ok:', ok, 'bufferSize:', languageNeuralBridge._currentBuffer?.size);
        if (!ok) return { word, candidates: [], chosen: null, score: 0 };

        // [FIX] Inyectar corrientes a language_output ANTES de flush
        const outPool = languageNeuralBridge._substrate?.populations?.get('language_output');
        console.log('[PREDICT] outPool:', !!outPool, 'start:', outPool?.start, 'count:', outPool?.count);
        if (outPool && outPool.start != null) {
            const outCount = outPool.count || outPool.size || 0;
            const outCurrent = 50.0;
            for (let k = 0; k < Math.min(200, outCount); k++) {
                const idx = outPool.start + k;
                languageNeuralBridge._currentBuffer.set(
                    idx,
                    (languageNeuralBridge._currentBuffer.get(idx) || 0) + outCurrent
                );
            }
        }

        // 2. Inyectar corrientes al sustrato (t=0) — AHORA incluye output
        const currents = languageNeuralBridge.flush();
        console.log('[PREDICT] flush currentsSize:', currents?.size);

        // 3. Tickear K veces
        let candidates = [];
        for (let i = 0; i < ticks; i++) {
            this._substrate.step(null, i === 0 ? currents : null);
            const c = this._readOutputRanking(topK);
            if (c.length > candidates.length) candidates = c;
        }

        // 4. Leer actividad de language_output

        // 5. Elegir top-1
        const chosen = candidates[0]?.word || null;
        const score  = candidates[0]?.score || 0;

        return { word, candidates, chosen, score };
    }

    // ============================================================
    // [MEJORA 2] Predecir desde contexto (ventana deslizante)
    // ============================================================
    _predictFromContext(contextWords, { topK = 5, ticks = DEFAULT_TICKS_PER_WORD } = {}) {
        if (!Array.isArray(contextWords) || contextWords.length === 0) {
            return { word: '', candidates: [], chosen: null, score: 0 };
        }
        
        // Usar la última palabra como "word" principal
        const word = contextWords[contextWords.length - 1];
        
        // [MEJORA] Inyectar TODAS las palabras con PESO DECRECIENTE (como atención)
        const currents = new Map();
        const n = contextWords.length;
        for (let i = 0; i < n; i++) {
            const w = contextWords[i];
            // Peso decreciente: la última palabra tiene peso 1.0, la primera 1/n
            const recency = (i + 1) / n;  // 0.1 → 1.0
            const weight = 10.0 * recency;  // Más peso a las recientes
            
            languageNeuralBridge.comprehendToSpikes(w, weight, 500);
            const c = languageNeuralBridge.flush();
            if (c) {
                for (const [idx, val] of c) {
                    currents.set(idx, (currents.get(idx) || 0) + val);
                }
            }
        }
        
        if (currents.size === 0) {
            return { word, candidates: [], chosen: null, score: 0 };
        }
        
        // Tickear y leer
        let candidates = [];
        for (let i = 0; i < ticks; i++) {
            this._substrate.step(null, i === 0 ? currents : null);
            const c = this._readOutputRanking(topK);
            if (c.length > candidates.length) candidates = c;
        }
        
        return {
            word,
            candidates,
            chosen: candidates[0]?.word || null,
            score: candidates[0]?.score || 0,
            context: contextWords,
        };
    }

    _readOutputRanking(topK) {
        const pool = this._substrate.populations.get('language_input');
        if (!pool) return [];

        const spikes = this._substrate.spikesCurrent || [];
        if (spikes.length === 0) return [];

        const start = pool.start;
        const end   = pool.start + ((pool.count || pool.size || 0));
        const EMBED_DIM = 128;
        const active = new Uint8Array(EMBED_DIM);
        for (const idx of spikes) {
            if (idx >= start && idx < end) active[(idx - start) % EMBED_DIM] = 1;
        }

        const scored = [];
        for (const [word, vec] of languageNeuralBridge.wordVectors) {
            let s = 0;
            for (let d = 0; d < EMBED_DIM; d++) if (vec[d] && active[d]) s++;
            if (s > 0) scored.push({ word, score: s });
        }
        scored.sort((a, b) => b.score - a.score);
        return scored.slice(0, topK);
    }

    // ============================================================
    // FEEDBACK: modula dopamina → STDP gate
    // ============================================================
    _feedback({ correct }) {
        const before = this._substrate.modulators.dopamina ?? 0.5;
        const delta = correct ? DOPA_UP : -DOPA_DOWN;
        let next = before + delta;
        if (next < DOPA_MIN) next = DOPA_MIN;
        if (next > DOPA_MAX) next = DOPA_MAX;
        this._substrate.modulators.dopamina = next;
        return { before, after: next, delta: next - before };
    }

    // ============================================================
    // ENTRENAMIENTO: una frase (secuencia de palabras)
    // ============================================================
    async trainSequence(words, { epochs = 1, ticksPerWord = DEFAULT_TICKS_PER_WORD, onProgress = null } = {}) {
        const tokens = Array.isArray(words) ? words : tokenize(words);
        if (tokens.length < 2) return { transitions: 0, top1: 0, top5: 0 };

        let top1 = 0, top5 = 0, total = 0;
        const transitions = tokens.length - 1;

        for (let e = 0; e < epochs; e++) {
            for (let i = 0; i < transitions; i++) {
                const w_t = tokens[i];
                const w_next = tokens[i + 1];

                const pred = this._predictFromWord(w_t, { topK: 5, ticks: ticksPerWord });
                const correct = pred.chosen === w_next;
                const inTop5 = pred.candidates.some(c => c.word === w_next);

                // [FASE 1] Registrar transición explícitamente
                const key = `${w_t}|${w_next}`;
                const entry = this._transitions.get(key);
                if (entry) {
                    entry.count++;
                } else {
                    this._transitions.set(key, { from: w_t, to: w_next, count: 1 });
                }
                if (this._transitions.size <= 3) {
                    console.log('[TRAIN] transición registrada:', w_t, '->', w_next, 'total:', this._transitions.size);
                }

                this._feedback({ correct });

                this.metrics.transitionsTrained++;
                this.metrics.top1Total++;
                this.metrics.top5Total++;
                if (correct) this.metrics.top1Correct++;
                if (inTop5)  this.metrics.top5Correct++;

                top1 += correct ? 1 : 0;
                top5 += inTop5 ? 1 : 0;
                total++;

                if (onProgress && total % 50 === 0) {
                    onProgress({
                        processed: total,
                        top1Rate: top1 / total,
                        top5Rate: top5 / total,
                        dopamina: this._substrate.modulators.dopamina,
                    });
                }
            }
        }

        this.metrics.sequencesTrained++;
        return {
            transitions: total,
            top1: total ? top1 / total : 0,
            top5: total ? top5 / total : 0,
        };
    }

    // ============================================================
    // PREDICCIÓN PÚBLICA
    // ============================================================
    predictNext(word, { topK = 5, ticks = DEFAULT_TICKS_PER_WORD } = {}) {
        const r = this._predictFromWord(word, { topK, ticks });
        this._lastPrediction = r;
        return r;
    }

    // ============================================================
    // EVALUACIÓN: top-1 / top-5 / perplejidad
    // ============================================================
    async evaluate(lines, { ticksPerWord = DEFAULT_TICKS_PER_WORD, maxSequences = 500 } = {}) {
        let top1 = 0, top5 = 0, total = 0, logProbSum = 0;
        let n = 0;
        const dopaSaved = this._substrate.modulators.dopamina;
        this._substrate.modulators.dopamina = 0.5; // fijar para evaluación

        try {
            for (const line of lines) {
                if (n++ >= maxSequences) break;
                const tokens = Array.isArray(line) ? line : tokenize(line);
                if (tokens.length < 2) continue;

                for (let i = 0; i < tokens.length - 1; i++) {
                    const w_t = tokens[i], w_next = tokens[i + 1];
                    const pred = this._predictFromWord(w_t, { topK: 50, ticks: ticksPerWord });

                    const rank = pred.candidates.findIndex(c => c.word === w_next);
                    const inTop1 = rank === 0;
                    const inTop5 = rank >= 0 && rank < 5;

                    if (inTop1) top1++;
                    if (inTop5) top5++;
                    total++;

                    // Perplejidad: rank → prob aproximada 1/(rank+1)
                    const p = rank >= 0 ? 1 / (rank + 1) : 1 / (pred.candidates.length + 2);
                    logProbSum += Math.log(p);
                }
            }
        } finally {
            this._substrate.modulators.dopamina = dopaSaved;
        }

        const perp = total > 0 ? Math.exp(-logProbSum / total) : Infinity;
        return {
            top1: total ? top1 / total : 0,
            top5: total ? top5 / total : 0,
            perplexity: perp,
            evaluated: total,
        };
    }

    // ============================================================
    // ESTADO Y PERSISTENCIA
    // ============================================================
    // ============================================================
    // [V1.1] GENERACIÓN DE SECUENCIAS (nuevo)
    // ============================================================
    async generate(seed, {
        maxTokens = 30,
        topK = 5,
        ticks = DEFAULT_TICKS_PER_WORD,
        stopWords = ['.', '!', '?'],
        temperature = 0.7,
    } = {}) {
        const seedTokens = tokenize(seed);
        if (seedTokens.length === 0) {
            return { text: '', tokens: [], confidence: 0, steps: 0 };
        }
        const generated = [...seedTokens];
        let current = seedTokens[seedTokens.length - 1];
        let confidenceSum = 0;
        let steps = 0;
        const originalDopa = this._substrate.modulators.dopamina;
        // [FIX] Dopamina neutra para generar (evita saturación)
        this._substrate.modulators.dopamina = 0.7;
  // [MEJORA 4] Más dopamina = más variedad
        try {
            while (steps < maxTokens) {
                // [MEJORA 2] Usar contexto (ventana deslizante de 3 palabras)
                // [MEJORA] Contexto completo (todas las palabras, como LLM)
                const contextWindow = generated;  // Todas las palabras
                const pred = this._predictFromContext(contextWindow, { topK, ticks });
                if (!pred.candidates || pred.candidates.length === 0) break;

                // [FIX] Elegir entre top-K con temperatura
                let chosen;
                if (temperature <= 0 || pred.candidates.length === 1) {
                    chosen = pred.chosen;
                } else {
                    const candidates = pred.candidates.slice(0, Math.min(topK, pred.candidates.length));
                    // Softmax con temperatura
                    const scores = candidates.map(c => Math.exp((c.score || 0) / temperature));
                    const sum = scores.reduce((a, b) => a + b, 0);
                    const probs = scores.map(s => s / sum);
                    // Sample aleatorio
                    const r = Math.random();
                    let cumsum = 0;
                    chosen = null;
                    for (let i = 0; i < probs.length; i++) {
                        cumsum += probs[i];
                        if (r < cumsum) {
                            chosen = candidates[i].word;
                            break;
                        }
                    }
                    if (!chosen) chosen = candidates[candidates.length - 1].word;
                }

                if (!chosen) break;
                generated.push(chosen);
                confidenceSum += (pred.score || 0);
                current = chosen;
                steps++;
                if (stopWords.includes(chosen)) break;
            }
        } finally {
            if (originalDopa !== undefined) {
                this._substrate.modulators.dopamina = originalDopa;
            }
        }
        return {
            text: generated.join(' '),
            tokens: generated,
            confidence: steps > 0 ? confidenceSum / steps : 0,
            steps,
            seed: seedTokens,
            temperature,
        };
    }

    // ============================================================
    // [V1.1] APRENDIZAJE DE PARES input → output (nuevo)
    // ============================================================
    async learn({ input, output, weight = 1.0, epochs = 1 } = {}) {
        const inputTokens = tokenize(input);
        const outputTokens = tokenize(output);
        if (inputTokens.length === 0 || outputTokens.length === 0) {
            return { learned: false, reason: 'tokens_vacios', transitions: 0 };
        }
        const sequence = [...inputTokens, ...outputTokens];
        const result = await this.trainSequence(sequence, { epochs });
        if (weight > 1.0) {
            const extra = Math.floor((weight - 1.0) * 10);
            for (let i = 0; i < extra; i++) {
                this._feedback({ correct: true });
            }
        }
        return {
            learned: true,
            transitions: result.transitions,
            top1: result.top1,
            top5: result.top5,
            inputTokens: inputTokens.length,
            outputTokens: outputTokens.length,
            weight,
        };
    }

    // ============================================================
    // [FASE 1] API para exponer conocimiento a SAL/CWM
    // ============================================================

    /**
     * Devuelve el vocabulario completo con frecuencias
     */
    getVocabulary() {
        return Array.from(languageNeuralBridge.wordFreq.entries())
            .map(([word, frequency]) => ({ word, frequency }));
    }

    /**
     * Devuelve todas las transiciones registradas
     */
    getTransitions() {
        return Array.from(this._transitions.values());
    }

    /**
     * Devuelve la frecuencia de una palabra
     */
    getWordFrequency(word) {
        return languageNeuralBridge.wordFreq.get(word) || 0;
    }

    /**
     * Devuelve palabras que co-ocurren con `word` (transiciones salientes)
     */
    getCooccurrence(word) {
        const outgoing = [];
        for (const [key, entry] of this._transitions) {
            if (entry.from === word) {
                outgoing.push({
                    word: entry.to,
                    count: entry.count,
                    probability: entry.count / (this.getWordFrequency(word) || 1),
                });
            }
        }
        outgoing.sort((a, b) => b.count - a.count);
        return outgoing;
    }

    /**
     * Devuelve palabras que preceden a `word` (transiciones entrantes)
     */
    getPredecessors(word) {
        const incoming = [];
        for (const [key, entry] of this._transitions) {
            if (entry.to === word) {
                incoming.push({
                    word: entry.from,
                    count: entry.count,
                });
            }
        }
        incoming.sort((a, b) => b.count - a.count);
        return incoming;
    }

    /**
     * Devuelve estadísticas de transiciones
     */
    getTransitionStats() {
        return {
            totalTransitions: this._transitions.size,
            vocabSize: languageNeuralBridge.wordFreq.size,
            sequencesTrained: this.metrics.sequencesTrained,
            transitionsTrained: this.metrics.transitionsTrained,
        };
    }

    // ============================================================
    // [MEJORA 3] Generar embeddings semánticos desde co-ocurrencia
    // ============================================================
    _buildSemanticEmbeddings() {
        console.log('[MEJORA 3] Construyendo embeddings semánticos...');
        
        // 1. Recopilar todas las palabras
        const allWords = new Set();
        for (const t of this._transitions.values()) {
            allWords.add(t.from);
            allWords.add(t.to);
        }
        
        // 2. Para cada palabra, crear un vector de co-ocurrencia
        const vocab = [...allWords];
        const vocabIndex = new Map();
        vocab.forEach((w, i) => vocabIndex.set(w, i));
        
        const EMBED_DIM = 128;
        let built = 0;
        
        for (const word of vocab) {
            const vec = new Uint8Array(EMBED_DIM);
            
            // Por cada transición, activar bits
            for (const t of this._transitions.values()) {
                if (t.from === word) {
                    const idx = vocabIndex.get(t.to) % EMBED_DIM;
                    vec[idx] = Math.min(255, vec[idx] + t.count);
                }
                if (t.to === word) {
                    const idx = vocabIndex.get(t.from) % EMBED_DIM;
                    vec[idx] = Math.min(255, vec[idx] + t.count);
                }
            }
            
            // Binarizar (0 o 1)
            for (let i = 0; i < EMBED_DIM; i++) {
                vec[i] = vec[i] > 0 ? 1 : 0;
            }
            
            this._semanticEmbeddings.set(word, vec);
            built++;
        }
        
        console.log(`[MEJORA 3] Embeddings construidos: ${built} palabras`);
        return { built, vocabSize: vocab.length };
    }

    getState() {
        const m = this.getMetrics();
        return {
            initialized: true,
            vocabSize: m.vocabSize,
            sequencesTrained: m.sequencesTrained,
            transitionsTrained: m.transitionsTrained,
            top1Rate: m.top1Rate,
            top5Rate: m.top5Rate,
            dopamina: m.dopamina,
            isTraining: m.isTraining,
            lastPrediction: this._lastPrediction
                ? { word: this._lastPrediction.word, chosen: this._lastPrediction.chosen }
                : null,
        };
    }

    getMetrics() {
        return {
            ...this.metrics,
            top1Rate: this.metrics.top1Total ? this.metrics.top1Correct / this.metrics.top1Total : 0,
            top5Rate: this.metrics.top5Total ? this.metrics.top5Correct / this.metrics.top5Total : 0,
            vocabSize: languageNeuralBridge.wordVectors.size,
            dopamina: this._substrate.modulators.dopamina,
            stTraining: this.isTraining,
        };
    }

    async saveCheckpoint(filePath) {
        const data = {
            savedAt: Date.now(),
            transitions: Array.from(this._transitions.entries()),
            vocab: Array.from(languageNeuralBridge.wordVectors.entries()).map(([w, v]) => [
                w,
                v instanceof Uint8Array ? Array.from(v) : 
                (Array.isArray(v) ? v : 
                (v && typeof v === 'object' ? Object.values(v) : []))
            ]),
            wordFreq: Array.from(languageNeuralBridge.wordFreq.entries()),
            metrics: this.metrics,
            dopamina: this._substrate.modulators.dopamina,
        };
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify(data));
        return { path: filePath, bytes: fs.statSync(filePath).size };
    }

    async loadCheckpoint(filePath) {
        if (!fs.existsSync(filePath)) throw new Error(`Checkpoint no existe: ${filePath}`);
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        // [FASE 1] Cargar transiciones
        if (data.transitions && Array.isArray(data.transitions)) {
            this._transitions = new Map(data.transitions);
            console.log(`[SNNLanguageModel] Cargadas ${this._transitions.size} transiciones`);
        }

        languageNeuralBridge.wordVectors = new Map(
            data.vocab.map(([w, v]) => [
                w,
                v instanceof Uint8Array ? v :
                Array.isArray(v) ? new Uint8Array(v) :
                (v && typeof v === 'object') ? new Uint8Array(Object.values(v)) :
                new Uint8Array(128)
            ])
        );
        // Regenerar vectores vacíos
        let fixed = 0;
        for (const [word, vec] of languageNeuralBridge.wordVectors) {
            if (!vec || vec.length === 0 || Array.from(vec).every(x => x === 0)) {
                languageNeuralBridge._encodeWord(word);
                fixed++;
            }
        }
        if (fixed > 0) console.log(`[SNNLanguageModel] Regenerados ${fixed} vectores vacíos`);
        languageNeuralBridge.wordFreq = new Map(data.wordFreq);
        this.metrics = data.metrics || this.metrics;
        this._substrate.modulators.dopamina = data.dopamina ?? 0.5;
        return {
            loaded: languageNeuralBridge.wordVectors.size,
            dopamina: this._substrate.modulators.dopamina,
            savedAt: data.savedAt,
        };
    }

    // ============================================================
    // ENTRENAMIENTO EN BACKGROUND (para el API)
    // ============================================================
    startTraining({ lines, epochs = 1, ticksPerWord = DEFAULT_TICKS_PER_WORD, limit = null }) {
        if (this.isTraining) return { started: false, reason: 'already_training' };
        const job = {
            running: true,
            startedAt: Date.now(),
            finishedAt: null,
            epoch: 0,
            epochs,
            processedSequences: 0,
            totalSequences: 0,
            top1: 0, top5: 0,
            error: null,
            log: [],
        };
        this._training = job;

        (async () => {
            try {
                const list = limit ? lines.slice(0, limit) : lines;
                job.totalSequences = list.length;
                for (let e = 0; e < epochs; e++) {
                    job.epoch = e + 1;
                    let t1 = 0, t5 = 0, n = 0;
                    for (const line of list) {
                        if (!job.running) break;
                        const tokens = Array.isArray(line) ? line : tokenize(line);
                        if (tokens.length < 2) continue;
                        const r = await this.trainSequence(tokens, { epochs: 1, ticksPerWord });
                        t1 += r.top1; t5 += r.top5; n++;
                        job.processedSequences++;
                        job.top1 = t1 / n; job.top5 = t5 / n;
                        if (job.processedSequences % 100 === 0) {
                            await new Promise(res => setImmediate(res));
                        }
                    }
                    job.log.push({ epoch: e + 1, top1: job.top1, top5: job.top5 });
                    this.metrics.perEpoch.push({ epoch: e + 1, top1: job.top1, top5: job.top5 });
                }
            } catch (err) {
                job.error = err.message;
            } finally {
                job.running = false;
                job.finishedAt = Date.now();
            }
        })();

        return { started: true, job };
    }

    stopTraining() {
        if (this._training) this._training.running = false;
    }

    getTrainingStatus() {
        return this._training || { running: false, message: 'sin entrenamiento' };
    }
}

export default SNNLanguageModel;
