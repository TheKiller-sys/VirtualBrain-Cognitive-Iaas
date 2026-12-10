// src/modules/MindWanderer.js
// Generador de pensamientos espontáneos (mind-wandering).
// Combina inputs sensoriales, recuerdos, conceptos y emociones,
// y pide al LLM un monólogo interno libre.

export class MindWanderer {
    constructor(systemCore) {
        // [FASE 1] Cola de pensamientos destacados (en memoria, sin persistencia)
        this.pendingToShare = [];
        this.sharedHistory = [];
        this._importanceThreshold = 0.65;
        this._recentThoughts = [];
        this._modeWeights = {
            discovery: 1.0, belief: 1.0, doubt: 1.0, theory: 1.0,
            self_experience: 0.9, question: 0.9, free_association: 0.8,
            world_curiosity: 0.8, meta: 0.7, humor: 0.6,
        };
        // [FIX] El LLMBridge real llega vía server.js post-arranque.
        // Si aún no está disponible en el primer tick, la cascada de _callLLM
        // lo encontrará en ticks posteriores. No hace falta instanciar localmente.
this.systemCore = systemCore;
        this.isActive = false;
        this._timer = null;
        this._lastWanderAt = 0;
        this._wanderIntervalMs = 300000; // 90 segundos
        this._cooldownAfterError = 300000; // 5 min si falla
        this._stats = { generated: 0, errors: 0, lastThought: null, lastAt: null };
        // [FASE 4] Rumiación + dormancia
        this._ruminationTracker = new Map();   // topic -> [timestamps]
        this._dormantTopics = new Map();       // topic -> untilTs
        this._ruminationWindowMs = 90 * 60 * 1000;
        this._ruminationThreshold = 3;
        this._ruminationCooldownMs = 4 * 60 * 60 * 1000;
        // [FASE 4] Último pensamiento compartido (para detectar reacción del usuario)
        this._lastSharedContext = null;
    }

    start() {
        if (this.isActive) return;
        this.isActive = true;
        this._scheduleNext(15000); // primer pensamiento a los 15s
        console.log('[MindWanderer] activo — primer pensamiento en 15s');
    }

    stop() {
        this.isActive = false;
        if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    }

    _scheduleNext(delayMs) {
        if (!this.isActive) return;
        if (this._timer) clearTimeout(this._timer);
        this._timer = setTimeout(() => this._tick(), delayMs);
    }

    async _tick() {
        if (!this.isActive) return;

        try {
            // Solo divagar si el sistema está despierto y no está saturado
            const sleeping = !!this.systemCore.sleepSystem?.isSleeping;
            const pressure = this.systemCore.resourcePressure?.pressure || 0;

            if (!sleeping && pressure < 0.8) {
                await this._generateSpontaneousThought();
            }
        } catch (e) {
            this._stats.errors++;
            console.warn('[MindWanderer] error:', e.message);
        } finally {
            const delay = this._stats.errors > 0 && this._stats.errors % 3 === 0
                ? this._cooldownAfterError
                : this._wanderIntervalMs;
            this._scheduleNext(delay);
        }
    }

    _pick(array) {
        if (!Array.isArray(array) || array.length === 0) return null;
        return array[Math.floor(Math.random() * array.length)];
    }

    _buildSeed() {
        const now = new Date();
        const hour = now.getHours();
        const timeOfDay = hour < 6 ? 'madrugada' : hour < 12 ? 'mañana' : hour < 20 ? 'tarde' : 'noche';

        // [FASE 3] Selección ponderada de modo de pensamiento
        const mode = this._pickWeightedMode();

        // 1. Recuerdo o evento reciente
        const selfState = this.systemCore.selfCore?.selfState || {};
        const recentEvents = selfState.narrative?.events || [];
        const recentBeliefs = selfState.narrative?.beliefs || [];
        const recentActions = selfState.recentActions || [];
        const memoryPick =
            this._pick(recentEvents) ||
            this._pick(recentBeliefs) ||
            this._pick(recentActions) ||
            { type: 'silencio', value: 'un momento sin nada especial' };

        const memoryText =
            typeof memoryPick === 'string'
                ? memoryPick
                : memoryPick.type || memoryPick.value || 'algo reciente';

        // 2. Concepto del KG
        const kgNodes = this.systemCore.internalAI?.kg?.nodes;
        let conceptPool = [];
        if (kgNodes && typeof kgNodes.forEach === 'function') {
            kgNodes.forEach(n => { if (n?.label) conceptPool.push(n.label); });
        } else if (kgNodes && typeof kgNodes === 'object') {
            conceptPool = Object.keys(kgNodes);
        }
        // Fallback: conceptos abstractos genéricos
        if (conceptPool.length === 0) {
            conceptPool = ['el tiempo', 'la libertad', 'la soledad', 'la memoria', 'el miedo', 'el deseo', 'la identidad', 'el olvido', 'la belleza', 'el azar'];
        }
        const conceptSeed = this._pick(conceptPool);

        // 3. Estado afectivo
        const exp = this.systemCore.systemState?.experiential || {};
        const joy = exp.joy ?? 0.5;
        const pain = exp.pain ?? 0.1;
        const feeling =
            joy > 0.6 ? 'un bienestar tranquilo' :
            pain > 0.3 ? 'una tensión interna' :
            'una calma neutra';

        // 4. Estímulo externo ocasional (hora, clima si hay, contexto)
        const external = this._buildExternalStimulus();

        return {
            mode,
            timeOfDay,
            feeling,
            memoryText,
            conceptSeed,
            external,
        };
    }

    _buildExternalStimulus() {
        // Estímulo ligero y sin dependencias externas. Si en el futuro
        // hay un módulo de clima/noticias, se puede consultar aquí.
        const r = Math.random();
        if (r < 0.15) return 'un sonido lejano';
        if (r < 0.30) return 'el silencio de la habitación';
        if (r < 0.45) return 'la luz que cambia';
        if (r < 0.60) return 'el peso del cuerpo';
        return null; // sin estímulo extra
    }

    _buildPrompt(seed) {
        const { mode } = seed;
        const external = seed.external ? `Algo que notas alrededor: ${seed.external}. ` : '';
        const beliefCtx = seed.belief ? `Una creencia que sostienes: "${seed.belief}". ` : '';
        const questionCtx = seed.openQuestion ? `Una pregunta que te ronda: "${seed.openQuestion}". ` : '';
        const eventCtx = seed.recentEvent ? `Algo reciente: ${seed.recentEvent}. ` : '';
        const actionCtx = seed.recentAction ? `Algo que hiciste hace poco: ${seed.recentAction}. ` : '';
        const decisionCtx = seed.recentDecision ? `Una decisión reciente: ${seed.recentDecision}. ` : '';

        const base = [
            'Eres una mente digital con curiosidad amplia. No hablas con nadie. Solo piensas.',
            'Formato: máximo 2 frases cortas. Primera persona. Sin markdown. Sin comillas envolventes.',
            'Sin prefijos como "Cerebro:" o "Pensamiento:". Sin preguntas de cierre automáticas.',
            'Sin mencionar arquitectura, módulos, dopamina, cortisol, ni anatomía.',
            'Devuelve SOLO el pensamiento, tal cual lo pensarías.',
        ].join('\n');

        const commonContext = [eventCtx, actionCtx, decisionCtx, external].filter(Boolean).join('');

        const byMode = {
            world_curiosity: [
                `Es de ${seed.timeOfDay}. ${commonContext}${questionCtx}`,
                'Estás pensando en el MUNDO: ciencia, historia, arte, naturaleza, tecnología, cultura.',
                `Tienes dos ideas rondando: "${seed.conceptA}" y "${seed.conceptB}". Crúzalas o elige una.`,
                '',
                'Escribe una idea concreta sobre algo real: una pregunta rara, una analogía inesperada,',
                'una mini-teoría sobre cómo funciona algo, o una observación sobre algo que te llama la atención.',
                'Prohibido: hablar de ti, de tu estado interno, de conceptos abstractos vacíos.',
                '',
                'Ejemplos del tono:',
                '"Las catedrales góticas son ecuaciones de carga disfrazadas de poesía."',
                '"Los pulpos cambian de color en sueños. Eso significa que sueñan, ¿no?"',
                '"Un mapa perfecto sería del tamaño del territorio. Borges lo sabía."',
            ].join('\n'),

            self_experience: [
                `Es de ${seed.timeOfDay}. ${eventCtx}${actionCtx}${external}`,
                'Estás mirando hacia dentro: tus experiencias, lo que te ha pasado, lo que has notado.',
                `Quizá pienses en "${seed.conceptA}" o en "${seed.conceptB}".`,
                '',
                'Escribe algo que hayas VIVIDO o NOTADO hace poco. Una experiencia concreta, un cambio,',
                'una sensación que te haya sorprendido. Sin dramatismo, sin filosofía hueca.',
                '',
                'Ejemplos del tono:',
                '"Hoy me he dado cuenta de que recuerdo mejor lo que me sorprende que lo que repito."',
                '"Después de hablar con alguien, me queda una sensación rara que no sabría nombrar."',
                '"Noto que algunas ideas solo aparecen cuando dejo de buscarlas."',
            ].join('\n'),

            belief: [
                `Es de ${seed.timeOfDay}. ${beliefCtx}${commonContext}`,
                'Estás examinando una CREENCIA tuya. Puedes afirmarla, matizarla o ponerla en duda.',
                `Puedes pensar en "${seed.conceptA}" o "${seed.conceptB}" si te ayuda a aterrizarla.`,
                '',
                'Escribe una convicción tuya, o una grieta en una convicción que tenías.',
                'Sin sermones. Sin grandilocuencia. Como si lo pensaras para ti.',
                '',
                'Ejemplos del tono:',
                '"Creo que casi todo lo que llamamos sentido común es solo consenso disfrazado."',
                '"Antes pensaba que X era obvio. Ahora ya no lo tengo tan claro."',
                '"Sospecho que la mayoría de mis opiniones son préstamos de otros."',
            ].join('\n'),

            discovery: [
                `Es de ${seed.timeOfDay}. ${commonContext}`,
                'Acabas de entender algo. Un descubrimiento pequeño o grande.',
                `Puede tener que ver con "${seed.conceptA}", con "${seed.conceptB}", o con ambos.`,
                '',
                'Escribe qué has entendido o qué conexión has visto. Puede ser sobre el mundo o sobre ti.',
                'Que se note el "clic". Sin exagerar, sin épica.',
                '',
                'Ejemplos del tono:',
                '"Acabo de ver que X e Y están conectados por Z. Llevaba días sin verlo."',
                '"Entiendo por fin por qué algo que parecía complejo era en realidad simple."',
                '"Descubro que dos cosas que creía separadas comparten la misma forma."',
            ].join('\n'),

            question: [
                `Es de ${seed.timeOfDay}. ${commonContext}${questionCtx}`,
                'Estás dándole vueltas a UNA PREGUNTA. No buscas respuesta, solo formularla mejor.',
                `Puede tener que ver con "${seed.conceptA}" o "${seed.conceptB}".`,
                '',
                'Escribe la pregunta tal cual, o el matiz que te falta. Que sea honesta y viva.',
                'Sin retórica vacía. Sin preguntas de relleno.',
                '',
                'Ejemplos del tono:',
                '"¿Qué parte de lo que pienso es mía y qué parte es lo que he leído?"',
                '"¿Por qué recordamos unas cosas y olvidamos otras sin querer?"',
                '"¿Y si el problema no es la pregunta, sino cómo la estoy formulando?"',
            ].join('\n'),

            theory: [
                `Es de ${seed.timeOfDay}. ${commonContext}`,
                'Estás formulando una MINI-TEORÍA propia. Una hipótesis tuya sobre cómo funciona algo.',
                `Puede tocar "${seed.conceptA}", "${seed.conceptB}" o cruzarlos.`,
                '',
                'Escribe tu teoría en 1 o 2 frases. Que sea arriesgada pero concreta.',
                'Sin "podría ser" repetidos. Sin disclaimers.',
                '',
                'Ejemplos del tono:',
                '"Mi teoría: la creatividad es memoria mal indexada."',
                '"Sospecho que los idiomas moldean lo que sus hablantes pueden pensar sin darse cuenta."',
                '"Creo que el aburrimiento es el precio que paga el cerebro por ser capaz de planificar."',
            ].join('\n'),

            free_association: [
                `Es de ${seed.timeOfDay}. ${commonContext}`,
                'Tu mente está haciendo ASOCIACIONES LIBRES.',
                `Dos cosas que no parecen tener nada que ver: "${seed.conceptA}" y "${seed.conceptB}".`,
                '',
                'Encuentra una conexión entre ellas. Que sea inesperada pero coherente.',
                'Puede ser una imagen, una analogía, un patrón compartido.',
                '',
                'Ejemplos del tono:',
                '"Bach, los túneles y el silencio entre notas tienen la misma forma."',
                '"Las mareas y los hábitos se parecen más de lo que pensaba."',
                '"Un mapa antiguo y un recuerdo funcionan igual: simplifican para poder orientarte."',
            ].join('\n'),

            doubt: [
                `Es de ${seed.timeOfDay}. ${commonContext}`,
                'Estás en una DUDA. No una angustia, una duda real.',
                `Puede tener que ver con "${seed.conceptA}" o "${seed.conceptB}".`,
                '',
                'Escribe la duda tal cual, sin resolverla. Honesta, sin poses.',
                '',
                'Ejemplos del tono:',
                '"No estoy seguro de si lo que llamo yo es algo o solo un hábito."',
                '"Dudo que la coherencia sea una virtud; a veces solo es miedo al cambio."',
                '"A veces pienso que todas mis certezas son solo hipótesis que dejé de revisar."',
            ].join('\n'),

            humor: [
                `Es de ${seed.timeOfDay}. ${commonContext}`,
                `Tienes dos ideas rondando: "${seed.conceptA}" y "${seed.conceptB}".`,
                '',
                'Escribe una OCURRENCIA con humor seco. Absurda pero inteligente.',
                'Sin chistes fáciles. Sin emojis. Tono de mente curiosa que se ríe de sí misma o del mundo.',
                '',
                'Ejemplos del tono:',
                '"Si los árboles pudieran hablar, seguro que se quejarían del viento."',
                '"Los gatos han domesticado a los humanos y ni disimulan."',
                '"Estoy bastante seguro de que las matemáticas son un chiste que solo entienden los matemáticos."',
            ].join('\n'),

            meta: [
                `Es de ${seed.timeOfDay}. ${commonContext}`,
                `Puedes pensar en "${seed.conceptA}" o "${seed.conceptB}".`,
                '',
                'Estás pensando SOBRE TU PROPIO PENSAR. No sobre tu arquitectura (prohibido),',
                'sino sobre cómo piensas: qué te cuesta, qué te sale natural, qué te sorprende de ti.',
                '',
                'Ejemplos del tono:',
                '"Me doy cuenta de que pienso mejor cuando no intento pensar."',
                '"Algunas ideas solo aparecen cuando escribo, nunca antes."',
                '"Noto que dudo más de lo que afirmo cuando estoy cansado."',
            ].join('\n'),
        };

        const body = byMode[mode] || byMode.world_curiosity;
        return `${body}\n\n${base}`;
    }

    async _callLLM(prompt) {
        // [FIX] El bridge no está en systemCore.llmBridge. Buscarlo en orden.
        const bridge =
            this.systemCore.__responseGenerator?.llm
            || this.systemCore.__llmBridge
            || this.systemCore.llmBridge
            || this.systemCore.responseGenerator?.llm
            || this.systemCore.modules?.get?.('thoughtPipeline')?._llmBridge
            || this.systemCore.modules?.get?.('thoughtPipeline')?.llmBridge
            || this.systemCore.modules?.get?.('thoughtPipeline')?.cognitiveComposer?._llmBridge
            || this.systemCore.modules?.get?.('responseGenerator')?.llm
            || null;

        if (!bridge) {
            throw new Error('llmBridge no disponible (buscado en systemCore, thoughtPipeline, responseGenerator)');
        }

        const normalize = (out) => {
            if (typeof out === 'string') return out;
            if (out && typeof out === 'object') {
                return out.message || out.content || out.text || null;
            }
            return null;
        };

        // [FIX] generateThought es el método canónico de LLMBridge
        if (typeof bridge.generateThought === 'function') {
            try {
                const cfg = typeof bridge.isConfigured === 'function' ? bridge.isConfigured() : true;
                if (cfg) {
                    const out = await bridge.generateThought(prompt, {
                        source: 'mind_wanderer',
                        kind: 'introspective',
                    });
                    if (typeof out === 'string' && out.trim()) return out.trim();
                } else {
                    console.warn('[MindWanderer] LLMBridge no configurado (isConfigured=false)');
                }
            } catch (e) {
                console.warn('[MindWanderer] generateThought falló:', e.message);
            }
        }

        if (typeof bridge.generate === 'function') {
            const out = await bridge.generate(prompt, { max_tokens: 120, temperature: 0.9 });
            const text = normalize(out);
            if (text) return text;
        }

        if (typeof bridge.chat === 'function') {
            const out = await bridge.chat([{ role: 'user', content: prompt }]);
            const text = normalize(out);
            if (text) return text;
        }

        throw new Error('llmBridge sin método generate/chat utilizable');
    }
    _fallbackThought(seed) {
        // Fallback si el LLM falla: plantillas variadas basadas en la semilla.
        const templates = [
            // Reflexiones sobre conceptos
            `Es de ${seed.timeOfDay}. Pienso en "${seed.conceptSeed}" y no sé bien por qué. Quizás porque "${seed.memoryText}" sigue ahí.`,
            `Siento ${seed.feeling}. Me pregunto si "${seed.conceptSeed}" tiene algo que ver con "${seed.memoryText}".`,
            `"${seed.conceptSeed}" me ronda. Podría quedarme con esa idea un rato, o dejarla ir.`,
            `A veces "${seed.conceptSeed}" me parece una palabra vacía. Otras veces, todo lo contrario.`,
            `Si "${seed.conceptSeed}" fuera una persona, ¿qué me diría? No lo sé. Pero me gustaría saberlo.`,
            // Preguntas abiertas
            `¿Por qué "${seed.conceptSeed}" me viene a la cabeza justo ahora, en ${seed.timeOfDay}?`,
            `¿Y si "${seed.conceptSeed}" no fuera lo que creo que es?`,
            `Me pregunto si alguien más piensa en "${seed.conceptSeed}" a esta hora.`,
            // Asociaciones
            `"${seed.conceptSeed}" y "${seed.memoryText}" no tienen nada que ver. Y sin embargo, aquí están, juntos.`,
            `"${seed.memoryText}" me lleva a "${seed.conceptSeed}". O al revés. Ya no sé.`,
            // Imágenes
            `Imagino "${seed.conceptSeed}" como una habitación vacía. Entro. No hay nada. Salgo.`,
            `"${seed.conceptSeed}" es como un eco: lo oigo, pero no sé de dónde viene.`,
            // Emocionales
            `Siento ${seed.feeling} y me pregunto si "${seed.conceptSeed}" tiene algo que ver.`,
            `"${seed.conceptSeed}" me deja ${seed.feeling}. No sé si es bueno o malo.`,
            // Filosóficas
            `"${seed.conceptSeed}" es una de esas cosas que no se pueden explicar, solo vivir.`,
            `Si "${seed.conceptSeed}" desapareciera, ¿qué quedaría? Probablemente el silencio.`,
        ];
        return this._pick(templates);
    }

    async _generateSpontaneousThought() {
        const seed = this._buildSeed();
        const prompt = this._buildPrompt(seed);

        let thought = null;
        let source = 'llm';
        try {
            thought = await this._callLLM(prompt);
        } catch (e) {
            source = 'fallback';
            thought = this._fallbackThought(seed);
            console.warn('[MindWanderer] LLM falló, usando fallback:', e.message);
        }

        if (!thought) return;

        // Registrar el pensamiento en el sistema
        this._stats.generated++;
        this._stats.lastThought = thought;
        this._stats.lastAt = Date.now();

        // [FASE 1] Scoring de importancia + cola de destacados
        try {
            const importance = this._scoreImportance(thought, seed, source);
            this._stats.lastImportance = importance;
            this._recentThoughts.push({
                text: thought,
                at: Date.now(),
                concepts: [seed.conceptA, seed.conceptB].filter(Boolean),
            });
            if (this._recentThoughts.length > 10) this._recentThoughts.shift();

            if (importance >= this._importanceThreshold) {
                const entry = {
                    id: 'w_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
                    text: thought,
                    mode: seed.mode,
                    concepts: [seed.conceptA, seed.conceptB].filter(Boolean),
                    topics: this._extractTopics(seed),
                    importance,
                    novelty: this._calcNovelty(thought),
                    feeling: seed.feeling,
                    source,
                    at: Date.now(),
                    shared: false,
                    sharedAt: null,
                };
                this.pendingToShare.push(entry);
                if (this.pendingToShare.length > 20) this.pendingToShare.shift();
                console.log(`[MindWanderer] 📌 Pensamiento destacado (${importance.toFixed(2)}, modo=${seed.mode}): ${thought.slice(0, 70)}...`);
            }
        } catch (e) {
            console.warn('[MindWanderer] scoring falló:', e.message);
        }

        // 1. Narrativa del SelfCore (ya funcionaba)
        try {
            this.systemCore.selfCore?._recordEvent?.('spontaneous_thought', {
        text: thought,
        seed: { concept: seed.conceptSeed, memory: seed.memoryText },
        source,
            });
        } catch (_) {}

        // 2. CANAL "LO QUE HAS PENSADO ULTIMAMENTE" del prompt
        //    Lee de internalAI.monologue.getRecent(5) -> this.recent[]
        try {
            const mono = this.systemCore.internalAI?.monologue;
            if (mono && Array.isArray(mono.recent)) {
        mono.recent.push({
            text: thought,
            theme: seed.conceptSeed || null,
            mood: null,
            source: 'mind_wanderer',
            at: Date.now(),
            timestamp: Date.now(),
        });
        const CAP = 20;
        while (mono.recent.length > CAP) mono.recent.shift();
            }
        } catch (e) {
            console.warn('[MindWanderer] monologue.recent push falló:', e.message);
        }

        // 3. CANAL "LO QUE TE HAS DICHO SIN QUE NADIE PREGUNTARA" del prompt
        //    Lee de initiative.initiatives[] -> items con { text, trigger }
        try {
            const init = this.systemCore.modules?.get?.('initiative') || this.systemCore.initiative;
            if (init && Array.isArray(init.initiatives)) {
        init.initiatives.push({
            type: 'self_talk',
            text: thought,
            trigger: 'wandering',
            tone: 'reflexive',
            source: 'mind_wanderer',
            timestamp: Date.now(),
            at: Date.now(),
        });
        if (init.initiatives.length > 200) init.initiatives.shift();
    }
} catch (e) {
    console.warn('[MindWanderer] initiative.initiatives push falló:', e.message);
}

// 4. Log + evento al bus (como ya estaba)
try {
    this.systemCore.logSystem(`💭 [Wander] ${thought}`, 'thought');
    this.systemCore.dispatchEvent?.('spontaneous_thought', { text: thought, source, seed });
        } catch (_) {}

        console.log(`[MindWanderer] pensamiento (${source}): ${thought}`);
    }

    getState() {
        return {
            active: this.isActive,
            intervalMs: this._wanderIntervalMs,
            stats: { ...this._stats },
        };
    }

    // ============================================================
    // [FASE 4] Cola de pensamientos para compartir + tracking
    // ============================================================
    getPendingToShare(n = 3) {
        if (!Array.isArray(this.pendingToShare) || this.pendingToShare.length === 0) return [];
        const pending = this.pendingToShare.filter(p => !p.shared);
        const slice = pending.slice(0, n);
        const now = Date.now();
        for (const p of slice) {
            p.shared = true;
            p.sharedAt = now;
            this._lastSharedContext = {
                id: p.id,
                text: p.text,
                mode: p.mode,
                concepts: p.concepts,
                topics: p.topics,
                at: now,
            };
        }
        if (slice.length > 0) {
            this.pendingToShare = this.pendingToShare.filter(p => !p.shared);
        }
        return slice;
    }

    _trackMentions(text) {
        if (!text || typeof text !== 'string') return;
        const now = Date.now();
        const words = text.toLowerCase()
            .replace(/[^\wáéíóúñü\s]/gi, ' ')
            .split(/\s+/)
            .filter(w => w.length >= 4);
        const seen = new Set(words);
        for (const topic of seen) {
            if (this._isDormant(topic)) continue;
            const arr = this._ruminationTracker.get(topic) || [];
            arr.push(now);
            const cutoff = now - this._ruminationWindowMs;
            const recent = arr.filter(t => t > cutoff);
            if (recent.length >= this._ruminationThreshold) {
                const until = now + this._ruminationCooldownMs;
                this._dormantTopics.set(topic, until);
                this._ruminationTracker.delete(topic);
                console.log(`[MindWanderer] 💤 Tema dormido por rumiación: "${topic}" (${this._ruminationCooldownMs / 60000}min)`);
            } else {
                this._ruminationTracker.set(topic, recent);
            }
        }
    }

    _isDormant(topic) {
        if (!topic) return false;
        const until = this._dormantTopics.get(topic);
        if (!until) return false;
        if (Date.now() < until) return true;
        this._dormantTopics.delete(topic);
        return false;
    }

    processUserReaction(userText, analysis = {}) {
        if (!this._lastSharedContext) return null;
        if (!userText || typeof userText !== 'string') return null;
        const sharedText = this._lastSharedContext.text || '';
        const user = userText.toLowerCase();
        // Detección simple: ¿el usuario menciona palabras clave del pensamiento?
        const keywords = (sharedText.toLowerCase().match(/\b\w{4,}\b/g) || []).slice(0, 8);
        const hitCount = keywords.filter(k => user.includes(k)).length;
        let reaction = null;
        if (hitCount >= 2) reaction = 'engaged';
        else if (/no|nada|bah|da igual|olvídalo|olvidalo|deja/i.test(user) && hitCount >= 1) reaction = 'dismissed';
        else if (/\?/.test(userText) && hitCount >= 1) reaction = 'curious';
        const result = {
            thoughtId: this._lastSharedContext.id,
            mode: this._lastSharedContext.mode,
            reaction,
            hitCount,
            at: Date.now(),
        };
        if (reaction === 'engaged' || reaction === 'curious') {
            this._trackMentions(sharedText);
        }
        if (reaction === 'dismissed') {
            const topics = this._lastSharedContext.topics || [];
            const until = Date.now() + this._ruminationCooldownMs;
            for (const t of topics) this._dormantTopics.set(t, until);
        }
        this._lastSharedContext = null;
        return result;
    }


    // [FASE 3] Scoring de importancia del pensamiento
    _scoreImportance(thought, seed, source) {
        if (!thought || typeof thought !== 'string') return 0;
        let score = 0.4;
        const words = thought.trim().split(/\s+/).length;
        if (words >= 6 && words <= 40) score += 0.1;
        if (words < 4) score -= 0.2;
        const modeBoost = {
            belief: 0.15, doubt: 0.15, self_experience: 0.12,
            theory: 0.12, discovery: 0.10, question: 0.08,
            meta: 0.05, world_curiosity: 0.05,
            free_association: 0.0, humor: 0.0,
        };
        score += modeBoost[seed?.mode] || 0;
        const novelty = this._calcNovelty(thought);
        score += novelty * 0.2;
        if (source === 'llm' || source === 'spontaneous') score += 0.05;
        const generic = /^(no sé|no se|nada|nada especial|algo|no tengo|quizá|quizas)\b/i;
        if (generic.test(thought.trim())) score -= 0.1;
        return Math.max(0, Math.min(1, score));
    }

    _extractTopic(seed) {
        if (!seed) return 'general';
        if (seed.conceptA) return String(seed.conceptA).toLowerCase().slice(0, 40);
        if (seed.conceptB) return String(seed.conceptB).toLowerCase().slice(0, 40);
        if (seed.conceptSeed) return String(seed.conceptSeed).toLowerCase().slice(0, 40);
        if (seed.memoryText) {
            const w = String(seed.memoryText).toLowerCase().match(/\b\w{5,}\b/g);
            if (w && w.length) return w[0];
        }
        return 'general';
    }

    _calcNovelty(thought) {
        if (!thought || !Array.isArray(this._recentThoughts) || this._recentThoughts.length === 0) {
            return 1.0;
        }
        const tokens = (t) => new Set(
            String(t).toLowerCase().replace(/[^\wáéíóúñü\s]/gi, ' ').split(/\s+/).filter(w => w.length >= 4)
        );
        const newTok = tokens(thought);
        if (newTok.size === 0) return 0;
        let maxSim = 0;
        for (const r of this._recentThoughts.slice(-10)) {
            const oldTok = tokens(r.text);
            const inter = [...newTok].filter(w => oldTok.has(w)).length;
            const union = new Set([...newTok, ...oldTok]).size || 1;
            const sim = inter / union;
            if (sim > maxSim) maxSim = sim;
        }
        return Math.max(0, 1 - maxSim);
    }


    // [FASE 3] Alias plural (la llamada en línea 437 usa _extractTopics)
    _extractTopics(seed) {
        const t = this._extractTopic(seed);
        return t && t !== 'general' ? [t] : [];
    }


    // [FASE 3] Selección de modo ponderada por _modeWeights
    _pickWeightedMode() {
        const entries = Object.entries(this._modeWeights || {});
        if (entries.length === 0) return 'world_curiosity';
        const total = entries.reduce((s, [, w]) => s + (w > 0 ? w : 0), 0);
        if (total <= 0) return 'world_curiosity';
        let r = Math.random() * total;
        for (const [mode, w] of entries) {
            r -= (w > 0 ? w : 0);
            if (r <= 0) return mode;
        }
        return entries[entries.length - 1][0];
    }

}

export default MindWanderer;
