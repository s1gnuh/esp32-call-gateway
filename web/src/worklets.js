// Runs in the AudioWorklet thread, at 16 kHz.
const RATE = 16000;

class CallPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new Float32Array(RATE); // 1 second
    this.read = 0; // fractional position
    this.fill = 0;
    this.primed = false;
    this.target = RATE * 0.06;
    this.port.onmessage = ({ data }) => this.push(data);
  }

  push(samples) {
    const size = this.ring.length;
    for (const s of samples) {
      this.ring[(Math.floor(this.read) + Math.floor(this.fill)) % size] = s / 32768;
      this.fill++;
    }
    // After a stall, jump forward instead of staying late for the rest of the call.
    if (this.fill > RATE * 0.25) {
      const skip = Math.floor(this.fill - this.target);
      this.read = (this.read + skip) % size;
      this.fill -= skip;
    }
  }

  process(_inputs, [[out]]) {
    if (!this.primed && this.fill >= this.target) this.primed = true;
    if (!this.primed) return true;
    // The phone and the sound card have separate clocks; play up to 0.5% faster or slower.
    const drift = Math.max(-1, Math.min(1, (this.fill - this.target) / this.target));
    const step = 1 + drift * 0.005;
    for (let i = 0; i < out.length; i++) {
      if (this.fill < 2) {
        this.primed = false;
        break;
      }
      const at = Math.floor(this.read);
      const frac = this.read - at;
      const next = this.ring[(at + 1) % this.ring.length];
      out[i] = this.ring[at] * (1 - frac) + next * frac;
      this.read = (this.read + step) % this.ring.length;
      this.fill -= step;
    }
    return true;
  }
}

class MicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Int16Array(RATE / 50); // 20 ms
    this.at = 0;
  }

  process([input]) {
    const samples = input[0];
    if (!samples) return true;
    for (const s of samples) {
      this.block[this.at++] = Math.max(-1, Math.min(1, s)) * 32767;
      if (this.at === this.block.length) {
        this.port.postMessage(this.block.slice());
        this.at = 0;
      }
    }
    return true;
  }
}

registerProcessor('call-player', CallPlayer);
registerProcessor('mic-capture', MicCapture);
