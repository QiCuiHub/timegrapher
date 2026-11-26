import type { State } from 'kalman-filter';

// ============================================================================
// 3-STATE KALMAN / 2ND-ORDER PLL STATE
// ============================================================================

export type KalmanState = State;

export type BeatTrackerLockState = 'locked' | 'searching';

export interface TimegrapherPllState {
  /** Nominal watch BPH (e.g., 21600) */
  bph: number;
  /** Nominal single-beat interval T0 in seconds */
  nominalBeatIntervalSec: number;
  /** Nominal full escapement cycle 2*T0 in seconds */
  cyclePeriodSec: number;
  /** State x[0]: Kalman/PLL Even-beat base arrival timestamp t_even (sec) */
  kalmanBaseTimeSec: number;
  /** State x[1]: Kalman/PLL single-beat period T_beat (sec) */
  kalmanPeriodSec: number;
  /** State x[2]: Kalman/PLL Even/Odd parity offset b_parity (sec) */
  kalmanParityOffsetSec: number;
  /** Active piercus/kalman-filter State instance holding 3x1 mean and 3x3 covariance matrix */
  kalmanState: KalmanState;
  /** Reference 2*T0 cycle index corresponding to kalmanBaseTimeSec */
  refCycle: number;
  /** Instantaneous PLL drift rate ((T0 - T_beat) / T0) * 86400 in s/day */
  driftRateSPerDay: number;
  /** Instantaneous PLL beat error |b_parity| * 1000 in ms */
  beatErrorMs: number;
  /** Current tracker lock state ('searching' | 'locked') */
  lockState: BeatTrackerLockState;
  /** Whether Stage 2 detected a global periodic epoch lock */
  hasGlobalEpochLock: boolean;
  /** Consecutive locked blocks in current tracking segment */
  segmentLockedBlocks: number;
  /** Consecutive missed blocks in current tracking segment */
  consecutiveMissBlocks: number;
  /** Configured short Radon bootstrap chunk length in beats (defaults to 20) */
  bootstrapBeats: number;
  /** Configured short Radon bootstrap chunk length in 2*T0 cycles (defaults to 10) */
  bootstrapCycles: number;
  /** Number of Radon Grid search bootstrap acquisitions performed */
  radonBootstrapCount: number;
  /** Whether Stage 2 has built and frozen canonical Even/Odd matched templates for locked PLL folding */
  hasFrozenTemplate: boolean;
  /** Total closed-loop Stage 2 cycle-window folds performed */
  stage2ClosedLoopFoldCount: number;
}

// ============================================================================
// STAGE 0: SAMPLE-CLOCK DRIFT CALIBRATION
// ============================================================================

export type SampleClockCompensationMode = 'auto' | 'manual' | 'bypass';
export type SampleClockStatus = 'standby' | 'warming-up' | 'calibrating' | 'locked' | 'manual' | 'bypassed';

export interface SampleClockObservation {
  contextTimeSec: number;
  performanceTimeMs: number;
}

export interface SampleClockCalibrationConfig {
  compensationMode: SampleClockCompensationMode;
  manualDriftPpm: number;
}

export interface SampleClockResidualPoint {
  elapsedSec: number;
  phaseErrorMs: number;
  fittedErrorMs: number;
}

export interface SampleClockCalibrationSnapshot {
  isRunning: boolean;
  status: SampleClockStatus;
  deviceLabel: string;
  nominalSampleRateHz: number;
  effectiveSampleRateHz: number;
  appliedDriftPpm: number;
  appliedBiasSPerDay: number;
  liveDriftPpm: number | null;
  liveUncertaintyPpm: number | null;
  slope: number;
  spanSec: number;
  observationCount: number;
  segmentCount: number;
  warmingUpSamples: number;
  config: SampleClockCalibrationConfig;
  residualTrace: SampleClockResidualPoint[];
  lastError: string | null;
}

export interface StampedBufferClock {
  deviceLabel: string;
  driftPpm: number | null;
  uncertaintyPpm: number | null;
}

export interface ResolvedBufferSampleClock {
  bufferDeviceLabel: string | null;
  nominalSampleRateHz: number;
  effectiveSampleRateHz: number;
  appliedDriftPpm: number;
  appliedBiasSPerDay: number;
  uncertaintyPpm: number | null;
  source: 'measured' | 'manual' | 'bypass' | 'nominal';
}

export interface SampleClockTimestampProvider {
  getOutputTimestamp: () => { contextTime?: number; performanceTime?: number };
}

export interface ClockSegment {
  points: Array<{ perfSec: number; ctxSec: number }>;
}

export type SampleClockSnapshotListener = (snapshot: SampleClockCalibrationSnapshot) => void;

// ============================================================================
// STAGE 1: SHORT-WINDOW STFT & SOFT SPECTRAL WHITENING
// ============================================================================

export interface SoftSpectralWhiteningOptions {
  sampleRate?: number;
  fMinHz?: number;
  fMaxHz?: number;
  whiteningGamma?: number;
  windowDurationMs?: number;
}

export interface SoftSpectralWhiteningResult {
  sampleRate: number;
  durationSec: number;
  fftSize: number;
  hopSize: number;
  frameRateHz: number;
  numFrames: number;
  fMinHz: number;
  fMaxHz: number;
  whiteningGamma: number;
  windowDurationMs: number;
  frameEnvelope: Float64Array;
  activePassbandBins: number;
}

// ============================================================================
// STAGE 2: 2xT0 CROSS-SPECTRUM CYCLE FOLDING & GLOBAL RADON ACQUISITION
// ============================================================================

export interface TwoPeakPickerParams {
  /** Minimum folded primary peak crest SNR (dB) required for "Found Candidate" */
  minPeakSnrDb: number;
  /** Minimum concentration C2 = (E_tick + E_tock) / E_total in [0..1] */
  minTwoPeakConcentration: number;
  /** Maximum half-cycle Beat Error (ms) when pairing Tick and Tock */
  maxBeatErrorMs: number;
  /** Half-width (ms) of Tick and Tock integration and centroid corridors */
  peakCorridorMs: number;
  /** Suprathreshold noise gate in MAD sigma above baseline floor */
  energyNoiseGateSigma: number;
}

export interface TwoPeakCandidateConfig extends Partial<TwoPeakPickerParams> {
  /** Optional phase hint (ms in [0, cyclePeriodMs)) to anchor the primary landmark */
  anchorHintPhaseMs?: number | null;
  /** Search radius (ms) around anchorHintPhaseMs (defaults to DEFAULT_STAGE2_ANCHOR_HINT_RADIUS_MS) */
  anchorHintRadiusMs?: number;
  /** Optional explicit minimum secondary peak SNR (dB) */
  minSecondaryPeakSnrDb?: number;
  /** Optional Radon-drifted single-beat period T_beat (ms) for intra-cycle beat-error compensation */
  expectedBeatPeriodMs?: number;
}

export interface TwoPeakCandidateEvaluation {
  primaryBin: number;
  secondaryBin: number;
  /** Canonical Even (Tick) sub-bin index in [0, N) */
  evenBinFloat: number;
  /** Canonical Odd (Tock) sub-bin index in [0, N) */
  oddBinFloat: number;
  /** Signed parity offset (sec) of Odd relative to Even + T0 */
  parityShiftSec: number;
  primaryPhaseMs: number;
  secondaryPhaseMs: number;
  beatErrorMs: number;
  primarySnrDb: number;
  secondarySnrDb: number;
  twoPeakConcentration: number;
  totalExcessEnergy: number;
  twoPeakExcessEnergy: number;
  passed: boolean;
}

export interface HarmonicCombParams {
  /** Minimum integer harmonic divisor m >= 3 of 2*T0 to cancel */
  minHarmonic: number;
  /** Maximum integer harmonic divisor m of 2*T0 to cancel */
  maxHarmonic: number;
  /** Dispersion margin in sigma added to the non-watch comb upper envelope */
  marginSigma: number;
}

export interface Stage2CombConfig {
  /** Enable sub-period harmonic comb cancellation (P_m = 2*T0 / m for m >= 3) */
  combCancellationEnabled: boolean;
  /** Minimum integer harmonic divisor m >= 3 for sub-period comb cancellation */
  combMinHarmonic: number;
  /** Maximum integer harmonic divisor m for sub-period comb cancellation */
  combMaxHarmonic: number;
  /** Tooth dispersion margin in sigma for sub-period comb cancellation */
  combMarginSigma: number;
}

export interface Stage2CycleWindowFoldRequest {
  startCycle: number;
  endCycle: number;
  centerCycle: number;
  /** Beat period in seconds; defaults to Stage 2's bootstrap/nominal period */
  beatPeriodSec?: number;
  numCycleBins?: number;
}

export interface Stage2CycleWindowFoldResult {
  profile: Float64Array;
  profMed: number;
  profSigma: number;
}

export interface Stage2CycleWindowFoldInternalResult extends Stage2CycleWindowFoldResult {
  cancelledHarmonics: number[];
  combSuppressionDb: number;
  stationaryComb: StationaryCombModel | null;
}

export interface HarmonicCombCancellationOptions extends Partial<HarmonicCombParams> {
  /** Full 2*T0 cycle period in milliseconds */
  cyclePeriodMs: number;
  /** Whether sub-period harmonic comb cancellation is enabled (defaults to true) */
  enabled?: boolean;
  /** Maximum number of independent comb harmonics to cancel per profile (defaults to 2) */
  maxPasses?: number;
}

export interface HarmonicCombCancellationResult {
  profile: Float64Array;
  combTemplate: Float64Array;
  /** Pure periodic upper-bound gate envelope used for stationary per-cycle adaptive shrinkage */
  combUpperEnvelope: Float64Array;
  profMed: number;
  profSigma: number;
  cancelledHarmonics: number[];
  combSuppressionDb: number;
}

export interface StationaryCombModel {
  median: Float64Array;
  upper: Float64Array;
  profSigma: number;
  cancelledHarmonics: number[];
  combSuppressionDb: number;
}

export interface CombCandidate {
  m: number;
  Lm: number;
  Um: number;
  cm: Float64Array;
  um: Float64Array;
  toothSigma: Float64Array;
  baseCm: number;
  sigmaCm: number;
  score: number;
}

export interface Stage1WhiteningInput {
  sampleRate?: number;
  durationSec?: number;
  frameEnvelope: Float64Array;
  frameRateHz: number;
  fftSize?: number;
  hopSize?: number;
  windowDurationMs?: number;
  /** Global frame index corresponding to frameEnvelope[0] when backed by a sliding buffer */
  baseFrameIndex?: number;
  /** Total frames emitted since stream t = 0 (>= baseFrameIndex + frameEnvelope.length) */
  totalFrames?: number;
}

export interface SubEpochFoldingOptions extends Partial<TwoPeakPickerParams>, Partial<Stage2CombConfig> {
  sampleRate?: number;
  bph?: number;
  /** Short Radon bootstrap chunk length in beats (defaults to DEFAULT_RADON_BOOTSTRAP_BEATS = 20) */
  bootstrapBeats?: number;
}

export interface SubEpochFoldingResult extends TwoPeakPickerParams, Stage2CombConfig {
  bph: number;
  durationSec: number;
  tickPeriodMs: number;
  cyclePeriodMs: number;
  bootstrapBeats: number;
  bootstrapCycles: number;
  candidateStartCycle: number;
  candidateEndCycle: number;
  radonCandidateAttempts: number;
  numBeatsTotal: number;
  masterFoldedProfile: Float64Array;
  masterBaselineFloor: number;
  lockedPhaseMs: number;
  secondaryLockedPhaseMs: number;
  foldedBeatErrorMs: number;
  evenBinFloat: number;
  oddBinFloat: number;
  parityShiftSec: number;
  coherentSnrGainDb: number;
  foldedPeakSnrDb: number;
  twoPeakConcentration: number;
  cancelledCombHarmonics: number[];
  combSuppressionDb: number;
  /** Two-Peak Energy Concentration outcome: true when a Radon/block window locked onto Tick+Tock */
  hasGlobalEpochLock: boolean;
  driftBinsPerSec: number;
  refCenterTimeSec: number;
  radonActive: boolean;
  radonWindowSec: number;
  radonRateSPerDay: number;
}

export interface Stage2RadonChunkEvaluation {
  startCycle: number;
  endCycle: number;
  chunkMasterProfile: Float64Array;
  chunkMasterSigma: number;
  chunkRefCenterTimeSec: number;
  chunkDriftBinsPerSec: number;
  chunkRadonActive: boolean;
  chunkRadonWindowSec: number;
  chunkRadonRateSPerDay: number;
  chunkLockedPhaseMs: number;
  chunkSecondaryLockedPhaseMs: number;
  chunkFoldedBeatErrorMs: number;
  chunkEvenBinFloat: number;
  chunkOddBinFloat: number;
  chunkParityShiftSec: number;
  chunkFoldedPeakSnrDb: number;
  chunkSecondaryPeakSnrDb: number;
  chunkTwoPeakConcentration: number;
  chunkHasEpochLock: boolean;
  chunkCancelledHarmonics: number[];
  chunkCombSuppressionDb: number;
}

export interface Stage2BootstrapFoldInput extends Partial<
  Pick<
    SubEpochFoldingResult,
    'candidateStartCycle' | 'hasGlobalEpochLock' | 'driftBinsPerSec' | 'refCenterTimeSec' | 'radonActive' | 'radonRateSPerDay'
  >
> {
  cyclePeriodMs: number;
  tickPeriodMs: number;
  masterFoldedProfile: Float64Array;
  evenBinFloat: number;
  oddBinFloat: number;
  parityShiftSec: number;
}

// ============================================================================
// STAGE 4: CLOSED-LOOP MATCHED FILTER & 3-STATE KALMAN / 2ND-ORDER PLL
// ============================================================================

export interface BeatLockTimelineSegment {
  state: BeatTrackerLockState;
  startTimeSec: number;
  endTimeSec: number;
  durationSec: number;
  startBeatIndex: number;
  endBeatIndex: number;
  beatCount: number;
}

/**
 * Pure watch beat data point output by Stage 4 (Watch Beat Point Extraction).
 * Contains only extracted timing, amplitude, and Kalman/PLL lock state coordinates (no regression fit state).
 */
export interface WatchBeatDataPoint {
  beatIndex: number;
  parity: 'even' | 'odd';
  /** Contiguous locked tracking segment index (increments on re-acquisition after lock loss) */
  segmentId?: number;
  arrivalTimeSec: number;
  nominalTimeSec: number;
  phaseDeviationMs: number;
  peakAmplitude: number;
  matchedFilterCorr?: number;
}

export interface WatchBeatPointExtractionOptions {
  bph?: number;
  /** Non-overlapping block size in 2xT0 cycles fed to the Kalman filter (defaults to bootstrapCycles) */
  kalmanBlockCycles?: number;
  /** Single-beat arrival measurement std in ms before block folding (defaults to 0.40 ms) */
  singleBeatMeasStdMs?: number;
  /** Random-walk phase process noise std per beat in ms (defaults to 0.030 ms) */
  processPhaseNoiseMsPerBeat?: number;
  /** Random-walk rate process noise std per sqrt(beat) in s/day (defaults to 1.5 s/day) */
  processRateNoiseSPerDayPerBeat?: number;
  /** Random-walk parity process noise std per beat in ms (defaults to 0.002 ms) */
  processParityNoiseMsPerBeat?: number;
  /** Prior initial rate std in s/day */
  initRateStdSPerDay?: number;
  /** 1D Kalman innovation & corridor gate threshold in sigma (defaults to DETECTION_GATE_SIGMA = 3.5) */
  innovationGateSigma?: number;
  /** Minimum matched-filter normalized cross-correlation required for beat lock (defaults to 0.60) */
  minMatchedFilterNcc?: number;
  /** Enable 2,000 Hz 3x super-folded cross-parity Micro onset beat-error refinement (defaults to true) */
  enableMicroOnsetBeatError?: boolean;
}

export type MicroBeatErrorConfidence = 'high' | 'low' | 'none';

export interface MicroOnsetFoldSnapshot {
  /** Contiguous locked segment ID this super-fold belongs to */
  segmentId: number;
  /** First 2*T0 cycle index folded into this super-fold */
  startCycle: number;
  /** Last 2*T0 cycle index folded into this super-fold */
  endCycle: number;
  /** Number of 2*T0 cycles folded (endCycle - startCycle + 1) */
  cycleCount: number;
  /** Effective fold sample rate in Hz (e.g., 2,000 Hz -> 0.5 ms/bin) */
  foldRateHz: number;
  /** Full 2*T0 cycle duration in ms */
  cyclePeriodMs: number;
  /** Local Kalman single-beat period T_beat used to de-slope this super-fold (ms) */
  beatPeriodMs: number;
  /** Baseline-subtracted 2,000 Hz de-sloped, comb-cancelled folded profile F_2k(tau) */
  profile: Float64Array;
  /** Quiet inter-beat background MAD sigma (above 0 baseline) */
  baselineSigma: number;
  /** Tick (Even) Macro centroid corridor center (ms in [0, 2*T0)) */
  evenMacroPhaseMs: number;
  /** Tock (Odd) Macro centroid corridor center (ms in [0, 2*T0)) */
  oddMacroPhaseMs: number;
  /** Tick (Even) cross-parity anchored unlocking onset phase (ms in [0, 2*T0)) */
  evenOnsetPhaseMs: number;
  /** Tock (Odd) cross-parity anchored unlocking onset phase (ms in [0, 2*T0)) */
  oddOnsetPhaseMs: number;
  /** Tick (Even) burst span from onset crossing to trailing click peak (ms) */
  evenBurstSpanMs: number;
  /** Tock (Odd) burst span from onset crossing to trailing click peak (ms) */
  oddBurstSpanMs: number;
  /** Normalized Tick-vs-Tock saturated-presence cross-correlation similarity in [0..1] */
  xcorrSimilarity: number;
  /** Intra-cycle drift-compensated Beat Error for this super-fold pass (ms) */
  beatErrorMs: number;
  /** Whether Tick/Tock saturated-presence similarity meets STAGE4_MICRO_MIN_XCORR_SIMILARITY */
  highConfidence: boolean;
}

export interface WatchBeatPointExtractionResult {
  bph: number;
  bootstrapBeats: number;
  bootstrapCycles: number;
  nominalBeatIntervalSec: number;
  cyclePeriodMs: number;
  /** Total Stage 2 cycle-window folds invoked by Stage 4 in closed loop */
  stage2ClosedLoopFoldCount: number;
  /** Number of post-bootstrap cycle blocks aligned via Kalman phase metrics */
  kalmanAlignedRowsCount: number;
  totalBeats: number;
  evenBeatCount: number;
  oddBeatCount: number;
  phaseSpreadMadMs: number;
  /** Mean Normalized Cross-Correlation R_k(delta_tau*) from the Sliding Matched Filter */
  meanMatchedFilterCorr: number;
  /** Converged Kalman / PLL instantaneous rate estimate in s/day */
  kalmanLockedRateSPerDay: number;
  /** Converged beat error estimate in ms (Micro cross-parity onset when active, else Macro centroid) */
  kalmanLockedBeatErrorMs: number;
  /** Unmodified Macro matched-filter/Kalman parity offset beat error in ms prior to Micro onset alignment */
  macroCentroidBeatErrorMs: number;
  /** Whether 2,000 Hz Micro cross-parity onset refinement was applied */
  microOnsetActive: boolean;
  /** Total 3x super-folds evaluated across locked segments */
  microSuperFoldCount: number;
  /** Confidence of Micro cross-parity Beat Error ('high' when xcorrSimilarity >= STAGE4_MICRO_MIN_XCORR_SIMILARITY) */
  microBeatErrorConfidence: MicroBeatErrorConfidence;
  /** Median normalized Tick-vs-Tock saturated-presence cross-correlation similarity in [0..1] */
  microXcorrSimilarity: number;
  /** Median Tick (Even) escapement burst span in ms */
  evenBurstSpanMs: number;
  /** Median Tock (Odd) escapement burst span in ms */
  oddBurstSpanMs: number;
  /** All valid 2,000 Hz 3x super-fold snapshots across locked segments (for onset visualization) */
  microSuperFolds: MicroOnsetFoldSnapshot[];
  /** Representative 2,000 Hz super-fold snapshot for default onset visualization */
  microRepresentativeFold: MicroOnsetFoldSnapshot | null;
  /** Number of beats where the Kalman/PLL tracker is locked */
  lockedBeatCount: number;
  /** Fraction of duration in locked state [0..1] */
  lockRatio: number;
  /** Timestamp (seconds) when the tracker first achieved lock, or null if never locked */
  lockAcquisitionTimeSec: number | null;
  /** Continuous timeline segments indicating SEARCHING vs LOCKED intervals across the buffer */
  lockTimeline: BeatLockTimelineSegment[];
  /** Pure extracted watch beat data points */
  points: WatchBeatDataPoint[];
  /** Local 3-State Kalman / 2nd-Order PLL state snapshot */
  pllState: TimegrapherPllState;
}

export interface MicroPassShift {
  deltaEvenSec: number;
  deltaOddSec: number;
  evenSpanMs: number;
  oddSpanMs: number;
  xcorrSimilarity: number;
  highConfidence: boolean;
}

// ============================================================================
// UNIFIED SOURCE-BLIND STREAMING DSP PIPELINE CONTRACT (STAGES 1 -> 2 -> 4)
// ============================================================================

export interface StreamPipelineConfig
  extends SoftSpectralWhiteningOptions, Partial<TwoPeakPickerParams>, Partial<Stage2CombConfig>, WatchBeatPointExtractionOptions {
  /** Nominal hardware/clip PCM sample rate in Hz */
  sampleRate?: number;
  /** Target watch beat rate in beats per hour (BPH) */
  bph?: number;
  /** Radon bootstrap and default Kalman fold block length in beats (M) */
  bootstrapBeats?: number;
}

export interface Stage1StreamMeta {
  sampleRate: number;
  durationSec: number;
  fftSize: number;
  hopSize: number;
  frameRateHz: number;
  numFrames: number;
  fMinHz: number;
  fMaxHz: number;
  whiteningGamma: number;
  windowDurationMs: number;
  activePassbandBins: number;
}

export interface Stage2FoldEvent extends SubEpochFoldingResult {
  /** True when emitted from a locked Kalman block fold rather than Radon acquisition */
  isLiveBlockFold: boolean;
  /** True when emitted from flush() on a partial trailing block (< 50% of configured blockCycles) */
  isPartialFlush: boolean;
  /** Number of 2*T0 cycles folded in this event */
  foldedCycles: number;
}

export interface StreamedMacroBeat {
  blockIdx: number;
  cStart: number;
  cEnd: number;
  cMid: number;
  kalmanPeriodSec: number;
  segmentId: number;
  /** Integer physical watch beat grid index (2 * watchCycleIdx + 0|1) */
  gridIndex: number;
  parity: 'even' | 'odd';
  /** Unshifted Macro arrival timestamp in nominal sample-clock seconds */
  nominalArrivalSec: number;
  amplitude: number;
  ncc: number;
}

export interface Stage4BlockEvent {
  blockIdx: number;
  cStart: number;
  cEnd: number;
  cMid: number;
  startTimeSec: number;
  endTimeSec: number;
  state: BeatTrackerLockState;
  beats: StreamedMacroBeat[];
  pllState: TimegrapherPllState;
  stage2ClosedLoopFoldCount: number;
  kalmanAlignedRowsCount: number;
  isPartialFlush: boolean;
}

export interface Stage4MicroEvent {
  segmentId: number;
  /** 0-based super-fold pass index within this segmentId */
  passIndex: number;
  /** True once this pass spans a full STAGE4_MICRO_SUPERFOLD_BLOCKS (3) blocks or is finalized on flush */
  isFinal: boolean;
  snapshot: MicroOnsetFoldSnapshot;
  /** Segment-wide converged median Macro->Micro onset shift in nominal seconds */
  segmentShift: {
    deltaEvenSec: number;
    deltaOddSec: number;
  };
  segmentSummary: {
    highConfidence: boolean;
    xcorrSimilarity: number;
    evenBurstSpanMs: number;
    oddBurstSpanMs: number;
  };
}

export interface StreamedUnfoldedBeat {
  cycleIndex: number;
  segmentId: number;
  /** Integer physical watch beat grid index (2 * watchCycleIdx + 0|1) */
  gridIndex: number;
  parity: 'even' | 'odd';
  /** Unshifted Macro arrival timestamp measured on a single 0x unfolded cycle (nominal sec) */
  nominalArrivalSec: number;
  amplitude: number;
  ncc: number;
}

export interface UnfoldedCycleEvent {
  cycleIndex: number;
  /** Visual-only 0x unfolded matched-filter beat detections (0, 1, or 2 beats; never used for Kalman or OLS) */
  beats: StreamedUnfoldedBeat[];
}

export type PipelineStreamEvent =
  | { type: 'stage1-meta'; meta: Stage1StreamMeta }
  | { type: 'stage2-fold'; fold: Stage2FoldEvent }
  | { type: 'stage4-block'; block: Stage4BlockEvent }
  | { type: 'stage4-micro'; micro: Stage4MicroEvent }
  | { type: 'unfolded-cycle'; cycle: UnfoldedCycleEvent }
  | { type: 'pipeline-reset'; reason: 'bph-change' | 'manual'; bph: number; sampleRate: number };

export type PipelineStreamListener = (event: PipelineStreamEvent) => void;
