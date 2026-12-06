'use strict';

/*
 * AudioWorkletProcessor for smooth jitter-buffered 24kHz mono Int16 PCM playback.
 * Absorbs mobile-hotspot jitter without hardware start/stop clicks ("kat-kat").
 */
class TabAudioPlayProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // 2.0s ring buffer at 24kHz
    this._cap = 48000;
    this._ring = new Float32Array(this._cap);
    this._read = 0;
    this._write = 0;
    this._avail = 0;
    this._started = false;
    // Start playing once 280ms (6720 samples) are buffered; absorbs hotspot jitter
    this._startThreshold = 6720;
    this._targetMax = 19200; // 800ms max cushion before trimming excess

    this.port.onmessage = (e) => {
      const data = e.data;
      if (data === 'reset') {
        this._read = 0;
        this._write = 0;
        this._avail = 0;
        this._started = false;
        return;
      }
      if (!(data instanceof ArrayBuffer)) return;
      const pcm = new Int16Array(data);
      for (let i = 0; i < pcm.length; i++) {
        if (this._avail >= this._cap) {
          // Drop oldest sample if ring overflows
          this._read = (this._read + 1) % this._cap;
          this._avail--;
        }
        this._ring[this._write] = pcm[i] / 32768;
        this._write = (this._write + 1) % this._cap;
        this._avail++;
      }

      // If buffer grew above 800ms, gently trim down to ~360ms so audio stays near live
      if (this._avail > this._targetMax) {
        const drop = this._avail - 8640;
        this._read = (this._read + drop) % this._cap;
        this._avail -= drop;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const ch0 = out[0];
    const ch1 = out.length > 1 ? out[1] : null;
    const n = ch0.length;

    if (!this._started) {
      if (this._avail < this._startThreshold) {
        ch0.fill(0);
        if (ch1) ch1.fill(0);
        return true;
      }
      this._started = true;
    }

    if (this._avail < n) {
      // Underrun: play remaining samples with a smooth fade to 0 and re-arm 200ms cushion
      let i = 0;
      const rem = this._avail;
      while (i < rem) {
        const fade = (rem - i) / Math.max(1, rem);
        const s = this._ring[this._read] * fade;
        this._read = (this._read + 1) % this._cap;
        ch0[i] = s;
        if (ch1) ch1[i] = s;
        i++;
      }
      this._avail = 0;
      while (i < n) {
        ch0[i] = 0;
        if (ch1) ch1[i] = 0;
        i++;
      }
      this._started = false;
      this._startThreshold = 4800; // 200ms quick re-buffer
      return true;
    }

    for (let i = 0; i < n; i++) {
      const s = this._ring[this._read];
      this._read = (this._read + 1) % this._cap;
      ch0[i] = s;
      if (ch1) ch1[i] = s;
    }
    this._avail -= n;
    return true;
  }
}

registerProcessor('tab-audio-play', TabAudioPlayProcessor);
