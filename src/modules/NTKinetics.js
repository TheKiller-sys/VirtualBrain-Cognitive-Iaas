/**
 * NTKinetics.js — Neurotransmitter kinetics engine (V8.0)
 *
 * Modelo neurobiológico real:
 *  - Recaptación Michaelis-Menten (DAT/SERT/NET)
 *  - Autorreceptores Hill (D2, 5-HT1A, α2)
 *  - Metabolismo enzimático (MAO-A/B, COMT)
 *  - Farmacocinética 2 compartimentos (synaptic / tissue)
 *  - Ocupancia y desensibilización de receptores
 *
 * Refs: Torres et al. 2003, Kenakin 2014, Grace 1991, Turrigiano 2008
 */
class NTKinetics {
    constructor(initial = {}) {
        this.synaptic = {
            dopamina: 50, serotonina: 50, noradrenalina: 50,
            gaba: 50, glutamato: 50, acetilcolina: 50,
            ...initial,
        };
        this.tissue = { ...this.synaptic };

        this.TRANSPORTERS = {
            dopamina:      { Vmax: 0.85, Km: 18 },
            serotonina:    { Vmax: 0.65, Km: 14 },
            noradrenalina: { Vmax: 0.75, Km: 16 },
        };

        this.AUTORECEPTORS = {
            dopamina:      { Ki: 35, n: 2.0 },
            serotonina:    { Ki: 28, n: 2.2 },
            noradrenalina: { Ki: 30, n: 1.8 },
        };

        this.METABOLISM = {
            dopamina:      0.02,
            serotonina:    0.015,
            noradrenalina: 0.025,
        };

        this.K_DIFFUSION = 0.08;

        this.receptorAvailability = {
            dopamina: 1.0, serotonina: 1.0, noradrenalina: 1.0,
        };

        this.DESENSITIZATION = {
            onsetRate: 0.0005,
            recoveryRate: 0.0002,
            threshold: 70,
            min: 0.15,
        };

        this.releaseGain = {
            dopamina: 1.0, serotonina: 1.0, noradrenalina: 1.0,
        };

        this._lastUpdate = Date.now();
    }

    _reuptakeFlux(nt, conc) {
        const p = this.TRANSPORTERS[nt];
        if (!p) return 0;
        return (p.Vmax * conc) / (p.Km + conc);
    }

    _autoreceptorGain(nt, conc) {
        const p = this.AUTORECEPTORS[nt];
        if (!p) return 1.0;
        return 1 / (1 + Math.pow(conc / p.Ki, p.n));
    }

    _receptorOccupancy(nt, conc) {
        const p = this.AUTORECEPTORS[nt];
        if (!p) return 0;
        const Kd = p.Ki * 3;
        return conc / (Kd + conc);
    }

    update(dt) {
        if (!(dt > 0) || dt > 5) dt = 0.5;
        for (const nt of Object.keys(this.TRANSPORTERS)) {
            const conc = this.synaptic[nt] ?? 50;

            const reuptake = this._reuptakeFlux(nt, conc);
            const metab = (this.METABOLISM[nt] ?? 0.02) * conc;
            const diffusion = this.K_DIFFUSION * ((this.tissue[nt] ?? 50) - conc);
            this.releaseGain[nt] = this._autoreceptorGain(nt, conc);

            const delta = -(reuptake + metab) + diffusion;
            this.synaptic[nt] = Math.max(0, Math.min(100, conc + delta * dt));
            this.tissue[nt]   = Math.max(0, Math.min(100, (this.tissue[nt] ?? 50) - delta * dt));

            const occ = this._receptorOccupancy(nt, this.synaptic[nt]);
            const d = this.DESENSITIZATION;
            if (occ > d.threshold / 100) {
                this.receptorAvailability[nt] = Math.max(
                    d.min,
                    this.receptorAvailability[nt] - d.onsetRate * dt * (occ - d.threshold / 100)
                );
            } else {
                this.receptorAvailability[nt] = Math.min(
                    1.0,
                    this.receptorAvailability[nt] + d.recoveryRate * dt
                );
            }
        }
        this._lastUpdate = Date.now();
    }

    applyRelease(nt, amount) {
        const gated = amount * this.releaseGain[nt];
        this.synaptic[nt] = Math.min(100, (this.synaptic[nt] ?? 50) + gated);
    }

    applyModulation(nt, delta) {
        const attenuation = 1 / (1 + Math.pow((this.synaptic[nt] ?? 50) / 50, 1.5));
        this.synaptic[nt] = Math.max(0, Math.min(100,
            (this.synaptic[nt] ?? 50) + delta * attenuation
        ));
    }

    getConcentration(nt) { return this.synaptic[nt]; }
    getTissueConcentration(nt) { return this.tissue[nt]; }
    getReceptorAvailability(nt) { return this.receptorAvailability[nt]; }
    getReleaseGain(nt) { return this.releaseGain[nt]; }

    effectiveSignal(nt) {
        return (this.synaptic[nt] ?? 50) * (this.receptorAvailability[nt] ?? 1);
    }

    snapshot() {
        return {
            synaptic: { ...this.synaptic },
            tissue: { ...this.tissue },
            receptorAvailability: { ...this.receptorAvailability },
            releaseGain: { ...this.releaseGain },
        };
    }
}

export default NTKinetics;
// También export nombrado para compatibilidad
export { NTKinetics };
