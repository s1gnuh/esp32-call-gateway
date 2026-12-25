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
let keypadOpen = false; // during a call
let upsampler = new Upsampler();
let firmware = null; // the images that came with this app
const levels = { caller: 0, mic: 0 };
const TITLE = document.title;
let callNote = '';

// On its own web site the app has no local helper: it updates by reloading.
const HOSTED = location.hostname !== 'localhost';
const HELPER_CLOSED = HOSTED ? 'Không tải được. Hãy kiểm tra kết nối mạng rồi thử lại.'
  : 'Cửa sổ Start.bat đã đóng. Hãy chạy lại Start.bat, giữ cửa sổ đó mở, rồi tải lại trang này.';

/* ---- small helpers ---- */

function show(id, visible) {
  $(id).hidden = !visible;
}

let noticeTimer;

// A notice is not a problem, so it looks calmer and leaves by itself.
function alertUser(message, notice = false) {
  clearTimeout(noticeTimer);
  if (notice) noticeTimer = setTimeout(alertUser, 20000, '');
  $('alert').classList.toggle('notice', notice);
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

// For actions that cannot be undone: the button asks for a second press.
function askTwice(button, action) {
  const label = button.textContent;
  let sure = false;
  button.addEventListener('click', () => {
    if (sure) return action();
    sure = true;
    button.textContent = `Bấm lần nữa để ${label.toLowerCase()}`;
    setTimeout(() => {
      sure = false;
      button.textContent = label;
    }, 4000);
  });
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
  bondsNamed = '';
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
    && !status?.call && !status?.setup && !status?.rate && !status?.linking;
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

/* ---- phones ---- */

const PHONE = 2; // Bluetooth major device class
const SCAN_PAUSE = 10000; // between scans, so that a known phone can reconnect
const nearby = new Map(); // address -> what the scans found so far
let phonesShown = '';
let bondsNamed = ''; // the paired phones whose names have been asked for
let scanCount = 0;
let scanEnded = 0;
let picked = null; // the phone we asked to connect

function onDevice(found) {
  const known = nearby.get(found.address) ?? {};
  nearby.set(found.address, {
    major: found.major ?? known.major,
    rssi: found.rssi ?? known.rssi,
    name: found.name || known.name || '',
    seen: scanCount,
  });
  if (found.name && status?.bonds?.includes(found.address)) saveName(found.address, found.name);
  render();
}

function saveName(address, name) {
  localStorage.setItem(`phone-${address}`, name);
}

function phoneName(address) {
  return nearby.get(address)?.name || localStorage.getItem(`phone-${address}`) || '';
}

function distance(rssi) {
  return !rssi ? '' : rssi > -60 ? 'Rất gần' : rssi > -75 ? 'Gần' : 'Ở xa';
}

function startScan() {
  scanCount++;
  scanEnded = Date.now(); // until the board reports the real end
  gateway.command('scan');
}

// While no phone is connected, keep the list up to date without being asked.
function scanWhenIdle() {
  if (gateway.port && !busy && status?.bonds && !status.connected && !status.linking && !status.scanning
    && !document.hidden && Date.now() - scanEnded > SCAN_PAUSE) startScan();
}

function phoneList() {
  const { bonds, connected, linking, phone } = status;
  const rows = bonds.map((address) => ({ address, bonded: true, rssi: nearby.get(address)?.rssi }));
  for (const [address, p] of nearby) {
    if (p.major === PHONE && !bonds.includes(address)) rows.push({ address, bonded: false, rssi: p.rssi });
  }
  return rows.map((p) => {
    const active = connected && !linking && p.address === phone;
    const state = active ? 'Đang dùng'
      : linking && p.address === phone ? (p.bonded ? 'Đang chuyển…' : 'Đang chờ trả lời…')
      : [p.bonded && 'Đã ghép', distance(p.rssi)].filter(Boolean).join(' · ');
    return { address: p.address, bonded: p.bonded, active, name: phoneName(p.address) || 'Điện thoại chưa rõ tên', state };
  });
}

function renderPhones(locked) {
  const list = phoneList();
  // Rebuild only on a change: replacing a button in the middle of a click loses the click.
  const shown = JSON.stringify([list, locked]);
  if (shown === phonesShown) return list.length;
  phonesShown = shown;
  $('phones').replaceChildren(...list.map((p) => {
    const row = document.createElement('li');
    const button = document.createElement('button');
    const state = document.createElement('span');
    state.textContent = p.state;
    button.className = 'phone';
    button.append(p.name, state);
    button.disabled = locked;
    if (p.active) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => !p.active && pickPhone(p.address));
    row.append(button);
    if (p.bonded) {
      const forget = document.createElement('button');
      forget.className = 'quiet';
      forget.textContent = 'Quên';
      forget.setAttribute('aria-label', `Quên ${p.name}`);
      forget.disabled = locked;
      askTwice(forget, () => forgetPhone(p));
      row.append(forget);
    }
    return row;
  }));
  return list.length;
}

function pickPhone(address) {
  alertUser('');
  picked = address;
  const name = phoneName(address);
  if (name) saveName(address, name);
  gateway.command(`connect ${address}`);
}

function forgetPhone(p) {
  localStorage.removeItem(`phone-${p.address}`);
  nearby.delete(p.address);
  gateway.command(`forget ${p.address}`);
  alertUser(`ESP32 đã quên ${p.name}. Muốn ghép lại máy này, trước hết hãy vào Cài đặt > Bluetooth trên máy đó, chọn "ESP32 Call Gateway" rồi "Quên thiết bị này".`, true);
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
    keypadOpen = false;
    $('sent').value = '';
  }
  const bonds = next.bonds?.join() ?? '';
  if (bonds !== bondsNamed) {
    bondsNamed = bonds;
    if (bonds) gateway.command('phones');
  }
  if (before?.scanning && !next.scanning) {
    scanEnded = Date.now();
    for (const [address, p] of nearby) if (p.seen < scanCount) nearby.delete(address); // gone since the last scan
  }
  if (before?.linking && !next.linking && picked) {
    if (!(next.connected && next.phone === picked)) {
      const name = phoneName(picked) || 'điện thoại';
      alertUser(next.bonds?.includes(picked)
        ? `Chưa kết nối được với ${name}. Hãy bật Bluetooth trên máy đó và để máy ở gần ESP32, rồi bấm lại.`
        : 'Chưa ghép được. Hãy để màn hình Cài đặt > Bluetooth mở trên điện thoại, bấm lại vào máy đó rồi chọn Ghép đôi trên điện thoại.');
    }
    picked = null;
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
  const remove = document.createElement('button');
  remove.className = 'quiet';
  remove.textContent = 'Xóa';
  askTwice(remove, async () => {
    await store.remove(call.id);
    renderRecordings();
  });
  actions.append(remove);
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
  const ringing = Boolean(phone && status.setup === 1);
  const name = ready ? phoneName(status.phone) || 'Điện thoại' : '';
  const who = status?.number || (callDirection === 'out' ? 'Cuộc gọi đi' : 'Số ẩn');
  $('call-panel').classList.toggle('live', inCall);
  $('call-panel').classList.toggle('empty', !phone);
  $('call-title').textContent = inCall ? who : phone ? name : 'Chưa có điện thoại';
  callNote = status?.rate ? '' : ' · âm thanh ở trên iPhone';
  if (!(inCall && status.call)) {
    $('call-sub').textContent = ringing ? 'Cuộc gọi đến' : inCall ? 'Đang gọi…' : phone ? 'Sẵn sàng gọi'
      : ready ? 'Chọn điện thoại trong danh sách để bắt đầu gọi.' : 'Kết nối ESP32 để bắt đầu.';
  }
  document.title = ringing ? `${who} đang gọi đến` : TITLE;
  $('summary').textContent = phone ? 'Điện thoại đã kết nối qua ESP32.' : ready ? 'ESP32 đã sẵn sàng.' : open ? 'Đã mở cổng USB.' : 'Chưa kết nối ESP32.';
  show('answer-row', inCall);
  show('answer', ringing);
  $('hangup-text').textContent = ringing ? 'Từ chối' : 'Kết thúc';
  show('tools', inCall && !ringing && !keypadOpen);
  show('keys-hide', keypadOpen);
  for (const [id, on, usable] of [['mute', muted, status?.rate], ['record', recorder, status?.rate]]) {
    $(id).setAttribute('aria-pressed', Boolean(on));
    $(id).disabled = !usable;
  }
  $('keys').disabled = !status?.call;
  show('take-audio', !status?.rate);
  show('give-audio', status?.rate);
  $('take-audio').disabled = !status?.call;
  show('wave-box', inCall && status.rate && !keypadOpen);
  show('dial', phone && (!inCall || keypadOpen));
  show('number', !inCall);
  show('sent', inCall);
  show('call-row', !inCall);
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

  // Step 2: firmware. Installed once per board, so the step shows only when the board needs it.
  const canPick = Boolean(ready && status.bonds); // firmware 0.3.0 and later
  const needsFirmware = noFirmware || (ready && !canPick);
  const flashing = busy === 'flash';
  $('step-firmware').classList.toggle('done', canPick);
  if (!flashing) {
    $('firmware-text').textContent = canPick ? `Đang chạy bản ${status.fw}.`
      : ready ? `Bản ${status.fw} trên ESP32 chưa có danh sách điện thoại. Hãy cài bản ${firmware?.version ?? 'mới'}, chỉ cần làm một lần.`
      : noFirmware ? 'ESP32 chưa có firmware này. Bấm "Cài firmware", mất khoảng một phút và chỉ cần làm một lần. Việc cài sẽ thay chương trình đang có trên ESP32.'
      : 'Đang kiểm tra…';
  }
  $('flash').disabled = Boolean(busy) || inCall;
  show('step-firmware', open && (needsFirmware || flashing));
  show('setup', !canPick || flashing);
  show('reflash-row', canPick);
  if (canPick) {
    const newer = firmware && status.fw !== firmware.version;
    $('firmware-version').textContent = `Firmware ${status.fw}${newer ? `, có bản ${firmware.version}` : ''}`;
    $('reflash').textContent = newer ? 'Cập nhật firmware' : 'Cài lại firmware';
    $('reflash').disabled = Boolean(busy) || inCall;
  }

  // Phones
  show('phone-panel', ready);
  const linking = Boolean(canPick && status.linking);
  const found = canPick ? renderPhones(linking || inCall || Boolean(status.rate)) : 0;
  const coded = Boolean(ready && status.code >= 0);
  show('phones', found);
  show('pair-code', coded);
  if (coded) $('pair-code').textContent = String(status.code).padStart(6, '0');
  show('scan', canPick && !inCall && !linking);
  $('scan').disabled = Boolean(status?.scanning);
  $('scan').textContent = status?.scanning ? 'Đang tìm…' : 'Tìm máy ở gần';
  if (ready) {
    $('phone-text').textContent = coded ? 'Trên điện thoại, kiểm tra đúng mã này rồi bấm Ghép đôi:'
      : linking ? (status.bonds.includes(status.phone) ? `Đang chuyển sang ${name}…` : `Đang gửi yêu cầu ghép đôi tới ${name}…`)
      : inCall && found > 1 ? 'Kết thúc cuộc gọi rồi mới chuyển máy được.'
      : phone ? `${name} đã kết nối.${status.battery >= 0 ? ` Pin khoảng ${status.battery * 20}%.` : ''}${found > 1 ? ' Bấm vào máy khác để chuyển.' : ''}`
      : !canPick ? 'Cài firmware mới ở trên để chọn điện thoại ngay tại đây.'
      : found ? 'Bấm vào máy muốn kết nối. Máy chưa ghép chỉ hiện khi đang mở Cài đặt > Bluetooth.'
      : 'Trên iPhone, mở Cài đặt > Bluetooth và để nguyên màn hình đó. Máy sẽ hiện ở đây sau vài giây.';
  }
  show('pair', canPick && !phone && !status.pairing && !linking);

  const nextButton = !open ? (missing?.canInstall ? 'install-driver' : 'connect') : needsFirmware ? 'flash' : '';
  for (const id of ['install-driver', 'connect', 'flash']) $(id).classList.toggle('primary', id === nextButton);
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

const installFirmware = () => run('flash', async () => {
  $('setup').scrollIntoView({ block: 'nearest' });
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
});
$('flash').addEventListener('click', installFirmware);
$('reflash').addEventListener('click', installFirmware);

$('update-now').addEventListener('click', () => run('update', installUpdate));
$('answer').addEventListener('click', () => gateway.command('answer'));
$('hangup').addEventListener('click', () => gateway.command('hangup'));
$('take-audio').addEventListener('click', () => gateway.command('audio on'));
$('give-audio').addEventListener('click', () => gateway.command('audio off'));
for (const id of ['keys', 'keys-hide']) {
  $(id).addEventListener('click', () => {
    keypadOpen = !keypadOpen;
    render();
    $(keypadOpen ? 'keys-hide' : 'keys').focus(); // the pressed button is gone now
  });
}
$('scan').addEventListener('click', () => {
  alertUser('');
  startScan();
});
$('pair').addEventListener('click', () => gateway.command('pair'));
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

/* ---- keypad ---- */

const LETTERS = { 2: 'ABC', 3: 'DEF', 4: 'GHI', 5: 'JKL', 6: 'MNO', 7: 'PQRS', 8: 'TUV', 9: 'WXYZ', 0: '+' };
const KEYS = '123456789*0#';
const TONES = [[697, 770, 852, 941], [1209, 1336, 1477]]; // DTMF rows and columns
const keyButtons = new Map();
let toneCtx = null;

function setNumber(number) {
  $('number').value = number;
  $('erase').classList.toggle('empty', !number);
}

function beep(key) {
  if (!toneCtx) {
    toneCtx = new AudioContext();
    const speaker = $('speaker').value;
    if (speaker) toneCtx.setSinkId(speaker).catch(() => {});
  }
  const at = KEYS.indexOf(key);
  const now = toneCtx.currentTime;
  const gain = new GainNode(toneCtx, { gain: 0.06 });
  gain.gain.setTargetAtTime(0, now + 0.1, 0.01); // a soft end, without a click
  gain.connect(toneCtx.destination);
  for (const frequency of [TONES[0][Math.floor(at / 3)], TONES[1][at % 3]]) {
    const tone = new OscillatorNode(toneCtx, { frequency });
    tone.connect(gain);
    tone.start(now);
    tone.stop(now + 0.2);
  }
}

function pressKey(key) {
  beep(key);
  if (status?.call) {
    gateway.command(`dtmf ${key}`);
    $('sent').value += key;
  } else {
    setNumber($('number').value + key);
  }
}

// A long press does something else than a click.
function onHold(button, action) {
  let timer;
  let held = false;
  button.addEventListener('pointerdown', () => {
    held = false;
    timer = setTimeout(() => (held = action() !== false), 500);
  });
  for (const end of ['pointerup', 'pointerleave', 'pointercancel']) button.addEventListener(end, () => clearTimeout(timer));
  button.addEventListener('click', (e) => held && e.stopImmediatePropagation(), { capture: true });
}

for (const key of KEYS) {
  const b = document.createElement('button');
  const small = document.createElement('small');
  small.textContent = LETTERS[key] ?? '';
  b.type = 'button';
  b.append(key, small);
  b.addEventListener('click', () => pressKey(key));
  keyButtons.set(key, b);
  $('keypad').append(b);
}
onHold(keyButtons.get('0'), () => {
  if (status?.call) return false;
  setNumber($('number').value + '+');
});
onHold($('erase'), () => setNumber(''));
$('erase').addEventListener('click', () => setNumber($('number').value.slice(0, -1)));
$('number').addEventListener('input', () => setNumber($('number').value));

// The computer's own keyboard works too, wherever the focus is.
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.altKey || e.metaKey || e.repeat || $('dial').hidden || e.target.matches('input, select')) return;
  const button = keyButtons.get(e.key);
  if (button) {
    pressKey(e.key);
    button.classList.add('down');
    setTimeout(() => button.classList.remove('down'), 120);
  } else if (e.key === 'Backspace' && !status?.call) {
    setNumber($('number').value.slice(0, -1));
  }
});

$('dial').addEventListener('submit', (e) => {
  e.preventDefault();
  if (status?.call || status?.setup) return;
  const number = $('number').value.replace(/[^\d+*#]/g, '');
  if (number) {
    localStorage.setItem('last-number', number);
    setNumber('');
    gateway.command(`dial ${number}`);
  } else {
    setNumber(localStorage.getItem('last-number') ?? ''); // press again to redial
  }
});

/* ---- live sound ---- */

const wave = []; // newest last: [caller, mic]

function drawWave() {
  if ($('wave-box').hidden) return void (wave.length = 0);
  const canvas = $('wave');
  const step = 5;
  const { clientWidth: width, clientHeight: height } = canvas;
  const scale = devicePixelRatio;
  canvas.width = width * scale; // also clears it
  canvas.height = height * scale;
  wave.push([levels.caller, muted ? 0 : levels.mic]);
  while (wave.length > width / step) wave.shift();
  const g = canvas.getContext('2d');
  g.scale(scale, scale);
  const style = getComputedStyle(canvas);
  const middle = height / 2;
  wave.forEach(([caller, mic], i) => {
    const x = width - (wave.length - i) * step;
    // Square root: quiet speech stays visible.
    const up = 1.5 + Math.sqrt(caller) * (middle - 3);
    const down = 1.5 + Math.sqrt(mic) * (middle - 3);
    g.fillStyle = style.getPropertyValue('--caller');
    g.fillRect(x, middle - 1 - up, 3, up);
    g.fillStyle = style.getPropertyValue('--mine');
    g.fillRect(x, middle + 1, 3, down);
  });
}

for (const id of ['mic', 'speaker']) {
  $(id).addEventListener('change', async () => {
    localStorage.setItem(id, $(id).value);
    toneCtx?.close(); // the next key press opens the chosen device
    toneCtx = null;
    if (headset.running) {
      await headset.stop();
      await startHeadset();
    }
  });
}

setInterval(() => {
  drawWave();
  levels.caller *= 0.6;
  levels.mic *= 0.6;
  if (recorder) $('rec-time').textContent = clock(recorder.seconds);
  if (status?.call) $('call-sub').textContent = clock((Date.now() - callStarted) / 1000) + callNote;
}, 100);

window.addEventListener('beforeunload', (e) => {
  if (recorder) e.preventDefault(); // ask before closing the page during a recording
});

/* ---- start ---- */

setNumber('');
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
  setInterval(scanWhenIdle, 1000);
  render();
}
