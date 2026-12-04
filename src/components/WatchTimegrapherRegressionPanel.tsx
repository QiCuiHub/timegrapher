import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Eye, EyeOff, RotateCcw } from 'lucide-react';
import type { WatchBeatDataPoint, WatchBeatPointExtractionResult } from '../lib/dsp_pipeline/main';
import { LIVE_HORIZON_PRESETS_SEC, PipelineMode, regressWatchBeatPoints } from '../lib/frontend/main';

interface WatchTimegrapherRegressionPanelProps {
  extractionResult: WatchBeatPointExtractionResult;
  /** Visual-only 0x unfolded beat detections (distinct violet/fuchsia color; excluded from OLS fit) */
  unfoldedBeats?: WatchBeatDataPoint[];
  rawDurationSec: number;
  windowStartSec?: number;
  clockUncertaintyPpm?: number | null;
  pipelineMode?: PipelineMode;
  liveHorizonSec?: number;
  onChangeLiveHorizon?: (horizonSec: number) => void;
  onResetLiveSession?: () => void;
}

const CANVAS_WIDTH = 760;
const CANVAS_HEIGHT = 196;

export const WatchTimegrapherRegressionPanel: React.FC<WatchTimegrapherRegressionPanelProps> = ({
  extractionResult,
  unfoldedBeats = [],
  rawDurationSec,
  windowStartSec = 0,
  clockUncertaintyPpm,
  pipelineMode = 'buffer',
  liveHorizonSec = 60,
  onChangeLiveHorizon,
  onResetLiveSession,
}) => {
  const [inlierThresholdOption, setInlierThresholdOption] = useState<number>(0); // 0 = Auto (LMS consensus scale)
  const [showUnfoldedPoints, setShowUnfoldedPoints] = useState<boolean>(true);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Stage 4: Pure linear regression on the extracted beat data points from Stage 3
  const analysis = useMemo(() => {
    return regressWatchBeatPoints(extractionResult, {
      inlierThresholdMs: inlierThresholdOption > 0 ? inlierThresholdOption : undefined,
      clockUncertaintyPpm,
    });
  }, [extractionResult, inlierThresholdOption, clockUncertaintyPpm]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.fillStyle = '#070A12';
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    const padLeft = 52;
    const padRight = 24;
    const padTop = 26;
    const padBottom = 40;
    const plotW = CANVAS_WIDTH - padLeft - padRight;
    const plotH = CANVAS_HEIGHT - padTop - padBottom;

    // Subtle horizontal grid lines
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
      const y = Math.round(padTop + plotH * frac) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(CANVAS_WIDTH - padRight, y);
      ctx.stroke();
    }

    const beats = analysis.beats;
    const visibleUnfolded = showUnfoldedPoints ? unfoldedBeats : [];
    const timeline = extractionResult.lockTimeline ?? [];
    const timelineEndSec = timeline.length > 0 ? timeline[timeline.length - 1].endTimeSec : 0;
    const hasPlotPoints = beats.length >= 2 || visibleUnfolded.length >= 2;

    const firstTimeSec =
      beats.length > 0 && visibleUnfolded.length > 0
        ? Math.min(beats[0].arrivalTimeSec, visibleUnfolded[0].arrivalTimeSec)
        : beats.length > 0
          ? beats[0].arrivalTimeSec
          : visibleUnfolded.length > 0
            ? visibleUnfolded[0].arrivalTimeSec
            : 0;
    const lastTimeSec =
      beats.length > 0 && visibleUnfolded.length > 0
        ? Math.max(beats[beats.length - 1].arrivalTimeSec, visibleUnfolded[visibleUnfolded.length - 1].arrivalTimeSec)
        : beats.length > 0
          ? beats[beats.length - 1].arrivalTimeSec
          : visibleUnfolded.length > 0
            ? visibleUnfolded[visibleUnfolded.length - 1].arrivalTimeSec
            : 0;

    const minT = windowStartSec > 0 ? windowStartSec : Math.min(0, firstTimeSec);
    const maxT = Math.max(rawDurationSec, timelineEndSec, hasPlotPoints ? lastTimeSec + 0.05 : 0, minT + 0.1);
    const spanT = Math.max(0.1, maxT - minT);

    const toX = (tSec: number) => padLeft + ((tSec - minT) / spanT) * plotW;

    // Subtle plot background shading for SEARCHING vs LOCKED intervals
    for (const seg of timeline) {
      const x0 = Math.max(padLeft, Math.min(CANVAS_WIDTH - padRight, toX(seg.startTimeSec)));
      const x1 = Math.max(x0, Math.min(CANVAS_WIDTH - padRight, toX(seg.endTimeSec)));
      if (x1 > x0) {
        ctx.fillStyle = seg.state === 'searching' ? 'rgba(239, 68, 68, 0.06)' : 'rgba(16, 185, 129, 0.03)';
        ctx.fillRect(x0, padTop, x1 - x0, plotH);
      }
    }

    if (!hasPlotPoints) {
      ctx.font = '11px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#94A3B8';
      ctx.fillText(
        pipelineMode !== 'buffer'
          ? 'Searching for periodic watch beats — 0× visual updates every tick-tock; OLS updates every 20 beats.'
          : 'Insufficient extracted beat data points — load a calibration clip or record watch ticks.',
        padLeft,
        padTop + plotH * 0.52,
      );
    } else {
      // Compute Y range centered around high-quality folded inlier regression lines so extreme outliers
      // and noisy 0x visual points remain visible near top/bottom without crushing Tick/Tock separation
      const inlierYs: number[] = [];
      for (const b of beats) {
        inlierYs.push(b.fittedDeviationMs - analysis.inlierThresholdMs);
        inlierYs.push(b.fittedDeviationMs + analysis.inlierThresholdMs);
        if (b.isInlier) {
          inlierYs.push(b.phaseDeviationMs);
        } else {
          const clampedOutlier = Math.max(
            b.fittedDeviationMs - Math.max(2.5, analysis.inlierThresholdMs * 3.2),
            Math.min(b.fittedDeviationMs + Math.max(2.5, analysis.inlierThresholdMs * 3.2), b.phaseDeviationMs),
          );
          inlierYs.push(clampedOutlier);
        }
      }
      if (inlierYs.length === 0) {
        for (const u of visibleUnfolded) {
          inlierYs.push(u.phaseDeviationMs);
        }
      }

      let minY = Math.min(...inlierYs, -0.5);
      let maxY = Math.max(...inlierYs, 0.5);
      const padY = Math.max(0.25, (maxY - minY) * 0.18);
      minY -= padY;
      maxY += padY;
      const spanY = Math.max(0.5, maxY - minY);

      const toY = (yMs: number) => {
        const clamped = Math.max(minY, Math.min(maxY, yMs));
        return padTop + plotH - ((clamped - minY) / spanY) * plotH;
      };

      // Y-axis tick labels (ms)
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#64748B';
      ctx.textAlign = 'right';
      for (const frac of [0, 0.5, 1]) {
        const val = maxY - frac * spanY;
        const y = padTop + frac * plotH;
        ctx.fillText(`${val >= 0 ? '+' : ''}${val.toFixed(2)}ms`, padLeft - 6, y + 3);
      }
      ctx.textAlign = 'left';

      // Zero reference line if inside [minY, maxY]
      if (minY <= 0 && maxY >= 0) {
        const y0 = toY(0);
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(padLeft, y0);
        ctx.lineTo(CANVAS_WIDTH - padRight, y0);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 1. Consensus Inlier Corridors (±inlierThresholdMs) and Fitted Even/Odd Regression Lines per segment
      const drawInlierBand = (t0: number, t1: number, interceptMs: number, fillRgba: string) => {
        const yStartTop = toY(analysis.driftSlopeMsPerSec * t0 + interceptMs + analysis.inlierThresholdMs);
        const yEndTop = toY(analysis.driftSlopeMsPerSec * t1 + interceptMs + analysis.inlierThresholdMs);
        const yEndBot = toY(analysis.driftSlopeMsPerSec * t1 + interceptMs - analysis.inlierThresholdMs);
        const yStartBot = toY(analysis.driftSlopeMsPerSec * t0 + interceptMs - analysis.inlierThresholdMs);

        ctx.fillStyle = fillRgba;
        ctx.beginPath();
        ctx.moveTo(toX(t0), yStartTop);
        ctx.lineTo(toX(t1), yEndTop);
        ctx.lineTo(toX(t1), yEndBot);
        ctx.lineTo(toX(t0), yStartBot);
        ctx.closePath();
        ctx.fill();
      };

      const segsToDraw =
        beats.length < 2
          ? []
          : analysis.segments.length > 1
            ? analysis.segments.map((seg) => ({
                t0: seg.startTimeSec,
                t1: seg.endTimeSec > seg.startTimeSec ? seg.endTimeSec : Math.min(maxT, seg.startTimeSec + 0.1),
                evenInterceptMs: seg.evenInterceptMs,
                oddInterceptMs: seg.oddInterceptMs,
              }))
            : [
                {
                  t0: minT,
                  t1: maxT,
                  evenInterceptMs: analysis.evenInterceptMs,
                  oddInterceptMs: analysis.oddInterceptMs,
                },
              ];

      for (const seg of segsToDraw) {
        drawInlierBand(seg.t0, seg.t1, seg.evenInterceptMs, 'rgba(45, 212, 191, 0.09)');
        drawInlierBand(seg.t0, seg.t1, seg.oddInterceptMs, 'rgba(245, 158, 11, 0.08)');

        // Fitted Even ("Tick") Regression Line
        ctx.strokeStyle = '#2DD4BF';
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        ctx.moveTo(toX(seg.t0), toY(analysis.driftSlopeMsPerSec * seg.t0 + seg.evenInterceptMs));
        ctx.lineTo(toX(seg.t1), toY(analysis.driftSlopeMsPerSec * seg.t1 + seg.evenInterceptMs));
        ctx.stroke();

        // Fitted Odd ("Tock") Regression Line
        ctx.strokeStyle = '#F59E0B';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(toX(seg.t0), toY(analysis.driftSlopeMsPerSec * seg.t0 + seg.oddInterceptMs));
        ctx.lineTo(toX(seg.t1), toY(analysis.driftSlopeMsPerSec * seg.t1 + seg.oddInterceptMs));
        ctx.stroke();
      }

      // 2. Low-Quality 0x Unfolded Visual-Only Points Underneath (Indigo/Violet Tick · Fuchsia Tock)
      for (const u of visibleUnfolded) {
        const cx = toX(u.arrivalTimeSec);
        if (cx < padLeft || cx > CANVAS_WIDTH - padRight) continue;
        const cy = toY(u.phaseDeviationMs);

        if (u.parity === 'even') {
          ctx.fillStyle = 'rgba(129, 140, 248, 0.72)';
          ctx.beginPath();
          ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = 'rgba(232, 121, 249, 0.72)';
          ctx.beginPath();
          ctx.moveTo(cx, cy - 2.5);
          ctx.lineTo(cx + 2.5, cy);
          ctx.lineTo(cx, cy + 2.5);
          ctx.lineTo(cx - 2.5, cy);
          ctx.closePath();
          ctx.fill();
        }
      }

      // 3. High-Quality Folded OLS Beat Points on Top (Even = Teal Circle, Odd = Amber Diamond, Outlier = Rose X + Ring)
      for (const b of beats) {
        const cx = toX(b.arrivalTimeSec);
        const cy = toY(b.phaseDeviationMs);
        const fitY = toY(b.fittedDeviationMs);

        if (!b.isInlier) {
          ctx.strokeStyle = 'rgba(244, 63, 94, 0.65)';
          ctx.lineWidth = 1.2;
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          ctx.moveTo(cx, fitY);
          ctx.lineTo(cx, cy);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.strokeStyle = '#FB7185';
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(cx - 3, cy - 3);
          ctx.lineTo(cx + 3, cy + 3);
          ctx.moveTo(cx + 3, cy - 3);
          ctx.lineTo(cx - 3, cy + 3);
          ctx.stroke();
        } else if (b.parity === 'even') {
          ctx.fillStyle = '#2DD4BF';
          ctx.strokeStyle = '#070A12';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(cx, cy, 3.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fillStyle = '#F59E0B';
          ctx.strokeStyle = '#070A12';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(cx, cy - 4.2);
          ctx.lineTo(cx + 4.2, cy);
          ctx.lineTo(cx, cy + 4.2);
          ctx.lineTo(cx - 4.2, cy);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // Inline Lock Status Timeline Bar (SEARCHING in Red vs LOCKED in Green)
    const barTop = padTop + plotH + 5;
    const barH = 14;
    const barMidY = barTop + barH * 0.5;

    for (const seg of timeline) {
      const x0 = Math.max(padLeft, Math.min(CANVAS_WIDTH - padRight, toX(seg.startTimeSec)));
      const x1 = Math.max(x0 + 2, Math.min(CANVAS_WIDTH - padRight, toX(seg.endTimeSec)));
      const segW = x1 - x0;
      const isLocked = seg.state === 'locked';

      ctx.fillStyle = isLocked ? 'rgba(16, 185, 129, 0.18)' : 'rgba(239, 68, 68, 0.22)';
      ctx.fillRect(x0, barTop, segW, barH);

      ctx.strokeStyle = isLocked ? '#10B981' : '#EF4444';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(x0 + 1, barTop + 1);
      ctx.lineTo(x0 + 1, barTop + barH - 1);
      ctx.moveTo(x0 + 1, barMidY);
      ctx.lineTo(x1 - 1, barMidY);
      ctx.moveTo(x1 - 1, barTop + 1);
      ctx.lineTo(x1 - 1, barTop + barH - 1);
      ctx.stroke();

      const labelText = isLocked
        ? segW >= 135
          ? `LOCKED (${seg.beatCount}b · ${seg.durationSec.toFixed(2)}s)`
          : 'LOCKED'
        : segW >= 115
          ? `SEARCHING (${seg.durationSec.toFixed(2)}s)`
          : 'SEARCHING';
      ctx.font = 'bold 9px "IBM Plex Mono", monospace';
      const textW = ctx.measureText(labelText).width;
      if (segW >= textW + 14) {
        const textX = x0 + (segW - textW) * 0.5;
        ctx.fillStyle = '#070A12';
        ctx.fillRect(textX - 4, barTop + 1, textW + 8, barH - 2);
        ctx.fillStyle = isLocked ? '#34D399' : '#F87171';
        ctx.fillText(labelText, textX, barTop + 10.5);
      }
    }

    // Top HUD legend bar
    ctx.fillStyle = 'rgba(11, 15, 25, 0.9)';
    ctx.fillRect(0, 0, CANVAS_WIDTH, 22);
    ctx.font = '10px "IBM Plex Mono", monospace';

    ctx.fillStyle = '#2DD4BF';
    ctx.fillText(`● Folded Tick (${extractionResult.evenBeatCount})`, 10, 15);
    ctx.fillStyle = '#F59E0B';
    ctx.fillText(`◆ Folded Tock (${extractionResult.oddBeatCount})`, 138, 15);
    if (showUnfoldedPoints) {
      ctx.fillStyle = '#818CF8';
      ctx.fillText('● 0× Tick', 268, 15);
      ctx.fillStyle = '#E879F9';
      ctx.fillText(`◆ 0× Tock (${visibleUnfolded.length} vis)`, 334, 15);
    }
    ctx.textAlign = 'right';
    ctx.fillStyle = extractionResult.lockedBeatCount > 0 ? '#34D399' : '#F87171';
    const lockHud = `${Math.round(extractionResult.lockRatio * 100)}% Locked`;
    const lockHudW = ctx.measureText(lockHud).width;
    ctx.fillText(lockHud, CANVAS_WIDTH - 10, 15);
    ctx.fillStyle = '#FB7185';
    ctx.fillText(`⊗ Gate ±${analysis.inlierThresholdMs.toFixed(2)}ms (${analysis.outlierCount} out) · `, CANVAS_WIDTH - 10 - lockHudW, 15);
    ctx.textAlign = 'left';

    // Bottom X-axis time markers
    ctx.font = '10px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#64748B';
    for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
      const tVal = minT + frac * spanT;
      const x = padLeft + frac * plotW;
      ctx.textAlign = frac === 0 ? 'left' : frac === 1 ? 'right' : 'center';
      ctx.fillText(`${tVal.toFixed(2)}s`, x, CANVAS_HEIGHT - 5);
    }
    ctx.textAlign = 'left';
  }, [rawDurationSec, windowStartSec, pipelineMode, extractionResult, analysis, unfoldedBeats, showUnfoldedPoints]);

  const driftSign = analysis.driftSecPerDay >= 0 ? '+' : '';
  const ppmSign = analysis.driftPpm >= 0 ? '+' : '';
  const isPllLockedBadge =
    pipelineMode === 'buffer' ? extractionResult.lockedBeatCount > 0 : extractionResult.pllState.lockState === 'locked';

  const amp = extractionResult.amplitude;

  return (
    <section
      aria-label="Stage 3/4: Beat Extraction, Lock Timeline and OLS Timegrapher Regression Module"
      data-testid="watch-timegrapher-regression-module"
      className="bg-white border border-slate-200 rounded-md overflow-hidden"
    >
      {/* Header & Live Horological Telemetry Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-slate-100 border-b border-slate-300">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <Activity className="w-4 h-4 text-teal-700" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-800">
              Stage 3/4: Beat Extraction, Lock Timeline &amp; OLS Timegrapher
            </h2>
          </div>

          <span
            data-testid="timegrapher-drift-readout"
            className="text-xs font-mono text-slate-700 bg-white border border-slate-200 px-2 py-0.5 rounded tabular-nums"
          >
            Drift Rate:{' '}
            <strong className="text-teal-700">
              {driftSign}
              {analysis.driftSecPerDay.toFixed(2)} s/day
            </strong>{' '}
            ({ppmSign}
            {analysis.driftPpm.toFixed(1)} ppm · ±{analysis.confidence95SecPerDay.toFixed(2)} s/d)
          </span>

          <span
            data-testid="timegrapher-amplitude-readout"
            title={amp.reason}
            className="text-xs font-mono text-slate-700 bg-white border border-slate-200 px-2 py-0.5 rounded tabular-nums"
          >
            Amp:{' '}
            {amp.status === 'valid' && amp.amplitudeDeg !== null ? (
              <>
                <strong className="text-cyan-700">{Math.round(amp.amplitudeDeg)}°</strong>{' '}
                <span className="text-slate-500">±{Math.round(amp.uncertaintyDeg ?? 0)}°</span>
              </>
            ) : (
              <strong className="text-slate-400">---°</strong>
            )}
          </span>

          <span
            data-testid="timegrapher-beat-error-readout"
            title={`STFT floor ±${analysis.beatErrorStftFloorMs.toFixed(2)} ms · epoch ±${analysis.beatErrorEpochSpreadMs.toFixed(2)} ms · OLS ±${analysis.beatErrorOlsCi95Ms.toFixed(2)} ms (${analysis.beatErrorBasis})`}
            className="text-xs font-mono text-slate-700 bg-white border border-slate-200 px-2 py-0.5 rounded tabular-nums"
          >
            Beat Error: <strong className="text-amber-700">{analysis.beatErrorMs.toFixed(2)} ms</strong>{' '}
            <span className="text-slate-500">±{analysis.beatErrorUncertaintyMs.toFixed(2)}</span>
          </span>

          <span data-testid="timegrapher-inliers-readout" className="text-xs font-mono text-slate-600 tabular-nums">
            Inliers:{' '}
            <strong className="text-slate-900">
              {analysis.inlierCount} / {analysis.totalBeats}
            </strong>{' '}
            ({analysis.outlierCount} outlier
            {analysis.outlierCount === 1 ? '' : 's'} · σ={analysis.inlierJitterRmsMs.toFixed(3)} ms)
          </span>

          <span
            data-testid="beat-extraction-ncc-readout"
            className="text-xs font-mono text-slate-700 bg-white border border-slate-200 px-2 py-0.5 rounded tabular-nums"
          >
            NCC R̄: <strong className="text-emerald-700">{extractionResult.meanMatchedFilterCorr.toFixed(3)}</strong>
          </span>

          <span
            data-testid="beat-extraction-lock-readout"
            className={`text-xs font-mono px-2 py-0.5 rounded border tabular-nums ${
              isPllLockedBadge ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-rose-50 border-rose-200 text-rose-900'
            }`}
          >
            PLL:{' '}
            <strong className={isPllLockedBadge ? 'text-emerald-700' : 'text-rose-700'}>
              {isPllLockedBadge
                ? `LOCKED (${Math.round(extractionResult.lockRatio * 100)}% · ${extractionResult.stage2ClosedLoopFoldCount} folds)`
                : 'SEARCHING'}
            </strong>
          </span>
        </div>

        {/* Interactive Controls */}
        <div className="flex flex-wrap items-center gap-2">
          {pipelineMode !== 'buffer' && onChangeLiveHorizon && (
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
              <span>Live Window</span>
              <select
                aria-label="Stage 3/4 Live Regression Window"
                data-testid="timegrapher-live-horizon-select"
                value={String(liveHorizonSec)}
                onChange={(e) => onChangeLiveHorizon(Number(e.target.value))}
                className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-teal-600 cursor-pointer"
              >
                {LIVE_HORIZON_PRESETS_SEC.map((sec) => (
                  <option key={sec} value={String(sec)}>
                    {sec > 0 ? `Last ${sec}s` : 'Full Session'}
                  </option>
                ))}
              </select>
            </label>
          )}

          {pipelineMode !== 'buffer' && onResetLiveSession && (
            <button
              type="button"
              onClick={onResetLiveSession}
              data-testid="timegrapher-live-reset-btn"
              className="inline-flex items-center gap-1 px-2 py-1 text-xs font-mono font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded transition-colors cursor-pointer"
              title="Clear collated live beat points and restart at t = 0s"
            >
              <RotateCcw className="w-3 h-3 text-slate-600" />
              <span>Reset</span>
            </button>
          )}

          <button
            type="button"
            data-testid="stage4-toggle-unfolded-btn"
            onClick={() => setShowUnfoldedPoints((prev) => !prev)}
            className={`inline-flex items-center gap-1 px-2 py-1 text-xs font-mono rounded border transition-colors cursor-pointer ${
              showUnfoldedPoints
                ? 'bg-violet-50 text-violet-900 border-violet-300 hover:bg-violet-100'
                : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
            }`}
            title="Toggle low-quality 0x unfolded visual-only points (excluded from OLS regression)"
          >
            {showUnfoldedPoints ? <Eye className="w-3.5 h-3.5 text-violet-700" /> : <EyeOff className="w-3.5 h-3.5 text-slate-500" />}
            <span>0× Points</span>
          </button>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
            <span>Inlier Gate</span>
            <select
              aria-label="Inlier Gate Threshold"
              data-testid="timegrapher-inlier-threshold-select"
              value={String(inlierThresholdOption)}
              onChange={(e) => setInlierThresholdOption(Number(e.target.value))}
              className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-teal-600 cursor-pointer"
            >
              <option value="0">Auto (±{analysis.inlierThresholdMs.toFixed(2)} ms)</option>
              <option value="0.25">±0.25 ms (Strict)</option>
              <option value="0.5">±0.50 ms</option>
              <option value="1">±1.00 ms</option>
              <option value="2">±2.00 ms (Wide)</option>
            </select>
          </label>
        </div>
      </div>

      {/* Unified Phase Regression & Lock Timeline Canvas */}
      <div className="bg-[#070A12]">
        <canvas
          ref={canvasRef}
          width={CANVAS_WIDTH}
          height={CANVAS_HEIGHT}
          data-testid="watch-timegrapher-canvas"
          className="w-full h-[186px] block"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 bg-[#0B0F19] border-t border-slate-800 text-[11px] font-mono text-slate-400 tabular-nums">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-teal-300">
              Model: y_k = s·t_k + b_parity ({analysis.bph.toLocaleString()} BPH · {extractionResult.evenBeatCount}e/
              {extractionResult.oddBeatCount}o)
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Gated OLS: {analysis.driftSecPerDay >= 0 ? '+' : ''}
              {analysis.driftSecPerDay.toFixed(2)} s/d (Unfiltered: {analysis.unfilteredOlsDriftSecPerDay >= 0 ? '+' : ''}
              {analysis.unfilteredOlsDriftSecPerDay.toFixed(2)} s/d)
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-cyan-300">
              Kalman/PLL: {extractionResult.kalmanLockedRateSPerDay >= 0 ? '+' : ''}
              {extractionResult.kalmanLockedRateSPerDay.toFixed(2)} s/d · BE {extractionResult.kalmanLockedBeatErrorMs.toFixed(2)} ms · MAD
              ±{extractionResult.phaseSpreadMadMs.toFixed(3)} ms
            </span>
          </div>
          <div>
            {extractionResult.lockAcquisitionTimeSec !== null ? (
              <span>
                Lock Acquired: <strong className="text-emerald-400">t = {extractionResult.lockAcquisitionTimeSec.toFixed(2)}s</strong>
              </span>
            ) : (
              <span className="text-rose-400">Acquiring Lock...</span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
