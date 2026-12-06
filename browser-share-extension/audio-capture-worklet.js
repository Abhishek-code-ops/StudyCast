'use strict';

/*
 * AudioWorkletProcessor for capturing tab audio as 24kHz mono Int16 PCM frames
 * without playing anything through the host's local speakers.
 */
class TabAudioCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // Send 960 samples (40ms at 24kHz = 1920 bytes) per message for low overhead & smooth streaming
    this._chunkSize = 960;
    this._buf = new Int16Array(this._chunkSize);
    this._pos = 0;
  }

  process(inputs, outputs) {
    // Keep output silent so host speakers never hear the shared tab
    const out = outputs[0];
    if (out) {
      for (let c = 0; c < out.length; c++) out[c].fill(0);
    }

    const input = inputs[0];
    if (!input || input.length === 0) return true;

    const ch0 = input[0];
    const ch1 = input.length > 1 ? input[1] : null;
    const len = ch0.length;

    for (let i = 0; i < len; i++) {
      const sample = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      const clamped = sample < -1 ? -1 : (sample > 1 ? 1 : sample);
      this._buf[this._pos++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7FFF;

      if (this._pos >= this._chunkSize) {
        const packet = this._buf;
        this.port.postMessage(packet.buffer, [packet.buffer]);
        this._buf = new Int16Array(this._chunkSize);
        this._pos = 0;
      }
    }
    return true;
  }
}

registerProcessor('tab-audio-capture', TabAudioCaptureProcessor);
