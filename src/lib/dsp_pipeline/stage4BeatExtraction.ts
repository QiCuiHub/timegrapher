import kalmanFilterPkg from 'kalman-filter';
import * as consts from './consts';
import {
  circularBinDistance,
  clamp,
  computeArrayMedian,
  computeMedianAndMadSigma,
  refineParabolicPeakIndex,
  roundTo,
  wrapMod,
} from './sharedMath';
import type { WatchBeatDataPoint } from './types';

const { KalmanFilter } = kalmanFilterPkg;
const round = Math.round;

// ============================================================================
// STAGE 4: MATCHED FILTER, 3-STATE KALMAN / PLL & MICRO ONSET PRIMITIVES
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
  if (nBins < consts.STAGE4_MIN_NCC_BINS || numTaps < consts.STAGE4_MIN_NCC_BINS) return 0;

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
  const initPhaseStdSec = consts.DEFAULT_STAGE4_INIT_PHASE_STD_SEC;
  const initParityStdSec = consts.DEFAULT_STAGE4_INIT_PARITY_STD_SEC;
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
  const initRateStdSPerDay = params.initRateStdSPerDay ?? consts.DEFAULT_STAGE4_INIT_RATE_STD_S_PER_DAY;
  const initPeriodStdSec = nominalBeatIntervalSec * (initRateStdSPerDay / consts.SECONDS_PER_DAY);

  const qPhaseBeatVar =
    ((params.processPhaseNoiseMsPerBeat ?? consts.DEFAULT_STAGE4_PROCESS_PHASE_NOISE_MS_PER_BEAT) / consts.MS_PER_SEC) ** 2;
  const qPeriodBeatVar =
    (nominalBeatIntervalSec *
      ((params.processRateNoiseSPerDayPerBeat ?? consts.DEFAULT_STAGE4_PROCESS_RATE_NOISE_S_PER_DAY_PER_BEAT) / consts.SECONDS_PER_DAY)) **
    2;
  const qParityBeatVar =
    ((params.processParityNoiseMsPerBeat ?? consts.DEFAULT_STAGE4_PROCESS_PARITY_NOISE_MS_PER_BEAT) / consts.MS_PER_SEC) ** 2;
  const singleBeatMeasVar =
    ((params.singleBeatMeasStdMs ?? consts.DEFAULT_STAGE4_SINGLE_BEAT_MEAS_STD_MS) / consts.MS_PER_SEC) ** 2;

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

/**
 * 2,000 Hz Cross-Parity Soft-Saturated Presence Cross-Correlation + Corridor Onset Detector.
 */
export function pickMicroCrossParityOnsets(
  profile: Float64Array,
  evenMacroBin: number,
  oddMacroBin: number,
  cyclePeriodMs: number,
  beatPeriodMs: number,
): {
  valid: boolean;
  evenOnsetBin: number;
  oddOnsetBin: number;
  evenSpanMs: number;
  oddSpanMs: number;
  xcorrSimilarity: number;
  bgMed: number;
  bgSigma: number;
} {
  const n = profile.length;
  const binMs = cyclePeriodMs / Math.max(1, n);

  const smooth = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    smooth[i] = 0.2 * profile[wrapMod(i - 1, n)] + 0.6 * profile[i] + 0.2 * profile[wrapMod(i + 1, n)];
  }

  const maskBins = round(consts.STAGE4_MICRO_BG_MASK_MS / binMs);
  const bgVals: number[] = [];
  for (let i = 0; i < n; i++) {
    const dE = Math.abs(circularBinDistance(i, evenMacroBin, n));
    const dO = Math.abs(circularBinDistance(i, oddMacroBin, n));
    if (dE > maskBins && dO > maskBins) {
      bgVals.push(smooth[i]);
    }
  }
  const { med: bgMed, sigma: bgSigma } =
    bgVals.length >= 8 ? computeMedianAndMadSigma(Float64Array.from(bgVals)) : computeMedianAndMadSigma(smooth);

  // Step 1: Soft-saturated sub-event presence cross-correlation (Tick vs. Tock)
  const expectedHalfBins = beatPeriodMs / binMs;
  const refOddBin = wrapMod(evenMacroBin + expectedHalfBins, n);
  const winHalfBins = Math.max(4, round(consts.STAGE4_MICRO_XCORR_HALF_WINDOW_MS / binMs));
  const maxLagBins = Math.max(2, round(consts.STAGE4_MICRO_XCORR_MAX_LAG_MS / binMs));

  const eCenterInt = round(evenMacroBin);
  const oCenterInt = round(refOddBin);
  const fracAlignBins = refOddBin - oCenterInt - (evenMacroBin - eCenterInt);

  let maxEvenEx = 0;
  let maxOddEx = 0;
  for (let u = -winHalfBins; u <= winHalfBins; u++) {
    const xe = smooth[wrapMod(eCenterInt + u, n)] - bgMed;
    const xo = smooth[wrapMod(oCenterInt + u, n)] - bgMed;
    if (xe > maxEvenEx) maxEvenEx = xe;
    if (xo > maxOddEx) maxOddEx = xo;
  }

  const satScaleEven = Math.max(
    consts.EPS_SIGMA,
    consts.STAGE4_MICRO_SATURATION_SIGMA * bgSigma,
    consts.STAGE4_MICRO_SATURATION_REL_FLOOR * maxEvenEx,
  );
  const satScaleOdd = Math.max(
    consts.EPS_SIGMA,
    consts.STAGE4_MICRO_SATURATION_SIGMA * bgSigma,
    consts.STAGE4_MICRO_SATURATION_REL_FLOOR * maxOddEx,
  );

  const winLen = 2 * winHalfBins + 1;
  const pEven = new Float64Array(winLen);
  const pOdd = new Float64Array(winLen);
  let normE2 = 0;
  let normO2 = 0;
  for (let u = -winHalfBins; u <= winHalfBins; u++) {
    const xe = Math.max(0, smooth[wrapMod(eCenterInt + u, n)] - bgMed);
    const xo = Math.max(0, smooth[wrapMod(oCenterInt + u, n)] - bgMed);
    const pe = xe / Math.sqrt(xe * xe + satScaleEven * satScaleEven);
    const po = xo / Math.sqrt(xo * xo + satScaleOdd * satScaleOdd);
    pEven[u + winHalfBins] = pe;
    pOdd[u + winHalfBins] = po;
    normE2 += pe * pe;
    normO2 += po * po;
  }

  if (normE2 <= consts.EPS_VARIANCE || normO2 <= consts.EPS_VARIANCE) {
    return {
      valid: false,
      evenOnsetBin: wrapMod(evenMacroBin, n),
      oddOnsetBin: wrapMod(oddMacroBin, n),
      evenSpanMs: 0,
      oddSpanMs: 0,
      xcorrSimilarity: 0,
      bgMed,
      bgSigma,
    };
  }

  const numLags = 2 * maxLagBins + 1;
  const xcorrScores = new Float64Array(numLags);
  let bestLagIdx = maxLagBins;
  let bestDot = -1;
  for (let lIdx = 0; lIdx < numLags; lIdx++) {
    const lag = lIdx - maxLagBins;
    let dot = 0;
    const uMin = Math.max(-winHalfBins, -winHalfBins - lag);
    const uMax = Math.min(winHalfBins, winHalfBins - lag);
    for (let u = uMin; u <= uMax; u++) {
      dot += pEven[u + winHalfBins] * pOdd[u + lag + winHalfBins];
    }
    xcorrScores[lIdx] = dot;
    if (
      dot > bestDot + consts.EPS_DENOM ||
      (Math.abs(dot - bestDot) <= consts.EPS_DENOM && Math.abs(lag) < Math.abs(bestLagIdx - maxLagBins))
    ) {
      bestDot = dot;
      bestLagIdx = lIdx;
    }
  }

  const exactLagIdx = refineParabolicPeakIndex(xcorrScores, bestLagIdx, false).exactIndex;
  const xcorrParityBins = exactLagIdx - maxLagBins - fracAlignBins;
  const xcorrSimilarity = bestDot > 0 ? clamp(bestDot / Math.sqrt(normE2 * normO2), 0, 1) : 0;

  // Step 2: Leading threshold crossing & Unlock-to-Drop burst span per corridor
  const scanCorridorExtent = (macroBin: number) => {
    const cBin = round(macroBin);
    let maxEx = 0;
    for (let u = -winHalfBins; u <= winHalfBins; u++) {
      const ex = smooth[wrapMod(cBin + u, n)] - bgMed;
      if (ex > maxEx) maxEx = ex;
    }
    const gate = Math.max(consts.STAGE4_MICRO_SATURATION_SIGMA * bgSigma, consts.STAGE4_MICRO_REL_PROMINENCE_FLOOR * maxEx);
    let firstCrossU: number | null = null;
    let lastPeakU = -winHalfBins;
    for (let u = -winHalfBins + 1; u < winHalfBins; u++) {
      const prevEx = smooth[wrapMod(cBin + u - 1, n)] - bgMed;
      const curEx = smooth[wrapMod(cBin + u, n)] - bgMed;
      const nextEx = smooth[wrapMod(cBin + u + 1, n)] - bgMed;
      if (firstCrossU === null && curEx >= gate) {
        const denom = curEx - prevEx;
        firstCrossU = denom > consts.EPS_SIGMA ? u - 1 + clamp((gate - prevEx) / denom, 0, 1) : u;
      }
      if (curEx >= gate && curEx >= prevEx && curEx >= nextEx) {
        lastPeakU = u;
      }
    }
    if (firstCrossU === null) {
      return { found: false, onsetBin: wrapMod(macroBin, n), spanMs: 0 };
    }
    // Step back 1 bin (0.5 ms) from gate crossing to sit at the baseline foot of the 2.5 ms Hann mainlobe
    const footU = firstCrossU - 1.0;
    return {
      found: true,
      onsetBin: wrapMod(cBin + footU, n),
      spanMs: Math.max(0, (Math.max(firstCrossU, lastPeakU) - footU) * binMs),
    };
  };

  const eExt = scanCorridorExtent(evenMacroBin);
  const oExt = scanCorridorExtent(oddMacroBin);
  const indepParityBins = circularBinDistance(oExt.onsetBin, eExt.onsetBin + expectedHalfBins, n);
  const resBins = xcorrParityBins - indepParityBins;

  let evenOnsetBin: number;
  let oddOnsetBin: number;
  if (
    eExt.found &&
    oExt.found &&
    Math.abs(eExt.spanMs - oExt.spanMs) <= consts.STAGE4_MICRO_MAX_BURST_SPAN_DIFF_MS &&
    Math.abs(resBins) * binMs <= consts.STAGE4_MICRO_MAX_BURST_SPAN_DIFF_MS
  ) {
    evenOnsetBin = wrapMod(eExt.onsetBin - 0.5 * resBins, n);
    oddOnsetBin = wrapMod(oExt.onsetBin + 0.5 * resBins, n);
  } else if (oExt.found && (!eExt.found || oExt.spanMs >= eExt.spanMs)) {
    oddOnsetBin = oExt.onsetBin;
    evenOnsetBin = wrapMod(oddOnsetBin - expectedHalfBins - xcorrParityBins, n);
  } else {
    evenOnsetBin = eExt.found ? eExt.onsetBin : wrapMod(evenMacroBin, n);
    oddOnsetBin = wrapMod(evenOnsetBin + expectedHalfBins + xcorrParityBins, n);
  }

  return {
    valid: true,
    evenOnsetBin,
    oddOnsetBin,
    evenSpanMs: eExt.spanMs,
    oddSpanMs: oExt.spanMs,
    xcorrSimilarity,
    bgMed,
    bgSigma,
  };
}

export function computeCircularMedianBin(bins: ReadonlyArray<number>, periodBins: number): number {
  if (bins.length === 0) return 0;
  const ref = bins[0];
  const unwrapped = Float64Array.from(bins, (b) => ref + circularBinDistance(b, ref, periodBins));
  return wrapMod(computeArrayMedian(unwrapped), periodBins);
}
