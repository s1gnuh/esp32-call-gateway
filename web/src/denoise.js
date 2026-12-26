// Noise suppression with RNNoise, which works on 10 ms frames at 48 kHz. The app's audio is
// 16 kHz, so each frame is brought up to 48 kHz, cleaned and brought down again. The output
// lags the input by 21 ms, because the filter looks 20 ms ahead.
import { RATE } from './pcm.js';

const BLOCK = RATE / 100; // 10 ms at 16 kHz

// Low-pass at 8 kHz for the 48 kHz side: a windowed sinc.
const TAPS = Float32Array.from({ length: 48 }, (_, i) => {
  const t = (i - 23.5) / 3;
  return (Math.sin(Math.PI * t) / (Math.PI * t)) * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / 47)) / 3;
});

// One stream of audio. Every stream needs its own, because the filter remembers what it heard.
class Denoiser {
  constructor(rnnoise) {
    this.rnnoise = rnnoise;
    this.state = rnnoise._rnnoise_create(0); // 0: the built-in model
    this.frame = rnnoise._malloc(BLOCK * 3 * 4); // floats in the filter's own memory
    this.waiting = new Int16Array(0); // input not yet making a whole block
    this.low = new Float32Array(16 + BLOCK); // 16 kHz in, after the end of the last block
    this.high = new Float32Array(48 + BLOCK * 3); // 48 kHz out, likewise
  }

  // Takes any number of samples and returns the whole 10 ms blocks that are ready.
  process(samples) {
    const input = new Int16Array(this.waiting.length + samples.length);
    input.set(this.waiting);
    input.set(samples, this.waiting.length);
    const whole = input.length - (input.length % BLOCK);
    this.waiting = input.slice(whole);
    const out = new Int16Array(whole);
    for (let at = 0; at < whole; at += BLOCK) this.#block(input.subarray(at, at + BLOCK), out.subarray(at, at + BLOCK));
    return out;
  }

  #block(input, out) {
    const { low, high } = this;
    low.copyWithin(0, BLOCK);
    low.set(input, 16);
    // The filter's memory can move when it grows, so the view is taken afresh.
    const frame = this.rnnoise.HEAPF32.subarray(this.frame >> 2, (this.frame >> 2) + BLOCK * 3);
    for (let i = 0; i < BLOCK * 3; i++) {
      let sum = 0;
      const newest = 16 + Math.floor(i / 3);
      for (let k = i % 3, n = 0; k < 48; k += 3, n++) sum += TAPS[k] * low[newest - n];
      frame[i] = sum * 3;
    }
    this.rnnoise._rnnoise_process_frame(this.state, this.frame, this.frame);
    high.copyWithin(0, BLOCK * 3);
    high.set(this.rnnoise.HEAPF32.subarray(this.frame >> 2, (this.frame >> 2) + BLOCK * 3), 48);
    for (let i = 0; i < BLOCK; i++) {
      let sum = 0;
      for (let k = 0; k < 48; k++) sum += TAPS[k] * high[48 + i * 3 - k];
      out[i] = Math.max(-32768, Math.min(32767, Math.round(sum)));
    }
  }

  destroy() {
    this.rnnoise._rnnoise_destroy(this.state);
    this.rnnoise._free(this.frame);
  }
}

// Resolves to a function that makes a new filter. The build inside rnnoise-sync.js is used on
// purpose: the package's separate rnnoise.wasm is an older one that removes less noise.
export async function loadDenoiser() {
  const { default: createRnnoise } = await import('@jitsi/rnnoise-wasm/dist/rnnoise-sync.js');
  const rnnoise = await createRnnoise();
  return () => new Denoiser(rnnoise);
}
