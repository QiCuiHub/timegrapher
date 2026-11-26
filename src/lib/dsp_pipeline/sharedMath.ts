import absPkg from '@stdlib/math-base-special-abs';
import { median as d3Median } from 'd3';
import * as consts from './consts';

const floor = Math.floor;

export function computeArrayMedian(values: ArrayLike<number>): number {
  const n = values.length;
  if (n === 0) return 0;
  if (n === 1) return Number(values[0]);
  const iterable = Symbol.iterator in values ? (values as Iterable<number>) : Array.from(values);
  return d3Median(iterable) ?? 0;
}

/** O(n log n) 1D MSAC consensus center minimizing sum_i min((v_i - c)^2, radius^2). */
export function findConsensusValue1D(values: ReadonlyArray<number>, radius: number, tiebreakRef?: number): number {
  const n = values.length;
  if (n <= 1) return values[0] ?? 0;

  const sorted = Float64Array.from(values).sort();
  const prefSum = new Float64Array(n + 1);
  const prefSq = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    prefSum[i + 1] = prefSum[i] + sorted[i];
    prefSq[i + 1] = prefSq[i] + sorted[i] * sorted[i];
  }

  const r = Math.max(0, radius);
  const rSq = r * r;
  let bestLoss = Infinity;
  let bestCenter = sorted[0];
  const evalWin = (l: number, rExcl: number) => {
    const cnt = rExcl - l;
    if (cnt <= 0) return;
    const sum = prefSum[rExcl] - prefSum[l];
    const sq = prefSq[rExcl] - prefSq[l];
    const c = clamp(sum / cnt, sorted[rExcl - 1] - r, sorted[l] + r);
    const loss = Math.max(0, sq - 2 * c * sum + cnt * c * c) + (n - cnt) * rSq;
    const closer = tiebreakRef !== undefined && absPkg(c - tiebreakRef) < absPkg(bestCenter - tiebreakRef);
    if (loss < bestLoss - 1e-12 || (absPkg(loss - bestLoss) <= 1e-12 && closer)) {
      bestLoss = loss;
      bestCenter = c;
    }
  };

  for (let i = 0, lPtr = 0, rPtr = 0, mRight = 0; i < n; i++) {
    while (lPtr < i && sorted[i] - sorted[lPtr] > r) lPtr++;
    while (rPtr < n && sorted[rPtr] - sorted[i] <= r) rPtr++;
    evalWin(lPtr, rPtr);
    while (mRight < n && sorted[mRight] - sorted[i] <= 2 * r) mRight++;
    evalWin(i, mRight);
  }
  return bestCenter;
}

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export const roundTo = (v: number, digits: number): number => Number(v.toFixed(digits));

export const wrapMod = (x: number, n: number): number => {
  const r = ((x % n) + n) % n;
  return r >= n ? 0 : r;
};

export const toSnrDb = (signal: number, noise: number): number => (signal > noise ? roundTo(20 * Math.log10(signal / noise), 2) : 0);

export function computeMadSigma(values: ArrayLike<number>, med: number, scratch?: Float64Array): number {
  const n = values.length;
  if (n === 0) return consts.EPS_SIGMA;
  const devs = scratch && scratch.length >= n ? scratch.subarray(0, n) : new Float64Array(n);
  for (let i = 0; i < n; i++) {
    devs[i] = absPkg(values[i] - med);
  }
  return Math.max(consts.EPS_SIGMA, consts.MAD_TO_STD_FACTOR * computeArrayMedian(devs));
}

export function computeMedianAndMadSigma(values: ArrayLike<number>, scratch?: Float64Array): { med: number; sigma: number } {
  const med = computeArrayMedian(values);
  return { med, sigma: computeMadSigma(values, med, scratch) };
}

export function findPeakBin(arr: ArrayLike<number>, initMax = -Infinity): { bin: number; val: number } {
  let bin = 0;
  let val = initMax;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] > val) {
      val = arr[i];
      bin = i;
    }
  }
  return { bin, val };
}

/** Fast 4-tap Catmull-Rom cubic interpolation (clamped or periodic circular). */
export function sampleCatmullRom(arr: ArrayLike<number>, x: number, circular = false, clampNonNegative = true): number {
  const n = arr.length;
  if (n === 0) return 0;
  let i1: number;
  let t: number;
  let i0: number;
  let i2: number;
  let i3: number;
  if (circular) {
    const idx = wrapMod(x, n);
    i1 = floor(idx);
    t = idx - i1;
    i0 = (i1 - 1 + n) % n;
    i2 = (i1 + 1) % n;
    i3 = (i1 + 2) % n;
  } else {
    if (x < 0 || x > n - 1) return 0;
    i1 = floor(x);
    t = x - i1;
    i0 = Math.max(0, i1 - 1);
    i2 = Math.min(n - 1, i1 + 1);
    i3 = Math.min(n - 1, i1 + 2);
  }
  const p0 = Number(arr[i0]);
  const p1 = Number(arr[i1]);
  const p2 = Number(arr[i2]);
  const p3 = Number(arr[i3]);
  const t2 = t * t;
  const t3 = t2 * t;
  const v = 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
  return clampNonNegative ? (v > 0 ? v : 0) : v;
}

export function sampleLinearCircular(arr: ArrayLike<number>, floatIdx: number): number {
  const n = arr.length;
  if (n === 0) return 0;
  const idx = wrapMod(floatIdx, n);
  const i0 = floor(idx);
  const i1 = (i0 + 1) % n;
  const frac = idx - i0;
  return arr[i0] * (1 - frac) + arr[i1] * frac;
}

export function circularBinDistance(a: number, b: number, nBins: number): number {
  let d = (((a - b) % nBins) + nBins) % nBins;
  if (d > nBins * 0.5) d -= nBins;
  return d;
}

/**
 * Parabolic 3-point interpolation around a discrete sample index `peakIdx`
 */
export function refineParabolicPeakIndex(
  arr: ArrayLike<number>,
  peakIdx: number,
  circular = false,
): { exactIndex: number; peakValue: number } {
  const n = arr.length;
  if (n < 3 || (!circular && (peakIdx <= 0 || peakIdx >= n - 1))) {
    return { exactIndex: peakIdx, peakValue: Number(arr[peakIdx] ?? 0) };
  }
  const y0 = Number(arr[(peakIdx - 1 + n) % n]);
  const y1 = Number(arr[peakIdx]);
  const y2 = Number(arr[(peakIdx + 1) % n]);
  const denom = y0 - 2 * y1 + y2;
  // Require strict concavity (denom < 0) so flat or convex triplets never step downhill away from a peak
  if (denom >= -consts.EPS_DENOM) {
    return { exactIndex: peakIdx, peakValue: y1 };
  }
  const delta = clamp((0.5 * (y0 - y2)) / denom, -0.5, 0.5);
  return {
    exactIndex: peakIdx + delta,
    peakValue: y1 - 0.25 * (y0 - y2) * delta,
  };
}
