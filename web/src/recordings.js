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

// Whether the filtered copy covers the whole call (all but the last moments).
export const hasClean = (call) => call.cleanFrames > 0 && call.frames - call.cleanFrames < RATE;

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

  // The original sound has keys [id, 0], [id, 1], ...; the filtered copy [id, 'clean', 0], ...
  // Text sorts after numbers, so neither range includes the other.
  #chunkRange(id, ...track) {
    return IDBKeyRange.bound([id, ...track, 0], [id, ...track, Infinity]);
  }

  async list() {
    const calls = await request(this.#store('calls').getAll());
    return calls.sort((a, b) => b.id - a.id);
  }

  // Both writes share one transaction, so the length always matches the saved audio.
  save(call, index, samples, clean) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['calls', 'chunks'], 'readwrite');
      tx.objectStore('calls').put(call);
      if (samples) tx.objectStore('chunks').put(samples, [call.id, index]);
      if (clean?.length) tx.objectStore('chunks').put(clean, [call.id, 'clean', index]);
      tx.oncomplete = resolve;
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  }

  // The caller and the microphone are stored apart; the file is mono with both voices.
  // The filtered copy is already mono. A call saved without one gives the original.
  async wav(call, filtered) {
    const clean = Boolean(filtered) && hasClean(call);
    const chunks = await request(this.#store('chunks').getAll(this.#chunkRange(call.id, ...(clean ? ['clean'] : []))));
    const parts = clean ? chunks : chunks.map(mixToMono);
    return new Blob([wavHeader(clean ? call.cleanFrames : call.frames, 1), ...parts], { type: 'audio/wav' });
  }

  async remove(id) {
    const tx = this.db.transaction(['calls', 'chunks'], 'readwrite');
    tx.objectStore('calls').delete(id);
    tx.objectStore('chunks').delete(IDBKeyRange.bound([id], [id, []])); // every track
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  }
}

function join(parts) {
  const out = new Int16Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export class Recorder {
  constructor(store, info, onError) {
    this.store = store;
    this.onError = onError;
    this.call = { id: Date.now(), number: '', direction: '', frames: 0, ...info };
    this.aligner = new StereoAligner();
    this.pending = [];
    this.pendingFrames = 0;
    this.cleanAligner = new StereoAligner();
    this.cleanPending = [];
    this.index = 0;
    this.saving = Promise.resolve();
  }

  get seconds() {
    return (this.call.frames + this.pendingFrames) / RATE;
  }

  // "clean" is the same sound after the noise filter, when there is one.
  addMic(samples, clean) {
    this.aligner.pushMic(samples);
    if (clean) this.cleanAligner.pushMic(clean);
  }

  addCaller(samples, clean) {
    if (clean) this.cleanPending.push(mixToMono(this.cleanAligner.pushCaller(clean)));
    this.pending.push(this.aligner.pushCaller(samples));
    this.pendingFrames += samples.length;
    if (this.pendingFrames >= FLUSH_FRAMES) this.#flush();
  }

  #flush() {
    const samples = join(this.pending);
    const clean = join(this.cleanPending);
    this.call.frames += this.pendingFrames;
    this.call.cleanFrames = (this.call.cleanFrames ?? 0) + clean.length;
    this.pending = [];
    this.cleanPending = [];
    this.pendingFrames = 0;
    const call = { ...this.call };
    const index = this.index++;
    this.saving = this.saving.then(() => this.store.save(call, index, samples, clean)).catch(this.onError);
  }

  async finish() {
    if (this.pendingFrames) this.#flush();
    await this.saving;
    return this.call;
  }
}
