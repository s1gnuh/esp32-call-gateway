// Builds dist/: the web app, the firmware images and the Windows helper.
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const here = new URL('.', import.meta.url).pathname;
const dist = here + 'dist';
const fw = here + '../firmware/';
await rm(dist, { recursive: true, force: true });
await mkdir(dist + '/app/firmware', { recursive: true });
await cp(here + 'static', dist + '/app', { recursive: true });
const rnnoise = here + 'node_modules/@jitsi/rnnoise-wasm/';
await cp(rnnoise + 'LICENSE', dist + '/app/rnnoise-wasm-LICENSE.txt');
// Every deployment needs its own version: open pages reload when it changes.
const app = process.env.APP_VERSION ?? process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? JSON.parse(await readFile(here + 'package.json', 'utf8')).version;
// A new version gets new addresses, so browsers never mix old and new files.
const page = await readFile(here + 'static/index.html', 'utf8');
await writeFile(dist + '/app/index.html', page.replace(/"(app\.js|style\.css)"/g, `"$1?v=${app}"`));
await cp(here + '../windows', dist, { recursive: true });
await build({
  entryPoints: [here + 'src/app.js', here + 'src/worklets.js'],
  outdir: dist + '/app',
  bundle: true,
  format: 'esm',
  target: 'chrome120',
  legalComments: 'linked',
  define: { APP_VERSION: JSON.stringify(app) },
});
// Vercel cannot build the firmware. Its site passes on the files from GitHub Pages (vercel.json).
if (!process.env.VERCEL) {
  const parts = [];
  for (const line of (await readFile(fw + 'build/flash_args', 'utf8')).split('\n').slice(1).filter(Boolean)) {
    const [address, file] = line.split(' ');
    const path = file.split('/').pop();
    await cp(fw + 'build/' + file, `${dist}/app/firmware/${path}`);
    parts.push({ path, address: Number(address) });
  }
  const version = (await readFile(fw + 'CMakeLists.txt', 'utf8')).match(/PROJECT_VER "(.+?)"/)[1];
  await writeFile(dist + '/app/firmware/manifest.json', JSON.stringify({ version, parts }, null, 2));
}
await writeFile(dist + '/app/version.json', JSON.stringify({ version: app }));
