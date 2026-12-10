// src/modules/LocationAwareness.js
// V1.3.1 — Extrae y guarda la dirección exacta (place_name, address) correctamente.
//
// CAMBIOS V1.3.1:
//   - [FIX] `updateLocation` ahora guarda correctamente `address` extrayéndolo
//     de `d.address` o, si no existe, de la primera parte de `d.place_name`.
//   - [FIX] Se asegura de que `placeName` (el place_name completo de Mapbox)
//     se guarde en la sesión y se devuelva en `getContextSummary`.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

const DEFAULT_CONSENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_STALE_MS = 24 * 60 * 60 * 1000;

export class LocationAwareness {
    constructor() {
        this._locations = new Map();
        this._consents = new Map();
        this._pendingRequests = new Map();

        this._restored = false;
        this._lastPersistAt = 0;
        this._persistIntervalMs = 30000;
        this._dirtySessions = new Set();

        this.metrics = {
            consentRequests: 0, consentGrants: 0, consentRevokes: 0,
            locationUpdates: 0, locationClears: 0, reverseGeocodeCalls: 0,
            reverseGeocodeErrors: 0, staleLocations: 0, restoredFromDb: 0,
        };
    }

    async initialize(characterConfig = {}) {
        await this._restoreFromDatabase();
        try { systemCore.onEvent((event) => this._onSystemEvent(event)); } catch (_) {}
        systemCore.logSystem(`📍 LocationAwareness V1.3.1 inicializado (con dirección exacta)`);
    }

    _onSystemEvent(event) {
        if (!event || !event.type) return;
        if (event.type === 'user_message_integrated' && event.data?.sessionId) {
            const sessionId = event.data.sessionId;
            if (!this.hasDecidedConsent(sessionId)) {
                this.requestConsent(sessionId, 'first_interaction');
            }
        }
    }

    requestConsent(sessionId, reason = 'unknown') {
        if (!sessionId || this.hasConsent(sessionId)) return null;
        const now = Date.now();
        const request = { sessionId, requestedAt: now, reason };
        this._pendingRequests.set(sessionId, request);
        this.metrics.consentRequests++;
        systemCore.dispatchEvent('location_consent_requested', { sessionId, reason, at: now });
        return request;
    }

    grantConsent(sessionId, { source = 'user', durationMs = null } = {}) {
        if (!sessionId) return false;
        const now = Date.now();
        const ttl = durationMs ?? tuning('locationAwareness.consentTTLMs', DEFAULT_CONSENT_TTL_MS);
        this._consents.set(sessionId, {
            granted: true, grantedAt: now, source, expiresAt: now + ttl,
        });
        this._pendingRequests.delete(sessionId);
        this.metrics.consentGrants++;
        this._dirtySessions.add(sessionId);
        systemCore.dispatchEvent('location_consent_granted', { sessionId, source, grantedAt: now, expiresAt: now + ttl });
        return true;
    }

    revokeConsent(sessionId, reason = 'user_revoked') {
        if (!sessionId) return false;
        if (!this._consents.has(sessionId) && !this._locations.has(sessionId)) return false;
        this._consents.delete(sessionId);
        this._locations.delete(sessionId);
        this._pendingRequests.delete(sessionId);
        this.metrics.consentRevokes++;
        this._dirtySessions.add(sessionId);
        systemCore.dispatchEvent('location_consent_revoked', { sessionId, reason, at: Date.now() });
        return true;
    }

    hasConsent(sessionId) {
        if (!sessionId) return false;
        const c = this._consents.get(sessionId);
        if (!c || !c.granted) return false;
        if (c.expiresAt && Date.now() > c.expiresAt) {
            this._consents.delete(sessionId);
            this._dirtySessions.add(sessionId);
            return false;
        }
        return true;
    }

    hasDecidedConsent(sessionId) {
        return this._consents.has(sessionId) || this._pendingRequests.has(sessionId);
    }

    getConsent(sessionId) {
        return this._consents.get(sessionId) || null;
    }

    async updateLocation(sessionId, coords) {
        if (!sessionId) return { ok: false, error: 'sessionId required' };
        if (!coords || typeof coords.lat !== 'number' || typeof coords.lng !== 'number') {
            return { ok: false, error: 'lat y lng numéricos requeridos' };
        }
        if (Math.abs(coords.lat) > 90 || Math.abs(coords.lng) > 180) {
            return { ok: false, error: 'coordenadas fuera de rango' };
        }
        if (!this.hasConsent(sessionId)) {
            return { ok: false, error: 'sin_consentimiento' };
        }

        const now = Date.now();
        let location = {
            lat: coords.lat,
            lng: coords.lng,
            accuracy: coords.accuracy ?? null,
            source: coords.source || 'gps',
            updatedAt: now,
            place: null,
            placeName: null, // Dirección exacta devuelta por Mapbox
            address: null,   // Calle/Avenida si Mapbox la separa
            city: null,
            region: null,
            country: null,
            countryCode: null,
            timezone: null,
            metadata: coords.metadata || null,
            enrichmentError: null,
        };

        if (tuning('locationAwareness.reverseGeocodeOnUpdate', true)) {
            try {
                const apiCC = systemCore.modules.get('apiControlCenter');
                if (apiCC?.execute) {
                    const r = await apiCC.execute('mapbox_reverse', {
                        lat: coords.lat, lng: coords.lng, language: 'es',
                    });
                    
                    this.metrics.reverseGeocodeCalls++;
                    
                    if (r?.ok && r.data) {
                        const d = r.data;
                        
                        // Extraer la dirección exacta
                        let exactAddress = d.address || null;
                        if (!exactAddress && d.place_name) {
                            // Tomamos la primera parte del place_name (antes de la primera coma)
                            // que suele ser la calle y el número.
                            const parts = d.place_name.split(',');
                            exactAddress = parts[0].trim();
                        }

                        location = {
                            ...location,
                            place: d.place || null,
                            placeName: d.place_name || null,
                            address: exactAddress, // Ahora sí guarda la calle exacta
                            city: d.city || null,
                            region: d.region || null,
                            country: d.country || null,
                            countryCode: d.country_code || null,
                            timezone: d.timezone || null,
                        };
                    } else {
                        location.enrichmentError = r?.error || 'mapbox_reverse_failed';
                    }
                } else {
                    location.enrichmentError = 'apiControlCenter_no_disponible';
                }
            } catch (err) {
                this.metrics.reverseGeocodeErrors++;
                location.enrichmentError = err.message;
                if (process.env.VERBOSE_LOGS === 'true') {
                    systemCore.logSystem(`⚠️ LocationAwareness reverse-geocode: ${err.message}`, 'warning');
                }
            }
        }

        this._locations.set(sessionId, location);
        this.metrics.locationUpdates++;
        this._dirtySessions.add(sessionId);

        systemCore.dispatchEvent('location_updated', {
            sessionId,
            location: {
                lat: location.lat, lng: location.lng, city: location.city,
                country: location.country, place: location.place,
                address: location.address, // Emitir también la dirección
            },
            at: now,
        });

        return { ok: true, location };
    }

    getLocation(sessionId) {
        if (!sessionId || !this.hasConsent(sessionId)) return null;
        const loc = this._locations.get(sessionId);
        if (!loc) return null;

        const maxStale = tuning('locationAwareness.maxStaleMs', DEFAULT_MAX_STALE_MS);
        const ageMs = Date.now() - loc.updatedAt;

        if (ageMs > maxStale) {
            this.metrics.staleLocations++;
            return { ...loc, _stale: true, _ageMs: ageMs };
        }
        return { ...loc, _stale: false, _ageMs: ageMs };
    }

    getContextSummary(sessionId) {
        const loc = this.getLocation(sessionId);
        if (!loc || loc._stale) return null;

        const parts = [];
        if (loc.city) parts.push(loc.city);
        if (loc.region && loc.region !== loc.city) parts.push(loc.region);
        if (loc.country) parts.push(loc.country);
        const placeStr = parts.length > 0 ? parts.join(', ') : `${loc.lat.toFixed(2)}, ${loc.lng.toFixed(2)}`;

        return {
            place: placeStr,
            placeName: loc.placeName || null,
            address: loc.address || null,
            city: loc.city,
            region: loc.region,
            country: loc.country,
            countryCode: loc.countryCode,
            timezone: loc.timezone,
            lat: loc.lat,
            lng: loc.lng,
            ageMinutes: Math.round(loc._ageMs / 60000),
            summary: `El usuario está en ${loc.address || placeStr}`,
            enrichmentError: loc.enrichmentError || null,
        };
    }

    clearLocation(sessionId, reason = 'manual_clear') {
        if (!sessionId) return false;
        if (this._locations.has(sessionId)) {
            this._locations.delete(sessionId);
            this.metrics.locationClears++;
            this._dirtySessions.add(sessionId);
            systemCore.dispatchEvent('location_cleared', { sessionId, reason, at: Date.now() });
            return true;
        }
        return false;
    }

    getSessionsWithLocation() {
        const out = [];
        const maxStale = tuning('locationAwareness.maxStaleMs', DEFAULT_MAX_STALE_MS);
        const now = Date.now();
        for (const [sessionId] of this._locations) {
            if (!this.hasConsent(sessionId)) continue;
            const loc = this._locations.get(sessionId);
            if (now - loc.updatedAt > maxStale) continue;
            out.push({ sessionId, location: loc });
        }
        return out;
    }

    async _restoreFromDatabase() {
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.db?.all !== 'function') return;

        try {
            await systemCore.database.db.exec(`
                CREATE TABLE IF NOT EXISTS usuario_ubicaciones (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT UNIQUE NOT NULL,
                    consent_granted INTEGER DEFAULT 0,
                    consent_granted_at INTEGER,
                    consent_source TEXT,
                    consent_expires_at INTEGER,
                    lat REAL,
                    lng REAL,
                    accuracy REAL,
                    source TEXT,
                    place TEXT,
                    place_name TEXT,
                    address TEXT,
                    city TEXT,
                    region TEXT,
                    country TEXT,
                    country_code TEXT,
                    timezone TEXT,
                    metadata TEXT,
                    updated_at INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_ubic_updated ON usuario_ubicaciones(updated_at DESC);
            `);

            // Añadir columnas si la tabla ya existía de antemano
            try { await systemCore.database.db.exec(`ALTER TABLE usuario_ubicaciones ADD COLUMN place_name TEXT;`); } catch (_) {}
            try { await systemCore.database.db.exec(`ALTER TABLE usuario_ubicaciones ADD COLUMN address TEXT;`); } catch (_) {}

            const rows = await systemCore.database.db.all(
                `SELECT * FROM usuario_ubicaciones ORDER BY updated_at DESC LIMIT 500`
            );

            for (const row of rows) {
                const sid = row.session_id;
                if (row.consent_granted) {
                    this._consents.set(sid, {
                        granted: true, grantedAt: row.consent_granted_at || 0,
                        source: row.consent_source || 'restored', expiresAt: row.consent_expires_at || null,
                    });
                }

                if (typeof row.lat === 'number' && typeof row.lng === 'number') {
                    let meta = null;
                    try { meta = row.metadata ? JSON.parse(row.metadata) : null; } catch (_) {}
                    this._locations.set(sid, {
                        lat: row.lat, lng: row.lng, accuracy: row.accuracy ?? null,
                        source: row.source || 'restored', updatedAt: row.updated_at || 0,
                        place: row.place || null,
                        placeName: row.place_name || null,
                        address: row.address || null,
                        city: row.city || null, region: row.region || null,
                        country: row.country || null, countryCode: row.country_code || null,
                        timezone: row.timezone || null, metadata: meta, enrichmentError: null,
                    });
                }
                this.metrics.restoredFromDb++;
            }
            this._restored = true;
        } catch (err) {
            systemCore.logSystem(`⚠️ LocationAwareness restoreFromDatabase: ${err.message}`, 'warning');
        }
    }

    async _persistDirty() {
        if (this._dirtySessions.size === 0) return;
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.db?.run !== 'function') return;

        const now = Date.now();
        if (now - this._lastPersistAt < this._persistIntervalMs) return;
        this._lastPersistAt = now;

        const sessions = Array.from(this._dirtySessions);
        this._dirtySessions.clear();

        for (const sid of sessions) {
            try {
                const consent = this._consents.get(sid);
                const loc = this._locations.get(sid);

                if (!consent && !loc) {
                    await systemCore.database.db.run(`DELETE FROM usuario_ubicaciones WHERE session_id = ?`, [sid]);
                    continue;
                }

                const metadataStr = loc?.metadata ? JSON.stringify(loc.metadata) : null;

                await systemCore.database.db.run(
                    `INSERT INTO usuario_ubicaciones
                        (session_id, consent_granted, consent_granted_at, consent_source,
                         consent_expires_at, lat, lng, accuracy, source, place, place_name,
                         address, city, region, country, country_code, timezone, metadata, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(session_id) DO UPDATE SET
                        consent_granted = excluded.consent_granted, consent_granted_at = excluded.consent_granted_at,
                        consent_source = excluded.consent_source, consent_expires_at = excluded.consent_expires_at,
                        lat = excluded.lat, lng = excluded.lng, accuracy = excluded.accuracy, source = excluded.source,
                        place = excluded.place, place_name = excluded.place_name, address = excluded.address,
                        city = excluded.city, region = excluded.region,
                        country = excluded.country, country_code = excluded.country_code,
                        timezone = excluded.timezone, metadata = excluded.metadata, updated_at = excluded.updated_at`,
                    [
                        sid, consent?.granted ? 1 : 0, consent?.grantedAt || null, consent?.source || null,
                        consent?.expiresAt || null, loc?.lat ?? null, loc?.lng ?? null, loc?.accuracy ?? null,
                        loc?.source ?? null, loc?.place ?? null, loc?.placeName ?? null, loc?.address ?? null,
                        loc?.city ?? null, loc?.region ?? null, loc?.country ?? null, loc?.countryCode ?? null,
                        loc?.timezone ?? null, metadataStr, loc?.updatedAt || now,
                    ]
                );
            } catch (err) {
                if (process.env.VERBOSE_LOGS === 'true') {
                    systemCore.logSystem(`⚠️ LocationAwareness persist(${sid}): ${err.message}`, 'warning');
                }
            }
        }
    }

    update() { this._persistDirty().catch(() => {}); return this.getState(); }
    updateSlow() {}

    getState() {
        return {
            initialized: this._restored,
            consentsCount: this._consents.size,
            locationsCount: this._locations.size,
            pendingRequestsCount: this._pendingRequests.size,
            metrics: { ...this.metrics },
            requireConsent: tuning('locationAwareness.requireConsent', true),
        };
    }

    exportData() { return this.getState(); }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}

    reset() {
        this._locations.clear();
        this._consents.clear();
        this._pendingRequests.clear();
        this._dirtySessions.clear();
        this.metrics = {
            consentRequests: 0, consentGrants: 0, consentRevokes: 0, locationUpdates: 0,
            locationClears: 0, reverseGeocodeCalls: 0, reverseGeocodeErrors: 0,
            staleLocations: 0, restoredFromDb: 0,
        };
    }
}

export const locationAwareness = new LocationAwareness();
export default locationAwareness;
