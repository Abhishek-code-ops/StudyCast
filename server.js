'use strict';

const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 8080;
const GUEST_DIR = path.join(__dirname, 'browser-share-guest');

const app = express();
app.disable('x-powered-by');
app.use(express.static(GUEST_DIR, { extensions: ['html'] }));

app.get('/health', (_req, res) => {
  res.json({ ok: true, rooms: rooms.size });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 * 1024 });

// roomCode -> { hostControl, hostMedia, hostAudio, guestControl: Set, guestMedia: Set, guestAudio: Set, guestBoth: Set }
const rooms = new Map();

function cleanCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function sendJson(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (_e) { }
  }
}

function getOrCreateRoom(code) {
  let entry = rooms.get(code);
  if (!entry) {
    entry = {
      hostControl: null,
      hostMedia: null,
      hostAudio: null,
      guestControl: new Set(),
      guestMedia: new Set(),
      guestAudio: new Set(),
      guestBoth: new Set()
    };
    rooms.set(code, entry);
  }
  return entry;
}

function viewerCount(entry) {
  return entry.guestControl.size + entry.guestBoth.size;
}

function hasActiveHost(entry) {
  return !!(
    entry &&
    ((entry.hostControl && entry.hostControl.readyState === WebSocket.OPEN) ||
     (entry.hostMedia && entry.hostMedia.readyState === WebSocket.OPEN) ||
     (entry.hostAudio && entry.hostAudio.readyState === WebSocket.OPEN))
  );
}

function cleanupRoom(code) {
  const entry = rooms.get(code);
  if (!entry) return;
  if (
    !hasActiveHost(entry) &&
    entry.guestControl.size === 0 &&
    entry.guestMedia.size === 0 &&
    entry.guestAudio.size === 0 &&
    entry.guestBoth.size === 0
  ) {
    rooms.delete(code);
  }
}

function closeSet(set, code, reason) {
  for (const ws of set) {
    try { ws.close(code, reason); } catch (_e) { }
  }
  set.clear();
}

wss.on('connection', (ws, req) => {
  let url;
  try {
    url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  } catch (_e) {
    ws.close(1008, 'Bad request URL');
    return;
  }

  const role = url.searchParams.get('role');
  const rawChannel = url.searchParams.get('channel');
  const channel = (rawChannel === 'media' || rawChannel === 'control' || rawChannel === 'audio') ? rawChannel : 'both';
  const room = cleanCode(url.searchParams.get('room'));

  if ((role !== 'host' && role !== 'guest') || room.length !== 6) {
    sendJson(ws, { type: 'error', error: 'Invalid role or 6-character room code.' });
    ws.close(1008, 'Invalid role or room code');
    return;
  }

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  if (role === 'host') {
    const entry = getOrCreateRoom(room);

    if (channel === 'control' || channel === 'both') {
      if (entry.hostControl && entry.hostControl !== ws) {
        try { entry.hostControl.close(1000, 'Replaced by new host connection'); } catch (_e) { }
      }
      entry.hostControl = ws;
      console.log(`[relay] host connected room=${room} channel=${channel}`);
      sendJson(ws, { type: 'host_ready', room, viewers: viewerCount(entry) });
    }

    if (channel === 'media' || channel === 'both') {
      if (entry.hostMedia && entry.hostMedia !== ws) {
        try { entry.hostMedia.close(1000, 'Replaced by new host media connection'); } catch (_e) { }
      }
      entry.hostMedia = ws;
      if (channel === 'media') {
        sendJson(ws, { type: 'host_media_ready', room, viewers: viewerCount(entry) });
      }
    }

    if (channel === 'audio') {
      if (entry.hostAudio && entry.hostAudio !== ws) {
        try { entry.hostAudio.close(1000, 'Replaced by new host audio connection'); } catch (_e) { }
      }
      entry.hostAudio = ws;
      sendJson(ws, { type: 'host_audio_ready', room, viewers: viewerCount(entry) });
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (channel === 'audio') {
          for (const guest of entry.guestAudio) {
            if (guest.readyState === WebSocket.OPEN && guest.bufferedAmount < 256 * 1024) {
              try { guest.send(data, { binary: true }); } catch (_e) { }
            }
          }
          return;
        }

        const targets = [...entry.guestMedia, ...entry.guestBoth];
        for (const guest of targets) {
          if (guest.readyState !== WebSocket.OPEN) continue;
          if (guest.bufferedAmount >= 4 * 1024 * 1024) {
            // Never drop a single mid-stream WebM chunk (corrupts MSE); close so guest cleanly reconnects
            try { guest.close(1013, 'Slow consumer'); } catch (_e) { }
            continue;
          }
          try { guest.send(data, { binary: true }); } catch (_e) { }
        }
        return;
      }

      const text = typeof data === 'string' ? data : data.toString('utf8');
      const targets = [...entry.guestControl, ...entry.guestBoth];
      for (const guest of targets) {
        if (guest.readyState === WebSocket.OPEN) {
          try { guest.send(text); } catch (_e) { }
        }
      }
    });

    ws.on('close', () => {
      let hostGone = false;
      if (entry.hostControl === ws) {
        entry.hostControl = null;
        hostGone = true;
      }
      if (entry.hostMedia === ws) {
        entry.hostMedia = null;
      }
      if (entry.hostAudio === ws) {
        entry.hostAudio = null;
      }
      if (hostGone) {
        for (const guest of [...entry.guestControl, ...entry.guestBoth]) {
          sendJson(guest, { type: 'bye' });
          try { guest.close(1000, 'Host stopped sharing'); } catch (_e) { }
        }
        entry.guestControl.clear();
        entry.guestBoth.clear();
        closeSet(entry.guestMedia, 1000, 'Host stopped sharing');
        closeSet(entry.guestAudio, 1000, 'Host stopped sharing');
      }
      cleanupRoom(room);
    });

    return;
  }

  // role === 'guest'
  const entry = rooms.get(room);
  if (!hasActiveHost(entry)) {
    console.log(`[relay] guest rejected room=${room} activeRooms=[${[...rooms.keys()].join(',')}]`);
    sendJson(ws, {
      type: 'error',
      error: 'No active room with that code. Check the code and make sure the host is sharing.'
    });
    ws.close(1008, 'Room not found');
    return;
  }

  if (channel === 'media') {
    entry.guestMedia.add(ws);
    ws.on('close', () => {
      entry.guestMedia.delete(ws);
      cleanupRoom(room);
    });
    return;
  }

  if (channel === 'audio') {
    entry.guestAudio.add(ws);
    ws.on('close', () => {
      entry.guestAudio.delete(ws);
      cleanupRoom(room);
    });
    return;
  }

  const bucket = channel === 'control' ? entry.guestControl : entry.guestBoth;
  bucket.add(ws);
  sendJson(entry.hostControl, {
    type: 'guest_joined',
    viewers: viewerCount(entry),
    legacy: channel === 'both'
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    if (entry.hostControl && entry.hostControl.readyState === WebSocket.OPEN) {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      try { entry.hostControl.send(text); } catch (_e) { }
    }
  });

  ws.on('close', () => {
    bucket.delete(ws);
    if (entry.hostControl && entry.hostControl.readyState === WebSocket.OPEN) {
      sendJson(entry.hostControl, { type: 'guest_left', viewers: viewerCount(entry) });
    }
    cleanupRoom(room);
  });
});

// Keep connections alive through Cloudflare Tunnel
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_e) { }
  }
}, 25000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, HOST, () => {
  console.log(`[relay] Listening on http://${HOST}:${PORT}`);
  console.log(`[relay] Serving guest UI from ${GUEST_DIR}`);
});
