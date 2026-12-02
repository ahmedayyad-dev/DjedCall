/* نقطة الدخول: ربط الأحداث بالوحدات */

import {
    DEFAULT_PEER_SERVER,
    STORAGE_KEYS,
    getEffectivePeerServer,
    getPreferredMicDevice,
    getPreferredOutputDevice,
    getSavedServers,
    resetCustomServers,
    saveCustomServers,
    savePreferredMicDevice,
    savePreferredOutputDevice,
} from './config.js';
import { cleanName, extractYouTubeId } from './guard.js';
import { STR } from './strings.js';
import { $, generateRoomCode, readRoute, readStorage, writeStorage } from './utils.js';
import * as audio from './audio.js';
import * as rtc from './rtc.js';
import * as ui from './ui.js';
import * as yt from './youtube.js';

const joinForm = $('join-form');
const usernameInput = $('username-input');
const roomInput = $('room-input');
const randomRoomBtn = $('random-room-btn');
const testMicBtn = $('test-mic-btn');
const micBtn = $('toggle-mic-btn');
const leaveBtn = $('leave-room-btn');
const copyBtn = $('copy-link-btn');
const roomCodeBtn = $('room-code-btn');
const editNameBtn = $('edit-name-btn');
const renameForm = $('rename-form');
const renameInput = $('rename-input');
const renameCancelBtn = $('rename-cancel-btn');
const chatToggleButtons = [$('toggle-chat-header-btn'), $('toggle-chat-footer-btn')];
const closeChatBtn = $('close-chat-btn');
const joinRoomBtn = $('join-room-btn');

/* عناصر نافذة إعدادات الخوادم */
const openSettingsBtn = $('open-settings-btn');
const closeSettingsBtn = $('close-settings-btn');
const settingsModal = $('settings-modal');
const settingsForm = $('settings-form');
const resetSettingsBtn = $('reset-settings-btn');

const cfgPeerHost = $('cfg-peer-host');
const cfgPeerPort = $('cfg-peer-port');
const cfgPeerPath = $('cfg-peer-path');
const cfgPeerSecure = $('cfg-peer-secure');
const cfgTurnUrl = $('cfg-turn-url');
const cfgTurnUser = $('cfg-turn-user');
const cfgTurnPass = $('cfg-turn-pass');

/* عناصر نافذة إعدادات الصوت والأجهزة */
const openAudioSettingsBtn = $('open-audio-settings-btn');
const openAudioSettingsRoomBtn = $('open-audio-settings-room-btn');
const closeAudioSettingsBtn = $('close-audio-settings-btn');
const closeAudioSettingsBtn2 = $('close-audio-settings-btn-2');
const resetAudioDevicesBtn = $('reset-audio-devices-btn');
const audioSettingsModal = $('audio-settings-modal');
const cfgMicDevice = $('cfg-mic-device');
const cfgOutputDevice = $('cfg-output-device');

/* مستوى صوت الميديا */
const ytVolumeSlider = $('yt-volume');
const miniAudioVolumeSlider = $('mini-audio-volume');

/* عناصر يوتيوب والمشاهدة المشتركة */
const toggleYouTubeBtn = $('toggle-youtube-btn');
const closeYouTubeBtn = $('close-youtube-btn');
const ytModal = $('youtube-modal');
const ytSearchForm = $('yt-search-form');
const ytSearchInput = $('yt-search-input');
const ytOptVideo = $('yt-opt-video');
const ytOptAudio = $('yt-opt-audio');
const ytPlayToggleBtn = $('yt-play-toggle-btn');
const ytStopBtn = $('yt-stop-btn');
const ytModeToggleBtn = $('yt-mode-toggle-btn');
const ytSeekBar = $('yt-seek-bar');

const miniAudioPlayBtn = $('mini-audio-play-btn');
const miniAudioModeBtn = $('mini-audio-mode-btn');
const miniAudioStopBtn = $('mini-audio-stop-btn');
const miniAudioSeek = $('mini-audio-seek');

async function handleJoin(event) {
    event.preventDefault();
    if (rtc.state.inRoom || rtc.state.joining) return;

    const typedName = usernameInput.value.trim();
    const name = cleanName(typedName);
    if (!name) {
        ui.toast(typedName ? STR.nameInvalid : STR.nameRequired, 'error');
        usernameInput.focus();
        return;
    }

    const room = roomInput.value.trim();
    if (!room) {
        ui.toast(STR.roomRequired, 'error');
        roomInput.focus();
        return;
    }

    writeStorage(STORAGE_KEYS.name, name);
    writeStorage(STORAGE_KEYS.room, room);

    if (joinRoomBtn) joinRoomBtn.disabled = true;

    audio.ensureAudioContext();
    try {
        await rtc.join(room, name);
    } finally {
        if (joinRoomBtn) joinRoomBtn.disabled = false;
    }
}

async function handleMicTest() {
    ui.setMicTestStatus(STR.micTesting);
    audio.ensureAudioContext();
    try {
        await audio.acquireMic(getPreferredMicDevice(), { force: true });
        audio.setMicEnabled(true);
        audio.startVAD();
        ui.setMicTestStatus(STR.micTestReady);
    } catch {
        ui.setMicTestStatus(STR.micTestFail);
        ui.toast(STR.micTestFail, 'error');
    }
}

function handleChatToggle() {
    ui.toggleChat();
    if (ui.isChatVisible()) ui.focusChatInput();
}

function openRename() {
    if (!rtc.state.inRoom) return;
    renameInput.value = rtc.state.myName;
    renameForm.hidden = false;
    renameInput.focus();
    renameInput.select();
}

function closeRename() {
    renameForm.hidden = true;
}

function handleRename(event) {
    event.preventDefault();
    const typed = renameInput.value.trim();
    const name = cleanName(typed);
    if (!name) {
        ui.toast(typed ? STR.nameInvalid : STR.nameRequired, 'error');
        renameInput.focus();
        return;
    }

    if (!rtc.rename(name)) return;
    writeStorage(STORAGE_KEYS.name, name);
    closeRename();
    ui.toast(STR.nameUpdated, 'ok');
}

/* ------------------------- نافذة إعدادات الخوادم ------------------------- */

function openSettings() {
    const saved = getSavedServers();
    const effectivePeer = getEffectivePeerServer();

    cfgPeerHost.value = saved?.peerServer?.host || effectivePeer.host || '';
    cfgPeerPort.value = saved?.peerServer?.port || effectivePeer.port || 443;
    cfgPeerPath.value = saved?.peerServer?.path || effectivePeer.path || '/';
    cfgPeerSecure.checked = saved?.peerServer ? saved.peerServer.secure !== false : effectivePeer.secure !== false;

    if (saved?.turnServer?.url) {
        cfgTurnUrl.value = saved.turnServer.url || '';
        cfgTurnUser.value = saved.turnServer.username || '';
        cfgTurnPass.value = saved.turnServer.credential || '';
    } else {
        cfgTurnUrl.value = '';
        cfgTurnUser.value = '';
        cfgTurnPass.value = '';
    }

    settingsModal.hidden = false;
    cfgPeerHost.focus();
}

function closeSettings() {
    settingsModal.hidden = true;
}

function handleSaveSettings(event) {
    event.preventDefault();
    const host = cfgPeerHost.value.trim();
    if (!host) {
        ui.toast(STR.settingsInvalid, 'error');
        cfgPeerHost.focus();
        return;
    }

    const port = Number(cfgPeerPort.value) || 443;
    const path = cfgPeerPath.value.trim() || '/';
    const secure = cfgPeerSecure.checked;

    const turnUrl = cfgTurnUrl.value.trim();
    const turnUser = cfgTurnUser.value.trim();
    const turnPass = cfgTurnPass.value.trim();

    const config = {
        peerServer: { host, port, path, secure },
    };

    if (turnUrl) {
        config.turnServer = {
            url: turnUrl,
            username: turnUser,
            credential: turnPass,
        };
    }

    saveCustomServers(config);
    closeSettings();
    ui.toast(STR.settingsSaved, 'ok');
}

function handleResetSettings() {
    resetCustomServers();
    const defPeer = DEFAULT_PEER_SERVER;
    cfgPeerHost.value = defPeer.host;
    cfgPeerPort.value = defPeer.port;
    cfgPeerPath.value = defPeer.path;
    cfgPeerSecure.checked = defPeer.secure;
    cfgTurnUrl.value = '';
    cfgTurnUser.value = '';
    cfgTurnPass.value = '';
    closeSettings();
    ui.toast(STR.settingsReset, 'ok');
}

/* ------------------------- نافذة إعدادات الصوت والأجهزة ------------------------- */

function fillDeviceSelect(select, devices, selectedId, genericLabel) {
    if (!select) return;

    const options = [new Option(STR.deviceDefault, '')];
    devices.forEach((device, index) => {
        if (!device.deviceId) return;
        const label = device.label?.trim() || genericLabel(index + 1);
        options.push(new Option(label, device.deviceId));
    });
    select.replaceChildren(...options);

    const available = devices.some((device) => device.deviceId === selectedId);
    select.value = available ? selectedId : '';
}

async function populateAudioDevices() {
    const devices = await audio.listAudioDevices();

    fillDeviceSelect(cfgMicDevice, devices.inputs, getPreferredMicDevice(), STR.micDeviceGeneric);

    if (!devices.outputSupported) {
        cfgOutputDevice.replaceChildren(new Option(STR.outputUnsupported, ''));
        cfgOutputDevice.disabled = true;
        return;
    }

    cfgOutputDevice.disabled = false;
    fillDeviceSelect(cfgOutputDevice, devices.outputs, getPreferredOutputDevice(), STR.outputDeviceGeneric);
}

function openAudioSettings() {
    audioSettingsModal.hidden = false;
    populateAudioDevices();
}

function closeAudioSettings() {
    audioSettingsModal.hidden = true;
}

let micSwitchBusy = false;

async function handleMicDeviceChange() {
    if (micSwitchBusy) return;
    micSwitchBusy = true;
    cfgMicDevice.disabled = true;

    const nextDevice = cfgMicDevice.value;
    const previousDevice = getPreferredMicDevice();
    savePreferredMicDevice(nextDevice);

    try {
        const switched = await rtc.switchMicrophone(nextDevice);
        if (!switched) {
            savePreferredMicDevice(previousDevice);
            cfgMicDevice.value = previousDevice;
            ui.toast(STR.micSwitchFail, 'error');
            return;
        }
        ui.toast(STR.deviceSaved, 'ok');
    } finally {
        micSwitchBusy = false;
        cfgMicDevice.disabled = false;
    }
}

async function handleOutputDeviceChange() {
    savePreferredOutputDevice(cfgOutputDevice.value);
    const applied = await rtc.applyOutputRouting();
    ui.toast(applied ? STR.deviceSaved : STR.outputSwitchFail, applied ? 'ok' : 'error');
}

async function handleResetAudioDevices() {
    savePreferredMicDevice('');
    savePreferredOutputDevice('');
    cfgMicDevice.value = '';
    if (!cfgOutputDevice.disabled) cfgOutputDevice.value = '';

    await rtc.switchMicrophone('');
    await rtc.applyOutputRouting();
    ui.toast(STR.audioPrefsReset, 'ok');
}

function handleMediaVolumeInput(event) {
    yt.setMediaVolume(Number(event.currentTarget.value));
}

function handleSeek(slider) {
    if (!yt.state.current?.duration) return;
    const pct = Number(slider.value) || 0;
    const targetSec = (pct / 100) * yt.state.current.duration;
    yt.seekMedia(targetSec);
}

async function playYouTubeVideo(videoId, title) {
    if (!videoId) return;
    const mode = yt.state.selectedMode || 'video';
    await yt.loadMedia({
        videoId,
        title,
        ownerId: rtc.state.myId,
        ownerName: rtc.state.myName,
        globalMode: mode,
        startTime: 0,
        isPlaying: true,
    });
    rtc.broadcast({
        type: 'yt-play',
        videoId,
        title,
        ownerId: rtc.state.myId,
        ownerName: rtc.state.myName,
        globalMode: mode,
        time: 0,
        isPlaying: true,
    });
}

async function handleYouTubeSearch(event) {
    event.preventDefault();
    const query = ytSearchInput.value.trim();
    if (!query) return;

    const directId = extractYouTubeId(query);
    if (directId) {
        ui.setSearchResultsLoading(true);
        const details = await yt.fetchVideoDetails(directId);
        ui.closeYouTubeModal();
        ytSearchInput.value = '';
        await playYouTubeVideo(directId, details?.title || `${STR.ytTitle} (${directId})`);
        return;
    }

    ui.setSearchResultsLoading(true);
    try {
        const results = await yt.searchVideos(query);
        ui.renderSearchResults(results, (selected) => {
            ui.closeYouTubeModal();
            ytSearchInput.value = '';
            playYouTubeVideo(selected.videoId, selected.title);
        });
    } catch {
        ui.toast(STR.ytSearchFail, 'error');
        ui.setSearchResultsLoading(false);
    }
}

function init() {
    rtc.wireAudioHandlers();
    ui.setPeerVolumeHandler(rtc.setPeerVolume);
    ui.setSelfVolumeHandler(rtc.setSelfVolume);
    yt.syncVolumeUI();

    joinForm.addEventListener('submit', handleJoin);
    randomRoomBtn.addEventListener('click', () => {
        roomInput.value = generateRoomCode();
        roomInput.focus();
    });
    testMicBtn.addEventListener('click', handleMicTest);

    micBtn.addEventListener('click', rtc.toggleMute);
    leaveBtn.addEventListener('click', rtc.leave);
    copyBtn.addEventListener('click', rtc.shareLink);
    roomCodeBtn.addEventListener('click', rtc.shareLink);
    editNameBtn.addEventListener('click', () => (renameForm.hidden ? openRename() : closeRename()));
    renameForm.addEventListener('submit', handleRename);
    renameCancelBtn.addEventListener('click', closeRename);
    renameInput.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            closeRename();
        }
    });

    ui.onChatSubmit(rtc.sendChat);
    for (const button of chatToggleButtons) button.addEventListener('click', handleChatToggle);
    closeChatBtn.addEventListener('click', () => ui.setChatOpen(false));

    openSettingsBtn?.addEventListener('click', openSettings);
    closeSettingsBtn?.addEventListener('click', closeSettings);
    settingsForm?.addEventListener('submit', handleSaveSettings);
    resetSettingsBtn?.addEventListener('click', handleResetSettings);
    settingsModal?.addEventListener('click', (event) => {
        if (event.target === settingsModal) closeSettings();
    });

    openAudioSettingsBtn?.addEventListener('click', openAudioSettings);
    openAudioSettingsRoomBtn?.addEventListener('click', openAudioSettings);
    closeAudioSettingsBtn?.addEventListener('click', closeAudioSettings);
    closeAudioSettingsBtn2?.addEventListener('click', closeAudioSettings);
    audioSettingsModal?.addEventListener('click', (event) => {
        if (event.target === audioSettingsModal) closeAudioSettings();
    });
    cfgMicDevice?.addEventListener('change', handleMicDeviceChange);
    cfgOutputDevice?.addEventListener('change', handleOutputDeviceChange);
    resetAudioDevicesBtn?.addEventListener('click', handleResetAudioDevices);
    navigator.mediaDevices?.addEventListener?.('devicechange', () => {
        if (audioSettingsModal && !audioSettingsModal.hidden) populateAudioDevices();
        if (!getPreferredOutputDevice()) rtc.applyOutputRouting();
    });

    for (const slider of [ytVolumeSlider, miniAudioVolumeSlider]) {
        slider?.addEventListener('input', handleMediaVolumeInput);
    }

    window.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            if (audioSettingsModal && !audioSettingsModal.hidden) {
                closeAudioSettings();
            } else if (settingsModal && !settingsModal.hidden) {
                closeSettings();
            } else if (ui.isYouTubeModalOpen()) {
                ui.closeYouTubeModal();
            }
        }
    });

    toggleYouTubeBtn?.addEventListener('click', () => {
        if (!rtc.state.inRoom) return;
        ui.openYouTubeModal();
    });
    closeYouTubeBtn?.addEventListener('click', ui.closeYouTubeModal);
    ytModal?.addEventListener('click', (event) => {
        if (event.target === ytModal) ui.closeYouTubeModal();
    });

    ytOptVideo?.addEventListener('click', () => {
        ytOptVideo.classList.add('active');
        ytOptAudio?.classList.remove('active');
        yt.state.selectedMode = 'video';
    });
    ytOptAudio?.addEventListener('click', () => {
        ytOptAudio.classList.add('active');
        ytOptVideo?.classList.remove('active');
        yt.state.selectedMode = 'audio';
    });

    let previewDebounce = null;
    ytSearchInput?.addEventListener('input', () => {
        const val = ytSearchInput.value.trim();
        yt.notifyTyping(val);

        clearTimeout(previewDebounce);
        const directId = extractYouTubeId(val);
        if (directId) {
            ui.setSearchResultsLoading(true);
            previewDebounce = setTimeout(async () => {
                const details = await yt.fetchVideoDetails(directId);
                if (details && ytSearchInput.value.trim() === val) {
                    ui.renderSearchResults([details], (selected) => {
                        ui.closeYouTubeModal();
                        ytSearchInput.value = '';
                        playYouTubeVideo(selected.videoId, selected.title);
                    });
                }
            }, 250);
        }
    });
    ytSearchForm?.addEventListener('submit', handleYouTubeSearch);

    ytPlayToggleBtn?.addEventListener('click', yt.togglePlay);
    miniAudioPlayBtn?.addEventListener('click', yt.togglePlay);

    ytStopBtn?.addEventListener('click', () => yt.stopMedia({ broadcast: true }));
    miniAudioStopBtn?.addEventListener('click', () => yt.stopMedia({ broadcast: true }));

    ytModeToggleBtn?.addEventListener('click', yt.toggleMode);
    miniAudioModeBtn?.addEventListener('click', yt.toggleMode);

    ytSeekBar?.addEventListener('change', () => handleSeek(ytSeekBar));
    miniAudioSeek?.addEventListener('change', () => handleSeek(miniAudioSeek));

    window.addEventListener('focus', () => {
        if (ui.isChatVisible()) ui.clearUnread();
    });
    document.addEventListener('pointerdown', () => audio.ensureAudioContext(), { passive: true });
    window.addEventListener('beforeunload', () => rtc.leave());
    window.addEventListener('pagehide', () => rtc.leave());

    const savedName = cleanName(readStorage(STORAGE_KEYS.name));
    if (savedName) usernameInput.value = savedName;

    const params = new URLSearchParams(location.search);
    const route = readRoute();
    const roomFromLink = params.get('room') ?? params.get('r') ?? route.room;

    if (roomFromLink) roomInput.value = roomFromLink.slice(0, 25);

    /* الاسم لا يُقرأ من الرابط أبداً: من التخزين المحلي فقط أو إدخال أول مرة */
    if (savedName) roomInput.focus();
    else usernameInput.focus();

    ui.showLobby();
    ui.updateMicButton(false);
    ui.resetChat();
    ui.resetMicMeter();
    ui.updatePeersCount(1);
}

init();
