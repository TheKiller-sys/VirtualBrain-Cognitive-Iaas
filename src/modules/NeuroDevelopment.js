// ============================================================
// NEURODEVELOPMENT — Desarrollo medido por neurociencia real
// ============================================================
// Basado en: Purves, Kandel, Huttenlocher, Sporns, Buzsáki, Turrigiano
// ============================================================

export class NeuroDevelopment {
    constructor() {
        this._history = [];
        this._maxHistory = 100;
        this._lastComponents = null;
        this._lastDebug = null;
    }

    _num(obj, ...keys) {
        if (!obj || typeof obj !== 'object') return 0;
        for (const k of keys) {
            const v = obj[k];
            if (typeof v === 'number' && Number.isFinite(v)) return v;
        }
        return 0;
    }

    _findStdp(state, sub) {
        const candidates = [
            state?.stdp?.cumulative,
            state?.stdp,
            state?.substrate?.stdp?.cumulative,
            state?.substrate?.stdp,
            sub?.stdp?.cumulative,
            sub?.stdp,
            state?.substrate,
            sub,
            state,
        ].filter(Boolean);

        let significant = 0, strengthened = 0, weakened = 0;
        const found = [];
        for (const c of candidates) {
            if (!c || typeof c !== 'object') continue;
            const sgn = this._num(c, 'significant');
            const str = this._num(c, 'strengthened');
            const wk = this._num(c, 'weakened');
            if (sgn || str || wk) {
                found.push({ sgn, str, wk, keys: Object.keys(c).slice(0, 6) });
            }
            if (sgn > significant) significant = sgn;
            if (str > strengthened) strengthened = str;
            if (wk > weakened) weakened = wk;
        }

        this._lastDebug = {
            significant, strengthened, weakened,
            candidatesChecked: candidates.length,
            candidatesWithData: found,
        };
        return { significant, strengthened, weakened };
    }

    compute(neuralState, substrateState = null) {
        if (!neuralState && !substrateState) {
            return { total: 0, components: {}, band: null, debug: null };
        }
        const s = neuralState || {};
        const sub = substrateState || s.substrate || {};

        // 1. CONSOLIDACIÓN SINÁPTICA (LTP) — 30%
        const { significant, strengthened, weakened } = this._findStdp(s, sub);
        const consolidationBase = Math.tanh(significant / 100000);
        const totalChanges = strengthened + weakened;
        const ltpRatio = totalChanges > 0 ? strengthened / totalChanges : 0.5;
        const ltpPenalty = ltpRatio >= 0.75 && ltpRatio <= 0.90
            ? 1.0
            : ltpRatio < 0.75
                ? 0.5 + (ltpRatio / 0.75) * 0.5
                : 1.0 - (ltpRatio - 0.90) / 0.10 * 0.3;
        const consolidation = consolidationBase * ltpPenalty;

        // 2. PODA SINÁPTICA — 15%
        const pruned = s.prunedNeurons ?? sub.prunedNeurons ?? 0;
        const totalNeurons = sub.nNeurons ?? s.nNeurons ?? 50000;
        const pruneRatio = totalNeurons > 0 ? pruned / totalNeurons : 0;
        let pruning;
        if (pruneRatio < 0.05) pruning = (pruneRatio / 0.05) * 0.6;
        else if (pruneRatio <= 0.15) pruning = 0.6 + ((pruneRatio - 0.05) / 0.10) * 0.4;
        else pruning = Math.max(0, 1.0 - (pruneRatio - 0.15) * 2);

        // 3. ESPECIALIZACIÓN POBLACIONAL — 15%
        const popRaw = sub.populations ?? s.populations ?? 21;
        const popCount = (popRaw?.size ?? popRaw?.length ?? popRaw);
        const specialization = Math.min(1, (typeof popCount === 'number' ? popCount : 21) / 21);

        // 4. SINCRONIZACIÓN OSCILATORIA — 15%
        const bandWeights = { delta: 0.20, theta: 0.85, alpha: 0.75, beta: 0.95, gamma: 1.00 };
        const band = s.oscillationBand ?? sub.oscillationBand ?? 'delta';
        const bandScore = bandWeights[band] ?? 0.5;
        const oscStrength = s.oscillation?.strength ?? sub.oscillation?.strength ?? 0.5;
        const oscillation = bandScore * (0.6 + 0.4 * Math.min(1, oscStrength));

        // 5. HOMEOSTASIS E/I — 25%
        const balance = s.excitationInhibitionBalance ?? sub.excitationInhibitionBalance ?? 0.5;
        const eIProximity = 1 - Math.abs(balance - 0.5) * 2;
        const stability = s.healthBreakdown?.balanceHealth ?? 0.8;
        const homeostasis = eIProximity * stability;

        const components = {
            consolidation: consolidation * 0.30,
            pruning:       pruning * 0.15,
            specialization: specialization * 0.15,
            oscillation:   oscillation * 0.15,
            homeostasis:   homeostasis * 0.25,
        };
        const total = Object.values(components).reduce((a, b) => a + b, 0);

        this._history.push({ total, at: Date.now() });
        if (this._history.length > this._maxHistory) this._history.shift();
        this._lastComponents = components;

        return {
            total: +total.toFixed(4),
            components: Object.fromEntries(
                Object.entries(components).map(([k, v]) => [k, +v.toFixed(4)])
            ),
            band,
            debug: this._lastDebug,
            samples: this._history.length,
        };
    }

    getSmoothedDevelopment(windowSize = 10) {
        if (this._history.length === 0) return 0;
        const w = this._history.slice(-windowSize);
        return w.reduce((a, b) => a + b.total, 0) / w.length;
    }
    getLastComponents() { return this._lastComponents; }
    getLastDebug() { return this._lastDebug; }
    getHistory() { return [...this._history]; }
    reset() { this._history = []; this._lastComponents = null; this._lastDebug = null; }
}
