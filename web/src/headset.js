// The headset on this computer: plays the caller and captures the microphone.
import { RATE } from './pcm.js';

export class Headset {
  constructor(onMic) {
    this.onMic = onMic;
  }

  get running() {
    return Boolean(this.ctx);
  }

  async start({ micId, speakerId }) {
    await this.stop();
    // Chrome resamples between 16 kHz and the device's own rate.
    const ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
    this.ctx = ctx;
    try {
      await ctx.audioWorklet.addModule(`worklets.js?v=${APP_VERSION}`);
      this.player = new AudioWorkletNode(ctx, 'call-player', { numberOfInputs: 0, outputChannelCount: [1] });
      this.player.connect(ctx.destination);
      if (speakerId) await ctx.setSinkId(speakerId);
      await ctx.resume();
      await this.#startMic(micId);
    } catch (e) {
      await this.stop();
      throw e;
    }
  }

  async #startMic(micId) {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: micId ? { exact: micId } : undefined,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    const capture = new AudioWorkletNode(this.ctx, 'mic-capture', { numberOfOutputs: 0 });
    capture.port.onmessage = ({ data }) => this.onMic(data);
    this.ctx.createMediaStreamSource(this.stream).connect(capture);
  }

  play(samples) {
    this.player?.port.postMessage(samples);
  }

  async stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    const ctx = this.ctx;
    this.ctx = this.player = this.stream = null;
    await ctx?.close();
  }
}
