# StudyCast

**StudyCast** lets you share a single live Chrome tab privately with another laptop across any Wi-Fi or mobile hotspot for **₹0** (no account, no credit card, no TURN server).

Built specifically for course platforms that enforce a single active login session: you keep your logged-in Chrome tab open on the host laptop, mute its local speaker output so you can study something else with normal sound, and let your guest watch and control **only** that shared tab.

---

## Architecture

1. **Chrome Extension (`browser-share-extension/`)**
   - Captures the single active tab via `chrome.tabCapture` (`720p @ 24fps`, `850 kbps` VP8 video-only `MediaRecorder`).
   - Streams `24 kHz` mono PCM audio over an `AudioWorklet` (`audio-capture-worklet.js`) with host speaker output zeroed (`GainNode(0)`).
   - Dispatches mouse, scroll, and keyboard events to the shared tab via `chrome.debugger` (CDP) with `Emulation.setFocusEmulationEnabled` and `visualViewport` coordinate mapping.
   - Privacy-locked: no `bookmarks` or `tabs` permissions.

2. **Local Relay Server (`server.js`)**
   - Serves the static guest UI (`browser-share-guest/`) on `http://127.0.0.1:8080`.
   - Routes **3 independent WebSocket channels** per 6-character room code:
     - `channel=control`: JSON metadata, room auth (`1008` rejection for invalid rooms), and uncongested remote control.
     - `channel=audio`: Dedicated binary PCM frames (`AudioWorklet` → `AudioWorklet` ring buffer).
     - `channel=media`: Video-only VP8 WebM stream for MSE playback.

3. **Guest Web App (`browser-share-guest/`)**
   - Connects over `wss://` through the tunnel.
   - Plays audio via `AudioWorklet` (`audio-play-worklet.js`) with a `280ms` jitter-absorbing ring buffer.
   - Plays video via `MediaSource` + `SourceBuffer` with smooth catch-up and auto-enabled remote control.

4. **One-Click Host Launcher (`start-host.ps1`)**
   - Installs dependencies if needed, clears any stale Node listener on port `8080`, starts `node server.js`, and opens a free `cloudflared` Quick Tunnel (`https://*.trycloudflare.com`) with automatic `localhost.run` SSH fallback if Cloudflare rate-limits.

---

## Quick Start (Windows)

### 1. Load the Chrome Extension (Host)
1. Open `chrome://extensions` in Chrome and enable **Developer mode**.
2. Click **Load unpacked** and select `browser-share-extension/`.

### 2. Start the Relay & Tunnel
```powershell
powershell -ExecutionPolicy Bypass -File .\start-host.ps1
```
Copy the `https://*.trycloudflare.com` (or `https://*.lhr.life`) URL printed in PowerShell.

### 3. Share & Join
1. On the host Chrome, switch to the tab you want to share, click the **StudyCast** icon, and click **Start sharing**.
2. On the guest laptop, open the tunnel URL and enter the 6-character room code.
