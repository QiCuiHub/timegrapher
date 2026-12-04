import { DEFAULT_STAGE1_WINDOW_DURATION_MS, DETECTION_GATE_SIGMA, ENVELOPE_HOP_MS } from '../dsp_pipeline/consts';

// ============================================================================
// FRONTEND MODULE CONSTANTS (STAGE 4 REGRESSION + LIVE SESSION COLLATION)
// ============================================================================

/** Upper tail probability for two-sided 95% Student-t confidence interval (1 - 0.05/2) */
export const STAGE4_CONFIDENCE_T_QUANTILE_P = 0.975;
/** Default fallback MSAC inlier residual threshold (1 bin = 0.5 ms) */
export const DEFAULT_STAGE4_INLIER_THRESHOLD_MS = ENVELOPE_HOP_MS;
/** Lower clamp for automatic residual gate threshold (0.5 bin quantization floor = 0.25 ms) */
export const STAGE4_AUTO_GATE_MIN_MS = 0.5 * ENVELOPE_HOP_MS;
/** Upper clamp for automatic residual gate threshold (1 STFT window = 2.5 ms) */
export const STAGE4_AUTO_GATE_MAX_MS = DEFAULT_STAGE1_WINDOW_DURATION_MS;
/** Sigma multiplier for automatic LMS/MAD residual gate estimation */
export const STAGE4_AUTO_GATE_SIGMA_MULTIPLIER = DETECTION_GATE_SIGMA;
/** Default maximum same-parity pair slope hypotheses evaluated by consensus gate */
export const DEFAULT_STAGE4_MAX_PAIR_SAMPLES = 256;
/** Lower clamp on pair-slope sampling budget in consensus gate */
export const STAGE4_MIN_PAIR_BUDGET = 32;
/** Default PRNG seed for deterministic pair-slope subsampling */
export const DEFAULT_STAGE4_SEED = 42;
/** Small-sample cutoff for finite-sample LMS order-statistic index adjustment */
export const STAGE4_LMS_SMALL_N_CUTOFF = 14;
/** Default peak amplitude assigned to raw beat timestamps when omitted */
export const STAGE4_DEFAULT_PEAK_AMPLITUDE = 0.5;

// -- Live Session Collation & Telemetry --
/** Selectable live rolling display/regression window presets in seconds (0 = Full Session) */
export const LIVE_HORIZON_PRESETS_SEC = [15, 30, 60, 120, 0] as const;
/** Selectable visual-only waterfall window presets in seconds for the polished timegrapher */
export const WATERFALL_VISUAL_WINDOW_PRESETS_SEC = [10, 30, 60, 120] as const;
/** Selectable Witschi measuring period / metric calculation window presets */
export const METRIC_WINDOW_PRESETS = [10, 30, 60, 120, 240, 'last-lock'] as const;
/** Default live horizon window in seconds */
export const DEFAULT_LIVE_HORIZON_SEC = 60;
/** Upper cap on collated beat points retained in a long-running live session (~9+ hours at M=20) */
export const MAX_COLLATED_SESSION_BEATS = 20000;
/** Upper cap on retained Stage 3 Micro epoch snapshots in a long-running live session */
export const MAX_COLLATED_MICRO_SNAPSHOTS = 240;
/** Upper cap on retained visual-only 0x unfolded beat points */
export const MAX_COLLATED_UNFOLDED_BEATS = 20000;
/** Lightweight UI telemetry refresh interval while streaming live microphone PCM (ms) */
export const LIVE_TELEMETRY_INTERVAL_MS = 250;
