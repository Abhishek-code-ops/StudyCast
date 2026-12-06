'use strict';

/*
 * Offscreen document — owns the local WebSocket connections:
 *   - wsControl: room lifecycle, metadata, and CDP remote control
 *   - wsMedia:   video-only MediaRecorder (VP8, no audio muxing glitches)
 *   - wsAudio:   dedicated 24kHz mono Int16 PCM AudioWorklet stream (host muted)
 */

const RELAY_WS_BASE = 'ws://127.0.0.1:8080';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1
const TIMESLICE_MS = 100;

let wsControl = null;
let wsMedia = null;
let wsAudio = null;
let code = null;
let share = { live: true, control: true };
let stream = null;          // MediaStream of the captured tab (video + audio)
let recorder = null;        // Video-only MediaRecorder encoding video/webm; codecs="vp8"
let audioCtx = null;        // AudioContext({ sampleRate: 24000 }) for AudioWorklet capture
let audioSource = null;
let audioWorkletNode = null;
let audioMuteGain = null;
let viewers = 0;
let destroyed = true;
let reconnectTimer = null;
let hasOpenedControlOnce = false;

/* ---------- helpers ---------- */

function makeCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

function toBackground(msg) {
  chrome.runtime.sendMessage({ target: 'background', ...msg }).catch(() => {});
}

function report(status, error) {
  toBackground({ type: 'peer_status', status, code, viewers, error: error || null });
}

function caps() {
  return {
    bookmarks: false,
    tabs: false,
    live: !!share.live && !!stream,
    control: !!share.control && !!stream
  };
}

function sendJson(obj) {
  if (wsControl && wsControl.readyState === WebSocket.OPEN) {
    try { wsControl.send(JSON.stringify(obj)); } catch (_e) { }
  }
}

function pickVideoMimeType() {
  const candidates = [
    'video/webm; codecs="vp8"',
    'video/webm;codecs=vp8',
    'video/webm'
  ];
  for (const type of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

/* ---------- AudioWorklet Capture (Host speakers muted) ---------- */

function stopAudioPipeline() {
  if (audioWorkletNode) {
    try { audioWorkletNode.port.onmessage = null; audioWorkletNode.disconnect(); } catch (_e) { }
    audioWorkletNode = null;
  }
  if (audioSource) {
    try { audioSource.disconnect(); } catch (_e) { }
    audioSource = null;
  }
  if (audioMuteGain) {
    try { audioMuteGain.disconnect(); } catch (_e) { }
    audioMuteGain = null;
  }
  if (audioCtx) {
    try { audioCtx.close(); } catch (_e) { }
    audioCtx = null;
  }
}

async function startAudioPipeline(mediaStream) {
  stopAudioPipeline();
  if (!mediaStream || mediaStream.getAudioTracks().length === 0) return;

  const audioOnly = new MediaStream(mediaStream.getAudioTracks());
  const ctx = new AudioContext({ sampleRate: 24000, latencyHint: 'interactive' });
  audioCtx = ctx;

  try {
    await ctx.audioWorklet.addModule('audio-capture-worklet.js');
  } catch (e) {
    console.warn('[browser-share] Failed to load audio-capture-worklet.js:', e);
    stopAudioPipeline();
    return;
  }
  if (audioCtx !== ctx || stream !== mediaStream) {
    try { ctx.close(); } catch (_e) { }
    return;
  }

  const src = ctx.createMediaStreamSource(audioOnly);
  const worklet = new AudioWorkletNode(ctx, 'tab-audio-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 2
  });
  // Gain=0 keeps host speakers 100% muted while ensuring Chromium pulls process()
  const mute = ctx.createGain();
  mute.gain.value = 0;

  worklet.port.onmessage = (event) => {
    if (audioWorkletNode !== worklet || viewers <= 0) return;
    if (wsAudio && wsAudio.readyState === WebSocket.OPEN && wsAudio.bufferedAmount < 256 * 1024) {
      try { wsAudio.send(event.data); } catch (_e) { }
    }
  };

  src.connect(worklet);
  worklet.connect(mute);
  mute.connect(ctx.destination);

  audioSource = src;
  audioWorkletNode = worklet;
  audioMuteGain = mute;
  ctx.resume().catch(() => {});
}

/* ---------- Video-Only MediaRecorder ---------- */

function stopRecorder() {
  const r = recorder;
  recorder = null;
  if (r && r.state !== 'inactive') {
    try { r.stop(); } catch (_e) { }
  }
}

function startRecorder() {
  stopRecorder();
  if (!stream || !wsMedia || wsMedia.readyState !== WebSocket.OPEN || viewers <= 0) return;

  const videoTracks = stream.getVideoTracks();
  if (!videoTracks.length) return;
  const videoOnly = new MediaStream(videoTracks);

  const mimeType = pickVideoMimeType();
  const options = { videoBitsPerSecond: 850_000 };
  if (mimeType) options.mimeType = mimeType;

  let r;
  try {
    r = new MediaRecorder(videoOnly, options);
  } catch (e) {
    console.warn('[browser-share] MediaRecorder init failed, retrying default options:', e);
    r = new MediaRecorder(videoOnly);
  }
  recorder = r;

  r.ondataavailable = (event) => {
    if (recorder !== r || !event.data || event.data.size === 0) return;
    if (!wsMedia || wsMedia.readyState !== WebSocket.OPEN) return;
    try {
      wsMedia.send(event.data);
    } catch (_e) { }
  };

  r.onerror = (e) => {
    console.warn('[browser-share] MediaRecorder error:', e);
  };

  r.start(TIMESLICE_MS);
}

function restartStreamForGuests() {
  if (!stream || viewers <= 0) return;
  if (!wsMedia || wsMedia.readyState !== WebSocket.OPEN) return;
  sendJson({ type: 'stream_reset', mimeType: pickVideoMimeType() || 'video/webm; codecs="vp8"', audioMode: 'pcm24k' });
  startRecorder();
}

/* ---------- WebSocket lifecycle ---------- */

function startRelay() {
  teardown(false);
  destroyed = false;
  hasOpenedControlOnce = false;
  code = makeCode();
  connectSockets();
}

function connectSockets() {
  clearTimeout(reconnectTimer);
  if (destroyed || !code) return;

  const ctrl = new WebSocket(`${RELAY_WS_BASE}?role=host&room=${encodeURIComponent(code)}&channel=control`);
  wsControl = ctrl;

  ctrl.onopen = () => {
    if (wsControl !== ctrl || destroyed) return;
    hasOpenedControlOnce = true;
    connectMediaSocket();
    connectAudioSocket();
    report(viewers > 0 ? 'connected' : 'waiting');
  };

  ctrl.onmessage = (event) => {
    if (wsControl !== ctrl || destroyed || typeof event.data !== 'string') return;
    let msg;
    try { msg = JSON.parse(event.data); } catch (_e) { return; }
    handleRelayMessage(msg);
  };

  ctrl.onerror = () => {
    if (wsControl !== ctrl || destroyed) return;
    if (!hasOpenedControlOnce) {
      report('error', 'Could not reach the local relay server on 127.0.0.1:8080. Run start-host.ps1 (or node server.js) first.');
    }
  };

  ctrl.onclose = () => {
    if (wsControl !== ctrl) return;
    wsControl = null;
    closeMediaSocket();
    closeAudioSocket();
    stopRecorder();
    if (destroyed) return;
    if (!hasOpenedControlOnce) {
      report('error', 'Could not reach the local relay server on 127.0.0.1:8080. Run start-host.ps1 (or node server.js) first.');
      return;
    }
    viewers = 0;
    report('waiting');
    reconnectTimer = setTimeout(connectSockets, 1500);
  };
}

function connectMediaSocket() {
  closeMediaSocket();
  if (destroyed || !code) return;

  const mediaSock = new WebSocket(`${RELAY_WS_BASE}?role=host&room=${encodeURIComponent(code)}&channel=media`);
  mediaSock.binaryType = 'arraybuffer';
  wsMedia = mediaSock;

  mediaSock.onopen = () => {
    if (wsMedia !== mediaSock || destroyed) return;
    if (stream && viewers > 0) restartStreamForGuests();
  };

  mediaSock.onclose = () => {
    if (wsMedia !== mediaSock) return;
    wsMedia = null;
    stopRecorder();
    if (!destroyed && wsControl && wsControl.readyState === WebSocket.OPEN) {
      setTimeout(() => {
        if (!destroyed && !wsMedia && wsControl && wsControl.readyState === WebSocket.OPEN) {
          connectMediaSocket();
        }
      }, 1000);
    }
  };
}

function connectAudioSocket() {
  closeAudioSocket();
  if (destroyed || !code) return;

  const audioSock = new WebSocket(`${RELAY_WS_BASE}?role=host&room=${encodeURIComponent(code)}&channel=audio`);
  audioSock.binaryType = 'arraybuffer';
  wsAudio = audioSock;

  audioSock.onclose = () => {
    if (wsAudio !== audioSock) return;
    wsAudio = null;
    if (!destroyed && wsControl && wsControl.readyState === WebSocket.OPEN) {
      setTimeout(() => {
        if (!destroyed && !wsAudio && wsControl && wsControl.readyState === WebSocket.OPEN) {
          connectAudioSocket();
        }
      }, 1000);
    }
  };
}

function closeMediaSocket() {
  const m = wsMedia;
  wsMedia = null;
  if (m) {
    try { m.close(1000, 'Media socket closed'); } catch (_e) { }
  }
}

function closeAudioSocket() {
  const a = wsAudio;
  wsAudio = null;
  if (a) {
    try { a.close(1000, 'Audio socket closed'); } catch (_e) { }
  }
}

function teardown(announce) {
  destroyed = true;
  clearTimeout(reconnectTimer);
  if (announce) sendJson({ type: 'bye' });
  stopLive(false);
  viewers = 0;
  closeMediaSocket();
  closeAudioSocket();
  const ctrl = wsControl;
  wsControl = null;
  if (ctrl) {
    try { ctrl.close(1000, 'Host stopped sharing'); } catch (_e) { }
  }
}

/* ---------- relay messages ---------- */

function handleRelayMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'host_ready':
      viewers = msg.viewers | 0;
      report(viewers > 0 ? 'connected' : 'waiting');
      break;

    case 'guest_joined':
      viewers = msg.viewers | 0;
      report(viewers > 0 ? 'connected' : 'waiting');
      sendJson({ type: 'hello', v: 1, caps: caps(), mimeType: pickVideoMimeType() || 'video/webm; codecs="vp8"', audioMode: 'pcm24k' });
      toBackground({ type: 'guest_ready' });
      if (msg.legacy && stream) restartStreamForGuests();
      break;

    case 'guest_left':
      viewers = msg.viewers | 0;
      if (viewers <= 0) stopRecorder();
      report(viewers > 0 ? 'connected' : 'waiting');
      break;

    case 'ready':
      sendJson({ type: 'hello', v: 1, caps: caps(), mimeType: pickVideoMimeType() || 'video/webm; codecs="vp8"', audioMode: 'pcm24k' });
      toBackground({ type: 'guest_ready' });
      break;

    case 'request_stream':
      sendJson({ type: 'hello', v: 1, caps: caps(), mimeType: pickVideoMimeType() || 'video/webm; codecs="vp8"', audioMode: 'pcm24k' });
      toBackground({ type: 'guest_ready' });
      if (stream) restartStreamForGuests();
      break;

    case 'ping':
      sendJson({ type: 'pong', t: msg.t });
      break;

    case 'control':
      if (share.control && stream && msg.event) {
        toBackground({ type: 'control_event', event: msg.event });
      }
      break;
  }
}

/* ---------- live tab capture (host audio muted) ---------- */

async function startLive(streamId) {
  stopLive(false);
  const source = { chromeMediaSource: 'tab', chromeMediaSourceId: streamId };
  let media;
  try {
    media = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: source },
      video: { mandatory: { ...source, minFrameRate: 10, maxWidth: 1280, maxHeight: 720, maxFrameRate: 24 } }
    });
  } catch (_e) {
    media = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: source },
      video: { mandatory: { ...source, maxWidth: 1280, maxHeight: 720, maxFrameRate: 24 } }
    });
  }
  stream = media;

  await startAudioPipeline(media);

  const track = media.getVideoTracks()[0];
  if (track) {
    try { track.contentHint = 'detail'; } catch (_e) { }
    track.addEventListener('ended', () => {
      if (stream !== media) return;
      stopLive(true);
    });
  }

  sendJson({ type: 'caps', caps: caps(), mimeType: pickVideoMimeType() || 'video/webm; codecs="vp8"', audioMode: 'pcm24k' });
  if (viewers > 0) restartStreamForGuests();
}

function stopLive(notify) {
  const had = !!stream;
  stopRecorder();
  stopAudioPipeline();
  if (stream) {
    stream.getTracks().forEach(t => { try { t.stop(); } catch (_e) { } });
    stream = null;
  }
  if (had && notify) {
    toBackground({ type: 'live_status', active: false });
    sendJson({ type: 'caps', caps: caps() });
  }
}

/* ---------- messages from the background worker ---------- */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;

  (async () => {
    switch (msg.type) {
      case 'start':
        share = { ...share, ...(msg.share || {}) };
        startRelay();
        return { ok: true };

      case 'stop':
        teardown(true);
        report('idle');
        return { ok: true };

      case 'settings':
        share = { ...share, ...(msg.share || {}) };
        sendJson({ type: 'caps', caps: caps() });
        return { ok: true };

      case 'send':
        sendJson(msg.message);
        return { ok: true };

      case 'live_start':
        try {
          await startLive(msg.streamId);
          return { ok: true };
        } catch (e) {
          return { ok: false, error: (e && e.message) || 'Could not capture the tab.' };
        }

      case 'live_stop':
        stopLive(false);
        sendJson({ type: 'caps', caps: caps() });
        return { ok: true };

      default:
        return { ok: false, error: 'unknown message' };
    }
  })().then(sendResponse);

  return true;
});
