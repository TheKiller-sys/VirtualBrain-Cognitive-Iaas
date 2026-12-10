// src/modules/CommunityBridge.js
// V5.0 — CommunityBridge: conexión HTTP entre instancias.

import { systemCore } from '../core/SystemCore.js';

export class CommunityBridge {
    constructor() {
        this.peers = new Map();  // peerId → { url, token, lastPing, status }
        this.outboundQueue = [];
        this.maxQueue = 100;
        this._lastHeartbeatAt = 0;
        this._heartbeatIntervalMs = 30000;
        this._lastFetchAt = 0;
        this._fetchIntervalMs = 10000;
        this.config = {};
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        // Cargar peers desde env
        const peersEnv = process.env.PEERS || '';
        if (peersEnv) {
            for (const entry of peersEnv.split(',')) {
                const [id, url, token] = entry.split('|').map(s => s.trim());
                if (id && url) {
                    this.addPeer({ id, url, token });
                }
            }
        }

        systemCore.logSystem(`🌉 CommunityBridge inicializado — ${this.peers.size} peers configurados`);
    }

    addPeer({ id, url, token = null }) {
        if (!id || !url) return false;
        this.peers.set(id, {
            id, url: url.replace(/\/$/, ''),
            token,
            addedAt: Date.now(),
            lastPing: null,
            status: 'unknown',
            messagesSent: 0,
            messagesReceived: 0,
        });
        return true;
    }

    removePeer(id) {
        return this.peers.delete(id);
    }

    getPeers() { return Array.from(this.peers.values()); }

    update(input, deltaTime) {
        // Heartbeat periódico
        const now = Date.now();
        if (now - this._lastHeartbeatAt > this._heartbeatIntervalMs) {
            this._lastHeartbeatAt = now;
            this._heartbeatAll();
        }

        // Fetch mensajes periódicamente
        if (now - this._lastFetchAt > this._fetchIntervalMs) {
            this._lastFetchAt = now;
            this._fetchAll();
        }

        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    async _heartbeatAll() {
        for (const peer of this.peers.values()) {
            try {
                const r = await fetch(`${peer.url}/api/health`, {
                    method: 'GET',
                    headers: { 'Accept': 'application/json' },
                    signal: AbortSignal.timeout(5000),
                });
                if (r.ok) {
                    peer.status = 'online';
                    peer.lastPing = Date.now();
                } else {
                    peer.status = 'error';
                }
            } catch (_) {
                peer.status = 'offline';
            }
        }
    }

    async _fetchAll() {
        const comm = systemCore.modules.get('communityProtocol');
        if (!comm) return;
        const myId = comm.getMyId?.() || comm.getState?.()?.myId;

        for (const peer of this.peers.values()) {
            if (peer.status !== 'online') continue;

            try {
                const headers = { 'Accept': 'application/json' };
                if (peer.token) headers['X-Peer-Token'] = peer.token;

                const r = await fetch(`${peer.url}/api/peer/outbox`, {
                    method: 'GET',
                    headers,
                    signal: AbortSignal.timeout(8000),
                });

                if (r.ok) {
                    const data = await r.json();
                    const messages = data.messages || [];
                    for (const msg of messages) {
                        if (msg.to && msg.to !== myId) continue;
                        comm.receiveMessage(msg);
                        peer.messagesReceived++;
                    }
                }
            } catch (_) {}
        }
    }

    async sendToPeer(peerId, message) {
        const peer = this.peers.get(peerId);
        if (!peer) return false;

        try {
            const headers = { 'Content-Type': 'application/json' };
            if (peer.token) headers['X-Peer-Token'] = peer.token;

            const r = await fetch(`${peer.url}/api/peer/inbox`, {
                method: 'POST',
                headers,
                body: JSON.stringify(message),
                signal: AbortSignal.timeout(8000),
            });
            if (r.ok) {
                peer.messagesSent++;
                return true;
            }
        } catch (_) {}
        return false;
    }

    getState() {
        return {
            peersCount: this.peers.size,
            peers: this.getPeers().map(p => ({
                id: p.id, url: p.url, status: p.status,
                lastPing: p.lastPing,
                messagesSent: p.messagesSent,
                messagesReceived: p.messagesReceived,
            })),
            outboundQueue: this.outboundQueue.length,
        };
    }

    exportData() { return this.getState(); }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
    reset() { this.peers.clear(); }
}

systemCore.registerModule('communityBridge', new CommunityBridge());
