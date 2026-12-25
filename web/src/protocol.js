// Framing shared with the firmware (firmware/main/proto.h).
//
//   A5 5A | type | seq | len (LE16) | payload[len] | crc (LE16)
export const FRAME = { STATUS: 0x01, AUDIO_RX: 0x02, LOG: 0x03, DEVICE: 0x04, COMMAND: 0x10, AUDIO_TX: 0x11 };

const MAX_PAYLOAD = 1024;
const OVERHEAD = 8;

const CRC_TABLE = Uint16Array.from({ length: 256 }, (_, i) => {
  let crc = i << 8;
  for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
  return crc;
});

export function crc16(bytes, start = 0, end = bytes.length) {
  let crc = 0xffff;
  for (let i = start; i < end; i++) crc = ((crc << 8) & 0xffff) ^ CRC_TABLE[(crc >> 8) ^ bytes[i]];
  return crc;
}

export function encodeFrame(type, seq, payload) {
  if (payload.length > MAX_PAYLOAD) throw new RangeError('payload too large');
  const out = new Uint8Array(payload.length + OVERHEAD);
  out.set([0xa5, 0x5a, type, seq & 0xff, payload.length & 0xff, payload.length >> 8]);
  out.set(payload, 6);
  const crc = crc16(out, 2, 6 + payload.length);
  out[out.length - 2] = crc & 0xff;
  out[out.length - 1] = crc >> 8;
  return out;
}

export class FrameParser {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buf = new Uint8Array(0);
    this.crcErrors = 0;
  }

  feed(chunk) {
    const buf = new Uint8Array(this.buf.length + chunk.length);
    buf.set(this.buf);
    buf.set(chunk, this.buf.length);
    let at = 0;
    while (buf.length - at >= 2) {
      if (buf[at] !== 0xa5 || buf[at + 1] !== 0x5a) {
        at++;
        continue;
      }
      if (buf.length - at < 6) break;
      const len = buf[at + 4] | (buf[at + 5] << 8);
      if (len > MAX_PAYLOAD) {
        at++;
        continue;
      }
      if (buf.length - at < len + OVERHEAD) break;
      const want = buf[at + 6 + len] | (buf[at + 7 + len] << 8);
      if (crc16(buf, at + 2, at + 6 + len) !== want) {
        this.crcErrors++;
        at++;
        continue;
      }
      this.onFrame(buf[at + 2], buf[at + 3], buf.slice(at + 6, at + 6 + len));
      at += len + OVERHEAD;
    }
    this.buf = buf.slice(at);
  }
}
