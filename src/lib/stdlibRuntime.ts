import sinPkg from '@stdlib/math-base-special-sin';
import cosPkg from '@stdlib/math-base-special-cos';
import sqrtPkg from '@stdlib/math-base-special-sqrt';
import log10Pkg from '@stdlib/math-base-special-log10';
import hypotPkg from '@stdlib/math-base-special-hypot';
import meanPkg from '@stdlib/stats-base-mean';
import stdevPkg from '@stdlib/stats-base-stdev';
import FFT from 'fft.js';

export interface SpectrumBin {
  bin: number;
  freq: number;
  magnitude: number;
  powerDb: number;
}

export interface SignalSummary {
  rms: number;
  stdev: number;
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

export type FftWindowOption = boolean | 'hanning' | 'blackman-harris';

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
  fftSize: number;
} {
  const rawLen = samples.length;
  let basePow2 = 1;
  while (basePow2 * 2 <= rawLen) {
    basePow2 *= 2;
  }
  const windowLength = Math.max(2, basePow2);
  const padFactor = zeroPaddingFactor === 8 ? 8 : zeroPaddingFactor === 4 ? 4 : zeroPaddingFactor === 2 ? 2 : 1;
  const fftSize = windowLength * padFactor;

  let win: Float64Array | null = null;
  if (windowOption === true || windowOption === 'hanning') {
    win = hannWindow(windowLength);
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
  const normDenom = windowLength * coherentGain;

  for (let k = 0; k < half; k++) {
    const re = complexOut[k * 2];
    const im = complexOut[k * 2 + 1];
    const mag = (2 * hypotPkg(re, im)) / normDenom;
    const powerDb = 20 * log10Pkg(Math.max(mag, 1e-7));
    const freq = (k * sampleRate) / fftSize;

    bins.push({
      bin: k,
      freq: Number(freq.toFixed(2)),
      magnitude: Number(mag.toFixed(5)),
      powerDb: Number(powerDb.toFixed(2)),
    });
  }

  return { bins, fftSize };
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

export function computeRms(arr: ArrayLike<number>): number {
  const n = arr.length;
  if (n === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = arr[i];
    sumSq += v * v;
  }
  return sqrtPkg(sumSq / n);
}

export function computeSignalSummary(arr: ArrayLike<number>): SignalSummary {
  const f64 = toFloat64(arr);
  const n = f64.length;
  if (n === 0) {
    return { rms: 0, stdev: 0 };
  }
  const sd = n > 1 ? Number(stdevPkg(n, 1, f64, 1)) : 0;
  const rms = computeRms(f64);
  return {
    rms: Number(rms.toFixed(5)),
    stdev: Number(sd.toFixed(5)),
  };
}
