import * as consts from './consts';
import type {
  ClockSegment,
  ResolvedBufferSampleClock,
  SampleClockCalibrationConfig,
  SampleClockCalibrationSnapshot,
  SampleClockObservation,
  SampleClockResidualPoint,
  SampleClockSnapshotListener,
  SampleClockStatus,
  SampleClockTimestampProvider,
  StampedBufferClock,
} from './types';

export function createCalibrationObservation(raw: { contextTime?: number; performanceTime?: number }): SampleClockObservation | null {
  const ctxT = raw.contextTime;
  const perfT = raw.performanceTime;
  if (
    typeof ctxT !== 'number' ||
    typeof perfT !== 'number' ||
    !Number.isFinite(ctxT) ||
    !Number.isFinite(perfT) ||
    ctxT <= 0 ||
    perfT <= 0
  ) {
    return null;
  }
  return {
    contextTimeSec: ctxT,
    performanceTimeMs: perfT,
  };
}

/**
 * Splits continuous `(performanceTime, contextTime)` streams into monotonic segments
 * whenever an audio dropout, stream restart, or tab suspension exceeds `STAGE0_MAX_STEP_SEC`.
 */
export function segmentContiguousClockPoints(observations: readonly SampleClockObservation[]): ClockSegment[] {
  const segments: ClockSegment[] = [];
  let current: ClockSegment | null = null;

  for (let i = 0; i < observations.length; i++) {
    const obs = observations[i];
    const perfSec = obs.performanceTimeMs / consts.MS_PER_SEC;
    const ctxSec = obs.contextTimeSec;

    if (!Number.isFinite(perfSec) || !Number.isFinite(ctxSec) || perfSec <= 0 || ctxSec <= 0) continue;

    if (!current || current.points.length === 0) {
      current = { points: [{ perfSec, ctxSec }] };
      segments.push(current);
      continue;
    }

    const prev = current.points[current.points.length - 1];
    const dPerf = perfSec - prev.perfSec;
    const dCtx = ctxSec - prev.ctxSec;

    // Skip duplicate hardware audio-quantum reads instead of shattering into micro-segments
    if ((dCtx === 0 || dPerf === 0) && Math.abs(dCtx - dPerf) <= consts.STAGE0_MAX_STEP_SEC) {
      continue;
    }

    if (dPerf <= 0 || dCtx <= 0 || Math.abs(dCtx - dPerf) > consts.STAGE0_MAX_STEP_SEC) {
      current = { points: [{ perfSec, ctxSec }] };
      segments.push(current);
      continue;
    }

    current.points.push({ perfSec, ctxSec });
  }

  return segments.filter((seg) => seg.points.length >= 2);
}

/**
 * Within-segment centered fixed-effects OLS estimator of fractional clock drift
 * `d(contextTime - perfTime) / d(perfTime)` with physical 1-sample quantization SE floor.
 */
export function estimateSampleClockDrift(
  observations: readonly SampleClockObservation[],
  nominalSampleRateHz: number,
  config: SampleClockCalibrationConfig = consts.DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG,
  runtimeState: {
    isRunning?: boolean;
    deviceLabel?: string;
    warmingUpSamples?: number;
    lastError?: string | null;
  } = {},
): SampleClockCalibrationSnapshot {
  const cleanNominalFs =
    Number.isFinite(nominalSampleRateHz) && nominalSampleRateHz > 0 ? nominalSampleRateHz : consts.DEFAULT_SAMPLE_RATE_HZ;
  const isRunning = Boolean(runtimeState.isRunning);
  const deviceLabel = runtimeState.deviceLabel || 'Standby Audio Device';
  const warmingUpSamples = runtimeState.warmingUpSamples ?? 0;
  const lastError = runtimeState.lastError ?? null;

  const segments = segmentContiguousClockPoints(observations);

  const segmentStats = segments.map((seg) => {
    const pts = seg.points;
    const n = pts.length;
    const basePerf = pts[0].perfSec;
    const baseCtx = pts[0].ctxSec;
    let sumX = 0;
    let sumE = 0;
    for (let i = 0; i < n; i++) {
      const x = pts[i].perfSec - basePerf;
      const e = pts[i].ctxSec - baseCtx - x;
      sumX += x;
      sumE += e;
    }
    const meanX = sumX / n;
    const meanE = sumE / n;
    let sxx = 0;
    let sxe = 0;
    for (let i = 0; i < n; i++) {
      const dx = pts[i].perfSec - basePerf - meanX;
      const de = pts[i].ctxSec - baseCtx - (pts[i].perfSec - basePerf) - meanE;
      sxx += dx * dx;
      sxe += dx * de;
    }
    return { pts, basePerf, baseCtx, meanX, meanE, spanSec: pts[n - 1].perfSec - basePerf, sxx, sxe };
  });

  const totalPoints = segmentStats.reduce((sum, s) => sum + s.pts.length, 0);
  const totalSpanSec = segmentStats.reduce((sum, s) => sum + s.spanSec, 0);
  const sumXX = segmentStats.reduce((sum, s) => sum + s.sxx, 0);
  const sumXE = segmentStats.reduce((sum, s) => sum + s.sxe, 0);
  const dof = totalPoints - (segments.length + 1);

  let driftFraction = 0;
  let liveDriftPpm: number | null = null;
  let liveUncertaintyPpm: number | null = null;

  if (sumXX > 0 && totalPoints >= 3) {
    driftFraction = sumXE / sumXX;
    liveDriftPpm = driftFraction * consts.PPM_SCALE;

    if (dof >= 1) {
      let sse = 0;
      for (const { pts, basePerf, baseCtx, meanX, meanE } of segmentStats) {
        for (let i = 0; i < pts.length; i++) {
          const x = pts[i].perfSec - basePerf;
          const e = pts[i].ctxSec - baseCtx - x;
          const res = e - meanE - driftFraction * (x - meanX);
          sse += res * res;
        }
      }
      // Timestamp resolution is physically bounded below by 1 audio sample period (1 / Fs)
      const minSampleVarianceSec2 = (1 / cleanNominalFs) ** 2;
      const residualVariance = Math.max(minSampleVarianceSec2, sse / dof);
      liveUncertaintyPpm = Math.sqrt(residualVariance / sumXX) * consts.PPM_SCALE;
    }
  }

  const isLocked =
    dof >= 2 &&
    liveDriftPpm !== null &&
    liveUncertaintyPpm !== null &&
    Number.isFinite(liveDriftPpm) &&
    Number.isFinite(liveUncertaintyPpm) &&
    liveUncertaintyPpm <= consts.STAGE0_MAX_LOCK_UNCERTAINTY_PPM &&
    Math.abs(liveDriftPpm) <= consts.STAGE0_MAX_PLAUSIBLE_DRIFT_PPM;

  let status: SampleClockStatus = 'standby';
  let appliedDriftPpm = 0;

  if (config.compensationMode === 'bypass') {
    status = 'bypassed';
    appliedDriftPpm = 0;
  } else if (config.compensationMode === 'manual') {
    status = 'manual';
    appliedDriftPpm = Number.isFinite(config.manualDriftPpm) ? config.manualDriftPpm : 0;
  } else {
    appliedDriftPpm = isLocked && liveDriftPpm !== null ? liveDriftPpm : 0;
    if (!isRunning) {
      status = isLocked ? 'locked' : 'standby';
    } else if (totalPoints < 2) {
      status = 'warming-up';
    } else if (isLocked) {
      status = 'locked';
    } else {
      status = 'calibrating';
    }
  }

  const effectiveSlope = 1 + appliedDriftPpm * consts.PPM_TO_FRACTION;
  const effectiveSampleRateHz = cleanNominalFs * effectiveSlope;
  const appliedBiasSPerDay = appliedDriftPpm * consts.PPM_TO_FRACTION * consts.SECONDS_PER_DAY;

  const latest = segmentStats[segmentStats.length - 1];
  let residualTrace: SampleClockResidualPoint[] = [];
  if (latest) {
    const { pts, basePerf, baseCtx, meanX, meanE } = latest;
    const stride = Math.max(1, Math.floor(pts.length / consts.STAGE0_MAX_RESIDUAL_TRACE_POINTS));
    const interceptSec = meanE - driftFraction * meanX;
    residualTrace = pts
      .filter((_, i) => i % stride === 0 || i === pts.length - 1)
      .map((pt) => {
        const elapsedSec = pt.perfSec - basePerf;
        const errSec = pt.ctxSec - baseCtx - elapsedSec;
        return {
          elapsedSec,
          phaseErrorMs: errSec * consts.MS_PER_SEC,
          fittedErrorMs: (interceptSec + driftFraction * elapsedSec) * consts.MS_PER_SEC,
        };
      });
  }

  return {
    isRunning,
    status,
    deviceLabel,
    nominalSampleRateHz: cleanNominalFs,
    effectiveSampleRateHz,
    appliedDriftPpm,
    appliedBiasSPerDay,
    liveDriftPpm,
    liveUncertaintyPpm,
    slope: effectiveSlope,
    spanSec: totalSpanSec,
    observationCount: totalPoints,
    segmentCount: segments.length,
    warmingUpSamples,
    config: { ...config },
    residualTrace,
    lastError,
  };
}

/**
 * STAGE 0: Synchronous AudioContext sample-clock calibrator.
 * Polls `AudioContext.getOutputTimestamp()` while a live microphone stream is connected
 * and stamps captured buffers with their measured hardware clock drift and uncertainty.
 */
export class SampleClockCalibrator {
  private config: SampleClockCalibrationConfig;
  private observations: SampleClockObservation[] = [];
  private listeners = new Set<SampleClockSnapshotListener>();
  private timerHandle: ReturnType<typeof setInterval> | null = null;
  private provider: SampleClockTimestampProvider | null = null;
  private isRunning = false;
  private deviceLabel = 'Standby Audio Device';
  private nominalSampleRateHz = consts.DEFAULT_SAMPLE_RATE_HZ;
  private warmingUpSamples = 0;
  private lastError: string | null = null;

  constructor(initialConfig: Partial<SampleClockCalibrationConfig> = {}) {
    this.config = {
      ...consts.DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG,
      ...initialConfig,
    };
  }

  public getSnapshot(): SampleClockCalibrationSnapshot {
    return estimateSampleClockDrift(this.observations, this.nominalSampleRateHz, this.config, {
      isRunning: this.isRunning,
      deviceLabel: this.deviceLabel,
      warmingUpSamples: this.warmingUpSamples,
      lastError: this.lastError,
    });
  }

  /**
   * Captures an immutable clock calibration stamp for a newly recorded hardware buffer.
   */
  public stampCurrentClock(fallbackDeviceLabel?: string): StampedBufferClock | undefined {
    const snap = this.getSnapshot();
    const label = fallbackDeviceLabel?.trim() || (this.isRunning ? snap.deviceLabel : '');
    if (!label) return undefined;

    const hasLockedMeasurement =
      snap.liveDriftPpm !== null &&
      snap.liveUncertaintyPpm !== null &&
      snap.observationCount - (snap.segmentCount + 1) >= 2 &&
      snap.liveUncertaintyPpm <= consts.STAGE0_MAX_LOCK_UNCERTAINTY_PPM &&
      Math.abs(snap.liveDriftPpm) <= consts.STAGE0_MAX_PLAUSIBLE_DRIFT_PPM;

    return {
      deviceLabel: label,
      driftPpm: hasLockedMeasurement ? snap.liveDriftPpm : null,
      uncertaintyPpm: snap.liveUncertaintyPpm,
    };
  }

  public subscribe(listener: SampleClockSnapshotListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(precomputedSnap?: SampleClockCalibrationSnapshot): void {
    const snap = precomputedSnap ?? this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  public updateConfig(partial: Partial<SampleClockCalibrationConfig>): void {
    this.config = { ...this.config, ...partial };
    this.emit();
  }

  public resetCalibration(): void {
    this.observations = [];
    this.warmingUpSamples = 0;
    this.lastError = null;
    this.emit();
  }

  public start(params: { provider: SampleClockTimestampProvider; deviceLabel: string; nominalSampleRateHz: number }): void {
    this.stopTimerOnly();
    this.observations = [];
    this.warmingUpSamples = 0;
    this.provider = params.provider;
    this.deviceLabel = params.deviceLabel || 'Live Audio Device';
    this.nominalSampleRateHz = params.nominalSampleRateHz > 0 ? params.nominalSampleRateHz : consts.DEFAULT_SAMPLE_RATE_HZ;
    this.isRunning = true;
    this.lastError = null;

    this.timerHandle = setInterval(() => {
      this.pollOnce();
    }, consts.STAGE0_POLL_INTERVAL_MS);
    this.pollOnce();
  }

  public pollOnce(): void {
    if (!this.isRunning || !this.provider) return;
    try {
      const ts = this.provider.getOutputTimestamp();
      const obs = createCalibrationObservation(ts);
      if (!obs) {
        this.warmingUpSamples += 1;
      } else {
        this.observations.push(obs);
        if (this.observations.length > consts.STAGE0_MAX_WINDOW_SAMPLES) {
          this.observations.splice(0, this.observations.length - consts.STAGE0_MAX_WINDOW_SAMPLES);
        }
      }
      this.emit();
    } catch (err: unknown) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emit();
    }
  }

  private stopTimerOnly(): void {
    if (this.timerHandle !== null) {
      clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
  }

  public stop(): void {
    this.stopTimerOnly();
    this.isRunning = false;
    this.provider = null;
    this.emit();
  }
}

/**
 * Resolves the effective sample rate to feed into Stages 1–5 for a given buffer.
 * - `bypass` => nominal sample rate (0 ppm)
 * - `manual` => manual ppm offset applied directly
 * - `auto` => uses the immutable hardware clock measurement stamped onto the buffer at capture time
 *   (unstamped synthetic buffers and unconverged short clips remain at nominal rate).
 */
export function resolveBufferSampleClock(params: {
  nominalSampleRateHz: number;
  stampedClock?: StampedBufferClock;
  config?: Partial<SampleClockCalibrationConfig>;
}): ResolvedBufferSampleClock {
  const nominalFs =
    Number.isFinite(params.nominalSampleRateHz) && params.nominalSampleRateHz > 0
      ? params.nominalSampleRateHz
      : consts.DEFAULT_SAMPLE_RATE_HZ;
  const mode = params.config?.compensationMode ?? consts.DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG.compensationMode;
  const manualPpmRaw = params.config?.manualDriftPpm ?? consts.DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG.manualDriftPpm;
  const bufferDeviceLabel = params.stampedClock?.deviceLabel?.trim() || null;

  if (mode === 'bypass') {
    return {
      bufferDeviceLabel,
      nominalSampleRateHz: nominalFs,
      effectiveSampleRateHz: nominalFs,
      appliedDriftPpm: 0,
      appliedBiasSPerDay: 0,
      uncertaintyPpm: null,
      source: 'bypass',
    };
  }

  if (mode === 'manual') {
    const manualPpm = Number.isFinite(manualPpmRaw) ? manualPpmRaw : 0;
    return {
      bufferDeviceLabel,
      nominalSampleRateHz: nominalFs,
      effectiveSampleRateHz: nominalFs * (1 + manualPpm * consts.PPM_TO_FRACTION),
      appliedDriftPpm: manualPpm,
      appliedBiasSPerDay: manualPpm * consts.PPM_TO_FRACTION * consts.SECONDS_PER_DAY,
      uncertaintyPpm: null,
      source: 'manual',
    };
  }

  const stamped = params.stampedClock;
  if (stamped && stamped.driftPpm !== null && Number.isFinite(stamped.driftPpm)) {
    const driftPpm = stamped.driftPpm;
    return {
      bufferDeviceLabel,
      nominalSampleRateHz: nominalFs,
      effectiveSampleRateHz: nominalFs * (1 + driftPpm * consts.PPM_TO_FRACTION),
      appliedDriftPpm: driftPpm,
      appliedBiasSPerDay: driftPpm * consts.PPM_TO_FRACTION * consts.SECONDS_PER_DAY,
      uncertaintyPpm: stamped.uncertaintyPpm,
      source: 'measured',
    };
  }

  return {
    bufferDeviceLabel,
    nominalSampleRateHz: nominalFs,
    effectiveSampleRateHz: nominalFs,
    appliedDriftPpm: 0,
    appliedBiasSPerDay: 0,
    uncertaintyPpm: stamped?.uncertaintyPpm ?? null,
    source: 'nominal',
  };
}
