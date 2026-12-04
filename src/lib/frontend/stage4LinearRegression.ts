import absPkg from '@stdlib/math-base-special-abs';
import sqrtPkg from '@stdlib/math-base-special-sqrt';
import uniformPkg from '@stdlib/random-base-uniform';
import studentTQuantile from '@stdlib/stats-base-dists-t-quantile';
import { sanitizeWatchBph } from '../watchBph';
import {
  DEFAULT_WATCH_BPH,
  EPS_DENOM,
  EPS_SIGMA,
  EPS_TIME_SEC,
  MAD_TO_STD_FACTOR,
  MS_PER_SEC,
  MS_PER_SEC_TO_SEC_PER_DAY,
  NORMAL_CONFIDENCE_95_Z,
  PPM_TO_FRACTION,
  SECONDS_PER_DAY,
  SECONDS_PER_HOUR,
  STFT_BEAT_ERROR_CENTROID_FLOOR_MS,
  STFT_BEAT_ERROR_CFD_FLOOR_MS,
  buildWatchBeatDataPointsFromTimestamps,
  clamp,
  computeArrayMedian,
  findConsensusValue1D,
  roundTo,
} from '../dsp_pipeline/main';
import type { WatchBeatDataPoint, WatchBeatPointExtractionResult } from '../dsp_pipeline/main';
import * as frontendConsts from './consts';
import type {
  BeatErrorUncertaintyBasis,
  BeatRegressionSegmentFit,
  ParityModelFit,
  ParityPointSample,
  RawBeatTimestamp,
  SegmentIntercepts,
  WatchBeatRegressionPoint,
  WatchTimegrapherRegressionOptions,
  WatchTimegrapherRegressionResult,
} from './types';

// ============================================================================
// STAGE 4: CONSENSUS-GATED PARITY-COUPLED OLS TIMEGRAPHER REGRESSION
// ============================================================================

const ZERO_MODEL: ParityModelFit = {
  slopeMsPerSec: 0,
  evenInterceptMs: 0,
  oddInterceptMs: 0,
  beatErrorMs: 0,
  sxx: 0,
  segmentFits: new Map(),
};

const resolveParity = (p: RawBeatTimestamp['parity'], idx: number): 'even' | 'odd' =>
  p === 'odd' || p === 1 ? 'odd' : p === 'even' || p === 0 ? 'even' : Math.round(idx) % 2 === 0 ? 'even' : 'odd';

const resolveSegmentId = (segId?: number): number => (typeof segId === 'number' && Number.isFinite(segId) ? Math.round(segId) : 0);

const predictParity = (m: ParityModelFit, t: number, parity: 'even' | 'odd', segmentId = 0): number => {
  const seg = m.segmentFits.get(segmentId);
  const intercept = seg
    ? parity === 'even'
      ? seg.evenInterceptMs
      : seg.oddInterceptMs
    : parity === 'even'
      ? m.evenInterceptMs
      : m.oddInterceptMs;
  return m.slopeMsPerSec * t + intercept;
};

function groupBySegment(points: ReadonlyArray<ParityPointSample>): Map<number, { even: ParityPointSample[]; odd: ParityPointSample[] }> {
  const map = new Map<number, { even: ParityPointSample[]; odd: ParityPointSample[] }>();
  for (const p of points) {
    let grp = map.get(p.segmentId);
    if (!grp) {
      grp = { even: [], odd: [] };
      map.set(p.segmentId, grp);
    }
    if (p.parity === 'even') grp.even.push(p);
    else grp.odd.push(p);
  }
  return map;
}

function summarizeSegmentFits(slopeMsPerSec: number, segmentFits: Map<number, SegmentIntercepts>, sxx: number): ParityModelFit {
  let primarySeg: SegmentIntercepts | null = null;
  let primaryId = -Infinity;
  let weightedBeSum = 0;
  let totalPairWeight = 0;

  for (const [segId, seg] of segmentFits) {
    if (!primarySeg || seg.totalCount > primarySeg.totalCount || (seg.totalCount === primarySeg.totalCount && segId > primaryId)) {
      primarySeg = seg;
      primaryId = segId;
    }
    if (seg.hasEven && seg.hasOdd && seg.pairWeight > 0) {
      weightedBeSum += seg.pairWeight * seg.beatErrorMs;
      totalPairWeight += seg.pairWeight;
    }
  }

  return {
    slopeMsPerSec,
    evenInterceptMs: primarySeg?.evenInterceptMs ?? 0,
    oddInterceptMs: primarySeg?.oddInterceptMs ?? 0,
    beatErrorMs: totalPairWeight > 0 ? weightedBeSum / totalPairWeight : 0,
    sxx,
    segmentFits,
  };
}

/** Centered within-(segment, parity) fixed-effects OLS (Frisch-Waugh-Lovell): y = s*t + b_{seg,parity}. */
function fitParityCoupledOls(points: ReadonlyArray<ParityPointSample>, fallbackFits?: Map<number, SegmentIntercepts>): ParityModelFit {
  if (points.length === 0) return ZERO_MODEL;

  const bySeg = groupBySegment(points);
  let totalSxx = 0;
  let totalSxy = 0;
  const segStats = new Map<
    number,
    {
      even: { k: number; mT: number; mY: number };
      odd: { k: number; mT: number; mY: number };
    }
  >();

  for (const [segId, { even, odd }] of bySeg) {
    const computeGrp = (grp: ParityPointSample[]) => {
      const k = grp.length;
      if (k === 0) return { k: 0, mT: 0, mY: 0 };
      const mT = grp.reduce((sum, p) => sum + p.arrivalTimeSec, 0) / k;
      const mY = grp.reduce((sum, p) => sum + p.phaseDeviationMs, 0) / k;
      totalSxx += grp.reduce((sum, p) => sum + (p.arrivalTimeSec - mT) ** 2, 0);
      totalSxy += grp.reduce((sum, p) => sum + (p.arrivalTimeSec - mT) * (p.phaseDeviationMs - mY), 0);
      return { k, mT, mY };
    };
    segStats.set(segId, { even: computeGrp(even), odd: computeGrp(odd) });
  }

  const slope = totalSxx > EPS_DENOM ? totalSxy / totalSxx : 0;
  const segmentFits = new Map<number, SegmentIntercepts>();

  for (const [segId, { even, odd }] of segStats) {
    const hasEven = even.k > 0;
    const hasOdd = odd.k > 0;
    const bEven = hasEven ? even.mY - slope * even.mT : hasOdd ? odd.mY - slope * odd.mT : 0;
    const bOdd = hasOdd ? odd.mY - slope * odd.mT : bEven;
    segmentFits.set(segId, {
      evenInterceptMs: bEven,
      oddInterceptMs: bOdd,
      beatErrorMs: hasEven && hasOdd ? absPkg(bEven - bOdd) : 0,
      hasEven,
      hasOdd,
      pairWeight: Math.min(even.k, odd.k),
      totalCount: even.k + odd.k,
    });
  }

  if (fallbackFits) {
    for (const [segId, seg] of fallbackFits) {
      if (!segmentFits.has(segId)) {
        segmentFits.set(segId, { ...seg, pairWeight: 0, totalCount: 0 });
      }
    }
  }

  return summarizeSegmentFits(slope, segmentFits, totalSxx);
}

/**
 * Exact Frisch-Waugh-Lovell 95% Student-t CI for the pair-weighted within-segment Beat Error
 * `sum_g w_g |b_{E,g} - b_{O,g}|`, accounting for the shared global slope `s` across segments.
 */
function computeBeatErrorOlsCi95Ms(inlierPoints: ReadonlyArray<ParityPointSample>, sumSqRes: number, df: number, sxx: number): number {
  if (df < 1 || sumSqRes <= 0) return 0;
  const bySeg = groupBySegment(inlierPoints);

  const pairs: Array<{ weight: number; nE: number; nO: number; dtMean: number }> = [];
  let totalWeight = 0;
  for (const { even, odd } of bySeg.values()) {
    if (even.length === 0 || odd.length === 0) continue;
    const w = Math.min(even.length, odd.length);
    const mTE = even.reduce((s, p) => s + p.arrivalTimeSec, 0) / even.length;
    const mTO = odd.reduce((s, p) => s + p.arrivalTimeSec, 0) / odd.length;
    pairs.push({ weight: w, nE: even.length, nO: odd.length, dtMean: mTE - mTO });
    totalWeight += w;
  }
  if (pairs.length === 0 || totalWeight <= 0) return 0;

  let groupMeanVarFactor = 0;
  let weightedDtMean = 0;
  for (const p of pairs) {
    const nw = p.weight / totalWeight;
    groupMeanVarFactor += nw * nw * (1 / p.nE + 1 / p.nO);
    weightedDtMean += nw * p.dtMean;
  }
  const slopeVarFactor = sxx > EPS_DENOM ? (weightedDtMean * weightedDtMean) / sxx : 0;
  const residVar = sumSqRes / df;
  const seBeMs = sqrtPkg(residVar * (groupMeanVarFactor + slopeVarFactor));
  return studentTQuantile(frontendConsts.STAGE4_CONFIDENCE_T_QUANTILE_P, df) * seBeMs;
}

function findShortestHalfCenter(values: ReadonlyArray<number>, ref?: number): number {
  const n = values.length;
  if (n <= 1) return values[0] ?? 0;
  if (n === 2) {
    if (ref === undefined) return 0.5 * (values[0] + values[1]);
    return absPkg(values[0] - ref) <= absPkg(values[1] - ref) ? values[0] : values[1];
  }
  const sorted = Float64Array.from(values).sort();
  const h = Math.ceil(n / 2);
  return sorted.subarray(0, n - h + 1).reduce(
    (best, low, i) => {
      const high = sorted[i + h - 1];
      const w = high - low;
      const mid = 0.5 * (low + high);
      const closer = ref !== undefined && absPkg(mid - ref) < absPkg(best.mid - ref);
      return w < best.w - EPS_SIGMA || (absPkg(w - best.w) <= EPS_SIGMA && closer) ? { w, mid } : best;
    },
    { w: Infinity, mid: sorted[0] },
  ).mid;
}

function fitInterceptsForSlope(
  points: ReadonlyArray<ParityPointSample>,
  slope: number,
  centerFn: (vals: ReadonlyArray<number>, ref?: number) => number,
): ParityModelFit {
  const bySeg = groupBySegment(points);
  const segmentFits = new Map<number, SegmentIntercepts>();

  for (const [segId, { even, odd }] of bySeg) {
    const evenInts = even.map((p) => p.phaseDeviationMs - slope * p.arrivalTimeSec);
    const oddInts = odd.map((p) => p.phaseDeviationMs - slope * p.arrivalTimeSec);
    const hasEven = evenInts.length > 0;
    const hasOdd = oddInts.length > 0;
    const bEven = hasEven ? centerFn(evenInts) : hasOdd ? centerFn(oddInts) : 0;
    const bOdd = hasOdd ? centerFn(oddInts, hasEven ? bEven : undefined) : bEven;
    segmentFits.set(segId, {
      evenInterceptMs: bEven,
      oddInterceptMs: bOdd,
      beatErrorMs: hasEven && hasOdd ? absPkg(bEven - bOdd) : 0,
      hasEven,
      hasOdd,
      pairWeight: Math.min(evenInts.length, oddInts.length),
      totalCount: evenInts.length + oddInts.length,
    });
  }

  return summarizeSegmentFits(slope, segmentFits, 0);
}

function collectCandidateSlopes(
  points: ReadonlyArray<ParityPointSample>,
  olsSlope: number,
  maxPairSamples: number,
  seed: number,
): number[] {
  const baseCandidates = Number.isFinite(olsSlope) ? [0, olsSlope] : [0];
  const activeGroups: ParityPointSample[][] = [];
  for (const { even, odd } of groupBySegment(points).values()) {
    if (even.length >= 2) activeGroups.push(even);
    if (odd.length >= 2) activeGroups.push(odd);
  }
  if (activeGroups.length === 0) return baseCandidates;

  const groupPairs = activeGroups.map((g) => (g.length * (g.length - 1)) / 2);
  const totalPairs = groupPairs.reduce((sum, c) => sum + c, 0);
  const budget = Math.max(frontendConsts.STAGE4_MIN_PAIR_BUDGET, Math.floor(maxPairSamples));

  const pairSlope = (a: ParityPointSample, b: ParityPointSample): number | null => {
    const dt = b.arrivalTimeSec - a.arrivalTimeSec;
    return absPkg(dt) > EPS_TIME_SEC ? (b.phaseDeviationMs - a.phaseDeviationMs) / dt : null;
  };

  if (totalPairs <= budget) {
    const exhaustiveSlopes = activeGroups
      .flatMap((grp) => grp.flatMap((a, i) => grp.slice(i + 1).map((b) => pairSlope(a, b))))
      .filter((s): s is number => s !== null);
    return [...baseCandidates, ...exhaustiveSlopes];
  }

  const rand = uniformPkg.factory(0, 1, {
    seed: Math.max(1, seed >>> 0 || frontendConsts.DEFAULT_STAGE4_SEED),
  });
  let running = 0;
  const cumulativeShares = groupPairs.map((c) => {
    running += c / Math.max(1, totalPairs);
    return running;
  });

  const sampledSlopes = Array.from({ length: budget }, () => {
    const u = rand();
    let grpIdx = cumulativeShares.findIndex((share) => u < share);
    if (grpIdx < 0) grpIdx = activeGroups.length - 1;
    const grp = activeGroups[grpIdx];
    const i = Math.floor(rand() * grp.length);
    const rawJ = Math.floor(rand() * (grp.length - 1));
    const j = rawJ >= i ? rawJ + 1 : rawJ;
    return pairSlope(grp[i], grp[j]);
  }).filter((s): s is number => s !== null);

  return [...baseCandidates, ...sampledSlopes];
}

function countActiveSegmentParityGroups(points: ReadonlyArray<ParityPointSample>): number {
  let count = 0;
  for (const { even, odd } of groupBySegment(points).values()) {
    if (even.length > 0) count++;
    if (odd.length > 0) count++;
  }
  return count;
}

function estimateAutoGateThresholdMs(points: ReadonlyArray<ParityPointSample>, candidateSlopes: ReadonlyArray<number>): number {
  const n = points.length;
  const numParams = countActiveSegmentParityGroups(points) + 1;
  const hIdx = Math.min(n - 1, Math.floor((n + numParams - (n < frontendConsts.STAGE4_LMS_SMALL_N_CUTOFF ? 0 : 2)) / 2));
  const bestOrderRes = candidateSlopes.reduce((best, slope) => {
    const cand = fitInterceptsForSlope(points, slope, findShortestHalfCenter);
    const sortedAbsRes = Float64Array.from(points, (p) =>
      absPkg(p.phaseDeviationMs - predictParity(cand, p.arrivalTimeSec, p.parity, p.segmentId)),
    ).sort();
    const orderRes = sortedAbsRes[hIdx];
    return orderRes < best ? orderRes : best;
  }, Infinity);

  if (!Number.isFinite(bestOrderRes)) return frontendConsts.DEFAULT_STAGE4_INLIER_THRESHOLD_MS;
  const dofScale = n <= numParams + 1 ? 1 : sqrtPkg(n / Math.max(1, n - numParams));
  return roundTo(
    clamp(
      frontendConsts.STAGE4_AUTO_GATE_SIGMA_MULTIPLIER * MAD_TO_STD_FACTOR * dofScale * bestOrderRes,
      frontendConsts.STAGE4_AUTO_GATE_MIN_MS,
      frontendConsts.STAGE4_AUTO_GATE_MAX_MS,
    ),
    3,
  );
}

function scoreMsac(points: ReadonlyArray<ParityPointSample>, m: ParityModelFit, tau: number) {
  const inlierSqErrs = points
    .map((p) => absPkg(p.phaseDeviationMs - predictParity(m, p.arrivalTimeSec, p.parity, p.segmentId)))
    .filter((err) => err <= tau)
    .map((err) => err * err);

  const inliers = inlierSqErrs.length;
  const sse = inlierSqErrs.reduce((sum, e2) => sum + e2, 0);
  const loss = sse + (points.length - inliers) * tau * tau;

  return { loss, inliers, mse: inliers > 0 ? sse / inliers : Infinity };
}

function runConsensusGateOls(
  points: ReadonlyArray<ParityPointSample>,
  candidateSlopes: ReadonlyArray<number>,
  tau: number,
): { model: ParityModelFit; inlierMask: boolean[] } {
  const centerFn = (vals: ReadonlyArray<number>, ref?: number) => findConsensusValue1D(vals, tau, ref);
  const { model: best } = candidateSlopes.reduce(
    (acc, slope) => {
      const cand = fitInterceptsForSlope(points, slope, centerFn);
      const s = scoreMsac(points, cand, tau);
      const betterMse = s.mse < acc.score.mse - EPS_DENOM;
      const tiedMse = absPkg(s.mse - acc.score.mse) <= EPS_DENOM && s.inliers > acc.score.inliers;
      const isBetter = s.loss < acc.score.loss - EPS_DENOM || (absPkg(s.loss - acc.score.loss) <= EPS_DENOM && (betterMse || tiedMse));
      return isBetter ? { model: cand, score: s } : acc;
    },
    { model: ZERO_MODEL, score: { loss: Infinity, inliers: -1, mse: Infinity } },
  );

  const maskOf = (m: ParityModelFit) =>
    points.map((p) => absPkg(p.phaseDeviationMs - predictParity(m, p.arrivalTimeSec, p.parity, p.segmentId)) <= tau);

  const mask1 = maskOf(best);
  let finalModel = best;
  const ols1 = fitParityCoupledOls(
    points.filter((_, i) => mask1[i]),
    best.segmentFits,
  );

  if (ols1.sxx > EPS_DENOM) {
    finalModel = ols1;
    const mask2 = maskOf(ols1);

    if (mask2.some((v, i) => v !== mask1[i])) {
      const ols2 = fitParityCoupledOls(
        points.filter((_, i) => mask2[i]),
        best.segmentFits,
      );

      if (ols2.sxx > EPS_DENOM && scoreMsac(points, ols2, tau).loss <= scoreMsac(points, ols1, tau).loss + EPS_DENOM) {
        finalModel = ols2;
      }
    }
  }

  return { model: finalModel, inlierMask: maskOf(finalModel) };
}

/**
 * Pure regression on raw beat timestamps or collated Stage 3 beat points using a deterministic
 * LMS/MSAC consensus gate followed by exact within-(segment, parity) fixed-effects OLS on the inliers.
 */
function runConsensusOlsBeatRegression(
  rawBeats: ReadonlyArray<RawBeatTimestamp>,
  nominalPeriodSec: number,
  bph: number,
  options: {
    inlierThresholdMs?: number;
    maxPairSamples?: number;
    seed?: number;
    clockUncertaintyPpm?: number | null;
    beatErrorBasis?: BeatErrorUncertaintyBasis;
    beatErrorEpochSpreadMs?: number;
  } = {},
): WatchTimegrapherRegressionResult {
  const beatErrorBasis: BeatErrorUncertaintyBasis = options.beatErrorBasis ?? 'macro-centroid';
  const beatErrorStftFloorMs = beatErrorBasis === 'micro-cfd' ? STFT_BEAT_ERROR_CFD_FLOOR_MS : STFT_BEAT_ERROR_CENTROID_FLOOR_MS;
  const beatErrorEpochSpreadMs =
    typeof options.beatErrorEpochSpreadMs === 'number' &&
    Number.isFinite(options.beatErrorEpochSpreadMs) &&
    options.beatErrorEpochSpreadMs > 0
      ? options.beatErrorEpochSpreadMs
      : 0;

  const n = rawBeats.length;
  if (n < 2) {
    return {
      bph,
      driftSlopeMsPerSec: 0,
      driftSecPerDay: 0,
      driftPpm: 0,
      evenInterceptMs: 0,
      oddInterceptMs: 0,
      beatErrorMs: 0,
      beatErrorUncertaintyMs: roundTo(Math.hypot(beatErrorStftFloorMs, beatErrorEpochSpreadMs), 2),
      beatErrorStftFloorMs: roundTo(beatErrorStftFloorMs, 3),
      beatErrorOlsCi95Ms: 0,
      beatErrorEpochSpreadMs: roundTo(beatErrorEpochSpreadMs, 3),
      beatErrorBasis,
      inlierThresholdMs: options.inlierThresholdMs ?? frontendConsts.DEFAULT_STAGE4_INLIER_THRESHOLD_MS,
      inlierCount: 0,
      outlierCount: 0,
      totalBeats: n,
      inlierJitterRmsMs: 0,
      confidence95SecPerDay: 0,
      beats: [],
      segments: [],
      unfilteredOlsDriftSecPerDay: 0,
    };
  }

  const gridIndices = rawBeats.map((b, i) => (typeof b.beatIndex === 'number' && Number.isFinite(b.beatIndex) ? b.beatIndex : i));
  const parities = rawBeats.map((b, i) => resolveParity(b.parity, gridIndices[i]));
  const segmentIds = rawBeats.map((b) => resolveSegmentId(b.segmentId));
  const hasPrecomputedDev = rawBeats.every((b) => typeof b.nominalTimeSec === 'number' && typeof b.phaseDeviationMs === 'number');
  const normalizedPoints: Array<WatchBeatDataPoint & { segmentId: number }> = hasPrecomputedDev
    ? rawBeats.map((b, i) => ({
        beatIndex: gridIndices[i],
        parity: parities[i],
        segmentId: segmentIds[i],
        arrivalTimeSec: b.arrivalTimeSec,
        nominalTimeSec: b.nominalTimeSec as number,
        phaseDeviationMs: b.phaseDeviationMs as number,
        peakAmplitude: b.peakAmplitude ?? frontendConsts.STAGE4_DEFAULT_PEAK_AMPLITUDE,
      }))
    : buildWatchBeatDataPointsFromTimestamps(
        rawBeats.map((b) => b.arrivalTimeSec),
        rawBeats.map((b) => b.peakAmplitude ?? frontendConsts.STAGE4_DEFAULT_PEAK_AMPLITUDE),
        nominalPeriodSec,
        segmentIds,
        gridIndices,
        parities,
      ).map((pt, i) => ({ ...pt, segmentId: segmentIds[i] }));

  const unfilteredOls = fitParityCoupledOls(normalizedPoints);
  const candidateSlopes = collectCandidateSlopes(
    normalizedPoints,
    unfilteredOls.slopeMsPerSec,
    options.maxPairSamples ?? frontendConsts.DEFAULT_STAGE4_MAX_PAIR_SAMPLES,
    options.seed ?? frontendConsts.DEFAULT_STAGE4_SEED,
  );
  const inlierThresholdMs =
    options.inlierThresholdMs !== undefined && options.inlierThresholdMs > 0
      ? options.inlierThresholdMs
      : estimateAutoGateThresholdMs(normalizedPoints, candidateSlopes);
  const { model: finalModel, inlierMask } = runConsensusGateOls(normalizedPoints, candidateSlopes, inlierThresholdMs);

  const evaluated = normalizedPoints.map((p, i) => {
    const fitted = predictParity(finalModel, p.arrivalTimeSec, p.parity, p.segmentId);
    const residual = p.phaseDeviationMs - fitted;
    return { p, fitted, residual, isInlier: inlierMask[i] };
  });

  const beats: WatchBeatRegressionPoint[] = evaluated.map(({ p, fitted, isInlier }) => ({
    beatIndex: p.beatIndex,
    parity: p.parity,
    segmentId: p.segmentId,
    arrivalTimeSec: p.arrivalTimeSec,
    nominalTimeSec: p.nominalTimeSec,
    phaseDeviationMs: roundTo(p.phaseDeviationMs, 4),
    fittedDeviationMs: roundTo(fitted, 4),
    peakAmplitude: p.peakAmplitude,
    isInlier,
  }));

  const inliers = evaluated.filter((e) => e.isInlier);
  const inlierCount = inliers.length;
  const sumSqRes = inliers.reduce((sum, e) => sum + e.residual * e.residual, 0);
  const allAbsRes = Float64Array.from(evaluated, (e) => absPkg(e.residual));

  const inlierPoints = inliers.map((e) => e.p);
  const sxx = fitParityCoupledOls(inlierPoints).sxx;
  const df = inlierCount - (countActiveSegmentParityGroups(inlierPoints) + 1);
  const inlierJitterRmsMs = inlierCount > 0 ? sqrtPkg(sumSqRes / inlierCount) : computeArrayMedian(allAbsRes) * MAD_TO_STD_FACTOR;
  const watchCi95SecPerDay =
    df >= 1 && sxx > EPS_DENOM
      ? studentTQuantile(frontendConsts.STAGE4_CONFIDENCE_T_QUANTILE_P, df) *
        (sqrtPkg(sumSqRes / df) / sqrtPkg(sxx)) *
        MS_PER_SEC_TO_SEC_PER_DAY
      : 0;
  const clockSePpm =
    typeof options.clockUncertaintyPpm === 'number' && Number.isFinite(options.clockUncertaintyPpm) && options.clockUncertaintyPpm > 0
      ? options.clockUncertaintyPpm
      : 0;
  const clockCi95SecPerDay = NORMAL_CONFIDENCE_95_Z * clockSePpm * PPM_TO_FRACTION * SECONDS_PER_DAY;
  const confidence95SecPerDay = watchCi95SecPerDay > 0 ? roundTo(sqrtPkg(watchCi95SecPerDay ** 2 + clockCi95SecPerDay ** 2), 2) : 0;

  // Beat Error total uncertainty: quadrature combination of locked 2.5 ms STFT floor + multi-epoch spread + OLS parity-intercept CI
  const beatErrorOlsCi95Ms = computeBeatErrorOlsCi95Ms(inlierPoints, sumSqRes, df, sxx);
  const beatErrorUncertaintyMs = roundTo(sqrtPkg(beatErrorStftFloorMs ** 2 + beatErrorEpochSpreadMs ** 2 + beatErrorOlsCi95Ms ** 2), 2);

  const segBuckets = new Map<number, { start: number; end: number; inliers: number }>();
  for (const { p, isInlier } of evaluated) {
    const b = segBuckets.get(p.segmentId);
    if (!b) {
      segBuckets.set(p.segmentId, { start: p.arrivalTimeSec, end: p.arrivalTimeSec, inliers: isInlier ? 1 : 0 });
    } else {
      if (p.arrivalTimeSec < b.start) b.start = p.arrivalTimeSec;
      if (p.arrivalTimeSec > b.end) b.end = p.arrivalTimeSec;
      if (isInlier) b.inliers++;
    }
  }
  const segments: BeatRegressionSegmentFit[] = [...segBuckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([segmentId, b]) => {
      const sf = finalModel.segmentFits.get(segmentId);
      return {
        segmentId,
        startTimeSec: roundTo(b.start, 6),
        endTimeSec: roundTo(b.end, 6),
        evenInterceptMs: roundTo(sf?.evenInterceptMs ?? finalModel.evenInterceptMs, 4),
        oddInterceptMs: roundTo(sf?.oddInterceptMs ?? finalModel.oddInterceptMs, 4),
        beatErrorMs: roundTo(sf?.beatErrorMs ?? finalModel.beatErrorMs, 3),
        inlierCount: b.inliers,
      };
    });

  // 1 ms/s = +86.4 s/day = +1000 ppm
  const driftSlopeMsPerSec = roundTo(finalModel.slopeMsPerSec, 6);
  return {
    bph,
    driftSlopeMsPerSec,
    driftSecPerDay: roundTo(driftSlopeMsPerSec * MS_PER_SEC_TO_SEC_PER_DAY, 2),
    driftPpm: roundTo(driftSlopeMsPerSec * MS_PER_SEC, 2),
    evenInterceptMs: roundTo(finalModel.evenInterceptMs, 4),
    oddInterceptMs: roundTo(finalModel.oddInterceptMs, 4),
    beatErrorMs: roundTo(finalModel.beatErrorMs, 3),
    beatErrorUncertaintyMs,
    beatErrorStftFloorMs: roundTo(beatErrorStftFloorMs, 3),
    beatErrorOlsCi95Ms: roundTo(beatErrorOlsCi95Ms, 3),
    beatErrorEpochSpreadMs: roundTo(beatErrorEpochSpreadMs, 3),
    beatErrorBasis,
    inlierThresholdMs: roundTo(inlierThresholdMs, 3),
    inlierCount,
    outlierCount: n - inlierCount,
    totalBeats: n,
    inlierJitterRmsMs: roundTo(inlierJitterRmsMs, 4),
    confidence95SecPerDay,
    beats,
    segments,
    unfilteredOlsDriftSecPerDay: roundTo(unfilteredOls.slopeMsPerSec * MS_PER_SEC_TO_SEC_PER_DAY, 2),
  };
}

/** STAGE 4: Pure Linear Regression on Watch Beat Data Points. */
export function regressWatchBeatPoints(
  extractionOrPoints: WatchBeatPointExtractionResult | ReadonlyArray<WatchBeatDataPoint | RawBeatTimestamp>,
  options: WatchTimegrapherRegressionOptions = {},
): WatchTimegrapherRegressionResult {
  const extractionObj = Array.isArray(extractionOrPoints) ? null : (extractionOrPoints as WatchBeatPointExtractionResult);
  const bph = sanitizeWatchBph(options.bph ?? extractionObj?.bph) || DEFAULT_WATCH_BPH;
  const rawPoints = extractionObj ? extractionObj.points : (extractionOrPoints as ReadonlyArray<WatchBeatDataPoint | RawBeatTimestamp>);
  const beatErrorBasis: BeatErrorUncertaintyBasis =
    options.beatErrorBasis ?? (extractionObj?.microBeatErrorConfidence === 'high' ? 'micro-cfd' : 'macro-centroid');
  const beatErrorEpochSpreadMs = options.beatErrorEpochSpreadMs ?? extractionObj?.microEpochBeatErrorSpreadMs ?? 0;
  return runConsensusOlsBeatRegression(rawPoints, extractionObj?.nominalBeatIntervalSec ?? SECONDS_PER_HOUR / bph, bph, {
    ...options,
    beatErrorBasis,
    beatErrorEpochSpreadMs,
  });
}
