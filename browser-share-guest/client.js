'use strict';

/* StudyCast — Guest page (3-Channel WebSocket + AudioWorklet + Video-Only MSE)
 *   - wsControl: room lifecycle, metadata, and uncongested CDP remote control
 *   - wsMedia:   video-only VP8 WebM stream via MSE (never glitches audio)
 *   - wsAudio:   dedicated 24kHz PCM AudioWorklet ring-buffer (zero kat-kat cuts)
 */

const $ = id => document.getElementById(id);

let toastTimer;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

/* ---------- theme ---------- */
document.querySelectorAll('.themeBtn').forEach(btn => btn.addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  try { localStorage.setItem('studycast-theme', next); } catch (_e) { }
}));

/* ---------- state ---------- */
let wsControl = null;
let wsMedia = null;
let wsAudio = null;
let currentCode = '';
let attempt = 0;
let leaving = false;
let everConnected = false;
let retries = 0;
let connectTimer = null, retryTimer = null, pingTimer = null, catchupTimer = null;

let caps = { live: false, control: false };
let live = { active: false, tabId: null, title: '', url: '' };
let hasStream = false;
let controlOn = false;
let userReleasedControl = false;

/* ---------- Video-Only MSE state ---------- */
const DEFAULT_MIME = 'video/webm; codecs="vp8"';
const MIN_START_BUFFER = 0.25;
let currentMime = DEFAULT_MIME;
let mediaSource = null;
let sourceBuffer = null;
let objectUrl = null;
let chunkQueue = [];
let waitingForBuffer = true;
let lastStreamResetReq = 0;

/* ---------- AudioWorklet Ring-Buffer state ---------- */
let playAudioCtx = null;
let playAudioNode = null;
let playAudioGain = null;
let audioInitPromise = null;
let hostSampleRate = 24000;

function requestStreamReset() {
  const now = Date.now();
  if (now - lastStreamResetReq < 2000) return;
  lastStreamResetReq = now;
  sourceBuffer = null;
  chunkQueue = [];
  send({ type: 'request_stream' });
}

/* ============================================================ JOIN VIEW ============================================================ */
const keys = [...document.querySelectorAll('#keys input')];
const keysBox = $('keys');

const clean = s => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const getCode = () => keys.map(k => k.value).join('');

function setJoinStatus(text, kind) {
  const el = $('joinStatus');
  el.textContent = text || '';
  if (kind) el.dataset.kind = kind; else delete el.dataset.kind;
}

function fillKeys(code) {
  const chars = clean(code).slice(0, 6);
  keys.forEach((k, i) => { k.value = chars[i] || ''; k.classList.toggle('filled', !!k.value); });
  return chars.length;
}

keys.forEach((input, i) => {
  input.addEventListener('focus', () => input.select());
  input.addEventListener('input', () => {
    const c = clean(input.value).slice(-1);
    input.value = c;
    input.classList.toggle('filled', !!c);
    keysBox.classList.remove('invalid');
    if (c && i < keys.length - 1) keys[i + 1].focus();
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Backspace' && !input.value && i > 0) { e.preventDefault(); keys[i - 1].value = ''; keys[i - 1].classList.remove('filled'); keys[i - 1].focus(); }
    else if (e.key === 'ArrowLeft' && i > 0) { e.preventDefault(); keys[i - 1].focus(); }
    else if (e.key === 'ArrowRight' && i < keys.length - 1) { e.preventDefault(); keys[i + 1].focus(); }
  });
  input.addEventListener('paste', e => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text');
    let code = text;
    try { const u = new URL(text.trim()); code = u.searchParams.get('room') || text; } catch (_err) { }
    const n = fillKeys(code);
    keys[Math.min(n, 5)].focus();
  });
});

$('joinForm').addEventListener('submit', e => {
  e.preventDefault();
  const code = getCode();
  if (code.length !== 6) {
    keysBox.classList.remove('invalid'); void keysBox.offsetWidth; keysBox.classList.add('invalid');
    setJoinStatus('Enter all 6 characters of the code.', 'error');
    (keys.find(k => !k.value) || keys[0]).focus();
    return;
  }
  retries = 0; everConnected = false; leaving = false;
  ensureAudioPlayer().catch(() => {});
  connect(code, 'fresh');
});

/* ============================================================ CONNECTION ============================================================ */
function teardownSockets() {
  clearTimeout(connectTimer);
  clearInterval(pingTimer);
  const c = wsControl;
  const m = wsMedia;
  const a = wsAudio;
  wsControl = null;
  wsMedia = null;
  wsAudio = null;
  if (c) { try { c.close(1000, 'Guest left'); } catch (_e) { } }
  if (m) { try { m.close(1000, 'Guest left'); } catch (_e) { } }
  if (a) { try { a.close(1000, 'Guest left'); } catch (_e) { } }
}

function setConn(state, text) {
  $('conn').dataset.state = state;
  $('connText').textContent = text;
}

function wsUrlForRoom(code, channel) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}?role=guest&room=${encodeURIComponent(code)}&channel=${channel}`;
}

function openMediaSocket(code, mine) {
  const old = wsMedia;
  wsMedia = null;
  if (old) { try { old.close(1000, 'Reopening media'); } catch (_e) { } }

  const mediaSock = new WebSocket(wsUrlForRoom(code, 'media'));
  mediaSock.binaryType = 'arraybuffer';
  wsMedia = mediaSock;

  mediaSock.onopen = () => {
    if (mine !== attempt || wsMedia !== mediaSock) return;
    send({ type: 'request_stream' });
  };

  mediaSock.onmessage = (event) => {
    if (mine !== attempt || wsMedia !== mediaSock) return;
    if (event.data instanceof ArrayBuffer) {
      onBinaryChunk(event.data);
    }
  };

  mediaSock.onclose = () => {
    if (mine !== attempt || wsMedia !== mediaSock || leaving) return;
    wsMedia = null;
    if (wsControl && wsControl.readyState === WebSocket.OPEN) {
      setTimeout(() => {
        if (mine === attempt && !leaving && !wsMedia && wsControl && wsControl.readyState === WebSocket.OPEN) {
          openMediaSocket(code, mine);
        }
      }, 1000);
    }
  };
}

function openAudioSocket(code, mine) {
  const old = wsAudio;
  wsAudio = null;
  if (old) { try { old.close(1000, 'Reopening audio'); } catch (_e) { } }

  const audioSock = new WebSocket(wsUrlForRoom(code, 'audio'));
  audioSock.binaryType = 'arraybuffer';
  wsAudio = audioSock;

  audioSock.onopen = () => {
    if (mine !== attempt || wsAudio !== audioSock) return;
    ensureAudioPlayer().then(() => {
      if (playAudioNode) playAudioNode.port.postMessage('reset');
    }).catch(() => {});
  };

  audioSock.onmessage = (event) => {
    if (mine !== attempt || wsAudio !== audioSock) return;
    if (event.data instanceof ArrayBuffer && playAudioNode) {
      try {
        playAudioNode.port.postMessage(event.data, [event.data]);
      } catch (_e) { }
    }
  };

  audioSock.onclose = () => {
    if (mine !== attempt || wsAudio !== audioSock || leaving) return;
    wsAudio = null;
    if (wsControl && wsControl.readyState === WebSocket.OPEN) {
      setTimeout(() => {
        if (mine === attempt && !leaving && !wsAudio && wsControl && wsControl.readyState === WebSocket.OPEN) {
          openAudioSocket(code, mine);
        }
      }, 1000);
    }
  };
}

function connect(code, mode) {
  teardownSockets();
  clearTimeout(retryTimer);
  currentCode = code;
  const mine = ++attempt;

  if (mode === 'fresh') {
    setJoinStatus('Connecting to room ' + code + '…', 'busy');
    $('joinBtn').disabled = true;
  }

  let serverError = '';

  const fail = msg => {
    if (mine !== attempt) return;
    teardownSockets();
    if (mode === 'retry' && retries < 5 && !leaving) {
      retries++;
      setConn('reconnecting', 'Reconnecting…');
      retryTimer = setTimeout(() => connect(code, 'retry'), 1500 + retries * 1000);
      return;
    }
    exitSession(msg);
  };

  connectTimer = setTimeout(() => fail('Could not reach that room. Check the code, and make sure the host is still sharing.'), 15000);

  const ctrl = new WebSocket(wsUrlForRoom(code, 'control'));
  wsControl = ctrl;

  ctrl.onopen = () => {
    if (mine !== attempt || wsControl !== ctrl) return;
    clearTimeout(connectTimer);
    everConnected = true;
    retries = 0;
    showSession(code);
    setConn('connected', 'Connected');
    send({ type: 'ready' });
    openAudioSocket(code, mine);
    openMediaSocket(code, mine);
    startPing();
  };

  ctrl.onmessage = (event) => {
    if (mine !== attempt || wsControl !== ctrl) return;
    if (typeof event.data === 'string') {
      let msg;
      try { msg = JSON.parse(event.data); } catch (_e) { return; }
      if (msg && msg.type === 'error' && msg.error) serverError = msg.error;
      onHostMessage(msg);
    }
  };

  ctrl.onclose = (ev) => {
    if (mine !== attempt || leaving || wsControl !== ctrl) return;
    if (serverError) return fail(serverError);
    if (ev.code === 1008) return fail('No active room with that code. Check it and try again.');
    if (everConnected) {
      mode = 'retry';
      fail('Lost the connection to the host.');
    } else {
      fail('Could not reach that room. Check the code and try again.');
    }
  };

  ctrl.onerror = () => {
    // onclose handles reporting
  };
}

function startPing() {
  clearInterval(pingTimer);
  pingTimer = setInterval(() => {
    send({ type: 'ping', t: performance.now() });
  }, 3000);
}

function exitSession(message) {
  leaving = true;
  clearTimeout(retryTimer);
  teardownSockets();
  setControl(false, true);
  detachStream();
  stopAudioPlayer();
  caps = { live: false, control: false };
  live = { active: false, tabId: null, title: '', url: '' };
  userReleasedControl = false;
  $('viewSession').hidden = true;
  $('viewJoin').hidden = false;
  $('joinBtn').disabled = false;
  setJoinStatus(message || '', message ? 'error' : '');
  try { history.replaceState(null, '', location.pathname); } catch (_e) { }
  keys[0].focus();
}

$('leaveBtn').addEventListener('click', () => exitSession(''));

function showSession(code) {
  $('roomCode').textContent = code;
  $('viewJoin').hidden = true;
  $('viewSession').hidden = false;
  $('joinBtn').disabled = false;
  setJoinStatus('');
  window.scrollTo(0, 0);
  renderAll();
}

/* ============================================================ HOST MESSAGES ============================================================ */
function onHostMessage(m) {
  if (!m || typeof m !== 'object') return;
  switch (m.type) {
    case 'hello':
    case 'caps':
      if (m.mimeType) currentMime = m.mimeType;
      if (m.audioSampleRate > 0) {
        hostSampleRate = m.audioSampleRate;
        if (playAudioNode) playAudioNode.port.postMessage({ type: 'rate', sampleRate: hostSampleRate });
      }
      caps = { live: !!(m.caps && m.caps.live), control: !!(m.caps && m.caps.control) };
      if (!caps.live) detachStream();
      if (!(caps.control && caps.live) && controlOn) setControl(false, true);
      renderAll();
      break;

    case 'stream_reset':
      if (m.mimeType) currentMime = m.mimeType;
      if (m.audioSampleRate > 0) hostSampleRate = m.audioSampleRate;
      if (playAudioNode) {
        playAudioNode.port.postMessage({ type: 'rate', sampleRate: hostSampleRate });
        playAudioNode.port.postMessage('reset');
      }
      resetMediaSource(currentMime);
      break;

    case 'live_info':
      live = { active: !!m.active, tabId: m.tabId, title: m.title || '', url: m.url || '' };
      updateAddress();
      updateStage();
      break;

    case 'control_status':
      if (m.error) { toast(m.error); setControl(false, true); }
      else if (m.active === false && controlOn) {
        if (m.reason === 'canceled_by_user') toast('Host closed remote control from Chrome.');
        else if (m.reason === 'disabled') toast('Host turned off remote control.');
        if (m.reason === 'canceled_by_user' || m.reason === 'disabled') setControl(false, true);
      }
      break;

    case 'pong': {
      const rtt = Math.round(performance.now() - m.t);
      setConn(rtt > 350 ? 'slow' : 'connected', 'Connected (' + rtt + ' ms)');
      break;
    }

    case 'bye':
      leaving = true;
      exitSession('Host stopped sharing.');
      break;
  }
}

function renderAll() {
  const canControl = !!(caps.control && caps.live && hasStream);
  $('controlBtn').disabled = !canControl;
  if (canControl && !controlOn && !userReleasedControl) {
    setControl(true, true);
  }
  updateNavButtons();
  updateStage();
  updateAddress();
}

/* ============================================================ AUDIOWORKLET PLAYBACK ============================================================ */
let wantMuted = false;
try { wantMuted = localStorage.getItem('studycast-muted') === '1'; } catch (_e) { }
let unlockArmed = false;

function paintSound() {
  const btn = $('soundBtn');
  btn.hidden = !hasStream;
  $('soundUse').setAttribute('href', wantMuted ? '#i-mute' : '#i-sound');
  btn.setAttribute('aria-label', wantMuted ? 'Unmute' : 'Mute');
  btn.title = wantMuted ? 'Unmute' : 'Mute';
}

function armUnlock() {
  if (unlockArmed) return;
  unlockArmed = true;
  const go = e => {
    document.removeEventListener('pointerdown', go, true);
    document.removeEventListener('keydown', go, true);
    unlockArmed = false;
    if (playAudioCtx && playAudioCtx.state === 'suspended') {
      playAudioCtx.resume().catch(() => {});
    }
    if (e && e.target && e.target.closest && e.target.closest('#soundBtn')) return;
    if (playAudioGain) playAudioGain.gain.value = wantMuted ? 0 : 1;
    paintSound();
  };
  document.addEventListener('pointerdown', go, true);
  document.addEventListener('keydown', go, true);
}

async function ensureAudioPlayer() {
  if (playAudioNode && playAudioCtx) {
    if (playAudioCtx.state === 'suspended') {
      playAudioCtx.resume().catch(() => armUnlock());
    }
    return;
  }
  if (audioInitPromise) return audioInitPromise;

  audioInitPromise = (async () => {
    const ctx = new AudioContext({ sampleRate: 24000, latencyHint: 'interactive' });
    playAudioCtx = ctx;
    await ctx.audioWorklet.addModule('audio-play-worklet.js');
    if (playAudioCtx !== ctx) {
      try { ctx.close(); } catch (_e) { }
      return;
    }
    const node = new AudioWorkletNode(ctx, 'tab-audio-play', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2]
    });
    node.port.postMessage({ type: 'rate', sampleRate: hostSampleRate });
    const gain = ctx.createGain();
    gain.gain.value = wantMuted ? 0 : 1;
    node.connect(gain);
    gain.connect(ctx.destination);
    playAudioNode = node;
    playAudioGain = gain;

    if (ctx.state === 'suspended') {
      armUnlock();
      if (!wantMuted) toast('Click anywhere to turn on sound.');
      ctx.resume().catch(() => {});
    }
  })().finally(() => { audioInitPromise = null; });

  return audioInitPromise;
}

function stopAudioPlayer() {
  if (playAudioNode) {
    try { playAudioNode.disconnect(); } catch (_e) { }
    playAudioNode = null;
  }
  if (playAudioGain) {
    try { playAudioGain.disconnect(); } catch (_e) { }
    playAudioGain = null;
  }
  if (playAudioCtx) {
    try { playAudioCtx.close(); } catch (_e) { }
    playAudioCtx = null;
  }
}

$('soundBtn').addEventListener('click', () => {
  wantMuted = !wantMuted;
  try { localStorage.setItem('studycast-muted', wantMuted ? '1' : '0'); } catch (_e) { }
  if (playAudioGain) playAudioGain.gain.value = wantMuted ? 0 : 1;
  if (!wantMuted && playAudioCtx && playAudioCtx.state === 'suspended') {
    playAudioCtx.resume().catch(() => {});
  }
  paintSound();
  if (controlOn) stage.focus({ preventScroll: true });
});

/* ============================================================ VIDEO-ONLY MSE PLAYBACK ============================================================ */
const video = $('video');
const stage = $('stage');

function startVideoPlayback() {
  video.muted = true; // Audio plays via dedicated AudioWorklet channel
  video.play().catch(() => {});
  paintSound();
}

function pickSupportedMime(preferred) {
  const list = [
    preferred,
    'video/webm; codecs="vp8"',
    'video/webm;codecs=vp8',
    'video/webm'
  ].filter(Boolean);
  for (const m of list) {
    if (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(m)) return m;
  }
  return 'video/webm; codecs="vp8"';
}

function resetMediaSource(mimeType) {
  clearInterval(catchupTimer);
  chunkQueue = [];
  sourceBuffer = null;
  waitingForBuffer = true;
  if (mediaSource) {
    try { if (mediaSource.readyState === 'open') mediaSource.endOfStream(); } catch (_e) { }
    mediaSource = null;
  }
  if (objectUrl) {
    try { URL.revokeObjectURL(objectUrl); } catch (_e) { }
    objectUrl = null;
  }

  const ms = new MediaSource();
  mediaSource = ms;
  objectUrl = URL.createObjectURL(ms);
  video.pause();
  video.muted = true;
  video.srcObject = null;
  video.src = objectUrl;
  video.playbackRate = 1.0;
  video.dataset.live = 'true';
  hasStream = true;
  renderAllLight();
  paintSound();

  const chosen = pickSupportedMime(mimeType);
  ms.addEventListener('sourceopen', () => {
    if (mediaSource !== ms) return;
    try {
      const sb = ms.addSourceBuffer(chosen);
      sb.mode = 'segments';
      sourceBuffer = sb;
      sb.addEventListener('updateend', () => {
        if (sourceBuffer !== sb) return;
        trimAndCatchUp();
        flushQueue();
      });
      sb.addEventListener('error', () => {
        if (sourceBuffer !== sb) return;
        requestStreamReset();
      });
      flushQueue();
    } catch (e) {
      toast('Browser could not initialize video decoder: ' + (e.message || e));
    }
  });

  catchupTimer = setInterval(trimAndCatchUp, 200);
}

function onBinaryChunk(arrayBuffer) {
  if (!mediaSource || mediaSource.readyState === 'closed') {
    resetMediaSource(currentMime);
  }
  if (chunkQueue.length > 80) {
    chunkQueue.splice(0, chunkQueue.length - 40);
  }
  chunkQueue.push(new Uint8Array(arrayBuffer));
  flushQueue();
}

function flushQueue() {
  if (!sourceBuffer || sourceBuffer.updating || !mediaSource || mediaSource.readyState !== 'open') return;
  if (!chunkQueue.length) return;
  const next = chunkQueue.shift();
  try {
    sourceBuffer.appendBuffer(next);
  } catch (e) {
    if (e && e.name === 'QuotaExceededError') {
      trimBufferHard();
      chunkQueue.unshift(next);
    } else {
      requestStreamReset();
    }
  }
}

function trimBufferHard() {
  if (!sourceBuffer || sourceBuffer.updating || sourceBuffer.buffered.length === 0) return;
  const start = sourceBuffer.buffered.start(0);
  const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
  if (end - start > 2) {
    try { sourceBuffer.remove(start, end - 1.5); } catch (_e) { }
  }
}

function trimAndCatchUp() {
  if (!sourceBuffer || sourceBuffer.updating || sourceBuffer.buffered.length === 0) return;
  const start = sourceBuffer.buffered.start(0);
  const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);

  if (end - start > 12 && video.currentTime - start > 8) {
    try { sourceBuffer.remove(start, end - 8); return; } catch (_e) { }
  }

  if (video.currentTime < start - 0.02) {
    try { video.currentTime = start + 0.01; } catch (_e) { }
  }

  if (sourceBuffer.buffered.length > 1) {
    const ct = video.currentTime;
    for (let i = 0; i < sourceBuffer.buffered.length - 1; i++) {
      const rangeEnd = sourceBuffer.buffered.end(i);
      const nextStart = sourceBuffer.buffered.start(i + 1);
      if (ct >= rangeEnd - 0.05 && ct < nextStart) {
        try { video.currentTime = nextStart + 0.02; } catch (_e) { }
        break;
      }
    }
  }

  const lag = end - video.currentTime;

  if (waitingForBuffer) {
    if (lag >= MIN_START_BUFFER) {
      waitingForBuffer = false;
      video.playbackRate = 1.0;
      startVideoPlayback();
    }
    return;
  }

  // Video-only element can catch up smoothly without affecting audio pitch/cuts
  if (lag > 2.2) {
    try {
      video.currentTime = Math.max(start, end - 0.25);
      video.playbackRate = 1.0;
    } catch (_e) { }
  } else if (lag > 1.2) {
    if (video.playbackRate !== 1.15) video.playbackRate = 1.15;
  } else if (lag > 0.70) {
    if (video.playbackRate !== 1.06) video.playbackRate = 1.06;
  } else if (lag <= 0.40 && video.playbackRate !== 1.0) {
    video.playbackRate = 1.0;
  }

  if (video.paused && lag >= MIN_START_BUFFER) {
    startVideoPlayback();
  }
}

video.addEventListener('waiting', () => {
  if (!hasStream || waitingForBuffer || !sourceBuffer || sourceBuffer.buffered.length === 0) return;
  const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
  if (end - video.currentTime < 0.05) {
    waitingForBuffer = true;
    video.pause();
  }
});

function detachStream() {
  clearInterval(catchupTimer);
  hasStream = false;
  chunkQueue = [];
  sourceBuffer = null;
  if (mediaSource) {
    try { if (mediaSource.readyState === 'open') mediaSource.endOfStream(); } catch (_e) { }
    mediaSource = null;
  }
  if (objectUrl) {
    try { URL.revokeObjectURL(objectUrl); } catch (_e) { }
    objectUrl = null;
  }
  paintSound();
  video.removeAttribute('src');
  video.load();
  delete video.dataset.live;
  $('stageMeta').hidden = true;
  if (controlOn) setControl(false, true);
  renderAllLight();
}

function renderAllLight() {
  const canControl = !!(caps.control && caps.live && hasStream);
  $('controlBtn').disabled = !canControl;
  if (canControl && !controlOn && !userReleasedControl) {
    setControl(true, true);
  }
  updateStage(); updateAddress(); updateNavButtons();
}

video.addEventListener('loadedmetadata', showMeta);
video.addEventListener('resize', showMeta);
function showMeta() {
  if (!video.videoWidth) return;
  const m = $('stageMeta');
  m.textContent = video.videoWidth + ' × ' + video.videoHeight;
  m.hidden = false;
}

function updateStage() {
  const empty = $('stageEmpty');
  empty.hidden = hasStream;
  if (hasStream) return;
  if (!caps.live) {
    $('emptyTitle').textContent = 'No live tab right now';
    $('emptyText').textContent = 'Ask your friend to turn on Live tab view in the extension.';
  } else {
    $('emptyTitle').textContent = 'Connecting to their tab…';
    $('emptyText').textContent = 'The video stream should start in a moment.';
  }
}

function prettyUrl(url) {
  try { const u = new URL(url); return u.host + (u.pathname === '/' ? '' : u.pathname) + u.search; }
  catch (_e) { return url || ''; }
}

function updateAddress() {
  const on = live.active && hasStream;
  $('addressText').textContent = on ? (prettyUrl(live.url) || live.title || 'Shared tab') : 'Nothing shared yet';
  $('address').title = on ? [live.title, live.url].filter(Boolean).join('\n') : '';
  $('liveChip').hidden = !on;
}

/* ---------- remote control ---------- */
function send(msg) {
  if (wsControl && wsControl.readyState === WebSocket.OPEN) {
    try { wsControl.send(JSON.stringify(msg)); } catch (_e) { }
  }
}
const sendControl = event => send({ type: 'control', event });

function updateNavButtons() {
  ['navBack', 'navForward', 'navReload'].forEach(id => { $(id).disabled = !controlOn; });
}

function setControl(on, silent) {
  if (on && !(caps.control && caps.live && hasStream)) { toast('Host has not allowed remote control.'); return; }
  if (controlOn === on) return;
  controlOn = on;
  const btn = $('controlBtn');
  btn.setAttribute('aria-pressed', String(on));
  $('controlLabel').textContent = on ? 'Release control' : 'Take control';
  stage.classList.toggle('controlling', on);
  updateNavButtons();
  const hint = $('stageHint');
  clearTimeout(hint._t);
  hint.hidden = !on;
  if (on) {
    stage.focus({ preventScroll: true });
    hint._t = setTimeout(() => { hint.hidden = true; }, 2500);
  } else if (!silent) {
    sendControl({ kind: 'release' });
  }
}

$('controlBtn').addEventListener('click', () => {
  userReleasedControl = controlOn;
  setControl(!controlOn);
});
$('navBack').addEventListener('click', () => { sendControl({ kind: 'nav', action: 'back' }); if (controlOn) stage.focus({ preventScroll: true }); });
$('navForward').addEventListener('click', () => { sendControl({ kind: 'nav', action: 'forward' }); if (controlOn) stage.focus({ preventScroll: true }); });
$('navReload').addEventListener('click', () => { sendControl({ kind: 'nav', action: 'reload' }); if (controlOn) stage.focus({ preventScroll: true }); });
$('fsBtn').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => toast('Full screen is not available here.'));
  if (controlOn) stage.focus({ preventScroll: true });
});

function videoRect() {
  const r = video.getBoundingClientRect();
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh || !r.width || !r.height) return null;
  const s = Math.min(r.width / vw, r.height / vh);
  const w = vw * s, hh = vh * s;
  return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - hh) / 2, width: w, height: hh };
}
function point(e, clampIt) {
  const r = videoRect();
  if (!r) return null;
  const x = (e.clientX - r.left) / r.width;
  const y = (e.clientY - r.top) / r.height;
  const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
  if (!inside && !clampIt) return null;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
}
const mods = e => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

let moveTimer = 0, pendingMove = null, lastSentMove = null;
function flushMove() {
  moveTimer = 0;
  if (!pendingMove || !controlOn) return;
  const m = pendingMove;
  pendingMove = null;
  lastSentMove = { x: m.x, y: m.y };
  sendControl({ kind: 'mouse', action: 'move', ...m });
}

stage.addEventListener('mousemove', e => {
  if (!controlOn) return;
  const p = point(e);
  if (!p) return;
  if (lastSentMove && Math.abs(p.x - lastSentMove.x) < 0.0015 && Math.abs(p.y - lastSentMove.y) < 0.0015 && !e.buttons) return;
  pendingMove = { ...p, buttons: e.buttons, mods: mods(e) };
  if (!moveTimer) moveTimer = setTimeout(flushMove, e.buttons ? 28 : 45);
});

let dragging = false;
stage.addEventListener('mousedown', e => {
  if (playAudioCtx && playAudioCtx.state === 'suspended') {
    playAudioCtx.resume().catch(() => {});
  }
  if (!controlOn) {
    if (caps.control && caps.live && hasStream) toast('Click "Take control" above to click inside the tab.');
    return;
  }
  const p = point(e);
  if (!p) return;
  e.preventDefault();
  stage.focus({ preventScroll: true });
  clearTimeout(moveTimer);
  moveTimer = 0;
  pendingMove = null;
  lastSentMove = { x: p.x, y: p.y };
  dragging = true;
  sendControl({ kind: 'mouse', action: 'down', ...p, button: e.button, buttons: e.buttons, clicks: e.detail || 1, mods: mods(e) });
});
window.addEventListener('mouseup', e => {
  if (!controlOn || !dragging) return;
  dragging = false;
  clearTimeout(moveTimer);
  moveTimer = 0;
  pendingMove = null;
  const p = point(e, true);
  if (p) sendControl({ kind: 'mouse', action: 'up', ...p, button: e.button, buttons: e.buttons, clicks: e.detail || 1, mods: mods(e) });
});
stage.addEventListener('contextmenu', e => { if (controlOn) e.preventDefault(); });

let wheelAcc = null, wheelRaf = 0;
stage.addEventListener('wheel', e => {
  if (!controlOn) return;
  const p = point(e);
  if (!p) return;
  e.preventDefault();
  const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
  if (!wheelAcc) wheelAcc = { dx: 0, dy: 0 };
  wheelAcc.dx += e.deltaX * k; wheelAcc.dy += e.deltaY * k; wheelAcc.p = p; wheelAcc.mods = mods(e);
  if (!wheelRaf) wheelRaf = requestAnimationFrame(() => {
    wheelRaf = 0;
    const w = wheelAcc; wheelAcc = null;
    if (w) sendControl({ kind: 'mouse', action: 'wheel', ...w.p, dx: w.dx, dy: w.dy, mods: w.mods });
  });
}, { passive: false });

stage.addEventListener('keydown', e => {
  if (!controlOn || e.isComposing) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
  e.preventDefault();
  sendControl({ kind: 'key', action: 'down', key: e.key, code: e.code, keyCode: e.keyCode, mods: mods(e) });
});
stage.addEventListener('keyup', e => {
  if (!controlOn || e.isComposing) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
  e.preventDefault();
  sendControl({ kind: 'key', action: 'up', key: e.key, code: e.code, keyCode: e.keyCode, mods: mods(e) });
});
document.addEventListener('paste', e => {
  if (!controlOn || document.activeElement !== stage) return;
  const text = e.clipboardData && e.clipboardData.getData('text');
  if (text) { e.preventDefault(); sendControl({ kind: 'text', text }); }
});

let touch = null;
stage.addEventListener('touchstart', e => {
  if (!controlOn || e.touches.length !== 1) { touch = null; return; }
  const t = e.touches[0];
  touch = { sx: t.clientX, sy: t.clientY, lx: t.clientX, ly: t.clientY, t0: Date.now(), moved: false };
}, { passive: true });
stage.addEventListener('touchmove', e => {
  if (!controlOn || !touch || e.touches.length !== 1) return;
  const t = e.touches[0];
  if (Math.hypot(t.clientX - touch.sx, t.clientY - touch.sy) > 8) touch.moved = true;
  if (!touch.moved) return;
  e.preventDefault();
  const p = point({ clientX: t.clientX, clientY: t.clientY });
  if (p) sendControl({ kind: 'mouse', action: 'wheel', ...p, dx: touch.lx - t.clientX, dy: touch.ly - t.clientY, mods: 0 });
  touch.lx = t.clientX; touch.ly = t.clientY;
}, { passive: false });
stage.addEventListener('touchend', () => {
  if (!controlOn || !touch) return;
  if (!touch.moved && Date.now() - touch.t0 < 500) {
    const p = point({ clientX: touch.sx, clientY: touch.sy });
    if (p) {
      sendControl({ kind: 'mouse', action: 'down', ...p, button: 0, buttons: 1, clicks: 1, mods: 0 });
      sendControl({ kind: 'mouse', action: 'up', ...p, button: 0, buttons: 0, clicks: 1, mods: 0 });
    }
  }
  touch = null;
});

/* ============================================================ BOOT ============================================================ */
(function boot() {
  let code = '';
  try {
    const p = new URLSearchParams(location.search);
    code = p.get('room') || (location.hash.startsWith('#') ? location.hash.slice(1) : '');
  } catch (_e) { }
  const n = fillKeys(code);
  if (n === 6) { connect(getCode(), 'fresh'); return; }
  (keys[Math.min(n, 5)]).focus();
})();
