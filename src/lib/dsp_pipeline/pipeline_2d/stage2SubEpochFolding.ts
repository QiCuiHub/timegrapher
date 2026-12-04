import { max, mean, median, quantile, sum } from 'd3';
import { bphToTickPeriodMs, sanitizeWatchBph } from '../../watchBph';
import {
  cancelKnownCombHarmonics,
  cancelSubPeriodHarmonicComb,
  extractCombMedianForHarmonics,
  resolveCombParams,
  subtractUnbiasedCombForHarmonics,
} from './combFilter';
import * as consts from '../consts';
import {
  circularBinDistance,
  clamp,
  computeMadSigma,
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
  Stage2Fold2DResult,
  Stage2RadonChunkEvaluation,
  SubEpochFoldingOptions,
  TwoPeakCandidateConfig,
  TwoPeakCandidateEvaluation,
  TwoPeakPickerParams,
} from '../types';

const floor = Math.floor;
const round = Math.round;
const clampBound = (v: number | undefined, fallback: number, b: { readonly min: number; readonly max: number }) =>
  clamp(v ?? fallback, b.min, b.max);

export function resolveTwoPeakPickerConfig(opts: TwoPeakCandidateConfig = {}): TwoPeakPickerParams {
  const b = consts.STAGE2_TWO_PEAK_PARAM_BOUNDS;
  return {
    minPeakSnrDb: clampBound(opts.minPeakSnrDb, consts.DEFAULT_STAGE2_MIN_PEAK_SNR_DB, b.minPeakSnrDb),
    minTwoPeakConcentration: clampBound(
      opts.minTwoPeakConcentration,
      consts.DEFAULT_STAGE2_MIN_TWO_PEAK_CONCENTRATION,
      b.minTwoPeakConcentration,
    ),
    maxBeatErrorMs: clampBound(opts.maxBeatErrorMs, consts.DEFAULT_STAGE2_MAX_BEAT_ERROR_MS, b.maxBeatErrorMs),
    peakCorridorMs: clampBound(opts.peakCorridorMs, consts.DEFAULT_STAGE2_PEAK_CORRIDOR_MS, b.peakCorridorMs),
    energyNoiseGateSigma: clampBound(opts.energyNoiseGateSigma, consts.DEFAULT_STAGE2_ENERGY_NOISE_SIGMA, b.energyNoiseGateSigma),
  };
}

function computeCorridorEnergyCentroid(profile: ArrayLike<number>, centerBin: number, corridorBins: number, gateThreshold: number): number {
  const n = profile.length;
  let sumW = 0;
  let sumWD = 0;
  for (let d = -corridorBins; d <= corridorBins; d++) {
    const w = profile[wrapMod(centerBin + d, n)] - gateThreshold;
    if (w > 0) {
      sumW += w;
      sumWD += w * d;
    }
  }
  return wrapMod(sumW > 0 ? centerBin + sumWD / sumW : refineParabolicPeakIndex(profile, centerBin, true).exactIndex, n);
}

function findMaxPeakBinInWindow(arr: ArrayLike<number>, centerBin: number, radiusBins: number): number {
  const n = arr.length;
  let bestBin = wrapMod(centerBin, n);
  let bestVal = -Infinity;
  for (let d = -radiusBins; d <= radiusBins; d++) {
    const b = wrapMod(centerBin + d, n);
    if (arr[b] > bestVal) {
      bestVal = arr[b];
      bestBin = b;
    }
  }
  return bestBin;
}

// Locates Tick/Tock corridors in opposite Voronoi half-cycles, refines energy centroids, and evaluates C2
export function evaluateTwoPeakConcentration(
  profile: ArrayLike<number>,
  floorVal: number,
  sigma: number,
  cyclePeriodMs: number,
  config: TwoPeakCandidateConfig = {},
): TwoPeakCandidateEvaluation {
  const n = profile.length;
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

  const safePeriodMs = Number.isFinite(cyclePeriodMs) && cyclePeriodMs > 0 ? cyclePeriodMs : consts.DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS;
  const safeSigma = Math.max(consts.EPS_SIGMA, sigma);
  const resolved = resolveTwoPeakPickerConfig(config);
  const binToMs = safePeriodMs / n;
  const corridorBins = clamp(round(resolved.peakCorridorMs / binToMs), 1, Math.max(1, floor((n - 1) * 0.5)));
  const gateThreshold = floorVal + resolved.energyNoiseGateSigma * safeSigma;

  const supra = Float64Array.from(profile, (v) => (v > gateThreshold ? v - gateThreshold : 0));
  const totalExcessEnergy = sum(supra);

  // O(N) circular sliding corridor energy over [p - corridorBins, p + corridorBins]
  const corridorEnergy = new Float64Array(n);
  if (totalExcessEnergy > 0) {
    let winSum = 0;
    for (let d = -corridorBins; d <= corridorBins; d++) winSum += supra[wrapMod(d, n)];
    for (let p = 0; p < n; p++) {
      corridorEnergy[p] = winSum;
      winSum += supra[wrapMod(p + corridorBins + 1, n)] - supra[wrapMod(p - corridorBins, n)];
    }
  }

  const anchorSource = totalExcessEnergy > 0 ? corridorEnergy : profile;
  const refineLandmark = (corridorCenter: number) => {
    const exactBin = computeCorridorEnergyCentroid(profile, corridorCenter, corridorBins, gateThreshold);
    const centerBin = wrapMod(round(exactBin), n);
    return { exactBin, centerBin, peakBin: findMaxPeakBinInWindow(profile, centerBin, corridorBins) };
  };

  const p1 = refineLandmark(findPeakBin(anchorSource, totalExcessEnergy > 0 ? 0 : floorVal).bin);
  const expectedHalfCycleBins =
    config.expectedBeatPeriodMs !== undefined && Number.isFinite(config.expectedBeatPeriodMs) && config.expectedBeatPeriodMs > 0
      ? config.expectedBeatPeriodMs / binToMs
      : n * 0.5;
  // Opposite Voronoi half-cycle (+/- N/4 around expected T_beat) prevents locking onto primary sub-clicks
  const p2 = refineLandmark(
    findMaxPeakBinInWindow(
      anchorSource,
      p1.centerBin + round(expectedHalfCycleBins),
      Math.max(1, floor(n * consts.STAGE2_OPPOSITE_VORONOI_HALF_FRACTION)),
    ),
  );

  const evenBinFloat = Math.min(p1.exactBin, p2.exactBin);
  const oddBinFloat = Math.max(p1.exactBin, p2.exactBin);
  const parityDiffBins = circularBinDistance(oddBinFloat, evenBinFloat + expectedHalfCycleBins, n);
  const rawBeatErrorMs = Math.abs(parityDiffBins) * binToMs;
  const primarySnrDb = toSnrDb(Math.max(0, profile[p1.peakBin] - floorVal), safeSigma);
  const secondarySnrDb = toSnrDb(Math.max(0, profile[p2.peakBin] - floorVal), safeSigma);
  const twoPeakExcessEnergy = Math.min(totalExcessEnergy, corridorEnergy[p1.centerBin] + corridorEnergy[p2.centerBin]);
  const twoPeakConcentration = totalExcessEnergy > 0 ? twoPeakExcessEnergy / totalExcessEnergy : 0;
  const minSecondarySnrDb = Math.max(
    consts.DEFAULT_STAGE2_MIN_SECONDARY_PEAK_SNR_DB,
    resolved.minPeakSnrDb * consts.DEFAULT_STAGE2_SECONDARY_SNR_RATIO,
  );

  return {
    primaryBin: p1.peakBin,
    secondaryBin: p2.peakBin,
    evenBinFloat,
    oddBinFloat,
    parityShiftSec: parityDiffBins * (binToMs / consts.MS_PER_SEC),
    primaryPhaseMs: roundTo(evenBinFloat * binToMs, 2),
    secondaryPhaseMs: roundTo(oddBinFloat * binToMs, 2),
    beatErrorMs: roundTo(rawBeatErrorMs, 2),
    primarySnrDb,
    secondarySnrDb,
    twoPeakConcentration: roundTo(twoPeakConcentration, 4),
    totalExcessEnergy,
    twoPeakExcessEnergy,
    passed:
      totalExcessEnergy > 0 &&
      primarySnrDb >= resolved.minPeakSnrDb &&
      secondarySnrDb >= minSecondarySnrDb &&
      rawBeatErrorMs <= resolved.maxBeatErrorMs &&
      twoPeakConcentration >= resolved.minTwoPeakConcentration,
  };
}

// Folds cycle rows per bin via median (default / <= 4 cycles) or symmetric trimmed mean
function foldRows(cycleRows: readonly Float64Array[], nBins: number, trimFraction = 0): Float64Array {
  const kCycles = cycleRows.length;
  const out = new Float64Array(nBins);
  if (kCycles === 0) return out;
  if (kCycles === 1) {
    out.set(cycleRows[0].subarray(0, nBins));
    return out;
  }
  const col = new Float64Array(kCycles);
  const useTrim = trimFraction > 0 && kCycles > 4;
  const trim = useTrim ? Math.max(1, Math.min((kCycles - 1) >> 1, floor(kCycles * trimFraction))) : 0;
  for (let p = 0; p < nBins; p++) {
    for (let r = 0; r < kCycles; r++) col[r] = cycleRows[r][p];
    if (useTrim) {
      col.sort();
      out[p] = mean(col.subarray(trim, kCycles - trim)) ?? 0;
    } else {
      out[p] = median(col) ?? 0;
    }
  }
  return out;
}

// Clips per-cycle transient spikes above 2x median row peak in-place
function clipCycleRows(rows: readonly Float64Array[]): void {
  const peaks = Float64Array.from(rows, (row) => Math.max(0, max(row) ?? 0)).sort();
  const clipCap = Math.max(consts.EPS_SIGMA, (peaks[rows.length >> 1] ?? consts.EPS_TIME_SEC) * consts.STAGE2_CYCLE_CLIP_PEAK_MULTIPLIER);
  for (const row of rows) {
    for (let p = 0; p < row.length; p++) if (row[p] > clipCap) row[p] = clipCap;
  }
}

// Computes exact per-bin MMSE Wiener gains w_b = SNR_b / (SNR_b + 1) and unit-sum collapse weights
export function computeWatchCaseWienerWeights(
  binProfiles: readonly Float64Array[],
  evenBinFloat: number,
  oddBinFloat: number,
  cyclePeriodMs: number,
  splitHalf?: { binsA: readonly Float64Array[]; binsB: readonly Float64Array[]; splitFactor: number },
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
    const dMin = Math.min(Math.abs(circularBinDistance(p, evenBinFloat, nBins)), Math.abs(circularBinDistance(p, oddBinFloat, nBins)));
    if (dMin <= corridorBins) corridorIndices.push(p);
    else if (dMin > bgExclBins) bgIndices.push(p);
  }

  const useBgMask = bgIndices.length >= 8;
  const bgVar = new Float64Array(numBins2D);
  const corridorMeanSq = new Float64Array(numBins2D);
  const liveSigmas: number[] = [];
  const bgScratch = new Float64Array(useBgMask ? bgIndices.length : nBins);
  const diffScratch = splitHalf ? new Float64Array(bgScratch.length) : null;
  const devScratch = new Float64Array(bgScratch.length);

  for (let b = 0; b < numBins2D; b++) {
    const prof = binProfiles[b];
    if ((max(prof, Math.abs) ?? 0) <= consts.EPS_NOISE_FLOOR) continue;

    if (useBgMask) {
      for (let i = 0; i < bgIndices.length; i++) bgScratch[i] = prof[bgIndices[i]];
    }
    const { med, sigma } = computeMedianAndMadSigma(useBgMask ? bgScratch : prof, devScratch);
    const empBgVar = useBgMask ? (mean(bgScratch, (v) => (v - med) ** 2) ?? 0) : sigma * sigma;
    let splitSig = 0;
    if (splitHalf && diffScratch) {
      for (let i = 0; i < diffScratch.length; i++) {
        const idx = useBgMask ? bgIndices[i] : i;
        diffScratch[i] = splitHalf.binsA[b][idx] - splitHalf.binsB[b][idx];
      }
      splitSig = splitHalf.splitFactor * computeMadSigma(diffScratch, median(diffScratch) ?? 0, devScratch);
    }
    const effSigma = splitHalf ? Math.max(consts.EPS_NOISE_FLOOR, sigma, splitSig) : sigma;
    bgVar[b] = Math.max(effSigma * effSigma, empBgVar);
    corridorMeanSq[b] = corridorIndices.length > 0 ? (mean(corridorIndices, (p) => (prof[p] - med) ** 2) ?? 0) : 0;
    if (effSigma > consts.EPS_NOISE_FLOOR) liveSigmas.push(effSigma);
  }

  const sigmaFloor = Math.max(consts.EPS_NOISE_FLOOR, 0.1 * (median(liveSigmas) ?? consts.EPS_NOISE_FLOOR));
  const sigmaFloorSq = sigmaFloor * sigmaFloor;
  // Gate out < 2-SE pure-noise variance-ratio fluctuations across the ~2.5 ms-correlated corridor
  const nullRatioGate = 1 + 2 * Math.sqrt(2 / Math.max(8, corridorIndices.length / 2.5));

  let sumEff = 0;
  for (let b = 0; b < numBins2D; b++) {
    const cSq = corridorMeanSq[b];
    if (cSq <= consts.EPS_VARIANCE) continue;
    const safeVar = Math.max(sigmaFloorSq, bgVar[b]);
    const ratio = cSq / safeVar;
    if (ratio <= nullRatioGate) continue;
    const snrB = ratio - 1;
    wienerWeights[b] = snrB / (snrB + 1);
    effWeights[b] = wienerWeights[b] / Math.sqrt(safeVar);
    sumEff += effWeights[b];
  }

  if (sumEff > consts.EPS_DENOM) {
    for (let b = 0; b < numBins2D; b++) effWeights[b] /= sumEff;
  } else {
    wienerWeights.fill(1 / numBins2D);
    effWeights.fill(1 / numBins2D);
  }
  return { wienerWeights, effWeights };
}

export function collapse2DWithWeights(binProfiles: readonly Float64Array[], effWeights: ArrayLike<number>): Float64Array {
  const numBins2D = binProfiles.length;
  if (numBins2D === 0) return new Float64Array(0);
  const nBins = binProfiles[0].length;
  const out = new Float64Array(nBins);
  for (let b = 0; b < numBins2D; b++) {
    const w = effWeights[b] ?? 0;
    if (w === 0) continue;
    const prof = binProfiles[b];
    for (let p = 0; p < nBins; p++) out[p] += w * prof[p];
  }
  return out;
}

// Streaming Stage 2 folder operating on Stage 1's sliding 1D/2D buffers for Radon, 2D Wiener folding, and 0x slicing
export function createStage2StreamingFolder(stage1WhiteningResult: Stage1WhiteningInput, options: SubEpochFoldingOptions = {}) {
  const s1 = stage1WhiteningResult;
  const sampleRate = Math.max(consts.STAGE2_MIN_SAMPLE_RATE_HZ, options.sampleRate ?? s1.sampleRate ?? consts.DEFAULT_SAMPLE_RATE_HZ);
  const bph = sanitizeWatchBph(options.bph) || consts.DEFAULT_WATCH_BPH;
  const tickPeriodMs = bphToTickPeriodMs(bph) ?? consts.DEFAULT_STAGE2_FALLBACK_TICK_PERIOD_MS;
  const beatsPerCycle = consts.STAGE2_BEATS_PER_CYCLE;
  const cyclePeriodMs = tickPeriodMs * beatsPerCycle;
  const nominalBeatIntervalSec = tickPeriodMs / consts.MS_PER_SEC;
  const cyclePeriodSec = cyclePeriodMs / consts.MS_PER_SEC;

  const combCancellationEnabled = options.combCancellationEnabled ?? consts.DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED;
  const combOpts = resolveCombParams(
    { minHarmonic: options.combMinHarmonic, maxHarmonic: options.combMaxHarmonic, marginSigma: options.combMarginSigma },
    cyclePeriodMs,
  );
  const runComb = (prof: Float64Array, periodMs = cyclePeriodMs) =>
    cancelSubPeriodHarmonicComb(prof, { cyclePeriodMs: periodMs, enabled: true, ...combOpts });

  const s1FftSize = Math.max(consts.STAGE2_MIN_S1_FFT_SIZE, s1.fftSize ?? consts.STAGE2_DEFAULT_S1_FFT_SIZE);
  const s1HopSize = Math.max(1, s1.hopSize ?? round(sampleRate / Math.max(1, s1.frameRateHz || consts.DEFAULT_STAGE2_FOLD_RATE_HZ)));
  const halfS1Fft = (s1FftSize - 1) * 0.5;
  const env = s1.frameEnvelope;
  const localFrames = env.length;
  const baseFrameIndex = Math.max(0, floor(s1.baseFrameIndex ?? 0));
  const totalFrames = Math.max(baseFrameIndex + localFrames, floor(s1.totalFrames ?? baseFrameIndex + localFrames));
  const envDurationSec = totalFrames * (s1HopSize / sampleRate);

  const numPhaseBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, round(cyclePeriodSec * consts.DEFAULT_STAGE2_FOLD_RATE_HZ));
  const numBeatsTotal = Math.max(1, floor(envDurationSec / nominalBeatIntervalSec));
  const numCyclesTotal = Math.max(1, floor(envDurationSec / cyclePeriodSec));
  const bootstrapBeats = clamp(
    round(options.bootstrapBeats ?? consts.DEFAULT_RADON_BOOTSTRAP_BEATS),
    consts.STAGE2_MIN_BOOTSTRAP_BEATS,
    consts.STAGE2_MAX_BOOTSTRAP_BEATS,
  );
  const bootstrapCycles = Math.max(2, Math.ceil(bootstrapBeats / beatsPerCycle));
  const pickerConfig = resolveTwoPeakPickerConfig(options);

  const timeToFrame = (t: number, base: number) => (t * sampleRate - halfS1Fft) / s1HopSize - base;

  const sampleClippedCycles = (
    startCycle: number,
    endCycle: number,
    centerCycle: number,
    beatPeriodSec: number,
    nBins: number,
    stationaryComb: HarmonicCombCancellationResult | null = null,
  ): Float64Array[] => {
    const kCycles = Math.max(1, endCycle - startCycle + 1);
    // Sample across actual watch cycle (2 * beatPeriodSec) so cycle wrap stays seamless at high drift
    const actCycleSec = beatsPerCycle * beatPeriodSec;
    const actBinStepSec = actCycleSec / nBins;
    const centerTimeBase = centerCycle * cyclePeriodSec;
    const combEnv = stationaryComb?.combEnvelope ?? null;

    const rows = Array.from({ length: kCycles }, (_, r) => {
      const cyc = startCycle + r;
      const rowOriginSec = centerTimeBase + (cyc - centerCycle) * actCycleSec;
      const cycTimeBase = cyc * cyclePeriodSec;
      const sampled = Float64Array.from({ length: nBins }, (_, p) => {
        const pos = timeToFrame(rowOriginSec + p * actBinStepSec, baseFrameIndex);
        return pos >= 0 && pos <= localFrames - 1 ? sampleCatmullRom(env, pos) : 0;
      });
      const cycMed = median(sampled) ?? 0;
      for (let p = 0; p < nBins; p++) {
        let ex = sampled[p] - cycMed;
        if (combEnv && combEnv.length > 0 && ex > 0) {
          const cUp = sampleLinearCircular(combEnv, ((rowOriginSec + p * actBinStepSec - cycTimeBase) / cyclePeriodSec) * combEnv.length);
          if (cUp > 0) ex = Math.max(0, ex - cUp);
        }
        sampled[p] = ex;
      }
      return sampled;
    });

    clipCycleRows(rows);
    return rows;
  };

  const foldCycleWindow = (
    request: Stage2CycleWindowFoldRequest,
    precomputedComb?: HarmonicCombCancellationResult | null,
  ): Stage2CycleWindowFoldInternalResult => {
    const nBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, request.numCycleBins ?? numPhaseBins);
    const start = Math.max(0, request.startCycle);
    const end = Math.min(numCyclesTotal - 1, Math.max(start, request.endCycle));
    const activeBeatPeriodSec =
      request.beatPeriodSec !== undefined && Number.isFinite(request.beatPeriodSec) ? request.beatPeriodSec : nominalBeatIntervalSec;
    const isZeroSlope = Math.abs(activeBeatPeriodSec - nominalBeatIntervalSec) <= consts.EPS_TIME_SEC;

    let activeComb: HarmonicCombCancellationResult | null = precomputedComb ?? null;
    if (combCancellationEnabled && precomputedComb === undefined) {
      const combRes = runComb(foldRows(sampleClippedCycles(start, end, request.centerCycle, nominalBeatIntervalSec, nBins), nBins));
      if (isZeroSlope) {
        return {
          profile: combRes.profile,
          profMed: combRes.profMed,
          profSigma: combRes.profSigma,
          cancelledHarmonics: combRes.cancelledHarmonics,
          combSuppressionDb: combRes.combSuppressionDb,
        };
      }
      activeComb = combRes.cancelledHarmonics.length > 0 ? combRes : null;
    }

    const rawProfile = foldRows(sampleClippedCycles(start, end, request.centerCycle, activeBeatPeriodSec, nBins, activeComb), nBins);

    // Mop up leaked stationary comb residuals and catch drifting combs that refocus along watch drift slope
    if (combCancellationEnabled) {
      const mopped = activeComb ? cancelKnownCombHarmonics(rawProfile, activeComb.cancelledHarmonics, combOpts.marginSigma) : rawProfile;
      const postComb = runComb(mopped, beatsPerCycle * activeBeatPeriodSec * consts.MS_PER_SEC);
      return {
        profile: postComb.profile,
        profMed: postComb.profMed,
        profSigma: activeComb ? Math.max(postComb.profSigma, activeComb.profSigma) : postComb.profSigma,
        cancelledHarmonics: activeComb
          ? [...new Set([...activeComb.cancelledHarmonics, ...postComb.cancelledHarmonics])]
          : postComb.cancelledHarmonics,
        combSuppressionDb: Math.max(activeComb?.combSuppressionDb ?? 0, postComb.combSuppressionDb),
      };
    }

    const { med: profMed, sigma: profSigma } = computeMedianAndMadSigma(rawProfile, new Float64Array(nBins));
    return { profile: rawProfile, profMed, profSigma, cancelledHarmonics: [], combSuppressionDb: 0 };
  };

  // Shared-harmonic 2D block fold: unbiased per-bin comb removal, trimmed stacking, and Wiener collapse
  const foldCycleWindow2D = (
    request: Stage2CycleWindowFoldRequest,
    fold2DOptions: { frozenEffWeights?: Float64Array | null } = {},
  ): Stage2Fold2DResult => {
    const pass2D = s1.passband2D;
    const nBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, request.numCycleBins ?? numPhaseBins);
    const start = Math.max(0, request.startCycle);
    const end = Math.min(numCyclesTotal - 1, Math.max(start, request.endCycle));
    const activeBeatPeriodSec =
      request.beatPeriodSec !== undefined && Number.isFinite(request.beatPeriodSec) ? request.beatPeriodSec : nominalBeatIntervalSec;
    const fallbackTo1D = (): Stage2Fold2DResult => ({
      ...foldCycleWindow(request),
      binProfiles: [],
      wienerWeights: new Float64Array(0),
      used2D: false,
    });

    if (!pass2D || pass2D.numFrames < 4 || pass2D.numBins <= 0) return fallbackTo1D();

    const kCycles = Math.max(1, end - start + 1);
    const actCycleSec = beatsPerCycle * activeBeatPeriodSec;
    const centerTimeBase = request.centerCycle * cyclePeriodSec;
    const { baseFrameIndex: base2D, numFrames: numFrames2D, numBins: numBins2D, data: data2D } = pass2D;

    // Fall back to 1D if the rolling 2D ring already compacted past the earliest required frame
    const earliestT = Math.min(start * cyclePeriodSec, centerTimeBase + (start - request.centerCycle) * actCycleSec);
    if (base2D > 0 && timeToFrame(earliestT, base2D) < -2) return fallbackTo1D();

    // Precompute 4-tap Catmull-Rom stencil (2 arrays) once and reuse across all frequency bins
    const buildStencil = (beatPerSec: number) => {
      const rowCycleSec = beatsPerCycle * beatPerSec;
      const rowBinStepSec = rowCycleSec / nBins;
      const totalPts = kCycles * nBins;
      const i1Arr = new Int32Array(totalPts);
      const wArr = new Float64Array(totalPts * 4);

      let minF = numFrames2D;
      let maxF = -1;
      for (let r = 0; r < kCycles; r++) {
        const rowOriginSec = centerTimeBase + (start + r - request.centerCycle) * rowCycleSec;
        const rowBase = r * nBins;
        for (let p = 0; p < nBins; p++) {
          const idx = rowBase + p;
          const pos = timeToFrame(rowOriginSec + p * rowBinStepSec, base2D);
          if (pos < 0 || pos > numFrames2D - 1) {
            i1Arr[idx] = -1;
            continue;
          }
          const i1 = floor(pos);
          const f = pos - i1;
          const f2 = f * f;
          const f3 = f2 * f;
          if (i1 - 1 < minF) minF = Math.max(0, i1 - 1);
          if (i1 + 2 > maxF) maxF = Math.min(numFrames2D - 1, i1 + 2);
          i1Arr[idx] = i1;
          const wb = idx * 4;
          wArr[wb] = 0.5 * (-f + 2 * f2 - f3);
          wArr[wb + 1] = 0.5 * (2 - 5 * f2 + 3 * f3);
          wArr[wb + 2] = 0.5 * (f + 4 * f2 - 3 * f3);
          wArr[wb + 3] = 0.5 * (-f2 + f3);
        }
      }
      return { i1Arr, wArr, minF, maxF, rowCycleSec, rowBinStepSec };
    };

    const sampleRowsWithStencil = (
      src: ArrayLike<number>,
      stride: number,
      srcOffset: number,
      stencil: ReturnType<typeof buildStencil>,
      combMedian?: Float64Array | null,
      clip = true,
    ): Float64Array[] => {
      const { i1Arr, wArr, rowCycleSec, rowBinStepSec } = stencil;
      const lastF = numFrames2D - 1;
      const statStep = (rowBinStepSec / cyclePeriodSec) * nBins;
      const rows: Float64Array[] = new Array(kCycles);

      for (let r = 0; r < kCycles; r++) {
        const rowBase = r * nBins;
        const sampled = new Float64Array(nBins);
        for (let p = 0; p < nBins; p++) {
          const idx = rowBase + p;
          const i1 = i1Arr[idx];
          if (i1 < 0) continue;
          const i0 = i1 > 0 ? i1 - 1 : 0;
          const i2 = i1 < lastF ? i1 + 1 : lastF;
          const i3 = i1 + 2 <= lastF ? i1 + 2 : lastF;
          const wb = idx * 4;
          const v =
            wArr[wb] * src[i0 * stride + srcOffset] +
            wArr[wb + 1] * src[i1 * stride + srcOffset] +
            wArr[wb + 2] * src[i2 * stride + srcOffset] +
            wArr[wb + 3] * src[i3 * stride + srcOffset];
          sampled[p] = v > 0 ? v : 0;
        }
        const cycMed = median(sampled) ?? 0;
        const cyc = start + r;
        const statOrigin = ((centerTimeBase + (cyc - request.centerCycle) * rowCycleSec - cyc * cyclePeriodSec) / cyclePeriodSec) * nBins;
        for (let p = 0; p < nBins; p++) {
          let ex = sampled[p] - cycMed;
          if (combMedian) ex -= sampleLinearCircular(combMedian, statOrigin + p * statStep);
          sampled[p] = ex;
        }
        rows[r] = sampled;
      }

      if (clip) clipCycleRows(rows);
      return rows;
    };

    const foldBroadband = (stencil: ReturnType<typeof buildStencil>): Float64Array | null => {
      if (stencil.maxF < stencil.minF) return null;
      const spanF = stencil.maxF - stencil.minF + 1;
      const bbFrame = new Float64Array(spanF);
      for (let f = 0; f < spanF; f++) {
        const off = (stencil.minF + f) * numBins2D;
        bbFrame[f] = mean(data2D.subarray(off, off + numBins2D)) ?? 0;
      }
      return foldRows(sampleRowsWithStencil(bbFrame, 1, -stencil.minF, stencil, null, false), nBins);
    };

    const isZeroSlope = Math.abs(activeBeatPeriodSec - nominalBeatIntervalSec) <= consts.EPS_TIME_SEC;
    let preHarms: number[] = [];
    let preSuppDb = 0;
    let zeroStencil: ReturnType<typeof buildStencil> | null = null;
    const activeStencil = isZeroSlope ? null : buildStencil(activeBeatPeriodSec);

    // Pre-subtract 0-ppm stationary combs only if strictly sharper (>5%) at 0 ppm than de-sloped
    if (combCancellationEnabled && !isZeroSlope && activeStencil) {
      zeroStencil = buildStencil(nominalBeatIntervalSec);
      const zeroBbFold = foldBroadband(zeroStencil);
      if (zeroBbFold) {
        const preComb = runComb(zeroBbFold);
        if (preComb.cancelledHarmonics.length > 0) {
          const deSlopedBbFold = foldBroadband(activeStencil);
          const deSlopedPeak = deSlopedBbFold ? (max(runComb(deSlopedBbFold, actCycleSec * consts.MS_PER_SEC).combTemplate) ?? 0) : 0;
          if (!deSlopedBbFold || (max(preComb.combTemplate) ?? 0) > deSlopedPeak * 1.05) {
            preHarms = preComb.cancelledHarmonics;
            preSuppDb = preComb.combSuppressionDb;
          }
        }
      }
    }

    // Per-bin unbiased pre-fold subtraction + de-sloped 10%-trimmed fold
    const foldStencil = activeStencil ?? zeroStencil ?? buildStencil(activeBeatPeriodSec);
    const binProfiles: Float64Array[] = new Array(numBins2D);
    for (let b = 0; b < numBins2D; b++) {
      const cMedPre =
        preHarms.length > 0 && zeroStencil
          ? extractCombMedianForHarmonics(foldRows(sampleRowsWithStencil(data2D, numBins2D, b, zeroStencil), nBins), preHarms)
          : null;
      binProfiles[b] = foldRows(sampleRowsWithStencil(data2D, numBins2D, b, foldStencil, cMedPre), nBins, consts.STAGE2_2D_TRIM_FRACTION);
    }

    // Post-fold harmonic discovery once on broadband sum -> per-bin unbiased `-cMed` mop-up
    let cancelledHarmonics = [...preHarms];
    let combSuppressionDb = preSuppDb;
    if (combCancellationEnabled) {
      const postBb = collapse2DWithWeights(binProfiles, new Float64Array(numBins2D).fill(1 / numBins2D));
      const postComb = runComb(postBb, actCycleSec * consts.MS_PER_SEC);
      cancelledHarmonics = [...new Set([...preHarms, ...postComb.cancelledHarmonics])];
      if (cancelledHarmonics.length > 0) {
        for (let b = 0; b < numBins2D; b++) binProfiles[b] = subtractUnbiasedCombForHarmonics(binProfiles[b], cancelledHarmonics);
      }
      combSuppressionDb = Math.max(preSuppDb, postComb.combSuppressionDb);
    }

    const supplied = fold2DOptions.frozenEffWeights;
    const wienerWeights = supplied && supplied.length === numBins2D ? supplied : new Float64Array(numBins2D).fill(1 / numBins2D);
    const profile = collapse2DWithWeights(binProfiles, wienerWeights);
    const { med: profMed, sigma: profSigma } = computeMedianAndMadSigma(profile, new Float64Array(nBins));

    return { profile, profMed, profSigma, cancelledHarmonics, combSuppressionDb, binProfiles, wienerWeights, used2D: true };
  };

  // Single-cycle 0x profile for visual-only matched-filter dots (cancels confirmed comb harmonics)
  const extractUnfoldedCycleProfile = (
    cycleIndex: number,
    extractOptions: { combHarmonics?: readonly number[]; numCycleBins?: number } = {},
  ): Float64Array => {
    const nBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, extractOptions.numCycleBins ?? numPhaseBins);
    const binStepSec = cyclePeriodSec / nBins;
    const cycTimeBase = cycleIndex * cyclePeriodSec;
    const sampled = Float64Array.from({ length: nBins }, (_, p) => {
      const pos = timeToFrame(cycTimeBase + p * binStepSec, baseFrameIndex);
      return pos >= 0 && pos <= localFrames - 1 ? sampleCatmullRom(env, pos) : 0;
    });
    const cycMed = median(sampled) ?? 0;
    for (let p = 0; p < nBins; p++) sampled[p] -= cycMed;

    const activeHarmonics = combCancellationEnabled ? (extractOptions.combHarmonics ?? []) : [];
    const cleaned = activeHarmonics.length > 0 ? cancelKnownCombHarmonics(sampled, activeHarmonics, combOpts.marginSigma) : sampled;
    return cleaned.map((v) => (v > 0 ? v : 0));
  };

  const binsPerSecToRateSPerDay = (slopeBinsPerSec: number) =>
    -slopeBinsPerSec * (cyclePeriodMs / (consts.MS_PER_SEC * Math.max(1, numPhaseBins))) * consts.SECONDS_PER_DAY;
  const coarseStepPhysBins = (consts.STAGE2_RADON_COARSE_STEP_MS / cyclePeriodMs) * numPhaseBins;
  const evFloor = (trials: number) => {
    const z = Math.sqrt(2 * Math.log(Math.max(consts.STAGE2_EV_MIN_TRIALS, trials)));
    return { z, db: toSnrDb(z, 1) };
  };

  const executeRadonOnCycleChunk = (chunkStartCycle: number, chunkEndCycle: number): Stage2RadonChunkEvaluation => {
    const c0 = clamp(chunkStartCycle, 0, Math.max(0, numCyclesTotal - 1));
    const c1 = clamp(chunkEndCycle, c0, Math.max(0, numCyclesTotal - 1));
    const chunkCycleCount = Math.max(1, c1 - c0 + 1);
    const centerCycle = 0.5 * (c0 + c1);
    const chunkRefCenterTimeSec = (centerCycle * cyclePeriodMs) / consts.MS_PER_SEC;

    let chunkDriftBinsPerSec = 0;
    let chunkRadonActive = false;
    let chunkRadonRateSPerDay = 0;
    let preSweepComb: HarmonicCombCancellationResult | null | undefined = undefined;
    let effectiveVelTrials = 1;

    if (chunkCycleCount >= 2) {
      const cycleRows = sampleClippedCycles(c0, c1, centerCycle, nominalBeatIntervalSec, numPhaseBins);
      if (combCancellationEnabled) {
        const combRes = runComb(foldRows(cycleRows, numPhaseBins));
        preSweepComb = combRes.cancelledHarmonics.length > 0 ? combRes : null;
      }

      const cycleProfiles = cycleRows.map((row) =>
        row.map((v, p) => (v <= 0 ? 0 : preSweepComb ? Math.max(0, v - preSweepComb.combEnvelope[p]) : v)),
      );

      const fullSpanSec = Math.max(consts.STAGE2_RADON_MIN_SPAN_SEC, (chunkCycleCount - 1) * cyclePeriodSec);
      const maxPhysBinsPerSec = (consts.STAGE2_RADON_MAX_DRIFT_MS_PER_SEC / cyclePeriodMs) * numPhaseBins;
      const stftWidthBins = Math.max(1, ((s1.windowDurationMs ?? consts.DEFAULT_STAGE1_WINDOW_DURATION_MS) / cyclePeriodMs) * numPhaseBins);
      effectiveVelTrials = Math.max(1, (2 * maxPhysBinsPerSec * fullSpanSec) / stftWidthBins);
      const coarseSteps = clamp(
        round((2 * maxPhysBinsPerSec * fullSpanSec) / Math.max(consts.STAGE2_RADON_MIN_COARSE_STEP_BINS, coarseStepPhysBins)) | 1,
        consts.STAGE2_RADON_COARSE_STEPS_MIN,
        consts.STAGE2_RADON_COARSE_STEPS_MAX,
      );
      const stackScratch = new Float64Array(numPhaseBins);

      const scoreVelocity = (candSlope: number): number => {
        stackScratch.fill(0);
        for (let r = 0; r < chunkCycleCount; r++) {
          const baseShift = wrapMod(candSlope * (c0 + r - centerCycle) * cyclePeriodSec, numPhaseBins);
          const i0 = floor(baseShift);
          const w1 = baseShift - i0;
          const w0 = 1 - w1;
          const rProf = cycleProfiles[r];
          for (let p = 0, idx = i0; p < numPhaseBins; p++) {
            const nextIdx = idx + 1 === numPhaseBins ? 0 : idx + 1;
            stackScratch[p] += w0 * rProf[idx] + w1 * rProf[nextIdx];
            idx = nextIdx;
          }
        }
        let sumSq = 0;
        for (let p = 0; p < numPhaseBins; p++) sumSq += stackScratch[p] * stackScratch[p];
        return sumSq;
      };

      const sweepGrid = (minSlope: number, maxSlope: number, steps: number) => {
        const stepDelta = (maxSlope - minSlope) / Math.max(1, steps - 1);
        const scores = Float64Array.from({ length: steps }, (_, i) => scoreVelocity(minSlope + i * stepDelta));
        const bestIdx = findPeakBin(scores).bin;
        return { scores, bestIdx, stepDelta, bestSlope: minSlope + bestIdx * stepDelta };
      };

      const coarse = sweepGrid(-maxPhysBinsPerSec, maxPhysBinsPerSec, coarseSteps);
      const fineMin = Math.max(-maxPhysBinsPerSec, coarse.bestSlope - 2 * coarse.stepDelta);
      const fineMax = Math.min(maxPhysBinsPerSec, coarse.bestSlope + 2 * coarse.stepDelta);
      const fine = sweepGrid(fineMin, fineMax, consts.STAGE2_RADON_FINE_STEPS);
      const exactFineIdx = refineParabolicPeakIndex(fine.scores, fine.bestIdx, false).exactIndex;
      chunkDriftBinsPerSec = clamp(fineMin + exactFineIdx * fine.stepDelta, -maxPhysBinsPerSec, maxPhysBinsPerSec);
      chunkRadonRateSPerDay = roundTo(binsPerSecToRateSPerDay(chunkDriftBinsPerSec), 2);
      chunkRadonActive = true;
    }

    const bootBeatPeriodSec = chunkRadonActive
      ? nominalBeatIntervalSec * (1 - chunkRadonRateSPerDay / consts.SECONDS_PER_DAY)
      : nominalBeatIntervalSec;
    const folded = foldCycleWindow(
      { startCycle: c0, endCycle: c1, centerCycle, beatPeriodSec: bootBeatPeriodSec, numCycleBins: numPhaseBins },
      preSweepComb,
    );

    const chunkMasterProfile = folded.profile.map((v) => Math.max(0, v - folded.profMed));
    const chunkMasterSigma = Math.max(consts.EPS_NOISE_FLOOR, folded.profSigma);
    const bootCycleMs = beatsPerCycle * bootBeatPeriodSec * consts.MS_PER_SEC;
    const masterEval = evaluateTwoPeakConcentration(chunkMasterProfile, 0, chunkMasterSigma, bootCycleMs, {
      ...pickerConfig,
      expectedBeatPeriodMs: bootBeatPeriodSec * consts.MS_PER_SEC,
    });

    // Extreme-value look-elsewhere null rejection across N phase bins x Radon velocity trials
    const evPrimary = evFloor(numPhaseBins * effectiveVelTrials);
    const secSearchBins = Math.max(
      consts.STAGE2_EV_MIN_SECONDARY_SEARCH_BINS,
      round(((2 * pickerConfig.maxBeatErrorMs) / cyclePeriodMs) * numPhaseBins),
    );
    const evSecondary = evFloor(secSearchBins * effectiveVelTrials);
    const chunkHasEpochLock =
      masterEval.passed &&
      masterEval.primarySnrDb > evPrimary.db &&
      masterEval.secondarySnrDb > evSecondary.db &&
      masterEval.twoPeakExcessEnergy > 2 * evPrimary.z * chunkMasterSigma;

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
      chunkCancelledHarmonics: folded.cancelledHarmonics,
      chunkCombSuppressionDb: folded.combSuppressionDb,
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
    tickPeriodMs,
    cyclePeriodMs,
    numBeatsTotal,
    numCyclesTotal,
    bootstrapCycles,
    foldCycleWindow,
    foldCycleWindow2D,
    extractUnfoldedCycleProfile,
    executeRadonOnCycleChunk,
    toBootstrapFoldInput,
  };
}

// Slices unit-L2 Even/Odd matched-filter templates and Kalman origin coordinates from a Stage 2 fold
export function extractTemplatesDirectlyFromStage2Fold(foldedSub: Stage2BootstrapFoldInput) {
  const cyclePeriodSec = foldedSub.cyclePeriodMs / consts.MS_PER_SEC;
  const bootProfile = foldedSub.masterFoldedProfile;
  const templateCycleBins = bootProfile.length;
  const hasRadon = Boolean(foldedSub.hasGlobalEpochLock && foldedSub.radonActive);
  const stage2RateSPerDay = hasRadon && Number.isFinite(foldedSub.radonRateSPerDay) ? foldedSub.radonRateSPerDay! : 0;
  const templateBootBeatPeriodSec = cyclePeriodSec * 0.5 * (1 - stage2RateSPerDay / consts.SECONDS_PER_DAY);
  const templateBinStepSec = (consts.STAGE2_BEATS_PER_CYCLE * templateBootBeatPeriodSec) / Math.max(1, templateCycleBins);

  const stepMs = consts.MS_PER_SEC / consts.DEFAULT_STAGE2_FOLD_RATE_HZ;
  const numTaps = round((consts.STAGE2_TEMPLATE_MAX_LAG_MS - consts.STAGE2_TEMPLATE_MIN_LAG_MS) / stepMs) + 1;
  const tapOffsets = Float64Array.from(
    { length: numTaps },
    (_, m) => (consts.STAGE2_TEMPLATE_MIN_LAG_MS + m * stepMs) / consts.MS_PER_SEC / templateBinStepSec,
  );
  const bootFloor = median(bootProfile) ?? 0;
  const buildTemplate = (centerBin: number) => {
    const raw = tapOffsets.map((off) => Math.max(0, sampleLinearCircular(bootProfile, centerBin + off) - bootFloor));
    const floorVal = quantile(raw, consts.STAGE2_TEMPLATE_FLOOR_QUANTILE) ?? 0;
    const shifted = raw.map((v) => Math.max(0, v - floorVal));
    const norm = Math.sqrt(sum(shifted, (v) => v * v));
    return norm > consts.EPS_DENOM ? shifted.map((v) => v / norm) : shifted;
  };

  const candidateOriginTimeSec = (foldedSub.candidateStartCycle ?? 0) * cyclePeriodSec;
  const stage2ShiftAtOriginSec = hasRadon
    ? (((foldedSub.driftBinsPerSec ?? 0) * (candidateOriginTimeSec - (foldedSub.refCenterTimeSec ?? 0))) / Math.max(1, templateCycleBins)) *
      cyclePeriodSec
    : 0;

  return {
    evenTemplate: buildTemplate(foldedSub.evenBinFloat),
    oddTemplate: buildTemplate(foldedSub.oddBinFloat),
    offsetBins: Int32Array.from(tapOffsets, round),
    templateCycleBins,
    templateParityShiftSec: foldedSub.parityShiftSec,
    // Keep un-wrapped so a drifting beat near cycle boundary stays on its physical cycle
    templatePhaseAtOriginSec: candidateOriginTimeSec + foldedSub.evenBinFloat * templateBinStepSec + stage2ShiftAtOriginSec,
    templateBootBeatPeriodSec,
  };
}
