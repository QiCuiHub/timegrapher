import { median, quantile } from 'd3';
import FFT from 'fft.js';
import { generate, hann } from 'window-function';
import * as consts from '../consts';
import { clamp, roundTo } from '../sharedMath';
import type { SoftSpectralWhiteningOptions, Stage1StreamMeta, Stage1WhiteningInput } from '../types';

export interface StreamingSpectralWhitenerOptions extends SoftSpectralWhiteningOptions {
  warmupSec?: number;
}

const optClamp = (v: number | undefined, fallback: number, lo: number, hi: number): number =>
  clamp(Number.isFinite(v) ? Number(v) : fallback, lo, hi);

// Causal Stage 1 STFT + soft-PHAT + group-delay coherence whitener (Hann + passband rejects <250 Hz without pre-HPF)
export class StreamingSpectralWhitener {
  public readonly sampleRate: number;
  public readonly fftSize: number;
  public readonly hopSize: number;
  public readonly frameRateHz: number;
  public readonly windowDurationMs: number;

  private fMinHz!: number;
  private fMaxHz!: number;
  private whiteningGamma!: number;
  private minBin!: number;
  private maxBin!: number;

  private readonly winOffset: number;
  private readonly hann: Float64Array;
  private readonly fft: FFT;
  private readonly winSlice: Float64Array;
  private readonly specOut: Float64Array;

  private pcmBuf: Float64Array;
  private pcmLen = 0;
  private totalSamplesIngested = 0;

  private readonly retentionFrames: number;
  private readonly compactStepFrames: number;
  private readonly envBuf: Float64Array;
  private envLen = 0;
  private baseFrameIndex = 0;
  private ring2D!: Float32Array;
  private ring2DLen = 0;

  // Rolling 2.5 s bin-major Rayleigh median noise floor updated every 1.25 s
  private readonly noiseRingCapacity: number;
  private readonly noiseUpdateIntervalFrames: number;
  private noiseRing!: Float32Array;
  private noiseRingHead = 0;
  private noiseRingCount = 0;
  private rawFramesSinceNoiseReset = 0;
  private framesSinceLastNoiseUpdate = 0;
  private invSigmas!: Float64Array;

  // Interleaved complex passband warmup buffer (null once warmed up)
  private warmupTargetFrames: number;
  private warmupCount = 0;
  private warmupSpec: Float32Array | null = null;

  constructor(options: StreamingSpectralWhitenerOptions = {}) {
    this.sampleRate = optClamp(options.sampleRate, consts.DEFAULT_SAMPLE_RATE_HZ, 8000, Infinity);
    const reqWinMs = optClamp(options.windowDurationMs, consts.DEFAULT_STAGE1_WINDOW_DURATION_MS, 1.5, 8.0);
    const winSamples = clamp(Math.round((this.sampleRate * reqWinMs) / consts.MS_PER_SEC), 16, 2048);

    this.fftSize = clamp(1 << Math.ceil(Math.log2(winSamples)), 64, 2048);
    this.windowDurationMs = roundTo((winSamples / this.sampleRate) * consts.MS_PER_SEC, 3);
    this.winOffset = (this.fftSize - winSamples) >> 1;
    this.hopSize = clamp(Math.round(this.sampleRate / consts.DEFAULT_STAGE2_FOLD_RATE_HZ), 12, this.fftSize >> 1);
    this.frameRateHz = this.sampleRate / this.hopSize;

    this.hann = generate(hann, winSamples);
    this.fft = new FFT(this.fftSize);
    this.winSlice = new Float64Array(this.fftSize);
    this.specOut = new Float64Array(this.fftSize * 2);
    this.pcmBuf = new Float64Array(Math.max(this.fftSize * 4, consts.STREAM_PCM_INTERNAL_SLICE_SAMPLES + this.fftSize));

    this.retentionFrames = Math.max(512, Math.round(consts.STREAM_ENVELOPE_RETENTION_SEC * this.frameRateHz));
    this.compactStepFrames = Math.max(256, Math.round(consts.STREAM_ENVELOPE_COMPACT_STEP_SEC * this.frameRateHz));
    this.envBuf = new Float64Array(this.retentionFrames + this.compactStepFrames);

    this.noiseRingCapacity = Math.max(
      64,
      Math.round((consts.STAGE1_LOCAL_NOISE_BLOCK_SEC * this.frameRateHz) / consts.STREAM_NOISE_SUBSAMPLE_STRIDE),
    );
    this.noiseUpdateIntervalFrames = Math.max(64, Math.round(consts.STREAM_NOISE_UPDATE_INTERVAL_SEC * this.frameRateHz));
    this.warmupTargetFrames = this.toWarmupFrames(options.warmupSec);

    Object.assign(this, this.resolvePassbandAndGamma(options));
    this.initPassband();
  }

  private get activePassbandBins(): number {
    return this.maxBin - this.minBin + 1;
  }

  private toWarmupFrames(sec?: number): number {
    const raw = Number.isFinite(sec) ? Number(sec) : consts.STAGE1_LOCAL_NOISE_BLOCK_SEC;
    return clamp(Math.round(raw * this.frameRateHz), 64, Math.round(consts.STAGE1_LOCAL_NOISE_BLOCK_SEC * this.frameRateHz));
  }

  private resolvePassbandAndGamma(options: Partial<SoftSpectralWhiteningOptions>) {
    const nyquist = this.sampleRate * 0.5;
    const maxFMax = nyquist * 0.96;
    const fMinHz = optClamp(
      options.fMinHz,
      this.fMinHz ?? consts.DEFAULT_STAGE1_FMIN_HZ,
      200,
      Math.max(200, Math.min(nyquist * 0.85, maxFMax - 500)),
    );
    const fMaxHz = optClamp(options.fMaxHz, this.fMaxHz ?? consts.DEFAULT_STAGE1_FMAX_HZ, Math.min(maxFMax, fMinHz + 500), maxFMax);
    const whiteningGamma = optClamp(options.whiteningGamma, this.whiteningGamma ?? consts.DEFAULT_WHITENING_GAMMA, 0.5, 6.0);
    const minBin = Math.max(1, Math.floor((fMinHz * this.fftSize) / this.sampleRate));
    const maxBin = Math.max(minBin, Math.min((this.fftSize >> 1) - 1, Math.ceil((fMaxHz * this.fftSize) / this.sampleRate)));
    return { fMinHz, fMaxHz, whiteningGamma, minBin, maxBin };
  }

  private initPassband(): void {
    const nBins = this.activePassbandBins;
    this.noiseRing = new Float32Array(this.noiseRingCapacity * nBins);
    this.noiseRingHead = 0;
    this.noiseRingCount = 0;
    this.rawFramesSinceNoiseReset = 0;
    this.framesSinceLastNoiseUpdate = 0;
    this.invSigmas = new Float64Array(nBins);
    this.ring2D = new Float32Array((this.retentionFrames + this.compactStepFrames) * nBins);
    this.ring2DLen = 0;
    this.warmupCount = 0;
    this.warmupSpec = new Float32Array(this.warmupTargetFrames * nBins * 2);
  }

  public get totalFrames(): number {
    return this.baseFrameIndex + this.envLen;
  }

  public get durationSec(): number {
    return this.totalSamplesIngested / this.sampleRate;
  }

  public getMeta(): Stage1StreamMeta {
    return {
      sampleRate: this.sampleRate,
      durationSec: this.durationSec,
      fftSize: this.fftSize,
      hopSize: this.hopSize,
      frameRateHz: this.frameRateHz,
      numFrames: this.totalFrames,
      fMinHz: this.fMinHz,
      fMaxHz: this.fMaxHz,
      whiteningGamma: this.whiteningGamma,
      windowDurationMs: this.windowDurationMs,
      activePassbandBins: this.activePassbandBins,
    };
  }

  public getStage1Input(): Stage1WhiteningInput {
    const numBins = this.activePassbandBins;
    return {
      sampleRate: this.sampleRate,
      durationSec: this.durationSec,
      frameEnvelope: this.envBuf.subarray(0, this.envLen),
      frameRateHz: this.frameRateHz,
      fftSize: this.fftSize,
      hopSize: this.hopSize,
      windowDurationMs: this.windowDurationMs,
      baseFrameIndex: this.baseFrameIndex,
      totalFrames: this.totalFrames,
      passband2D: {
        data: this.ring2D.subarray(0, this.ring2DLen * numBins),
        numFrames: this.ring2DLen,
        numBins,
        minBin: this.minBin,
        baseFrameIndex: this.totalFrames - this.ring2DLen,
        totalFrames: this.totalFrames,
      },
    };
  }

  // Updates passband/gamma mid-stream without resetting totalFrames or baseFrameIndex
  public updateParams(partial: Partial<Pick<SoftSpectralWhiteningOptions, 'fMinHz' | 'fMaxHz' | 'whiteningGamma'>>): boolean {
    const next = this.resolvePassbandAndGamma(partial);
    const binsChanged = next.minBin !== this.minBin || next.maxBin !== this.maxBin;
    if (!binsChanged && next.fMinHz === this.fMinHz && next.fMaxHz === this.fMaxHz && next.whiteningGamma === this.whiteningGamma) {
      return false;
    }

    if (binsChanged && this.warmupSpec && this.warmupCount > 0) this.finalizeWarmup();
    Object.assign(this, next);

    if (binsChanged) {
      this.warmupTargetFrames = Math.min(this.warmupTargetFrames, Math.max(64, Math.round(0.5 * this.frameRateHz)));
      this.initPassband();
    }
    return true;
  }

  public reset(warmupSec?: number): void {
    this.pcmLen = 0;
    this.totalSamplesIngested = 0;
    this.envLen = 0;
    this.baseFrameIndex = 0;
    if (Number.isFinite(warmupSec)) this.warmupTargetFrames = this.toWarmupFrames(warmupSec);
    this.initPassband();
  }

  // Ingests raw PCM samples and returns the count of newly emitted 2 kHz frames
  public push(pcmSamples: ArrayLike<number>): number {
    const chunkLen = pcmSamples.length;
    if (chunkLen === 0) return 0;

    this.totalSamplesIngested += chunkLen;
    const needed = this.pcmLen + chunkLen;
    if (needed > this.pcmBuf.length) {
      const nextBuf = new Float64Array(Math.max(needed, this.pcmBuf.length * 2));
      nextBuf.set(this.pcmBuf.subarray(0, this.pcmLen));
      this.pcmBuf = nextBuf;
    }
    this.pcmBuf.set(pcmSamples, this.pcmLen);
    this.pcmLen = needed;

    const prev = this.totalFrames;
    const winSamples = this.hann.length;
    let readPos = 0;
    while (readPos + this.fftSize <= this.pcmLen) {
      for (let i = 0; i < winSamples; i++) {
        this.winSlice[this.winOffset + i] = this.pcmBuf[readPos + this.winOffset + i] * this.hann[i];
      }
      this.fft.realTransform(this.specOut, this.winSlice);
      this.processStftFrame();
      readPos += this.hopSize;
    }

    if (readPos > 0) {
      this.pcmLen -= readPos;
      if (this.pcmLen > 0) this.pcmBuf.copyWithin(0, readPos, readPos + this.pcmLen);
    }
    return this.totalFrames - prev;
  }

  // Emits any frames still buffered in warmup (used at end of finite clips)
  public flush(): number {
    const prev = this.totalFrames;
    if (this.warmupSpec && this.warmupCount > 0) this.finalizeWarmup();
    return this.totalFrames - prev;
  }

  private processStftFrame(): void {
    const nBins = this.activePassbandBins;
    const spec = this.specOut;

    // Record subsampled magnitudes into bin-major ring (all early frames during warmup for short clips)
    const recordNoise =
      this.rawFramesSinceNoiseReset++ % consts.STREAM_NOISE_SUBSAMPLE_STRIDE === 0 ||
      (this.warmupSpec !== null && this.warmupCount < this.noiseRingCapacity);
    if (recordNoise) {
      const cap = this.noiseRingCapacity;
      for (let b = 0; b < nBins; b++) {
        const k = (this.minBin + b) * 2;
        this.noiseRing[b * cap + this.noiseRingHead] = Math.hypot(spec[k], spec[k + 1]);
      }
      this.noiseRingHead = (this.noiseRingHead + 1) % cap;
      if (this.noiseRingCount < cap) this.noiseRingCount++;
    }

    // Hold initial frames briefly so frame 0 starts with an exact Rayleigh noise floor
    if (this.warmupSpec) {
      this.warmupSpec.set(spec.subarray(this.minBin * 2, (this.maxBin + 1) * 2), this.warmupCount * nBins * 2);
      if (++this.warmupCount >= this.warmupTargetFrames) this.finalizeWarmup();
      return;
    }

    if (++this.framesSinceLastNoiseUpdate >= this.noiseUpdateIntervalFrames) {
      this.framesSinceLastNoiseUpdate = 0;
      this.updateRayleighInvSigmas();
    }
    this.scoreAndAppend(spec, this.minBin * 2);
  }

  private finalizeWarmup(): void {
    this.updateRayleighInvSigmas();
    this.framesSinceLastNoiseUpdate = 0;

    const warmup = this.warmupSpec;
    const count = this.warmupCount;
    this.warmupSpec = null;
    this.warmupCount = 0;

    if (warmup) {
      const stride = this.activePassbandBins * 2;
      for (let f = 0; f < count; f++) this.scoreAndAppend(warmup, f * stride);
    }
  }

  private updateRayleighInvSigmas(): void {
    const nBins = this.activePassbandBins;
    const len = this.noiseRingCount;
    const sigmas = this.invSigmas;
    if (len === 0) {
      sigmas.fill(1 / consts.EPS_NOISE_FLOOR);
      return;
    }

    const cap = this.noiseRingCapacity;
    for (let b = 0; b < nBins; b++) {
      sigmas[b] = (median(this.noiseRing.subarray(b * cap, b * cap + len)) ?? 0) / consts.RAYLEIGH_MEDIAN_FACTOR;
    }

    const refSigma = quantile(sigmas, consts.STAGE1_REF_SIGMA_QUANTILE) ?? 0;
    const deadThresh = refSigma > 1e-6 ? refSigma * consts.STAGE1_DEAD_BIN_RATIO : 0;
    const minLiveSigma = Math.max(consts.EPS_NOISE_FLOOR, refSigma * consts.STAGE1_MIN_SIGMA_RATIO);
    for (let b = 0; b < nBins; b++) {
      sigmas[b] = sigmas[b] < deadThresh ? 0 : 1 / Math.max(minLiveSigma, sigmas[b]);
    }
  }

  private scoreAndAppend(spec: ArrayLike<number>, baseIdx: number): void {
    const nBins = this.activePassbandBins;
    const cap = this.retentionFrames + this.compactStepFrames;
    if (this.envLen >= cap) {
      this.envBuf.copyWithin(0, this.compactStepFrames, this.envLen);
      this.envLen -= this.compactStepFrames;
      this.baseFrameIndex += this.compactStepFrames;
    }
    if (this.ring2DLen >= cap) {
      this.ring2D.copyWithin(0, this.compactStepFrames * nBins, this.ring2DLen * nBins);
      this.ring2DLen -= this.compactStepFrames;
    }

    const gammaSq = this.whiteningGamma * this.whiteningGamma;
    const rowOff = this.ring2DLen * nBins;
    let sumSnr = 0;
    let prevWRe = 0;
    let prevWIm = 0;
    let sumProdRe = 0;
    let sumProdIm = 0;

    // Single pass: soft-PHAT whitening, direct 2D passband write, and adjacent-bin group-delay coherence
    for (let b = 0; b < nBins; b++) {
      const invSig = this.invSigmas[b];
      const uRe = spec[baseIdx + b * 2] * invSig;
      const uIm = spec[baseIdx + b * 2 + 1] * invSig;
      const uSq = uRe * uRe + uIm * uIm;
      const invDenom = 1 / Math.sqrt(uSq + gammaSq);
      const wr = uRe * invDenom;
      const wi = uIm * invDenom;
      if (b > 0) {
        sumProdRe += wr * prevWRe + wi * prevWIm;
        sumProdIm += wi * prevWRe - wr * prevWIm;
      }
      prevWRe = wr;
      prevWIm = wi;
      const snrBin = Math.log1p(uSq * invDenom);
      this.ring2D[rowOff + b] = snrBin;
      sumSnr += snrBin;
    }

    const coherence = nBins <= 1 ? Math.min(1, Math.hypot(prevWRe, prevWIm)) : Math.min(1, Math.hypot(sumProdRe, sumProdIm) / (nBins - 1));
    this.envBuf[this.envLen++] = (sumSnr / nBins) * coherence;
    this.ring2DLen++;
  }
}
