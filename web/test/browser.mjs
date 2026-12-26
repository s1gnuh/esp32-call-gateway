// Drives the built app in Chrome with a simulated ESP32 on the serial port.
// Usage: node test/browser.mjs <url> <screenshot dir>
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const [url, shots] = process.argv.slice(2);
const src = new URL('../src/protocol.js', import.meta.url).pathname;
const proto = (await build({ entryPoints: [src], bundle: true, format: 'iife', globalName: 'proto', write: false })).outputFiles[0].text;

const FW = JSON.parse(readFileSync(new URL('../dist/app/firmware/manifest.json', import.meta.url))).version;

function fakeEsp32(FW) {
  const st = { fw: FW, scanning: false, linking: false, code: -1, phone: 'f0f0f0f0f0f0', connected: false, bonds: [], pairing: true, rate: 0, call: 0, setup: 0, held: 0, number: '', battery: -1, signal: -1, dropped: 0, crc: 0, underruns: 0 };
  const seq = {};
  let out, micBytes = 0, commands = [], audio, phase = 0, phaseStart;
  const send = (type, payload) => { try { out.enqueue(proto.encodeFrame(type, (seq[type] = (seq[type] ?? -1) + 1), payload)); } catch {} };
  const report = () => send(1, new TextEncoder().encode(JSON.stringify(st)));
  const set = (change) => {
    Object.assign(st, change);
    report();
    clearInterval(audio);
    if (!st.rate) return;
    const n = st.rate === 16000 ? 120 : 60; // 7.5 ms
    phaseStart = performance.now();
    let sent = 0;
    audio = setInterval(() => {
      while (sent < (performance.now() - phaseStart) / 7.5) {
        sent++;
        const p = new Uint8Array(1 + n * 2);
        p[0] = st.rate / 1000;
        const v = new DataView(p.buffer);
        for (let i = 0; i < n; i++) v.setInt16(1 + i * 2, 12000 * Math.sin((phase += (2 * Math.PI * 440) / st.rate)), true);
        send(2, p);
      }
    }, 5);
  };
  const device = (last, major, rssi, name) => send(4, Uint8Array.of(0xaa, 0xbb, 0xcc, 0, 0, last, major, rssi & 0xff, ...new TextEncoder().encode(name)));
  const parser = new proto.FrameParser((type, s, p) => {
    if (type === 0x11 && p[0] * 1000 === st.rate) micBytes += p.length - 1;
    if (type !== 0x10) return;
    const cmd = new TextDecoder().decode(p);
    commands.push(cmd);
    if (cmd === 'scan') {
      set({ scanning: true });
      device(1, 2, -48, '');
      device(1, 0xff, 0, 'iPhone của An'); // the name comes later, as on the real stack
      device(2, 4, -40, 'Loa JBL'); // not a phone
      device(3, 2, -80, 'Galaxy <b>S24</b>');
      setTimeout(() => set({ scanning: false }), 800);
    }
    if (cmd === 'phones' && st.bonds.includes('aabbcc000009')) device(9, 0xff, 0, 'iPhone cũ'); // a name kept by the board
    if (cmd.startsWith('connect ')) {
      const phone = cmd.slice(8);
      const bonded = st.bonds.includes(phone);
      set({ scanning: false, linking: true, connected: false, phone, code: bonded ? -1 : 4321 });
      if (bonded) setTimeout(() => set({ linking: false, connected: phone !== 'aabbcc000009' || !window.fake.away }), 300);
    }
    if (cmd.startsWith('forget ')) set({ bonds: st.bonds.filter((b) => b !== cmd.slice(7)) });
    if (cmd === 'answer') set({ setup: 0, call: 1, rate: 16000 });
    if (cmd === 'hangup') set({ setup: 0, call: 0, rate: 0, number: '' });
  });
  const port = new EventTarget();
  Object.assign(port, {
    readable: null, writable: null,
    getInfo: () => ({ usbVendorId: 0x10c4, usbProductId: 0xea60 }),
    async open(o) {
      window.fake.baud = o.baudRate;
      this.readable = new ReadableStream({ start: (c) => (out = c), cancel: () => {} });
      this.writable = new WritableStream({ write: (b) => parser.feed(b) });
      this.timer = setInterval(report, 1000);
    },
    async close() { clearInterval(this.timer); this.readable = this.writable = null; },
  });
  window.fake = { set, unplug() { port.readable = null; out.error(new DOMException('lost', 'NetworkError')); }, get mic() { return micBytes; }, commands };
  const serial = new EventTarget();
  Object.assign(serial, { getPorts: async () => [], requestPort: async () => port });
  Object.defineProperty(navigator, 'serial', { value: serial });
}

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  args: ['--no-sandbox', '--no-proxy-server', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.setViewport({ width: 900, height: 1250 });
  await page.evaluateOnNewDocument(`${proto};window.proto=proto;(${fakeEsp32})('${FW}')`);
  await page.goto(url);
  const text = (id) => page.$eval('#' + id, (e) => (e.hidden ? null : e.textContent));
  const until = (fn, ...a) => page.waitForFunction(fn, { timeout: 8000 }, ...a);
  const shot = (name) => page.screenshot({ path: `${shots}/${name}.png` });

  const hosted = new URL(url).hostname !== 'localhost'; // no local helper, as on the web site
  if (!hosted) await until(() => !document.getElementById('install-driver').hidden);
  await until(() => document.getElementById('summary').textContent === 'Chưa kết nối ESP32.'); // started, nothing moves any more
  await shot('1-driver');
  // The firmware button connects by itself, and leaves a board alone that has the newest firmware.
  assert.ok((await text('firmware-text')).includes(`bản mới nhất (${FW})`));
  await page.click('#flash');
  await until((fw) => document.getElementById('usb-text').textContent.includes(`firmware ${fw}`), FW);
  assert.equal(await page.evaluate(() => fake.baud), 921600);
  await until(() => document.getElementById('mic').options.length > 1);

  // The firmware section is there only for a board that needs it.
  await until(() => document.getElementById('firmware-panel').hidden);
  await page.evaluate(() => fake.set({ bonds: undefined, fw: '0.2.0' }));
  await until(() => !document.getElementById('firmware-panel').hidden);
  await shot('13-old-firmware');
  await page.evaluate((fw) => fake.set({ bonds: [], fw }), FW);
  await until(() => document.getElementById('firmware-panel').hidden);

  // Phones nearby appear without a click. Pick one, have it refused once, then accepted.
  const names = () => page.$$eval('#phones .phone', (b) => b.map((e) => e.firstChild.textContent));
  const pick = async (name) => (await page.evaluateHandle((n) => [...document.querySelectorAll('#phones .phone')].find((e) => e.firstChild.textContent === n), name)).click();
  const using = (name) => until((n) => document.querySelector('#phones [aria-current]')?.firstChild.textContent === n, name);
  await until(() => document.querySelectorAll('#phones li').length === 2 && !document.getElementById('scan').disabled);
  assert.deepEqual(await names(), ['iPhone của An', 'Galaxy <b>S24</b>']);
  await shot('7-phones');
  await pick('iPhone của An');
  await until(() => document.getElementById('pair-code').textContent === '004321');
  await shot('8-code');
  await page.evaluate(() => fake.set({ linking: false, code: -1 }));
  await until(() => document.getElementById('alert').textContent.includes('Chưa ghép được'));
  await pick('iPhone của An');
  await until(() => !document.getElementById('pair-code').hidden);
  await page.evaluate(() => fake.set({ linking: false, code: -1, connected: true, bonds: ['aabbcc000001', 'aabbcc000009'], pairing: false, battery: 4 }));
  await using('iPhone của An');

  // Scan next to the connected phone, then switch with one click, there and back.
  await until(() => document.getElementById('phones').textContent.includes('iPhone cũ'));
  const scans = () => page.evaluate(() => fake.commands.filter((c) => c === 'scan').length);
  const before = await scans();
  await page.click('#scan');
  await until(() => document.getElementById('scan').disabled);
  await new Promise((r) => setTimeout(r, 500));
  await shot('14-scanning');
  await until(() => !document.getElementById('scan').disabled);
  assert.equal(await scans(), before + 1);
  assert.deepEqual(await names(), ['iPhone của An', 'iPhone cũ', 'Galaxy <b>S24</b>']);
  await shot('10-switch');
  await pick('iPhone cũ');
  await using('iPhone cũ');
  await pick('iPhone của An');
  await using('iPhone của An');
  await page.evaluate(() => { fake.away = true; });
  await pick('iPhone cũ'); // out of range: say so, and the board goes back by itself
  await until(() => document.getElementById('alert').textContent.includes('Chưa kết nối được với iPhone cũ'));
  await page.evaluate(() => fake.set({ connected: true, phone: 'aabbcc000001' }));
  await using('iPhone của An');
  const forget = await page.$('#phones li:nth-child(2) .quiet');
  await forget.click();
  assert.ok(!(await page.evaluate(() => fake.commands.some((c) => c.startsWith('forget')))));
  await forget.click();
  await until(() => fake.commands.includes('forget aabbcc000009') && !document.getElementById('phones').textContent.includes('iPhone cũ'));

  // Dial with the keypad: hold 0 for "+", one mistake, then the call.
  const key = async (k, hold = 0) => {
    const b = await page.evaluateHandle((x) => [...document.querySelectorAll('#keypad button')].find((e) => e.firstChild.textContent === x), k);
    await b.click({ delay: hold });
  };
  await key('0', 700);
  for (const k of '84905') await key(k);
  await page.click('#erase');
  for (const k of '01230') await key(k);
  assert.equal(await page.$eval('#number', (e) => e.value), '+849001230');
  await shot('9-keypad');
  await page.click('#call');
  await until(() => fake.commands.includes('dial +849001230'));
  await page.evaluate(() => fake.set({ call: 1 }));
  await until(() => document.getElementById('call').hidden);
  assert.ok(await page.$$eval('#phones button', (b) => b.every((e) => e.disabled))); // no switching during a call
  await key('5');
  await page.keyboard.press('7'); // the computer's keyboard sends tones too
  await until(() => fake.commands.includes('dtmf 7'));
  await until(() => fake.commands.includes('dtmf 5'));
  assert.equal(await page.$eval('#number', (e) => e.value), '');
  await page.evaluate(() => fake.set({ call: 0 }));

  await page.evaluate(() => fake.set({ setup: 1, number: '+84901234567' }));
  await until(() => !document.getElementById('answer').hidden);
  assert.equal(await text('rec'), null);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(await text('hangup'), 'Từ chối');
  await shot('12-ringing');
  await page.click('#answer');
  await until(() => !document.getElementById('rec').hidden);
  await new Promise((r) => setTimeout(r, 7000));
  assert.ok(await page.$eval('#wave', (c) => c.getContext('2d').getImageData(c.width - 4, c.height / 2 - 10, 1, 1).data[3] > 0)); // the caller is drawn
  await shot('2-call');
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await new Promise((r) => setTimeout(r, 500)); // colours change smoothly
  await shot('5-call-dark');
  await page.emulateMediaFeatures([]);
  await page.click('#hangup');
  await until(() => document.querySelectorAll('#recordings li').length === 1);

  // Second call: narrowband, and the cable is pulled in the middle.
  await page.evaluate(() => fake.set({ setup: 2, number: '0281234567' }));
  await page.evaluate(() => fake.set({ setup: 0, call: 1, rate: 8000 }));
  await new Promise((r) => setTimeout(r, 2500));
  const mic = await page.evaluate(() => fake.mic);
  await page.evaluate(() => fake.unplug());
  await until(() => document.querySelectorAll('#recordings li').length === 2);
  await new Promise((r) => setTimeout(r, 600));
  await shot('3-recordings');
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await new Promise((r) => setTimeout(r, 500)); // colours change smoothly
  await shot('6-dark');
  await page.emulateMediaFeatures([]);

  await page.click('#recordings li:last-child button'); // play the first call
  await until(() => document.querySelector('#recordings audio')?.readyState >= 1);
  const wav = await page.evaluate(async () => {
    const audio = document.querySelector('#recordings audio');
    const v = new DataView(await (await fetch(audio.src)).arrayBuffer());
    return { channels: v.getUint16(22, true), sizeOk: v.byteLength === 44 + v.getUint32(40, true), seconds: audio.duration };
  });
  assert.ok(wav.channels === 1 && wav.sizeOk && wav.seconds > 6.5);

  // The switch picks the version: filtered by default, the original when off.
  const playing = async () => {
    await page.click('#recordings li:last-child button');
    await until(() => document.querySelector('#recordings audio')?.readyState >= 1);
    return page.evaluate(async () => [...new Int16Array(await (await fetch(document.querySelector('#recordings audio').src)).arrayBuffer(), 44)].join());
  };
  assert.equal(await page.$eval('#denoise', (e) => e.checked && !e.disabled), true); // the filter loaded
  const filtered = await page.evaluate(async () => (await (await fetch(document.querySelector('#recordings audio').src)).arrayBuffer()).byteLength);
  assert.ok(filtered > 44 + 6.5 * 32000);
  await page.$eval('#recordings audio', (a) => a.remove());
  await page.click('#denoise');
  const redrawn = () => until(() => !document.querySelector('#recordings audio') && !document.querySelector('#recordings li:last-child button').disabled);
  await redrawn();
  const original = await playing();
  await page.click('#denoise');
  await redrawn();
  assert.notEqual(await playing(), original);
  await page.$eval('#recordings audio', (a) => a.remove());

  const results = await page.evaluate(async () => {
    const db = await new Promise((r) => { const q = indexedDB.open('call-gateway', 1); q.onsuccess = () => r(q.result); });
    const all = (n) => new Promise((r) => { const q = db.transaction(n).objectStore(n).getAll(); q.onsuccess = () => r(q.result); });
    const calls = await all('calls');
    const keys = await new Promise((r) => { const q = db.transaction('chunks').objectStore('chunks').getAllKeys(); q.onsuccess = () => r(q.result); });
    const chunks = (await all('chunks')).filter((_, i) => keys[i][1] !== 'clean'); // the originals
    const flat = calls.map((c) => { const n = c.frames * 2; const out = []; while (out.length < n) out.push(...chunks.shift()); return out; });
    return calls.map((c, i) => {
      let cross = 0, l = 0, r = 0;
      for (let k = 2; k < flat[i].length; k += 2) {
        if (flat[i][k - 2] < 0 && flat[i][k] >= 0) cross++;
        l = Math.max(l, Math.abs(flat[i][k])); r = Math.max(r, Math.abs(flat[i][k + 1]));
      }
      return { number: c.number, direction: c.direction, seconds: c.frames / 16000, hz: cross / (c.frames / 16000), l, r, exact: flat[i].length === c.frames * 2, filtered: c.cleanFrames / c.frames };
    });
  });
  console.log(results, { mic, errors, commands: await page.evaluate(() => fake.commands) });
  for (const r of results) {
    assert.ok(Math.abs(r.hz - 440) < 3 && r.l > 11000 && r.r > 500 && r.exact && r.filtered > 0.95);
  }
  assert.ok(results[0].seconds > 6.5 && results[0].number === '+84901234567' && results[0].direction === 'in');
  assert.deepEqual(errors, []);

  await page.setViewport({ width: 390, height: 1400 });
  await shot('4-narrow');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  if (hosted) { // a newly published version loads by itself
    await page.setRequestInterception(true);
    let loads = 0;
    page.on('request', (r) => {
      if (r.isNavigationRequest()) loads++;
      if (r.url().includes('version.json')) r.respond({ contentType: 'application/json', body: '{"version":"99.0.0"}' });
      else r.continue();
    });
    await page.evaluate(() => dispatchEvent(new Event('focus')));
    await new Promise((r) => setTimeout(r, 1500));
    await page.evaluate(() => dispatchEvent(new Event('focus')));
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(loads, 1); // and does not loop when the old copy is still served
  }
  console.log('ok');
} finally {
  await browser.close();
}
