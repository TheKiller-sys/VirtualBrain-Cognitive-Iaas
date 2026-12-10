// src/modules/LanguageSystem.js
// V1.2 — Facultad del Lenguaje: adquisición, comprensión, producción.
//
// CAMBIOS V1.2 (producción):
//   - FIX tokenizer: no descarta stopwords de 1 letra.
//   - FIX construcciones: placeholders null explícitos + fillers reales.
//   - FIX dedup de understand() (evita doble registro con LanguageBridge).
//   - FIX bigram decay (evita crecimiento monótono infinito).
//   - FIX selectForIntent umbral 0.25 (era 0.3, inalcanzable temprano).
//   - Cache de estados en _shouldSpontaneousUtter (1 Hz → 0.2 Hz).
//   - getStageLabel() público para no duplicar labels.
//   - STAGES exportado.
//   - Backward compat con persistencia V1.0/V1.1.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES
// ============================================================
const MAX_LEXICON_ENTRIES       = 5000;
const MAX_CONSTRUCTIONS         = 500;
const MAX_BIGRAMS_PER_WORD      = 20;
const MAX_CONTEXT_WORDS         = 40;
const MAX_TOKENS_PER_INPUT      = 200;
const MAX_UTTERANCE_TOKENS      = 40;
const MAX_UTTERANCES_HISTORY    = 100;

const CRITICAL_PERIOD_PHONOLOGY_END   = 30000;
const CRITICAL_PERIOD_SYNTAX_END      = 200000;
const CRITICAL_PERIOD_SEMANTICS_END   = 800000;
const MAX_LIFETIME_FOR_LR             = 1000000;

const DEDUPE_WINDOW_MS = 2000;
const DEDUPE_MAX_ENTRIES = 1000;
const DEDUPE_CLEANUP_INTERVAL_MS = 60000;

const BIGRAM_DECAY_FACTOR = 0.98;   // -2% por hora
const BIGRAM_DECAY_INTERVAL_MS = 3600000;

const STAGES = Object.freeze({
    PRENATAL:       'prenatal',
    BABBLING:       'babbling',
    HOLOPHRASTIC:   'holophrastic',
    TELEGRAPHIC:    'telegraphic',
    EARLY_GRAMMAR:  'early_grammar',
    LATE_GRAMMAR:   'late_grammar',
    ADULT:          'adult',
});

const STAGE_ORDER = [
    STAGES.PRENATAL, STAGES.BABBLING, STAGES.HOLOPHRASTIC,
    STAGES.TELEGRAPHIC, STAGES.EARLY_GRAMMAR, STAGES.LATE_GRAMMAR, STAGES.ADULT,
];

const STAGE_LABELS = Object.freeze({
    [STAGES.PRENATAL]:      'prenatal',
    [STAGES.BABBLING]:      'balbuceo',
    [STAGES.HOLOPHRASTIC]:  'holofrástico (palabras sueltas)',
    [STAGES.TELEGRAPHIC]:   'telegráfico (dos palabras)',
    [STAGES.EARLY_GRAMMAR]: 'gramática temprana',
    [STAGES.LATE_GRAMMAR]:  'gramática compleja',
    [STAGES.ADULT]:         'fluidez adulta',
});

const VOCAB_THRESHOLDS = {
    [STAGES.BABBLING]: 15,
    [STAGES.HOLOPHRASTIC]: 60,
    [STAGES.TELEGRAPHIC]: 200,
    [STAGES.EARLY_GRAMMAR]: 600,
    [STAGES.LATE_GRAMMAR]: 2000,
    [STAGES.ADULT]: Infinity,
};

const MAX_PRODUCTION_TOKENS_BY_STAGE = {
    [STAGES.PRENATAL]: 0,
    [STAGES.BABBLING]: 2,
    [STAGES.HOLOPHRASTIC]: 2,
    [STAGES.TELEGRAPHIC]: 4,
    [STAGES.EARLY_GRAMMAR]: 10,
    [STAGES.LATE_GRAMMAR]: 20,
    [STAGES.ADULT]: 40,
};

const SPEECH_ACTS = Object.freeze({
    DECLARATIVE: 'declarative',
    INTERROGATIVE: 'interrogative',
    IMPERATIVE: 'imperative',
    EXPRESSIVE: 'expressive',
    COMMISSIVE: 'commissive',
    GREETING: 'greeting',
    FAREWELL: 'farewell',
    ACKNOWLEDGMENT: 'acknowledgment',
    UNKNOWN: 'unknown',
});

const STOPWORDS_ES = new Set([
    'el','la','los','las','un','una','unos','unas','de','del','al','a','en',
    'por','para','con','sin','sobre','bajo','entre','hacia','hasta','desde',
    'y','o','u','e','ni','que','quien','quienes','cual','cuales','como',
    'cuando','donde','mientras','porque','pues','si','no','sí','ya','aun',
    'aún','también','tampoco','muy','más','menos','mucho','poco','tan',
    'tanto','todo','toda','todos','todas','nada','algo','alguien','nadie',
    'yo','tú','él','ella','nosotros','vosotros','ellos','ellas','me','te',
    'se','nos','os','mi','mis','tu','tus','su','sus','nuestro','nuestra',
    'es','son','era','eran','fue','fueron','soy','eres','somos','sois',
    'estoy','estás','está','estamos','estáis','están','estaba','estaban',
    'tengo','tienes','tiene','tenemos','tenéis','tienen','tenía','tenían',
    'he','has','ha','hemos','habéis','han','había','habían','hay','haber',
    'ser','estar','tener','hacer','ir','venir','poder','deber','querer',
    'saber','decir','ver','dar','poner','parecer','este','esta','esto',
    'estos','estas','ese','esa','eso','esos','esas','aquel','aquella',
    'aquello','aquellos','aquellas','le','les','lo','la','los','las',
]);

const MORPHO_RULES = [
    { suffix: 'ando',   cat: 'verb_gerund' },
    { suffix: 'iendo',  cat: 'verb_gerund' },
    { suffix: 'ado',    cat: 'verb_participle' },
    { suffix: 'ido',    cat: 'verb_participle' },
    { suffix: 'ar',     cat: 'verb_inf' },
    { suffix: 'er',     cat: 'verb_inf' },
    { suffix: 'ir',     cat: 'verb_inf' },
    { suffix: 'mente',  cat: 'adverb' },
    { suffix: 'ción',   cat: 'noun_abstract' },
    { suffix: 'sión',   cat: 'noun_abstract' },
    { suffix: 'dad',    cat: 'noun_abstract' },
    { suffix: 'eza',    cat: 'noun_abstract' },
    { suffix: 'ura',    cat: 'noun_abstract' },
    { suffix: 'oso',    cat: 'adjective' },
    { suffix: 'osa',    cat: 'adjective' },
    { suffix: 'ivo',    cat: 'adjective' },
    { suffix: 'iva',    cat: 'adjective' },
    { suffix: 'able',   cat: 'adjective' },
    { suffix: 'ible',   cat: 'adjective' },
    { suffix: 'ico',    cat: 'adjective' },
    { suffix: 'ica',    cat: 'adjective' },
];

// ============================================================
// HELPERS
// ============================================================
function _clamp01(v, def = 0) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return def;
    return Math.max(0, Math.min(1, v));
}

function _clampRange(v, mn, mx, def = mn) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return def;
    return Math.max(mn, Math.min(mx, v));
}

// FIX V1.2: tokenizer preserva palabras de 1 letra (a, o, y, e, u) para
// que las stopwords funcionen. Antes: `length >= 2` eliminaba todas.
function _tokenize(text) {
    if (!text || typeof text !== 'string') return [];
    const s = text.toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!s) return [];
    return s.split(' ').slice(0, MAX_TOKENS_PER_INPUT).filter(t => t.length >= 1);
}

function _lemmatize(token) {
    if (!token || token.length < 4) return token;
    for (const rule of MORPHO_RULES) {
        if (token.endsWith(rule.suffix) && token.length > rule.suffix.length + 2) {
            return token.substring(0, token.length - rule.suffix.length);
        }
    }
    return token;
}

function _guessCategory(token) {
    if (!token) return 'unknown';
    for (const rule of MORPHO_RULES) {
        if (token.endsWith(rule.suffix)) return rule.cat;
    }
    if (/^(el|la|los|las|un|una)\s/.test(token)) return 'noun';
    return 'unknown';
}

function _cosineSim(a, b) {
    if (!a || !b || a.size === 0 || b.size === 0) return 0;
    let dot = 0, normA = 0, normB = 0;
    for (const [k, va] of a) {
        normA += va * va;
        const vb = b.get(k);
        if (vb !== undefined) dot += va * vb;
    }
    for (const vb of b.values()) normB += vb * vb;
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function _fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h * 0x01000193) >>> 0;
    }
    return h;
}

function _phonSignature(token) {
    if (!token) return null;
    const h = _fnv1a(token);
    const sig = new Array(8);
    for (let i = 0; i < 8; i++) {
        sig[i] = ((h >>> (i * 4)) & 0xf) / 15;
    }
    return sig;
}

function _phonDistance(a, b) {
    if (!a || !b || a.length !== b.length) return 1;
    let d = 0;
    for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
    return d / a.length;
}

function _detectSpeechAct(text) {
    if (!text) return SPEECH_ACTS.UNKNOWN;
    const s = text.trim().toLowerCase();
    if (!s) return SPEECH_ACTS.UNKNOWN;
    if (/^(hola|buen[oa]s?|hey|qué tal|saludos)/.test(s)) return SPEECH_ACTS.GREETING;
    if (/^(adiós|chao|hasta luego|nos vemos|bye)/.test(s)) return SPEECH_ACTS.FAREWELL;
    if (s.endsWith('?') || /^(qué|quién|cómo|cuándo|dónde|por qué|cuál)/.test(s)) return SPEECH_ACTS.INTERROGATIVE;
    if (/^(haz|ve|di|dame|pon|hazme|dime)/.test(s) || (s.endsWith('!') && s.length < 30)) return SPEECH_ACTS.IMPERATIVE;
    if (/^(gracias|te agradezco|ok|vale|entiendo|ya veo)/.test(s)) return SPEECH_ACTS.ACKNOWLEDGMENT;
    if (/^(siento|me siento|estoy|tengo miedo|me da|amo|odio)/.test(s)) return SPEECH_ACTS.EXPRESSIVE;
    if (/^(voy a|haré|prometo|te aseguro)/.test(s)) return SPEECH_ACTS.COMMISSIVE;
    return SPEECH_ACTS.DECLARATIVE;
}

// FIX V1.2: normalización de source para dedup. Evita que el mismo texto
// procesado por LanguageSystem (evento) y LanguageBridge (directo) cuente doble.
function _normalizeSource(source) {
    if (source === 'user' || source === 'user_direct') return 'user';
    if (source === 'llm' || source === 'llm_response') return 'llm';
    return source || 'unknown';
}

// ============================================================
// LEXICON ENTRY
// ============================================================
class LexiconEntry {
    constructor(word, category = 'unknown') {
        this.word = word;
        this.lemma = _lemmatize(word);
        this.category = category;
        this.frequency = 1;
        this.firstSeenAt = Date.now();
        this.lastSeenAt = Date.now();
        this.contextVector = new Map();
        this.phonSignature = _phonSignature(word);
        this.valence = 0;
        this.arousal = 0;
        this.sensorimotor = null;
        this.groundingCount = 0;
        this.constructionFillers = new Map();
        this.confidence = 0.3;
    }

    observe(context, state) {
        this.frequency++;
        this.lastSeenAt = Date.now();
        for (const ctxWord of context) {
            if (ctxWord === this.word) continue;
            if (this.contextVector.size >= MAX_CONTEXT_WORDS &&
                !this.contextVector.has(ctxWord)) {
                continue;
            }
            const prev = this.contextVector.get(ctxWord) || 0;
            this.contextVector.set(ctxWord, prev + 1);
        }
        if (state) {
            const v = state.valence ?? 0;
            const a = state.arousal ?? 0;
            const alpha = 1 / Math.min(50, this.groundingCount + 2);
            this.valence = this.valence * (1 - alpha) + v * alpha;
            this.arousal = this.arousal * (1 - alpha) + a * alpha;
            this.sensorimotor = state.sensorimotor || this.sensorimotor;
            this.groundingCount++;
        }
        this.confidence = _clamp01(1 - Math.exp(-this.frequency / 10), 0.3);
    }

    registerAsFiller(constructionId) {
        const prev = this.constructionFillers.get(constructionId) || 0;
        this.constructionFillers.set(constructionId, prev + 1);
    }

    toJSON() {
        return {
            word: this.word,
            lemma: this.lemma,
            category: this.category,
            frequency: this.frequency,
            valence: +this.valence.toFixed(3),
            arousal: +this.arousal.toFixed(3),
            confidence: +this.confidence.toFixed(3),
            groundingCount: this.groundingCount,
            contextSize: this.contextVector.size,
            firstSeenAt: this.firstSeenAt,
            lastSeenAt: this.lastSeenAt,
        };
    }

    toPersistence() {
        return {
            ...this.toJSON(),
            contextVector: Array.from(this.contextVector.entries())
                .sort((a, b) => b[1] - a[1]).slice(0, 20),
            sensorimotor: this.sensorimotor,
            constructionFillers: Array.from(this.constructionFillers.entries()),
        };
    }

    static fromPersistence(data) {
        if (!data || !data.word) return null;
        const e = new LexiconEntry(data.word, data.category);
        e.lemma = data.lemma || _lemmatize(data.word);
        e.frequency = data.frequency || 1;
        e.valence = data.valence || 0;
        e.arousal = data.arousal || 0;
        e.confidence = data.confidence || 0.3;
        e.groundingCount = data.groundingCount || 0;
        e.firstSeenAt = data.firstSeenAt || Date.now();
        e.lastSeenAt = data.lastSeenAt || Date.now();
        e.contextVector = new Map(data.contextVector || []);
        e.sensorimotor = data.sensorimotor || null;
        e.constructionFillers = new Map(data.constructionFillers || []);
        return e;
    }
}

// ============================================================
// LEXICON
// ============================================================
class Lexicon {
    constructor() {
        this.entries = new Map();
    }

    get size() { return this.entries.size; }

    observe(word, context, state) {
        if (!word || typeof word !== 'string') return null;
        const key = word.toLowerCase();
        if (key.length < 1) return null;

        let entry = this.entries.get(key);
        if (!entry) {
            if (this.entries.size >= MAX_LEXICON_ENTRIES) {
                this._pruneLeastUsed();
            }
            entry = new LexiconEntry(key, _guessCategory(key));
            this.entries.set(key, entry);
        }
        entry.observe(context, state);
        return entry;
    }

    get(word) {
        if (!word) return null;
        return this.entries.get(String(word).toLowerCase()) || null;
    }

    has(word) {
        return this.entries.has(String(word).toLowerCase());
    }

    getSemanticallySimilar(word, limit = 5) {
        const target = this.get(word);
        if (!target || target.contextVector.size === 0) return [];
        const scored = [];
        for (const [otherWord, otherEntry] of this.entries) {
            if (otherWord === target.word) continue;
            if (otherEntry.contextVector.size === 0) continue;
            const sim = _cosineSim(target.contextVector, otherEntry.contextVector);
            if (sim > 0.1) scored.push({ word: otherWord, sim });
        }
        scored.sort((a, b) => b.sim - a.sim);
        return scored.slice(0, limit);
    }

    getByAffectiveState(valence, arousal, limit = 5) {
        const scored = [];
        for (const [word, entry] of this.entries) {
            if (entry.groundingCount < 2) continue;
            const dv = Math.abs(entry.valence - valence);
            const da = Math.abs(entry.arousal - arousal);
            const score = 1 - (dv * 0.6 + da * 0.4);
            if (score > 0.5) scored.push({ word, score, entry });
        }
        scored.sort((a, b) => b.score - a.score);
        return scored.slice(0, limit);
    }

    getByPhonology(word, limit = 3) {
        const target = this.get(word);
        if (!target || !target.phonSignature) return [];
        const scored = [];
        for (const [otherWord, entry] of this.entries) {
            if (otherWord === target.word) continue;
            if (!entry.phonSignature) continue;
            const dist = _phonDistance(target.phonSignature, entry.phonSignature);
            if (dist < 0.3) scored.push({ word: otherWord, distance: dist });
        }
        scored.sort((a, b) => a.distance - b.distance);
        return scored.slice(0, limit);
    }

    _pruneLeastUsed() {
        const sorted = [...this.entries.entries()]
            .sort((a, b) => (a[1].frequency * a[1].confidence) - (b[1].frequency * b[1].confidence));
        const toRemove = Math.floor(MAX_LEXICON_ENTRIES * 0.1);
        for (let i = 0; i < toRemove && i < sorted.length; i++) {
            this.entries.delete(sorted[i][0]);
        }
    }

    decay(dt) {
        const now = Date.now();
        const decayWindow = 3600000;
        for (const [, entry] of this.entries) {
            if (now - entry.lastSeenAt < decayWindow) continue;
            if (entry.frequency < 3) continue;
            entry.confidence = Math.max(0, entry.confidence - 0.001 * dt);
        }
    }

    getTopWords(limit = 20) {
        return [...this.entries.values()]
            .sort((a, b) => (b.frequency * b.confidence) - (a.frequency * a.confidence))
            .slice(0, limit)
            .map(e => e.toJSON());
    }

    getStats() {
        const byCategory = {};
        let groundedCount = 0;
        let totalConfidence = 0;
        for (const entry of this.entries.values()) {
            byCategory[entry.category] = (byCategory[entry.category] || 0) + 1;
            if (entry.groundingCount > 0) groundedCount++;
            totalConfidence += entry.confidence;
        }
        return {
            size: this.entries.size,
            maxSize: MAX_LEXICON_ENTRIES,
            groundedCount,
            avgConfidence: this.entries.size > 0
                ? +(totalConfidence / this.entries.size).toFixed(3)
                : 0,
            byCategory,
        };
    }

    toPersistence() {
        return [...this.entries.values()]
            .sort((a, b) => b.frequency - a.frequency)
            .slice(0, 1000)
            .map(e => e.toPersistence());
    }

    fromPersistence(data) {
        if (!Array.isArray(data)) return;
        this.entries.clear();
        for (const raw of data) {
            const entry = LexiconEntry.fromPersistence(raw);
            if (entry) this.entries.set(entry.word, entry);
        }
    }

    clear() { this.entries.clear(); }
}

// ============================================================
// BIGRAM MODEL
// ============================================================
class BigramModel {
    constructor() {
        this.bigrams = new Map();
    }

    observe(prevWord, nextWord) {
        if (!prevWord || !nextWord) return;
        let nexts = this.bigrams.get(prevWord);
        if (!nexts) {
            nexts = new Map();
            this.bigrams.set(prevWord, nexts);
        }
        if (nexts.size >= MAX_BIGRAMS_PER_WORD && !nexts.has(nextWord)) {
            let leastKey = null, leastCount = Infinity;
            for (const [k, c] of nexts) {
                if (c < leastCount) { leastCount = c; leastKey = k; }
            }
            if (leastKey) nexts.delete(leastKey);
        }
        nexts.set(nextWord, (nexts.get(nextWord) || 0) + 1);
    }

    observeSequence(tokens) {
        if (!Array.isArray(tokens) || tokens.length < 2) return;
        for (let i = 0; i < tokens.length - 1; i++) {
            this.observe(tokens[i], tokens[i + 1]);
        }
    }

    sampleNext(prevWord, temperature = 1.0) {
        const nexts = this.bigrams.get(prevWord);
        if (!nexts || nexts.size === 0) return null;
        const entries = [...nexts.entries()];
        const total = entries.reduce((s, [, c]) => s + Math.pow(c, 1 / Math.max(0.1, temperature)), 0);
        if (total === 0) return null;
        let r = Math.random() * total;
        for (const [word, count] of entries) {
            r -= Math.pow(count, 1 / Math.max(0.1, temperature));
            if (r <= 0) return word;
        }
        return entries[0][0];
    }

    predictNext(prevWord) {
        const nexts = this.bigrams.get(prevWord);
        if (!nexts || nexts.size === 0) return [];
        return [...nexts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([word, count]) => ({ word, count }));
    }

    // FIX V1.2: decay de bigramas. Sin esto, los counts crecen sin límite
    // y el sampling se aplana a uniforme.
    decay(factor = BIGRAM_DECAY_FACTOR) {
        for (const [word, nexts] of this.bigrams) {
            const toDelete = [];
            for (const [next, count] of nexts) {
                const newCount = count * factor;
                if (newCount < 0.5) {
                    toDelete.push(next);
                } else {
                    nexts.set(next, newCount);
                }
            }
            for (const next of toDelete) nexts.delete(next);
            if (nexts.size === 0) this.bigrams.delete(word);
        }
    }

    getStats() {
        let totalBigrams = 0;
        for (const nexts of this.bigrams.values()) totalBigrams += nexts.size;
        return { sourceWords: this.bigrams.size, totalBigrams };
    }

    toPersistence() {
        return [...this.bigrams.entries()]
            .sort((a, b) => b[1].size - a[1].size)
            .slice(0, 500)
            .map(([word, nexts]) => [word, [...nexts.entries()].slice(0, 20)]);
    }

    fromPersistence(data) {
        if (!Array.isArray(data)) return;
        this.bigrams.clear();
        for (const [word, nexts] of data) {
            if (Array.isArray(nexts)) {
                this.bigrams.set(word, new Map(nexts));
            }
        }
    }

    clear() { this.bigrams.clear(); }
}

// ============================================================
// CONSTRUCTION GRAMMAR (usage-based, placeholders null)
// ============================================================
class Construction {
    constructor(id, pattern, speechAct = SPEECH_ACTS.DECLARATIVE) {
        this.id = id;
        this.pattern = pattern;   // array con strings fijos y null en slots
        this.speechAct = speechAct;
        this.frequency = 0;
        this.firstSeenAt = Date.now();
        this.lastSeenAt = Date.now();
        this.slotFillers = new Map();
        this.examples = [];
        this.confidence = 0.3;
    }

    observe(fillers, example) {
        this.frequency++;
        this.lastSeenAt = Date.now();
        if (Array.isArray(fillers)) {
            for (let i = 0; i < fillers.length; i++) {
                if (!fillers[i]) continue;
                let slotMap = this.slotFillers.get(i);
                if (!slotMap) {
                    slotMap = new Map();
                    this.slotFillers.set(i, slotMap);
                }
                slotMap.set(fillers[i], (slotMap.get(fillers[i]) || 0) + 1);
            }
        }
        if (example) {
            this.examples.push({ text: example, at: Date.now() });
            if (this.examples.length > 5) this.examples.shift();
        }
        this.confidence = _clamp01(1 - Math.exp(-this.frequency / 5), 0.3);
    }

    productivity() {
        let totalUnique = 0;
        let slots = 0;
        for (const slotMap of this.slotFillers.values()) {
            totalUnique += slotMap.size;
            slots++;
        }
        return slots > 0 ? totalUnique / slots : 0;
    }

    getSlotFillers(slotIndex, limit = 10) {
        const map = this.slotFillers.get(slotIndex);
        if (!map) return [];
        return [...map.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([filler, count]) => ({ filler, count }));
    }

    hasExplicitSlots() {
        return Array.isArray(this.pattern) &&
               this.pattern.some(p => p === null || p === undefined);
    }

    toJSON() {
        return {
            id: this.id,
            pattern: this.pattern.map(p => p ?? '_'),
            speechAct: this.speechAct,
            frequency: this.frequency,
            productivity: +this.productivity().toFixed(2),
            confidence: +this.confidence.toFixed(3),
            examples: this.examples.slice(-2).map(e => e.text),
        };
    }
}

class ConstructionGrammar {
    constructor() {
        this.constructions = new Map();
        this._nextId = 1;
    }

    get size() { return this.constructions.size; }

    // FIX V1.2: placeholders null explícitos. Cada token no fijo es un slot.
    learnFromSequence(tokens) {
        if (!Array.isArray(tokens) || tokens.length < 2) return null;
        if (tokens.length > 12) return null;

        // Patrón del mismo tamaño que tokens: strings fijos + null en slots.
        const pattern = new Array(tokens.length).fill(null);
        let fixedCount = 0;
        for (let i = 0; i < tokens.length; i++) {
            if (STOPWORDS_ES.has(tokens[i]) || tokens[i].length <= 2) {
                pattern[i] = tokens[i];
                fixedCount++;
            }
        }
        // Al menos un slot y al menos un fijo → construcción útil
        if (fixedCount === 0) return null;
        if (fixedCount === tokens.length) return null; // todo fijo, no es plantilla

        const signature = pattern.map(p => p ?? '_').join('|');
        let construction = null;
        for (const c of this.constructions.values()) {
            const sig = c.pattern.map(p => p ?? '_').join('|');
            if (sig === signature) {
                construction = c;
                break;
            }
        }

        if (!construction) {
            if (this.constructions.size >= MAX_CONSTRUCTIONS) {
                this._pruneLeastProductive();
            }
            construction = new Construction(
                `c_${this._nextId++}`,
                pattern,
                _detectSpeechAct(tokens.join(' '))
            );
            this.constructions.set(construction.id, construction);
        }

        const fillers = [];
        for (let i = 0; i < tokens.length; i++) {
            if (pattern[i] === null) fillers.push(tokens[i]);
        }
        construction.observe(fillers, tokens.join(' '));
        return construction;
    }

    getById(id) { return this.constructions.get(id) || null; }

    // FIX V1.2: umbral 0.25 (antes 0.3, inalcanzable en estadios tempranos).
    getBySpeechAct(act, limit = 5) {
        return [...this.constructions.values()]
            .filter(c => c.speechAct === act && c.confidence >= 0.25)
            .sort((a, b) => b.frequency - a.frequency)
            .slice(0, limit);
    }

    selectForIntent(intent, conceptWord = null) {
        const act = this._intentToAct(intent);
        const candidates = this.getBySpeechAct(act, 10);
        if (candidates.length === 0) return null;

        if (conceptWord) {
            for (const c of candidates) {
                for (const [, slotMap] of c.slotFillers) {
                    if (slotMap.has(conceptWord)) return c;
                }
            }
        }
        return candidates.sort((a, b) => b.productivity() - a.productivity())[0];
    }

    _intentToAct(intent) {
        const map = {
            express_emotion: SPEECH_ACTS.EXPRESSIVE,
            express_state: SPEECH_ACTS.EXPRESSIVE,
            ask_question: SPEECH_ACTS.INTERROGATIVE,
            share_thought: SPEECH_ACTS.DECLARATIVE,
            greet: SPEECH_ACTS.GREETING,
            farewell: SPEECH_ACTS.FAREWELL,
            comment: SPEECH_ACTS.DECLARATIVE,
            request: SPEECH_ACTS.IMPERATIVE,
        };
        return map[intent] || SPEECH_ACTS.DECLARATIVE;
    }

    _pruneLeastProductive() {
        const sorted = [...this.constructions.entries()]
            .sort((a, b) => (a[1].frequency * a[1].productivity())
                          - (b[1].frequency * b[1].productivity()));
        const toRemove = Math.floor(MAX_CONSTRUCTIONS * 0.1);
        for (let i = 0; i < toRemove && i < sorted.length; i++) {
            this.constructions.delete(sorted[i][0]);
        }
    }

    getTop(limit = 10) {
        return [...this.constructions.values()]
            .sort((a, b) => b.frequency - a.frequency)
            .slice(0, limit)
            .map(c => c.toJSON());
    }

    getStats() {
        let totalProductivity = 0;
        for (const c of this.constructions.values()) totalProductivity += c.productivity();
        return {
            size: this.constructions.size,
            maxSize: MAX_CONSTRUCTIONS,
            avgProductivity: this.constructions.size > 0
                ? +(totalProductivity / this.constructions.size).toFixed(2)
                : 0,
        };
    }

    toPersistence() {
        return [...this.constructions.values()]
            .sort((a, b) => b.frequency - a.frequency)
            .slice(0, 200)
            .map(c => ({
                id: c.id,
                pattern: c.pattern,
                speechAct: c.speechAct,
                frequency: c.frequency,
                confidence: c.confidence,
                slotFillers: [...c.slotFillers.entries()]
                    .map(([i, m]) => [i, [...m.entries()].slice(0, 10)]),
                examples: c.examples.slice(-3),
            }));
    }

    fromPersistence(data) {
        if (!Array.isArray(data)) return;
        this.constructions.clear();
        this._nextId = 1;
        for (const raw of data) {
            if (!raw.pattern) continue;
            const c = new Construction(raw.id, raw.pattern, raw.speechAct);
            c.frequency = raw.frequency || 0;
            c.confidence = raw.confidence || 0.3;
            c.slotFillers = new Map();
            for (const [i, m] of raw.slotFillers || []) {
                c.slotFillers.set(i, new Map(m));
            }
            c.examples = raw.examples || [];
            this.constructions.set(c.id, c);
            const n = parseInt(String(c.id).replace(/\D/g, ''), 10) || 0;
            if (n >= this._nextId) this._nextId = n + 1;
        }
    }

    clear() {
        this.constructions.clear();
        this._nextId = 1;
    }
}

// ============================================================
// PRAGMATIC PROFILE
// ============================================================
class PragmaticProfile {
    constructor() {
        this.registerCounts = new Map();
        this.speechActCounts = new Map();
        this.turnTaking = { userTurns: 0, botTurns: 0, lastTurnAt: 0 };
    }

    observeInput(text, speechAct) {
        this.speechActCounts.set(speechAct, (this.speechActCounts.get(speechAct) || 0) + 1);
        this.turnTaking.userTurns++;
        this.turnTaking.lastTurnAt = Date.now();
        let register = 'neutral';
        const s = text.toLowerCase();
        if (/\b(usted|señor|señora|disculpe|permiso|ruego)\b/.test(s)) register = 'formal';
        else if (/\b(tú|vos|che|wey|tío|bro|oye|eh)\b/.test(s)) register = 'informal';
        this.registerCounts.set(register, (this.registerCounts.get(register) || 0) + 1);
    }

    observeOutput(text) {
        this.turnTaking.botTurns++;
    }

    getDominantRegister() {
        let best = 'neutral', max = 0;
        for (const [r, c] of this.registerCounts) {
            if (c > max) { max = c; best = r; }
        }
        return best;
    }

    getState() {
        return {
            dominantRegister: this.getDominantRegister(),
            registerCounts: Object.fromEntries(this.registerCounts),
            speechActCounts: Object.fromEntries(this.speechActCounts),
            turnTaking: { ...this.turnTaking },
        };
    }

    toPersistence() {
        return {
            registerCounts: [...this.registerCounts.entries()],
            speechActCounts: [...this.speechActCounts.entries()],
            turnTaking: this.turnTaking,
        };
    }

    fromPersistence(data) {
        if (!data) return;
        this.registerCounts = new Map(data.registerCounts || []);
        this.speechActCounts = new Map(data.speechActCounts || []);
        if (data.turnTaking) this.turnTaking = { ...data.turnTaking };
    }

    clear() {
        this.registerCounts.clear();
        this.speechActCounts.clear();
        this.turnTaking = { userTurns: 0, botTurns: 0, lastTurnAt: 0 };
    }
}

// ============================================================
// LANGUAGE DEVELOPMENT
// ============================================================
class LanguageDevelopment {
    constructor() {
        this.birthAt = Date.now();
        this.stage = STAGES.PRENATAL;
        this.stageEnteredAt = Date.now();
        this.stageHistory = [];
        this.maxStageHistory = 20;
        this.milestonesReached = new Set();
    }

    getLearningRate(cycleCount) {
        const ageCycles = Math.max(0, cycleCount || 0);
        const ageFactor = Math.max(0.05, 1 - (ageCycles / MAX_LIFETIME_FOR_LR));
        const phonologyFactor = Math.max(0.02, 1 - (ageCycles / CRITICAL_PERIOD_PHONOLOGY_END));
        const syntaxFactor    = Math.max(0.05, 1 - (ageCycles / CRITICAL_PERIOD_SYNTAX_END));
        const semanticsFactor = Math.max(0.10, 1 - (ageCycles / CRITICAL_PERIOD_SEMANTICS_END));
        return {
            overall: ageFactor,
            phonology: phonologyFactor,
            syntax: syntaxFactor,
            semantics: semanticsFactor,
        };
    }

    computeStage(vocabSize, constructionCount) {
        let newStage = STAGES.PRENATAL;
        for (const stage of [STAGES.BABBLING, STAGES.HOLOPHRASTIC, STAGES.TELEGRAPHIC,
                              STAGES.EARLY_GRAMMAR, STAGES.LATE_GRAMMAR, STAGES.ADULT]) {
            if (vocabSize < VOCAB_THRESHOLDS[stage]) {
                newStage = stage;
                break;
            }
            newStage = stage;
        }
        if (newStage === STAGES.EARLY_GRAMMAR && constructionCount < 5) newStage = STAGES.TELEGRAPHIC;
        if (newStage === STAGES.LATE_GRAMMAR && constructionCount < 20) newStage = STAGES.EARLY_GRAMMAR;
        if (newStage === STAGES.ADULT && constructionCount < 50) newStage = STAGES.LATE_GRAMMAR;
        return newStage;
    }

    updateStage(vocabSize, constructionCount) {
        const newStage = this.computeStage(vocabSize, constructionCount);
        if (newStage !== this.stage) {
            const from = this.stage;
            this.stage = newStage;
            this.stageEnteredAt = Date.now();
            this.stageHistory.push({ from, to: newStage, at: Date.now(), vocabSize, constructionCount });
            if (this.stageHistory.length > this.maxStageHistory) this.stageHistory.shift();

            try {
                systemCore.dispatchEvent('language_stage_changed', {
                    from, to: newStage, vocabSize, constructionCount, at: Date.now(),
                });
            } catch (_) {}

            try {
                systemCore.logSystem(
                    `🗣️ LanguageSystem: estadio ${from} → ${newStage} ` +
                    `(vocab=${vocabSize}, constructions=${constructionCount})`,
                    'system'
                );
            } catch (_) {}

            return { from, to: newStage, changed: true };
        }
        return { from: this.stage, to: this.stage, changed: false };
    }

    getMaxProductionTokens() {
        return MAX_PRODUCTION_TOKENS_BY_STAGE[this.stage] || 0;
    }

    getAgeHours() {
        return +((Date.now() - this.birthAt) / 3600000).toFixed(2);
    }

    getState() {
        return {
            stage: this.stage,
            stageEnteredAt: this.stageEnteredAt,
            ageHours: this.getAgeHours(),
            stageHistoryCount: this.stageHistory.length,
            milestonesReached: Array.from(this.milestonesReached),
            maxProductionTokens: this.getMaxProductionTokens(),
        };
    }

    toPersistence() {
        return {
            birthAt: this.birthAt,
            stage: this.stage,
            stageEnteredAt: this.stageEnteredAt,
            stageHistory: this.stageHistory.slice(-10),
            milestonesReached: Array.from(this.milestonesReached),
        };
    }

    fromPersistence(data) {
        if (!data) return;
        this.birthAt = data.birthAt || Date.now();
        this.stage = data.stage || STAGES.PRENATAL;
        this.stageEnteredAt = data.stageEnteredAt || Date.now();
        this.stageHistory = data.stageHistory || [];
        this.milestonesReached = new Set(data.milestonesReached || []);
    }

    clear() {
        this.birthAt = Date.now();
        this.stage = STAGES.PRENATAL;
        this.stageEnteredAt = Date.now();
        this.stageHistory = [];
        this.milestonesReached.clear();
    }
}

// ============================================================
// UTTERANCE COMPREHENDER
// ============================================================
class UtteranceComprehender {
    constructor(lexicon, bigrams, constructions, pragmatics) {
        this.lexicon = lexicon;
        this.bigrams = bigrams;
        this.constructions = constructions;
        this.pragmatics = pragmatics;
    }

    comprehend(text, options = {}) {
        if (!text || typeof text !== 'string') return null;
        const source = options.source || 'unknown';
        const state = options.state || this._getInternalState();
        const learningRate = options.learningRate || 1.0;

        const tokens = _tokenize(text);
        if (tokens.length === 0) return null;

        const speechAct = _detectSpeechAct(text);
        this.pragmatics.observeInput(text, speechAct);
        this.bigrams.observeSequence(tokens);

        const contentWords = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (STOPWORDS_ES.has(token)) continue;
            if (token.length < 1) continue;

            const context = [];
            for (let j = Math.max(0, i - 3); j <= Math.min(tokens.length - 1, i + 3); j++) {
                if (j !== i && !STOPWORDS_ES.has(tokens[j])) {
                    context.push(tokens[j]);
                }
            }

            const grounding = {
                valence: state.valence,
                arousal: state.arousal,
                sensorimotor: state.sensorimotor,
            };

            const entry = this.lexicon.observe(token, context, grounding);
            if (entry) contentWords.push(token);
        }

        let construction = null;
        if (tokens.length >= 2 && tokens.length <= 12 && learningRate.syntax > 0.1) {
            construction = this.constructions.learnFromSequence(tokens);
            if (construction) {
                for (const w of contentWords) {
                    const entry = this.lexicon.get(w);
                    if (entry) entry.registerAsFiller(construction.id);
                }
            }
        }

        return {
            tokens,
            contentWords,
            speechAct,
            constructionId: construction?.id || null,
            source,
            at: Date.now(),
        };
    }

    _getInternalState() {
        let valence = 0;
        let arousal = 0.5;
        let sensorimotor = null;
        try {
            const emo = systemCore.modules.get('emotional')?.getState?.() || {};
            const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
            const body = systemCore.modules.get('bodySchema')?.getState?.() || {};

            const alegria = (emo.alegria ?? 0) / 100;
            const tristeza = (emo.tristeza ?? 0) / 100;
            const miedo = (emo.miedo ?? 0) / 100;
            const ira = (emo.ira ?? 0) / 100;
            const confianza = (emo.confianza ?? 50) / 100;
            const bienestar = (emo.bienestar ?? 50) / 100;

            valence = _clampRange((alegria + confianza + bienestar - tristeza - miedo - ira) / 3, -1, 1, 0);

            const cortisol = (bio.cortisol ?? 20) / 100;
            const noradrenalina = (bio.noradrenalina ?? 50) / 100;
            const ansiedad = (emo.ansiedad ?? 0) / 100;
            arousal = _clampRange((cortisol + noradrenalina + ansiedad) / 3, 0, 1, 0.5);

            sensorimotor = {
                tension: body.overallTension ?? 0,
                warmth: body.overallWarmth ?? 0,
                heaviness: body.overallHeaviness ?? 0,
                posture: body.posture || 'neutral',
            };
        } catch (_) {}
        return { valence, arousal, sensorimotor };
    }
}

// ============================================================
// UTTERANCE GENERATOR
// ============================================================
class UtteranceGenerator {
    constructor(lexicon, bigrams, constructions, development, pragmatics) {
        this.lexicon = lexicon;
        this.bigrams = bigrams;
        this.constructions = constructions;
        this.development = development;
        this.pragmatics = pragmatics;
    }

    generate(intent, context = {}) {
        const stage = this.development.stage;
        const maxTokens = this.development.getMaxProductionTokens();
        if (maxTokens === 0) {
            return { text: '', stage, method: 'prenatal', reason: 'no_stage' };
        }

        const concept = this._selectConcept(intent, context);
        if (!concept) {
            return { text: '', stage, method: 'no_concept', reason: 'no_semantic_seed' };
        }

        let construction = null;
        if (stage === STAGES.EARLY_GRAMMAR ||
            stage === STAGES.LATE_GRAMMAR ||
            stage === STAGES.ADULT) {
            construction = this.constructions.selectForIntent(intent, concept.word);
        }

        let tokens = [];
        if (stage === STAGES.BABBLING) {
            tokens = [concept.word];
            if (Math.random() < 0.5) tokens = [concept.word, concept.word];
        } else if (stage === STAGES.HOLOPHRASTIC) {
            tokens = [concept.word];
        } else if (stage === STAGES.TELEGRAPHIC) {
            tokens = this._telegraphicProduction(concept, intent);
        } else if (construction) {
            tokens = this._realizeWithConstruction(construction, concept, maxTokens);
        } else {
            tokens = this._composeByBigrams(concept, maxTokens);
        }

        tokens = tokens.slice(0, maxTokens);
        const text = this._surfaceRealize(tokens);

        return {
            text,
            stage,
            method: construction ? 'construction' : 'bag_of_words',
            concept: concept.word,
            constructionId: construction?.id || null,
            confidence: _clampRange(
                concept.confidence * 0.6 + (construction?.confidence || 0) * 0.4,
                0, 1, 0.5
            ),
        };
    }

    _selectConcept(intent, context) {
        const state = context.state || this._getInternalState();
        const affective = this.lexicon.getByAffectiveState(state.valence, state.arousal, 10);
        if (affective.length > 0 && Math.random() < 0.7) {
            const pick = affective[Math.floor(Math.random() * Math.min(3, affective.length))];
            return { word: pick.word, confidence: pick.score, entry: pick.entry };
        }
        const top = this.lexicon.getTopWords(5);
        if (top.length > 0) {
            return { word: top[0].word, confidence: 0.4, entry: this.lexicon.get(top[0].word) };
        }
        return null;
    }

    _telegraphicProduction(concept, intent) {
        const tokens = [concept.word];
        const next = this.bigrams.sampleNext(concept.word, 1.2);
        if (next && next !== concept.word) {
            tokens.push(next);
            return tokens;
        }
        const entry = this.lexicon.get(concept.word);
        const cat = entry?.category || 'unknown';
        let targetCat = null;
        if (cat.startsWith('noun') || cat === 'unknown') targetCat = 'verb_inf';
        else if (cat.startsWith('verb')) targetCat = 'noun_abstract';
        else if (cat.startsWith('adjective')) targetCat = 'noun_abstract';

        if (targetCat) {
            for (const [w, e] of this.lexicon.entries) {
                if (e.category === targetCat && e.frequency >= 2 && w !== concept.word) {
                    tokens.push(w);
                    return tokens;
                }
            }
        }
        return tokens;
    }

    // FIX V1.2: realize con placeholders null explícitos.
    // Backward compat con persistencia V1.0/V1.1 (sin nulls).
    _realizeWithConstruction(construction, concept, maxTokens) {
        const pattern = construction.pattern || [];

        if (!construction.hasExplicitSlots()) {
            // Legacy: solo strings fijos + concepto al final.
            const tokens = [];
            for (const t of pattern) {
                if (tokens.length >= maxTokens - 1) break;
                if (t && typeof t === 'string') tokens.push(t);
            }
            if (tokens.length < maxTokens) tokens.push(concept.word);
            return tokens;
        }

        const tokens = [];
        let conceptInserted = false;
        for (let i = 0; i < pattern.length && tokens.length < maxTokens; i++) {
            const fixed = pattern[i];
            if (fixed) {
                tokens.push(fixed);
            } else if (!conceptInserted) {
                tokens.push(concept.word);
                conceptInserted = true;
            } else {
                const prevFillers = construction.getSlotFillers(i, 5);
                if (prevFillers.length > 0) {
                    const pick = prevFillers[Math.floor(Math.random() * prevFillers.length)];
                    tokens.push(pick.filler);
                } else {
                    const filler = this._pickFillerForSlot(i);
                    if (filler) tokens.push(filler);
                }
            }
        }

        if (!conceptInserted && tokens.length < maxTokens) {
            tokens.push(concept.word);
        }
        return tokens;
    }

    _pickFillerForSlot(slotIndex) {
        const candidates = [];
        for (const [w, e] of this.lexicon.entries) {
            if (e.frequency >= 2 && e.confidence > 0.3 && !STOPWORDS_ES.has(w)) {
                candidates.push({ word: w, weight: e.frequency * e.confidence });
            }
        }
        if (candidates.length === 0) return null;
        const total = candidates.reduce((s, c) => s + c.weight, 0);
        let r = Math.random() * total;
        for (const c of candidates) {
            r -= c.weight;
            if (r <= 0) return c.word;
        }
        return candidates[0].word;
    }

    _composeByBigrams(seed, maxTokens) {
        const tokens = [seed.word];
        let current = seed.word;
        const maxIter = Math.min(maxTokens - 1, 5);
        for (let i = 0; i < maxIter; i++) {
            const next = this.bigrams.sampleNext(current, 1.0);
            if (!next || tokens.includes(next)) break;
            tokens.push(next);
            current = next;
        }
        return tokens;
    }

    _surfaceRealize(tokens) {
        if (tokens.length === 0) return '';
        let text = tokens.join(' ');
        text = text.charAt(0).toUpperCase() + text.slice(1);
        text += '.';
        return text;
    }

    _getInternalState() {
        try {
            const emo = systemCore.modules.get('emotional')?.getState?.() || {};
            const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
            const alegria = (emo.alegria ?? 0) / 100;
            const tristeza = (emo.tristeza ?? 0) / 100;
            const miedo = (emo.miedo ?? 0) / 100;
            const ira = (emo.ira ?? 0) / 100;
            const confianza = (emo.confianza ?? 50) / 100;
            const bienestar = (emo.bienestar ?? 50) / 100;
            const valence = _clampRange(
                (alegria + confianza + bienestar - tristeza - miedo - ira) / 3,
                -1, 1, 0
            );
            const cortisol = (bio.cortisol ?? 20) / 100;
            const noradrenalina = (bio.noradrenalina ?? 50) / 100;
            const ansiedad = (emo.ansiedad ?? 0) / 100;
            const arousal = _clampRange((cortisol + noradrenalina + ansiedad) / 3, 0, 1, 0.5);
            return { valence, arousal, sensorimotor: null };
        } catch (_) {
            return { valence: 0, arousal: 0.5, sensorimotor: null };
        }
    }
}

// ============================================================
// LANGUAGE SYSTEM
// ============================================================
export class LanguageSystem {
    constructor() {
        this._initialized = false;
        this._subscribed = false;
        this._subscriptionId = null;

        this.lexicon = new Lexicon();
        this.bigrams = new BigramModel();
        this.constructions = new ConstructionGrammar();
        this.pragmatics = new PragmaticProfile();
        this.development = new LanguageDevelopment();

        this.comprehender = new UtteranceComprehender(
            this.lexicon, this.bigrams, this.constructions, this.pragmatics
        );
        this.generator = new UtteranceGenerator(
            this.lexicon, this.bigrams, this.constructions,
            this.development, this.pragmatics
        );

        this.utterances = [];
        this.utteredAt = [];

        this._lastUpdateAt = 0;
        this._lastUtteranceAt = 0;
        this._lastDecayAt = 0;
        this._lastBigramDecayAt = 0;
        this._learningRateMultiplier = 1;

        // FIX V1.2: dedup de understand().
        this._dedupeWindow = new Map();
        this._lastDedupeCleanupAt = 0;

        // Cache de estados de módulos (evita consultarlos cada ciclo).
        this._sleepStateCache = null;

        this.metrics = {
            totalInputsProcessed: 0,
            totalWordsLearned: 0,
            totalTokensProcessed: 0,
            totalConstructionsLearned: 0,
            totalUtterancesGenerated: 0,
            utteranceAttempts: 0,
            utteranceFailures: 0,
            stageChanges: 0,
            consolidationsApplied: 0,
            groundingsApplied: 0,
            decaysApplied: 0,
            deduplicated: 0,
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };
    }

    async initialize() {
        if (this._initialized) return;
        this._initialized = true;
        this._subscribeToEvents();
        try {
            systemCore.logSystem(
                `🗣️ LanguageSystem V1.2 inicializado — ` +
                `estadios ${Object.keys(STAGES).length}, ` +
                `fonología=${CRITICAL_PERIOD_PHONOLOGY_END}c, ` +
                `sintaxis=${CRITICAL_PERIOD_SYNTAX_END}c, ` +
                `semántica=${CRITICAL_PERIOD_SEMANTICS_END}c`
            );
        } catch (_) {}
    }

    _subscribeToEvents() {
        if (this._subscribed) return;
        this._subscribed = true;
        try {
            this._subscriptionId = systemCore.onEvent((event) => {
                try { this._onSystemEvent(event); }
                catch (_) {}
            });
        } catch (_) {}
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;
        switch (event.type) {
            case 'user_message_reasoned':
                this._handleUserMessage(event.data);
                break;
            case 'thought_composed':
                this._handleThought(event.data, 'internal_thought');
                break;
            case 'initiative_spoken':
                this._handleSelfProduced(event.data, 'initiative');
                break;
            case 'brain_initiative':
                this._handleSelfProduced(event.data, 'brain_initiative');
                break;
            case 'autonomy_spoken':
                this._handleSelfProduced(event.data, 'autonomy');
                break;
            case 'brain_message_sent':
                this._handleLLMOutput(event.data);
                break;
            case 'sleep_state_changed':
                this._handleSleepState(event.data);
                break;
        }
    }

    _handleUserMessage(data) {
        if (!data) return;
        const text = data.message || data.text || data.originalMessage || '';
        if (!text) return;
        this.understand(text, { source: 'user', weight: 1.0 });
    }

    _handleThought(data, source) {
        if (!data) return;
        const text = data.text || data.contenido || '';
        if (!text) return;
        this.understand(text, { source, weight: 0.4 });
    }

    _handleSelfProduced(data, source) {
        if (!data) return;
        const text = data.text || '';
        if (!text) return;
        this.understand(text, { source, weight: 0.2 });
        this.pragmatics.observeOutput(text);
    }

    _handleLLMOutput(data) {
        if (!data) return;
        const text = data.text || data.message || data.response || '';
        if (!text) return;
        this.understand(text, { source: 'llm', weight: 0.8 });
    }

    _handleSleepState(data) {
        if (!data || !data.estado) return;
        if (data.estado === 'sueño_profundo' || data.estado === 'sueño_rem') {
            this._consolidate(1.0);
        }
    }

    // ============================================================
    // DEDUP
    // ============================================================
    _isDuplicate(source, text) {
        const normalized = _normalizeSource(source);
        const key = `${normalized}:${_fnv1a(text)}`;
        const now = Date.now();
        const last = this._dedupeWindow.get(key);
        if (last && now - last < DEDUPE_WINDOW_MS) {
            return true;
        }
        this._dedupeWindow.set(key, now);
        return false;
    }

    _cleanupDedupe(now) {
        if (now - this._lastDedupeCleanupAt < DEDUPE_CLEANUP_INTERVAL_MS) return;
        this._lastDedupeCleanupAt = now;
        if (this._dedupeWindow.size < DEDUPE_MAX_ENTRIES) return;
        for (const [k, t] of this._dedupeWindow) {
            if (now - t > 60000) this._dedupeWindow.delete(k);
        }
    }

    // ============================================================
    // UNDERSTAND
    // ============================================================
    understand(text, options = {}) {
        if (!this._initialized) return null;
        if (!text || typeof text !== 'string') return null;

        const source = options.source || 'unknown';

        try {
            // FIX V1.2: dedup. Evita doble registro cuando LanguageSystem
            // (event) y LanguageBridge (llamada directa) procesan lo mismo.
            if (this._isDuplicate(source, text)) {
                this.metrics.deduplicated++;
                return null;
            }
            this._cleanupDedupe(Date.now());

            const weight = _clampRange(options.weight ?? 1.0, 0, 2, 1.0);
            const cycleCount = systemCore.cycleCount || 0;
            const lr = this.development.getLearningRate(cycleCount);

            const effectiveLr = {
                overall: lr.overall * weight * this._learningRateMultiplier,
                phonology: lr.phonology * weight * this._learningRateMultiplier,
                syntax: lr.syntax * weight * this._learningRateMultiplier,
                semantics: lr.semantics * weight * this._learningRateMultiplier,
            };

            const before = this.lexicon.size;
            const analysis = this.comprehender.comprehend(text, {
                source,
                learningRate: effectiveLr,
            });
            if (!analysis) return null;

            const newWords = this.lexicon.size - before;
            if (newWords > 0) {
                this.metrics.totalWordsLearned += newWords;
                try {
                    systemCore.dispatchEvent('language_word_learned', {
                        count: newWords, source,
                        totalVocab: this.lexicon.size,
                        at: Date.now(),
                    });
                } catch (_) {}
            }

            if (analysis.constructionId) {
                this.metrics.totalConstructionsLearned++;
                try {
                    systemCore.dispatchEvent('language_construction_learned', {
                        constructionId: analysis.constructionId,
                        source,
                        totalConstructions: this.constructions.size,
                        at: Date.now(),
                    });
                } catch (_) {}
            }

            this.metrics.totalInputsProcessed++;
            this.metrics.totalTokensProcessed += analysis.tokens.length;
            this.metrics.groundingsApplied++;

            this._updateDevelopmentStage();
            return analysis;
        } catch (err) {
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            return null;
        }
    }

    // ============================================================
    // PRODUCE
    // ============================================================
    produce(options = {}) {
        if (!this._initialized) return null;
        try {
            this.metrics.utteranceAttempts++;
            const intent = options.intent || 'share_thought';
            const result = this.generator.generate(intent, options);
            if (!result || !result.text) {
                this.metrics.utteranceFailures++;
                return null;
            }
            this.metrics.totalUtterancesGenerated++;
            this._lastUtteranceAt = Date.now();

            this.utterances.push({
                text: result.text,
                intent,
                method: result.method,
                concept: result.concept,
                constructionId: result.constructionId,
                confidence: result.confidence,
                stage: result.stage,
                at: Date.now(),
            });
            if (this.utterances.length > MAX_UTTERANCES_HISTORY) this.utterances.shift();
            this.utteredAt.push(Date.now());
            if (this.utteredAt.length > 200) this.utteredAt.shift();

            try {
                systemCore.dispatchEvent('language_utterance_generated', {
                    text: result.text,
                    intent,
                    method: result.method,
                    concept: result.concept,
                    confidence: result.confidence,
                    stage: result.stage,
                    at: Date.now(),
                });
            } catch (_) {}

            return result;
        } catch (err) {
            this.metrics.errors++;
            this.metrics.utteranceFailures++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            return null;
        }
    }

    // ============================================================
    // STYLE FINGERPRINT (para LocalLLM)
    // ============================================================
    getStyleFingerprint() {
        try {
            const stage = this.development.stage;

            const recent = this.utterances.slice(-20);
            let avgSentenceLength = 0;
            if (recent.length > 0) {
                let totalWords = 0;
                for (const u of recent) {
                    const words = String(u.text || '').split(/\s+/).filter(Boolean);
                    totalWords += words.length;
                }
                avgSentenceLength = Math.round(totalWords / recent.length);
            }

            const favoriteConstructions = [...this.constructions.constructions.values()]
                .filter(c => c.frequency >= 3 && c.confidence > 0.4)
                .sort((a, b) => (b.frequency * b.productivity()) - (a.frequency * a.productivity()))
                .slice(0, 3)
                .map(c => c.pattern.map(p => p ?? '_').join(' '));

            const topWords = [...this.lexicon.entries.values()]
                .filter(e => e.frequency >= 3 && e.confidence > 0.3)
                .sort((a, b) => (b.frequency * b.confidence) - (a.frequency * a.confidence))
                .slice(0, 8)
                .map(e => e.word);

            const register = this.pragmatics.getDominantRegister();

            return {
                stage,
                stageLabel: this.getStageLabel(stage),
                vocabSize: this.lexicon.size,
                constructionCount: this.constructions.size,
                avgSentenceLength,
                favoriteConstructions,
                topWords,
                register,
                maxTokensPerUtterance: this.development.getMaxProductionTokens(),
                milestones: Array.from(this.development.milestonesReached).slice(-3),
            };
        } catch (_) {
            return null;
        }
    }

    // ============================================================
    // PUBLIC: stage labels (para reutilizar, no duplicar)
    // ============================================================
    getStageLabel(stage = this.development.stage) {
        return STAGE_LABELS[stage] || stage;
    }

    // ============================================================
    // DESARROLLO
    // ============================================================
    _updateDevelopmentStage() {
        const result = this.development.updateStage(this.lexicon.size, this.constructions.size);
        if (result.changed) {
            this.metrics.stageChanges++;
            const milestoneMap = {
                [STAGES.BABBLING]: 'first_words',
                [STAGES.HOLOPHRASTIC]: 'single_word_stage',
                [STAGES.TELEGRAPHIC]: 'two_word_stage',
                [STAGES.EARLY_GRAMMAR]: 'grammar_emerged',
                [STAGES.LATE_GRAMMAR]: 'complex_grammar',
                [STAGES.ADULT]: 'adult_fluency',
            };
            const milestone = milestoneMap[result.to];
            if (milestone && !this.development.milestonesReached.has(milestone)) {
                this.development.milestonesReached.add(milestone);
                try {
                    systemCore.dispatchEvent('language_milestone_reached', {
                        milestone, stage: result.to,
                        vocabSize: this.lexicon.size,
                        constructions: this.constructions.size,
                        at: Date.now(),
                    });
                } catch (_) {}
            }
        }
    }

    // ============================================================
    // CONSOLIDACIÓN (sueño)
    // ============================================================
    _consolidate(dt) {
        this.metrics.consolidationsApplied++;
        for (const [word, nexts] of this.bigrams.bigrams) {
            for (const [next, count] of nexts) {
                if (count >= 5) {
                    nexts.set(next, Math.min(count * 1.05, count + 2));
                }
            }
        }
        for (const c of this.constructions.constructions.values()) {
            if (c.frequency >= 5 && c.productivity() >= 2) {
                c.confidence = Math.min(1, c.confidence + 0.05);
            }
        }
        const toDelete = [];
        for (const [word, entry] of this.lexicon.entries) {
            if (entry.frequency === 1 && entry.confidence < 0.15) {
                toDelete.push(word);
            }
        }
        for (const w of toDelete) this.lexicon.entries.delete(w);
        this._lastDecayAt = Date.now();
    }

    // ============================================================
    // DECAIMIENTO
    // ============================================================
    _decay(dt) {
        const now = Date.now();
        if (now - this._lastDecayAt < 3600000) return;
        this._lastDecayAt = now;
        this.metrics.decaysApplied++;

        for (const c of this.constructions.constructions.values()) {
            const ageMs = now - c.lastSeenAt;
            if (ageMs > 6 * 3600000) {
                c.confidence = Math.max(0, c.confidence - 0.01);
            }
        }
        this.lexicon.decay(dt);

        // FIX V1.2: decay de bigramas.
        if (now - this._lastBigramDecayAt >= BIGRAM_DECAY_INTERVAL_MS) {
            this._lastBigramDecayAt = now;
            this.bigrams.decay(BIGRAM_DECAY_FACTOR);
        }
    }

    // ============================================================
    // CICLO
    // ============================================================
    update(input, dt) {
        if (!this._initialized) return this.getState();
        const now = Date.now();
        if (now - this._lastUpdateAt < 1000) return this.getState();
        this._lastUpdateAt = now;
        try { this._decay(dt); } catch (_) {}
        if (this._shouldSpontaneousUtter()) this._spontaneousUtter();
        return this.getState();
    }

    // FIX V1.2: cache de sleep state (evita consultas cada segundo).
    _getSleepState() {
        const now = Date.now();
        if (!this._sleepStateCache || now - this._sleepStateCache.at > 5000) {
            try {
                this._sleepStateCache = {
                    estado: systemCore.modules.get('sleep')?.getState?.()?.estado || null,
                    at: now,
                };
            } catch (_) {
                this._sleepStateCache = { estado: null, at: now };
            }
        }
        return this._sleepStateCache.estado;
    }

    _shouldSpontaneousUtter() {
        try {
            if (systemCore.systemState?.emergency) return false;
        } catch (_) {}
        const stage = this.development.stage;
        if (stage === STAGES.PRENATAL || stage === STAGES.BABBLING) return false;
        const cooldowns = {
            [STAGES.HOLOPHRASTIC]: 600000,
            [STAGES.TELEGRAPHIC]: 300000,
            [STAGES.EARLY_GRAMMAR]: 180000,
            [STAGES.LATE_GRAMMAR]: 120000,
            [STAGES.ADULT]: 90000,
        };
        const cooldown = cooldowns[stage] || 600000;
        if (Date.now() - this._lastUtteranceAt < cooldown) return false;
        const sleepState = this._getSleepState();
        if (sleepState && sleepState !== 'despierto') return false;
        return true;
    }

    _spontaneousUtter() {
        let intent = 'share_thought';
        try {
            const emo = systemCore.modules.get('emotional')?.getState?.() || {};
            const mot = systemCore.modules.get('motivation')?.getState?.() || {};
            const maxEmo = Math.max(
                emo.alegria ?? 0, emo.tristeza ?? 0, emo.miedo ?? 0,
                emo.ira ?? 0, emo.ansiedad ?? 0, emo.euforia ?? 0
            );
            if (maxEmo > 55) intent = 'express_emotion';
            else {
                const drive = mot.state?.impulsoActual || 'curiosidad';
                if (drive === 'curiosidad' || drive === 'logro') intent = 'share_thought';
                else intent = 'comment';
            }
        } catch (_) {}
        const result = this.produce({ intent });
        if (result && result.text) {
            try {
                systemCore.dispatchEvent('language_spontaneous_utterance', {
                    text: result.text, intent, stage: result.stage, at: Date.now(),
                });
            } catch (_) {}
        }
    }

    updateSlow(input, slowDelta) {
        try {
            const sleepState = this._getSleepState();
            if (sleepState === 'sueño_profundo' || sleepState === 'sueño_rem') {
                if (Math.random() < 0.1) this._consolidate(1.0);
            }
        } catch (_) {}
    }

    // ============================================================
    // INTROSPECCIÓN
    // ============================================================
    getDevelopmentState() {
        return {
            stage: this.development.stage,
            stageLabel: this.getStageLabel(),
            vocabSize: this.lexicon.size,
            constructionCount: this.constructions.size,
            bigramCount: this.bigrams.getStats().totalBigrams,
            ageHours: this.development.getAgeHours(),
            learningRate: this.development.getLearningRate(systemCore.cycleCount || 0),
            maxProductionTokens: this.development.getMaxProductionTokens(),
            milestones: Array.from(this.development.milestonesReached),
        };
    }

    getNarrative() {
        const dev = this.getDevelopmentState();
        const parts = [];
        const stageLabelsNarr = {
            [STAGES.PRENATAL]: 'aún no he nacido lingüísticamente',
            [STAGES.BABBLING]: 'estoy balbuceando',
            [STAGES.HOLOPHRASTIC]: 'digo palabras sueltas',
            [STAGES.TELEGRAPHIC]: 'junto dos palabras',
            [STAGES.EARLY_GRAMMAR]: 'empiezo a formar oraciones',
            [STAGES.LATE_GRAMMAR]: 'construyo oraciones complejas',
            [STAGES.ADULT]: 'me expreso con fluidez',
        };
        parts.push(stageLabelsNarr[dev.stage] || dev.stage);
        parts.push(`Conozco ${dev.vocabSize} palabras y ${dev.constructionCount} construcciones.`);
        parts.push(`Tengo ${dev.ageHours.toFixed(1)}h de vida lingüística.`);
        if (dev.milestones.length > 0) {
            parts.push(`Hitos: ${dev.milestones.slice(-3).join(', ')}.`);
        }
        if (this.utterances.length > 0) {
            const last = this.utterances[this.utterances.length - 1];
            parts.push(`Lo último que dije: "${last.text}"`);
        }
        return parts.join(' ');
    }

    getState() {
        const dev = this.getDevelopmentState();
        return {
            initialized: this._initialized,
            development: dev,
            lexicon: this.lexicon.getStats(),
            bigrams: this.bigrams.getStats(),
            constructions: this.constructions.getStats(),
            pragmatics: this.pragmatics.getState(),
            narrative: this.getNarrative(),
            recentUtterances: this.utterances.slice(-5).map(u => ({
                text: u.text, intent: u.intent, method: u.method,
                concept: u.concept, stage: u.stage, at: u.at,
            })),
            topWords: this.lexicon.getTopWords(10),
            topConstructions: this.constructions.getTop(5),
            metrics: { ...this.metrics },
            config: {
                criticalPeriods: {
                    phonologyEnd: CRITICAL_PERIOD_PHONOLOGY_END,
                    syntaxEnd: CRITICAL_PERIOD_SYNTAX_END,
                    semanticsEnd: CRITICAL_PERIOD_SEMANTICS_END,
                },
                maxLexicon: MAX_LEXICON_ENTRIES,
                maxConstructions: MAX_CONSTRUCTIONS,
                dedupeWindowMs: DEDUPE_WINDOW_MS,
                bigramDecayFactor: BIGRAM_DECAY_FACTOR,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            _version: '1.2',
            _full: {
                lexicon: this.lexicon.toPersistence(),
                bigrams: this.bigrams.toPersistence(),
                constructions: this.constructions.toPersistence(),
                pragmatics: this.pragmatics.toPersistence(),
                development: this.development.toPersistence(),
                utterances: this.utterances.slice(-50),
                metrics: { ...this.metrics },
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            const full = data._full || data;
            if (Array.isArray(full.lexicon)) this.lexicon.fromPersistence(full.lexicon);
            if (Array.isArray(full.bigrams)) this.bigrams.fromPersistence(full.bigrams);
            if (Array.isArray(full.constructions)) this.constructions.fromPersistence(full.constructions);
            if (full.pragmatics) this.pragmatics.fromPersistence(full.pragmatics);
            if (full.development) this.development.fromPersistence(full.development);
            if (Array.isArray(full.utterances)) {
                this.utterances = full.utterances.slice(-MAX_UTTERANCES_HISTORY);
            }
            if (full.metrics) this.metrics = { ...this.metrics, ...full.metrics };
            try {
                systemCore.logSystem(
                    `🗣️ LanguageSystem restaurado: ` +
                    `${this.lexicon.size} palabras, ` +
                    `${this.constructions.size} construcciones, ` +
                    `estadio=${this.development.stage}`
                );
            } catch (_) {}
            return true;
        } catch (err) {
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            return false;
        }
    }

    reset() {
        this.lexicon.clear();
        this.bigrams.clear();
        this.constructions.clear();
        this.pragmatics.clear();
        this.development.clear();
        this.utterances = [];
        this.utteredAt = [];
        this._lastUpdateAt = 0;
        this._lastUtteranceAt = 0;
        this._lastDecayAt = 0;
        this._lastBigramDecayAt = 0;
        this._learningRateMultiplier = 1;
        this._dedupeWindow.clear();
        this._lastDedupeCleanupAt = 0;
        this._sleepStateCache = null;
        this.metrics = {
            totalInputsProcessed: 0,
            totalWordsLearned: 0,
            totalTokensProcessed: 0,
            totalConstructionsLearned: 0,
            totalUtterancesGenerated: 0,
            utteranceAttempts: 0,
            utteranceFailures: 0,
            stageChanges: 0,
            consolidationsApplied: 0,
            groundingsApplied: 0,
            decaysApplied: 0,
            deduplicated: 0,
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
        };
    }

    applyModulation(mod) {
        if (!mod || typeof mod !== 'object') return false;
        if (typeof mod.learningRateMultiplier === 'number') {
            this._learningRateMultiplier = _clampRange(mod.learningRateMultiplier, 0.1, 3, 1);
            return true;
        }
        return false;
    }

    handleSituation(type, intensity) {
        if (intensity >= 1.5 &&
            (type === 'alegria' || type === 'tristeza' || type === 'miedo' || type === 'ira')) {
            const result = this.produce({ intent: 'express_emotion' });
            if (result?.text) {
                try {
                    systemCore.dispatchEvent('language_reactive_utterance', {
                        text: result.text, situation: type, intensity, at: Date.now(),
                    });
                } catch (_) {}
            }
        }
    }

    emergencyProtocol() {
        this._lastUtteranceAt = Date.now();
    }
}

// ============================================================
// EXPORTS
// ============================================================
export { STAGES, STAGE_LABELS, STAGE_ORDER, SPEECH_ACTS };

// ============================================================
// SINGLETON + REGISTRO
// ============================================================
const languageSystemInstance = new LanguageSystem();

queueMicrotask(() => {
    try {
        systemCore.registerModule('language', languageSystemInstance);
    } catch (err) {
        console.error('⚠️ No se pudo registrar language:', err?.message || err);
    }
});

export { languageSystemInstance as language };
export default languageSystemInstance;
