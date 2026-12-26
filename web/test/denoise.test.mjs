import test from 'node:test';
import assert from 'node:assert/strict';
import { Recorder } from '../src/recordings.js';

globalThis.window = {}; // the filter is built for browsers only
const { loadDenoiser } = await import('../src/denoise.js');
const make = await loadDenoiser();

const rms = (x) => Math.sqrt(x.reduce((sum, v) => sum + v * v, 0) / x.length);
const gain = (out, input) => 20 * Math.log10(rms(out.subarray(32000)) / rms(input.subarray(32000))); // after 2 s

let seed = 7;
const noise = () => Int16Array.from({ length: 48000 }, () => ((seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5) * 4000);

// A stand-in for a voice: a vowel with a moving pitch, in syllables.
function vowel() {
  let phase = 0;
  return Int16Array.from({ length: 48000 }, (_, i) => {
    const t = i / 16000;
    phase += (2 * Math.PI * (140 + 30 * Math.sin(2 * Math.PI * 1.3 * t))) / 16000;
    let s = 0;
    for (let h = 1; h < 25; h++) {
      const f = h * 140;
      s += Math.sin(h * phase) * (Math.exp(-(((f - 700) / 200) ** 2)) + 0.6 * Math.exp(-(((f - 1200) / 250) ** 2)) + 0.1);
    }
    return s * 3000 * Math.max(0, Math.sin(2 * Math.PI * 3 * t));
  });
}

test('the noise filter removes steady noise and keeps a voice', () => {
  const hiss = noise();
  assert.ok(gain(make().process(hiss), hiss) < -20);
  const voice = vowel();
  assert.ok(Math.abs(gain(make().process(voice), voice)) < 3);
});

test('the noise filter gives the same sound whatever the packet size', () => {
  const input = vowel().subarray(0, 16000);
  const whole = make().process(input);
  const filter = make();
  const parts = [];
  for (let at = 0; at < input.length; at += 120) parts.push(...filter.process(input.subarray(at, at + 120)));
  assert.equal(whole.length, input.length);
  assert.deepEqual(parts, [...whole]);
});

test('a recording keeps the original and, beside it, the filtered copy', async () => {
  const saved = [];
  const recorder = new Recorder({ save: async (...args) => saved.push(args) }, {}, assert.fail);
  const block = (value) => new Int16Array(320).fill(value);
  for (let i = 0; i < 10; i++) {
    recorder.addMic(block(200), block(20));
    recorder.addCaller(block(100), block(10));
  }
  const call = await recorder.finish();
  const [, , original, clean] = saved[0];
  assert.deepEqual([call.frames, call.cleanFrames, original.length, clean.length], [3200, 3200, 6400, 3200]);
  assert.deepEqual([original[0], original[1], clean[0]], [100, 200, 30]); // caller, microphone; both filtered
});
