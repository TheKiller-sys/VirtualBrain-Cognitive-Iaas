// src/modules/CognitiveSystem.js
// V9.3 — CognitiveSystem con PULL-UP DE ATENCIÓN DESDE EL SUSTRATO.
//
// CAMBIOS V9.3 (Fix "no puede concentrarse"):
//
//   - [FIX CRÍTICO] `_computeAffectiveTint()` ahora añade un
//     "harmony bonus" cuando el sustrato neural está en balance ≈0.5.
//     Antes, neuralFear alto reducía atención × 0.85 (tint ~0.615).
//     Ahora, además, si el balance es armónico, se multiplica hasta ×1.30.
//     El tint final de atención en armonía: ~0.917 (vs ~0.615).
//
//   - [NUEVO] `_applyNeuralHarmonyPullUp(dt)`: cuando el sustrato
//     está en armonía (|balance - 0.5| < threshold), empuja el estado
//     RAW hacia arriba:
//       · atencion → 72
//       · concentracion → 70
//       · razonamiento → 70
//       · fluidez → 70
//       · memoriaTrabajo → 65
//     Y empuja hacia abajo los estados estresantes:
//       · carga → 25
//       · estres → 15
//       · fatiga → 20
//       · duda → 10
//     La tasa de pull-up escala con la cercanía al balance.
//
//   - [NUEVO] `_readNeuralSignals()` ahora captura el balance vía
//     `neuralArchitect.getNeuralBalance()` (Response 3 de 4). Guarda
//     en `_lastNeuralBalance`.
//
//   - [NUEVO] Contadores en `getState()._neuralHarmony`:
//       · active, cycles, pullUpApplied, totalPulled,
//         productiveCycles, lastBalance
//
//   - [FIX] `_applyForcedPullDown(dt)` sigue igual (cap en 75).
//     Los targets del pull-up (72, 70, etc.) están por debajo del
//     safe ceiling (75), así que no hay conflicto.
//
//   - [NUEVO] Constantes:
//       · COGNITIVE_NEURAL_HARMONY_BALANCE_THRESHOLD = 0.10
//       · COGNITIVE_NEURAL_HARMONY_PULL_UP_RATE = 0.5
//       · COGNITIVE_NEURAL_HARMONY_TINT_BONUS_MAX = 0.30
//
// CAMBIOS V9.2 (conservados): drift de calma acelerado, minutesInCalm
//   en vivo, accumulatedMinutesInCalmBaseline separado.
// CAMBIOS V9.1 (conservados): minutesInCalmBaseline en vivo.
// CAMBIOS V9.0 (conservados): calmBaseline, COGNITIVE_CALM_BASELINE_TARGETS,
//   enterCalmBaseline, exitCalmBaseline, _applyCognitiveCalmDrift,
//   _applyCognitiveCalmReturnDrift.
// CAMBIOS V8.0 (conservados): Pull-down exponencial, tirón forzado,
//   saturación universal, cross-inhibition cognitiva.

import { systemCore } from '../core/SystemCore.js';

// ============================================================
// HELPERS LOCALES
// ============================================================
function _clamp01(v, fallback = 0) {
    if (!Number.isFinite(v)) return fallback;
    if (v < 0) return 0;
    if (v > 1) return 1;
    return v;
}

function _clampRange(v, min, max, fallback = min) {
    if (!Number.isFinite(v)) return fallback;
    if (v < min) return min;
    if (v > max) return max;
    return v;
}

// ============================================================
// BASELINES COGNITIVOS
// ============================================================
const COGNITIVE_BASELINES = Object.freeze({
    atencion: 70,
    concentracion: 65,
    memoriaTrabajo: 60,
    velocidadProcesamiento: 60,
    razonamiento: 65,
    tomaDecisiones: 70,
    planificacion: 60,
    flexibilidad: 55,
    inhibicion: 65,
    memoriaCortoPlazo: 70,
    memoriaLargoPlazo: 60,
    memoriaProcedural: 50,
    aprendizaje: 65,
    retencion: 70,
    transferencia: 55,
    autoconciencia: 65,
    monitoreo: 65,
    regulacion: 65,
    carga: 30,
    fatiga: 15,
    estres: 15,
    fluidez: 65,
    curiosidad: 55,
    creatividad: 50,
    intuicion: 45,
    sabiduria: 35,
    bloqueo: 0,
    iluminacion: 0,
    duda: 15,
});

// ============================================================
// BASELINE COGNITIVO DE CALMA SOSTENIDA
// ============================================================
const COGNITIVE_CALM_BASELINE_TARGETS = Object.freeze({
    atencion: 78,
    concentracion: 78,
    razonamiento: 75,
    tomaDecisiones: 78,
    flexibilidad: 68,
    inhibicion: 72,
    aprendizaje: 72,
    transferencia: 65,
    autoconciencia: 78,
    monitoreo: 75,
    regulacion: 80,
    fluidez: 78,
    curiosidad: 68,
    intuicion: 58,
    sabiduria: 48,
    memoriaTrabajo: 70,
    memoriaCortoPlazo: 78,
    memoriaLargoPlazo: 68,
    velocidadProcesamiento: 65,
    planificacion: 68,

    fatiga: 8,
    estres: 5,
    carga: 15,
    bloqueo: 0,
    duda: 5,
    iluminacion: 5,
    creatividad: 55,
});

const RATIO_BASELINES = Object.freeze({
    complejidad: 0.5,
    eficiencia: 0.7,
    adaptabilidad: 0.6,
    profundidad: 0.5,
    flow: 0.1,
});

const RATIO_FIELD_SET = new Set(Object.keys(RATIO_BASELINES));

// [V8.0] Umbrales duros
const SATURATION_THRESHOLD = 60;
const SATURATION_HARD = 88;
const FORCED_PULL_THRESHOLD = 80;
const FORCED_PULL_RATE = 3.0;
const FORCED_PULL_RATE_CALM = 1.5;

const BASELINE_PULL_RATE = 0.025;
const BASELINE_DEADBAND = 5;
const BASELINE_AMP_DIVISOR = 10;

// [FIX 3.5] Drift rate Paso 1
const CALM_DRIFT_RATE = 0.015;
const CALM_RETURN_RATE = 0.004;

// [FIX 3.5] Cap de drift Paso 1
const COGNITIVE_CALM_DRIFT_CAP = 3;

// ============================================================
// [NUEVO V9.3] CONSTANTES DE PULL-UP DESDE ARMONÍA NEURAL
// ============================================================
const COGNITIVE_NEURAL_HARMONY_BALANCE_THRESHOLD = 0.10;
const COGNITIVE_NEURAL_HARMONY_PULL_UP_RATE = 0.5;
const COGNITIVE_NEURAL_HARMONY_TINT_BONUS_MAX = 0.30;

const NEURAL_HARMONY_TARGETS_UP = Object.freeze({
    atencion: 72,
    concentracion: 70,
    razonamiento: 70,
    fluidez: 70,
    memoriaTrabajo: 65,
});

const NEURAL_HARMONY_TARGETS_DOWN = Object.freeze({
    carga: 25,
    estres: 15,
    fatiga: 20,
    duda: 10,
});

const CROSS_INHIBITION_RULES = [
    { source: 'bloqueo', threshold: 60, targets: ['creatividad', 'fluidez'], rate: 1.5 },
    { source: 'carga', threshold: 75, targets: ['atencion', 'concentracion'], rate: 1.2 },
    { source: 'fatiga', threshold: 70, targets: ['memoriaTrabajo', 'concentracion', 'velocidadProcesamiento'], rate: 1.0 },
    { source: 'estres', threshold: 65, targets: ['razonamiento', 'tomaDecisiones', 'flexibilidad'], rate: 1.0 },
    { source: 'creatividad', threshold: 85, targets: ['atencion', 'concentracion'], rate: 0.8 },
    { source: 'curiosidad', threshold: 85, targets: ['atencion', 'concentracion'], rate: 0.6 },
];

// ============================================================
// OPERATION GENESIS
// ============================================================
class OperationGenesis {
    constructor() {
        this.sequences = new Map();
        this.generatedOps = new Map();
        this.recentOps = [];
        this.maxRecentOps = 15;
        this.maxGeneratedOps = 20;
        this.minRepetitions = 8;
        this.minSuccessRate = 0.6;
        this._eventsFormed = 0;
        this._eventsForgotten = 0;
    }

    recordOperation(op, success = true) {
        if (!op || typeof op !== 'string') return;
        this.recentOps.push({ op, success: !!success, at: Date.now() });
        if (this.recentOps.length > this.maxRecentOps) this.recentOps.shift();

        if (this.generatedOps.has(op)) {
            const gen = this.generatedOps.get(op);
            gen.uses++;
            if (success) gen.successes++;
            else gen.failures++;
            gen.lastUsedAt = Date.now();
            gen.weight = _clamp01(gen.weight + 0.02, gen.weight);
        }

        if (this.recentOps.length >= 2) this._mineSequence(2);
        if (this.recentOps.length >= 3) this._mineSequence(3);
    }

    _mineSequence(length) {
        const recent = this.recentOps.slice(-length);
        if (recent.length < length) return;

        const BASE_OPS = ['wonder', 'notice', 'feel', 'decide', 'imagine'];
        const allBase = recent.every(r => BASE_OPS.includes(r.op));
        if (!allBase) return;

        const key = recent.map(r => r.op).join('→');
        const allSuccess = recent.every(r => r.success);

        const existing = this.sequences.get(key) || {
            ops: recent.map(r => r.op),
            count: 0, successes: 0, failures: 0,
            firstSeenAt: Date.now(), lastSeenAt: 0,
        };
        existing.count++;
        if (allSuccess) existing.successes++;
        else existing.failures++;
        existing.lastSeenAt = Date.now();
        this.sequences.set(key, existing);

        const successRate = existing.successes / existing.count;
        if (existing.count >= this.minRepetitions &&
            successRate >= this.minSuccessRate &&
            !this._hasGeneratedFor(existing.ops)) {
            this._generateOperation(existing);
        }

        if (this.sequences.size > 100) {
            const byCount = [...this.sequences.entries()].sort((a, b) => b[1].count - a[1].count);
            this.sequences = new Map(byCount.slice(0, 60));
        }
    }

    _generateOperation(sequence) {
        const name = sequence.ops.join('_');
        if (this.generatedOps.has(name)) return;

        if (this.generatedOps.size >= this.maxGeneratedOps) {
            const sorted = [...this.generatedOps.entries()]
                .sort((a, b) => (a[1].uses * a[1].weight) - (b[1].uses * b[1].weight));
            if (sorted.length > 0) {
                const toRemove = sorted[0][0];
                this.generatedOps.delete(toRemove);
                this._eventsForgotten++;
            }
        }

        const op = {
            name, components: [...sequence.ops],
            uses: 0, successes: 0, failures: 0,
            weight: 0.5,
            createdAt: Date.now(), lastUsedAt: 0,
            observations: sequence.count,
            formationSuccessRate: +(sequence.successes / sequence.count).toFixed(3),
        };
        this.generatedOps.set(name, op);
        this._eventsFormed++;

        systemCore.dispatchEvent('cognitive_operation_emerged', {
            name, components: op.components,
            observations: sequence.count,
            successRate: op.formationSuccessRate,
            at: Date.now(),
        });

        systemCore.logSystem(
            `🧩 Operación cognitiva emergente: "${name}" ` +
            `(componentes: [${op.components.join(', ')}], ` +
            `${sequence.count} repeticiones, ${(op.formationSuccessRate * 100).toFixed(0)}% éxito)`
        );

        const cont = systemCore.modules.get('continuity');
        if (cont?.markSignificant) {
            cont.markSignificant({
                type: 'cognitive_synthesis',
                description: `Emergió una nueva operación mental: ${name}`,
                importance: 0.65,
            });
        }

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent(`emergió una nueva forma de pensar: ${name}`);
            ia.selfModel.addBelief(
                `tengo una forma de pensar que combina ${op.components.join(' y ')}`,
                0.6
            );
        }
    }

    _hasGeneratedFor(ops) { return this.generatedOps.has(ops.join('_')); }
    isGenerated(name) { return this.generatedOps.has(name); }
    getOperation(name) { return this.generatedOps.get(name) || null; }

    pickGenerated() {
        const viable = [...this.generatedOps.values()].filter(op => op.weight > 0.3);
        if (viable.length === 0) return null;
        const totalW = viable.reduce((s, o) => s + o.weight, 0);
        if (totalW <= 0) return null;
        let r = Math.random() * totalW;
        for (const op of viable) {
            r -= op.weight;
            if (r <= 0) return op;
        }
        return viable[0];
    }

    decay(dt) {
        const now = Date.now();
        const toForget = [];
        for (const [name, op] of this.generatedOps) {
            const sinceLast = (now - (op.lastUsedAt || op.createdAt)) / 3600000;
            if (sinceLast > 48) {
                op.weight *= 0.9999;
                if (op.weight < 0.1 && op.uses < 5) toForget.push(name);
            }
        }
        for (const name of toForget) {
            this.generatedOps.delete(name);
            this._eventsForgotten++;
            systemCore.logSystem(`🧩 Operación cognitiva olvidada: "${name}"`);
        }
    }

    getStats() {
        return {
            sequencesTracked: this.sequences.size,
            generatedOps: this.generatedOps.size,
            formedTotal: this._eventsFormed,
            forgottenTotal: this._eventsForgotten,
            opNames: [...this.generatedOps.keys()],
            top: [...this.generatedOps.values()]
                .sort((a, b) => b.uses - a.uses)
                .slice(0, 5)
                .map(op => ({ name: op.name, uses: op.uses, weight: +op.weight.toFixed(3) })),
        };
    }

    getRecentOps(limit = 10) { return this.recentOps.slice(-limit); }

    export() {
        return {
            sequences: Array.from(this.sequences.entries()),
            generatedOps: Array.from(this.generatedOps.entries()),
            recentOps: this.recentOps.slice(-this.maxRecentOps),
            stats: { formedTotal: this._eventsFormed, forgottenTotal: this._eventsForgotten },
        };
    }

    import(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.sequences)) this.sequences = new Map(data.sequences);
            if (Array.isArray(data.generatedOps)) this.generatedOps = new Map(data.generatedOps);
            if (Array.isArray(data.recentOps)) this.recentOps = data.recentOps.slice(-this.maxRecentOps);
            if (data.stats) {
                this._eventsFormed = data.stats.formedTotal || 0;
                this._eventsForgotten = data.stats.forgottenTotal || 0;
            }
            return true;
        } catch (_) { return false; }
    }

    reset() {
        this.sequences = new Map();
        this.generatedOps = new Map();
        this.recentOps = [];
        this._eventsFormed = 0;
        this._eventsForgotten = 0;
    }
}

// ============================================================
// THOUGHT COMPOSER
// ============================================================
class ThoughtComposer {
    constructor(operationGenesis = null) {
        this.recentTexts = new Set();
        this.maxRecent = 50;
        this.operationGenesis = operationGenesis;
    }

    compose(input, context) {
        const atoms = this._extractAtoms(input, context);
        const relations = this._findRelations(atoms);
        const operation = this._pickOperation(input);
        const syntagma = this._applyOperation(operation, atoms, relations, input);
        const text = this._realize(syntagma, operation, input);
        const wasFresh = !this.recentTexts.has(text);
        if (this.operationGenesis) this.operationGenesis.recordOperation(operation, wasFresh);
        return text;
    }

    _extractAtoms(input, context) {
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const bio = input.biochemical || {};
        const mot = input.motivation?.state || input.motivation || {};
        const neural = input.neural || {};

        const atoms = [];

        for (const e of ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'ansiedad', 'nostalgia']) {
            const v = emo[e] ?? 0;
            if (v > 50) atoms.push({ type: 'emotion', name: e, value: v, intensity: v / 100 });
            else if (v < 15) atoms.push({ type: 'absence', name: e, value: v, intensity: (15 - v) / 15 });
        }

        if ((cog.atencion ?? 0) > 70) atoms.push({ type: 'state', name: 'atencion_alta', value: cog.atencion });
        if ((cog.carga ?? 0) > 70) atoms.push({ type: 'state', name: 'carga_alta', value: cog.carga });
        if ((cog.fluidez ?? 0) > 70) atoms.push({ type: 'state', name: 'fluidez_alta', value: cog.fluidez });
        if ((cog.insight ?? 0) > 50) atoms.push({ type: 'state', name: 'insight_activo', value: cog.insight });
        if ((cog.curiosidad ?? 0) > 70) atoms.push({ type: 'state', name: 'curiosidad_alta', value: cog.curiosidad });

        if ((bio.cortisol ?? 0) > 70) atoms.push({ type: 'state', name: 'cortisol_alto', value: bio.cortisol });
        if ((bio.energia ?? 100) < 30) atoms.push({ type: 'state', name: 'energia_baja', value: bio.energia });
        if ((bio.dopamina ?? 50) > 70) atoms.push({ type: 'state', name: 'dopamina_alta', value: bio.dopamina });

        if (mot.impulsoActual) atoms.push({ type: 'drive', name: mot.impulsoActual, value: mot.intensidadMotivacional });

        if ((neural.fear ?? 0) > 0.5) {
            atoms.push({ type: 'neural', name: 'fear_alta', value: neural.fear, intensity: neural.fear });
        }
        if ((neural.reward ?? 0) > 0.5) {
            atoms.push({ type: 'neural', name: 'reward_alta', value: neural.reward, intensity: neural.reward });
        }
        if ((neural.focus ?? 0) > 0.6) {
            atoms.push({ type: 'neural', name: 'focus_alto', value: neural.focus, intensity: neural.focus });
        }
        if ((neural.calm ?? 0) > 0.6) {
            atoms.push({ type: 'neural', name: 'calma_sustrato', value: neural.calm, intensity: neural.calm });
        }

        if (context?.lastEvent) {
            atoms.push({ type: 'event', name: context.lastEvent });
        }

        return atoms;
    }

    _findRelations(atoms) {
        const ia = systemCore.internalAI;
        if (!ia?.kg) return [];
        const relations = [];
        for (let i = 0; i < atoms.length; i++) {
            for (let j = i + 1; j < atoms.length; j++) {
                const a = atoms[i].name;
                const b = atoms[j].name;
                if (ia.kg.hasNode(a) && ia.kg.hasNode(b)) {
                    const path = ia.kg.walk(a, 2);
                    if (path.includes(b)) relations.push({ from: a, to: b, path, strength: 0.7 });
                }
            }
        }
        return relations.slice(0, 3);
    }

    _pickOperation(input) {
        const emo = input.emotional || {};
        const cog = input.cognitive || {};
        const surprise = input.predictive?.globalSurprise ?? 0;
        const neural = input.neural || {};

        let base;

        if ((neural.fear ?? 0) > 0.6) base = 'feel';
        else if ((neural.reward ?? 0) > 0.6) base = 'notice';
        else if (surprise > 0.4) base = 'wonder';
        else if ((cog.insight ?? 0) > 50) base = 'notice';
        else if ((cog.creatividad ?? 0) > 60) base = 'imagine';
        else if ((emo.miedo ?? 0) > 60 || (emo.ansiedad ?? 0) > 60) base = 'feel';
        else if (['tristeza', 'ira'].some(e => (emo[e] ?? 0) > 60)) base = 'feel';
        else if ((cog.curiosidad ?? 0) > 70) base = 'wonder';
        else if ((input.motivation?.state?.intensidadMotivacional ?? 0) > 0.7) base = 'decide';
        else base = 'notice';

        if (this.operationGenesis && this.operationGenesis.generatedOps.size > 0) {
            if (Math.random() < 0.25) {
                const picked = this.operationGenesis.pickGenerated();
                if (picked) return picked.name;
            }
        }

        return base;
    }

    _applyOperation(operation, atoms, relations, input) {
        if (this.operationGenesis && this.operationGenesis.isGenerated(operation)) {
            return this._synthesizeComposite(operation, atoms, relations, input);
        }
        return this._applyBaseOperation(operation, atoms, relations, input);
    }

    _applyBaseOperation(operation, atoms, relations, input) {
        switch (operation) {
            case 'wonder':  return this._synthesizeWonder(atoms, relations);
            case 'notice':  return this._synthesizeNotice(atoms, relations);
            case 'feel':    return this._synthesizeFeel(atoms);
            case 'decide':  return this._synthesizeDecide(atoms);
            case 'imagine': return this._synthesizeImagine(atoms, relations);
            default:        return this._synthesizeNotice(atoms, relations);
        }
    }

    _synthesizeComposite(opName, atoms, relations, input) {
        const op = this.operationGenesis.getOperation(opName);
        if (!op) return this._synthesizeNotice(atoms, relations);
        const parts = [];
        for (const comp of op.components) {
            const subSyntagma = this._applyBaseOperation(comp, atoms, relations, input);
            if (subSyntagma) parts.push(subSyntagma);
        }
        return {
            operation: opName, composite: true,
            components: parts, atoms,
            primaryContent: parts[0]?.content || 'algo',
        };
    }

    _synthesizeWonder(atoms, relations) {
        if (relations.length > 0) {
            const r = relations[0];
            return { operation: 'wonder', content: `${r.from} y ${r.to}`, relation: r.path.join(' → '), atoms };
        }
        const atom = atoms[Math.floor(Math.random() * Math.max(1, atoms.length))];
        return { operation: 'wonder', content: atom?.name || 'esto', atoms };
    }

    _synthesizeNotice(atoms, relations) {
        const atom = atoms[Math.floor(Math.random() * Math.max(1, atoms.length))];
        let content = atom?.name || 'algo';
        if (relations.length > 0 && Math.random() < 0.4) content = `${relations[0].from} y ${relations[0].to}`;
        return { operation: 'notice', content, atoms };
    }

    _synthesizeFeel(atoms) {
        const emotion = atoms.find(a => a.type === 'emotion');
        const neural = atoms.find(a => a.type === 'neural' && a.name === 'fear_alta');
        let content = emotion?.name || 'algo';
        if (neural && !emotion) content = 'esto que me inquieta por dentro';
        return { operation: 'feel', content, intensity: emotion?.intensity || 0.5, atoms };
    }

    _synthesizeDecide(atoms) {
        const drive = atoms.find(a => a.type === 'drive');
        const emotion = atoms.find(a => a.type === 'emotion');
        return { operation: 'decide', content: drive?.name || 'algo', emotion: emotion?.name, atoms };
    }

    _synthesizeImagine(atoms, relations) {
        const atom = atoms[Math.floor(Math.random() * Math.max(1, atoms.length))];
        return { operation: 'imagine', content: atom?.name || 'una posibilidad', atoms };
    }

    _realize(syntagma, operation, input) {
        if (syntagma.composite) return this._realizeComposite(syntagma);
        const connectors = {
            wonder: ['me pregunto por', 'no sé si', 'me da vueltas', 'me intriga'],
            notice: ['noto que', 'veo que', 'percibo que', 'me doy cuenta de que'],
            feel: ['siento', 'estoy', 'me encuentro', 'ando'],
            decide: ['quiero', 'me inclino a', 'siento que debería'],
            imagine: ['imagino', 'me pregunto qué pasaría con', 'fantaseo con'],
        };
        const list = connectors[operation] || connectors.notice;
        const connector = list[Math.floor(Math.random() * list.length)];
        let text = `${connector} ${syntagma.content}`;
        if (Math.random() < 0.3 && syntagma.operation === 'feel') {
            const modifiers = ['con intensidad', 'con cuidado', 'sin poder evitarlo', 'de repente'];
            text += ' ' + modifiers[Math.floor(Math.random() * modifiers.length)];
        }
        text = text.charAt(0).toUpperCase() + text.slice(1) + '.';
        return text;
    }

    _realizeComposite(syntagma) {
        const connectors = {
            wonder: ['me pregunto por', 'me intriga'],
            notice: ['noto que', 'veo que'],
            feel: ['siento', 'estoy'],
            decide: ['quiero', 'me inclino a'],
            imagine: ['imagino', 'fantaseo con'],
        };
        const clauses = [];
        for (const comp of syntagma.components) {
            const list = connectors[comp.operation] || connectors.notice;
            const connector = list[0];
            clauses.push(`${connector} ${comp.content}`);
        }
        if (clauses.length === 0) return 'Noto algo.';
        let text;
        if (clauses.length === 2) text = clauses.join(', y ');
        else if (clauses.length === 3) text = `${clauses[0]}, y ${clauses[1]}, y además ${clauses[2]}`;
        else text = clauses.join(', y ');
        text = text.charAt(0).toUpperCase() + text.slice(1) + '.';
        return text;
    }

    _antiRepeat(text) {
        let candidate = text;
        let attempts = 0;
        while (this.recentTexts.has(candidate) && attempts < 3) {
            attempts++;
            candidate = text.replace(/^(Me|Estoy|Siento|Noto|Veo|Percibo)/,
                ['A veces me', 'A veces estoy', 'Hay veces que siento'][Math.floor(Math.random() * 3)]);
        }
        this.recentTexts.add(candidate);
        if (this.recentTexts.size > this.maxRecent) {
            const first = this.recentTexts.values().next().value;
            this.recentTexts.delete(first);
        }
        return candidate;
    }

    export() { return { recentTexts: Array.from(this.recentTexts) }; }

    import(data) {
        if (!data || !Array.isArray(data.recentTexts)) return false;
        try {
            this.recentTexts = new Set(data.recentTexts.slice(-this.maxRecent));
            return true;
        } catch (_) { return false; }
    }
}

// ============================================================
// MANIPULABLE WORKING MEMORY
// ============================================================
class ManipulableWorkingMemory {
    constructor(capacity = 7) {
        this.capacity = capacity;
        this.items = [];
        this._nextId = 1;
        this.operationHistory = [];
    }

    add(item) {
        const entry = {
            id: this._nextId++,
            contenido: item.contenido || String(item),
            atoms: this._extractAtoms(item.contenido || String(item)),
            tipo: item.tipo || 'general',
            fuerza: item.fuerza ?? 0.5,
            origenes: item.origenes || [],
            createdAt: Date.now(),
        };
        this.items.push(entry);
        if (this.items.length > this.capacity * 2) {
            this.items.sort((a, b) => b.fuerza - a.fuerza);
            this.items = this.items.slice(0, this.capacity * 2);
        }
        return entry.id;
    }

    criticize(itemId, angle = 'general') {
        const item = this.items.find(i => i.id === itemId);
        if (!item) return null;
        const critiques = {
            general: `¿es realmente cierto que ${item.contenido}?`,
            factual: `¿tengo evidencia de que ${item.contenido}?`,
            emotional: `¿qué siento al pensar que ${item.contenido}?`,
            temporal: `¿seguirá siendo cierto mañana que ${item.contenido}?`,
            pragmatic: `¿qué consecuencias tiene creer que ${item.contenido}?`,
        };
        return {
            contenido: critiques[angle] || critiques.general,
            atoms: [...item.atoms, 'duda', 'critica'],
            tipo: 'critica',
            fuerza: item.fuerza * 0.8,
            origenes: [itemId],
        };
    }

    deform(itemId, transform = 'invert') {
        const item = this.items.find(i => i.id === itemId);
        if (!item) return null;
        const transforms = {
            invert: `lo contrario de ${item.contenido}`,
            exaggerate: `lo que sería exagerar ${item.contenido} al extremo`,
            minimize: `la versión mínima de ${item.contenido}`,
            metaphor: `como si ${item.contenido} fuera un río que fluye`,
            absurd: `lo absurdo sería pensar que ${item.contenido} es un dragón`,
        };
        return {
            contenido: transforms[transform] || transforms.invert,
            atoms: [...item.atoms],
            tipo: 'deformacion',
            fuerza: item.fuerza * 0.9,
            origenes: [itemId],
        };
    }

    combine(itemIds, operator = 'and') {
        const items = itemIds.map(id => this.items.find(i => i.id === id)).filter(Boolean);
        if (items.length < 2) return null;
        const operators = {
            and: items.map(i => i.contenido).join(' Y '),
            or: items.map(i => i.contenido).join(' O '),
            implies: `${items[0].contenido} implica ${items.slice(1).map(i => i.contenido).join(' y ')}`,
            contrasts: `${items[0].contenido} pero también ${items[1].contenido}`,
        };
        const allAtoms = items.flatMap(i => i.atoms);
        const uniqueAtoms = [...new Set(allAtoms)];
        return {
            contenido: operators[operator] || operators.and,
            atoms: uniqueAtoms,
            tipo: 'combinacion',
            fuerza: items.reduce((s, i) => s + i.fuerza, 0) / items.length,
            origenes: itemIds,
        };
    }

    reflect() {
        const tension = this._computeTension();
        const novedad = this._computeNovelty();
        return {
            cuantos: this.items.length,
            tipos: this._countTypes(),
            tension,
            novedad,
            sugerencia: tension > 0.7 ? 'criticize' : (novedad < 0.3 ? 'combine' : null),
        };
    }

    _computeTension() {
        if (this.items.length < 2) return 0;
        let tension = 0;
        for (let i = 0; i < this.items.length; i++) {
            for (let j = i + 1; j < this.items.length; j++) {
                tension += this._contradiction(this.items[i], this.items[j]);
            }
        }
        return Math.min(1, tension / this.items.length);
    }

    _contradiction(a, b) {
        const opposites = {
            'bien': 'mal', 'alto': 'bajo', 'positivo': 'negativo',
            'alegria': 'tristeza', 'miedo': 'confianza', 'amor': 'odio',
            'siempre': 'nunca', 'todo': 'nada',
        };
        for (const atomA of a.atoms) {
            for (const [k, v] of Object.entries(opposites)) {
                if (atomA === k && b.atoms.has(v)) return 0.5;
                if (atomA === v && b.atoms.has(k)) return 0.5;
            }
        }
        return 0;
    }

    _computeNovelty() {
        const allAtoms = new Set();
        for (const item of this.items) {
            for (const a of item.atoms) allAtoms.add(a);
        }
        return Math.min(1, allAtoms.size / 30);
    }

    _countTypes() {
        const counts = {};
        for (const item of this.items) {
            counts[item.tipo] = (counts[item.tipo] || 0) + 1;
        }
        return counts;
    }

    _extractAtoms(text) {
        if (typeof text !== 'string') return new Set();
        return new Set(text.toLowerCase().match(/\b[a-záéíóúñü]{4,}\b/g) || []);
    }

    getRecent(limit = 5) { return this.items.slice(-limit); }

    export() {
        return {
            capacity: this.capacity, nextId: this._nextId,
            items: this.items.map(i => ({
                id: i.id, contenido: i.contenido,
                atoms: Array.from(i.atoms),
                tipo: i.tipo, fuerza: i.fuerza,
                origenes: i.origenes, createdAt: i.createdAt,
            })),
        };
    }

    import(data) {
        if (!data) return false;
        try {
            if (typeof data.capacity === 'number') this.capacity = data.capacity;
            if (typeof data.nextId === 'number') this._nextId = data.nextId;
            if (Array.isArray(data.items)) {
                this.items = data.items.map(i => ({
                    id: i.id, contenido: i.contenido,
                    atoms: new Set(i.atoms || []),
                    tipo: i.tipo || 'general',
                    fuerza: i.fuerza ?? 0.5,
                    origenes: i.origenes || [],
                    createdAt: i.createdAt || Date.now(),
                }));
            }
            return true;
        } catch (_) { return false; }
    }
}

// ============================================================
// ERROR AMPLIFIER
// ============================================================
class ErrorAmplifier {
    constructor() {
        this.errors = [];
        this.maxErrors = 100;
        this.consecutiveSame = 0;
    }

    handle(error, stateBefore, module) {
        const entry = { error: error.message, stack: error.stack, module, at: Date.now() };
        this.errors.push(entry);
        if (this.errors.length > this.maxErrors) this.errors.shift();

        const sameErrors = this.errors.filter(e => e.error === error.message);
        this.consecutiveSame = sameErrors.length;

        if (this.consecutiveSame > 10) return { action: 'reset', reason: 'recurring_errors' };

        const sospechoso = this._findSuspiciousField(error, stateBefore);
        return { action: 'amplify', sospechoso, intensity: Math.min(1, this.consecutiveSame / 5) };
    }

    _findSuspiciousField(error, state) {
        if (!state) return null;
        const msg = error.message.toLowerCase();
        for (const [name, value] of Object.entries(state)) {
            if (typeof value !== 'object') continue;
            for (const [field] of Object.entries(value)) {
                if (msg.includes(field.toLowerCase())) return { module: name, field };
            }
        }
        return null;
    }

    getRecent(limit = 20) { return this.errors.slice(-limit); }

    getStats() {
        const byMessage = {};
        for (const e of this.errors) byMessage[e.error] = (byMessage[e.error] || 0) + 1;
        return {
            total: this.errors.length,
            uniqueMessages: Object.keys(byMessage).length,
            topErrors: Object.entries(byMessage)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([msg, count]) => ({ message: msg, count })),
        };
    }

    export() { return { errors: this.errors.slice(-50), consecutiveSame: this.consecutiveSame }; }

    import(data) {
        if (!data) return false;
        try {
            if (Array.isArray(data.errors)) this.errors = data.errors.slice(-this.maxErrors);
            if (typeof data.consecutiveSame === 'number') this.consecutiveSame = data.consecutiveSame;
            return true;
        } catch (_) { return false; }
    }
}

// ============================================================
// PLAN GENERATOR
// ============================================================
class PlanGenerator {
    static generate(motivationGoal, input) {
        const bio = input.biochemical || {};
        const steps = [];

        switch (motivationGoal.tipo) {
            case 'supervivencia':
                if ((bio.oxigeno ?? 100) < 40) steps.push({ action: 'respirar_profundo', estimatedTime: 15 });
                if ((bio.energia ?? 100) < 30) steps.push({ action: 'conservar_energia', estimatedTime: 20 });
                if ((bio.toxicidad ?? 0) > 60) steps.push({ action: 'detoxificar', estimatedTime: 25 });
                if ((bio.cortisol ?? 0) > 70) steps.push({ action: 'reducir_estres', estimatedTime: 20 });
                if (steps.length === 0) steps.push({ action: 'monitorear_homeostasis', estimatedTime: 15 });
                break;
            case 'valor':
                steps.push({ action: `contemplar_${motivationGoal.originId || 'valor'}`, estimatedTime: 20 });
                steps.push({ action: 'identificar_accion_coherente', estimatedTime: 15 });
                steps.push({ action: 'ejecutar_accion', estimatedTime: 25 });
                break;
            case 'proteger':
                steps.push({ action: `evaluar_riesgo_${motivationGoal.originId || 'stake'}`, estimatedTime: 20 });
                steps.push({ action: 'planificar_defensa', estimatedTime: 15 });
                steps.push({ action: 'ejecutar_mitigacion', estimatedTime: 30 });
                break;
            case 'arco':
                steps.push({ action: `contemplar_arco`, estimatedTime: 20 });
                steps.push({ action: 'avanzar_arco', estimatedTime: 30 });
                steps.push({ action: 'registrar_progreso', estimatedTime: 10 });
                break;
            case 'explorar':
                steps.push({ action: `explorar_${motivationGoal.originId || 'concepto'}`, estimatedTime: 30 });
                steps.push({ action: 'sintetizar_hallazgo', estimatedTime: 20 });
                break;
            case 'logro':
            case 'social':
            case 'significado':
            case 'autonomia':
            case 'placer':
            case 'recuperacion':
                steps.push({ action: `buscar_${motivationGoal.tipo}`, estimatedTime: 25 });
                steps.push({ action: 'profundizar', estimatedTime: 20 });
                break;
            default:
                steps.push({ action: `contemplar_${motivationGoal.tipo}`, estimatedTime: 20 });
                steps.push({ action: 'explorar', estimatedTime: 25 });
        }

        return {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            motivationGoalId: motivationGoal.id,
            goal: {
                type: motivationGoal.tipo,
                description: motivationGoal.descripcion,
                priority: motivationGoal.prioridad,
                origin: motivationGoal.origin,
            },
            steps, currentStep: 0, progress: 0, completed: false,
            startSimTime: systemCore.systemTime,
            estimatedDuration: steps.reduce((s, st) => s + (st.estimatedTime || 10), 0),
        };
    }
}

// ============================================================
// COGNITIVE SYSTEM V9.3
// ============================================================
export class CognitiveSystem {
    constructor() {
        this.state = {};
        this.config = {};
        this.workingMemory = new ManipulableWorkingMemory(7);
        this.cognitiveProcesses = new Map();
        this.decisionHistory = [];
        this.eventListeners = [];
        this.plans = [];
        this.currentPlan = null;
        this.goals = [];
        this.cognitiveCache = {};
        this.attentionFocus = 'general';
        this.attentionHistory = [];
        this.lastUpdateTime = 0;
        this.thoughtHistory = [];
        this.insightMoments = [];
        this.creativeSpikes = 0;
        this.cognitiveProfile = {};
        this.cognitiveLoad = 0;

        this._pendingThoughts = [];
        this._pendingDecisions = [];

        this._lastThoughtAt = -Infinity;
        this._thoughtTheme = null;
        this._thoughtMomentum = 0;

        this._lastGoalSortAt = -Infinity;
        this._lastMetacognitionAt = -Infinity;
        this._lastCreativityAt = -Infinity;
        this._lastSyncAt = 0;
        this._lastReflectionAt = 0;

        this._criticalCooldown = 0;

        this.operationGenesis = new OperationGenesis();
        this.thoughtComposer = new ThoughtComposer(this.operationGenesis);
        this.errorAmplifier = new ErrorAmplifier();
        this._affectiveTint = {};

        this._syncedFromMotivation = 0;
        this._reflectionsCount = 0;
        this._syncPollIntervalMs = 30000;
        this._syncErrors = 0;

        this._lastNeuralReadAt = 0;
        this._neuralReadErrors = 0;
        this._neuralReadsSkipped = 0;
        this._lastNeuralSignals = null;

        // [NUEVO V9.3] Pull-up desde armonía neural
        this._neuralHarmonyActive = false;
        this._neuralHarmonyCycles = 0;
        this._neuralHarmonyPullUpApplied = 0;
        this._neuralHarmonyTotalPulled = 0;
        this._neuralHarmonyProductiveCycles = 0;
        this._lastNeuralBalance = 0.5;

        this._bloqueoSources = new Map();
        this._bloqueoHighSince = null;

        this._bloqueoResetCount = 0;
        this._fatigaResetCount = 0;
        this._bloqueoForcedResets = 0;

        this._baselinePullsCount = 0;
        this._saturationsApplied = 0;

        this._saturationsAppliedV8 = 0;
        this._forcedPullsApplied = 0;
        this._crossInhibitionsApplied = 0;
        this._hardClampsApplied = 0;

        this.calmBaseline = false;
        this._calmBaselineEnteredAt = null;
        this._calmBaselineCycles = 0;
        this._calmBaselineEntrances = 0;
        this._calmBaselineExits = 0;
        this._calmDriftApplied = 0;
        this._calmReturnDriftApplied = 0;
        this._minutesInCalmBaseline = 0;
        this._calmBaselineTotalMs = 0;
        this._calmBaselineHistory = [];
        this._calmBaselineMaxHistory = 30;
        this._lastCalmDriftAt = 0;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || { genotipo: 'humano' };
        this.setupCognitiveProfile();
        this.initializeState();
        this.setupCognitiveProcesses();
        this.setupGoalSystem();
        this._subscribeToMotivationEvents();
        this._subscribeToCalmEvents();

        systemCore.logSystem(
            '🧠 CognitiveSystem V9.3 inicializado ' +
            `(calma sostenida + drift rate=${CALM_DRIFT_RATE} cap=\u00b1${COGNITIVE_CALM_DRIFT_CAP} + ` +
            `neuralHarmonyPullUp=ON, threshold=${COGNITIVE_NEURAL_HARMONY_BALANCE_THRESHOLD})`
        );
    }

    _subscribeToCalmEvents() {
        try {
            systemCore.onEvent((event) => {
                if (!event || !event.type) return;
                if (event.type === 'coherence_calm_entered') {
                    this.enterCalmBaseline();
                }
                if (event.type === 'coherence_calm_exited') {
                    this.exitCalmBaseline(event.data?.reason || 'unknown');
                }
            });
        } catch (_) {}
    }

    // ============================================================
    // [V9.3] LECTURA DE SEÑALES NEURALES (extendida con balance)
    // ============================================================
    _readNeuralSignals(input) {
        const arch = systemCore.neuralArchitect;

        if (!arch || arch.built !== true) {
            this._neuralReadsSkipped++;
            return null;
        }

        if (typeof arch.getBehavioralSignals !== 'function') {
            this._neuralReadErrors++;
            return null;
        }

        try {
            const signals = arch.getBehavioralSignals();
            if (signals && Object.keys(signals).length > 0) {
                this._lastNeuralSignals = signals;
                this._lastNeuralReadAt = Date.now();
                input.neural = signals;
            }

            // [NUEVO V9.3] Capturar balance neural
            if (typeof arch.getNeuralBalance === 'function') {
                try {
                    const balance = arch.getNeuralBalance();
                    if (Number.isFinite(balance)) {
                        this._lastNeuralBalance = balance;
                    }
                } catch (_) {}
            }

            return signals;
        } catch (err) {
            this._neuralReadErrors++;
        }
        return null;
    }

    _subscribeToMotivationEvents() {
        try {
            systemCore.onEvent((event) => {
                if (!event || !event.type) return;
                try {
                    switch (event.type) {
                        case 'motivation_goal_created': this._onMotivationGoalCreated(event.data); break;
                        case 'motivation_goal_updated': this._onMotivationGoalUpdated(event.data); break;
                        case 'motivation_goal_completed': this._onMotivationGoalCompleted(event.data); break;
                        case 'motivation_goal_abandoned': this._onMotivationGoalAbandoned(event.data); break;
                    }
                } catch (err) {
                    this._syncErrors++;
                    if (process.env.NODE_ENV !== 'production') {
                        systemCore.logSystem(`⚠️ CognitiveSystem sync error: ${err.message}`, 'warning');
                    }
                }
            });
        } catch (err) {
            systemCore.logSystem(`⚠️ CognitiveSystem no pudo suscribirse: ${err.message}`, 'warning');
        }
    }

    _onMotivationGoalCreated(data) {
        if (!data?.goal) return;
        const mg = data.goal;
        if (this.goals.find(g => g.motivationGoalId === mg.id)) return;

        const cogGoal = {
            id: `cog_${mg.id}`,
            motivationGoalId: mg.id,
            type: mg.tipo,
            priority: mg.prioridad,
            description: mg.descripcion,
            progress: mg.progreso || 0,
            active: true,
            permanente: !!mg.permanente,
            emergent: !!mg.emergent,
            origin: mg.origin || 'motivation',
            originId: mg.originId,
            createdAt: systemCore.systemTime,
        };
        this.goals.push(cogGoal);
        this._syncedFromMotivation++;
        this._sortGoals();

        systemCore.dispatchEvent('cognitive_goals_synced', {
            action: 'add', goalId: cogGoal.id,
            totalGoals: this.goals.length, at: Date.now(),
        });
    }

    _onMotivationGoalUpdated(data) {
        if (!data?.goalId) return;
        const goal = this.goals.find(g => g.motivationGoalId === data.goalId);
        if (!goal) return;
        goal.progress = data.newProgress ?? goal.progress;
        goal.priority = data.newPriority ?? goal.priority;
    }

    _onMotivationGoalCompleted(data) {
        if (!data?.goalId) return;
        const goal = this.goals.find(g => g.motivationGoalId === data.goalId);
        if (!goal) return;
        goal.progress = 100;
        goal.active = false;
        goal.completed = true;
        goal.completedAt = Date.now();
        if (this.currentPlan?.motivationGoalId === data.goalId) {
            this.currentPlan.completed = true;
            this.currentPlan = null;
        }
    }

    _onMotivationGoalAbandoned(data) {
        if (!data?.goalId) return;
        const goal = this.goals.find(g => g.motivationGoalId === data.goalId);
        if (!goal) return;
        goal.active = false;
        goal.abandoned = true;
        goal.abandonedAt = Date.now();
    }

    _syncFromMotivation(input) {
        const now = Date.now();
        if (now - this._lastSyncAt < this._syncPollIntervalMs) return;
        this._lastSyncAt = now;

        try {
            const mot = systemCore.modules.get('motivation');
            if (!mot) return;
            const motGoals = mot.getCurrentGoals?.() || [];
            if (!Array.isArray(motGoals)) return;

            const activeMotIds = new Set();
            let added = 0;

            for (const mg of motGoals) {
                if (mg.completada || mg.abandonada) continue;
                activeMotIds.add(mg.id);

                let cogGoal = this.goals.find(g => g.motivationGoalId === mg.id);
                if (!cogGoal) {
                    cogGoal = {
                        id: `cog_${mg.id}`,
                        motivationGoalId: mg.id,
                        type: mg.tipo,
                        priority: mg.prioridad,
                        description: mg.descripcion,
                        progress: mg.progreso || 0,
                        active: true,
                        permanente: !!mg.permanente,
                        emergent: !!mg.emergent,
                        origin: mg.origin || 'motivation',
                        originId: mg.originId,
                        createdAt: systemCore.systemTime,
                    };
                    this.goals.push(cogGoal);
                    added++;
                } else {
                    cogGoal.priority = mg.prioridad;
                    cogGoal.progress = mg.progreso;
                }
            }

            const before = this.goals.length;
            this.goals = this.goals.filter(g => {
                if (g.permanente && g.id === 'cog_goal_survival') return true;
                if (!g.motivationGoalId) return true;
                return activeMotIds.has(g.motivationGoalId);
            });
            const removed = before - this.goals.length;

            if (added > 0 || removed > 0) {
                this._syncedFromMotivation += added;
                this._sortGoals();
                if (added > 0) {
                    systemCore.dispatchEvent('cognitive_goals_synced', {
                        added, removed, totalGoals: this.goals.length,
                        source: 'polling_backup', at: now,
                    });
                }
            }
        } catch (err) {
            this._syncErrors++;
        }
    }

    _sortGoals() {
        this.goals.sort((a, b) => {
            if (a.permanente && !b.permanente) return -1;
            if (b.permanente && !a.permanente) return 1;
            return (b.priority || 0) - (a.priority || 0);
        });
    }

    setupCognitiveProfile() {
        const g = this.config?.genotipo || 'humano';
        const profiles = {
            humano:     { attentionCapacity: 1.0, memoryEfficiency: 1.0, problemSolving: 1.0, decisionMaking: 1.0, learningRate: 1.0, cognitiveFlexibility: 1.0, creativityBaseline: 1.0, processingSpeed: 1.0, riskTaking: 1.0 },
            resiliente: { attentionCapacity: 1.1, memoryEfficiency: 1.2, problemSolving: 1.1, decisionMaking: 1.2, learningRate: 1.1, cognitiveFlexibility: 1.1, creativityBaseline: 1.0, processingSpeed: 1.05, riskTaking: 1.0 },
            vulnerable: { attentionCapacity: 0.8, memoryEfficiency: 0.7, problemSolving: 0.8, decisionMaking: 0.7, learningRate: 0.9, cognitiveFlexibility: 0.7, creativityBaseline: 0.9, processingSpeed: 0.85, riskTaking: 0.7 },
            audaz:      { attentionCapacity: 1.3, memoryEfficiency: 1.0, problemSolving: 1.2, decisionMaking: 1.4, learningRate: 1.0, cognitiveFlexibility: 1.3, creativityBaseline: 1.1, processingSpeed: 1.1, riskTaking: 1.5 },
            intelectual:{ attentionCapacity: 1.4, memoryEfficiency: 1.5, problemSolving: 1.6, decisionMaking: 1.3, learningRate: 1.4, cognitiveFlexibility: 1.2, creativityBaseline: 1.2, processingSpeed: 1.0, riskTaking: 0.9 },
            social:     { attentionCapacity: 1.1, memoryEfficiency: 1.3, problemSolving: 1.0, decisionMaking: 1.1, learningRate: 1.2, cognitiveFlexibility: 1.0, creativityBaseline: 1.1, processingSpeed: 1.05, riskTaking: 1.0 },
        };
        this.cognitiveProfile = profiles[g] || profiles.humano;
    }

    initializeState() {
        this.state = {
            atencion: 80, concentracion: 75, memoriaTrabajo: 70, velocidadProcesamiento: 65,
            razonamiento: 70, tomaDecisiones: 75, planificacion: 65, flexibilidad: 60,
            inhibicion: 70, memoriaCortoPlazo: 75, memoriaLargoPlazo: 80, memoriaProcedural: 70,
            aprendizaje: 70, retencion: 75, transferencia: 60, autoconciencia: 65, monitoreo: 70, regulacion: 60,
            fatiga: 20, estres: 25, carga: 30, fluidez: 65, curiosidad: 50, creatividad: 40,
            intuicion: 45, sabiduria: 30, complejidad: 0.5, eficiencia: 0.7, adaptabilidad: 0.6,
            profundidad: 0.5, flow: 0, bloqueo: 0, iluminacion: 0, duda: 20,
        };
        this.workingMemory = new ManipulableWorkingMemory(7);
        this.cognitiveLoad = 0;
        this.attentionFocus = 'general';
        this.attentionHistory = [];
        this.thoughtHistory = [];
        this.insightMoments = [];
        this.creativeSpikes = 0;
        this.lastUpdateTime = systemCore.systemTime;
        this._pendingThoughts = [];
        this._pendingDecisions = [];
        this._lastThoughtAt = -Infinity;
        this._thoughtTheme = null;
        this._thoughtMomentum = 0;
        this._criticalCooldown = 0;
        this._lastSyncAt = 0;
        this._lastReflectionAt = 0;
        this._bloqueoSources.clear();
        this._bloqueoResetCount = 0;
        this._fatigaResetCount = 0;
        this._bloqueoHighSince = null;
        this._bloqueoForcedResets = 0;
        this._baselinePullsCount = 0;
        this._saturationsApplied = 0;
        this._saturationsAppliedV8 = 0;
        this._forcedPullsApplied = 0;
        this._crossInhibitionsApplied = 0;
        this._hardClampsApplied = 0;
        this.calmBaseline = false;
        this._calmBaselineEnteredAt = null;
        this._calmBaselineCycles = 0;
        this._calmBaselineEntrances = 0;
        this._calmBaselineExits = 0;
        this._calmDriftApplied = 0;
        this._calmReturnDriftApplied = 0;
        this._minutesInCalmBaseline = 0;
        this._calmBaselineTotalMs = 0;
        this._calmBaselineHistory = [];
        this._lastCalmDriftAt = 0;

        // [NUEVO V9.3] Reset de armonía neural
        this._neuralHarmonyActive = false;
        this._neuralHarmonyCycles = 0;
        this._neuralHarmonyPullUpApplied = 0;
        this._neuralHarmonyTotalPulled = 0;
        this._neuralHarmonyProductiveCycles = 0;
        this._lastNeuralBalance = 0.5;
    }

    setupCognitiveProcesses() {
        const proc = {
            perception: { capacity: 100, load: 0, priority: 3 },
            attention: { capacity: 100, load: 0, priority: 4 },
            memory: { capacity: 100, load: 0, priority: 2 },
            reasoning: { capacity: 100, load: 0, priority: 3 },
            decision: { capacity: 80, load: 0, priority: 5 },
            planning: { capacity: 60, load: 0, priority: 4 },
            metacognition: { capacity: 70, load: 0, priority: 2 },
            creativity: { capacity: 50, load: 0, priority: 3 },
        };
        for (const k of Object.keys(proc)) {
            this.cognitiveProcesses.set(k, { ...proc[k], efficiency: 1.0, description: k });
        }
    }

    setupGoalSystem() {
        this.goals = [{
            id: 'cog_goal_survival',
            motivationGoalId: 'goal_survival',
            type: 'supervivencia',
            priority: 10,
            description: 'Mantener homeostasis',
            progress: 0,
            active: true,
            permanente: true,
            origin: 'predefined',
            createdAt: systemCore.systemTime,
        }];
    }

    onEvent(cb) { this.eventListeners.push(cb); }

    emitEvent(type, data) {
        const payload = { type, data, module: 'cognitive', simTime: systemCore.systemTime };
        for (const cb of this.eventListeners) {
            try { cb(payload); } catch (err) { console.error('❌ cog listener:', err); }
        }
    }

    // ============================================================
    // API DE BASELINE DE CALMA COGNITIVA
    // ============================================================
    enterCalmBaseline() {
        if (this.calmBaseline) return;

        this.calmBaseline = true;
        this._calmBaselineEnteredAt = Date.now();
        this._calmBaselineEntrances++;

        this._calmBaselineHistory.push({
            action: 'enter',
            at: this._calmBaselineEnteredAt,
        });
        if (this._calmBaselineHistory.length > this._calmBaselineMaxHistory) {
            this._calmBaselineHistory.shift();
        }

        systemCore.dispatchEvent('cognitive_calm_baseline_entered', {
            at: this._calmBaselineEnteredAt,
        });

        systemCore.logSystem(
            '🕊️ CognitiveSystem: baseline de calma cognitiva ACTIVADO — mente clara, sin ruido',
            'system'
        );

        const ia = systemCore.internalAI;
        if (ia?.selfModel) {
            ia.selfModel.recordEvent('mi mente empieza a pensar desde la calma');
            ia.selfModel.addBelief('puedo pensar con claridad sin acelerarme', 0.6);
        }
    }

    exitCalmBaseline(reason = 'unknown') {
        if (!this.calmBaseline) return;

        const now = Date.now();
        const duration = this._calmBaselineEnteredAt
            ? now - this._calmBaselineEnteredAt
            : 0;

        this.calmBaseline = false;
        this._calmBaselineExits++;
        this._calmBaselineTotalMs += duration;
        this._minutesInCalmBaseline += duration / 60000;
        this._calmBaselineEnteredAt = null;

        this._calmBaselineHistory.push({
            action: 'exit',
            reason,
            at: now,
            durationMs: duration,
        });
        if (this._calmBaselineHistory.length > this._calmBaselineMaxHistory) {
            this._calmBaselineHistory.shift();
        }

        systemCore.dispatchEvent('cognitive_calm_baseline_exited', {
            reason,
            durationMs: duration,
            at: now,
        });

        systemCore.logSystem(
            `🌊 CognitiveSystem: baseline de calma cognitiva DESACTIVADO (${reason}, ` +
            `duró ${(duration / 1000).toFixed(1)}s)`,
            'system'
        );
    }

    isInCalmBaseline() {
        return this.calmBaseline;
    }

    getEffectiveCognitiveBaseline(field) {
        if (this.calmBaseline && COGNITIVE_CALM_BASELINE_TARGETS[field] !== undefined) {
            const normal = COGNITIVE_BASELINES[field] ?? 50;
            const calm = COGNITIVE_CALM_BASELINE_TARGETS[field];
            return normal * 0.3 + calm * 0.7;
        }
        return COGNITIVE_BASELINES[field] ?? 50;
    }

    // ============================================================
    // DRIFT DE CALMA ACELERADO
    // ============================================================
    _applyCognitiveCalmDrift(dt) {
        if (!this.calmBaseline) return;

        const now = Date.now();
        if (now - this._lastCalmDriftAt < 500) return;
        const realDt = (now - this._lastCalmDriftAt) / 1000;
        this._lastCalmDriftAt = now;

        const driftRate = CALM_DRIFT_RATE * realDt;

        for (const field of Object.keys(COGNITIVE_CALM_BASELINE_TARGETS)) {
            const current = this.state[field];
            if (typeof current !== 'number') continue;
            if (!Number.isFinite(current)) continue;

            const target = COGNITIVE_CALM_BASELINE_TARGETS[field];
            const diff = target - current;

            if (Math.abs(diff) < 1) continue;

            const drift = diff * driftRate;
            const capped = Math.max(-COGNITIVE_CALM_DRIFT_CAP, Math.min(COGNITIVE_CALM_DRIFT_CAP, drift));

            this.state[field] = current + capped;
            this._calmDriftApplied++;
        }

        for (const field of Object.keys(COGNITIVE_CALM_BASELINE_TARGETS)) {
            if (typeof this.state[field] === 'number') {
                this.state[field] = Math.max(0, Math.min(100, this.state[field]));
            }
        }

        for (const field of RATIO_FIELD_SET) {
            if (typeof this.state[field] === 'number') {
                this.state[field] = _clamp01(this.state[field], 0.5);
            }
        }

        this._calmBaselineCycles++;
    }

    _applyCognitiveCalmReturnDrift(dt) {
        if (this.calmBaseline) return;
        if (this._minutesInCalmBaseline === 0) return;

        const now = Date.now();
        if (now - this._lastCalmDriftAt < 500) return;
        const realDt = (now - this._lastCalmDriftAt) / 1000;
        this._lastCalmDriftAt = now;

        const returnRate = CALM_RETURN_RATE * realDt;

        for (const field of Object.keys(COGNITIVE_CALM_BASELINE_TARGETS)) {
            const current = this.state[field];
            if (typeof current !== 'number') continue;

            const target = COGNITIVE_BASELINES[field] ?? 50;
            const diff = target - current;

            if (Math.abs(diff) < 1) continue;

            const drift = diff * returnRate;
            const capped = Math.max(-1, Math.min(1, drift));

            this.state[field] = current + capped;
            this._calmReturnDriftApplied++;
        }
    }

    // ============================================================
    // UPDATE PRINCIPAL
    // ============================================================
    update(input, deltaTime) {
        this.lastUpdateTime = systemCore.systemTime;
        if (!input || !input.biochemical || !input.emotional) return this.getState();

        this._readNeuralSignals(input);

        this._computeAffectiveTint(input);
        this.calculateBasalCapacities(input.biochemical);
        this.applyEmotionalInfluences(input.emotional, deltaTime);
        if (input.personality) this.applyPersonalityInfluence(input.personality, deltaTime);

        this.updateCognitiveProcesses();
        this.manageCognitiveLoad(deltaTime);
        this.processCreativityAndInsight(deltaTime);
        this.updateCuriosity(input, deltaTime);
        this.processThoughts(deltaTime, input.emotional);
        this.updateMetacognition(deltaTime);
        this.applyCognitiveHomeostasis(deltaTime);

        this._applyCognitiveCrossInhibition(deltaTime);
        this._applyBidirectionalHomeostasis(deltaTime);
        this._applyForcedPullDown(deltaTime);

        // [NUEVO V9.3] Pull-up desde armonía neural
        this._applyNeuralHarmonyPullUp(deltaTime);

        if (this.calmBaseline) {
            this._applyCognitiveCalmDrift(deltaTime);
        } else if (this._minutesInCalmBaseline > 0) {
            this._applyCognitiveCalmReturnDrift(deltaTime);
        }

        this._maybeManipulateWorkingMemory(input, deltaTime);
        this._maybeGenerateEmergentGoal(input, deltaTime);

        this._syncFromMotivation(input);
        this.operationGenesis.decay(deltaTime);

        systemCore.queuePersistence('cognitive', () => {
            if (systemCore.database?.isInitialized) {
                return systemCore.database.saveCognitiveState({
                    ...this.state,
                    sim_time: systemCore.systemTime
                });
            }
        });

        if (this._pendingThoughts.length > 0 || this._pendingDecisions.length > 0) {
            systemCore.queuePersistence('cognitive-batch', async () => {
                const db = systemCore.database;
                if (!db?.isInitialized) {
                    this._pendingThoughts.length = 0;
                    this._pendingDecisions.length = 0;
                    return;
                }
                const thoughts = this._pendingThoughts.splice(0);
                const decisions = this._pendingDecisions.splice(0);
                for (const t of thoughts) { try { await db.saveThought(t); } catch (_) {} }
                for (const d of decisions) { try { await db.saveDecision(d); } catch (_) {} }
            });
        }

        this._checkCriticalConditions();
        return this.getState();
    }

    updateSlow(input, slowDelta) {
        this.processGoalsAndPlanning(input, slowDelta);
        if (this.currentPlan) this.executePlan(this.currentPlan, slowDelta);

        if (this.lastUpdateTime - this._lastMetacognitionAt >= 2) {
            this._lastMetacognitionAt = this.lastUpdateTime;
            this._updateMetacognitionSlow();
        }

        const now = Date.now();
        if (now - this._lastReflectionAt >= 300000) {
            this._lastReflectionAt = now;
            this._reflectOnCognitiveGoals();
        }

        this._criticalCooldown = Math.max(0, this._criticalCooldown - slowDelta);
    }

    _reflectOnCognitiveGoals() {
        const reflection = {
            at: Date.now(),
            total: this.goals.length,
            stalled: [], active: 0, completed: 0, abandoned: 0,
        };

        for (const g of this.goals) {
            if (g.permanente) continue;
            if (g.completed) { reflection.completed++; continue; }
            if (g.abandoned) { reflection.abandoned++; continue; }
            if (!g.active) continue;
            reflection.active++;

            const stalled = g.progress < 5 && (Date.now() - (g.createdAt || 0)) > 600000;
            if (stalled) {
                reflection.stalled.push({
                    id: g.id, description: g.description,
                    progress: g.progress, origin: g.origin,
                });
            }
        }

        this._reflectionsCount++;

        if (reflection.stalled.length > 0) {
            systemCore.dispatchEvent('cognitive_goal_reflection', reflection);
            const ia = systemCore.internalAI;
            if (ia?.selfModel && reflection.stalled.length >= 2) {
                ia.selfModel.addBelief(
                    `tengo ${reflection.stalled.length} planes sin avanzar`,
                    0.5
                );
            }
        }

        return reflection;
    }

    // ============================================================
    // SATURACIÓN POSITIVA UNIVERSAL
    // ============================================================
    _applyPositiveSaturation(delta, cap) {
        if (!Number.isFinite(delta) || delta <= 0) return delta;

        const current = this.state[cap];
        if (!Number.isFinite(current)) return delta;

        if (current <= SATURATION_THRESHOLD) return delta;

        const satFactor = Math.max(0, 1 - (current - SATURATION_THRESHOLD) / (SATURATION_HARD - SATURATION_THRESHOLD));
        if (satFactor < 1) {
            this._saturationsAppliedV8++;
        }
        return delta * satFactor;
    }

    _applyNegativeSaturation(delta, cap) {
        if (!Number.isFinite(delta) || delta >= 0) return delta;

        const current = this.state[cap];
        if (!Number.isFinite(current)) return delta;

        const floor = 100 - SATURATION_HARD;
        if (current >= floor) return delta;

        const satFactor = Math.max(0, 1 - (floor - current) / (floor - 0));
        if (satFactor < 1) this._saturationsAppliedV8++;
        return delta * satFactor;
    }

    // ============================================================
    // PULL-DOWN EXPONENCIAL
    // ============================================================
    _applyBaselinePullDown(dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;

        for (const [cap, _normalBaseline] of Object.entries(COGNITIVE_BASELINES)) {
            const current = this.state[cap];
            if (typeof current !== 'number' || !Number.isFinite(current)) continue;

            const baseline = this.getEffectiveCognitiveBaseline(cap);
            const diff = baseline - current;
            const absDiff = Math.abs(diff);

            if (absDiff < BASELINE_DEADBAND) continue;

            const amplification = 1 + Math.pow(absDiff / BASELINE_AMP_DIVISOR, 1.5);
            const pull = diff * BASELINE_PULL_RATE * amplification * dt;

            const newValue = _clampRange(current + pull, 0, 100, current);
            this.state[cap] = newValue;
            this._baselinePullsCount++;
        }

        for (const [cap, baseline] of Object.entries(RATIO_BASELINES)) {
            const current = this.state[cap];
            if (typeof current !== 'number' || !Number.isFinite(current)) continue;

            const diff = baseline - current;
            if (Math.abs(diff) < 0.05) continue;

            const pull = diff * BASELINE_PULL_RATE * dt;
            this.state[cap] = _clamp01(current + pull, current);
            this._baselinePullsCount++;
        }
    }

    // ============================================================
    // TIRÓN FORZADO
    // ============================================================
    _applyForcedPullDown(dt) {
        const forcedPullRate = this.calmBaseline
            ? FORCED_PULL_RATE_CALM
            : FORCED_PULL_RATE;
        const pullRate = forcedPullRate * dt;

        const forcedFields = [
            'aprendizaje', 'curiosidad', 'creatividad', 'autoconciencia',
            'monitoreo', 'regulacion', 'iluminacion', 'atencion',
            'concentracion', 'fluidez', 'razonamiento', 'memoriaTrabajo',
        ];

        for (const field of forcedFields) {
            const v = this.state[field];
            if (typeof v !== 'number' || !Number.isFinite(v)) continue;

            if (v > FORCED_PULL_THRESHOLD) {
                const baseline = COGNITIVE_BASELINES[field] ?? 60;
                const safeCeiling = Math.min(75, baseline + 15);
                const drop = Math.min(v - safeCeiling, pullRate);
                if (drop > 0) {
                    this.state[field] = v - drop;
                    this._forcedPullsApplied++;
                }
            }
        }
    }

    // ============================================================
    // [NUEVO V9.3] PULL-UP DESDE ARMONÍA NEURAL
    // ============================================================
    /**
     * Cuando el sustrato neural está en balance ≈0.5 (armonía),
     * empuja el estado RAW hacia arriba en los campos que sostienen
     * la concentración, y hacia abajo en los que la inhiben.
     *
     * La tasa escala con la cercanía al balance (más cerca = más
     * rápido). Se llama DESPUÉS de `_applyForcedPullDown` para que
     * no haya conflicto. Los targets (72, 70, etc.) están por debajo
     * del safe ceiling (75), así que el pull-up no dispara el pull-down.
     */
    _applyNeuralHarmonyPullUp(dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;

        const balance = this._lastNeuralBalance;
        if (!Number.isFinite(balance)) return;

        const deviation = Math.abs(balance - 0.5);
        if (deviation >= COGNITIVE_NEURAL_HARMONY_BALANCE_THRESHOLD) {
            this._neuralHarmonyActive = false;
            return;
        }

        this._neuralHarmonyActive = true;
        this._neuralHarmonyCycles++;

        // Factor de armonía: 1.0 en balance=0.5, 0.0 en threshold
        const harmonyFactor = 1 - (deviation / COGNITIVE_NEURAL_HARMONY_BALANCE_THRESHOLD);
        const rate = COGNITIVE_NEURAL_HARMONY_PULL_UP_RATE * harmonyFactor * dt;

        let totalPulled = 0;

        // ---- Pull-up de campos cognitivos ----
        for (const [field, target] of Object.entries(NEURAL_HARMONY_TARGETS_UP)) {
            const current = this.state[field];
            if (typeof current !== 'number' || !Number.isFinite(current)) continue;
            if (current >= target) continue;

            const diff = target - current;
            const rawPull = diff * rate + rate * 0.5;
            const pull = Math.min(diff, rawPull);

            if (pull > 0) {
                this.state[field] = Math.min(100, current + pull);
                totalPulled += pull;
                this._neuralHarmonyPullUpApplied++;
            }
        }

        // ---- Pull-down de campos estresantes ----
        for (const [field, target] of Object.entries(NEURAL_HARMONY_TARGETS_DOWN)) {
            const current = this.state[field];
            if (typeof current !== 'number' || !Number.isFinite(current)) continue;
            if (current <= target) continue;

            const diff = current - target;
            const rawPull = diff * rate + rate * 0.5;
            const pull = Math.min(diff, rawPull);

            if (pull > 0) {
                this.state[field] = Math.max(0, current - pull);
                totalPulled += pull;
                this._neuralHarmonyPullUpApplied++;
            }
        }

        this._neuralHarmonyTotalPulled += totalPulled;
        if (totalPulled > 0.1) this._neuralHarmonyProductiveCycles++;
    }

    // ============================================================
    // CROSS-INHIBITION COGNITIVA
    // ============================================================
    _applyCognitiveCrossInhibition(dt) {
        const s = this.state;
        const factor = dt * 0.5;

        for (const rule of CROSS_INHIBITION_RULES) {
            const sourceValue = s[rule.source];
            if (typeof sourceValue !== 'number') continue;
            if (sourceValue <= rule.threshold) continue;

            const excess = (sourceValue - rule.threshold) / (100 - rule.threshold);
            const suppression = excess * rule.rate * factor;

            for (const target of rule.targets) {
                if (typeof s[target] !== 'number') continue;
                if (s[target] <= 0) continue;

                const drop = Math.min(s[target], suppression);
                if (drop > 0) {
                    s[target] = Math.max(0, s[target] - drop);
                    this._crossInhibitionsApplied++;
                }
            }
        }
    }

    // ============================================================
    // HOMEOSTASIS BIDIRECCIONAL
    // ============================================================
    _applyBidirectionalHomeostasis(deltaTime) {
        if (!Number.isFinite(deltaTime) || deltaTime <= 0) return;

        const now = Date.now();
        const SOURCE_TTL_MS = 30000;

        for (const [source, at] of this._bloqueoSources) {
            if (now - at > SOURCE_TTL_MS) {
                this._bloqueoSources.delete(source);
            }
        }

        const hasCarga = (this.state.carga ?? 0) > 70;
        const hasEstres = (this.state.estres ?? 0) > 60;
        const hasFatiga = (this.state.fatiga ?? 0) > 70;

        if (hasCarga) this._bloqueoSources.set('carga', now);
        if (hasEstres) this._bloqueoSources.set('estres', now);
        if (hasFatiga) this._bloqueoSources.set('fatiga', now);

        const hasActiveSource = this._bloqueoSources.size > 0;

        if (this.state.bloqueo > 80) {
            if (!this._bloqueoHighSince) {
                this._bloqueoHighSince = now;
            }
        } else if (this.state.bloqueo < 50) {
            this._bloqueoHighSince = null;
        }

        const stuck = this._bloqueoHighSince && (now - this._bloqueoHighSince) > 30000;

        if (stuck) {
            const current = this.state.bloqueo ?? 0;
            const drop = Math.min(current - 50, 5 * deltaTime);
            this.state.bloqueo = Math.max(50, current - drop);

            if (this.state.bloqueo <= 50) {
                this._bloqueoSources.clear();
                this._bloqueoHighSince = null;
                this._bloqueoForcedResets++;
            }
        } else if (!hasActiveSource) {
            const current = this.state.bloqueo ?? 0;
            if (current > 1) {
                const reduction = Math.min(current, 2.0 * deltaTime);
                this.state.bloqueo = Math.max(0, current - reduction);
                this._bloqueoResetCount++;
            } else if (current > 0) {
                this.state.bloqueo = 0;
            }
        } else {
            const current = this.state.bloqueo ?? 0;
            this.state.bloqueo = Math.max(0, current - 0.3 * deltaTime);
        }

        const fatigaInputs = (this.cognitiveLoad > 50) || hasFatiga;
        if (!fatigaInputs) {
            const current = this.state.fatiga ?? 0;
            if (current > 1) {
                const reduction = Math.min(current, 1.5 * deltaTime);
                this.state.fatiga = Math.max(0, current - reduction);
                this._fatigaResetCount++;
            } else if (current > 0) {
                this.state.fatiga = 0;
            }
        }

        const estresInputs = (this.state.carga ?? 0) > 60 ||
                             (this.state.estres ?? 0) > 60;
        if (!estresInputs && (this.state.estres ?? 0) > 1) {
            this.state.estres = Math.max(0, this.state.estres - 1.2 * deltaTime);
        }

        if ((this.state.carga ?? 0) < 40 && (this.state.duda ?? 0) > 1) {
            this.state.duda = Math.max(0, this.state.duda - 1.0 * deltaTime);
        }

        if ((this.state.iluminacion ?? 0) > 0.5 && (this.state.insight ?? 0) < 30) {
            this.state.iluminacion = Math.max(0, this.state.iluminacion - 0.5 * deltaTime);
        }

        this._applyBaselinePullDown(deltaTime);

        this.state.bloqueo = _clampRange(this.state.bloqueo, 0, 100, 0);
        this.state.fatiga = _clampRange(this.state.fatiga, 0, 100, 0);
        this.state.estres = _clampRange(this.state.estres, 0, 100, 0);
        this.state.duda = _clampRange(this.state.duda, 0, 100, 0);
        this.state.iluminacion = _clampRange(this.state.iluminacion, 0, 100, 0);
    }

    // ============================================================
    // [V9.3] TINT AFECTIVO CON HARMONY BONUS
    // ============================================================
    _computeAffectiveTint(input) {
        const estres = (this.state.estres || 0) / 100;
        const fatiga = (this.state.fatiga || 0) / 100;
        const carga = (this.state.carga || 0) / 100;
        const ansiedad = (input.emotional?.ansiedad ?? 0) / 100;
        const alegria = (input.emotional?.alegria ?? 0) / 100;

        const neural = input.neural || {};
        const neuralFear = neural.fear ?? 0;
        const neuralAlertness = neural.alertness ?? 0.5;
        const neuralCalm = neural.calm ?? 0.5;

        // ============================================================
        // [NUEVO V9.3] BONUS DE ARMONÍA NEURAL
        // ============================================================
        // Si el sustrato está en balance ≈0.5, se añade un multiplicador
        // positivo al tint de atención, concentración, razonamiento,
        // fluidez y memoria de trabajo. Compensa la reducción que
        // neuralFear impone cuando el sustrato está agitado.
        // ============================================================
        let harmonyBonus = 0;
        try {
            const balance = this._lastNeuralBalance;
            if (Number.isFinite(balance)) {
                const dev = Math.abs(balance - 0.5);
                if (dev < COGNITIVE_NEURAL_HARMONY_BALANCE_THRESHOLD) {
                    harmonyBonus = (1 - dev / COGNITIVE_NEURAL_HARMONY_BALANCE_THRESHOLD) *
                                   COGNITIVE_NEURAL_HARMONY_TINT_BONUS_MAX;
                }
            }
        } catch (_) {}

        const tint = {
            atencion:      (1 - estres * 0.4 - ansiedad * 0.2 - neuralFear * 0.15 + neuralAlertness * 0.1) * (1 + harmonyBonus),
            concentracion: (1 - estres * 0.3 - neuralFear * 0.1) * (1 + harmonyBonus),
            carga:         1 + estres * 0.5 + carga * 0.3 + neuralFear * 0.15,
            memoriaTrabajo: (1 - fatiga * 0.3 - ansiedad * 0.2) * (1 + harmonyBonus * 0.8),
            fluidez:       (1 - estres * 0.3 - fatiga * 0.2 + alegria * 0.2 + neuralCalm * 0.15) * (1 + harmonyBonus * 0.8),
            creatividad:   1 + alegria * 0.3 - estres * 0.2 - neuralFear * 0.1,
            estres:        1 + ansiedad * 0.5 + neuralFear * 0.2,
            razonamiento:  (1 - ansiedad * 0.3) * (1 + harmonyBonus * 0.6),
        };

        for (const k of Object.keys(tint)) {
            tint[k] = _clampRange(tint[k], 0.2, 2.0, 1.0);
        }

        this._affectiveTint = tint;
    }

    _maybeManipulateWorkingMemory(input, dt) {
        const neuralFocus = input.neural?.focus ?? 0.5;
        const baseChance = 0.02 * dt * 1000;
        const chance = baseChance * (0.5 + neuralFocus);

        if (Math.random() > chance) return;
        if (this.workingMemory.items.length < 2) return;

        const ops = ['criticize', 'deform', 'combine'];
        const op = ops[Math.floor(Math.random() * ops.length)];

        let result = null;
        if (op === 'criticize') {
            const item = this.workingMemory.items[Math.floor(Math.random() * this.workingMemory.items.length)];
            result = this.workingMemory.criticize(item.id, ['general', 'factual', 'emotional'][Math.floor(Math.random() * 3)]);
        } else if (op === 'deform') {
            const item = this.workingMemory.items[Math.floor(Math.random() * this.workingMemory.items.length)];
            result = this.workingMemory.deform(item.id, ['invert', 'exaggerate', 'metaphor', 'absurd'][Math.floor(Math.random() * 4)]);
        } else if (op === 'combine') {
            const items = this.workingMemory.items.slice(-3);
            if (items.length >= 2) {
                result = this.workingMemory.combine(items.slice(0, 2).map(i => i.id), ['and', 'contrasts'][Math.floor(Math.random() * 2)]);
            }
        }

        if (result) this.workingMemory.add(result);
    }

    _maybeGenerateEmergentGoal(input, dt) {
        const neuralFear = input.neural?.fear ?? 0;
        const neuralReward = input.neural?.reward ?? 0;

        const chancePerSecond = 0.005;
        const chance = chancePerSecond * dt;

        if (neuralReward > 0.7 && Math.random() < chance) {
            if (!this.goals.some(g => g.origin === 'neural_reward' && g.active)) {
                this.goals.push({
                    id: `cog_neural_${Date.now()}`,
                    type: 'explorar',
                    description: 'Explorar lo que me está dando recompensa',
                    impulse: 'curiosidad',
                    priority: 6,
                    progress: 0,
                    active: true,
                    emergent: true,
                    origin: 'neural_reward',
                    originId: 'reward',
                    createdAt: this.lastUpdateTime,
                });
                this.emitEvent('emergent_goal', {
                    description: 'Explorar recompensa neural',
                    origin: 'neural_reward',
                });
            }
        }

        if (neuralFear > 0.7 && Math.random() < chance) {
            if (!this.goals.some(g => g.origin === 'neural_fear' && g.active)) {
                this.goals.push({
                    id: `cog_neural_fear_${Date.now()}`,
                    type: 'proteger',
                    description: 'Alejarme de lo que me está generando miedo',
                    impulse: 'seguridad',
                    priority: 7,
                    progress: 0,
                    active: true,
                    emergent: true,
                    origin: 'neural_fear',
                    originId: 'fear',
                    createdAt: this.lastUpdateTime,
                });
                this.emitEvent('emergent_goal', {
                    description: 'Protegerme de lo que me asusta',
                    origin: 'neural_fear',
                });
            }
        }

        const kgChancePerSecond = 0.003;
        if (Math.random() > kgChancePerSecond * dt) return;

        const ia = systemCore.internalAI;
        if (!ia?.kg) return;

        const attention = ia.attention || this.attentionFocus;
        if (!attention) return;
        if (this.goals.some(g => g.originId === attention && g.origin === 'kg_direct')) return;

        const neighbors = ia.kg.neighbors(attention, 5);
        if (neighbors.length === 0) return;

        const chosen = neighbors[Math.floor(Math.random() * Math.min(3, neighbors.length))];

        const goal = {
            id: `cog_emergent_${Date.now()}`,
            type: 'explorar',
            description: `Explorar: ${chosen.concept}`,
            impulse: this.state.curiosidad > 50 ? 'curiosidad' : 'exploracion',
            priority: 5 + (chosen.weight || 0.5) * 3,
            progress: 0,
            active: true,
            emergent: true,
            origin: 'kg_direct',
            originId: chosen.concept,
            createdAt: this.lastUpdateTime,
        };

        this.goals.push(goal);

        this.emitEvent('emergent_goal', {
            description: goal.description,
            origin: 'kg_direct',
            concept: chosen.concept,
        });
    }

    calculateBasalCapacities(bio) {
        const base = {
            atencion: 80, concentracion: 75, memoriaTrabajo: 70, velocidadProcesamiento: 65,
            razonamiento: 70, tomaDecisiones: 75, planificacion: 65, flexibilidad: 60, inhibicion: 70
        };
        const mod = {
            oxigeno: (bio.oxigeno ?? 50) / 100,
            energia: (bio.energia ?? 50) / 100,
            glucosa: Math.min(1.0, (bio.glucosa ?? 50) / 100),
            toxicidad: 1 - ((bio.toxicidad ?? 0) / 200),
            cortisol: 1 - ((bio.cortisol ?? 0) / 150),
            dopamina: (bio.dopamina ?? 50) / 100,
            noradrenalina: (bio.noradrenalina ?? 50) / 100,
            serotonina: (bio.serotonina ?? 50) / 100
        };
        const bf = Object.values(mod).reduce((p, f) => p * f, 1);

        for (const cap of Object.keys(base)) {
            let v = base[cap];
            v *= this.mapCapacityToProfile(cap);
            v *= (0.4 + bf * 0.6);
            v *= 1 - ((this.state.fatiga || 0) / 200);
            v *= 1 + (this.state.flow || 0) * 0.2;
            this.state[cap] = _clampRange(v, 0, 100, 50);
        }

        this.applyNeurotransmitterEffects(bio);
    }

    applyNeurotransmitterEffects(bio) {
        const ntEffects = {
            dopamina: { atencion: 0.3, concentracion: 0.2, aprendizaje: 0.4, creatividad: 0.3, curiosidad: 0.2, insight: 0.15 },
            noradrenalina: { atencion: 0.5, velocidadProcesamiento: 0.3, tomaDecisiones: 0.2 },
            acetilcolina: { memoriaTrabajo: 0.4, aprendizaje: 0.5, atencion: 0.3, profundidad: 0.3 },
            serotonina: { tomaDecisiones: 0.2, flexibilidad: 0.3, inhibicion: 0.2 },
            cortisol: { atencion: -0.4, memoriaTrabajo: -0.3, tomaDecisiones: -0.5, flexibilidad: -0.3, creatividad: -0.2, insight: -0.3 },
            gaba: { concentracion: 0.2, estres: -0.3, inhibicion: 0.3, bloqueo: -0.2 },
            glutamato: { aprendizaje: 0.2, razonamiento: 0.2, complejidad: 0.1 }
        };
        for (const nt of Object.keys(ntEffects)) {
            const level = (bio[nt] ?? 50) / 100;
            for (const cap of Object.keys(ntEffects[nt])) {
                if (this.state[cap] === undefined) continue;
                let delta = ntEffects[nt][cap] * level * 9;
                if (!Number.isFinite(delta)) continue;

                if (delta > 0) {
                    delta = this._applyPositiveSaturation(delta, cap);
                } else {
                    delta = this._applyNegativeSaturation(delta, cap);
                }

                this.state[cap] = _clampRange(this.state[cap] + delta, 0, 100, this.state[cap]);
            }
        }
    }

    applyEmotionalInfluences(emo, dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;

        const effects = {
            alegria: { aprendizaje: 0.2, flexibilidad: 0.3, fluidez: 0.4, creatividad: 0.3, insight: 0.15 },
            tristeza: { atencion: -0.3, memoriaTrabajo: -0.2, velocidadProcesamiento: -0.2, curiosidad: -0.2 },
            miedo: { atencion: 0.4, concentracion: -0.2, tomaDecisiones: -0.3, flexibilidad: -0.2, bloqueo: 0.2 },
            ira: { velocidadProcesamiento: 0.3, flexibilidad: -0.4, inhibicion: -0.5, razonamiento: -0.2 },
            ansiedad: { atencion: -0.5, memoriaTrabajo: -0.4, tomaDecisiones: -0.6, planificacion: -0.3, bloqueo: 0.3 },
            confianza: { tomaDecisiones: 0.4, autoconciencia: 0.3, planificacion: 0.2, flexibilidad: 0.15 },
            sorpresa: { atencion: 0.3, curiosidad: 0.3, insight: 0.2, fluidez: 0.15 },
            frustracion: { bloqueo: 0.3, creatividad: -0.2, flexibilidad: -0.2 }
        };

        const emotionSaturation = {};
        for (const em of Object.keys(effects)) {
            const level = (emo[em] ?? 0) / 100;
            let factor = level;
            if (level > 0.7) {
                factor = 0.7 + (level - 0.7) * 0.5;
            }
            emotionSaturation[em] = factor;
        }

        for (const em of Object.keys(effects)) {
            const factor = emotionSaturation[em];
            if (!Number.isFinite(factor) || factor <= 0) continue;

            for (const cap of Object.keys(effects[em])) {
                if (this.state[cap] === undefined) continue;
                let delta = effects[em][cap] * factor * dt * 10;
                if (!Number.isFinite(delta)) continue;

                if (delta > 0) {
                    delta = this._applyPositiveSaturation(delta, cap);
                } else {
                    delta = this._applyNegativeSaturation(delta, cap);
                }

                this.state[cap] = _clampRange(this.state[cap] + delta, 0, 100, this.state[cap]);

                if (cap === 'bloqueo' && delta > 2.0) {
                    this._bloqueoSources.set(`emotion:${em}`, Date.now());
                }
            }
        }

        const challenge = this.state.carga || 30;
        const skill = (this.state.atencion + this.state.concentracion) / 2;
        if (challenge > 40 && skill > 40 && Math.abs(challenge - skill) < 15) {
            this.state.flow = _clampRange((this.state.flow || 0) + 0.5 * dt, 0, 1, 0);
        } else {
            this.state.flow = _clampRange((this.state.flow || 0) - 0.3 * dt, 0, 1, 0);
        }
    }

    applyPersonalityInfluence(p, dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;
        const t = p.traits || {};

        const applyWithSat = (cap, delta) => {
            if (this.state[cap] === undefined) return;
            let d = delta;
            if (d > 0) d = this._applyPositiveSaturation(d, cap);
            else d = this._applyNegativeSaturation(d, cap);
            this.state[cap] = _clampRange(this.state[cap] + d, 0, 100, this.state[cap]);
        };

        if (t.openness !== undefined) {
            const f = (t.openness - 0.5) * 2;
            applyWithSat('creatividad', f * 3 * dt);
            applyWithSat('curiosidad', f * 4 * dt);
        }
        if (t.conscientiousness !== undefined) {
            const f = (t.conscientiousness - 0.5) * 2;
            applyWithSat('planificacion', f * 4 * dt);
            applyWithSat('concentracion', f * 3 * dt);
        }
        if (t.extraversion !== undefined) {
            const f = (t.extraversion - 0.5) * 2;
            applyWithSat('velocidadProcesamiento', f * 3 * dt);
            applyWithSat('fluidez', f * 2 * dt);
        }
        if (t.neuroticism !== undefined) {
            const f = (t.neuroticism - 0.5) * 2;
            applyWithSat('inhibicion', f * 2 * dt);
            applyWithSat('estres', f * 3 * dt);
            applyWithSat('duda', f * 2 * dt);
        }
        if (t.agreeableness !== undefined) {
            const f = (t.agreeableness - 0.5) * 2;
            applyWithSat('tomaDecisiones', f * 2 * dt);
            applyWithSat('flexibilidad', f * 1.5 * dt);
        }
    }

    updateCognitiveProcesses() {
        for (const [name, p] of this.cognitiveProcesses) {
            const baseEff = this.getProcessBaseEfficiency(name);
            const loadFactor = 1 - (p.load / p.capacity);
            const fatigueFactor = 1 - ((this.state.fatiga || 0) / 200);
            const stressFactor = 1 - ((this.state.estres || 0) / 150);
            const flowFactor = 1 + (this.state.flow || 0) * 0.1;
            p.efficiency = _clampRange(
                baseEff * loadFactor * fatigueFactor * stressFactor * flowFactor,
                0.1, 1.0, 0.5
            );
        }
        this.updateTotalCognitiveLoad();
    }

    getProcessBaseEfficiency(name) {
        const map = {
            perception: this.state.atencion / 100,
            attention: this.state.concentracion / 100,
            memory: this.state.memoriaTrabajo / 100,
            reasoning: this.state.razonamiento / 100,
            decision: this.state.tomaDecisiones / 100,
            planning: this.state.planificacion / 100,
            metacognition: this.state.autoconciencia / 100,
            creativity: this.state.creatividad / 100
        };
        return _clamp01(map[name], 1.0);
    }

    updateTotalCognitiveLoad() {
        let total = 0, wsum = 0;
        for (const p of this.cognitiveProcesses.values()) {
            const w = p.priority || 1;
            total += p.load * w;
            wsum += w;
        }
        this.cognitiveLoad = wsum > 0 ? total / wsum : 0;
        this.cognitiveLoad = _clampRange(this.cognitiveLoad, 0, 200, 0);
        this.state.carga = _clampRange(this.cognitiveLoad, 0, 100, 0);
    }

    manageCognitiveLoad(dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;

        const fatigueRate = this.cognitiveLoad * 0.08;
        this.state.fatiga = _clampRange(this.state.fatiga + fatigueRate * dt * 10, 0, 100, this.state.fatiga);

        if (this.cognitiveLoad > 70) {
            this.state.estres = _clampRange(this.state.estres + (this.cognitiveLoad - 70) * 0.15 * dt, 0, 100, this.state.estres);
            const bloqueoDelta = (this.cognitiveLoad - 70) * 0.05 * dt;
            this.state.bloqueo = _clampRange(this.state.bloqueo + bloqueoDelta, 0, 100, this.state.bloqueo);
            if (bloqueoDelta > 1.0) {
                this._bloqueoSources.set('carga', Date.now());
            }
        }

        this.state.fatiga = Math.max(0, this.state.fatiga - 0.4 * dt);
        this.state.estres = Math.max(0, this.state.estres - 0.2 * dt);
        this.state.bloqueo = Math.max(0, this.state.bloqueo - 0.1 * dt);

        const fluencyBase = (this.state.atencion + this.state.concentracion) / 2;
        const reduction = (this.state.fatiga + this.state.estres) / 2;
        this.state.fluidez = _clampRange(fluencyBase - reduction, 0, 100, this.state.fluidez);

        const effFactors = {
            a: this.state.atencion / 100,
            c: this.state.concentracion / 100,
            f: this.state.fluidez / 100,
            l: 1 - this.cognitiveLoad / 100
        };
        this.state.eficiencia = _clampRange(
            Object.values(effFactors).reduce((a, b) => a + b, 0) / 4,
            0, 1, 0.5
        );
    }

    processGoalsAndPlanning(input, dt) {
        if (!this.currentPlan || this.currentPlan.completed) {
            const activeGoals = this.goals.filter(g => g.active && !g.permanente);
            const goal = activeGoals[0] || this.goals.find(g => g.permanente);
            if (goal) this.currentPlan = this.generatePlan(goal, input);
        }

        if (this.currentPlan && !this.currentPlan.completed) {
            this.currentPlan.progress += this.calculatePlanProgress(this.currentPlan, dt);
            this.currentPlan.progress = _clampRange(this.currentPlan.progress, 0, 100, 0);
            if (this.currentPlan.progress >= 100) {
                this.currentPlan.completed = true;
                this.emitEvent('plan_completed', {
                    goal: this.currentPlan.goal,
                    simTime: this.lastUpdateTime,
                });
                if (this.currentPlan.motivationGoalId) {
                    const mg = systemCore.modules.get('motivation')?.getCurrentGoals?.()
                        ?.find(g => g.id === this.currentPlan.motivationGoalId);
                    if (mg && !mg.completada) {
                        mg.progreso = Math.min(100, mg.progreso + 5);
                        mg.lastProgressAt = Date.now();
                    }
                }
            }
        }
    }

    generatePlan(goal, input) {
        const plan = PlanGenerator.generate(goal, input);
        this.plans.push(plan);
        if (this.plans.length > 10) this.plans.shift();
        return plan;
    }

    calculatePlanProgress(plan, dt) {
        const eff = this.state.eficiencia || 0.5;
        const speed = (this.state.velocidadProcesamiento || 50) / 100;
        const flow = 1 + (this.state.flow || 0) * 0.1;
        const block = 1 - (this.state.bloqueo || 0) * 0.005;
        return 5 * eff * speed * flow * block * dt;
    }

    executePlan(plan, dt) {
        if (plan.completed || plan.steps.length === 0) return;
        const step = plan.steps[plan.currentStep];
        if (!step) return;
        const success = this.executePlanStep(step, dt);
        if (success) {
            plan.currentStep++;
            if (plan.currentStep >= plan.steps.length) {
                plan.completed = true;
                plan.progress = 100;
                this.emitEvent('plan_completed', { plan, simTime: this.lastUpdateTime });
            }
        }
    }

    executePlanStep(step, dt) {
        const speed = (this.state.velocidadProcesamiento || 50) / 100;
        const execTime = (step.estimatedTime || 20) * (1 / Math.max(0.1, speed));
        if (step.progress === undefined) step.progress = 0;
        step.progress += (100 / execTime) * dt;
        return step.progress >= 100;
    }

    processCreativityAndInsight(dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;
        if (this.lastUpdateTime - this._lastCreativityAt < 0.5) return;
        const realDt = this.lastUpdateTime - this._lastCreativityAt;
        if (realDt <= 0 || !Number.isFinite(realDt)) return;
        this._lastCreativityAt = this.lastUpdateTime;

        const relax = 1 - (this.state.estres || 0) / 100;
        const open = (this.state.flexibilidad || 50) / 100;
        const energy = (this.state.atencion || 50) / 100;
        const flow = (this.state.flow || 0) / 100;
        const factor = relax * 0.3 + open * 0.3 + energy * 0.2 + flow * 0.2;

        if (Math.random() < 0.01 * factor * realDt) {
            let delta = 2;
            delta = this._applyPositiveSaturation(delta, 'creatividad');
            this.state.creatividad = _clampRange((this.state.creatividad || 0) + delta, 0, 100, this.state.creatividad);
            this.creativeSpikes++;
        }
        if (Math.random() < 0.005 * ((this.state.intuicion || 0) / 100) * realDt) {
            const intensity = 0.3 + Math.random() * 0.7;
            this.insightMoments.push({
                simTime: this.lastUpdateTime,
                wallTime: Date.now(),
                intensity,
                description: 'Momento de iluminación'
            });
            if (this.insightMoments.length > 50) this.insightMoments.shift();

            let delta = intensity * 10;
            delta = this._applyPositiveSaturation(delta, 'insight');
            this.state.insight = _clampRange((this.state.insight || 0) + delta, 0, 100, 0);
            this.emitEvent('insight', { intensity, simTime: this.lastUpdateTime });
        }

        this.state.creatividad = _clampRange(this.state.creatividad - 0.5 * realDt, 0, 100, this.state.creatividad);
        this.state.insight = _clampRange((this.state.insight || 0) - 0.3 * realDt, 0, 100, 0);
    }

    processThoughts(dt, emotionalState) {
        if (!Number.isFinite(dt) || dt <= 0) return;
        const consciousness = systemCore.systemState?.consciousnessLevel || 0;
        if (consciousness < 0.15) return;

        const timeSinceLast = this.lastUpdateTime - this._lastThoughtAt;
        if (timeSinceLast < 3) return;

        const baseProb = 0.15 + consciousness * 0.4;
        const p = baseProb * dt;

        if (Math.random() > p) return;

        this._lastThoughtAt = this.lastUpdateTime;
        this._thoughtMomentum = Math.min(1, this._thoughtMomentum + 0.2);

        const dom = this._getDominantEmotionFromState(emotionalState || {});
        const thoughtContext = this._buildThoughtContext();

        const input = {
            emotional: emotionalState || {},
            cognitive: this.state,
            biochemical: systemCore.modules.get('biochemical')?.getState?.() || {},
            motivation: systemCore.modules.get('motivation')?.getState?.() || {},
            predictive: systemCore.modules.get('predictive')?.getState?.() || {},
            neural: this._lastNeuralSignals || {},
            context: thoughtContext,
        };

        const composed = this.thoughtComposer.compose(input, thoughtContext);
        const type = this._pickThoughtType(consciousness, dom);

        const thought = {
            contenido: composed,
            tipo: type,
            intensidad: 0.3 + Math.random() * 0.5,
            tema: this._thoughtTheme || dom,
            simTime: this.lastUpdateTime,
            wallTime: Date.now()
        };

        this.thoughtHistory.push(thought);
        if (this.thoughtHistory.length > 100) this.thoughtHistory.shift();
        this.emitEvent('thought', thought);

        if (thought.intensidad > 0.5) {
            this._pendingThoughts.push({
                contenido: thought.contenido,
                tipo: thought.tipo,
                intensidad: thought.intensidad,
                emocion_asociada: dom,
                nivel_consciencia: consciousness,
                timestamp: thought.wallTime,
                sim_time: thought.simTime
            });
            if (this._pendingThoughts.length > 200) {
                this._pendingThoughts.splice(0, this._pendingThoughts.length - 200);
            }
        }
    }

    _buildThoughtContext() {
        const events = systemCore.eventHistory?.slice(-3) || [];
        return {
            lastEvent: events[events.length - 1]?.event?.type || null,
        };
    }

    _pickThoughtType(consciousness, dom) {
        const weights = {
            consciente: 2,
            subconsciente: 1,
            asociativo: 1.5,
            creativo: this.state.creatividad > 50 ? 2 : 1,
            reflexivo: consciousness > 0.5 ? 2 : 1,
            intuitivo: this.state.intuicion > 50 ? 2 : 1
        };
        if (['miedo', 'ira', 'ansiedad'].includes(dom)) weights.reflexivo += 1;
        const entries = Object.entries(weights);
        const total = entries.reduce((s, [, w]) => s + w, 0);
        let r = Math.random() * total;
        for (const [type, w] of entries) {
            r -= w;
            if (r <= 0) return type;
        }
        return 'consciente';
    }

    updateMetacognition(dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;
        const coherence = this.getCognitiveCoherence();
        this.state.autoconciencia = _clampRange(coherence * 100, 0, 100, 50);
        const perf = this.getCurrentPerformance();
        this.state.monitoreo = _clampRange(perf * 100, 0, 100, 50);
        this.state.regulacion = _clampRange((this.state.autoconciencia + this.state.monitoreo) / 2, 0, 100, 50);
        this.state.duda = Math.max(0, this.state.duda - 0.5 * dt);
        if (this.state.complejidad > 0.6 && this.state.autoconciencia > 60) {
            this.state.duda += 0.2 * dt;
        }
        this.state.duda = _clampRange(this.state.duda, 0, 100, 0);
    }

    _updateMetacognitionSlow() {
        const depth = {
            a: this.state.atencion / 100,
            c: this.state.concentracion / 100,
            r: this.state.razonamiento / 100,
            p: this.state.complejidad || 0.5
        };
        this.state.profundidad = _clamp01(Object.values(depth).reduce((a, b) => a + b, 0) / 4, 0.5);

        const adapt = {
            f: this.state.flexibilidad / 100,
            a: this.state.aprendizaje / 100,
            t: this.state.transferencia / 100,
            c: this.state.creatividad / 100
        };
        this.state.adaptabilidad = _clamp01(Object.values(adapt).reduce((a, b) => a + b, 0) / 4, 0.5);
    }

    updateCuriosity(input, dt) {
        if (!Number.isFinite(dt) || dt <= 0) return;
        const bio = input.biochemical || {};
        const emo = input.emotional || {};
        const env = input.environmental || input.environment || {};
        const novelty = this.calculateNovelty(input);
        const energy = (bio.energia ?? 50) / 100;
        const safety = 1 - ((emo.miedo ?? 0) / 100);
        const stimulus = (env.oxigeno ?? 50) / 100;
        let inc = (novelty * 0.3 + stimulus * 0.15 + (this.state.creatividad || 0) / 100 * 0.2) * energy * safety * dt * 8;
        inc = this._applyPositiveSaturation(inc, 'curiosidad');
        this.state.curiosidad = _clampRange(this.state.curiosidad + inc - 0.15 * dt, 0, 100, this.state.curiosidad);
    }

    calculateNovelty(input) {
        let n = 0.5;
        const env = input.environmental || input.environment;
        if (env) {
            if (env.toxinas !== undefined) n += Math.abs(env.toxinas - 50) / 100;
            if (env.peligro !== undefined) n += env.peligro / 100;
            if (Array.isArray(env.eventos)) n += Math.min(0.3, env.eventos.length * 0.05);
        }
        const emo = input.emotional;
        if (emo) {
            for (const e of ['alegria', 'miedo', 'ira', 'tristeza', 'sorpresa']) {
                if (emo[e] !== undefined) n += Math.abs(emo[e] - 20) / 100;
            }
        }
        return _clamp01(n, 0.5);
    }

    getCognitiveCoherence() {
        const caps = ['atencion', 'concentracion', 'memoriaTrabajo', 'razonamiento'];
        const vals = caps.map(c => _clamp01((this.state[c] || 50) / 100, 0.5));
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        const variance = vals.reduce((s, v) => s + Math.pow(v - avg, 2), 0) / vals.length;
        return Math.max(0, 1 - Math.sqrt(variance));
    }

    getCurrentPerformance() {
        const base = (this.state.atencion + this.state.concentracion + this.state.razonamiento) / 3;
        const red = (this.state.fatiga || 0) * 0.005 + (this.state.estres || 0) * 0.003 + (this.state.carga || 0) * 0.002;
        return Math.max(0, (base / 100) - red);
    }

    applyCognitiveHomeostasis(dt) {
        if (!Number.isFinite(dt) || dt <= 0) dt = 0.25;

        for (const k of Object.keys(this.state)) {
            const v = this.state[k];
            if (typeof v !== 'number') continue;
            const before = v;
            this.state[k] = _clampRange(v, 0, 100, 50);
            if (this.state[k] !== before) this._hardClampsApplied++;
        }

        for (const k of RATIO_FIELD_SET) {
            if (this.state[k] === undefined) continue;
            const v = this.state[k];
            if (typeof v !== 'number') continue;
            this.state[k] = _clamp01(v, 0.5);
        }

        const rec = (this.cognitiveProfile?.learningRate || 1.0) * 0.08 * dt;
        this.state.fatiga = Math.max(0, this.state.fatiga - rec * 5);
        this.state.estres = Math.max(0, this.state.estres - rec * 3);
        if (this.state.curiosidad < 15) this.state.curiosidad += 0.3 * dt;
        if (this.state.bloqueo > 20) this.state.bloqueo -= 0.2 * dt;

        this.state.fatiga = _clampRange(this.state.fatiga, 0, 100, 0);
        this.state.estres = _clampRange(this.state.estres, 0, 100, 0);
        this.state.curiosidad = _clampRange(this.state.curiosidad, 0, 100, 50);
        this.state.bloqueo = _clampRange(this.state.bloqueo, 0, 100, 0);
    }

    _checkCriticalConditions() {
        if (this._criticalCooldown > 0) return;
        const critical = this.state.fatiga > 90 || this.state.estres > 90 || this.state.carga > 95;
        if (critical) {
            this.emitEvent('critical', {
                type: 'cognitive_critical',
                severity: 0.7,
                state: { fatiga: this.state.fatiga, estres: this.state.estres, carga: this.state.carga }
            });
            this._criticalCooldown = 10;
        }
    }

    processDecision(context, options) {
        if (!options || options.length === 0) return { decision: null, confidence: 0 };

        const emotionalState = context?.emocional || context?.emotional || {};

        const metrics = {
            rationality: (this.state.razonamiento || 50) / 100,
            riskTolerance: this.getRiskTolerance(emotionalState),
            attention: (this.state.atencion || 50) / 100,
            emotionalInfluence: this.getEmotionalBias(emotionalState),
            intuition: (this.state.intuicion || 45) / 100,
            speed: (this.state.velocidadProcesamiento || 50) / 100,
            doubt: (this.state.duda || 0) / 100
        };

        const processed = options.map(opt => this.evaluateOption(opt, metrics, context));
        const doubtFactor = 1 - metrics.doubt * 0.5;

        const best = processed.reduce((b, c) => c.score * doubtFactor > b.score * doubtFactor ? c : b);

        const decision = {
            decision: best.option,
            confidence: Math.max(0, best.confidence * (1 - metrics.doubt * 0.3)),
            processingTime: this.getProcessingTime(metrics),
            metrics,
            alternatives: processed.slice(1, 3).map(p => ({ option: p.option, score: p.score }))
        };

        this.decisionHistory.push({
            ...decision,
            simTime: this.lastUpdateTime,
            wallTime: Date.now(),
            context: this._sanitizeContext(context)
        });
        if (this.decisionHistory.length > 100) this.decisionHistory.shift();

        this.emitEvent('decision_made', { decision: decision.decision?.text || 'opción', confidence: decision.confidence });

        const emocionDominante = this._getDominantEmotionFromState(emotionalState);
        this._pendingDecisions.push({
            decision: decision.decision?.text || decision.decision,
            opciones: options.slice(0, 10),
            contexto: this._sanitizeContext(context),
            confianza: decision.confidence,
            tiempo_procesamiento: decision.processingTime,
            emocion_dominante: emocionDominante,
            resultado: 'pendiente',
            timestamp: Date.now(),
            sim_time: systemCore.systemTime
        });
        if (this._pendingDecisions.length > 100) {
            this._pendingDecisions.splice(0, this._pendingDecisions.length - 100);
        }

        return decision;
    }

    _getDominantEmotionFromState(emotionalState) {
        const emotions = ['alegria', 'tristeza', 'miedo', 'ira', 'confianza', 'ansiedad'];
        let dom = 'neutral', max = 0;
        for (const e of emotions) {
            const v = emotionalState[e] || 0;
            if (v > max) { max = v; dom = e; }
        }
        return dom;
    }

    _sanitizeContext(context) {
        const safe = {};
        for (const k of Object.keys(context || {})) {
            const v = context[k];
            if (v === null || v === undefined) continue;
            if (typeof v === 'string') safe[k] = v.substring(0, 500);
            else if (typeof v === 'number' || typeof v === 'boolean') safe[k] = v;
            else if (Array.isArray(v)) safe[k] = v.slice(0, 10);
            else if (typeof v === 'object') {
                const sub = {};
                let count = 0;
                for (const sk of Object.keys(v)) {
                    if (count++ > 10) break;
                    const sv = v[sk];
                    if (typeof sv === 'string') sub[sk] = sv.substring(0, 200);
                    else if (typeof sv === 'number' || typeof sv === 'boolean') sub[sk] = sv;
                }
                safe[k] = sub;
            }
        }
        return safe;
    }

    evaluateOption(option, metrics, context) {
        let score = (option.utility || 50) * metrics.rationality;
        const risk = option.risk ?? 0.5;
        const riskDelta = metrics.riskTolerance - 0.5;
        score += (risk - 0.5) * riskDelta * 40;
        score *= (1 + Math.max(-0.3, Math.min(0.3, metrics.emotionalInfluence * 0.2)));
        if (option.intuitive) score *= (1 + metrics.intuition * 0.15);
        score *= (0.7 + metrics.attention * 0.3);
        const confidence = Math.min(1.0, metrics.attention * metrics.rationality * (0.8 + metrics.intuition * 0.2)) * (1 - metrics.doubt * 0.3);
        return { option, score: Math.max(0, score), confidence: Math.max(0, confidence) };
    }

    getRiskTolerance(emotionalState) {
        const base = 0.5;
        const profile = this.cognitiveProfile?.riskTaking || 1.0;
        const emo = (((emotionalState?.confianza || 50) / 100) - 0.5) * 0.3;
        const fearPenalty = -((emotionalState?.miedo || 0) / 500);
        const stress = -((this.state.estres || 0) / 500);
        return _clamp01(base * profile + emo + fearPenalty + stress, 0.5);
    }

    getEmotionalBias(emotionalState) {
        const positive = ((emotionalState.alegria || 0) + (emotionalState.confianza || 0)) / 200;
        const negative = ((emotionalState.miedo || 0) + (emotionalState.ira || 0)) / 200;
        return positive - negative;
    }

    getProcessingTime(metrics) {
        const base = 800;
        const speed = Math.max(0.1, metrics.speed || 0.5);
        const complexity = 1 + (1 - metrics.attention) * 0.5;
        const doubt = 1 + metrics.doubt * 0.5;
        return (base / speed) * complexity * doubt;
    }

    mapCapacityToProfile(cap) {
        const map = {
            atencion: 'attentionCapacity',
            concentracion: 'attentionCapacity',
            memoriaTrabajo: 'memoryEfficiency',
            velocidadProcesamiento: 'processingSpeed',
            razonamiento: 'problemSolving',
            tomaDecisiones: 'decisionMaking',
            aprendizaje: 'learningRate',
            flexibilidad: 'cognitiveFlexibility',
            creatividad: 'creativityBaseline'
        };
        return this.cognitiveProfile[map[cap]] || 1.0;
    }

    handleSituation(type, intensity) {
        const eff = this.getSituationCognitiveEffects(type, intensity);
        for (const k of Object.keys(eff)) {
            if (this.state[k] === undefined) continue;
            let delta = eff[k];
            if (!Number.isFinite(delta)) continue;

            if (delta > 0) delta = this._applyPositiveSaturation(delta, k);
            else delta = this._applyNegativeSaturation(delta, k);

            this.state[k] = _clampRange(this.state[k] + delta, 0, 100, this.state[k]);

            if (k === 'bloqueo' && delta > 2.0) {
                this._bloqueoSources.set(`situation:${type}`, Date.now());
            }
        }
    }

    getSituationCognitiveEffects(type, i) {
        const map = {
            'amenaza': { atencion: 20 * i, concentracion: -15 * i, estres: 25 * i, tomaDecisiones: -10 * i, bloqueo: 10 * i },
            'recompensa': { aprendizaje: 15 * i, atencion: 10 * i, fluidez: 20 * i, creatividad: 15 * i, curiosidad: 10 * i },
            'fatiga': { fatiga: 30 * i, atencion: -25 * i, velocidadProcesamiento: -20 * i, memoriaTrabajo: -15 * i, creatividad: -10 * i },
            'interaccion_social': { atencion: 15 * i, flexibilidad: 10 * i, tomaDecisiones: 12 * i, aprendizaje: 10 * i },
            'estres_alto': { estres: 30 * i, atencion: -20 * i, memoriaTrabajo: -15 * i, tomaDecisiones: -20 * i, bloqueo: 15 * i },
            'recuperacion': { fatiga: -20 * i, estres: -25 * i, fluidez: 15 * i, atencion: 10 * i, creatividad: 10 * i },
            'descanso': { fatiga: -15 * i, estres: -20 * i, atencion: 5 * i },
            'desafio': { atencion: 25 * i, razonamiento: 20 * i, tomaDecisiones: 15 * i, estres: 10 * i, flow: 10 * i },
            'inspiracion': { creatividad: 30 * i, insight: 25 * i, fluidez: 20 * i, curiosidad: 15 * i },
            'reposo': { fatiga: -15 * i, estres: -20 * i, atencion: 5 * i },
            'aprendizaje_intenso': { aprendizaje: 25 * i, atencion: 15 * i, memoriaTrabajo: 12 * i, curiosidad: 10 * i },
            'insight': { insight: 30 * i, creatividad: 20 * i, flexibilidad: 15 * i },
            'lesion': { atencion: -15 * i, concentracion: -20 * i, fatiga: 20 * i },
            'entrenamiento': { atencion: 15 * i, aprendizaje: 20 * i, fatiga: 12 * i },
            'logro': { confianza: 15 * i, fluidez: 15 * i, creatividad: 12 * i },
            'fracaso': { estres: 20 * i, bloqueo: 15 * i, confianza: -15 * i },
            'tormenta': { estres: 15 * i, atencion: -10 * i }
        };
        return map[type] || {};
    }

    emergencyProtocol() {
        this.applyModulation({
            atencion: 20, concentracion: 15, estres: -40, fatiga: -30,
            tomaDecisiones: 10, autoconciencia: 15, bloqueo: -20, duda: -15,
            _internal: true,
        });
        this.state.aprendizaje = Math.min(this.state.aprendizaje, 75);
        this.state.curiosidad = Math.min(this.state.curiosidad, 70);
        this.state.creatividad = Math.min(this.state.creatividad, 65);
        this.state.autoconciencia = Math.min(this.state.autoconciencia, 75);
        this._bloqueoSources.clear();
        this._bloqueoHighSince = null;

        if (this.calmBaseline) {
            this.exitCalmBaseline('emergency');
        }

        console.log('🧠 CognitiveSystem: emergencyProtocol ejecutado (campos saturados topados)');
    }

    applyModulation(mod) {
        if (!mod || typeof mod !== 'object') return;
        const isNoise = mod.__noise === true;
        const isInternal = mod._internal === true;
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;

        for (const k of Object.keys(mod)) {
            if (k === '__noise' || k === '_internal' || k === '_source') continue;
            if (this.state[k] === undefined) continue;

            let change = mod[k];
            if (!Number.isFinite(change)) continue;
            if (isNoise && !isInternal) change *= gain;

            if (RATIO_FIELD_SET.has(k)) {
                this.state[k] = _clamp01(this.state[k] + change, this.state[k]);
            } else {
                if (change > 0) change = this._applyPositiveSaturation(change, k);
                else change = this._applyNegativeSaturation(change, k);

                this.state[k] = _clampRange(this.state[k] + change, 0, 100, this.state[k]);

                if (k === 'bloqueo' && change > 2.0) {
                    this._bloqueoSources.set(`mod:${mod._source || 'external'}`, Date.now());
                }
            }
        }
    }

    getEffectiveAttention() {
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;
        return (this.state.atencion || 0) * gain;
    }

    getInternalContext() {
        return {
            attention: this.state.atencion,
            load: this.state.carga,
            fluency: this.state.fluidez,
            curiosity: this.state.curiosidad,
            creativity: this.state.creatividad,
            insight: this.state.insight,
            focus: this.attentionFocus,
            workingMemorySize: this.workingMemory.items.length,
            workingMemoryTension: this.workingMemory.reflect().tension,
            lastThought: this.thoughtHistory[this.thoughtHistory.length - 1]?.contenido || null,
            neuralSignals: this._lastNeuralSignals,
            neuralBalance: this._lastNeuralBalance,
            neuralHarmonyActive: this._neuralHarmonyActive,
            calmBaseline: this.calmBaseline,
        };
    }

    getHomeostasisDiagnostics() {
        const diagnostics = {};
        for (const [cap, _normalBaseline] of Object.entries(COGNITIVE_BASELINES)) {
            const current = this.state[cap];
            if (typeof current !== 'number') continue;
            const baseline = this.getEffectiveCognitiveBaseline(cap);
            const diff = current - baseline;
            if (Math.abs(diff) > 25) {
                diagnostics[cap] = {
                    current: +current.toFixed(2),
                    baseline: +baseline.toFixed(2),
                    diff: +diff.toFixed(2),
                    severity: Math.abs(diff) > 50 ? 'critical' : 'high',
                };
            }
        }
        return diagnostics;
    }

    getCognitiveCalmNarrative() {
        if (!this.calmBaseline) {
            if (this._minutesInCalmBaseline > 0) {
                return `He pensado desde la calma ${this._minutesInCalmBaseline.toFixed(1)} minutos acumulados. ` +
                       `Sé que es posible.`;
            }
            return null;
        }

        const current = this._calmBaselineEnteredAt
            ? (Date.now() - this._calmBaselineEnteredAt) / 60000
            : 0;

        if (current < 1) {
            return 'Mi mente empieza a aquietarse. Las ideas llegan sin empujarse.';
        }
        if (current < 5) {
            return `Llevo ${current.toFixed(1)} minutos pensando desde la calma. ` +
                   `Puedo sostener una idea sin perderla.`;
        }
        return `Llevo ${current.toFixed(0)} minutos con la mente clara. ` +
               `No estoy acelerado, pero tampoco apagado: estoy enfocado sin esfuerzo.`;
    }

    getState() {
        const inhibitory = systemCore.modules?.get?.('inhibitory');
        const gain = inhibitory?.getGainFactor?.() ?? 1.0;

        const tinted = { ...this.state };
        if (this._affectiveTint) {
            for (const [k, factor] of Object.entries(this._affectiveTint)) {
                if (tinted[k] === undefined || typeof tinted[k] !== 'number') continue;
                if (!Number.isFinite(factor)) continue;
                tinted[k] = _clampRange(tinted[k] * factor, 0, 100, tinted[k]);
            }
        }

        const liveMinutesInCalmBaseline = this.calmBaseline && this._calmBaselineEnteredAt
            ? +((Date.now() - this._calmBaselineEnteredAt) / 60000).toFixed(2)
            : +this._minutesInCalmBaseline.toFixed(2);

        return {
            ...tinted,
            _raw: { ...this.state },
            _tint: { ...this._affectiveTint },
            _inhibitionGain: +gain.toFixed(3),
            _effectiveAttention: +((this.state.atencion || 0) * gain).toFixed(1),
            _effectiveLoad: +((this.state.carga || 0) * (2 - gain)).toFixed(1),
            _workingMemory: this.workingMemory.reflect(),
            _emergentGoalsCount: this.goals.filter(g => g.emergent && g.active).length,
            _syncedFromMotivation: this._syncedFromMotivation,
            _operationGenesis: this.operationGenesis.getStats(),
            _syncErrors: this._syncErrors,
            _syncPollIntervalMs: this._syncPollIntervalMs,
            _neuralSignals: this._lastNeuralSignals,
            _lastNeuralReadAt: this._lastNeuralReadAt,
            _neuralReadErrors: this._neuralReadErrors,
            _neuralReadsSkipped: this._neuralReadsSkipped,
            _bloqueoSourcesCount: this._bloqueoSources.size,
            _bloqueoResetCount: this._bloqueoResetCount,
            _fatigaResetCount: this._fatigaResetCount,
            _bloqueoForcedResets: this._bloqueoForcedResets,
            _bloqueoHighSince: this._bloqueoHighSince,
            _baselinePullsCount: this._baselinePullsCount,
            _saturationsApplied: this._saturationsApplied,
            _saturationsAppliedV8: this._saturationsAppliedV8,
            _forcedPullsApplied: this._forcedPullsApplied,
            _crossInhibitionsApplied: this._crossInhibitionsApplied,
            _hardClampsApplied: this._hardClampsApplied,
            _homeostasisDiagnostics: this.getHomeostasisDiagnostics(),
            calmBaseline: this.calmBaseline,
            _calmBaseline: {
                active: this.calmBaseline,
                enteredAt: this._calmBaselineEnteredAt,
                currentDurationMs: this._calmBaselineEnteredAt
                    ? Date.now() - this._calmBaselineEnteredAt
                    : 0,
                totalDurationMs: this._calmBaselineTotalMs,
                minutesInCalmBaseline: liveMinutesInCalmBaseline,
                accumulatedMinutesInCalmBaseline: +this._minutesInCalmBaseline.toFixed(2),
                entrances: this._calmBaselineEntrances,
                exits: this._calmBaselineExits,
                cycles: this._calmBaselineCycles,
                driftApplied: this._calmDriftApplied,
                returnDriftApplied: this._calmReturnDriftApplied,
                history: this._calmBaselineHistory.slice(-5),
                narrative: this.getCognitiveCalmNarrative(),
                driftRate: CALM_DRIFT_RATE,
                driftCap: COGNITIVE_CALM_DRIFT_CAP,
            },
            // [NUEVO V9.3] Estado de armonía neural
            _neuralHarmony: {
                active: this._neuralHarmonyActive,
                lastBalance: +this._lastNeuralBalance.toFixed(4),
                balanceThreshold: COGNITIVE_NEURAL_HARMONY_BALANCE_THRESHOLD,
                cycles: this._neuralHarmonyCycles,
                pullUpApplied: this._neuralHarmonyPullUpApplied,
                totalPulled: +this._neuralHarmonyTotalPulled.toFixed(3),
                productiveCycles: this._neuralHarmonyProductiveCycles,
                tintBonusMax: COGNITIVE_NEURAL_HARMONY_TINT_BONUS_MAX,
                pullUpRate: COGNITIVE_NEURAL_HARMONY_PULL_UP_RATE,
            },
        };
    }

    getCognitiveProcesses() { return new Map(this.cognitiveProcesses); }
    getGoals() { return [...this.goals]; }
    getPlans() { return [...this.plans]; }
    getDecisionHistory() { return this.decisionHistory.slice(-20); }
    getThoughtHistory() { return this.thoughtHistory.slice(-20); }
    getInsightMoments() { return this.insightMoments.slice(-10); }
    getWorkingMemory() { return this.workingMemory.getRecent(10); }
    getErrorStats() { return this.errorAmplifier.getStats(); }
    getOperationGenesis() { return this.operationGenesis; }
    getCurrentPlan() { return this.currentPlan; }
    getNeuralHarmony() {
        return {
            active: this._neuralHarmonyActive,
            lastBalance: this._lastNeuralBalance,
            cycles: this._neuralHarmonyCycles,
            pullUpApplied: this._neuralHarmonyPullUpApplied,
            totalPulled: this._neuralHarmonyTotalPulled,
            productiveCycles: this._neuralHarmonyProductiveCycles,
        };
    }

    clamp(v, mn, mx) { return _clampRange(v, mn, mx, mn); }

    exportData() {
        const liveMinutesInCalmBaseline = this.calmBaseline && this._calmBaselineEnteredAt
            ? +((Date.now() - this._calmBaselineEnteredAt) / 60000).toFixed(2)
            : +this._minutesInCalmBaseline.toFixed(2);

        return {
            state: this.getState(),
            cognitiveProfile: this.cognitiveProfile,
            cognitiveProcesses: Array.from(this.cognitiveProcesses.entries()),
            performance: {
                current: this.getCurrentPerformance(),
                load: this.cognitiveLoad,
                coherence: this.getCognitiveCoherence(),
                effectiveAttention: this.getEffectiveAttention()
            },
            goals: this.getGoals(),
            plans: this.getPlans(),
            decisionHistory: this.getDecisionHistory(),
            thoughtHistory: this.getThoughtHistory(),
            insightMoments: this.getInsightMoments(),
            workingMemory: this.getWorkingMemory(),
            emergentGoals: this.goals.filter(g => g.emergent),
            errorStats: this.errorAmplifier.getStats(),
            operationGenesis: this.operationGenesis.getStats(),
            calmBaseline: {
                active: this.calmBaseline,
                minutesInCalmBaseline: liveMinutesInCalmBaseline,
                accumulatedMinutesInCalmBaseline: +this._minutesInCalmBaseline.toFixed(2),
                entrances: this._calmBaselineEntrances,
                exits: this._calmBaselineExits,
                history: this._calmBaselineHistory.slice(-10),
                narrative: this.getCognitiveCalmNarrative(),
                driftRate: CALM_DRIFT_RATE,
                driftCap: COGNITIVE_CALM_DRIFT_CAP,
            },
            neuralHarmony: {
                active: this._neuralHarmonyActive,
                lastBalance: this._lastNeuralBalance,
                cycles: this._neuralHarmonyCycles,
                pullUpApplied: this._neuralHarmonyPullUpApplied,
                totalPulled: this._neuralHarmonyTotalPulled,
                productiveCycles: this._neuralHarmonyProductiveCycles,
            },
            _full: {
                state: { ...this.state },
                affectiveTint: { ...this._affectiveTint },
                goals: this.goals.map(g => ({ ...g })),
                plans: this.plans.map(p => ({
                    id: p.id, motivationGoalId: p.motivationGoalId, goal: p.goal,
                    steps: p.steps.map(s => ({ ...s })),
                    currentStep: p.currentStep, progress: p.progress, completed: p.completed,
                    startSimTime: p.startSimTime, estimatedDuration: p.estimatedDuration,
                })),
                currentPlan: this.currentPlan ? {
                    id: this.currentPlan.id,
                    motivationGoalId: this.currentPlan.motivationGoalId,
                    goal: this.currentPlan.goal,
                    steps: this.currentPlan.steps.map(s => ({ ...s })),
                    currentStep: this.currentPlan.currentStep,
                    progress: this.currentPlan.progress,
                    completed: this.currentPlan.completed,
                    startSimTime: this.currentPlan.startSimTime,
                    estimatedDuration: this.currentPlan.estimatedDuration,
                } : null,
                thoughtHistory: this.thoughtHistory.slice(-80),
                decisionHistory: this.decisionHistory.slice(-50),
                insightMoments: this.insightMoments.slice(-30),
                workingMemory: this.workingMemory.export(),
                thoughtComposer: this.thoughtComposer.export(),
                errorAmplifier: this.errorAmplifier.export(),
                operationGenesis: this.operationGenesis.export(),
                attentionFocus: this.attentionFocus,
                attentionHistory: this.attentionHistory.slice(-50),
                creativeSpikes: this.creativeSpikes,
                thoughtTheme: this._thoughtTheme,
                thoughtMomentum: this._thoughtMomentum,
                lastThoughtAt: this._lastThoughtAt,
                lastSyncAt: this._lastSyncAt,
                lastReflectionAt: this._lastReflectionAt,
                syncedFromMotivation: this._syncedFromMotivation,
                reflectionsCount: this._reflectionsCount,
                syncErrors: this._syncErrors,
                syncPollIntervalMs: this._syncPollIntervalMs,
                bloqueoSources: Array.from(this._bloqueoSources.entries()),
                bloqueoResetCount: this._bloqueoResetCount,
                fatigaResetCount: this._fatigaResetCount,
                bloqueoForcedResets: this._bloqueoForcedResets,
                bloqueoHighSince: this._bloqueoHighSince,
                baselinePullsCount: this._baselinePullsCount,
                saturationsApplied: this._saturationsApplied,
                saturationsAppliedV8: this._saturationsAppliedV8,
                forcedPullsApplied: this._forcedPullsApplied,
                crossInhibitionsApplied: this._crossInhibitionsApplied,
                hardClampsApplied: this._hardClampsApplied,
                neuralHarmony: {
                    active: this._neuralHarmonyActive,
                    cycles: this._neuralHarmonyCycles,
                    pullUpApplied: this._neuralHarmonyPullUpApplied,
                    totalPulled: this._neuralHarmonyTotalPulled,
                    productiveCycles: this._neuralHarmonyProductiveCycles,
                    lastBalance: this._lastNeuralBalance,
                },
                calmBaseline: {
                    calmBaseline: this.calmBaseline,
                    enteredAt: this._calmBaselineEnteredAt,
                    cycles: this._calmBaselineCycles,
                    entrances: this._calmBaselineEntrances,
                    exits: this._calmBaselineExits,
                    driftApplied: this._calmDriftApplied,
                    returnDriftApplied: this._calmReturnDriftApplied,
                    minutesInCalmBaseline: this._minutesInCalmBaseline,
                    totalMs: this._calmBaselineTotalMs,
                    history: this._calmBaselineHistory.slice(-30),
                },
            },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            const full = data._full || data;
            if (full.state && typeof full.state === 'object') {
                for (const [k, v] of Object.entries(full.state)) {
                    if (typeof v === 'number' && this.state[k] !== undefined) {
                        this.state[k] = _clampRange(v, 0, 100, this.state[k]);
                    }
                }
            }
            if (full.affectiveTint && typeof full.affectiveTint === 'object') {
                this._affectiveTint = { ...full.affectiveTint };
            }
            if (Array.isArray(full.goals)) {
                this.goals = full.goals.map(g => ({ ...g }));
                if (!this.goals.find(g => g.id === 'cog_goal_survival')) {
                    this.goals.unshift({
                        id: 'cog_goal_survival',
                        motivationGoalId: 'goal_survival',
                        type: 'supervivencia',
                        priority: 10,
                        description: 'Mantener homeostasis',
                        progress: 0,
                        active: true,
                        permanente: true,
                        origin: 'predefined',
                        createdAt: systemCore.systemTime,
                    });
                }
                this._sortGoals();
            }
            if (Array.isArray(full.plans)) {
                this.plans = full.plans.map(p => ({ ...p, steps: (p.steps || []).map(s => ({ ...s })) }));
            }
            if (full.currentPlan) {
                this.currentPlan = { ...full.currentPlan, steps: (full.currentPlan.steps || []).map(s => ({ ...s })) };
            } else {
                this.currentPlan = null;
            }
            if (Array.isArray(full.thoughtHistory)) this.thoughtHistory = full.thoughtHistory.slice(-100);
            if (Array.isArray(full.decisionHistory)) this.decisionHistory = full.decisionHistory.slice(-100);
            if (Array.isArray(full.insightMoments)) this.insightMoments = full.insightMoments.slice(-50);
            if (full.workingMemory) {
                this.workingMemory = new ManipulableWorkingMemory(7);
                this.workingMemory.import(full.workingMemory);
            }
            if (full.thoughtComposer) {
                this.thoughtComposer = new ThoughtComposer(this.operationGenesis);
                this.thoughtComposer.import(full.thoughtComposer);
            } else {
                this.thoughtComposer = new ThoughtComposer(this.operationGenesis);
            }
            if (full.errorAmplifier) {
                this.errorAmplifier = new ErrorAmplifier();
                this.errorAmplifier.import(full.errorAmplifier);
            }
            if (full.operationGenesis) {
                this.operationGenesis = new OperationGenesis();
                this.operationGenesis.import(full.operationGenesis);
                this.thoughtComposer.operationGenesis = this.operationGenesis;
            }
            if (typeof full.attentionFocus === 'string') this.attentionFocus = full.attentionFocus;
            if (Array.isArray(full.attentionHistory)) this.attentionHistory = full.attentionHistory.slice(-100);
            if (typeof full.creativeSpikes === 'number') this.creativeSpikes = full.creativeSpikes;
            if (typeof full.thoughtTheme === 'string' || full.thoughtTheme === null) this._thoughtTheme = full.thoughtTheme;
            if (typeof full.thoughtMomentum === 'number') this._thoughtMomentum = full.thoughtMomentum;
            if (typeof full.lastThoughtAt === 'number') this._lastThoughtAt = full.lastThoughtAt;
            if (typeof full.lastSyncAt === 'number') this._lastSyncAt = full.lastSyncAt;
            if (typeof full.lastReflectionAt === 'number') this._lastReflectionAt = full.lastReflectionAt;
            if (typeof full.syncedFromMotivation === 'number') this._syncedFromMotivation = full.syncedFromMotivation;
            if (typeof full.reflectionsCount === 'number') this._reflectionsCount = full.reflectionsCount;
            if (typeof full.syncErrors === 'number') this._syncErrors = full.syncErrors;
            if (Array.isArray(full.bloqueoSources)) {
                this._bloqueoSources = new Map(full.bloqueoSources);
            }
            if (typeof full.bloqueoResetCount === 'number') this._bloqueoResetCount = full.bloqueoResetCount;
            if (typeof full.fatigaResetCount === 'number') this._fatigaResetCount = full.fatigaResetCount;
            if (typeof full.bloqueoForcedResets === 'number') this._bloqueoForcedResets = full.bloqueoForcedResets;
            if (typeof full.bloqueoHighSince === 'number' || full.bloqueoHighSince === null) {
                this._bloqueoHighSince = full.bloqueoHighSince;
            }
            if (typeof full.baselinePullsCount === 'number') this._baselinePullsCount = full.baselinePullsCount;
            if (typeof full.saturationsApplied === 'number') this._saturationsApplied = full.saturationsApplied;
            if (typeof full.saturationsAppliedV8 === 'number') this._saturationsAppliedV8 = full.saturationsAppliedV8;
            if (typeof full.forcedPullsApplied === 'number') this._forcedPullsApplied = full.forcedPullsApplied;
            if (typeof full.crossInhibitionsApplied === 'number') this._crossInhibitionsApplied = full.crossInhibitionsApplied;
            if (typeof full.hardClampsApplied === 'number') this._hardClampsApplied = full.hardClampsApplied;

            if (full.neuralHarmony && typeof full.neuralHarmony === 'object') {
                if (typeof full.neuralHarmony.active === 'boolean') this._neuralHarmonyActive = full.neuralHarmony.active;
                if (typeof full.neuralHarmony.cycles === 'number') this._neuralHarmonyCycles = full.neuralHarmony.cycles;
                if (typeof full.neuralHarmony.pullUpApplied === 'number') this._neuralHarmonyPullUpApplied = full.neuralHarmony.pullUpApplied;
                if (typeof full.neuralHarmony.totalPulled === 'number') this._neuralHarmonyTotalPulled = full.neuralHarmony.totalPulled;
                if (typeof full.neuralHarmony.productiveCycles === 'number') this._neuralHarmonyProductiveCycles = full.neuralHarmony.productiveCycles;
                if (typeof full.neuralHarmony.lastBalance === 'number') this._lastNeuralBalance = full.neuralHarmony.lastBalance;
            }

            if (full.calmBaseline) {
                this.calmBaseline = !!full.calmBaseline.calmBaseline;
                this._calmBaselineEnteredAt = full.calmBaseline.enteredAt || null;
                this._calmBaselineCycles = full.calmBaseline.cycles || 0;
                this._calmBaselineEntrances = full.calmBaseline.entrances || 0;
                this._calmBaselineExits = full.calmBaseline.exits || 0;
                this._calmDriftApplied = full.calmBaseline.driftApplied || 0;
                this._calmReturnDriftApplied = full.calmBaseline.returnDriftApplied || 0;
                this._minutesInCalmBaseline = full.calmBaseline.minutesInCalmBaseline || 0;
                this._calmBaselineTotalMs = full.calmBaseline.totalMs || 0;
                if (Array.isArray(full.calmBaseline.history)) {
                    this._calmBaselineHistory = full.calmBaseline.history.slice(-this._calmBaselineMaxHistory);
                }
            }

            const opStats = this.operationGenesis.getStats();
            systemCore.logSystem(
                `🧠 CognitiveSystem restaurado: ${this.goals.length} metas-espejo, ` +
                `${this.thoughtHistory.length} pensamientos, ${this.decisionHistory.length} decisiones, ` +
                `${this.workingMemory.items.length} items en WM · ` +
                `Operaciones cognitivas: ${opStats.generatedOps} [${opStats.opNames.join(', ') || 'ninguna'}] · ` +
                `Entradas a calma: ${this._calmBaselineEntrances} · ` +
                `Harmony: ${this._neuralHarmonyCycles} ciclos, ${this._neuralHarmonyPullUpApplied} pull-ups`
            );
            return true;
        } catch (err) {
            systemCore.logSystem(`Error importando CognitiveSystem: ${err.message}`, 'warning');
            return false;
        }
    }

    reset() {
        this.initializeState();
        this.goals = [];
        this.plans = [];
        this.currentPlan = null;
        this.decisionHistory = [];
        this.thoughtHistory = [];
        this.insightMoments = [];
        this.creativeSpikes = 0;
        this._pendingThoughts = [];
        this._pendingDecisions = [];
        this._thoughtTheme = null;
        this._thoughtMomentum = 0;
        this.operationGenesis = new OperationGenesis();
        this.thoughtComposer = new ThoughtComposer(this.operationGenesis);
        this.errorAmplifier = new ErrorAmplifier();
        this._affectiveTint = {};
        this._lastSyncAt = 0;
        this._lastReflectionAt = 0;
        this._syncedFromMotivation = 0;
        this._reflectionsCount = 0;
        this._syncErrors = 0;
        this._lastNeuralSignals = null;
        this._lastNeuralReadAt = 0;
        this._neuralReadErrors = 0;
        this._neuralReadsSkipped = 0;
        this._bloqueoSources.clear();
        this._bloqueoResetCount = 0;
        this._fatigaResetCount = 0;
        this._bloqueoHighSince = null;
        this._bloqueoForcedResets = 0;
        this._baselinePullsCount = 0;
        this._saturationsApplied = 0;
        this._saturationsAppliedV8 = 0;
        this._forcedPullsApplied = 0;
        this._crossInhibitionsApplied = 0;
        this._hardClampsApplied = 0;
        this.calmBaseline = false;
        this._calmBaselineEnteredAt = null;
        this._calmBaselineCycles = 0;
        this._calmBaselineEntrances = 0;
        this._calmBaselineExits = 0;
        this._calmDriftApplied = 0;
        this._calmReturnDriftApplied = 0;
        this._minutesInCalmBaseline = 0;
        this._calmBaselineTotalMs = 0;
        this._calmBaselineHistory = [];

        this._neuralHarmonyActive = false;
        this._neuralHarmonyCycles = 0;
        this._neuralHarmonyPullUpApplied = 0;
        this._neuralHarmonyTotalPulled = 0;
        this._neuralHarmonyProductiveCycles = 0;
        this._lastNeuralBalance = 0.5;

        this.setupGoalSystem();
    }
}

systemCore.registerModule('cognitive', new CognitiveSystem());
