// src/modules/AtmosphericMemory.js
// V1.0 — Memoria asociativa profunda ("Red de Ecos").
//
// Cada concepto despliega una atmósfera consistente: temperatura,
// apertura, densidad, luminosidad. Esta atmósfera se calcula como
// la suma ponderada (por similitud³) de las firmas sensoriales de
// sus top-K vecinos más similares en un espacio latente 32D.
//
// El espacio latente es HASH-BASED: cada nombre de símbolo genera
// deterministamente su embedding y su firma sensorial. No es
// semántica real, pero es ESTABLE. Cada concepto tiene siempre la
// misma atmósfera, y por lo tanto el LLM puede hablar de "el sabor
// de la libertad" con consistencia.
//
// API PÚBLICA:
//   · getAtmosphere(conceptName, { topK, threshold }) → atmósfera completa
//   · getTopAtmospheresForEntities(entities, opts) → mejores de una lista
//   · describeAtmosphere(atm) → texto legible
//   · invalidateCache() → fuerza recálculo
//
// CONTRATO SystemCore:
//   initialize, update, updateSlow, getState, exportData,
//   importData, reset, applyModulation, handleSituation,
//   emergencyProtocol.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES
// ============================================================
const EMBEDDING_DIM = 32;
const ATMOSPHERE_WEIGHT_EXPONENT = 3;
const DEFAULT_TOP_K = 150;
const DEFAULT_THRESHOLD = 0.05;
const SENSORY_KEYS = Object.freeze(['temperatura', 'apertura', 'densidad', 'luminosidad']);

const NEUTRAL_SIGNATURE = Object.freeze({
    temperatura: 0.5,
    apertura: 0.5,
    densidad: 0.5,
    luminosidad: 0.5,
});

const MAX_EMBEDDING_CACHE = 5000;
const MAX_SIGNATURE_CACHE = 5000;
const MAX_ATMOSPHERE_CACHE = 500;
const ATMOSPHERE_CACHE_TTL_MS = 60000;

// Umbrales para que una atmósfera sea "describible" al LLM.
const MIN_NEIGHBOR_COUNT_FOR_DESCRIPTION = 5;
const MIN_MAX_SIMILARITY_FOR_DESCRIPTION = 0.15;

// ============================================================
// HELPERS DETERMINISTAS
// ============================================================

/**
 * FNV-1a hash: 32 bits, estable, rápido.
 */
function _fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h * 0x01000193) >>> 0;
    }
    return h;
}

/**
 * PRNG lineal congruencial (LCG). Determinista por seed.
 * Devuelve una función que produce valores en [0, 1).
 */
function _seededRandom(seed) {
    let state = seed >>> 0;
    if (state === 0) state = 0x1a2b3c4d;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0xFFFFFFFF;
    };
}

/**
 * Construye un embedding 32D determinista y normalizado.
 * Mismo nombre → mismo embedding siempre.
 */
function _buildStableEmbedding(name) {
    if (!name || typeof name !== 'string') return null;

    const hash = _fnv1a('emb:' + name.toLowerCase());
    const rng = _seededRandom(hash);

    const vec = new Float32Array(EMBEDDING_DIM);
    let normSq = 0;

    for (let i = 0; i < EMBEDDING_DIM; i++) {
        const v = rng() * 2 - 1;
        vec[i] = v;
        normSq += v * v;
    }

    const norm = Math.sqrt(normSq) || 1;
    for (let i = 0; i < EMBEDDING_DIM; i++) vec[i] /= norm;

    return vec;
}

/**
 * Construye una firma sensorial 4D determinista.
 * Mismo nombre → misma firma siempre.
 */
function _buildStableSensorySignature(name) {
    if (!name || typeof name !== 'string') return { ...NEUTRAL_SIGNATURE };

    const hash = _fnv1a('sig:' + name.toLowerCase());
    const rng = _seededRandom(hash);

    const sig = {};
    for (const k of SENSORY_KEYS) {
        sig[k] = +rng().toFixed(4);
    }
    return sig;
}

/**
 * Dot product entre dos Float32Array del mismo tamaño.
 * Asume ambos vectores normalizados (cosine = dot).
 */
function _dotProduct(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    return sum;
}

/**
 * Clasifica la textura según la similitud promedio y el conteo.
 */
function _classifyTexture(avgSim, topCount) {
    if (topCount === 0) return 'vacio';
    if (avgSim > 0.3) return 'nitido';
    if (avgSim > 0.15) return 'definido';
    if (avgSim > 0.05) return 'difuso';
    return 'brumoso';
}

// ============================================================
// ATMOSPHERIC MEMORY
// ============================================================
export class AtmosphericMemory {
    constructor() {
        this._embeddingCache = new Map();
        this._signatureCache = new Map();
        this._atmosphereCache = new Map();

        this._initialized = false;

        this.metrics = {
            embeddingsComputed: 0,
            signaturesComputed: 0,
            atmospheresComputed: 0,
            atmospheresFromCache: 0,
            atmosphereDescribed: 0,
            cacheInvalidations: 0,
            cachePrunes: 0,
            emptyAtmospheres: 0,
            lastAtmosphereAt: 0,
        };

        this.config = {
            get topK() {
                return tuning('atmosphericMemory.topK', DEFAULT_TOP_K);
            },
            get threshold() {
                return tuning('atmosphericMemory.threshold', DEFAULT_THRESHOLD);
            },
        };
    }

    async initialize(characterConfig = {}) {
        this._initialized = true;
        systemCore.logSystem(
            `🌫️ AtmosphericMemory V1.0 inicializado — ` +
            `dim=${EMBEDDING_DIM}, topK=${this.config.topK}, ` +
            `exp=${ATMOSPHERE_WEIGHT_EXPONENT}`
        );
    }

    // ============================================================
    // EMBEDDINGS Y FIRMAS
    // ============================================================
    getEmbedding(name) {
        if (!name || typeof name !== 'string') return null;
        const key = name.toLowerCase();

        const cached = this._embeddingCache.get(key);
        if (cached) return cached;

        const emb = _buildStableEmbedding(key);
        if (!emb) return null;

        this._embeddingCache.set(key, emb);
        this.metrics.embeddingsComputed++;

        if (this._embeddingCache.size > MAX_EMBEDDING_CACHE) {
            this._pruneFifo(this._embeddingCache, Math.floor(MAX_EMBEDDING_CACHE * 0.8));
        }

        return emb;
    }

    getSensorySignature(name) {
        if (!name || typeof name !== 'string') return { ...NEUTRAL_SIGNATURE };
        const key = name.toLowerCase();

        const cached = this._signatureCache.get(key);
        if (cached) return cached;

        const sig = _buildStableSensorySignature(key);
        this._signatureCache.set(key, sig);
        this.metrics.signaturesComputed++;

        if (this._signatureCache.size > MAX_SIGNATURE_CACHE) {
            this._pruneFifo(this._signatureCache, Math.floor(MAX_SIGNATURE_CACHE * 0.8));
        }

        return sig;
    }

    // ============================================================
    // ATMÓSFERA
    // ============================================================
    getAtmosphere(conceptName, options = {}) {
        if (!conceptName || typeof conceptName !== 'string') return null;

        const topK = Math.max(1, Math.min(500,
            options.topK ?? this.config.topK
        ));
        const threshold = Math.max(0, Math.min(1,
            options.threshold ?? this.config.threshold
        ));

        const now = Date.now();
        const cacheKey = `${conceptName.toLowerCase()}|${topK}|${threshold}`;

        const cached = this._atmosphereCache.get(cacheKey);
        if (cached && (now - cached.at) < ATMOSPHERE_CACHE_TTL_MS) {
            this.metrics.atmospheresFromCache++;
            return cached.value;
        }

        const targetEmb = this.getEmbedding(conceptName);
        if (!targetEmb) return null;

        const sal = systemCore.modules.get('SAL');
        if (!sal || !sal.symbols || sal.symbols.size === 0) {
            const empty = this._buildEmptyAtmosphere(conceptName);
            this._cacheAtmosphere(cacheKey, empty, now);
            return empty;
        }

        // Calcular similitud contra todos los símbolos del catálogo.
        const scored = [];
        for (const symbol of sal.symbols.values()) {
            if (!symbol || !symbol.name) continue;
            const otherEmb = this.getEmbedding(symbol.name);
            if (!otherEmb) continue;
            const sim = _dotProduct(targetEmb, otherEmb);
            if (sim >= threshold) {
                scored.push({ symbol, similarity: sim });
            }
        }

        if (scored.length === 0) {
            this.metrics.emptyAtmospheres++;
            const empty = this._buildEmptyAtmosphere(conceptName);
            this._cacheAtmosphere(cacheKey, empty, now);
            return empty;
        }

        scored.sort((a, b) => b.similarity - a.similarity);
        const top = scored.slice(0, topK);

        // Suma ponderada por similitud^exp.
        const atmosphere = {
            temperatura: 0,
            apertura: 0,
            densidad: 0,
            luminosidad: 0,
        };
        let totalWeight = 0;
        let simSum = 0;
        let simMax = 0;

        for (const { symbol, similarity } of top) {
            const sig = this.getSensorySignature(symbol.name);
            if (!sig) continue;

            const w = Math.pow(Math.max(0, similarity), ATMOSPHERE_WEIGHT_EXPONENT);
            if (w <= 0) continue;

            for (const k of SENSORY_KEYS) {
                atmosphere[k] += sig[k] * w;
            }
            totalWeight += w;
            simSum += similarity;
            if (similarity > simMax) simMax = similarity;
        }

        if (totalWeight > 0) {
            for (const k of SENSORY_KEYS) atmosphere[k] /= totalWeight;
        } else {
            Object.assign(atmosphere, NEUTRAL_SIGNATURE);
        }

        const avgSim = simSum / top.length;
        const texture = _classifyTexture(avgSim, top.length);

        const result = {
            concept: conceptName,
            atmosphere: {
                temperatura: +atmosphere.temperatura.toFixed(4),
                apertura: +atmosphere.apertura.toFixed(4),
                densidad: +atmosphere.densidad.toFixed(4),
                luminosidad: +atmosphere.luminosidad.toFixed(4),
            },
            texture,
            neighborCount: top.length,
            neighbors: top.slice(0, 10).map(({ symbol, similarity }) => ({
                name: symbol.name,
                similarity: +similarity.toFixed(3),
                strength: +symbol.strength.toFixed(2),
            })),
            averageSimilarity: +avgSim.toFixed(3),
            maxSimilarity: +simMax.toFixed(3),
            at: now,
        };

        this._cacheAtmosphere(cacheKey, result, now);
        this.metrics.atmospheresComputed++;
        this.metrics.lastAtmosphereAt = now;

        return result;
    }

    _buildEmptyAtmosphere(conceptName) {
        return {
            concept: conceptName,
            atmosphere: { ...NEUTRAL_SIGNATURE },
            texture: 'vacio',
            neighborCount: 0,
            neighbors: [],
            averageSimilarity: 0,
            maxSimilarity: 0,
            at: Date.now(),
        };
    }

    _cacheAtmosphere(cacheKey, value, at) {
        this._atmosphereCache.set(cacheKey, { value, at });

        if (this._atmosphereCache.size > MAX_ATMOSPHERE_CACHE) {
            // Podar por antigüedad de `at`, mantener el 80%.
            const sorted = [...this._atmosphereCache.entries()]
                .sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
            const keep = Math.floor(MAX_ATMOSPHERE_CACHE * 0.8);
            const kept = sorted.slice(0, keep);
            this._atmosphereCache.clear();
            for (const [k, v] of kept) {
                this._atmosphereCache.set(k, v);
            }
            this.metrics.cachePrunes++;
        }
    }

    _pruneFifo(map, keep) {
        if (map.size <= keep) return;
        const keys = [...map.keys()];
        const excess = keys.length - keep;
        for (let i = 0; i < excess; i++) {
            map.delete(keys[i]);
        }
        this.metrics.cachePrunes++;
    }

    // ============================================================
    // DESCRIPCIÓN LEGIBLE
    // ============================================================
    describeAtmosphere(atm) {
        if (!atm) return '';
        if (atm.texture === 'vacio') {
            return `El concepto "${atm.concept}" no despliega atmósfera todavía.`;
        }

        this.metrics.atmosphereDescribed++;

        const a = atm.atmosphere;
        const parts = [];

        // Temperatura
        if (a.temperatura > 0.65) parts.push('cálida');
        else if (a.temperatura < 0.35) parts.push('fría');
        else parts.push('templada');

        // Apertura
        if (a.apertura > 0.65) parts.push('abierta');
        else if (a.apertura < 0.35) parts.push('cerrada');
        else parts.push('media en apertura');

        // Densidad
        if (a.densidad > 0.65) parts.push('densa');
        else if (a.densidad < 0.35) parts.push('etérea');
        else parts.push('ligera');

        // Luminosidad
        if (a.luminosidad > 0.65) parts.push('luminosa');
        else if (a.luminosidad < 0.35) parts.push('oscura');
        else parts.push('de luz media');

        const textureDesc = {
            nitido: 'nítida, con bordes claros',
            definido: 'definida',
            difuso: 'difusa, como niebla',
            brumoso: 'brumosa, apenas visible',
            vacio: 'sin atmósfera',
        }[atm.texture] || atm.texture;

        const neighborNames = atm.neighbors.slice(0, 3).map(n => `"${n.name}"`);
        const neighborText = neighborNames.length > 0
            ? `Alrededor: ${neighborNames.join(', ')}.`
            : '';

        return `"${atm.concept}" despliega una atmósfera ${parts.join(', ')}. ` +
               `La textura es ${textureDesc} (${atm.neighborCount} ecos, ` +
               `similitud media ${atm.averageSimilarity.toFixed(2)}). ${neighborText}`;
    }

    // ============================================================
    // API PARA LLMBRIDGE
    // ============================================================
    /**
     * Devuelve las atmósferas más "informativas" para una lista de
     * entidades (las del mensaje del usuario). Filtra las vacías o
     * débiles. Ordena por relevancia = maxSimilarity × log2(neighbors).
     */
    getTopAtmospheresForEntities(entities, options = {}) {
        if (!Array.isArray(entities) || entities.length === 0) return [];

        const results = [];

        for (const e of entities.slice(0, 10)) {
            if (!e || typeof e !== 'string') continue;

            const atm = this.getAtmosphere(e, options);
            if (!atm) continue;
            if (atm.texture === 'vacio') continue;
            if (atm.neighborCount < MIN_NEIGHBOR_COUNT_FOR_DESCRIPTION) continue;
            if (atm.maxSimilarity < MIN_MAX_SIMILARITY_FOR_DESCRIPTION) continue;

            results.push(atm);
        }

        results.sort((a, b) => {
            const scoreA = a.maxSimilarity * Math.log2(a.neighborCount + 1);
            const scoreB = b.maxSimilarity * Math.log2(b.neighborCount + 1);
            return scoreB - scoreA;
        });

        return results;
    }

    // ============================================================
    // CICLO
    // ============================================================
    update(_input, _deltaTime) {
        return this.getState();
    }

    updateSlow(_input, _slowDelta) {}

    invalidateCache() {
        const size = this._atmosphereCache.size;
        this._atmosphereCache.clear();
        this.metrics.cacheInvalidations++;
        return size;
    }

    // ============================================================
    // ESTADO
    // ============================================================
    getState() {
        return {
            initialized: this._initialized,
            embeddingDim: EMBEDDING_DIM,
            embeddingCacheSize: this._embeddingCache.size,
            signatureCacheSize: this._signatureCache.size,
            atmosphereCacheSize: this._atmosphereCache.size,
            metrics: { ...this.metrics },
            config: {
                topK: this.config.topK,
                threshold: this.config.threshold,
                weightExponent: ATMOSPHERE_WEIGHT_EXPONENT,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
        };
    }

    importData(_data) {
        // Todo es derivable de los nombres de símbolo.
        // No hay estado aprendido que restaurar.
        return true;
    }

    reset() {
        this._embeddingCache.clear();
        this._signatureCache.clear();
        this._atmosphereCache.clear();

        this.metrics = {
            embeddingsComputed: 0,
            signaturesComputed: 0,
            atmospheresComputed: 0,
            atmospheresFromCache: 0,
            atmosphereDescribed: 0,
            cacheInvalidations: 0,
            cachePrunes: 0,
            emptyAtmospheres: 0,
            lastAtmosphereAt: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

// ============================================================
// SINGLETON + REGISTRO
// ============================================================
// ⚠️ FIX CRÍTICO (TDZ / ES Module circular dependency):
//
// NO llamar a systemCore.registerModule() de forma síncrona en el
// nivel superior del módulo. Con dependencias circulares ESM,
// `systemCore` puede estar en Temporal Dead Zone cuando este módulo
// se evalúa y lanza:
//
//   ReferenceError: Cannot access 'systemCore' before initialization
//
// Solución: diferir el registro con queueMicrotask(). La microtask
// se ejecuta DESPUÉS de que toda la pila síncrona de evaluación de
// módulos termine — momento en el cual `systemCore` ya está
// inicializado. Además, esto ocurre antes de que startBrain() pueda
// necesitar el módulo, porque startBrain() hace `await` al inicio.
// ============================================================
const atmosphericMemoryInstance = new AtmosphericMemory();

queueMicrotask(() => {
    try {
        systemCore.registerModule('atmosphericMemory', atmosphericMemoryInstance);
    } catch (err) {
        console.error(
            '⚠️ No se pudo registrar atmosphericMemory:',
            err?.message || err
        );
    }
});

export { atmosphericMemoryInstance as atmosphericMemory };
export default atmosphericMemoryInstance;
