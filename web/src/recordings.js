// Recordings live in this browser (IndexedDB). Audio is saved every few seconds,
// so a crash or a closed tab loses only the last moments of a call.
import { RATE, StereoAligner, mixToMono, wavHeader } from './pcm.js';

const FLUSH_FRAMES = RATE * 3;

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class RecordingStore {
  async open() {
    const req = indexedDB.open('call-gateway', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('calls', { keyPath: 'id' });
      req.result.createObjectStore('chunks'); // key: [call id, index]
    };
    this.db = await request(req);
    return this;
  }

  #store(name, mode = 'readonly') {
    return this.db.transaction(name, mode).objectStore(name);
  }

  #chunkRange(id) {
    return IDBKeyRange.bound([id, 0], [id, Infinity]);
  }

  async list() {
    const calls = await request(this.#store('calls').getAll());
    return calls.sort((a, b) => b.id - a.id);
  }

  // Both writes share one transaction, so the length always matches the saved audio.
  save(call, index, samples) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['calls', 'chunks'], 'readwrite');
      tx.objectStore('calls').put(call);
      if (samples) tx.objectStore('chunks').put(samples, [call.id, index]);
      tx.oncomplete = resolve;
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  }

  // The caller and the microphone are stored apart; the file is mono with both voices.
  async wav(call) {
    const chunks = await request(this.#store('chunks').getAll(this.#chunkRange(call.id)));
    return new Blob([wavHeader(call.frames, 1), ...chunks.map(mixToMono)], { type: 'audio/wav' });
  }

  async remove(id) {
    const tx = this.db.transaction(['calls', 'chunks'], 'readwrite');
    tx.objectStore('calls').delete(id);
    tx.objectStore('chunks').delete(this.#chunkRange(id));
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  }
}

export class Recorder {
  constructor(store, info, onError) {
    this.store = store;
    this.onError = onError;
    this.call = { id: Date.now(), number: '', direction: '', frames: 0, ...info };
    this.aligner = new StereoAligner();
    this.pending = [];
    this.pendingFrames = 0;
    this.index = 0;
    this.saving = Promise.resolve();
  }

  get seconds() {
    return (this.call.frames + this.pendingFrames) / RATE;
  }

  addMic(samples) {
    this.aligner.pushMic(samples);
  }

  addCaller(samples) {
    this.pending.push(this.aligner.pushCaller(samples));
    this.pendingFrames += samples.length;
    if (this.pendingFrames >= FLUSH_FRAMES) this.#flush();
  }

  #flush() {
    const samples = new Int16Array(this.pendingFrames * 2);
    let at = 0;
    for (const part of this.pending) {
      samples.set(part, at);
      at += part.length;
    }
    this.call.frames += this.pendingFrames;
    this.pending = [];
    this.pendingFrames = 0;
    const call = { ...this.call };
    const index = this.index++;
    this.saving = this.saving.then(() => this.store.save(call, index, samples)).catch(this.onError);
  }

  async finish() {
    if (this.pendingFrames) this.#flush();
    await this.saving;
    return this.call;
  }
}
