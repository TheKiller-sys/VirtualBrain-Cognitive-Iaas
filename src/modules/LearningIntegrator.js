/**
 * LearningIntegrator — Fase 3
 *
 * Cuando CuriosityEngine devuelve un finding con should_learn=true,
 * este motor aplica el aprendizaje REAL al sistema:
 *   - Añade conceptos al KG (con cap de peso)
 *   - Añade aristas entre conceptos (con cap)
 *   - Refuerza creencias existentes (tope 0.9) o añade nuevas (cap 0.4)
 *   - Abre preguntas nuevas (cap 20, dedupe)
 *   - Registra evento narrativo 'wander_discovery'
 *   - Opcionalmente consulta tools externas si falta confianza
 *
 * REGLAS DE SEGURIDAD (obligatorias):
 *   - No modificar creencias existentes salvo confianza ≥ 0.7 + contradicción
 *   - Nuevas creencias nacen con confidence ≤ 0.4
 *   - KG weight ≤ 0.8
 *   - KG respeta HARD_LIMITS.kgMaxNodes (el addNode ya lo hace)
 *   - openQuestions cap 20 (ya lo respeta)
 *   - Tools: max 3/hora, solo si finding.confidence < 0.7
 *   - Cooldown 5 min entre integraciones
 */

class LearningIntegrator {
    constructor(systemCore) {
        this.systemCore = systemCore;
        this._maxIntegrationsPerHour = 6;
        this._maxToolsPerHour = 3;
        this._cooldownMs = 5 * 60 * 1000;
        this._timestamps = [];
        this._toolTimestamps = [];
        this._lastAt = 0;
        this._stats = {
            integrations: 0,
            kgNodesAdded: 0,
            kgEdgesAdded: 0,
            beliefsReinforced: 0,
            beliefsAdded: 0,
            questionsAdded: 0,
            toolCalls: 0,
            skipped: 0,
        };
    }

    _canIntegrate() {
        const now = Date.now();
        if (now - this._lastAt < this._cooldownMs) return false;
        this._timestamps = this._timestamps.filter(t => now - t < 60 * 60 * 1000);
        if (this._timestamps.length >= this._maxIntegrationsPerHour) return false;
        return true;
    }

    _canUseTool() {
        const now = Date.now();
        this._toolTimestamps = this._toolTimestamps.filter(t => now - t < 60 * 60 * 1000);
        return this._toolTimestamps.length < this._maxToolsPerHour;
    }

    _getKG() {
        return this.systemCore.internalAI?.kg || null;
    }

    _getSelfCore() {
        return this.systemCore.selfCore || null;
    }

    _getAPICC() {
        return this.systemCore.modules?.get?.('apiControlCenter') || null;
    }

    // ────────────────────────────────────────────────────────
    // TOOLS EXTERNAS (opcional, solo si falta confianza)
    // ────────────────────────────────────────────────────────
    async _enrichWithTools(concepts, currentConfidence) {
        if (currentConfidence >= 0.7) return null; // ya sólido, no gastar API
        if (!this._canUseTool()) return null;

        const apiCC = this._getAPICC();
        if (!apiCC || typeof apiCC.execute !== 'function') return null;

        const target = concepts[0];
        if (!target) return null;

        const tool = 'wikipedia_summary';
        this._toolTimestamps.push(Date.now());
        this._stats.toolCalls++;

        try {
            const res = await apiCC.execute(tool, { query: target, topic: target });
            if (res?.ok && res?.data) {
                const summary = res.data.extract || res.data.summary || res.data.text || '';
                if (summary && typeof summary === 'string' && summary.length > 40) {
                    console.log(`[Learning] 📚 Wikipedia (${target}): ${summary.slice(0, 80)}...`);
                    return {
                        source: tool,
                        concept: target,
                        summary: summary.slice(0, 500),
                        trustTier: res.trustTier || 'media',
                    };
                }
            }
        } catch (e) {
            console.warn('[Learning] tool falló:', e.message);
        }
        return null;
    }

    // ────────────────────────────────────────────────────────
    // KG
    // ────────────────────────────────────────────────────────
    _applyKG(concepts, exploration) {
        const kg = this._getKG();
        if (!kg) return { added: [], edges: [] };

        const added = [];
        const edges = [];
        const weight = Math.min(0.8, Math.max(0.3, exploration.confidence || 0.5));

        // Nodos
        for (const c of concepts.slice(0, 3)) {
            if (!c || typeof c !== 'string') continue;
            try {
                const node = kg.addNode(c, 'learned', weight);
                if (node) added.push(c);
            } catch (_) {}
        }

        // Aristas desde conexiones descubiertas
        for (const conn of (exploration.connections || []).slice(0, 3)) {
            if (!conn.a || !conn.b || !conn.rel) continue;
            try {
                kg.addEdge(conn.a, conn.rel, conn.b, weight * 0.8);
                edges.push(`${conn.a} ${conn.rel} ${conn.b}`);
            } catch (_) {}
        }

        this._stats.kgNodesAdded += added.length;
        this._stats.kgEdgesAdded += edges.length;

        return { added, edges };
    }

    // ────────────────────────────────────────────────────────
    // CREENCIAS
    // ────────────────────────────────────────────────────────
    _applyBeliefs(finding, exploration, concepts) {
        const sc = this._getSelfCore();
        const beliefs = sc?.selfState?.narrative?.beliefs;
        if (!beliefs || !(beliefs instanceof Map)) return { reinforced: 0, added: 0 };

        const findingLower = (finding || '').toLowerCase();
        let reinforced = 0;
        let added = 0;

        // 1. Reforzar creencias existentes si el finding las menciona
        for (const [key, b] of beliefs) {
            if (!b || !b.text) continue;
            const bLower = b.text.toLowerCase();
            // Comparación simple: ¿comparten palabras significativas?
            const bWords = bLower.split(/\W+/).filter(w => w.length > 4);
            const matches = bWords.filter(w => findingLower.includes(w)).length;
            if (matches >= 2 && exploration.confidence >= 0.7) {
                const old = b.confidence || 0.3;
                b.confidence = Math.min(0.9, old + 0.05);
                b.lastSeen = Date.now();
                reinforced++;
            }
        }

        // 2. Añadir creencia nueva SOLO si el finding es suficientemente sólido
        if (exploration.confidence >= 0.6 && finding && finding.length > 20) {
            const key = `learned_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const cap = Math.min(0.4, exploration.confidence * 0.6);
            beliefs.set(key, {
                text: finding.slice(0, 200),
                confidence: cap,
                count: 1,
                firstSeen: Date.now(),
                lastSeen: Date.now(),
                origin: 'wander_learning',
                concepts: concepts.slice(0, 3),
            });
            added++;

            // Respetar cap de creencias
            const maxBeliefs = 100;
            if (beliefs.size > maxBeliefs) {
                const sorted = Array.from(beliefs.entries())
                    .sort((a, b) => (b[1].lastSeen || 0) - (a[1].lastSeen || 0))
                    .slice(0, Math.floor(maxBeliefs * 0.8));
                sc.selfState.narrative.beliefs = new Map(sorted);
            }
        }

        this._stats.beliefsReinforced += reinforced;
        this._stats.beliefsAdded += added;

        return { reinforced, added };
    }

    // ────────────────────────────────────────────────────────
    // PREGUNTAS ABIERTAS
    // ────────────────────────────────────────────────────────
    _applyQuestions(exploration) {
        const sc = this._getSelfCore();
        const questions = sc?.selfState?.narrative?.openQuestions;
        if (!Array.isArray(questions)) return 0;

        // Solo añadir pregunta si hay gaps
        const gaps = exploration.gaps || [];
        if (gaps.length === 0) return 0;

        const q = gaps[0]
            .replace(/^No tengo ninguna conexión en el grafo entre\s+/, '¿Qué relación hay entre ')
            .replace(/^No sé casi nada sobre\s+"([^"]+)"\.?$/, '¿Qué debería saber sobre "$1"?');

        if (!q || q.length < 10) return 0;
        if (questions.includes(q)) return 0;

        questions.push(q);
        const maxQ = 20;
        if (questions.length > maxQ) {
            questions.splice(0, questions.length - maxQ);
        }

        this._stats.questionsAdded++;
        return 1;
    }

    // ────────────────────────────────────────────────────────
    // EVENTO NARRATIVO
    // ────────────────────────────────────────────────────────
    _recordNarrative(entry, exploration, results) {
        const sc = this._getSelfCore();
        if (!sc || typeof sc._recordEvent !== 'function') return;
        try {
            sc._recordEvent('wander_discovery', {
                thought: entry.text,
                mode: entry.mode,
                finding: exploration.finding,
                confidence: exploration.confidence,
                applied: {
                    kg_nodes: results.kg.added.length,
                    kg_edges: results.kg.edges.length,
                    beliefs_added: results.beliefs.added,
                    beliefs_reinforced: results.beliefs.reinforced,
                    questions: results.questions,
                },
                at: Date.now(),
            });
        } catch (_) {}
    }

    // ────────────────────────────────────────────────────────
    // API PRINCIPAL
    // ────────────────────────────────────────────────────────
    async integrate(entry, exploration) {
        if (!exploration || !exploration.finding) return null;
        if (!exploration.should_learn) return null;
        if (!this._canIntegrate()) {
            this._stats.skipped++;
            return null;
        }

        this._lastAt = Date.now();
        this._timestamps.push(this._lastAt);
        this._stats.integrations++;

        const concepts = entry.concepts || [];

        // 1. Tools externas si falta confianza
        let enriched = null;
        try {
            enriched = await this._enrichWithTools(concepts, exploration.confidence);
            if (enriched) {
                exploration.tool_source = enriched.source;
                exploration.tool_summary = enriched.summary;
                exploration.confidence = Math.min(0.85, exploration.confidence + 0.15);
            }
        } catch (_) {}

        // 2. KG
        const kgResult = this._applyKG(concepts, exploration);

        // 3. Creencias
        const beliefResult = this._applyBeliefs(exploration.finding, exploration, concepts);

        // 4. Preguntas
        const questionsAdded = this._applyQuestions(exploration);

        // 5. Evento narrativo
        this._recordNarrative(entry, exploration, {
            kg: kgResult,
            beliefs: beliefResult,
            questions: questionsAdded,
        });

        // 6. Marcar el thought
        entry.learned = true;
        entry.learnedAt = Date.now();

        console.log(`[Learning] 🧬 Integrado (${entry.mode}): KG +${kgResult.added.length}n/${kgResult.edges.length}e · creencias +${beliefResult.added}/reforzadas ${beliefResult.reinforced} · preguntas +${questionsAdded}`);

        return {
            kg: kgResult,
            beliefs: beliefResult,
            questions: questionsAdded,
            enriched,
            at: Date.now(),
        };
    }

    getStats() {
        return { ...this._stats };
    }
}

export { LearningIntegrator };
