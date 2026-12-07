'use strict';

/*
 * AudioWorkletProcessor for smooth jitter-buffered Int16 PCM playback.
 * Handles host/guest sample-rate differences automatically and absorbs
 * mobile-hotspot jitter without hardware start/stop clicks.
 */
class TabAudioPlayProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._cap = 48000;
    this._ring = new Float32Array(this._cap);
    this._read = 0;
    this._write = 0;
    this._avail = 0;
    this._started = false;
    this._inRate = 24000;
    this._outRate = sampleRate || 24000;
    this._startThreshold = Math.round(this._inRate * 0.28);
    this._targetMax = Math.round(this._inRate * 0.80);
    this._step = this._inRate / this._outRate;
    this._frac = 0;
    this._cur = 0;
    this._next = 0;
    this._hasSample = false;

    this.port.onmessage = (e) => {
      const data = e.data;
      if (data === 'reset') {
        this._read = 0;
        this._write = 0;
        this._avail = 0;
        this._started = false;
        this._frac = 0;
        this._hasSample = false;
        return;
      }
      if (data && typeof data === 'object' && data.type === 'rate' && data.sampleRate > 0) {
        this._inRate = data.sampleRate;
        this._step = this._inRate / this._outRate;
        this._startThreshold = Math.round(this._inRate * 0.28);
        this._targetMax = Math.round(this._inRate * 0.80);
        return;
      }
      if (!(data instanceof ArrayBuffer)) return;
      const pcm = new Int16Array(data);
      for (let i = 0; i < pcm.length; i++) {
        if (this._avail >= this._cap) {
          this._read = (this._read + 1) % this._cap;
          this._avail--;
        }
        this._ring[this._write] = pcm[i] / 32768;
        this._write = (this._write + 1) % this._cap;
        this._avail++;
      }

      if (this._avail > this._targetMax) {
        const drop = this._avail - Math.round(this._inRate * 0.36);
        this._read = (this._read + drop) % this._cap;
        this._avail -= drop;
      }
    };
  }

  _popSample() {
    if (this._avail <= 0) return null;
    const s = this._ring[this._read];
    this._read = (this._read + 1) % this._cap;
    this._avail--;
    return s;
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

    // Fast 1:1 path when host and guest sample rates match
    if (Math.abs(this._step - 1) < 0.001) {
      if (this._avail < n) {
        const rem = this._avail;
        let i = 0;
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
        this._startThreshold = Math.round(this._inRate * 0.20);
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

    // Linear interpolation path when host/guest sample rates differ
    for (let i = 0; i < n; i++) {
      if (!this._hasSample) {
        const s0 = this._popSample();
        const s1 = this._popSample();
        if (s0 === null) {
          ch0.fill(0, i);
          if (ch1) ch1.fill(0, i);
          this._started = false;
          this._startThreshold = Math.round(this._inRate * 0.20);
          return true;
        }
        this._cur = s0;
        this._next = s1 === null ? s0 : s1;
        this._hasSample = true;
      }

      const sample = this._cur + (this._next - this._cur) * this._frac;
      ch0[i] = sample;
      if (ch1) ch1[i] = sample;

      this._frac += this._step;
      while (this._frac >= 1) {
        this._frac -= 1;
        this._cur = this._next;
        const nxt = this._popSample();
        if (nxt === null) {
          this._hasSample = false;
          break;
        }
        this._next = nxt;
      }
    }
    return true;
  }
}

registerProcessor('tab-audio-play', TabAudioPlayProcessor);
