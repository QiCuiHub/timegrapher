import type { SampleClockCalibrationConfig } from './types';

// ============================================================================
// 1. PRIMARY PHYSICAL & DETECTION PRIMITIVES (THE MAIN KNOBS)
//    Adjusting values here automatically scales all derived stage constants below.
// ============================================================================

// -- Watch & Audio Capture Geometry --
/** Nominal default mechanical watch beat rate (beats per hour) */
export const DEFAULT_WATCH_BPH = 21600;
/** Default nominal audio capture sample rate (Hz) */
export const DEFAULT_SAMPLE_RATE_HZ = 48000;
/** Full mechanical escapement acoustic burst width (unlock -> impulse -> drop, in ms) */
export const TICK_BURST_WIDTH_MS = 16.0;
/** Maximum watch drift rate capture range for Radon search (+/- s/day) */
export const MAX_WATCH_DRIFT_S_PER_DAY = 400;
/** Default maximum horological Beat Error (ms) around T0 when pairing Tick and Tock */
export const DEFAULT_STAGE2_MAX_BEAT_ERROR_MS = 10.0;
/** Upper interference frequency ceiling (Hz) for comb cancellation (covers 48/50/60 Hz) */
export const MAX_COMB_INTERFERENCE_HZ = 72;

// -- Envelope Resolution, Passband & Integration Window --
/** Default lower passband cutoff for soft spectral whitening (Hz) */
export const DEFAULT_STAGE1_FMIN_HZ = 4000;
/** Default upper passband cutoff for soft spectral whitening (Hz) */
export const DEFAULT_STAGE1_FMAX_HZ = 16000;
/** Default soft-whitening noise floor regularization multiplier gamma */
export const DEFAULT_WHITENING_GAMMA = 3.0;
/** Default STFT analysis Hann window duration (ms) */
export const DEFAULT_STAGE1_WINDOW_DURATION_MS = 2.5;
/** Native Stage 1 STFT frame rate and Stage 2-4 cycle-folding rate (Hz; 0.5 ms/bin) */
export const DEFAULT_STAGE2_FOLD_RATE_HZ = 2000;
/** Default Radon bootstrap & cycle-window fold length in beats (20 beats = 10 cycles of 2*T0) */
export const DEFAULT_RADON_BOOTSTRAP_BEATS = 20;

// -- Detection & Outlier Gating Strictness --
/** Unified outlier / false-alarm detection threshold in sigma (~0.05-0.1% Gaussian tail) */
export const DETECTION_GATE_SIGMA = 3.5;
/** Default minimum folded Tick crest SNR above MAD noise floor (dB; ~2x amplitude) */
export const DEFAULT_STAGE2_MIN_PEAK_SNR_DB = 6.0;
/** Default minimum fraction C2 = (E_tick + E_tock) / E_total inside Tick+Tock corridors */
export const DEFAULT_STAGE2_MIN_TWO_PEAK_CONCENTRATION = 0.55;
/** Default suprathreshold gate in noise sigma above floor for centroid and C2 integration */
export const DEFAULT_STAGE2_ENERGY_NOISE_SIGMA = 2.0;

// ============================================================================
// 2. NON-TUNABLE PHYSICAL UNITS, MATH IDENTITIES & NUMERICAL GUARDS
// ============================================================================

/** Number of seconds in an hour (for BPH-to-period conversions) */
export const SECONDS_PER_HOUR = 3600;
/** Number of seconds in a 24-hour day (for s/day rate conversions) */
export const SECONDS_PER_DAY = 86400;
/** Milliseconds per second */
export const MS_PER_SEC = 1000;
/** Parts-per-million scale factor (1 = 1,000,000 ppm) */
export const PPM_SCALE = 1e6;
/** Inverse parts-per-million scale factor (1 ppm = 1e-6 fractional offset) */
export const PPM_TO_FRACTION = 1e-6;
/** Conversion factor from drift slope in ms/s to s/day (1 ms/s = 86.4 s/day) */
export const MS_PER_SEC_TO_SEC_PER_DAY = SECONDS_PER_DAY / MS_PER_SEC;
/** Number of single escapement beats (Tick + Tock) in one full 2*T0 cycle */
export const STAGE2_BEATS_PER_CYCLE = 2;
/** Half-cycle Voronoi partition search radius as a fraction of full 2*T0 cycle bins (+/- N/4) */
export const STAGE2_OPPOSITE_VORONOI_HALF_FRACTION = 0.25;
/** Gaussian consistency scale factor converting MAD to standard deviation */
export const MAD_TO_STD_FACTOR = 1.4826;
/** Exact Rayleigh median factor sqrt(ln 2) converting median STFT magnitude to noise sigma */
export const RAYLEIGH_MEDIAN_FACTOR = Math.sqrt(Math.LN2);
/** Exact standard normal two-sided 95% quantile z_{0.975} */
export const NORMAL_CONFIDENCE_95_Z = 1.959963984540054;

/** Shared numerical guard for time deltas and small positive denominators (sec) */
export const EPS_TIME_SEC = 1e-6;
/** Shared numerical floor for STFT/folded profile noise standard deviations */
export const EPS_NOISE_FLOOR = 1e-7;
/** Shared numerical floor for MAD sigma and tie-break tolerances */
export const EPS_SIGMA = 1e-9;
/** Shared numerical guard for matrix/norm/OLS denominators and strict concavity checks */
export const EPS_DENOM = 1e-12;
/** Shared numerical floor for variance denominators (EPS_DENOM^2) */
export const EPS_VARIANCE = 1e-24;

// ============================================================================
// 3. DERIVED PIPELINE PARAMETERS (COMPUTED FROM SECTION 1 PRIMITIVES)
// ============================================================================

// -- Derived Time & Resolution Scales --
/** Envelope frame hop resolution (ms/bin) derived from fold rate (0.5 ms at 2,000 Hz) */
export const ENVELOPE_HOP_MS = MS_PER_SEC / DEFAULT_STAGE2_FOLD_RATE_HZ;
/** Fallback 2*T0 cycle period in ms derived from DEFAULT_WATCH_BPH */
export const DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS = (STAGE2_BEATS_PER_CYCLE * SECONDS_PER_HOUR * MS_PER_SEC) / DEFAULT_WATCH_BPH;
/** Fallback single-beat Tick period in ms derived from DEFAULT_WATCH_BPH */
export const DEFAULT_STAGE2_FALLBACK_TICK_PERIOD_MS = DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS / STAGE2_BEATS_PER_CYCLE;
/** Nominal bootstrap window duration (sec) derived from bootstrapBeats at default BPH (~3.33 s) */
export const BOOTSTRAP_WINDOW_SEC = (DEFAULT_RADON_BOOTSTRAP_BEATS * DEFAULT_STAGE2_FALLBACK_TICK_PERIOD_MS) / MS_PER_SEC;

// -- Derived from TICK_BURST_WIDTH_MS (16 ms) --
/** Default half-width (ms) of Tick and Tock integration/centroid corridors (0.625x burst = 10 ms) */
export const DEFAULT_STAGE2_PEAK_CORRIDOR_MS = 0.625 * TICK_BURST_WIDTH_MS;
/** Default search half-width (ms) when snapping primary peak around an anchor hint (1x burst = 16 ms) */
export const DEFAULT_STAGE2_ANCHOR_HINT_RADIUS_MS = TICK_BURST_WIDTH_MS;
/** Leading-edge lag offset (ms) when slicing Stage 2 matched-filter templates (-0.875x burst = -14 ms) */
export const STAGE2_TEMPLATE_MIN_LAG_MS = -0.875 * TICK_BURST_WIDTH_MS;
/** Trailing-edge lag offset (ms) when slicing Stage 2 matched-filter templates (+0.875x burst = +14 ms) */
export const STAGE2_TEMPLATE_MAX_LAG_MS = 0.875 * TICK_BURST_WIDTH_MS;
/** Leading buffer edge guard (sec) excluding beats too close to t = 0 (0.25x burst = 4 ms) */
export const DEFAULT_STAGE4_MIN_BEAT_TIME_SEC = (0.25 * TICK_BURST_WIDTH_MS) / MS_PER_SEC;
/** Trailing buffer edge guard (sec) excluding truncated beats near end-of-clip (1x burst = 16 ms) */
export const DEFAULT_STAGE4_END_GUARD_SEC = TICK_BURST_WIDTH_MS / MS_PER_SEC;
/** Quiet inter-beat background exclusion half-width around Macro centers (1.25x burst = 20 ms) */
export const STAGE4_MICRO_BG_MASK_MS = 1.25 * TICK_BURST_WIDTH_MS;
/** Half-width (ms) of Tick/Tock saturated-presence cross-correlation window (1.125x burst = 18 ms) */
export const STAGE4_MICRO_XCORR_HALF_WINDOW_MS = 1.125 * TICK_BURST_WIDTH_MS;
/** Maximum Beat Error search lag (ms) for Tick/Tock saturated-presence cross-correlation */
export const STAGE4_MICRO_XCORR_MAX_LAG_MS = DEFAULT_STAGE2_MAX_BEAT_ERROR_MS;

// -- Derived from ENVELOPE_HOP_MS (0.5 ms) & STFT Window (2.5 ms) --
/** Local Rayleigh noise-floor block span (2.5 s, paired with 1.25 s 50%-overlapped causal updates) */
export const STAGE1_LOCAL_NOISE_BLOCK_SEC = 2.5;
/** Coarse Radon velocity grid step smear across window (0.65 bins = 0.325 ms) */
export const STAGE2_RADON_COARSE_STEP_MS = 0.65 * ENVELOPE_HOP_MS;
/** Default single-beat arrival measurement noise std before block folding (0.8 bins = 0.40 ms) */
export const DEFAULT_STAGE4_SINGLE_BEAT_MEAS_STD_MS = 0.8 * ENVELOPE_HOP_MS;
/** Initial Kalman prior phase uncertainty std on t_even from Stage 2 fold (2 bins = 1.0 ms) */
export const DEFAULT_STAGE4_INIT_PHASE_STD_SEC = (2.0 * ENVELOPE_HOP_MS) / MS_PER_SEC;
/** Initial Kalman prior parity-offset uncertainty std from Stage 2 fold (1.6 bins = 0.8 ms) */
export const DEFAULT_STAGE4_INIT_PARITY_STD_SEC = (1.6 * ENVELOPE_HOP_MS) / MS_PER_SEC;

// -- Derived from MAX_WATCH_DRIFT_S_PER_DAY (400 s/day) --
/** Maximum Radon drift velocity sweep bound in ms/s (+/-400 s/day ≈ +/-4.63 ms/s) */
export const STAGE2_RADON_MAX_DRIFT_MS_PER_SEC = MAX_WATCH_DRIFT_S_PER_DAY / MS_PER_SEC_TO_SEC_PER_DAY;
/** Prior initial drift-rate std (s/day) for Stage 4 Kalman filter (10% of max capture range = 40 s/day) */
export const DEFAULT_STAGE4_INIT_RATE_STD_S_PER_DAY = 0.1 * MAX_WATCH_DRIFT_S_PER_DAY;

// -- Derived from MAX_COMB_INTERFERENCE_HZ (72 Hz) --
/** Aggressive upper interference frequency ceiling (Hz) covering 100/120 Hz rectified harmonics */
export const AGGRESSIVE_COMB_INTERFERENCE_HZ = 125;
/** Derives the max harmonic order m needed to cover maxFreqHz (default 72 Hz) for a given 2*T0 cycle */
export function deriveCombMaxHarmonic(cyclePeriodMs: number, maxFreqHz = MAX_COMB_INTERFERENCE_HZ): number {
  return Math.ceil((maxFreqHz * cyclePeriodMs) / MS_PER_SEC - EPS_SIGMA);
}
/** Default maximum harmonic divisor m_max at DEFAULT_WATCH_BPH (24 at 21,600 BPH -> 72 Hz) */
export const DEFAULT_STAGE2_COMB_MAX_HARMONIC = deriveCombMaxHarmonic(DEFAULT_STAGE2_FALLBACK_CYCLE_PERIOD_MS);

// -- Derived from DETECTION_GATE_SIGMA (3.5) & DEFAULT_STAGE2_MIN_PEAK_SNR_DB (6.0 dB) --
/** Default floor for minimum folded Tock crest SNR above MAD noise floor (0.5x primary = 3.0 dB) */
export const DEFAULT_STAGE2_MIN_SECONDARY_PEAK_SNR_DB = 0.5 * DEFAULT_STAGE2_MIN_PEAK_SNR_DB;
/** Default minimum crest Z-score above median required before invoking FFT autocorrelation comb checks */
export const DEFAULT_STAGE2_COMB_DETECTION_SIGMA = DETECTION_GATE_SIGMA;
/** Finite-teeth Z-score threshold base for comb candidate validation */
export const STAGE2_COMB_FINITE_TEETH_Z_BASE = DETECTION_GATE_SIGMA;

// ============================================================================
// 4. INTERNAL ALGORITHM HEURISTICS, CLAMP BOUNDS & STAGE 0 CONFIG
//    (Internal implementation parameters — rarely need manual adjustment)
// ============================================================================

// -- Stage 0: Sample-Clock Drift Calibration --
/** Default configuration for sample-clock drift calibration */
export const DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG: SampleClockCalibrationConfig = {
  compensationMode: 'auto',
  manualDriftPpm: 0,
};
/** Synchronous AudioContext.getOutputTimestamp() polling interval while mic is active (ms) */
export const STAGE0_POLL_INTERVAL_MS = 250;
/** Rolling observation window cap (10 min at 4 Hz) */
export const STAGE0_MAX_WINDOW_SAMPLES = 2400;
/** Audio dropout / tab-suspend step threshold for segment splitting (sec; 10 ms) */
export const STAGE0_MAX_STEP_SEC = 0.01;
/** Physical plausibility ceiling for crystal oscillator drift (0.2% = 2000 ppm) */
export const STAGE0_MAX_PLAUSIBLE_DRIFT_PPM = 2000;
/** Maximum live OLS standard error (ppm; ~0.43 s/day) required before locking auto drift */
export const STAGE0_MAX_LOCK_UNCERTAINTY_PPM = 5.0;
/** Maximum number of points emitted in the downsampled Stage 0 residual phase trace */
export const STAGE0_MAX_RESIDUAL_TRACE_POINTS = 180;

// -- Stage 1: STFT & Soft Spectral Whitening Internals --
/** Passband quantile used as the reference noise floor (80th percentile) */
export const STAGE1_REF_SIGMA_QUANTILE = 0.8;
/** Dead-stopband cutoff ratio (-40 dB below 80th-percentile passband floor) zeroing invSigma on upsampled mics */
export const STAGE1_DEAD_BIN_RATIO = 0.01;
/** Live-bin safety floor ratio (-26 dB below 80th-percentile passband floor) */
export const STAGE1_MIN_SIGMA_RATIO = 0.05;

// -- Stage 2: Folding, Picker Bounds, Comb Cancellation & Radon Internals --
/** Minimum profile bin count required for Stage 2 two-peak folding evaluation */
export const STAGE2_MIN_PROFILE_BINS = 16;
/** Minimum number of phase bins in a folded 2*T0 cycle profile */
export const STAGE2_MIN_CYCLE_BINS = 64;
/** Minimum supported PCM sample rate in Stage 2 (Hz) */
export const STAGE2_MIN_SAMPLE_RATE_HZ = 1000;
/** Default Stage 1 FFT size fallback when omitted on Stage1WhiteningInput */
export const STAGE2_DEFAULT_S1_FFT_SIZE = 128;
/** Minimum Stage 1 FFT size guard in Stage 2 */
export const STAGE2_MIN_S1_FFT_SIZE = 16;
/** Lower clamp on Radon bootstrap chunk length (beats) */
export const STAGE2_MIN_BOOTSTRAP_BEATS = 3;
/** Upper clamp on Radon bootstrap chunk length (beats) */
export const STAGE2_MAX_BOOTSTRAP_BEATS = 40;
/** Per-cycle amplitude clip multiplier relative to median cycle peak before folding */
export const STAGE2_CYCLE_CLIP_PEAK_MULTIPLIER = 2.0;
/** Default ratio of secondary-to-primary peak SNR threshold */
export const DEFAULT_STAGE2_SECONDARY_SNR_RATIO = 0.6;
/** Shared clamp bounds for Stage 2 Two-Peak Picker parameters (consumed by DSP and UI) */
export const STAGE2_TWO_PEAK_PARAM_BOUNDS = {
  minPeakSnrDb: { min: 0.5, max: 120.0 },
  minSecondaryPeakSnrDb: { min: 0.5, max: 120.0 },
  minTwoPeakConcentration: { min: 0.05, max: 0.98 },
  maxBeatErrorMs: { min: 0.5, max: 60.0 },
  peakCorridorMs: { min: 2.0, max: 25.0 },
  energyNoiseGateSigma: { min: 0.5, max: 6.0 },
  anchorHintRadiusMs: { min: 1.0, max: 60.0 },
} as const;
/** Default Stage 2 sub-period harmonic comb cancellation enabled state */
export const DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED = true;
/** Default minimum harmonic divisor m_min for Stage 2 sub-period comb cancellation (m >= 3 preserves Tick+Tock) */
export const DEFAULT_STAGE2_COMB_MIN_HARMONIC = 3;
/** Default tooth dispersion margin (sigma) for Stage 2 sub-period harmonic comb cancellation */
export const DEFAULT_STAGE2_COMB_MARGIN_SIGMA = 3.0;
/** Default maximum number of independent comb cancellation passes per folded profile */
export const DEFAULT_STAGE2_COMB_MAX_PASSES = 2;
/** Clamp bounds for comb cancellation parameter resolution */
export const STAGE2_COMB_PARAM_BOUNDS = {
  minHarmonic: { min: 3, max: 48 },
  maxHarmonicMax: 64,
  marginSigma: { min: 0.5, max: 10.0 },
  maxPasses: { min: 1, max: 4 },
} as const;
/** Minimum cycle period (ms) clamped inside harmonic comb cancellation */
export const STAGE2_COMB_MIN_CYCLE_PERIOD_MS = 50;
/** Global-vs-lower-tail sigma inflation ratio triggering lower-tail floor rescue (>50% comb duty cycle) */
export const STAGE2_COMB_MAD_INFLATION_RATIO = 1.8;
/** Minimum sub-period bin length L_m required to test harmonic m */
export const STAGE2_COMB_MIN_SUBPERIOD_BINS = 6;
/** Lower-tail quantile used to estimate folded comb sub-profile baseline (immune to >50% dual-comb duty cycle) */
export const STAGE2_COMB_BASE_QUANTILE = 0.15;
/** Lower-quantile fraction used to estimate folded comb sub-profile floor dispersion sigma */
export const STAGE2_COMB_LOWER_SLICE_QUANTILE = 0.4;
/** Odd harmonic threshold at/above which 2 watch peaks are dropped per sub-phase */
export const STAGE2_COMB_ODD_DROP_TWO_MIN_HARMONIC = 5;
/** Occupancy quantile across kept non-watch teeth (rejects 50%-empty fake 2m doubling) */
export const STAGE2_COMB_OCCUPANCY_QUANTILE = 0.35;
/** Finite-teeth Z-score 1/sqrt(k) penalty scale for comb candidate validation */
export const STAGE2_COMB_FINITE_TEETH_Z_SCALE = 4.5;
/** Minimum secondary-pass peak score ratio relative to pass-0 peak score */
export const STAGE2_COMB_SECONDARY_PASS_SCORE_RATIO = 0.15;
/** Minimum occupancy excess as a fraction of folded comb peak excess */
export const STAGE2_COMB_OCCUPANCY_MIN_PEAK_RATIO = 0.25;
/** Minimum occupancy excess in current profile MAD sigma */
export const STAGE2_COMB_OCCUPANCY_MIN_SIGMA = 2.0;
/** Minimum excess above baseCm (in floor sigma) required to subtract a comb sub-phase bin */
export const STAGE2_COMB_EXCESS_FLOOR_SIGMA = 0.5;
/** Near-tie total-energy and per-tooth score ratio used when preferring higher harmonic m */
export const STAGE2_COMB_CANDIDATE_ENERGY_TIE_RATIO = 0.75;
/** Minimum Radon time span clamp (sec) when computing velocity trial count */
export const STAGE2_RADON_MIN_SPAN_SEC = 0.5;
/** Minimum number of coarse Radon velocity grid points */
export const STAGE2_RADON_COARSE_STEPS_MIN = 81;
/** Maximum number of coarse Radon velocity grid points */
export const STAGE2_RADON_COARSE_STEPS_MAX = 481;
/** Lower clamp on coarse velocity step width (bins) */
export const STAGE2_RADON_MIN_COARSE_STEP_BINS = 0.5;
/** Number of fine-grid velocity trials centered on coarse Radon peak */
export const STAGE2_RADON_FINE_STEPS = 25;
/** Minimum effective trial count floor for extreme-value (look-elsewhere) null rejection */
export const STAGE2_EV_MIN_TRIALS = 16;
/** Minimum secondary beat search corridor width (bins) for extreme-value trials */
export const STAGE2_EV_MIN_SECONDARY_SEARCH_BINS = 4;
/** Lower quantile subtracted as baseline floor when building unit-L2 matched templates */
export const STAGE2_TEMPLATE_FLOOR_QUANTILE = 0.15;

// -- Stage 4: Kalman / PLL Process Noises, Lock Gates & Guard Internals --
/** Minimum folded profile bin and template tap count required to evaluate circular NCC */
export const STAGE4_MIN_NCC_BINS = 8;
/** Default random-walk phase process noise std per beat (ms) */
export const DEFAULT_STAGE4_PROCESS_PHASE_NOISE_MS_PER_BEAT = 0.03;
/** Default random-walk rate process noise std per sqrt(beat) (s/day) */
export const DEFAULT_STAGE4_PROCESS_RATE_NOISE_S_PER_DAY_PER_BEAT = 1.5;
/** Default random-walk parity-offset process noise std per beat (ms) */
export const DEFAULT_STAGE4_PROCESS_PARITY_NOISE_MS_PER_BEAT = 0.002;
/** Default minimum matched-filter normalized cross-correlation required for beat lock */
export const DEFAULT_STAGE4_MIN_MATCHED_FILTER_NCC = 0.6;
/** Lower clamp on matched-filter search corridor half-width (bins) */
export const STAGE4_MIN_CORRIDOR_BINS = 4;
/** Maximum matched-filter corridor half-width as a fraction of one nominal beat interval */
export const DEFAULT_STAGE4_MAX_CORRIDOR_BEAT_FRACTION = 0.4;
/** Number of contiguous locked 1x blocks accumulated per Stage 4 Micro super-fold window */
export const STAGE4_MICRO_SUPERFOLD_BLOCKS = 3;
/** Soft-saturation noise scale (in MAD sigma) for Tick/Tock sub-event presence & onset gate */
export const STAGE4_MICRO_SATURATION_SIGMA = 4.5;
/** Per-corridor relative amplitude floor for soft-saturated presence (prevents flat boxcar aliasing at high SNR) */
export const STAGE4_MICRO_SATURATION_REL_FLOOR = 0.12;
/** Minimum normalized Tick-vs-Tock saturated-presence similarity required for high-confidence Beat Error */
export const STAGE4_MICRO_MIN_XCORR_SIMILARITY = 0.35;
/** Relative corridor prominence floor (5% of corridor max) rejecting faint pre-unlocking rubbing */
export const STAGE4_MICRO_REL_PROMINENCE_FLOOR = 0.05;
/** Maximum Even vs. Odd burst-span discrepancy (ms) before preferring the longer-span stone as unlocking anchor */
export const STAGE4_MICRO_MAX_BURST_SPAN_DIFF_MS = 2.0;
/** Minimum fraction of a full 3x super-fold required for a trailing partial tail when full passes already exist */
export const STAGE4_MICRO_MIN_PARTIAL_BLOCK_RATIO = 0.5;
/** Visual-only minimum circular Pearson NCC required for 0x unfolded single-cycle beat detection */
export const STAGE4_UNFOLDED_MIN_NCC = 0.35;
/** Visual-only half-width clamp (ms) for 0x unfolded single-cycle matched-filter search around Kalman prediction */
export const STAGE4_UNFOLDED_SEARCH_RADIUS_MS = 4.5;

// -- Unified Streaming Pipeline Internals --
/** Sliding Stage 1 2,000 Hz frameEnvelope retention horizon (sec) keeping long-run memory flat (< 1 MB) */
export const STREAM_ENVELOPE_RETENTION_SEC = 60;
/** Bulk compaction interval (sec) when advancing Stage 1 baseFrameIndex */
export const STREAM_ENVELOPE_COMPACT_STEP_SEC = 15;
/** Subsampling stride (in 2 kHz STFT frames) for Stage 1 rolling 2.5 s Rayleigh noise estimation */
export const STREAM_NOISE_SUBSAMPLE_STRIDE = 4;
/** Update interval (sec) for Stage 1 causal rolling 2.5 s Rayleigh noise floor (50% overlap) */
export const STREAM_NOISE_UPDATE_INTERVAL_SEC = 1.25;
/** Maximum internal PCM slice length processed per streaming step (~85 ms at 48 kHz) ensuring chunk-size invariance */
export const STREAM_PCM_INTERNAL_SLICE_SAMPLES = 4096;
