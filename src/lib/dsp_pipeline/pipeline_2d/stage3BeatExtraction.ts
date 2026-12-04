import kalmanFilterPkg from 'kalman-filter';
import * as consts from '../consts';
import {
  circularBinDistance,
  clamp,
  computeArrayMedian,
  computeMadSigma,
  computeMedianAndMadSigma,
  refineParabolicPeakIndex,
  roundTo,
  sampleLinearCircular,
  wrapMod,
} from '../sharedMath';
import type { MicroConfidenceGateStatus, MicroCorridorClick, WatchBeatDataPoint } from '../types';

const { KalmanFilter } = kalmanFilterPkg;
const round = Math.round;

// ============================================================================
// STAGE 3: MATCHED FILTER, 3-STATE KALMAN / PLL & MICRO ONSET / CLICK PRIMITIVES
// ============================================================================

export const H_EVEN_PROJ = [[1, 0, 0]];
export const H_ODD_PROJ = [[1, 1, 1]];

/**
 * Converts a sequence of beat arrival timestamps into pure `WatchBeatDataPoint[]`
 * with `phaseDeviationMs = (nominalTimeSec - arrivalTimeSec) * 1000`, centering
 * each contiguous `segmentId` independently so phase jumps across gaps stay local.
 */
export function buildWatchBeatDataPointsFromTimestamps(
  timestampsSec: ReadonlyArray<number>,
  amplitudes: ReadonlyArray<number>,
  nominalPeriodSec: number,
  segmentIds?: ReadonlyArray<number>,
  beatGridIndices?: ReadonlyArray<number>,
  parities?: ReadonlyArray<'even' | 'odd'>,
): WatchBeatDataPoint[] {
  const n = timestampsSec.length;
  if (n === 0) return [];

  const anchorOffsetsBySeg = new Map<number, number[]>();
  for (let k = 0; k < n; k++) {
    const segId = segmentIds?.[k] ?? 0;
    const gridIdx = beatGridIndices?.[k] ?? k;
    const offset = timestampsSec[k] - gridIdx * nominalPeriodSec;
    const list = anchorOffsetsBySeg.get(segId);
    if (list) list.push(offset);
    else anchorOffsetsBySeg.set(segId, [offset]);
  }
  const t0BySeg = new Map<number, number>();
  for (const [segId, offsets] of anchorOffsetsBySeg) {
    t0BySeg.set(segId, computeArrayMedian(offsets));
  }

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
  const mean = tpl.reduce((s, v) => s + v, 0) / (tpl.length || 1);
  const centered = tpl.map((v) => v - mean);
  const norm = Math.sqrt(centered.reduce((s, v) => s + v * v, 0));
  return norm > consts.EPS_DENOM ? centered.map((v) => v / norm) : new Float64Array(tpl.length);
}

/**
 * Evaluates circular Zero-Mean Pearson Normalized Cross-Correlation R(bin) in [0, 1]
 * in a single pass using a pre-normalized zero-mean, unit-L2 template.
 */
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
  const initPhaseStdSec = consts.DEFAULT_STAGE3_INIT_PHASE_STD_SEC;
  const initParityStdSec = consts.DEFAULT_STAGE3_INIT_PARITY_STD_SEC;
  return [
    [initPhaseStdSec * initPhaseStdSec, 0, 0],
    [0, periodStdSec * periodStdSec, 0],
    [0, 0, initParityStdSec * initParityStdSec],
  ];
}

/**
 * Builds the 3-state [t_even, T_beat, b_parity]^T Kalman / 2nd-Order PLL filter
 * shared across streaming tracking and unit tests.
 */
export function createBeatKalmanFilter(params: {
  nominalBeatIntervalSec: number;
  initMean?: [[number], [number], [number]];
  initRateStdSPerDay?: number;
  singleBeatMeasStdMs?: number;
  processPhaseNoiseMsPerBeat?: number;
  processRateNoiseSPerDayPerBeat?: number;
  processParityNoiseMsPerBeat?: number;
}) {
  const nominalBeatIntervalSec = params.nominalBeatIntervalSec;
  const initRateStdSPerDay = params.initRateStdSPerDay ?? consts.DEFAULT_STAGE3_INIT_RATE_STD_S_PER_DAY;
  const initPeriodStdSec = nominalBeatIntervalSec * (initRateStdSPerDay / consts.SECONDS_PER_DAY);

  const qPhaseBeatVar =
    ((params.processPhaseNoiseMsPerBeat ?? consts.DEFAULT_STAGE3_PROCESS_PHASE_NOISE_MS_PER_BEAT) / consts.MS_PER_SEC) ** 2;
  const qPeriodBeatVar =
    (nominalBeatIntervalSec *
      ((params.processRateNoiseSPerDayPerBeat ?? consts.DEFAULT_STAGE3_PROCESS_RATE_NOISE_S_PER_DAY_PER_BEAT) / consts.SECONDS_PER_DAY)) **
    2;
  const qParityBeatVar =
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
      transition: (opts: Record<string, unknown>) => {
        const d = Number(opts.deltaBeats ?? 0);
        return [
          [1, d, 0],
          [0, 1, 0],
          [0, 0, 1],
        ];
      },
      covariance: (opts: Record<string, unknown>) => {
        const d = Number(opts.deltaBeats ?? 0);
        if (d <= 0) {
          return [
            [0, 0, 0],
            [0, 0, 0],
            [0, 0, 0],
          ];
        }
        const qTTStep = d * qPhaseBeatVar + (((d - 1) * d * (2 * d - 1)) / 6) * qPeriodBeatVar;
        const qTPStep = (((d - 1) * d) / 2) * qPeriodBeatVar;
        return [
          [qTTStep, qTPStep, 0],
          [qTPStep, d * qPeriodBeatVar, 0],
          [0, 0, d * qParityBeatVar],
        ];
      },
    },
    observation: {
      dimension: 1,
      stateProjection: (opts: Record<string, unknown>) => (opts.parity === 'odd' ? H_ODD_PROJ : H_EVEN_PROJ),
      covariance: (opts: Record<string, unknown>) => [[Number(opts.rMeas ?? singleBeatMeasVar)]],
    },
  });

  return { filter, initPeriodStdSec, singleBeatMeasVar };
}

/**
 * Correlates a zero-mean unit-L2 Even or Odd template inside the Kalman-predicted innovation corridor
 * of a folded 2*T0 cycle profile and refines the arrival timestamp via parabolic interpolation.
 */
export function measureBeatInFoldedProfile(params: {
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
  const {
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
  } = params;
  const numCycleBins = activeProf.length;
  const predBinFloat = wrapMod((predictedArrivalSec - cycleStartSec) / activeBinStepSec, numCycleBins);
  const rawPredBinInt = round(predBinFloat);
  const predBinInt = rawPredBinInt % numCycleBins;
  const corridorBins = clamp(Math.ceil((gateSigma * predStdSec) / activeBinStepSec), 1, maxCorridorBins);

  const corridorNccs = Float64Array.from({ length: 2 * corridorBins + 1 }, (_, u) =>
    evaluateFoldedCircularNcc(activeProf, profMed, wrapMod(predBinInt + (u - corridorBins), numCycleBins), template, activeOffsetBins),
  );
  const best = corridorNccs.reduce(
    (acc, ncc, u) => {
      const b = wrapMod(predBinInt + (u - corridorBins), numCycleBins);
      const distAbs = Math.abs(circularBinDistance(b, predBinFloat, numCycleBins));
      return ncc > acc.ncc + consts.EPS_DENOM || (Math.abs(ncc - acc.ncc) <= consts.EPS_DENOM && distAbs < acc.distAbs)
        ? { localIdx: u, bin: b, ncc, distAbs }
        : acc;
    },
    { localIdx: corridorBins, bin: predBinInt, ncc: -1, distAbs: Infinity },
  );

  const exactBinOffset = refineParabolicPeakIndex(corridorNccs, best.localIdx, false).exactIndex - corridorBins;
  const amplitude = activeOffsetBins.reduce((mx, off) => Math.max(mx, activeProf[wrapMod(best.bin + off, numCycleBins)] - profMed), 0);

  return {
    arrivalSec: predictedArrivalSec + (rawPredBinInt - predBinFloat + exactBinOffset) * activeBinStepSec,
    ncc: best.ncc > 0 ? best.ncc : 0,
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

interface DetectedCorridorPeak {
  idx: number;
  u: number;
  z: number;
}

interface CorridorCfdPick {
  found: boolean;
  onsetBin: number;
  cfdU: number;
  spanMs: number;
  liftTimeMs: number | null;
  peakCount: number;
  maxZ: number;
  clicks: MicroCorridorClick[];
}

/**
 * Walks left from a detected click peak down to its preceding valley floor (bounded by `leftStopIdx`
 * and `maxWalkBins`) and interpolates its locally `expm1`-linearized CFD-35 rising-edge index.
 */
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
      // Started climbing back up into an earlier bump; stop at this local valley
      break;
    }
  }

  // Invert Stage 1's log1p(u) compression locally on the click's rising edge when operating on 2D
  // log1p-compressed profiles so amplitude asymmetry never causes logarithmic time-walk.
  const ampAt = (idx: number): number => {
    const zVal = Math.max(0, c[idx]);
    return linearizeLog1p ? Math.expm1(Math.min(12, zVal * excessScale)) : zVal;
  };
  const base = ampAt(valleyIdx);
  const peakAmp = ampAt(peakIdx);
  const target = base + consts.STAGE3_MICRO_CFD_FRACTION * (peakAmp - base);
  let cfdIdx = peakIdx;
  for (let j = peakIdx - 1; j >= valleyIdx; j--) {
    const a = ampAt(j);
    const b = ampAt(j + 1);
    if (a <= target && b >= target) {
      const denom = b - a;
      cfdIdx = denom > consts.EPS_SIGMA ? j + clamp((target - a) / denom, 0, 1) : j;
      break;
    }
  }
  return cfdIdx;
}

/**
 * Pure independent CFD-35 leading-edge & multi-click picker on a Z-normalized corridor `[-18 ms .. +18 ms]`.
 * Detects local peaks meeting height >= `zDet`, topographic prominence >= 2.5 sigma (or adjacent
 * valley <= 1.5 sigma), and inter-peak spacing >= 1.5 ms, then interpolates the locally linearized
 * CFD-35 rising edge for every detected click (P1..Pk) so both Beat Error and symmetric Amplitude
 * lift time share an identical, rise-time-canceling reference.
 */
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
  const c = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    c[i] = zProf[wrapMod(cBin + (i - winHalfBins), n)];
  }

  // 1. Find local maxima >= zDet (collapse flat plateaus to their leading center)
  const rawPeaks: DetectedCorridorPeak[] = [];
  for (let i = 1; i < len - 1; i++) {
    const val = c[i];
    if (val < zDet) continue;
    if (val < c[i - 1] || val < c[i + 1]) continue;
    if (val === c[i - 1]) continue;
    rawPeaks.push({ idx: i, u: i - winHalfBins, z: val });
  }

  // 2. Topographic prominence check (>= 2.5 sigma OR adjacent valley <= 1.5 sigma)
  const prominent: DetectedCorridorPeak[] = [];
  for (const pk of rawPeaks) {
    let leftMin = pk.z;
    for (let j = pk.idx - 1; j >= 0; j--) {
      if (c[j] < leftMin) leftMin = c[j];
      if (c[j] > pk.z) break;
    }
    let rightMin = pk.z;
    for (let j = pk.idx + 1; j < len; j++) {
      if (c[j] < rightMin) rightMin = c[j];
      if (c[j] > pk.z) break;
    }
    const refValley = Math.max(leftMin, rightMin);
    const prominence = pk.z - refValley;
    if (prominence >= consts.STAGE3_MICRO_PEAK_PROMINENCE_Z || refValley <= consts.STAGE3_MICRO_PEAK_VALLEY_Z) {
      prominent.push(pk);
    }
  }

  // 3. Greedy non-maximum suppression enforcing minimum inter-peak spacing >= 1.5 ms
  const minSpacingBins = Math.max(2, round(consts.STAGE3_MICRO_MIN_PEAK_SPACING_MS / binMs));
  const byHeight = [...prominent].sort((a, b) => b.z - a.z);
  const kept: DetectedCorridorPeak[] = [];
  for (const cand of byHeight) {
    if (kept.every((k) => Math.abs(cand.idx - k.idx) >= minSpacingBins)) {
      kept.push(cand);
    }
  }
  kept.sort((a, b) => a.idx - b.idx);

  if (kept.length === 0) {
    return {
      found: false,
      onsetBin: wrapMod(macroBin, n),
      cfdU: 0,
      spanMs: 0,
      liftTimeMs: null,
      peakCount: 0,
      maxZ: 0,
      clicks: [],
    };
  }

  let maxZ = 0;
  for (const k of kept) {
    if (k.z > maxZ) maxZ = k.z;
  }

  // 4. Interpolate CFD-35 rising edge and parabolically refined crest for every detected click
  const maxWalkBins = Math.max(4, round(4.0 / binMs));
  const clicks: MicroCorridorClick[] = [];
  let p1CfdIdx = kept[0].idx;

  for (let m = 0; m < kept.length; m++) {
    const pk = kept[m];
    const leftStopIdx = m === 0 ? 0 : kept[m - 1].idx;
    const cfdIdx = interpolatePeakCfd35(c, pk.idx, leftStopIdx, maxWalkBins, excessScale, linearizeLog1p);
    if (m === 0) p1CfdIdx = cfdIdx;

    const refinedPeakIdx = refineParabolicPeakIndex(c, pk.idx, false).exactIndex;
    const onsetBin = wrapMod(cBin + (cfdIdx - winHalfBins), n);
    const peakBin = wrapMod(cBin + (refinedPeakIdx - winHalfBins), n);
    clicks.push({
      onsetPhaseMs: roundTo(onsetBin * binMs, 3),
      peakPhaseMs: roundTo(peakBin * binMs, 3),
      relOnsetMs: m === 0 ? 0 : roundTo(Math.max(0, (cfdIdx - p1CfdIdx) * binMs), 3),
      z: roundTo(pk.z, 1),
    });
  }

  const cfdU = p1CfdIdx - winHalfBins;
  const lastPeakU = kept[kept.length - 1].u;
  const liftTimeMs = clicks.length >= 2 ? clicks[clicks.length - 1].relOnsetMs : null;

  return {
    found: true,
    onsetBin: wrapMod(cBin + cfdU, n),
    cfdU,
    spanMs: Math.max(0, (lastPeakU - cfdU) * binMs),
    liftTimeMs,
    peakCount: kept.length,
    maxZ,
    clicks,
  };
}

function computeCorridorLogCorrelation(zA: Float64Array, zB: Float64Array, macroBin: number, winHalfBins: number): number {
  const n = zA.length;
  const cBin = round(macroBin);
  const len = 2 * winHalfBins + 1;
  let sumA = 0;
  let sumB = 0;
  const la = new Float64Array(len);
  const lb = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const idx = wrapMod(cBin + (i - winHalfBins), n);
    const va = Math.log1p(Math.max(0, zA[idx]));
    const vb = Math.log1p(Math.max(0, zB[idx]));
    la[i] = va;
    lb[i] = vb;
    sumA += va;
    sumB += vb;
  }
  const meanA = sumA / len;
  const meanB = sumB / len;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < len; i++) {
    const da = la[i] - meanA;
    const db = lb[i] - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  const denom = Math.sqrt(varA * varB);
  return denom > consts.EPS_DENOM ? clamp(cov / denom, -1, 1) : 0;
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
    const m = Math.min(za, zb);
    if (m > coincZ) coincZ = m;
    // Ignore correlated negative troughs (za < 0 && zb < 0) so comb-subtraction dips cannot
    // trigger false positive cross-power via (-z)*(-z) > 0, while keeping (+)*(-) noise cancellation.
    if (!(za < 0 && zb < 0)) {
      sumProd += za * zb;
    }
    count++;
  }
  // Factor 2.5 accounts for ~2.5 ms Hann STFT autocorrelation width across adjacent 0.5 ms bins.
  const crossZ = count > 0 ? sumProd / Math.sqrt(Math.max(1, count * 2.5)) : 0;
  return { coincZ, crossZ };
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

/**
 * Pure Independent CFD-35 Leading-Edge & Click Picker + 4 Statistical Confidence Gates.
 *
 * Operates on the full Wiener-collapsed profile `profileF` and interleaved split halves
 * (`profileA`, `profileB`, with cycle weights `weightA`, `weightB`), normalizing with comb-immune
 * noise `sigma = max(MAD_sigma(bg), splitFactor * MAD_sigma(bg_A - bg_B))`.
 */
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
  /** True when profiles come from Stage 1's log1p-compressed 2D ring (enables local expm1 CFD linearization) */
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
    const dE = Math.abs(circularBinDistance(i, evenMacroBin, n));
    const dO = Math.abs(circularBinDistance(i, oddMacroBin, n));
    if (dE > maskBins && dO > maskBins) bgIndices.push(i);
  }
  const useBg = bgIndices.length >= 8;
  const bgLen = useBg ? bgIndices.length : n;
  const bgBufF = new Float64Array(bgLen);
  for (let i = 0; i < bgLen; i++) {
    bgBufF[i] = smoothF[useBg ? bgIndices[i] : i];
  }
  const { med: bgMedF, sigma: spatialSigmaF } = computeMedianAndMadSigma(bgBufF);

  let bgMedA = bgMedF;
  let bgMedB = bgMedF;
  let splitSigmaF = 0;
  if (hasSplitHalf && smoothA && smoothB) {
    const bgBufA = new Float64Array(bgLen);
    const bgBufB = new Float64Array(bgLen);
    for (let i = 0; i < bgLen; i++) {
      const idx = useBg ? bgIndices[i] : i;
      bgBufA[i] = smoothA[idx];
      bgBufB[i] = smoothB[idx];
    }
    bgMedA = computeArrayMedian(bgBufA);
    bgMedB = computeArrayMedian(bgBufB);
    const diffBg = new Float64Array(bgLen);
    for (let i = 0; i < bgLen; i++) {
      diffBg[i] = bgBufA[i] - bgMedA - (bgBufB[i] - bgMedB);
    }
    const splitFactor = Math.sqrt(weightA * weightB) / (weightA + weightB);
    splitSigmaF = splitFactor * computeMadSigma(diffBg, computeArrayMedian(diffBg));
  }

  const bgSigma = Math.max(consts.EPS_NOISE_FLOOR, spatialSigmaF, splitSigmaF);
  const zF = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    zF[i] = (smoothF[i] - bgMedF) / bgSigma;
  }

  let zA: Float64Array | null = null;
  let zB: Float64Array | null = null;
  let sigmaA = bgSigma;
  let sigmaB = bgSigma;
  if (hasSplitHalf && smoothA && smoothB) {
    const totalW = weightA + weightB;
    sigmaA = bgSigma * Math.sqrt(totalW / weightA);
    sigmaB = bgSigma * Math.sqrt(totalW / weightB);
    zA = new Float64Array(n);
    zB = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      zA[i] = (smoothA[i] - bgMedA) / sigmaA;
      zB[i] = (smoothB[i] - bgMedB) / sigmaB;
    }
  }

  const pickE = pickCorridorCfd(zF, evenMacroBin, winHalfBins, binMs, consts.STAGE3_MICRO_PEAK_Z_DET, bgSigma, linearizeLog1p);
  const pickO = pickCorridorCfd(zF, oddMacroBin, winHalfBins, binMs, consts.STAGE3_MICRO_PEAK_Z_DET, bgSigma, linearizeLog1p);
  const valid = pickE.found && pickO.found;

  // Gate 4: Quiet inter-beat background cleanliness
  let bgMaxZ = 0;
  for (let i = 0; i < bgLen; i++) {
    const z = zF[useBg ? bgIndices[i] : i];
    if (z > bgMaxZ) bgMaxZ = z;
  }
  const backgroundPassed = bgMaxZ <= consts.STAGE3_MICRO_GATE4_MAX_BG_Z;

  // Gate 3: Click Count & Dynamic-Range Power Check
  const evenPowerOk = pickE.peakCount >= 3 || (pickE.peakCount === 2 && pickE.maxZ >= consts.STAGE3_MICRO_GATE3_TWO_PEAK_MIN_MAX_Z);
  const oddPowerOk = pickO.peakCount >= 3 || (pickO.peakCount === 2 && pickO.maxZ >= consts.STAGE3_MICRO_GATE3_TWO_PEAK_MIN_MAX_Z);
  const clickPowerPassed = Math.min(pickE.peakCount, pickO.peakCount) >= consts.STAGE3_MICRO_GATE3_MIN_PEAKS && evenPowerOk && oddPowerOk;

  // Gate 1 (Split-Half Stability) & Gate 2 (Pre-Onset Null Test H0)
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

  if (hasSplitHalf && zA && zB) {
    const zDetHalf = consts.STAGE3_MICRO_PEAK_Z_DET / Math.SQRT2;
    const pickAE = pickCorridorCfd(zA, evenMacroBin, winHalfBins, binMs, zDetHalf, sigmaA, linearizeLog1p);
    const pickAO = pickCorridorCfd(zA, oddMacroBin, winHalfBins, binMs, zDetHalf, sigmaA, linearizeLog1p);
    const pickBE = pickCorridorCfd(zB, evenMacroBin, winHalfBins, binMs, zDetHalf, sigmaB, linearizeLog1p);
    const pickBO = pickCorridorCfd(zB, oddMacroBin, winHalfBins, binMs, zDetHalf, sigmaB, linearizeLog1p);

    evenClicksA = pickAE.clicks;
    evenClicksB = pickBE.clicks;
    oddClicksA = pickAO.clicks;
    oddClicksB = pickBO.clicks;

    const rHalfE = computeCorridorLogCorrelation(zA, zB, evenMacroBin, winHalfBins);
    const rHalfO = computeCorridorLogCorrelation(zA, zB, oddMacroBin, winHalfBins);
    splitHalfLogCorr = Math.max(0, Math.min(rHalfE, rHalfO));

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
  const parityBins = circularBinDistance(oddOnsetBin, evenOnsetBin + expectedHalfBins, n);
  const beatErrorMs = roundTo(Math.abs(parityBins) * binMs, 3);

  const gates: MicroConfidenceGateStatus = {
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
  };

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
    gates,
  };
}

/**
 * O(1)-memory interleaved Split-Half 2D Accumulator for Repeating Stage 3 Micro Epochs (capped at 30 s per epoch).
 *
 * Rigid-shifts each incoming locked 2D `1x` block onto Block 0's canonical `anchorEvenBin` so rate
 * wander never smears faint P1 clicks, interleaves blocks into independent halves (A, B), normalizes
 * each frequency bin by comb-immune `max(MAD_sigma(bg), splitSigma)`, refines MMSE Wiener weights
 * online, and runs CFD-35 multi-click picking + the 4 confidence gates.
 */
export class AdaptiveMicro2DAccumulator {
  public readonly numBins2D: number;
  public readonly nBins: number;

  private sumA: Float64Array[];
  private sumB: Float64Array[];
  private weightA = 0;
  private weightB = 0;
  private blocksA = 0;
  private blocksB = 0;

  private anchorEvenBin = 0;
  private parityOffsetSum = 0;
  private parityOffsetWeight = 0;
  private periodSecSum = 0;
  private totalCycles = 0;
  private totalDurationSec = 0;
  private firstCycle = -1;
  private lastCycle = -1;
  private firstStartTimeSec = Infinity;
  private lastEndTimeSec = 0;

  constructor(numBins2D: number, nBins: number) {
    this.numBins2D = numBins2D;
    this.nBins = nBins;
    this.sumA = Array.from({ length: numBins2D }, () => new Float64Array(nBins));
    this.sumB = Array.from({ length: numBins2D }, () => new Float64Array(nBins));
  }

  public get blockCount(): number {
    return this.blocksA + this.blocksB;
  }

  public get cycleCount(): number {
    return this.totalCycles;
  }

  public get accumulatedDurationSec(): number {
    return this.totalDurationSec;
  }

  public get startCycle(): number {
    return this.firstCycle;
  }

  public get endCycle(): number {
    return this.lastCycle;
  }

  public get startTimeSec(): number {
    return Number.isFinite(this.firstStartTimeSec) ? this.firstStartTimeSec : 0;
  }

  public get endTimeSec(): number {
    return this.lastEndTimeSec;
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
    if (isFirst) {
      this.anchorEvenBin = wrapMod(evenBinFloat, n);
      this.firstCycle = startCycle;
    }
    this.lastCycle = Math.max(this.lastCycle, endCycle);

    const estStart = params.startTimeSec ?? startCycle * consts.STAGE2_BEATS_PER_CYCLE * beatPeriodSec;
    const estEnd = params.endTimeSec ?? (endCycle + 1) * consts.STAGE2_BEATS_PER_CYCLE * beatPeriodSec;
    if (estStart < this.firstStartTimeSec) this.firstStartTimeSec = estStart;
    if (estEnd > this.lastEndTimeSec) this.lastEndTimeSec = estEnd;

    // Rigid circular shift mapping block's Even Macro bin onto Block 0's anchorEvenBin (zero rate-wander smear)
    const readShift = circularBinDistance(evenBinFloat, this.anchorEvenBin, n);
    const targetHalf = this.blockCount % 2 === 0 ? this.sumA : this.sumB;

    for (let b = 0; b < this.numBins2D; b++) {
      const src = binProfiles[b];
      const dst = targetHalf[b];
      if (Math.abs(readShift) <= consts.EPS_SIGMA) {
        for (let p = 0; p < n; p++) dst[p] += cycleCount * src[p];
      } else {
        for (let p = 0; p < n; p++) {
          dst[p] += cycleCount * sampleLinearCircular(src, p + readShift);
        }
      }
    }

    if (this.blockCount % 2 === 0) {
      this.weightA += cycleCount;
      this.blocksA++;
    } else {
      this.weightB += cycleCount;
      this.blocksB++;
    }

    const expectedHalf = 0.5 * n;
    const parityOffsetBins = circularBinDistance(oddBinFloat, evenBinFloat + expectedHalf, n);
    this.parityOffsetSum += cycleCount * parityOffsetBins;
    this.parityOffsetWeight += cycleCount;
    this.periodSecSum += cycleCount * beatPeriodSec;
    this.totalCycles += cycleCount;
    this.totalDurationSec += cycleCount * consts.STAGE2_BEATS_PER_CYCLE * beatPeriodSec;
  }

  public evaluate(): {
    onset: MicroLeadingEdgeOnsetResult;
    profileF: Float64Array;
    evenMacroBin: number;
    oddMacroBin: number;
    beatPeriodSec: number;
    cyclePeriodMs: number;
  } {
    const n = this.nBins;
    const numBins2D = this.numBins2D;
    const totalW = Math.max(1, this.weightA + this.weightB);
    const beatPeriodSec = this.periodSecSum / Math.max(1, this.totalCycles);
    const cyclePeriodMs = consts.STAGE2_BEATS_PER_CYCLE * beatPeriodSec * consts.MS_PER_SEC;
    const binMs = cyclePeriodMs / Math.max(1, n);
    const evenMacroBin = this.anchorEvenBin;
    const meanParityOffset = this.parityOffsetWeight > 0 ? this.parityOffsetSum / this.parityOffsetWeight : 0;
    const oddMacroBin = wrapMod(evenMacroBin + 0.5 * n + meanParityOffset, n);

    const hasSplit = this.blocksA > 0 && this.blocksB > 0;
    const meanF: Float64Array[] = new Array(numBins2D);
    const meanA: Float64Array[] | null = hasSplit ? new Array(numBins2D) : null;
    const meanB: Float64Array[] | null = hasSplit ? new Array(numBins2D) : null;

    for (let b = 0; b < numBins2D; b++) {
      const f = new Float64Array(n);
      const sA = this.sumA[b];
      const sB = this.sumB[b];
      for (let p = 0; p < n; p++) {
        f[p] = (sA[p] + sB[p]) / totalW;
      }
      meanF[b] = f;
      if (hasSplit && meanA && meanB) {
        const a = new Float64Array(n);
        const bb = new Float64Array(n);
        for (let p = 0; p < n; p++) {
          a[p] = sA[p] / this.weightA;
          bb[p] = sB[p] / this.weightB;
        }
        meanA[b] = a;
        meanB[b] = bb;
      }
    }

    // Online per-bin comb-immune normalization & exact MMSE Wiener weights
    const corridorBins = Math.max(1, round(consts.STAGE2_WIENER_BEAT_CORRIDOR_MS / binMs));
    const bgExclBins = Math.max(corridorBins + 1, round(consts.STAGE2_WIENER_BG_EXCLUSION_MS / binMs));
    const bgIndices: number[] = [];
    const corridorIndices: number[] = [];
    for (let p = 0; p < n; p++) {
      const dMin = Math.min(Math.abs(circularBinDistance(p, evenMacroBin, n)), Math.abs(circularBinDistance(p, oddMacroBin, n)));
      if (dMin <= corridorBins) corridorIndices.push(p);
      else if (dMin > bgExclBins) bgIndices.push(p);
    }

    const useBg = bgIndices.length >= 8;
    const bgLen = useBg ? bgIndices.length : n;
    const bgBuf = new Float64Array(bgLen);
    const diffBuf = new Float64Array(bgLen);
    const devScratch = new Float64Array(bgLen);
    const splitFactor = hasSplit ? Math.sqrt(this.weightA * this.weightB) / totalW : 0;

    const binSigmas = new Float64Array(numBins2D);
    const binBgVar = new Float64Array(numBins2D);
    const binCorridorSq = new Float64Array(numBins2D);
    const liveSigmas: number[] = [];

    for (let b = 0; b < numBins2D; b++) {
      const f = meanF[b];
      let maxAbs = 0;
      for (let p = 0; p < n; p++) {
        const a = Math.abs(f[p]);
        if (a > maxAbs) maxAbs = a;
      }
      if (maxAbs <= consts.EPS_NOISE_FLOOR) continue;

      for (let i = 0; i < bgLen; i++) bgBuf[i] = f[useBg ? bgIndices[i] : i];
      const { med, sigma: spatialSig } = computeMedianAndMadSigma(bgBuf, devScratch);

      let bgMeanSq = 0;
      for (let i = 0; i < bgLen; i++) {
        const d = bgBuf[i] - med;
        bgMeanSq += d * d;
      }
      bgMeanSq /= bgLen;

      let splitSig = 0;
      if (hasSplit && meanA && meanB) {
        for (let i = 0; i < bgLen; i++) {
          const idx = useBg ? bgIndices[i] : i;
          diffBuf[i] = meanA[b][idx] - meanB[b][idx];
        }
        splitSig = splitFactor * computeMadSigma(diffBuf, computeArrayMedian(diffBuf), devScratch);
      }

      const combImmuneSig = Math.max(consts.EPS_NOISE_FLOOR, spatialSig, splitSig);
      binSigmas[b] = combImmuneSig;
      binBgVar[b] = Math.max(combImmuneSig * combImmuneSig, bgMeanSq);
      if (combImmuneSig > consts.EPS_NOISE_FLOOR) liveSigmas.push(combImmuneSig);

      let cSq = 0;
      for (let i = 0; i < corridorIndices.length; i++) {
        const d = f[corridorIndices[i]] - med;
        cSq += d * d;
      }
      binCorridorSq[b] = corridorIndices.length > 0 ? cSq / corridorIndices.length : 0;
    }

    const medLiveSigma = liveSigmas.length > 0 ? computeArrayMedian(liveSigmas) : consts.EPS_NOISE_FLOOR;
    const sigmaFloorSq = Math.max(consts.EPS_NOISE_FLOOR, 0.1 * medLiveSigma) ** 2;
    const effCorridorDof = Math.max(8, corridorIndices.length / 2.5);
    const nullRatioGate = 1 + 2 * Math.sqrt(2 / effCorridorDof);

    const effWeights = new Float64Array(numBins2D);
    let sumEff = 0;
    for (let b = 0; b < numBins2D; b++) {
      const cSq = binCorridorSq[b];
      if (cSq <= consts.EPS_VARIANCE) continue;
      const safeVar = Math.max(sigmaFloorSq, binBgVar[b]);
      const ratio = cSq / safeVar;
      if (ratio <= nullRatioGate) continue;
      const snrB = ratio - 1;
      const wB = snrB / (snrB + 1);
      const eff = wB / Math.sqrt(safeVar);
      effWeights[b] = eff;
      sumEff += eff;
    }
    if (sumEff > consts.EPS_DENOM) {
      for (let b = 0; b < numBins2D; b++) effWeights[b] /= sumEff;
    } else {
      effWeights.fill(1 / Math.max(1, numBins2D));
    }

    const collapse = (bins: readonly Float64Array[]) => {
      const out = new Float64Array(n);
      for (let b = 0; b < numBins2D; b++) {
        const w = effWeights[b];
        if (w === 0) continue;
        const prof = bins[b];
        for (let p = 0; p < n; p++) out[p] += w * prof[p];
      }
      return out;
    };

    const profileF = collapse(meanF);
    const profileA = hasSplit && meanA ? collapse(meanA) : null;
    const profileB = hasSplit && meanB ? collapse(meanB) : null;

    const onset = pickMicroLeadingEdgeOnsets({
      profileF,
      profileA,
      profileB,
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

export function computeCircularMedianBin(bins: ReadonlyArray<number>, periodBins: number): number {
  if (bins.length === 0) return 0;
  const ref = bins[0];
  const unwrapped = Float64Array.from(bins, (b) => ref + circularBinDistance(b, ref, periodBins));
  return wrapMod(computeArrayMedian(unwrapped), periodBins);
}
