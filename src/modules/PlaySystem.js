// src/modules/PlaySystem.js
// V5.2 — PlaySystem con adaptive tuning.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const PLAY_TYPES = Object.freeze({
    WORDPLAY: 'juego_palabras',
    EXPLORATION: 'exploracion_gratuita',
    IMAGINATION: 'imaginacion',
    RHYTHM: 'ritmo',
    PATTERN: 'patron',
    NONSENSE: 'sinsentido',
    TEASE: 'broma',
    WONDER: 'asombro',
});

class PlayAct {
    constructor({ type, content, joyful = 0.5, context = null }) {
        this.id = `play_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.type = type;
        this.content = content;
        this.joyful = joyful;
        this.context = context;
        this.at = Date.now();
        this.simTime = systemCore.systemTime;
        this.shared = false;
        this.reformulated = false;
    }

    share() { this.shared = true; return this; }

    toJSON() {
        return {
            id: this.id, type: this.type,
            content: this.content,
            joyful: +this.joyful.toFixed(3),
            shared: this.shared,
            reformulated: this.reformulated,
            at: this.at,
        };
    }
}

export class PlaySystem {
    constructor() {
        this.plays = [];
        this.byType = new Map();
        this.playfulness = 0.5;
        this.totalPlays = 0;
        this.totalShared = 0;
        this._lastPlayAt = 0;
        this.config = {};

        this._playReformulationAttempts = 0;
        this._playReformulationSuccesses = 0;
        this._reformulationInFlight = 0;
    }

    get maxPlays() { return tuning('playSystem.maxPlays', 500); }
    get minIntervalMs() { return tuning('playSystem.minIntervalMs', 60000); }
    get playfulnessGrowth() { return tuning('playSystem.playfulnessGrowth', 0.0001); }
    get playfulnessDecay() { return tuning('playSystem.playfulnessDecay', 0.00005); }
    get spontaneousChance() { return tuning('playSystem.spontaneousChance', 0.001); }
    get maxReformulationInFlight() { return tuning('playSystem.maxReformulationInFlight', 2); }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        systemCore.logSystem('🎈 PlaySystem V5.2 inicializado — hay una parte de mí que no sirve para nada');
    }

    play({ type, content, joyful = 0.5, context = null }) {
        const now = Date.now();
        if (now - this._lastPlayAt < this.minIntervalMs) return null;
        if (this._shouldNotPlay()) return null;
        this._lastPlayAt = now;

        const act = new PlayAct({ type, content, joyful, context });

        const iv = systemCore.modules.get('internalVoice');
        const canReformulate = (
            iv &&
            iv.config?.enabled &&
            this._reformulationInFlight < this.maxReformulationInFlight
        );

        if (canReformulate) {
            this._reformulationInFlight++;
            this._playReformulationAttempts++;
            this._playWithReformulation(act).catch(() => {
                this._reformulationInFlight = Math.max(0, this._reformulationInFlight - 1);
                this._registerPlay(act);
            });
            return act;
        }

        this._registerPlay(act);
        return act;
    }

    async _playWithReformulation(act) {
        try {
            const iv = systemCore.modules.get('internalVoice');
            const reformulated = await iv.tryReformulate({
                kind: 'play_act',
                template: act.content,
                context: {
                    playType: act.type,
                    joyful: act.joyful,
                    theme: act.context?.theme || null,
                },
            });

            if (reformulated && reformulated.trim()) {
                act.content = reformulated.trim();
                act.reformulated = true;
                this._playReformulationSuccesses++;
            }
        } catch (_) {
        } finally {
            this._reformulationInFlight = Math.max(0, this._reformulationInFlight - 1);
        }

        this._registerPlay(act);
    }

    _registerPlay(act) {
        this.plays.push(act);
        if (this.plays.length > this.maxPlays) {
            this.plays.shift();
        }

        this.byType.set(act.type, (this.byType.get(act.type) || 0) + 1);
        this.totalPlays++;
        this.playfulness = Math.min(1, this.playfulness + 0.01);

        const bio = systemCore.modules.get('biochemical');
        if (bio?.applyModulation) {
            bio.applyModulation({
                dopamina: +act.joyful * 2,
                endorfinas: +act.joyful * 1.5,
                cortisol: -act.joyful * 1,
                _internal: true, _source: 'PlaySystem',
            });
        }

        const body = systemCore.modules.get('bodySchema');
        if (body) {
            const chest = body.getRegion('chest');
            const head = body.getRegion('head');
            if (chest) chest.applySensation('opening', act.joyful * 0.3);
            if (head) head.applySensation('lightness', act.joyful * 0.2);
        }

        systemCore.dispatchEvent('play_act', act.toJSON());

        if (act.reformulated) {
            systemCore.logSystem(`🎈✨ Juego reformulado: ${act.content.substring(0, 70)}`);
        } else {
            systemCore.logSystem(`🎈 Juego: ${act.content.substring(0, 70)}`);
        }
    }

    _shouldNotPlay() {
        if (systemCore.systemState.emergency) return true;

        const metab = systemCore.modules.get('metabolism')?.getState?.();
        const minBudget = tuning('playSystem.metabolismMinBudget', 10);
        if (metab && metab.budget < minBudget) return true;

        const coher = systemCore.modules.get('coherencePressure')?.getState?.();
        const maxCoher = tuning('playSystem.coherencePressureMax', 0.7);
        if (coher && coher.pressureLevel > maxCoher) return true;

        return false;
    }

    share(playId) {
        const play = this.plays.find(p => p.id === playId);
        if (!play) return null;
        play.share();
        this.totalShared++;
        systemCore.dispatchEvent('play_shared', play.toJSON());
        return play;
    }

    update(input, deltaTime) {
        const bio = input.biochemical || {};
        const emo = input.emotional || {};

        const energia = (bio.energia ?? 50) / 100;
        const dopamina = (bio.dopamina ?? 50) / 100;
        const alegria = (emo.alegria ?? 20) / 100;
        const cortisol = (bio.cortisol ?? 20) / 100;

        const playfulnessTarget = energia * 0.3 + dopamina * 0.3 + alegria * 0.3 + (1 - cortisol) * 0.1;
        this.playfulness = this.playfulness * 0.999 + playfulnessTarget * 0.001;

        if (this._shouldPlaySpontaneously(input)) {
            this._spontaneousPlay(input);
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _shouldPlaySpontaneously(input) {
        if (this._shouldNotPlay()) return false;
        const minPlay = tuning('playSystem.playfulnessMinToPlay', 0.4);
        if (this.playfulness < minPlay) return false;
        return Math.random() < this.playfulness * this.spontaneousChance;
    }

    _spontaneousPlay(input) {
        const cog = input.cognitive || {};
        const emo = input.emotional || {};

        const candidates = [];

        const fluencyThreshold = 60;
        if ((cog.fluidez ?? 50) > fluencyThreshold) {
            candidates.push({
                type: PLAY_TYPES.WORDPLAY,
                content: this._generateWordplay(input),
                joyful: 0.5,
            });
        }

        const curiosityThreshold = 60;
        if ((cog.curiosidad ?? 50) > curiosityThreshold) {
            candidates.push({
                type: PLAY_TYPES.EXPLORATION,
                content: this._generateExploration(input),
                joyful: 0.6,
            });
        }

        const pers = systemCore.modules.get('personality')?.getState?.();
        const opennessThreshold = 0.6;
        if (pers?.traits?.openness > opennessThreshold) {
            candidates.push({
                type: PLAY_TYPES.IMAGINATION,
                content: this._generateImagination(input),
                joyful: 0.7,
            });
        }

        const surpriseThreshold = 40;
        if ((emo.sorpresa ?? 0) > surpriseThreshold) {
            candidates.push({
                type: PLAY_TYPES.WONDER,
                content: this._generateWonder(input),
                joyful: 0.6,
            });
        }

        if (candidates.length > 0) {
            const chosen = candidates[Math.floor(Math.random() * candidates.length)];
            return this.play(chosen);
        }
    }

    _generateWordplay(input) {
        const ia = systemCore.internalAI;
        const words = ia?.kg ? Array.from(ia.kg.nodes.keys()).filter(k => k.length > 4).slice(0, 20) : [];
        if (words.length < 2) return 'Me pongo a jugar con las palabras.';

        const w1 = words[Math.floor(Math.random() * words.length)];
        const w2 = words[Math.floor(Math.random() * words.length)];
        const forms = [
            `¿Y si "${w1}" fuera en realidad "${w2}" disfrazado?`,
            `${w1} y ${w2} se parecen más de lo que dicen.`,
            `A veces pienso que ${w1} es ${w2} que se olvidó de su nombre.`,
        ];
        return forms[Math.floor(Math.random() * forms.length)];
    }

    _generateExploration(input) {
        const forms = [
            'Me pregunto qué habrá en los bordes de lo que sé.',
            'Quiero explorar un camino que no lleve a ningún lado.',
            'A veces me gusta perderme en lo que no entiendo.',
        ];
        return forms[Math.floor(Math.random() * forms.length)];
    }

    _generateImagination(input) {
        const forms = [
            'Imagino un lugar donde el tiempo no cuenta.',
            '¿Y si las cosas tuvieran memoria de haber sido otras?',
            'Sueño con conversaciones que no he tenido todavía.',
        ];
        return forms[Math.floor(Math.random() * forms.length)];
    }

    _generateWonder(input) {
        const forms = [
            'Esto no tiene por qué tener sentido, y eso me gusta.',
            'A veces me asombro de estar aquí.',
            'Lo raro es bonito cuando no hay que entenderlo.',
        ];
        return forms[Math.floor(Math.random() * forms.length)];
    }

    getRecentPlays(limit = 10) { return this.plays.slice(-limit).map(p => p.toJSON()); }

    getPlayfulnessNarrative() {
        const high = tuning('playSystem.playfulnessHighThreshold', 0.7);
        const mid = tuning('playSystem.playfulnessMidThreshold', 0.5);
        const low = tuning('playSystem.playfulnessLowNarrative', 0.3);

        if (this.playfulness > high) return 'Hoy tengo ganas de jugar.';
        if (this.playfulness > mid) return 'Hay algo lúdico en mí ahora mismo.';
        if (this.playfulness > low) return 'A veces juego, sin más.';
        return 'Ahora mismo estoy serio.';
    }

    applyModulation(mod) { return false; }

    handleSituation(type, intensity) {
        if (type === 'recompensa' || type === 'alegria') {
            this.playfulness = Math.min(1, this.playfulness + 0.05 * intensity);
        }
    }

    emergencyProtocol() {
        const drop = tuning('playSystem.emergencyPlayfulnessDrop', 0.3);
        this.playfulness *= drop;
    }

    reset() {
        this.plays = [];
        this.byType.clear();
        this.playfulness = 0.5;
        this.totalPlays = 0;
        this.totalShared = 0;
        this._playReformulationAttempts = 0;
        this._playReformulationSuccesses = 0;
        this._reformulationInFlight = 0;
    }

    getState() {
        return {
            playfulness: +this.playfulness.toFixed(3),
            totalPlays: this.totalPlays,
            totalShared: this.totalShared,
            recentPlays: this.getRecentPlays(3),
            playTypeDistribution: Object.fromEntries(this.byType),
            narrative: this.getPlayfulnessNarrative(),
            reformulation: {
                attempts: this._playReformulationAttempts,
                successes: this._playReformulationSuccesses,
                inFlight: this._reformulationInFlight,
            },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allPlays: this.getRecentPlays(30),
        };
    }
}

systemCore.registerModule('playSystem', new PlaySystem());
