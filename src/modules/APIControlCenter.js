// src/modules/APIControlCenter.js
// ============================================================
// API CONTROL CENTER — Brazo ejecutor del Cerebro
// ============================================================
// V1.3.1 — FIX: mapbox_reverse ahora devuelve calle exacta (address/poi).
//
// CAMBIOS V1.3.1:
//   - [FIX CRÍTICO] `_callMapboxReverse`: se elimina la restricción de
//     `types=place,locality,region,country` que impedía obtener la calle.
//     Ahora incluye `address,poi` y extrae el número de casa y nombre de calle.
//   - [FIX] El campo `address` ahora se rellena con la dirección exacta combinando
//     el nombre de la calle (feature.text) y el número (feature.address).
//
// CAMBIOS V1.3 (conservados):
//   - [NUEVO] Cada tool tiene `trustTier` ('high' | 'medium' | 'low' | 'unknown')
//     y `source` (string legible: "Wikipedia", "Serper/Google", etc.).
//   - [NUEVO] `_defaultTrustForTool(name)` → mapeo explícito por nombre.
//   - [NUEVO] `_defaultTrustForService(service)` → fallback por servicio.
//   - [NUEVO] `_describeSource(tool)` → nombre legible de la fuente.
//   - [NUEVO] `_enrichWithProvenance(result, tool)` → añade a cada resultado:
//       · trustTier
//       · _source
//       · _fetchedAt (ms epoch) + _fetchedAtISO
//       · _provenance (objeto estructurado)
//   - [MOD] `execute()` envuelve TODOS sus retornos con `_enrichWithProvenance`.
//   - [MOD] `_fail()` acepta un 4º argumento opcional `toolObj` para
//     propagar provenance en errores.
//
// FILOSOFÍA:
//   · El LLM decide QUÉ tool llamar y con qué parámetros.
//   · Este módulo SOLO ejecuta, cachea, limita, mide y ANOTA provenance.
//   · NUNCA lanza: devuelve siempre { ok, data, error, _provenance }.
//   · Marca resultados externos con _untrusted=true.
//   · Tools con `write: true` NUNCA ejecutan directo: encolan
//     una pendingAction que el usuario debe confirmar por HTTP.
//
// CONTRATO SystemCore:
//   initialize, update, updateSlow, getState, exportData,
//   importData, reset, applyModulation, handleSituation,
//   emergencyProtocol.

import { systemCore } from '../core/SystemCore.js';
import { languageNeuralBridge } from '../ai/LanguageNeuralBridge.js';
import { tuning } from '../config/tuning.js';

// Máximo de caracteres de un resultado que se le pasa al LLM.
const TOOL_RESULT_MAX_CHARS = 4000;

const RATE_WINDOW_MS = 60000;

const PENDING_ACTION_TTL_MS = 300000; // 5 min por defecto

// ============================================================
// TRUST TIERS POR TOOL (V1.3)
// ============================================================
const TRUST_HIGH = new Set([
    'get_current_time', 'math_eval', 'dictionary', 'exchange_rate',
    'crypto_price', 'maps_geocode', 'maps_route', 'dns_lookup',
    'whois_lookup', 'http_healthcheck', 'npm_search',
    'github_search', 'github_repo_info', 'haveibeenpwned_check',
    'get_weather', 'mapbox_reverse', 'mapbox_geocode', 'mapbox_nearby',
    'calendar_list_events', 'gmail_list_inbox', 'gmail_search',
    'gmail_read_message', 'drive_list_files', 'drive_read_file',
    'sheets_read_range', 'tasks_list', 'contacts_search',
    'notion_query',
    'calendar_create_event', 'calendar_update_event', 'calendar_delete_event',
    'email_send', 'gmail_create_draft', 'sheets_append_row', 'tasks_create',
    'notion_create_page', 'notion_update_page', 'notion_delete_page',
    'slack_post_message', 'discord_send_message', 'telegram_send_message',
    'webhook_post', 'todoist_create_task', 'trello_create_card',
    'obsidian_write_note',
]);

const TRUST_MEDIUM = new Set([
    'wikipedia_summary', 'web_search', 'get_news',
    'hackernews_top', 'stackexchange_search', 'youtube_search',
    'youtube_transcript', 'translate',
]);

const TRUST_LOW = new Set([
    'fetch_url', 'rss_fetch', 'reddit_search', 'unsplash_search',
]);

const SERVICE_TRUST_DEFAULT = {
    local: 'medium',
    mapbox: 'high',
    openweather: 'high',
    google: 'high',
    notion: 'high',
    github: 'high',
    youtube: 'medium',
    serper: 'medium',
    newsapi: 'medium',
    unsplash: 'low',
    hibp: 'high',
    slack: 'high',
    discord: 'high',
    telegram: 'high',
    todoist: 'high',
    trello: 'high',
    obsidian: 'high',
    deepl: 'medium',
};

const TOOL_SOURCE_LABELS = {
    get_current_time: 'reloj del sistema',
    math_eval: 'evaluador matemático interno',
    wikipedia_summary: 'Wikipedia',
    dictionary: 'diccionario libre (dictionaryapi.dev)',
    exchange_rate: 'tipos de cambio BCE (frankfurter.app)',
    crypto_price: 'CoinGecko',
    maps_geocode: 'OpenStreetMap/Nominatim',
    maps_route: 'OSRM',
    dns_lookup: 'Cloudflare DNS over HTTPS',
    whois_lookup: 'RDAP',
    http_healthcheck: 'ping HTTP directo',
    npm_search: 'registro npm',
    fetch_url: 'contenido web vía r.jina.ai / fetch directo',
    hackernews_top: 'Hacker News',
    rss_fetch: 'feed RSS/Atom',
    reddit_search: 'Reddit (público)',
    stackexchange_search: 'StackExchange API',
    youtube_search: 'YouTube Data API',
    youtube_transcript: 'transcripción de YouTube',
    translate: 'MyMemory',
    unsplash_search: 'Unsplash',
    haveibeenpwned_check: 'Have I Been Pwned',
    web_search: 'Serper/Google',
    get_news: 'NewsAPI',
    get_weather: 'OpenWeather',
    mapbox_reverse: 'Mapbox reverse geocoding',
    mapbox_geocode: 'Mapbox forward geocoding',
    mapbox_nearby: 'Mapbox POIs',
    github_search: 'GitHub API',
    github_repo_info: 'GitHub API',
    calendar_list_events: 'Google Calendar',
    gmail_list_inbox: 'Gmail API',
    gmail_search: 'Gmail API',
    gmail_read_message: 'Gmail API',
    drive_list_files: 'Google Drive API',
    drive_read_file: 'Google Drive API',
    sheets_read_range: 'Google Sheets API',
    tasks_list: 'Google Tasks API',
    contacts_search: 'Google People API',
    notion_query: 'Notion API',
    calendar_create_event: 'Google Calendar',
    calendar_update_event: 'Google Calendar',
    calendar_delete_event: 'Google Calendar',
    email_send: 'Gmail API',
    gmail_create_draft: 'Gmail API',
    sheets_append_row: 'Google Sheets API',
    tasks_create: 'Google Tasks API',
    notion_create_page: 'Notion API',
    notion_update_page: 'Notion API',
    notion_delete_page: 'Notion API',
    slack_post_message: 'Slack webhook',
    discord_send_message: 'Discord webhook',
    telegram_send_message: 'Telegram Bot API',
    webhook_post: 'webhook externo',
    todoist_create_task: 'Todoist API',
    trello_create_card: 'Trello API',
    obsidian_write_note: 'Obsidian Local REST API',
};

export class APIControlCenter {
    constructor() {
        this._initialized = false;

        this.tools = new Map();
        this.cache = new Map();
        this._cacheMaxEntries = 500;
        this.rate = new Map();
        this.breakers = new Map();
        this.keyPools = new Map();
        this.pendingActions = new Map();
        this._actionCounter = 0;
        this.history = [];

        this.metrics = {
            totalCalls: 0,
            successful: 0,
            failed: 0,
            cached: 0,
            rateLimited: 0,
            circuitOpen: 0,
            keysRotated: 0,
            pendingCreated: 0,
            pendingConfirmed: 0,
            pendingRejected: 0,
            pendingExpired: 0,
            byTool: {},
            byService: {},
            totalLatencyMs: 0,
        };

        this._googleToken = null;
        this._googleTokenExpiresAt = 0;

        this._loadKeyPools();
        this._registerDefaults();
    }

    async initialize() {
        if (!tuning('apiControlCenter.enabled', true)) {
            systemCore.logSystem('🔌 APIControlCenter DESACTIVADO');
            return;
        }

        const configured = this._listConfiguredServices();
        this._initialized = true;

        systemCore.logSystem(
            `🔌 APIControlCenter V1.3.1 · ` +
            `${this.tools.size} tools · ` +
            `${configured.length}/${this._allServices().length} servicios configurados ` +
            `(${configured.join(', ') || 'ninguno'})`
        );

        if (configured.length === 0) {
            systemCore.logSystem(
                '⚠️ APIControlCenter: no hay claves API configuradas. ' +
                'El sistema funciona pero las tools no estarán disponibles para el LLM.',
                'warning'
            );
        }

        for (const [service, pool] of this.keyPools) {
            if (pool.keys.length > 1) {
                systemCore.logSystem(
                    `🔑 ${service}: ${pool.keys.length} claves en rotación`
                );
            }
        }

        const tiers = { high: 0, medium: 0, low: 0, unknown: 0 };
        for (const tool of this.tools.values()) {
            const t = tool.trustTier || 'unknown';
            tiers[t] = (tiers[t] || 0) + 1;
        }
        systemCore.logSystem(
            `🏷️ Trust tiers: high=${tiers.high} · medium=${tiers.medium} · ` +
            `low=${tiers.low} · unknown=${tiers.unknown}`
        );
    }

    _parseKeysEnv(multiName, singleName) {
        const raw = [];
        if (process.env[multiName]) raw.push(...process.env[multiName].split(','));
        if (process.env[singleName]) raw.push(process.env[singleName]);
        return [...new Set(raw.map(k => k.trim()).filter(Boolean))];
    }

    _loadKeyPools() {
        const mapping = {
            serper:      { single: 'SERPER_API_KEY',      multi: 'SERPER_API_KEYS' },
            newsapi:     { single: 'NEWSAPI_API_KEY',     multi: 'NEWSAPI_API_KEYS' },
            openweather: { single: 'OPENWEATHER_API_KEY', multi: 'OPENWEATHER_API_KEYS' },
            notion:      { single: 'NOTION_API_KEY',      multi: 'NOTION_API_KEYS' },
            github:      { single: 'GITHUB_TOKEN',        multi: 'GITHUB_TOKENS' },
            youtube:     { single: 'YOUTUBE_API_KEY',     multi: 'YOUTUBE_API_KEYS' },
            deepl:       { single: 'DEEPL_API_KEY',       multi: 'DEEPL_API_KEYS' },
            unsplash:    { single: 'UNSPLASH_ACCESS_KEY', multi: 'UNSPLASH_ACCESS_KEYS' },
            hibp:        { single: 'HIBP_API_KEY',        multi: 'HIBP_API_KEYS' },
            slack:       { single: 'SLACK_WEBHOOK_URL',   multi: 'SLACK_WEBHOOK_URLS' },
            discord:     { single: 'DISCORD_WEBHOOK_URL', multi: 'DISCORD_WEBHOOK_URLS' },
            telegram:    { single: 'TELEGRAM_BOT_TOKEN',  multi: 'TELEGRAM_BOT_TOKENS' },
            todoist:     { single: 'TODOIST_API_TOKEN',   multi: 'TODOIST_API_TOKENS' },
            mapbox:      { single: 'MAPBOX_API_KEY',      multi: 'MAPBOX_API_KEYS' },
        };

        for (const [service, names] of Object.entries(mapping)) {
            const keys = this._parseKeysEnv(names.multi, names.single);
            if (keys.length > 0) {
                this.keyPools.set(service, {
                    keys,
                    current: 0,
                    exhaustedUntil: new Map(),
                });
            }
        }
    }

    _getKey(service) {
        const pool = this.keyPools.get(service);
        if (!pool || pool.keys.length === 0) return null;
        const now = Date.now();
        const n = pool.keys.length;
        for (let i = 0; i < n; i++) {
            const idx = (pool.current + i) % n;
            const key = pool.keys[idx];
            const until = pool.exhaustedUntil.get(key) || 0;
            if (until <= now) {
                pool.current = idx;
                return key;
            }
        }
        return null;
    }

    _markKeyExhausted(service, key, durationMs = 60000) {
        const pool = this.keyPools.get(service);
        if (!pool) return;
        pool.exhaustedUntil.set(key, Date.now() + durationMs);
        this.metrics.keysRotated++;
        try {
            systemCore.logSystem(
                `🔑 Key pool ${service}: rotación (${pool.exhaustedUntil.size}/${pool.keys.length} en cooldown)`,
                'debug'
            );
        } catch (_) {}
    }

    _getKeyStatus() {
        const out = {};
        const now = Date.now();
        for (const [service, pool] of this.keyPools) {
            out[service] = {
                total: pool.keys.length,
                active: pool.keys.filter(k => (pool.exhaustedUntil.get(k) || 0) <= now).length,
                currentIndex: pool.current,
                keys: pool.keys.map((k, i) => {
                    const until = pool.exhaustedUntil.get(k) || 0;
                    return {
                        index: i,
                        active: until <= now,
                        cooldownUntil: until > now ? until : null,
                    };
                }),
            };
        }
        return out;
    }

    _listConfiguredServices() {
        return this._allServices().filter(s => this._isServiceConfigured(s));
    }

    _allServices() {
        return [
            'local',
            'serper', 'newsapi', 'openweather', 'google', 'notion',
            'github', 'youtube', 'deepl', 'unsplash', 'hibp',
            'slack', 'discord', 'telegram', 'todoist', 'trello', 'obsidian',
            'mapbox',
        ];
    }

    _isServiceConfigured(service) {
        if (service === 'local') return true;
        if (service === 'google') {
            return !!(process.env.GOOGLE_CLIENT_ID &&
                      process.env.GOOGLE_CLIENT_SECRET &&
                      process.env.GOOGLE_REFRESH_TOKEN);
        }
        if (service === 'trello') {
            return !!(process.env.TRELLO_KEY && process.env.TRELLO_TOKEN);
        }
        if (service === 'obsidian') {
            return !!(process.env.OBSIDIAN_API_URL && process.env.OBSIDIAN_API_KEY);
        }
        const pool = this.keyPools.get(service);
        return !!(pool && pool.keys.length > 0);
    }

    _defaultTrustForTool(name) {
        if (!name) return null;
        if (TRUST_HIGH.has(name)) return 'high';
        if (TRUST_MEDIUM.has(name)) return 'medium';
        if (TRUST_LOW.has(name)) return 'low';
        return null;
    }

    _defaultTrustForService(service) {
        if (!service) return 'unknown';
        return SERVICE_TRUST_DEFAULT[service] || 'unknown';
    }

    _describeSource(tool) {
        if (!tool) return 'desconocida';
        const name = tool.name || '';
        if (TOOL_SOURCE_LABELS[name]) return TOOL_SOURCE_LABELS[name];
        if (tool.service) {
            return `${name || 'tool'} (${tool.service})`;
        }
        return name || 'desconocida';
    }

    _enrichWithProvenance(result, tool) {
        if (!result || typeof result !== 'object') return result;
        if (!tool) return result;

        const now = Date.now();
        const trustTier = tool.trustTier
            || this._defaultTrustForTool(tool.name)
            || this._defaultTrustForService(tool.service)
            || 'unknown';
        const source = tool.source
            || this._describeSource(tool);
        const fetchedAtISO = new Date(now).toISOString();

        const provenance = {
            tool: tool.name,
            service: tool.service,
            trustTier,
            source,
            fetchedAt: now,
            fetchedAtISO,
        };

        return {
            ...result,
            trustTier,
            _source: source,
            _fetchedAt: now,
            _fetchedAtISO: fetchedAtISO,
            _provenance: provenance,
        };
    }

    _registerTool(def) {
        if (!def.name || typeof def.handler !== 'function') {
            systemCore.logSystem(
                `⚠️ APIControlCenter: tool inválida (sin name o handler): ${def.name}`,
                'warning'
            );
            return;
        }

        const trustTier = def.trustTier
            || this._defaultTrustForTool(def.name)
            || this._defaultTrustForService(def.service)
            || 'unknown';
        const source = def.source
            || TOOL_SOURCE_LABELS[def.name]
            || `${def.name} (${def.service || 'local'})`;

        this.tools.set(def.name, {
            name: def.name,
            description: def.description || '',
            service: def.service,
            write: !!def.write,
            trustTier,
            source,
            parameters: def.parameters || { type: 'object', properties: {}, required: [] },
            handler: def.handler,
        });

        if (!this.metrics.byTool[def.name]) {
            this.metrics.byTool[def.name] = { calls: 0, success: 0, failed: 0, latencyMs: 0 };
        }
    }

    _registerDefaults() {
        this._regLocalTools();
        this._regSerper();
        this._regNewsAPI();
        this._regOpenWeather();
        this._regTechAPIs();
        this._regGoogleRead();
        this._regNotionRead();
        this._regWriteTools();
        this._regMapbox();
    }

    _regLocalTools() {
        this._registerTool({
            name: 'get_current_time',
            description: 'Devuelve la fecha y hora actual. Opcionalmente en una zona horaria IANA (ej: "Europe/Madrid").',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    timezone: { type: 'string', description: 'Zona IANA opcional' },
                },
                required: [],
            },
            handler: (p) => this._callGetCurrentTime(p),
        });

        this._registerTool({
            name: 'math_eval',
            description: 'Evalúa una expresión matemática de forma segura. Soporta + - * / % ** ^, paréntesis y funciones (sqrt, sin, cos, tan, log, exp, pow, abs, floor, ceil, round, min, max) más constantes (PI, E).',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    expression: { type: 'string', description: 'Expresión matemática' },
                },
                required: ['expression'],
            },
            handler: (p) => this._callMathEval(p),
        });

        this._registerTool({
            name: 'fetch_url',
            description: 'Descarga el contenido de una URL y devuelve su texto (markdown limpio vía r.jina.ai cuando está disponible; fallback a HTML→texto). Usa esto SIEMPRE después de web_search para leer el artículo completo.',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string', description: 'URL http(s) completa' },
                    maxChars: { type: 'number', description: `Máximo de caracteres (default ${TOOL_RESULT_MAX_CHARS})` },
                },
                required: ['url'],
            },
            handler: (p) => this._callFetchUrl(p),
        });

        this._registerTool({
            name: 'dns_lookup',
            description: 'Consulta DNS (A, AAAA, MX, TXT, NS, CNAME, SOA) usando Cloudflare DoH. Sin clave.',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'Dominio' },
                    type: { type: 'string', description: 'Tipo de registro', default: 'A' },
                },
                required: ['name'],
            },
            handler: (p) => this._callDnsLookup(p),
        });

        this._registerTool({
            name: 'whois_lookup',
            description: 'Consulta WHOIS vía RDAP (JSON estructurado). Sin clave.',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    domain: { type: 'string', description: 'Dominio, ej: example.com' },
                },
                required: ['domain'],
            },
            handler: (p) => this._callWhoisLookup(p),
        });

        this._registerTool({
            name: 'http_healthcheck',
            description: 'Hace una petición HEAD/GET a una URL y devuelve status, latencia y headers clave.',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string' },
                    method: { type: 'string', default: 'HEAD' },
                },
                required: ['url'],
            },
            handler: (p) => this._callHttpHealthcheck(p),
        });

        this._registerTool({
            name: 'npm_search',
            description: 'Busca paquetes en el registry público de npm.',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    size: { type: 'number', default: 5 },
                },
                required: ['query'],
            },
            handler: (p) => this._callNpmSearch(p),
        });

        this._registerTool({
            name: 'wikipedia_summary',
            description: 'Resumen de Wikipedia. Ideal para contexto estable (no noticias).',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Título o término' },
                    lang: { type: 'string', default: 'es' },
                },
                required: ['query'],
            },
            handler: (p) => this._callWikipediaSummary(p),
        });

        this._registerTool({
            name: 'dictionary',
            description: 'Define una palabra (español por defecto, o inglés).',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    word: { type: 'string' },
                    lang: { type: 'string', default: 'es' },
                },
                required: ['word'],
            },
            handler: (p) => this._callDictionary(p),
        });

        this._registerTool({
            name: 'exchange_rate',
            description: 'Tipo de cambio entre divisas (frankfurter.app, sin clave, BCE).',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    from: { type: 'string', description: 'ISO 4217, ej EUR' },
                    to: { type: 'string', description: 'ISO 4217, ej USD' },
                    amount: { type: 'number', default: 1 },
                },
                required: ['from', 'to'],
            },
            handler: (p) => this._callExchangeRate(p),
        });

        this._registerTool({
            name: 'crypto_price',
            description: 'Precio actual de criptomonedas (CoinGecko).',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    ids: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'IDs CoinGecko, ej: ["bitcoin","ethereum"]',
                    },
                    vs: { type: 'string', default: 'eur' },
                },
                required: ['ids'],
            },
            handler: (p) => this._callCryptoPrice(p),
        });

        this._registerTool({
            name: 'maps_geocode',
            description: 'Convierte una dirección o lugar en coordenadas (Nominatim/OSM).',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    address: { type: 'string' },
                },
                required: ['address'],
            },
            handler: (p) => this._callMapsGeocode(p),
        });

        this._registerTool({
            name: 'maps_route',
            description: 'Calcula ruta entre dos puntos (OSRM). Modos: driving, walking, cycling.',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    from: { type: 'string', description: 'Origen (dirección o "lat,lon")' },
                    to: { type: 'string', description: 'Destino (dirección o "lat,lon")' },
                    mode: { type: 'string', enum: ['driving', 'walking', 'cycling'], default: 'driving' },
                },
                required: ['from', 'to'],
            },
            handler: (p) => this._callMapsRoute(p),
        });

        this._registerTool({
            name: 'hackernews_top',
            description: 'Top noticias de Hacker News (tech).',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    type: { type: 'string', enum: ['top', 'new', 'best'], default: 'top' },
                    limit: { type: 'number', default: 10 },
                },
                required: [],
            },
            handler: (p) => this._callHackerNewsTop(p),
        });

        this._registerTool({
            name: 'rss_fetch',
            description: 'Lee un feed RSS/Atom y devuelve los últimos items.',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string' },
                    limit: { type: 'number', default: 10 },
                },
                required: ['url'],
            },
            handler: (p) => this._callRssFetch(p),
        });
    }

    _regSerper() {
        this._registerTool({
            name: 'web_search',
            description:
                'Busca en Google y devuelve resultados recientes. Útil para hechos actuales, ' +
                'noticias, precios, eventos, o cualquier información que pueda haber cambiado ' +
                'después del entrenamiento del modelo. Usa fetch_url después para leer un resultado.',
            service: 'serper',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Consulta de búsqueda' },
                    num_results: { type: 'number', description: 'Número de resultados (1-10)', default: 5 },
                },
                required: ['query'],
            },
            handler: (p) => this._callSerper(p),
        });
    }

    _regNewsAPI() {
        this._registerTool({
            name: 'get_news',
            description:
                'Obtiene titulares de noticias recientes. Filtrable por país, categoría o query. ' +
                'Ten en cuenta que el plan gratuito de NewsAPI tiene un delay de 24h.',
            service: 'newsapi',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    country: { type: 'string', default: 'es' },
                    category: {
                        type: 'string',
                        enum: ['general', 'business', 'technology', 'science', 'health', 'sports', 'entertainment'],
                    },
                    limit: { type: 'number', default: 5 },
                },
                required: [],
            },
            handler: (p) => this._callNewsAPI(p),
        });
    }

    _regOpenWeather() {
        this._registerTool({
            name: 'get_weather',
            description:
                'Obtiene el clima actual de una ciudad. Devuelve temperatura, sensación térmica, ' +
                'condiciones, humedad y viento.',
            service: 'openweather',
            parameters: {
                type: 'object',
                properties: {
                    city: { type: 'string', description: 'ej: "Madrid,ES" o "Buenos Aires"' },
                },
                required: ['city'],
            },
            handler: (p) => this._callWeather(p),
        });
    }

    _regMapbox() {
        this._registerTool({
            name: 'mapbox_reverse',
            description:
                'Reverse geocoding con Mapbox. Dadas coordenadas, devuelve el nombre ' +
                'del lugar, ciudad, región, país, código de país y zona horaria. ' +
                'Úsalo para saber DÓNDE está el usuario a partir de su lat/lng.',
            service: 'mapbox',
            parameters: {
                type: 'object',
                properties: {
                    lat: { type: 'number', description: 'Latitud (-90 a 90)' },
                    lng: { type: 'number', description: 'Longitud (-180 a 180)' },
                    language: { type: 'string', description: 'ISO 639-1 (ej: "es", "en")', default: 'es' },
                },
                required: ['lat', 'lng'],
            },
            handler: (p) => this._callMapboxReverse(p),
        });

        this._registerTool({
            name: 'mapbox_geocode',
            description:
                'Forward geocoding con Mapbox. Dada una dirección o nombre de lugar, ' +
                'devuelve sus coordenadas y datos administrativos.',
            service: 'mapbox',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Dirección o nombre de lugar' },
                    language: { type: 'string', description: 'ISO 639-1', default: 'es' },
                    limit: { type: 'number', description: 'Máximo de resultados (1-10)', default: 1 },
                },
                required: ['query'],
            },
            handler: (p) => this._callMapboxGeocode(p),
        });

        this._registerTool({
            name: 'mapbox_nearby',
            description:
                'Busca puntos de interés (POIs) cerca de unas coordenadas. ' +
                'Útil para sugerir lugares relacionados con un tema: restaurantes, ' +
                'parques, tiendas, etc. Acepta un `query` libre que se busca en el entorno.',
            service: 'mapbox',
            parameters: {
                type: 'object',
                properties: {
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    query: { type: 'string', description: 'Texto a buscar (ej: "cafeterías", "japonés", "parques")' },
                    limit: { type: 'number', description: 'Máx resultados (1-10)', default: 5 },
                    radius_km: { type: 'number', description: 'Radio de búsqueda en km', default: 5 },
                    language: { type: 'string', default: 'es' },
                },
                required: ['lat', 'lng', 'query'],
            },
            handler: (p) => this._callMapboxNearby(p),
        });
    }

    _regTechAPIs() {
        this._registerTool({
            name: 'github_search',
            description: 'Busca repositorios en GitHub.',
            service: 'github',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    language: { type: 'string' },
                    sort: { type: 'string', enum: ['stars', 'forks', 'updated'], default: 'stars' },
                    limit: { type: 'number', default: 5 },
                },
                required: ['query'],
            },
            handler: (p) => this._callGithubSearch(p),
        });

        this._registerTool({
            name: 'github_repo_info',
            description: 'Info de un repo de GitHub (owner/repo).',
            service: 'github',
            parameters: {
                type: 'object',
                properties: { repo: { type: 'string', description: 'ej: facebook/react' } },
                required: ['repo'],
            },
            handler: (p) => this._callGithubRepoInfo(p),
        });

        this._registerTool({
            name: 'youtube_search',
            description: 'Busca vídeos en YouTube.',
            service: 'youtube',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    limit: { type: 'number', default: 5 },
                },
                required: ['query'],
            },
            handler: (p) => this._callYoutubeSearch(p),
        });

        this._registerTool({
            name: 'youtube_transcript',
            description: 'Transcripción de un vídeo de YouTube (si tiene subtítulos). Puede requerir el paquete "youtube-transcript".',
            service: 'youtube',
            parameters: {
                type: 'object',
                properties: { videoId: { type: 'string' }, lang: { type: 'string', default: 'es' } },
                required: ['videoId'],
            },
            handler: (p) => this._callYoutubeTranscript(p),
        });

        this._registerTool({
            name: 'reddit_search',
            description: 'Busca posts en Reddit (público, sin auth).',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    subreddit: { type: 'string' },
                    sort: { type: 'string', enum: ['relevance', 'hot', 'top', 'new'], default: 'relevance' },
                    limit: { type: 'number', default: 5 },
                },
                required: ['query'],
            },
            handler: (p) => this._callRedditSearch(p),
        });

        this._registerTool({
            name: 'stackexchange_search',
            description: 'Busca preguntas en StackOverflow/StackExchange.',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    site: { type: 'string', default: 'stackoverflow' },
                    tagged: { type: 'string' },
                    limit: { type: 'number', default: 5 },
                },
                required: ['query'],
            },
            handler: (p) => this._callStackexchangeSearch(p),
        });

        this._registerTool({
            name: 'translate',
            description: 'Traduce texto (MyMemory, sin clave, 5000 palabras/día).',
            service: 'local',
            parameters: {
                type: 'object',
                properties: {
                    text: { type: 'string' },
                    target: { type: 'string', description: 'ISO 639-1, ej "en", "es", "fr"' },
                    source: { type: 'string', description: 'Opcional, autodetecta si no se pasa' },
                },
                required: ['text', 'target'],
            },
            handler: (p) => this._callTranslate(p),
        });

        this._registerTool({
            name: 'unsplash_search',
            description: 'Busca imágenes en Unsplash.',
            service: 'unsplash',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    orientation: { type: 'string', enum: ['landscape', 'portrait', 'squarish'] },
                    limit: { type: 'number', default: 5 },
                },
                required: ['query'],
            },
            handler: (p) => this._callUnsplashSearch(p),
        });

        this._registerTool({
            name: 'haveibeenpwned_check',
            description: 'Comprueba si un email aparece en filtraciones conocidas (HIBP).',
            service: 'hibp',
            parameters: {
                type: 'object',
                properties: { email: { type: 'string' } },
                required: ['email'],
            },
            handler: (p) => this._callHibpCheck(p),
        });
    }

    _regGoogleRead() {
        this._registerTool({
            name: 'calendar_list_events',
            description: 'Lista eventos del calendario de Google en un rango de fechas (default: próximos 7 días).',
            service: 'google',
            parameters: {
                type: 'object',
                properties: {
                    timeMin: { type: 'string', description: 'ISO inicio (default: ahora)' },
                    timeMax: { type: 'string', description: 'ISO fin (default: +7 días)' },
                    maxResults: { type: 'number', default: 10 },
                },
                required: [],
            },
            handler: (p) => this._callCalendarList(p),
        });

        this._registerTool({
            name: 'gmail_list_inbox',
            description: 'Lista emails del inbox. Filtro de búsqueda opcional en sintaxis Gmail (ej: "is:unread from:juan").',
            service: 'google',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Filtro Gmail opcional' },
                    maxResults: { type: 'number', default: 10 },
                },
                required: [],
            },
            handler: (p) => this._callGmailListInbox(p),
        });

        this._registerTool({
            name: 'gmail_search',
            description: 'Búsqueda estructurada de emails (from/subject/after/hasAttachment).',
            service: 'google',
            parameters: {
                type: 'object',
                properties: {
                    from: { type: 'string' },
                    subject: { type: 'string' },
                    after: { type: 'string', description: 'YYYY/MM/DD' },
                    before: { type: 'string', description: 'YYYY/MM/DD' },
                    hasAttachment: { type: 'boolean' },
                    maxResults: { type: 'number', default: 10 },
                },
                required: [],
            },
            handler: (p) => this._callGmailSearch(p),
        });

        this._registerTool({
            name: 'gmail_read_message',
            description: 'Lee el contenido de un email por ID.',
            service: 'google',
            parameters: {
                type: 'object',
                properties: { id: { type: 'string' } },
                required: ['id'],
            },
            handler: (p) => this._callGmailReadMessage(p),
        });

        this._registerTool({
            name: 'drive_list_files',
            description: 'Lista archivos de Google Drive. Búsqueda en sintaxis Drive (ej: "name contains \'contrato\'").',
            service: 'google',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    folderId: { type: 'string' },
                    mimeType: { type: 'string' },
                    limit: { type: 'number', default: 10 },
                },
                required: [],
            },
            handler: (p) => this._callDriveListFiles(p),
        });

        this._registerTool({
            name: 'drive_read_file',
            description: 'Lee un archivo de Drive (texto o Google Docs exportado a texto plano).',
            service: 'google',
            parameters: {
                type: 'object',
                properties: {
                    fileId: { type: 'string' },
                    maxChars: { type: 'number', default: 4000 },
                },
                required: ['fileId'],
            },
            handler: (p) => this._callDriveReadFile(p),
        });

        this._registerTool({
            name: 'sheets_read_range',
            description: 'Lee un rango de Google Sheets (ej: "Sheet1!A1:C10").',
            service: 'google',
            parameters: {
                type: 'object',
                properties: {
                    spreadsheetId: { type: 'string' },
                    range: { type: 'string' },
                },
                required: ['spreadsheetId', 'range'],
            },
            handler: (p) => this._callSheetsReadRange(p),
        });

        this._registerTool({
            name: 'tasks_list',
            description: 'Lista tareas de Google Tasks.',
            service: 'google',
            parameters: {
                type: 'object',
                properties: {
                    showCompleted: { type: 'boolean', default: false },
                    maxResults: { type: 'number', default: 20 },
                },
                required: [],
            },
            handler: (p) => this._callTasksList(p),
        });

        this._registerTool({
            name: 'contacts_search',
            description: 'Busca contactos en Google Contacts (People API).',
            service: 'google',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    limit: { type: 'number', default: 10 },
                },
                required: ['query'],
            },
            handler: (p) => this._callContactsSearch(p),
        });
    }

    _regNotionRead() {
        this._registerTool({
            name: 'notion_query',
            description: 'Consulta una base de datos de Notion.',
            service: 'notion',
            parameters: {
                type: 'object',
                properties: {
                    database_id: { type: 'string' },
                    filter: { type: 'object' },
                    page_size: { type: 'number', default: 10 },
                },
                required: [],
            },
            handler: (p) => this._callNotionQuery(p),
        });
    }

    _regWriteTools() {
        this._registerTool({
            name: 'calendar_create_event',
            description: 'Crea un evento en Google Calendar. REQUIERE CONFIRMACIÓN del usuario.',
            service: 'google',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    summary: { type: 'string' },
                    description: { type: 'string' },
                    start: { type: 'string', description: 'ISO' },
                    end: { type: 'string', description: 'ISO' },
                    attendees: { type: 'array', items: { type: 'string' } },
                },
                required: ['summary', 'start', 'end'],
            },
            handler: (p) => this._callCalendarCreate(p),
        });

        this._registerTool({
            name: 'calendar_update_event',
            description: 'Actualiza un evento existente. REQUIERE CONFIRMACIÓN.',
            service: 'google',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    eventId: { type: 'string' },
                    summary: { type: 'string' },
                    description: { type: 'string' },
                    start: { type: 'string' },
                    end: { type: 'string' },
                },
                required: ['eventId'],
            },
            handler: (p) => this._callCalendarUpdate(p),
        });

        this._registerTool({
            name: 'calendar_delete_event',
            description: 'Borra un evento. REQUIERE CONFIRMACIÓN.',
            service: 'google',
            write: true,
            parameters: {
                type: 'object',
                properties: { eventId: { type: 'string' } },
                required: ['eventId'],
            },
            handler: (p) => this._callCalendarDelete(p),
        });

        this._registerTool({
            name: 'email_send',
            description: 'Envía un email por Gmail. REQUIERE CONFIRMACIÓN. Prefiere gmail_create_draft si no es urgente.',
            service: 'google',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    to: { type: 'string' },
                    subject: { type: 'string' },
                    body: { type: 'string' },
                },
                required: ['to', 'subject', 'body'],
            },
            handler: (p) => this._callEmailSend(p),
        });

        this._registerTool({
            name: 'gmail_create_draft',
            description: 'Crea un borrador en Gmail. REQUIERE CONFIRMACIÓN. Preferible a email_send.',
            service: 'google',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    to: { type: 'string' },
                    subject: { type: 'string' },
                    body: { type: 'string' },
                },
                required: ['to', 'subject', 'body'],
            },
            handler: (p) => this._callGmailCreateDraft(p),
        });

        this._registerTool({
            name: 'sheets_append_row',
            description: 'Añade una fila a Google Sheets. REQUIERE CONFIRMACIÓN.',
            service: 'google',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    spreadsheetId: { type: 'string' },
                    range: { type: 'string', description: 'ej: "Sheet1!A1"' },
                    values: { type: 'array', items: {} },
                },
                required: ['spreadsheetId', 'range', 'values'],
            },
            handler: (p) => this._callSheetsAppendRow(p),
        });

        this._registerTool({
            name: 'tasks_create',
            description: 'Crea una tarea en Google Tasks. REQUIERE CONFIRMACIÓN.',
            service: 'google',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string' },
                    due: { type: 'string', description: 'Fecha ISO opcional' },
                    notes: { type: 'string' },
                },
                required: ['title'],
            },
            handler: (p) => this._callTasksCreate(p),
        });

        this._registerTool({
            name: 'notion_create_page',
            description: 'Crea una página en Notion. REQUIERE CONFIRMACIÓN.',
            service: 'notion',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    database_id: { type: 'string' },
                    title: { type: 'string' },
                    content: { type: 'string' },
                },
                required: ['title'],
            },
            handler: (p) => this._callNotionCreate(p),
        });

        this._registerTool({
            name: 'notion_update_page',
            description: 'Actualiza propiedades de una página de Notion. REQUIERE CONFIRMACIÓN.',
            service: 'notion',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    page_id: { type: 'string' },
                    properties: { type: 'object' },
                },
                required: ['page_id', 'properties'],
            },
            handler: (p) => this._callNotionUpdate(p),
        });

        this._registerTool({
            name: 'notion_delete_page',
            description: 'Archiva una página de Notion. REQUIERE CONFIRMACIÓN.',
            service: 'notion',
            write: true,
            parameters: {
                type: 'object',
                properties: { page_id: { type: 'string' } },
                required: ['page_id'],
            },
            handler: (p) => this._callNotionDelete(p),
        });

        this._registerTool({
            name: 'slack_post_message',
            description: 'Envía mensaje a un canal Slack vía webhook. REQUIERE CONFIRMACIÓN.',
            service: 'slack',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    channel: { type: 'string', description: 'Canal o @usuario' },
                    text: { type: 'string' },
                },
                required: ['text'],
            },
            handler: (p) => this._callSlackPost(p),
        });

        this._registerTool({
            name: 'discord_send_message',
            description: 'Envía mensaje a un webhook de Discord. REQUIERE CONFIRMACIÓN.',
            service: 'discord',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    content: { type: 'string' },
                    username: { type: 'string' },
                },
                required: ['content'],
            },
            handler: (p) => this._callDiscordSend(p),
        });

        this._registerTool({
            name: 'telegram_send_message',
            description: 'Envía mensaje por Telegram bot. REQUIERE CONFIRMACIÓN.',
            service: 'telegram',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    chatId: { type: 'string' },
                    text: { type: 'string' },
                },
                required: ['chatId', 'text'],
            },
            handler: (p) => this._callTelegramSend(p),
        });

        this._registerTool({
            name: 'webhook_post',
            description: 'POST JSON a una URL (allowlist en WEBHOOK_ALLOWED_HOSTS). REQUIERE CONFIRMACIÓN.',
            service: 'local',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string' },
                    payload: { type: 'object' },
                },
                required: ['url'],
            },
            handler: (p) => this._callWebhookPost(p),
        });

        this._registerTool({
            name: 'todoist_create_task',
            description: 'Crea una tarea en Todoist. REQUIERE CONFIRMACIÓN.',
            service: 'todoist',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    content: { type: 'string' },
                    due_string: { type: 'string' },
                    priority: { type: 'number', description: '1-4' },
                },
                required: ['content'],
            },
            handler: (p) => this._callTodoistCreate(p),
        });

        this._registerTool({
            name: 'trello_create_card',
            description: 'Crea una tarjeta en Trello. REQUIERE CONFIRMACIÓN.',
            service: 'trello',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    listId: { type: 'string' },
                    name: { type: 'string' },
                    desc: { type: 'string' },
                },
                required: ['listId', 'name'],
            },
            handler: (p) => this._callTrelloCreate(p),
        });

        this._registerTool({
            name: 'obsidian_write_note',
            description: 'Escribe una nota en Obsidian (Local REST API plugin). REQUIERE CONFIRMACIÓN.',
            service: 'obsidian',
            write: true,
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string' },
                    content: { type: 'string' },
                    folder: { type: 'string' },
                },
                required: ['title', 'content'],
            },
            handler: (p) => this._callObsidianWrite(p),
        });
    }

    // ============================================================
    // API PÚBLICA
    // ============================================================

    getToolSchemas() {
        const out = [];
        for (const tool of this.tools.values()) {
            if (!this._isServiceConfigured(tool.service)) continue;
            if (this._isServiceCircuitOpen(tool.service)) continue;
            out.push({
                type: 'function',
                function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                },
            });
        }
        return out;
    }

    listAvailableTools() {
        const out = [];
        for (const tool of this.tools.values()) {
            out.push({
                name: tool.name,
                description: tool.description,
                service: tool.service,
                write: !!tool.write,
                trustTier: tool.trustTier || 'unknown',
                source: tool.source || tool.name,
                configured: this._isServiceConfigured(tool.service),
                circuitOpen: this._isServiceCircuitOpen(tool.service),
            });
        }
        return out;
    }

    _isServiceCircuitOpen(service) {
        const b = this.breakers.get(service);
        if (!b) return false;
        if (b.state !== 'open') return false;
        const resetMs = Number(tuning('apiControlCenter.circuitBreaker.resetTimeoutMs', 120000));
        return (Date.now() - b.openedAt) <= resetMs;
    }

    async execute(toolName, params = {}, options = {}) {
        if (!this._initialized) {
            return this._fail('APIControlCenter no inicializado', toolName, null, null);
        }

        const tool = this.tools.get(toolName);
        if (!tool) {
            return this._fail(`Tool desconocida: ${toolName}`, toolName, null, null);
        }

        if (!this._isServiceConfigured(tool.service)) {
            return this._enrichWithProvenance(
                this._fail(
                    `Servicio ${tool.service} no configurado (falta API key)`,
                    toolName,
                    tool.service,
                    tool
                ),
                tool
            );
        }

        const cleanParams = this._sanitizeParams(tool, params);

        if (tool.write && !options._confirmed) {
            const pending = this._createPendingAction(
                tool,
                cleanParams,
                options.sessionId || null
            );
            return this._enrichWithProvenance({
                ok: true,
                pending: true,
                actionId: pending.id,
                preview: pending.preview,
                tool: toolName,
                service: tool.service,
                latencyMs: 0,
                _untrusted: true,
            }, tool);
        }

        const ttl = tool.write
            ? 0
            : (Number(tuning(`apiControlCenter.cacheTtlMs.${toolName}`, 0)) || 0);
        const cacheKey = ttl > 0 ? this._cacheKey(toolName, cleanParams) : null;
        if (cacheKey && !options.skipCache) {
            const cached = this.cache.get(cacheKey);
            if (cached && cached.expiresAt > Date.now()) {
                this.metrics.cached++;
                return this._enrichWithProvenance({
                    ok: true,
                    data: cached.data,
                    cached: true,
                    tool: toolName,
                    service: tool.service,
                    latencyMs: 0,
                    _untrusted: true,
                }, tool);
            }
        }

        if (!this._checkRateLimit(tool.service)) {
            this.metrics.rateLimited++;
            return this._enrichWithProvenance({
                ok: false,
                error: `Rate limit alcanzado para ${tool.service}`,
                retryInMs: this._rateResetIn(tool.service),
                tool: toolName,
                service: tool.service,
                latencyMs: 0,
                _untrusted: true,
            }, tool);
        }

        if (!this._checkCircuit(tool.service)) {
            this.metrics.circuitOpen++;
            return this._enrichWithProvenance({
                ok: false,
                error: `Servicio ${tool.service} temporalmente bloqueado (circuit open)`,
                tool: toolName,
                service: tool.service,
                latencyMs: 0,
                _untrusted: true,
            }, tool);
        }

        const t0 = Date.now();
        let result;
        try {
            result = await this._withTimeout(
                Promise.resolve(tool.handler(cleanParams)),
                Number(tuning('apiControlCenter.defaultTimeoutMs', 12000))
            );
        } catch (err) {
            result = { ok: false, error: err.message || String(err) };
            if (err._status === 401 || err._status === 403 || err._status === 429) {
                const used = this._lastUsedKey.get(tool.service);
                if (used) this._markKeyExhausted(tool.service, used, 60000);
            }
        }
        const latencyMs = Date.now() - t0;

        if (!result || typeof result !== 'object') {
            result = { ok: false, error: 'handler devolvió resultado inválido' };
        }

        if (result.ok && result.data !== undefined) {
            result.data = this._truncateData(result.data, TOOL_RESULT_MAX_CHARS);
        }

        this._recordMetrics(tool, result, latencyMs);

        if (result.ok && cacheKey && ttl > 0) {
            this.cache.set(cacheKey, {
                data: result.data,
                expiresAt: Date.now() + ttl,
            });
            this._pruneCache();
        }

        this._recordHistory({
            tool: toolName,
            service: tool.service,
            trustTier: tool.trustTier,
            params: this._redactParams(toolName, cleanParams),
            ok: !!result.ok,
            latencyMs,
            at: Date.now(),
            error: result.error || null,
        });

        try {
            systemCore.dispatchEvent('api_tool_executed', {
                tool: toolName,
                service: tool.service,
                trustTier: tool.trustTier,
                ok: !!result.ok,
                latencyMs,
                at: Date.now(),
            });
        } catch (_) {}

        if (result.ok) {
            try {
                const ia = systemCore.internalAI;
                if (ia?.selfModel?.recordEvent) {
                    const hint = cleanParams.query || cleanParams.city || cleanParams.title || toolName;
                    ia.selfModel.recordEvent(
                        `usé ${toolName} para "${String(hint).substring(0, 60)}"`
                    );
                }
            } catch (_) {}
        }

        return this._enrichWithProvenance({
            ok: !!result.ok,
            data: result.data ?? null,
            error: result.error || null,
            tool: toolName,
            service: tool.service,
            latencyMs,
            _untrusted: true,
        }, tool);
    }

    _fail(error, tool, service, toolObj = null) {
        const base = {
            ok: false,
            error,
            tool: tool || 'unknown',
            service: service || 'unknown',
            latencyMs: 0,
            _untrusted: true,
        };
        if (toolObj) {
            return this._enrichWithProvenance(base, toolObj);
        }
        return base;
    }

    _recordMetrics(tool, result, latencyMs) {
        this.metrics.totalCalls++;
        this.metrics.totalLatencyMs += latencyMs;

        const toolStats = this.metrics.byTool[tool.name];
        if (toolStats) {
            toolStats.calls++;
            toolStats.latencyMs =
                (toolStats.latencyMs * (toolStats.calls - 1) + latencyMs) / toolStats.calls;
            if (result.ok) toolStats.success++;
            else toolStats.failed++;
        }

        const svcStats = this.metrics.byService[tool.service] || { calls: 0, failed: 0 };
        svcStats.calls++;
        if (result.ok) {
            this.metrics.successful++;
            this._recordBreakerSuccess(tool.service);
        } else {
            this.metrics.failed++;
            svcStats.failed++;
            this._recordBreakerFailure(tool.service);
        }
        this.metrics.byService[tool.service] = svcStats;
    }

    _sanitizeParams(tool, params) {
        const out = {};
        const props = tool.parameters?.properties || {};
        for (const [key, spec] of Object.entries(props)) {
            if (params && params[key] !== undefined && params[key] !== null) {
                out[key] = params[key];
            } else if (spec.default !== undefined) {
                out[key] = spec.default;
            }
        }
        return out;
    }

    _cacheKey(toolName, params) {
        return `${toolName}:${JSON.stringify(params)}`;
    }

    _pruneCache() {
        if (this.cache.size <= this._cacheMaxEntries) return;
        const now = Date.now();
        for (const [k, v] of this.cache) {
            if (v.expiresAt < now) this.cache.delete(k);
        }
        if (this.cache.size > this._cacheMaxEntries) {
            const sorted = [...this.cache.entries()].sort(
                (a, b) => a[1].expiresAt - b[1].expiresAt
            );
            const excess = sorted.length - this._cacheMaxEntries + 50;
            for (let i = 0; i < excess && i < sorted.length; i++) {
                this.cache.delete(sorted[i][0]);
            }
        }
    }

    _recordHistory(entry) {
        this.history.push(entry);
        const max = Number(tuning('apiControlCenter.historySize', 200)) || 200;
        if (this.history.length > max) {
            this.history.splice(0, this.history.length - max);
        }
    }

    _redactParams(toolName, params) {
        const redacted = { ...params };
        if (typeof redacted.body === 'string') {
            redacted.body = redacted.body.substring(0, 40) + '...';
        }
        if (typeof redacted.content === 'string') {
            redacted.content = redacted.content.substring(0, 40) + '...';
        }
        if (typeof redacted.text === 'string' && redacted.text.length > 40) {
            redacted.text = redacted.text.substring(0, 40) + '...';
        }
        if (typeof redacted.raw === 'string') {
            redacted.raw = '[redacted]';
        }
        return redacted;
    }

    _truncateData(data, maxChars) {
        if (data === null || data === undefined) return data;

        let serialized;
        try {
            serialized = JSON.stringify(data);
        } catch (_) {
            serialized = '';
        }
        if (serialized.length <= maxChars) return data;

        const clone = this._deepClone(data);
        let budget = maxChars;
        const seen = new Set();

        const walk = (node) => {
            if (budget <= 0) return;
            if (typeof node === 'string') return;
            if (!node || typeof node !== 'object') return;
            if (seen.has(node)) return;
            seen.add(node);

            if (Array.isArray(node)) {
                for (let i = 0; i < node.length; i++) {
                    if (typeof node[i] === 'string') {
                        const s = node[i];
                        if (s.length > budget) {
                            node[i] = s.substring(0, Math.max(0, budget)) + '…[truncated]';
                            budget = 0;
                        } else {
                            budget -= s.length;
                        }
                    } else {
                        walk(node[i]);
                    }
                }
            } else {
                for (const k of Object.keys(node)) {
                    if (typeof node[k] === 'string') {
                        const s = node[k];
                        if (s.length > budget) {
                            node[k] = s.substring(0, Math.max(0, budget)) + '…[truncated]';
                            budget = 0;
                        } else {
                            budget -= s.length;
                        }
                    } else {
                        walk(node[k]);
                    }
                }
            }
        };

        walk(clone);

        try {
            const recheck = JSON.stringify(clone);
            if (recheck.length <= maxChars * 1.5) return clone;
        } catch (_) {}

        return {
            _truncated: true,
            _original_size: serialized.length,
            content: serialized.substring(0, maxChars) + '…[truncated]',
        };
    }

    _deepClone(obj) {
        try {
            if (typeof structuredClone === 'function') return structuredClone(obj);
        } catch (_) {}
        try {
            return JSON.parse(JSON.stringify(obj));
        } catch (_) {
            return obj;
        }
    }

    _createPendingAction(tool, params, sessionId) {
        this._cleanupExpiredPending();

        this._actionCounter++;
        const rand = Math.random().toString(36).slice(2, 8);
        const id = `act_${Date.now().toString(36)}_${this._actionCounter}_${rand}`;

        const now = Date.now();
        const ttlMs = Number(tuning('apiControlCenter.pendingActionTtlMs', PENDING_ACTION_TTL_MS))
                     || PENDING_ACTION_TTL_MS;

        const action = {
            id,
            tool: tool.name,
            service: tool.service,
            trustTier: tool.trustTier,
            source: tool.source,
            params,
            sessionId: sessionId || null,
            preview: this._buildPreview(tool, params),
            createdAt: now,
            expiresAt: now + ttlMs,
        };

        this.pendingActions.set(id, action);
        this.metrics.pendingCreated++;

        try {
            systemCore.dispatchEvent('api_pending_action_created', {
                id,
                tool: tool.name,
                service: tool.service,
                sessionId: action.sessionId,
                at: now,
            });
        } catch (_) {}

        return action;
    }

    _buildPreview(tool, params) {
        const lines = [`Tool: ${tool.name}`];
        const redacted = this._redactParams(tool.name, params);

        const order = ['to', 'subject', 'summary', 'title', 'name', 'content',
                       'body', 'text', 'start', 'end', 'due', 'due_string',
                       'city', 'query', 'range', 'channel', 'chatId', 'url'];

        for (const k of order) {
            if (redacted[k] !== undefined) {
                let v = redacted[k];
                if (typeof v === 'string' && v.length > 120) v = v.substring(0, 120) + '…';
                lines.push(`${k}: ${v}`);
            }
        }

        for (const k of Object.keys(redacted)) {
            if (order.includes(k)) continue;
            let v = redacted[k];
            const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
            if (s.length > 80) v = s.substring(0, 80) + '…';
            lines.push(`${k}: ${v}`);
        }

        return lines.join('\n');
    }

    listPendingActions(sessionId = null) {
        this._cleanupExpiredPending();
        const out = [];
        const now = Date.now();
        for (const a of this.pendingActions.values()) {
            if (sessionId && a.sessionId && a.sessionId !== sessionId) continue;
            out.push({
                id: a.id,
                tool: a.tool,
                service: a.service,
                trustTier: a.trustTier,
                source: a.source,
                sessionId: a.sessionId,
                preview: a.preview,
                createdAt: a.createdAt,
                expiresAt: a.expiresAt,
                expiresInMs: Math.max(0, a.expiresAt - now),
            });
        }
        out.sort((x, y) => x.createdAt - y.createdAt);
        return out;
    }

    async confirmAction(actionId) {
        this._cleanupExpiredPending();
        const action = this.pendingActions.get(actionId);
        if (!action) {
            return { ok: false, error: 'pending_action_not_found' };
        }
        if (action.expiresAt <= Date.now()) {
            this.pendingActions.delete(actionId);
            this.metrics.pendingExpired++;
            return { ok: false, error: 'pending_action_expired' };
        }

        this.pendingActions.delete(actionId);
        this.metrics.pendingConfirmed++;

        try {
            systemCore.dispatchEvent('api_pending_action_confirmed', {
                id: actionId,
                tool: action.tool,
                at: Date.now(),
            });
        } catch (_) {}

        const result = await this.execute(
            action.tool,
            action.params,
            { sessionId: action.sessionId, _confirmed: true, skipCache: true }
        );
        return { ok: true, actionId, tool: action.tool, result };
    }

    rejectAction(actionId, reason = 'user_rejected') {
        this._cleanupExpiredPending();
        const action = this.pendingActions.get(actionId);
        if (!action) {
            return { ok: false, error: 'pending_action_not_found' };
        }
        this.pendingActions.delete(actionId);
        this.metrics.pendingRejected++;

        try {
            systemCore.dispatchEvent('api_pending_action_rejected', {
                id: actionId,
                tool: action.tool,
                reason: String(reason).substring(0, 200),
                at: Date.now(),
            });
        } catch (_) {}

        return { ok: true, actionId, tool: action.tool, reason };
    }

    _cleanupExpiredPending() {
        const now = Date.now();
        for (const [id, a] of this.pendingActions) {
            if (a.expiresAt <= now) {
                this.pendingActions.delete(id);
                this.metrics.pendingExpired++;
            }
        }
    }

    _checkRateLimit(service) {
        const now = Date.now();
        let entry = this.rate.get(service);
        if (!entry || now > entry.resetAt) {
            entry = { count: 0, resetAt: now + RATE_WINDOW_MS };
        }
        const limit = Number(tuning(`apiControlCenter.rateLimits.${service}`, 30)) || 30;
        if (entry.count >= limit) {
            this.rate.set(service, entry);
            return false;
        }
        entry.count++;
        this.rate.set(service, entry);
        return true;
    }

    _rateResetIn(service) {
        const entry = this.rate.get(service);
        return entry ? Math.max(0, entry.resetAt - Date.now()) : 0;
    }

    _checkCircuit(service) {
        const b = this.breakers.get(service);
        if (!b || b.state === 'closed') return true;
        if (b.state === 'open') {
            const resetMs = Number(tuning('apiControlCenter.circuitBreaker.resetTimeoutMs', 120000));
            if (Date.now() - b.openedAt > resetMs) {
                b.state = 'half-open';
                b.failures = 0;
                return true;
            }
            return false;
        }
        return true;
    }

    _recordBreakerSuccess(service) {
        const b = this.breakers.get(service);
        if (!b) return;
        b.failures = 0;
        b.state = 'closed';
    }

    _recordBreakerFailure(service) {
        const b = this.breakers.get(service) || { state: 'closed', failures: 0, openedAt: 0 };
        b.failures++;
        const threshold = Number(tuning('apiControlCenter.circuitBreaker.failuresBeforeOpen', 3));
        if (b.failures >= threshold) {
            b.state = 'open';
            b.openedAt = Date.now();
            systemCore.logSystem(`🔴 Circuit breaker ABIERTO: ${service}`, 'warning');
        }
        this.breakers.set(service, b);
    }

    get _lastUsedKey() {
        if (!this.__lastUsedKey) this.__lastUsedKey = new Map();
        return this.__lastUsedKey;
    }

    _trackKey(service, key) {
        if (key) this._lastUsedKey.set(service, key);
    }

    async _fetchJSON(url, opts = {}) {
        const timeoutMs = Number(tuning('apiControlCenter.defaultTimeoutMs', 12000));
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const r = await fetch(url, { ...opts, signal: ctrl.signal });
            if (!r.ok) {
                let body = '';
                try {
                    const txt = await r.text();
                    body = txt.substring(0, 300);
                } catch (_) {}
                const err = new Error(`HTTP ${r.status}${body ? ': ' + body : ''}`);
                err._status = r.status;
                throw err;
            }
            const ct = r.headers.get('content-type') || '';
            if (r.status === 204 || (!ct.includes('json') && !ct.includes('text'))) {
                return {};
            }
            try {
                return await r.json();
            } catch (_) {
                const txt = await r.text();
                return { _raw_text: txt };
            }
        } finally {
            clearTimeout(timer);
        }
    }

    async _fetchText(url, opts = {}) {
        const timeoutMs = Number(tuning('apiControlCenter.defaultTimeoutMs', 12000));
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const r = await fetch(url, { ...opts, signal: ctrl.signal });
            if (!r.ok) {
                const err = new Error(`HTTP ${r.status}`);
                err._status = r.status;
                throw err;
            }
            return await r.text();
        } finally {
            clearTimeout(timer);
        }
    }

    _withTimeout(promise, ms) {
        return Promise.race([
            promise,
            new Promise((_, rej) => {
                const t = setTimeout(() => rej(new Error(`timeout (${ms}ms)`)), ms);
                if (t.unref) t.unref();
            }),
        ]);
    }

    async _googleAccessToken() {
        if (this._googleToken && Date.now() < this._googleTokenExpiresAt - 300000) {
            return this._googleToken;
        }

        const clientId = process.env.GOOGLE_CLIENT_ID;
        const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
        const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;
        if (!clientId || !clientSecret || !refreshToken) {
            throw new Error('Google OAuth no configurado (faltan CLIENT_ID/SECRET/REFRESH_TOKEN)');
        }

        const body = new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
            grant_type: 'refresh_token',
        });

        const data = await this._fetchJSON('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
        });

        if (!data.access_token) {
            throw new Error('Google OAuth: no se obtuvo access_token');
        }

        this._googleToken = data.access_token;
        this._googleTokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;
        return this._googleToken;
    }

    async _googleAuthHeaders(extra = {}) {
        const token = await this._googleAccessToken();
        return { Authorization: `Bearer ${token}`, ...extra };
    }

    async _callGetCurrentTime({ timezone }) {
        const now = new Date();
        if (timezone && typeof timezone === 'string') {
            try {
                const fmt = new Intl.DateTimeFormat('es-ES', {
                    timeZone: timezone,
                    dateStyle: 'full',
                    timeStyle: 'long',
                });
                return {
                    ok: true,
                    data: { iso: now.toISOString(), localized: fmt.format(now), timezone },
                };
            } catch (_) {
                return { ok: false, error: `Zona horaria inválida: ${timezone}` };
            }
        }
        return {
            ok: true,
            data: {
                iso: now.toISOString(),
                localized: now.toLocaleString('es-ES'),
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'local',
            },
        };
    }

    async _callMathEval({ expression }) {
        if (!expression || typeof expression !== 'string') {
            return { ok: false, error: 'expression requerida' };
        }
        try {
            const result = this._safeMathEval(expression);
            if (!Number.isFinite(result)) {
                return { ok: false, error: 'Resultado no finito (¿división por cero?)' };
            }
            return { ok: true, data: { expression, result } };
        } catch (err) {
            return { ok: false, error: `Error evaluando: ${err.message}` };
        }
    }

    _safeMathEval(expr) {
        const s = String(expr).replace(/\s+/g, '');
        let pos = 0;
        const peek = () => s[pos];
        const eat = (c) => { if (s[pos] === c) { pos++; return true; } return false; };

        const parseNumber = () => {
            const start = pos;
            while (pos < s.length && /[0-9.]/.test(s[pos])) pos++;
            if (start === pos) throw new Error(`Número esperado en pos ${pos}`);
            const n = parseFloat(s.substring(start, pos));
            if (!Number.isFinite(n)) throw new Error(`Número inválido en pos ${start}`);
            return n;
        };

        const parsePrimary = () => {
            if (peek() === '(') {
                pos++;
                const v = parseExpr();
                if (!eat(')')) throw new Error(`Se esperaba ) en pos ${pos}`);
                return v;
            }
            if (peek() === '-') { pos++; return -parsePrimary(); }
            if (peek() === '+') { pos++; return parsePrimary(); }

            if (/[a-zA-Z_]/.test(peek() || '')) {
                const start = pos;
                while (pos < s.length && /[a-zA-Z0-9_]/.test(s[pos])) pos++;
                const name = s.substring(start, pos).toLowerCase();

                if (name === 'pi') return Math.PI;
                if (name === 'e') return Math.E;

                if (!eat('(')) throw new Error(`Se esperaba ( tras ${name}`);
                const args = [parseExpr()];
                while (eat(',')) args.push(parseExpr());
                if (!eat(')')) throw new Error(`Se esperaba ) tras ${name}`);

                const fns = {
                    sqrt: Math.sqrt, cbrt: Math.cbrt,
                    sin: Math.sin, cos: Math.cos, tan: Math.tan,
                    asin: Math.asin, acos: Math.acos, atan: Math.atan,
                    log: Math.log, log10: Math.log10, log2: Math.log2, ln: Math.log,
                    exp: Math.exp, pow: Math.pow,
                    abs: Math.abs, floor: Math.floor, ceil: Math.ceil, round: Math.round,
                    min: Math.min, max: Math.max,
                };
                const fn = fns[name];
                if (!fn) throw new Error(`Función desconocida: ${name}`);
                return fn(...args);
            }
            return parseNumber();
        };

        const parsePower = () => {
            let base = parsePrimary();
            while (peek() === '^' || (peek() === '*' && s[pos + 1] === '*')) {
                if (peek() === '^') pos++;
                else pos += 2;
                base = Math.pow(base, parsePrimary());
            }
            return base;
        };

        const parseTerm = () => {
            let v = parsePower();
            while (peek() === '*' || peek() === '/' || peek() === '%') {
                const op = s[pos++];
                const rhs = parsePower();
                if (op === '*') v *= rhs;
                else if (op === '/') {
                    if (rhs === 0) throw new Error('División por cero');
                    v /= rhs;
                } else {
                    if (rhs === 0) throw new Error('Módulo por cero');
                    v %= rhs;
                }
            }
            return v;
        };

        const parseExpr = () => {
            let v = parseTerm();
            while (peek() === '+' || peek() === '-') {
                const op = s[pos++];
                const rhs = parseTerm();
                if (op === '+') v += rhs;
                else v -= rhs;
            }
            return v;
        };

        const result = parseExpr();
        if (pos !== s.length) throw new Error(`Token inesperado en pos ${pos}: "${s[pos]}"`);
        return result;
    }

    async _callFetchUrl({ url, maxChars }) {
        if (!url || !/^https?:\/\//i.test(url)) {
            return { ok: false, error: 'URL inválida (debe ser http/https)' };
        }
        const cap = Math.min(
            Math.max(500, Number(maxChars) || TOOL_RESULT_MAX_CHARS),
            20000
        );

        try {
            const txt = await this._fetchText(`https://r.jina.ai/${url}`, {
                headers: { 'User-Agent': 'APIControlCenter/1.3' },
            });
            return {
                ok: true,
                data: {
                    url,
                    content: txt.substring(0, cap),
                    truncated: txt.length > cap,
                    source: 'jina',
                },
            };
        } catch (_) { /* fallback */ }

        try {
            const html = await this._fetchText(url, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (compatible; APIControlCenter/1.3)',
                    'Accept': 'text/html,application/xhtml+xml,text/plain',
                },
            });
            const text = this._stripHtml(html);
            return {
                ok: true,
                data: {
                    url,
                    content: text.substring(0, cap),
                    truncated: text.length > cap,
                    source: 'raw',
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    _stripCdata(s) {
        if (!s) return '';
        return String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
    }

    _stripHtml(s) {
        if (!s) return '';
        return String(s)
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/\s+/g, ' ')
            .trim();
    }

    async _callDnsLookup({ name, type = 'A' }) {
        if (!name || typeof name !== 'string') {
            return { ok: false, error: 'name requerido' };
        }
        const t = String(type).toUpperCase();
        const allowed = ['A', 'AAAA', 'MX', 'TXT', 'NS', 'CNAME', 'SOA', 'CAA'];
        if (!allowed.includes(t)) {
            return { ok: false, error: `Tipo no soportado: ${t}` };
        }
        const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${t}`;
        try {
            const data = await this._fetchJSON(url, {
                headers: { Accept: 'application/dns-json' },
            });
            return {
                ok: true,
                data: {
                    name,
                    type: t,
                    status: data.Status,
                    answers: (data.Answer || []).map(a => ({
                        name: a.name, type: a.type, TTL: a.TTL, data: a.data,
                    })),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callWhoisLookup({ domain }) {
        if (!domain || typeof domain !== 'string') {
            return { ok: false, error: 'domain requerido' };
        }
        const clean = domain.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
        try {
            const data = await this._fetchJSON(`https://rdap.org/domain/${encodeURIComponent(clean)}`);
            const events = Array.isArray(data.events) ? data.events : [];
            const getEvent = (action) => {
                const e = events.find(x => x.eventAction === action);
                return e ? e.eventDate : null;
            };
            const entities = Array.isArray(data.entities) ? data.entities : [];
            const registrar = entities.find(e => (e.roles || []).includes('registrar'));
            return {
                ok: true,
                data: {
                    domain: data.ldhName || clean,
                    status: data.status || [],
                    registered: getEvent('registration'),
                    expires: getEvent('expiration'),
                    lastChanged: getEvent('last changed'),
                    registrar: registrar?.vcardArray?.[1]?.find(v => v[0] === 'fn')?.[3] || null,
                    nameservers: (data.nameservers || []).map(n => n.ldhName),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callHttpHealthcheck({ url, method = 'HEAD' }) {
        if (!url || !/^https?:\/\//i.test(url)) {
            return { ok: false, error: 'URL inválida' };
        }
        const m = String(method).toUpperCase();
        if (!['HEAD', 'GET'].includes(m)) {
            return { ok: false, error: `Método no soportado: ${m}` };
        }
        const t0 = Date.now();
        try {
            const r = await fetch(url, {
                method: m,
                redirect: 'follow',
                signal: AbortSignal.timeout(10000),
            });
            return {
                ok: true,
                data: {
                    url,
                    status: r.status,
                    ok: r.ok,
                    latencyMs: Date.now() - t0,
                    headers: {
                        'content-type': r.headers.get('content-type'),
                        'content-length': r.headers.get('content-length'),
                        'server': r.headers.get('server'),
                        'cache-control': r.headers.get('cache-control'),
                    },
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callNpmSearch({ query, size = 5 }) {
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        const n = Math.max(1, Math.min(20, Number(size) || 5));
        const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=${n}`;
        try {
            const data = await this._fetchJSON(url);
            return {
                ok: true,
                data: {
                    query,
                    results: (data.objects || []).map(o => ({
                        name: o.package?.name,
                        version: o.package?.version,
                        description: o.package?.description,
                        url: o.package?.links?.npm,
                        weeklyDownloads: o.downloads?.weekly,
                    })),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callWikipediaSummary({ query, lang = 'es' }) {
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        const l = String(lang).toLowerCase().replace(/[^a-z-]/g, '');
        const title = encodeURIComponent(query.trim());
        try {
            const data = await this._fetchJSON(
                `https://${l}.wikipedia.org/api/rest_v1/page/summary/${title}`,
                { headers: { Accept: 'application/json' } }
            );
            return {
                ok: true,
                data: {
                    title: data.title,
                    extract: data.extract,
                    description: data.description || null,
                    url: data.content_urls?.desktop?.page || null,
                    thumbnail: data.thumbnail?.source || null,
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callDictionary({ word, lang = 'es' }) {
        if (!word || typeof word !== 'string') {
            return { ok: false, error: 'word requerida' };
        }
        const l = String(lang).toLowerCase() === 'es' ? 'es' : 'en';
        const url = `https://api.dictionaryapi.dev/api/v2/entries/${l}/${encodeURIComponent(word)}`;
        try {
            const data = await this._fetchJSON(url);
            if (!Array.isArray(data) || data.length === 0) {
                return { ok: false, error: 'Sin definiciones' };
            }
            const entry = data[0];
            return {
                ok: true,
                data: {
                    word: entry.word,
                    phonetic: entry.phonetic || null,
                    meanings: (entry.meanings || []).slice(0, 3).map(m => ({
                        partOfSpeech: m.partOfSpeech,
                        definitions: (m.definitions || []).slice(0, 3).map(d => d.definition),
                    })),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callExchangeRate({ from, to, amount = 1 }) {
        const f = String(from || '').toUpperCase();
        const t = String(to || '').toUpperCase();
        if (!f || !t) return { ok: false, error: 'from y to requeridos' };
        const amt = Number(amount) || 1;
        try {
            const data = await this._fetchJSON(
                `https://api.frankfurter.app/latest?from=${encodeURIComponent(f)}&to=${encodeURIComponent(t)}`
            );
            const rate = data.rates?.[t];
            if (!rate) {
                return { ok: false, error: `Sin tipo de cambio para ${f}→${t}` };
            }
            return {
                ok: true,
                data: {
                    date: data.date,
                    from: f, to: t,
                    rate,
                    amount: amt,
                    converted: Math.round(amt * rate * 100) / 100,
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callCryptoPrice({ ids, vs = 'eur' }) {
        const list = Array.isArray(ids) ? ids.filter(x => typeof x === 'string') : [];
        if (list.length === 0) {
            return { ok: false, error: 'ids requeridos (array de strings)' };
        }
        const v = String(vs || 'eur').toLowerCase();
        const url = `https://api.coingecko.com/api/v3/simple/price?ids=${list.map(encodeURIComponent).join(',')}&vs_currencies=${encodeURIComponent(v)}`;
        try {
            const data = await this._fetchJSON(url);
            const out = {};
            for (const id of list) {
                if (data[id]?.[v] !== undefined) {
                    out[id] = { [v]: data[id][v] };
                }
            }
            return { ok: true, data: { vs: v, prices: out } };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _resolveLatLon(input) {
        if (!input || typeof input !== 'string') {
            throw new Error('Ubicación vacía');
        }
        const coords = input.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
        if (coords) {
            return { lat: parseFloat(coords[1]), lon: parseFloat(coords[2]) };
        }
        const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(input)}`;
        const data = await this._fetchJSON(url, {
            headers: { 'User-Agent': 'APIControlCenter/1.3 (personal assistant)' },
        });
        if (!Array.isArray(data) || data.length === 0) {
            throw new Error(`No se encontró: ${input}`);
        }
        return { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon), display: data[0].display_name };
    }

    async _callMapsGeocode({ address }) {
        if (!address) return { ok: false, error: 'address requerida' };
        try {
            const r = await this._resolveLatLon(address);
            return {
                ok: true,
                data: {
                    input: address,
                    lat: r.lat, lon: r.lon,
                    display_name: r.display || null,
                    osm_url: `https://www.openstreetmap.org/?mlat=${r.lat}&mlon=${r.lon}#map=15/${r.lat}/${r.lon}`,
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callMapsRoute({ from, to, mode = 'driving' }) {
        if (!from || !to) return { ok: false, error: 'from y to requeridos' };
        const m = ['driving', 'walking', 'cycling'].includes(mode) ? mode : 'driving';
        try {
            const [a, b] = await Promise.all([this._resolveLatLon(from), this._resolveLatLon(to)]);
            const url = `https://router.project-osrm.org/route/v1/${m}/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false&steps=false`;
            const data = await this._fetchJSON(url);
            if (!data.routes || data.routes.length === 0) {
                return { ok: false, error: 'Sin ruta disponible' };
            }
            const r = data.routes[0];
            return {
                ok: true,
                data: {
                    mode: m,
                    from: { input: from, lat: a.lat, lon: a.lon, display: a.display },
                    to: { input: to, lat: b.lat, lon: b.lon, display: b.display },
                    distance_km: Math.round((r.distance / 1000) * 10) / 10,
                    duration_min: Math.round((r.duration / 60) * 10) / 10,
                    osrm_url: `https://www.openstreetmap.org/directions?engine=fossgis_osrm_${m}&route=${a.lat}%2C${a.lon}%3B${b.lat}%2C${b.lon}`,
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callHackerNewsTop({ type = 'top', limit = 10 }) {
        const t = ['top', 'new', 'best'].includes(type) ? type : 'top';
        const n = Math.max(1, Math.min(30, Number(limit) || 10));
        try {
            const ids = await this._fetchJSON(`https://hacker-news.firebaseio.com/v0/${t}stories.json`);
            if (!Array.isArray(ids)) return { ok: false, error: 'Respuesta inválida de HN' };
            const topIds = ids.slice(0, n);
            const items = await Promise.all(
                topIds.map(id =>
                    this._fetchJSON(`https://hacker-news.firebaseio.com/v0/item/${id}.json`)
                        .catch(() => null)
                )
            );
            return {
                ok: true,
                data: {
                    type: t,
                    items: items.filter(Boolean).map(it => ({
                        id: it.id,
                        title: it.title,
                        url: it.url || `https://news.ycombinator.com/item?id=${it.id}`,
                        score: it.score,
                        by: it.by,
                        comments: it.descendants,
                        time: new Date(it.time * 1000).toISOString(),
                    })),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callRssFetch({ url, limit = 10 }) {
        if (!url || !/^https?:\/\//i.test(url)) {
            return { ok: false, error: 'URL inválida' };
        }
        const n = Math.max(1, Math.min(50, Number(limit) || 10));
        try {
            const xml = await this._fetchText(url, {
                headers: {
                    'User-Agent': 'APIControlCenter/1.3 (RSS reader)',
                    'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
                },
            });

            const items = [];
            const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
            let m;
            while ((m = itemRe.exec(xml)) !== null && items.length < n) {
                items.push(this._parseRssBlock(m[1]));
            }
            if (items.length === 0) {
                const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
                while ((m = entryRe.exec(xml)) !== null && items.length < n) {
                    items.push(this._parseRssBlock(m[1]));
                }
            }

            const titleMatch = xml.match(/<channel\b[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>/i)
                            || xml.match(/<feed\b[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>/i);
            return {
                ok: true,
                data: {
                    feed_title: titleMatch ? this._stripCdata(titleMatch[1]) : null,
                    url,
                    items,
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    _parseRssBlock(block) {
        const get = (tag) => {
            const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
            const m = block.match(re);
            return m ? this._stripCdata(m[1]) : '';
        };
        const linkAttr = block.match(/<link\b[^>]*href="([^"]+)"/i);
        const link = linkAttr ? linkAttr[1] : get('link');
        const rawSummary = get('description') || get('summary') || get('content');
        return {
            title: this._stripHtml(get('title')),
            link,
            published: get('pubDate') || get('published') || get('updated') || null,
            summary: this._stripHtml(rawSummary).substring(0, 300),
        };
    }

    async _callSerper({ query, num_results = 5 }) {
        if (!query || typeof query !== 'string' || query.trim().length === 0) {
            return { ok: false, error: 'query requerida' };
        }
        const key = this._getKey('serper');
        if (!key) return { ok: false, error: 'SERPER_API_KEY no configurada' };
        this._trackKey('serper', key);

        const num = Math.max(1, Math.min(10, Number(num_results) || 5));
        const data = await this._fetchJSON('https://google.serper.dev/search', {
            method: 'POST',
            headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ q: query.trim(), num, hl: 'es' }),
        });

        const organic = Array.isArray(data.organic) ? data.organic : [];
        const ab = data.answerBox || {};
        const kg = data.knowledgeGraph || {};

        return {
            ok: true,
            data: {
                query: query.trim(),
                answer_box: ab.snippet || ab.answer || (kg.description ? kg.description : null),
                knowledge_graph: kg.title ? { title: kg.title, type: kg.type } : null,
                results: organic.slice(0, num).map(r => ({
                    title: r.title || '',
                    url: r.link || '',
                    snippet: r.snippet || '',
                })),
            },
        };
    }

    async _callNewsAPI({ query, country = 'es', category, limit = 5 }) {
        const key = this._getKey('newsapi');
        if (!key) return { ok: false, error: 'NEWSAPI_API_KEY no configurada' };
        this._trackKey('newsapi', key);

        const pageSize = Math.max(1, Math.min(20, Number(limit) || 5));
        let url, label;

        if (query && typeof query === 'string' && query.trim().length > 0) {
            const p = new URLSearchParams({
                apiKey: key, pageSize: String(pageSize),
                q: query.trim(), sortBy: 'publishedAt', language: 'es',
            });
            url = `https://newsapi.org/v2/everything?${p}`;
            label = query.trim();
        } else {
            const p = new URLSearchParams({ apiKey: key, pageSize: String(pageSize) });
            if (country) p.set('country', String(country).toLowerCase());
            if (category) p.set('category', String(category));
            url = `https://newsapi.org/v2/top-headlines?${p}`;
            label = category || country || 'general';
        }

        const data = await this._fetchJSON(url);
        if (data.status !== 'ok') {
            return { ok: false, error: data.message || 'NewsAPI error' };
        }
        return {
            ok: true,
            data: {
                query: label,
                total_results: data.totalResults || 0,
                articles: (data.articles || []).slice(0, pageSize).map(a => ({
                    title: a.title || '',
                    source: a.source?.name || '',
                    url: a.url || '',
                    published: a.publishedAt || null,
                    summary: (a.description || '').substring(0, 300),
                })),
            },
        };
    }

    async _callWeather({ city }) {
        if (!city || typeof city !== 'string' || city.trim().length === 0) {
            return { ok: false, error: 'city requerida' };
        }
        const key = this._getKey('openweather');
        if (!key) return { ok: false, error: 'OPENWEATHER_API_KEY no configurada' };
        this._trackKey('openweather', key);

        const units = process.env.OPENWEATHER_UNITS || 'metric';
        const lang = process.env.OPENWEATHER_LANG || 'es';
        const url = `https://api.openweathermap.org/data/2.5/weather` +
                    `?q=${encodeURIComponent(city.trim())}&appid=${key}` +
                    `&units=${units}&lang=${lang}`;

        const data = await this._fetchJSON(url);
        return {
            ok: true,
            data: {
                city: data.name || city,
                country: data.sys?.country || '',
                temperature: data.main?.temp ?? null,
                feels_like: data.main?.feels_like ?? null,
                humidity: data.main?.humidity ?? null,
                description: data.weather?.[0]?.description || '',
                icon: data.weather?.[0]?.icon || null,
                wind_speed: data.wind?.speed ?? null,
                units,
            },
        };
    }

    async _callMapboxReverse({ lat, lng, language = 'es' }) {
        if (typeof lat !== 'number' || typeof lng !== 'number') {
            return { ok: false, error: 'lat y lng numéricos requeridos' };
        }
        if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
            return { ok: false, error: 'coordenadas fuera de rango' };
        }
        const key = this._getKey('mapbox');
        if (!key) return { ok: false, error: 'MAPBOX_API_KEY no configurada' };
        this._trackKey('mapbox', key);

        // FIX V1.3.1: se incluyen "address" y "poi" para que Mapbox devuelva la calle exacta.
        const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/` +
                    `${lng},${lat}.json?access_token=${encodeURIComponent(key)}` +
                    `&language=${encodeURIComponent(language)}` +
                    `&types=address,poi,place,locality,region,country` +
                    `&limit=1`;

        try {
            const data = await this._fetchJSON(url);

            const feature = Array.isArray(data.features) ? data.features[0] : null;
            if (!feature) {
                return { ok: false, error: 'sin resultados' };
            }

            let place = null;
            let city = null;
            let region = null;
            let country = null;
            let countryCode = null;

            if (Array.isArray(feature.context)) {
                for (const ctx of feature.context) {
                    const id = String(ctx.id || '');
                    if (id.startsWith('place.')) { place = ctx.text; city = ctx.text; }
                    else if (id.startsWith('locality.')) { if (!city) city = ctx.text; }
                    else if (id.startsWith('region.')) { region = ctx.text; }
                    else if (id.startsWith('country.')) {
                        country = ctx.text;
                        countryCode = ctx.short_code || null;
                    }
                }
            }

            if (feature.place_type?.includes('place')) {
                place = feature.text;
                city = feature.text;
            } else if (feature.place_type?.includes('locality')) {
                if (!city) city = feature.text;
            }

            // Construir la dirección exacta si es una calle o POI
            let address = null;
            const isAddressOrPoi = feature.place_type?.some(t => ['address', 'poi'].includes(t));
            
            if (isAddressOrPoi) {
                // feature.address es el número de la casa (ej: "123")
                // feature.text es el nombre de la calle (ej: "Main Street")
                address = feature.address ? `${feature.text} ${feature.address}` : feature.text;
            } else if (feature.place_name) {
                // Fallback: usar la primera parte del place_name (antes de la primera coma)
                address = feature.place_name.split(',')[0].trim();
            }

            return {
                ok: true,
                data: {
                    lat,
                    lng,
                    place: place || null,
                    city: city || null,
                    region: region || null,
                    country: country || null,
                    country_code: countryCode,
                    place_name: feature.place_name || null,
                    address: address, // <-- AÑADIDO: La dirección exacta
                    timezone: data.timezone || null,
                    mapbox_id: feature.id || null,
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callMapboxGeocode({ query, language = 'es', limit = 1 }) {
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        const key = this._getKey('mapbox');
        if (!key) return { ok: false, error: 'MAPBOX_API_KEY no configurada' };
        this._trackKey('mapbox', key);

        const n = Math.max(1, Math.min(10, Number(limit) || 1));
        const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/` +
                    `${encodeURIComponent(query)}.json?access_token=${encodeURIComponent(key)}` +
                    `&language=${encodeURIComponent(language)}` +
                    `&limit=${n}`;

        try {
            const data = await this._fetchJSON(url);
            const results = (data.features || []).map(f => {
                const [fLng, fLat] = Array.isArray(f.center) ? f.center : [null, null];
                let country = null, countryCode = null, region = null;
                if (Array.isArray(f.context)) {
                    for (const ctx of f.context) {
                        const id = String(ctx.id || '');
                        if (id.startsWith('region.')) region = ctx.text;
                        else if (id.startsWith('country.')) {
                            country = ctx.text;
                            countryCode = ctx.short_code || null;
                        }
                    }
                }
                return {
                    name: f.text,
                    place_name: f.place_name,
                    lat: fLat,
                    lng: fLng,
                    type: Array.isArray(f.place_type) ? f.place_type[0] : null,
                    region,
                    country,
                    country_code: countryCode,
                };
            });
            return { ok: true, data: { query, results } };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callMapboxNearby({ lat, lng, query, limit = 5, radius_km = 5, language = 'es' }) {
        if (typeof lat !== 'number' || typeof lng !== 'number') {
            return { ok: false, error: 'lat y lng numéricos requeridos' };
        }
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        const key = this._getKey('mapbox');
        if (!key) return { ok: false, error: 'MAPBOX_API_KEY no configurada' };
        this._trackKey('mapbox', key);

        const n = Math.max(1, Math.min(10, Number(limit) || 5));
        const radiusM = Math.max(100, Math.min(50000, (Number(radius_km) || 5) * 1000));

        const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/` +
                    `${encodeURIComponent(query)}.json?access_token=${encodeURIComponent(key)}` +
                    `&language=${encodeURIComponent(language)}` +
                    `&proximity=${lng},${lat}` +
                    `&types=poi` +
                    `&limit=${n}`;

        try {
            const data = await this._fetchJSON(url);
            const places = (data.features || []).map(f => {
                const [fLng, fLat] = Array.isArray(f.center) ? f.center : [null, null];
                let distanceKm = null;
                if (typeof fLat === 'number' && typeof fLng === 'number') {
                    const R = 6371;
                    const dLat = (fLat - lat) * Math.PI / 180;
                    const dLng = (fLng - lng) * Math.PI / 180;
                    const a = Math.sin(dLat / 2) ** 2 +
                              Math.cos(lat * Math.PI / 180) * Math.cos(fLat * Math.PI / 180) *
                              Math.sin(dLng / 2) ** 2;
                    distanceKm = +(2 * R * Math.asin(Math.sqrt(a))).toFixed(2);
                }
                return {
                    name: f.text,
                    address: f.properties?.address || f.place_name,
                    lat: fLat,
                    lng: fLng,
                    distance_km: distanceKm,
                    category: Array.isArray(f.properties?.category) ? f.properties.category : null,
                };
            }).filter(p => p.distance_km === null || p.distance_km <= radius_km);

            return {
                ok: true,
                data: {
                    query,
                    center: { lat, lng },
                    radius_km,
                    places,
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    _githubHeaders() {
        const key = this._getKey('github');
        const h = {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'APIControlCenter/1.3',
        };
        if (key) {
            this._trackKey('github', key);
            h.Authorization = `Bearer ${key}`;
        }
        return h;
    }

    async _callGithubSearch({ query, language, sort = 'stars', limit = 5 }) {
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        let q = query.trim();
        if (language) q += ` language:${language}`;
        const n = Math.max(1, Math.min(30, Number(limit) || 5));
        const s = ['stars', 'forks', 'updated'].includes(sort) ? sort : 'stars';
        const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=${s}&order=desc&per_page=${n}`;
        try {
            const data = await this._fetchJSON(url, { headers: this._githubHeaders() });
            return {
                ok: true,
                data: {
                    total_count: data.total_count,
                    items: (data.items || []).map(r => ({
                        name: r.full_name,
                        description: r.description,
                        stars: r.stargazers_count,
                        language: r.language,
                        url: r.html_url,
                        updated: r.updated_at,
                    })),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callGithubRepoInfo({ repo }) {
        if (!repo || typeof repo !== 'string' || !repo.includes('/')) {
            return { ok: false, error: 'repo requerido (formato "owner/name")' };
        }
        try {
            const data = await this._fetchJSON(
                `https://api.github.com/repos/${repo}`,
                { headers: this._githubHeaders() }
            );
            return {
                ok: true,
                data: {
                    full_name: data.full_name,
                    description: data.description,
                    stars: data.stargazers_count,
                    forks: data.forks_count,
                    open_issues: data.open_issues_count,
                    language: data.language,
                    license: data.license?.spdx_id || null,
                    url: data.html_url,
                    topics: data.topics || [],
                    default_branch: data.default_branch,
                    created: data.created_at,
                    pushed: data.pushed_at,
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callYoutubeSearch({ query, limit = 5 }) {
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        const key = this._getKey('youtube');
        if (!key) return { ok: false, error: 'YOUTUBE_API_KEY no configurada' };
        this._trackKey('youtube', key);

        const n = Math.max(1, Math.min(25, Number(limit) || 5));
        const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video` +
                    `&q=${encodeURIComponent(query)}&maxResults=${n}&key=${key}`;
        try {
            const data = await this._fetchJSON(url);
            return {
                ok: true,
                data: {
                    query,
                    results: (data.items || []).map(it => ({
                        videoId: it.id?.videoId,
                        title: it.snippet?.title,
                        channel: it.snippet?.channelTitle,
                        published: it.snippet?.publishedAt,
                        url: it.id?.videoId ? `https://youtu.be/${it.id.videoId}` : null,
                        thumbnail: it.snippet?.thumbnails?.medium?.url || null,
                    })),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callYoutubeTranscript({ videoId, lang = 'es' }) {
        if (!videoId || typeof videoId !== 'string') {
            return { ok: false, error: 'videoId requerido' };
        }
        try {
            const mod = await import('youtube-transcript').catch(() => null);
            if (mod && typeof mod.YoutubeTranscript?.fetchTranscript === 'function') {
                const parts = await mod.YoutubeTranscript.fetchTranscript(videoId, { lang });
                const text = parts.map(p => p.text).join(' ').replace(/\s+/g, ' ').trim();
                return {
                    ok: true,
                    data: { videoId, lang, chars: text.length, transcript: text },
                };
            }
        } catch (err) {
            return { ok: false, error: `No se pudo obtener la transcripción: ${err.message}` };
        }
        return {
            ok: false,
            error:
                'youtube_transcript no disponible. Instala "youtube-transcript" en el proyecto ' +
                'o usa fetch_url con un servicio de transcripción.',
        };
    }

    async _callRedditSearch({ query, subreddit, sort = 'relevance', limit = 5 }) {
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        const n = Math.max(1, Math.min(25, Number(limit) || 5));
        const s = ['relevance', 'hot', 'top', 'new'].includes(sort) ? sort : 'relevance';
        const base = subreddit
            ? `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/search.json`
            : 'https://www.reddit.com/search.json';
        const url = `${base}?q=${encodeURIComponent(query)}&sort=${s}&limit=${n}`;
        try {
            const data = await this._fetchJSON(url, {
                headers: { 'User-Agent': 'APIControlCenter/1.3 (assistant)' },
            });
            const children = data?.data?.children || [];
            return {
                ok: true,
                data: {
                    query,
                    subreddit: subreddit || null,
                    results: children.map(c => {
                        const p = c.data || {};
                        return {
                            title: p.title,
                            subreddit: p.subreddit,
                            author: p.author,
                            score: p.score,
                            numComments: p.num_comments,
                            url: p.permalink ? `https://reddit.com${p.permalink}` : p.url,
                            created: p.created_utc ? new Date(p.created_utc * 1000).toISOString() : null,
                            selftext: (p.selftext || '').substring(0, 300),
                        };
                    }),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callStackexchangeSearch({ query, site = 'stackoverflow', tagged, limit = 5 }) {
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        const n = Math.max(1, Math.min(25, Number(limit) || 5));
        let url = `https://api.stackexchange.com/2.3/search/advanced` +
                  `?order=desc&sort=relevance&site=${encodeURIComponent(site)}` +
                  `&pagesize=${n}&q=${encodeURIComponent(query)}`;
        if (tagged) url += `&tagged=${encodeURIComponent(tagged)}`;
        try {
            const data = await this._fetchJSON(url);
            return {
                ok: true,
                data: {
                    query,
                    site,
                    items: (data.items || []).map(it => ({
                        title: this._stripHtml(it.title),
                        score: it.score,
                        answers: it.answer_count,
                        is_answered: it.is_answered,
                        url: it.link,
                        tags: it.tags,
                        last_activity: it.last_activity_date
                            ? new Date(it.last_activity_date * 1000).toISOString()
                            : null,
                    })),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callTranslate({ text, target, source }) {
        if (!text || typeof text !== 'string') {
            return { ok: false, error: 'text requerido' };
        }
        if (!target || typeof target !== 'string') {
            return { ok: false, error: 'target requerido' };
        }
        const t = String(target).toLowerCase();
        const s = source ? String(source).toLowerCase() : 'auto';
        const url = `https://api.mymemory.translated.net/get` +
                    `?q=${encodeURIComponent(text.substring(0, 500))}` +
                    `&langpair=${encodeURIComponent(s)}|${encodeURIComponent(t)}`;
        try {
            const data = await this._fetchJSON(url);
            if (data.responseStatus !== 200) {
                return { ok: false, error: data.responseDetails || 'MyMemory error' };
            }
            return {
                ok: true,
                data: {
                    source: s, target: t,
                    original: text.substring(0, 500),
                    translated: data.responseData?.translatedText || '',
                    match: data.responseData?.match ?? null,
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callUnsplashSearch({ query, orientation, limit = 5 }) {
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        const key = this._getKey('unsplash');
        if (!key) return { ok: false, error: 'UNSPLASH_ACCESS_KEY no configurada' };
        this._trackKey('unsplash', key);

        const n = Math.max(1, Math.min(30, Number(limit) || 5));
        let url = `https://api.unsplash.com/search/photos` +
                  `?query=${encodeURIComponent(query)}&per_page=${n}`;
        if (orientation && ['landscape', 'portrait', 'squarish'].includes(orientation)) {
            url += `&orientation=${orientation}`;
        }
        try {
            const data = await this._fetchJSON(url, {
                headers: {
                    Authorization: `Client-ID ${key}`,
                    'Accept-Version': 'v1',
                },
            });
            return {
                ok: true,
                data: {
                    query,
                    results: (data.results || []).map(p => ({
                        id: p.id,
                        description: p.description || p.alt_description,
                        url_regular: p.urls?.regular,
                        url_small: p.urls?.small,
                        author: p.user?.name,
                        link: p.links?.html,
                    })),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callHibpCheck({ email }) {
        if (!email || typeof email !== 'string') {
            return { ok: false, error: 'email requerido' };
        }
        const key = this._getKey('hibp');
        if (!key) return { ok: false, error: 'HIBP_API_KEY no configurada' };
        this._trackKey('hibp', key);

        const url = `https://haveibeenpwned.com/api/v3/breachedaccount/${encodeURIComponent(email)}?truncateResponse=false`;
        try {
            const r = await fetch(url, {
                headers: {
                    'hibp-api-key': key,
                    'user-agent': 'APIControlCenter/1.3',
                },
                signal: AbortSignal.timeout(10000),
            });
            if (r.status === 404) {
                return { ok: true, data: { email, breached: false, breaches: [] } };
            }
            if (!r.ok) {
                return { ok: false, error: `HIBP HTTP ${r.status}` };
            }
            const data = await r.json();
            return {
                ok: true,
                data: {
                    email,
                    breached: Array.isArray(data) && data.length > 0,
                    breaches: (Array.isArray(data) ? data : []).map(b => ({
                        name: b.Name,
                        domain: b.Domain,
                        date: b.BreachDate,
                        pwnCount: b.PwnCount,
                        dataClasses: b.DataClasses,
                    })),
                },
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _callCalendarList({ timeMin, timeMax, maxResults = 10 }) {
        const cal = process.env.GOOGLE_CALENDAR_ID || 'primary';
        const tmin = timeMin || new Date().toISOString();
        const tmax = timeMax || new Date(Date.now() + 7 * 86400000).toISOString();
        const max = Math.max(1, Math.min(100, Number(maxResults) || 10));

        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal)}/events` +
                    `?timeMin=${encodeURIComponent(tmin)}&timeMax=${encodeURIComponent(tmax)}` +
                    `&maxResults=${max}&singleEvents=true&orderBy=startTime`;

        const headers = await this._googleAuthHeaders();
        const data = await this._fetchJSON(url, { headers });
        return {
            ok: true,
            data: {
                range: { from: tmin, to: tmax },
                events: (data.items || []).map(e => ({
                    id: e.id,
                    summary: e.summary || '(sin título)',
                    start: e.start?.dateTime || e.start?.date || null,
                    end: e.end?.dateTime || e.end?.date || null,
                    description: (e.description || '').substring(0, 300),
                    location: e.location || null,
                    attendees: (e.attendees || []).map(a => a.email).filter(Boolean),
                })),
            },
        };
    }

    async _callGmailListInbox({ query, maxResults = 10 }) {
        const n = Math.max(1, Math.min(50, Number(maxResults) || 10));
        let q = 'in:inbox';
        if (query && typeof query === 'string') q = query.trim();
        const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages` +
                    `?q=${encodeURIComponent(q)}&maxResults=${n}`;
        const headers = await this._googleAuthHeaders();
        const listData = await this._fetchJSON(url, { headers });

        const ids = (listData.messages || []).map(m => m.id).filter(Boolean);
        const details = await Promise.all(ids.map(id =>
            this._fetchGmailMetadata(id, headers).catch(() => null)
        ));

        return {
            ok: true,
            data: {
                query: q,
                total_estimate: listData.resultSizeEstimate || ids.length,
                messages: details.filter(Boolean),
            },
        };
    }

    async _callGmailSearch({ from, subject, after, before, hasAttachment, maxResults = 10 }) {
        const parts = [];
        if (from) parts.push(`from:(${from})`);
        if (subject) parts.push(`subject:(${subject})`);
        if (after) parts.push(`after:${after}`);
        if (before) parts.push(`before:${before}`);
        if (hasAttachment) parts.push('has:attachment');
        const q = parts.join(' ') || 'in:inbox';
        return this._callGmailListInbox({ query: q, maxResults });
    }

    async _fetchGmailMetadata(id, headers) {
        const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}` +
                    `?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`;
        const data = await this._fetchJSON(url, { headers });
        const h = (data.payload?.headers || []).reduce((acc, x) => {
            acc[x.name?.toLowerCase()] = x.value;
            return acc;
        }, {});
        return {
            id,
            threadId: data.threadId,
            snippet: data.snippet || '',
            from: h.from || null,
            to: h.to || null,
            subject: h.subject || '(sin asunto)',
            date: h.date || null,
            labelIds: data.labelIds || [],
            unread: (data.labelIds || []).includes('UNREAD'),
        };
    }

    async _callGmailReadMessage({ id }) {
        if (!id || typeof id !== 'string') {
            return { ok: false, error: 'id requerido' };
        }
        const headers = await this._googleAuthHeaders();
        const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`;
        const data = await this._fetchJSON(url, { headers });
        const h = (data.payload?.headers || []).reduce((acc, x) => {
            acc[x.name?.toLowerCase()] = x.value;
            return acc;
        }, {});
        const body = this._extractGmailBody(data.payload);
        return {
            ok: true,
            data: {
                id,
                threadId: data.threadId,
                from: h.from || null,
                to: h.to || null,
                subject: h.subject || '(sin asunto)',
                date: h.date || null,
                body: body.substring(0, TOOL_RESULT_MAX_CHARS),
                truncated: body.length > TOOL_RESULT_MAX_CHARS,
            },
        };
    }

    _extractGmailBody(payload) {
        if (!payload) return '';
        const findPart = (p, want) => {
            if (!p) return null;
            if (p.mimeType === want && p.body?.data) return p;
            for (const child of (p.parts || [])) {
                const r = findPart(child, want);
                if (r) return r;
            }
            return null;
        };
        const plain = findPart(payload, 'text/plain');
        const html = findPart(payload, 'text/html');
        if (plain) return this._decodeBase64Url(plain.body.data);
        if (html) return this._stripHtml(this._decodeBase64Url(html.body.data));
        if (payload.body?.data) return this._decodeBase64Url(payload.body.data);
        return '';
    }

    _decodeBase64Url(b64) {
        if (!b64) return '';
        try {
            const s = b64.replace(/-/g, '+').replace(/_/g, '/');
            return Buffer.from(s, 'base64').toString('utf8');
        } catch (_) {
            return '';
        }
    }

    async _callDriveListFiles({ query, folderId, mimeType, limit = 10 }) {
        const n = Math.max(1, Math.min(50, Number(limit) || 10));
        const parts = [];
        if (query) parts.push(query);
        if (folderId) parts.push(`'${folderId}' in parents`);
        if (mimeType) parts.push(`mimeType='${mimeType}'`);
        parts.push('trashed=false');
        const q = parts.join(' and ');

        const url = `https://www.googleapis.com/drive/v3/files` +
                    `?q=${encodeURIComponent(q)}&pageSize=${n}` +
                    `&fields=files(id,name,mimeType,modifiedTime,size,webViewLink,parents)`;
        const headers = await this._googleAuthHeaders();
        const data = await this._fetchJSON(url, { headers });
        return {
            ok: true,
            data: {
                query: q,
                files: (data.files || []).map(f => ({
                    id: f.id,
                    name: f.name,
                    mimeType: f.mimeType,
                    modified: f.modifiedTime,
                    size: f.size ? Number(f.size) : null,
                    url: f.webViewLink,
                })),
            },
        };
    }

    async _callDriveReadFile({ fileId, maxChars = 4000 }) {
        if (!fileId || typeof fileId !== 'string') {
            return { ok: false, error: 'fileId requerido' };
        }
        const cap = Math.min(Math.max(500, Number(maxChars) || 4000), 20000);
        const headers = await this._googleAuthHeaders();

        const meta = await this._fetchJSON(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size`,
            { headers }
        );
        const mime = meta.mimeType || '';
        let exportUrl = null;

        if (mime === 'application/vnd.google-apps.document') {
            exportUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=text/plain`;
        } else if (mime === 'application/vnd.google-apps.spreadsheet') {
            exportUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=text/csv`;
        } else if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml') {
            exportUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
        } else {
            return {
                ok: false,
                error: `Tipo no soportado para lectura directa: ${mime}. Descárgalo manualmente.`,
            };
        }

        const txt = await this._fetchText(exportUrl, { headers });
        const text = txt;
        return {
            ok: true,
            data: {
                id: fileId,
                name: meta.name,
                mimeType: mime,
                content: text.substring(0, cap),
                truncated: text.length > cap,
            },
        };
    }

    async _callSheetsReadRange({ spreadsheetId, range }) {
        if (!spreadsheetId || !range) {
            return { ok: false, error: 'spreadsheetId y range requeridos' };
        }
        const url = `https://sheets.googleapis.com/v4/spreadsheets/` +
                    `${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
        const headers = await this._googleAuthHeaders();
        const data = await this._fetchJSON(url, { headers });
        return {
            ok: true,
            data: {
                range: data.range,
                values: data.values || [],
                rowCount: (data.values || []).length,
            },
        };
    }

    async _callTasksList({ showCompleted = false, maxResults = 20 }) {
        const n = Math.max(1, Math.min(100, Number(maxResults) || 20));
        const headers = await this._googleAuthHeaders();
        const url = `https://tasks.googleapis.com/tasks/v1/lists/@default/tasks` +
                    `?maxResults=${n}&showCompleted=${showCompleted ? 'true' : 'false'}`;
        const data = await this._fetchJSON(url, { headers });
        return {
            ok: true,
            data: {
                tasks: (data.items || []).map(t => ({
                    id: t.id,
                    title: t.title,
                    notes: t.notes || null,
                    due: t.due || null,
                    status: t.status,
                    completed: t.completed || null,
                })),
            },
        };
    }

    async _callContactsSearch({ query, limit = 10 }) {
        if (!query || typeof query !== 'string') {
            return { ok: false, error: 'query requerida' };
        }
        const n = Math.max(1, Math.min(30, Number(limit) || 10));
        const headers = await this._googleAuthHeaders();
        const url = `https://people.googleapis.com/v1/people:searchContacts` +
                    `?query=${encodeURIComponent(query)}&pageSize=${n}` +
                    `&readMask=names,emailAddresses,phoneNumbers`;
        const data = await this._fetchJSON(url, { headers });
        return {
            ok: true,
            data: {
                results: (data.results || []).map(r => {
                    const p = r.person || {};
                    return {
                        name: p.names?.[0]?.displayName || null,
                        emails: (p.emailAddresses || []).map(e => e.value),
                        phones: (p.phoneNumbers || []).map(ph => ph.value),
                    };
                }),
            },
        };
    }

    _notionHeaders(key) {
        return {
            Authorization: `Bearer ${key}`,
            'Notion-Version': '2022-06-28',
            'Content-Type': 'application/json',
        };
    }

    async _callNotionQuery({ database_id, filter, page_size = 10 }) {
        const key = this._getKey('notion');
        if (!key) return { ok: false, error: 'NOTION_API_KEY no configurada' };
        this._trackKey('notion', key);

        const dbId = database_id || process.env.NOTION_DEFAULT_DATABASE_ID;
        if (!dbId) return { ok: false, error: 'database_id requerido (o configura NOTION_DEFAULT_DATABASE_ID)' };

        const pageSize = Math.max(1, Math.min(100, Number(page_size) || 10));
        const payload = { page_size: pageSize };
        if (filter && typeof filter === 'object') payload.filter = filter;

        const data = await this._fetchJSON(
            `https://api.notion.com/v1/databases/${encodeURIComponent(dbId)}/query`,
            { method: 'POST', headers: this._notionHeaders(key), body: JSON.stringify(payload) }
        );
        return {
            ok: true,
            data: {
                results: (data.results || []).map(p => ({
                    id: p.id,
                    url: p.url,
                    title: this._notionExtractTitle(p),
                    last_edited: p.last_edited_time || null,
                })),
                has_more: !!data.has_more,
                next_cursor: data.next_cursor || null,
            },
        };
    }

    _notionExtractTitle(page) {
        const props = page?.properties || {};
        for (const val of Object.values(props)) {
            if (val.type === 'title' && Array.isArray(val.title) && val.title.length > 0) {
                return val.title.map(t => t.plain_text || '').join('').trim();
            }
        }
        return '(sin título)';
    }

    async _callCalendarCreate({ summary, description, start, end, attendees }) {
        if (!summary || !start || !end) {
            return { ok: false, error: 'summary, start y end son obligatorios' };
        }
        const cal = process.env.GOOGLE_CALENDAR_ID || 'primary';
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal)}/events`;
        const headers = await this._googleAuthHeaders({ 'Content-Type': 'application/json' });

        const payload = {
            summary: String(summary).substring(0, 200),
            description: description ? String(description).substring(0, 2000) : undefined,
            start: { dateTime: start },
            end: { dateTime: end },
            attendees: Array.isArray(attendees)
                ? attendees.filter(e => typeof e === 'string' && e.includes('@'))
                           .slice(0, 20).map(email => ({ email }))
                : [],
        };

        const data = await this._fetchJSON(url, {
            method: 'POST', headers, body: JSON.stringify(payload),
        });
        return {
            ok: true,
            data: {
                id: data.id, htmlLink: data.htmlLink, summary: data.summary,
                start: data.start?.dateTime, end: data.end?.dateTime,
            },
        };
    }

    async _callCalendarUpdate({ eventId, summary, description, start, end }) {
        if (!eventId) return { ok: false, error: 'eventId requerido' };
        const cal = process.env.GOOGLE_CALENDAR_ID || 'primary';
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(eventId)}`;
        const headers = await this._googleAuthHeaders({ 'Content-Type': 'application/json' });

        const payload = {};
        if (summary !== undefined) payload.summary = String(summary).substring(0, 200);
        if (description !== undefined) payload.description = String(description).substring(0, 2000);
        if (start) payload.start = { dateTime: start };
        if (end) payload.end = { dateTime: end };

        const data = await this._fetchJSON(url, {
            method: 'PATCH', headers, body: JSON.stringify(payload),
        });
        return {
            ok: true,
            data: {
                id: data.id, summary: data.summary,
                start: data.start?.dateTime, end: data.end?.dateTime,
                updated: data.updated,
            },
        };
    }

    async _callCalendarDelete({ eventId }) {
        if (!eventId) return { ok: false, error: 'eventId requerido' };
        const cal = process.env.GOOGLE_CALENDAR_ID || 'primary';
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(eventId)}`;
        const headers = await this._googleAuthHeaders();
        await this._fetchJSON(url, { method: 'DELETE', headers });
        return { ok: true, data: { eventId, deleted: true } };
    }

    async _callEmailSend({ to, subject, body }) {
        if (!to || !subject || !body) {
            return { ok: false, error: 'to, subject y body son obligatorios' };
        }
        const headers = await this._googleAuthHeaders({ 'Content-Type': 'application/json' });
        const raw = [
            `To: ${to}`,
            `Subject: ${subject}`,
            'Content-Type: text/plain; charset=UTF-8',
            'MIME-Version: 1.0',
            '',
            body,
        ].join('\r\n');

        const encoded = Buffer.from(raw, 'utf8')
            .toString('base64')
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

        const data = await this._fetchJSON(
            'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
            { method: 'POST', headers, body: JSON.stringify({ raw: encoded }) }
        );
        return { ok: true, data: { id: data.id, threadId: data.threadId, to, subject } };
    }

    async _callGmailCreateDraft({ to, subject, body }) {
        if (!to || !subject || !body) {
            return { ok: false, error: 'to, subject y body son obligatorios' };
        }
        const headers = await this._googleAuthHeaders({ 'Content-Type': 'application/json' });
        const raw = [
            `To: ${to}`,
            `Subject: ${subject}`,
            'Content-Type: text/plain; charset=UTF-8',
            'MIME-Version: 1.0',
            '',
            body,
        ].join('\r\n');

        const encoded = Buffer.from(raw, 'utf8')
            .toString('base64')
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

        const data = await this._fetchJSON(
            'https://gmail.googleapis.com/gmail/v1/users/me/drafts',
            { method: 'POST', headers, body: JSON.stringify({ message: { raw: encoded } }) }
        );
        return { ok: true, data: { draftId: data.id, messageId: data.message?.id, to, subject } };
    }

    async _callSheetsAppendRow({ spreadsheetId, range, values }) {
        if (!spreadsheetId || !range || !Array.isArray(values)) {
            return { ok: false, error: 'spreadsheetId, range y values[] requeridos' };
        }
        const url = `https://sheets.googleapis.com/v4/spreadsheets/` +
                    `${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}` +
                    `:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
        const headers = await this._googleAuthHeaders({ 'Content-Type': 'application/json' });
        const data = await this._fetchJSON(url, {
            method: 'POST', headers, body: JSON.stringify({ values: [values] }),
        });
        return {
            ok: true,
            data: {
                updatedRange: data.updates?.updatedRange,
                updatedRows: data.updates?.updatedRows,
                updatedCells: data.updates?.updatedCells,
            },
        };
    }

    async _callTasksCreate({ title, due, notes }) {
        if (!title) return { ok: false, error: 'title requerido' };
        const headers = await this._googleAuthHeaders({ 'Content-Type': 'application/json' });
        const payload = { title: String(title).substring(0, 500) };
        if (due) payload.due = due;
        if (notes) payload.notes = String(notes).substring(0, 2000);

        const data = await this._fetchJSON(
            'https://tasks.googleapis.com/tasks/v1/lists/@default/tasks',
            { method: 'POST', headers, body: JSON.stringify(payload) }
        );
        return {
            ok: true,
            data: { id: data.id, title: data.title, due: data.due || null, status: data.status },
        };
    }

    async _callNotionCreate({ database_id, title, content }) {
        if (!title) return { ok: false, error: 'title requerido' };
        const key = this._getKey('notion');
        if (!key) return { ok: false, error: 'NOTION_API_KEY no configurada' };

        const dbId = database_id || process.env.NOTION_DEFAULT_DATABASE_ID;
        if (!dbId) return { ok: false, error: 'database_id requerido' };

        const children = content
            ? [{
                object: 'block', type: 'paragraph',
                paragraph: {
                    rich_text: [{ type: 'text', text: { content: String(content).substring(0, 2000) } }],
                },
            }]
            : [];

        const data = await this._fetchJSON('https://api.notion.com/v1/pages', {
            method: 'POST',
            headers: this._notionHeaders(key),
            body: JSON.stringify({
                parent: { database_id: dbId },
                properties: {
                    title: { title: [{ text: { content: String(title).substring(0, 200) } }] },
                },
                children,
            }),
        });
        return { ok: true, data: { id: data.id, url: data.url, title } };
    }

    async _callNotionUpdate({ page_id, properties }) {
        if (!page_id || !properties || typeof properties !== 'object') {
            return { ok: false, error: 'page_id y properties{} requeridos' };
        }
        const key = this._getKey('notion');
        if (!key) return { ok: false, error: 'NOTION_API_KEY no configurada' };

        const data = await this._fetchJSON(
            `https://api.notion.com/v1/pages/${encodeURIComponent(page_id)}`,
            { method: 'PATCH', headers: this._notionHeaders(key), body: JSON.stringify({ properties }) }
        );
        return { ok: true, data: { id: data.id, url: data.url, last_edited: data.last_edited_time } };
    }

    async _callNotionDelete({ page_id }) {
        if (!page_id) return { ok: false, error: 'page_id requerido' };
        const key = this._getKey('notion');
        if (!key) return { ok: false, error: 'NOTION_API_KEY no configurada' };

        const data = await this._fetchJSON(
            `https://api.notion.com/v1/pages/${encodeURIComponent(page_id)}`,
            { method: 'PATCH', headers: this._notionHeaders(key), body: JSON.stringify({ archived: true }) }
        );
        return { ok: true, data: { id: data.id, archived: true } };
    }

    async _callSlackPost({ channel, text }) {
        if (!text) return { ok: false, error: 'text requerido' };
        const hook = this._getKey('slack');
        if (!hook) return { ok: false, error: 'SLACK_WEBHOOK_URL no configurada' };
        this._trackKey('slack', hook);

        const payload = { text: String(text).substring(0, 3000) };
        if (channel) payload.channel = String(channel);

        await this._fetchJSON(hook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        return { ok: true, data: { sent: true, channel: channel || '#default', chars: payload.text.length } };
    }

    async _callDiscordSend({ content, username }) {
        if (!content) return { ok: false, error: 'content requerido' };
        const hook = this._getKey('discord');
        if (!hook) return { ok: false, error: 'DISCORD_WEBHOOK_URL no configurada' };
        this._trackKey('discord', hook);

        const payload = { content: String(content).substring(0, 2000) };
        if (username) payload.username = String(username).substring(0, 80);

        await this._fetchJSON(hook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        return { ok: true, data: { sent: true, chars: payload.content.length } };
    }

    async _callTelegramSend({ chatId, text }) {
        if (!chatId || !text) {
            return { ok: false, error: 'chatId y text requeridos' };
        }
        const token = this._getKey('telegram');
        if (!token) return { ok: false, error: 'TELEGRAM_BOT_TOKEN no configurado' };
        this._trackKey('telegram', token);

        const url = `https://api.telegram.org/bot${token}/sendMessage`;
        const data = await this._fetchJSON(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: String(text).substring(0, 4000),
                parse_mode: 'Markdown',
            }),
        });
        return {
            ok: true,
            data: {
                message_id: data.result?.message_id,
                chat_id: data.result?.chat?.id,
                sent: !!data.ok,
            },
        };
    }

    async _callWebhookPost({ url, payload }) {
        if (!url || !/^https?:\/\//i.test(url)) {
            return { ok: false, error: 'url inválida' };
        }

        const allowedEnv = process.env.WEBHOOK_ALLOWED_HOSTS || '';
        const allowed = allowedEnv.split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
        let host;
        try {
            host = new URL(url).hostname.toLowerCase();
        } catch (_) {
            return { ok: false, error: 'URL malformada' };
        }
        const ok = allowed.some(a =>
            a === '*' ||
            host === a ||
            (a.startsWith('*.') && host.endsWith(a.substring(1)))
        );
        if (!ok) {
            return {
                ok: false,
                error: `Host no permitido: ${host}. Añádelo a WEBHOOK_ALLOWED_HOSTS (separados por coma, admite *.dominio.com).`,
            };
        }

        const r = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload || {}),
            signal: AbortSignal.timeout(10000),
        });
        let respText = '';
        try { respText = (await r.text()).substring(0, 500); } catch (_) {}
        return {
            ok: r.ok,
            data: { status: r.status, response_excerpt: respText },
            error: r.ok ? null : `HTTP ${r.status}`,
        };
    }

    async _callTodoistCreate({ content, due_string, priority }) {
        if (!content) return { ok: false, error: 'content requerido' };
        const token = this._getKey('todoist');
        if (!token) return { ok: false, error: 'TODOIST_API_TOKEN no configurado' };
        this._trackKey('todoist', token);

        const payload = { content: String(content).substring(0, 500) };
        if (due_string) payload.due_string = String(due_string).substring(0, 100);
        if (priority !== undefined) {
            payload.priority = Math.max(1, Math.min(4, Number(priority) || 1));
        }

        const data = await this._fetchJSON('https://api.todoist.com/rest/v2/tasks', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
        });
        return {
            ok: true,
            data: {
                id: data.id, content: data.content, url: data.url,
                due: data.due || null, priority: data.priority,
            },
        };
    }

    async _callTrelloCreate({ listId, name, desc }) {
        if (!listId || !name) {
            return { ok: false, error: 'listId y name requeridos' };
        }
        const apiKey = process.env.TRELLO_KEY;
        const token = process.env.TRELLO_TOKEN;
        if (!apiKey || !token) {
            return { ok: false, error: 'TRELLO_KEY/TRELLO_TOKEN no configurados' };
        }

        const params = new URLSearchParams({
            idList: listId,
            name: String(name).substring(0, 200),
            key: apiKey,
            token,
        });
        if (desc) params.set('desc', String(desc).substring(0, 2000));

        const data = await this._fetchJSON(
            `https://api.trello.com/1/cards?${params}`,
            { method: 'POST' }
        );
        return {
            ok: true,
            data: { id: data.id, name: data.name, url: data.shortUrl, listId },
        };
    }

    async _callObsidianWrite({ title, content, folder }) {
        if (!title || !content) {
            return { ok: false, error: 'title y content requeridos' };
        }
        const baseUrl = process.env.OBSIDIAN_API_URL;
        const key = process.env.OBSIDIAN_API_KEY;
        if (!baseUrl || !key) {
            return { ok: false, error: 'OBSIDIAN_API_URL/OBSIDIAN_API_KEY no configurados' };
        }

        const safeTitle = String(title).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').substring(0, 200);
        const safeFolder = folder ? String(folder).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') : '';
        const path = safeFolder ? `${safeFolder}/${safeTitle}.md` : `${safeTitle}.md`;
        const url = `${baseUrl.replace(/\/$/, '')}/vault/${encodeURIComponent(path)}`;

        const r = await fetch(url, {
            method: 'PUT',
            headers: {
                Authorization: `Bearer ${key}`,
                'Content-Type': 'text/markdown; charset=utf-8',
            },
            body: String(content),
            signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) {
            return { ok: false, error: `Obsidian HTTP ${r.status}` };
        }
        return { ok: true, data: { path, bytes: String(content).length } };
    }

    update() {
        this._cleanupExpiredPending();
        return this.getState();
    }

    updateSlow() {
        this._pruneCache();
        this._cleanupExpiredPending();
    }

    getState() {
        return {
            initialized: this._initialized,
            enabled: tuning('apiControlCenter.enabled', true),
            tools: this.tools.size,
            configuredServices: this._listConfiguredServices(),
            cacheSize: this.cache.size,
            pendingActionsCount: this.pendingActions.size,
            keyStatus: this._getKeyStatus(),
            metrics: { ...this.metrics },
            rate: Object.fromEntries(this.rate),
            breakers: Object.fromEntries(this.breakers),
            recentCalls: this.history.slice(-10),
            trustDistribution: this._trustDistribution(),
        };
    }

    _trustDistribution() {
        const tiers = { high: 0, medium: 0, low: 0, unknown: 0 };
        for (const tool of this.tools.values()) {
            const t = tool.trustTier || 'unknown';
            tiers[t] = (tiers[t] || 0) + 1;
        }
        return tiers;
    }

    exportData() {
        return {
            ...this.getState(),
            history: this.history.slice(-50),
            pendingActions: this.listPendingActions(),
        };
    }

    importData(data) {
        try {
            if (Array.isArray(data?.pendingActions)) {
                const now = Date.now();
                for (const a of data.pendingActions) {
                    if (!a?.id || a.expiresAt <= now) continue;
                    if (!this.pendingActions.has(a.id)) {
                        this.pendingActions.set(a.id, a);
                    }
                }
            }
        } catch (_) {}
        return true;
    }

    reset() {
        this.cache.clear();
        this.rate.clear();
        this.breakers.clear();
        this.pendingActions.clear();
        this.history = [];
        this._googleToken = null;
        this._googleTokenExpiresAt = 0;
        this.__lastUsedKey = new Map();
        this.metrics = {
            totalCalls: 0,
            successful: 0,
            failed: 0,
            cached: 0,
            rateLimited: 0,
            circuitOpen: 0,
            keysRotated: 0,
            pendingCreated: 0,
            pendingConfirmed: 0,
            pendingRejected: 0,
            pendingExpired: 0,
            byTool: {},
            byService: {},
            totalLatencyMs: 0,
        };
        for (const name of this.tools.keys()) {
            this.metrics.byTool[name] = { calls: 0, success: 0, failed: 0, latencyMs: 0 };
        }
    }

    applyModulation() { return false; }

    handleSituation() {}

    emergencyProtocol() {
        const now = Date.now();
        for (const [name, tool] of this.tools) {
            if (tool.write) {
                this.breakers.set(tool.service, {
                    state: 'open', failures: 0, openedAt: now,
                });
            }
        }
        const rejected = this.pendingActions.size;
        this.pendingActions.clear();

        systemCore.logSystem(
            `🔌 APIControlCenter: emergencia — escrituras bloqueadas, ${rejected} acciones pendientes descartadas`,
            'warning'
        );
    }
}

// Registro
systemCore.registerModule('apiControlCenter', new APIControlCenter());
