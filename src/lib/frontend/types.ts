import type {
  ResolvedBufferSampleClock,
  SoftSpectralWhiteningResult,
  SubEpochFoldingResult,
  WatchBeatDataPoint,
  WatchBeatPointExtractionResult,
} from '../dsp_pipeline/main';

// ============================================================================
// STAGE 5: CONSENSUS-GATED PARITY-COUPLED OLS TIMEGRAPHER REGRESSION TYPES
// ============================================================================

export interface RawBeatTimestamp {
  beatIndex: number;
  arrivalTimeSec: number;
  peakAmplitude?: number;
  nominalTimeSec?: number;
  phaseDeviationMs?: number;
  parity?: 'even' | 'odd' | 0 | 1;
  segmentId?: number;
}

export interface WatchBeatRegressionPoint {
  beatIndex: number;
  parity: 'even' | 'odd';
  segmentId: number;
  arrivalTimeSec: number;
  nominalTimeSec: number;
  phaseDeviationMs: number;
  fittedDeviationMs: number;
  residualMs: number;
  peakAmplitude: number;
  isInlier: boolean;
}

export interface BeatRegressionSegmentFit {
  segmentId: number;
  startTimeSec: number;
  endTimeSec: number;
  evenInterceptMs: number;
  oddInterceptMs: number;
  beatErrorMs: number;
  inlierCount: number;
}

export interface WatchTimegrapherRegressionOptions {
  bph?: number;
  inlierThresholdMs?: number;
  maxPairSamples?: number;
  seed?: number;
  /** Optional 1-sigma sample-clock drift uncertainty (ppm) propagated in quadrature into confidence95SecPerDay */
  clockUncertaintyPpm?: number | null;
}

export interface BeatRegressionFitSummary {
  slopeMsPerSec: number;
  evenInterceptMs: number;
  oddInterceptMs: number;
  beatErrorMs: number;
  inlierThresholdMs: number;
  inlierCount: number;
  outlierCount: number;
  totalBeats: number;
  inlierJitterRmsMs: number;
  confidence95SecPerDay: number;
  beats: WatchBeatRegressionPoint[];
  segments: BeatRegressionSegmentFit[];
  unfilteredOlsDriftSecPerDay: number;
  gatedOlsDriftSecPerDay: number;
}

export interface WatchTimegrapherRegressionResult extends BeatRegressionFitSummary {
  bph: number;
  driftSlopeMsPerSec: number;
  driftSecPerDay: number;
  driftPpm: number;
}

export interface SegmentIntercepts {
  evenInterceptMs: number;
  oddInterceptMs: number;
  beatErrorMs: number;
  hasEven: boolean;
  hasOdd: boolean;
  pairWeight: number;
  totalCount: number;
}

export interface ParityModelFit {
  slopeMsPerSec: number;
  evenInterceptMs: number;
  oddInterceptMs: number;
  beatErrorMs: number;
  sxx: number;
  segmentFits: Map<number, SegmentIntercepts>;
}

export interface ParityPointSample {
  segmentId: number;
  parity: 'even' | 'odd';
  arrivalTimeSec: number;
  phaseDeviationMs: number;
}

// ============================================================================
// FRONTEND SESSION, COLLATION & LIVE TELEMETRY TYPES
// ============================================================================

export type PipelineMode = 'buffer' | 'live-running' | 'live-frozen';

export type MetricWindowOption = 10 | 30 | 60 | 120 | 'last-lock';
export type VisualWindowOption = 10 | 30 | 60 | 120;

export interface LiveTelemetrySummary {
  dominantFreqHz: number;
  dominantPowerDb: number;
  rms: number;
  stdev: number;
  elapsedSec: number;
  totalSamples: number;
  sampleRate: number;
}

export interface CollatedPipelineSnapshot {
  stage1: SoftSpectralWhiteningResult;
  stage2: SubEpochFoldingResult;
  stage4: WatchBeatPointExtractionResult;
  clock: ResolvedBufferSampleClock;
  /** Visual-only 0x unfolded per-cycle matched-filter beat points (projected into Stage 4/5 frame; excluded from OLS) */
  unfoldedBeats: WatchBeatDataPoint[];
  /** Left X-axis bound (sec) for Stage 4/5 plot (0 for Full Session / Buffer) */
  windowStartSec: number;
  /** Right X-axis bound (sec) for Stage 4/5 plot */
  windowEndSec: number;
  /** Total calibrated elapsed duration (sec) since stream t = 0 */
  elapsedSec: number;
  /** Total locked beats collated across the entire session (prior to horizon clipping) */
  sessionTotalBeats: number;
  /** True when the displayed Stage 2 fold reflects a live M-beat block update */
  stage2IsLiveBlock: boolean;
  /** Segment ID of the most recent contiguous locked segment, or null if never locked */
  latestLockSegmentId: number | null;
  /** Calibrated duration (sec) of the most recent contiguous locked segment */
  lastLockDurationSec: number;
}
