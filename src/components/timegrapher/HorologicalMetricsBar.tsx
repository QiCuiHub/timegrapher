import React from 'react';
import { Clock, ShieldCheck, ShieldOff } from 'lucide-react';
import type { ResolvedBufferSampleClock, SampleClockCalibrationSnapshot } from '../../lib/dsp_pipeline/main';
import { METRIC_WINDOW_PRESETS, MetricWindowOption, WatchTimegrapherRegressionResult } from '../../lib/frontend/main';

interface HorologicalMetricsBarProps {
  /** Stage 5 regression computed strictly from the selected Metric Window */
  regression: WatchTimegrapherRegressionResult;
  /** Currently selected metric calculation window (10, 30, 60, 120, or 'last-lock') */
  metricWindow: MetricWindowOption;
  onChangeMetricWindow: (option: MetricWindowOption) => void;
  /** True when at least one (segment, parity) inlier pair spans time so OLS rate is defined */
  hasValidRate: boolean;
  /** True when df >= 1 so 95% confidence uncertainty is statistically defined */
  hasValidUncertainty: boolean;
  /** True when at least one segment has both even and odd inliers for Beat Error */
  hasValidBeatError: boolean;
  /** Current live PLL lock state */
  lockState: 'standby' | 'paused' | 'searching' | 'locked' | 'paused-locked' | 'paused-searching';
  /** Calibrated duration of the current / most recent lock segment (sec) */
  lastLockDurationSec: number;
  /** Mean matched-filter correlation [0..1] in current metric window */
  meanMatchCorr: number;
  /** Stage 0 live sample-clock calibration snapshot */
  calibratorSnapshot: SampleClockCalibrationSnapshot;
  /** Stage 0 resolved clock applied to current session */
  resolvedClock: ResolvedBufferSampleClock;
  /** Toggle Stage 0 calibration between auto and bypass */
  onToggleCalibration: () => void;
}

function formatDurationMMSS(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatSignedSecPerDay(val: number): string {
  const sign = val >= 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}`;
}

export const HorologicalMetricsBar: React.FC<HorologicalMetricsBarProps> = ({
  regression,
  metricWindow,
  onChangeMetricWindow,
  hasValidRate,
  hasValidUncertainty,
  hasValidBeatError,
  lockState,
  lastLockDurationSec,
  meanMatchCorr,
  calibratorSnapshot,
  resolvedClock,
  onToggleCalibration,
}) => {
  // --- Lock / Searching Pill State ---
  const lockBadge = (() => {
    switch (lockState) {
      case 'locked':
        return {
          label: 'LOCKED',
          detail: `${formatDurationMMSS(lastLockDurationSec)}${meanMatchCorr > 0 ? ` · ${Math.round(meanMatchCorr * 100)}% match` : ''}`,
          dotClass: 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]',
          pillClass: 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300',
        };
      case 'searching':
        return {
          label: 'SEARCHING',
          detail: 'Acquiring escapement',
          dotClass: 'bg-amber-400 animate-pulse shadow-[0_0_8px_rgba(251,191,36,0.75)]',
          pillClass: 'bg-amber-500/10 border-amber-500/35 text-amber-300',
        };
      case 'paused-locked':
        return {
          label: 'LOCKED · PAUSED',
          detail: formatDurationMMSS(lastLockDurationSec),
          dotClass: 'bg-emerald-400/70',
          pillClass: 'bg-slate-800/80 border-slate-700 text-emerald-300',
        };
      case 'paused-searching':
        return {
          label: 'SEARCHING · PAUSED',
          detail: 'Capture paused',
          dotClass: 'bg-amber-400/70',
          pillClass: 'bg-slate-800/80 border-slate-700 text-amber-300',
        };
      case 'paused':
        return {
          label: 'PAUSED',
          detail: 'Ready',
          dotClass: 'bg-slate-400',
          pillClass: 'bg-slate-800/80 border-slate-700 text-slate-300',
        };
      default:
        return {
          label: 'STANDBY',
          detail: 'Mic disconnected',
          dotClass: 'bg-slate-500',
          pillClass: 'bg-slate-800/60 border-slate-700/80 text-slate-400',
        };
    }
  })();

  // --- Stage 0 Sample-Clock Calibration Status & Clock Drift (s/day only) ---
  const isCalibrationEnabled = calibratorSnapshot.config.compensationMode !== 'bypass';
  const isCalibrationActive = resolvedClock.source === 'measured' || resolvedClock.source === 'manual';
  const isCalibratingLive =
    isCalibrationEnabled &&
    !isCalibrationActive &&
    (calibratorSnapshot.status === 'calibrating' || calibratorSnapshot.status === 'warming-up');

  const driftBiasSPerDay = isCalibrationActive
    ? resolvedClock.appliedBiasSPerDay
    : isCalibratingLive && calibratorSnapshot.liveDriftPpm !== null
      ? calibratorSnapshot.liveDriftPpm * 1e-6 * 86400
      : null;

  const calibrationLabel = isCalibrationActive
    ? 'Active'
    : !isCalibrationEnabled
      ? 'Inactive (Off)'
      : isCalibratingLive
        ? calibratorSnapshot.status === 'warming-up'
          ? 'Inactive (Warming Up)'
          : 'Inactive (Calibrating)'
        : 'Inactive';

  const isLocked = lockState === 'locked' || lockState === 'paused-locked';

  const metricBasisLabel =
    metricWindow === 'last-lock'
      ? isLocked && lastLockDurationSec > 0
        ? `Last Lock (${formatDurationMMSS(lastLockDurationSec)})`
        : 'Last Lock'
      : `Last ${metricWindow}s`;

  return (
    <section
      aria-label="Horological Measurements and Status"
      data-testid="polished-metrics-section"
      className="bg-[#0D121F] border border-slate-800/90 rounded-xl overflow-hidden shadow-lg"
    >
      {/* Top Status & Metric Window Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-[#101727] border-b border-slate-800/80">
        {/* Left: Locked / Searching Info + Stage 0 Clock Calibration Info */}
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Lock / Searching Status Badge */}
          <div
            data-testid="polished-lock-status"
            className={`inline-flex items-center gap-2 px-3 py-1 rounded-full border text-xs font-mono ${lockBadge.pillClass}`}
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${lockBadge.dotClass}`} />
            <span className="font-semibold tracking-wide">{lockBadge.label}</span>
            <span className="text-slate-400/90 text-[11px] tabular-nums">{lockBadge.detail}</span>
          </div>

          {/* Clock Calibration Active / Inactive + Drift Amount */}
          <div
            data-testid="polished-calibration-status"
            className={`inline-flex flex-wrap items-center gap-2 px-3 py-1 rounded-full border text-xs font-mono ${
              isCalibrationActive
                ? 'bg-teal-500/10 border-teal-500/30 text-teal-200'
                : isCalibratingLive
                  ? 'bg-sky-500/10 border-sky-500/30 text-sky-200'
                  : 'bg-slate-900/70 border-slate-800 text-slate-400'
            }`}
          >
            <span className="inline-flex items-center gap-1.5">
              {isCalibrationActive ? (
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              ) : isCalibratingLive ? (
                <Clock className="w-3.5 h-3.5 text-sky-400 animate-pulse shrink-0" />
              ) : (
                <ShieldOff className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              )}
              <span className="text-slate-400">Calibration:</span>
              <strong
                data-testid="polished-calibration-active-label"
                className={
                  isCalibrationActive ? 'text-emerald-300' : isCalibratingLive ? 'text-sky-300' : 'text-slate-300'
                }
              >
                {calibrationLabel}
              </strong>
            </span>

            <span aria-hidden="true" className="text-slate-600">
              ·
            </span>

            <span data-testid="polished-clock-drift-readout" className="tabular-nums">
              <span className="text-slate-400">Clock Drift: </span>
              {driftBiasSPerDay !== null ? (
                <strong className={isCalibrationActive ? 'text-slate-100' : 'text-slate-300'}>
                  {isCalibratingLive ? 'Est. ' : ''}
                  {formatSignedSecPerDay(driftBiasSPerDay)} s/day
                </strong>
              ) : (
                <strong className="text-slate-500">
                  {!isCalibrationEnabled ? '0.00 s/day' : isCalibratingLive ? 'Measuring…' : '--'}
                </strong>
              )}
            </span>

            <button
              type="button"
              onClick={onToggleCalibration}
              data-testid="polished-calibration-toggle-btn"
              title={isCalibrationEnabled ? 'Disable sample-clock drift compensation' : 'Enable automatic sample-clock drift compensation'}
              className="ml-0.5 px-1.5 py-0.5 text-[10px] rounded bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-slate-300 transition-colors cursor-pointer"
            >
              {isCalibrationEnabled ? 'Disable' : 'Enable'}
            </button>
          </div>
        </div>

        {/* Right: Metric Calculation Window Selector */}
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-mono uppercase tracking-wider text-slate-500">Window</span>
          <div
            role="group"
            aria-label="Metric Calculation Window"
            className="inline-flex flex-wrap items-center bg-[#070A12] border border-slate-800 rounded-md p-0.5"
          >
            {METRIC_WINDOW_PRESETS.map((opt) => {
              const active = metricWindow === opt;
              const label = opt === 'last-lock' ? 'Last Lock' : `${opt}s`;
              return (
                <button
                  key={String(opt)}
                  type="button"
                  data-testid={`metric-window-btn-${String(opt)}`}
                  aria-pressed={active}
                  onClick={() => onChangeMetricWindow(opt)}
                  className={`px-2.5 py-1 text-[11px] font-mono rounded transition-colors cursor-pointer tabular-nums whitespace-nowrap ${
                    active
                      ? 'bg-sky-500/20 text-sky-300 font-semibold border border-sky-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Primary Horological Numeric Readouts: Beat Rate (with inline 95% CI uncertainty in s/day ONLY) & Beat Error (ms) */}
      <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-800/80">
        {/* Metric 1: Beat Rate + Inline Uncertainty (strictly s/day ONLY — NO PPM) */}
        <div className="px-5 py-4 flex flex-col justify-between">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-400">Beat Rate</span>
            <span className="text-[11px] font-mono text-slate-500 tabular-nums">
              {metricBasisLabel}
              {isLocked && regression.inlierCount > 0 ? ` · ${regression.inlierCount} pts` : ''}
            </span>
          </div>
          <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <div className="flex items-baseline gap-2">
              <span
                data-testid="polished-beat-rate-value"
                className={`text-4xl sm:text-[44px] leading-none font-mono font-semibold tracking-tight tabular-nums ${
                  !hasValidRate
                    ? 'text-slate-600'
                    : Math.abs(regression.driftSecPerDay) <= 5
                      ? 'text-teal-300'
                      : Math.abs(regression.driftSecPerDay) <= 15
                        ? 'text-slate-100'
                        : 'text-amber-300'
                }`}
              >
                {hasValidRate ? formatSignedSecPerDay(regression.driftSecPerDay) : '--.--'}
              </span>
              <span className="text-sm font-mono text-slate-400">s/day</span>
            </div>

            <span
              data-testid="polished-uncertainty-value"
              title="95% confidence interval"
              className={`text-base sm:text-lg font-mono font-medium tabular-nums ${
                hasValidUncertainty ? 'text-sky-300/90' : 'text-slate-600'
              }`}
            >
              {hasValidUncertainty ? `±${regression.confidence95SecPerDay.toFixed(2)} s/day` : '±--.-- s/day'}
            </span>
          </div>
        </div>

        {/* Metric 2: Beat Error (ms) */}
        <div className="px-5 py-4 flex flex-col justify-between">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-400">Beat Error</span>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span
              data-testid="polished-beat-error-value"
              className={`text-4xl sm:text-[44px] leading-none font-mono font-semibold tracking-tight tabular-nums ${
                !hasValidBeatError
                  ? 'text-slate-600'
                  : regression.beatErrorMs <= 0.5
                    ? 'text-amber-300'
                    : regression.beatErrorMs <= 1.0
                      ? 'text-amber-200'
                      : 'text-rose-300'
              }`}
            >
              {hasValidBeatError ? regression.beatErrorMs.toFixed(2) : '--.--'}
            </span>
            <span className="text-sm font-mono text-slate-400">ms</span>
          </div>
        </div>
      </div>
    </section>
  );
};
