import { ActiveSignalBuffer } from './notebookEngine';

export interface PlaybackProgressState {
  isPlaying: boolean;
  bufferId: string | null;
  currentTimeSec: number;
  durationSec: number;
  progress01: number;
}

export class BufferAudioPlayer {
  private ctx: AudioContext | null = null;
  private sourceNode: AudioBufferSourceNode | null = null;
  private rafId: number | null = null;
  private startPerfMs = 0;
  private durationSec = 0;
  private activeBufferId: string | null = null;
  private onUpdate: (state: PlaybackProgressState) => void;

  constructor(onUpdate: (state: PlaybackProgressState) => void) {
    this.onUpdate = onUpdate;
  }

  public async playBuffer(buffer: ActiveSignalBuffer): Promise<void> {
    this.stop();

    const samples = buffer.rawSamples?.length ? buffer.rawSamples : buffer.samples;
    const sampleRate = buffer.rawSampleRate || buffer.sampleRate || 16000;
    if (!samples || samples.length === 0) return;

    this.durationSec = Math.max(0.05, samples.length / sampleRate);
    this.activeBufferId = buffer.id;
    this.startPerfMs = performance.now();

    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        if (!this.ctx || this.ctx.state === 'closed') {
          this.ctx = new AudioCtx();
        }
        if (this.ctx.state === 'suspended') {
          await this.ctx.resume().catch(() => {});
        }

        const audioBuffer = this.ctx.createBuffer(1, samples.length, sampleRate);
        const channelData = audioBuffer.getChannelData(0);
        for (let i = 0; i < samples.length; i++) {
          channelData[i] = samples[i];
        }

        const source = this.ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(this.ctx.destination);
        source.start(0);
        this.sourceNode = source;
      }
    } catch {
      // If WebAudio output is restricted by browser autoplay policy, continue playhead sweep
    }

    this.onUpdate({
      isPlaying: true,
      bufferId: buffer.id,
      currentTimeSec: 0,
      durationSec: this.durationSec,
      progress01: 0,
    });

    const tick = (nowMs: number) => {
      if (!this.activeBufferId) return;
      const elapsedSec = (nowMs - this.startPerfMs) / 1000;
      if (elapsedSec >= this.durationSec) {
        const finishedId = this.activeBufferId;
        this.cleanupSource();
        this.activeBufferId = null;
        this.onUpdate({
          isPlaying: false,
          bufferId: finishedId,
          currentTimeSec: this.durationSec,
          durationSec: this.durationSec,
          progress01: 1,
        });
        return;
      }

      const progress01 = Math.max(0, Math.min(1, elapsedSec / this.durationSec));
      this.onUpdate({
        isPlaying: true,
        bufferId: this.activeBufferId,
        currentTimeSec: Number(elapsedSec.toFixed(2)),
        durationSec: Number(this.durationSec.toFixed(2)),
        progress01,
      });
      this.rafId = window.requestAnimationFrame(tick);
    };

    this.rafId = window.requestAnimationFrame(tick);
  }

  public stop(): void {
    const prevId = this.activeBufferId;
    const prevDuration = this.durationSec;
    this.cleanupSource();
    this.activeBufferId = null;
    if (prevId) {
      this.onUpdate({
        isPlaying: false,
        bufferId: prevId,
        currentTimeSec: 0,
        durationSec: prevDuration,
        progress01: 0,
      });
    }
  }

  public destroy(): void {
    this.cleanupSource();
    this.activeBufferId = null;
    if (this.ctx && this.ctx.state !== 'closed') {
      this.ctx.close().catch(() => {});
    }
  }

  private cleanupSource(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.stop();
        this.sourceNode.disconnect();
      } catch {
        // ignore if already stopped
      }
      this.sourceNode = null;
    }
  }
}
