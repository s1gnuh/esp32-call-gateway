// Serial connection to the ESP32 running the gateway firmware.
import { FRAME, FrameParser, encodeFrame } from './protocol.js';

export const BAUD = 921600;

// USB serial chips found on ESP32 boards.
export const USB_CHIPS = {
  0x10c4: 'CP210x (Silicon Labs)',
  0x1a86: 'CH340/CH910x (WCH)',
  0x0403: 'FTDI',
  0x303a: 'USB Espressif',
};
export const PORT_FILTERS = Object.keys(USB_CHIPS).map((id) => ({ usbVendorId: Number(id) }));

export class Gateway extends EventTarget {
  port = null;
  seq = 0;

  async open(port) {
    await port.open({ baudRate: BAUD, bufferSize: 32768 });
    this.port = port;
    this.writer = port.writable.getWriter();
    this.parser = new FrameParser((type, seq, payload) => this.#onFrame(type, seq, payload));
    this.lastAudioSeq = null;
    this.lostAudio = 0;
    this.readLoop = this.#read(port);
  }

  async #read(port) {
    let error = null;
    while (port.readable && this.port === port) {
      this.reader = port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          this.parser.feed(value);
        }
      } catch (e) {
        error = e; // recoverable errors (framing, overrun) leave port.readable usable
      } finally {
        this.reader.releaseLock();
      }
    }
    if (this.port === port) {
      this.port = null; // unplugged
      this.dispatchEvent(new CustomEvent('lost', { detail: error }));
    }
  }

  #onFrame(type, seq, payload) {
    if (type === FRAME.STATUS) {
      try {
        this.#emit('status', JSON.parse(new TextDecoder().decode(payload)));
      } catch {
        // A malformed report is replaced by the next one, a second later.
      }
    } else if (type === FRAME.LOG) {
      this.#emit('log', new TextDecoder().decode(payload));
    } else if (type === FRAME.DEVICE && payload.length >= 8) {
      this.#emit('device', {
        address: Array.from(payload.subarray(0, 6), (b) => b.toString(16).padStart(2, '0')).join(''),
        major: payload[6] === 0xff ? null : payload[6],
        rssi: (payload[7] << 24) >> 24 || null,
        name: new TextDecoder().decode(payload.subarray(8)),
      });
    } else if (type === FRAME.AUDIO_RX && payload.length > 1) {
      if (this.lastAudioSeq !== null) this.lostAudio += (seq - this.lastAudioSeq - 1) & 0xff;
      this.lastAudioSeq = seq;
      this.#emit('audio', { rate: payload[0] * 1000, bytes: payload.subarray(1) });
    }
  }

  #emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  #send(type, payload) {
    if (!this.port) return Promise.resolve();
    // A failed write means the port is gone; the read loop reports that.
    return this.writer.write(encodeFrame(type, this.seq++, payload)).catch(() => {});
  }

  command(text) {
    return this.#send(FRAME.COMMAND, new TextEncoder().encode(text));
  }

  sendMic(rate, bytes) {
    const payload = new Uint8Array(bytes.length + 1);
    payload[0] = rate / 1000;
    payload.set(bytes, 1);
    return this.#send(FRAME.AUDIO_TX, payload);
  }

  async close() {
    const port = this.port;
    if (!port) return;
    this.port = null;
    await this.reader.cancel().catch(() => {});
    await this.readLoop;
    this.writer.releaseLock();
    await port.close().catch(() => {});
  }
}
