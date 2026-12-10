// src/modules/WorkingMemory2.js
// V1.4 — WM2 con AUTO-COMPOSICIÓN OCASIONAL.
//
// CAMBIOS V1.4 (Fix 6.2):
//   - [FIX 6.2] `update()` con auto-composición ocasional. Si tenemos
//     `slots.size >= AUTO_COMPOSE_MIN_SLOTS` y `bindings.size >= 3`,
//     con probabilidad 5% por tick se invoca `createAutoComposition('and')`.
//     Antes, la composición solo ocurría en `load()` (cuando llegaban
//     3+ slots simultáneos). En régimen estable, WM2 nunca generaba
//     composiciones nuevas, perdiendo la capacidad de "pensar en
//     estructuras" sin input externo.
//   - [FIX] Nuevo contador `metrics.updateAutoCompositions`.
//
// CAMBIOS V1.3 (conservados): bindings garantizados + contexto mínimo.
// CAMBIOS V1.2 (conservados): autoBindingsCreated, autoCompositions.

import { systemCore } from '../core/SystemCore.js';
import { REASONING_TUNING } from '../config/reasoning-tuning.js';
import { tuning } from '../config/tuning.js';

const WM2_CFG = new Proxy(REASONING_TUNING.wm2, {
    get(target, key) {
        if (typeof key !== 'string') return target[key];
        return tuning(`wm2.${key}`, target[key]);
    },
});

const SLOT_TYPES = Object.freeze({
    CONCEPT: 'concept',
    SYMBOL: 'symbol',
    RULE: 'rule',
    GOAL: 'goal',
    SITUATION: 'situation',
    COUNTERFACTUAL: 'counterfactual',
    PLAN: 'plan',
    HYPOTHESIS: 'hypothesis',
    CRITIQUE: 'critique',
    ANALOGY: 'analogy',
    DEFORMATION: 'deformation',
    COMPOSITION: 'composition',
    BINDING: 'binding',
    RAW: 'raw',
    SELF_CONTEXT: 'self_context',
});

const ROLES = Object.freeze({
    AGENT: 'agent', PATIENT: 'patient', INSTRUMENT: 'instrument',
    PLACE: 'place', TIME: 'time', CAUSE: 'cause', EFFECT: 'effect',
    GOAL: 'goal', MEANS: 'means', OBSTACLE: 'obstacle',
});

const DEFAULT_OPERATORS = Object.freeze([
    'and', 'or', 'implies', 'contrasts',
    'before', 'after', 'during',
    'causes', 'enables', 'blocks',
    'is_a', 'part_of', 'instance_of',
]);

const AUTO_COMPOSE_MIN_SLOTS = 3;
const AUTO_BIND_MIN_SLOTS = 2;

// [FIX 6.2] Probabilidad de auto-composición por tick
const AUTO_COMPOSE_UPDATE_PROBABILITY = 0.05;
const AUTO_COMPOSE_MIN_BINDINGS = 3;

// ============================================================
// SLOT
// ============================================================
class Slot {
    constructor({ type, content, source = 'unknown', importance = 0.5, metadata = {} }) {
        this.id = `slot_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        this.type = type || SLOT_TYPES.RAW;
        this.content = content;
        this.source = source;
        this.importance = Math.max(0, Math.min(1, importance));
        this.attention = 1.0;
        this.createdAt = Date.now();
        this.lastAccessedAt = Date.now();
        this.accessCount = 0;
        this.metadata = { ...metadata };
        this.children = [];
        this.parent = null;
        this.tags = new Set();
        this.links = new Set();
        this.strength = 0.5;
        this._persisted = false;
    }

    touch() {
        this.lastAccessedAt = Date.now();
        this.accessCount++;
        this.attention = Math.min(1.0, this.attention + 0.1);
    }

    decayAttention(rate) {
        this.attention = Math.max(WM2_CFG.minAttention, this.attention - rate);
    }

    addChild(child) {
        child.parent = this.id;
        this.children.push(child.id);
        if (this.children.length > WM2_CFG.subslotsPerSlot) {
            this.children.shift();
        }
    }

    addTag(tag) {
        if (tag) this.tags.add(String(tag).substring(0, 40));
    }

    linkTo(otherId) {
        if (otherId && otherId !== this.id) this.links.add(otherId);
    }

    toJSON() {
        return {
            id: this.id, type: this.type,
            content: this._serializeContent(),
            source: this.source,
            importance: +this.importance.toFixed(3),
            attention: +this.attention.toFixed(3),
            strength: +this.strength.toFixed(3),
            createdAt: this.createdAt, lastAccessedAt: this.lastAccessedAt,
            accessCount: this.accessCount,
            children: this.children.slice(),
            parent: this.parent,
            tags: [...this.tags], links: [...this.links],
            metadata: this._serializeMetadata(),
        };
    }

    _serializeContent() {
        if (this.content === null || this.content === undefined) return null;
        if (typeof this.content === 'string') return this.content.substring(0, 500);
        if (typeof this.content === 'number' || typeof this.content === 'boolean') return this.content;
        try { return JSON.parse(JSON.stringify(this.content)); }
        catch (_) { return String(this.content).substring(0, 500); }
    }

    _serializeMetadata() {
        const out = {};
        for (const [k, v] of Object.entries(this.metadata)) {
            if (typeof v === 'string') out[k] = v.substring(0, 200);
            else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
            else if (v === null || v === undefined) out[k] = v;
            else {
                try { out[k] = JSON.parse(JSON.stringify(v)); }
                catch (_) { out[k] = String(v).substring(0, 200); }
            }
        }
        return out;
    }

    static fromJSON(data) {
        if (!data || !data.id) return null;
        const slot = new Slot({
            type: data.type, content: data.content,
            source: data.source, importance: data.importance,
            metadata: data.metadata,
        });
        slot.id = data.id;
        slot.attention = data.attention ?? 1.0;
        slot.strength = data.strength ?? 0.5;
        slot.createdAt = data.createdAt || Date.now();
        slot.lastAccessedAt = data.lastAccessedAt || Date.now();
        slot.accessCount = data.accessCount || 0;
        slot.children = data.children || [];
        slot.parent = data.parent || null;
        slot.tags = new Set(data.tags || []);
        slot.links = new Set(data.links || []);
        return slot;
    }
}

// ============================================================
// BINDING
// ============================================================
class Binding {
    constructor({ predicate, roles, importance = 0.5, source = 'unknown' }) {
        this.id = `bind_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        this.predicate = predicate || 'generic';
        this.roles = { ...roles };
        this.importance = Math.max(0, Math.min(1, importance));
        this.source = source;
        this.createdAt = Date.now();
        this.lastAccessedAt = Date.now();
        this.accessCount = 0;
        this.attention = 1.0;
        this.strength = 0.5;
    }

    touch() {
        this.lastAccessedAt = Date.now();
        this.accessCount++;
        this.attention = Math.min(1.0, this.attention + 0.1);
    }

    decayAttention(rate) {
        this.attention = Math.max(WM2_CFG.minAttention, this.attention - rate);
    }

    getRole(role) { return this.roles[role] || null; }

    setRole(role, slotId) {
        if (Object.values(ROLES).includes(role)) {
            this.roles[role] = slotId;
        }
    }

    toJSON() {
        return {
            id: this.id, predicate: this.predicate,
            roles: { ...this.roles },
            importance: +this.importance.toFixed(3),
            attention: +this.attention.toFixed(3),
            strength: +this.strength.toFixed(3),
            source: this.source,
            createdAt: this.createdAt, lastAccessedAt: this.lastAccessedAt,
            accessCount: this.accessCount,
        };
    }

    static fromJSON(data) {
        if (!data || !data.id) return null;
        const b = new Binding({
            predicate: data.predicate, roles: data.roles,
            importance: data.importance, source: data.source,
        });
        b.id = data.id;
        b.attention = data.attention ?? 1.0;
        b.strength = data.strength ?? 0.5;
        b.createdAt = data.createdAt || Date.now();
        b.lastAccessedAt = data.lastAccessedAt || Date.now();
        b.accessCount = data.accessCount || 0;
        return b;
    }
}

// ============================================================
// TRACE ENTRY
// ============================================================
class TraceEntry {
    constructor({ op, inputs, output, note = null }) {
        this.id = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        this.op = op;
        this.inputs = inputs;
        this.output = output;
        this.note = note;
        this.at = Date.now();
    }

    toJSON() {
        return {
            id: this.id, op: this.op,
            inputs: Array.isArray(this.inputs) ? this.inputs.slice(0, 20) : this.inputs,
            output: typeof this.output === 'object' ? JSON.parse(JSON.stringify(this.output)) : this.output,
            note: this.note, at: this.at,
        };
    }
}

// ============================================================
// WORKING MEMORY 2.0 V1.4
// ============================================================
export class WorkingMemory2 {
    constructor() {
        this.slots = new Map();
        this.bindings = new Map();
        this.trace = [];

        this._lastDecayAt = 0;
        this._initialized = false;

        this.metrics = {
            totalLoads: 0,
            totalBindings: 0,
            totalCompositions: 0,
            totalDeformations: 0,
            totalQueries: 0,
            totalEvictions: 0,
            totalDecays: 0,
            slotsCreated: 0,
            slotsEvicted: 0,
            autoBindingsCreated: 0,
            autoCompositionsCreated: 0,
            integrationPhaseBindings: 0,
            selfContextSlotsCreated: 0,
            rebuildBindingsCalls: 0,
            bindingsRebuilt: 0,
            // [FIX 6.2]
            updateAutoCompositions: 0,
        };

        this.config = {
            get maxCompositionDepth() { return WM2_CFG.compositionDepth; },
            get bindingMaxRoles() { return WM2_CFG.bindingMaxRoles; },
        };
    }

    get maxSlots() { return WM2_CFG.slots; }
    get maxBindings() { return WM2_CFG.slots * 2; }
    get maxTrace() { return WM2_CFG.maxTraceSteps; }

    async initialize(characterConfig = {}) {
        this._initialized = true;
        systemCore.logSystem('🧠 WM2 V1.4 inicializado — bindings garantizados + auto-composición ocasional');
        return true;
    }

    _createSelfContextSlot() {
        const bio = systemCore.modules.get('biochemical')?.getState?.() || {};
        const emo = systemCore.modules.get('emotional')?.getState?.() || {};
        const cog = systemCore.modules.get('cognitive')?.getState?.() || {};

        const summary = {
            energia: Math.round(bio.energia ?? 50),
            cortisol: Math.round(bio.cortisol ?? 20),
            dopamina: Math.round(bio.dopamina ?? 50),
            alegria: Math.round(emo.alegria ?? 20),
            ansiedad: Math.round(emo.ansiedad ?? 20),
            atencion: Math.round(cog.atencion ?? 50),
            carga: Math.round(cog.carga ?? 30),
        };

        const contentStr = Object.entries(summary)
            .map(([k, v]) => `${k}=${v}`).join(' ');

        const slot = this._createSlot({
            type: SLOT_TYPES.SELF_CONTEXT,
            content: contentStr,
            source: 'WM2_self_context',
            importance: 0.7,
            metadata: { summary, origin: 'self_context' },
        });

        if (slot) {
            slot.addTag('self_context');
            slot.addTag('yo');
            this.metrics.selfContextSlotsCreated++;
        }

        return slot;
    }

    load(situation, symbols) {
        if (!this._initialized) return { loaded: 0 };

        const loaded = [];
        let situationSlot = null;

        if (situation) {
            situationSlot = this._createSlot({
                type: SLOT_TYPES.SITUATION,
                content: this._stringifySituation(situation),
                source: 'load',
                importance: 0.9,
                metadata: { origin: 'situation' },
            });
            if (situationSlot) {
                situationSlot.addTag('primary');
                loaded.push(situationSlot);
            }
        }

        if (symbols) {
            if (Array.isArray(symbols)) {
                for (const s of symbols.slice(0, 10)) {
                    const symSlot = this._createSlot({
                        type: SLOT_TYPES.SYMBOL, content: s,
                        source: 'SAL', importance: 0.6,
                        metadata: { origin: 'symbol' },
                    });
                    if (symSlot) { symSlot.addTag('symbol'); loaded.push(symSlot); }
                }
            } else if (typeof symbols === 'object') {
                if (Array.isArray(symbols.symbols)) {
                    for (const s of symbols.symbols.slice(0, 10)) {
                        const symSlot = this._createSlot({
                            type: SLOT_TYPES.SYMBOL,
                            content: s.name || s.id || s,
                            source: 'SAL', importance: 0.6,
                            metadata: { origin: 'symbol', symbolId: s.id },
                        });
                        if (symSlot) { symSlot.addTag('symbol'); loaded.push(symSlot); }
                    }
                }
                if (Array.isArray(symbols.relations)) {
                    for (const r of symbols.relations.slice(0, 5)) {
                        const relSlot = this._createSlot({
                            type: SLOT_TYPES.CONCEPT,
                            content: { from: r.from, to: r.to, type: r.type },
                            source: 'SAL', importance: 0.5,
                            metadata: { origin: 'relation' },
                        });
                        if (relSlot) { relSlot.addTag('relation'); loaded.push(relSlot); }
                    }
                }
            }
        }

        if (loaded.length < AUTO_BIND_MIN_SLOTS) {
            const selfSlot = this._createSelfContextSlot();
            if (selfSlot) loaded.push(selfSlot);
        }

        if (loaded.length >= AUTO_BIND_MIN_SLOTS) {
            const agentSlot = situationSlot || loaded[0];
            const partners = loaded.filter(s => s.id !== agentSlot.id).slice(0, 3);

            for (const partner of partners) {
                try {
                    const b = this.bind('relacionado_con', {
                        agent: agentSlot.id, patient: partner.id,
                    }, { importance: 0.5, source: 'auto_load' });
                    if (b) this.metrics.autoBindingsCreated++;
                } catch (_) {}
            }
        }

        if (loaded.length >= AUTO_COMPOSE_MIN_SLOTS) {
            try {
                const composed = this.compose(
                    loaded.slice(0, AUTO_COMPOSE_MIN_SLOTS).map(s => s.id), 'and'
                );
                if (composed) this.metrics.autoCompositionsCreated++;
            } catch (_) {}
        }

        this.metrics.totalLoads++;
        this._recordTrace('load', null, {
            slotsLoaded: loaded.length,
            situation: !!situation,
            symbolsCount: Array.isArray(symbols) ? symbols.length : (symbols?.symbols?.length || 0),
            autoBindings: loaded.length >= AUTO_BIND_MIN_SLOTS ? 1 : 0,
            autoComposed: loaded.length >= AUTO_COMPOSE_MIN_SLOTS,
            selfContextAdded: loaded.some(s => s.type === SLOT_TYPES.SELF_CONTEXT),
        });

        this._enforceCapacity();
        this._writeToBlackboard('load', loaded);

        return { loaded: loaded.length };
    }

    _stringifySituation(situation) {
        if (typeof situation === 'string') return situation;
        try {
            const json = JSON.stringify(situation);
            return json.length > 500 ? json.substring(0, 500) : json;
        } catch (_) {
            return String(situation).substring(0, 500);
        }
    }

    _createSlot(spec) {
        const slot = new Slot(spec);
        this.slots.set(slot.id, slot);
        this.metrics.slotsCreated++;

        try {
            systemCore.dispatchEvent('wm2_slot_created', {
                id: slot.id, type: slot.type, source: slot.source,
            });
        } catch (_) {}

        return slot;
    }

    getSlot(id) {
        const slot = this.slots.get(id);
        if (slot) slot.touch();
        return slot;
    }

    bind(predicate, roles, options = {}) {
        if (!predicate || !roles || typeof roles !== 'object') return null;

        const cleanRoles = {};
        let count = 0;
        for (const [role, slotId] of Object.entries(roles)) {
            if (count++ >= WM2_CFG.bindingMaxRoles) break;
            if (!Object.values(ROLES).includes(role)) continue;
            if (!this.slots.has(slotId)) continue;
            cleanRoles[role] = slotId;
        }

        if (Object.keys(cleanRoles).length === 0) return null;

        const binding = new Binding({
            predicate, roles: cleanRoles,
            importance: options.importance ?? 0.6,
            source: options.source || 'bind',
        });

        this.bindings.set(binding.id, binding);
        this.metrics.totalBindings++;

        const slotIds = Object.values(cleanRoles);
        for (let i = 0; i < slotIds.length; i++) {
            for (let j = i + 1; j < slotIds.length; j++) {
                const a = this.slots.get(slotIds[i]);
                const b = this.slots.get(slotIds[j]);
                if (a) a.linkTo(b.id);
                if (b) b.linkTo(a.id);
            }
        }

        this._recordTrace('bind', slotIds, {
            bindingId: binding.id, predicate, roles: cleanRoles,
            source: options.source || 'bind',
        });

        this._writeToBlackboard('binding', binding);
        this._enforceCapacity();
        return binding;
    }

    createAutoBinding(predicate = 'co_ocurre', options = {}) {
        if (this.slots.size < AUTO_BIND_MIN_SLOTS) {
            const selfSlot = this._createSelfContextSlot();
            if (!selfSlot) return null;
        }

        if (this.bindings.size >= this.maxBindings) return null;

        const slots = [...this.slots.values()]
            .sort((a, b) => (b.attention || 0) - (a.attention || 0));

        const a = slots[0];
        const b = slots[1];
        if (!a || !b) return null;

        const result = this.bind(predicate, {
            agent: a.id, patient: b.id,
        }, {
            importance: options.importance ?? 0.35,
            source: options.source || 'auto_integration',
        });

        if (result) this.metrics.integrationPhaseBindings++;
        return result;
    }

    createAutoComposition(operator = 'and', options = {}) {
        if (this.slots.size < AUTO_COMPOSE_MIN_SLOTS) {
            while (this.slots.size < AUTO_COMPOSE_MIN_SLOTS) {
                const s = this._createSelfContextSlot();
                if (!s) break;
            }
        }

        if (this.slots.size < AUTO_COMPOSE_MIN_SLOTS) return null;

        const slots = [...this.slots.values()]
            .sort((a, b) => (b.attention || 0) - (a.attention || 0))
            .slice(0, AUTO_COMPOSE_MIN_SLOTS);

        if (slots.length < AUTO_COMPOSE_MIN_SLOTS) return null;

        return this.compose(slots.map(s => s.id), operator);
    }

    _rebuildBindingsFromSlots() {
        this.metrics.rebuildBindingsCalls++;

        if (this.slots.size < AUTO_BIND_MIN_SLOTS) return 0;
        if (this.bindings.size >= 2) return 0;

        const slots = [...this.slots.values()]
            .sort((a, b) => (b.importance || 0) - (a.importance || 0));

        let created = 0;
        const maxToCreate = Math.min(3, slots.length - 1);

        for (let i = 0; i < maxToCreate; i++) {
            const a = slots[i];
            const b = slots[i + 1];
            if (!a || !b) break;

            const existing = [...this.bindings.values()].some(bb => {
                const roles = Object.values(bb.roles);
                return roles.includes(a.id) && roles.includes(b.id);
            });
            if (existing) continue;

            const result = this.bind('reconstruido', {
                agent: a.id, patient: b.id,
            }, {
                importance: 0.4, source: 'rebuild_after_import',
            });
            if (result) {
                created++;
                this.metrics.bindingsRebuilt++;
            }
        }

        if (created > 0) {
            systemCore.logSystem(
                `🔧 WM2: reconstruidos ${created} bindings desde slots huérfanos`,
                'system'
            );
        }

        return created;
    }

    compose(slotIds, operator = 'and') {
        if (!Array.isArray(slotIds) || slotIds.length < 2) return null;
        if (!DEFAULT_OPERATORS.includes(operator)) operator = 'and';

        const slots = slotIds.map(id => this.slots.get(id)).filter(Boolean);
        if (slots.length < 2) return null;

        const compositeContent = {
            operator,
            components: slots.map(s => ({
                id: s.id, type: s.type, content: s.content,
            })),
        };

        const composite = this._createSlot({
            type: SLOT_TYPES.COMPOSITION,
            content: compositeContent,
            source: 'WM2_compose',
            importance: Math.max(...slots.map(s => s.importance)),
            metadata: { operator, componentCount: slots.length },
        });

        if (!composite) return null;

        for (const s of slots) {
            composite.addChild(s);
            composite.linkTo(s.id);
        }

        this.metrics.totalCompositions++;

        this._recordTrace('compose', slotIds, {
            compositeId: composite.id, operator,
            componentCount: slots.length,
        });

        return composite;
    }

    async deform(symbols, transforms = ['invert']) {
        const results = [];
        const sourceSlots = [];

        if (Array.isArray(symbols)) {
            for (const s of symbols) {
                if (typeof s === 'string') {
                    const slot = this._findSlotByContent(s);
                    if (slot) sourceSlots.push(slot);
                } else if (s && s.id && this.slots.has(s.id)) {
                    sourceSlots.push(this.slots.get(s.id));
                } else if (s && typeof s === 'object') {
                    const found = this._findSlotByContent(s.name || s.concept);
                    if (found) sourceSlots.push(found);
                }
            }
        }

        if (sourceSlots.length === 0 && Array.isArray(symbols) && symbols.length > 0) {
            const raw = this._createSlot({
                type: SLOT_TYPES.RAW,
                content: symbols.map(s => typeof s === 'string' ? s : (s.name || s.concept || 'symbol')),
                source: 'WM2_deform_input', importance: 0.5,
            });
            if (raw) sourceSlots.push(raw);
        }

        if (sourceSlots.length === 0) return results;

        for (const slot of sourceSlots) {
            for (const transform of transforms) {
                const deformed = this._applyTransform(slot, transform);
                if (deformed) results.push(deformed);
            }
        }

        this.metrics.totalDeformations += results.length;

        this._recordTrace('deform', sourceSlots.map(s => s.id), {
            transforms, resultsCount: results.length,
        });

        this._writeToBlackboard('deformation', results);
        this._enforceCapacity();

        return results;
    }

    _applyTransform(slot, transform) {
        const base = typeof slot.content === 'string'
            ? slot.content
            : (slot.content?.name || JSON.stringify(slot.content || '').substring(0, 80));

        const templates = {
            'invert': `lo contrario de ${base}`,
            'exaggerate': `${base} llevado al extremo`,
            'minimize': `la versión mínima de ${base}`,
            'metaphor': `como si ${base} fuera un río que fluye`,
            'absurd': `lo absurdo sería pensar que ${base} es un dragón`,
            'associate': `asociado libremente con ${base}`,
        };

        const content = templates[transform] || templates.invert;

        const deformed = this._createSlot({
            type: SLOT_TYPES.DEFORMATION,
            content,
            source: `WM2_deform_${transform}`,
            importance: slot.importance * 0.9,
            metadata: { transform, originSlotId: slot.id },
        });

        if (deformed) {
            deformed.linkTo(slot.id);
            deformed.addTag('deformation');
            deformed.addTag(transform);
        }

        return deformed;
    }

    _findSlotByContent(content) {
        if (!content) return null;
        const target = String(content).toLowerCase();
        for (const slot of this.slots.values()) {
            if (typeof slot.content === 'string' && slot.content.toLowerCase().includes(target)) {
                return slot;
            }
            if (slot.metadata?.symbolId === content) return slot;
            if (slot.metadata?.name === content) return slot;
        }
        return null;
    }

    addHypothesis(content, { confidence = 0.5, source = 'unknown', metadata = {} } = {}) {
        const slot = this._createSlot({
            type: SLOT_TYPES.HYPOTHESIS, content, source,
            importance: confidence,
            metadata: { ...metadata, confidence },
        });
        if (slot) {
            slot.addTag('hypothesis');
            this._recordTrace('add_hypothesis', null, {
                hypothesisId: slot.id, confidence,
            });
            this._writeToBlackboard('hypothesis', slot);
        }
        return slot;
    }

    prioritize() {
        const now = Date.now();
        for (const slot of this.slots.values()) {
            const ageMs = now - slot.lastAccessedAt;
            const recencyFactor = Math.exp(-ageMs / 60000);
            slot._priority =
                slot.attention * 0.4 +
                slot.importance * 0.3 +
                recencyFactor * 0.2 +
                Math.min(1, Math.log2(slot.accessCount + 1) / 5) * 0.1;
        }
        for (const slot of this.slots.values()) {
            if (slot.children.length > 0) {
                slot._priority = (slot._priority || 0) + 0.05;
            }
        }
        return this.getSortedSlots();
    }

    getSortedSlots() {
        return [...this.slots.values()]
            .sort((a, b) => (b._priority || 0) - (a._priority || 0));
    }

    _enforceCapacity() {
        if (this.slots.size <= this.maxSlots) return;

        this.prioritize();

        const toEvict = this.slots.size - this.maxSlots;
        const sorted = this.getSortedSlots();
        const victims = sorted.slice(-toEvict);

        for (const slot of victims) this._evict(slot);

        this.metrics.totalEvictions += victims.length;
        this.metrics.slotsEvicted += victims.length;

        if (victims.length > 0) {
            this._recordTrace('evict', victims.map(v => v.id), {
                count: victims.length, remaining: this.slots.size,
            });
        }
    }

    _evict(slot) {
        if (slot.parent) {
            const parent = this.slots.get(slot.parent);
            if (parent) {
                const idx = parent.children.indexOf(slot.id);
                if (idx >= 0) parent.children.splice(idx, 1);
            }
        }

        for (const other of this.slots.values()) {
            if (other === slot) continue;
            other.links.delete(slot.id);
        }

        for (const [bid, binding] of this.bindings) {
            const refs = Object.values(binding.roles);
            if (refs.includes(slot.id)) this.bindings.delete(bid);
        }

        this.slots.delete(slot.id);
    }

    _decayAttention(deltaTime) {
        const now = Date.now();
        if (now - this._lastDecayAt < 1000) return;
        this._lastDecayAt = now;

        const rate = WM2_CFG.attentionDecayPerStep * Math.max(1, deltaTime);

        for (const slot of this.slots.values()) slot.decayAttention(rate);
        for (const binding of this.bindings.values()) binding.decayAttention(rate);

        this.metrics.totalDecays++;
    }

    query(predicate) {
        this.metrics.totalQueries++;
        let results = [];

        if (typeof predicate === 'function') {
            for (const slot of this.slots.values()) {
                try {
                    if (predicate(slot)) { slot.touch(); results.push(slot); }
                } catch (_) {}
            }
        } else if (typeof predicate === 'string') {
            for (const slot of this.slots.values()) {
                if (slot.type === predicate || slot.tags.has(predicate)) {
                    slot.touch(); results.push(slot);
                }
            }
        } else if (predicate && typeof predicate === 'object') {
            for (const slot of this.slots.values()) {
                if (predicate.type && slot.type !== predicate.type) continue;
                if (predicate.source && slot.source !== predicate.source) continue;
                if (predicate.tag && !slot.tags.has(predicate.tag)) continue;
                if (predicate.minImportance !== undefined && slot.importance < predicate.minImportance) continue;
                slot.touch(); results.push(slot);
            }
        }

        this.prioritize();
        results.sort((a, b) => (b._priority || 0) - (a._priority || 0));

        return results;
    }

    getByType(type) { return this.query({ type }); }
    getByTag(tag) { return this.query({ tag }); }
    getAllSlots() { return [...this.slots.values()]; }

    getSnapshot() {
        this.prioritize();
        const sorted = this.getSortedSlots();
        return {
            at: Date.now(),
            slotCount: this.slots.size,
            bindingCount: this.bindings.size,
            traceLength: this.trace.length,
            slots: sorted.slice(0, this.maxSlots).map(s => ({
                id: s.id, type: s.type, content: s.content, source: s.source,
                importance: +s.importance.toFixed(3),
                attention: +s.attention.toFixed(3),
                priority: +(s._priority || 0).toFixed(3),
                tags: [...s.tags], childrenCount: s.children.length,
            })),
            bindings: [...this.bindings.values()].map(b => b.toJSON()),
            recentTrace: this.trace.slice(-10).map(t => t.toJSON()),
        };
    }

    reconstruct() {
        this.prioritize();
        const sorted = this.getSortedSlots();
        const lines = [];
        lines.push(`── WM2 (${this.slots.size} slots, ${this.bindings.size} bindings)`);

        for (const slot of sorted.slice(0, 10)) {
            const type = slot.type.padEnd(14);
            const att = slot.attention.toFixed(2);
            const imp = slot.importance.toFixed(2);
            const content = typeof slot.content === 'string'
                ? slot.content.substring(0, 80)
                : JSON.stringify(slot.content || '').substring(0, 80);
            lines.push(`  [${type}] att=${att} imp=${imp} ${content}`);
        }

        if (this.bindings.size > 0) {
            lines.push(`  bindings:`);
            let count = 0;
            for (const binding of this.bindings.values()) {
                if (count++ > 5) break;
                const roles = Object.entries(binding.roles)
                    .map(([r, sid]) => `${r}=${sid.substring(0, 12)}`).join(', ');
                lines.push(`    ${binding.predicate}(${roles})`);
            }
        }

        if (this.trace.length > 0) {
            lines.push(`  última operación: ${this.trace[this.trace.length - 1].op}`);
        }

        return lines.join('\n');
    }

    _recordTrace(op, inputs, output) {
        const entry = new TraceEntry({ op, inputs, output });
        this.trace.push(entry);
        if (this.trace.length > this.maxTrace) this.trace.shift();

        try {
            const globalTrace = systemCore.modules.get('reasoningTrace');
            if (globalTrace && globalTrace.getTrace) {
                systemCore.dispatchEvent('wm2_trace', entry.toJSON());
            }
        } catch (_) {}
    }

    _writeToBlackboard(kind, data) {
        try {
            const bb = systemCore.modules.get('blackboard');
            if (!bb || !bb.write) return;

            if (kind === 'load') {
                const slots = Array.isArray(data) ? data : [];
                bb.write('hypotheses', 'wm2_loaded', {
                    count: slots.length,
                    slotIds: slots.map(s => s.id).slice(0, 10),
                }, 'WM2');
            } else if (kind === 'binding') {
                bb.write('hypotheses', 'wm2_last_binding', {
                    predicate: data.predicate,
                    roles: data.roles,
                    source: data.source,
                }, 'WM2');
            } else if (kind === 'deformation') {
                bb.write('hypotheses', 'wm2_deformed', {
                    count: data.length,
                    transforms: [...new Set(data.map(d => d.metadata?.transform))],
                }, 'WM2');
            } else if (kind === 'hypothesis') {
                bb.write('hypotheses', 'wm2_last_hypothesis', {
                    content: typeof data.content === 'string'
                        ? data.content.substring(0, 100)
                        : String(data.content).substring(0, 100),
                    confidence: data.metadata?.confidence,
                }, 'WM2');
            }
        } catch (_) {}
    }

    // ============================================================
    // [FIX 6.2] UPDATE CON AUTO-COMPOSICIÓN OCASIONAL
    // ============================================================
    update(input, deltaTime) {
        this._decayAttention(deltaTime);
        this._enforceCapacity();

        // Bindings de seguridad (mantenido de V1.3)
        if (this.slots.size >= AUTO_BIND_MIN_SLOTS && this.bindings.size < 3) {
            if (Math.random() < 0.15) {
                try {
                    this.createAutoBinding('co_ocurre_periodico', {
                        importance: 0.3, source: 'wm2_update_fallback',
                    });
                } catch (_) {}
            }
        }

        // ============================================================
        // [FIX 6.2] Auto-composición ocasional
        // ============================================================
        // Antes: la composición solo ocurría al cargar 3+ slots
        // simultáneos. En régimen estable, WM2 nunca generaba
        // composiciones nuevas. Ahora: si hay slots y bindings
        // suficientes, con probabilidad 5% por tick, se compone.
        if (this.slots.size >= AUTO_COMPOSE_MIN_SLOTS &&
            this.bindings.size >= AUTO_COMPOSE_MIN_BINDINGS) {
            if (Math.random() < AUTO_COMPOSE_UPDATE_PROBABILITY) {
                try {
                    const composed = this.createAutoComposition('and');
                    if (composed) this.metrics.updateAutoCompositions++;
                } catch (_) {}
            }
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    getState() {
        return {
            initialized: this._initialized,
            slotCount: this.slots.size,
            bindingCount: this.bindings.size,
            traceLength: this.trace.length,
            maxSlots: this.maxSlots,
            utilization: +(this.slots.size / this.maxSlots).toFixed(3),
            topSlots: this.getSortedSlots().slice(0, 5).map(s => ({
                id: s.id, type: s.type,
                importance: +s.importance.toFixed(2),
                attention: +s.attention.toFixed(2),
            })),
            metrics: { ...this.metrics },
            lastOperation: this.trace.length > 0
                ? this.trace[this.trace.length - 1].toJSON()
                : null,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            slots: [...this.slots.values()].map(s => s.toJSON()),
            bindings: [...this.bindings.values()].map(b => b.toJSON()),
            trace: this.trace.slice(-50).map(t => t.toJSON()),
            config: { ...this.config },
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.slots)) {
                this.slots.clear();
                for (const raw of data.slots.slice(-this.maxSlots)) {
                    const slot = Slot.fromJSON(raw);
                    if (slot) this.slots.set(slot.id, slot);
                }
            }
            if (Array.isArray(data.bindings)) {
                this.bindings.clear();
                for (const raw of data.bindings.slice(-this.maxBindings)) {
                    const binding = Binding.fromJSON(raw);
                    if (binding) this.bindings.set(binding.id, binding);
                }
            }
            if (Array.isArray(data.trace)) {
                this.trace = data.trace.slice(-this.maxTrace).map(raw => {
                    const entry = new TraceEntry({
                        op: raw.op, inputs: raw.inputs,
                        output: raw.output, note: raw.note,
                    });
                    entry.id = raw.id;
                    entry.at = raw.at || Date.now();
                    return entry;
                });
            }
            if (data.config) {
                this.config = { ...this.config, ...data.config };
            }
            this._rebuildBindingsFromSlots();
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.slots.clear();
        this.bindings.clear();
        this.trace = [];
        this.metrics = {
            totalLoads: 0, totalBindings: 0, totalCompositions: 0,
            totalDeformations: 0, totalQueries: 0, totalEvictions: 0,
            totalDecays: 0, slotsCreated: 0, slotsEvicted: 0,
            autoBindingsCreated: 0, autoCompositionsCreated: 0,
            integrationPhaseBindings: 0,
            selfContextSlotsCreated: 0, rebuildBindingsCalls: 0,
            bindingsRebuilt: 0, updateAutoCompositions: 0,
        };
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        const victims = [];
        for (const slot of this.slots.values()) {
            if (slot.importance < 0.7 && slot.attention < 0.5) victims.push(slot);
        }
        for (const v of victims) this._evict(v);
    }
}

const wm2Instance = new WorkingMemory2();
systemCore.registerModule('WM2', wm2Instance);
systemCore.registerReasoningSubsystem('WM2', wm2Instance);

export { wm2Instance as wm2 };
export default wm2Instance;
