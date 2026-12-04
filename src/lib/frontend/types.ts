import type {
  ResolvedBufferSampleClock,
  Stage1StreamMeta,
  SubEpochFoldingResult,
  WatchBeatDataPoint,
  WatchBeatPointExtractionResult,
} from '../dsp_pipeline/main';

// ============================================================================
// STAGE 4: CONSENSUS-GATED PARITY-COUPLED OLS TIMEGRAPHER REGRESSION TYPES
// ============================================================================

export type BeatErrorUncertaintyBasis = 'micro-cfd' | 'macro-centroid';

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
  /** Optional Beat Error uncertainty basis override ('micro-cfd' vs 'macro-centroid') when passing raw beat points */
  beatErrorBasis?: BeatErrorUncertaintyBasis;
  /** Optional empirical multi-epoch / split-half Beat Error spread (ms) propagated in quadrature */
  beatErrorEpochSpreadMs?: number;
}

export interface WatchTimegrapherRegressionResult {
  bph: number;
  driftSlopeMsPerSec: number;
  driftSecPerDay: number;
  driftPpm: number;
  evenInterceptMs: number;
  oddInterceptMs: number;
  beatErrorMs: number;
  /** Combined Beat Error uncertainty (+/- ms): quadrature sum of 2.5 ms STFT floor, multi-epoch spread, and OLS intercept CI */
  beatErrorUncertaintyMs: number;
  /** Irreducible 2.5 ms STFT uncertainty floor component for Beat Error (+/- ms) */
  beatErrorStftFloorMs: number;
  /** Stage 4 OLS within-segment parity-intercept 95% CI (+/- ms) */
  beatErrorOlsCi95Ms: number;
  /** Empirical multi-epoch (or split-half) Beat Error spread from Stage 3 Micro (+/- ms) */
  beatErrorEpochSpreadMs: number;
  /** Indicates whether Beat Error uses Stage 3 Micro CFD-35 onset lock or Macro Centroid fallback */
  beatErrorBasis: BeatErrorUncertaintyBasis;
  inlierThresholdMs: number;
  inlierCount: number;
  outlierCount: number;
  totalBeats: number;
  inlierJitterRmsMs: number;
  confidence95SecPerDay: number;
  beats: WatchBeatRegressionPoint[];
  segments: BeatRegressionSegmentFit[];
  unfilteredOlsDriftSecPerDay: number;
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

export type MetricWindowOption = 10 | 30 | 60 | 120 | 240 | 'last-lock';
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

/** Per-segment Micro onset shift currently applied to collated beat arrivals (calibrated seconds) */
export interface SegmentOnsetShift {
  evenSec: number;
  oddSec: number;
}

export interface CollatedPipelineSnapshot {
  stage1: Stage1StreamMeta;
  stage2: SubEpochFoldingResult;
  stage3: WatchBeatPointExtractionResult;
  clock: ResolvedBufferSampleClock;
  /** Visual-only 0x unfolded per-cycle matched-filter beat points (projected into Stage 3/4 frame; excluded from OLS) */
  unfoldedBeats: WatchBeatDataPoint[];
  /** Left X-axis bound (sec) for Stage 3/4 plot (0 for Full Session / Buffer) */
  windowStartSec: number;
  /** Right X-axis bound (sec) for Stage 3/4 plot */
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
  /**
   * Per-segment Micro onset shifts (calibrated sec) baked into every `arrivalTimeSec` above.
   * Consumers that freeze beats on arrival (e.g. the sweep waterfall) use them to recover shift-free arrivals.
   */
  segmentOnsetShifts: ReadonlyMap<number, SegmentOnsetShift>;
}
