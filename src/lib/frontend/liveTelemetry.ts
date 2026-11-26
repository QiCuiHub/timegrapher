import FFT from 'fft.js';
import type { LiveTelemetrySummary } from './types';

const RING_SIZE = 2048;
const MIN_PEAK_FREQ_HZ = 250;

/**
 * Lightweight frontend-only live audio telemetry ring tracker.
 * Computes >= 250 Hz Dominant Peak Hz, RMS, Std Deviation, and elapsed live sample count
 * for `SignalAcquisitionPanel` without storing recordings or touching `dsp_pipeline`.
 */
export class LiveTelemetryTracker {
  private sampleRate: number;
  private readonly ring = new Float64Array(RING_SIZE);
  private readonly hann = Float64Array.from({ length: RING_SIZE }, (_, i) => 0.5 * (1 - Math.cos((2 * Math.PI * i) / (RING_SIZE - 1))));
  private readonly fft = new FFT(RING_SIZE);
  private readonly realIn = new Float64Array(RING_SIZE);
  private readonly specOut = new Float64Array(RING_SIZE * 2);
  private readonly normDenom: number;

  private writeHead = 0;
  private filled = 0;
  private totalSamples = 0;

  constructor(sampleRate = 48000) {
    this.sampleRate = Math.max(1000, Math.round(sampleRate));
    let hannSum = 0;
    for (let i = 0; i < RING_SIZE; i++) hannSum += this.hann[i];
    this.normDenom = Math.max(1, hannSum);
  }

  public reset(sampleRate?: number): void {
    if (sampleRate !== undefined && Number.isFinite(sampleRate) && sampleRate > 0) {
      this.sampleRate = Math.round(sampleRate);
    }
    this.ring.fill(0);
    this.writeHead = 0;
    this.filled = 0;
    this.totalSamples = 0;
  }

  public push(chunk: ArrayLike<number>, sampleRate?: number): void {
    if (sampleRate !== undefined && Number.isFinite(sampleRate) && sampleRate > 0) {
      this.sampleRate = Math.round(sampleRate);
    }
    const n = chunk.length;
    if (n === 0) return;

    this.totalSamples += n;
    const start = n > RING_SIZE ? n - RING_SIZE : 0;
    for (let i = start; i < n; i++) {
      this.ring[this.writeHead] = chunk[i];
      this.writeHead = (this.writeHead + 1) % RING_SIZE;
    }
    this.filled = Math.min(RING_SIZE, this.filled + n);
  }

  public getSnapshot(): LiveTelemetrySummary {
    const elapsedSec = this.totalSamples / this.sampleRate;
    if (this.filled === 0) {
      return {
        dominantFreqHz: 0,
        dominantPowerDb: -120,
        rms: 0,
        stdev: 0,
        elapsedSec,
        totalSamples: this.totalSamples,
        sampleRate: this.sampleRate,
      };
    }

    const len = this.filled;
    const startIdx = this.filled < RING_SIZE ? 0 : this.writeHead;
    let mean = 0;
    for (let i = 0; i < len; i++) {
      mean += this.ring[(startIdx + i) % RING_SIZE];
    }
    mean /= len;

    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      const v = this.ring[(startIdx + i) % RING_SIZE] - mean;
      sumSq += v * v;
    }
    const variance = sumSq / len;
    const rms = Math.sqrt(variance);
    const stdev = len > 1 ? Math.sqrt(sumSq / (len - 1)) : 0;

    let dominantFreqHz = 0;
    let dominantPowerDb = -120;

    if (len >= RING_SIZE) {
      for (let i = 0; i < RING_SIZE; i++) {
        this.realIn[i] = (this.ring[(startIdx + i) % RING_SIZE] - mean) * this.hann[i];
      }
      this.fft.realTransform(this.specOut, this.realIn);

      const minBin = Math.max(1, Math.ceil((MIN_PEAK_FREQ_HZ * RING_SIZE) / this.sampleRate));
      const half = RING_SIZE >> 1;
      let maxMag = 1e-9;
      for (let k = minBin; k < half; k++) {
        const re = this.specOut[k * 2];
        const im = this.specOut[k * 2 + 1];
        const mag = (2 * Math.hypot(re, im)) / this.normDenom;
        if (mag > maxMag) {
          maxMag = mag;
          dominantFreqHz = (k * this.sampleRate) / RING_SIZE;
          dominantPowerDb = 20 * Math.log10(Math.max(mag, 1e-7));
        }
      }
    }

    return {
      dominantFreqHz: Number(dominantFreqHz.toFixed(1)),
      dominantPowerDb: Number(dominantPowerDb.toFixed(2)),
      rms: Number(rms.toFixed(5)),
      stdev: Number(stdev.toFixed(5)),
      elapsedSec: Number(elapsedSec.toFixed(2)),
      totalSamples: this.totalSamples,
      sampleRate: this.sampleRate,
    };
  }
}
