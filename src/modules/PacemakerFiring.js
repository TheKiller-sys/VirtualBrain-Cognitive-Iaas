/**
 * PacemakerFiring.js — Actividad marcapasos intrínseca (V8.0)
 *
 * VTA/SNc dopaminérgicas: tónico 4-5 Hz, irregular
 * Rafe serotoninérgicas: tónico 1-3 Hz
 * Locus coeruleus noradrenérgicas: tónico 0.5-2 Hz
 * Disparan SIN input (corrientes Ih, Ca2+ tipo T).
 *
 * Refs: Grace & Bunney 1984, Jacobs & Azmitia 1992, Aston-Jones & Cohen 2005
 */
class PacemakerFiring {
    constructor() {
        this.INTRINSIC_RATE = {
            dopamina: 4.5,
            serotonina: 2.0,
            noradrenalina: 1.2,
        };
        this.VARIABILITY = {
            dopamina: 1.5,
            serotonina: 0.8,
            noradrenalina: 0.5,
        };
        this.REFRACTORY = {
            dopamina: 50,
            serotonina: 80,
            noradrenalina: 120,
        };

        this.state = {};
        for (const nt of Object.keys(this.INTRINSIC_RATE)) {
            this.state[nt] = {
                lastSpikeAt: 0,
                currentRate: this.INTRINSIC_RATE[nt],
                burstMultiplier: 1.0,
                burstUntil: 0,
            };
        }
    }

    burst(nt, multiplier = 3.0, durationMs = 200) {
        const s = this.state[nt];
        if (!s) return;
        s.burstMultiplier = multiplier;
        s.burstUntil = Date.now() + durationMs;
    }

    setRate(nt, rate) {
        if (this.state[nt]) this.state[nt].currentRate = Math.max(0, rate);
    }

    update(dt) {
        if (!(dt > 0) || dt > 5) dt = 0.5;
        const spikes = {};
        const now = Date.now();
        for (const nt of Object.keys(this.INTRINSIC_RATE)) {
            const s = this.state[nt];
            if (now > s.burstUntil) s.burstMultiplier = 1.0;
            const rate = s.currentRate * s.burstMultiplier;

            const expected = rate * dt;
            const jitter = (Math.random() + Math.random() + Math.random() - 1.5)
                          * this.VARIABILITY[nt] * dt;
            let n = Math.max(0, Math.floor(expected + jitter));

            if (n > 0 && now - s.lastSpikeAt < this.REFRACTORY[nt]) n = 0;
            if (n > 0) s.lastSpikeAt = now;

            spikes[nt] = n;
        }
        return spikes;
    }

    getRate(nt) { return this.state[nt]?.currentRate ?? 0; }
}

export default PacemakerFiring;
// También export nombrado para compatibilidad
export { PacemakerFiring };
