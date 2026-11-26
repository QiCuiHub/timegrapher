import { bphToTickPeriodMs, sanitizeWatchBph } from '../watchBph';
import * as consts from './consts';
import {
  circularBinDistance,
  clamp,
  computeArrayMedian,
  computeMadSigma,
  computeMedianAndMadSigma,
  findPeakBin,
  refineParabolicPeakIndex,
  roundTo,
  sampleCatmullRom,
  sampleLinearCircular,
  toSnrDb,
  wrapMod,
} from './sharedMath';
import type {
  CombCandidate,
  HarmonicCombCancellationOptions,
  HarmonicCombCancellationResult,
  HarmonicCombParams,
  Stage1WhiteningInput,
  Stage2BootstrapFoldInput,
  Stage2CycleWindowFoldInternalResult,
  Stage2CycleWindowFoldRequest,
  Stage2CycleWindowFoldResult,
  Stage2RadonChunkEvaluation,
  StationaryCombModel,
  SubEpochFoldingOptions,
  TwoPeakCandidateConfig,
  TwoPeakCandidateEvaluation,
  TwoPeakPickerParams,
} from './types';

const floor = Math.floor;
const round = Math.round;
const rangeInclusive = (start: number, end: number): number[] =>
  end >= start ? Array.from({ length: end - start + 1 }, (_, i) => start + i) : [];

// ============================================================================
// STAGE 2: 2xT0 CROSS-SPECTRUM CYCLE FOLDING & GLOBAL RADON ACQUISITION
// ============================================================================

export function resolveTwoPeakPickerConfig(opts: TwoPeakCandidateConfig = {}): TwoPeakPickerParams {
  const bounds = consts.STAGE2_TWO_PEAK_PARAM_BOUNDS;
  return {
    minPeakSnrDb: clamp(opts.minPeakSnrDb ?? consts.DEFAULT_STAGE2_MIN_PEAK_SNR_DB, bounds.minPeakSnrDb.min, bounds.minPeakSnrDb.max),
    minTwoPeakConcentration: clamp(
      opts.minTwoPeakConcentration ?? consts.DEFAULT_STAGE2_MIN_TWO_PEAK_CONCENTRATION,
      bounds.minTwoPeakConcentration.min,
      bounds.minTwoPeakConcentration.max,
    ),
    maxBeatErrorMs: clamp(
      opts.maxBeatErrorMs ?? consts.DEFAULT_STAGE2_MAX_BEAT_ERROR_MS,
      bounds.maxBeatErrorMs.min,
      bounds.maxBeatErrorMs.max,
    ),
    peakCorridorMs: clamp(
      opts.peakCorridorMs ?? consts.DEFAULT_STAGE2_PEAK_CORRIDOR_MS,
      bounds.peakCorridorMs.min,
      bounds.peakCorridorMs.max,
    ),
    energyNoiseGateSigma: clamp(
      opts.energyNoiseGateSigma ?? consts.DEFAULT_STAGE2_ENERGY_NOISE_SIGMA,
      bounds.energyNoiseGateSigma.min,
      bounds.energyNoiseGateSigma.max,
    ),
  };
}

function computeCorridorEnergyCentroid(profile: ArrayLike<number>, centerBin: number, corridorBins: number, gateThreshold: number): number {
  const n = profile.length;
  const { sumW, sumWD } = rangeInclusive(-corridorBins, corridorBins)
    .map((d) => ({ d, w: profile[wrapMod(centerBin + d, n)] - gateThreshold }))
    .filter(({ w }) => w > 0)
    .reduce((acc, { d, w }) => ({ sumW: acc.sumW + w, sumWD: acc.sumWD + w * d }), { sumW: 0, sumWD: 0 });

  if (sumW > 0) {
    return wrapMod(centerBin + sumWD / sumW, n);
  }

  return wrapMod(refineParabolicPeakIndex(profile, centerBin, true).exactIndex, n);
}

function findMaxPeakBinInWindow(arr: ArrayLike<number>, centerBin: number, radiusBins: number): number {
  const n = arr.length;
  return rangeInclusive(-radiusBins, radiusBins)
    .map((d) => wrapMod(centerBin + d, n))
    .reduce((best, b) => (arr[b] > best.val ? { bin: b, val: arr[b] } : best), {
      bin: wrapMod(centerBin, n),
      val: -Infinity,
    }).bin;
}

/**
 * Canonical Stage 2 Tick/Tock landmark finder & Two-Peak Energy Concentration (C2) evaluator.
 * Anchors the primary corridor (or near `anchorHintPhaseMs`) via Sliding Corridor Energy Search,
 * finds the opposite corridor in the opposite Voronoi half-cycle (`primary + T0 +/- T0/2`),
 * refines both landmarks via suprathreshold energy centroids over `peakCorridorMs`,
 * canonicalizes Even/Odd phase ordering, and evaluates C2.
 */
export function evaluateTwoPeakConcentration(
  profile: ArrayLike<number>,
  floorVal: number,
  sigma: number,
  cyclePeriodMs: number,
  config: TwoPeakCandidateConfig = {},
): TwoPeakCandidateEvaluation {
  const n = profile.length;
  const safePeriodMs = Number.isFinite(cyclePeriodMs) && cyclePeriodMs > 0 ? cyclePeriodMs : consts.DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS;
  const safeSigma = Math.max(consts.EPS_SIGMA, sigma);
  const resolved = resolveTwoPeakPickerConfig(config);

  if (n < consts.STAGE2_MIN_PROFILE_BINS) {
    return {
      primaryBin: 0,
      secondaryBin: 0,
      evenBinFloat: 0,
      oddBinFloat: 0,
      parityShiftSec: 0,
      primaryPhaseMs: 0,
      secondaryPhaseMs: 0,
      beatErrorMs: 0,
      primarySnrDb: 0,
      secondarySnrDb: 0,
      twoPeakConcentration: 0,
      totalExcessEnergy: 0,
      twoPeakExcessEnergy: 0,
      passed: false,
    };
  }

  const binToMs = safePeriodMs / n;
  const maxHalfCircleBins = Math.max(1, floor((n - 1) * 0.5));
  const corridorBins = clamp(round(resolved.peakCorridorMs / binToMs), 1, maxHalfCircleBins);
  const gateThreshold = floorVal + resolved.energyNoiseGateSigma * safeSigma;

  const supraProfile = Float64Array.from(profile, (v) => (v > gateThreshold ? v - gateThreshold : 0));
  const totalExcessEnergy = supraProfile.reduce((sum, v) => sum + v, 0);

  // Sliding Corridor Energy Search: O(N) circular running window over [p - corridorBins, p + corridorBins]
  const corridorEnergy = new Float64Array(n);
  if (totalExcessEnergy > 0) {
    let winSum = rangeInclusive(-corridorBins, corridorBins).reduce((sum, d) => sum + supraProfile[wrapMod(d, n)], 0);
    for (let p = 0; p < n; p++) {
      corridorEnergy[p] = winSum;
      winSum += supraProfile[wrapMod(p + corridorBins + 1, n)] - supraProfile[wrapMod(p - corridorBins, n)];
    }
  }

  const anchorSource = totalExcessEnergy > 0 ? corridorEnergy : profile;
  const anchorFloor = totalExcessEnergy > 0 ? 0 : floorVal;

  let primaryCorridorCenter = 0;
  if (config.anchorHintPhaseMs !== null && config.anchorHintPhaseMs !== undefined && Number.isFinite(config.anchorHintPhaseMs)) {
    const hintBin = wrapMod(round(config.anchorHintPhaseMs / binToMs), n);
    const hintRadiusMs = clamp(
      config.anchorHintRadiusMs ?? consts.DEFAULT_STAGE2_ANCHOR_HINT_RADIUS_MS,
      consts.STAGE2_TWO_PEAK_PARAM_BOUNDS.anchorHintRadiusMs.min,
      consts.STAGE2_TWO_PEAK_PARAM_BOUNDS.anchorHintRadiusMs.max,
    );
    const searchBins = clamp(round(hintRadiusMs / binToMs), 1, maxHalfCircleBins);
    primaryCorridorCenter = findMaxPeakBinInWindow(anchorSource, hintBin, searchBins);
  } else {
    primaryCorridorCenter = findPeakBin(anchorSource, anchorFloor).bin;
  }

  const refineCorridorLandmark = (corridorCenter: number) => {
    const exactBin = computeCorridorEnergyCentroid(profile, corridorCenter, corridorBins, gateThreshold);
    const centerBin = wrapMod(round(exactBin), n);
    return {
      exactBin,
      centerBin,
      peakBin: findMaxPeakBinInWindow(profile, centerBin, corridorBins),
    };
  };

  const primary = refineCorridorLandmark(primaryCorridorCenter);

  // Partition the 2*T0 circle into two half-cycles (+/- N/4 around expected T_beat) so secondary search
  // cannot lock onto sub-impulses belonging to the primary beat.
  const halfCycleBins = n * 0.5;
  const expectedHalfCycleBins =
    config.expectedBeatPeriodMs !== undefined && Number.isFinite(config.expectedBeatPeriodMs) && config.expectedBeatPeriodMs > 0
      ? config.expectedBeatPeriodMs / binToMs
      : halfCycleBins;
  const secondaryCorridorCenter = findMaxPeakBinInWindow(
    anchorSource,
    primary.centerBin + round(expectedHalfCycleBins),
    Math.max(1, floor(n * consts.STAGE2_OPPOSITE_VORONOI_HALF_FRACTION)),
  );
  const secondary = refineCorridorLandmark(secondaryCorridorCenter);
  const { exactBin: primaryExactBin, centerBin: primaryFinalCenterBin, peakBin: primaryBin } = primary;
  const { exactBin: secondaryExactBin, centerBin: secondaryFinalCenterBin, peakBin: secondaryBin } = secondary;

  // Canonical Even/Odd ordering within the [0, 2*T0) cycle
  const evenBinFloat = Math.min(primaryExactBin, secondaryExactBin);
  const oddBinFloat = Math.max(primaryExactBin, secondaryExactBin);
  const primaryPhaseMs = roundTo(evenBinFloat * binToMs, 2);
  const secondaryPhaseMs = roundTo(oddBinFloat * binToMs, 2);

  const parityDiffBins = circularBinDistance(oddBinFloat, evenBinFloat + expectedHalfCycleBins, n);
  const parityShiftSec = parityDiffBins * (binToMs / consts.MS_PER_SEC);
  const rawBeatErrorMs = Math.abs(parityDiffBins) * binToMs;
  const beatErrorMs = roundTo(rawBeatErrorMs, 2);

  const primaryExcess = Math.max(0, profile[primaryBin] - floorVal);
  const secondaryExcess = Math.max(0, profile[secondaryBin] - floorVal);
  const primarySnrDb = toSnrDb(primaryExcess, safeSigma);
  const secondarySnrDb = toSnrDb(secondaryExcess, safeSigma);

  const twoPeakExcessEnergy = Math.min(totalExcessEnergy, corridorEnergy[primaryFinalCenterBin] + corridorEnergy[secondaryFinalCenterBin]);
  const twoPeakConcentration = totalExcessEnergy > 0 ? twoPeakExcessEnergy / totalExcessEnergy : 0;

  const minSecondarySnrDb = clamp(
    config.minSecondaryPeakSnrDb ??
      Math.max(consts.DEFAULT_STAGE2_MIN_SECONDARY_PEAK_SNR_DB, resolved.minPeakSnrDb * consts.DEFAULT_STAGE2_SECONDARY_SNR_RATIO),
    consts.STAGE2_TWO_PEAK_PARAM_BOUNDS.minSecondaryPeakSnrDb.min,
    consts.STAGE2_TWO_PEAK_PARAM_BOUNDS.minSecondaryPeakSnrDb.max,
  );
  const passed =
    totalExcessEnergy > 0 &&
    primarySnrDb >= resolved.minPeakSnrDb &&
    secondarySnrDb >= minSecondarySnrDb &&
    rawBeatErrorMs <= resolved.maxBeatErrorMs &&
    twoPeakConcentration >= resolved.minTwoPeakConcentration;

  return {
    primaryBin,
    secondaryBin,
    evenBinFloat,
    oddBinFloat,
    parityShiftSec,
    primaryPhaseMs,
    secondaryPhaseMs,
    beatErrorMs,
    primarySnrDb,
    secondarySnrDb,
    twoPeakConcentration: roundTo(twoPeakConcentration, 4),
    totalExcessEnergy,
    twoPeakExcessEnergy,
    passed,
  };
}

function resolveCombParams(
  opts: Partial<HarmonicCombParams>,
  cyclePeriodMs = consts.DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS,
): HarmonicCombParams {
  const minHarmonic = clamp(
    round(opts.minHarmonic ?? consts.DEFAULT_STAGE2_COMB_MIN_HARMONIC),
    consts.STAGE2_COMB_PARAM_BOUNDS.minHarmonic.min,
    consts.STAGE2_COMB_PARAM_BOUNDS.minHarmonic.max,
  );
  const maxHarmonic = clamp(
    round(opts.maxHarmonic ?? consts.deriveCombMaxHarmonic(cyclePeriodMs)),
    minHarmonic,
    consts.STAGE2_COMB_PARAM_BOUNDS.maxHarmonicMax,
  );
  const marginSigma = clamp(
    opts.marginSigma ?? consts.DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
    consts.STAGE2_COMB_PARAM_BOUNDS.marginSigma.min,
    consts.STAGE2_COMB_PARAM_BOUNDS.marginSigma.max,
  );
  return { minHarmonic, maxHarmonic, marginSigma };
}

function foldSampledRows(cycleRows: readonly Float64Array[], nBins: number): Float64Array {
  const kCycles = cycleRows.length;
  return Float64Array.from({ length: nBins }, (_, p) => {
    if (kCycles <= 0) return 0;
    if (kCycles === 1) return cycleRows[0][p];
    const col = Float64Array.from(cycleRows, (row) => row[p]).sort();
    const mid = kCycles >> 1;
    return kCycles % 2 === 1 ? col[mid] : 0.5 * (col[mid - 1] + col[mid]);
  });
}

/**
 * Quiet-gap floor & noise-sigma estimator for `cancelSubPeriodHarmonicComb`.
 * Uses a Gaussian-calibrated lower-tail floor (q05..q20) whenever wide/dual-pulse combs
 * cover >50% of bins and push the global median/MAD onto the comb teeth.
 */
function estimateCombProfileFloor(profile: Float64Array, devsScratch: Float64Array): { med: number; sigma: number } {
  const { med: curMed, sigma: curSigma } = computeMedianAndMadSigma(profile, devsScratch);
  const n = profile.length;
  if (n < 16) return { med: curMed, sigma: curSigma };

  const sorted = Float64Array.from(profile).sort();
  const q05 = sorted[floor(0.05 * n)] ?? 0;
  const q15 = sorted[floor(consts.STAGE2_COMB_BASE_QUANTILE * n)] ?? 0;
  const q20 = sorted[floor(0.2 * n)] ?? 0;
  const lowerSlice = sorted.subarray(0, Math.max(4, floor(0.25 * n)));
  // Calibrated to N(0,1): q20 - q05 = 0.803 sigma; lower-25% slice MAD*1.4826 = 0.483 sigma.
  const lowerMad = computeMadSigma(lowerSlice, computeArrayMedian(lowerSlice));
  const lowerSigma = Math.max(consts.EPS_SIGMA, (q20 - q05) / 0.803, lowerMad / 0.483);

  if (curSigma > consts.STAGE2_COMB_MAD_INFLATION_RATIO * lowerSigma) {
    return { med: q15, sigma: lowerSigma };
  }
  return { med: curMed, sigma: curSigma };
}

function computeFoldBaseStats(arr: Float64Array): {
  base: number;
  sigma: number;
  peakExcess: number;
} {
  const sorted = Float64Array.from(arr).sort();
  const n = sorted.length;
  const base = sorted[floor(consts.STAGE2_COMB_BASE_QUANTILE * n)] ?? 0;
  const q25 = sorted[floor(0.25 * n)] ?? 0;
  const lowerSlice = sorted.subarray(0, Math.max(Math.min(n, 4), floor(consts.STAGE2_COMB_LOWER_SLICE_QUANTILE * n)));
  const sigma = Math.max(consts.EPS_SIGMA, q25 - base, computeMadSigma(lowerSlice, computeArrayMedian(lowerSlice)));
  const peakExcess = Math.max(0, (sorted[n - 1] ?? 0) - base);
  return { base, sigma, peakExcess };
}

/** Adaptive SCAD/Garrote comb shrinkage: suppresses pure comb (<= cUp) to 0, relaxes to unbiased cMed on active peaks. */
function applyAdaptiveCombShrinkage(excessVal: number, cMed: number, cUp: number): number {
  if (excessVal <= 0 || cUp <= 0) return excessVal;
  if (excessVal <= cUp) return 0;
  const alpha = Math.min(1.0, (excessVal - cUp) / Math.max(consts.EPS_SIGMA, cUp - cMed));
  return Math.max(0, excessVal - (cUp * (1 - alpha) + cMed * alpha));
}

function evaluateCombCandidate(
  m: number,
  excess: Float64Array,
  curSigma: number,
  pass: number,
  firstPassPeakScore: number,
  allScratch: Float64Array,
  devsScratch: Float64Array,
): CombCandidate | null {
  const nBins = excess.length;
  const Lm = nBins / m;
  if (Lm < consts.STAGE2_COMB_MIN_SUBPERIOD_BINS) return null;
  const Um = Math.max(consts.STAGE2_COMB_MIN_SUBPERIOD_BINS, round(Lm));
  // Every even harmonic m maps both Tick and Tock onto the same sub-phase u, so drop 2 peaks
  // for all even m (including m=4) and all m>=5; only odd m=3 has at most 1 watch peak per u.
  const dropWatchPeaks = m % 2 === 0 || m >= consts.STAGE2_COMB_ODD_DROP_TWO_MIN_HARMONIC ? 2 : 1;
  const effKeep = Math.max(2, m - dropWatchPeaks);

  const cm = new Float64Array(Um);
  const um = new Float64Array(Um);
  const qOcc = new Float64Array(Um);
  const toothSigma = new Float64Array(Um);
  // Check occupancy at 35% of kept non-watch teeth: rejects fake 2m doubled harmonics
  // (where 50% of positions are empty gaps) while tolerating up to ~30% notched teeth in dual combs.
  const qOccIdx = floor(consts.STAGE2_COMB_OCCUPANCY_QUANTILE * effKeep);

  for (let u = 0; u < Um; u++) {
    const p0 = (u / Um) * Lm;
    for (let j = 0; j < m; j++) {
      allScratch[j] = sampleCatmullRom(excess, p0 + j * Lm, true, true);
    }

    const kept = allScratch.subarray(0, m).sort().subarray(0, effKeep);
    const medVal = computeArrayMedian(kept);
    cm[u] = medVal;
    um[u] = kept[effKeep - 1];
    qOcc[u] = kept[qOccIdx];
    toothSigma[u] = computeMadSigma(kept, medVal, devsScratch);
  }

  const statsC = computeFoldBaseStats(cm);
  const minFiniteTeethZ =
    consts.STAGE2_COMB_FINITE_TEETH_Z_BASE + consts.STAGE2_COMB_FINITE_TEETH_Z_SCALE / Math.sqrt(Math.max(1, effKeep));
  const secondaryFloor = pass > 0 ? consts.STAGE2_COMB_SECONDARY_PASS_SCORE_RATIO * firstPassPeakScore : 0;
  const threshC = Math.max(minFiniteTeethZ * statsC.sigma, minFiniteTeethZ * curSigma, secondaryFloor);

  if (statsC.peakExcess < threshC) return null;

  const peakU = findPeakBin(cm, 0).bin;
  const qOccExcess = Math.max(0, qOcc[peakU] - statsC.base);
  if (
    qOccExcess <
    Math.max(consts.STAGE2_COMB_OCCUPANCY_MIN_PEAK_RATIO * statsC.peakExcess, consts.STAGE2_COMB_OCCUPANCY_MIN_SIGMA * curSigma)
  ) {
    return null;
  }

  return {
    m,
    Lm,
    Um,
    cm,
    um,
    toothSigma,
    baseCm: statsC.base,
    sigmaCm: statsC.sigma,
    score: statsC.peakExcess,
  };
}

function subtractCombEnvelope(
  profile: Float64Array,
  combTemplate: Float64Array,
  combUpperEnvelope: Float64Array,
  chosen: CombCandidate,
  curMed: number,
  curSigma: number,
  marginSigma: number,
): { profile: Float64Array; combTemplate: Float64Array; combUpperEnvelope: Float64Array; modified: boolean } {
  const { Lm, Um, cm, um, toothSigma, baseCm, sigmaCm } = chosen;
  const floorGate = baseCm + consts.STAGE2_COMB_EXCESS_FLOOR_SIGMA * Math.max(sigmaCm, curSigma);
  const cMedSub = new Float64Array(Um);
  const cUpSub = new Float64Array(Um);
  for (let u = 0; u < Um; u++) {
    if (cm[u] <= floorGate) continue;
    const cMed = cm[u] - baseCm;
    const cMax = Math.max(cMed, um[u] - baseCm);
    cMedSub[u] = cMed;
    cUpSub[u] = cMax + marginSigma * Math.max(toothSigma[u], sigmaCm);
  }

  const nBins = profile.length;
  const nextProfile = new Float64Array(nBins);
  const nextTemplate = Float64Array.from(combTemplate);
  const nextUpper = Float64Array.from(combUpperEnvelope);
  let modified = false;

  for (let p = 0; p < nBins; p++) {
    const prevVal = profile[p];
    const uCoord = (p * Um) / Lm;
    const cMed = sampleLinearCircular(cMedSub, uCoord);
    const cUp = sampleLinearCircular(cUpSub, uCoord);
    nextTemplate[p] += cMed;
    nextUpper[p] += cUp;

    if (prevVal <= curMed || cUp <= 0) {
      nextProfile[p] = prevVal;
    } else {
      const nextVal = curMed + applyAdaptiveCombShrinkage(prevVal - curMed, cMed, cUp);
      nextProfile[p] = nextVal;
      if (prevVal > nextVal) modified = true;
    }
  }
  if (!modified) {
    return { profile, combTemplate, combUpperEnvelope, modified: false };
  }
  return {
    profile: nextProfile,
    combTemplate: nextTemplate,
    combUpperEnvelope: nextUpper,
    modified: true,
  };
}

/**
 * STAGE 2 ORDER-STATISTIC SUB-PERIOD HARMONIC COMB CANCELLATION:
 * Directly folds sub-periods P_m = 2*T0 / m across m = minHarmonic..maxHarmonic while dropping
 * the top 2 teeth so Tick and Tock never enter the stationary comb template.
 */
export function cancelSubPeriodHarmonicComb(
  inputProfile: ArrayLike<number>,
  options: HarmonicCombCancellationOptions,
): HarmonicCombCancellationResult {
  const nBins = inputProfile.length;
  let profile: Float64Array = Float64Array.from(inputProfile);
  let combTemplate: Float64Array = new Float64Array(nBins);
  let combUpperEnvelope: Float64Array = new Float64Array(nBins);
  if (nBins < consts.STAGE2_MIN_PROFILE_BINS) {
    return {
      profile,
      combTemplate,
      combUpperEnvelope,
      profMed: 0,
      profSigma: consts.EPS_SIGMA,
      cancelledHarmonics: [],
      combSuppressionDb: 0,
    };
  }

  const enabled = options.enabled ?? consts.DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED;
  const cyclePeriodMs = Math.max(
    consts.STAGE2_COMB_MIN_CYCLE_PERIOD_MS,
    options.cyclePeriodMs || consts.DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS,
  );
  const { minHarmonic, maxHarmonic, marginSigma } = resolveCombParams(options, cyclePeriodMs);
  const maxPasses = clamp(
    options.maxPasses ?? consts.DEFAULT_STAGE2_COMB_MAX_PASSES,
    consts.STAGE2_COMB_PARAM_BOUNDS.maxPasses.min,
    consts.STAGE2_COMB_PARAM_BOUNDS.maxPasses.max,
  );

  const devsScratch = new Float64Array(nBins);
  const initStats = computeMedianAndMadSigma(profile, devsScratch);
  if (!enabled) {
    return {
      profile,
      combTemplate,
      combUpperEnvelope,
      profMed: initStats.med,
      profSigma: initStats.sigma,
      cancelledHarmonics: [],
      combSuppressionDb: 0,
    };
  }

  const allScratch = new Float64Array(maxHarmonic + 2);
  const sampleDevsScratch = new Float64Array(maxHarmonic + 2);
  const cancelledHarmonics: number[] = [];
  let firstPassPeakScore = 0;
  let initFloorSigma = initStats.sigma;

  for (let pass = 0; pass < maxPasses; pass++) {
    const { med: curMed, sigma: curSigma } = estimateCombProfileFloor(profile, devsScratch);
    if (pass === 0) initFloorSigma = curSigma;
    const excess = profile.map((v) => Math.max(0, v - curMed));
    const maxExcess = excess.reduce((mx, v) => Math.max(mx, v), 0);

    if (maxExcess <= consts.DEFAULT_STAGE2_COMB_DETECTION_SIGMA * curSigma) break;

    const candidates = rangeInclusive(minHarmonic, maxHarmonic)
      .filter((m) => !cancelledHarmonics.includes(m))
      .map((m) => evaluateCombCandidate(m, excess, curSigma, pass, firstPassPeakScore, allScratch, sampleDevsScratch))
      .filter((cand): cand is CombCandidate => cand !== null);

    if (candidates.length === 0) break;

    if (pass === 0) {
      firstPassPeakScore = candidates.reduce((mx, c) => Math.max(mx, c.score), 0);
    }

    const bestTotalEnergy = candidates.reduce((mx, c) => Math.max(mx, c.m * c.score), 0);
    const chosen = candidates.reduce((best, cand) => {
      const e = cand.m * cand.score;
      const bestE = best.m * best.score;

      if (e < consts.STAGE2_COMB_CANDIDATE_ENERGY_TIE_RATIO * bestTotalEnergy) return best;
      if (bestE < consts.STAGE2_COMB_CANDIDATE_ENERGY_TIE_RATIO * bestTotalEnergy) return cand;
      if (cand.m > best.m && cand.score >= consts.STAGE2_COMB_CANDIDATE_ENERGY_TIE_RATIO * best.score) return cand;
      if (cand.m === best.m && e > bestE) return cand;

      return best;
    });

    const subtracted = subtractCombEnvelope(profile, combTemplate, combUpperEnvelope, chosen, curMed, curSigma, marginSigma);
    if (!subtracted.modified) {
      break;
    }
    profile = subtracted.profile;
    combTemplate = subtracted.combTemplate;
    combUpperEnvelope = subtracted.combUpperEnvelope;
    cancelledHarmonics.push(chosen.m);
  }

  if (cancelledHarmonics.length === 0) {
    return {
      profile,
      combTemplate,
      combUpperEnvelope,
      profMed: initStats.med,
      profSigma: initStats.sigma,
      cancelledHarmonics,
      combSuppressionDb: 0,
    };
  }

  const postStats = computeMedianAndMadSigma(profile, devsScratch);
  const finalSigma = Math.max(postStats.sigma, initFloorSigma);

  return {
    profile,
    combTemplate,
    combUpperEnvelope,
    profMed: postStats.med,
    profSigma: finalSigma,
    cancelledHarmonics,
    combSuppressionDb: toSnrDb(findPeakBin(combTemplate, 0).val, finalSigma),
  };
}

function buildStage2CycleFolderInternal(stage1WhiteningResult: Stage1WhiteningInput, options: SubEpochFoldingOptions = {}) {
  const s1 = stage1WhiteningResult;
  const sampleRate = Math.max(consts.STAGE2_MIN_SAMPLE_RATE_HZ, options.sampleRate ?? s1.sampleRate ?? consts.DEFAULT_SAMPLE_RATE_HZ);
  const bph = sanitizeWatchBph(options.bph) || consts.DEFAULT_WATCH_BPH;

  const tickPeriodMs = bphToTickPeriodMs(bph) ?? consts.DEFAULT_STAGE2_FALLBACK_TICK_PERIOD_MS;
  const beatsPerCycle = consts.STAGE2_BEATS_PER_CYCLE;
  const cyclePeriodMs = tickPeriodMs * beatsPerCycle;
  const combCancellationEnabled = options.combCancellationEnabled ?? consts.DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED;
  const {
    minHarmonic: combMinHarmonic,
    maxHarmonic: combMaxHarmonic,
    marginSigma: combMarginSigma,
  } = resolveCombParams(
    {
      minHarmonic: options.combMinHarmonic,
      maxHarmonic: options.combMaxHarmonic,
      marginSigma: options.combMarginSigma,
    },
    cyclePeriodMs,
  );

  const s1FftSize = Math.max(consts.STAGE2_MIN_S1_FFT_SIZE, s1.fftSize ?? consts.STAGE2_DEFAULT_S1_FFT_SIZE);
  const s1HopSize = Math.max(1, s1.hopSize ?? Math.round(sampleRate / Math.max(1, s1.frameRateHz || consts.DEFAULT_STAGE2_FOLD_RATE_HZ)));
  const halfS1Fft = (s1FftSize - 1) * 0.5;
  const whitenedFrameEnvelope = s1.frameEnvelope;
  const localFrames = whitenedFrameEnvelope.length;
  const baseFrameIndex = Math.max(0, Math.floor(s1.baseFrameIndex ?? 0));
  const totalFrames = Math.max(baseFrameIndex + localFrames, Math.floor(s1.totalFrames ?? baseFrameIndex + localFrames));
  const frameStepSec = s1HopSize / sampleRate;
  const envDurationSec = totalFrames * frameStepSec;
  const durationSec =
    s1.durationSec !== undefined && Number.isFinite(s1.durationSec) && s1.durationSec >= 0 ? s1.durationSec : envDurationSec;
  const nominalBeatIntervalSec = tickPeriodMs / consts.MS_PER_SEC;
  const cyclePeriodSec = cyclePeriodMs / consts.MS_PER_SEC;

  const numPhaseBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, Math.round(cyclePeriodSec * consts.DEFAULT_STAGE2_FOLD_RATE_HZ));
  const numBeatsTotal = Math.max(1, Math.floor(envDurationSec / nominalBeatIntervalSec));
  const numCyclesTotal = Math.max(1, Math.floor(envDurationSec / cyclePeriodSec));

  const sampleClippedCycles = (
    startCycle: number,
    endCycle: number,
    centerCycle: number,
    beatPeriodSec: number,
    nBins: number,
    stationaryComb: StationaryCombModel | null = null,
  ): Float64Array[] => {
    const kCycles = Math.max(1, endCycle - startCycle + 1);
    // Sample each de-sloped row across one actual watch cycle (2 * beatPeriodSec) so p = nBins
    // meets (cyc + 1, p = 0) seamlessly with zero wrap-boundary stretch or deletion at high drift.
    const actCycleSec = beatsPerCycle * beatPeriodSec;
    const actBinStepSec = actCycleSec / nBins;
    const centerTimeBase = centerCycle * cyclePeriodSec;
    const combLen = stationaryComb ? stationaryComb.median.length : 0;

    const excessRows = Array.from({ length: kCycles }, (_, r) => {
      const cyc = startCycle + r;
      const rowOriginSec = centerTimeBase + (cyc - centerCycle) * actCycleSec;
      const cycTimeBase = cyc * cyclePeriodSec;

      const sampled = Float64Array.from({ length: nBins }, (_, p) => {
        const t = rowOriginSec + p * actBinStepSec;
        const localPos = (t * sampleRate - halfS1Fft) / s1HopSize - baseFrameIndex;
        return localPos >= 0 && localPos <= localFrames - 1 ? sampleCatmullRom(whitenedFrameEnvelope, localPos) : 0;
      });
      const cycMed = computeArrayMedian(sampled);

      return sampled.map((val, p) => {
        const excess = val - cycMed;
        if (stationaryComb && combLen > 0 && excess > 0) {
          const t = rowOriginSec + p * actBinStepSec;
          const statBin = ((t - cycTimeBase) / cyclePeriodSec) * combLen;
          const cMed = sampleLinearCircular(stationaryComb.median, statBin);
          const cUp = sampleLinearCircular(stationaryComb.upper, statBin);
          if (cUp > 0) {
            return applyAdaptiveCombShrinkage(excess, cMed, cUp);
          }
        }
        return excess;
      });
    });

    const sortedPeaks = Float64Array.from(excessRows, (row) => row.reduce((mx, v) => (v > mx ? v : mx), 0)).sort();
    const typPeak = sortedPeaks[kCycles >> 1] ?? consts.EPS_TIME_SEC;
    const rawClipCap = Math.max(consts.EPS_SIGMA, typPeak * consts.STAGE2_CYCLE_CLIP_PEAK_MULTIPLIER);
    return excessRows.map((row) => row.map((v) => (v > rawClipCap ? rawClipCap : v)));
  };

  const detectStationaryComb = (
    zeroRows: readonly Float64Array[],
    nBins: number,
  ): { model: StationaryCombModel | null; combRes: HarmonicCombCancellationResult } => {
    const zeroProfile = foldSampledRows(zeroRows, nBins);
    const combRes = cancelSubPeriodHarmonicComb(zeroProfile, {
      cyclePeriodMs,
      enabled: true,
      minHarmonic: combMinHarmonic,
      maxHarmonic: combMaxHarmonic,
      marginSigma: combMarginSigma,
    });
    const model: StationaryCombModel | null =
      combRes.cancelledHarmonics.length > 0
        ? {
            median: combRes.combTemplate,
            upper: combRes.combUpperEnvelope,
            profSigma: combRes.profSigma,
            cancelledHarmonics: combRes.cancelledHarmonics,
            combSuppressionDb: combRes.combSuppressionDb,
          }
        : null;
    return { model, combRes };
  };

  const foldCycleWindowInternal = (
    request: Stage2CycleWindowFoldRequest,
    precomputedComb?: StationaryCombModel | null,
  ): Stage2CycleWindowFoldInternalResult => {
    const nBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, request.numCycleBins ?? numPhaseBins);
    const start = Math.max(0, request.startCycle);
    const end = Math.min(numCyclesTotal - 1, Math.max(start, request.endCycle));
    const activeBeatPeriodSec =
      request.beatPeriodSec !== undefined && Number.isFinite(request.beatPeriodSec) ? request.beatPeriodSec : nominalBeatIntervalSec;
    const isZeroSlope = Math.abs(activeBeatPeriodSec - nominalBeatIntervalSec) <= consts.EPS_TIME_SEC;

    let activeComb: StationaryCombModel | null = precomputedComb ?? null;
    if (combCancellationEnabled && precomputedComb === undefined) {
      const zeroRows = sampleClippedCycles(start, end, request.centerCycle, nominalBeatIntervalSec, nBins);
      const { model, combRes } = detectStationaryComb(zeroRows, nBins);
      if (isZeroSlope) {
        return {
          profile: combRes.profile,
          profMed: combRes.profMed,
          profSigma: combRes.profSigma,
          cancelledHarmonics: combRes.cancelledHarmonics,
          combSuppressionDb: combRes.combSuppressionDb,
          stationaryComb: model,
        };
      }
      activeComb = model;
    }

    const cycleRows = sampleClippedCycles(start, end, request.centerCycle, activeBeatPeriodSec, nBins, activeComb);
    const rawProfile = foldSampledRows(cycleRows, nBins);

    // Post-fold comb pass catches non-stationary / slightly off-nominal combs (e.g., 60.015 Hz mains
    // or ADC-shifted hum) that smear out in the 0 ppm pre-check over long 3x super-folds and refocus
    // once de-sloped along the watch's drift rate.
    if (combCancellationEnabled) {
      const actCycleMs = beatsPerCycle * activeBeatPeriodSec * consts.MS_PER_SEC;
      const postComb = cancelSubPeriodHarmonicComb(rawProfile, {
        cyclePeriodMs: actCycleMs,
        enabled: true,
        minHarmonic: combMinHarmonic,
        maxHarmonic: combMaxHarmonic,
        marginSigma: combMarginSigma,
      });
      const mergedHarmonics = activeComb
        ? [...new Set([...activeComb.cancelledHarmonics, ...postComb.cancelledHarmonics])]
        : postComb.cancelledHarmonics;
      return {
        profile: postComb.profile,
        profMed: postComb.profMed,
        profSigma: activeComb ? Math.max(postComb.profSigma, activeComb.profSigma) : postComb.profSigma,
        cancelledHarmonics: mergedHarmonics,
        combSuppressionDb: Math.max(activeComb?.combSuppressionDb ?? 0, postComb.combSuppressionDb),
        stationaryComb: activeComb,
      };
    }

    const { med: profMed, sigma: postSigma } = computeMedianAndMadSigma(rawProfile, new Float64Array(nBins));

    return {
      profile: rawProfile,
      profMed,
      profSigma: activeComb ? Math.max(postSigma, activeComb.profSigma) : postSigma,
      cancelledHarmonics: activeComb ? activeComb.cancelledHarmonics : [],
      combSuppressionDb: activeComb ? activeComb.combSuppressionDb : 0,
      stationaryComb: activeComb,
    };
  };

  const foldCycleWindow = (request: Stage2CycleWindowFoldRequest): Stage2CycleWindowFoldResult => {
    const { profile, profMed, profSigma } = foldCycleWindowInternal(request);
    return { profile, profMed, profSigma };
  };

  /**
   * 0x Unfolded per-cycle profile extractor: slices a single 2*T0 nominal cycle from Stage 1's 2,000 Hz
   * envelope (`halfS1Fft`-aligned Catmull-Rom) with optional stationary comb shrinkage for visual-only
   * 0x matched-filter beat detection.
   */
  const extractUnfoldedCycleProfile = (
    cycleIndex: number,
    extractOptions: {
      stationaryComb?: StationaryCombModel | null;
      numCycleBins?: number;
    } = {},
  ): {
    rawProfile: Float64Array;
    profMed: number;
  } => {
    const nBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, extractOptions.numCycleBins ?? numPhaseBins);
    const binStepSec = cyclePeriodSec / nBins;
    const cycTimeBase = cycleIndex * cyclePeriodSec;
    const comb = combCancellationEnabled ? (extractOptions.stationaryComb ?? null) : null;
    const combLen = comb ? comb.median.length : 0;

    const sampled = new Float64Array(nBins);
    for (let p = 0; p < nBins; p++) {
      const t = cycTimeBase + p * binStepSec;
      const localPos = (t * sampleRate - halfS1Fft) / s1HopSize - baseFrameIndex;
      sampled[p] = localPos >= 0 && localPos <= localFrames - 1 ? sampleCatmullRom(whitenedFrameEnvelope, localPos) : 0;
    }

    const cycMed = computeArrayMedian(sampled);
    const rawProfile = new Float64Array(nBins);
    for (let p = 0; p < nBins; p++) {
      let ex = sampled[p] - cycMed;
      if (ex <= 0) {
        rawProfile[p] = 0;
        continue;
      }
      if (comb && combLen > 0) {
        const statBin = (p / nBins) * combLen;
        const cMed = sampleLinearCircular(comb.median, statBin);
        const cUp = sampleLinearCircular(comb.upper, statBin);
        if (cUp > 0) {
          ex = applyAdaptiveCombShrinkage(ex, cMed, cUp);
        }
      }
      rawProfile[p] = ex;
    }

    return {
      rawProfile,
      profMed: 0,
    };
  };

  return {
    sampleRate,
    durationSec,
    bph,
    beatsPerCycle,
    tickPeriodMs,
    cyclePeriodMs,
    cyclePeriodSec,
    nominalBeatIntervalSec,
    numPhaseBins,
    numBeatsTotal,
    numCyclesTotal,
    combCancellationEnabled,
    combMinHarmonic,
    combMaxHarmonic,
    combMarginSigma,
    sampleClippedCycles,
    detectStationaryComb,
    foldCycleWindowInternal,
    foldCycleWindow,
    extractUnfoldedCycleProfile,
  };
}

/**
 * STAGE 2 STREAMING FOLDER:
 * Operates directly on a sliding `Stage1WhiteningInput` envelope (`baseFrameIndex`, `totalFrames`)
 * exposing on-demand `foldCycleWindowInternal` and single-chunk `executeRadonOnCycleChunk`
 * for `TimegrapherStreamProcessor`.
 */
export function createStage2StreamingFolder(stage1WhiteningResult: Stage1WhiteningInput, options: SubEpochFoldingOptions = {}) {
  const s1 = stage1WhiteningResult;
  const folder = buildStage2CycleFolderInternal(s1, options);
  const {
    bph,
    durationSec,
    beatsPerCycle,
    tickPeriodMs,
    cyclePeriodMs,
    cyclePeriodSec,
    nominalBeatIntervalSec,
    numPhaseBins,
    numBeatsTotal,
    numCyclesTotal,
    combCancellationEnabled,
    combMinHarmonic,
    combMaxHarmonic,
    combMarginSigma,
    sampleClippedCycles,
    detectStationaryComb,
    foldCycleWindowInternal,
    foldCycleWindow,
    extractUnfoldedCycleProfile,
  } = folder;

  const bootstrapBeats = clamp(
    round(options.bootstrapBeats ?? consts.DEFAULT_RADON_BOOTSTRAP_BEATS),
    consts.STAGE2_MIN_BOOTSTRAP_BEATS,
    consts.STAGE2_MAX_BOOTSTRAP_BEATS,
  );
  const pickerConfig = resolveTwoPeakPickerConfig(options);
  const { minPeakSnrDb, minTwoPeakConcentration, maxBeatErrorMs, peakCorridorMs, energyNoiseGateSigma } = pickerConfig;
  const bootstrapCycles = Math.max(2, Math.ceil(bootstrapBeats / beatsPerCycle));

  const binsPerSecToRateSPerDay = (slopeBinsPerSec: number): number =>
    -slopeBinsPerSec * (cyclePeriodMs / (consts.MS_PER_SEC * Math.max(1, numPhaseBins))) * consts.SECONDS_PER_DAY;

  const coarseStepPhysBins = (consts.STAGE2_RADON_COARSE_STEP_MS / cyclePeriodMs) * numPhaseBins;

  const executeRadonOnCycleChunk = (chunkStartCycle: number, chunkEndCycle: number): Stage2RadonChunkEvaluation => {
    const c0 = clamp(chunkStartCycle, 0, Math.max(0, numCyclesTotal - 1));
    const c1 = clamp(chunkEndCycle, c0, Math.max(0, numCyclesTotal - 1));
    const chunkCycleCount = Math.max(1, c1 - c0 + 1);
    const centerCycle = 0.5 * (c0 + c1);
    const chunkRefCenterTimeSec = (centerCycle * cyclePeriodMs) / consts.MS_PER_SEC;

    let chunkDriftBinsPerSec = 0;
    let chunkRadonActive = false;
    const chunkRadonWindowSec = roundTo((chunkCycleCount * cyclePeriodMs) / consts.MS_PER_SEC, 2);
    let chunkRadonRateSPerDay = 0;

    let preSweepComb: StationaryCombModel | null | undefined = undefined;
    let effectiveVelTrials = 1;

    if (chunkCycleCount >= 2) {
      const cycleRows = sampleClippedCycles(c0, c1, centerCycle, nominalBeatIntervalSec, numPhaseBins);

      if (combCancellationEnabled) {
        preSweepComb = detectStationaryComb(cycleRows, numPhaseBins).model;
      }

      const cycleProfiles = cycleRows.map((row) =>
        row.map((v, p) => {
          if (v <= 0) return 0;
          return preSweepComb ? applyAdaptiveCombShrinkage(v, preSweepComb.median[p], preSweepComb.upper[p]) : v;
        }),
      );

      const fullSpanSec = Math.max(consts.STAGE2_RADON_MIN_SPAN_SEC, (chunkCycleCount - 1) * cyclePeriodSec);
      const maxPhysBinsPerSec = (consts.STAGE2_RADON_MAX_DRIFT_MS_PER_SEC / cyclePeriodMs) * numPhaseBins;
      const stftWidthBins = Math.max(1, ((s1.windowDurationMs ?? consts.DEFAULT_STAGE1_WINDOW_DURATION_MS) / cyclePeriodMs) * numPhaseBins);
      effectiveVelTrials = Math.max(1, (2 * maxPhysBinsPerSec * fullSpanSec) / stftWidthBins);
      const coarseSteps = Math.max(
        consts.STAGE2_RADON_COARSE_STEPS_MIN,
        Math.min(
          consts.STAGE2_RADON_COARSE_STEPS_MAX,
          Math.round((2 * maxPhysBinsPerSec * fullSpanSec) / Math.max(consts.STAGE2_RADON_MIN_COARSE_STEP_BINS, coarseStepPhysBins)) | 1,
        ),
      );
      const stackScratch = new Float64Array(numPhaseBins);

      const scoreRadonVelocity = (candSlope: number): number => {
        stackScratch.fill(0);
        for (let r = 0; r < chunkCycleCount; r++) {
          const baseShift = wrapMod(candSlope * (c0 + r - centerCycle) * cyclePeriodSec, numPhaseBins);
          const i0 = floor(baseShift);
          const w1 = baseShift - i0;
          const w0 = 1 - w1;
          const rProf = cycleProfiles[r];
          let idx = i0;
          for (let p = 0; p < numPhaseBins; p++) {
            const nextIdx = idx + 1 === numPhaseBins ? 0 : idx + 1;
            stackScratch[p] += w0 * rProf[idx] + w1 * rProf[nextIdx];
            idx = nextIdx;
          }
        }

        let sumSq = 0;
        for (let p = 0; p < numPhaseBins; p++) {
          const v = stackScratch[p];
          sumSq += v * v;
        }
        return sumSq;
      };

      const sweepVelocityGrid = (minSlope: number, maxSlope: number, steps: number) => {
        const stepDelta = (maxSlope - minSlope) / Math.max(1, steps - 1);
        const scores = Float64Array.from({ length: steps }, (_, vIdx) => scoreRadonVelocity(minSlope + vIdx * stepDelta));
        const bestIdx = findPeakBin(scores).bin;
        return { scores, bestIdx, stepDelta, bestSlope: minSlope + bestIdx * stepDelta };
      };

      const coarse = sweepVelocityGrid(-maxPhysBinsPerSec, maxPhysBinsPerSec, coarseSteps);
      const fineMinSlope = Math.max(-maxPhysBinsPerSec, coarse.bestSlope - 2 * coarse.stepDelta);
      const fineMaxSlope = Math.min(maxPhysBinsPerSec, coarse.bestSlope + 2 * coarse.stepDelta);
      const fine = sweepVelocityGrid(fineMinSlope, fineMaxSlope, consts.STAGE2_RADON_FINE_STEPS);
      const exactFineIdx = refineParabolicPeakIndex(fine.scores, fine.bestIdx, false).exactIndex;
      chunkDriftBinsPerSec = clamp(fineMinSlope + exactFineIdx * fine.stepDelta, -maxPhysBinsPerSec, maxPhysBinsPerSec);
      chunkRadonRateSPerDay = roundTo(binsPerSecToRateSPerDay(chunkDriftBinsPerSec), 2);
      chunkRadonActive = true;
    }

    const bootBeatPeriodSec = chunkRadonActive
      ? nominalBeatIntervalSec * (1 - chunkRadonRateSPerDay / consts.SECONDS_PER_DAY)
      : nominalBeatIntervalSec;

    const {
      profile: rawMaster,
      profMed: masterMed,
      profSigma: masterSigma,
      cancelledHarmonics: chunkCancelledHarmonics,
      combSuppressionDb: chunkCombSuppressionDb,
    } = foldCycleWindowInternal(
      {
        startCycle: c0,
        endCycle: c1,
        centerCycle,
        beatPeriodSec: bootBeatPeriodSec,
        numCycleBins: numPhaseBins,
      },
      preSweepComb,
    );

    const chunkMasterProfile = rawMaster.map((v) => Math.max(0, v - masterMed));
    const chunkMasterSigma = Math.max(consts.EPS_NOISE_FLOOR, masterSigma);
    const bootCycleMs = beatsPerCycle * bootBeatPeriodSec * consts.MS_PER_SEC;

    const masterEval = evaluateTwoPeakConcentration(chunkMasterProfile, 0, chunkMasterSigma, bootCycleMs, {
      minPeakSnrDb,
      minTwoPeakConcentration,
      maxBeatErrorMs,
      peakCorridorMs,
      energyNoiseGateSigma,
      expectedBeatPeriodMs: bootBeatPeriodSec * consts.MS_PER_SEC,
    });

    // Extreme-value (look-elsewhere) null rejection across N phase bins x Radon velocity degrees of freedom
    const evTrials = Math.max(consts.STAGE2_EV_MIN_TRIALS, numPhaseBins * effectiveVelTrials);
    const evNoiseZ = Math.sqrt(2 * Math.log(evTrials));
    const evNoiseFloorDb = toSnrDb(evNoiseZ, 1);
    const secSearchBins = Math.max(
      consts.STAGE2_EV_MIN_SECONDARY_SEARCH_BINS,
      round(((2 * maxBeatErrorMs) / cyclePeriodMs) * numPhaseBins),
    );
    const evSecTrials = Math.max(consts.STAGE2_EV_MIN_TRIALS, secSearchBins * effectiveVelTrials);
    const evSecNoiseZ = Math.sqrt(2 * Math.log(evSecTrials));
    const evSecNoiseFloorDb = toSnrDb(evSecNoiseZ, 1);
    const chunkHasEpochLock =
      masterEval.passed &&
      masterEval.primarySnrDb > evNoiseFloorDb &&
      masterEval.secondarySnrDb > evSecNoiseFloorDb &&
      masterEval.twoPeakExcessEnergy > 2 * evNoiseZ * chunkMasterSigma;

    if (!chunkHasEpochLock) {
      chunkRadonActive = false;
      chunkDriftBinsPerSec = 0;
      chunkRadonRateSPerDay = 0;
    }

    return {
      startCycle: c0,
      endCycle: c1,
      chunkMasterProfile,
      chunkMasterSigma,
      chunkRefCenterTimeSec,
      chunkDriftBinsPerSec,
      chunkRadonActive,
      chunkRadonWindowSec,
      chunkRadonRateSPerDay,
      chunkLockedPhaseMs: masterEval.primaryPhaseMs,
      chunkSecondaryLockedPhaseMs: masterEval.secondaryPhaseMs,
      chunkFoldedBeatErrorMs: masterEval.beatErrorMs,
      chunkEvenBinFloat: masterEval.evenBinFloat,
      chunkOddBinFloat: masterEval.oddBinFloat,
      chunkParityShiftSec: masterEval.parityShiftSec,
      chunkFoldedPeakSnrDb: masterEval.primarySnrDb,
      chunkSecondaryPeakSnrDb: masterEval.secondarySnrDb,
      chunkTwoPeakConcentration: masterEval.twoPeakConcentration,
      chunkHasEpochLock,
      chunkCancelledHarmonics,
      chunkCombSuppressionDb,
    };
  };

  const toBootstrapFoldInput = (boot: Stage2RadonChunkEvaluation): Stage2BootstrapFoldInput => ({
    cyclePeriodMs,
    tickPeriodMs,
    candidateStartCycle: boot.startCycle,
    masterFoldedProfile: boot.chunkMasterProfile,
    evenBinFloat: boot.chunkEvenBinFloat,
    oddBinFloat: boot.chunkOddBinFloat,
    parityShiftSec: boot.chunkParityShiftSec,
    hasGlobalEpochLock: boot.chunkHasEpochLock,
    driftBinsPerSec: boot.chunkDriftBinsPerSec,
    refCenterTimeSec: boot.chunkRefCenterTimeSec,
    radonActive: boot.chunkRadonActive,
    radonRateSPerDay: boot.chunkRadonRateSPerDay,
  });

  return {
    bph,
    durationSec,
    beatsPerCycle,
    tickPeriodMs,
    cyclePeriodMs,
    cyclePeriodSec,
    nominalBeatIntervalSec,
    numPhaseBins,
    numBeatsTotal,
    numCyclesTotal,
    bootstrapBeats,
    bootstrapCycles,
    pickerConfig,
    combCancellationEnabled,
    combMinHarmonic,
    combMaxHarmonic,
    combMarginSigma,
    foldCycleWindow,
    foldCycleWindowInternal,
    extractUnfoldedCycleProfile,
    executeRadonOnCycleChunk,
    toBootstrapFoldInput,
  };
}

// ============================================================================
// STAGE 2 INTERPOLATION & DIRECT MATCHED-FILTER TEMPLATE SLICING HELPERS
// ============================================================================

function buildUnitL2Template(src: Float64Array): Float64Array {
  const sorted = Float64Array.from(src).sort();
  const floorVal = sorted[floor(sorted.length * consts.STAGE2_TEMPLATE_FLOOR_QUANTILE)] ?? 0;
  const shifted = src.map((v) => Math.max(0, v - floorVal));
  const norm = Math.sqrt(shifted.reduce((sum, v) => sum + v * v, 0));
  return norm > consts.EPS_DENOM ? shifted.map((v) => v / norm) : shifted;
}

function sliceStage2FoldIntoTemplates(
  foldedCycleProf: ArrayLike<number>,
  profFloor: number,
  evenBinFloat: number,
  oddBinFloat: number,
  binStepSec: number,
): {
  evenTemplate: Float64Array;
  oddTemplate: Float64Array;
  offsetBins: Int32Array;
} {
  const minLagMs = consts.STAGE2_TEMPLATE_MIN_LAG_MS;
  const maxLagMs = consts.STAGE2_TEMPLATE_MAX_LAG_MS;
  const stepMs = consts.MS_PER_SEC / consts.DEFAULT_STAGE2_FOLD_RATE_HZ;
  const numTaps = round((maxLagMs - minLagMs) / stepMs) + 1;

  const tapOffsets = Float64Array.from({ length: numTaps }, (_, m) => (minLagMs + m * stepMs) / consts.MS_PER_SEC / binStepSec);
  const offsetBins = Int32Array.from(tapOffsets, (offset) => round(offset));
  const rawEven = tapOffsets.map((offset) => Math.max(0, sampleLinearCircular(foldedCycleProf, evenBinFloat + offset) - profFloor));
  const rawOdd = tapOffsets.map((offset) => Math.max(0, sampleLinearCircular(foldedCycleProf, oddBinFloat + offset) - profFloor));

  return {
    evenTemplate: buildUnitL2Template(rawEven),
    oddTemplate: buildUnitL2Template(rawOdd),
    offsetBins,
  };
}

/**
 * Slices unit-L2 Even (Tick) & Odd (Tock) matched-filter templates and Kalman bootstrap
 * coordinates directly from Stage 2's 2,000 Hz `masterFoldedProfile` (`Z_fold(tau)`).
 */
export function extractTemplatesDirectlyFromStage2Fold(foldedSub: Stage2BootstrapFoldInput): {
  evenTemplate: Float64Array;
  oddTemplate: Float64Array;
  offsetBins: Int32Array;
  templateCycleBins: number;
  templateParityShiftSec: number;
  templatePhaseAtOriginSec: number;
  templateBootBeatPeriodSec: number;
} {
  const cyclePeriodSec = foldedSub.cyclePeriodMs / consts.MS_PER_SEC;
  const nominalBeatIntervalSec = cyclePeriodSec * 0.5;
  const bootProfile = foldedSub.masterFoldedProfile;
  const templateCycleBins = bootProfile.length;
  const candidateStartCycle = foldedSub.candidateStartCycle ?? 0;

  const stage2RateSPerDay =
    foldedSub.hasGlobalEpochLock && foldedSub.radonActive && Number.isFinite(foldedSub.radonRateSPerDay) ? foldedSub.radonRateSPerDay! : 0;
  const templateBootBeatPeriodSec = nominalBeatIntervalSec * (1 - stage2RateSPerDay / consts.SECONDS_PER_DAY);
  const bootCycleSec = consts.STAGE2_BEATS_PER_CYCLE * templateBootBeatPeriodSec;
  const templateBinStepSec = bootCycleSec / Math.max(1, templateCycleBins);

  const bootFloor = computeArrayMedian(bootProfile);
  const templates = sliceStage2FoldIntoTemplates(bootProfile, bootFloor, foldedSub.evenBinFloat, foldedSub.oddBinFloat, templateBinStepSec);

  const candidateOriginTimeSec = candidateStartCycle * cyclePeriodSec;
  const stage2ShiftAtOriginSec =
    foldedSub.hasGlobalEpochLock && foldedSub.radonActive
      ? (((foldedSub.driftBinsPerSec ?? 0) * (candidateOriginTimeSec - (foldedSub.refCenterTimeSec ?? 0))) /
          Math.max(1, templateCycleBins)) *
        cyclePeriodSec
      : 0;
  // Do not wrapMod across 0/cyclePeriodSec: a drifting beat near the cycle boundary
  // must remain on its physical cycle rather than teleporting by +/-2*T0.
  const templatePhaseAtOriginSec = candidateOriginTimeSec + foldedSub.evenBinFloat * templateBinStepSec + stage2ShiftAtOriginSec;

  return {
    ...templates,
    templateCycleBins,
    templateParityShiftSec: foldedSub.parityShiftSec,
    templatePhaseAtOriginSec,
    templateBootBeatPeriodSec,
  };
}
