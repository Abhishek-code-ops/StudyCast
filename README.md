<div align="center">

# StudyCast

**Zero-cost, single-tab remote studying across any Wi-Fi or mobile hotspot.**

[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4F46E5?style=flat-square&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![Node.js](https://img.shields.io/badge/Node.js-Relay%20Server-10B981?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-0EA5E9?style=flat-square)](LICENSE)

Share **one live Chrome tab** with full audio and remote mouse/keyboard control — while keeping your host speakers muted, your other tabs & bookmarks private, and your cost at **₹0** (no TURN servers, no accounts, no credit cards).

</div>

---

## Why StudyCast?

Many learning platforms enforce a **single active login session** (logging in from a second browser or Incognito window logs out your main session) and sit behind restrictive mobile-hotspot CGNAT where STUN-only WebRTC P2P fails.

StudyCast solves both:
- **Uses your already logged-in Chrome tab** via `chrome.tabCapture` and `chrome.debugger` (CDP).
- **Works across any network** (Wi-Fi ↔ mobile hotspot) by tunneling a local 3-channel WebSocket relay through a free `cloudflared` Quick Tunnel (with automatic `localhost.run` SSH fallback).
- **Host audio isolation:** The shared tab is silent on the host's speakers so you can watch a different lecture or work on another tab with normal sound.
- **Strict privacy lock:** No `bookmarks` or `tabs` permissions — the guest can only view and interact with the single tab you explicitly share.

---

## Architecture

StudyCast separates **control**, **audio**, and **video** into three independent WebSocket channels so video keyframes never block clicks or cause audio cuts:

```mermaid
flowchart LR
  subgraph Host["Host Laptop (Windows 11 Chrome)"]
    Tab["Shared Chrome Tab"] -->|"chrome.tabCapture"| Ext["StudyCast Extension"]
    Ext -->|"chrome.debugger (CDP)"| Tab
  end

  subgraph Relay["Local Relay (127.0.0.1:8080)"]
    Srv["Node.js + ws + Express"]
    Tunnel["cloudflared Quick Tunnel\n(or localhost.run fallback)"]
    Srv <--> Tunnel
  end

  subgraph Guest["Guest Laptop (Any Browser)"]
    UI["Guest Web App (HTTPS / WSS)"]
    AW["AudioWorklet Ring Buffer"]
    MSE["Video-Only MSE Player"]
    UI --> AW
    UI --> MSE
  end

  Ext <-->|"ws:// control (JSON)"| Srv
  Ext -->|"ws:// audio (24kHz PCM)"| Srv
  Ext -->|"ws:// media (VP8 WebM)"| Srv
  Tunnel <-->|"wss:// 3-channel"| UI
```

| Channel | Direction | Format | Purpose |
| :--- | :--- | :--- | :--- |
| `channel=control` | Bidirectional | JSON | 6-character room auth, metadata, and uncongested mouse/scroll/keyboard events |
| `channel=audio` | Host → Guest | `24 kHz` mono Int16 PCM | `AudioWorklet` capture → `280ms` jitter-absorbing ring buffer (zero audio cuts) |
| `channel=media` | Host → Guest | `video/webm; codecs="vp8"` | Video-only `720p @ 24fps` (`850 kbps`) stream played via `MediaSource` |

---

## Quick Start (Windows)

### Prerequisites
- **Google Chrome** (v116+) on the host PC
- **Node.js** (LTS) on the host PC
- `winget` (built into Windows 11, used automatically to install `cloudflared` if missing)

### 1. Load the Chrome Extension
1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the [`browser-share-extension`](browser-share-extension) folder.

### 2. Start the Relay & Tunnel
Open PowerShell in the repository root and run:

```powershell
powershell -ExecutionPolicy Bypass -File .\start-host.ps1
```

The launcher will:
1. Install `express` and `ws` if `node_modules/` is missing.
2. Install `cloudflared` via `winget` if not already installed.
3. Clear any stale Node listener on port `8080` and start `server.js`.
4. Open a public `https://*.trycloudflare.com` URL (or fall back to `https://*.lhr.life` via Windows OpenSSH if Cloudflare rate-limits).

### 3. Share & Join
1. **Host:** Switch to the Chrome tab you want to share, click the **StudyCast** extension icon, and click **Start sharing**.
2. **Guest:** Open the `https://...` tunnel URL on any laptop and enter the **6-character room code** shown in the extension popup. Remote control turns on automatically once the stream starts.

---

## Project Structure

```text
StudyCast/
├── browser-share-extension/       # Chrome MV3 Host Extension
│   ├── manifest.json              # Minimal permissions (tabCapture, activeTab, offscreen, debugger, storage)
│   ├── background.js              # Session state & chrome.debugger (CDP) input dispatcher
│   ├── offscreen.js               # 3-channel WebSocket client, AudioWorklet capture, VP8 MediaRecorder
│   ├── audio-capture-worklet.js   # 24kHz mono Int16 PCM capture (host speakers muted)
│   ├── popup.html / popup.css / popup.js
│   └── icons/ & fonts/
├── browser-share-guest/           # Static Guest Web App (served by server.js)
│   ├── index.html
│   ├── styles.css
│   ├── client.js                  # 3-channel WebSocket client, MSE video player, pointer/key capture
│   ├── audio-play-worklet.js      # Jitter-buffered AudioWorklet PCM player
│   └── fonts/
├── server.js                      # Express static server + 3-channel WebSocket relay (127.0.0.1:8080)
├── start-host.ps1                 # One-click Windows launcher (Node relay + cloudflared / localhost.run)
├── package.json
├── .gitignore
└── LICENSE
```

---

## Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| **"No active room with that code"** | Restart `start-host.ps1`, click **Reload** on StudyCast in `chrome://extensions`, then **Stop sharing** → **Start sharing** to get a fresh code. |
| **Cloudflare `status 429` rate limit** | `start-host.ps1` automatically falls back to `localhost.run` (`https://*.lhr.life`) using Windows' built-in `ssh.exe`. |
| **No sound on guest** | Click anywhere once on the guest video stage (browsers require a user gesture to unlock Web Audio playback). |

---

## License

[MIT](LICENSE) © 2026 Abhishek Sharma
