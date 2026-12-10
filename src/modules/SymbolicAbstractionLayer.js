// src/modules/SymbolicAbstractionLayer.js
// V2.1 — SAL con ANTI-CICLO DE REGLAS + COOLDOWN DE APLICACIONES.
//
// CAMBIOS V2.1 (Fixes 5.2.1, 5.2.2):
//   - [FIX 5.2.1] Nuevo método `_wouldCreateCycle(antecedent, consequent)`.
//     Detecta si ya existe una regla en la dirección OPUESTA
//     (`consequent → antecedent`). Si existe, la nueva regla se
//     rechaza. Antes, el minería de _stateLog podía generar pares
//     A→B y B→A si los timestamps se alternaban, creando reglas
//     circulares sin valor semántico.
//     Nuevo contador `metrics.cyclicRulesRejected`.
//   - [FIX 5.2.2] `applyRules()` con cooldown de 30s por regla.
//     Antes, una regla con `confidence > 0.5` se aplicaba en CADA
//     tick, inflando `rulesApplied` a 3119 en 20h sin que aportara
//     nueva información. Ahora `if (Date.now() - rule.lastUsedAt < 30000) continue;`.
//   - [FIX] `metrics.cyclicRulesRejected` reseteado en `reset()`.
//   - [FIX] `getState()` expone `cyclicRulesRejected` y
//     `ruleCooldownMs` (para diagnóstico).
//
// CAMBIOS V2.0 (conservados): DEADLOCK ROTO (P0.1) + deltas de estado + filtros.
// CAMBIOS V1.9 (conservados): embedding 32D + firma sensorial 4D.

import { systemCore } from '../core/SystemCore.js';
import { REASONING_TUNING } from '../config/reasoning-tuning.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// SAL_CFG — Proxy dinámico
// ============================================================
const SAL_CFG = new Proxy(REASONING_TUNING.sal, {
    get(target, key) {
        if (typeof key !== 'string') return target[key];
        return tuning(`sal.${key}`, target[key]);
    },
});

// ============================================================
// EMBEDDING — CONSTANTE COMPARTIDA
// ============================================================
const EMBEDDING_DIM = 32;

// [FIX 5.2.2] Cooldown entre aplicaciones de la misma regla
const RULE_APPLICATION_COOLDOWN_MS = 30000;

// ============================================================
// HELPERS DETERMINISTAS PARA EMBEDDING + FIRMA SENSORIAL
// ============================================================
function _fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h * 0x01000193) >>> 0;
    }
    return h;
}

function _seededRandom(seed) {
    let state = seed >>> 0;
    if (state === 0) state = 0x1a2b3c4d;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0xFFFFFFFF;
    };
}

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

function _buildStableSensorySignature(name) {
    if (!name || typeof name !== 'string') {
        return { temperatura: 0.5, apertura: 0.5, densidad: 0.5, luminosidad: 0.5 };
    }

    const hash = _fnv1a('sig:' + name.toLowerCase());
    const rng = _seededRandom(hash);

    return {
        temperatura: +rng().toFixed(4),
        apertura: +rng().toFixed(4),
        densidad: +rng().toFixed(4),
        luminosidad: +rng().toFixed(4),
    };
}

// ============================================================
// DOMINIOS DEL CHAT — PROHIBIDOS
// ============================================================
const DIALOGUE_DOMAINS = Object.freeze(new Set([
    'user_input', 'user_message', 'dialogue', 'chat', 'response',
    'message', 'llm_response', 'composer_response', 'training', 'thought',
]));

const INTERNAL_DOMAINS = Object.freeze(new Set([
    'observation', 'action', 'memory', 'emotion', 'emotional',
    'internal', 'internal_state', 'concept', 'motor', 'episodic',
    'sequence', 'cwm', 'causal', 'self', 'reflection', 'reflex',
    'user_session',
]));

const STATE_TOKEN_PATTERN = new RegExp(
    '^(cortisol|energia|dopamina|oxigeno|toxicidad|serotonina|noradrenalina|' +
    'gaba|glutamato|acetilcolina|oxitocina|endorfinas|adrenalina|glucosa|' +
    'temperatura|alegria|tristeza|miedo|ira|ansiedad|confianza|carga|atencion|' +
    'insight|curiosidad|fluidez|activacion|estabilidad|motivacion|bienestar|' +
    'fatiga|estres|bloqueo|duda)_' +
    '(alto|alta|medio|media|bajo|baja|normal|activo|activa|subiendo|bajando)$'
);

const DRIVE_TOKEN_PATTERN = /^drive_[a-z]+$/;
const ARISTA_TOKEN_PATTERN = /^arista_[a-z0-9_]+_a_[a-z0-9_]+$/;
const AFECTA_TOKEN_PATTERN = /^afecta_[a-z0-9_]+$/;

const SPECIAL_STATE_TOKENS = Object.freeze(new Set([
    'stakes_en_riesgo', 'contradiccion_activa',
]));

// ============================================================
// LÍMITES DUROS
// ============================================================
const MAX_RULES_HARD = 3000;
const MAX_RELATION_COUNTS = 50000;
const MAX_STATE_LOG = 500;
const STATE_LOG_WINDOW_MS = 120000;
const STATE_LOG_MINE_WINDOW_MS = 60000;
const STATE_LOG_MIN_DELAY_MS = 500;
const STATE_LOG_MAX_DELAY_MS = 15000;
const STATE_LOG_MIN_MATCHES = 3;
const STATE_LOG_MAX_TOKENS_MINED = 15;

const RULE_PRUNE_TRIGGER_RATIO = 1.2;
const RULE_PRUNE_KEEP_RATIO = 0.6;
const RELATION_PRUNE_KEEP = 25000;

const SEQUENCE_DEDUPE_INTERVAL_MS = 3000;
const STATE_LOG_MIN_TOKEN_GAP_MS = 1000;

const DELTA_THRESHOLDS = Object.freeze({
    cortisol: 5, energia: 8, dopamina: 8, oxigeno: 6, toxicidad: 5,
    noradrenalina: 8, serotonina: 6, ansiedad: 6, alegria: 6, miedo: 5,
    tristeza: 5, ira: 5, confianza: 6, carga: 5, atencion: 6,
});

const STOPWORD_TOKENS = new Set([
    'the', 'and', 'for', 'los', 'las', 'una', 'uno', 'unos', 'unas',
    'el', 'la', 'lo', 'un', 'una', 'con', 'del', 'por', 'que', 'sin',
    'sobre', 'bajo', 'entre', 'hacia', 'hasta', 'desde', 'según',
    'durante', 'mediante', 'para', 'como', 'tras', 'ante', 'contra',
    'mas', 'pero', 'sino', 'aunque', 'mientras', 'porque', 'pues',
    'ni', 'y', 'o', 'u', 'e', 'menos', 'muy', 'aqui', 'ahi', 'alli',
    'alla', 'aca', 'asi', 'tan', 'tanto', 'cuanto', 'cuando', 'donde',
    'siempre', 'nunca', 'jamas', 'todavia', 'aun', 'ya', 'luego',
    'despues', 'antes', 'ahora', 'entonces', 'ademas', 'tambien',
    'tampoco', 'solo', 'solamente', 'casi', 'aproximadamente',
    'este', 'esta', 'esto', 'ese', 'esa', 'eso', 'aquel', 'aquella',
    'estos', 'estas', 'esos', 'esas', 'aquellos', 'aquellas',
    'cada', 'otro', 'otra', 'otros', 'otras', 'mismo', 'misma',
    'mismos', 'mismas', 'algun', 'alguna', 'algunos', 'algunas',
    'ningun', 'ninguna', 'ningunos', 'ningunas', 'todo', 'toda',
    'todos', 'todas', 'nada', 'algo', 'alguien', 'nadie', 'quien',
    'quienes', 'cual', 'cuales', 'cuyo', 'cuya', 'yo', 'tu', 'el',
    'ella', 'nosotros', 'vosotros', 'ellos', 'ellas', 'me', 'te', 'se',
    'nos', 'os', 'mi', 'mis', 'tu', 'tus', 'su', 'sus', 'nuestro',
    'nuestra', 'vuestro', 'vuestra', 'ser', 'estar', 'tener', 'hacer',
    'ir', 'venir', 'poder', 'deber', 'querer', 'saber', 'decir', 'ver',
    'dar', 'poner', 'parecer', 'soy', 'eres', 'es', 'somos', 'sois',
    'son', 'era', 'eran', 'estoy', 'estas', 'esta', 'estamos', 'estais',
    'estan', 'tengo', 'tienes', 'tiene', 'tenemos', 'teneis', 'tienen',
    'hago', 'haces', 'hace', 'hacemos', 'haceis', 'hacen', 'voy', 'vas',
    'va', 'vamos', 'vais', 'van', 'sea', 'sean', 'fuera', 'fueron',
    'haber', 'habia', 'auto', 'state', 'event', 'system', 'internal',
    'external', 'situation', 'normal', 'default', 'unknown', 'generic',
    'with', 'from', 'this', 'that', 'these', 'those', 'some', 'any',
    'all', 'each', 'other', 'such', 'very', 'just', 'only', 'also',
    'even', 'still', 'then', 'than', 'too', 'much', 'many', 'more',
    'most', 'less', 'not', 'no', 'yes', 'can', 'will', 'would', 'could',
    'should', 'have', 'has', 'had', 'been', 'being', 'was', 'were',
    'are', 'is', 'am', 'be', 'do', 'does', 'did', 'done', 'doing',
]);

function _isLikelyStopword(token, observations) {
    if (!token || typeof token !== 'string') return true;
    if (token.length < 4) return true;
    if (/^\d+$/.test(token)) return true;
    if (observations && observations.length > 10) {
        const count = observations.filter(o =>
            typeof o.content === 'string' && o.content.toLowerCase().includes(token)
        ).length;
        if (count / observations.length > 0.4) return true;
    }
    return false;
}

// ============================================================
// SYMBOL
// ============================================================
class Symbol {
    constructor({ id, name, definition, sourceDomain = 'unknown' }) {
        this.id = id;
        this.name = name;
        this.definition = definition || '';
        this.strength = 0.3;
        this.grounding = [];
        this.createdAt = Date.now();
        this.lastUsedAt = Date.now();
        this.uses = 0;
        this.contexts = new Set();
        this.relatedIds = new Set();
        this.contradictedBy = new Set();
        this._lastReinforcedAt = Date.now();
        this.sourceDomain = sourceDomain;
        this._internalGroundingCount = 0;

        this.embedding = _buildStableEmbedding(name);
        this.sensorySignature = _buildStableSensorySignature(name);
    }

    getSensoryProfile() {
        const sig = this.sensorySignature || {
            temperatura: 0.5, apertura: 0.5, densidad: 0.5, luminosidad: 0.5,
        };
        let dominant = 'temperatura';
        let dominantIntensity = 0;
        for (const [k, v] of Object.entries(sig)) {
            const intensity = Math.abs(v - 0.5);
            if (intensity > dominantIntensity) {
                dominantIntensity = intensity;
                dominant = k;
            }
        }
        return {
            signature: { ...sig },
            dominant,
            intensity: +dominantIntensity.toFixed(3),
            isNeutral: dominantIntensity < 0.05,
        };
    }

    reinforce(amount = 0.05, context = null) {
        this.strength = Math.min(1.0, this.strength + amount);
        this.uses++;
        this.lastUsedAt = Date.now();
        this._lastReinforcedAt = Date.now();
        if (context) this.contexts.add(context);
    }

    addGrounding(entry) {
        const key = `${entry.type}:${entry.ref}`;
        if (this.grounding.some(g => `${g.type}:${g.ref}` === key)) return false;
        this.grounding.push({ ...entry, at: entry.at || Date.now() });
        if (this.grounding.length > SAL_CFG.maxGroundingPerSymbol) {
            this.grounding.shift();
        }
        if (INTERNAL_DOMAINS.has(entry.type)) this._internalGroundingCount++;
        return true;
    }

    link(symbolId) {
        if (!symbolId || symbolId === this.id) return;
        this.relatedIds.add(symbolId);
    }

    contradict(symbolId) {
        if (!symbolId || symbolId === this.id) return;
        this.contradictedBy.add(symbolId);
        this.strength *= (1 - SAL_CFG.contradictionPenalty);
    }

    decay(dt) {
        const sinceReinforced = (Date.now() - this._lastReinforcedAt) / 3600000;
        if (sinceReinforced > 6) {
            this.strength = Math.max(0, this.strength * Math.pow(1 - SAL_CFG.symbolDecayRate, dt));
        }
    }

    get isDead() { return this.strength < SAL_CFG.symbolDecayThreshold; }

    get isInternalVocabulary() {
        if (INTERNAL_DOMAINS.has(this.sourceDomain)) return true;
        if (this._internalGroundingCount >= 2) return true;
        if (this.grounding.length >= 3 && this._internalGroundingCount >= 1) return true;
        return false;
    }

    toJSON() {
        return {
            id: this.id, name: this.name, definition: this.definition,
            strength: +this.strength.toFixed(4), uses: this.uses,
            grounding: this.grounding.slice(-5),
            groundingCount: this.grounding.length,
            internalGroundingCount: this._internalGroundingCount,
            sourceDomain: this.sourceDomain,
            isInternalVocabulary: this.isInternalVocabulary,
            contexts: [...this.contexts].slice(0, 5),
            relatedCount: this.relatedIds.size,
            ageHours: +((Date.now() - this.createdAt) / 3600000).toFixed(2),
            lastUsedAt: this.lastUsedAt,
            sensorySignature: { ...this.sensorySignature },
        };
    }

    toPersistence() {
        return {
            id: this.id, name: this.name, definition: this.definition,
            strength: this.strength, uses: this.uses,
            grounding: this.grounding.slice(-SAL_CFG.maxGroundingPerSymbol),
            contexts: [...this.contexts].slice(0, 20),
            relatedIds: [...this.relatedIds].slice(0, 20),
            contradictedBy: [...this.contradictedBy].slice(0, 20),
            createdAt: this.createdAt, lastUsedAt: this.lastUsedAt,
            _lastReinforcedAt: this._lastReinforcedAt,
            sourceDomain: this.sourceDomain,
            _internalGroundingCount: this._internalGroundingCount,
        };
    }

    static fromPersistence(data) {
        if (!data || !data.id) return null;
        const s = new Symbol({
            id: data.id, name: data.name, definition: data.definition,
            sourceDomain: data.sourceDomain || 'unknown',
        });
        s.strength = data.strength ?? 0.3;
        s.uses = data.uses ?? 0;
        s.grounding = data.grounding || [];
        s.contexts = new Set(data.contexts || []);
        s.relatedIds = new Set(data.relatedIds || []);
        s.contradictedBy = new Set(data.contradictedBy || []);
        s.createdAt = data.createdAt || Date.now();
        s.lastUsedAt = data.lastUsedAt || Date.now();
        s._lastReinforcedAt = data._lastReinforcedAt || Date.now();
        s._internalGroundingCount = data._internalGroundingCount || 0;
        return s;
    }
}

// ============================================================
// RULE
// ============================================================
class Rule {
    constructor({ id, antecedent, consequent, context = null, sourceDomain = 'unknown' }) {
        this.id = id;
        this.antecedent = antecedent;
        this.consequent = consequent;
        this.context = context;
        this.confidence = 0.4;
        this.evidence = [];
        this.counterexamples = [];
        this.createdAt = Date.now();
        this.lastUsedAt = 0;
        this.uses = 0;
        this._lastReinforcedAt = Date.now();
        this._tested = false;
        this.sourceDomain = sourceDomain;
    }

    reinforce(evidence) {
        this.evidence.push({ ...evidence, at: Date.now() });
        if (this.evidence.length > SAL_CFG.maxEvidencePerRule) this.evidence.shift();
        this._recomputeConfidence();
        this._lastReinforcedAt = Date.now();
    }

    contradict(counterexample) {
        this.counterexamples.push({ ...counterexample, at: Date.now() });
        if (this.counterexamples.length > SAL_CFG.maxCounterexamplesPerRule) {
            this.counterexamples.shift();
        }
        this._recomputeConfidence();
    }

    _recomputeConfidence() {
        const pos = this.evidence.length;
        const neg = this.counterexamples.length;
        const total = pos + neg;
        if (total === 0) { this.confidence = 0.3; return; }
        this.confidence = (pos + 1) / (total + 2);
    }

    use() {
        this.uses++;
        this.lastUsedAt = Date.now();
    }

    decay(dt) {
        const sinceReinforced = (Date.now() - this._lastReinforcedAt) / 3600000;
        if (sinceReinforced > 12 && this.uses < 3) {
            this.confidence = Math.max(0, this.confidence - SAL_CFG.ruleDecayRate * dt);
        }
    }

    get isDead() {
        return this.confidence < SAL_CFG.ruleDecayThreshold && this.uses === 0;
    }

    matches(facts) {
        if (!Array.isArray(facts)) return false;
        const ant = this.antecedent;
        if (Array.isArray(ant)) {
            return ant.every(a => facts.includes(a));
        }
        return facts.includes(ant);
    }

    toJSON() {
        return {
            id: this.id, antecedent: this.antecedent, consequent: this.consequent,
            context: this.context,
            confidence: +this.confidence.toFixed(4),
            evidenceCount: this.evidence.length,
            counterexampleCount: this.counterexamples.length,
            uses: this.uses, sourceDomain: this.sourceDomain,
            ageHours: +((Date.now() - this.createdAt) / 3600000).toFixed(2),
            lastUsedAt: this.lastUsedAt || null,
        };
    }

    toPersistence() {
        return {
            id: this.id, antecedent: this.antecedent, consequent: this.consequent,
            context: this.context, confidence: this.confidence,
            evidence: this.evidence.slice(-SAL_CFG.maxEvidencePerRule),
            counterexamples: this.counterexamples.slice(-SAL_CFG.maxCounterexamplesPerRule),
            createdAt: this.createdAt, lastUsedAt: this.lastUsedAt,
            uses: this.uses, _lastReinforcedAt: this._lastReinforcedAt,
            _tested: this._tested, sourceDomain: this.sourceDomain,
        };
    }

    static fromPersistence(data) {
        if (!data || !data.id) return null;
        const r = new Rule({
            id: data.id, antecedent: data.antecedent, consequent: data.consequent,
            context: data.context, sourceDomain: data.sourceDomain || 'unknown',
        });
        r.confidence = data.confidence ?? 0.4;
        r.evidence = data.evidence || [];
        r.counterexamples = data.counterexamples || [];
        r.createdAt = data.createdAt || Date.now();
        r.lastUsedAt = data.lastUsedAt || 0;
        r.uses = data.uses || 0;
        r._lastReinforcedAt = data._lastReinforcedAt || Date.now();
        r._tested = data._tested || false;
        return r;
    }
}

// ============================================================
// SYMBOLIC ABSTRACTION LAYER V2.1
// ============================================================
export class SymbolicAbstractionLayer {
    constructor() {
        this.symbols = new Map();
        this.byName = new Map();
        this.rules = new Map();
        this.rulesByAntecedent = new Map();

        this._observations = [];
        this._maxObservations = 2000;

        this._sequence = [];
        this._maxSequence = 20;

        this._relationCounts = new Map();

        this._stateLog = [];
        this._lastStateSnapshotAt = 0;

        this._previousFactSet = new Set();
        this._currentFactSet = new Set();
        this._callCounter = 0;

        this._previousValues = {};

        this._lastFactsSignature = '';
        this._lastSequencePushAt = 0;
        this._minSequenceIntervalMs = SEQUENCE_DEDUPE_INTERVAL_MS;

        this._lastMineAt = 0;
        this._lastRefreshAt = 0;
        this._lastDecayAt = 0;
        this._lastPersistAt = 0;
        this._lastSelfApplyAt = 0;
        this._lastSelfApplyLogAt = 0;
        this._lastRulePruneAt = 0;
        this._lastRelationPruneAt = 0;

        this.metrics = {
            observationsProcessed: 0,
            symbolsCreated: 0,
            symbolsPruned: 0,
            symbolsMerged: 0,
            rulesCreated: 0,
            rulesPruned: 0,
            rulesApplied: 0,
            symbolsReinforced: 0,
            fromMemory: 0,
            fromAction: 0,
            fromConcept: 0,
            fromSequence: 0,
            stopwordsFiltered: 0,
            selfRuleApplications: 0,
            selfRuleApplicationsApplied: 0,
            factsGeneratedTotal: 0,
            factsGeneratedLastCycle: 0,
            cwmFactsGenerated: 0,
            dialoguesRejected: 0,
            dialogueTokensFiltered: 0,
            rulesPrunedAggressive: 0,
            relationCountsPruned: 0,
            stateTokensObserved: 0,
            stateTokensReinforced: 0,
            stateSequencesPushed: 0,
            stateLogMinedRules: 0,
            applyRulesCalls: 0,
            applyRulesConsequencesTotal: 0,
            applyRulesLazyRegistrations: 0,
            stateSequencesSkippedDuplicates: 0,
            tautologicalRulesRejected: 0,
            sequencePushFilteredSameCall: 0,
            stateLogPushSkippedDuplicates: 0,
            stateLogEnters: 0,
            stateLogExits: 0,
            stateLogSkippedNoTransition: 0,
            stateLogTautologiesRejected: 0,
            sensorySignaturesBuilt: 0,
            deltaFactsGenerated: 0,
            stateSequencesObservedForce: 0,
            // [FIX 5.2.1] Reglas rechazadas por crear ciclo
            cyclicRulesRejected: 0,
            // [FIX 5.2.2] Consecuencias bloqueadas por cooldown
            consequencesBlockedByCooldown: 0,
        };

        this._selfRuleApplicationHistory = [];
        this._maxSelfRuleApplicationHistory = 100;

        this.config = {};
        this._initialized = false;
    }

    async initialize(characterConfig = {}) {
        this.config = characterConfig || {};
        await this._restoreFromDatabase();
        this._initialized = true;

        this._purgeDialogueRules();
        this._pruneExcessRules(true);

        systemCore.logSystem(
            `🧩 SAL V2.1 inicializado — ${this.symbols.size} símbolos, ${this.rules.size} reglas ` +
            `(anti-ciclo + cooldown=${RULE_APPLICATION_COOLDOWN_MS / 1000}s)`
        );
    }

    async _restoreFromDatabase() {
        const db = systemCore.database;
        if (!db?.isInitialized) return;
        if (typeof db.db?.all !== 'function') return;

        try {
            const symbolRows = await db.db.all(
                `SELECT symbol_id, name, definition, strength, grounding, created_at, last_used_at
                 FROM razonamiento_simbolos
                 ORDER BY strength DESC LIMIT ?`,
                [SAL_CFG.maxSymbols]
            ).catch(() => []);

            for (const row of symbolRows) {
                let grounding = [];
                try { grounding = row.grounding ? JSON.parse(row.grounding) : []; } catch (_) {}
                const symbol = new Symbol({
                    id: row.symbol_id, name: row.name, definition: row.definition,
                });
                this.metrics.sensorySignaturesBuilt++;

                symbol.strength = row.strength ?? 0.3;
                symbol.grounding = grounding;
                symbol.createdAt = row.created_at || Date.now();
                symbol.lastUsedAt = row.last_used_at || Date.now();
                symbol._internalGroundingCount = grounding.filter(g =>
                    INTERNAL_DOMAINS.has(g.type)
                ).length;
                this.symbols.set(symbol.id, symbol);
                this.byName.set(symbol.name, symbol.id);
            }

            const ruleRows = await db.db.all(
                `SELECT rule_id, antecedent, consequent, confidence, evidence, counterexamples,
                        created_at, last_used_at
                 FROM razonamiento_reglas
                 WHERE confidence >= ?
                 ORDER BY confidence DESC LIMIT ?`,
                [SAL_CFG.minRuleConfidence, MAX_RULES_HARD]
            ).catch(() => []);

            for (const row of ruleRows) {
                let antecedent, consequent, evidence = [], counterexamples = [];
                try { antecedent = JSON.parse(row.antecedent); } catch (_) { antecedent = row.antecedent; }
                try { consequent = JSON.parse(row.consequent); } catch (_) { consequent = row.consequent; }
                try { evidence = row.evidence ? JSON.parse(row.evidence) : []; } catch (_) {}
                try { counterexamples = row.counterexamples ? JSON.parse(row.counterexamples) : []; } catch (_) {}

                if (this._isTautology(antecedent, consequent)) {
                    this.metrics.tautologicalRulesRejected++;
                    continue;
                }
                if (this._hasOverlap(antecedent, consequent)) {
                    this.metrics.stateLogTautologiesRejected++;
                    continue;
                }
                if (this._wouldCreateCycle(antecedent, consequent)) {
                    this.metrics.cyclicRulesRejected++;
                    continue;
                }

                const rule = new Rule({
                    id: row.rule_id, antecedent, consequent,
                });
                rule.confidence = row.confidence ?? 0.5;
                rule.evidence = evidence;
                rule.counterexamples = counterexamples;
                rule.createdAt = row.created_at || Date.now();
                rule.lastUsedAt = row.last_used_at || 0;
                this.rules.set(rule.id, rule);
                this._indexRule(rule);
            }

            if (this.symbols.size > 0 || this.rules.size > 0) {
                systemCore.logSystem(
                    `💾 SAL restaurado: ${this.symbols.size} símbolos, ${this.rules.size} reglas ` +
                    `(${this.metrics.tautologicalRulesRejected} tautológicas, ` +
                    `${this.metrics.cyclicRulesRejected} cíclicas rechazadas, ` +
                    `${this.metrics.sensorySignaturesBuilt} firmas sensoriales)`
                );
            }
        } catch (err) {
            systemCore.logSystem(`Error restaurando SAL: ${err.message}`, 'warning');
        }
    }

    // ============================================================
    // DETECCIÓN DE TAUTOLOGÍA
    // ============================================================
    _isTautology(antecedent, consequent) {
        if (antecedent === consequent) return true;
        if (typeof antecedent === 'string' && typeof consequent === 'string') {
            return antecedent.toLowerCase() === consequent.toLowerCase();
        }
        if (Array.isArray(antecedent) && Array.isArray(consequent)) {
            if (antecedent.length !== consequent.length) return false;
            const aSorted = antecedent.map(x => String(x).toLowerCase()).sort();
            const cSorted = consequent.map(x => String(x).toLowerCase()).sort();
            return aSorted.every((v, i) => v === cSorted[i]);
        }
        return false;
    }

    _hasOverlap(antecedent, consequent) {
        const aTokens = Array.isArray(antecedent) ? antecedent : [antecedent];
        const cTokens = Array.isArray(consequent) ? consequent : [consequent];
        const aSet = new Set(aTokens.map(t => String(t).toLowerCase()));
        for (const c of cTokens) {
            if (aSet.has(String(c).toLowerCase())) return true;
        }
        return false;
    }

    // ============================================================
    // [FIX 5.2.1] DETECCIÓN DE CICLO
    // ============================================================
    /**
     * Detecta si crear `antecedent → consequent` generaría un ciclo
     * inmediato: ya existe `consequent → antecedent`.
     *
     * Antes: `_mineFromStateLog` podía emitir ambos pares si los
     * timestamps se alternaban (A antes de B, luego B antes de A).
     * Cada uno pasaba los filtros de tautología y overlap, y ambos
     * quedaban registrados. Resultado: `rules.size` inflado con
     * pares contradictorios sin valor semántico.
     */
    _wouldCreateCycle(antecedent, consequent) {
        const a = this._ruleKey(antecedent);
        const c = this._ruleKey(consequent);
        const existing = this._findRule(consequent, antecedent);
        return !!existing;
    }

    _purgeDialogueRules() {
        const toRemove = [];

        for (const [id, rule] of this.rules) {
            const antOk = this._ruleTermIsInternal(rule.antecedent);
            const consOk = this._ruleTermIsInternal(rule.consequent);

            if (!antOk || !consOk) {
                toRemove.push(id);
            } else if (this._isTautology(rule.antecedent, rule.consequent)) {
                toRemove.push(id);
                this.metrics.tautologicalRulesRejected++;
            } else if (this._hasOverlap(rule.antecedent, rule.consequent)) {
                toRemove.push(id);
                this.metrics.stateLogTautologiesRejected++;
            } else if (this._wouldCreateCycle(rule.antecedent, rule.consequent)) {
                toRemove.push(id);
                this.metrics.cyclicRulesRejected++;
            }
        }

        for (const id of toRemove) {
            const rule = this.rules.get(id);
            if (rule) {
                const key = this._ruleKey(rule.antecedent);
                const set = this.rulesByAntecedent.get(key);
                if (set) set.delete(id);
            }
            this.rules.delete(id);
            this.metrics.rulesPruned++;
            this.metrics.rulesPrunedAggressive++;
        }

        if (toRemove.length > 0) {
            systemCore.logSystem(
                `🧹 SAL: purgadas ${toRemove.length} reglas (diálogo/tautológicas/cíclicas)`,
                'system'
            );
        }

        return toRemove.length;
    }

    _ruleTermIsInternal(term) {
        const terms = Array.isArray(term) ? term : [term];
        for (const t of terms) {
            const symbol = this._findSymbolByName(t);
            if (symbol) {
                if (symbol.isInternalVocabulary) return true;
            } else {
                if (this._looksLikeDialogueToken(t)) return false;
                if (this._looksLikeStateToken(t)) return true;
            }
        }
        return true;
    }

    _looksLikeStateToken(token) {
        if (!token || typeof token !== 'string') return false;
        const t = token.toLowerCase();
        if (STATE_TOKEN_PATTERN.test(t)) return true;
        if (DRIVE_TOKEN_PATTERN.test(t)) return true;
        if (ARISTA_TOKEN_PATTERN.test(t)) return true;
        if (AFECTA_TOKEN_PATTERN.test(t)) return true;
        if (SPECIAL_STATE_TOKENS.has(t)) return true;
        return false;
    }

    _extractFieldFromStateToken(token) {
        if (!token || typeof token !== 'string') return null;
        const m = token.match(
            /^([a-z]+)_(alto|alta|medio|media|bajo|baja|normal|activo|activa|subiendo|bajando)$/
        );
        return m ? m[1] : null;
    }

    _looksLikeDialogueToken(t) {
        if (!t || typeof t !== 'string') return true;
        const s = t.toLowerCase();
        if (this._looksLikeStateToken(s)) return false;
        if (s.length < 4) return true;
        const chatWords = ['code', 'function', 'error', 'stack', 'user', 'query',
                          'response', 'request', 'server', 'client', 'api',
                          'json', 'http', 'regex', 'sql', 'html', 'css',
                          'javascript', 'python', 'node', 'npm', 'git',
                          'repo', 'commit', 'branch', 'merge', 'pull',
                          'aether', 'comillas', 'codigo', 'endpoint',
                          'payload', 'buffer', 'stream', 'cache'];
        if (chatWords.includes(s)) return true;
        if (/^[a-z]+_[a-z]+$/.test(s)) return true;
        return false;
    }

    observeStateToken(token, opts = {}) {
        if (!token || typeof token !== 'string') return null;
        const clean = this._normalizeName(token);
        if (!clean) return null;
        if (!this._looksLikeStateToken(clean)) return null;

        const existing = this._findSymbolByName(clean);
        if (existing) {
            existing.reinforce(0.03, 'internal_state');
            existing.addGrounding({
                type: 'internal',
                ref: `state:${opts.variable || clean}`,
                at: Date.now(),
            });
            this.metrics.stateTokensReinforced++;
            return existing;
        }

        const sym = this.registerSymbol(clean, {
            definition: `Token de estado interno: ${clean}`,
            grounding: {
                type: 'internal',
                ref: `state:${opts.variable || clean}`,
                at: Date.now(),
            },
            sourceDomain: 'internal',
        });

        if (sym) {
            this.metrics.stateTokensObserved++;
        }
        return sym;
    }

    _observeStateSequence(facts) {
        if (!Array.isArray(facts) || facts.length === 0) return;

        const now = Date.now();
        this._callCounter++;
        const callId = this._callCounter;

        const currentSet = new Set();
        for (const fact of facts) {
            if (!this._looksLikeStateToken(fact)) continue;
            const clean = String(fact).toLowerCase();
            currentSet.add(clean);
        }

        if (currentSet.size === 0) return;

        const enteredFacts = [];
        const exitedFacts = [];

        for (const fact of currentSet) {
            if (!this._previousFactSet.has(fact)) enteredFacts.push(fact);
        }
        for (const fact of this._previousFactSet) {
            if (!currentSet.has(fact)) exitedFacts.push(fact);
        }

        if (enteredFacts.length === 0 && exitedFacts.length === 0) {
            this.metrics.stateLogSkippedNoTransition++;
            return;
        }

        const symbolIds = [];

        for (const fact of enteredFacts) {
            const sym = this.observeStateToken(fact, { variable: fact });
            if (sym) symbolIds.push(sym.id);

            this._stateLog.push({
                token: fact, at: now, callId, kind: 'enter',
            });
            this.metrics.stateLogEnters++;
        }

        for (const fact of exitedFacts) {
            this._stateLog.push({
                token: fact, at: now, callId, kind: 'exit',
            });
            this.metrics.stateLogExits++;
        }

        if (symbolIds.length >= 2) {
            this._sequence.push({
                symbolIds, type: 'internal_state', at: now, callId,
            });
            if (this._sequence.length > this._maxSequence) {
                this._sequence.shift();
            }
            this.metrics.stateSequencesPushed++;
        }

        this._previousFactSet = currentSet;
        this._currentFactSet = currentSet;

        const signatureParts = [...currentSet].sort();
        this._lastFactsSignature = signatureParts.join('|');
        this._lastSequencePushAt = now;

        if (this._stateLog.length > MAX_STATE_LOG) {
            const cutoff = now - STATE_LOG_WINDOW_MS;
            this._stateLog = this._stateLog
                .filter(e => e.at >= cutoff)
                .slice(-MAX_STATE_LOG);
        }
    }

    async abstract(experience) {
        if (!experience) return { symbols: [], relations: [], candidates: [] };

        const expType = experience.type || experience.tipo || 'unknown';

        if (DIALOGUE_DOMAINS.has(expType)) {
            this.metrics.dialoguesRejected++;
            return { symbols: [], relations: [], candidates: [] };
        }

        this.metrics.observationsProcessed++;

        const { symbols, relations, candidates } = this._extract(experience, expType);

        this._observations.push({
            type: expType,
            content: experience.content || '',
            symbols: symbols.map(s => s.id),
            relations,
            at: Date.now(),
        });
        if (this._observations.length > this._maxObservations) {
            this._observations.shift();
        }

        if (symbols.length > 0) {
            this._sequence.push({
                symbolIds: symbols.map(s => s.id),
                type: expType,
                at: Date.now(),
                callId: this._callCounter,
            });
            if (this._sequence.length > this._maxSequence) {
                this._sequence.shift();
            }
        }

        return { symbols, relations, candidates };
    }

    _extract(experience, expType) {
        const content = this._stringify(experience.content || experience.contenido || '');
        const tokens = this._tokenize(content);
        const symbols = [];
        const relations = [];
        const candidates = [];

        for (const token of tokens) {
            const existing = this._findSymbolByName(token);
            if (existing) {
                existing.reinforce(0.03, expType);
                existing.addGrounding({
                    type: expType,
                    ref: experience.ref || experience.id || content.substring(0, 80),
                    at: Date.now(),
                });
                symbols.push(existing);
                this.metrics.symbolsReinforced++;
            }
        }

        for (const token of tokens) {
            if (this._findSymbolByName(token)) continue;
            if (this._isStopword(token)) {
                this.metrics.stopwordsFiltered++;
                continue;
            }
            if (token.length < 4) continue;

            const occurrences = this._countTokenOccurrences(token);
            if (occurrences >= SAL_CFG.minOccurrencesForSymbol) {
                candidates.push({ token, occurrences });
            }
        }

        if (symbols.length >= 2) {
            for (let i = 0; i < symbols.length; i++) {
                for (let j = i + 1; j < symbols.length; j++) {
                    const a = symbols[i];
                    const b = symbols[j];
                    const rel = this._inferRelation(expType, a, b);
                    if (rel) {
                        relations.push(rel);
                        this._registerRelation(a, rel.type, b);
                        a.link(b.id);
                        b.link(a.id);
                    }
                }
            }
        }

        return { symbols, relations, candidates };
    }

    _stringify(v) {
        if (typeof v === 'string') return v;
        if (v === null || v === undefined) return '';
        try { return JSON.stringify(v); } catch (_) { return String(v); }
    }

    _tokenize(text) {
        if (!text || typeof text !== 'string') return [];
        return text.toLowerCase().split(/[^a-záéíóúñü0-9]+/).filter(t => t.length >= 3);
    }

    _isStopword(token) {
        if (!token || typeof token !== 'string') return true;
        if (this._looksLikeStateToken(token)) return false;
        if (STOPWORD_TOKENS.has(token)) return true;
        if (/^\d+$/.test(token)) return true;
        if (this._looksLikeDialogueToken(token)) {
            this.metrics.dialogueTokensFiltered++;
            return true;
        }
        if (token.length === 4 && _isLikelyStopword(token, this._observations)) {
            return true;
        }
        return false;
    }

    _countTokenOccurrences(token) {
        let n = 0;
        for (let i = this._observations.length - 1; i >= 0; i--) {
            const o = this._observations[i];
            if (typeof o.content === 'string' && o.content.toLowerCase().includes(token)) {
                n++;
                if (n >= SAL_CFG.minOccurrencesForSymbol * 2) return n;
            }
        }
        return n;
    }

    _inferRelation(expType, symA, symB) {
        if (expType === 'action' || expType === 'motor') {
            return { from: symA.id, to: symB.id, type: 'funcional_co_ocurrencia' };
        }
        if (expType === 'emotion' || expType === 'emotional') {
            return { from: symA.id, to: symB.id, type: 'emocional_co_ocurrencia' };
        }
        if (expType === 'memory' || expType === 'episodic') {
            return { from: symA.id, to: symB.id, type: 'episodica_co_ocurrencia' };
        }
        if (expType === 'internal_state') {
            return { from: symA.id, to: symB.id, type: 'estado_co_ocurrencia' };
        }
        return { from: symA.id, to: symB.id, type: 'temporal_co_ocurrencia' };
    }

    _registerRelation(a, type, b) {
        const key = `${a.id}|${type}|${b.id}`;
        this._relationCounts.set(key, (this._relationCounts.get(key) || 0) + 1);
    }

    registerSymbol(name, { definition = null, grounding = null, sourceDomain = 'internal' } = {}) {
        if (!name) return null;
        const cleanName = this._normalizeName(name);
        if (!cleanName) return null;

        if (this._isStopword(cleanName) && !this._looksLikeStateToken(cleanName)) {
            this.metrics.stopwordsFiltered++;
            return null;
        }

        const existing = this._findSymbolByName(cleanName);
        if (existing) {
            if (grounding) existing.addGrounding(grounding);
            return existing;
        }

        const id = `sym_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const symbol = new Symbol({
            id, name: cleanName,
            definition: definition || `Símbolo emergente "${cleanName}"`,
            sourceDomain,
        });
        this.metrics.sensorySignaturesBuilt++;

        if (grounding) symbol.addGrounding(grounding);

        this.symbols.set(id, symbol);
        this.byName.set(cleanName, id);
        this.metrics.symbolsCreated++;

        systemCore.dispatchEvent('symbol_emerged', {
            id, name: cleanName, definition, sourceDomain,
        });

        return symbol;
    }

    _normalizeName(name) {
        if (typeof name !== 'string') return null;
        const clean = name.toLowerCase().trim().slice(0, 40);
        return clean.length >= 3 ? clean : null;
    }

    findSymbol(name) {
        return this._findSymbolByName(this._normalizeName(name));
    }

    findSymbolById(id) {
        return this.symbols.get(id) || null;
    }

    _findSymbolByName(name) {
        if (!name) return null;
        const clean = this._normalizeName(name);
        if (!clean) return null;
        const id = this.byName.get(clean);
        return id ? this.symbols.get(id) : null;
    }

    mineRules() {
        const now = Date.now();
        if (now - this._lastMineAt < SAL_CFG.ruleMineIntervalMs) return [];
        this._lastMineAt = now;

        const newRules = [];

        if (this._sequence.length >= 2) {
            const pairCounts = new Map();
            for (let i = 0; i < this._sequence.length - 1; i++) {
                const a = this._sequence[i];
                const b = this._sequence[i + 1];

                if (DIALOGUE_DOMAINS.has(a.type) || DIALOGUE_DOMAINS.has(b.type)) continue;
                if (now - b.at > 300000) continue;

                if (a.callId !== undefined && b.callId !== undefined && a.callId === b.callId) {
                    this.metrics.sequencePushFilteredSameCall++;
                    continue;
                }

                for (const symA of a.symbolIds) {
                    for (const symB of b.symbolIds) {
                        if (symA === symB) continue;
                        const key = `${symA}→${symB}`;
                        pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
                    }
                }
            }

            for (const [key, count] of pairCounts) {
                if (count < SAL_CFG.minOccurrencesForRule) continue;
                const [antId, consId] = key.split('→');
                if (antId === consId) continue;
                const antSym = this.symbols.get(antId);
                const consSym = this.symbols.get(consId);
                if (!antSym || !consSym) continue;
                if (antSym.isDead || consSym.isDead) continue;
                if (!antSym.isInternalVocabulary && !consSym.isInternalVocabulary) continue;

                const existingRule = this._findRule(antSym.name, consSym.name);
                if (existingRule) {
                    existingRule.reinforce({
                        type: 'sequence_observation', detail: key,
                    });
                    continue;
                }

                const rule = this._createRule({
                    antecedent: antSym.name, consequent: consSym.name,
                    evidence: { type: 'sequence_mining', count },
                    sourceDomain: 'internal',
                });
                if (rule) newRules.push(rule);
            }
        }

        try {
            const stateRules = this._mineFromStateLog();
            newRules.push(...stateRules);
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(`⚠️ SAL._mineFromStateLog: ${err.message}`, 'warning');
            }
        }

        return newRules;
    }

    _mineFromStateLog() {
        const now = Date.now();
        const windowStart = now - STATE_LOG_MINE_WINDOW_MS;

        const recentEnters = this._stateLog.filter(e =>
            e.kind === 'enter' && e.at >= windowStart
        );
        if (recentEnters.length < STATE_LOG_MIN_MATCHES * 2) return [];

        const byToken = new Map();
        for (const e of recentEnters) {
            if (!byToken.has(e.token)) byToken.set(e.token, []);
            byToken.get(e.token).push(e);
        }

        const tokens = [...byToken.entries()]
            .sort((a, b) => b[1].length - a[1].length)
            .slice(0, STATE_LOG_MAX_TOKENS_MINED)
            .map(([t]) => t);

        const newRules = [];

        for (let i = 0; i < tokens.length; i++) {
            for (let j = 0; j < tokens.length; j++) {
                if (i === j) continue;
                if (tokens[i] === tokens[j]) continue;

                const aField = this._extractFieldFromStateToken(tokens[i]);
                const bField = this._extractFieldFromStateToken(tokens[j]);
                if (aField && bField && aField === bField) continue;

                const aList = byToken.get(tokens[i]);
                const bList = byToken.get(tokens[j]);

                const matches = [];
                for (const a of aList) {
                    for (const b of bList) {
                        if (a.callId !== undefined && b.callId !== undefined &&
                            a.callId === b.callId) {
                            continue;
                        }
                        const delay = b.at - a.at;
                        if (delay >= STATE_LOG_MIN_DELAY_MS && delay <= STATE_LOG_MAX_DELAY_MS) {
                            matches.push({ delay, a, b });
                        }
                    }
                }
                if (matches.length < STATE_LOG_MIN_MATCHES) continue;

                const antSym = this._findSymbolByName(tokens[i]);
                const consSym = this._findSymbolByName(tokens[j]);
                if (!antSym || !consSym) continue;
                if (antSym.isDead || consSym.isDead) continue;

                const existingRule = this._findRule(antSym.name, consSym.name);
                if (existingRule) {
                    existingRule.reinforce({
                        type: 'state_log_correlation',
                        count: matches.length,
                    });
                    continue;
                }

                const rule = this._createRule({
                    antecedent: antSym.name, consequent: consSym.name,
                    evidence: { type: 'state_log_correlation', count: matches.length },
                    sourceDomain: 'internal',
                });
                if (rule) {
                    newRules.push(rule);
                    this.metrics.stateLogMinedRules++;
                }
            }
        }

        return newRules;
    }

    _findRule(antecedent, consequent) {
        const key = this._ruleKey(antecedent);
        const ids = this.rulesByAntecedent.get(key);
        if (!ids) return null;
        for (const rid of ids) {
            const r = this.rules.get(rid);
            if (!r) continue;
            if (this._sameConsequent(r.consequent, consequent)) return r;
        }
        return null;
    }

    _sameConsequent(a, b) {
        if (a === b) return true;
        if (typeof a === 'string' && typeof b === 'string') {
            return a.toLowerCase() === b.toLowerCase();
        }
        return false;
    }

    _ruleKey(antecedent) {
        if (Array.isArray(antecedent)) return antecedent.slice().sort().join('+');
        return String(antecedent);
    }

    _indexRule(rule) {
        const key = this._ruleKey(rule.antecedent);
        if (!this.rulesByAntecedent.has(key)) {
            this.rulesByAntecedent.set(key, new Set());
        }
        this.rulesByAntecedent.get(key).add(rule.id);
    }

    // ============================================================
    // [FIX 5.2.1] CREATE RULE CON ANTI-CICLO
    // ============================================================
    _createRule({ antecedent, consequent, evidence, sourceDomain = 'unknown' }) {
        if (this._isTautology(antecedent, consequent)) {
            this.metrics.tautologicalRulesRejected++;
            return null;
        }
        if (this._hasOverlap(antecedent, consequent)) {
            this.metrics.stateLogTautologiesRejected++;
            return null;
        }
        // [FIX 5.2.1] Rechazar si crearía ciclo
        if (this._wouldCreateCycle(antecedent, consequent)) {
            this.metrics.cyclicRulesRejected++;
            if (process.env.VERBOSE_LOGS === 'true') {
                const a = Array.isArray(antecedent) ? antecedent.join('+') : antecedent;
                const c = Array.isArray(consequent) ? consequent.join('+') : consequent;
                systemCore.logSystem(
                    `🚫 SAL: regla rechazada por ciclo — ${a}→${c} ` +
                    `(ya existe ${c}→${a})`,
                    'system'
                );
            }
            return null;
        }

        if (this.rules.size >= MAX_RULES_HARD) {
            this._pruneExcessRules(true);
            if (this.rules.size >= MAX_RULES_HARD) return null;
        }

        const id = `rule_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const rule = new Rule({ id, antecedent, consequent, sourceDomain });
        if (evidence) rule.reinforce(evidence);

        if (rule.confidence < SAL_CFG.minRuleConfidence) return null;

        this.rules.set(id, rule);
        this._indexRule(rule);
        this.metrics.rulesCreated++;

        systemCore.dispatchEvent('rule_emerged', {
            id, antecedent, consequent, confidence: rule.confidence, sourceDomain,
        });

        if (process.env.VERBOSE_LOGS === 'true') {
            systemCore.logSystem(`🧩 Regla emergente: ${this._ruleLabel(rule)} (${rule.confidence.toFixed(2)})`);
        }

        return rule;
    }

    _ruleLabel(rule) {
        const a = Array.isArray(rule.antecedent) ? rule.antecedent.join('+') : rule.antecedent;
        const c = Array.isArray(rule.consequent) ? rule.consequent.join('+') : rule.consequent;
        return `${a} → ${c}`;
    }

    _pruneExcessRules(force = false) {
        const now = Date.now();
        if (!force && now - this._lastRulePruneAt < 60000) return 0;
        this._lastRulePruneAt = now;

        const triggerSize = Math.floor(MAX_RULES_HARD * RULE_PRUNE_TRIGGER_RATIO);
        if (!force && this.rules.size < triggerSize) return 0;

        const keepSize = Math.floor(MAX_RULES_HARD * RULE_PRUNE_KEEP_RATIO);

        const scored = [...this.rules.values()].map(r => {
            const ageHours = (now - r.createdAt) / 3600000;
            const recency = Math.exp(-ageHours / 48);
            const score = r.confidence * Math.log2(r.uses + 1) * recency;
            return { rule: r, score };
        });

        scored.sort((a, b) => b.score - a.score);

        const keep = new Set(scored.slice(0, keepSize).map(s => s.rule.id));
        let removed = 0;

        for (const [id, rule] of this.rules) {
            if (keep.has(id)) continue;
            const key = this._ruleKey(rule.antecedent);
            const set = this.rulesByAntecedent.get(key);
            if (set) set.delete(id);
            this.rules.delete(id);
            removed++;
            this.metrics.rulesPruned++;
            this.metrics.rulesPrunedAggressive++;
        }

        if (removed > 0) {
            systemCore.logSystem(
                `🧹 SAL: podadas ${removed} reglas (${this.rules.size} restantes)`,
                'system'
            );
        }

        return removed;
    }

    _pruneRelationCounts(force = false) {
        const now = Date.now();
        if (!force && now - this._lastRelationPruneAt < 120000) return 0;
        this._lastRelationPruneAt = now;

        if (this._relationCounts.size <= MAX_RELATION_COUNTS) return 0;

        const sorted = [...this._relationCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, RELATION_PRUNE_KEEP);

        const removed = this._relationCounts.size - sorted.length;
        this._relationCounts = new Map(sorted);
        this.metrics.relationCountsPruned += removed;

        if (removed > 0) {
            systemCore.logSystem(
                `🧹 SAL: podados ${removed} pares de relación ` +
                `(${this._relationCounts.size} restantes)`,
                'system'
            );
        }

        return removed;
    }

    // ============================================================
    // [FIX 5.2.2] APPLY RULES CON COOLDOWN POR REGLA
    // ============================================================
    /**
     * Aplica reglas que matchean los facts actuales.
     *
     * [FIX 5.2.2] Cada regla tiene cooldown de 30s. Antes, una regla
     * con confidence > 0.5 se aplicaba en cada tick, inflando
     * `rulesApplied` a 3119 en 20h sin información nueva.
     */
    applyRules(facts) {
        if (!Array.isArray(facts) || facts.length === 0) return [];

        this.metrics.applyRulesCalls++;

        for (const fact of facts) {
            if (typeof fact !== 'string') continue;
            if (!this._looksLikeStateToken(fact)) continue;
            if (this._findSymbolByName(fact)) continue;
            this.observeStateToken(fact, { variable: fact });
            this.metrics.applyRulesLazyRegistrations++;
        }

        this._observeStateSequence(facts);

        const consequences = [];
        const seen = new Set();
        const now = Date.now();

        for (const fact of facts) {
            const key = this._ruleKey(fact);
            const ids = this.rulesByAntecedent.get(key);
            if (!ids) continue;
            for (const rid of ids) {
                const rule = this.rules.get(rid);
                if (!rule || rule.confidence < SAL_CFG.minRuleConfidence) continue;
                if (!rule.matches(facts)) continue;
                if (seen.has(rule.id)) continue;

                // [FIX 5.2.2] Cooldown por regla
                if (now - (rule.lastUsedAt || 0) < RULE_APPLICATION_COOLDOWN_MS) {
                    this.metrics.consequencesBlockedByCooldown++;
                    continue;
                }

                seen.add(rule.id);
                rule.use();
                this.metrics.rulesApplied++;

                consequences.push({
                    ruleId: rule.id,
                    antecedent: rule.antecedent,
                    consequent: rule.consequent,
                    confidence: rule.confidence,
                });
            }
        }

        if (consequences.length > 0) {
            this.metrics.applyRulesConsequencesTotal += consequences.length;

            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `🧩 SAL.applyRules: ${consequences.length} consecuencias ` +
                    `(facts=${facts.length}, top: ${this._ruleLabelByParts(
                        consequences[0].antecedent,
                        consequences[0].consequent
                    )})`,
                    'system'
                );
            }
        }

        return consequences.sort((a, b) => b.confidence - a.confidence);
    }

    _ruleLabelByParts(antecedent, consequent) {
        const a = Array.isArray(antecedent) ? antecedent.join('+') : antecedent;
        const c = Array.isArray(consequent) ? consequent.join('+') : consequent;
        return `${a} → ${c}`;
    }

    _selfApplyRules(input) {
        if (!input || typeof input !== 'object') return 0;

        const facts = this._buildFactsFromInput(input);
        this.metrics.factsGeneratedLastCycle = facts.length;
        this.metrics.factsGeneratedTotal += facts.length;

        if (facts.length === 0) return 0;

        this._observeStateSequence(facts);

        if (this.rules.size === 0) return 0;

        let consequences;
        try {
            consequences = this.applyRules(facts);
        } catch (err) {
            return 0;
        }

        if (!Array.isArray(consequences) || consequences.length === 0) return 0;

        this.metrics.selfRuleApplications += consequences.length;
        this.metrics.selfRuleApplicationsApplied += consequences.length;
        this._lastSelfApplyAt = Date.now();

        this._selfRuleApplicationHistory.push({
            at: Date.now(),
            factsCount: facts.length,
            consequencesCount: consequences.length,
            topConsequence: consequences[0]?.consequent || null,
        });
        if (this._selfRuleApplicationHistory.length > this._maxSelfRuleApplicationHistory) {
            this._selfRuleApplicationHistory.shift();
        }

        const now = Date.now();
        if (now - this._lastSelfApplyLogAt > 60000) {
            this._lastSelfApplyLogAt = now;
            systemCore.logSystem(
                `🧩 SAL auto-aplicó ${consequences.length} reglas ` +
                `(facts=${facts.length}, total usos=${this.metrics.rulesApplied})`,
                'system'
            );
        }

        return consequences.length;
    }

    _buildFactsFromInput(input) {
        const facts = [];

        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const mot = input.motivation?.state || input.motivation || {};

        const cortisol = bio.cortisol ?? 20;
        if (cortisol > 55) facts.push('cortisol_alto');
        else if (cortisol > 35) facts.push('cortisol_medio');
        else facts.push('cortisol_bajo');

        const energia = bio.energia ?? 50;
        if (energia > 65) facts.push('energia_alta');
        else if (energia > 35) facts.push('energia_media');
        else facts.push('energia_baja');

        const dopamina = bio.dopamina ?? 50;
        if (dopamina > 60) facts.push('dopamina_alta');
        else if (dopamina > 40) facts.push('dopamina_media');
        else facts.push('dopamina_baja');

        const oxigeno = bio.oxigeno ?? 100;
        if (oxigeno < 55) facts.push('oxigeno_bajo');
        else facts.push('oxigeno_normal');

        const toxicidad = bio.toxicidad ?? 0;
        if (toxicidad > 45) facts.push('toxicidad_alta');
        else if (toxicidad > 25) facts.push('toxicidad_media');

        const serotonina = bio.serotonina ?? 50;
        if (serotonina > 60) facts.push('serotonina_alta');
        else if (serotonina < 35) facts.push('serotonina_baja');

        const alegria = emo.alegria ?? 20;
        if (alegria > 55) facts.push('alegria_alta');
        else if (alegria > 30) facts.push('alegria_media');

        const tristeza = emo.tristeza ?? 10;
        if (tristeza > 55) facts.push('tristeza_alta');
        else if (tristeza > 30) facts.push('tristeza_media');

        const miedo = emo.miedo ?? 5;
        if (miedo > 50) facts.push('miedo_alto');
        else if (miedo > 25) facts.push('miedo_medio');

        const ira = emo.ira ?? 5;
        if (ira > 50) facts.push('ira_alta');
        else if (ira > 25) facts.push('ira_media');

        const ansiedad = emo.ansiedad ?? 20;
        if (ansiedad > 55) facts.push('ansiedad_alta');
        else if (ansiedad > 30) facts.push('ansiedad_media');

        const confianza = emo.confianza ?? 50;
        if (confianza > 60) facts.push('confianza_alta');
        else if (confianza < 35) facts.push('confianza_baja');

        const carga = cog.carga ?? 30;
        if (carga > 60) facts.push('carga_alta');
        else if (carga > 35) facts.push('carga_media');
        else facts.push('carga_baja');

        const atencion = cog.atencion ?? 50;
        if (atencion > 65) facts.push('atencion_alta');
        else if (atencion < 40) facts.push('atencion_baja');

        const insight = cog.insight ?? 0;
        if (insight > 40) facts.push('insight_activo');

        const curiosidad = cog.curiosidad ?? 50;
        if (curiosidad > 60) facts.push('curiosidad_alta');
        else if (curiosidad < 35) facts.push('curiosidad_baja');

        const fluidez = cog.fluidez ?? 50;
        if (fluidez > 60) facts.push('fluidez_alta');
        else if (fluidez < 35) facts.push('fluidez_baja');

        if (mot.impulsoActual) facts.push(`drive_${mot.impulsoActual}`);
        if ((mot.nivelActivacion ?? 0.5) > 0.65) facts.push('activacion_alta');
        else if ((mot.nivelActivacion ?? 0.5) < 0.35) facts.push('activacion_baja');

        const trackDelta = (field, value, upperName, lowerName) => {
            if (typeof value !== 'number' || !Number.isFinite(value)) return;
            const threshold = DELTA_THRESHOLDS[field] ?? 5;
            const prev = this._previousValues[field];
            if (typeof prev === 'number' && Number.isFinite(prev)) {
                const delta = value - prev;
                if (Math.abs(delta) > threshold) {
                    facts.push(delta > 0 ? upperName : lowerName);
                    this.metrics.deltaFactsGenerated++;
                }
            }
            this._previousValues[field] = value;
        };

        trackDelta('cortisol',       bio.cortisol,       'cortisol_subiendo',       'cortisol_bajando');
        trackDelta('energia',        bio.energia,        'energia_subiendo',        'energia_bajando');
        trackDelta('dopamina',       bio.dopamina,       'dopamina_subiendo',       'dopamina_bajando');
        trackDelta('oxigeno',        bio.oxigeno,        'oxigeno_subiendo',        'oxigeno_bajando');
        trackDelta('toxicidad',      bio.toxicidad,      'toxicidad_subiendo',      'toxicidad_bajando');
        trackDelta('noradrenalina',  bio.noradrenalina,  'noradrenalina_subiendo',  'noradrenalina_bajando');
        trackDelta('serotonina',     bio.serotonina,     'serotonina_subiendo',     'serotonina_bajando');
        trackDelta('ansiedad',       emo.ansiedad,       'ansiedad_subiendo',       'ansiedad_bajando');
        trackDelta('alegria',        emo.alegria,        'alegria_subiendo',        'alegria_bajando');
        trackDelta('miedo',          emo.miedo,          'miedo_subiendo',          'miedo_bajando');
        trackDelta('tristeza',       emo.tristeza,       'tristeza_subiendo',       'tristeza_bajando');
        trackDelta('ira',            emo.ira,            'ira_subiendo',            'ira_bajando');
        trackDelta('confianza',      emo.confianza,      'confianza_subiendo',      'confianza_bajando');
        trackDelta('carga',          cog.carga,          'carga_subiendo',          'carga_bajando');
        trackDelta('atencion',       cog.atencion,       'atencion_subiendo',       'atencion_bajando');

        try {
            const cwmFacts = this._convertCWMEdgesToFacts();
            for (const f of cwmFacts) facts.push(f);
            this.metrics.cwmFactsGenerated += cwmFacts.length;
        } catch (_) {}

        return facts;
    }

    _convertCWMEdgesToFacts() {
        const cwm = systemCore.modules.get('CWM');
        if (!cwm) return [];

        const topEdges = cwm.getTopEdges?.(5) || [];
        const facts = [];

        for (const e of topEdges) {
            if (!e.isStrong) continue;
            const cause = String(e.cause).replace(/[^a-z0-9]/gi, '_').toLowerCase();
            const effect = String(e.effect).replace(/[^a-z0-9]/gi, '_').toLowerCase();
            facts.push(`arista_${cause}_a_${effect}`);
            facts.push(`afecta_${effect}`);
        }

        return facts;
    }

    seekCounterexamples(rule) {
        if (!rule) return [];

        const anteName = Array.isArray(rule.antecedent) ? rule.antecedent : [rule.antecedent];
        const consName = Array.isArray(rule.consequent) ? rule.consequent : [rule.consequent];

        const counterexamples = [];

        for (const obs of this._observations) {
            if (DIALOGUE_DOMAINS.has(obs.type)) continue;
            const content = String(obs.content || '').toLowerCase();
            const hasAntecedent = anteName.every(n => content.includes(String(n).toLowerCase()));
            if (!hasAntecedent) continue;
            const hasConsequent = consName.every(n => content.includes(String(n).toLowerCase()));
            if (hasConsequent) continue;

            counterexamples.push({
                observationAt: obs.at,
                content: content.substring(0, 100),
            });

            if (counterexamples.length >= SAL_CFG.maxCounterexamplesPerRule) break;
        }

        return counterexamples;
    }

    activelyTestRules() {
        let tested = 0;
        for (const rule of this.rules.values()) {
            if (rule.confidence > 0.85 || rule.confidence < 0.35) continue;
            if (rule._tested) continue;

            const counterexamples = this.seekCounterexamples(rule);
            for (const ce of counterexamples) {
                rule.contradict(ce);
            }
            rule._tested = true;
            tested++;
        }
        return tested;
    }

    refreshSymbols() {
        const now = Date.now();
        if (now - this._lastRefreshAt < SAL_CFG.symbolRefreshIntervalMs) return;
        this._lastRefreshAt = now;

        const candidates = new Map();
        for (const obs of this._observations.slice(-500)) {
            if (DIALOGUE_DOMAINS.has(obs.type)) continue;
            for (const token of this._tokenize(obs.content)) {
                if (this._isStopword(token)) continue;
                if (token.length < 4) continue;
                if (this._findSymbolByName(token)) continue;
                candidates.set(token, (candidates.get(token) || 0) + 1);
            }
        }

        for (const [token, count] of candidates) {
            if (count < SAL_CFG.minOccurrencesForSymbol) continue;
            this.registerSymbol(token, {
                definition: `Símbolo emergente por recurrencia (${count} observaciones)`,
                sourceDomain: 'internal',
            });
        }

        this._applyDecay();
        this._pruneDeadSymbols();
    }

    _applyDecay() {
        const now = Date.now();
        const dt = (now - (this._lastDecayAt || now)) / 1000;
        if (dt < 60) return;
        this._lastDecayAt = now;

        for (const symbol of this.symbols.values()) {
            symbol.decay(dt);
        }
        for (const rule of this.rules.values()) {
            rule.decay(dt);
        }
    }

    _pruneDeadSymbols() {
        const toRemove = [];
        for (const [id, symbol] of this.symbols) {
            if (symbol.isDead) toRemove.push(id);
        }
        for (const id of toRemove) {
            const symbol = this.symbols.get(id);
            this.byName.delete(symbol.name);
            this.symbols.delete(id);
            this.metrics.symbolsPruned++;
        }

        const ruleRemove = [];
        for (const [id, rule] of this.rules) {
            if (rule.isDead) ruleRemove.push(id);
        }
        for (const id of ruleRemove) {
            const rule = this.rules.get(id);
            if (rule) {
                const key = this._ruleKey(rule.antecedent);
                const set = this.rulesByAntecedent.get(key);
                if (set) set.delete(id);
            }
            this.rules.delete(id);
            this.metrics.rulesPruned++;
        }
    }

    groundingOf(symbolOrName) {
        const symbol = typeof symbolOrName === 'string'
            ? this.findSymbol(symbolOrName)
            : symbolOrName;
        if (!symbol) return [];
        return symbol.grounding.slice();
    }

    onMemoryConsolidated(memory) {
        this.metrics.fromMemory++;
        return this.abstract({
            type: 'memory',
            content: memory.contenido || '',
            ref: memory.id || memory.contenido?.substring(0, 40),
        }).catch(() => null);
    }

    onActionRecorded(action) {
        this.metrics.fromAction++;
        return this.abstract({
            type: 'action',
            content: `${action.category || ''} ${action.description || ''}`,
            ref: action.id,
        }).catch(() => null);
    }

    onConceptObserved(concept, kind) {
        this.metrics.fromConcept++;

        const conceptStr = String(concept).toLowerCase();
        if (this._isStopword(conceptStr) && !this._looksLikeStateToken(conceptStr)) {
            this.metrics.stopwordsFiltered++;
            return;
        }
        if (this._looksLikeDialogueToken(conceptStr)) {
            this.metrics.dialogueTokensFiltered++;
            return;
        }

        const existing = this.findSymbol(concept);
        if (existing) {
            existing.reinforce(0.02, kind);
        } else {
            this.registerSymbol(concept, {
                definition: `Concepto observado en el grafo (${kind})`,
                grounding: { type: 'concept', ref: concept },
                sourceDomain: 'internal',
            });
        }
    }

    update(input, deltaTime) {
        this.mineRules();
        this.refreshSymbols();

        this._pruneExcessRules(false);
        this._pruneRelationCounts(false);

        let facts = [];
        try {
            facts = this._buildFactsFromInput(input);
            this.metrics.factsGeneratedLastCycle = facts.length;
            this.metrics.factsGeneratedTotal += facts.length;

            if (facts.length > 0) {
                this._observeStateSequence(facts);
                this.metrics.stateSequencesObservedForce++;
            }
        } catch (err) {
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem(
                    `⚠️ SAL _buildFactsFromInput/_observeStateSequence: ${err.message}`,
                    'warning'
                );
            }
        }

        if (this.metrics.factsGeneratedTotal > 0 &&
            this.metrics.factsGeneratedTotal % 1000 < facts.length) {
            systemCore.logSystem(
                `🧩 SAL health: ${this.metrics.factsGeneratedTotal} facts totales, ` +
                `stateLog=${this._stateLog.length}, ` +
                `enters=${this.metrics.stateLogEnters}, ` +
                `exits=${this.metrics.stateLogExits}, ` +
                `rules=${this.rules.size}, ` +
                `cyclicRejected=${this.metrics.cyclicRulesRejected}, ` +
                `symbols=${this.symbols.size}`,
                'system'
            );
        }

        if (this.rules.size > 0 && facts.length > 0) {
            try {
                const consequences = this.applyRules(facts);
                if (consequences.length > 0) {
                    this.metrics.selfRuleApplications += consequences.length;
                    this.metrics.selfRuleApplicationsApplied += consequences.length;
                    this._lastSelfApplyAt = Date.now();

                    this._selfRuleApplicationHistory.push({
                        at: Date.now(),
                        factsCount: facts.length,
                        consequencesCount: consequences.length,
                        topConsequence: consequences[0]?.consequent || null,
                    });
                    if (this._selfRuleApplicationHistory.length > this._maxSelfRuleApplicationHistory) {
                        this._selfRuleApplicationHistory.shift();
                    }

                    const now = Date.now();
                    if (now - this._lastSelfApplyLogAt > 60000) {
                        this._lastSelfApplyLogAt = now;
                        systemCore.logSystem(
                            `🧩 SAL update aplicó ${consequences.length} reglas ` +
                            `(facts=${facts.length}, total=${this.metrics.rulesApplied})`,
                            'system'
                        );
                    }
                }
            } catch (err) {
                if (process.env.VERBOSE_LOGS === 'true') {
                    systemCore.logSystem(`⚠️ SAL update applyRules: ${err.message}`, 'warning');
                }
            }
        }

        if (Math.random() < 0.01) {
            this.activelyTestRules();
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {
        this._maybePersist();
    }

    async _maybePersist() {
        const db = systemCore.database;
        if (!db?.isInitialized || typeof db.db?.run !== 'function') return;

        const now = Date.now();
        if (now - (this._lastPersistAt || 0) < 120000) return;
        this._lastPersistAt = now;

        try {
            for (const symbol of this.symbols.values()) {
                if (symbol.uses < 1 && symbol.grounding.length < 2) continue;
                await db.db.run(
                    `INSERT INTO razonamiento_simbolos
                     (symbol_id, name, definition, strength, grounding_count, grounding, created_at, last_used_at, sim_time)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(symbol_id) DO UPDATE SET
                        strength = excluded.strength,
                        grounding_count = excluded.grounding_count,
                        grounding = excluded.grounding,
                        last_used_at = excluded.last_used_at`,
                    [
                        symbol.id, symbol.name, symbol.definition, symbol.strength,
                        symbol.grounding.length,
                        JSON.stringify(symbol.grounding.slice(-SAL_CFG.maxGroundingPerSymbol)),
                        symbol.createdAt, symbol.lastUsedAt, systemCore.systemTime,
                    ]
                );
            }

            for (const rule of this.rules.values()) {
                if (rule.confidence < SAL_CFG.minRuleConfidence) continue;
                await db.db.run(
                    `INSERT INTO razonamiento_reglas
                     (rule_id, antecedent, consequent, confidence, evidence_count,
                      counterexample_count, evidence, counterexamples, created_at, last_used_at, sim_time)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(rule_id) DO UPDATE SET
                        confidence = excluded.confidence,
                        evidence_count = excluded.evidence_count,
                        counterexample_count = excluded.counterexample_count,
                        evidence = excluded.evidence,
                        counterexamples = excluded.counterexamples,
                        last_used_at = excluded.last_used_at`,
                    [
                        rule.id,
                        JSON.stringify(rule.antecedent),
                        JSON.stringify(rule.consequent),
                        rule.confidence, rule.evidence.length, rule.counterexamples.length,
                        JSON.stringify(rule.evidence.slice(-SAL_CFG.maxEvidencePerRule)),
                        JSON.stringify(rule.counterexamples.slice(-SAL_CFG.maxCounterexamplesPerRule)),
                        rule.createdAt, rule.lastUsedAt, systemCore.systemTime,
                    ]
                );
            }
        } catch (_) {}
    }

    getTopSymbols(limit = 10) {
        return [...this.symbols.values()]
            .sort((a, b) => b.strength * Math.log2(b.uses + 1) - a.strength * Math.log2(a.uses + 1))
            .slice(0, limit)
            .map(s => s.toJSON());
    }

    getTopRules(limit = 10) {
        return [...this.rules.values()]
            .filter(r => r.confidence >= SAL_CFG.minRuleConfidence)
            .sort((a, b) => b.confidence - a.confidence)
            .slice(0, limit)
            .map(r => r.toJSON());
    }

    getVocabularyHealth() {
        let internal = 0;
        let total = 0;
        for (const symbol of this.symbols.values()) {
            total++;
            if (symbol.isInternalVocabulary) internal++;
        }
        return {
            totalSymbols: total,
            internalSymbols: internal,
            internalRatio: total > 0 ? +(internal / total).toFixed(3) : 0,
        };
    }

    getStateSystem() {
        const stateSymbols = [];
        for (const sym of this.symbols.values()) {
            if (this._looksLikeStateToken(sym.name)) {
                stateSymbols.push({
                    name: sym.name,
                    strength: +sym.strength.toFixed(3),
                    uses: sym.uses,
                    internalGroundingCount: sym._internalGroundingCount,
                });
            }
        }

        const stateRules = [...this.rules.values()].filter(r => {
            const ant = Array.isArray(r.antecedent) ? r.antecedent.join(',') : r.antecedent;
            const cons = Array.isArray(r.consequent) ? r.consequent.join(',') : r.consequent;
            return this._looksLikeStateToken(ant) || this._looksLikeStateToken(cons);
        });

        const topStateRules = stateRules
            .sort((a, b) => b.confidence - a.confidence)
            .slice(0, 10)
            .map(r => ({
                antecedent: r.antecedent,
                consequent: r.consequent,
                confidence: +r.confidence.toFixed(3),
                uses: r.uses,
                evidenceCount: r.evidence.length,
            }));

        return {
            stateSymbolsCount: stateSymbols.length,
            stateSymbolsSample: stateSymbols.slice(0, 15),
            stateRulesCount: stateRules.length,
            topStateRules,
            stateLogSize: this._stateLog.length,
            stateLogMaxSize: MAX_STATE_LOG,
            lastStateSnapshotAt: this._lastStateSnapshotAt,
            applyRulesCalls: this.metrics.applyRulesCalls,
            applyRulesConsequencesTotal: this.metrics.applyRulesConsequencesTotal,
            lastCycleFacts: this.metrics.factsGeneratedLastCycle,
            lastFactsSignature: this._lastFactsSignature.substring(0, 80),
            currentFactSet: [...this._currentFactSet],
            currentFactSetSize: this._currentFactSet.size,
            previousFactSetSize: this._previousFactSet.size,
            callCounter: this._callCounter,
            stateLogEnters: this.metrics.stateLogEnters,
            stateLogExits: this.metrics.stateLogExits,
            stateLogSkippedNoTransition: this.metrics.stateLogSkippedNoTransition,
            deltaFactsGenerated: this.metrics.deltaFactsGenerated,
            stateSequencesObservedForce: this.metrics.stateSequencesObservedForce,
            // [FIX 5.2.1]
            cyclicRulesRejected: this.metrics.cyclicRulesRejected,
        };
    }

    getNarrative() {
        const symbols = this.symbols.size;
        const rules = [...this.rules.values()].filter(r => r.confidence >= SAL_CFG.minRuleConfidence).length;

        if (symbols === 0) return 'Todavía no he abstraído nada.';
        if (rules === 0) return `He abstraído ${symbols} símbolos, pero no he encontrado reglas todavía.`;

        const parts = [];
        parts.push(`He abstraído ${symbols} símbolos y ${rules} reglas.`);
        if (this.metrics.rulesApplied > 0) {
            parts.push(`He aplicado reglas ${this.metrics.rulesApplied} veces.`);
        } else {
            parts.push(`Todavía no he aplicado ninguna regla.`);
        }
        const stateSystem = this.getStateSystem();
        if (stateSystem.stateSymbolsCount > 0) {
            parts.push(`${stateSystem.stateSymbolsCount} tokens de estado y ${stateSystem.stateRulesCount} reglas de estado.`);
        }
        if (this.metrics.cyclicRulesRejected > 0) {
            parts.push(`He rechazado ${this.metrics.cyclicRulesRejected} reglas cíclicas.`);
        }
        const topRule = this.getTopRules(1)[0];
        if (topRule) {
            parts.push(`Una de ellas: "${topRule.antecedent} → ${topRule.consequent}".`);
        }
        return parts.join(' ');
    }


    // ============================================================
    // [FASE 2] Extraer símbolos del SNN (conocimiento de lenguaje)
    // ============================================================
    async extractSymbolsFromSNN() {
        console.log('[SAL-DEBUG] extractSymbolsFromSNN INICIO');
        // [FIX] Usar la instancia registrada en modules (la misma que el endpoint)
        const salInstance = systemCore.modules.get('SAL') || this;
        console.log('[SAL-DEBUG] Usando instancia:', salInstance === this ? 'this' : 'modules.SAL', 'symbols:', salInstance.symbols?.size);
        const snn = systemCore.snnLanguageModel || systemCore.modules?.get?.('snnLanguageModel');
        if (!snn?.getTransitions) {
            return { extracted: 0, reason: 'SNN no disponible' };
        }

        const transitions = snn.getTransitions();
        const vocab = snn.getVocabulary();
        if (transitions.length === 0) {
            return { extracted: 0, reason: 'sin transiciones' };
        }

        // 1. Construir grafo de co-ocurrencia (solo transiciones frecuentes)
        const graph = new Map();  // word -> Set<word>
        const MIN_COUNT = 2;  // [FIX] Solo transiciones que aparecen ≥2 veces
        for (const t of transitions) {
            if ((t.count || 1) < MIN_COUNT) continue;
            if (!graph.has(t.from)) graph.set(t.from, new Set());
            if (!graph.has(t.to)) graph.set(t.to, new Set());
            graph.get(t.from).add(t.to);
            graph.get(t.to).add(t.from);
        }

        // 2. Detectar clústeres (palabras conectadas)
        const visited = new Set();
        const clusters = [];
        for (const word of graph.keys()) {
            if (visited.has(word)) continue;
            const cluster = [];
            const queue = [word];
            while (queue.length > 0 && cluster.length < 20) {  // [FIX] Máx 20 palabras
                const w = queue.shift();
                if (visited.has(w)) continue;
                visited.add(w);
                cluster.push(w);
                for (const neighbor of graph.get(w) || []) {
                    if (!visited.has(neighbor)) queue.push(neighbor);
                }
            }
            if (cluster.length >= 3) {
                clusters.push(cluster);
            }
        }

        // 3. Crear símbolos para cada clúster (máx 20)
        let extracted = 0;
        for (const cluster of clusters.slice(0, 20)) {
            const name = 'CLUSTER_' + cluster.slice(0, 3).join('_').toUpperCase().replace(/[^A-Z0-9_]/g, '');
            const existing = salInstance.symbols?.get?.(name) || this._symbols?.get?.(name);
            if (existing) continue;

            // [FIX] Usar new Symbol + symbols.set (createSymbol no existe)
            console.log('[SAL-DEBUG] Creando símbolo:', name, 'cluster.length:', cluster.length);
            const symbolId = `sym_${Date.now()}_${Math.random().toString(36).substring(7)}`;
            const symbol = new Symbol({
                id: symbolId,
                name,
                definition: `Clúster de ${cluster.length} palabras: ${cluster.slice(0, 5).join(', ')}`,
                sourceDomain: 'language',
            });
            // Añadir grounding (palabras del clúster)
            for (const w of cluster) {
                symbol.addGrounding({ type: 'word', ref: w });
            }
            salInstance.symbols.set(symbolId, symbol);
            console.log('[SAL-DEBUG] Símbolo guardado:', symbolId, 'sourceDomain:', symbol.sourceDomain, 'total symbols:', salInstance.symbols.size);
            extracted++;
        }

        console.log('[SAL-DEBUG] FIN. extracted:', extracted, 'clusters:', clusters.length, 'total symbols:', this.symbols.size);
        return {
            extracted,
            clusters: clusters.length,
            totalTransitions: transitions.length,
            vocabSize: vocab.length,
            totalSymbolsInSAL: salInstance.symbols.size,
        };
    }

    getState() {
        const applicationRate = this._selfRuleApplicationHistory.length > 0
            ? this._selfRuleApplicationHistory.length
            : 0;

        return {
            symbolsCount: this.symbols.size,
            rulesCount: this.rules.size,
            strongRulesCount: [...this.rules.values()].filter(r => r.confidence >= 0.7).length,
            observationsCount: this._observations.length,
            sequenceLength: this._sequence.length,
            relationPairsTracked: this._relationCounts.size,
            topSymbols: this.getTopSymbols(5),
            topRules: this.getTopRules(5),
            narrative: this.getNarrative(),
            metrics: { ...this.metrics },
            selfRuleApplicationsLast100: applicationRate,
            ruleApplicationRate: this.metrics.rulesApplied > 0 && this.rules.size > 0
                ? +(this.metrics.rulesApplied / this.rules.size).toFixed(3)
                : 0,
            recentApplications: this._selfRuleApplicationHistory.slice(-5),
            vocabularyHealth: this.getVocabularyHealth(),
            _stateSystem: this.getStateSystem(),
            embeddings: {
                dim: EMBEDDING_DIM,
                symbolsWithEmbedding: [...this.symbols.values()]
                    .filter(s => s.embedding && s.embedding.length === EMBEDDING_DIM)
                    .length,
                signaturesBuilt: this.metrics.sensorySignaturesBuilt,
            },
            // [FIX 5.2]
            cyclicRulesRejected: this.metrics.cyclicRulesRejected,
            consequencesBlockedByCooldown: this.metrics.consequencesBlockedByCooldown,
            ruleCooldownMs: RULE_APPLICATION_COOLDOWN_MS,
            hardLimits: {
                maxRules: MAX_RULES_HARD,
                maxRelationCounts: MAX_RELATION_COUNTS,
                maxStateLog: MAX_STATE_LOG,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            symbols: [...this.symbols.values()].map(s => s.toPersistence()).slice(-100),
            rules: [...this.rules.values()].map(r => r.toPersistence()).slice(-100),
            observations: this._observations.slice(-50),
            selfRuleApplicationHistory: this._selfRuleApplicationHistory.slice(-30),
            stateLog: this._stateLog.slice(-100),
            previousFactSet: [...this._previousFactSet],
            previousValues: { ...this._previousValues },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.symbols)) {
                for (const s of data.symbols) {
                    const symbol = Symbol.fromPersistence(s);
                    if (symbol) {
                        this.metrics.sensorySignaturesBuilt++;
                        this.symbols.set(symbol.id, symbol);
                        this.byName.set(symbol.name, symbol.id);
                    }
                }
            }
            if (Array.isArray(data.rules)) {
                for (const r of data.rules) {
                    if (this._isTautology(r.antecedent, r.consequent)) {
                        this.metrics.tautologicalRulesRejected++;
                        continue;
                    }
                    if (this._hasOverlap(r.antecedent, r.consequent)) {
                        this.metrics.stateLogTautologiesRejected++;
                        continue;
                    }
                    if (this._wouldCreateCycle(r.antecedent, r.consequent)) {
                        this.metrics.cyclicRulesRejected++;
                        continue;
                    }
                    const rule = Rule.fromPersistence(r);
                    if (rule) {
                        this.rules.set(rule.id, rule);
                        this._indexRule(rule);
                    }
                }
            }
            if (Array.isArray(data.selfRuleApplicationHistory)) {
                this._selfRuleApplicationHistory = data.selfRuleApplicationHistory.slice(-this._maxSelfRuleApplicationHistory);
            }
            if (Array.isArray(data.stateLog)) {
                this._stateLog = data.stateLog.slice(-MAX_STATE_LOG);
            }
            if (Array.isArray(data.previousFactSet)) {
                this._previousFactSet = new Set(data.previousFactSet);
            }
            if (data.previousValues && typeof data.previousValues === 'object') {
                this._previousValues = { ...data.previousValues };
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.symbols.clear();
        this.byName.clear();
        this.rules.clear();
        this.rulesByAntecedent.clear();
        this._observations = [];
        this._sequence = [];
        this._relationCounts.clear();
        this._stateLog = [];
        this._previousFactSet.clear();
        this._currentFactSet.clear();
        this._callCounter = 0;
        this._previousValues = {};
        this._lastMineAt = 0;
        this._lastRefreshAt = 0;
        this._lastDecayAt = 0;
        this._lastPersistAt = 0;
        this._lastSelfApplyAt = 0;
        this._lastSelfApplyLogAt = 0;
        this._lastRulePruneAt = 0;
        this._lastRelationPruneAt = 0;
        this._selfRuleApplicationHistory = [];
        this._lastFactsSignature = '';
        this._lastSequencePushAt = 0;

        this.metrics = {
            observationsProcessed: 0,
            symbolsCreated: 0,
            symbolsPruned: 0,
            symbolsMerged: 0,
            rulesCreated: 0,
            rulesPruned: 0,
            rulesApplied: 0,
            symbolsReinforced: 0,
            fromMemory: 0,
            fromAction: 0,
            fromConcept: 0,
            fromSequence: 0,
            stopwordsFiltered: 0,
            selfRuleApplications: 0,
            selfRuleApplicationsApplied: 0,
            factsGeneratedTotal: 0,
            factsGeneratedLastCycle: 0,
            cwmFactsGenerated: 0,
            dialoguesRejected: 0,
            dialogueTokensFiltered: 0,
            rulesPrunedAggressive: 0,
            relationCountsPruned: 0,
            stateTokensObserved: 0,
            stateTokensReinforced: 0,
            stateSequencesPushed: 0,
            stateLogMinedRules: 0,
            applyRulesCalls: 0,
            applyRulesConsequencesTotal: 0,
            applyRulesLazyRegistrations: 0,
            stateSequencesSkippedDuplicates: 0,
            tautologicalRulesRejected: 0,
            sequencePushFilteredSameCall: 0,
            stateLogPushSkippedDuplicates: 0,
            stateLogEnters: 0,
            stateLogExits: 0,
            stateLogSkippedNoTransition: 0,
            stateLogTautologiesRejected: 0,
            sensorySignaturesBuilt: 0,
            deltaFactsGenerated: 0,
            stateSequencesObservedForce: 0,
            cyclicRulesRejected: 0,
            consequencesBlockedByCooldown: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

const salInstance = new SymbolicAbstractionLayer();
systemCore.registerModule('SAL', salInstance);

setTimeout(() => {
    try {
        if (systemCore.reasoningCoordinator?.registerSubsystem) {
            systemCore.reasoningCoordinator.registerSubsystem('SAL', salInstance);
        }
    } catch (_) {}
}, 100);

export { salInstance as sal };
export default salInstance;
