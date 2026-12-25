import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { FrameParser, crc16, encodeFrame } from '../src/protocol.js';
import { StereoAligner, Upsampler, bytesToInt16, downsample2, int16ToBytes, mixToMono, wavHeader } from '../src/pcm.js';

const here = new URL('.', import.meta.url).pathname;
const random = (n) => Uint8Array.from({ length: n }, () => Math.random() * 256);

test('crc matches the CRC-16/CCITT-FALSE check value', () => {
  assert.equal(crc16(new TextEncoder().encode('123456789')), 0x29b1);
});

test('frames survive noise, odd chunk sizes and the firmware parser', () => {
  const exe = '/tmp/proto_host';
  execFileSync('gcc', ['-Wall', '-Wextra', '-fsanitize=address,undefined', here + 'proto_host.c', here + '../../firmware/main/proto.c', '-o', exe]);
  const sent = Array.from({ length: 400 }, (_, i) => [1 + (i % 17), i & 255, random((i * 37) % 1025)]);
  const wire = [];
  sent.forEach((f, i) => {
    if (i % 5 === 0) wire.push(new TextEncoder().encode('rst:0x1 (POWERON_RESET)\r\n\xa5'));
    wire.push(encodeFrame(...f));
  });
  const input = Buffer.concat(wire);
  for (const bytes of [input, execFileSync(exe, { input, maxBuffer: 1e8 })]) {
    const got = [];
    const parser = new FrameParser((...f) => got.push(f));
    for (let at = 0; at < bytes.length; at += 131) parser.feed(new Uint8Array(bytes.subarray(at, at + 131)));
    assert.deepEqual(got, sent);
  }
});

test('a corrupted frame is dropped and the next one still arrives', () => {
  const bad = encodeFrame(2, 1, random(200));
  bad[50] ^= 1;
  const got = [];
  const parser = new FrameParser((t, s) => got.push(s));
  parser.feed(bad);
  parser.feed(encodeFrame(2, 2, random(1024)));
  parser.feed(encodeFrame(2, 3, random(10)));
  assert.deepEqual(got, [2, 3]);
});

test('PCM bytes and rate conversion', () => {
  const s = Int16Array.of(0, -1, 32767, -32768);
  assert.deepEqual(bytesToInt16(int16ToBytes(s)), s);
  assert.deepEqual(new Upsampler().process(Int16Array.of(100, 200)), Int16Array.of(50, 100, 150, 200));
  assert.deepEqual(downsample2(Int16Array.of(10, 20, -4, -8)), Int16Array.of(15, -6));
});

test('the recording keeps the caller and microphone in step', () => {
  const a = new StereoAligner(320);
  a.pushMic(new Int16Array(160).fill(7));
  assert.deepEqual([...a.pushCaller(new Int16Array(120).fill(1)).slice(0, 4)], [1, 7, 1, 7]);
  const out = a.pushCaller(new Int16Array(120).fill(2));
  assert.equal(out[39 * 2 + 1], 7);
  assert.equal(out[40 * 2 + 1], 0); // the microphone ran dry
  for (let i = 0; i < 10; i++) a.pushMic(new Int16Array(160).fill(i));
  assert.equal(a.micLen, 320); // old audio is dropped, not queued
  assert.equal(a.pushCaller(new Int16Array(1))[1], 8);
});

test('mono mix keeps both voices and does not wrap around', () => {
  assert.deepEqual(mixToMono(Int16Array.of(100, 0, 0, -50, 30000, 30000, -30000, -30000)), Int16Array.of(100, -50, 32767, -32768));
});

test('WAV header', () => {
  const v = new DataView(wavHeader(16000, 2).buffer);
  assert.deepEqual([v.getUint32(4, true), v.getUint32(28, true), v.getUint32(40, true)], [64036, 64000, 64000]);
});
