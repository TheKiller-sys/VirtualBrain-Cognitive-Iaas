// src/core/tools/ToolIntentDetector.js — V1.0.0
// Detecta si un pensamiento autónomo (texto libre) necesita una tool.
// NO ejecuta nada. Solo clasifica. Barato y síncrono.
//
// Uso:
//   const det = toolIntentDetector.detect("me pregunto qué tiempo hará mañana");
//   → { wantsTool: true, toolName: "get_weather", args: {city: null}, urgency: 0.7, confidence: 0.85, reason: "keyword_clima" }
import { toolSelector } from './ToolSelector.js';

// Lista blanca de tools que el sistema puede invocar AUTÓNOMAMENTE.
// notion_query NO está: puede escribir. Solo lectura.
const AUTONOMOUS_WHITELIST = Object.freeze(new Set([
    'get_weather',
    'get_news',
    'web_search',
    'calendar_list_events',
]));

// Reglas léxicas: [{ tool, patterns: RegExp[], argsExtract?: fn, baseUrgency }]
// El orden importa: la primera que matchee gana.
const LEXICAL_RULES = Object.freeze([
    {
        tool: 'get_weather',
        baseUrgency: 0.55,
        patterns: [
            /\b(clima|tiempo|temperatura|grados|llueve|llover|fr[ií]o|calor|soleado|nublado|nieve)\b/i,
            /\bqu[eé]\s+tiempo\s+(hace|har[aá]|va\s+a\s+hacer)\b/i,
            /\b(va\s+a\s+llover|va\s+a\s+hacer\s+fr[ií]o|va\s+a\s+hacer\s+calor)\b/i,
        ],
        extractCity(text) {
            const m = text.match(/\b(?:en|de|para|cerca\s+de|desde)\s+([A-Za-z\u00C0-\u017F]{3,})/);
            return m ? m[1] : null;
        },
    },
    {
        tool: 'get_news',
        baseUrgency: 0.60,
        patterns: [
            /\b(noticias?|titulares?|prensa|peri[oó]dico|actualidad|novedades)\b/i,
            /\bqu[eé]\s+(pas[oó]|est[aá]\s+pasando|ha\s+pasado)\b/i,
            /\b(última\s+hora|breaking\s+news)\b/i,
        ],
        extractCountry(text) {
            const m = text.match(/\b(?:de|en|sobre)\s+([A-Z][a-z\u00C0-\u017F]{2,})/);
            return m ? m[1] : null;
        },
    },
    {
        tool: 'web_search',
        baseUrgency: 0.50,
        patterns: [
            /\b(buscar|busca|b[uú]scame|investigar|investiga|averiguar|averigua|consultar|consulta)\b/i,
            /\b(no\s+s[eé]|no\s+recuerdo|no\s+me\s+acuerdo|me\s+pregunto)\b.*\b(qu[eé]|c[oó]mo|cu[aá]ndo|d[oó]nde|qui[eé]n|cu[aá]nto)\b/i,
            /\b(qu[eé]\s+es|qui[eé]n\s+es|c[oó]mo\s+funciona)\b/i,
            /\b(quiero\s+saber|me\s+gustar[ií]a\s+saber|necesito\s+saber)\b/i,
        ],
        extractQuery(text) {
            // Quita muletillas y deja el núcleo
            return text
                .replace(/\b(oye|mira|sabes|quiero saber|me gustaría saber|necesito saber|me pregunto|no sé|no recuerdo)\b/gi, '')
                .replace(/[¿?¡!]/g, '')
                .replace(/\s+/g, ' ')
                .trim();
        },
    },
    {
        tool: 'calendar_list_events',
        baseUrgency: 0.65,
        patterns: [
            /\b(agenda|calendario|eventos?|reuniones?|citas?|qu[eé]\s+tengo)\b/i,
            /\b(mañana|hoy|esta\s+semana|pr[oó]xim[oa]s?\s+d[ií]as?)\b.*\b(tengo|hay|reuni[oó]n|evento|cita)\b/i,
            /\b(tengo\s+algo|qu[eé]\s+me\s+espera)\b/i,
        ],
        extractRange(text) {
            const t = text.toLowerCase();
            if (/\bhoy\b/.test(t)) return 'today';
            if (/\bmañana\b/.test(t)) return 'tomorrow';
            if (/\bsemana\b/.test(t)) return 'week';
            return 'today';
        },
    },
]);

// Modificadores de urgencia: suben/bajan según contexto emocional
const URGENCY_BOOSTERS = Object.freeze([
    { re: /\b(urgente|ahora|ya|inmediato|r[aá]pido)\b/i, delta: +0.20 },
    { re: /\b(quiz[aá]s|tal\s+vez|alg[uú]n\s+d[ií]a|sin\s+prisa)\b/i, delta: -0.15 },
    { re: /\b(me\s+preocupa|me\s+angustia|no\s+puedo\s+dejar\s+de\s+pensar)\b/i, delta: +0.25 },
]);

class ToolIntentDetector {
    constructor() {
        this._stats = { detected: 0, whitelisted: 0, rejected: 0, byTool: {} };
    }

    /**
     * Detecta si un texto libre "quiere" una tool.
     * @param {string} text
     * @param {Object} opts — { source?: string, context?: object, forceTool?: string }
     * @returns {{wantsTool:boolean, toolName:string|null, args:object|null, urgency:number, confidence:number, reason:string, matchedRule:string|null}}
     */
    detect(text, opts = {}) {
        const raw = typeof text === 'string' ? text.trim() : '';
        if (!raw || raw.length < 4) {
            return this._reject('text_too_short');
        }

        // 1) Buscar match en reglas léxicas (primera que matchee gana)
        for (const rule of LEXICAL_RULES) {
            for (const re of rule.patterns) {
                if (!re.test(raw)) continue;
                if (!AUTONOMOUS_WHITELIST.has(rule.tool)) {
                    this._stats.rejected++;
                    continue;
                }
                // Tool encontrada
                const args = this._extractArgs(rule, raw);
                const urgency = this._computeUrgency(rule.baseUrgency, raw);
                const confidence = this._computeConfidence(raw, rule);
                this._stats.detected++;
                this._stats.whitelisted++;
                this._stats.byTool[rule.tool] = (this._stats.byTool[rule.tool] || 0) + 1;
                return {
                    wantsTool: true,
                    toolName: rule.tool,
                    args,
                    urgency: Number(urgency.toFixed(3)),
                    confidence: Number(confidence.toFixed(3)),
                    reason: `lexical:${re.source.slice(0, 40)}`,
                    matchedRule: rule.tool,
                };
            }
        }

        // 2) Fallback: consultar al selector si ya hay stats para algún intent
        if (opts.context && typeof opts.context.intent === 'string') {
            try {
                const ranking = toolSelector.selectForIntent(opts.context.intent, [], {});
                if (ranking.length > 0 && ranking[0].score >= 0.4) {
                    const top = ranking[0];
                    if (AUTONOMOUS_WHITELIST.has(top.tool)) {
                        this._stats.detected++;
                        this._stats.whitelisted++;
                        return {
                            wantsTool: true,
                            toolName: top.tool,
                            args: null,
                            urgency: 0.5,
                            confidence: top.score,
                            reason: `selector:${top.reason}`,
                            matchedRule: 'toolSelector',
                        };
                    }
                }
            } catch (_) { /* no-op */ }
        }

        return this._reject('no_rule_match');
    }

    _extractArgs(rule, text) {
        try {
            if (rule.tool === 'get_weather')            return { city: rule.extractCity(text) };
            if (rule.tool === 'get_news')               return { country: rule.extractCountry(text) };
            if (rule.tool === 'web_search')             return { query: rule.extractQuery(text) };
            if (rule.tool === 'calendar_list_events')   return { range: rule.extractRange(text) };
            return null;
        } catch (_) { return null; }
    }

    _computeUrgency(base, text) {
        let u = base;
        for (const b of URGENCY_BOOSTERS) {
            if (b.re.test(text)) u += b.delta;
        }
        return Math.max(0, Math.min(1, u));
    }

    _computeConfidence(text, rule) {
        // Confianza sube si hay más de una palabra clave de la regla
        let hits = 0;
        for (const re of rule.patterns) if (re.test(text)) hits++;
        const base = rule.tool === 'get_weather' ? 0.85 : rule.tool === 'get_news' ? 0.80 : 0.70;
        return Math.min(0.99, base + (hits - 1) * 0.08);
    }

    _reject(reason) {
        this._stats.rejected++;
        return {
            wantsTool: false,
            toolName: null,
            args: null,
            urgency: 0,
            confidence: 0,
            reason,
            matchedRule: null,
        };
    }

    explain(text, opts = {}) {
        const d = this.detect(text, opts);
        return {
            text: String(text).slice(0, 120),
            ...d,
            generatedAt: Date.now(),
        };
    }

    getState() {
        return {
            whitelist: [...AUTONOMOUS_WHITELIST],
            rulesCount: LEXICAL_RULES.length,
            stats: { ...this._stats, byTool: { ...this._stats.byTool } },
        };
    }

    reset() {
        this._stats = { detected: 0, whitelisted: 0, rejected: 0, byTool: {} };
    }
}

export const toolIntentDetector = new ToolIntentDetector();
export default toolIntentDetector;
