import { max } from 'd3';
import * as consts from '../consts';
import {
  clamp,
  computeMadSigma,
  computeMedianAndMadSigma,
  findPeakBin,
  sampleCatmullRom,
  sampleLinearCircular,
  toSnrDb,
} from '../sharedMath';
import type { HarmonicCombCancellationOptions, HarmonicCombCancellationResult, HarmonicCombParams } from '../types';

const floor = Math.floor;
const round = Math.round;
const medSorted = (a: Float64Array) => {
  const h = a.length >> 1;
  return a.length & 1 ? a[h] : 0.5 * (a[h - 1] + a[h]);
};

const MIN_CYCLE_PERIOD_MS = 50;
const MIN_SUBPERIOD_BINS = 6;
// Calibrated to N(0,1): q20 - q05 = 0.803 sigma; lower-25% slice MAD*1.4826 = 0.483 sigma
const LOWER_TAIL_Q20_Q05_SIGMA = 0.803;
const LOWER_TAIL_Q25_MAD_SIGMA = 0.483;
const MAD_INFLATION_RATIO = 1.8;
const FINITE_TEETH_Z_SCALE = 4.5;
const OCCUPANCY_QUANTILE = 0.35;
const OCCUPANCY_MIN_PEAK_RATIO = 0.25;
const OCCUPANCY_MIN_SIGMA = 2.0;
const ACTIVE_TOOTH_FLOOR_SIGMA = 1.5; // Gates empty-valley noise before building upper comb ceiling
const SECONDARY_PASS_SCORE_RATIO = 0.15;
const KNOWN_HARMONIC_MIN_Z = 2.0;

export function resolveCombParams(
  opts: Partial<HarmonicCombParams>,
  cyclePeriodMs = consts.DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS,
): HarmonicCombParams {
  const b = consts.STAGE2_COMB_PARAM_BOUNDS;
  const minHarmonic = clamp(round(opts.minHarmonic ?? consts.DEFAULT_STAGE2_COMB_MIN_HARMONIC), b.minHarmonic.min, b.minHarmonic.max);
  const maxHarmonic = clamp(round(opts.maxHarmonic ?? consts.deriveCombMaxHarmonic(cyclePeriodMs)), minHarmonic, b.maxHarmonicMax);
  const marginSigma = clamp(opts.marginSigma ?? consts.DEFAULT_STAGE2_COMB_MARGIN_SIGMA, b.marginSigma.min, b.marginSigma.max);
  return { minHarmonic, maxHarmonic, marginSigma };
}

// Falls back to lower-tail quantiles (q05..q20) when wide combs or zero-clamping inflate global MAD > 1.8x
function estimateQuietFloor(arr: Float64Array, devsScratch?: Float64Array): { floor: number; sigma: number } {
  const { med, sigma } = computeMedianAndMadSigma(arr, devsScratch);
  const n = arr.length;
  if (n < 16) return { floor: med, sigma };

  const sorted = Float64Array.from(arr).sort();
  const lowerSlice = sorted.subarray(0, Math.max(4, floor(0.25 * n)));
  const lowerMad = computeMadSigma(lowerSlice, medSorted(lowerSlice));
  const lowerSigma = Math.max(
    consts.EPS_SIGMA,
    ((sorted[floor(0.2 * n)] ?? 0) - (sorted[floor(0.05 * n)] ?? 0)) / LOWER_TAIL_Q20_Q05_SIGMA,
    lowerMad / LOWER_TAIL_Q25_MAD_SIGMA,
  );
  return sigma > MAD_INFLATION_RATIO * lowerSigma ? { floor: sorted[floor(0.15 * n)] ?? 0, sigma: lowerSigma } : { floor: med, sigma };
}

function fillExcess(profile: Float64Array, floorVal: number, out: Float64Array): number {
  let peak = 0;
  for (let p = 0; p < profile.length; p++) {
    const ex = profile[p] > floorVal ? profile[p] - floorVal : 0;
    out[p] = ex;
    if (ex > peak) peak = ex;
  }
  return peak;
}

// Sub-folds excess at P_m = N / m, dropping top 2 teeth (1 for m=3) so Tick and Tock stay untouched
function foldHarmonicOrderStats(m: number, excess: Float64Array, teethScratch: Float64Array, devsScratch?: Float64Array, oversample = 1) {
  const Lm = excess.length / m;
  if (Lm < MIN_SUBPERIOD_BINS) return null;

  const Um = Math.max(MIN_SUBPERIOD_BINS, round(Lm * oversample));
  const effKeep = Math.max(2, m - (m === 3 ? 1 : 2));
  const qOccIdx = floor(OCCUPANCY_QUANTILE * effKeep);
  const cm = new Float64Array(Um);
  const um = devsScratch ? new Float64Array(Um) : null;
  const qOcc = devsScratch ? new Float64Array(Um) : null;
  const toothSigma = devsScratch ? new Float64Array(Um) : null;

  for (let u = 0; u < Um; u++) {
    const p0 = (u / Um) * Lm;
    for (let j = 0; j < m; j++) teethScratch[j] = sampleCatmullRom(excess, p0 + j * Lm, true, true);
    const kept = teethScratch.subarray(0, m).sort().subarray(0, effKeep);
    const medVal = medSorted(kept);
    cm[u] = medVal;
    if (um && qOcc && toothSigma && devsScratch) {
      um[u] = kept[effKeep - 1];
      qOcc[u] = kept[qOccIdx];
      toothSigma[u] = computeMadSigma(kept, medVal, devsScratch);
    }
  }

  const { floor: baseCm, sigma: sigmaCm } = estimateQuietFloor(cm);
  const peakU = findPeakBin(cm, 0).bin;
  const score = Math.max(0, cm[peakU] - baseCm);
  return { m, Lm, Um, effKeep, cm, um, toothSigma, baseCm, sigmaCm, qOccAtPeak: qOcc ? qOcc[peakU] : 0, score };
}

function subtractCandidateEnvelope(
  profile: Float64Array,
  cand: NonNullable<ReturnType<typeof foldHarmonicOrderStats>>,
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
    cMedSub[u] = cMed;
    cUpSub[u] = Math.max(cMed, (um ? um[u] : cm[u]) - baseCm) + marginSigma * Math.max(toothSigma ? toothSigma[u] : 0, sigmaCm);
  }

  let modified = false;
  for (let p = 0; p < profile.length; p++) {
    const uCoord = (p * Um) / Lm;
    const cUp = sampleLinearCircular(cUpSub, uCoord);
    if (combTemplate) combTemplate[p] += sampleLinearCircular(cMedSub, uCoord);
    if (combEnvelope) combEnvelope[p] += cUp;
    if (cUp > 0 && profile[p] > curMed) {
      const nextVal = curMed + Math.max(0, profile[p] - curMed - cUp);
      if (nextVal < profile[p]) {
        profile[p] = nextVal;
        modified = true;
      }
    }
  }
  return modified;
}

// Order-statistic sub-period comb filter: detects strongest P_m = 2*T0/m comb and subtracts its upper envelope
export function cancelSubPeriodHarmonicComb(
  inputProfile: ArrayLike<number>,
  options: HarmonicCombCancellationOptions,
): HarmonicCombCancellationResult {
  const nBins = inputProfile.length;
  const profile = Float64Array.from(inputProfile);
  const combTemplate = new Float64Array(nBins);
  const combEnvelope = new Float64Array(nBins);
  const makeResult = (profMed: number, profSigma: number, cancelledHarmonics: number[] = [], combSuppressionDb = 0) => ({
    profile,
    combTemplate,
    combEnvelope,
    profMed,
    profSigma,
    cancelledHarmonics,
    combSuppressionDb,
  });

  if (nBins < consts.STAGE2_MIN_PROFILE_BINS) return makeResult(0, consts.EPS_SIGMA);

  const cyclePeriodMs = Math.max(MIN_CYCLE_PERIOD_MS, options.cyclePeriodMs || consts.DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS);
  const { minHarmonic, maxHarmonic, marginSigma } = resolveCombParams(options, cyclePeriodMs);
  const maxPasses = clamp(
    options.maxPasses ?? consts.DEFAULT_STAGE2_COMB_MAX_PASSES,
    consts.STAGE2_COMB_PARAM_BOUNDS.maxPasses.min,
    consts.STAGE2_COMB_PARAM_BOUNDS.maxPasses.max,
  );
  const devsScratch = new Float64Array(nBins);
  const initStats = computeMedianAndMadSigma(profile, devsScratch);
  if (!(options.enabled ?? consts.DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED)) return makeResult(initStats.med, initStats.sigma);

  const teethScratch = new Float64Array(maxHarmonic + 2);
  const sampleDevsScratch = new Float64Array(maxHarmonic + 2);
  const excess = new Float64Array(nBins);
  const cancelledHarmonics: number[] = [];
  let firstPassPeakScore = 0;
  let initFloorSigma = initStats.sigma;

  for (let pass = 0; pass < maxPasses; pass++) {
    const { floor: curMed, sigma: curSigma } = estimateQuietFloor(profile, devsScratch);
    if (pass === 0) initFloorSigma = curSigma;
    if (fillExcess(profile, curMed, excess) <= consts.DETECTION_GATE_SIGMA * curSigma) break;

    const minScoreFloor = pass > 0 ? SECONDARY_PASS_SCORE_RATIO * firstPassPeakScore : 0;
    let chosen: ReturnType<typeof foldHarmonicOrderStats> = null;
    let bestEnergy = 0;
    let passMaxScore = 0;

    for (let m = minHarmonic; m <= maxHarmonic; m++) {
      if (cancelledHarmonics.includes(m)) continue;
      const cand = foldHarmonicOrderStats(m, excess, teethScratch, sampleDevsScratch);
      if (!cand) continue;
      const minZ = consts.DETECTION_GATE_SIGMA + FINITE_TEETH_Z_SCALE / Math.sqrt(cand.effKeep);
      if (cand.score < Math.max(minZ * cand.sigmaCm, minZ * curSigma, minScoreFloor)) continue;
      // Occupancy gate rejects 50%-empty fake 2m doubled harmonics on odd combs
      if (Math.max(0, cand.qOccAtPeak - cand.baseCm) < Math.max(OCCUPANCY_MIN_PEAK_RATIO * cand.score, OCCUPANCY_MIN_SIGMA * curSigma)) {
        continue;
      }
      if (cand.score > passMaxScore) passMaxScore = cand.score;
      if (!chosen || cand.m * cand.score > bestEnergy) {
        chosen = cand;
        bestEnergy = cand.m * cand.score;
      }
    }

    if (!chosen) break;
    if (pass === 0) firstPassPeakScore = passMaxScore;
    if (!subtractCandidateEnvelope(profile, chosen, curMed, curSigma, marginSigma, combTemplate, combEnvelope)) break;
    cancelledHarmonics.push(chosen.m);
  }

  if (cancelledHarmonics.length === 0) return makeResult(initStats.med, initStats.sigma);
  const postStats = computeMedianAndMadSigma(profile, devsScratch);
  const finalSigma = Math.max(postStats.sigma, initFloorSigma);
  return makeResult(postStats.med, finalSigma, cancelledHarmonics, toSnrDb(findPeakBin(combTemplate, 0).val, finalSigma));
}

// Cancels already-confirmed comb harmonics directly on a single cycle (tracks instantaneous phase & height)
export function cancelKnownCombHarmonics(
  inputProfile: ArrayLike<number>,
  harmonics: readonly number[],
  marginSigma = consts.DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
): Float64Array {
  const nBins = inputProfile.length;
  const profile = Float64Array.from(inputProfile);
  const maxM = max(harmonics, round) ?? 0;
  const b = consts.STAGE2_COMB_PARAM_BOUNDS;
  if (nBins < consts.STAGE2_MIN_PROFILE_BINS || maxM < b.minHarmonic.min) return profile;

  const safeMargin = clamp(marginSigma, b.marginSigma.min, b.marginSigma.max);
  const devsScratch = new Float64Array(nBins);
  const excess = new Float64Array(nBins);
  const teethScratch = new Float64Array(maxM + 2);
  const sampleDevsScratch = new Float64Array(maxM + 2);

  for (const rawM of harmonics) {
    const m = round(rawM);
    if (m < b.minHarmonic.min || m > b.maxHarmonicMax) continue;
    const { floor: curMed, sigma: curSigma } = estimateQuietFloor(profile, devsScratch);
    fillExcess(profile, curMed, excess);
    const cand = foldHarmonicOrderStats(m, excess, teethScratch, sampleDevsScratch);
    if (cand && cand.score >= KNOWN_HARMONIC_MIN_Z * Math.max(cand.sigmaCm, curSigma)) {
      subtractCandidateEnvelope(profile, cand, curMed, curSigma, safeMargin);
    }
  }
  return profile;
}

// Extracts unbiased watch-free median comb template (2x Catmull-Rom, no margin/clamping) for 2D per-bin removal
export function extractCombMedianForHarmonics(inputProfile: ArrayLike<number>, harmonics: readonly number[]): Float64Array {
  const nBins = inputProfile.length;
  const combTemplate = new Float64Array(nBins);
  const maxM = max(harmonics, round) ?? 0;
  const b = consts.STAGE2_COMB_PARAM_BOUNDS;
  if (nBins < consts.STAGE2_MIN_PROFILE_BINS || maxM < b.minHarmonic.min) return combTemplate;

  const work = Float64Array.from(inputProfile);
  const devsScratch = new Float64Array(nBins);
  const excess = new Float64Array(nBins);
  const teethScratch = new Float64Array(maxM + 2);

  for (const rawM of harmonics) {
    const m = round(rawM);
    if (m < b.minHarmonic.min || m > b.maxHarmonicMax) continue;
    const { floor: curMed, sigma: curSigma } = estimateQuietFloor(work, devsScratch);
    fillExcess(work, curMed, excess);
    // 2x oversampled Catmull-Rom avoids linear chord ridges/craters on steep comb flanks
    const cand = foldHarmonicOrderStats(m, excess, teethScratch, undefined, 2);
    if (!cand || cand.score < KNOWN_HARMONIC_MIN_Z * Math.max(cand.sigmaCm, curSigma)) continue;

    const floorGate = cand.baseCm + ACTIVE_TOOTH_FLOOR_SIGMA * Math.max(cand.sigmaCm, curSigma);
    const cMedSub = cand.cm.map((v) => (v > floorGate ? v - cand.baseCm : 0));
    for (let p = 0; p < nBins; p++) {
      const cMed = sampleCatmullRom(cMedSub, (p * cand.Um) / cand.Lm, true, true);
      if (cMed > 0) {
        combTemplate[p] += cMed;
        work[p] -= cMed;
      }
    }
  }
  return combTemplate;
}

// Unbiased per-bin comb subtraction (profile - cMed) preserving zero-mean background noise
export function subtractUnbiasedCombForHarmonics(inputProfile: ArrayLike<number>, harmonics: readonly number[]): Float64Array {
  const comb = extractCombMedianForHarmonics(inputProfile, harmonics);
  return Float64Array.from(inputProfile, (v, p) => v - comb[p]);
}
