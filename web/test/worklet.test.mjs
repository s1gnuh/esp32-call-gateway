import test from 'node:test';
import assert from 'node:assert/strict';

const processors = {};
globalThis.AudioWorkletProcessor = class { port = { postMessage: (m) => this.sent.push(m) }; sent = []; };
globalThis.registerProcessor = (name, cls) => (processors[name] = cls);
await import('../src/worklets.js');

function pull(player, frames = 128) {
  const out = new Float32Array(frames);
  player.process([], [[out]]);
  return out;
}

test('playback has no gaps when the phone clock is 0.2% off', () => {
  for (const ppm of [-2000, 2000]) {
    const player = new processors['call-player']();
    let due = 0, phase = 0, gaps = 0, worst = 0, last = null;
    for (let t = 0; t < 16000 * 60; t += 128) { // one minute
      due += 128 * (1 + ppm / 1e6);
      while (due >= 120) { // blocks of 7.5 ms, as the phone sends them
        due -= 120;
        player.push(Int16Array.from({ length: 120 }, () => 16000 * Math.sin((phase += (2 * Math.PI * 300) / 16000))));
      }
      const out = pull(player);
      if (t > 16000) {
        if (!player.primed) gaps++;
        for (const v of out) {
          if (last !== null) worst = Math.max(worst, Math.abs(v - last));
          last = v;
        }
      }
    }
    assert.equal(gaps, 0);
    assert.ok(worst < 0.07, `click of ${worst} at ${ppm} ppm`); // the tone itself moves 0.058 per sample
    assert.ok(player.fill < 16000 * 0.12);
  }
});

test('a stall does not leave the caller late', () => {
  const player = new processors['call-player']();
  player.push(new Int16Array(16000 * 0.8));
  assert.ok(player.fill <= 16000 * 0.25);
});

test('the microphone arrives in 20 ms blocks', () => {
  const mic = new processors['mic-capture']();
  for (let i = 0; i < 5; i++) mic.process([[new Float32Array(128).fill(0.5)]]);
  assert.equal(mic.sent.length, 2);
  assert.equal(mic.sent[0].length, 320);
  assert.equal(mic.sent[0][0], 16383);
});
