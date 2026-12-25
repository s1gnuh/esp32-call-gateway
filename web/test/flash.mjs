// Installs the firmware through the app onto an emulated ESP32 (Espressif's QEMU),
// then boots what was written. The first seconds act like a board that needs BOOT held.
// Usage: node test/flash.mjs <url> <qemu-system-xtensa> <screenshot dir>
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { FrameParser } from '../src/protocol.js';

const [url, qemuPath, shots] = process.argv.slice(2);
const flashFile = '/tmp/esp32-flash.bin';
writeFileSync(flashFile, Buffer.alloc(4 * 1024 * 1024, 0xff));
const qemu = (port, strap) => spawn(qemuPath, ['-M', 'esp32', '-m', '4M', '-nographic', '-monitor', 'none',
  '-drive', `file=${flashFile},if=mtd,format=raw`, '-global', `driver=esp32.gpio,property=strap_mode,value=${strap}`,
  '-serial', `tcp:127.0.0.1:${port},server=on,wait=on`], { stdio: ['ignore', 'inherit', 'inherit'] });
async function dial(port) {
  for (let i = 0; i < 50; i++) {
    const s = net.connect(port, '127.0.0.1');
    if (await new Promise((r) => s.once('connect', () => r(true)).once('error', () => r(false)))) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('QEMU did not start');
}

let vm = qemu(5551, '0x0f'); // download mode
let vm2;
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
try {
  let socket = await dial(5551);
  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 900 });
  await page.exposeFunction('toChip', (b64) => void socket.write(Buffer.from(b64, 'base64')));
  // QEMU cannot run the fast flashing stub, so this also covers the fallback to the ROM loader.
  // Restarting QEMU stands in for the reset line.
  let port = 5551;
  await page.exposeFunction('resetChip', async () => {
    vm.kill();
    vm = qemu(++port, '0x0f');
    socket = await dial(port);
    listen();
  });
  await page.evaluateOnNewDocument(() => {
    let rx, held = false;
    const port = Object.assign(new EventTarget(), {
      readable: null, writable: null,
      getInfo: () => ({ usbVendorId: 0x10c4, usbProductId: 0xea60 }),
      async open() {
        this.readable = new ReadableStream({ start: (c) => (rx = c), cancel: () => (rx = null) });
        this.writable = new WritableStream({ write: (b) => held && toChip(btoa(String.fromCharCode(...b))) });
      },
      async close() { this.readable = this.writable = null; rx = null; },
      async setSignals({ requestToSend }) {
        if (!requestToSend || !document.getElementById('log').textContent.includes('RESET ME\n')) return;
        document.getElementById('log').textContent = '';
        await resetChip();
      },
    });
    window.fromChip = (b64) => rx?.enqueue(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
    window.holdBoot = () => (held = true);
    Object.defineProperty(navigator, 'serial', { value: Object.assign(new EventTarget(), { getPorts: async () => [], requestPort: async () => port }) });
  });
  await page.goto(url, { waitUntil: 'networkidle0' });
  const listen = () => socket.on('data', (d) => page.evaluate((s) => fromChip(s), d.toString('base64')).catch(() => {}));
  listen();
  await page.click('#connect');
  const text = (part, ms) => page.waitForFunction((p) => document.getElementById('firmware-text').textContent.includes(p), { timeout: ms }, part);
  await text('chưa có firmware', 9000);
  await page.waitForSelector('#flash:enabled', { visible: true, timeout: 9000 });
  await page.click('#flash');
  await text('nhấn giữ nút BOOT', 9000);
  await page.screenshot({ path: `${shots}/5-boot.png` });
  await new Promise((r) => setTimeout(r, 6000));
  await page.evaluate(() => holdBoot());
  await text('tốc độ chậm hơn', 25000);
  await page.evaluate(() => (document.getElementById('log').textContent += 'RESET ME\n'));
  await text('Đang ghi firmware', 25000);
  console.log(await page.$eval('#firmware-text', (e) => e.textContent));
  await text('khởi động lại', 120000);
  await new Promise((r) => setTimeout(r, 500));
  vm.kill();
  const written = readFileSync(flashFile);
  const dir = new URL('../dist/app/firmware/', import.meta.url);
  for (const { path, address } of JSON.parse(readFileSync(new URL('manifest.json', dir))).parts) {
    const want = readFileSync(new URL(path, dir));
    assert.ok(written.subarray(address, address + want.length).equals(want), `${path} differs`);
  }
  console.log('flash contents match');

  vm2 = qemu(5599, '0x12'); // normal boot
  const boot = await dial(5599);
  let raw = '';
  const frames = [];
  const parser = new FrameParser((type, _s, p) => frames.push([type, Buffer.from(p).toString()]));
  boot.on('data', (d) => { raw += d.toString('latin1'); parser.feed(new Uint8Array(d)); });
  await new Promise((r) => setTimeout(r, 6000));
  console.log('boot text:', raw.replace(/[^\x20-\x7e\n]/g, '.').slice(0, 1500));
  console.log('frames:', frames.slice(0, 15));
} catch (e) {
  const [page] = (await browser.pages()).slice(-1);
  console.log((await page.$eval('#log', (el) => el.textContent)).slice(-2500));
  throw e;
} finally {
  await browser.close();
  vm.kill();
  vm2?.kill();
}
