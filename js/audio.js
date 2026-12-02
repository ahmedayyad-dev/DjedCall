/* الصوت: المايك، كشف النشاط (VAD)، النغمات، ضبط البتريت */

import {
    AUDIO_CONSTRAINTS,
    MAX_BITRATE,
    MAX_VOICE_VOLUME,
    STATS_INTERVAL,
    VAD,
    getPreferredMicDevice,
    getPreferredSelfVolume,
} from './config.js';

let audioContext = null;
let micStream = null;
let micSource = null;
let micGain = null;
let micDestination = null;
let micOutStream = null;
let vadTicker = null;

const sources = new Map();
let onSpeaking = () => {};
let onLevel = () => {};
let onTrackEnded = () => {};

/* ------------------------- سياق الصوت ------------------------- */

export function ensureAudioContext() {
    if (!audioContext) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return null;
        try {
            audioContext = new Ctor({ latencyHint: 'interactive' });
        } catch {
            audioContext = new Ctor();
        }
    }
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
    return audioContext;
}

if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && audioContext?.state === 'suspended') {
            audioContext.resume().catch(() => {});
        }
    });
}

export function chime(kind = 'join') {
    const context = ensureAudioContext();
    if (!context) return;
    const start = context.currentTime;
    const notes = kind === 'join' ? [523.25, 659.25] : [659.25, 523.25];

    notes.forEach((frequency, index) => {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.value = frequency;
        const at = start + index * 0.11;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.11, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.18);
        oscillator.connect(gain).connect(context.destination);
        oscillator.start(at);
        oscillator.stop(at + 0.2);
    });
}

/* --------------------------- المايك --------------------------- */

export function createSilentStream() {
    const context = ensureAudioContext();
    if (!context) return null;
    try {
        const dst = context.createMediaStreamDestination();
        return dst.stream;
    } catch {
        return null;
    }
}

export function currentMic() {
    if (isMicLive() && micOutStream) return micOutStream;
    return createSilentStream();
}

export function isMicLive() {
    return Boolean(micStream?.getAudioTracks().some((track) => track.readyState === 'live'));
}

function teardownMicChain() {
    try {
        micSource?.disconnect();
    } catch {
        /* فُصل مسبقاً */
    }
    try {
        micGain?.disconnect();
    } catch {
        /* فُصل مسبقاً */
    }
    try {
        micDestination?.disconnect();
    } catch {
        /* فُصل مسبقاً */
    }
    micDestination?.stream.getTracks().forEach((track) => track.stop());
    micSource = null;
    micGain = null;
    micDestination = null;
    micOutStream = null;
}

function buildMicChain(stream) {
    const context = ensureAudioContext();
    if (!context) {
        micOutStream = stream;
        return;
    }

    try {
        micSource = context.createMediaStreamSource(stream);
        micGain = context.createGain();
        micGain.gain.value = getPreferredSelfVolume() / 100;
        micDestination = context.createMediaStreamDestination();
        micSource.connect(micGain).connect(micDestination);
        micOutStream = micDestination.stream;
    } catch {
        /* تعذر بناء سلسلة المعالجة — نرسل الصوت الخام */
        micOutStream = stream;
    }
}

export function setMicGain(percent) {
    if (!micGain) return;
    const value = Math.min(MAX_VOICE_VOLUME, Math.max(0, Number(percent) || 0)) / 100;
    const context = ensureAudioContext();
    try {
        micGain.gain.setTargetAtTime(value, context.currentTime, 0.02);
    } catch {
        micGain.gain.value = value;
    }
}

export async function acquireMic(deviceId = getPreferredMicDevice(), { force = false } = {}) {
    const targetId = String(deviceId ?? '').trim();

    if (isMicLive()) {
        const liveId = micStream.getAudioTracks()[0]?.getSettings?.().deviceId ?? '';
        if (targetId ? liveId === targetId : !force) return micOutStream ?? micStream;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        const error = new Error('unsupported');
        error.name = 'NotSupportedError';
        throw error;
    }

    const constraints = { ...AUDIO_CONSTRAINTS };
    if (targetId) constraints.deviceId = { exact: targetId };

    const nextStream = await navigator.mediaDevices.getUserMedia({
        audio: constraints,
        video: false,
    });

    const previousStream = micStream;
    micStream = nextStream;
    nextStream.getAudioTracks().forEach((track) => {
        track.addEventListener('ended', () => {
            if (micStream?.getAudioTracks().includes(track)) onTrackEnded();
        });
    });

    teardownMicChain();
    buildMicChain(micStream);

    detachVAD('local');
    attachVAD('local', micStream);
    startVAD();

    previousStream?.getTracks().forEach((track) => track.stop());
    return micOutStream ?? micStream;
}

export async function acquirePreferredMic() {
    try {
        return await acquireMic();
    } catch (error) {
        if (!getPreferredMicDevice()) throw error;
        return acquireMic('');
    }
}

export function setTrackEndedHandler(handler) {
    onTrackEnded = handler;
}

export function setMicEnabled(enabled) {
    micStream?.getAudioTracks().forEach((track) => {
        track.enabled = enabled;
    });
}

export function releaseMic() {
    micStream?.getTracks().forEach((track) => track.stop());
    micStream = null;
    teardownMicChain();
    detachVAD('local');
}

/* --------------------------- أجهزة الصوت --------------------------- */

function supportsOutputSelection() {
    return typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
}

export async function listAudioDevices() {
    const result = { inputs: [], outputs: [], outputSupported: supportsOutputSelection() };
    if (!navigator.mediaDevices?.enumerateDevices) return result;

    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        for (const device of devices) {
            const item = { deviceId: device.deviceId, label: device.label };
            if (device.kind === 'audioinput') result.inputs.push(item);
            else if (device.kind === 'audiooutput') result.outputs.push(item);
        }
    } catch {
        /* تعذر تعداد الأجهزة — نرجع القوائم الفارغة */
    }
    return result;
}

export async function applyOutputDevice(element, deviceId) {
    if (!element || typeof element.setSinkId !== 'function' || !supportsOutputSelection()) return false;
    try {
        await element.setSinkId(String(deviceId ?? '').trim());
        return true;
    } catch {
        return false;
    }
}

/* --------------------------- صوت المشاركين (0-200%) --------------------------- */

export function createRemoteAudio(stream) {
    const element = document.createElement('audio');
    element.autoplay = true;
    element.playsInline = true;
    element.srcObject = stream;
    element.volume = 1;

    let source = null;
    let gain = null;
    let destination = null;

    const teardownAmp = () => {
        try {
            source?.disconnect();
        } catch {
            /* فُصل مسبقاً */
        }
        try {
            gain?.disconnect();
        } catch {
            /* فُصل مسبقاً */
        }
        try {
            destination?.disconnect();
        } catch {
            /* فُصل مسبقاً */
        }
        destination?.stream.getTracks().forEach((track) => track.stop());
        source = null;
        gain = null;
        destination = null;
    };

    const connectAmp = () => {
        const context = ensureAudioContext();
        if (!context) return false;
        try {
            source = context.createMediaStreamSource(stream);
            gain = context.createGain();
            gain.gain.value = 1;
            destination = context.createMediaStreamDestination();
            source.connect(gain).connect(destination);
            element.srcObject = destination.stream;
            element.play().catch(() => {});
            return true;
        } catch {
            teardownAmp();
            element.srcObject = stream;
            return false;
        }
    };

    return {
        element,
        setVolume(percent) {
            const value = Math.min(MAX_VOICE_VOLUME, Math.max(0, Number(percent) || 0));

            if (value <= 100) {
                if (gain) {
                    teardownAmp();
                    element.srcObject = stream;
                    element.play().catch(() => {});
                }
                try {
                    element.volume = value / 100;
                } catch {
                    /* بعض المتصفحات لا تسمح بضبط مستوى العنصر */
                }
                return;
            }

            try {
                element.volume = 1;
            } catch {
                /* بعض المتصفحات لا تسمح بضبط مستوى العنصر */
            }
            if (!gain && !connectAmp()) return;
            if (gain) gain.gain.value = value / 100;
        },
        dispose() {
            teardownAmp();
            element.pause();
            element.srcObject = null;
        },
    };
}

/* --------------------------- VAD --------------------------- */

export function setSpeakingHandler(handler) {
    onSpeaking = handler;
}

export function setLevelHandler(handler) {
    onLevel = handler;
}

export function attachVAD(id, stream) {
    if (!stream || sources.has(id)) return;
    const context = ensureAudioContext();
    if (!context) return;
    try {
        const source = context.createMediaStreamSource(stream);
        const analyser = context.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.55;
        source.connect(analyser);
        sources.set(id, {
            source,
            analyser,
            buffer: new Uint8Array(analyser.fftSize),
            speaking: false,
            silentTicks: 0,
        });
    } catch {
        /* مصدر صوتي غير قابل للتحليل */
    }
}

export function detachVAD(id) {
    const entry = sources.get(id);
    if (!entry) return;
    try {
        entry.source.disconnect();
    } catch {
        /* تم فصله مسبقاً */
    }
    sources.delete(id);
}

const measureRms = (analyser, buffer) => {
    analyser.getByteTimeDomainData(buffer);
    let sum = 0;
    for (let i = 0; i < buffer.length; i += 1) {
        const sample = (buffer[i] - 128) / 128;
        sum += sample * sample;
    }
    return Math.sqrt(sum / buffer.length);
};

function vadTick() {
    for (const [id, entry] of sources) {
        let rms = 0;
        try {
            rms = measureRms(entry.analyser, entry.buffer);
        } catch {
            continue;
        }

        if (id === 'local') onLevel(rms);

        const threshold = entry.speaking ? VAD.stop : VAD.start;
        const loud = rms > threshold;

        if (loud && !entry.speaking) {
            entry.speaking = true;
            entry.silentTicks = 0;
            onSpeaking(id, true);
        } else if (!loud && entry.speaking) {
            entry.silentTicks += 1;
            if (entry.silentTicks >= VAD.holdTicks) {
                entry.speaking = false;
                entry.silentTicks = 0;
                onSpeaking(id, false);
            }
        } else if (loud) {
            entry.silentTicks = 0;
        }
    }
}

export function startVAD() {
    if (vadTicker) return;
    vadTicker = setInterval(vadTick, VAD.tickMs);
}

export function stopVAD() {
    clearInterval(vadTicker);
    vadTicker = null;
}

/* ------------------- ضبط البتريت عبر SDP / Sender ------------------- */

const OPUS_PARAMS = [
    'usedtx=0',
    'stereo=0',
    `maxaveragebitrate=${MAX_BITRATE}`,
    'cbr=0',
    'minptime=10',
    'maxptime=20',
];

export function tuneSdp(sdp) {
    if (typeof sdp !== 'string' || !sdp) return sdp;
    return sdp
        .split('\r\n')
        .map((line) => {
            if (!line.startsWith('a=fmtp:') || !/minptime|useinbandfec|opus/i.test(line)) return line;
            let updated = line;
            for (const param of OPUS_PARAMS) {
                const key = param.split('=')[0];
                const regex = new RegExp(`;?${key}=[^;]+`, 'i');
                if (regex.test(updated)) {
                    updated = updated.replace(regex, `;${param}`);
                } else {
                    updated = `${updated};${param}`;
                }
            }
            return updated.replace(/;{2,}/g, ';');
        })
        .join('\r\n');
}

export async function applyLowBitrate(pc) {
    if (!pc) return;
    try {
        const sender = pc.getSenders().find((item) => item.track?.kind === 'audio');
        if (!sender) return;
        const parameters = sender.getParameters();
        if (!parameters.encodings?.length) parameters.encodings = [{}];
        parameters.encodings[0].maxBitrate = MAX_BITRATE;
        parameters.encodings[0].priority = 'high';
        parameters.encodings[0].networkPriority = 'high';
        await sender.setParameters(parameters);
    } catch {
        /* بعض المتصفحات ترفض تعديل المعاملات */
    }
}

export function waitForPeerConnection(mediaConnection, timeout = 9000) {
    return new Promise((resolve) => {
        const startedAt = Date.now();
        const timer = setInterval(() => {
            if (mediaConnection?.peerConnection) {
                clearInterval(timer);
                resolve(mediaConnection.peerConnection);
            } else if (Date.now() - startedAt > timeout) {
                clearInterval(timer);
                resolve(null);
            }
        }, 120);
    });
}

/* ------------------------- قياس البتريت ------------------------- */

let statsTimer = null;

export function startBitrateStats(getConnections, onUpdate) {
    stopBitrateStats();
    let lastBytes = 0;
    let lastAt = 0;

    statsTimer = setInterval(async () => {
        let bytes = 0;
        for (const pc of getConnections()) {
            if (!pc) continue;
            try {
                const report = await pc.getStats();
                report.forEach((row) => {
                    if (row.type === 'outbound-rtp' && row.kind === 'audio') bytes += row.bytesSent ?? 0;
                });
            } catch {
                /* تقرير غير متاح */
            }
        }
        const now = performance.now();
        if (lastAt) {
            const seconds = (now - lastAt) / 1000;
            onUpdate(Math.max(0, Math.round(((bytes - lastBytes) * 8) / seconds / 1000)));
        }
        lastBytes = bytes;
        lastAt = now;
    }, STATS_INTERVAL);
}

export function stopBitrateStats() {
    clearInterval(statsTimer);
    statsTimer = null;
}
