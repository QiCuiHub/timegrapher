import sinPkg from '@stdlib/math-base-special-sin';
import cosPkg from '@stdlib/math-base-special-cos';
import absPkg from '@stdlib/math-base-special-abs';
import sqrtPkg from '@stdlib/math-base-special-sqrt';
import expPkg from '@stdlib/math-base-special-exp';
import log10Pkg from '@stdlib/math-base-special-log10';
import powPkg from '@stdlib/math-base-special-pow';
import atan2Pkg from '@stdlib/math-base-special-atan2';
import hypotPkg from '@stdlib/math-base-special-hypot';
import linspacePkg from '@stdlib/array-linspace';
import meanPkg from '@stdlib/stats-base-mean';
import stdevPkg from '@stdlib/stats-base-stdev';
import variancePkg from '@stdlib/stats-base-variance';
import maxPkg from '@stdlib/stats-base-max';
import minPkg from '@stdlib/stats-base-min';
import incrMMeanPkg from '@stdlib/stats-incr-mmean';
import incrMStdevPkg from '@stdlib/stats-incr-mstdev';
import uniformPkg from '@stdlib/random-base-uniform';
import normalPkg from '@stdlib/random-base-normal';
import mt19937Pkg from '@stdlib/random-base-mt19937';
import FFT from 'fft.js';
import kalmanFilterPkg from 'kalman-filter';

const { KalmanFilter, State } = kalmanFilterPkg;
import { SimpleLinearRegression } from 'ml-regression-simple-linear';
import mlMedian from 'ml-array-median';
import mlMean from 'ml-array-mean';
import mlStandardDeviation from 'ml-array-standard-deviation';
import mlMin from 'ml-array-min';
import mlMax from 'ml-array-max';
import savitzkyGolay from 'ml-savitzky-golay';
import {
  DEFAULT_RADON_BOOTSTRAP_BEATS,
  DEFAULT_STAGE2_MIN_PEAK_SNR_DB,
  DEFAULT_STAGE2_MIN_TWO_PEAK_CONCENTRATION,
  DEFAULT_STAGE2_MAX_BEAT_ERROR_MS,
  DEFAULT_STAGE2_PEAK_CORRIDOR_MS,
  DEFAULT_STAGE2_ENERGY_NOISE_SIGMA,
  DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
  DEFAULT_STAGE2_COMB_MIN_HARMONIC,
  DEFAULT_STAGE2_COMB_MAX_HARMONIC,
  DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
  TwoPeakCandidateConfig,
  evaluateTwoPeakConcentration,
  HarmonicCombCancellationOptions,
  cancelSubPeriodHarmonicComb,
  TimegrapherPllState,
  StreamingSpectralWhitener,
  TimegrapherStreamProcessor,
  streamClipThroughPipeline,
  StreamPipelineConfig,
  computeArrayMedian,
  DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG,
  estimateSampleClockDrift,
} from './dsp_pipeline/main';
import {
  PipelineCollator,
  regressWatchBeatPoints,
  runConsensusOlsBeatRegression,
  WatchTimegrapherRegressionOptions,
} from './frontend/main';
import { synthesizeWatchTimegrapherPcm, SyntheticWatchTimegrapherOptions } from './syntheticWatchPcm';

export type { TimegrapherPllState };
export {
  DEFAULT_RADON_BOOTSTRAP_BEATS,
  DEFAULT_STAGE2_MIN_PEAK_SNR_DB,
  DEFAULT_STAGE2_MIN_TWO_PEAK_CONCENTRATION,
  DEFAULT_STAGE2_MAX_BEAT_ERROR_MS,
  DEFAULT_STAGE2_PEAK_CORRIDOR_MS,
  DEFAULT_STAGE2_ENERGY_NOISE_SIGMA,
  DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
  DEFAULT_STAGE2_COMB_MIN_HARMONIC,
  DEFAULT_STAGE2_COMB_MAX_HARMONIC,
  DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
  evaluateTwoPeakConcentration,
  cancelSubPeriodHarmonicComb,
  StreamingSpectralWhitener,
  TimegrapherStreamProcessor,
  streamClipThroughPipeline,
  PipelineCollator,
  regressWatchBeatPoints,
  runConsensusOlsBeatRegression,
  synthesizeWatchTimegrapherPcm,
};

export interface SignalDataPoint {
  index: number;
  t: number;
  clean: number;
  noisy: number;
  filtered: number;
  envelope: number;
}

export interface SpectrumBin {
  bin: number;
  freq: number;
  magnitude: number;
  powerDb: number;
  phase: number;
}

export interface SignalSummary {
  count: number;
  mean: number;
  stdev: number;
  variance: number;
  min: number;
  max: number;
  rms: number;
  peakToPeak: number;
}

function toFloat64(arr: ArrayLike<number>): Float64Array {
  if (arr instanceof Float64Array) return arr;
  return Float64Array.from(arr);
}

/**
 * Window functions powered by @stdlib/math-base-special-cos
 */
export function hannWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  if (n <= 1) {
    if (n === 1) w[0] = 1;
    return w;
  }
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 * (1 - cosPkg((2 * Math.PI * i) / (n - 1)));
  }
  return w;
}

export function hammingWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  if (n <= 1) {
    if (n === 1) w[0] = 1;
    return w;
  }
  for (let i = 0; i < n; i++) {
    w[i] = 0.54 - 0.46 * cosPkg((2 * Math.PI * i) / (n - 1));
  }
  return w;
}

export function blackmanWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  if (n <= 1) {
    if (n === 1) w[0] = 1;
    return w;
  }
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / (n - 1);
    w[i] = 0.42 - 0.5 * cosPkg(a) + 0.08 * cosPkg(2 * a);
  }
  return w;
}

export function blackmanHarrisWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  if (n <= 1) {
    if (n === 1) w[0] = 1;
    return w;
  }
  const a0 = 0.35875;
  const a1 = 0.48829;
  const a2 = 0.14128;
  const a3 = 0.01168;
  for (let i = 0; i < n; i++) {
    const phase = (2 * Math.PI * i) / (n - 1);
    w[i] = a0 - a1 * cosPkg(phase) + a2 * cosPkg(2 * phase) - a3 * cosPkg(3 * phase);
  }
  return w;
}

export type FftWindowOption = boolean | 'hanning' | 'hann' | 'hamming' | 'blackman' | 'blackman-harris' | 'none';

/**
 * Real-input FFT powered by fft.js and @stdlib/math-base-special-*
 */
export function computeFFT(
  samples: ArrayLike<number>,
  sampleRate: number,
  windowOption: FftWindowOption = true,
  zeroPaddingFactor = 1,
): {
  bins: SpectrumBin[];
  dominantFreq: number;
  dominantPowerDb: number;
  fftSize: number;
  windowLength: number;
} {
  const rawLen = samples.length;
  let basePow2 = 1;
  while (basePow2 * 2 <= rawLen) {
    basePow2 *= 2;
  }
  const windowLength = Math.max(2, basePow2);
  const padFactor = zeroPaddingFactor === 4 ? 4 : zeroPaddingFactor === 2 ? 2 : 1;
  const fftSize = windowLength * padFactor;

  let win: Float64Array | null = null;
  if (windowOption === true || windowOption === 'hanning' || windowOption === 'hann') {
    win = hannWindow(windowLength);
  } else if (windowOption === 'hamming') {
    win = hammingWindow(windowLength);
  } else if (windowOption === 'blackman') {
    win = blackmanWindow(windowLength);
  } else if (windowOption === 'blackman-harris') {
    win = blackmanHarrisWindow(windowLength);
  }

  let coherentGain = 1;
  if (win) {
    coherentGain = Number(meanPkg(windowLength, win, 1)) || 1;
  }

  const realInput = new Float64Array(fftSize);
  for (let i = 0; i < windowLength; i++) {
    realInput[i] = (samples[i] ?? 0) * (win ? win[i] : 1);
  }

  const fft = new FFT(fftSize);
  const complexOut = new Float64Array(fftSize * 2);
  fft.realTransform(complexOut, realInput);

  const half = fftSize >> 1;
  const bins: SpectrumBin[] = [];
  let maxMag = -1;
  let dominantFreq = 0;
  let dominantPowerDb = -120;
  const normDenom = windowLength * coherentGain;

  for (let k = 0; k < half; k++) {
    const re = complexOut[k * 2];
    const im = complexOut[k * 2 + 1];
    const mag = (2 * hypotPkg(re, im)) / normDenom;
    const powerDb = 20 * log10Pkg(Math.max(mag, 1e-7));
    const freq = (k * sampleRate) / fftSize;
    const phase = atan2Pkg(im, re);

    bins.push({
      bin: k,
      freq: Number(freq.toFixed(2)),
      magnitude: Number(mag.toFixed(5)),
      powerDb: Number(powerDb.toFixed(2)),
      phase: Number(phase.toFixed(4)),
    });

    if (k > 0 && mag > maxMag) {
      maxMag = mag;
      dominantFreq = freq;
      dominantPowerDb = powerDb;
    }
  }

  return {
    bins,
    dominantFreq: Number(dominantFreq.toFixed(2)),
    dominantPowerDb: Number(dominantPowerDb.toFixed(2)),
    fftSize,
    windowLength,
  };
}

/**
 * Cascaded 2nd-order RC low-pass filter
 */
export function lowpassFilter(samples: ArrayLike<number>, cutoffHz: number, sampleRate: number): Float64Array {
  const n = samples.length;
  const out = new Float64Array(n);
  if (n === 0) return out;

  const dt = 1 / Math.max(1, sampleRate);
  const rc = 1 / (2 * Math.PI * Math.max(0.5, cutoffHz));
  const alpha = dt / (rc + dt);

  const stage1 = new Float64Array(n);
  stage1[0] = samples[0];
  for (let i = 1; i < n; i++) {
    stage1[i] = stage1[i - 1] + alpha * (samples[i] - stage1[i - 1]);
  }
  out[0] = stage1[0];
  for (let i = 1; i < n; i++) {
    out[i] = out[i - 1] + alpha * (stage1[i] - out[i - 1]);
  }
  return out;
}

export const DEFAULT_HIGHPASS_CUTOFF_HZ = 250;

/**
 * Zero-phase 4th-order Butterworth High-Pass Filter (default 250 Hz cutoff)
 */
export function highpassFilter(samples: ArrayLike<number>, cutoffHz = DEFAULT_HIGHPASS_CUTOFF_HZ, sampleRate = 48000): Float64Array {
  const n = samples.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  if (cutoffHz <= 0) {
    for (let i = 0; i < n; i++) out[i] = samples[i];
    return out;
  }

  const sr = Math.max(1000, Number.isFinite(sampleRate) ? sampleRate : 48000);
  const nyquist = sr * 0.5;
  const fc = Math.max(1, Math.min(cutoffHz * 0.78, nyquist * 0.92));

  const omega = (2 * Math.PI * fc) / sr;
  const sinW = sinPkg(omega);
  const cosW = cosPkg(omega);
  const q = Math.SQRT1_2;
  const alpha = sinW / (2 * q);

  const a0 = 1 + alpha;
  const nb0 = (1 + cosW) / 2 / a0;
  const nb1 = -(1 + cosW) / a0;
  const nb2 = (1 + cosW) / 2 / a0;
  const na1 = (-2 * cosW) / a0;
  const na2 = (1 - alpha) / a0;

  const typed = toFloat64(samples);
  const dcMean = Number(meanPkg(n, typed, 1)) || 0;

  const fwd = new Float64Array(n);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < n; i++) {
    const x0 = typed[i] - dcMean;
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    fwd[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }

  x1 = 0;
  x2 = 0;
  y1 = 0;
  y2 = 0;
  for (let i = n - 1; i >= 0; i--) {
    const x0 = fwd[i];
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }

  return out;
}

export function highpassFilter250Hz(samples: ArrayLike<number>, sampleRate = 48000): Float64Array {
  return highpassFilter(samples, DEFAULT_HIGHPASS_CUTOFF_HZ, sampleRate);
}

function computeRms(arr: ArrayLike<number>): number {
  const n = arr.length;
  if (n === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = arr[i];
    sumSq += v * v;
  }
  return sqrtPkg(sumSq / n);
}

function computeSummary(arr: ArrayLike<number>): SignalSummary {
  const f64 = toFloat64(arr);
  const n = f64.length;
  if (n === 0) {
    return {
      count: 0,
      mean: 0,
      stdev: 0,
      variance: 0,
      min: 0,
      max: 0,
      rms: 0,
      peakToPeak: 0,
    };
  }
  const m = Number(meanPkg(n, f64, 1));
  const sd = n > 1 ? Number(stdevPkg(n, 1, f64, 1)) : 0;
  const v = n > 1 ? Number(variancePkg(n, 1, f64, 1)) : 0;
  const mn = Number(minPkg(n, f64, 1));
  const mx = Number(maxPkg(n, f64, 1));
  const rms = computeRms(f64);
  return {
    count: n,
    mean: Number(m.toFixed(5)),
    stdev: Number(sd.toFixed(5)),
    variance: Number(v.toFixed(5)),
    min: Number(mn.toFixed(5)),
    max: Number(mx.toFixed(5)),
    rms: Number(rms.toFixed(5)),
    peakToPeak: Number((mx - mn).toFixed(5)),
  };
}

/**
 * Curated @stdlib + mljs namespace exposed inside notebook cells as `stdlib`
 */
export const stdlib = {
  TWO_PI: Math.PI * 2,
  PI: Math.PI,
  math: {
    sin: sinPkg,
    cos: cosPkg,
    abs: absPkg,
    sqrt: sqrtPkg,
    exp: expPkg,
    log10: log10Pkg,
    pow: powPkg,
    atan2: atan2Pkg,
    hypot: hypotPkg,
    base: {
      special: {
        sin: sinPkg,
        cos: cosPkg,
        abs: absPkg,
        sqrt: sqrtPkg,
        exp: expPkg,
        log10: log10Pkg,
        pow: powPkg,
        atan2: atan2Pkg,
        hypot: hypotPkg,
      },
    },
  },
  linspace: (start: number, stop: number, length: number): Float64Array => {
    const res = linspacePkg(start, stop, length);
    return toFloat64(res);
  },
  zeros: (length: number): Float64Array => {
    return new Float64Array(Math.max(0, Math.floor(length)));
  },
  ones: (length: number): Float64Array => {
    const out = new Float64Array(Math.max(0, Math.floor(length)));
    out.fill(1);
    return out;
  },
  random: {
    normal: (mu = 0, sigma = 1, seed = 12345) => {
      const randn = normalPkg.factory(mu, sigma, { seed });
      return () => Number(randn());
    },
    base: {
      uniform: uniformPkg,
      normal: normalPkg,
      mt19937: mt19937Pkg,
    },
  },
  ml: {
    KalmanFilter,
    State,
    SimpleLinearRegression,
    median: mlMedian,
    mean: mlMean,
    standardDeviation: mlStandardDeviation,
    min: mlMin,
    max: mlMax,
    savitzkyGolay,
  },
  stats: {
    mean: (arr: ArrayLike<number>): number => {
      const f64 = toFloat64(arr);
      return f64.length ? Number(meanPkg(f64.length, f64, 1)) : 0;
    },
    stdev: (arr: ArrayLike<number>): number => {
      const f64 = toFloat64(arr);
      return f64.length > 1 ? Number(stdevPkg(f64.length, 1, f64, 1)) : 0;
    },
    variance: (arr: ArrayLike<number>): number => {
      const f64 = toFloat64(arr);
      return f64.length > 1 ? Number(variancePkg(f64.length, 1, f64, 1)) : 0;
    },
    max: (arr: ArrayLike<number>): number => {
      const f64 = toFloat64(arr);
      return f64.length ? Number(maxPkg(f64.length, f64, 1)) : 0;
    },
    min: (arr: ArrayLike<number>): number => {
      const f64 = toFloat64(arr);
      return f64.length ? Number(minPkg(f64.length, f64, 1)) : 0;
    },
    rms: computeRms,
    median: computeArrayMedian,
    summary: computeSummary,
    incr: {
      mmean: (windowSize = 7) => incrMMeanPkg(Math.max(1, Math.floor(windowSize))),
      mstdev: (windowSize = 7) => incrMStdevPkg(Math.max(2, Math.floor(windowSize))),
    },
  },
  dsp: {
    FFT,
    KalmanFilter,
    State,
    fft: (samples: ArrayLike<number>, sampleRate: number, windowOption: FftWindowOption = true, zeroPaddingFactor = 1) =>
      computeFFT(samples, sampleRate, windowOption, zeroPaddingFactor).bins,
    lowpass: lowpassFilter,
    highpass: highpassFilter,
    highpass250Hz: highpassFilter250Hz,
    TimegrapherStreamProcessor,
    StreamingSpectralWhitener,
    streamClipThroughPipeline: (pcmSamples: ArrayLike<number>, config?: StreamPipelineConfig) =>
      streamClipThroughPipeline(pcmSamples, config),
    PipelineCollator,
    regressWatchBeatPoints: (
      extractionOrPoints: Parameters<typeof regressWatchBeatPoints>[0],
      options?: WatchTimegrapherRegressionOptions,
    ) => regressWatchBeatPoints(extractionOrPoints, options),
    runConsensusOlsBeatRegression,
    synthesizeWatchTimegrapherPcm: (options?: SyntheticWatchTimegrapherOptions) => synthesizeWatchTimegrapherPcm(options),
    evaluateTwoPeakConcentration: (
      profile: ArrayLike<number>,
      floorVal: number,
      sigma: number,
      cyclePeriodMs: number,
      config?: TwoPeakCandidateConfig,
    ) => evaluateTwoPeakConcentration(profile, floorVal, sigma, cyclePeriodMs, config),
    cancelSubPeriodHarmonicComb: (inputProfile: ArrayLike<number>, options: HarmonicCombCancellationOptions) =>
      cancelSubPeriodHarmonicComb(inputProfile, options),
    DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG,
    estimateSampleClockDrift,
    window: {
      hann: hannWindow,
      hamming: hammingWindow,
      blackman: blackmanWindow,
      blackmanHarris: blackmanHarrisWindow,
    },
  },
};
