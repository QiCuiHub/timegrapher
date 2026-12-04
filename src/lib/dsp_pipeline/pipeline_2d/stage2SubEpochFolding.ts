import { bphToTickPeriodMs, sanitizeWatchBph } from '../../watchBph';
import {
  cancelKnownCombHarmonics,
  cancelSubPeriodHarmonicComb,
  extractCombMedianForHarmonics,
  resolveCombParams,
  subtractCombAtBin,
  subtractUnbiasedCombForHarmonics,
  toStationaryCombModel,
} from './combFilter';
import * as consts from '../consts';
import {
  circularBinDistance,
  clamp,
  computeArrayMedian,
  computeMedianAndMadSigma,
  findPeakBin,
  refineParabolicPeakIndex,
  roundTo,
  sampleCatmullRom,
  sampleLinearCircular,
  toSnrDb,
  wrapMod,
} from '../sharedMath';
import type {
  HarmonicCombCancellationResult,
  Stage1WhiteningInput,
  Stage2BootstrapFoldInput,
  Stage2CycleWindowFoldInternalResult,
  Stage2CycleWindowFoldRequest,
  Stage2CycleWindowFoldResult,
  Stage2Fold2DResult,
  Stage2RadonChunkEvaluation,
  StationaryCombModel,
  SubEpochFoldingOptions,
  TwoPeakCandidateConfig,
  TwoPeakCandidateEvaluation,
  TwoPeakPickerParams,
} from '../types';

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

function foldSampledRows(cycleRows: readonly Float64Array[], nBins: number): Float64Array {
  const kCycles = cycleRows.length;
  const out = new Float64Array(nBins);
  if (kCycles <= 0) return out;
  if (kCycles === 1) {
    out.set(cycleRows[0].subarray(0, nBins));
    return out;
  }
  const col = new Float64Array(kCycles);
  const mid = kCycles >> 1;
  const isOdd = kCycles % 2 === 1;
  for (let p = 0; p < nBins; p++) {
    for (let r = 0; r < kCycles; r++) {
      col[r] = cycleRows[r][p];
    }
    col.sort();
    out[p] = isOdd ? col[mid] : 0.5 * (col[mid - 1] + col[mid]);
  }
  return out;
}

/**
 * 10%-trimmed mean across folded cycle rows per phase bin (falls back to median for <= 4 cycles).
 * Lower variance than a pure median on K >= 10 cycles while still rejecting single-cycle bumps.
 */
function foldSampledRowsTrimmed(
  cycleRows: readonly Float64Array[],
  nBins: number,
  trimFraction = consts.STAGE2_2D_TRIM_FRACTION,
): Float64Array {
  const kCycles = cycleRows.length;
  if (kCycles <= 4) return foldSampledRows(cycleRows, nBins);
  const trim = Math.max(1, Math.min((kCycles - 1) >> 1, floor(kCycles * trimFraction)));
  const keepCount = kCycles - 2 * trim;
  const col = new Float64Array(kCycles);
  const out = new Float64Array(nBins);
  for (let p = 0; p < nBins; p++) {
    for (let r = 0; r < kCycles; r++) {
      col[r] = cycleRows[r][p];
    }
    col.sort();
    let sum = 0;
    for (let i = trim; i < kCycles - trim; i++) {
      sum += col[i];
    }
    out[p] = sum / keepCount;
  }
  return out;
}

/**
 * Computes exact per-bin MMSE Wiener weights `w_b = SNR_b / (SNR_b + 1)` from a folded 2D block.
 *
 * Uses quiet inter-beat bins (> 24 ms from Tick & Tock) for per-bin noise power and beat corridors
 * (<= 14 ms around Tick & Tock) for excess signal power. Returns both the raw bounded Wiener gains
 * `wienerWeights` and noise-standardized linear collapse weights `effWeights` (normalized to sum=1)
 * that can be frozen on Block 0 so subsequent locked 1x blocks apply a constant linear filter.
 */
export function computeWatchCaseWienerWeights(
  binProfiles: readonly Float64Array[],
  evenBinFloat: number,
  oddBinFloat: number,
  cyclePeriodMs: number,
): { wienerWeights: Float64Array; effWeights: Float64Array } {
  const numBins2D = binProfiles.length;
  const wienerWeights = new Float64Array(numBins2D);
  const effWeights = new Float64Array(numBins2D);
  if (numBins2D === 0) return { wienerWeights, effWeights };

  const nBins = binProfiles[0].length;
  const safePeriodMs = Number.isFinite(cyclePeriodMs) && cyclePeriodMs > 0 ? cyclePeriodMs : consts.DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS;
  const binMs = safePeriodMs / Math.max(1, nBins);
  const corridorBins = Math.max(1, round(consts.STAGE2_WIENER_BEAT_CORRIDOR_MS / binMs));
  const bgExclBins = Math.max(corridorBins + 1, round(consts.STAGE2_WIENER_BG_EXCLUSION_MS / binMs));

  const bgIndices: number[] = [];
  const corridorIndices: number[] = [];
  for (let p = 0; p < nBins; p++) {
    const dE = Math.abs(circularBinDistance(p, evenBinFloat, nBins));
    const dO = Math.abs(circularBinDistance(p, oddBinFloat, nBins));
    const dMin = Math.min(dE, dO);
    if (dMin <= corridorBins) corridorIndices.push(p);
    else if (dMin > bgExclBins) bgIndices.push(p);
  }

  const rawSigmas = new Float64Array(numBins2D);
  const bgMeanSqArr = new Float64Array(numBins2D);
  const corridorMeanSq = new Float64Array(numBins2D);
  const liveSigmas: number[] = [];
  const bgScratch = new Float64Array(bgIndices.length >= 8 ? bgIndices.length : nBins);
  const devScratch = new Float64Array(bgScratch.length);

  for (let b = 0; b < numBins2D; b++) {
    const prof = binProfiles[b];
    let maxAbs = 0;
    for (let p = 0; p < nBins; p++) {
      const a = Math.abs(prof[p]);
      if (a > maxAbs) maxAbs = a;
    }
    if (maxAbs <= consts.EPS_NOISE_FLOOR) continue;

    let med: number;
    let sigma: number;
    let bgMeanSq = 0;
    if (bgIndices.length >= 8) {
      for (let i = 0; i < bgIndices.length; i++) {
        bgScratch[i] = prof[bgIndices[i]];
      }
      const stats = computeMedianAndMadSigma(bgScratch, devScratch);
      med = stats.med;
      sigma = stats.sigma;
      for (let i = 0; i < bgIndices.length; i++) {
        const d = bgScratch[i] - med;
        bgMeanSq += d * d;
      }
      bgMeanSq /= bgIndices.length;
    } else {
      const stats = computeMedianAndMadSigma(prof, devScratch);
      med = stats.med;
      sigma = stats.sigma;
      bgMeanSq = sigma * sigma;
    }

    let sumSq = 0;
    for (let i = 0; i < corridorIndices.length; i++) {
      const d = prof[corridorIndices[i]] - med;
      sumSq += d * d;
    }
    rawSigmas[b] = sigma;
    bgMeanSqArr[b] = bgMeanSq;
    corridorMeanSq[b] = corridorIndices.length > 0 ? sumSq / corridorIndices.length : 0;
    if (sigma > consts.EPS_NOISE_FLOOR) liveSigmas.push(sigma);
  }

  const medLiveSigma = liveSigmas.length > 0 ? computeArrayMedian(liveSigmas) : consts.EPS_NOISE_FLOOR;
  const sigmaFloor = Math.max(consts.EPS_NOISE_FLOOR, 0.1 * medLiveSigma);
  // Finite-sample variance-ratio null gate: pure-noise bins fluctuate above 1.0 by ~sqrt(2 / N_eff)
  // across the ~2.5 ms-correlated corridor, so gate out < 2-SE noise fluctuations before weighting.
  const effCorridorDof = Math.max(8, corridorIndices.length / 2.5);
  const nullRatioGate = 1 + 2 * Math.sqrt(2 / effCorridorDof);

  let sumEff = 0;
  for (let b = 0; b < numBins2D; b++) {
    const cSq = corridorMeanSq[b];
    if (cSq <= consts.EPS_VARIANCE) continue;
    const safeVar = Math.max(sigmaFloor * sigmaFloor, rawSigmas[b] * rawSigmas[b], bgMeanSqArr[b]);
    const ratio = cSq / safeVar;
    if (ratio <= nullRatioGate) continue;
    const snrB = ratio - 1;
    const wB = snrB / (snrB + 1);
    wienerWeights[b] = wB;
    const eff = wB / Math.sqrt(safeVar);
    effWeights[b] = eff;
    sumEff += eff;
  }

  if (sumEff > consts.EPS_DENOM) {
    for (let b = 0; b < numBins2D; b++) {
      effWeights[b] /= sumEff;
    }
  } else {
    // Fallback to uniform weights if every bin had zero excess SNR
    const u = 1 / numBins2D;
    wienerWeights.fill(u);
    effWeights.fill(u);
  }

  return { wienerWeights, effWeights };
}

/** Linearly collapses per-bin folded 2D profiles into a single 1D cycle profile using `effWeights`. */
export function collapse2DWithWeights(binProfiles: readonly Float64Array[], effWeights: ArrayLike<number>): Float64Array {
  const numBins2D = binProfiles.length;
  if (numBins2D === 0) return new Float64Array(0);
  const nBins = binProfiles[0].length;
  const out = new Float64Array(nBins);
  for (let b = 0; b < numBins2D; b++) {
    const w = effWeights[b] ?? 0;
    if (w === 0) continue;
    const prof = binProfiles[b];
    for (let p = 0; p < nBins; p++) {
      out[p] += w * prof[p];
    }
  }
  return out;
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
    const combEnv = stationaryComb?.envelope ?? null;
    const combLen = combEnv ? combEnv.length : 0;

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
        if (combEnv && combLen > 0 && excess > 0) {
          const t = rowOriginSec + p * actBinStepSec;
          const statBin = ((t - cycTimeBase) / cyclePeriodSec) * combLen;
          return subtractCombAtBin(excess, combEnv, statBin);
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
    const model = toStationaryCombModel(combRes);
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
        };
      }
      activeComb = model;
    }

    const cycleRows = sampleClippedCycles(start, end, request.centerCycle, activeBeatPeriodSec, nBins, activeComb);
    const rawProfile = foldSampledRows(cycleRows, nBins);

    // Post-fold comb pass:
    // 1. Mop up any leaked residual of already-confirmed `activeComb` harmonics (which can leak
    //    when a slightly off-nominal comb smears in the 0 ppm pre-fold and re-focuses on de-slope,
    //    while pre-fold zero-clamping inflates MAD enough to hide residuals from blind 4.5 sigma discovery).
    // 2. Run blind discovery to catch non-stationary / drifting combs (e.g., 60.018 Hz) that
    //    smeared completely in the 0 ppm pre-check and only refocus along the watch's drift slope.
    if (combCancellationEnabled) {
      const moppedProfile = activeComb ? cancelKnownCombHarmonics(rawProfile, activeComb.cancelledHarmonics, combMarginSigma) : rawProfile;
      const actCycleMs = beatsPerCycle * activeBeatPeriodSec * consts.MS_PER_SEC;
      const postComb = cancelSubPeriodHarmonicComb(moppedProfile, {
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
      };
    }

    const { med: profMed, sigma: postSigma } = computeMedianAndMadSigma(rawProfile, new Float64Array(nBins));

    return {
      profile: rawProfile,
      profMed,
      profSigma: activeComb ? Math.max(postSigma, activeComb.profSigma) : postSigma,
      cancelledHarmonics: activeComb ? activeComb.cancelledHarmonics : [],
      combSuppressionDb: activeComb ? activeComb.combSuppressionDb : 0,
    };
  };

  const foldCycleWindow = (request: Stage2CycleWindowFoldRequest): Stage2CycleWindowFoldResult => {
    const { profile, profMed, profSigma } = foldCycleWindowInternal(request);
    return { profile, profMed, profSigma };
  };

  /**
   * Shared-harmonic fast 2D block fold:
   *  1. Detects 0-ppm stationary comb harmonics `preHarms` ONCE on the 1D broadband mean of the 2D ring.
   *  2. Per active frequency bin: subtracts unbiased `cMed` for `preHarms` (no margin, no zero-clamping),
   *     samples de-sloped rows via a precomputed Catmull-Rom stencil, and folds via 10%-trimmed mean.
   *  3. Detects post-fold harmonics ONCE on the broadband sum -> subtracts per-bin unbiased `cMed`.
   *  4. Collapses 2D -> 1D with frozen MMSE Wiener `effWeights` (or uniform weights when learning Block 0).
   */
  const foldCycleWindow2D = (
    request: Stage2CycleWindowFoldRequest,
    fold2DOptions: {
      frozenEffWeights?: Float64Array | null;
    } = {},
  ): Stage2Fold2DResult => {
    const pass2D = s1.passband2D;
    const nBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, request.numCycleBins ?? numPhaseBins);
    const start = Math.max(0, request.startCycle);
    const end = Math.min(numCyclesTotal - 1, Math.max(start, request.endCycle));
    const activeBeatPeriodSec =
      request.beatPeriodSec !== undefined && Number.isFinite(request.beatPeriodSec) ? request.beatPeriodSec : nominalBeatIntervalSec;

    const fallbackTo1D = (): Stage2Fold2DResult => {
      const res1D = foldCycleWindowInternal(request);
      return {
        ...res1D,
        binProfiles: [],
        wienerWeights: new Float64Array(0),
        used2D: false,
      };
    };

    if (!pass2D || pass2D.numFrames < 4 || pass2D.numBins <= 0) {
      return fallbackTo1D();
    }

    const kCycles = Math.max(1, end - start + 1);
    const actCycleSec = beatsPerCycle * activeBeatPeriodSec;
    const centerTimeBase = request.centerCycle * cyclePeriodSec;
    const base2D = pass2D.baseFrameIndex;
    const numFrames2D = pass2D.numFrames;
    const numBins2D = pass2D.numBins;
    const data2D = pass2D.data;

    // Check that the earliest needed frame of this window is still inside the rolling 2D ring
    // (only applicable once the rolling ring has compacted past frame 0; at base2D === 0, the
    // first halfS1Fft/s1HopSize (~2.67) pre-window positions are always negative and zero-padded).
    const earliestT = Math.min(start * cyclePeriodSec, centerTimeBase + (start - request.centerCycle) * actCycleSec);
    const earliestLocalPos = (earliestT * sampleRate - halfS1Fft) / s1HopSize - base2D;
    if (base2D > 0 && earliestLocalPos < -2) {
      return fallbackTo1D();
    }

    // Precompute Catmull-Rom 4-tap stencil once for all `kCycles * nBins` points (reused across all frequency bins)
    const buildStencil = (beatPerSec: number) => {
      const rowCycleSec = beatsPerCycle * beatPerSec;
      const rowBinStepSec = rowCycleSec / nBins;
      const totalPts = kCycles * nBins;
      const i0Arr = new Int32Array(totalPts);
      const i1Arr = new Int32Array(totalPts);
      const i2Arr = new Int32Array(totalPts);
      const i3Arr = new Int32Array(totalPts);
      const w0Arr = new Float64Array(totalPts);
      const w1Arr = new Float64Array(totalPts);
      const w2Arr = new Float64Array(totalPts);
      const w3Arr = new Float64Array(totalPts);
      const statBinArr = new Float64Array(totalPts);

      let minF = numFrames2D;
      let maxF = -1;
      for (let r = 0; r < kCycles; r++) {
        const cyc = start + r;
        const rowOriginSec = centerTimeBase + (cyc - request.centerCycle) * rowCycleSec;
        const cycTimeBase = cyc * cyclePeriodSec;
        const rowBase = r * nBins;
        for (let p = 0; p < nBins; p++) {
          const idx = rowBase + p;
          const t = rowOriginSec + p * rowBinStepSec;
          statBinArr[idx] = ((t - cycTimeBase) / cyclePeriodSec) * nBins;
          const pos = (t * sampleRate - halfS1Fft) / s1HopSize - base2D;
          if (pos < 0 || pos > numFrames2D - 1) {
            i0Arr[idx] = -1;
            continue;
          }
          const i1 = floor(pos);
          const frac = pos - i1;
          const frac2 = frac * frac;
          const frac3 = frac2 * frac;
          const i0 = Math.max(0, i1 - 1);
          const i2 = Math.min(numFrames2D - 1, i1 + 1);
          const i3 = Math.min(numFrames2D - 1, i1 + 2);
          if (i0 < minF) minF = i0;
          if (i3 > maxF) maxF = i3;
          i0Arr[idx] = i0 * numBins2D;
          i1Arr[idx] = i1 * numBins2D;
          i2Arr[idx] = i2 * numBins2D;
          i3Arr[idx] = i3 * numBins2D;
          w0Arr[idx] = 0.5 * (-frac + 2 * frac2 - frac3);
          w1Arr[idx] = 0.5 * (2 - 5 * frac2 + 3 * frac3);
          w2Arr[idx] = 0.5 * (frac + 4 * frac2 - 3 * frac3);
          w3Arr[idx] = 0.5 * (-frac2 + frac3);
        }
      }
      return { i0Arr, i1Arr, i2Arr, i3Arr, w0Arr, w1Arr, w2Arr, w3Arr, statBinArr, minF, maxF };
    };

    const sampleBinRowsWithStencil = (
      stencil: ReturnType<typeof buildStencil>,
      binOffset: number,
      combMedian?: Float64Array | null,
    ): Float64Array[] => {
      const { i0Arr, i1Arr, i2Arr, i3Arr, w0Arr, w1Arr, w2Arr, w3Arr, statBinArr } = stencil;
      const rows: Float64Array[] = new Array(kCycles);
      const sampled = new Float64Array(nBins);
      for (let r = 0; r < kCycles; r++) {
        const rowBase = r * nBins;
        for (let p = 0; p < nBins; p++) {
          const idx = rowBase + p;
          const o0 = i0Arr[idx];
          if (o0 < 0) {
            sampled[p] = 0;
            continue;
          }
          const v =
            w0Arr[idx] * data2D[o0 + binOffset] +
            w1Arr[idx] * data2D[i1Arr[idx] + binOffset] +
            w2Arr[idx] * data2D[i2Arr[idx] + binOffset] +
            w3Arr[idx] * data2D[i3Arr[idx] + binOffset];
          sampled[p] = v > 0 ? v : 0;
        }
        const cycMed = computeArrayMedian(sampled);
        const row = new Float64Array(nBins);
        for (let p = 0; p < nBins; p++) {
          let ex = sampled[p] - cycMed;
          if (combMedian) {
            // Unbiased `-cMed` subtraction without zero-clamping so noise stays symmetric for trimmed folding.
            ex -= sampleLinearCircular(combMedian, statBinArr[rowBase + p]);
          }
          row[p] = ex;
        }
        rows[r] = row;
      }

      // Per-cycle outlier cap (2x median row peak)
      const sortedPeaks = Float64Array.from(rows, (row) => {
        let mx = 0;
        for (let p = 0; p < nBins; p++) if (row[p] > mx) mx = row[p];
        return mx;
      }).sort();
      const typPeak = sortedPeaks[kCycles >> 1] ?? consts.EPS_TIME_SEC;
      const rawClipCap = Math.max(consts.EPS_SIGMA, typPeak * consts.STAGE2_CYCLE_CLIP_PEAK_MULTIPLIER);
      for (let r = 0; r < kCycles; r++) {
        const row = rows[r];
        for (let p = 0; p < nBins; p++) {
          if (row[p] > rawClipCap) row[p] = rawClipCap;
        }
      }
      return rows;
    };

    // Step 1: Detect 0-ppm stationary comb harmonics ONCE on the 1D broadband mean across all 2D bins.
    // Only pre-subtract a harmonic at 0 ppm if it is actually sharper at 0 ppm than in the de-sloped
    // watch frame; subtracting a wrong-slope (drifting) comb at 0 ppm smears it and carves negative
    // dipole craters into the de-sloped fold.
    const isZeroSlope = Math.abs(activeBeatPeriodSec - nominalBeatIntervalSec) <= consts.EPS_TIME_SEC;
    let preHarms: number[] = [];
    let preSuppDb = 0;
    let zeroStencil: ReturnType<typeof buildStencil> | null = null;
    const activeStencil = isZeroSlope ? null : buildStencil(activeBeatPeriodSec);

    const foldBroadbandWithStencil = (stencil: ReturnType<typeof buildStencil>): Float64Array | null => {
      if (stencil.maxF < stencil.minF) return null;
      const invB = 1 / numBins2D;
      const bbRows: Float64Array[] = new Array(kCycles);
      const { i0Arr, i1Arr, i2Arr, i3Arr, w0Arr, w1Arr, w2Arr, w3Arr } = stencil;
      const spanF = stencil.maxF - stencil.minF + 1;
      const bbFrame = new Float64Array(spanF);
      for (let f = 0; f < spanF; f++) {
        const baseOff = (stencil.minF + f) * numBins2D;
        let s = 0;
        for (let b = 0; b < numBins2D; b++) s += data2D[baseOff + b];
        bbFrame[f] = s * invB;
      }
      const fMinOff = stencil.minF;
      for (let r = 0; r < kCycles; r++) {
        const rowBase = r * nBins;
        const sampled = new Float64Array(nBins);
        for (let p = 0; p < nBins; p++) {
          const idx = rowBase + p;
          const o0 = i0Arr[idx];
          if (o0 < 0) continue;
          const v =
            w0Arr[idx] * bbFrame[o0 / numBins2D - fMinOff] +
            w1Arr[idx] * bbFrame[i1Arr[idx] / numBins2D - fMinOff] +
            w2Arr[idx] * bbFrame[i2Arr[idx] / numBins2D - fMinOff] +
            w3Arr[idx] * bbFrame[i3Arr[idx] / numBins2D - fMinOff];
          sampled[p] = v > 0 ? v : 0;
        }
        const med = computeArrayMedian(sampled);
        for (let p = 0; p < nBins; p++) sampled[p] -= med;
        bbRows[r] = sampled;
      }
      return foldSampledRows(bbRows, nBins);
    };

    if (combCancellationEnabled && !isZeroSlope && activeStencil) {
      zeroStencil = buildStencil(nominalBeatIntervalSec);
      const zeroBbFold = foldBroadbandWithStencil(zeroStencil);
      if (zeroBbFold) {
        const preComb = cancelSubPeriodHarmonicComb(zeroBbFold, {
          cyclePeriodMs,
          enabled: true,
          minHarmonic: combMinHarmonic,
          maxHarmonic: combMaxHarmonic,
          marginSigma: combMarginSigma,
        });
        if (preComb.cancelledHarmonics.length > 0) {
          const deSlopedBbFold = foldBroadbandWithStencil(activeStencil);
          let preIsSharper = true;
          if (deSlopedBbFold) {
            const deSlopedComb = cancelSubPeriodHarmonicComb(deSlopedBbFold, {
              cyclePeriodMs: actCycleSec * consts.MS_PER_SEC,
              enabled: true,
              minHarmonic: combMinHarmonic,
              maxHarmonic: combMaxHarmonic,
              marginSigma: combMarginSigma,
            });
            let prePeak = 0;
            let deSlopedPeak = 0;
            for (let p = 0; p < nBins; p++) {
              if (preComb.combTemplate[p] > prePeak) prePeak = preComb.combTemplate[p];
              if (deSlopedComb.combTemplate[p] > deSlopedPeak) deSlopedPeak = deSlopedComb.combTemplate[p];
            }
            // Prefer post-fold cancellation unless the 0-ppm comb is genuinely sharper (>5% taller template)
            preIsSharper = prePeak > deSlopedPeak * 1.05;
          }
          if (preIsSharper) {
            preHarms = preComb.cancelledHarmonics;
            preSuppDb = preComb.combSuppressionDb;
          }
        }
      }
    }

    // Step 2: Per-bin unbiased pre-fold subtraction (when preHarms exist) + de-sloped 10%-trimmed fold
    const foldStencil = activeStencil ?? zeroStencil ?? buildStencil(activeBeatPeriodSec);
    const binProfiles: Float64Array[] = new Array(numBins2D);
    for (let b = 0; b < numBins2D; b++) {
      let cMedPre: Float64Array | null = null;
      if (preHarms.length > 0 && zeroStencil) {
        const zeroBinRows = sampleBinRowsWithStencil(zeroStencil, b);
        const zeroBinFold = foldSampledRows(zeroBinRows, nBins);
        cMedPre = extractCombMedianForHarmonics(zeroBinFold, preHarms);
      }
      const deSlopedRows = sampleBinRowsWithStencil(foldStencil, b, cMedPre);
      binProfiles[b] = foldSampledRowsTrimmed(deSlopedRows, nBins);
    }

    // Step 3: Post-fold 1D harmonic discovery ONCE on broadband sum -> per-bin unbiased `-cMed` mop-up
    let cancelledHarmonics = [...preHarms];
    let combSuppressionDb = preSuppDb;

    if (combCancellationEnabled) {
      const invB = 1 / numBins2D;
      const postBb = new Float64Array(nBins);
      for (let b = 0; b < numBins2D; b++) {
        const prof = binProfiles[b];
        for (let p = 0; p < nBins; p++) postBb[p] += prof[p] * invB;
      }
      const actCycleMs = actCycleSec * consts.MS_PER_SEC;
      const postComb = cancelSubPeriodHarmonicComb(postBb, {
        cyclePeriodMs: actCycleMs,
        enabled: true,
        minHarmonic: combMinHarmonic,
        maxHarmonic: combMaxHarmonic,
        marginSigma: combMarginSigma,
      });
      const postHarms = [...new Set([...preHarms, ...postComb.cancelledHarmonics])];
      if (postHarms.length > 0) {
        for (let b = 0; b < numBins2D; b++) {
          binProfiles[b] = subtractUnbiasedCombForHarmonics(binProfiles[b], postHarms);
        }
      }
      cancelledHarmonics = postHarms;
      combSuppressionDb = Math.max(preSuppDb, postComb.combSuppressionDb);
    }

    // Step 4: Collapse 2D -> 1D with frozen MMSE Wiener effWeights (or uniform fallback)
    const supplied = fold2DOptions.frozenEffWeights;
    const activeWeights = supplied && supplied.length === numBins2D ? supplied : new Float64Array(numBins2D).fill(1 / numBins2D);
    const profile = collapse2DWithWeights(binProfiles, activeWeights);
    const { med: profMed, sigma: profSigma } = computeMedianAndMadSigma(profile, new Float64Array(nBins));

    return {
      profile,
      profMed,
      profSigma,
      cancelledHarmonics,
      combSuppressionDb,
      binProfiles,
      wienerWeights: activeWeights,
      used2D: true,
    };
  };

  /**
   * 0x Unfolded per-cycle profile extractor: slices a single 2*T0 nominal cycle from Stage 1's 2,000 Hz
   * envelope (`halfS1Fft`-aligned Catmull-Rom) and cancels any Stage-2-confirmed comb harmonics directly
   * on this cycle before positive-excess clamping for visual-only 0x matched-filter beat detection.
   */
  const extractUnfoldedCycleProfile = (
    cycleIndex: number,
    extractOptions: {
      combHarmonics?: readonly number[];
      numCycleBins?: number;
    } = {},
  ): Float64Array => {
    const nBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, extractOptions.numCycleBins ?? numPhaseBins);
    const binStepSec = cyclePeriodSec / nBins;
    const cycTimeBase = cycleIndex * cyclePeriodSec;
    const activeHarmonics = combCancellationEnabled ? (extractOptions.combHarmonics ?? []) : [];

    const sampled = new Float64Array(nBins);
    for (let p = 0; p < nBins; p++) {
      const t = cycTimeBase + p * binStepSec;
      const localPos = (t * sampleRate - halfS1Fft) / s1HopSize - baseFrameIndex;
      sampled[p] = localPos >= 0 && localPos <= localFrames - 1 ? sampleCatmullRom(whitenedFrameEnvelope, localPos) : 0;
    }

    // Center before per-cycle comb cancellation (leaving negatives intact so the quiet floor stays unbiased).
    const cycMed = computeArrayMedian(sampled);
    const centered = new Float64Array(nBins);
    for (let p = 0; p < nBins; p++) {
      centered[p] = sampled[p] - cycMed;
    }

    const cleaned = activeHarmonics.length > 0 ? cancelKnownCombHarmonics(centered, activeHarmonics, combMarginSigma) : centered;
    const rawProfile = new Float64Array(nBins);
    for (let p = 0; p < nBins; p++) {
      rawProfile[p] = cleaned[p] > 0 ? cleaned[p] : 0;
    }

    return rawProfile;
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
    foldCycleWindow2D,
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
    foldCycleWindow2D,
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
          return preSweepComb ? Math.max(0, v - preSweepComb.envelope[p]) : v;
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
      chunkRadonRateSPerDay,
      chunkLockedPhaseMs: masterEval.primaryPhaseMs,
      chunkSecondaryLockedPhaseMs: masterEval.secondaryPhaseMs,
      chunkFoldedBeatErrorMs: masterEval.beatErrorMs,
      chunkEvenBinFloat: masterEval.evenBinFloat,
      chunkOddBinFloat: masterEval.oddBinFloat,
      chunkParityShiftSec: masterEval.parityShiftSec,
      chunkFoldedPeakSnrDb: masterEval.primarySnrDb,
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
    foldCycleWindow2D,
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
