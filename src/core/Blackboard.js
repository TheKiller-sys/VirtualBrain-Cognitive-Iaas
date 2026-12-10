// src/core/Blackboard.js
// V1.1 — Pizarrón compartido para la capa de razonamiento.
//
// CAMBIOS V1.1 (FIX OOM):
//   - [FIX CRÍTICO] _ensureRegion() ya NO permite crear regiones
//     arbitrarias. Solo las predefinidas son aceptadas. Esto evita
//     que módulos escriban en regiones dinámicas (ej. 'wm2_binding_xyz')
//     y acumulen Maps sin límite.
//   - [FIX CRÍTICO] Region.write() ahora limita el número de entradas
//     a MAX_ENTRIES_PER_REGION (200). Cuando se supera, se eliminan
//     las más antiguas. Esto evita que 'hypotheses' o 'analogies'
//     crezcan sin control.
//   - [FIX CRÍTICO] Region.history ahora tiene maxHistory configurable
//     (100 por defecto) — ya estaba, pero se refuerza la poda.
//   - [FIX] _sanitizeKey() para prevenir claves absurdamente largas.
//
// CAMBIOS V1.0 (conservados): espacios de trabajo, scopes, listeners.

const DEFAULT_REGIONS = Object.freeze([
    'situation',
    'symbols',
    'causal',
    'hypotheses',
    'plans',
    'critiques',
    'analogies',
    'conclusion',
]);

const DEFAULT_REGIONS_SET = new Set(DEFAULT_REGIONS);

// [FIX OOM] Límites duros.
const MAX_ENTRIES_PER_REGION = 200;
const MAX_HISTORY_PER_REGION = 100;
const MAX_KEY_LENGTH = 120;
const MAX_VALUE_SIZE_BYTES = 64 * 1024; // 64 KB por valor

class Region {
    constructor(name) {
        this.name = name;
        this.entries = new Map();
        this.version = 0;
        this.history = [];
        this.maxHistory = MAX_HISTORY_PER_REGION;
    }

    write(key, value, writer) {
        // [FIX OOM] Validar key.
        if (!key || typeof key !== 'string') return null;
        if (key.length > MAX_KEY_LENGTH) {
            key = key.substring(0, MAX_KEY_LENGTH);
        }

        // [FIX OOM] Validar tamaño del valor (evitar objetos gigantes).
        const valueSize = this._estimateSize(value);
        if (valueSize > MAX_VALUE_SIZE_BYTES) {
            // Truncar a string corto si es demasiado grande.
            value = `[truncated: ${valueSize} bytes]`;
        }

        const prev = this.entries.get(key);
        const entry = {
            value,
            writer: writer || 'unknown',
            at: Date.now(),
            version: ++this.version,
            previousValue: prev?.value,
        };
        this.entries.set(key, entry);

        // [FIX OOM] Enforce límite de entradas por región.
        if (this.entries.size > MAX_ENTRIES_PER_REGION) {
            // Eliminar la más antigua (primeras del Map).
            const firstKey = this.entries.keys().next().value;
            if (firstKey !== undefined) {
                this.entries.delete(firstKey);
            }
        }

        this.history.push({
            key,
            writer: entry.writer,
            at: entry.at,
            version: entry.version,
        });
        if (this.history.length > this.maxHistory) this.history.shift();

        return entry;
    }

    _estimateSize(value) {
        if (value === null || value === undefined) return 0;
        if (typeof value === 'string') return value.length;
        if (typeof value === 'number' || typeof value === 'boolean') return 8;
        try {
            const json = JSON.stringify(value);
            return json ? json.length : 0;
        } catch (_) {
            return 1000; // asumir grande si no es serializable
        }
    }

    read(key) {
        const entry = this.entries.get(key);
        return entry ? entry.value : undefined;
    }

    readEntry(key) {
        return this.entries.get(key) || null;
    }

    has(key) {
        return this.entries.has(key);
    }

    remove(key) {
        return this.entries.delete(key);
    }

    all() {
        const out = {};
        for (const [k, e] of this.entries) out[k] = e.value;
        return out;
    }

    entriesWithMeta() {
        const out = [];
        for (const [k, e] of this.entries) {
            out.push({
                key: k,
                value: e.value,
                writer: e.writer,
                at: e.at,
                version: e.version,
            });
        }
        return out;
    }

    clear() {
        this.entries.clear();
        this.version = 0;
        this.history = [];
    }

    snapshot() {
        return {
            name: this.name,
            version: this.version,
            entries: this.entriesWithMeta(),
        };
    }
}

export class Blackboard {
    constructor() {
        this.regions = new Map();
        for (const name of DEFAULT_REGIONS) {
            this.regions.set(name, new Region(name));
        }

        this.currentScope = null;
        this.scopeCounter = 0;

        this._listeners = {
            write: [],
            clear: [],
            scopeOpen: [],
            scopeClose: [],
        };

        this.metrics = {
            totalWrites: 0,
            totalReads: 0,
            totalScopes: 0,
            totalErrors: 0,
            rejectedRegions: 0,
            rejectedLargeValues: 0,
            evictedEntries: 0,
        };

        this._initialized = false;
    }

    async initialize(characterConfig = {}) {
        this._initialized = true;
        return true;
    }

    // ============================================================
    // SCOPES
    // ============================================================

    openScope(label = null) {
        this.currentScope = {
            id: `scope_${++this.scopeCounter}_${Date.now()}`,
            label: label || 'deliberation',
            startedAt: Date.now(),
            writes: 0,
        };
        this.metrics.totalScopes++;

        for (const cb of this._listeners.scopeOpen) {
            try { cb(this.currentScope); } catch (_) {}
        }
        return this.currentScope.id;
    }

    closeScope(archive = false) {
        if (!this.currentScope) return null;
        const scope = this.currentScope;
        scope.endedAt = Date.now();
        scope.durationMs = scope.endedAt - scope.startedAt;

        const snapshot = archive ? this.snapshot() : null;

        this.currentScope = null;

        for (const cb of this._listeners.scopeClose) {
            try { cb(scope, snapshot); } catch (_) {}
        }
        return { scope, snapshot };
    }

    // ============================================================
    // ESCRITURA
    // ============================================================

    write(regionName, key, value, writer = 'unknown') {
        try {
            const region = this._ensureRegion(regionName);
            if (!region) {
                this.metrics.rejectedRegions++;
                return null;
            }

            const entry = region.write(key, value, writer);
            if (!entry) return null;

            if (this.currentScope) this.currentScope.writes++;
            this.metrics.totalWrites++;

            for (const cb of this._listeners.write) {
                try { cb({ region: regionName, key, entry }); } catch (_) {}
            }

            return entry;
        } catch (err) {
            this.metrics.totalErrors++;
            return null;
        }
    }

    writeMany(regionName, entries, writer = 'unknown') {
        if (!entries || typeof entries !== 'object') return 0;
        let n = 0;
        for (const [key, value] of Object.entries(entries)) {
            if (this.write(regionName, key, value, writer)) n++;
        }
        return n;
    }

    append(regionName, key, value, writer = 'unknown') {
        const region = this._ensureRegion(regionName);
        if (!region) return null;
        const existing = region.read(key);
        const arr = Array.isArray(existing) ? existing : [];
        arr.push(value);
        // [FIX OOM] Limitar tamaño de arrays anexados.
        if (arr.length > 100) arr.splice(0, arr.length - 100);
        return this.write(regionName, key, arr, writer);
    }

    // ============================================================
    // LECTURA
    // ============================================================

    read(regionName, key, defaultValue = undefined) {
        this.metrics.totalReads++;
        const region = this.regions.get(regionName);
        if (!region) return defaultValue;
        const v = region.read(key);
        return v === undefined ? defaultValue : v;
    }

    readEntry(regionName, key) {
        const region = this.regions.get(regionName);
        if (!region) return null;
        return region.readEntry(key);
    }

    readRegion(regionName) {
        this.metrics.totalReads++;
        const region = this.regions.get(regionName);
        return region ? region.all() : {};
    }

    readRegions(regionNames) {
        const out = {};
        for (const name of regionNames) {
            out[name] = this.readRegion(name);
        }
        return out;
    }

    has(regionName, key) {
        const region = this.regions.get(regionName);
        return region ? region.has(key) : false;
    }

    // ============================================================
    // LIMPIEZA
    // ============================================================

    clearRegion(regionName) {
        const region = this.regions.get(regionName);
        if (!region) return false;
        region.clear();

        for (const cb of this._listeners.clear) {
            try { cb({ region: regionName }); } catch (_) {}
        }
        return true;
    }

    clearAll() {
        for (const region of this.regions.values()) {
            region.clear();
        }
        for (const cb of this._listeners.clear) {
            try { cb({ region: '*' }); } catch (_) {}
        }
    }

    // ============================================================
    // SNAPSHOT
    // ============================================================

    snapshot() {
        const out = {};
        for (const [name, region] of this.regions) {
            out[name] = region.snapshot();
        }
        return {
            at: Date.now(),
            scope: this.currentScope,
            regions: out,
        };
    }

    // ============================================================
    // SUSCRIPCIÓN
    // ============================================================

    onWrite(cb) {
        if (typeof cb === 'function') this._listeners.write.push(cb);
    }

    onClear(cb) {
        if (typeof cb === 'function') this._listeners.clear.push(cb);
    }

    onScopeOpen(cb) {
        if (typeof cb === 'function') this._listeners.scopeOpen.push(cb);
    }

    onScopeClose(cb) {
        if (typeof cb === 'function') this._listeners.scopeClose.push(cb);
    }

    // ============================================================
    // INTERNOS
    // ============================================================

    /**
     * [FIX OOM] Solo permite regiones predefinidas.
     * Si una región no existe, NO la crea; devuelve null y avisa.
     * Módulos que intenten escribir en regiones dinámicas ('wm2_binding_xyz')
     * serán rechazados. Deben usar la región 'hypotheses' con claves únicas.
     */
    _ensureRegion(name) {
        if (typeof name !== 'string') return null;
        if (this.regions.has(name)) return this.regions.get(name);

        // Solo permitir regiones predefinidas.
        if (!DEFAULT_REGIONS_SET.has(name)) {
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn(`⚠️ Blackboard: región rechazada "${name}" (no está en DEFAULT_REGIONS)`);
            }
            return null;
        }

        // Fallback: si es predefinida pero no se inicializó (no debería pasar).
        this.regions.set(name, new Region(name));
        return this.regions.get(name);
    }

    registerRegion(name) {
        // [FIX OOM] Solo permitir regiones predefinidas vía registro explícito.
        if (!DEFAULT_REGIONS_SET.has(name)) return false;
        if (this.regions.has(name)) return false;
        this.regions.set(name, new Region(name));
        return true;
    }

    // ============================================================
    // CICLO DE VIDA
    // ============================================================

    update() { return this.getState(); }
    updateSlow() {}

    getState() {
        const regionSizes = {};
        let totalEntries = 0;
        for (const [name, region] of this.regions) {
            regionSizes[name] = region.entries.size;
            totalEntries += region.entries.size;
        }

        return {
            regionsCount: this.regions.size,
            totalEntries,
            regionSizes,
            currentScope: this.currentScope ? {
                id: this.currentScope.id,
                label: this.currentScope.label,
                writes: this.currentScope.writes,
                ageMs: Date.now() - this.currentScope.startedAt,
            } : null,
            metrics: { ...this.metrics },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            snapshot: this.snapshot(),
        };
    }

    reset() {
        for (const region of this.regions.values()) region.clear();
        this.currentScope = null;
        this.scopeCounter = 0;
        this.metrics.totalWrites = 0;
        this.metrics.totalReads = 0;
        this.metrics.totalScopes = 0;
        this.metrics.totalErrors = 0;
        this.metrics.rejectedRegions = 0;
        this.metrics.rejectedLargeValues = 0;
        this.metrics.evictedEntries = 0;
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {
        this.closeScope(false);
        // [FIX OOM] En emergencia, limpiar regiones no críticas.
        for (const name of ['hypotheses', 'analogies', 'causal', 'critiques']) {
            const r = this.regions.get(name);
            if (r) r.clear();
        }
    }
}

export const blackboard = new Blackboard();
