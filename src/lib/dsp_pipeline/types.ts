import type { State } from 'kalman-filter';

// ============================================================================
// WITSCHI ESCAPEMENT TEST MODES & AMPLITUDE TYPES
// ============================================================================

/** Witschi Chronoscope escapement test modes: Standard (Swiss Lever), Special 1 (Co-Axial), Special 2 (AP / Direct-Impulse) */
export type WitschiTestMode = 'standard' | 'special1' | 'special2';

export interface MicroCorridorClick {
  /** Rising-edge CFD-35 phase relative to cycle origin (ms in [0, 2*T0)) */
  onsetPhaseMs: number;
  /** Parabolically refined crest phase relative to cycle origin (ms in [0, 2*T0)) */
  peakPhaseMs: number;
  /** Offset of CFD-35 onset relative to P1 CFD-35 onset (ms; 0 for P1) */
  relOnsetMs: number;
  /** Peak height in comb-immune quiet-background sigma (Z-score) */
  z: number;
}

export type WitschiAmplitudeStatus = 'valid' | 'unavailable' | 'low-confidence' | 'insufficient-clicks' | 'out-of-range';

export type AmplitudeUncertaintySource = 'stft-floor' | 'epoch-spread' | 'parity-asymmetry';

export interface WitschiAmplitudeResult {
  status: WitschiAmplitudeStatus;
  testMode: WitschiTestMode;
  liftAngleDeg: number;
  /** Balance wheel half-swing amplitude in degrees (null when status !== 'valid') */
  amplitudeDeg: number | null;
  /** Combined 2.5 ms STFT floor + empirical spread uncertainty (+/- degrees, null when invalid) */
  uncertaintyDeg: number | null;
  /** Irreducible 2.5 ms STFT kernel floor contribution alone (+/- degrees) */
  stftFloorDeg: number | null;
  /** Even (Tick) amplitude in degrees, if computable */
  evenAmplitudeDeg: number | null;
  /** Odd (Tock) amplitude in degrees, if computable */
  oddAmplitudeDeg: number | null;
  /** Effective symmetric lift time (P1 CFD-35 -> Locking CFD-35) in ms */
  liftTimeMs: number | null;
  /** Even parity symmetric lift time (ms) */
  evenLiftTimeMs: number | null;
  /** Odd parity symmetric lift time (ms) */
  oddLiftTimeMs: number | null;
  /** Combined lift-time uncertainty (ms) */
  liftTimeUncertaintyMs: number | null;
  /** Empirical multi-epoch or split-half lift-time SE (ms) */
  epochLiftUncertaintyMs: number;
  /** Tick vs. Tock parity lift-time half-spread (ms) */
  parityLiftSpreadMs: number;
  /** Number of converged Micro epochs aggregated into this amplitude readout */
  epochCount: number;
  /** Dominant uncertainty contributor */
  dominantUncertaintySource: AmplitudeUncertaintySource;
  /** Concise explanation of status or active click pairing */
  reason: string;
}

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
}

export interface Stage2Fold2DResult extends Stage2CycleWindowFoldInternalResult {
  /** Raw unbiased per-bin folded profiles [numBins][numCycleBins] after per-bin `-cMed` comb removal */
  binProfiles: Float64Array[];
  /** Effective per-bin linear collapse weights applied to produce `profile` */
  wienerWeights: Float64Array;
  /** True when folded from Stage 1's 2D passband ring; false when falling back to 1D */
  used2D: boolean;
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
  /** Median watch-free comb template accumulated across passes */
  combTemplate: Float64Array;
  /** Conservative upper subtraction envelope (kept-tooth max + marginSigma dispersion) */
  combEnvelope: Float64Array;
  profMed: number;
  profSigma: number;
  cancelledHarmonics: number[];
  combSuppressionDb: number;
}

export interface StationaryCombModel {
  envelope: Float64Array;
  profSigma: number;
  cancelledHarmonics: number[];
  combSuppressionDb: number;
}

export interface Stage1Passband2DView {
  /** Frame-major Float32Array [numFrames * numBins] of per-bin soft-whitened log1p(u^2 / sqrt(u^2 + gamma^2)) */
  data: Float32Array;
  numFrames: number;
  numBins: number;
  minBin: number;
  baseFrameIndex: number;
  totalFrames: number;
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
  /** Optional rolling 2D passband ring (unified with Stage 1 fMinHz..fMaxHz) for locked 2D Wiener folding */
  passband2D?: Stage1Passband2DView;
}

export interface SubEpochFoldingOptions extends Partial<TwoPeakPickerParams>, Partial<Stage2CombConfig> {
  sampleRate?: number;
  bph?: number;
  /** Short Radon bootstrap chunk length in beats (defaults to DEFAULT_RADON_BOOTSTRAP_BEATS = 20) */
  bootstrapBeats?: number;
}

export interface SubEpochFoldingResult {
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
  coherentSnrGainDb: number;
  foldedPeakSnrDb: number;
  twoPeakConcentration: number;
  peakCorridorMs: number;
  combCancellationEnabled: boolean;
  combMaxHarmonic: number;
  cancelledCombHarmonics: number[];
  combSuppressionDb: number;
  /** Two-Peak Energy Concentration outcome: true when a Radon/block window locked onto Tick+Tock */
  hasGlobalEpochLock: boolean;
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
  chunkRadonRateSPerDay: number;
  chunkLockedPhaseMs: number;
  chunkSecondaryLockedPhaseMs: number;
  chunkFoldedBeatErrorMs: number;
  chunkEvenBinFloat: number;
  chunkOddBinFloat: number;
  chunkParityShiftSec: number;
  chunkFoldedPeakSnrDb: number;
  chunkTwoPeakConcentration: number;
  chunkHasEpochLock: boolean;
  chunkCancelledHarmonics: number[];
  chunkCombSuppressionDb: number;
}

export interface Stage2BootstrapFoldInput {
  candidateStartCycle?: number;
  hasGlobalEpochLock?: boolean;
  driftBinsPerSec?: number;
  refCenterTimeSec?: number;
  radonActive?: boolean;
  radonRateSPerDay?: number;
  cyclePeriodMs: number;
  tickPeriodMs: number;
  masterFoldedProfile: Float64Array;
  evenBinFloat: number;
  oddBinFloat: number;
  parityShiftSec: number;
}

// ============================================================================
// STAGE 3: CLOSED-LOOP MATCHED FILTER, 3-STATE KALMAN / PLL & ADAPTIVE 2D MICRO
// ============================================================================

export interface BeatLockTimelineSegment {
  state: BeatTrackerLockState;
  startTimeSec: number;
  endTimeSec: number;
  durationSec: number;
  beatCount: number;
}

/**
 * Pure watch beat data point output by Stage 3 (Watch Beat Point Extraction).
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
  /** Enable 2,000 Hz adaptive 2D Micro onset & amplitude refinement (defaults to true) */
  enableMicroOnsetBeatError?: boolean;
}

export type MicroBeatErrorConfidence = 'high' | 'low' | 'none';

export interface MicroConfidenceGateStatus {
  /** Gate 1: Split-Half Stability (|BE_A - BE_B| <= 0.25 ms AND min(rHalfLog_E, rHalfLog_O) >= 0.90) */
  splitHalfPassed: boolean;
  splitHalfBeatErrorDiffMs: number;
  splitHalfLogCorr: number;
  /** Gate 2: Pre-Onset Null Test H0 on [-10.0, -2.5] ms before P1 (preCoincZ <= 2.2 AND preCrossZ <= 2.5) */
  preOnsetPassed: boolean;
  preOnsetCoincZ: number;
  preOnsetCrossZ: number;
  /** Gate 3: Click Count & Dynamic-Range Power (min(N_E, N_O) >= 2; if N == 2 require Z_max >= 50 sigma) */
  clickPowerPassed: boolean;
  evenPeakCount: number;
  oddPeakCount: number;
  evenMaxZ: number;
  oddMaxZ: number;
  /** Gate 4: Background Cleanliness (quiet inter-beat bgMaxZ <= 4.0 sigma) */
  backgroundPassed: boolean;
  bgMaxZ: number;
}

export interface MicroOnsetFoldSnapshot {
  /** Contiguous locked segment ID this adaptive fold belongs to */
  segmentId: number;
  /** 0-based repeating Micro epoch pass index within this segmentId */
  passIndex?: number;
  /** First 2*T0 cycle index folded into this adaptive epoch */
  startCycle: number;
  /** Last 2*T0 cycle index folded into this adaptive epoch */
  endCycle: number;
  /** Epoch start timestamp in nominal sample-clock seconds */
  startTimeSec?: number;
  /** Epoch end timestamp in nominal sample-clock seconds */
  endTimeSec?: number;
  /** Total number of 2*T0 cycles accumulated */
  cycleCount: number;
  /** Full 2*T0 cycle duration in ms */
  cyclePeriodMs: number;
  /** Local Kalman single-beat period T_beat (ms) */
  beatPeriodMs: number;
  /** Baseline-subtracted 2,000 Hz 2D Wiener-collapsed profile F_micro(tau) */
  profile: Float64Array;
  /** Comb-immune quiet background sigma = max(MAD_sigma(bg), sigma_split) */
  baselineSigma: number;
  /** Tick (Even) Macro centroid corridor center (ms in [0, 2*T0)) */
  evenMacroPhaseMs: number;
  /** Tock (Odd) Macro centroid corridor center (ms in [0, 2*T0)) */
  oddMacroPhaseMs: number;
  /** Tick (Even) independent CFD-35 leading-edge onset phase (ms in [0, 2*T0)) */
  evenOnsetPhaseMs: number;
  /** Tock (Odd) independent CFD-35 leading-edge onset phase (ms in [0, 2*T0)) */
  oddOnsetPhaseMs: number;
  /** Tick (Even) burst span from CFD-35 onset to trailing click peak (ms) */
  evenBurstSpanMs: number;
  /** Tock (Odd) burst span from CFD-35 onset to trailing click peak (ms) */
  oddBurstSpanMs: number;
  /** Tick (Even) symmetric P1 CFD-35 -> terminal click CFD-35 lift time (ms) */
  evenLiftTimeMs?: number | null;
  /** Tock (Odd) symmetric P1 CFD-35 -> terminal click CFD-35 lift time (ms) */
  oddLiftTimeMs?: number | null;
  /** Detected Even (Tick) escapement sub-clicks in chronological order */
  evenClicks?: MicroCorridorClick[];
  /** Detected Odd (Tock) escapement sub-clicks in chronological order */
  oddClicks?: MicroCorridorClick[];
  /** Split-half A detected Even clicks (for empirical split-half amplitude uncertainty) */
  evenClicksA?: MicroCorridorClick[];
  /** Split-half B detected Even clicks */
  evenClicksB?: MicroCorridorClick[];
  /** Split-half A detected Odd clicks */
  oddClicksA?: MicroCorridorClick[];
  /** Split-half B detected Odd clicks */
  oddClicksB?: MicroCorridorClick[];
  /** Split-half corridor log-amplitude Pearson correlation min(rHalfLog_E, rHalfLog_O) in [0..1] */
  xcorrSimilarity: number;
  /** Intra-cycle drift-compensated CFD-35 Beat Error for this epoch (ms) */
  beatErrorMs: number;
  /** True only when all 4 statistical confidence gates pass */
  highConfidence: boolean;
  /** Number of locked 1x blocks accumulated into this epoch */
  accumulatedBlocks?: number;
  /** Total accumulated watch duration for this epoch (sec, capped at 30 s) */
  accumulatedDurationSec?: number;
  /** True once this epoch converged (all 4 gates passed) or reached the 30 s cap */
  isConverged?: boolean;
  /** True once this epoch has been finalized (emitted as an independent data point) */
  isFinal?: boolean;
  /** True when !highConfidence and Beat Error falls back cleanly to Macro Centroid */
  fallbackToCentroid?: boolean;
  /** Detailed pass/fail status and metrics for all 4 statistical confidence gates */
  gates?: MicroConfidenceGateStatus;
}

export interface WatchBeatPointExtractionResult {
  bph: number;
  bootstrapBeats: number;
  bootstrapCycles: number;
  nominalBeatIntervalSec: number;
  cyclePeriodMs: number;
  /** Total Stage 2 cycle-window folds invoked by Stage 3 in closed loop */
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
  /** Converged beat error estimate in ms (Micro onset when active & HIGH, else Macro centroid) */
  kalmanLockedBeatErrorMs: number;
  /** Unmodified Macro matched-filter/Kalman parity offset beat error in ms prior to Micro onset alignment */
  macroCentroidBeatErrorMs: number;
  /** Whether 2,000 Hz Micro leading-edge refinement was evaluated */
  microOnsetActive: boolean;
  /** Total Micro epoch snapshots available in the active projection */
  microSuperFoldCount: number;
  /** Number of finalized HIGH-confidence Micro epochs aggregated in the active projection */
  microConvergedEpochCount: number;
  /** Empirical Beat Error spread (ms) across in-window converged epochs (Student-t 95% SE for K>=2, split-half diff for K=1) */
  microEpochBeatErrorSpreadMs: number;
  /** Number of blocks currently accumulating in the next in-progress Micro epoch (0 when idle) */
  microInProgressBlocks?: number;
  /** Confidence of Micro leading-edge Beat Error ('high' when at least one in-window/segment epoch passed all 4 gates) */
  microBeatErrorConfidence: MicroBeatErrorConfidence;
  /** Median split-half corridor log-amplitude correlation in [0..1] */
  microXcorrSimilarity: number;
  /** Median Tick (Even) escapement burst span in ms */
  evenBurstSpanMs: number;
  /** Median Tock (Odd) escapement burst span in ms */
  oddBurstSpanMs: number;
  /** All valid 2,000 Hz Micro epoch snapshots across visible segments (for onset visualization) */
  microSuperFolds: MicroOnsetFoldSnapshot[];
  /** Representative 2,000 Hz Micro epoch snapshot for default onset visualization */
  microRepresentativeFold: MicroOnsetFoldSnapshot | null;
  /** Active epoch's 4-gate confidence diagnostics, if evaluated */
  microGates?: MicroConfidenceGateStatus | null;
  /** True when Micro confidence is low and Beat Error falls back to Macro Centroid */
  microFallbackToCentroid?: boolean;
  /** Computed Witschi balance amplitude & 2.5 ms STFT uncertainty floor for active testMode + liftAngleDeg */
  amplitude: WitschiAmplitudeResult;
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

// ============================================================================
// UNIFIED SOURCE-BLIND STREAMING DSP PIPELINE CONTRACT (STAGES 1 -> 2 -> 3)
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
}

export interface StreamedMacroBeat {
  blockIdx: number;
  cStart: number;
  cEnd: number;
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

export interface Stage3BlockEvent {
  blockIdx: number;
  cStart: number;
  cEnd: number;
  startTimeSec: number;
  endTimeSec: number;
  state: BeatTrackerLockState;
  beats: StreamedMacroBeat[];
  pllState: TimegrapherPllState;
  stage2ClosedLoopFoldCount: number;
  kalmanAlignedRowsCount: number;
  isPartialFlush: boolean;
}

export interface Stage3MicroEvent {
  segmentId: number;
  /** 0-based repeating Micro epoch pass index within this segmentId */
  passIndex: number;
  /** True once this epoch converged (4/4 gates passed), reached the 30 s cap, or finalized on flush */
  isFinal: boolean;
  snapshot: MicroOnsetFoldSnapshot;
  /** This epoch's Macro->Micro leading-edge onset shift in nominal seconds (0 on low-confidence fallback) */
  segmentShift: {
    deltaEvenSec: number;
    deltaOddSec: number;
  };
  segmentSummary: {
    highConfidence: boolean;
    xcorrSimilarity: number;
    evenBurstSpanMs: number;
    oddBurstSpanMs: number;
    fallbackToCentroid?: boolean;
    gates?: MicroConfidenceGateStatus;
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
  | { type: 'stage3-block'; block: Stage3BlockEvent }
  | { type: 'stage3-micro'; micro: Stage3MicroEvent }
  | { type: 'unfolded-cycle'; cycle: UnfoldedCycleEvent }
  | { type: 'pipeline-reset'; reason: 'bph-change' | 'manual'; bph: number; sampleRate: number };

export type PipelineStreamListener = (event: PipelineStreamEvent) => void;
