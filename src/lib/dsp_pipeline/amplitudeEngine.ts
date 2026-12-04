import * as consts from './consts';
import { clamp, computeArrayMedian, roundTo } from './sharedMath';
import type {
  AmplitudeUncertaintySource,
  MicroCorridorClick,
  MicroOnsetFoldSnapshot,
  WitschiAmplitudeResult,
  WitschiTestMode,
} from './types';

// ============================================================================
// WITSCHI BALANCE AMPLITUDE & 2.5 ms STFT UNCERTAINTY FLOOR ENGINE
// ============================================================================

export function sanitizeLiftAngleDeg(liftAngleDeg?: number, testMode: WitschiTestMode = consts.DEFAULT_WITSCHI_TEST_MODE): number {
  const fallback = consts.getDefaultLiftAngleForTestMode(testMode);
  if (liftAngleDeg === undefined || !Number.isFinite(liftAngleDeg)) return fallback;
  return roundTo(clamp(liftAngleDeg, consts.MIN_LIFT_ANGLE_DEG, consts.MAX_LIFT_ANGLE_DEG), 1);
}

/**
 * Exact sinusoidal harmonic balance-wheel amplitude (half-swing in degrees) from
 * symmetric lift time `liftTimeMs` (unlocking -> locking), single-beat period `beatPeriodMs`,
 * and escapement lift angle `liftAngleDeg`:
 *
 *   A = L / (2 * sin(pi * dt / (2 * T_beat)))
 */
export function liftTimeMsToAmplitudeDeg(liftTimeMs: number, beatPeriodMs: number, liftAngleDeg: number): number | null {
  if (!Number.isFinite(liftTimeMs) || !Number.isFinite(beatPeriodMs) || !Number.isFinite(liftAngleDeg)) return null;
  if (liftTimeMs <= consts.EPS_SIGMA || beatPeriodMs <= consts.EPS_SIGMA || liftAngleDeg <= 0) return null;
  const x = (Math.PI * liftTimeMs) / (2 * beatPeriodMs);
  if (x <= consts.EPS_SIGMA || x >= Math.PI * 0.49) return null;
  const s = Math.sin(x);
  if (s <= consts.EPS_DENOM) return null;
  return liftAngleDeg / (2 * s);
}

/**
 * Inverse mapping: returns the ideal lift time (ms) for a target balance amplitude (deg),
 * single-beat period `beatPeriodMs`, and lift angle `liftAngleDeg`.
 */
export function amplitudeDegToLiftTimeMs(amplitudeDeg: number, beatPeriodMs: number, liftAngleDeg: number): number | null {
  if (!Number.isFinite(amplitudeDeg) || !Number.isFinite(beatPeriodMs) || !Number.isFinite(liftAngleDeg)) return null;
  if (amplitudeDeg <= liftAngleDeg * 0.5 || beatPeriodMs <= 0 || liftAngleDeg <= 0) return null;
  const ratio = liftAngleDeg / (2 * amplitudeDeg);
  if (ratio <= 0 || ratio >= 1) return null;
  return ((2 * beatPeriodMs) / Math.PI) * Math.asin(ratio);
}

/**
 * Selects the symmetric lift-time interval (P1 CFD-35 -> locking click CFD-35) on a single parity
 * according to the active Witschi escapement test mode:
 * - `standard` (Swiss lever): requires >= 3 clicks; uses P1 -> P3 (Drop) and rejects trailing 4th
 *   banking/rebound click when P3 lies in the plausible Swiss-lever drop window (120..345 deg).
 * - `special1` (Omega Co-Axial): permits >= 2 clicks per parity (2v3 / 3v4 direct/indirect), using
 *   P1 -> terminal locking click.
 * - `special2` (AP / Direct-Impulse): permits >= 2 clicks per parity using P1 -> terminal click.
 */
export function selectModeParityLiftTimeMs(
  clicks: readonly MicroCorridorClick[] | undefined,
  beatPeriodMs: number,
  liftAngleDeg: number,
  testMode: WitschiTestMode,
): { liftTimeMs: number; lockClickIndex: number } | null {
  if (!clicks || clicks.length < 2) return null;

  if (testMode === 'standard') {
    if (clicks.length < 3) return null;
    if (clicks.length === 3) {
      const dt = clicks[2].relOnsetMs;
      return dt > consts.EPS_SIGMA ? { liftTimeMs: dt, lockClickIndex: 2 } : null;
    }
    // 4+ clicks: check whether click[2] is Drop and click[3] is a trailing Banking/rebound echo
    const dt3 = clicks[2].relOnsetMs;
    const dt4 = clicks[3].relOnsetMs;
    const amp3 = liftTimeMsToAmplitudeDeg(dt3, beatPeriodMs, liftAngleDeg);
    const gap34 = dt4 - dt3;
    if (
      amp3 !== null &&
      amp3 >= consts.STANDARD_FOUR_CLICK_DROP_MIN_AMP_DEG &&
      amp3 <= consts.STANDARD_FOUR_CLICK_DROP_MAX_AMP_DEG &&
      gap34 >= consts.STANDARD_FOUR_CLICK_BANKING_MIN_GAP_MS &&
      gap34 <= consts.STANDARD_FOUR_CLICK_BANKING_MAX_GAP_MS
    ) {
      return { liftTimeMs: dt3, lockClickIndex: 2 };
    }
    if (amp3 !== null && amp3 >= consts.MIN_PLAUSIBLE_AMPLITUDE_DEG && amp3 <= consts.MAX_PLAUSIBLE_AMPLITUDE_DEG) {
      return { liftTimeMs: dt3, lockClickIndex: 2 };
    }
    const lastIdx = clicks.length - 1;
    const dtLast = clicks[lastIdx].relOnsetMs;
    return dtLast > consts.EPS_SIGMA ? { liftTimeMs: dtLast, lockClickIndex: lastIdx } : null;
  }

  // Special 1 (Co-Axial) and Special 2 (AP / Direct-Impulse): P1 -> terminal locking click
  const lastIdx = clicks.length - 1;
  const dtLast = clicks[lastIdx].relOnsetMs;
  return dtLast > consts.EPS_SIGMA ? { liftTimeMs: dtLast, lockClickIndex: lastIdx } : null;
}

interface EpochLiftSample {
  beatPeriodMs: number;
  liftTimeMs: number;
  evenLiftMs: number;
  oddLiftMs: number;
  splitHalfDiffMs: number | null;
}

function extractEpochLiftSample(fold: MicroOnsetFoldSnapshot, testMode: WitschiTestMode, liftAngleDeg: number): EpochLiftSample | null {
  if (!fold.highConfidence) return null;
  const beatPeriodMs = fold.beatPeriodMs > 0 ? fold.beatPeriodMs : fold.cyclePeriodMs * 0.5;
  if (beatPeriodMs <= 0) return null;

  const evenSel = selectModeParityLiftTimeMs(fold.evenClicks, beatPeriodMs, liftAngleDeg, testMode);
  const oddSel = selectModeParityLiftTimeMs(fold.oddClicks, beatPeriodMs, liftAngleDeg, testMode);
  if (!evenSel || !oddSel) return null;

  const evenLiftMs = evenSel.liftTimeMs;
  const oddLiftMs = oddSel.liftTimeMs;
  let liftTimeMs = 0.5 * (evenLiftMs + oddLiftMs);

  // Special 2 (AP / Direct-Impulse): if Tick & Tock lift spans diverge beyond agreement threshold,
  // prefer the impulse-bearing parity (more resolved clicks, or higher peak Z on ties).
  if (testMode === 'special2' && Math.abs(evenLiftMs - oddLiftMs) > consts.SPECIAL2_PARITY_AGREEMENT_MAX_DIFF_MS) {
    const evenCount = fold.evenClicks?.length ?? 0;
    const oddCount = fold.oddClicks?.length ?? 0;
    const evenMaxZ = fold.gates?.evenMaxZ ?? 0;
    const oddMaxZ = fold.gates?.oddMaxZ ?? 0;
    if (evenCount > oddCount || (evenCount === oddCount && evenMaxZ >= oddMaxZ)) {
      liftTimeMs = evenLiftMs;
    } else {
      liftTimeMs = oddLiftMs;
    }
  }

  // Split-half A/B lift time difference (used for empirical uncertainty when K = 1 epoch)
  let splitHalfDiffMs: number | null = null;
  const eA = selectModeParityLiftTimeMs(fold.evenClicksA, beatPeriodMs, liftAngleDeg, testMode);
  const oA = selectModeParityLiftTimeMs(fold.oddClicksA, beatPeriodMs, liftAngleDeg, testMode);
  const eB = selectModeParityLiftTimeMs(fold.evenClicksB, beatPeriodMs, liftAngleDeg, testMode);
  const oB = selectModeParityLiftTimeMs(fold.oddClicksB, beatPeriodMs, liftAngleDeg, testMode);
  if (eA && oA && eB && oB) {
    const liftA = 0.5 * (eA.liftTimeMs + oA.liftTimeMs);
    const liftB = 0.5 * (eB.liftTimeMs + oB.liftTimeMs);
    splitHalfDiffMs = Math.abs(liftA - liftB);
  }

  return { beatPeriodMs, liftTimeMs, evenLiftMs, oddLiftMs, splitHalfDiffMs };
}

/**
 * Propagates a symmetric lift-time uncertainty `dtMs` through the exact nonlinear harmonic
 * amplitude formula A(dt), returning the symmetric half-width in degrees.
 */
export function propagateLiftTimeUncertaintyDeg(
  liftTimeMs: number,
  dtMs: number,
  beatPeriodMs: number,
  liftAngleDeg: number,
): number | null {
  if (!Number.isFinite(dtMs) || dtMs < 0) return null;
  const safeLowDt = Math.max(liftTimeMs * 0.35, liftTimeMs - dtMs);
  const ampHi = liftTimeMsToAmplitudeDeg(safeLowDt, beatPeriodMs, liftAngleDeg);
  const ampLo = liftTimeMsToAmplitudeDeg(liftTimeMs + dtMs, beatPeriodMs, liftAngleDeg);
  if (ampHi === null || ampLo === null) return null;
  return 0.5 * Math.abs(ampHi - ampLo);
}

export function makeUnavailableAmplitudeResult(params: {
  status: Exclude<WitschiAmplitudeResult['status'], 'valid'>;
  testMode: WitschiTestMode;
  liftAngleDeg: number;
  reason: string;
  epochCount?: number;
  liftTimeMs?: number | null;
  evenLiftTimeMs?: number | null;
  oddLiftTimeMs?: number | null;
}): WitschiAmplitudeResult {
  return {
    status: params.status,
    testMode: params.testMode,
    liftAngleDeg: params.liftAngleDeg,
    amplitudeDeg: null,
    uncertaintyDeg: null,
    stftFloorDeg: null,
    evenAmplitudeDeg: null,
    oddAmplitudeDeg: null,
    liftTimeMs: params.liftTimeMs ?? null,
    evenLiftTimeMs: params.evenLiftTimeMs ?? null,
    oddLiftTimeMs: params.oddLiftTimeMs ?? null,
    liftTimeUncertaintyMs: null,
    epochLiftUncertaintyMs: 0,
    parityLiftSpreadMs: 0,
    epochCount: params.epochCount ?? 0,
    dominantUncertaintySource: 'stft-floor',
    reason: params.reason,
  };
}

/**
 * Evaluates Witschi balance-wheel amplitude and its locked 2.5 ms STFT uncertainty floor
 * across one or more converged Stage 3 Micro epochs.
 */
export function computeWitschiAmplitude(params: {
  epochs: readonly MicroOnsetFoldSnapshot[];
  testMode?: WitschiTestMode;
  liftAngleDeg?: number;
}): WitschiAmplitudeResult {
  const testMode = params.testMode ?? consts.DEFAULT_WITSCHI_TEST_MODE;
  const liftAngleDeg = sanitizeLiftAngleDeg(params.liftAngleDeg, testMode);
  const epochs = params.epochs;

  if (epochs.length === 0) {
    return makeUnavailableAmplitudeResult({
      status: 'unavailable',
      testMode,
      liftAngleDeg,
      reason: 'Awaiting locked Stage 3 Micro epoch.',
    });
  }

  const highEpochs = epochs.filter((e) => e.highConfidence);
  if (highEpochs.length === 0) {
    return makeUnavailableAmplitudeResult({
      status: 'low-confidence',
      testMode,
      liftAngleDeg,
      reason: 'Micro onset confidence LOW (4/4 gates required for amplitude).',
    });
  }

  const validSamples: EpochLiftSample[] = [];
  for (const ep of highEpochs) {
    const sample = extractEpochLiftSample(ep, testMode, liftAngleDeg);
    if (sample) validSamples.push(sample);
  }

  if (validSamples.length === 0) {
    const reason =
      testMode === 'standard'
        ? 'Standard mode requires ≥3 resolved escapement clicks per beat (try Special 1/2 for Co-Axial or AP).'
        : 'Need ≥2 resolved escapement clicks per beat for lift-time extraction.';
    return makeUnavailableAmplitudeResult({
      status: 'insufficient-clicks',
      testMode,
      liftAngleDeg,
      reason,
    });
  }

  const k = validSamples.length;
  const liftArr = Float64Array.from(validSamples, (s) => s.liftTimeMs);
  const evenArr = Float64Array.from(validSamples, (s) => s.evenLiftMs);
  const oddArr = Float64Array.from(validSamples, (s) => s.oddLiftMs);
  const periodArr = Float64Array.from(validSamples, (s) => s.beatPeriodMs);

  const liftTimeMs = computeArrayMedian(liftArr);
  const evenLiftTimeMs = computeArrayMedian(evenArr);
  const oddLiftTimeMs = computeArrayMedian(oddArr);
  const beatPeriodMs = computeArrayMedian(periodArr);

  const amplitudeDegRaw = liftTimeMsToAmplitudeDeg(liftTimeMs, beatPeriodMs, liftAngleDeg);
  if (
    amplitudeDegRaw === null ||
    amplitudeDegRaw < consts.MIN_PLAUSIBLE_AMPLITUDE_DEG ||
    amplitudeDegRaw > consts.MAX_PLAUSIBLE_AMPLITUDE_DEG
  ) {
    return makeUnavailableAmplitudeResult({
      status: 'out-of-range',
      testMode,
      liftAngleDeg,
      epochCount: k,
      liftTimeMs: roundTo(liftTimeMs, 2),
      evenLiftTimeMs: roundTo(evenLiftTimeMs, 2),
      oddLiftTimeMs: roundTo(oddLiftTimeMs, 2),
      reason:
        amplitudeDegRaw === null
          ? 'Lift time exceeds physical harmonic range.'
          : `Estimated ${Math.round(amplitudeDegRaw)}° is outside plausible ${consts.MIN_PLAUSIBLE_AMPLITUDE_DEG}°–${consts.MAX_PLAUSIBLE_AMPLITUDE_DEG}° range (verify Lift Angle & Test Mode).`,
    });
  }

  // Empirical 1-sigma lift-time SE:
  // - K >= 2 independent converged epochs: sample standard error s / sqrt(K)
  // - K == 1 epoch: split-half SE = 0.5 * |dt_A - dt_B| (exact conversion from Var(A - B) = 4 * Var(F))
  let epochLiftUncertaintyMs = 0;
  if (k >= 2) {
    let mean = 0;
    for (let i = 0; i < k; i++) mean += liftArr[i];
    mean /= k;
    let sumSq = 0;
    for (let i = 0; i < k; i++) {
      const d = liftArr[i] - mean;
      sumSq += d * d;
    }
    const sampleStd = Math.sqrt(sumSq / (k - 1));
    epochLiftUncertaintyMs = sampleStd / Math.sqrt(k);
  } else if (validSamples[0].splitHalfDiffMs !== null) {
    epochLiftUncertaintyMs = 0.5 * validSamples[0].splitHalfDiffMs;
  }

  const parityLiftSpreadMs = 0.5 * Math.abs(evenLiftTimeMs - oddLiftTimeMs);
  const stftFloorMs = consts.STFT_AMPLITUDE_TIME_FLOOR_MS;
  const totalLiftUncertaintyMs = Math.sqrt(
    stftFloorMs * stftFloorMs + epochLiftUncertaintyMs * epochLiftUncertaintyMs + parityLiftSpreadMs * parityLiftSpreadMs,
  );

  const stftFloorDegRaw = propagateLiftTimeUncertaintyDeg(liftTimeMs, stftFloorMs, beatPeriodMs, liftAngleDeg);
  const totalUncDegRaw = propagateLiftTimeUncertaintyDeg(liftTimeMs, totalLiftUncertaintyMs, beatPeriodMs, liftAngleDeg);
  const evenAmpRaw = liftTimeMsToAmplitudeDeg(evenLiftTimeMs, beatPeriodMs, liftAngleDeg);
  const oddAmpRaw = liftTimeMsToAmplitudeDeg(oddLiftTimeMs, beatPeriodMs, liftAngleDeg);

  let dominantUncertaintySource: AmplitudeUncertaintySource = 'stft-floor';
  if (epochLiftUncertaintyMs > stftFloorMs && epochLiftUncertaintyMs >= parityLiftSpreadMs) {
    dominantUncertaintySource = 'epoch-spread';
  } else if (parityLiftSpreadMs > stftFloorMs && parityLiftSpreadMs > epochLiftUncertaintyMs) {
    dominantUncertaintySource = 'parity-asymmetry';
  }

  const modeLabel = testMode === 'special1' ? 'Special 1 (Co-Axial)' : testMode === 'special2' ? 'Special 2 (AP)' : 'Standard';
  return {
    status: 'valid',
    testMode,
    liftAngleDeg,
    amplitudeDeg: roundTo(amplitudeDegRaw, 1),
    uncertaintyDeg: totalUncDegRaw !== null ? roundTo(totalUncDegRaw, 1) : null,
    stftFloorDeg: stftFloorDegRaw !== null ? roundTo(stftFloorDegRaw, 1) : null,
    evenAmplitudeDeg: evenAmpRaw !== null ? roundTo(evenAmpRaw, 1) : null,
    oddAmplitudeDeg: oddAmpRaw !== null ? roundTo(oddAmpRaw, 1) : null,
    liftTimeMs: roundTo(liftTimeMs, 2),
    evenLiftTimeMs: roundTo(evenLiftTimeMs, 2),
    oddLiftTimeMs: roundTo(oddLiftTimeMs, 2),
    liftTimeUncertaintyMs: roundTo(totalLiftUncertaintyMs, 2),
    epochLiftUncertaintyMs: roundTo(epochLiftUncertaintyMs, 3),
    parityLiftSpreadMs: roundTo(parityLiftSpreadMs, 3),
    epochCount: k,
    dominantUncertaintySource,
    reason: `${modeLabel} · Δt=${liftTimeMs.toFixed(2)} ms (L=${liftAngleDeg.toFixed(1)}°, ${k} epoch${k === 1 ? '' : 's'})`,
  };
}
