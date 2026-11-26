import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Crosshair } from 'lucide-react';
import { MicroOnsetFoldSnapshot, STAGE4_MICRO_XCORR_HALF_WINDOW_MS, WatchBeatPointExtractionResult } from '../lib/dsp_pipeline/main';

interface MicroOnsetFoldPanelProps {
  extractionResult: WatchBeatPointExtractionResult;
}

type MicroFoldViewMode = 'full' | 'zoom';

const CANVAS_WIDTH = 760;
const CANVAS_HEIGHT = 162;
const CANVAS_DPR = 2;

const ZOOM_MIN_REL_MS = -4.0;
const ZOOM_MAX_REL_MS = 14.0;

function wrapPhaseMs(ms: number, periodMs: number): number {
  const m = ms % periodMs;
  return m < 0 ? m + periodMs : m;
}

function circularDeltaMs(aMs: number, bMs: number, periodMs: number): number {
  let d = (aMs - bMs) % periodMs;
  if (d >= periodMs * 0.5) d -= periodMs;
  if (d < -periodMs * 0.5) d += periodMs;
  return d;
}

function drawShadedCorridor(
  ctx: CanvasRenderingContext2D,
  centerMs: number,
  cycleSpanMs: number,
  plotLeft: number,
  plotW: number,
  topY: number,
  height: number,
  fillStyle: string,
) {
  const startMs = centerMs - STAGE4_MICRO_XCORR_HALF_WINDOW_MS;
  const endMs = centerMs + STAGE4_MICRO_XCORR_HALF_WINDOW_MS;
  const spans: Array<[number, number]> = [];

  if (startMs < 0) {
    spans.push([startMs + cycleSpanMs, cycleSpanMs], [0, Math.min(cycleSpanMs, endMs)]);
  } else if (endMs > cycleSpanMs) {
    spans.push([startMs, cycleSpanMs], [0, endMs - cycleSpanMs]);
  } else {
    spans.push([startMs, endMs]);
  }

  ctx.fillStyle = fillStyle;
  for (const [s0, s1] of spans) {
    const x0 = plotLeft + (s0 / cycleSpanMs) * plotW;
    const x1 = plotLeft + (s1 / cycleSpanMs) * plotW;
    ctx.fillRect(x0, topY, Math.max(2, x1 - x0), height);
  }
}

function drawOnsetFootMarker(ctx: CanvasRenderingContext2D, x: number, topY: number, baseLineY: number, strokeColor: string) {
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 1.6;
  ctx.setLineDash([4, 2]);
  ctx.beginPath();
  ctx.moveTo(x, topY);
  ctx.lineTo(x, baseLineY);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = strokeColor;
  ctx.beginPath();
  ctx.moveTo(x, baseLineY - 5);
  ctx.lineTo(x + 4, baseLineY + 2);
  ctx.lineTo(x - 4, baseLineY + 2);
  ctx.closePath();
  ctx.fill();
}

export const MicroOnsetFoldPanel: React.FC<MicroOnsetFoldPanelProps> = ({ extractionResult }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [viewMode, setViewMode] = useState<MicroFoldViewMode>('full');
  const [selectedPassIdx, setSelectedPassIdx] = useState<number>(-1);

  const folds = extractionResult.microSuperFolds;
  const repFold = extractionResult.microRepresentativeFold;

  useEffect(() => {
    setSelectedPassIdx((prev) => (prev >= 0 && prev < folds.length ? prev : -1));
  }, [folds.length]);

  const activeFold: MicroOnsetFoldSnapshot | null = useMemo(() => {
    if (folds.length === 0) return null;
    if (selectedPassIdx >= 0 && selectedPassIdx < folds.length) {
      return folds[selectedPassIdx];
    }
    return repFold ?? folds[0];
  }, [folds, repFold, selectedPassIdx]);

  const activePassIndex = useMemo(() => {
    if (!activeFold) return -1;
    return folds.indexOf(activeFold);
  }, [folds, activeFold]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(CANVAS_DPR, 0, 0, CANVAS_DPR, 0, 0);
    ctx.fillStyle = '#070A12';
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    for (const frac of [0.28, 0.56, 0.86]) {
      const y = Math.round(CANVAS_HEIGHT * frac) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(CANVAS_WIDTH, y);
      ctx.stroke();
    }

    if (!activeFold || activeFold.profile.length === 0) {
      ctx.font = '11px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#94A3B8';
      ctx.textAlign = 'center';
      ctx.fillText(
        'Awaiting locked watch segment — 2 kHz cross-parity onset fold activates once Stage 4 locks.',
        CANVAS_WIDTH * 0.5,
        CANVAS_HEIGHT * 0.54,
      );
      ctx.textAlign = 'left';
      return;
    }

    const profile = activeFold.profile;
    const n = profile.length;
    const cycleSpanMs = Math.max(1, activeFold.cyclePeriodMs);
    const binMs = cycleSpanMs / n;
    const baseLineY = CANVAS_HEIGHT * 0.86;
    const plotHeight = CANVAS_HEIGHT * 0.6;

    let maxVal = Math.max(1e-5, activeFold.baselineSigma * 4.0);
    for (let i = 0; i < n; i++) {
      if (profile[i] > maxVal) maxVal = profile[i];
    }
    const scaleY = plotHeight / maxVal;

    if (viewMode === 'full') {
      const plotLeft = 8;
      const plotW = CANVAS_WIDTH - 16;
      const msToX = (ms: number) => plotLeft + (wrapPhaseMs(ms, cycleSpanMs) / cycleSpanMs) * plotW;

      drawShadedCorridor(ctx, activeFold.evenMacroPhaseMs, cycleSpanMs, plotLeft, plotW, 22, CANVAS_HEIGHT - 22, 'rgba(6, 182, 212, 0.13)');
      drawShadedCorridor(ctx, activeFold.oddMacroPhaseMs, cycleSpanMs, plotLeft, plotW, 22, CANVAS_HEIGHT - 22, 'rgba(245, 158, 11, 0.13)');

      ctx.strokeStyle = 'rgba(148, 163, 184, 0.32)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      for (const macroMs of [activeFold.evenMacroPhaseMs, activeFold.oddMacroPhaseMs]) {
        const mx = msToX(macroMs);
        ctx.beginPath();
        ctx.moveTo(mx, 22);
        ctx.lineTo(mx, baseLineY);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      const floorY = Math.max(24, baseLineY - activeFold.baselineSigma * scaleY);
      ctx.strokeStyle = '#2DD4BF';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(plotLeft, floorY);
      ctx.lineTo(plotLeft + plotW, floorY);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = '#F59E0B';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = plotLeft + (i / Math.max(1, n - 1)) * plotW;
        const y = Math.max(24, baseLineY - profile[i] * scaleY);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      drawOnsetFootMarker(ctx, msToX(activeFold.evenOnsetPhaseMs), 22, baseLineY, '#22D3EE');
      drawOnsetFootMarker(ctx, msToX(activeFold.oddOnsetPhaseMs), 22, baseLineY, '#FBBF24');

      ctx.fillStyle = 'rgba(11, 15, 25, 0.90)';
      ctx.fillRect(0, 0, CANVAS_WIDTH, 22);
      ctx.font = '10px "IBM Plex Mono", monospace';
      const passLabel = folds.length === 1 ? '1 pass' : `${folds.length} passes`;
      const leftHudText = `2 kHz Fold: ${activeFold.cycleCount}c (${passLabel})`;
      const midHudText = `2×T₀ Onset Fold (${activeFold.cyclePeriodMs.toFixed(1)} ms · ${binMs.toFixed(2)}ms/bin)`;
      const rightHudText = `Tick φ₁=${activeFold.evenOnsetPhaseMs.toFixed(1)}ms · Tock φ₂=${activeFold.oddOnsetPhaseMs.toFixed(1)}ms (BE=${activeFold.beatErrorMs.toFixed(2)}ms)`;

      const leftW = ctx.measureText(leftHudText).width;
      const rightW = ctx.measureText(rightHudText).width;
      const midW = ctx.measureText(midHudText).width;
      const midSlotStart = 10 + leftW + 8;
      const midSlotEnd = CANVAS_WIDTH - 10 - rightW - 8;
      const midX = Math.max(midSlotStart, 0.5 * (midSlotStart + midSlotEnd - midW));

      ctx.textAlign = 'left';
      ctx.fillStyle = '#94A3B8';
      ctx.fillText(leftHudText, 10, 15);
      ctx.fillStyle = '#F59E0B';
      ctx.fillText(midHudText, midX, 15);
      ctx.textAlign = 'right';
      ctx.fillStyle = '#22D3EE';
      ctx.fillText(rightHudText, CANVAS_WIDTH - 10, 15);
      ctx.textAlign = 'left';
    } else {
      const halfW = CANVAS_WIDTH * 0.5;
      const padX = 14;
      const zoomSpanMs = ZOOM_MAX_REL_MS - ZOOM_MIN_REL_MS;

      const panels = [
        {
          onsetMs: activeFold.evenOnsetPhaseMs,
          macroMs: activeFold.evenMacroPhaseMs,
          spanMs: activeFold.evenBurstSpanMs,
          color: '#22D3EE',
          bgTint: 'rgba(6, 182, 212, 0.06)',
          xOffset: 0,
        },
        {
          onsetMs: activeFold.oddOnsetPhaseMs,
          macroMs: activeFold.oddMacroPhaseMs,
          spanMs: activeFold.oddBurstSpanMs,
          color: '#FBBF24',
          bgTint: 'rgba(245, 158, 11, 0.06)',
          xOffset: halfW,
        },
      ];

      for (const p of panels) {
        const left = p.xOffset + padX;
        const w = halfW - padX * 2;
        const relToX = (relMs: number) => left + ((relMs - ZOOM_MIN_REL_MS) / zoomSpanMs) * w;

        const displaySpanMs = p.spanMs > 0 ? p.spanMs : Math.max(activeFold.evenBurstSpanMs, activeFold.oddBurstSpanMs);
        const spanX0 = relToX(0);
        const spanX1 = relToX(Math.min(ZOOM_MAX_REL_MS, displaySpanMs));
        ctx.fillStyle = p.bgTint;
        ctx.fillRect(spanX0, 22, Math.max(2, spanX1 - spanX0), baseLineY - 22);

        let localMax = Math.max(1e-5, activeFold.baselineSigma * 5.0);
        const stepSamples = Math.max(40, Math.round(zoomSpanMs / Math.min(0.125, binMs)));
        for (let k = 0; k <= stepSamples; k++) {
          const relMs = ZOOM_MIN_REL_MS + (k / stepSamples) * zoomSpanMs;
          const idx = Math.round(wrapPhaseMs(p.onsetMs + relMs, cycleSpanMs) / binMs) % n;
          if (profile[idx] > localMax) localMax = profile[idx];
        }
        const localScaleY = plotHeight / localMax;

        const macroRelMs = circularDeltaMs(p.macroMs, p.onsetMs, cycleSpanMs);
        if (macroRelMs >= ZOOM_MIN_REL_MS && macroRelMs <= ZOOM_MAX_REL_MS) {
          const mx = relToX(macroRelMs);
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
          ctx.lineWidth = 1.1;
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          ctx.moveTo(mx, 24);
          ctx.lineTo(mx, baseLineY);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.font = '9px "IBM Plex Mono", monospace';
          ctx.fillStyle = '#94A3B8';
          ctx.fillText(`centroid ${macroRelMs >= 0 ? '+' : ''}${macroRelMs.toFixed(1)}ms`, Math.min(left + w - 95, mx + 3), 34);
        }

        const floorY = Math.max(24, baseLineY - activeFold.baselineSigma * localScaleY);
        ctx.strokeStyle = 'rgba(45, 212, 191, 0.55)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(left, floorY);
        ctx.lineTo(left + w, floorY);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.strokeStyle = '#F59E0B';
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        for (let k = 0; k <= stepSamples; k++) {
          const relMs = ZOOM_MIN_REL_MS + (k / stepSamples) * zoomSpanMs;
          const binPos = wrapPhaseMs(p.onsetMs + relMs, cycleSpanMs) / binMs;
          const i0 = Math.floor(binPos) % n;
          const i1 = (i0 + 1) % n;
          const frac = binPos - Math.floor(binPos);
          const val = profile[i0] * (1 - frac) + profile[i1] * frac;
          const x = relToX(relMs);
          const y = Math.max(24, baseLineY - val * localScaleY);
          if (k === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();

        drawOnsetFootMarker(ctx, relToX(0), 22, baseLineY, p.color);

        ctx.font = '9px "IBM Plex Mono", monospace';
        ctx.fillStyle = '#64748B';
        ctx.textAlign = 'center';
        for (const tickMs of [-2, 0, 2, 5, 8, 12]) {
          const tx = relToX(tickMs);
          ctx.fillText(`${tickMs > 0 ? '+' : ''}${tickMs}ms`, tx, CANVAS_HEIGHT - 5);
        }
        ctx.textAlign = 'left';
      }

      ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(halfW + 0.5, 0);
      ctx.lineTo(halfW + 0.5, CANVAS_HEIGHT);
      ctx.stroke();

      ctx.fillStyle = 'rgba(11, 15, 25, 0.90)';
      ctx.fillRect(0, 0, CANVAS_WIDTH, 22);
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#22D3EE';
      ctx.fillText(
        `Tick (Even) Onset φ₁=${activeFold.evenOnsetPhaseMs.toFixed(2)}ms · Span ${activeFold.evenBurstSpanMs.toFixed(1)}ms`,
        10,
        15,
      );
      ctx.fillStyle = '#FBBF24';
      ctx.fillText(
        `Tock (Odd) Onset φ₂=${activeFold.oddOnsetPhaseMs.toFixed(2)}ms · Span ${activeFold.oddBurstSpanMs.toFixed(1)}ms`,
        halfW + 10,
        15,
      );
      ctx.textAlign = 'right';
      ctx.fillStyle = '#34D399';
      ctx.fillText(`BE=${activeFold.beatErrorMs.toFixed(2)}ms`, CANVAS_WIDTH - 10, 15);
      ctx.textAlign = 'left';
    }
  }, [activeFold, folds.length, viewMode]);

  return (
    <section
      aria-label="Stage 4 Micro 2 kHz Onset Fold Module"
      data-testid="micro-onset-fold-module"
      className="bg-white border border-slate-200 rounded-md overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-slate-100 border-b border-slate-300">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <Crosshair className="w-4 h-4 text-cyan-700" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-800">
              Stage 4 Micro: 2 kHz Super-Fold &amp; Cross-Parity Onsets (2×T₀)
            </h2>
          </div>

          {activeFold ? (
            <>
              <span className="text-xs font-mono text-slate-600 tabular-nums">
                Super-Fold:{' '}
                <strong className="text-slate-900">
                  {activeFold.cycleCount} cycles ({((activeFold.cycleCount * activeFold.cyclePeriodMs) / 1000).toFixed(2)}s ·{' '}
                  {(activeFold.cyclePeriodMs / activeFold.profile.length).toFixed(2)} ms/bin)
                </strong>
              </span>
              <span aria-hidden="true" className="hidden sm:inline text-slate-300">
                ·
              </span>
              <span data-testid="micro-onset-be-readout" className="text-xs font-mono text-slate-600 tabular-nums">
                Onset BE: <strong className="text-cyan-700">{activeFold.beatErrorMs.toFixed(2)} ms</strong>{' '}
                <span className="text-slate-500">(vs Macro centroid {extractionResult.macroCentroidBeatErrorMs.toFixed(2)} ms)</span>
              </span>
              <span aria-hidden="true" className="hidden sm:inline text-slate-300">
                ·
              </span>
              <span
                data-testid="micro-onset-match-readout"
                className={`text-xs font-mono px-2 py-0.5 rounded border tabular-nums ${
                  activeFold.highConfidence
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
                }`}
              >
                Tick↔Tock Match:{' '}
                <strong className={activeFold.highConfidence ? 'text-emerald-700' : 'text-amber-700'}>
                  {Math.round(activeFold.xcorrSimilarity * 100)}%
                </strong>{' '}
                <span>({activeFold.highConfidence ? 'high' : 'low'})</span>
              </span>
              <span data-testid="micro-onset-span-readout" className="text-xs font-mono text-slate-600 tabular-nums">
                Span:{' '}
                <strong className="text-slate-800">
                  {activeFold.evenBurstSpanMs.toFixed(1)} / {activeFold.oddBurstSpanMs.toFixed(1)} ms
                </strong>
              </span>
            </>
          ) : (
            <span className="text-xs font-mono text-slate-500">Standby (waiting for locked watch segment)</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {folds.length > 1 && (
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
              <span>Pass</span>
              <select
                aria-label="Select 2 kHz Super-Fold Pass"
                data-testid="micro-onset-pass-select"
                value={String(activePassIndex)}
                onChange={(e) => setSelectedPassIdx(Number(e.target.value))}
                className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
              >
                {folds.map((f, idx) => (
                  <option key={`${f.segmentId}-${f.startCycle}-${idx}`} value={String(idx)}>
                    Pass #{idx + 1} (c{f.startCycle}–{f.endCycle} · BE={f.beatErrorMs.toFixed(2)}ms)
                  </option>
                ))}
              </select>
            </label>
          )}

          <div
            role="group"
            aria-label="2 kHz Fold View Mode"
            className="inline-flex rounded border border-slate-300 bg-white overflow-hidden text-xs font-mono"
          >
            <button
              type="button"
              data-testid="micro-onset-view-full"
              onClick={() => setViewMode('full')}
              className={`px-2.5 py-1 cursor-pointer transition-colors ${
                viewMode === 'full' ? 'bg-cyan-600 text-white font-semibold' : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              Full 2×T₀
            </button>
            <button
              type="button"
              data-testid="micro-onset-view-zoom"
              onClick={() => setViewMode('zoom')}
              className={`px-2.5 py-1 border-l border-slate-300 cursor-pointer transition-colors ${
                viewMode === 'zoom' ? 'bg-cyan-600 text-white font-semibold' : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              Zoom Tick &amp; Tock
            </button>
          </div>
        </div>
      </div>

      <div className="bg-[#070A12]">
        <canvas
          ref={canvasRef}
          width={CANVAS_WIDTH * CANVAS_DPR}
          height={CANVAS_HEIGHT * CANVAS_DPR}
          data-testid="micro-onset-fold-canvas"
          className="w-full h-[150px] block"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 bg-[#0B0F19] border-t border-slate-800 text-[11px] font-mono text-slate-400 tabular-nums">
          {activeFold ? (
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-cyan-300">
                Stage 4 Micro: Cycles {activeFold.startCycle}–{activeFold.endCycle} (seg #{activeFold.segmentId})
              </span>
              <span aria-hidden="true">·</span>
              <span>
                2×T₀ Pair: {activeFold.cyclePeriodMs.toFixed(2)} ms (T_beat={activeFold.beatPeriodMs.toFixed(3)} ms)
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Tick Onset φ₁={activeFold.evenOnsetPhaseMs.toFixed(2)} ms · Tock Onset φ₂={activeFold.oddOnsetPhaseMs.toFixed(2)} ms
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Macro Centroid: {activeFold.evenMacroPhaseMs.toFixed(1)} / {activeFold.oddMacroPhaseMs.toFixed(1)} ms
              </span>
            </div>
          ) : (
            <span>2 kHz Micro Onset Fold inactive — no locked watch segments in current buffer.</span>
          )}
        </div>
      </div>
    </section>
  );
};
