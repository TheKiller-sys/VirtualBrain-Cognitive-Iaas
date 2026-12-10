// src/ai/LanguageNeuralBridge.js
// V1.1 — Puente SNN ↔ Lenguaje.
// Codificación poblacional: una palabra = un patrón de spikes.

const POOL_IN  = 'language_input';
const POOL_HID = 'language_hidden';
const POOL_OUT = 'language_output';

const EMBED_DIM         = 128;
const ACTIVE_RATIO      = 0.15;
const INJECT_CURRENT    = 3.5;
const MAX_VOCAB_ENTRIES = 20000;
const MIN_DECODE_SCORE  = 3;

export class LanguageNeuralBridge {
    constructor() {
        this._substrate = null;
        this._architect = null;
        this._attached  = false;

        this.wordVectors = new Map();
        this.wordFreq    = new Map();

        this._currentBuffer = new Map();
        this._lastInjected  = 0;
        this._lastDecoded   = null;

        this.metrics = {
            wordsEncoded:     0,
            injectionsMade:   0,
            decodesAttempted: 0,
            decodesAccepted:  0,
            decodesRejected:  0,
            attachedAt:       null,
        };
    }

    attach(substrate, architect) {
        if (!substrate || !architect) return false;
        this._substrate = substrate;
        this._architect = architect;

        const hasIn  = substrate.populations?.has(POOL_IN);
        const hasHid = substrate.populations?.has(POOL_HID);
        const hasOut = substrate.populations?.has(POOL_OUT);
        if (!hasIn || !hasHid || !hasOut) {
            console.warn(`[LangNeural] Poblaciones faltantes: in=${hasIn} hid=${hasHid} out=${hasOut}`);
            return false;
        }
        this._attached = true;
        this.metrics.attachedAt = Date.now();
        console.log('[LangNeural] attached OK · pools presentes');
        return true;
    }

    get isAttached() { return this._attached; }

    _encodeWord(word) {
        if (this.wordVectors.has(word)) {
            this.wordFreq.set(word, (this.wordFreq.get(word) || 0) + 1);
            return this.wordVectors.get(word);
        }
        const v = new Uint8Array(EMBED_DIM);
        const targetActive = Math.max(6, Math.floor(EMBED_DIM * ACTIVE_RATIO));

        let h = 2166136261 >>> 0;
        for (let i = 0; i < word.length; i++) {
            h ^= word.charCodeAt(i);
            h = Math.imul(h, 16777619) >>> 0;
        }
        let active = 0, tries = 0;
        while (active < targetActive && tries < EMBED_DIM * 4) {
            h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
            const idx = h % EMBED_DIM;
            if (v[idx] === 0) { v[idx] = 1; active++; }
            tries++;
        }

        if (this.wordVectors.size >= MAX_VOCAB_ENTRIES) {
            let victim = null, minFreq = Infinity;
            for (const [w, f] of this.wordFreq) {
                if (f < minFreq) { minFreq = f; victim = w; }
            }
            if (victim) {
                this.wordVectors.delete(victim);
                this.wordFreq.delete(victim);
            }
        }

        this.wordVectors.set(word, v);
        this.wordFreq.set(word, 1);
        this.metrics.wordsEncoded++;
        return v;
    }

    comprehendToSpikes(word, weight = 1.0, replicas = 100) {
        if (!this._attached || !word) return false;
        const pool = this._substrate.populations.get(POOL_IN);
        if (!pool) return false;
        const size = (pool.count || pool.size || 0);
        if (size === 0) return false;

        const v = this._encodeWord(word);
        const current = INJECT_CURRENT * weight;
        const perBit = Math.max(1, Math.floor(replicas / 19));

        for (let d = 0; d < EMBED_DIM; d++) {
            if (v[d] === 0) continue;
            // Replicar: cada bit activa `perBit` neuronas
            for (let r = 0; r < perBit; r++) {
                const globalIdx = pool.start + ((d * perBit + r) % size);
                this._currentBuffer.set(
                    globalIdx,
                    (this._currentBuffer.get(globalIdx) || 0) + current
                );
                this.metrics.injectionsMade++;
            }
        }
        return true;
    }

    flush() {
        if (this._currentBuffer.size === 0) return null;
        const buf = this._currentBuffer;
        this._currentBuffer = new Map();
        this._lastInjected = buf.size;
        return buf;
    }

    decodeFromSpikes() {
        this.metrics.decodesAttempted++;
        if (!this._attached) return null;
        const pool = this._substrate.populations.get(POOL_OUT);
        if (!pool) return null;

        const spikesGlobal = this._substrate.spikesCurrent || [];
        if (spikesGlobal.length === 0) {
            this.metrics.decodesRejected++;
            return null;
        }

        const start = pool.start;
        const end   = pool.start + ((pool.count || pool.size || 0));
        const active = new Uint8Array(EMBED_DIM);
        let count = 0;
        for (const idx of spikesGlobal) {
            if (idx >= start && idx < end) {
                active[(idx - start) % EMBED_DIM] = 1;
                count++;
            }
        }
        if (count === 0) {
            this.metrics.decodesRejected++;
            return null;
        }

        let best = null, bestScore = 0;
        for (const [word, vec] of this.wordVectors) {
            let s = 0;
            for (let d = 0; d < EMBED_DIM; d++) {
                if (vec[d] && active[d]) s++;
            }
            if (s > bestScore) { bestScore = s; best = word; }
        }

        if (bestScore < MIN_DECODE_SCORE) {
            this.metrics.decodesRejected++;
            return null;
        }
        this.metrics.decodesAccepted++;
        this._lastDecoded = {
            word: best,
            score: bestScore,
            activeSpikes: count,
            at: Date.now(),
        };
        return this._lastDecoded;
    }

    // [V1.1] Reconstruir vectores vacíos (por si el checkpoint los perdió)
    async rebuildVectors() {
        console.log('[LanguageNeuralBridge] Rebuilding vectors for', this.wordFreq.size, 'words...');
        let rebuilt = 0;
        let alreadyOk = 0;
        for (const [word] of this.wordFreq) {
            const existing = this.wordVectors.get(word);
            if (!existing || existing.length === 0) {
                this._encodeWord(word);
                rebuilt++;
            } else {
                alreadyOk++;
            }
        }
        console.log('[LanguageNeuralBridge] Rebuilt', rebuilt, 'vectors. Already OK:', alreadyOk, 'Total:', this.wordVectors.size);
        return { rebuilt, alreadyOk, total: this.wordVectors.size };
    }

    getState() {
        return {
            attached: this._attached,
            vocabSize: this.wordVectors.size,
            pendingCurrents: this._currentBuffer.size,
            lastInjected: this._lastInjected,
            lastDecoded: this._lastDecoded,
            metrics: { ...this.metrics },
        };
    }
}

export const languageNeuralBridge = new LanguageNeuralBridge();
export default languageNeuralBridge;
