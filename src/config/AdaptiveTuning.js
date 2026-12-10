// src/config/AdaptiveTuning.js
// ============================================================
// ADAPTIVE TUNING — Capa de parámetros que puede mutar
// ============================================================
//
// El TUNING base es inmutable. Esta capa lo envuelve y permite
// que el sistema proponga y confirme cambios en sus propios
// parámetros, con trazabilidad completa.
//
// API:
//   get(path)                    → lee el valor (con override si existe)
//   set(path, value, reason)     → aplica un cambio directo
//   propose(path, value, reason) → propone un cambio (no aplica)
//   confirm(path, value, reason) → aplica un cambio (con voto)
//   revert(path)                 → revierte un override
//   narrate()                    → describe los cambios actuales
//   export()/import()            → persistencia

export class AdaptiveTuning {
    constructor(base) {
        if (!base || typeof base !== 'object') {
            throw new Error('AdaptiveTuning requiere un objeto base');
        }
        this.base = base;
        this.overrides = new Map();
        this.history = [];
        this.maxHistory = 500;
        this._pathCache = new Map();
    }

    _resolvePath(path) {
        if (this._pathCache.has(path)) return this._pathCache.get(path);
        const parts = String(path).split('.');
        let obj = this.base;
        for (const part of parts) {
            if (obj === undefined || obj === null) {
                this._pathCache.set(path, null);
                return null;
            }
            obj = obj[part];
        }
        this._pathCache.set(path, obj);
        return obj;
    }

    get(path) {
        const override = this.overrides.get(path);
        if (override !== undefined) return override.value;
        return this._resolvePath(path);
    }

    has(path) {
        return this.overrides.has(path) || this._resolvePath(path) !== null;
    }

    set(path, value, reason) {
        const current = this.get(path);
        this.overrides.set(path, {
            value,
            from: current,
            reason: reason || 'manual',
            confidence: 1.0,
            votes: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
        });
        this.history.push({
            path, from: current, to: value,
            reason: reason || 'manual',
            action: 'set', at: Date.now(),
        });
        this._trimHistory();
    }

    propose(path, newValue, reason) {
        const current = this.get(path);
        if (current === null) return null;

        const delta = Math.abs(newValue - current);
        if (delta < this._thresholdFor(path)) return null;

        const proposal = {
            path,
            from: current,
            to: newValue,
            delta,
            reason: reason || 'unspecified',
            confidence: 0.3,
            votes: 0,
            proposedAt: Date.now(),
        };

        this.history.push({ ...proposal, action: 'propose' });
        this._trimHistory();
        return proposal;
    }

    confirm(path, value, reason) {
        const current = this.get(path);
        const existing = this.overrides.get(path);

        if (existing) {
            existing.value = value;
            existing.confidence = Math.min(1.0, existing.confidence + 0.15);
            existing.votes++;
            existing.reason = reason || existing.reason;
            existing.updatedAt = Date.now();
        } else {
            this.overrides.set(path, {
                value,
                from: current,
                reason: reason || 'selfcore_decision',
                confidence: 0.5,
                votes: 1,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            });
        }

        this.history.push({
            path, from: current, to: value,
            reason, action: 'confirm', at: Date.now(),
        });
        this._trimHistory();
    }

    revert(path) {
        const existing = this.overrides.get(path);
        if (!existing) return false;
        this.overrides.delete(path);
        this.history.push({ path, action: 'revert', at: Date.now() });
        this._trimHistory();
        return true;
    }

    _thresholdFor(path) {
        const base = this._resolvePath(path);
        if (typeof base !== 'number') return 0.01;
        return Math.max(0.001, Math.abs(base) * 0.05);
    }

    _trimHistory() {
        if (this.history.length > this.maxHistory) {
            this.history = this.history.slice(-this.maxHistory);
        }
    }

    getOverrides() {
        return Array.from(this.overrides.entries()).map(([path, data]) => ({
            path,
            value: data.value,
            from: data.from,
            reason: data.reason,
            confidence: data.confidence,
            votes: data.votes,
            createdAt: data.createdAt,
            updatedAt: data.updatedAt,
        }));
    }

    narrate() {
        const overrides = this.getOverrides();
        if (overrides.length === 0) return 'Sigo siendo quien era.';
        const parts = ['He cambiado:'];
        for (const o of overrides) {
            parts.push(`${o.path} → ${o.value} (${o.reason})`);
        }
        return parts.join(' ');
    }

    export() {
        return {
            overrides: this.getOverrides(),
            history: this.history.slice(-100),
        };
    }

    import(data) {
        if (!data || !Array.isArray(data.overrides)) return false;
        for (const o of data.overrides) {
            this.overrides.set(o.path, {
                value: o.value,
                from: o.from,
                reason: o.reason,
                confidence: o.confidence ?? 0.5,
                votes: o.votes ?? 1,
                createdAt: o.createdAt || Date.now(),
                updatedAt: o.updatedAt || Date.now(),
            });
        }
        return true;
    }
}
