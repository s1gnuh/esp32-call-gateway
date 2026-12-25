// PCM helpers. Inside the app all audio is mono Int16 at 16 kHz.
export const RATE = 16000;

export function bytesToInt16(bytes) {
  const n = bytes.length >> 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  return Int16Array.from({ length: n }, (_, i) => view.getInt16(i * 2, true));
}

export function int16ToBytes(samples) {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  return out;
}

// 8 kHz to 16 kHz by linear interpolation. Keeps the last sample between blocks.
export class Upsampler {
  last = 0;
  process(input) {
    const out = new Int16Array(input.length * 2);
    for (let i = 0; i < input.length; i++) {
      out[i * 2] = (this.last + input[i]) >> 1;
      out[i * 2 + 1] = input[i];
      this.last = input[i];
    }
    return out;
  }
}

export function downsample2(input) {
  const out = new Int16Array(input.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = (input[i * 2] + input[i * 2 + 1]) >> 1;
  return out;
}

export function peak(samples) {
  let max = 0;
  for (const s of samples) max = Math.max(max, Math.abs(s));
  return max / 32768;
}

// Mixes interleaved stereo to one channel at full level, so both voices reach both ears.
export function mixToMono(stereo) {
  const out = new Int16Array(stereo.length >> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.max(-32768, Math.min(32767, stereo[i * 2] + stereo[i * 2 + 1]));
  }
  return out;
}

export function wavHeader(frames, channels, rate = RATE) {
  const view = new DataView(new ArrayBuffer(44));
  const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  const bytes = frames * channels * 2;
  text(0, 'RIFF');
  view.setUint32(4, 36 + bytes, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, bytes, true);
  return new Uint8Array(view.buffer);
}

// Lines the microphone up with the caller. The caller's stream sets the clock:
// each caller block is paired with the same number of microphone samples.
export class StereoAligner {
  constructor(maxLag = RATE / 5) {
    this.maxLag = maxLag;
    this.mic = [];
    this.micLen = 0;
  }

  pushMic(samples) {
    this.mic.push(samples);
    this.micLen += samples.length;
    while (this.micLen > this.maxLag) this.takeMic(Math.min(this.micLen - this.maxLag, this.mic[0].length));
  }

  takeMic(n) {
    const out = new Int16Array(n);
    let at = 0;
    while (at < n && this.mic.length) {
      const head = this.mic[0];
      const take = Math.min(n - at, head.length);
      out.set(head.subarray(0, take), at);
      at += take;
      if (take === head.length) this.mic.shift();
      else this.mic[0] = head.subarray(take);
    }
    this.micLen -= at;
    return out;
  }

  // Returns interleaved stereo: left is the caller, right is the microphone.
  pushCaller(samples) {
    const mic = this.takeMic(samples.length);
    const out = new Int16Array(samples.length * 2);
    for (let i = 0; i < samples.length; i++) {
      out[i * 2] = samples[i];
      out[i * 2 + 1] = mic[i];
    }
    return out;
  }
}
