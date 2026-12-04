import { max, mean, median, rollup, sum } from 'd3';
import kalmanFilterPkg from 'kalman-filter';
import { sampleCorrelation } from 'simple-statistics';
import * as consts from '../consts';
import {
  circularBinDistance,
  clamp,
  computeMadSigma,
  computeMedianAndMadSigma,
  refineParabolicPeakIndex,
  roundTo,
  sampleLinearCircular,
  wrapMod,
} from '../sharedMath';
import type { MicroConfidenceGateStatus, MicroCorridorClick, WatchBeatDataPoint } from '../types';
import { collapse2DWithWeights, computeWatchCaseWienerWeights } from './stage2SubEpochFolding';

const { KalmanFilter } = kalmanFilterPkg;
const round = Math.round;

export const H_ODD_PROJ = [[1, 1, 1]];

// Converts beat timestamps to WatchBeatDataPoint[], centering each segmentId independently around median t0
export function buildWatchBeatDataPointsFromTimestamps(
  timestampsSec: ReadonlyArray<number>,
  amplitudes: ReadonlyArray<number>,
  nominalPeriodSec: number,
  segmentIds?: ReadonlyArray<number>,
  beatGridIndices?: ReadonlyArray<number>,
  parities?: ReadonlyArray<'even' | 'odd'>,
): WatchBeatDataPoint[] {
  const t0BySeg = rollup(
    timestampsSec.map((t, k) => ({ seg: segmentIds?.[k] ?? 0, off: t - (beatGridIndices?.[k] ?? k) * nominalPeriodSec })),
    (items) => median(items, (d) => d.off) ?? 0,
    (d) => d.seg,
  );
  return timestampsSec.map((arrivalTimeSec, k) => {
    const segId = segmentIds?.[k] ?? 0;
    const gridIdx = beatGridIndices?.[k] ?? k;
    const nominalTimeSec = (t0BySeg.get(segId) ?? 0) + gridIdx * nominalPeriodSec;
    return {
      beatIndex: round(gridIdx),
      parity: parities?.[k] ?? (round(gridIdx) % 2 === 0 ? 'even' : 'odd'),
      segmentId: segId,
      arrivalTimeSec: roundTo(arrivalTimeSec, 6),
      nominalTimeSec: roundTo(nominalTimeSec, 6),
      phaseDeviationMs: roundTo((nominalTimeSec - arrivalTimeSec) * consts.MS_PER_SEC, 4),
      peakAmplitude: roundTo(amplitudes[k] ?? 0, 5),
    };
  });
}

export function toZeroMeanUnitTemplate(tpl: Float64Array): Float64Array {
  const avg = mean(tpl) ?? 0;
  const centered = tpl.map((v) => v - avg);
  const norm = Math.sqrt(sum(centered, (v) => v * v));
  return norm > consts.EPS_DENOM ? centered.map((v) => v / norm) : new Float64Array(tpl.length);
}

// Single-pass circular zero-mean Pearson NCC in [0, 1] against a pre-normalized template
export function evaluateFoldedCircularNcc(
  foldedCycleProf: Float64Array,
  profFloor: number,
  centerBin: number,
  zeroMeanUnitTemplate: Float64Array,
  offsetBins: Int32Array,
): number {
  const nBins = foldedCycleProf.length;
  const numTaps = zeroMeanUnitTemplate.length;
  if (nBins < consts.STAGE3_MIN_NCC_BINS || numTaps < consts.STAGE3_MIN_NCC_BINS) return 0;

  let sumX = 0;
  let sumX2 = 0;
  let cov = 0;
  for (let m = 0; m < numTaps; m++) {
    const x = Math.max(0, foldedCycleProf[wrapMod(centerBin + offsetBins[m], nBins)] - profFloor);
    sumX += x;
    sumX2 += x * x;
    cov += x * zeroMeanUnitTemplate[m];
  }
  const varX = sumX2 - (sumX * sumX) / numTaps;
  return varX <= consts.EPS_VARIANCE || cov <= 0 ? 0 : clamp(cov / Math.sqrt(varX), 0, 1);
}

export function makeInitialKalmanCovariance(periodStdSec: number): number[][] {
  return [
    [consts.DEFAULT_STAGE3_INIT_PHASE_STD_SEC ** 2, 0, 0],
    [0, periodStdSec * periodStdSec, 0],
    [0, 0, consts.DEFAULT_STAGE3_INIT_PARITY_STD_SEC ** 2],
  ];
}

// Builds the 3-state [t_even, T_beat, b_parity]^T Kalman / 2nd-order PLL filter
export function createBeatKalmanFilter(params: {
  nominalBeatIntervalSec: number;
  initMean?: [[number], [number], [number]];
  initRateStdSPerDay?: number;
  singleBeatMeasStdMs?: number;
  processPhaseNoiseMsPerBeat?: number;
  processRateNoiseSPerDayPerBeat?: number;
  processParityNoiseMsPerBeat?: number;
}) {
  const { nominalBeatIntervalSec } = params;
  const initPeriodStdSec =
    nominalBeatIntervalSec * ((params.initRateStdSPerDay ?? consts.DEFAULT_STAGE3_INIT_RATE_STD_S_PER_DAY) / consts.SECONDS_PER_DAY);
  const qPhaseVar = ((params.processPhaseNoiseMsPerBeat ?? consts.DEFAULT_STAGE3_PROCESS_PHASE_NOISE_MS_PER_BEAT) / consts.MS_PER_SEC) ** 2;
  const qPeriodVar =
    (nominalBeatIntervalSec *
      ((params.processRateNoiseSPerDayPerBeat ?? consts.DEFAULT_STAGE3_PROCESS_RATE_NOISE_S_PER_DAY_PER_BEAT) / consts.SECONDS_PER_DAY)) **
    2;
  const qParityVar =
    ((params.processParityNoiseMsPerBeat ?? consts.DEFAULT_STAGE3_PROCESS_PARITY_NOISE_MS_PER_BEAT) / consts.MS_PER_SEC) ** 2;
  const singleBeatMeasVar = ((params.singleBeatMeasStdMs ?? consts.DEFAULT_STAGE3_SINGLE_BEAT_MEAS_STD_MS) / consts.MS_PER_SEC) ** 2;

  const filter = new KalmanFilter({
    dynamic: {
      dimension: 3,
      init: {
        mean: params.initMean ?? [[0], [nominalBeatIntervalSec], [0]],
        covariance: makeInitialKalmanCovariance(initPeriodStdSec),
        index: 0,
      },
      transition: (opts: Record<string, unknown>) => [
        [1, Number(opts.deltaBeats ?? 0), 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      covariance: (opts: Record<string, unknown>) => {
        const d = Number(opts.deltaBeats ?? 0);
        if (d <= 0) {
          return [
            [0, 0, 0],
            [0, 0, 0],
            [0, 0, 0],
          ];
        }
        const qTT = d * qPhaseVar + (((d - 1) * d * (2 * d - 1)) / 6) * qPeriodVar;
        const qTP = (((d - 1) * d) / 2) * qPeriodVar;
        return [
          [qTT, qTP, 0],
          [qTP, d * qPeriodVar, 0],
          [0, 0, d * qParityVar],
        ];
      },
    },
    observation: {
      dimension: 1,
      stateProjection: (opts: Record<string, unknown>) => (opts.parity === 'odd' ? H_ODD_PROJ : [[1, 0, 0]]),
      covariance: (opts: Record<string, unknown>) => [[Number(opts.rMeas ?? singleBeatMeasVar)]],
    },
  });

  return { filter, initPeriodStdSec, singleBeatMeasVar };
}

// Correlates a zero-mean unit-L2 template inside the Kalman innovation corridor with parabolic peak refinement
export function measureBeatInFoldedProfile({
  activeProf,
  profMed,
  cycleStartSec,
  activeBinStepSec,
  predictedArrivalSec,
  template,
  activeOffsetBins,
  predStdSec,
  gateSigma,
  maxCorridorBins,
}: {
  activeProf: Float64Array;
  profMed: number;
  cycleStartSec: number;
  activeBinStepSec: number;
  predictedArrivalSec: number;
  template: Float64Array;
  activeOffsetBins: Int32Array;
  predStdSec: number;
  gateSigma: number;
  maxCorridorBins: number;
}): { arrivalSec: number; ncc: number; amplitude: number } {
  const n = activeProf.length;
  const predBinFloat = wrapMod((predictedArrivalSec - cycleStartSec) / activeBinStepSec, n);
  const rawPredBinInt = round(predBinFloat);
  const predBinInt = rawPredBinInt % n;
  const corridorBins = clamp(Math.ceil((gateSigma * predStdSec) / activeBinStepSec), 1, maxCorridorBins);

  const corridorNccs = new Float64Array(2 * corridorBins + 1);
  let bestU = corridorBins;
  let bestBin = predBinInt;
  let bestNcc = -1;
  let bestDist = Infinity;
  for (let u = 0; u < corridorNccs.length; u++) {
    const b = wrapMod(predBinInt + (u - corridorBins), n);
    const ncc = evaluateFoldedCircularNcc(activeProf, profMed, b, template, activeOffsetBins);
    corridorNccs[u] = ncc;
    const dist = Math.abs(circularBinDistance(b, predBinFloat, n));
    if (ncc > bestNcc + consts.EPS_DENOM || (Math.abs(ncc - bestNcc) <= consts.EPS_DENOM && dist < bestDist)) {
      bestU = u;
      bestBin = b;
      bestNcc = ncc;
      bestDist = dist;
    }
  }

  const exactBinOffset = refineParabolicPeakIndex(corridorNccs, bestU, false).exactIndex - corridorBins;
  const amplitude = Math.max(0, max(activeOffsetBins, (off) => activeProf[wrapMod(bestBin + off, n)] - profMed) ?? 0);
  return {
    arrivalSec: predictedArrivalSec + (rawPredBinInt - predBinFloat + exactBinOffset) * activeBinStepSec,
    ncc: Math.max(0, bestNcc),
    amplitude,
  };
}

function smoothProfile3Tap(profile: ArrayLike<number>): Float64Array {
  const n = profile.length;
  const smooth = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    smooth[i] = 0.2 * profile[wrapMod(i - 1, n)] + 0.6 * profile[i] + 0.2 * profile[wrapMod(i + 1, n)];
  }
  return smooth;
}

interface CorridorCfdPick {
  found: boolean;
  onsetBin: number;
  spanMs: number;
  liftTimeMs: number | null;
  peakCount: number;
  maxZ: number;
  clicks: MicroCorridorClick[];
}

// Walks left to preceding valley and interpolates locally expm1-linearized CFD-35 rising edge
function interpolatePeakCfd35(
  c: Float64Array,
  peakIdx: number,
  leftStopIdx: number,
  maxWalkBins: number,
  excessScale: number,
  linearizeLog1p: boolean,
): number {
  const walkStop = Math.max(leftStopIdx, peakIdx - maxWalkBins);
  let valleyIdx = peakIdx;
  for (let j = peakIdx - 1; j >= walkStop; j--) {
    if (c[j] <= c[valleyIdx]) {
      valleyIdx = j;
      if (c[j] <= 0) break;
    } else if (valleyIdx < peakIdx) {
      break;
    }
  }

  // Invert Stage 1's log1p compression locally so click loudness asymmetry causes zero logarithmic time-walk
  const ampAt = (idx: number) => {
    const zVal = Math.max(0, c[idx]);
    return linearizeLog1p ? Math.expm1(Math.min(12, zVal * excessScale)) : zVal;
  };
  const base = ampAt(valleyIdx);
  const target = base + consts.STAGE3_MICRO_CFD_FRACTION * (ampAt(peakIdx) - base);
  for (let j = peakIdx - 1; j >= valleyIdx; j--) {
    const a = ampAt(j);
    const b = ampAt(j + 1);
    if (a <= target && b >= target) {
      const denom = b - a;
      return denom > consts.EPS_SIGMA ? j + clamp((target - a) / denom, 0, 1) : j;
    }
  }
  return peakIdx;
}

// Independent CFD-35 multi-click picker on Z-normalized corridor [-18..+18 ms]
function pickCorridorCfd(
  zProf: Float64Array,
  macroBin: number,
  winHalfBins: number,
  binMs: number,
  zDet: number,
  excessScale = 1,
  linearizeLog1p = false,
): CorridorCfdPick {
  const n = zProf.length;
  const cBin = round(macroBin);
  const len = 2 * winHalfBins + 1;
  const c = Float64Array.from({ length: len }, (_, i) => zProf[wrapMod(cBin + (i - winHalfBins), n)]);

  const sideMin = (idx: number, z: number, step: number) => {
    let lo = z;
    for (let j = idx + step; j >= 0 && j < len; j += step) {
      if (c[j] < lo) lo = c[j];
      if (c[j] > z) break;
    }
    return lo;
  };

  // Local maxima >= zDet meeting prominence >= 2.5 sigma or valley <= 1.5 sigma
  const prominent: { idx: number; z: number }[] = [];
  for (let i = 1; i < len - 1; i++) {
    const z = c[i];
    if (z < zDet || z <= c[i - 1] || z < c[i + 1]) continue;
    const refValley = Math.max(sideMin(i, z, -1), sideMin(i, z, 1));
    if (z - refValley >= consts.STAGE3_MICRO_PEAK_PROMINENCE_Z || refValley <= consts.STAGE3_MICRO_PEAK_VALLEY_Z) {
      prominent.push({ idx: i, z });
    }
  }

  // Greedy NMS enforcing >= 1.5 ms spacing, then restore chronological order
  const minSpacingBins = Math.max(2, round(consts.STAGE3_MICRO_MIN_PEAK_SPACING_MS / binMs));
  const kept: { idx: number; z: number }[] = [];
  for (const cand of prominent.sort((a, b) => b.z - a.z)) {
    if (kept.every((k) => Math.abs(cand.idx - k.idx) >= minSpacingBins)) kept.push(cand);
  }
  kept.sort((a, b) => a.idx - b.idx);

  if (kept.length === 0) {
    return { found: false, onsetBin: wrapMod(macroBin, n), spanMs: 0, liftTimeMs: null, peakCount: 0, maxZ: 0, clicks: [] };
  }

  const maxWalkBins = Math.max(4, round(4.0 / binMs));
  const clicks: MicroCorridorClick[] = [];
  let p1CfdIdx = kept[0].idx;
  for (let m = 0; m < kept.length; m++) {
    const pk = kept[m];
    const cfdIdx = interpolatePeakCfd35(c, pk.idx, m === 0 ? 0 : kept[m - 1].idx, maxWalkBins, excessScale, linearizeLog1p);
    if (m === 0) p1CfdIdx = cfdIdx;
    const refinedPeakIdx = refineParabolicPeakIndex(c, pk.idx, false).exactIndex;
    clicks.push({
      onsetPhaseMs: roundTo(wrapMod(cBin + (cfdIdx - winHalfBins), n) * binMs, 3),
      peakPhaseMs: roundTo(wrapMod(cBin + (refinedPeakIdx - winHalfBins), n) * binMs, 3),
      relOnsetMs: m === 0 ? 0 : roundTo(Math.max(0, (cfdIdx - p1CfdIdx) * binMs), 3),
      z: roundTo(pk.z, 1),
    });
  }

  const cfdU = p1CfdIdx - winHalfBins;
  return {
    found: true,
    onsetBin: wrapMod(cBin + cfdU, n),
    spanMs: Math.max(0, (kept[kept.length - 1].idx - winHalfBins - cfdU) * binMs),
    liftTimeMs: clicks.length >= 2 ? clicks[clicks.length - 1].relOnsetMs : null,
    peakCount: kept.length,
    maxZ: max(kept, (k) => k.z) ?? 0,
    clicks,
  };
}

function computeCorridorLogCorrelation(zA: Float64Array, zB: Float64Array, macroBin: number, winHalfBins: number): number {
  const n = zA.length;
  const cBin = round(macroBin);
  const len = 2 * winHalfBins + 1;
  const la = new Array<number>(len);
  const lb = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    const idx = wrapMod(cBin + (i - winHalfBins), n);
    la[i] = Math.log1p(Math.max(0, zA[idx]));
    lb[i] = Math.log1p(Math.max(0, zB[idx]));
  }
  const r = sampleCorrelation(la, lb);
  return Number.isFinite(r) ? clamp(r, -1, 1) : 0;
}

function evaluatePreOnsetNull(zA: Float64Array, zB: Float64Array, onsetBin: number, binMs: number): { coincZ: number; crossZ: number } {
  const n = zA.length;
  const startBins = Math.max(2, round(consts.STAGE3_MICRO_GATE2_PRE_START_MS / binMs));
  const endBins = Math.max(1, round(consts.STAGE3_MICRO_GATE2_PRE_END_MS / binMs));
  let coincZ = 0;
  let sumProd = 0;
  let count = 0;
  for (let d = startBins; d >= endBins; d--) {
    const idx = wrapMod(round(onsetBin) - d, n);
    const za = zA[idx];
    const zb = zB[idx];
    if (Math.min(za, zb) > coincZ) coincZ = Math.min(za, zb);
    // Exclude correlated negative comb-subtraction troughs (za < 0 && zb < 0) from cross-power
    if (!(za < 0 && zb < 0)) sumProd += za * zb;
    count++;
  }
  // Factor 2.5 accounts for ~2.5 ms Hann STFT autocorrelation width across 0.5 ms bins
  return { coincZ, crossZ: count > 0 ? sumProd / Math.sqrt(Math.max(1, count * 2.5)) : 0 };
}

export interface MicroLeadingEdgeOnsetResult {
  valid: boolean;
  highConfidence: boolean;
  fallbackToCentroid: boolean;
  evenOnsetBin: number;
  oddOnsetBin: number;
  evenSpanMs: number;
  oddSpanMs: number;
  evenLiftTimeMs: number | null;
  oddLiftTimeMs: number | null;
  evenClicks: MicroCorridorClick[];
  oddClicks: MicroCorridorClick[];
  evenClicksA: MicroCorridorClick[];
  evenClicksB: MicroCorridorClick[];
  oddClicksA: MicroCorridorClick[];
  oddClicksB: MicroCorridorClick[];
  xcorrSimilarity: number;
  beatErrorMs: number;
  bgMed: number;
  bgSigma: number;
  gates: MicroConfidenceGateStatus;
}

// Pure independent CFD-35 click picker + 4 statistical confidence gates on full & split-half profiles
export function pickMicroLeadingEdgeOnsets(params: {
  profileF: Float64Array;
  profileA: Float64Array | null;
  profileB: Float64Array | null;
  weightA: number;
  weightB: number;
  evenMacroBin: number;
  oddMacroBin: number;
  cyclePeriodMs: number;
  beatPeriodMs: number;
  linearizeLog1p?: boolean;
}): MicroLeadingEdgeOnsetResult {
  const { profileF, profileA, profileB, weightA, weightB, evenMacroBin, oddMacroBin, cyclePeriodMs, beatPeriodMs } = params;
  const linearizeLog1p = params.linearizeLog1p ?? false;
  const n = profileF.length;
  const binMs = cyclePeriodMs / Math.max(1, n);
  const expectedHalfBins = beatPeriodMs / binMs;
  const winHalfBins = Math.max(4, round(consts.STAGE3_MICRO_XCORR_HALF_WINDOW_MS / binMs));
  const maskBins = round(consts.STAGE3_MICRO_BG_MASK_MS / binMs);

  const smoothF = smoothProfile3Tap(profileF);
  const hasSplitHalf = profileA !== null && profileB !== null && weightA > 0 && weightB > 0;
  const smoothA = hasSplitHalf ? smoothProfile3Tap(profileA!) : null;
  const smoothB = hasSplitHalf ? smoothProfile3Tap(profileB!) : null;

  const bgIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (Math.abs(circularBinDistance(i, evenMacroBin, n)) > maskBins && Math.abs(circularBinDistance(i, oddMacroBin, n)) > maskBins) {
      bgIndices.push(i);
    }
  }
  const useBg = bgIndices.length >= 8;
  const sliceBg = (arr: Float64Array) => (useBg ? Float64Array.from(bgIndices, (idx) => arr[idx]) : arr);
  const toZ = (arr: Float64Array, med: number, sig: number) => arr.map((v) => (v - med) / sig);

  const { med: bgMedF, sigma: spatialSigmaF } = computeMedianAndMadSigma(sliceBg(smoothF));

  let bgMedA = bgMedF;
  let bgMedB = bgMedF;
  let splitSigmaF = 0;
  if (hasSplitHalf && smoothA && smoothB) {
    const bgA = sliceBg(smoothA);
    const bgB = sliceBg(smoothB);
    bgMedA = median(bgA) ?? 0;
    bgMedB = median(bgB) ?? 0;
    const diffBg = bgA.map((v, i) => v - bgMedA - (bgB[i] - bgMedB));
    splitSigmaF = (Math.sqrt(weightA * weightB) / (weightA + weightB)) * computeMadSigma(diffBg, median(diffBg) ?? 0);
  }

  const bgSigma = Math.max(consts.EPS_NOISE_FLOOR, spatialSigmaF, splitSigmaF);
  const zF = toZ(smoothF, bgMedF, bgSigma);
  const pickE = pickCorridorCfd(zF, evenMacroBin, winHalfBins, binMs, consts.STAGE3_MICRO_PEAK_Z_DET, bgSigma, linearizeLog1p);
  const pickO = pickCorridorCfd(zF, oddMacroBin, winHalfBins, binMs, consts.STAGE3_MICRO_PEAK_Z_DET, bgSigma, linearizeLog1p);
  const valid = pickE.found && pickO.found;

  // Gate 4 (quiet background) & Gate 3 (click count / dynamic-range power)
  const bgMaxZ = Math.max(0, max(sliceBg(zF)) ?? 0);
  const backgroundPassed = bgMaxZ <= consts.STAGE3_MICRO_GATE4_MAX_BG_Z;
  const powerOk = (p: CorridorCfdPick) => p.peakCount >= 3 || (p.peakCount === 2 && p.maxZ >= consts.STAGE3_MICRO_GATE3_TWO_PEAK_MIN_MAX_Z);
  const clickPowerPassed =
    Math.min(pickE.peakCount, pickO.peakCount) >= consts.STAGE3_MICRO_GATE3_MIN_PEAKS && powerOk(pickE) && powerOk(pickO);

  // Gate 1 (split-half stability) & Gate 2 (pre-onset null test H0)
  let splitHalfPassed = false;
  let splitHalfBeatErrorDiffMs = Infinity;
  let splitHalfLogCorr = 0;
  let preOnsetPassed = false;
  let preOnsetCoincZ = 0;
  let preOnsetCrossZ = 0;
  let evenClicksA: MicroCorridorClick[] = [];
  let evenClicksB: MicroCorridorClick[] = [];
  let oddClicksA: MicroCorridorClick[] = [];
  let oddClicksB: MicroCorridorClick[] = [];

  if (hasSplitHalf && smoothA && smoothB) {
    const totalW = weightA + weightB;
    const sigmaA = bgSigma * Math.sqrt(totalW / weightA);
    const sigmaB = bgSigma * Math.sqrt(totalW / weightB);
    const zA = toZ(smoothA, bgMedA, sigmaA);
    const zB = toZ(smoothB, bgMedB, sigmaB);
    const zDetHalf = consts.STAGE3_MICRO_PEAK_Z_DET / Math.SQRT2;
    const pickAE = pickCorridorCfd(zA, evenMacroBin, winHalfBins, binMs, zDetHalf, sigmaA, linearizeLog1p);
    const pickAO = pickCorridorCfd(zA, oddMacroBin, winHalfBins, binMs, zDetHalf, sigmaA, linearizeLog1p);
    const pickBE = pickCorridorCfd(zB, evenMacroBin, winHalfBins, binMs, zDetHalf, sigmaB, linearizeLog1p);
    const pickBO = pickCorridorCfd(zB, oddMacroBin, winHalfBins, binMs, zDetHalf, sigmaB, linearizeLog1p);

    evenClicksA = pickAE.clicks;
    evenClicksB = pickBE.clicks;
    oddClicksA = pickAO.clicks;
    oddClicksB = pickBO.clicks;
    splitHalfLogCorr = Math.max(
      0,
      Math.min(
        computeCorridorLogCorrelation(zA, zB, evenMacroBin, winHalfBins),
        computeCorridorLogCorrelation(zA, zB, oddMacroBin, winHalfBins),
      ),
    );

    if (pickAE.found && pickAO.found && pickBE.found && pickBO.found) {
      const parityMsA = circularBinDistance(pickAO.onsetBin, pickAE.onsetBin + expectedHalfBins, n) * binMs;
      const parityMsB = circularBinDistance(pickBO.onsetBin, pickBE.onsetBin + expectedHalfBins, n) * binMs;
      splitHalfBeatErrorDiffMs = Math.abs(parityMsA - parityMsB);
      splitHalfPassed =
        splitHalfBeatErrorDiffMs <= consts.STAGE3_MICRO_GATE1_MAX_BE_DIFF_MS && splitHalfLogCorr >= consts.STAGE3_MICRO_GATE1_MIN_LOG_CORR;
    }

    if (valid) {
      const preE = evaluatePreOnsetNull(zA, zB, pickE.onsetBin, binMs);
      const preO = evaluatePreOnsetNull(zA, zB, pickO.onsetBin, binMs);
      preOnsetCoincZ = Math.max(preE.coincZ, preO.coincZ);
      preOnsetCrossZ = Math.max(preE.crossZ, preO.crossZ);
      preOnsetPassed = preOnsetCoincZ <= consts.STAGE3_MICRO_GATE2_MAX_COINC_Z && preOnsetCrossZ <= consts.STAGE3_MICRO_GATE2_MAX_CROSS_Z;
    }
  }

  const highConfidence = valid && splitHalfPassed && preOnsetPassed && clickPowerPassed && backgroundPassed;
  const evenOnsetBin = pickE.found ? pickE.onsetBin : wrapMod(evenMacroBin, n);
  const oddOnsetBin = pickO.found ? pickO.onsetBin : wrapMod(oddMacroBin, n);
  const beatErrorMs = roundTo(Math.abs(circularBinDistance(oddOnsetBin, evenOnsetBin + expectedHalfBins, n)) * binMs, 3);

  return {
    valid,
    highConfidence,
    fallbackToCentroid: !highConfidence,
    evenOnsetBin,
    oddOnsetBin,
    evenSpanMs: pickE.spanMs,
    oddSpanMs: pickO.spanMs,
    evenLiftTimeMs: pickE.liftTimeMs,
    oddLiftTimeMs: pickO.liftTimeMs,
    evenClicks: pickE.clicks,
    oddClicks: pickO.clicks,
    evenClicksA,
    evenClicksB,
    oddClicksA,
    oddClicksB,
    xcorrSimilarity: roundTo(splitHalfLogCorr, 4),
    beatErrorMs,
    bgMed: bgMedF,
    bgSigma,
    gates: {
      splitHalfPassed,
      splitHalfBeatErrorDiffMs: Number.isFinite(splitHalfBeatErrorDiffMs) ? roundTo(splitHalfBeatErrorDiffMs, 3) : 99.9,
      splitHalfLogCorr: roundTo(splitHalfLogCorr, 4),
      preOnsetPassed,
      preOnsetCoincZ: roundTo(preOnsetCoincZ, 2),
      preOnsetCrossZ: roundTo(preOnsetCrossZ, 2),
      clickPowerPassed,
      evenPeakCount: pickE.peakCount,
      oddPeakCount: pickO.peakCount,
      evenMaxZ: roundTo(pickE.maxZ, 1),
      oddMaxZ: roundTo(pickO.maxZ, 1),
      backgroundPassed,
      bgMaxZ: roundTo(bgMaxZ, 2),
    },
  };
}

// O(1)-memory interleaved split-half 2D accumulator for repeating Stage 3 Micro epochs (capped at 30 s)
export class AdaptiveMicro2DAccumulator {
  public readonly numBins2D: number;
  public readonly nBins: number;
  public blockCount = 0;
  public cycleCount = 0;
  public accumulatedDurationSec = 0;
  public startCycle = -1;
  public endCycle = -1;
  public startTimeSec = 0;
  public endTimeSec = 0;

  private sumA: Float64Array[];
  private sumB: Float64Array[];
  private weightA = 0;
  private weightB = 0;
  private anchorEvenBin = 0;
  private parityOffsetSum = 0;
  private periodSecSum = 0;

  constructor(numBins2D: number, nBins: number) {
    this.numBins2D = numBins2D;
    this.nBins = nBins;
    this.sumA = Array.from({ length: numBins2D }, () => new Float64Array(nBins));
    this.sumB = Array.from({ length: numBins2D }, () => new Float64Array(nBins));
  }

  public pushBlock(params: {
    binProfiles: readonly Float64Array[];
    evenBinFloat: number;
    oddBinFloat: number;
    cycleCount: number;
    beatPeriodSec: number;
    startCycle: number;
    endCycle: number;
    startTimeSec?: number;
    endTimeSec?: number;
  }): void {
    const { binProfiles, evenBinFloat, oddBinFloat, cycleCount, beatPeriodSec, startCycle, endCycle } = params;
    if (binProfiles.length !== this.numBins2D || cycleCount <= 0) return;

    const n = this.nBins;
    const isFirst = this.blockCount === 0;
    const cycleSec = consts.STAGE2_BEATS_PER_CYCLE * beatPeriodSec;
    const estStart = params.startTimeSec ?? startCycle * cycleSec;
    const estEnd = params.endTimeSec ?? (endCycle + 1) * cycleSec;
    if (isFirst) {
      this.anchorEvenBin = wrapMod(evenBinFloat, n);
      this.startCycle = startCycle;
      this.startTimeSec = estStart;
    } else if (estStart < this.startTimeSec) {
      this.startTimeSec = estStart;
    }
    this.endCycle = Math.max(this.endCycle, endCycle);
    this.endTimeSec = Math.max(this.endTimeSec, estEnd);

    // Rigid circular shift onto Block 0's Even Macro bin eliminates rate-wander smear across blocks
    const readShift = circularBinDistance(evenBinFloat, this.anchorEvenBin, n);
    const toA = this.blockCount % 2 === 0;
    const targetHalf = toA ? this.sumA : this.sumB;
    for (let b = 0; b < this.numBins2D; b++) {
      const src = binProfiles[b];
      const dst = targetHalf[b];
      if (Math.abs(readShift) <= consts.EPS_SIGMA) {
        for (let p = 0; p < n; p++) dst[p] += cycleCount * src[p];
      } else {
        for (let p = 0; p < n; p++) dst[p] += cycleCount * sampleLinearCircular(src, p + readShift);
      }
    }

    if (toA) this.weightA += cycleCount;
    else this.weightB += cycleCount;
    this.blockCount++;
    this.parityOffsetSum += cycleCount * circularBinDistance(oddBinFloat, evenBinFloat + 0.5 * n, n);
    this.periodSecSum += cycleCount * beatPeriodSec;
    this.cycleCount += cycleCount;
    this.accumulatedDurationSec += cycleCount * cycleSec;
  }

  public evaluate() {
    const n = this.nBins;
    const totalW = Math.max(1, this.weightA + this.weightB);
    const beatPeriodSec = this.periodSecSum / Math.max(1, this.cycleCount);
    const cyclePeriodMs = consts.STAGE2_BEATS_PER_CYCLE * beatPeriodSec * consts.MS_PER_SEC;
    const evenMacroBin = this.anchorEvenBin;
    const oddMacroBin = wrapMod(evenMacroBin + 0.5 * n + (this.cycleCount > 0 ? this.parityOffsetSum / this.cycleCount : 0), n);

    const hasSplit = this.weightA > 0 && this.weightB > 0;
    const meanF = this.sumA.map((sA, b) => sA.map((v, p) => (v + this.sumB[b][p]) / totalW));
    const meanA = hasSplit ? this.sumA.map((s) => s.map((v) => v / this.weightA)) : null;
    const meanB = hasSplit ? this.sumB.map((s) => s.map((v) => v / this.weightB)) : null;

    const { effWeights } = computeWatchCaseWienerWeights(
      meanF,
      evenMacroBin,
      oddMacroBin,
      cyclePeriodMs,
      hasSplit && meanA && meanB ? { binsA: meanA, binsB: meanB, splitFactor: Math.sqrt(this.weightA * this.weightB) / totalW } : undefined,
    );

    const profileF = collapse2DWithWeights(meanF, effWeights);
    const onset = pickMicroLeadingEdgeOnsets({
      profileF,
      profileA: hasSplit && meanA ? collapse2DWithWeights(meanA, effWeights) : null,
      profileB: hasSplit && meanB ? collapse2DWithWeights(meanB, effWeights) : null,
      weightA: this.weightA,
      weightB: this.weightB,
      evenMacroBin,
      oddMacroBin,
      cyclePeriodMs,
      beatPeriodMs: beatPeriodSec * consts.MS_PER_SEC,
      linearizeLog1p: true,
    });

    return { onset, profileF, evenMacroBin, oddMacroBin, beatPeriodSec, cyclePeriodMs };
  }
}
