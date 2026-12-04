import * as consts from '../consts';
import {
  clamp,
  computeArrayMedian,
  computeMadSigma,
  computeMedianAndMadSigma,
  findPeakBin,
  sampleCatmullRom,
  sampleLinearCircular,
  toSnrDb,
} from '../sharedMath';
import type { HarmonicCombCancellationOptions, HarmonicCombCancellationResult, HarmonicCombParams, StationaryCombModel } from '../types';

const floor = Math.floor;
const round = Math.round;

// Internal comb algorithm geometry & detection constants
const MIN_CYCLE_PERIOD_MS = 50;
const MIN_SUBPERIOD_BINS = 6;
// Calibrated to N(0,1): q20 - q05 = 0.803 sigma; lower-25% slice MAD*1.4826 = 0.483 sigma.
const LOWER_TAIL_Q20_Q05_SIGMA = 0.803;
const LOWER_TAIL_Q25_MAD_SIGMA = 0.483;
const MAD_INFLATION_RATIO = 1.8;
const FINITE_TEETH_Z_SCALE = 4.5;
const OCCUPANCY_QUANTILE = 0.35;
const OCCUPANCY_MIN_PEAK_RATIO = 0.25;
const OCCUPANCY_MIN_SIGMA = 2.0;
// Require a sub-phase bin to sit >= 1.5 sigma above baseline before building a subtraction
// ceiling; 0.5 sigma lets random noise wiggles in empty comb valleys open the gate and let a
// colliding secondary comb's max tooth punch holes in unrelated watch beats.
const ACTIVE_TOOTH_FLOOR_SIGMA = 1.5;
const SECONDARY_PASS_SCORE_RATIO = 0.15;
// Lighter confirmation threshold when cancelling harmonics already discovered by folded Stage 2.
const KNOWN_HARMONIC_MIN_Z = 2.0;

interface CombHarmonicCandidate {
  m: number;
  Lm: number;
  Um: number;
  cm: Float64Array;
  um: Float64Array;
  toothSigma: Float64Array;
  baseCm: number;
  sigmaCm: number;
  peakU: number;
  qOccAtPeak: number;
  score: number;
}

export function resolveCombParams(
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

/**
 * Estimates baseline floor and noise sigma.
 *
 * Uses global median/MAD normally, falling back to the lower tail (q05..q20 and lower-25% MAD)
 * whenever global MAD exceeds 1.8x the lower-tail sigma. Staying inside q05..q20 (rather than q25)
 * is necessary for two cases:
 *  1. Wide/dual-pulse combs (>45% duty cycle) push global median/MAD onto the comb teeth.
 *  2. Pre-fold stationary comb subtraction clamps ~30-45% of bins to exact 0 while untouched
 *     valleys stay negative, inflating global MAD by ~1.7-2.1x and pulling q25 up toward the
 *     clamped-zero shelf; without this rescue, post-fold comb cancellation misses leaked teeth.
 */
function estimateQuietFloor(arr: Float64Array, devsScratch?: Float64Array): { floor: number; sigma: number } {
  const { med, sigma } = computeMedianAndMadSigma(arr, devsScratch);
  const n = arr.length;
  if (n < 16) return { floor: med, sigma };

  const sorted = Float64Array.from(arr).sort();
  const q05 = sorted[floor(0.05 * n)] ?? 0;
  const q15 = sorted[floor(0.15 * n)] ?? 0;
  const q20 = sorted[floor(0.2 * n)] ?? 0;
  const lowerSlice = sorted.subarray(0, Math.max(4, floor(0.25 * n)));
  const lowerMad = computeMadSigma(lowerSlice, computeArrayMedian(lowerSlice));
  const lowerSigma = Math.max(consts.EPS_SIGMA, (q20 - q05) / LOWER_TAIL_Q20_Q05_SIGMA, lowerMad / LOWER_TAIL_Q25_MAD_SIGMA);

  if (sigma > MAD_INFLATION_RATIO * lowerSigma) {
    return { floor: q15, sigma: lowerSigma };
  }
  return { floor: med, sigma };
}

function foldHarmonicOrderStats(
  m: number,
  excess: Float64Array,
  teethScratch: Float64Array,
  devsScratch: Float64Array,
): CombHarmonicCandidate | null {
  const nBins = excess.length;
  const Lm = nBins / m;
  if (Lm < MIN_SUBPERIOD_BINS) return null;

  const Um = Math.max(MIN_SUBPERIOD_BINS, round(Lm));
  // Drop the top 2 teeth (or 1 for m=3) so Tick + Tock never enter the comb estimate.
  const dropWatchPeaks = m === 3 ? 1 : 2;
  const effKeep = Math.max(2, m - dropWatchPeaks);
  const qOccIdx = floor(OCCUPANCY_QUANTILE * effKeep);

  const cm = new Float64Array(Um);
  const um = new Float64Array(Um);
  const qOcc = new Float64Array(Um);
  const toothSigma = new Float64Array(Um);

  for (let u = 0; u < Um; u++) {
    const p0 = (u / Um) * Lm;
    for (let j = 0; j < m; j++) {
      teethScratch[j] = sampleCatmullRom(excess, p0 + j * Lm, true, true);
    }
    const kept = teethScratch.subarray(0, m).sort().subarray(0, effKeep);
    const medVal = computeArrayMedian(kept);
    cm[u] = medVal;
    um[u] = kept[effKeep - 1];
    qOcc[u] = kept[qOccIdx];
    toothSigma[u] = computeMadSigma(kept, medVal, devsScratch);
  }

  const { floor: baseCm, sigma: sigmaCm } = estimateQuietFloor(cm);
  const peakU = findPeakBin(cm, 0).bin;
  const score = Math.max(0, cm[peakU] - baseCm);

  return { m, Lm, Um, cm, um, toothSigma, baseCm, sigmaCm, peakU, qOccAtPeak: qOcc[peakU], score };
}

function evaluateHarmonic(
  m: number,
  excess: Float64Array,
  profSigma: number,
  minScoreFloor: number,
  teethScratch: Float64Array,
  devsScratch: Float64Array,
): CombHarmonicCandidate | null {
  const cand = foldHarmonicOrderStats(m, excess, teethScratch, devsScratch);
  if (!cand) return null;

  const effKeep = Math.max(2, m - (m === 3 ? 1 : 2));
  const minZ = consts.DETECTION_GATE_SIGMA + FINITE_TEETH_Z_SCALE / Math.sqrt(effKeep);
  const thresh = Math.max(minZ * cand.sigmaCm, minZ * profSigma, minScoreFloor);
  if (cand.score < thresh) return null;

  // Occupancy gate: rejects 50%-empty fake 2m doubled harmonics on odd combs.
  const qOccExcess = Math.max(0, cand.qOccAtPeak - cand.baseCm);
  if (qOccExcess < Math.max(OCCUPANCY_MIN_PEAK_RATIO * cand.score, OCCUPANCY_MIN_SIGMA * profSigma)) {
    return null;
  }

  return cand;
}

function subtractCandidateEnvelope(
  profile: Float64Array,
  cand: CombHarmonicCandidate,
  curMed: number,
  curSigma: number,
  marginSigma: number,
  combTemplate?: Float64Array,
  combEnvelope?: Float64Array,
): boolean {
  const { Lm, Um, cm, um, toothSigma, baseCm, sigmaCm } = cand;
  const floorGate = baseCm + ACTIVE_TOOTH_FLOOR_SIGMA * Math.max(sigmaCm, curSigma);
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
  let modified = false;
  for (let p = 0; p < nBins; p++) {
    const uCoord = (p * Um) / Lm;
    const cUp = sampleLinearCircular(cUpSub, uCoord);
    if (combTemplate) combTemplate[p] += sampleLinearCircular(cMedSub, uCoord);
    if (combEnvelope) combEnvelope[p] += cUp;

    const prevVal = profile[p];
    if (cUp > 0 && prevVal > curMed) {
      const nextVal = curMed + Math.max(0, prevVal - curMed - cUp);
      if (nextVal < prevVal) {
        profile[p] = nextVal;
        modified = true;
      }
    }
  }
  return modified;
}

/**
 * Order-statistic sub-period harmonic comb filter.
 *
 * Sub-folds a 2*T0 cycle profile at P_m = 2*T0 / m (m >= 3), drops the top 2 teeth per
 * sub-phase so Tick and Tock remain untouched, picks the strongest periodic comb by total
 * energy (m * peakExcess), and subtracts its conservative upper envelope.
 */
export function cancelSubPeriodHarmonicComb(
  inputProfile: ArrayLike<number>,
  options: HarmonicCombCancellationOptions,
): HarmonicCombCancellationResult {
  const nBins = inputProfile.length;
  const profile = Float64Array.from(inputProfile);
  const combTemplate = new Float64Array(nBins);
  const combEnvelope = new Float64Array(nBins);

  if (nBins < consts.STAGE2_MIN_PROFILE_BINS) {
    return {
      profile,
      combTemplate,
      combEnvelope,
      profMed: 0,
      profSigma: consts.EPS_SIGMA,
      cancelledHarmonics: [],
      combSuppressionDb: 0,
    };
  }

  const enabled = options.enabled ?? consts.DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED;
  const cyclePeriodMs = Math.max(MIN_CYCLE_PERIOD_MS, options.cyclePeriodMs || consts.DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS);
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
      combEnvelope,
      profMed: initStats.med,
      profSigma: initStats.sigma,
      cancelledHarmonics: [],
      combSuppressionDb: 0,
    };
  }

  const teethScratch = new Float64Array(maxHarmonic + 2);
  const sampleDevsScratch = new Float64Array(maxHarmonic + 2);
  const excess = new Float64Array(nBins);
  const cancelledHarmonics: number[] = [];
  let firstPassPeakScore = 0;
  let initFloorSigma = initStats.sigma;

  for (let pass = 0; pass < maxPasses; pass++) {
    const { floor: curMed, sigma: curSigma } = estimateQuietFloor(profile, devsScratch);
    if (pass === 0) initFloorSigma = curSigma;

    let maxExcess = 0;
    for (let p = 0; p < nBins; p++) {
      const ex = Math.max(0, profile[p] - curMed);
      excess[p] = ex;
      if (ex > maxExcess) maxExcess = ex;
    }
    if (maxExcess <= consts.DETECTION_GATE_SIGMA * curSigma) break;

    const minScoreFloor = pass > 0 ? SECONDARY_PASS_SCORE_RATIO * firstPassPeakScore : 0;
    let chosen: CombHarmonicCandidate | null = null;
    let bestEnergy = 0;
    let passMaxScore = 0;

    for (let m = minHarmonic; m <= maxHarmonic; m++) {
      if (cancelledHarmonics.includes(m)) continue;
      const cand = evaluateHarmonic(m, excess, curSigma, minScoreFloor, teethScratch, sampleDevsScratch);
      if (!cand) continue;
      if (cand.score > passMaxScore) passMaxScore = cand.score;
      const energy = cand.m * cand.score;
      if (!chosen || energy > bestEnergy) {
        chosen = cand;
        bestEnergy = energy;
      }
    }

    if (!chosen) break;
    if (pass === 0) firstPassPeakScore = passMaxScore;

    if (!subtractCandidateEnvelope(profile, chosen, curMed, curSigma, marginSigma, combTemplate, combEnvelope)) {
      break;
    }
    cancelledHarmonics.push(chosen.m);
  }

  if (cancelledHarmonics.length === 0) {
    return {
      profile,
      combTemplate,
      combEnvelope,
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
    combEnvelope,
    profMed: postStats.med,
    profSigma: finalSigma,
    cancelledHarmonics,
    combSuppressionDb: toSnrDb(findPeakBin(combTemplate, 0).val, finalSigma),
  };
}

/**
 * Cancels previously confirmed comb harmonics directly on a single unclamped 0x cycle.
 *
 * Necessary because subtracting a stale 10-cycle median-folded `StationaryCombModel` from a
 * single 0x cycle fails in two ways:
 *  1. Individual cycles have comb bursts 1.5-2x taller than the 10-cycle folded envelope.
 *  2. Any slight comb/sample-clock drift shifts tooth phase off the frozen envelope within seconds.
 * Leaked 0x comb teeth then get tracked across the search corridor as horizontal lines on the
 * rate plot. Sub-folding only the confirmed harmonic(s) `m` inside that exact 2*T0 cycle captures
 * the cycle's instantaneous tooth phase and height in O(N) time while still dropping the top 2
 * teeth so Tick and Tock stay untouched.
 */
export function cancelKnownCombHarmonics(
  inputProfile: ArrayLike<number>,
  harmonics: readonly number[],
  marginSigma = consts.DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
): Float64Array {
  const nBins = inputProfile.length;
  const profile = Float64Array.from(inputProfile);
  if (nBins < consts.STAGE2_MIN_PROFILE_BINS || harmonics.length === 0) return profile;

  const safeMargin = clamp(marginSigma, consts.STAGE2_COMB_PARAM_BOUNDS.marginSigma.min, consts.STAGE2_COMB_PARAM_BOUNDS.marginSigma.max);
  const maxM = harmonics.reduce((mx, m) => Math.max(mx, round(m)), 0);
  if (maxM < consts.STAGE2_COMB_PARAM_BOUNDS.minHarmonic.min) return profile;

  const devsScratch = new Float64Array(nBins);
  const excess = new Float64Array(nBins);
  const teethScratch = new Float64Array(maxM + 2);
  const sampleDevsScratch = new Float64Array(maxM + 2);

  for (const rawM of harmonics) {
    const m = round(rawM);
    if (m < consts.STAGE2_COMB_PARAM_BOUNDS.minHarmonic.min || m > consts.STAGE2_COMB_PARAM_BOUNDS.maxHarmonicMax) continue;

    const { floor: curMed, sigma: curSigma } = estimateQuietFloor(profile, devsScratch);
    for (let p = 0; p < nBins; p++) {
      excess[p] = Math.max(0, profile[p] - curMed);
    }

    const cand = foldHarmonicOrderStats(m, excess, teethScratch, sampleDevsScratch);
    if (!cand || cand.score < Math.max(KNOWN_HARMONIC_MIN_Z * cand.sigmaCm, KNOWN_HARMONIC_MIN_Z * curSigma)) {
      continue;
    }

    subtractCandidateEnvelope(profile, cand, curMed, curSigma, safeMargin);
  }

  return profile;
}

/**
 * Extracts an unbiased watch-free median comb template (`cMed`, no `marginSigma` and no
 * zero-clamping) for already-discovered harmonics on a single frequency bin's profile.
 *
 * Used by the locked 2D folding path so each STFT bin removes only its own median comb level
 * while preserving zero-mean background fluctuations for trimmed-mean stacking and MMSE Wiener.
 */
export function extractCombMedianForHarmonics(inputProfile: ArrayLike<number>, harmonics: readonly number[]): Float64Array {
  const nBins = inputProfile.length;
  const combTemplate = new Float64Array(nBins);
  if (nBins < consts.STAGE2_MIN_PROFILE_BINS || harmonics.length === 0) return combTemplate;

  const maxM = harmonics.reduce((mx, m) => Math.max(mx, round(m)), 0);
  if (maxM < consts.STAGE2_COMB_PARAM_BOUNDS.minHarmonic.min) return combTemplate;

  const work = Float64Array.from(inputProfile);
  const devsScratch = new Float64Array(nBins);
  const excess = new Float64Array(nBins);
  const teethScratch = new Float64Array(maxM + 2);
  const sampleDevsScratch = new Float64Array(maxM + 2);

  for (const rawM of harmonics) {
    const m = round(rawM);
    if (m < consts.STAGE2_COMB_PARAM_BOUNDS.minHarmonic.min || m > consts.STAGE2_COMB_PARAM_BOUNDS.maxHarmonicMax) continue;
    const Lm = nBins / m;
    if (Lm < MIN_SUBPERIOD_BINS) continue;

    const { floor: curMed, sigma: curSigma } = estimateQuietFloor(work, devsScratch);
    for (let p = 0; p < nBins; p++) {
      excess[p] = Math.max(0, work[p] - curMed);
    }

    // 2x oversampled sub-phase grid + Catmull-Rom reconstruction prevents linear-interpolation
    // chord errors (+/-0.3 on steep 4.0-tall comb flanks) from leaving positive shoulder ridges
    // and negative foot craters during unbiased `-cMed` subtraction.
    const Um = Math.max(MIN_SUBPERIOD_BINS, round(Lm * 2));
    const dropWatchPeaks = m === 3 ? 1 : 2;
    const effKeep = Math.max(2, m - dropWatchPeaks);
    const cm = new Float64Array(Um);
    for (let u = 0; u < Um; u++) {
      const p0 = (u / Um) * Lm;
      for (let j = 0; j < m; j++) {
        teethScratch[j] = sampleCatmullRom(excess, p0 + j * Lm, true, true);
      }
      const kept = teethScratch.subarray(0, m).sort().subarray(0, effKeep);
      cm[u] = computeArrayMedian(kept);
    }

    const { floor: baseCm, sigma: sigmaCm } = estimateQuietFloor(cm);
    const peakU = findPeakBin(cm, 0).bin;
    const score = Math.max(0, cm[peakU] - baseCm);
    if (score < Math.max(KNOWN_HARMONIC_MIN_Z * sigmaCm, KNOWN_HARMONIC_MIN_Z * curSigma)) {
      continue;
    }

    const floorGate = baseCm + ACTIVE_TOOTH_FLOOR_SIGMA * Math.max(sigmaCm, curSigma);
    const cMedSub = new Float64Array(Um);
    for (let u = 0; u < Um; u++) {
      if (cm[u] > floorGate) {
        cMedSub[u] = cm[u] - baseCm;
      }
    }

    for (let p = 0; p < nBins; p++) {
      const cMed = sampleCatmullRom(cMedSub, (p * Um) / Lm, true, true);
      if (cMed > 0) {
        combTemplate[p] += cMed;
        work[p] -= cMed;
      }
    }
  }

  return combTemplate;
}

/**
 * Unbiased per-bin comb subtraction (`profile - cMed`, without zero-clamping) for confirmed
 * harmonics. Preserves zero-mean quiet background noise for accurate MAD and Wiener SNR.
 */
export function subtractUnbiasedCombForHarmonics(inputProfile: ArrayLike<number>, harmonics: readonly number[]): Float64Array {
  const nBins = inputProfile.length;
  const out = Float64Array.from(inputProfile);
  if (nBins < consts.STAGE2_MIN_PROFILE_BINS || harmonics.length === 0) return out;
  const combTemplate = extractCombMedianForHarmonics(out, harmonics);
  for (let p = 0; p < nBins; p++) {
    out[p] -= combTemplate[p];
  }
  return out;
}

/** Extracts a reusable stationary comb model from a comb cancellation pass, or null if none fired. */
export function toStationaryCombModel(combRes: HarmonicCombCancellationResult): StationaryCombModel | null {
  if (combRes.cancelledHarmonics.length === 0) return null;
  return {
    envelope: combRes.combEnvelope,
    profSigma: combRes.profSigma,
    cancelledHarmonics: combRes.cancelledHarmonics,
    combSuppressionDb: combRes.combSuppressionDb,
  };
}

/** Subtracts a stationary comb envelope at a circular fractional phase coordinate. */
export function subtractCombAtBin(excess: number, combEnvelope: Float64Array, binCoord: number): number {
  if (excess <= 0 || combEnvelope.length === 0) return excess;
  const cUp = sampleLinearCircular(combEnvelope, binCoord);
  return cUp > 0 ? Math.max(0, excess - cUp) : excess;
}
