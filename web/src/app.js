import { Gateway, PORT_FILTERS, USB_CHIPS } from './gateway.js';
import { Headset } from './headset.js';
import { Recorder, RecordingStore } from './recordings.js';
import { flash, loadFirmware } from './flasher.js';
import { RATE, Upsampler, bytesToInt16, downsample2, int16ToBytes, peak } from './pcm.js';

const $ = (id) => document.getElementById(id);
const store = await new RecordingStore().open();
const gateway = new Gateway();
const headset = new Headset(onMic);

let status = null; // last report from the firmware
let busy = null; // 'connect', 'driver' or 'flash' while one of those runs
let noFirmware = false;
let usb = null; // what the local helper sees on USB; null when it is not running
let muted = false;
let recorder = null;
let manualRecord = null; // true or false once the user has pressed the record button in this call
let callStarted = 0;
let upsampler = new Upsampler();
let firmware = null; // the images that came with this app
const levels = { caller: 0, mic: 0 };

// On its own web site the app has no local helper: it updates by reloading.
const HOSTED = location.hostname !== 'localhost';
const HELPER_CLOSED = HOSTED ? 'Không tải được. Hãy kiểm tra kết nối mạng rồi thử lại.'
  : 'Cửa sổ Start.bat đã đóng. Hãy chạy lại Start.bat, giữ cửa sổ đó mở, rồi tải lại trang này.';

/* ---- small helpers ---- */

function show(id, visible) {
  $(id).hidden = !visible;
}

function alertUser(message) {
  $('alert').textContent = message;
  show('alert', Boolean(message));
}

function log(line) {
  const el = $('log');
  el.textContent = (el.textContent + line.replace(/\x1b\[[\d;]*m/g, '').trimEnd() + '\n').slice(-20000);
  el.scrollTop = el.scrollHeight;
}

function clock(seconds) {
  const s = Math.floor(seconds);
  const two = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h ? `${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

async function run(name, task) {
  if (busy) return;
  busy = name;
  alertUser('');
  render();
  try {
    await task();
  } catch (e) {
    if (e.name !== 'NotFoundError') { // the user closed the port chooser
      log(String(e.stack ?? e));
      alertUser(e.message);
    }
  } finally {
    busy = null;
    render();
  }
}

/* ---- connecting ---- */

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function openGateway(port) {
  status = null;
  noFirmware = false;
  try {
    await gateway.open(port);
  } catch {
    throw new Error('Không mở được cổng USB. Hãy đóng phần mềm khác đang dùng ESP32 (Arduino IDE, PlatformIO) rồi thử lại.');
  }
  render();
  for (let i = 0; i < 50 && !status && gateway.port; i++) await pause(100);
  noFirmware = !status;
  if (status) await startHeadset();
}

async function startHeadset() {
  if (headset.running) return;
  try {
    await headset.start({ micId: $('mic').value, speakerId: $('speaker').value });
  } catch (e) {
    log(String(e));
    alertUser('Chưa dùng được tai nghe. Hãy cho phép trang này dùng micro và kiểm tra tai nghe đã cắm. Cuộc gọi vẫn được ghi, nhưng chỉ có tiếng của đầu dây bên kia.');
  }
  await listDevices();
}

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  for (const [id, kind] of [['speaker', 'audiooutput'], ['mic', 'audioinput']]) {
    const wanted = localStorage.getItem(id) ?? '';
    const options = devices
      .filter((d) => d.kind === kind && d.deviceId && !['default', 'communications'].includes(d.deviceId))
      .map((d) => new Option(d.label || 'Thiết bị âm thanh', d.deviceId));
    $(id).replaceChildren(new Option('Mặc định của Windows', ''), ...options);
    $(id).value = options.some((o) => o.value === wanted) ? wanted : '';
  }
}

async function autoConnect() {
  if (gateway.port || busy) return;
  const known = (await navigator.serial.getPorts()).filter((p) => p.getInfo().usbVendorId in USB_CHIPS);
  if (known.length === 1) await run('connect', () => openGateway(known[0]));
}

/* ---- local helper (Windows driver) ---- */

async function checkUsb() {
  if (HOSTED || gateway.port || busy) return;
  try {
    const res = await fetch('api/usb');
    usb = res.ok ? (await res.json()).devices : null;
  } catch {
    usb = null;
  }
  render();
}

async function installDriver() {
  const res = await fetch('api/driver', { method: 'POST', headers: { 'X-Gateway': '1' } }).catch(() => {
    throw new Error(HELPER_CLOSED);
  });
  const { result } = await res.json();
  if (result === 'ok') return;
  if (result === 'declined') throw new Error('Chưa cài driver vì Windows chưa được cấp quyền. Bấm "Cài driver" lần nữa rồi chọn Yes.');
  log(`driver: ${result}`);
  throw new Error('Chưa cài tự động được. Trong cửa sổ Windows Update vừa mở, mục Driver updates, hãy tích "Silicon Laboratories Inc. - Ports" rồi bấm Download & install.');
}

/* ---- updates ---- */

// Load a newly published version by itself, but only when nothing is going on.
async function followSite() {
  const latest = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
  const idle = !busy && !recorder && !$('number').value && !document.querySelector('audio')
    && !status?.call && !status?.setup && !status?.rate && !status?.scanning && !status?.linking;
  // One attempt per version, in case an old copy is still being served.
  if (latest && latest.version !== APP_VERSION && idle && sessionStorage.getItem('updated-to') !== latest.version) {
    sessionStorage.setItem('updated-to', latest.version);
    location.reload();
  }
}

async function checkUpdate() {
  if (busy || status?.call || status?.setup || status?.rate) return show('update', false);
  const found = await fetch('api/update').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!found || busy) return;
  $('version').textContent = `Phiên bản ${found.current}`;
  $('update-text').textContent = `Đã có bản ${found.available} trong thư mục Tải xuống.`;
  show('update', found.available);
}

async function installUpdate() {
  $('update-text').textContent = 'Đang cập nhật…';
  $('update-now').disabled = true;
  try {
    const res = await fetch('api/update', { method: 'POST', headers: { 'X-Gateway': '1' } }).catch(() => {
      throw new Error(HELPER_CLOSED);
    });
    if (!(await res.json()).ok) throw new Error('Chưa cập nhật được. App vẫn dùng bản hiện tại. Hãy tải lại file zip rồi thử lần nữa.');
    await gateway.close();
    // The server restarts with the new files; reload as soon as it answers.
    for (let i = 0; i < 60; i++) {
      await pause(500);
      if (await fetch('version.json').then((r) => r.ok, () => false)) return location.reload();
    }
    throw new Error('Đã cập nhật nhưng app chưa khởi động lại. Hãy chạy lại Start.bat.');
  } finally {
    $('update-now').disabled = false;
    show('update', false);
  }
}

/* ---- phones nearby ---- */

const PHONE = 2; // Bluetooth major device class
const phones = new Map(); // address -> what the scan found so far
let phonesShown = '';
let scanned = false; // a scan has been started since the page connected
let picked = null; // the phone we asked to pair

function onDevice(found) {
  const known = phones.get(found.address) ?? {};
  phones.set(found.address, {
    address: found.address,
    major: found.major ?? known.major,
    rssi: found.rssi ?? known.rssi,
    name: found.name || known.name || '',
  });
  renderPhones();
}

function renderPhones() {
  const list = [...phones.values()].filter((p) => p.major === PHONE).sort((a, b) => (b.rssi ?? -99) - (a.rssi ?? -99));
  // Rebuild only on a change: replacing a button in the middle of a click loses the click.
  const state = JSON.stringify([list, picked, status?.linking]);
  if (state === phonesShown) return list.length;
  phonesShown = state;
  $('phones').replaceChildren(...list.map((p) => {
    const row = document.createElement('li');
    const button = document.createElement('button');
    const signal = document.createElement('span');
    signal.textContent = p.address === picked && status?.linking ? 'Đang chờ trả lời…'
      : p.rssi > -60 ? 'Rất gần' : p.rssi > -75 ? 'Gần' : 'Ở xa';
    button.append(p.name || 'Điện thoại chưa rõ tên', signal);
    button.disabled = Boolean(status?.linking);
    button.addEventListener('click', () => pickPhone(p));
    row.append(button);
    return row;
  }));
  return list.length;
}

function pickPhone(phone) {
  alertUser('');
  picked = phone.address;
  if (phone.name) localStorage.setItem(`phone-${phone.address}`, phone.name);
  gateway.command(`connect ${phone.address}`);
}

function phoneName() {
  return localStorage.getItem(`phone-${status.phone}`) || 'Điện thoại';
}

/* ---- audio ---- */

function onCaller({ rate, bytes }) {
  let samples = bytesToInt16(bytes);
  if (rate === 8000) samples = upsampler.process(samples);
  levels.caller = Math.max(levels.caller, peak(samples));
  recorder?.addCaller(samples);
  headset.play(samples);
}

function onMic(samples) {
  if (!status?.rate) return;
  if (muted) samples = new Int16Array(samples.length);
  levels.mic = Math.max(levels.mic, peak(samples));
  recorder?.addMic(samples);
  gateway.sendMic(status.rate, int16ToBytes(status.rate === 8000 ? downsample2(samples) : samples));
}

/* ---- recording ---- */

function updateRecording() {
  const canRecord = Boolean(status?.rate);
  const wanted = manualRecord ?? (Boolean(status?.call) && $('auto').checked);
  if (canRecord && wanted && !recorder) {
    recorder = new Recorder(store, { number: status.number, direction: callDirection }, (e) => {
      log(String(e));
      alertUser('Không lưu được bản ghi. Có thể ổ đĩa đã đầy.');
    });
  } else if (recorder && !(canRecord && wanted)) {
    const done = recorder;
    recorder = null;
    done.finish().then(renderRecordings);
  }
  if (recorder && status.number && !recorder.call.number) recorder.call.number = status.number;
}

let callDirection = '';

function onStatus(next) {
  const before = status;
  status = next;
  noFirmware = false;
  if (next.setup === 1) callDirection = 'in';
  if (next.setup > 1) callDirection = 'out';
  if (next.call && !before?.call) callStarted = Date.now();
  if (next.rate !== before?.rate) upsampler = new Upsampler();
  if (!next.call && !next.setup) {
    manualRecord = null;
    muted = false;
    callDirection = '';
  }
  if (before?.linking && !next.linking && !next.connected && picked) {
    alertUser('Chưa ghép được. Hãy để màn hình Cài đặt > Bluetooth mở trên điện thoại, bấm lại vào máy đó rồi chọn Ghép đôi trên điện thoại.');
  }
  if (next.connected && !before?.connected) {
    picked = null;
    phones.clear();
  }
  updateRecording();
  render();
}

async function renderRecordings() {
  const calls = await store.list();
  show('empty', !calls.length);
  $('recordings').replaceChildren(...calls.map(recordingRow));
}

function recordingRow(call) {
  const row = document.createElement('li');
  const who = document.createElement('div');
  who.className = 'who';
  const when = new Date(call.id);
  const kind = { in: 'Gọi đến', out: 'Gọi đi' }[call.direction];
  const detail = document.createElement('span');
  detail.textContent = [kind, when.toLocaleString('vi-VN'), clock(call.frames / RATE)].filter(Boolean).join(' · ');
  who.append(call.number || 'Không rõ số', detail);

  const actions = document.createElement('div');
  actions.className = 'actions';
  const button = (label, onClick) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.addEventListener('click', () => onClick(b));
    actions.append(b);
    return b;
  };
  button('Nghe lại', async (b) => {
    b.disabled = true;
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.src = URL.createObjectURL(await store.wav(call));
    row.append(audio);
    audio.play().catch(() => {});
  });
  button('Tải về', async () => {
    const link = document.createElement('a');
    const stamp = new Date(call.id - when.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    link.href = URL.createObjectURL(await store.wav(call));
    link.download = `cuoc-goi-${stamp}${call.number ? '-' + call.number.replace(/[^\d+]/g, '') : ''}.wav`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  });
  button('Xóa', async (b) => {
    if (b.dataset.sure) {
      await store.remove(call.id);
      return renderRecordings();
    }
    b.dataset.sure = '1';
    b.textContent = 'Bấm lần nữa để xóa';
    setTimeout(() => {
      delete b.dataset.sure;
      b.textContent = 'Xóa';
    }, 4000);
  }).classList.add('quiet');
  row.append(who, actions);
  return row;
}

/* ---- rendering ---- */

function render() {
  const open = Boolean(gateway.port) || busy === 'flash';
  const ready = Boolean(open && status);
  const phone = Boolean(ready && status.connected);
  const inCall = Boolean(phone && (status.call || status.setup));

  // Call panel
  const title = !phone ? 'Chưa có cuộc gọi'
    : status.call ? status.number || 'Đang trong cuộc gọi'
    : status.setup === 1 ? `${status.number || 'Số ẩn'} đang gọi đến`
    : status.setup ? `Đang gọi ${status.number}`
    : 'Sẵn sàng';
  const sub = !phone ? (ready ? 'Đang chờ điện thoại kết nối.' : 'Hoàn tất ba bước bên dưới để bắt đầu.')
    : status.rate ? 'Âm thanh cuộc gọi đang đi qua máy tính này.'
    : status.call ? 'Âm thanh đang ở trên iPhone.'
    : status.setup ? ''
    : 'Bấm số để gọi, hoặc gọi và nhận trên điện thoại như bình thường.';
  $('call-title').textContent = title;
  $('call-sub').textContent = sub;
  $('summary').textContent = phone ? 'Điện thoại đã kết nối qua ESP32.' : ready ? 'ESP32 đã sẵn sàng.' : open ? 'Đã mở cổng USB.' : 'Chưa kết nối ESP32.';
  show('answer', phone && status.setup === 1);
  show('hangup', inCall);
  show('take-audio', phone && status.call && !status.rate);
  show('mute', inCall && status.rate);
  $('mute').setAttribute('aria-pressed', muted);
  $('mute').textContent = muted ? 'Bật micro' : 'Tắt micro';
  show('record', phone && status.rate);
  $('record').textContent = recorder ? 'Dừng ghi' : 'Ghi âm';
  show('dial', phone && (!inCall || status.call)); // during a call the keys send tones
  show('number-row', !inCall);
  show('call', !inCall);
  show('rec', recorder);

  // Step 1: USB and driver
  const missing = usb?.find((d) => !d.driver);
  $('step-usb').classList.toggle('done', open);
  $('usb-text').textContent = open ? `Đã kết nối qua ${USB_CHIPS[gateway.port?.getInfo().usbVendorId] ?? 'USB'}.`
    : busy === 'driver' ? 'Đang cài driver từ Windows Update, có thể mất vài phút. Khi Windows hỏi quyền cho Windows PowerShell, hãy bấm Yes.'
    : busy === 'connect' ? 'Đang kết nối…'
    : missing?.canInstall ? `Windows thấy ${missing.name} nhưng chưa có driver.`
    : missing ? `Windows thấy ${missing.name} nhưng chưa có driver. Tải driver CH340 tại wch-ic.com rồi cài thủ công.`
    : usb && !usb.length ? 'Chưa thấy ESP32. Hãy cắm bằng cáp USB có truyền dữ liệu.'
    : usb ? `Đã thấy ${usb[0].name}. Bấm "Chọn cổng USB" rồi chọn đúng cổng này.`
    : 'Cắm ESP32 bằng cáp USB có truyền dữ liệu, rồi chọn cổng của nó. Nếu danh sách trống, cài driver CP210x trong Windows Update > Advanced options > Optional updates.';
  show('install-driver', !open && missing?.canInstall);
  show('connect', !open);

  // Step 2: firmware
  const outdated = ready && firmware && status.fw !== firmware.version;
  $('step-firmware').classList.toggle('done', ready && !outdated);
  if (busy !== 'flash') {
    $('firmware-text').textContent = outdated ? `Đang chạy bản ${status.fw}, đã có bản ${firmware.version}.`
      : ready ? `Đang chạy bản ${status.fw}.`
      : noFirmware ? 'ESP32 chưa có firmware này. Bấm "Cài firmware", mất khoảng một phút.'
      : open ? 'Đang kiểm tra…' : 'Web app sẽ kiểm tra sau khi kết nối USB. Việc cài sẽ thay chương trình đang có trên ESP32.';
  }
  $('flash').textContent = ready && !outdated ? 'Cài lại' : 'Cài firmware';
  $('flash').disabled = Boolean(busy) || inCall;
  show('flash', open);

  // Step 3: phone
  const canScan = ready && status.scanning !== undefined; // firmware 0.2.0 and later
  const found = canScan && !phone ? renderPhones() : 0;
  show('phones', found);
  show('pair-code', canScan && !phone && status.code >= 0);
  if (canScan && status.code >= 0) $('pair-code').textContent = String(status.code).padStart(6, '0');
  show('scan', canScan && !inCall && !status.linking);
  $('scan').disabled = Boolean(status?.scanning);
  $('scan').textContent = status?.scanning ? 'Đang tìm…' : phone ? 'Đổi điện thoại' : scanned ? 'Tìm lại' : 'Tìm điện thoại';
  $('step-phone').classList.toggle('done', phone);
  $('phone-text').textContent = !ready ? 'Làm sau khi ESP32 đã có firmware.'
    : phone ? `${phoneName()} đã kết nối.${status.battery >= 0 ? ` Pin khoảng ${status.battery * 20}%.` : ''}`
    : status.linking ? (status.code >= 0 ? 'Trên điện thoại, kiểm tra đúng mã này rồi bấm Ghép đôi:' : `Đang gửi yêu cầu ghép đôi tới ${phoneName()}…`)
    : status.scanning ? 'Đang tìm… Trên iPhone, mở Cài đặt > Bluetooth và để nguyên màn hình đó.'
    : found ? 'Bấm vào điện thoại muốn ghép.'
    : scanned ? 'Không thấy điện thoại nào. iPhone chỉ hiện ra khi màn hình Cài đặt > Bluetooth đang mở.'
    : canScan ? 'Trên iPhone, mở Cài đặt > Bluetooth và để nguyên màn hình đó, rồi bấm "Tìm điện thoại".'
    : status.pairing ? 'Trên iPhone, mở Cài đặt > Bluetooth rồi chọn "ESP32 Call Gateway".'
    : 'Đang tìm lại điện thoại đã ghép. Hãy bật Bluetooth trên điện thoại.';
  show('pair', ready && !phone && !status.pairing && !status.linking);
  show('forget', ready && status.bonded > 0);

  const nextButton = !open ? (missing?.canInstall ? 'install-driver' : 'connect') : !ready || outdated ? 'flash' : phone ? '' : canScan ? 'scan' : 'pair';
  for (const id of ['install-driver', 'connect', 'flash', 'pair', 'scan']) $(id).classList.toggle('primary', id === nextButton);
  $('install-driver').disabled = $('connect').disabled = Boolean(busy);

  if (ready && gateway.parser) {
    $('stats').textContent = `Gói âm thanh mất: ${gateway.lostAudio} · lỗi truyền: ${gateway.parser.crcErrors + status.crc} · ESP32 bỏ: ${status.dropped} · micro hụt: ${status.underruns}`;
  }
}

/* ---- events ---- */

gateway.addEventListener('status', (e) => onStatus(e.detail));
gateway.addEventListener('audio', (e) => onCaller(e.detail));
gateway.addEventListener('device', (e) => onDevice(e.detail));
gateway.addEventListener('log', (e) => log(e.detail));
gateway.addEventListener('lost', () => {
  status = null;
  updateRecording(); // saves the call so far
  render();
  if (busy !== 'flash') alertUser('Mất kết nối USB với ESP32. Hãy kiểm tra cáp.');
});

$('connect').addEventListener('click', () =>
  run('connect', async () => openGateway(await navigator.serial.requestPort({ filters: PORT_FILTERS }))));

$('install-driver').addEventListener('click', () => run('driver', installDriver).then(checkUsb));

$('flash').addEventListener('click', () => run('flash', async () => {
  firmware ??= await loadFirmware().catch(() => {
    throw new Error(HELPER_CLOSED);
  });
  const port = gateway.port;
  await gateway.close();
  status = null;
  show('flash-progress', true);
  $('flash-progress').value = 0;
  try {
    await flash(port, firmware, {
      onStep: (text) => ($('firmware-text').textContent = text),
      onProgress: (p) => ($('flash-progress').value = p),
      onLog: log,
    });
  } catch (e) {
    alertUser(e.message);
    await openGateway(port).catch(() => {}); // ready for another try
    throw e;
  } finally {
    show('flash-progress', false);
  }
  await openGateway(port);
  if (noFirmware) throw new Error('Đã ghi firmware nhưng ESP32 chưa phản hồi. Hãy bấm nút EN/RST trên board, hoặc rút cáp ra cắm lại.');
}));

$('update-now').addEventListener('click', () => run('update', installUpdate));
$('answer').addEventListener('click', () => gateway.command('answer'));
$('hangup').addEventListener('click', () => gateway.command('hangup'));
$('take-audio').addEventListener('click', () => gateway.command('audio on'));
$('scan').addEventListener('click', () => {
  phones.clear();
  picked = null;
  scanned = true;
  alertUser('');
  gateway.command('scan');
});
$('pair').addEventListener('click', () => gateway.command('pair'));
$('forget').addEventListener('click', () => {
  gateway.command('forget');
  alertUser('ESP32 đã quên các máy đã ghép. Trên iPhone, cũng hãy vào Cài đặt > Bluetooth và chọn "Quên thiết bị này" trước khi ghép lại.');
});
$('mute').addEventListener('click', () => {
  muted = !muted;
  render();
});
$('record').addEventListener('click', () => {
  manualRecord = !recorder;
  updateRecording();
  render();
});
$('auto').addEventListener('change', () => {
  localStorage.setItem('auto', $('auto').checked ? '1' : '0');
  updateRecording();
  render();
});
$('dial').addEventListener('submit', (e) => {
  e.preventDefault();
  const number = $('number').value.replace(/[^\d+*#]/g, '');
  if (number) {
    localStorage.setItem('last-number', number);
    $('number').value = '';
    gateway.command(`dial ${number}`);
  } else {
    $('number').value = localStorage.getItem('last-number') ?? ''; // press again to redial
  }
});
$('erase').addEventListener('click', () => ($('number').value = $('number').value.slice(0, -1)));

const LETTERS = { 2: 'ABC', 3: 'DEF', 4: 'GHI', 5: 'JKL', 6: 'MNO', 7: 'PQRS', 8: 'TUV', 9: 'WXYZ', 0: '+' };
for (const key of '123456789*0#') {
  const b = document.createElement('button');
  const small = document.createElement('small');
  small.textContent = LETTERS[key] ?? '';
  b.type = 'button';
  b.append(key, small);
  b.addEventListener('click', () => {
    if (status?.call) gateway.command(`dtmf ${key}`);
    else $('number').value += key;
  });
  if (key === '0') holdForPlus(b);
  $('keypad').append(b);
}

// Holding 0 turns it into "+", as on a phone.
function holdForPlus(button) {
  let timer;
  let held = false;
  button.addEventListener('pointerdown', () => {
    held = false;
    timer = setTimeout(() => {
      if (status?.call) return;
      held = true;
      $('number').value += '+';
    }, 500);
  });
  for (const end of ['pointerup', 'pointerleave', 'pointercancel']) button.addEventListener(end, () => clearTimeout(timer));
  button.addEventListener('click', (e) => held && e.stopImmediatePropagation(), { capture: true });
}
for (const id of ['mic', 'speaker']) {
  $(id).addEventListener('change', async () => {
    localStorage.setItem(id, $(id).value);
    if (headset.running) {
      await headset.stop();
      await startHeadset();
    }
  });
}

setInterval(() => {
  $('meter-caller').value = levels.caller;
  $('meter-mic').value = levels.mic;
  levels.caller *= 0.6;
  levels.mic *= 0.6;
  if (recorder) $('rec-time').textContent = clock(recorder.seconds);
  if (status?.call) $('call-title').textContent = `${status.number || 'Cuộc gọi'} · ${clock((Date.now() - callStarted) / 1000)}`;
}, 100);

window.addEventListener('beforeunload', (e) => {
  if (recorder) e.preventDefault(); // ask before closing the page during a recording
});

/* ---- start ---- */

$('auto').checked = localStorage.getItem('auto') !== '0';
await renderRecordings();
$('version').textContent = `Phiên bản ${APP_VERSION}`;
if (HOSTED) {
  setInterval(followSite, 60000);
  addEventListener('focus', followSite);
} else {
  setTimeout(checkUpdate, 1000);
  setInterval(checkUpdate, 10000);
}
if (!navigator.serial) {
  alertUser('Trình duyệt này không hỗ trợ kết nối USB. Hãy mở trang bằng Chrome hoặc Edge trên máy tính.');
  $('connect').disabled = true;
  $('summary').textContent = 'Không dùng được trên trình duyệt này.';
} else {
  navigator.storage?.persist?.();
  firmware = await loadFirmware().catch((e) => (log(String(e)), null));
  await listDevices();
  navigator.mediaDevices.addEventListener('devicechange', listDevices);
  navigator.serial.addEventListener('connect', autoConnect);
  await checkUsb();
  await autoConnect();
  setInterval(checkUsb, 3000);
  render();
}
