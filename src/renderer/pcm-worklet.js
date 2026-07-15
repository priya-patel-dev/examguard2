// pcm-worklet.js — runs on the audio thread
// Captures mic audio at whatever rate the system uses (48000Hz on most Windows PCs),
// resamples to 16kHz using linear interpolation, converts to Int16 PCM,
// and posts 2-second chunks for transcription.
//
// WHY NOT AudioContext({ sampleRate: 16000 })?
// Windows ignores this and runs at the system rate (usually 48000Hz) regardless.
// The 'sampleRate' global in this worklet scope gives the ACTUAL running rate.

const TARGET_RATE = 16000;
const CHUNK_SECONDS = 2;   // Send a chunk every 2s — gives live-ish updates

class PCMWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // sampleRate is a built-in global in AudioWorkletGlobalScope.
    // However, on some mobile browsers/WebViews, it might be undefined or 0.
    // Use typeof check to avoid ReferenceError, and fall back to 48000.
    let rate = 48000;
    try {
      if (typeof sampleRate !== 'undefined' && sampleRate) {
        rate = sampleRate;
      }
    } catch (e) {}
    this.srcRate = rate; // e.g. 48000 on Windows
    this.dstRate = TARGET_RATE; // 16000
    this.chunkSamples = this.dstRate * CHUNK_SECONDS; // 32000

    // Resampling state
    this.phase = 0; // fractional position in source
    this.prevSample = 0;

    // Output accumulation
    this.outBuf = new Float32Array(this.chunkSamples);
    this.outPos = 0;

    // Voice activity
    this.rmsSum = 0;
    this.rmsCount = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;

    const ratio = this.srcRate / this.dstRate; // e.g. 3.0

    // Prevent infinite loop if ratio is NaN, zero, or negative
    if (isNaN(ratio) || ratio <= 0) {
      return true;
    }

    let srcPos = 0;
    while (srcPos < ch.length) {
      // Linear interpolation between previous and current sample
      const intPos = Math.floor(this.phase);
      const frac   = this.phase - intPos;

      const s0 = intPos > 0 ? ch[intPos - 1] : this.prevSample;
      const s1 = ch[Math.min(intPos, ch.length - 1)];
      const sample = s0 + frac * (s1 - s0);

      // RMS accumulation for VAD
      this.rmsSum += sample * sample;
      this.rmsCount++;

      this.outBuf[this.outPos++] = sample;

      if (this.outPos >= this.chunkSamples) {
        this._flush();
      }

      this.phase += ratio;
      while (this.phase >= ch.length) {
        this.phase -= ch.length;
        srcPos = ch.length; // done with this block
      }
    }

    this.prevSample = ch[ch.length - 1];
    return true;
  }

  _flush() {
    if (this.outPos === 0) return;

    const rms = Math.sqrt(this.rmsSum / Math.max(this.rmsCount, 1));
    const hasVoice = rms > 0.002; // very low threshold — only skip dead silence

    // Convert float32 → int16
    const int16 = new Int16Array(this.outPos);
    for (let i = 0; i < this.outPos; i++) {
      const s = Math.max(-1, Math.min(1, this.outBuf[i]));
      int16[i] = Math.round(s < 0 ? s * 32768 : s * 32767);
    }

    this.port.postMessage(
      { buf: int16.buffer, hasVoice, rms, srcRate: this.srcRate },
      [int16.buffer]
    );

    // Reset
    this.outBuf  = new Float32Array(this.chunkSamples);
    this.outPos  = 0;
    this.rmsSum  = 0;
    this.rmsCount = 0;
  }
}

registerProcessor('pcm-processor', PCMWorkletProcessor);
