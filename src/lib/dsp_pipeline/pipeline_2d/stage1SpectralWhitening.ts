import FFT from 'fft.js';
import * as consts from '../consts';
import { clamp, roundTo } from '../sharedMath';
import type { SoftSpectralWhiteningOptions, Stage1StreamMeta, Stage1WhiteningInput } from '../types';

// ============================================================================
// STAGE 1: CAUSAL STREAMING SHORT-WINDOW STFT & SOFT SPECTRAL WHITENING
// ============================================================================

export interface StreamingSpectralWhitenerOptions extends SoftSpectralWhiteningOptions {
  /** Initial warm-up span (sec) before first Rayleigh noise floor lock (defaults to STAGE1_LOCAL_NOISE_BLOCK_SEC) */
  warmupSec?: number;
}

/**
 * Single-pass causal Stage 1 STFT & Soft-PHAT + Group-Delay Coherence whitener.
 *
 * - Ingests raw PCM chunks directly (no pre-HPF needed; the 2.5 ms Hann window + passband bin selection
 *   suppresses < 250 Hz DC/hum by > 70 dB at 4 kHz).
 * - Buffers raw passband complex bins briefly during initial warm-up (<= min(2.5 s, bootstrapWindowSec))
 *   so frame 0 starts with an exact Rayleigh median noise floor at zero extra block latency.
 * - Maintains a rolling 2.5 s subsampled magnitude ring buffer updating per-bin invSigmas every 1.25 s,
 *   and stores 2,000 Hz whitened envelope frames in a bounded 60 s sliding buffer with monotonic `baseFrameIndex`.
 */
export class StreamingSpectralWhitener {
  public readonly sampleRate: number;
  public readonly winSamples: number;
  public readonly fftSize: number;
  public readonly winOffset: number;
  public readonly hopSize: number;
  public readonly frameRateHz: number;
  public readonly windowDurationMs: number;

  private fMinHz: number;
  private fMaxHz: number;
  private whiteningGamma: number;
  private gammaSq: number;
  private minBin: number;
  private maxBin: number;
  private activePassbandBins: number;

  private readonly hann: Float64Array;
  private readonly fft: FFT;
  private readonly winSlice: Float64Array;
  private readonly specOut: Float64Array;

  // PCM overlap carry buffer
  private pcmBuf: Float64Array;
  private pcmLen = 0;
  private totalSamplesIngested = 0;

  // Bounded sliding 2,000 Hz frameEnvelope buffer
  private readonly retentionFrames: number;
  private readonly compactStepFrames: number;
  private readonly envBuf: Float64Array;
  private envLen = 0;
  private baseFrameIndex = 0;

  // Bounded sliding 2,000 Hz 2D passband ring (unified with fMinHz..fMaxHz) for locked 2D Wiener folding
  private readonly retentionFrames2D: number;
  private readonly compactStepFrames2D: number;
  private ring2D: Float32Array;
  private ring2DLen = 0;
  private baseFrameIndex2D = 0;
  private frameSnrScratch: Float32Array;

  // Causal rolling 2.5 s Rayleigh median noise tracker
  private readonly noiseRingCapacity: number;
  private readonly noiseUpdateIntervalFrames: number;
  private readonly invSigmaSmoothFrames: number;
  private noiseRing: Float32Array;
  private noiseRingHead = 0;
  private noiseRingCount = 0;
  private binScratch: Float64Array;
  private rawFramesSinceNoiseReset = 0;
  private framesSinceLastNoiseUpdate = 0;

  private prevInvSigmas: Float64Array;
  private nextInvSigmas: Float64Array;
  private curInvSigmas: Float64Array;
  private interpStartFrame = 0;
  private interpEndFrame = 0;

  private wRe: Float64Array;
  private wIm: Float64Array;

  // Initial warm-up complex bin buffer (freed immediately once warmed up)
  private warmupTargetFrames: number;
  private isWarmedUp = false;
  private warmupCap = 0;
  private warmupCount = 0;
  private warmupRe: Float32Array | null = null;
  private warmupIm: Float32Array | null = null;

  constructor(options: StreamingSpectralWhitenerOptions = {}) {
    this.sampleRate = Math.max(8000, Number.isFinite(options.sampleRate) ? Number(options.sampleRate) : consts.DEFAULT_SAMPLE_RATE_HZ);
    const requestedWindowMs = clamp(
      Number.isFinite(options.windowDurationMs) ? Number(options.windowDurationMs) : consts.DEFAULT_STAGE1_WINDOW_DURATION_MS,
      1.5,
      8.0,
    );

    this.winSamples = clamp(Math.round((this.sampleRate * requestedWindowMs) / consts.MS_PER_SEC), 16, 2048);
    let fftSize = 64;
    while (fftSize < this.winSamples && fftSize < 2048) fftSize <<= 1;
    this.fftSize = fftSize;
    this.windowDurationMs = roundTo((this.winSamples / this.sampleRate) * consts.MS_PER_SEC, 3);
    this.winOffset = Math.floor((this.fftSize - this.winSamples) / 2);
    this.hopSize = clamp(Math.round(this.sampleRate / consts.DEFAULT_STAGE2_FOLD_RATE_HZ), 12, this.fftSize >> 1);
    this.frameRateHz = this.sampleRate / this.hopSize;

    this.hann = Float64Array.from(
      { length: this.winSamples },
      (_, i) => 0.5 * (1 - Math.cos((2 * Math.PI * i) / Math.max(1, this.winSamples - 1))),
    );
    this.fft = new FFT(this.fftSize);
    this.winSlice = new Float64Array(this.fftSize);
    this.specOut = new Float64Array(this.fftSize * 2);

    this.pcmBuf = new Float64Array(Math.max(this.fftSize * 4, consts.STREAM_PCM_INTERNAL_SLICE_SAMPLES + this.fftSize));

    this.retentionFrames = Math.max(1024, Math.round(consts.STREAM_ENVELOPE_RETENTION_SEC * this.frameRateHz));
    this.compactStepFrames = Math.max(256, Math.round(consts.STREAM_ENVELOPE_COMPACT_STEP_SEC * this.frameRateHz));
    this.envBuf = new Float64Array(this.retentionFrames + this.compactStepFrames);
    this.retentionFrames2D = Math.max(512, Math.round(consts.STREAM_2D_RING_RETENTION_SEC * this.frameRateHz));
    this.compactStepFrames2D = Math.max(256, Math.round(consts.STREAM_2D_RING_COMPACT_STEP_SEC * this.frameRateHz));

    this.noiseRingCapacity = Math.max(
      64,
      Math.round((consts.STAGE1_LOCAL_NOISE_BLOCK_SEC * this.frameRateHz) / consts.STREAM_NOISE_SUBSAMPLE_STRIDE),
    );
    this.noiseUpdateIntervalFrames = Math.max(64, Math.round(consts.STREAM_NOISE_UPDATE_INTERVAL_SEC * this.frameRateHz));
    this.invSigmaSmoothFrames = Math.max(32, Math.round(0.25 * this.frameRateHz));
    this.binScratch = new Float64Array(this.noiseRingCapacity);

    const reqWarmupSec = Number.isFinite(options.warmupSec) ? Number(options.warmupSec) : consts.STAGE1_LOCAL_NOISE_BLOCK_SEC;
    this.warmupTargetFrames = clamp(
      Math.round(reqWarmupSec * this.frameRateHz),
      64,
      Math.round(consts.STAGE1_LOCAL_NOISE_BLOCK_SEC * this.frameRateHz),
    );

    const resolved = this.resolvePassbandAndGamma(options);
    this.fMinHz = resolved.fMinHz;
    this.fMaxHz = resolved.fMaxHz;
    this.whiteningGamma = resolved.whiteningGamma;
    this.gammaSq = this.whiteningGamma * this.whiteningGamma;
    this.minBin = resolved.minBin;
    this.maxBin = resolved.maxBin;
    this.activePassbandBins = resolved.activePassbandBins;

    this.noiseRing = new Float32Array(this.noiseRingCapacity * this.activePassbandBins);
    this.prevInvSigmas = new Float64Array(this.activePassbandBins);
    this.nextInvSigmas = new Float64Array(this.activePassbandBins);
    this.curInvSigmas = new Float64Array(this.activePassbandBins);
    this.wRe = new Float64Array(this.activePassbandBins);
    this.wIm = new Float64Array(this.activePassbandBins);
    this.ring2D = new Float32Array((this.retentionFrames2D + this.compactStepFrames2D) * this.activePassbandBins);
    this.frameSnrScratch = new Float32Array(this.activePassbandBins);

    this.allocateWarmupBuffers(this.warmupTargetFrames);
  }

  private resolvePassbandAndGamma(options: Partial<SoftSpectralWhiteningOptions>) {
    const nyquist = this.sampleRate * 0.5;
    const maxFMax = nyquist * 0.96;
    const fMinHz = clamp(
      Number.isFinite(options.fMinHz) ? Number(options.fMinHz) : (this.fMinHz ?? consts.DEFAULT_STAGE1_FMIN_HZ),
      200,
      Math.max(200, Math.min(nyquist * 0.85, maxFMax - 500)),
    );
    const fMaxHz = clamp(
      Number.isFinite(options.fMaxHz) ? Number(options.fMaxHz) : (this.fMaxHz ?? consts.DEFAULT_STAGE1_FMAX_HZ),
      Math.min(maxFMax, fMinHz + 500),
      maxFMax,
    );
    const whiteningGamma = clamp(
      Number.isFinite(options.whiteningGamma) ? Number(options.whiteningGamma) : (this.whiteningGamma ?? consts.DEFAULT_WHITENING_GAMMA),
      0.5,
      6.0,
    );
    const minBin = Math.max(1, Math.floor((fMinHz * this.fftSize) / this.sampleRate));
    const maxBin = Math.min((this.fftSize >> 1) - 1, Math.ceil((fMaxHz * this.fftSize) / this.sampleRate));
    const activePassbandBins = Math.max(1, maxBin - minBin + 1);
    return { fMinHz, fMaxHz, whiteningGamma, minBin, maxBin, activePassbandBins };
  }

  private allocateWarmupBuffers(targetFrames: number): void {
    const cap = Math.max(64, targetFrames);
    this.warmupCap = cap;
    this.warmupCount = 0;
    this.warmupRe = new Float32Array(cap * this.activePassbandBins);
    this.warmupIm = new Float32Array(cap * this.activePassbandBins);
    this.isWarmedUp = false;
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
        data: this.ring2D.subarray(0, this.ring2DLen * this.activePassbandBins),
        numFrames: this.ring2DLen,
        numBins: this.activePassbandBins,
        minBin: this.minBin,
        baseFrameIndex: this.baseFrameIndex2D,
        totalFrames: this.totalFrames,
      },
    };
  }

  /**
   * Updates passband or whitening regularization seamlessly mid-stream without resetting
   * `totalFrames` or `baseFrameIndex`.
   */
  public updateParams(partial: Partial<Pick<SoftSpectralWhiteningOptions, 'fMinHz' | 'fMaxHz' | 'whiteningGamma'>>): boolean {
    const resolved = this.resolvePassbandAndGamma({
      fMinHz: partial.fMinHz ?? this.fMinHz,
      fMaxHz: partial.fMaxHz ?? this.fMaxHz,
      whiteningGamma: partial.whiteningGamma ?? this.whiteningGamma,
    });
    const binsChanged = resolved.minBin !== this.minBin || resolved.maxBin !== this.maxBin;
    const anyChanged =
      binsChanged || resolved.fMinHz !== this.fMinHz || resolved.fMaxHz !== this.fMaxHz || resolved.whiteningGamma !== this.whiteningGamma;

    if (!anyChanged) return false;

    this.fMinHz = resolved.fMinHz;
    this.fMaxHz = resolved.fMaxHz;
    this.whiteningGamma = resolved.whiteningGamma;
    this.gammaSq = this.whiteningGamma * this.whiteningGamma;

    if (binsChanged) {
      // Flush any pending warmup frames under old bins before switching passband
      if (!this.isWarmedUp && this.warmupCount > 0) {
        this.finalizeWarmup();
      }
      this.minBin = resolved.minBin;
      this.maxBin = resolved.maxBin;
      this.activePassbandBins = resolved.activePassbandBins;
      this.noiseRing = new Float32Array(this.noiseRingCapacity * this.activePassbandBins);
      this.noiseRingHead = 0;
      this.noiseRingCount = 0;
      this.rawFramesSinceNoiseReset = 0;
      this.framesSinceLastNoiseUpdate = 0;
      this.prevInvSigmas = new Float64Array(this.activePassbandBins);
      this.nextInvSigmas = new Float64Array(this.activePassbandBins);
      this.curInvSigmas = new Float64Array(this.activePassbandBins);
      this.wRe = new Float64Array(this.activePassbandBins);
      this.wIm = new Float64Array(this.activePassbandBins);
      this.ring2D = new Float32Array((this.retentionFrames2D + this.compactStepFrames2D) * this.activePassbandBins);
      this.frameSnrScratch = new Float32Array(this.activePassbandBins);
      this.ring2DLen = 0;
      this.baseFrameIndex2D = this.totalFrames;

      // Brief 0.5 s re-warmup for the newly selected passband bins
      const reWarmupFrames = Math.min(this.warmupTargetFrames, Math.max(64, Math.round(0.5 * this.frameRateHz)));
      this.warmupTargetFrames = reWarmupFrames;
      this.allocateWarmupBuffers(reWarmupFrames);
    }

    return true;
  }

  public reset(warmupSec?: number): void {
    this.pcmLen = 0;
    this.totalSamplesIngested = 0;
    this.envLen = 0;
    this.baseFrameIndex = 0;
    this.ring2DLen = 0;
    this.baseFrameIndex2D = 0;
    this.noiseRingHead = 0;
    this.noiseRingCount = 0;
    this.rawFramesSinceNoiseReset = 0;
    this.framesSinceLastNoiseUpdate = 0;
    this.interpStartFrame = 0;
    this.interpEndFrame = 0;
    this.prevInvSigmas.fill(0);
    this.nextInvSigmas.fill(0);
    this.curInvSigmas.fill(0);

    if (warmupSec !== undefined && Number.isFinite(warmupSec)) {
      this.warmupTargetFrames = clamp(
        Math.round(warmupSec * this.frameRateHz),
        64,
        Math.round(consts.STAGE1_LOCAL_NOISE_BLOCK_SEC * this.frameRateHz),
      );
    }
    this.allocateWarmupBuffers(this.warmupTargetFrames);
  }

  /**
   * Ingests a chunk of raw PCM samples and returns the number of new whitened 2,000 Hz frames emitted.
   */
  public push(pcmSamples: ArrayLike<number>): number {
    const chunkLen = pcmSamples.length;
    if (chunkLen === 0) return 0;

    this.totalSamplesIngested += chunkLen;

    const needed = this.pcmLen + chunkLen;
    if (needed > this.pcmBuf.length) {
      const nextBuf = new Float64Array(Math.max(needed, this.pcmBuf.length * 2));
      nextBuf.set(this.pcmBuf.subarray(0, this.pcmLen), 0);
      this.pcmBuf = nextBuf;
    }
    for (let i = 0; i < chunkLen; i++) {
      this.pcmBuf[this.pcmLen + i] = pcmSamples[i];
    }
    this.pcmLen = needed;

    const prevEmitted = this.totalFrames;
    let readPos = 0;

    while (readPos + this.fftSize <= this.pcmLen) {
      for (let i = 0; i < this.winSamples; i++) {
        this.winSlice[this.winOffset + i] = this.pcmBuf[readPos + this.winOffset + i] * this.hann[i];
      }
      this.fft.realTransform(this.specOut, this.winSlice);
      this.processStftFrame();
      readPos += this.hopSize;
    }

    if (readPos > 0) {
      const rem = this.pcmLen - readPos;
      if (rem > 0) {
        this.pcmBuf.copyWithin(0, readPos, this.pcmLen);
      }
      this.pcmLen = rem;
    }

    return this.totalFrames - prevEmitted;
  }

  /**
   * Forces emission of any frames buffered in the initial warm-up window (used at end of finite clips).
   */
  public flush(): number {
    const prevEmitted = this.totalFrames;
    if (!this.isWarmedUp && this.warmupCount > 0) {
      this.finalizeWarmup();
    }
    return this.totalFrames - prevEmitted;
  }

  private processStftFrame(): void {
    const nBins = this.activePassbandBins;
    const minBin = this.minBin;
    const spec = this.specOut;

    const shouldRecordNoise = !this.isWarmedUp
      ? this.warmupCount < this.noiseRingCapacity || this.rawFramesSinceNoiseReset % consts.STREAM_NOISE_SUBSAMPLE_STRIDE === 0
      : this.rawFramesSinceNoiseReset % consts.STREAM_NOISE_SUBSAMPLE_STRIDE === 0;
    this.rawFramesSinceNoiseReset++;

    if (shouldRecordNoise) {
      const ringBase = this.noiseRingHead * nBins;
      for (let b = 0; b < nBins; b++) {
        const k = minBin + b;
        const re = spec[k * 2];
        const im = spec[k * 2 + 1];
        this.noiseRing[ringBase + b] = Math.sqrt(re * re + im * im);
      }
      this.noiseRingHead = (this.noiseRingHead + 1) % this.noiseRingCapacity;
      if (this.noiseRingCount < this.noiseRingCapacity) {
        this.noiseRingCount++;
      }
    }

    if (!this.isWarmedUp) {
      if (this.warmupCount >= this.warmupCap) {
        const nextCap = Math.max(this.warmupCap * 2, this.warmupTargetFrames);
        const nextRe = new Float32Array(nextCap * nBins);
        const nextIm = new Float32Array(nextCap * nBins);
        if (this.warmupRe && this.warmupIm) {
          nextRe.set(this.warmupRe.subarray(0, this.warmupCount * nBins));
          nextIm.set(this.warmupIm.subarray(0, this.warmupCount * nBins));
        }
        this.warmupRe = nextRe;
        this.warmupIm = nextIm;
        this.warmupCap = nextCap;
      }
      const base = this.warmupCount * nBins;
      const wReBuf = this.warmupRe!;
      const wImBuf = this.warmupIm!;
      for (let b = 0; b < nBins; b++) {
        const k = minBin + b;
        wReBuf[base + b] = spec[k * 2];
        wImBuf[base + b] = spec[k * 2 + 1];
      }
      this.warmupCount++;

      if (this.warmupCount >= this.warmupTargetFrames) {
        this.finalizeWarmup();
      }
      return;
    }

    this.framesSinceLastNoiseUpdate++;
    if (this.framesSinceLastNoiseUpdate >= this.noiseUpdateIntervalFrames) {
      this.framesSinceLastNoiseUpdate = 0;
      const freshInvSigmas = this.computeRayleighInvSigmas();
      this.prevInvSigmas.set(this.curInvSigmas);
      this.nextInvSigmas.set(freshInvSigmas);
      this.interpStartFrame = this.totalFrames;
      this.interpEndFrame = this.totalFrames + this.invSigmaSmoothFrames;
    }

    this.refreshInterpolatedInvSigmas(this.totalFrames);
    const envVal = this.scorePassbandFromSpec(spec, this.curInvSigmas);
    this.appendEnvelopeFrame(envVal);
  }

  private finalizeWarmup(): void {
    const nBins = this.activePassbandBins;
    const invSigmas = this.computeRayleighInvSigmas();
    this.prevInvSigmas.set(invSigmas);
    this.nextInvSigmas.set(invSigmas);
    this.curInvSigmas.set(invSigmas);
    this.interpStartFrame = this.totalFrames;
    this.interpEndFrame = this.totalFrames;
    this.framesSinceLastNoiseUpdate = 0;

    const wReBuf = this.warmupRe;
    const wImBuf = this.warmupIm;
    if (wReBuf && wImBuf) {
      for (let f = 0; f < this.warmupCount; f++) {
        const base = f * nBins;
        const envVal = this.scorePassbandFromBuffers(wReBuf, wImBuf, base, invSigmas);
        this.appendEnvelopeFrame(envVal);
      }
    }

    this.warmupRe = null;
    this.warmupIm = null;
    this.warmupCount = 0;
    this.warmupCap = 0;
    this.isWarmedUp = true;
  }

  private computeRayleighInvSigmas(): Float64Array {
    const nBins = this.activePassbandBins;
    const len = this.noiseRingCount;
    if (len === 0) {
      return new Float64Array(nBins).fill(1 / consts.EPS_NOISE_FLOOR);
    }

    const midIdx = len >> 1;
    const isOdd = len % 2 === 1;
    const rawSigmas = new Float64Array(nBins);
    const slice = this.binScratch.subarray(0, len);

    for (let b = 0; b < nBins; b++) {
      for (let i = 0; i < len; i++) {
        slice[i] = this.noiseRing[i * nBins + b];
      }
      slice.sort();
      const magMed = isOdd ? slice[midIdx] : 0.5 * (slice[midIdx - 1] + slice[midIdx]);
      rawSigmas[b] = magMed / consts.RAYLEIGH_MEDIAN_FACTOR;
    }

    const refSigma = Float64Array.from(rawSigmas).sort()[Math.floor(consts.STAGE1_REF_SIGMA_QUANTILE * (nBins - 1))] ?? 0;
    const deadThresh = refSigma * consts.STAGE1_DEAD_BIN_RATIO;
    const minLiveSigma = Math.max(consts.EPS_NOISE_FLOOR, refSigma * consts.STAGE1_MIN_SIGMA_RATIO);
    const hasLiveBin = refSigma <= 1e-6 || rawSigmas.some((raw) => raw >= deadThresh);

    return Float64Array.from(rawSigmas, (raw) => (hasLiveBin && refSigma > 1e-6 && raw < deadThresh ? 0 : 1 / Math.max(minLiveSigma, raw)));
  }

  private refreshInterpolatedInvSigmas(frameIdx: number): void {
    const span = this.interpEndFrame - this.interpStartFrame;
    if (span <= 0 || frameIdx >= this.interpEndFrame) {
      this.curInvSigmas.set(this.nextInvSigmas);
      return;
    }
    const alpha = clamp((frameIdx - this.interpStartFrame) / span, 0, 1);
    const oneMinusAlpha = 1 - alpha;
    const nBins = this.activePassbandBins;
    for (let b = 0; b < nBins; b++) {
      this.curInvSigmas[b] = this.prevInvSigmas[b] * oneMinusAlpha + this.nextInvSigmas[b] * alpha;
    }
  }

  private scorePassbandFromSpec(spec: Float64Array, invSigmas: Float64Array): number {
    const nBins = this.activePassbandBins;
    const minBin = this.minBin;
    const gammaSq = this.gammaSq;
    const wRe = this.wRe;
    const wIm = this.wIm;
    const snrScratch = this.frameSnrScratch;

    let sumWhitenedSnr = 0;
    for (let b = 0; b < nBins; b++) {
      const k = minBin + b;
      const invSig = invSigmas[b];
      const uRe = spec[k * 2] * invSig;
      const uIm = spec[k * 2 + 1] * invSig;
      const uSq = uRe * uRe + uIm * uIm;
      const invDenom = 1 / Math.sqrt(uSq + gammaSq);
      wRe[b] = uRe * invDenom;
      wIm[b] = uIm * invDenom;
      const snrBin = Math.log1p(uSq * invDenom);
      snrScratch[b] = snrBin;
      sumWhitenedSnr += snrBin;
    }

    return this.computeCoherenceWeightedEnvelope(sumWhitenedSnr);
  }

  private scorePassbandFromBuffers(reBuf: Float32Array, imBuf: Float32Array, base: number, invSigmas: Float64Array): number {
    const nBins = this.activePassbandBins;
    const gammaSq = this.gammaSq;
    const wRe = this.wRe;
    const wIm = this.wIm;
    const snrScratch = this.frameSnrScratch;

    let sumWhitenedSnr = 0;
    for (let b = 0; b < nBins; b++) {
      const invSig = invSigmas[b];
      const uRe = reBuf[base + b] * invSig;
      const uIm = imBuf[base + b] * invSig;
      const uSq = uRe * uRe + uIm * uIm;
      const invDenom = 1 / Math.sqrt(uSq + gammaSq);
      wRe[b] = uRe * invDenom;
      wIm[b] = uIm * invDenom;
      const snrBin = Math.log1p(uSq * invDenom);
      snrScratch[b] = snrBin;
      sumWhitenedSnr += snrBin;
    }

    return this.computeCoherenceWeightedEnvelope(sumWhitenedSnr);
  }

  private computeCoherenceWeightedEnvelope(sumWhitenedSnr: number): number {
    const nBins = this.activePassbandBins;
    const wRe = this.wRe;
    const wIm = this.wIm;

    let coherence = 0;
    if (nBins <= 1) {
      coherence = Math.min(1.0, Math.sqrt(wRe[0] * wRe[0] + wIm[0] * wIm[0]));
    } else {
      let sumProdRe = 0;
      let sumProdIm = 0;
      const pairs = nBins - 1;
      for (let b = 0; b < pairs; b++) {
        sumProdRe += wRe[b + 1] * wRe[b] + wIm[b + 1] * wIm[b];
        sumProdIm += wIm[b + 1] * wRe[b] - wRe[b + 1] * wIm[b];
      }
      coherence = Math.min(1.0, Math.sqrt(sumProdRe * sumProdRe + sumProdIm * sumProdIm) / pairs);
    }

    return (sumWhitenedSnr / nBins) * coherence;
  }

  private appendEnvelopeFrame(val: number): void {
    if (this.envLen >= this.envBuf.length) {
      const dropCount = this.envLen - this.retentionFrames;
      if (dropCount > 0) {
        this.envBuf.copyWithin(0, dropCount, this.envLen);
        this.envLen -= dropCount;
        this.baseFrameIndex += dropCount;
      }
    }
    this.envBuf[this.envLen++] = val;

    const nBins = this.activePassbandBins;
    const cap2D = this.retentionFrames2D + this.compactStepFrames2D;
    if (this.ring2DLen >= cap2D) {
      const drop2D = this.ring2DLen - this.retentionFrames2D;
      if (drop2D > 0) {
        this.ring2D.copyWithin(0, drop2D * nBins, this.ring2DLen * nBins);
        this.ring2DLen -= drop2D;
        this.baseFrameIndex2D += drop2D;
      }
    }
    this.ring2D.set(this.frameSnrScratch, this.ring2DLen * nBins);
    this.ring2DLen++;
  }
}
