// Builds dist/: the web app, the firmware file and the Windows helper.
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const here = new URL('.', import.meta.url).pathname;
const dist = here + 'dist';
const fw = here + '../firmware/';
await rm(dist, { recursive: true, force: true });
await mkdir(dist + '/app/firmware', { recursive: true });
await cp(here + 'static', dist + '/app', { recursive: true });
const app = process.env.APP_VERSION ?? JSON.parse(await readFile(here + 'package.json', 'utf8')).version;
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
// One file for the whole flash from address 0, for esptool. Gaps read as erased flash.
let image = Buffer.alloc(0);
for (const line of (await readFile(fw + 'build/flash_args', 'utf8')).split('\n').slice(1).filter(Boolean)) {
  const [address, file] = line.split(' ');
  const part = await readFile(fw + 'build/' + file);
  const end = Math.max(image.length, Number(address) + part.length);
  image = Buffer.concat([image, Buffer.alloc(end - image.length, 0xff)]);
  part.copy(image, Number(address));
}
const version = (await readFile(fw + 'CMakeLists.txt', 'utf8')).match(/PROJECT_VER "(.+?)"/)[1];
await writeFile(dist + '/app/firmware/esp32-call-gateway.bin', image);
await writeFile(dist + '/app/firmware/manifest.json', JSON.stringify({ version }));
await writeFile(dist + '/app/version.json', JSON.stringify({ version: app }));
