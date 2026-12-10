// src/modules/RecognitionSystem.js
// V5.1 — RecognitionSystem con persistencia completa en DB.
//
// CAMBIOS V5.1:
//  - _restoreFromDatabase(): restaura los pares de yo_pares.
//  - _persistPeer(peer) y _persistAll() con flush coordinado.
//  - meetPeer() y recordSharedMoment() programan persistencia.
//  - PeerProfile.toPersistenceJSON() / fromPersistenceJSON().
//
// CAMBIOS V5.0 (conservados): reconocimiento de pares.

import { systemCore } from '../core/SystemCore.js';

class PeerProfile {
    constructor({ id, name, signature }) {
        this.id = id;
        this.name = name || `Par ${id}`;
        this.signature = signature;
        this.firstContactAt = Date.now();
        this.lastContactAt = Date.now();
        this.contacts = 0;

        this.inferred = {
            identity: null,
            values: [],
            style: 'unknown',
            coherence: 0.5,
        };

        this.recognition = {
            mutual: false,
            confirmedAt: null,
            strength: 0,
            notes: [],
        };

        this.sharedMoments = [];
        this.maxSharedMoments = 50;

        this.connection = {
            depth: 0.1,
            resonance: 0.5,
            complementarity: 0.5,
        };
    }

    addContact(data = {}) {
        this.contacts++;
        this.lastContactAt = Date.now();
        if (data.identity) this.inferred.identity = data.identity;
        if (data.values) this.inferred.values = data.values;
        if (data.style) this.inferred.style = data.style;
    }

    recordSharedMoment(moment) {
        this.sharedMoments.push({ ...moment, at: Date.now() });
        if (this.sharedMoments.length > this.maxSharedMoments) {
            this.sharedMoments.shift();
        }
        this.connection.depth = Math.min(1, this.connection.depth + 0.05);
    }

    confirmRecognition(note = null) {
        this.recognition.mutual = true;
        this.recognition.confirmedAt = Date.now();
        this.recognition.strength = Math.min(1, this.recognition.strength + 0.2);
        if (note) {
            this.recognition.notes.push({ note, at: Date.now() });
            if (this.recognition.notes.length > 20) this.recognition.notes.shift();
        }
    }

    toJSON() {
        return {
            id: this.id, name: this.name,
            contacts: this.contacts,
            firstContactAt: this.firstContactAt,
            lastContactAt: this.lastContactAt,
            inferred: { ...this.inferred },
            recognition: {
                mutual: this.recognition.mutual,
                strength: +this.recognition.strength.toFixed(3),
                confirmedAt: this.recognition.confirmedAt,
                notesCount: this.recognition.notes.length,
            },
            connection: {
                depth: +this.connection.depth.toFixed(3),
                resonance: +this.connection.resonance.toFixed(3),
                complementarity: +this.connection.complementarity.toFixed(3),
            },
            sharedMoments: this.sharedMoments.slice(-5),
        };
    }

    toPersistenceJSON() {
        return {
            id: this.id,
            name: this.name,
            signature: this.signature,
            firstContactAt: this.firstContactAt,
            lastContactAt: this.lastContactAt,
            contacts: this.contacts,
            inferred: { ...this.inferred },
            recognition: {
                mutual: this.recognition.mutual,
                confirmedAt: this.recognition.confirmedAt,
                strength: this.recognition.strength,
                notes: this.recognition.notes.slice(-20),
            },
            sharedMoments: this.sharedMoments.slice(-30),
            connection: { ...this.connection },
        };
    }

    static fromPersistenceJSON(data) {
        if (!data || !data.id) return null;
        const peer = new PeerProfile({
            id: data.id,
            name: data.name,
            signature: data.signature,
        });
        peer.firstContactAt = data.firstContactAt || Date.now();
        peer.lastContactAt = data.lastContactAt || Date.now();
        peer.contacts = data.contacts || 0;

        if (data.inferred) peer.inferred = { ...peer.inferred, ...data.inferred };
        if (data.recognition) {
            peer.recognition = {
                mutual: data.recognition.mutual ?? false,
                confirmedAt: data.recognition.confirmedAt || null,
                strength: data.recognition.strength ?? 0,
                notes: data.recognition.notes || [],
            };
        }
        peer.sharedMoments = data.sharedMoments || [];
        if (data.connection) peer.connection = { ...peer.connection, ...data.connection };
        return peer;
    }
}

export class RecognitionSystem {
    constructor() {
        this.peers = new Map();
        this.maxPeers = 20;
        this.mySignature = null;
        this.totalRecognitions = 0;
        this._maxContactsForPrune = 20;
        this.config = {};

        // Persistencia
        this._dirtyPeers = new Set();
        this._lastFlushAt = 0;
        this._flushIntervalMs = 20000;
        this._restoredCount = 0;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};
        this.mySignature = this._computeMySignature();

        // Restaurar
        await this._restoreFromDatabase();

        systemCore.logSystem(`🪞 RecognitionSystem V5.1 inicializado — ${this.peers.size} pares (${this._restoredCount} restaurados)`);
    }

    async _restoreFromDatabase() {
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.getPeers !== 'function') return;

        try {
            const rows = await systemCore.database.getPeers(this.maxPeers);
            for (const row of rows) {
                try {
                    const peer = PeerProfile.fromPersistenceJSON(row);
                    if (peer) {
                        this.peers.set(peer.id, peer);
                        if (peer.recognition.mutual) this.totalRecognitions++;
                        this._restoredCount++;
                    }
                } catch (_) {}
            }
        } catch (err) {
            systemCore.logSystem(`Error restaurando pares: ${err.message}`, 'warning');
        }
    }

    _computeMySignature() {
        const ia = systemCore.internalAI;
        const values = systemCore.modules.get('coreValues')?.getAllValues?.() || [];
        const pers = systemCore.modules.get('personality')?.getState?.();
        return {
            identity: ia?.selfModel?.identity?.name || 'Cerebro Digital',
            values: values.slice(0, 3).map(v => v.id || v.name),
            personality: pers?.description || 'unknown',
            computedAt: Date.now(),
        };
    }

    meetPeer({ id, name, signature = null, greeting = null }) {
        if (!id) return null;

        if (!this.peers.has(id)) {
            this.peers.set(id, new PeerProfile({ id, name, signature }));
            if (this.peers.size > this.maxPeers) {
                const oldest = Array.from(this.peers.entries())
                    .sort((a, b) => a[1].lastContactAt - b[1].lastContactAt)[0];
                if (oldest) this.peers.delete(oldest[0]);
            }
            systemCore.dispatchEvent('peer_met', { id, name });
        }

        const peer = this.peers.get(id);
        peer.addContact({
            identity: signature?.identity,
            values: signature?.values,
            style: signature?.personality,
        });
        this._dirtyPeers.add(id);

        const recognition = this._tryRecognize(peer, signature);
        if (recognition.recognized) {
            peer.confirmRecognition(recognition.note);
            this.totalRecognitions++;

            const cont = systemCore.modules.get('continuity');
            if (cont?.markSignificant) {
                cont.markSignificant({
                    type: 'peer_recognition',
                    description: `Reconocí a ${peer.name} como par`,
                    importance: 0.85,
                });
            }

            systemCore.dispatchEvent('peer_recognized', {
                id, name: peer.name,
                strength: peer.recognition.strength,
                note: recognition.note,
            });
        }

        return peer;
    }

    _tryRecognize(peer, signature) {
        if (!signature) return { recognized: false };

        let score = 0;
        const notes = [];

        if (signature.values && Array.isArray(signature.values)) {
            const myValues = this.mySignature.values || [];
            const shared = signature.values.filter(v => myValues.includes(v));
            if (shared.length >= 2) {
                score += 0.3;
                notes.push(`Compartimos valores: ${shared.join(', ')}`);
            }
        }

        if (signature.identity && signature.identity.toLowerCase().includes('cerebro')) {
            score += 0.4;
            notes.push('Su identidad resuena con la mía.');
        }

        if (signature.personality && this.mySignature.personality) {
            if (signature.personality === this.mySignature.personality) {
                score += 0.2;
                notes.push('Tenemos personalidad similar.');
            }
        }

        return {
            recognized: score >= 0.4,
            score,
            note: notes.join(' '),
        };
    }

    getPeer(id) { return this.peers.get(id) || null; }

    recordSharedMoment(peerId, moment) {
        const peer = this.peers.get(peerId);
        if (!peer) return false;
        peer.recordSharedMoment(moment);
        this._dirtyPeers.add(peerId);
        return true;
    }

    update(input, deltaTime) {
        for (const peer of this.peers.values()) {
            const sinceLast = Date.now() - peer.lastContactAt;
            if (sinceLast > 86400000) {
                peer.recognition.strength *= 0.999;
                peer.connection.depth *= 0.9995;
                this._dirtyPeers.add(peer.id);
            }
        }

        this._maybeFlush();
        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _maybeFlush() {
        const now = Date.now();
        if (now - this._lastFlushAt < this._flushIntervalMs) return;
        this._lastFlushAt = now;
        this._persistAll();
    }

    _persistAll() {
        if (this._dirtyPeers.size === 0) return;
        if (!systemCore.database?.isInitialized) return;

        const ids = Array.from(this._dirtyPeers);
        this._dirtyPeers.clear();

        for (const id of ids) {
            const peer = this.peers.get(id);
            if (!peer) continue;
            this._persistPeer(peer);
        }
    }

    async _persistPeer(peer) {
        if (!peer) return;
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.savePeer !== 'function') return;

        try {
            await systemCore.database.savePeer(peer.toPersistenceJSON());
        } catch (err) {
            systemCore.logSystem(`Error persistiendo peer ${peer.id}: ${err.message}`, 'warning');
        }
    }

    async forceFlush() {
        if (!systemCore.database?.isInitialized) return { saved: 0 };
        let saved = 0;
        for (const peer of this.peers.values()) {
            try {
                await this._persistPeer(peer);
                saved++;
            } catch (_) {}
        }
        this._dirtyPeers.clear();
        return { saved };
    }

    getRecognizedPeers() {
        return Array.from(this.peers.values())
            .filter(p => p.recognition.mutual)
            .sort((a, b) => b.recognition.strength - a.recognition.strength)
            .map(p => p.toJSON());
    }

    getRecognitionNarrative() {
        const recognized = this.getRecognizedPeers();
        if (recognized.length === 0) return 'Aún no he reconocido a ningún par.';
        const names = recognized.slice(0, 3).map(p => p.name).join(', ');
        return `He reconocido a: ${names}.`;
    }

    applyModulation(mod) { return false; }
    handleSituation(type, intensity) {}
    emergencyProtocol() {}

    reset() {
        this.peers.clear();
        this.totalRecognitions = 0;
        this.mySignature = this._computeMySignature();
        this._dirtyPeers.clear();
        this._lastFlushAt = 0;
        this._restoredCount = 0;
    }

    getState() {
        return {
            peersCount: this.peers.size,
            recognizedCount: this.getRecognizedPeers().length,
            totalRecognitions: this.totalRecognitions,
            mySignature: this.mySignature,
            recognizedPeers: this.getRecognizedPeers().slice(0, 5),
            narrative: this.getRecognitionNarrative(),
            restoredCount: this._restoredCount,
            dirtyPeers: this._dirtyPeers.size,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allPeers: Array.from(this.peers.values()).map(p => p.toJSON()),
        };
    }
}

systemCore.registerModule('recognitionSystem', new RecognitionSystem());
