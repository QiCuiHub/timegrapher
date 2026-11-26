import React, { useEffect, useRef, useState } from 'react';
import { Clock, RotateCcw } from 'lucide-react';
import {
  ResolvedBufferSampleClock,
  SampleClockCalibrationConfig,
  SampleClockCalibrationSnapshot,
  SampleClockCalibrator,
  SampleClockCompensationMode,
} from '../lib/dsp_pipeline/main';

interface SampleClockCalibrationPanelProps {
  calibrator: SampleClockCalibrator;
  resolvedBufferClock: ResolvedBufferSampleClock;
  onUpdateConfig: (partial: Partial<SampleClockCalibrationConfig>) => void;
  onResetCalibration: () => void;
}

const MODULE_CANVAS_WIDTH = 760;
const MODULE_CANVAS_HEIGHT = 132;

function getStatusBadge(snapshot: SampleClockCalibrationSnapshot): {
  label: string;
  className: string;
} {
  switch (snapshot.status) {
    case 'locked':
      return {
        label: 'LOCKED',
        className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      };
    case 'calibrating':
      return {
        label: 'CALIBRATING',
        className: 'bg-cyan-50 text-cyan-800 border-cyan-200',
      };
    case 'warming-up':
      return {
        label: 'WARMING UP',
        className: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    case 'manual':
      return {
        label: 'MANUAL OVERRIDE',
        className: 'bg-indigo-50 text-indigo-800 border-indigo-200',
      };
    case 'bypassed':
      return {
        label: 'BYPASSED',
        className: 'bg-slate-200 text-slate-700 border-slate-300',
      };
    default:
      return {
        label: 'STANDBY',
        className: 'bg-slate-200 text-slate-700 border-slate-300',
      };
  }
}

export const SampleClockCalibrationPanel: React.FC<SampleClockCalibrationPanelProps> = ({
  calibrator,
  resolvedBufferClock,
  onUpdateConfig,
  onResetCalibration,
}) => {
  const [snapshot, setSnapshot] = useState<SampleClockCalibrationSnapshot>(() => calibrator.getSnapshot());

  useEffect(() => {
    return calibrator.subscribe((nextSnap) => {
      setSnapshot(nextSnap);
    });
  }, [calibrator]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const badge = getStatusBadge(snapshot);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.fillStyle = '#070A12';
    ctx.fillRect(0, 0, MODULE_CANVAS_WIDTH, MODULE_CANVAS_HEIGHT);

    const padLeft = 64;
    const padRight = 18;
    const padTop = 24;
    const padBottom = 20;
    const plotW = MODULE_CANVAS_WIDTH - padLeft - padRight;
    const plotH = MODULE_CANVAS_HEIGHT - padTop - padBottom;

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
      const y = Math.round(padTop + plotH * frac) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(MODULE_CANVAS_WIDTH - padRight, y);
      ctx.stroke();
    }

    const trace = snapshot.residualTrace;
    if (trace.length < 3 || snapshot.liveDriftPpm === null) {
      ctx.fillStyle = 'rgba(11, 15, 25, 0.90)';
      ctx.fillRect(0, 0, MODULE_CANVAS_WIDTH, 22);
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#94A3B8';
      ctx.fillText('Stage 0 Sample-Clock Phase Monitor · AudioContext.getOutputTimestamp()', 10, 15);

      ctx.font = '11px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#94A3B8';
      const emptyMsg = snapshot.isRunning
        ? `Collecting AudioContext.getOutputTimestamp() samples (${snapshot.observationCount}/3 valid · ${snapshot.warmingUpSamples} warm-up)...`
        : 'Standby — connect microphone to measure live sample-clock drift.';
      ctx.fillText(emptyMsg, 16, MODULE_CANVAS_HEIGHT / 2 + 8);
      return;
    }

    let minY = -0.05;
    let maxY = 0.05;
    for (const p of trace) {
      if (p.phaseErrorMs < minY) minY = p.phaseErrorMs;
      if (p.phaseErrorMs > maxY) maxY = p.phaseErrorMs;
      if (p.fittedErrorMs < minY) minY = p.fittedErrorMs;
      if (p.fittedErrorMs > maxY) maxY = p.fittedErrorMs;
    }
    const padY = Math.max(0.02, (maxY - minY) * 0.18);
    minY -= padY;
    maxY += padY;
    const spanY = Math.max(0.02, maxY - minY);
    const maxT = Math.max(0.25, trace[trace.length - 1].elapsedSec);

    const toX = (t: number) => padLeft + (t / maxT) * plotW;
    const toY = (valMs: number) => padTop + plotH - ((valMs - minY) / spanY) * plotH;

    if (minY <= 0 && maxY >= 0) {
      const yZero = Math.round(toY(0)) + 0.5;
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(padLeft, yZero);
      ctx.lineTo(MODULE_CANVAS_WIDTH - padRight, yZero);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.strokeStyle = '#38BDF8';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let i = 0; i < trace.length; i++) {
      const x = toX(trace[i].elapsedSec);
      const y = toY(trace[i].phaseErrorMs);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.strokeStyle = '#F59E0B';
    ctx.lineWidth = 2.0;
    ctx.beginPath();
    ctx.moveTo(toX(trace[0].elapsedSec), toY(trace[0].fittedErrorMs));
    ctx.lineTo(toX(trace[trace.length - 1].elapsedSec), toY(trace[trace.length - 1].fittedErrorMs));
    ctx.stroke();

    ctx.font = '10px "IBM Plex Mono", monospace';
    ctx.fillStyle = 'rgba(226, 232, 240, 0.72)';
    ctx.fillText(`${maxY.toFixed(2)}ms`, 6, padTop + 8);
    ctx.fillText(`${((minY + maxY) * 0.5).toFixed(2)}ms`, 6, padTop + plotH * 0.5 + 3);
    ctx.fillText(`${minY.toFixed(2)}ms`, 6, padTop + plotH);

    ctx.fillText('0.0s', padLeft, MODULE_CANVAS_HEIGHT - 5);
    ctx.fillText(`${(maxT * 0.5).toFixed(1)}s`, padLeft + plotW * 0.5 - 12, MODULE_CANVAS_HEIGHT - 5);
    ctx.fillText(`${maxT.toFixed(1)}s`, MODULE_CANVAS_WIDTH - padRight - 34, MODULE_CANVAS_HEIGHT - 5);

    ctx.fillStyle = 'rgba(11, 15, 25, 0.90)';
    ctx.fillRect(0, 0, MODULE_CANVAS_WIDTH, 22);
    ctx.font = '10px "IBM Plex Mono", monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#38BDF8';
    ctx.fillText(`Δ(contextTime - performanceTime) (${snapshot.observationCount} pts · ${snapshot.spanSec.toFixed(1)}s)`, 10, 15);
    ctx.fillStyle = '#F59E0B';
    const liveStr = `${snapshot.liveDriftPpm >= 0 ? '+' : ''}${snapshot.liveDriftPpm.toFixed(2)} ppm`;
    const seStr = snapshot.liveUncertaintyPpm !== null ? `±${snapshot.liveUncertaintyPpm.toFixed(2)} ppm` : '±--';
    ctx.textAlign = 'right';
    ctx.fillText(`OLS: ${liveStr} (${seStr})`, MODULE_CANVAS_WIDTH - 10, 15);
    ctx.textAlign = 'left';
  }, [snapshot]);

  const driftSign = resolvedBufferClock.appliedDriftPpm >= 0 ? '+' : '';
  const biasSign = resolvedBufferClock.appliedBiasSPerDay >= 0 ? '+' : '';
  const displaySePpm = resolvedBufferClock.uncertaintyPpm ?? snapshot.liveUncertaintyPpm;

  return (
    <section
      aria-label="Stage 0 Sample-Clock Drift Calibration Module"
      data-testid="stage0-clock-calibration-panel"
      className="bg-white border border-slate-300 rounded-sm shadow-xs overflow-hidden"
    >
      <div className="bg-slate-100 border-b border-slate-300 px-3.5 py-2 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <Clock className="w-4 h-4 text-sky-700" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-800">Stage 0: Sample-Clock Drift Calibration</h2>
          </div>

          <span
            data-testid="stage0-status-badge"
            className={`text-[11px] font-mono font-semibold px-1.5 py-0.5 rounded-xs border ${badge.className}`}
          >
            {badge.label}
          </span>

          <div className="hidden sm:flex items-center gap-2 text-[11px] font-mono text-slate-600 border-l border-slate-300 pl-2.5 tabular-nums">
            <span>
              Effective Fs:{' '}
              <strong data-testid="stage0-effective-fs" className="text-slate-900">
                {resolvedBufferClock.effectiveSampleRateHz.toFixed(2)} Hz
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Drift:{' '}
              <strong data-testid="stage0-drift-ppm" className="text-sky-800">
                {driftSign}
                {resolvedBufferClock.appliedDriftPpm.toFixed(2)} ppm
              </strong>{' '}
              ({biasSign}
              {resolvedBufferClock.appliedBiasSPerDay.toFixed(2)} s/d)
            </span>
            <span aria-hidden="true">·</span>
            <span>
              SE: <strong className="text-slate-800">{displaySePpm !== null ? `±${displaySePpm.toFixed(2)} ppm` : '--'}</strong>
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center bg-white border border-slate-300 rounded-xs px-1.5 py-0.5 text-[11px]">
            <label htmlFor="stage0-compensation-mode" className="text-slate-500 mr-1.5 font-medium">
              Mode
            </label>
            <select
              id="stage0-compensation-mode"
              aria-label="Stage 0 Sample Clock Compensation Mode"
              value={snapshot.config.compensationMode}
              onChange={(e) =>
                onUpdateConfig({
                  compensationMode: e.target.value as SampleClockCompensationMode,
                })
              }
              className="font-mono text-slate-800 bg-transparent focus:outline-none cursor-pointer pr-1"
            >
              <option value="auto">Auto (Capture-Stamped OLS)</option>
              <option value="manual">Manual Offset (ppm)</option>
              <option value="bypass">Bypass (Nominal Fs)</option>
            </select>
          </div>

          {snapshot.config.compensationMode === 'manual' && (
            <div className="flex items-center bg-white border border-indigo-300 rounded-xs px-1.5 py-0.5 text-[11px]">
              <label htmlFor="stage0-manual-ppm" className="text-indigo-700 mr-1.5 font-medium">
                Offset ppm
              </label>
              <input
                id="stage0-manual-ppm"
                aria-label="Manual Sample Clock Offset ppm"
                type="number"
                step="0.5"
                value={snapshot.config.manualDriftPpm}
                onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  onUpdateConfig({
                    manualDriftPpm: Number.isFinite(val) ? val : 0,
                  });
                }}
                className="w-16 font-mono text-slate-900 bg-transparent focus:outline-none tabular-nums"
              />
            </div>
          )}

          <button
            type="button"
            onClick={onResetCalibration}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-xs bg-white text-slate-700 border border-slate-300 hover:bg-slate-50 transition-colors cursor-pointer"
            title="Clear live clock observations"
          >
            <RotateCcw className="w-3 h-3 text-slate-600" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      <div className="bg-[#070A12] px-3 py-2 flex flex-col gap-1.5">
        <div className="w-full overflow-x-auto">
          <canvas
            ref={canvasRef}
            width={MODULE_CANVAS_WIDTH}
            height={MODULE_CANVAS_HEIGHT}
            data-testid="stage0-calibration-canvas"
            className="w-full h-[120px] block rounded-xs border border-slate-800"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-400 pt-0.5 border-t border-slate-800/80">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sky-300">Fs,eff = Fs,nom · d(contextTime)/d(performanceTime)</span>
            <span aria-hidden="true">·</span>
            <span>
              Live Mic: <span className="text-slate-200">{snapshot.deviceLabel}</span>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Buffer Stamp:{' '}
              <span
                data-testid="stage0-buffer-stamp"
                className={resolvedBufferClock.bufferDeviceLabel ? 'text-emerald-300' : 'text-slate-300'}
              >
                {resolvedBufferClock.bufferDeviceLabel
                  ? `${resolvedBufferClock.bufferDeviceLabel} · ${resolvedBufferClock.effectiveSampleRateHz.toFixed(2)} Hz (${resolvedBufferClock.appliedDriftPpm >= 0 ? '+' : ''}${resolvedBufferClock.appliedDriftPpm.toFixed(2)} ppm · ${resolvedBufferClock.source})`
                  : `Unstamped / Synthetic (${resolvedBufferClock.effectiveSampleRateHz.toFixed(2)} Hz · ${resolvedBufferClock.source})`}
              </span>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Span: {snapshot.spanSec.toFixed(1)}s ({snapshot.observationCount} pts / {snapshot.segmentCount} seg)
            </span>
          </div>

          {snapshot.lastError && <div className="text-amber-300">Error: {snapshot.lastError}</div>}
        </div>
      </div>
    </section>
  );
};
