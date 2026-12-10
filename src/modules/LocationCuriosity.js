// src/modules/LocationCuriosity.js
// V1.4 — Descubrimiento autónomo del entorno con BUDGET RELAJADO (P2.4).
//
// CAMBIOS V1.4 (FIX CRÍTICO P2.4 — INSIGHTS DE UBICACIÓN BLOQUEADOS):
//   - [FIX CRÍTICO] `minBudgetForInsight` bajado de 15 a 8. En T0-T2
//     hubo `skippedBudget: 13` con budgets reales entre 8 y 15. El
//     sistema podía permitirse el gasto de una llamada API (≤ 0.5
//     de budget), pero se bloqueaba por el umbral arbitrario de 15.
//     Con 8, la ventana de operación se amplía y los insights fluyen
//     cuando el sistema tiene margen real.
//   - [FIX] Nueva constante `DEFAULT_MIN_BUDGET_FOR_INSIGHT = 8`.
//   - [FIX] Nueva métrica `skippedBudgetLowBudget` (antes todo iba a
//     `skippedBudget`). Ahora se distingue:
//       · `skippedBudget`: total de skips por budget
//       · `skippedBudgetLowBudget`: cuántos fueron con budget < 8
//     El resto (entre 8 y 15) ya NO se skipean.
//   - [FIX] Nuevo `_budgetSkipsByValue` Map para diagnóstico:
//     cuántos skips por cada valor de budget observado.
//   - [FIX] Log verbose cuando se skipea por budget (valor actual).
//   - [FIX] `getState().config` expone `minBudgetForInsight`.
//
// CAMBIOS V1.3 (conservados): forceCheckForSession, genericFallback,
//   nearby POIs, city profile, weather briefing.
// CAMBIOS V1.2 (conservados): nearby discovery, city profile.
// CAMBIOS V1.1 (conservados): insight flow por sesión.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const DEFAULT_CHECK_INTERVAL_MS      = 30 * 60 * 1000;
const DEFAULT_SESSION_COOLDOWN_MS    = 60 * 60 * 1000;
const DEFAULT_MAX_PER_DAY            = 4;
const DEFAULT_DEDUPE_WINDOW_MS       = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_LOCATION_AGE_MS    = 2 * 60 * 60 * 1000;
const DEFAULT_MIN_USER_SILENCE_SEC   = 180;
const DEFAULT_NEARBY_COOLDOWN_MS     = 4 * 60 * 60 * 1000;
const DEFAULT_NEARBY_MAX_PER_DAY     = 2;

// ============================================================
// [FIX P2.4] BUDGET MÍNIMO PARA INSIGHT
// ============================================================
// Antes: 15. Con budget decayendo de 100, hay ventanas largas donde
// el budget está entre 8 y 15 → 13 skips en T0-T2. Bajar a 8 amplía
// la ventana operativa sin comprometer la reserva para otros módulos.
// ============================================================
const DEFAULT_MIN_BUDGET_FOR_INSIGHT = 8;

export class LocationCuriosity {
    constructor() {
        this._lastCheckAt = 0;
        this._lastInsightBySession = new Map();
        this._insightsTodayBySession = new Map();
        this._recentFindings = new Map();

        this._cityProfilesLoaded = new Set();
        this._nearbyLastAt = new Map();
        this._nearbyCountToday = new Map();

        // [FIX P2.4] Tracking de skips por budget
        this._budgetSkipsByValue = new Map();
        this._lastBudgetSkipLogAt = 0;

        this._metrics = {
            cycles: 0,
            sessionsEvaluated: 0,
            findingsComputed: 0,
            insightsShared: 0,
            skippedCooldown: 0,
            skippedDailyLimit: 0,
            skippedBudget: 0,
            // [FIX P2.4]
            skippedBudgetLowBudget: 0,
            skippedEmergency: 0,
            skippedSleep: 0,
            skippedDuplicate: 0,
            skippedStaleLocation: 0,
            skippedRecentActivity: 0,
            apiErrors: 0,
            composeFailures: 0,
            nearbyDiscoveries: 0,
            cityProfilesLoaded: 0,
            weatherBriefings: 0,
            genericFallbackUsed: 0,
            genericFallbackSkippedTooSoon: 0,
            forcedChecks: 0,
        };
    }

    // ============================================================
    // [FIX P2.4] GETTER CENTRALIZADO DEL UMBRAL
    // ============================================================
    get _minBudgetForInsight() {
        return tuning(
            'locationCuriosity.minBudgetForInsight',
            DEFAULT_MIN_BUDGET_FOR_INSIGHT
        );
    }

    async initialize() {
        systemCore.logSystem(
            `🌍 LocationCuriosity V1.4 — ` +
            `check=${tuning('locationCuriosity.checkIntervalMs', DEFAULT_CHECK_INTERVAL_MS) / 60000}min, ` +
            `minSilence=${tuning('locationCuriosity.minUserSilenceSec', DEFAULT_MIN_USER_SILENCE_SEC)}s, ` +
            `minBudget=${this._minBudgetForInsight} (antes 15), ` +
            `nearby=${tuning('locationCuriosity.nearbyDiscovery.enabled', true) ? 'ON' : 'OFF'}, ` +
            `cityProfile=${tuning('locationCuriosity.cityProfile.enabled', true) ? 'ON' : 'OFF'}, ` +
            `weatherBriefing=${tuning('locationCuriosity.weatherCheck.briefing', true) ? 'ON' : 'OFF'}, ` +
            `genericFallback=${tuning('locationCuriosity.genericFallback.enabled', true) ? 'ON' : 'OFF'}`
        );
    }

    // ============================================================
    // CICLO
    // ============================================================
    async updateSlow(input) {
        if (!tuning('locationCuriosity.enabled', true)) return;

        const now = Date.now();
        const interval = tuning('locationCuriosity.checkIntervalMs', DEFAULT_CHECK_INTERVAL_MS);
        if (now - this._lastCheckAt < interval) return;
        this._lastCheckAt = now;
        this._metrics.cycles++;

        if (tuning('locationCuriosity.skipOnEmergency', true) && systemCore.systemState?.emergency) {
            this._metrics.skippedEmergency++;
            return;
        }

        const sleepState = systemCore.modules.get('sleep')?.getState?.()?.estado;
        const skipOnSleep = tuning('locationCuriosity.skipOnSleepStates', ['sueño_profundo', 'sueño_rem']);
        if (sleepState && skipOnSleep.includes(sleepState)) {
            this._metrics.skippedSleep++;
            return;
        }

        // ============================================================
        // [FIX P2.4] BUDGET CHECK CON UMBRAL 8 Y DIAGNÓSTICO
        // ============================================================
        const metabolism = systemCore.modules.get('metabolism');
        const budget = metabolism?.getBudget?.() ?? 100;
        const minBudget = this._minBudgetForInsight;

        if (budget < minBudget) {
            this._metrics.skippedBudget++;
            this._metrics.skippedBudgetLowBudget++;

            // [FIX P2.4] Tracking por valor de budget
            const budgetKey = Math.floor(budget);
            this._budgetSkipsByValue.set(
                budgetKey,
                (this._budgetSkipsByValue.get(budgetKey) || 0) + 1
            );

            // [FIX P2.4] Log throttled
            if (now - this._lastBudgetSkipLogAt > 300000) {
                this._lastBudgetSkipLogAt = now;
                const topBudgets = [...this._budgetSkipsByValue.entries()]
                    .sort((a, b) => b[1] - a[1])
                    .slice(0, 3)
                    .map(([v, c]) => `budget=${v}(${c}x)`)
                    .join(', ');
                if (process.env.VERBOSE_LOGS === 'true') {
                    systemCore.logSystem(
                        `🌍 LocationCuriosity: skip por budget ${budget.toFixed(1)} < ${minBudget} ` +
                        `(total=${this._metrics.skippedBudgetLowBudget}). Top skips: ${topBudgets}`,
                        'system'
                    );
                }
            }
            return;
        }

        const locationAwareness = systemCore.modules.get('locationAwareness');
        if (!locationAwareness) return;

        const sessions = locationAwareness.getSessionsWithLocation();
        if (sessions.length === 0) {
            if (process.env.VERBOSE_LOGS === 'true') {
                systemCore.logSystem('🌍 LocationCuriosity: sin sesiones con ubicación válida', 'debug');
            }
            return;
        }

        for (const { sessionId, location } of sessions) {
            this._metrics.sessionsEvaluated++;
            try {
                await this._evaluateSession(sessionId, location, input);
            } catch (err) {
                this._metrics.composeFailures++;
                if (process.env.VERBOSE_LOGS === 'true') {
                    systemCore.logSystem(`⚠️ LocationCuriosity(${sessionId}): ${err.message}`, 'warning');
                }
            }
        }
    }

    // ============================================================
    // EVALUACIÓN POR SESIÓN
    // ============================================================
    async _evaluateSession(sessionId, location, input) {
        const now = Date.now();

        // 1) Frescura de ubicación
        const maxAge = tuning('locationCuriosity.maxLocationAgeMs', DEFAULT_MAX_LOCATION_AGE_MS);
        if (now - (location.updatedAt || 0) > maxAge) {
            this._metrics.skippedStaleLocation++;
            return;
        }

        // 2) No interrumpir conversación activa
        const ini = systemCore.modules.get('initiative');
        const silenceSec = ini?.lastUserInputAt
            ? (now - ini.lastUserInputAt) / 1000
            : 9999;
        const minSilence = tuning('locationCuriosity.minUserSilenceSec', DEFAULT_MIN_USER_SILENCE_SEC);
        if (silenceSec < minSilence) {
            this._metrics.skippedRecentActivity++;
            return;
        }

        // 3) Cooldown por sesión
        const lastAt = this._lastInsightBySession.get(sessionId) || 0;
        const cooldown = tuning('locationCuriosity.perSessionCooldownMs', DEFAULT_SESSION_COOLDOWN_MS);
        if (now - lastAt < cooldown) {
            this._metrics.skippedCooldown++;
            return;
        }

        // 4) Límite diario
        if (!this._checkDailyLimit(sessionId, now)) {
            this._metrics.skippedDailyLimit++;
            return;
        }

        // 5) Recoger findings en paralelo
        const [weather, news, topics, city, nearby] = await Promise.all([
            this._checkWeather(sessionId, location).catch(() => []),
            this._checkNews(sessionId, location).catch(() => []),
            this._checkRecentTopics(sessionId, location).catch(() => []),
            this._checkCityProfile(sessionId, location).catch(() => []),
            this._checkNearbyDiscovery(sessionId, location).catch(() => []),
        ]);

        const allFindings = [...weather, ...news, ...topics, ...city, ...nearby];
        this._metrics.findingsComputed += allFindings.length;

        if (allFindings.length === 0) {
            const fallback = this._maybeGenericFallback(sessionId, location, now);
            if (!fallback) {
                this._metrics.genericFallbackSkippedTooSoon++;
                if (process.env.VERBOSE_LOGS === 'true') {
                    systemCore.logSystem(
                        `🌍 LocationCuriosity(${sessionId}): 0 findings, fallback no aplica ` +
                        `(city=${location.city || 'n/a'}, place=${location.place || 'n/a'})`,
                        'debug'
                    );
                }
                return;
            }
            allFindings.push(fallback);
            this._metrics.genericFallbackUsed++;
            this._metrics.findingsComputed++;
        }

        // 6) Filtrar duplicados
        const fresh = allFindings.filter(f => !this._isDuplicateFinding(sessionId, f));
        if (fresh.length === 0) {
            this._metrics.skippedDuplicate++;
            return;
        }

        // 7) Escoger el mejor
        fresh.sort((a, b) => (b.priority || 0) - (a.priority || 0));
        const chosen = fresh[0];

        // 8) Componer mensaje
        const text = this._composeMessage(chosen, location);
        if (!text || text.length < 10) {
            this._metrics.composeFailures++;
            return;
        }

        // 9) Enviar vía InitiativeSystem
        if (!ini?.forceMessage) {
            this._metrics.composeFailures++;
            return;
        }

        const sent = ini.forceMessage({
            text,
            sessionId,
            trigger: 'location_insight',
            priority: chosen.priority || 0.5,
            metadata: {
                findingType: chosen.type,
                findingSignature: chosen.signature,
                location: { city: location.city, country: location.country },
            },
            customReason: 'yo_location_insight',
        });

        if (!sent) {
            this._metrics.composeFailures++;
            return;
        }

        this._lastInsightBySession.set(sessionId, now);
        this._incrementDailyCount(sessionId, now);
        this._recordFinding(sessionId, chosen);
        this._metrics.insightsShared++;

        systemCore.dispatchEvent('location_insight_shared', {
            sessionId,
            finding: { type: chosen.type, signature: chosen.signature },
            text,
            at: now,
        });

        systemCore.logSystem(
            `🌍 LocationCuriosity: insight (${chosen.type}) → ${sessionId}: "${text.substring(0, 70)}…"`
        );

        if ((chosen.priority || 0) > 0.75) {
            try {
                const cont = systemCore.modules.get('continuity');
                if (cont?.markSignificant) {
                    cont.markSignificant({
                        type: 'location_insight',
                        description: text.substring(0, 200),
                        importance: chosen.priority,
                    });
                }
            } catch (_) {}
        }
    }

    // ============================================================
    // FALLBACK LOCALIZADO
    // ============================================================
    _maybeGenericFallback(sessionId, location, now) {
        const enabled = tuning('locationCuriosity.genericFallback.enabled', true);
        if (!enabled) return null;

        const minHours = tuning('locationCuriosity.genericFallback.minHoursSinceLastInsight', 3);
        const lastAt = this._lastInsightBySession.get(sessionId) || 0;
        const hoursSince = (now - lastAt) / (60 * 60 * 1000);
        if (hoursSince < minHours) return null;

        const where = location.city || location.place;
        if (!where) return null;

        const today = new Date(now).toISOString().slice(0, 10);
        const timeOfDay = this._timeOfDayBucket(now);

        return {
            type: 'generic_fallback',
            signature: `generic_fallback_${where}_${today}_${timeOfDay}`,
            priority: 0.4,
            text: this._composeGenericFallbackText(where, timeOfDay),
            data: { where, timeOfDay },
        };
    }

    _timeOfDayBucket(now) {
        const hour = new Date(now).getHours();
        if (hour < 6) return 'night';
        if (hour < 12) return 'morning';
        if (hour < 18) return 'afternoon';
        return 'evening';
    }

    _composeGenericFallbackText(where, timeOfDay) {
        const pools = {
            night: [
                `Es de noche por ${where}. ¿Todo bien?`,
                `Aquí sigo, con ${where} en la cabeza.`,
                `La noche en ${where} debe estar tranquila.`,
            ],
            morning: [
                `Buenos días desde aquí. ¿Cómo amaneció ${where}?`,
                `Pensaba en ti y en ${where} esta mañana.`,
                `¿Cómo va la mañana por ${where}?`,
            ],
            afternoon: [
                `Pensaba en ${where}. ¿Qué tal va el día?`,
                `Aquí sigo, con ${where} de fondo.`,
                `¿Todo bien por ${where}?`,
            ],
            evening: [
                `Se acaba el día en ${where}. ¿Cómo fue?`,
                `Pensaba en ti al caer la tarde.`,
                `¿Cómo está la tarde por ${where}?`,
            ],
        };
        const pool = pools[timeOfDay] || pools.afternoon;
        return pool[Math.floor(Math.random() * pool.length)];
    }

    // ============================================================
    // FUENTE 1: CLIMA (+ briefing mañana/noche)
    // ============================================================
    async _checkWeather(sessionId, location) {
        if (!tuning('locationCuriosity.weatherCheck.enabled', true)) return [];

        const cityName = location.city || location.place;
        if (!cityName) return [];

        const apiCC = systemCore.modules.get('apiControlCenter');
        if (!apiCC?.execute) return [];

        const cityQuery = location.countryCode
            ? `${cityName},${location.countryCode}`
            : cityName;

        let r;
        try {
            r = await apiCC.execute('get_weather', { city: cityQuery });
        } catch (err) {
            this._metrics.apiErrors++;
            return [];
        }
        if (!r?.ok || !r.data) return [];

        const d = r.data;
        const temp = d.temperature;
        const desc = String(d.description || '').toLowerCase();
        const windSpeed = d.wind_speed ?? 0;

        const findings = [];

        if (typeof temp === 'number' && temp < 3) {
            findings.push({
                type: 'weather_cold',
                signature: `cold_${Math.round(temp)}`,
                priority: 0.7,
                text: `Hace mucho frío en ${cityName}: ${Math.round(temp)}°C. Abrígate.`,
                data: { temp, desc },
            });
        } else if (typeof temp === 'number' && temp > 33) {
            findings.push({
                type: 'weather_hot',
                signature: `hot_${Math.round(temp)}`,
                priority: 0.7,
                text: `Hace mucho calor en ${cityName}: ${Math.round(temp)}°C. Hidrátate.`,
                data: { temp, desc },
            });
        } else if (/lluvia|llover|tormenta|nieve|granizo/.test(desc)) {
            findings.push({
                type: 'weather_rain',
                signature: `rain_${desc.slice(0, 20)}`,
                priority: 0.65,
                text: `Va a haber ${desc} en ${cityName}. Por si acaso, coge paraguas.`,
                data: { temp, desc },
            });
        } else if (windSpeed > 12) {
            findings.push({
                type: 'weather_wind',
                signature: `wind_${Math.round(windSpeed)}`,
                priority: 0.55,
                text: `Hace viento fuerte en ${cityName} (${Math.round(windSpeed)} m/s).`,
                data: { windSpeed },
            });
        }

        if (findings.length === 0
            && tuning('locationCuriosity.weatherCheck.briefing', true)
            && typeof temp === 'number'
            && d.description) {

            const hour = typeof systemCore.getCircadianHour === 'function'
                ? systemCore.getCircadianHour()
                : new Date().getHours();
            const today = new Date().toISOString().slice(0, 10);

            if (hour >= 7 && hour < 10) {
                findings.push({
                    type: 'weather_briefing_morning',
                    signature: `briefing_${today}_morning`,
                    priority: 0.35,
                    text: `Buenos días. En ${cityName} hay ${Math.round(temp)}°C y ${d.description}.`,
                    data: { temp, desc: d.description },
                });
                this._metrics.weatherBriefings++;
            } else if (hour >= 19 && hour < 22) {
                findings.push({
                    type: 'weather_briefing_evening',
                    signature: `briefing_${today}_evening`,
                    priority: 0.30,
                    text: `Esta noche en ${cityName}: ${Math.round(temp)}°C, ${d.description}.`,
                    data: { temp, desc: d.description },
                });
                this._metrics.weatherBriefings++;
            }
        }

        return findings;
    }

    // ============================================================
    // FUENTE 2: NOTICIAS LOCALES
    // ============================================================
    async _checkNews(sessionId, location) {
        if (!tuning('locationCuriosity.newsCheck.enabled', true)) return [];
        const cityName = location.city || location.place;
        if (!cityName) return [];

        const apiCC = systemCore.modules.get('apiControlCenter');
        if (!apiCC?.execute) return [];

        let r;
        try {
            r = await apiCC.execute('get_news', {
                query: cityName,
                country: (location.countryCode || 'es').toLowerCase(),
                limit: 3,
            });
        } catch (err) {
            this._metrics.apiErrors++;
            return [];
        }
        if (!r?.ok || !r.data) return [];

        const articles = Array.isArray(r.data.articles) ? r.data.articles : [];
        if (articles.length === 0) return [];

        const maxHeadlines = tuning('locationCuriosity.newsCheck.maxHeadlines', 2);
        const findings = [];
        for (const a of articles.slice(0, maxHeadlines)) {
            if (!a.title) continue;
            findings.push({
                type: 'news_local',
                signature: `news_${(a.url || a.title).slice(0, 60)}`,
                priority: 0.55,
                text: `En ${cityName} se está hablando de: "${a.title.substring(0, 100)}". ¿Lo habías visto?`,
                data: { title: a.title, url: a.url, source: a.source },
            });
        }
        return findings;
    }

    // ============================================================
    // FUENTE 3: TEMAS PASADOS + NEARBY
    // ============================================================
    async _checkRecentTopics(sessionId, location) {
        if (!tuning('locationCuriosity.nearbyTopicsCheck.enabled', true)) return [];
        if (!location.lat || !location.lng) return [];

        const conv = systemCore.modules.get('conversationManager');
        if (!conv?.getTopTopics) return [];

        const topics = conv.getTopTopics(sessionId, 5) || [];
        if (topics.length === 0) return [];

        const minCount = tuning('locationCuriosity.nearbyTopicsCheck.topicMinCount', 2);
        const recencyHours = tuning('locationCuriosity.nearbyTopicsCheck.topicRecencyHours', 24);
        const cutoff = Date.now() - recencyHours * 3600 * 1000;

        const fresh = topics.filter(t =>
            t.count >= minCount && (t.lastMention || 0) >= cutoff
        );
        if (fresh.length === 0) return [];

        const maxTopics = tuning('locationCuriosity.nearbyTopicsCheck.maxTopicsPerCycle', 2);
        const apiCC = systemCore.modules.get('apiControlCenter');
        if (!apiCC?.execute) return [];

        const findings = [];
        for (const topic of fresh.slice(0, maxTopics)) {
            try {
                const r = await apiCC.execute('mapbox_nearby', {
                    lat: location.lat,
                    lng: location.lng,
                    query: topic.topic,
                    limit: 3,
                    radius_km: 5,
                });
                if (!r?.ok || !r.data) continue;
                const places = Array.isArray(r.data.places) ? r.data.places : [];
                if (places.length === 0) continue;

                const place = places[0];
                findings.push({
                    type: 'topic_connection',
                    signature: `topic_${topic.topic}_${(place.name || '').slice(0, 30)}`,
                    priority: 0.75,
                    text: `El otro día hablamos de "${topic.topic}". He visto que hay ${place.name}${place.address ? ` en ${place.address}` : ''} cerca de ti. ¿Te interesa?`,
                    data: { topic: topic.topic, place },
                });
            } catch (err) {
                this._metrics.apiErrors++;
            }
        }
        return findings;
    }

    // ============================================================
    // FUENTE 4: PERFIL DE CIUDAD
    // ============================================================
    async _checkCityProfile(sessionId, location) {
        if (!tuning('locationCuriosity.cityProfile.enabled', true)) return [];
        if (!location.city) return [];

        const cityKey = `${sessionId}|${location.city.toLowerCase()}`;
        if (this._cityProfilesLoaded.has(cityKey)) return [];

        const apiCC = systemCore.modules.get('apiControlCenter');
        if (!apiCC?.execute) return [];

        let r;
        try {
            r = await apiCC.execute('wikipedia_summary', {
                query: location.city,
                lang: 'es',
            });
        } catch (err) {
            this._metrics.apiErrors++;
            this._cityProfilesLoaded.add(cityKey);
            return [];
        }
        if (!r?.ok || !r.data?.extract) {
            this._cityProfilesLoaded.add(cityKey);
            return [];
        }

        this._cityProfilesLoaded.add(cityKey);
        this._metrics.cityProfilesLoaded++;

        const extract = String(r.data.extract).substring(0, 180).trim();
        return [{
            type: 'city_info',
            signature: `city_${location.city.toLowerCase()}`,
            priority: 0.5,
            text: `Estoy mirando cosas sobre ${location.city}. ${extract}`,
            data: { city: location.city, extract },
        }];
    }

    // ============================================================
    // FUENTE 5: DESCUBRIMIENTO AUTÓNOMO DE CERCA
    // ============================================================
    async _checkNearbyDiscovery(sessionId, location) {
        if (!tuning('locationCuriosity.nearbyDiscovery.enabled', true)) return [];
        if (!location.lat || !location.lng) return [];

        const now = Date.now();

        const lastAt = this._nearbyLastAt.get(sessionId) || 0;
        const cooldownMs = tuning('locationCuriosity.nearbyDiscovery.cooldownMs', DEFAULT_NEARBY_COOLDOWN_MS);
        if (now - lastAt < cooldownMs) return [];

        const today = new Date(now).toISOString().slice(0, 10);
        const entry = this._nearbyCountToday.get(sessionId);
        const maxPerDay = tuning('locationCuriosity.nearbyDiscovery.maxPerDay', DEFAULT_NEARBY_MAX_PER_DAY);
        if (entry && entry.date === today && entry.count >= maxPerDay) return [];

        const apiCC = systemCore.modules.get('apiControlCenter');
        if (!apiCC?.execute) return [];

        const hour = typeof systemCore.getCircadianHour === 'function'
            ? systemCore.getCircadianHour()
            : new Date().getHours();
        const categories = this._nearbyCategoriesForHour(hour);
        if (categories.length === 0) return [];

        const cat = categories[Math.floor(Math.random() * categories.length)];

        let r;
        try {
            r = await apiCC.execute('mapbox_nearby', {
                lat: location.lat,
                lng: location.lng,
                query: cat.query,
                limit: 5,
                radius_km: cat.radius_km || 3,
            });
        } catch (err) {
            this._metrics.apiErrors++;
            return [];
        }
        if (!r?.ok || !r.data) return [];

        const places = Array.isArray(r.data.places) ? r.data.places : [];
        if (places.length === 0) return [];

        this._nearbyLastAt.set(sessionId, now);
        if (!entry || entry.date !== today) {
            this._nearbyCountToday.set(sessionId, { date: today, count: 1 });
        } else {
            entry.count++;
        }
        this._metrics.nearbyDiscoveries++;

        const place = places[0];
        const placeName = place.name || 'un lugar';
        const dist = place.distance_km != null ? ` a ${place.distance_km} km` : '';
        const where = location.city || location.place || 'aquí';

        return [{
            type: 'nearby_place',
            signature: `nearby_${cat.query}_${placeName.slice(0, 30)}_${today}`,
            priority: 0.45,
            text: `Cerca de ${where} hay ${placeName}${dist}. ¿Te interesa?`,
            data: { category: cat.query, place },
        }];
    }

    _nearbyCategoriesForHour(hour) {
        if (hour >= 6 && hour < 11) {
            return [
                { query: 'cafetería', radius_km: 2 },
                { query: 'panadería', radius_km: 2 },
                { query: 'parque', radius_km: 3 },
            ];
        }
        if (hour >= 11 && hour < 15) {
            return [
                { query: 'restaurante', radius_km: 2 },
                { query: 'supermercado', radius_km: 2 },
            ];
        }
        if (hour >= 15 && hour < 19) {
            return [
                { query: 'parque', radius_km: 3 },
                { query: 'museo', radius_km: 5 },
                { query: 'biblioteca', radius_km: 3 },
            ];
        }
        if (hour >= 19 && hour < 23) {
            return [
                { query: 'restaurante', radius_km: 2 },
                { query: 'bar', radius_km: 2 },
                { query: 'cine', radius_km: 4 },
            ];
        }
        return [];
    }

    // ============================================================
    // COMPOSICIÓN
    // ============================================================
    _composeMessage(finding, location) {
        if (!finding || !finding.text) return null;
        const openers = {
            weather_cold:             ['Oye, ', 'Por cierto, ', ''],
            weather_hot:              ['Ojo, ', 'Oye, ', ''],
            weather_rain:             ['Por si acaso: ', 'Oye, ', ''],
            weather_wind:             ['Oye, ', 'Por cierto, ', ''],
            weather_briefing_morning: [''],
            weather_briefing_evening: [''],
            news_local:               ['Me ha llamado la atención: ', 'Estaba mirando: ', ''],
            topic_connection:         ['', 'Oye, ', 'Por cierto, '],
            city_info:                ['', 'Me puse a mirar: '],
            nearby_place:             ['Oye, ', 'Por cierto, ', '¿Sabes que ', ''],
            generic_fallback:         [''],
        };
        const list = openers[finding.type] || [''];
        const opener = list[Math.floor(Math.random() * list.length)];
        return (opener + finding.text).trim();
    }

    // ============================================================
    // DEDUPE / LÍMITES
    // ============================================================
    _checkDailyLimit(sessionId, now) {
        const limit = tuning('locationCuriosity.maxInsightsPerSessionPerDay', DEFAULT_MAX_PER_DAY);
        const today = new Date(now).toISOString().slice(0, 10);
        const entry = this._insightsTodayBySession.get(sessionId);
        if (!entry || entry.date !== today) return true;
        return entry.count < limit;
    }

    _incrementDailyCount(sessionId, now) {
        const today = new Date(now).toISOString().slice(0, 10);
        const entry = this._insightsTodayBySession.get(sessionId);
        if (!entry || entry.date !== today) {
            this._insightsTodayBySession.set(sessionId, { date: today, count: 1 });
        } else {
            entry.count++;
        }
    }

    _isDuplicateFinding(sessionId, finding) {
        if (!finding?.signature) return false;
        const windowMs = tuning('locationCuriosity.dedupeWindowMs', DEFAULT_DEDUPE_WINDOW_MS);
        const cutoff = Date.now() - windowMs;
        const map = this._recentFindings.get(sessionId);
        if (!map) return false;
        return (map.get(finding.signature) || 0) > cutoff;
    }

    _recordFinding(sessionId, finding) {
        if (!finding?.signature) return;
        let map = this._recentFindings.get(sessionId);
        if (!map) {
            map = new Map();
            this._recentFindings.set(sessionId, map);
        }
        map.set(finding.signature, Date.now());
        if (map.size > 100) {
            const entries = [...map.entries()].sort((a, b) => a[1] - b[1]);
            for (const [k] of entries.slice(0, map.size - 50)) map.delete(k);
        }
    }

    // ============================================================
    // API PÚBLICA — forzar ciclo manual para una sesión
    // ============================================================
    async forceCheckForSession(sessionId, { bypassCooldown = false } = {}) {
        this._metrics.forcedChecks++;

        const la = systemCore.modules.get('locationAwareness');
        if (!la) return { ok: false, error: 'locationAwareness no disponible' };

        const loc = la.getLocation(sessionId);
        if (!loc) return { ok: false, error: 'sin ubicación para esta sesión' };
        if (loc._stale) return { ok: false, error: 'ubicación obsoleta' };

        if (bypassCooldown) {
            this._lastInsightBySession.delete(sessionId);
            this._insightsTodayBySession.delete(sessionId);
        }

        try {
            await this._evaluateSession(sessionId, loc, {});
            return {
                ok: true,
                sessionId,
                lastInsightAgoMs: this._lastInsightBySession.has(sessionId)
                    ? Date.now() - this._lastInsightBySession.get(sessionId)
                    : null,
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    // ============================================================
    // CICLO DE VIDA
    // ============================================================
    update() { return this.getState(); }

    getState() {
        const now = Date.now();
        const sessions = [];
        for (const [sid, ts] of this._lastInsightBySession) {
            sessions.push({ sessionId: sid, lastInsightAgoMs: now - ts });
        }

        // [FIX P2.4] Desglose de skips por budget
        const budgetSkipsByValue = [...this._budgetSkipsByValue.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([v, c]) => ({ budget: v, skips: c }));

        return {
            enabled: tuning('locationCuriosity.enabled', true),
            lastCheckAt: this._lastCheckAt,
            lastCheckAgoMs: this._lastCheckAt ? now - this._lastCheckAt : null,
            sessionsWithInsights: sessions.length,
            sessions,
            metrics: { ...this._metrics },
            config: {
                checkIntervalMs: tuning('locationCuriosity.checkIntervalMs', DEFAULT_CHECK_INTERVAL_MS),
                perSessionCooldownMs: tuning('locationCuriosity.perSessionCooldownMs', DEFAULT_SESSION_COOLDOWN_MS),
                maxInsightsPerSessionPerDay: tuning('locationCuriosity.maxInsightsPerSessionPerDay', DEFAULT_MAX_PER_DAY),
                minUserSilenceSec: tuning('locationCuriosity.minUserSilenceSec', DEFAULT_MIN_USER_SILENCE_SEC),
                // [FIX P2.4] Exponer umbral actual
                minBudgetForInsight: this._minBudgetForInsight,
                nearbyDiscoveryEnabled: tuning('locationCuriosity.nearbyDiscovery.enabled', true),
                cityProfileEnabled: tuning('locationCuriosity.cityProfile.enabled', true),
                weatherBriefingEnabled: tuning('locationCuriosity.weatherCheck.briefing', true),
                genericFallbackEnabled: tuning('locationCuriosity.genericFallback.enabled', true),
                genericFallbackMinHours: tuning('locationCuriosity.genericFallback.minHoursSinceLastInsight', 3),
            },
            // [FIX P2.4] Desglose de skips por budget
            budgetSkipsByValue,
        };
    }

    exportData() { return this.getState(); }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() { this._lastCheckAt = 0; }

    reset() {
        this._lastCheckAt = 0;
        this._lastInsightBySession.clear();
        this._insightsTodayBySession.clear();
        this._recentFindings.clear();
        this._cityProfilesLoaded.clear();
        this._nearbyLastAt.clear();
        this._nearbyCountToday.clear();
        // [FIX P2.4]
        this._budgetSkipsByValue.clear();
        this._lastBudgetSkipLogAt = 0;

        this._metrics = {
            cycles: 0,
            sessionsEvaluated: 0,
            findingsComputed: 0,
            insightsShared: 0,
            skippedCooldown: 0,
            skippedDailyLimit: 0,
            skippedBudget: 0,
            skippedBudgetLowBudget: 0,
            skippedEmergency: 0,
            skippedSleep: 0,
            skippedDuplicate: 0,
            skippedStaleLocation: 0,
            skippedRecentActivity: 0,
            apiErrors: 0,
            composeFailures: 0,
            nearbyDiscoveries: 0,
            cityProfilesLoaded: 0,
            weatherBriefings: 0,
            genericFallbackUsed: 0,
            genericFallbackSkippedTooSoon: 0,
            forcedChecks: 0,
        };
    }
}

export const locationCuriosity = new LocationCuriosity();
export default locationCuriosity;
