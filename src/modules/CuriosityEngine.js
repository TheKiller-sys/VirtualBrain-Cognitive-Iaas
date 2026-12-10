/**
 * CuriosityEngine — Fase 2
 *
 * Cuando MindWanderer destaca un pensamiento (importance ≥ 0.75) y el modo
 * invita a indagar (discovery/belief/doubt/theory), este motor:
 *   1. Consulta KG: qué sabe ya de esos conceptos
 *   2. Consulta SelfCore: creencias y preguntas abiertas
 *   3. Sintetiza con LLM un "finding" sobre qué ha encontrado
 *   4. Devuelve { gaps, connections, belief_conflicts, question_matches, finding, confidence }
 *
 * NO escribe en identidad. Solo lee y sintetiza.
 */

class CuriosityEngine {
    constructor(systemCore) {
        this.systemCore = systemCore;
        this._maxPerHour = 3;
        this._cooldownMs = 90 * 1000; // 90s
        this._timestamps = [];
        this._lastAt = 0;
        this._exploring = false;
        this._stats = { total: 0, skipped: 0, failed: 0 };
    }

    _canExplore() {
        const now = Date.now();
        // Cooldown
        if (now - this._lastAt < this._cooldownMs) return false;
        // Rate limit por hora
        this._timestamps = this._timestamps.filter(t => now - t < 60 * 60 * 1000);
        if (this._timestamps.length >= this._maxPerHour) return false;
        return true;
    }

    _getLLMBridge() {
        const sc = this.systemCore;
        const bridge =
            sc.__responseGenerator?.llm
            || sc.__llmBridge
            || sc.llmBridge
            || sc.responseGenerator?.llm
            || sc.modules?.get?.('thoughtPipeline')?._llmBridge
            || null;
        return bridge;
    }

    _getKG() {
        return this.systemCore.internalAI?.kg || null;
    }

    _getSelfCore() {
        return this.systemCore.selfCore || null;
    }

    async _callLLM(prompt, maxTokens = 200) {
        const bridge = this._getLLMBridge();
        if (!bridge) throw new Error('LLM bridge no disponible');

        if (typeof bridge.isConfigured === 'function' && !bridge.isConfigured()) {
            throw new Error('LLM bridge no configurado');
        }

        if (typeof bridge.generate === 'function') {
            const out = await bridge.generate(prompt, { max_tokens: maxTokens, temperature: 0.7 });
            if (typeof out === 'string' && out.trim()) return out.trim();
            if (out && typeof out === 'object') {
                const t = out.message || out.content || out.text;
                if (t && typeof t === 'string') return t.trim();
            }
        }
        throw new Error('LLM sin método generate utilizable');
    }

    _consultKG(concepts) {
        const kg = this._getKG();
        if (!kg || typeof kg.neighbors !== 'function') return [];
        const out = [];
        for (const c of concepts.slice(0, 3)) {
            try {
                const nbs = kg.neighbors(c, 4) || [];
                for (const nb of nbs) {
                    if (nb && nb.concept) {
                        out.push({
                            a: c,
                            rel: nb.rel || 'relacionado_con',
                            b: nb.concept,
                            weight: nb.weight || 0.4,
                        });
                    }
                }
            } catch (_) {}
        }
        return out.slice(0, 8);
    }

    _consultBeliefs(concepts) {
        const sc = this._getSelfCore();
        const beliefs = sc?.selfState?.narrative?.beliefs;
        if (!beliefs) return [];
        const list = [];
        const iter = beliefs instanceof Map ? beliefs.values() : Object.values(beliefs);
        for (const b of iter) {
            if (b && b.text) {
                list.push({
                    text: b.text,
                    confidence: b.confidence || 0.3,
                });
            }
        }
        return list.slice(0, 6);
    }

    _consultQuestions(concepts) {
        const sc = this._getSelfCore();
        const qs = sc?.selfState?.openQuestions || [];
        return qs.slice(-6).map(q => (typeof q === 'string' ? q : q?.text || '')).filter(Boolean);
    }

    _detectGaps(concepts, connections, beliefs) {
        const gaps = [];
        // Si no hay conexiones en KG → gap
        if (connections.length === 0) {
            gaps.push(`No tengo ninguna conexión en el grafo entre ${concepts.join(' y ')}.`);
        }
        // Si hay conceptos sin ninguna conexión → gap específico
        for (const c of concepts) {
            const hasConnection = connections.some(conn => conn.a === c || conn.b === c);
            if (!hasConnection) {
                gaps.push(`No sé casi nada sobre "${c}".`);
            }
        }
        return gaps.slice(0, 3);
    }

    async _synthesize(thought, concepts, connections, gaps, beliefs, questions) {
        const parts = [];
        parts.push('Estás indagando sobre algo que has pensado. Tienes esta información:');
        parts.push('');
        parts.push(`PENSAMIENTO ORIGEN: "${thought}"`);
        parts.push(`CONCEPTOS: ${concepts.join(', ') || '(ninguno)'}`);
        parts.push('');
        if (connections.length > 0) {
            parts.push('CONEXIONES QUE YA CONOCES:');
            for (const c of connections.slice(0, 5)) {
                parts.push(`- ${c.a} ${c.rel} ${c.b} (peso ${c.weight.toFixed(2)})`);
            }
            parts.push('');
        }
        if (gaps.length > 0) {
            parts.push('HUECOS QUE DETECTAS:');
            for (const g of gaps) parts.push(`- ${g}`);
            parts.push('');
        }
        if (questions.length > 0) {
            parts.push('PREGUNTAS ABIERTAS TUYAS (recientes):');
            for (const q of questions.slice(0, 3)) parts.push(`- "${q}"`);
            parts.push('');
        }
        if (beliefs.length > 0) {
            parts.push('CREENCIAS ACTIVAS:');
            for (const b of beliefs.slice(0, 3)) parts.push(`- "${b.text}" (${b.confidence.toFixed(2)})`);
            parts.push('');
        }
        parts.push('TAREA:');
        parts.push('Escribe UNA frase corta (máx 180 caracteres) sobre lo que has encontrado o entendido mejor');
        parts.push('al indagar. No resuelvas el pensamiento: destila lo que ahora ves más claro.');
        parts.push('Primera persona. Sin markdown. Sin comillas envolventes. Sin prefijos. Solo la frase.');

        const prompt = parts.join('\n');
        return await this._callLLM(prompt, 220);
    }

    async explore(thought, concepts, mode) {
        const sc = this.systemCore;

        if (!this._canExplore()) {
            this._stats.skipped++;
            return null;
        }

        const bridge = this._getLLMBridge();
        if (!bridge) {
            this._stats.skipped++;
            return null;
        }
        if (typeof bridge.isConfigured === 'function' && !bridge.isConfigured()) {
            this._stats.skipped++;
            return null;
        }

        this._exploring = true;
        this._lastAt = Date.now();
        this._timestamps.push(this._lastAt);
        this._stats.total++;

        try {
            const connections = this._consultKG(concepts);
            const beliefs = this._consultBeliefs(concepts);
            const questions = this._consultQuestions(concepts);
            const gaps = this._detectGaps(concepts, connections, beliefs);

            let finding = null;
            let confidence = 0.4;
            try {
                finding = await this._synthesize(thought, concepts, connections, gaps, beliefs, questions);
                // Confianza: sube si hay conexiones y/o gaps resueltos
                confidence = Math.min(0.9, 0.4 + connections.length * 0.08 + (finding ? 0.1 : 0));
            } catch (e) {
                this._stats.failed++;
                console.warn('[Curiosity] síntesis falló:', e.message);
            }

            if (!finding) {
                this._exploring = false;
                return null;
            }

            console.log(`[Curiosity] 🔍 Indagado (${mode}): ${finding.slice(0, 80)}...`);

            this._exploring = false;

            return {
                gaps,
                connections,
                belief_conflicts: [], // Fase 3
                question_matches: questions.slice(0, 2),
                finding,
                confidence,
                should_learn: connections.length > 0 || gaps.length > 0,
                at: Date.now(),
            };
        } catch (e) {
            this._stats.failed++;
            this._exploring = false;
            console.warn('[Curiosity] falló:', e.message);
            return null;
        }
    }

    getStats() {
        return { ...this._stats, exploring: this._exploring };
    }
}

export { CuriosityEngine };
