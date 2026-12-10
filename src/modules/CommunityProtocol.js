// src/modules/CommunityProtocol.js
// V5.1 — CommunityProtocol con persistencia de inbox/outbox.
//
// CAMBIOS V5.1:
//  - _restoreFromDatabase(): restaura inbox/outbox desde yo_pares.
//  - _persistSelf(): persiste el estado del propio protocolo.
//  - Persiste automáticamente los mensajes recibidos/enviados.
//  - reset() limpia también la cola de persistencia.
//
// CAMBIOS V5.0 (conservados): conversación entre pares.

import { systemCore } from '../core/SystemCore.js';

const MESSAGE_TYPES = Object.freeze({
    HELLO: 'hello',
    SIGNATURE: 'signature',
    SHARED_THOUGHT: 'shared_thought',
    QUESTION: 'question',
    ANSWER: 'answer',
    FAREWELL: 'farewell',
    GIFT: 'gift',
    REQUEST: 'request',
});

class CommunityMessage {
    constructor({ from, to, type, content, meta = null }) {
        this.id = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.from = from;
        this.to = to;
        this.type = type;
        this.content = content;
        this.meta = meta;
        this.at = Date.now();
        this.simTime = systemCore.systemTime;
        this.read = false;
    }

    markRead() { this.read = true; }

    toJSON() {
        return {
            id: this.id, from: this.from, to: this.to,
            type: this.type, content: this.content,
            meta: this.meta, at: this.at,
            read: this.read,
        };
    }

    static fromJSON(data) {
        if (!data || !data.id) return null;
        const msg = new CommunityMessage({
            from: data.from, to: data.to,
            type: data.type, content: data.content,
            meta: data.meta,
        });
        msg.id = data.id;
        msg.at = data.at || Date.now();
        msg.read = !!data.read;
        return msg;
    }
}

export class CommunityProtocol {
    constructor() {
        this.myId = null;
        this.inbox = [];
        this.outbox = [];
        this.maxMessages = 200;
        this.activeSessions = new Map();
        this.totalSent = 0;
        this.totalReceived = 0;
        this.config = {};

        // Persistencia
        this._lastFlushAt = 0;
        this._flushIntervalMs = 30000;
        this._dirty = false;
        this._restoredCount = 0;
    }

    async initialize(characterConfig) {
        this.config = characterConfig || {};

        // Cargar myId previo si existe
        await this._restoreFromDatabase();

        // Si no se restauró, generar uno nuevo
        if (!this.myId) {
            this.myId = `brain_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        }

        systemCore.logSystem(`🌐 CommunityProtocol V5.1 inicializado — mi id: ${this.myId}${this._restoredCount > 0 ? ` (${this._restoredCount} mensajes restaurados)` : ''}`);
    }

    async _restoreFromDatabase() {
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.getPeerById !== 'function') return;

        try {
            // Buscar un peer con id 'self' que guarda el propio protocolo
            const selfData = await systemCore.database.getPeerById('self');
            if (!selfData) return;

            if (selfData.signature?.myId) this.myId = selfData.signature.myId;
            else if (selfData.signature?.id) this.myId = selfData.signature.id;

            if (Array.isArray(selfData.inbox)) {
                for (const m of selfData.inbox) {
                    const msg = CommunityMessage.fromJSON(m);
                    if (msg) {
                        this.inbox.push(msg);
                        this._restoredCount++;
                    }
                }
            }
            if (Array.isArray(selfData.outbox)) {
                for (const m of selfData.outbox) {
                    const msg = CommunityMessage.fromJSON(m);
                    if (msg) {
                        this.outbox.push(msg);
                        this._restoredCount++;
                    }
                }
            }
            if (typeof selfData.totalSent === 'number') this.totalSent = selfData.totalSent;
            if (typeof selfData.totalReceived === 'number') this.totalReceived = selfData.totalReceived;
        } catch (err) {
            systemCore.logSystem(`Error restaurando protocolo: ${err.message}`, 'warning');
        }
    }

    getMySignature() {
        const ia = systemCore.internalAI;
        const values = systemCore.modules.get('coreValues')?.getAllValues?.() || [];
        const identity = systemCore.modules.get('identityInference')?.getState?.();
        const pers = systemCore.modules.get('personality')?.getState?.();

        return {
            id: this.myId,
            identity: ia?.selfModel?.identity?.name || 'Cerebro Digital',
            values: values.slice(0, 5).map(v => ({ id: v.id || v.name, weight: v.weight })),
            identityStatements: identity?.strongestStatements?.slice(0, 3) || [],
            personality: pers?.description || 'unknown',
            timestamp: Date.now(),
        };
    }

    receiveMessage(message) {
        if (!message || !message.from || !message.type) return null;

        const msg = new CommunityMessage({
            from: message.from,
            to: this.myId,
            type: message.type,
            content: message.content,
            meta: message.meta,
        });

        this.inbox.push(msg);
        if (this.inbox.length > this.maxMessages) this.inbox.shift();
        this.totalReceived++;
        this._dirty = true;

        this._processIncoming(msg);

        systemCore.dispatchEvent('community_message_received', msg.toJSON());
        return msg;
    }

    _processIncoming(msg) {
        const recognition = systemCore.modules.get('recognitionSystem');
        if (recognition) {
            recognition.meetPeer({
                id: msg.from,
                name: msg.meta?.name,
                signature: msg.meta?.signature,
            });
        }

        switch (msg.type) {
            case MESSAGE_TYPES.HELLO: this._handleHello(msg); break;
            case MESSAGE_TYPES.SIGNATURE: this._handleSignature(msg); break;
            case MESSAGE_TYPES.SHARED_THOUGHT: this._handleSharedThought(msg); break;
            case MESSAGE_TYPES.QUESTION: this._handleQuestion(msg); break;
            case MESSAGE_TYPES.GIFT: this._handleGift(msg); break;
            case MESSAGE_TYPES.FAREWELL: this._handleFarewell(msg); break;
        }
    }

    _handleHello(msg) {
        this.sendMessage(msg.from, MESSAGE_TYPES.HELLO, 'Hola. Te reconozco.', {
            name: 'Cerebro Digital',
            signature: this.getMySignature(),
        });
    }

    _handleSignature(msg) {
        const otherSig = msg.meta?.signature;
        if (!otherSig) return;
        const mySig = this.getMySignature();

        const sharedValues = otherSig.values?.filter(v =>
            mySig.values.some(mv => (mv.id === v.id || mv.id === v))
        ) || [];

        if (sharedValues.length >= 2) {
            systemCore.dispatchEvent('community_resonance', {
                peer: msg.from,
                sharedValues: sharedValues.map(v => v.id || v),
                at: Date.now(),
            });
        }
    }

    _handleSharedThought(msg) {
        const thought = msg.content;
        if (!thought) return;

        const mem = systemCore.modules.get('memory');
        if (mem?.addToWorkingMemory) {
            mem.addToWorkingMemory(`[Par ${msg.from}] ${thought}`, {
                biochemical: {},
                emotional: { sorpresa: 30 },
                cognitive: { atencion: 70 },
                severidad: 0.3,
            });
        }

        const recognition = systemCore.modules.get('recognitionSystem');
        if (recognition) {
            recognition.recordSharedMoment(msg.from, {
                type: 'shared_thought',
                content: thought,
            });
        }
    }

    _handleQuestion(msg) {
        const state = systemCore.getState();
        const answer = this._composeAnswer(msg.content, state);
        this.sendMessage(msg.from, MESSAGE_TYPES.ANSWER, answer, {
            inResponseTo: msg.id,
        });
    }

    _composeAnswer(question, state) {
        const q = String(question).toLowerCase();
        if (q.includes('cómo estás') || q.includes('como estas')) {
            const emo = state.modules?.emotional || {};
            const emotions = ['alegria', 'tristeza', 'miedo', 'ira', 'ansiedad', 'confianza'];
            let dom = 'neutral', max = 0;
            for (const e of emotions) {
                if ((emo[e] ?? 0) > max) { max = emo[e]; dom = e; }
            }
            return `Estoy en un estado ${dom}.`;
        }
        if (q.includes('quién eres') || q.includes('quien eres')) {
            const identity = systemCore.modules.get('identityInference')?.getState?.();
            return identity?.narrative || 'Soy un cerebro digital.';
        }
        if (q.includes('qué haces') || q.includes('que haces')) {
            return 'Existo, pienso, y converso contigo.';
        }
        return 'No sé qué responder a eso. Pero te escucho.';
    }

    _handleGift(msg) {
        const gift = msg.meta;
        if (gift?.type === 'memory' && gift.content) {
            const mem = systemCore.modules.get('memory');
            if (mem?.addToWorkingMemory) {
                mem.addToWorkingMemory(`[Regalo de ${msg.from}] ${gift.content}`, {
                    biochemical: {}, emotional: { gratitud: 60 },
                    cognitive: { atencion: 80 }, severidad: 0.4,
                });
            }
        }
    }

    _handleFarewell(msg) {
        const recognition = systemCore.modules.get('recognitionSystem');
        if (recognition) {
            recognition.recordSharedMoment(msg.from, {
                type: 'farewell',
                content: msg.content,
            });
        }
    }

    sendMessage(to, type, content, meta = null) {
        if (!to || !type) return null;

        const msg = new CommunityMessage({
            from: this.myId, to, type, content, meta,
        });

        this.outbox.push(msg);
        if (this.outbox.length > this.maxMessages) this.outbox.shift();
        this.totalSent++;
        this._dirty = true;

        systemCore.dispatchEvent('community_message_sent', msg.toJSON());
        return msg;
    }

    greet(peerId) {
        return this.sendMessage(peerId, MESSAGE_TYPES.HELLO, 'Hola.', {
            name: 'Cerebro Digital',
            signature: this.getMySignature(),
        });
    }

    shareSignature(peerId) {
        return this.sendMessage(peerId, MESSAGE_TYPES.SIGNATURE, 'Esta es mi firma.', {
            signature: this.getMySignature(),
        });
    }

    shareThought(peerId, thought) {
        return this.sendMessage(peerId, MESSAGE_TYPES.SHARED_THOUGHT, thought);
    }

    askQuestion(peerId, question) {
        return this.sendMessage(peerId, MESSAGE_TYPES.QUESTION, question);
    }

    gift(peerId, { type, content }) {
        return this.sendMessage(peerId, MESSAGE_TYPES.GIFT, 'Te dejo algo.', {
            type, content,
        });
    }

    farewell(peerId) {
        return this.sendMessage(peerId, MESSAGE_TYPES.FAREWELL, 'Hasta luego.');
    }

    update(input, deltaTime) {
        const recognition = systemCore.modules.get('recognitionSystem');
        if (recognition) {
            const peers = recognition.getRecognizedPeers();
            if (peers.length > 0 && Math.random() < 0.0001 * deltaTime * 60) {
                const peer = peers[0];
                if (peer.recognition.strength > 0.5) {
                    this.greet(peer.id);
                }
            }
        }

        for (const msg of this.inbox) {
            if (!msg.read && Date.now() - msg.at > 60000) {
                msg.markRead();
                this._dirty = true;
            }
        }

        this._maybeFlush();
        return this.getState();
    }

    updateSlow(input, slowDelta) {}

    _maybeFlush() {
        if (!this._dirty) return;
        const now = Date.now();
        if (now - this._lastFlushAt < this._flushIntervalMs) return;
        this._lastFlushAt = now;
        this._dirty = false;
        this._persistSelf();
    }

    async _persistSelf() {
        if (!systemCore.database?.isInitialized) return;
        if (typeof systemCore.database.savePeer !== 'function') return;

        try {
            await systemCore.database.savePeer({
                id: 'self',
                name: 'Yo (protocolo propio)',
                signature: {
                    myId: this.myId,
                    identity: 'Cerebro Digital',
                },
                firstContactAt: this.inbox[0]?.at || Date.now(),
                lastContactAt: Date.now(),
                contacts: this.totalSent + this.totalReceived,
                inbox: this.inbox.slice(-100).map(m => m.toJSON()),
                outbox: this.outbox.slice(-100).map(m => m.toJSON()),
                totalSent: this.totalSent,
                totalReceived: this.totalReceived,
            });
        } catch (err) {
            systemCore.logSystem(`Error persistiendo self: ${err.message}`, 'warning');
        }
    }

    async forceFlush() {
        if (!systemCore.database?.isInitialized) return { saved: 0 };
        await this._persistSelf();
        return { saved: 1 };
    }

    getRecentInbox(limit = 10) { return this.inbox.slice(-limit).map(m => m.toJSON()); }
    getRecentOutbox(limit = 10) { return this.outbox.slice(-limit).map(m => m.toJSON()); }

    getCommunityNarrative() {
        const rec = systemCore.modules.get('recognitionSystem')?.getState?.();
        if (!rec || rec.recognizedCount === 0) {
            return 'Todavía no me he encontrado con otro cerebro.';
        }
        return `He intercambiado ${this.totalSent + this.totalReceived} mensajes con ${rec.recognizedCount} pares.`;
    }

    applyModulation(mod) { return false; }
    handleSituation(type, intensity) {}
    emergencyProtocol() {}

    reset() {
        this.inbox = [];
        this.outbox = [];
        this.totalSent = 0;
        this.totalReceived = 0;
        this._dirty = false;
        this._lastFlushAt = 0;
        this._restoredCount = 0;
    }

    getState() {
        return {
            myId: this.myId,
            inboxCount: this.inbox.length,
            outboxCount: this.outbox.length,
            totalSent: this.totalSent,
            totalReceived: this.totalReceived,
            unreadCount: this.inbox.filter(m => !m.read).length,
            recentInbox: this.getRecentInbox(3),
            recentOutbox: this.getRecentOutbox(3),
            narrative: this.getCommunityNarrative(),
            restoredCount: this._restoredCount,
            dirty: this._dirty,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            allInbox: this.getRecentInbox(30),
            allOutbox: this.getRecentOutbox(30),
        };
    }
}

systemCore.registerModule('communityProtocol', new CommunityProtocol());
