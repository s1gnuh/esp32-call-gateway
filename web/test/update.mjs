// Updates a copy of the built app from a zip, through the page, as a user would.
// Usage: node test/update.mjs <pwsh> <screenshot dir>
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const [pwsh, shots] = process.argv.slice(2);
const dist = new URL('../dist', import.meta.url).pathname;
const t = '/tmp/update-test';
rmSync(t, { recursive: true, force: true });
mkdirSync(`${t}/dl`, { recursive: true });
cpSync(dist, `${t}/inst/GhiAmCuocGoi`, { recursive: true });
const zip = (name, version, broken) => {
  rmSync(`${t}/z`, { recursive: true, force: true });
  cpSync(dist, `${t}/z/GhiAmCuocGoi`, { recursive: true });
  writeFileSync(`${t}/z/GhiAmCuocGoi/app/version.json`, JSON.stringify({ version }));
  writeFileSync(`${t}/z/GhiAmCuocGoi/app/marker.txt`, version);
  if (broken) rmSync(`${t}/z/GhiAmCuocGoi/app/app.js`);
  execFileSync('python3', ['-m', 'zipfile', '-c', `${t}/dl/${name}`, `${t}/z/GhiAmCuocGoi`]);
};
zip('GhiAmCuocGoi.zip', '1.0.0'); // older: must be ignored
writeFileSync(`${t}/dl/GhiAmCuocGoi (9).zip`, 'half a download');

let exits = 0, stopping = false, child;
const start = () => { // what Start.bat does
  child = spawn(pwsh, ['-NoProfile', '-File', `${t}/inst/GhiAmCuocGoi/server.ps1`, '-NoBrowser', '-Port', '8777', '-Downloads', `${t}/dl`], { stdio: 'inherit' });
  child.on('exit', (code) => { if (!stopping && code === 42) { exits++; start(); } });
};
start();
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
try {
  const page = await browser.newPage();
  await new Promise((r) => setTimeout(r, 2500));
  await page.goto('http://localhost:8777/');
  const base = JSON.parse(readFileSync(`${dist}/app/version.json`)).version;
  await page.waitForFunction((v) => document.getElementById('version').textContent.includes(v), {}, base);
  assert.ok(await page.$eval('#update', (e) => e.hidden));

  zip('GhiAmCuocGoi (1).zip', '9.0.0', true); // incomplete: refused, app keeps working
  await page.reload();
  await page.waitForFunction(() => !document.getElementById('update').hidden, { timeout: 5000 });
  await page.click('#update-now');
  await page.waitForFunction(() => document.getElementById('alert').textContent.includes('Chưa cập nhật được'), { timeout: 8000 });
  rmSync(`${t}/dl/GhiAmCuocGoi (1).zip`);

  zip('GhiAmCuocGoi (2).zip', '9.1.0');
  await page.reload();
  await page.waitForFunction(() => document.getElementById('update-text').textContent.includes('9.1.0'), { timeout: 5000 });
  await page.screenshot({ path: `${shots}/6-update.png` });
  await page.click('#update-now');
  await page.waitForFunction(() => document.getElementById('version').textContent.includes('9.1.0'), { timeout: 20000 });
  assert.equal(readFileSync(`${t}/inst/GhiAmCuocGoi/app/marker.txt`, 'utf8'), '9.1.0');
  assert.equal(exits, 1);
  const forged = await (await fetch('http://localhost:8777/api/update', { method: 'POST' })).status;
  assert.equal(forged, 403);
  console.log('ok');
} finally {
  stopping = true;
  child.kill();
  await browser.close();
}
