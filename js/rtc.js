/* محرّك الاتصال: PeerJS + شبكة متكاملة + بوابة اكتشاف قابلة للتبديل */

import {
    CHAT_HISTORY_MAX,
    CHAT_RATE_MAX,
    CHAT_RATE_WINDOW,
    DATA_CONNECT_TIMEOUT,
    LOCAL_SEND_GAP,
    MAX_PEERS,
    MAX_VOICE_VOLUME,
    PEER_OPEN_TIMEOUT,
    PEER_PREFIX,
    PEER_VOLUME_DEFAULT,
    RAW_NAME_MAX,
    RAW_TEXT_MAX,
    RELAY_CLAIM_JITTER,
    RELAY_CLAIM_MIN,
    RELAY_LIST_TIMEOUT,
    RELAY_MAX_MEMBERS,
    ROOM_PREFIX,
    YT_PEER_TIMEOUT,
    YT_PRESENCE_INTERVAL,
    getEffectivePeerOptions,
    getPreferredOutputDevice,
    getPreferredSelfVolume,
    savePreferredSelfVolume,
} from './config.js';
import { STR } from './strings.js';
import { cleanMessage, cleanName, cleanRoomLabel, hasLink, validPeerId } from './guard.js';
import { randomId, safeSend, safeTimestamp, sanitizeRoom, writeRoute } from './utils.js';
import { describeConnection } from './net.js';
import * as audio from './audio.js';
import * as ui from './ui.js';
import * as yt from './youtube.js';

export const state = {
    peer: null,
    relayPeer: null,
    relayConn: null,
    relayMembers: new Map(),
    isRelay: false,
    claiming: false,

    roomKey: '',
    roomLabel: '',
    myId: '',
    myName: '',
    inRoom: false,
    joining: false,
    muted: false,

    peers: new Map(),
    chatHistory: [],
    historyLoaded: false,
    lastSendAt: 0,
    localNotified: false,
};

/* كل معرّفات المشاركين يجب أن تنتمي لنفس الغرفة */
function peerInRoom(peerId) {
    return validPeerId(peerId) && peerId.startsWith(`${PEER_PREFIX}${state.roomKey}-`);
}

/* --------------------------- إنشاء الند --------------------------- */

function createPeer(id) {
    return new Promise((resolve, reject) => {
        let peer;
        try {
            peer = new Peer(id, getEffectivePeerOptions());
        } catch (error) {
            reject(error);
            return;
        }

        let settled = false;
        const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            peer.off('open', handleOpen);
            peer.off('error', handleError);
            callback(value);
        };

        const handleOpen = () => finish(resolve, peer);
        const handleError = (error) => {
            finish(reject, error ?? { type: 'unknown' });
            try {
                peer.destroy();
            } catch {
                /* تم إغلاقه بالفعل */
            }
        };

        const timer = setTimeout(() => {
            finish(reject, { type: 'timeout' });
            try {
                peer.destroy();
            } catch {
                /* تم إغلاقه بالفعل */
            }
        }, PEER_OPEN_TIMEOUT);

        peer.on('open', handleOpen);
        peer.on('error', handleError);
    });
}

/* --------------------------- الدخول والخروج --------------------------- */

const micErrorMessage = (error) => {
    if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') return STR.micDenied;
    if (error?.name === 'NotFoundError' || error?.name === 'OverconstrainedError') return STR.micMissing;
    return STR.micError;
};

const connections = () => [...state.peers.values()].map((entry) => entry.pc).filter(Boolean);

let wakeLock = null;

async function requestWakeLock() {
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator && !wakeLock) {
        try {
            wakeLock = await navigator.wakeLock.request('screen');
            wakeLock.addEventListener('release', () => {
                wakeLock = null;
            });
        } catch {
            wakeLock = null;
        }
    }
}

function releaseWakeLock() {
    if (wakeLock) {
        try {
            wakeLock.release();
        } catch {
            /* تجاهل خطأ تحرير القفل */
        }
        wakeLock = null;
    }
}

if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
        if (state.inRoom && document.visibilityState === 'visible') {
            requestWakeLock();
        }
    });
}

if (typeof window !== 'undefined') {
    window.addEventListener('offline', () => {
        ui.setPresenceStatus(false);
        if (state.inRoom) {
            ui.toast(STR.netDisconnected, 'error');
        }
    });

    window.addEventListener('online', () => {
        ui.setPresenceStatus(true);
        if (state.inRoom) {
            ui.toast(STR.netReconnected, 'ok');
            recoverNetworkSession();
            setTimeout(() => {
                yt.requestStateFromPeers();
            }, 1000);
        }
    });
}

export async function join(roomRaw, name) {
    if (state.inRoom || state.joining) return;
    state.joining = true;

    try {
        const roomKey = sanitizeRoom(roomRaw);
        if (!roomKey) {
            ui.toast(STR.roomInvalid, 'error');
            return;
        }

        try {
            await audio.acquirePreferredMic();
        } catch (error) {
            ui.toast(micErrorMessage(error), 'error');
            return;
        }

        Object.assign(state, {
            roomKey,
            roomLabel: cleanRoomLabel(roomRaw) || roomKey,
            myName: cleanName(name) || STR.defaultName,
            muted: false,
            inRoom: true,
            chatHistory: [],
            historyLoaded: false,
            lastSendAt: 0,
            localNotified: false,
        });
        state.relayMembers.clear();

        ui.showRoom();
        ui.setRoomHeader(state.roomLabel, state.myName);
        writeRoute(state.roomLabel);
        ui.resetChat();
        ui.renderLocalCard(state.myName, getPreferredSelfVolume());
        ui.updateMicButton(false);
        ui.updatePeersCount(1);
        ui.setBitrateText(STR.bitrateIdle);

        audio.setMicEnabled(true);
        audio.startVAD();
        audio.startBitrateStats(connections, onBitrate);
        requestWakeLock();

        try {
            state.peer = await createPeer(`${PEER_PREFIX}${roomKey}-${randomId(8)}`);
        } catch {
            ui.toast(STR.connectFailed, 'error');
            teardown();
            ui.showLobby();
            return;
        }

        state.myId = state.peer.id;
        state.peer.on('connection', onIncomingData);
        state.peer.on('call', onIncomingCall);
        state.peer.on('disconnected', () => {
            if (!state.inRoom) return;
            if (state.peers.size > 0) {
                try {
                    state.peer.reconnect();
                } catch {}
                return;
            }
            try {
                state.peer.reconnect();
            } catch {
                recoverNetworkSession();
            }
        });
        state.peer.on('error', onPeerError);

        yt.registerDependencies({ state, broadcast }, ui);
        ui.setPresenceStatus(true);

        await joinDiscovery();
        startHeartbeat();
    } finally {
        state.joining = false;
    }
}

function onBitrate(kbps) {
    ui.setBitrateText(kbps <= 0 ? STR.bitrateSilent : STR.bitrate(kbps));
}

function onPeerError(error) {
    if (error?.type === 'browser-incompatible') {
        ui.toast(STR.browserUnsupported, 'error');
    } else if (error?.type === 'network' || error?.type === 'server-error' || error?.type === 'socket-error') {
        if (state.inRoom) {
            clearTimeout(roamingTimer);
            roamingTimer = setTimeout(recoverNetworkSession, 1200);
        }
    }
}

export function leave() {
    if (!state.inRoom) return;

    stopHeartbeat();
    broadcast({ type: 'bye', id: state.myId });

    if (state.relayConn) {
        safeSend(state.relayConn, { type: 'bye', id: state.myId });
    }

    if (state.isRelay) {
        for (const member of state.relayMembers.values()) {
            safeSend(member.conn, { type: 'peer-left', id: state.myId });
        }
    }

    ui.showLobby();
    ui.toast(STR.leftRoom);

    /* نمهل المتصفح فترة وجيزة لتفريغ رسالة الوداع عبر الشبكة قبل هدم المقابس */
    setTimeout(() => {
        teardown();
    }, 150);
}

export function teardown() {
    state.inRoom = false;

    releaseWakeLock();
    stopHeartbeat();
    yt.stopMedia({ broadcast: false });
    audio.stopBitrateStats();
    audio.stopVAD();
    for (const peerId of [...state.peers.keys()]) dropPeer(peerId, { silent: true });
    state.peers.clear();

    closeRelayConn();
    state.relayMembers.clear();

    try {
        state.peer?.destroy();
    } catch {
        /* أُغلق مسبقاً */
    }
    try {
        state.relayPeer?.destroy();
    } catch {
        /* أُغلق مسبقاً */
    }

    state.peer = null;
    state.relayPeer = null;
    state.isRelay = false;
    state.claiming = false;
    state.myId = '';

    writeRoute('');

    audio.releaseMic();
    ui.resetMicMeter();
    ui.resetParticipants();
    ui.resetChat();
    ui.updatePeersCount(1);
    ui.setBitrateText(STR.bitrateIdle);
    ui.setChatOpen(false);
}

/* --------------------------- بوابة الاكتشاف الموحدة --------------------------- */

const getRelayId = () => `${ROOM_PREFIX}${state.roomKey}`;

async function joinDiscovery() {
    if (!state.inRoom || !state.peer || state.peer.destroyed) return;

    try {
        const relayId = getRelayId();
        const relay = await createPeer(relayId);
        state.relayPeer = relay;
        state.isRelay = true;
        relay.on('connection', onRelayConnection);
        relay.on('disconnected', () => {
            if (state.inRoom && state.isRelay && state.relayPeer && !state.relayPeer.destroyed) {
                try {
                    state.relayPeer.reconnect();
                } catch {}
            }
        });
        relay.on('error', () => {});
        ui.addSystemMessage(STR.firstInRoom);
        ui.toast(STR.firstInRoom, 'join');
    } catch (error) {
        if (error?.type === 'unavailable-id') {
            state.isRelay = false;
            connectToRelay();
            return;
        }
        if (!state.inRoom) return;
        ui.addSystemMessage(STR.retrying);
        setTimeout(() => {
            if (state.inRoom) joinDiscovery();
        }, 1000);
    }
}

function closeRelayConn() {
    if (!state.relayConn) return;
    try {
        state.relayConn.close();
    } catch {
        /* أُغلق مسبقاً */
    }
    state.relayConn = null;
}

function connectToRelay() {
    if (!state.inRoom || !state.peer || state.peer.destroyed) return;
    closeRelayConn();

    const relayId = getRelayId();
    let conn;
    try {
        conn = state.peer.connect(relayId, { reliable: true });
    } catch {
        scheduleRelayClaim();
        return;
    }
    if (!conn) {
        scheduleRelayClaim();
        return;
    }
    state.relayConn = conn;

    let received = false;
    const failsafe = setTimeout(() => {
        if (received) return;
        try {
            conn.close();
        } catch {
            /* أُغلق مسبقاً */
        }
        scheduleRelayClaim();
    }, 3500);

    conn.on('open', () => safeSend(conn, { type: 'hello', name: state.myName }));
    conn.on('data', (message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'peer-list') {
            received = true;
            clearTimeout(failsafe);
            state.isRelay = false;
            applyPeerList(message.peers);
            applyHistory(message.history);
        } else if (message.type === 'peer-joined') {
            const rawName = typeof message.name === 'string' && message.name.length <= RAW_NAME_MAX ? message.name : '';
            ui.toast(STR.peerJoined(cleanName(rawName) || STR.defaultName), 'join');
        } else if (message.type === 'peer-left') {
            if (typeof message.id === 'string' && peerInRoom(message.id)) {
                const peer = state.peers.get(message.id);
                if (peer && peer.dataConn?.open) return;
                dropPeer(message.id);
            }
        }
    });
    conn.on('close', () => {
        clearTimeout(failsafe);
        if (state.relayConn === conn) state.relayConn = null;
        if (state.inRoom) scheduleRelayClaim();
    });
    conn.on('error', () => {
        clearTimeout(failsafe);
        if (state.relayConn === conn) state.relayConn = null;
        if (state.inRoom) scheduleRelayClaim();
    });
}

function applyHistory(messages) {
    if (state.historyLoaded || !Array.isArray(messages)) return;
    state.historyLoaded = true;
    for (const message of messages.slice(-40)) {
        if (!message || typeof message !== 'object') continue;
        if (typeof message.text !== 'string' || message.text.length > RAW_TEXT_MAX) continue;
        const text = cleanMessage(message.text);
        if (!text || hasLink(text)) continue;
        const rawFrom = typeof message.from === 'string' && message.from.length <= RAW_NAME_MAX ? message.from : '';
        const from = cleanName(rawFrom) || STR.defaultName;
        const at = safeTimestamp(message.at);
        ui.addChatMessage({ from, text, at, mine: false, silent: true });
    }
}

function applyPeerList(peers) {
    if (!Array.isArray(peers)) return;
    for (const peer of peers.slice(0, MAX_PEERS + 1)) {
        if (!peer || typeof peer !== 'object') continue;
        if (!peerInRoom(peer.id) || peer.id === state.myId) continue;
        const rawName = typeof peer.name === 'string' && peer.name.length <= RAW_NAME_MAX ? peer.name : '';
        connectToPeer(peer.id, cleanName(rawName), Boolean(peer.muted));
    }
}

function scheduleRelayClaim() {
    if (state.claiming || !state.inRoom || state.relayPeer) return;
    state.claiming = true;
    const delay = 400 + Math.random() * 600;

    setTimeout(async () => {
        state.claiming = false;
        if (!state.inRoom || state.relayPeer) return;
        try {
            const relayId = getRelayId();
            const relay = await createPeer(relayId);
            state.relayPeer = relay;
            state.isRelay = true;
            relay.on('connection', onRelayConnection);
            relay.on('disconnected', () => {
                if (state.inRoom && state.isRelay && state.relayPeer && !state.relayPeer.destroyed) {
                    try {
                        state.relayPeer.reconnect();
                    } catch {}
                }
            });
            relay.on('error', () => {});
            ui.addSystemMessage(STR.relayActivated);
        } catch (error) {
            if (error?.type === 'unavailable-id') {
                connectToRelay();
            } else if (state.inRoom) {
                scheduleRelayClaim();
            }
        }
    }, delay);
}

function roster() {
    const list = [{ id: state.myId, name: state.myName, muted: state.muted }];
    for (const peer of state.peers.values()) {
        list.push({ id: peer.id, name: peer.name, muted: peer.muted });
    }
    const seen = new Set();
    return list
        .filter((item) => item.id && !seen.has(item.id) && seen.add(item.id))
        .slice(0, MAX_PEERS + 1);
}

function onRelayConnection(conn) {
    if (!peerInRoom(conn.peer) || state.relayMembers.size >= RELAY_MAX_MEMBERS) {
        try {
            conn.close();
        } catch {
            /* أُغلق مسبقاً */
        }
        return;
    }

    conn.on('data', (message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'bye') {
            state.relayMembers.delete(conn.peer);
            dropPeer(conn.peer);
            for (const member of state.relayMembers.values()) {
                safeSend(member.conn, { type: 'peer-left', id: conn.peer });
            }
            return;
        }
        if (message.type !== 'hello') return;
        if (typeof message.name === 'string' && message.name.length > RAW_NAME_MAX) return;
        const name = cleanName(message.name) || STR.defaultName;
        const isExisting = state.relayMembers.has(conn.peer);
        state.relayMembers.set(conn.peer, { name, conn });
        if (isExisting) {
            safeSend(conn, {
                type: 'peer-list',
                peers: roster(),
                history: state.chatHistory.slice(-40),
            });
            return;
        }

        safeSend(conn, {
            type: 'peer-list',
            peers: roster(),
            history: state.chatHistory.slice(-40),
        });

        for (const [memberId, member] of state.relayMembers) {
            if (memberId === conn.peer) continue;
            safeSend(member.conn, { type: 'peer-joined', id: conn.peer, name });
        }

        ui.toast(STR.peerJoined(name), 'join');
        audio.chime('join');
    });

    conn.on('close', () => {
        state.relayMembers.delete(conn.peer);
    });
    conn.on('error', (err) => console.warn('Relay conn error:', err));
}

/* --------------------------- الشبكة المتكاملة --------------------------- */

function disambiguateName(baseName, peerId) {
    const raw = cleanName(baseName) || STR.defaultName;
    if (raw === state.myName) {
        return `${raw} (2)`;
    }
    let count = 0;
    for (const [id, peer] of state.peers) {
        if (id !== peerId && (peer.name === raw || peer.name.startsWith(`${raw} (`))) {
            count += 1;
        }
    }
    return count > 0 ? `${raw} (${count + 1})` : raw;
}

function ensurePeer(peerId, name, muted = false) {
    if (!peerInRoom(peerId)) return null;

    const rawClean = cleanName(name);
    if (rawClean) {
        for (const [existingId, existing] of state.peers) {
            if (existingId !== peerId && (existing.name === rawClean || existing.name.startsWith(`${rawClean} (`))) {
                const iceDead = !existing.pc ||
                    existing.pc.iceConnectionState === 'disconnected' ||
                    existing.pc.iceConnectionState === 'failed' ||
                    existing.pc.iceConnectionState === 'closed';
                const dataDead = !existing.dataConn || !existing.dataConn.open;
                if (iceDead || dataDead) {
                    dropPeer(existingId, { silent: true });
                }
            }
        }
    }

    let entry = state.peers.get(peerId);
    if (!entry) {
        if (state.peers.size >= MAX_PEERS) return null;
        const resolvedName = disambiguateName(name, peerId);
        entry = {
            id: peerId,
            name: resolvedName,
            dataConn: null,
            mediaConn: null,
            pc: null,
            audioEl: null,
            audioCtrl: null,
            muted: Boolean(muted),
            volume: PEER_VOLUME_DEFAULT,
            msgTimes: [],
            route: '',
            lastSeen: 0,
        };
        state.peers.set(peerId, entry);
        ui.addPeerCard(peerId, entry.name);
        if (entry.muted) {
            ui.updatePeerCard(entry);
        }
        ui.updatePeersCount(state.peers.size + 1);
    } else {
        const safeName = cleanName(name);
        if (safeName && entry.name !== safeName) {
            entry.name = disambiguateName(safeName, peerId);
            ui.updatePeerCard(entry);
        }
    }
    return entry;
}

function connectToPeer(peerId, name, muted = false) {
    if (!peerId || peerId === state.myId || !state.peer || !peerInRoom(peerId)) return;

    const existing = state.peers.get(peerId);
    if (existing) {
        if (existing.dataConn?.open) {
            if (!existing.mediaConn) startMediaCall(peerId);
            return;
        }
        if (existing.dataConn) return;
    }

    const entry = ensurePeer(peerId, name, muted);
    if (!entry) return;

    let conn;
    try {
        conn = state.peer.connect(peerId, {
            reliable: true,
            metadata: { name: state.myName },
        });
    } catch {
        dropPeer(peerId, { silent: true });
        return;
    }
    if (!conn) return;

    entry.dataConn = conn;

    /* إطلاق اتصال الصوت بالتوازي مع قناة البيانات فوراً لتسريع الربط */
    if (!entry.mediaConn) {
        startMediaCall(peerId);
    }

    const guard = setTimeout(() => {
        const current = state.peers.get(peerId);
        if (current && !current.dataConn?.open) dropPeer(peerId, { silent: true });
    }, DATA_CONNECT_TIMEOUT);

    conn.on('open', () => {
        clearTimeout(guard);
        entry.lastSeen = Date.now();
        safeSend(conn, { type: 'hello', name: state.myName, muted: state.muted });
        if (yt.state.current) {
            yt.handleStateRequest(conn);
        } else {
            safeSend(conn, { type: 'yt-state-req' });
        }
        if (!state.peers.get(peerId)?.mediaConn) startMediaCall(peerId);
    });
    conn.on('data', (message) => handleData(peerId, message));
    conn.on('close', () => {
        clearTimeout(guard);
        const current = state.peers.get(peerId);
        if (current?.dataConn === conn) dropPeer(peerId);
    });
    conn.on('error', (err) => {
        clearTimeout(guard);
        console.warn('Peer conn error:', err);
    });
}

function onIncomingData(conn) {
    if (!validPeerId(conn.peer)) {
        try {
            conn.close();
        } catch {
            /* أُغلق مسبقاً */
        }
        return;
    }

    const entry = ensurePeer(conn.peer, conn.metadata?.name);
    if (!entry) {
        try {
            conn.close();
        } catch {
            /* أُغلق مسبقاً */
        }
        return;
    }
    if (entry.dataConn && entry.dataConn !== conn) {
        try {
            entry.dataConn.close();
        } catch {
            /* أُغلق مسبقاً */
        }
    }
    entry.dataConn = conn;
    entry.lastSeen = Date.now();

    const sendHello = () => {
        entry.lastSeen = Date.now();
        safeSend(conn, { type: 'hello', name: state.myName, muted: state.muted });
        if (yt.state.current) {
            yt.handleStateRequest(conn);
        }
    };
    if (conn.open) sendHello();
    else conn.on('open', sendHello);

    conn.on('data', (message) => handleData(conn.peer, message));
    conn.on('close', () => {
        const current = state.peers.get(conn.peer);
        if (current?.dataConn === conn) dropPeer(conn.peer);
    });
    conn.on('error', (err) => console.warn('Incoming data conn error:', err));
}

function onIncomingCall(call) {
    if (!validPeerId(call.peer)) {
        try {
            call.close();
        } catch {
            /* أُغلق مسبقاً */
        }
        return;
    }

    const entry = ensurePeer(call.peer, call.metadata?.name);
    if (!entry) {
        try {
            call.close();
        } catch {
            /* أُغلق مسبقاً */
        }
        return;
    }

    if (entry.mediaConn && entry.mediaConn !== call) {
        try {
            entry.mediaConn.close();
        } catch {
            /* أُغلق مسبقاً */
        }
    }
    entry.mediaConn = call;

    audio.ensureAudioContext();

    try {
        call.answer(audio.currentMic(), { sdpTransform: audio.tuneSdp });
    } catch {
        /* تعذر الرد */
    }

    call.on('stream', (remote) => attachRemote(call.peer, remote));
    call.on('close', () => detachRemote(call.peer));
    call.on('error', (err) => console.warn('Call error:', err));

    audio.waitForPeerConnection(call).then((pc) => {
        if (!pc) return;
        entry.pc = pc;
        audio.applyLowBitrate(pc);
        trackRoute(call.peer, pc);
        watchPeerConnection(call.peer, pc);
    });
}

function startMediaCall(peerId) {
    const entry = state.peers.get(peerId);
    if (!entry || entry.mediaConn || !state.peer) return;
    const stream = audio.currentMic();
    if (!stream) return;

    audio.ensureAudioContext();

    let call;
    try {
        call = state.peer.call(peerId, stream, {
            metadata: { name: state.myName },
            sdpTransform: audio.tuneSdp,
        });
    } catch {
        return;
    }
    if (!call) return;

    entry.mediaConn = call;
    call.on('stream', (remote) => attachRemote(peerId, remote));
    call.on('close', () => {
        const current = state.peers.get(peerId);
        if (current) {
            current.mediaConn = null;
            current.pc = null;
        }
        detachRemote(peerId);
    });
    call.on('error', (err) => console.warn('Call error:', err));

    audio.waitForPeerConnection(call).then((pc) => {
        if (!pc) return;
        entry.pc = pc;
        audio.applyLowBitrate(pc);
        trackRoute(peerId, pc);
        watchPeerConnection(peerId, pc);
    });
}

/* مراقبة حالة اتصال WebRTC وإسقاط المشارك فور فقدانه أو انقطاعه */
function watchPeerConnection(peerId, pc) {
    if (!pc || typeof pc.addEventListener !== 'function') return;

    let disconnectTimer = null;

    const onStateChange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
            clearTimeout(disconnectTimer);
            dropPeer(peerId);
        }
    };

    const onIceChange = () => {
        if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
            clearTimeout(disconnectTimer);
            dropPeer(peerId);
        } else if (pc.iceConnectionState === 'disconnected') {
            ui.setPeerRoute(peerId, 'connecting');
            clearTimeout(disconnectTimer);
            disconnectTimer = setTimeout(() => {
                const current = state.peers.get(peerId);
                if (
                    current &&
                    (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed')
                ) {
                    dropPeer(peerId);
                }
            }, 10000);
        } else if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
            clearTimeout(disconnectTimer);
            trackRoute(peerId, pc);
        }
    };

    pc.addEventListener('connectionstatechange', onStateChange);
    pc.addEventListener('iceconnectionstatechange', onIceChange);
}

/* يكشف مسار الوسائط الفعلي بعد نجاح ICE ويظهره على بطاقة المشارك */
function trackRoute(peerId, pc) {
    let attempts = 0;

    const check = async () => {
        const entry = state.peers.get(peerId);
        if (!entry || entry.pc !== pc) return;

        const route = await describeConnection(pc);
        if (route === 'unknown') {
            attempts += 1;
            if (attempts < 8) setTimeout(check, 800);
            return;
        }

        if (entry.route === route) return;
        entry.route = route;
        ui.setPeerRoute(peerId, route);

        if (route === 'local' && !state.localNotified) {
            state.localNotified = true;
            ui.toast(STR.peerLocal(entry.name), 'ok');
        }
    };

    setTimeout(check, 400);
}

function attachRemote(peerId, stream) {
    const entry = ensurePeer(peerId);
    if (!entry) return;
    if (entry.audioCtrl) {
        entry.audioCtrl.dispose();
        entry.audioCtrl = null;
    }
    if (entry.audioEl) {
        entry.audioEl.pause();
        entry.audioEl.remove();
    }

    const controller = audio.createRemoteAudio(stream);
    const element = controller.element;
    ui.audioContainer().append(element);
    entry.audioEl = element;
    entry.audioCtrl = controller;

    controller.setVolume(entry.volume);
    ui.updatePeerVolumeUI(peerId, entry.volume);
    audio.applyOutputDevice(element, getPreferredOutputDevice());

    const tryPlay = () => {
        element.play().catch(() => {
            const unlock = () => {
                element.play().catch(() => {});
            };
            document.addEventListener('pointerdown', unlock, { once: true });
            document.addEventListener('touchstart', unlock, { once: true });
        });
    };
    tryPlay();

    audio.attachVAD(peerId, stream);
    audio.startVAD();
    audio.chime('join');
}

function detachRemote(peerId) {
    const entry = state.peers.get(peerId);
    if (!entry) return;
    entry.audioCtrl?.dispose();
    entry.audioCtrl = null;
    if (entry.audioEl) {
        entry.audioEl.remove();
        entry.audioEl = null;
    }
    entry.mediaConn = null;
    entry.pc = null;
    audio.detachVAD(peerId);
}

function dropPeer(peerId, { silent = false } = {}) {
    const entry = state.peers.get(peerId);
    if (!entry) return;

    if (state.isRelay && state.relayMembers.has(peerId)) {
        state.relayMembers.delete(peerId);
        for (const member of state.relayMembers.values()) {
            safeSend(member.conn, { type: 'peer-left', id: peerId });
        }
    }

    try {
        entry.dataConn?.close();
    } catch {
        /* أُغلق مسبقاً */
    }
    try {
        entry.mediaConn?.close();
    } catch {
        /* أُغلق مسبقاً */
    }

    entry.audioCtrl?.dispose();
    entry.audioCtrl = null;
    if (entry.audioEl) {
        entry.audioEl.remove();
        entry.audioEl = null;
    }

    audio.detachVAD(peerId);
    state.peers.delete(peerId);
    ui.removePeerCard(peerId);
    ui.updatePeersCount(state.peers.size + 1);

    if (silent) return;
    ui.toast(STR.peerLeft(entry.name), 'leave');
    audio.chime('leave');

    /* إذا أصبح الجهاز وحيداً بعد مغادرة الطرف الآخر، يفحص البوابة فوراً لإعادة الوصل */
    if (state.inRoom && state.peers.size === 0 && !state.isRelay) {
        if (!state.relayConn || !state.relayConn.open) {
            connectToRelay();
        } else {
            safeSend(state.relayConn, { type: 'hello', name: state.myName });
        }
    }
}

/* --------------------------- الرسائل والنبض الدوري --------------------------- */

let heartbeatTimer = null;
let aloneTicks = 0;
let relayWatchTicks = 0;

function startHeartbeat() {
    stopHeartbeat();
    aloneTicks = 0;
    relayWatchTicks = 0;

    heartbeatTimer = setInterval(() => {
        if (!state.inRoom) {
            stopHeartbeat();
            return;
        }

        // 0. فحص اتصال الشبكة المحلي
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            ui.setPresenceStatus(false);
            return;
        }

        // 1. حارس مقبس التنسيق: إذا انقطع الاتصال بالخادم
        if (!state.peer || state.peer.destroyed) {
            ui.setPresenceStatus(false);
            recoverNetworkSession();
            return;
        }
        if (state.peer.disconnected) {
            ui.setPresenceStatus(false);
            try {
                state.peer.reconnect();
            } catch {
                if (state.peers.size === 0) recoverNetworkSession();
            }
        } else {
            ui.setPresenceStatus(true);
        }

        // 2. حارس البوابة: إذا كنا وحدنا في الغرفة، نتحقق من اتصال البوابة بهدوء
        if (state.peers.size === 0) {
            if (!state.isRelay) {
                if (!state.relayConn || !state.relayConn.open) {
                    relayWatchTicks += 1;
                    if (relayWatchTicks >= 2) {
                        relayWatchTicks = 0;
                        connectToRelay();
                    }
                } else {
                    relayWatchTicks = 0;
                    aloneTicks += 1;
                    if (aloneTicks >= 2) {
                        aloneTicks = 0;
                        safeSend(state.relayConn, { type: 'hello', name: state.myName });
                    }
                }
            } else {
                if (!state.relayPeer || state.relayPeer.destroyed) {
                    joinDiscovery();
                } else if (state.relayPeer.disconnected) {
                    try {
                        state.relayPeer.reconnect();
                    } catch {}
                }
            }
        } else {
            relayWatchTicks = 0;
            aloneTicks = 0;
        }

        // 3. نبضات فحص الأقران كل 5 ثوانٍ وإسقاط من لا يستجيب فوراً
        const now = Date.now();
        for (const [peerId, entry] of state.peers) {
            if (entry.dataConn?.open) {
                safeSend(entry.dataConn, { type: 'ping' });
                if (entry.lastSeen && now - entry.lastSeen > YT_PEER_TIMEOUT) {
                    dropPeer(peerId);
                }
            }
        }
    }, YT_PRESENCE_INTERVAL);
}

function stopHeartbeat() {
    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
}

function pushHistory(item) {
    state.chatHistory.push(item);
    if (state.chatHistory.length > CHAT_HISTORY_MAX) state.chatHistory.shift();
}

function handleData(peerId, message) {
    try {
        if (!message || typeof message !== 'object') return;
        const entry = state.peers.get(peerId);
        if (!entry) return;

        entry.lastSeen = Date.now();

        if (message.type === 'ping') {
            safeSend(entry.dataConn, { type: 'pong' });
            return;
        }

        if (message.type === 'pong') {
            return;
        }

        if (message.type === 'hello') {
            if (typeof message.name !== 'string' || message.name.length > RAW_NAME_MAX) return;
            const name = cleanName(message.name);
            if (name && entry.name !== name) {
                entry.name = disambiguateName(name, peerId);
                ui.updatePeerCard(entry);
            }
            if (typeof message.muted === 'boolean' && entry.muted !== message.muted) {
                entry.muted = message.muted;
                ui.updatePeerCard(entry);
            }
            return;
        }

        if (message.type === 'chat') {
            if (!allowIncomingChat(entry)) return;
            if (typeof message.text !== 'string' || message.text.length > RAW_TEXT_MAX) return;
            const text = cleanMessage(message.text);
            if (!text || hasLink(text)) return;
            const rawFrom = typeof message.from === 'string' && message.from.length <= RAW_NAME_MAX ? message.from : '';
            const from = cleanName(rawFrom) || entry.name;
            const at = safeTimestamp(message.at);
            pushHistory({ from, text, at });
            ui.addChatMessage({ from, text, at, mine: false });
            return;
        }

        if (message.type === 'bye') {
            dropPeer(peerId);
            return;
        }

        if (message.type === 'state') {
            const now = Date.now();
            if (entry.lastStateAt && now - entry.lastStateAt < 200) return;
            entry.lastStateAt = now;
            if (typeof message.muted === 'boolean') entry.muted = message.muted;
            ui.updatePeerCard(entry);
            return;
        }

        if (message.type === 'yt-activity') {
            yt.handleRemoteActivity(message, entry.name);
            return;
        }

        if (message.type === 'yt-play') {
            yt.handleRemotePlay(message, entry.name);
            return;
        }

        if (message.type === 'yt-sync') {
            yt.handleRemoteSync(message);
            return;
        }

        if (message.type === 'yt-mode') {
            yt.handleRemoteMode(message);
            return;
        }

        if (message.type === 'yt-stop') {
            yt.handleRemoteStop();
            return;
        }

        if (message.type === 'yt-state-req') {
            yt.handleStateRequest(entry.dataConn);
            return;
        }

        if (message.type === 'yt-state-resp') {
            yt.handleStateResponse(message);
            return;
        }
    } catch {
        /* رسالة مشوّهة — تجاهل بهدوء */
    }
}

function allowIncomingChat(entry) {
    const now = Date.now();
    entry.msgTimes = (entry.msgTimes ?? []).filter((time) => now - time < CHAT_RATE_WINDOW);
    if (entry.msgTimes.length >= CHAT_RATE_MAX) return false;
    entry.msgTimes.push(now);
    return true;
}

export function broadcast(payload) {
    for (const entry of state.peers.values()) safeSend(entry.dataConn, payload);
}

export function sendChat(text) {
    if (!state.inRoom) return;

    const trimmed = cleanMessage(text);
    if (!trimmed) return;

    if (hasLink(trimmed)) {
        ui.toast(STR.msgBlocked, 'error');
        return;
    }

    const now = Date.now();
    if (now - state.lastSendAt < LOCAL_SEND_GAP) {
        ui.toast(STR.msgRate, 'error');
        return;
    }
    state.lastSendAt = now;

    const at = now;
    ui.addChatMessage({ from: state.myName, text: trimmed, at, mine: true });
    pushHistory({ from: state.myName, text: trimmed, at });
    broadcast({ type: 'chat', from: state.myName, text: trimmed, at });
}

/* --------------------------- التحكم --------------------------- */

export function rename(nextName) {
    if (!state.inRoom) return false;

    const name = cleanName(nextName);
    if (!name) return false;
    if (name === state.myName) return true;

    state.myName = name;
    ui.setMyName(name);
    broadcast({ type: 'hello', name });
    safeSend(state.relayConn, { type: 'hello', name });
    return true;
}

export async function toggleMute() {
    if (!state.inRoom) return;
    const nextMuted = !state.muted;
    state.muted = nextMuted;

    ui.updateMicButton(state.muted);
    ui.setLocalMuted(state.muted);
    broadcast({ type: 'state', muted: state.muted, name: state.myName });

    if (state.muted) {
        // إيقاف عتاد المايكروفون وإلغاء مسار التسجيل لإطفاء شارة المايك بنظام التشغيل
        audio.releaseMic();
        replaceMicTrackOnPeers(null);
        ui.toast(STR.micMutedToast, 'ok');
    } else {
        // إعادة الحصول على المايك وربطه بالاتصالات القائمة
        try {
            const stream = await audio.acquirePreferredMic();
            const track = stream.getAudioTracks()[0];
            if (track) replaceMicTrackOnPeers(track);
            audio.setMicEnabled(true);
            ui.toast(STR.micEnabledToast, 'ok');
        } catch (error) {
            state.muted = true;
            ui.updateMicButton(true);
            ui.setLocalMuted(true);
            ui.toast(micErrorMessage(error), 'error');
        }
    }
}

function replaceMicTrackOnPeers(track) {
    for (const entry of state.peers.values()) {
        if (!entry.pc) continue;
        for (const sender of entry.pc.getSenders()) {
            if (sender.track?.kind === 'audio' || sender.track === null) {
                try {
                    sender.replaceTrack(track);
                } catch {
                    /* المتصفح رفض استبدال المسار */
                }
            }
        }
    }
}

/* --------------------------- الصوت المحلي والأجهزة --------------------------- */

export function setPeerVolume(peerId, percent) {
    const entry = state.peers.get(peerId);
    if (!entry) return;

    const value = Math.min(MAX_VOICE_VOLUME, Math.max(0, Math.round(Number(percent) || 0)));
    entry.volume = value;
    entry.audioCtrl?.setVolume(value);
    ui.updatePeerVolumeUI(peerId, value);
}

export function setSelfVolume(percent) {
    const value = Math.min(MAX_VOICE_VOLUME, Math.max(0, Math.round(Number(percent) || 0)));
    audio.setMicGain(value);
    savePreferredSelfVolume(value);
    ui.updateSelfVolumeUI(value);
}

export async function applyOutputRouting() {
    const deviceId = getPreferredOutputDevice();
    const results = await Promise.all(
        [...state.peers.values()]
            .filter((entry) => entry.audioEl)
            .map((entry) => audio.applyOutputDevice(entry.audioEl, deviceId)),
    );
    return results.every(Boolean);
}

export async function switchMicrophone(deviceId) {
    if (!audio.isMicLive()) return true;

    try {
        const stream = await audio.acquireMic(deviceId, { force: true });
        const track = stream.getAudioTracks()[0];
        if (!track) return false;
        if (state.inRoom) replaceMicTrackOnPeers(track);
        audio.setMicEnabled(true);
        return true;
    } catch {
        return false;
    }
}

function legacyCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.insetBlockStart = '-1000px';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    area.setSelectionRange(0, text.length);

    let copied = false;
    try {
        copied = document.execCommand('copy');
    } catch {
        copied = false;
    }
    area.remove();
    return copied;
}

export async function shareLink() {
    if (!state.inRoom) return;
    const url = `${location.origin}/${encodeURIComponent(state.roomLabel)}`;

    if (typeof navigator.share === 'function') {
        try {
            await navigator.share({ title: STR.shareTitle, text: STR.shareText, url });
            return;
        } catch (error) {
            if (error?.name === 'AbortError') return;
        }
    }

    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(url);
            ui.toast(STR.copyOk, 'ok');
            return;
        }
    } catch {
        /* المتصفح رفض الحافظة — جرّب الطريقة اليدوية */
    }

    if (legacyCopy(url)) {
        ui.toast(STR.copyOk, 'ok');
        return;
    }

    window.prompt(STR.copyPrompt, url);
    ui.toast(STR.copyFail, 'error');
}

export function wireAudioHandlers() {
    audio.setSpeakingHandler((id, speaking) => {
        if (id === 'local' && state.muted) return;
        ui.setSpeaking(id, speaking);
    });
    audio.setLevelHandler(ui.updateMicMeter);
    audio.setTrackEndedHandler(() => {
        if (!state.inRoom) return;
        ui.toast(STR.micInterrupted, 'error');
        state.muted = true;
        ui.updateMicButton(true);
        ui.setLocalMuted(true);
        broadcast({ type: 'state', muted: true, name: state.myName });
    });
}

/* --------------------------- محرك التجوال والتعافي من تبديل الشبكة --------------------------- */

let roamingTimer = null;
let networkRecovering = false;

export async function recoverNetworkSession() {
    if (!state.inRoom || networkRecovering) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    networkRecovering = true;
    ui.toast(STR.reconnectingNet, 'info');

    try {
        // 1. هدم المقابس القديمة العالقة بهدوء
        try {
            state.peer?.destroy();
        } catch { }
        try {
            state.relayPeer?.destroy();
        } catch { }
        closeRelayConn();

        state.peer = null;
        state.relayPeer = null;
        state.isRelay = false;

        // 2. تنظيف اتصالات الأقران القديمة التي ماتت مع واجهة الشبكة السابقة
        for (const peerId of [...state.peers.keys()]) {
            dropPeer(peerId, { silent: true });
        }
        state.peers.clear();

        // 3. إنشاء ند جديد بهوية نظيفة غير محجوزة على الخادم
        const newPeerId = `${PEER_PREFIX}${state.roomKey}-${randomId(8)}`;
        state.peer = await createPeer(newPeerId);
        state.myId = state.peer.id;
        state.peer.on('connection', onIncomingData);
        state.peer.on('call', onIncomingCall);
        state.peer.on('disconnected', () => {
            if (!state.inRoom) return;
            if (state.peers.size > 0) {
                try {
                    state.peer.reconnect();
                } catch {}
                return;
            }
            try {
                state.peer.reconnect();
            } catch {
                recoverNetworkSession();
            }
        });
        state.peer.on('error', onPeerError);

        // 4. إعادة الانضمام للبوابة وطلب قائمة الأعضاء
        await joinDiscovery();

        ui.toast(STR.reconnectedNet, 'ok');
    } catch {
        setTimeout(() => {
            if (state.inRoom) recoverNetworkSession();
        }, 1500);
    } finally {
        networkRecovering = false;
    }
}

if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
        if (state.inRoom) {
            clearTimeout(roamingTimer);
            roamingTimer = setTimeout(recoverNetworkSession, 600);
        }
    });

    window.addEventListener('offline', () => {
        if (state.inRoom) {
            ui.toast(STR.reconnectingNet, 'info');
        }
    });

    if (navigator.connection) {
        navigator.connection.addEventListener('change', () => {
            if (state.inRoom) {
                clearTimeout(roamingTimer);
                roamingTimer = setTimeout(recoverNetworkSession, 1200);
            }
        });
    }
}
