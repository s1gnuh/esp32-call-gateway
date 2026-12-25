// Installs the firmware over the same USB port, using Espressif's esptool-js.
import { ESPLoader, Transport } from 'esptool-js';

const HOLD_BOOT = 'Hãy nhấn giữ nút BOOT (hoặc IO0) trên ESP32 và tiếp tục giữ. App đang tự thử lại…';
const NO_BOOTLOADER = 'ESP32 không vào được chế độ nạp. Bấm "Nạp bản mới nhất" lần nữa và nhấn giữ nút BOOT cho đến khi thanh tiến trình chạy.';
const WAIT_FOR_BOOT = 90_000;

// Fetches the newest published firmware, never a cached one.
export async function loadFirmware() {
  const now = Date.now();
  const get = async (path) => {
    const res = await fetch(`firmware/${path}?t=${now}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`firmware/${path}: HTTP ${res.status}`);
    return res;
  };
  const { version, parts } = await (await get('manifest.json')).json();
  const images = parts.map(async ({ path, address }) => ({
    address,
    data: new Uint8Array(await (await get(path)).arrayBuffer()),
  }));
  return { version, parts: await Promise.all(images) };
}

// Many boards cannot enter the bootloader by themselves. The reset line still works,
// so keep resetting: it succeeds as soon as the user holds BOOT.
async function connect(port, safe, onStep, onLog) {
  const deadline = Date.now() + WAIT_FOR_BOOT;
  const hint = setTimeout(() => onStep(HOLD_BOOT), 4000);
  try {
    for (;;) {
      const transport = new Transport(port, false);
      const loader = new ESPLoader({
        transport,
        baudrate: safe ? 115200 : 460800,
        debugLogging: true, // records why a connection failed, such as the wrong boot mode
        terminal: { clean() {}, write: onLog, writeLine: onLog },
      });
      if (safe) loader.runStub = async () => loader.chip; // talk to the chip's own ROM only
      try {
        return { transport, loader, chip: await loader.main() };
      } catch (e) {
        await transport.disconnect().catch(() => {});
        if (!/^Failed to connect/.test(e.message)) throw e;
        onLog(e.message);
        if (Date.now() > deadline) throw final(NO_BOOTLOADER);
      }
    }
  } finally {
    clearTimeout(hint);
  }
}

// esptool-js expects its stub loader to do this. Same steps as esptool.py --no-stub.
async function prepareRomFlashing(loader) {
  const words = (...values) => new Uint8Array(Uint32Array.from(values).buffer);
  await loader.checkCommand('configure SPI flash pins', 0x0d, words(0, 0));
  await loader.checkCommand('set SPI params', 0x0b, words(0, 4 * 1024 * 1024, 0x10000, 0x1000, 0x100, 0xffff));
  loader.FLASH_WRITE_SIZE = 0x400;
}

export async function flash(port, firmware, ui) {
  try {
    return await write(port, firmware, false, ui);
  } catch (e) {
    if (e.final) throw e;
    // A poor cable or an unusual board: once more, slowly and with the ROM loader.
    ui.onLog(String(e));
    ui.onProgress(0);
    return write(port, firmware, true, ui);
  }
}

function final(message) {
  return Object.assign(new Error(message), { final: true });
}

async function write(port, { version, parts }, safe, { onStep, onProgress, onLog }) {
  onStep(safe ? 'Đang thử lại ở tốc độ chậm hơn…' : 'Đang kết nối với chip…');
  const { transport, loader, chip } = await connect(port, safe, onStep, onLog);
  try {
    // The S3, C3 and other variants have no Bluetooth Classic, which phone calls need.
    if (loader.chip.CHIP_NAME !== 'ESP32') {
      throw final(`Chip này là ${chip}. Cần ESP32 đời gốc, vì các dòng khác không có Bluetooth Classic.`);
    }
    if (safe) await prepareRomFlashing(loader);
    onStep(`Đang ghi firmware ${version} vào ${chip}. Bạn có thể thả nút BOOT.`);
    const total = parts.reduce((n, p) => n + p.data.length, 0);
    await loader.writeFlash({
      fileArray: parts,
      flashMode: 'keep',
      flashFreq: 'keep',
      flashSize: 'keep',
      eraseAll: false, // keeps the paired phone
      compress: true,
      reportProgress(file, written, size) {
        const before = parts.slice(0, file).reduce((n, p) => n + p.data.length, 0);
        onProgress((before + (written / size) * parts[file].data.length) / total);
      },
    });
    onStep('Đang khởi động lại ESP32…');
    await loader.after('hard_reset');
    return { chip, version };
  } finally {
    await transport.disconnect().catch(() => {});
  }
}
