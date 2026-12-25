// The firmware button must still reach the serial port after the local server has gone.
// Usage: node test/offline.mjs <url>
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
try {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => {
    window.opens = [];
    const port = Object.assign(new EventTarget(), {
      readable: null, writable: null,
      getInfo: () => ({ usbVendorId: 0x10c4, usbProductId: 0xea60 }),
      async open(o) { opens.push(o.baudRate); if (o.baudRate === 115200) throw new Error('bootloader reached'); this.readable = new ReadableStream(); this.writable = new WritableStream(); },
      async close() { this.readable = this.writable = null; },
      async setSignals() {},
    });
    Object.defineProperty(navigator, 'serial', { value: Object.assign(new EventTarget(), { getPorts: async () => [], requestPort: async () => port }) });
  });
  await page.goto(process.argv[2], { waitUntil: 'networkidle0' });
  await page.click('#connect');
  await page.waitForFunction(() => document.getElementById('firmware-text').textContent.includes('chưa có firmware'), { timeout: 9000 });
  await page.setOfflineMode(true);
  await page.waitForSelector('#flash:enabled', { visible: true, timeout: 9000 });
  await page.click('#flash');
  await page.waitForFunction(() => opens.length >= 4 && !document.getElementById('flash').disabled, { timeout: 12000 });
  console.log(await page.evaluate(() => [opens, document.getElementById('alert').textContent]));
  assert.deepEqual(await page.evaluate(() => opens), [921600, 115200, 115200, 921600]);
  console.log('ok');
} finally { await browser.close(); }
