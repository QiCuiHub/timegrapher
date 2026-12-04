import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Crosshair, XCircle } from 'lucide-react';
import {
  MicroConfidenceGateStatus,
  MicroCorridorClick,
  MicroOnsetFoldSnapshot,
  STAGE3_MICRO_MAX_DURATION_SEC,
  STAGE3_MICRO_MIN_SPLIT_HALF_BLOCKS,
  STAGE3_MICRO_XCORR_HALF_WINDOW_MS,
  WatchBeatPointExtractionResult,
  selectModeParityLiftTimeMs,
} from '../lib/dsp_pipeline/main';

interface MicroOnsetFoldPanelProps {
  extractionResult: WatchBeatPointExtractionResult;
}

type MicroFoldViewMode = 'full' | 'zoom';

const CANVAS_WIDTH = 760;
const CANVAS_HEIGHT = 162;
const CANVAS_DPR = 2;

const ZOOM_MIN_REL_MS = -4.0;
const ZOOM_MAX_REL_MS = 16.0;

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
  const startMs = centerMs - STAGE3_MICRO_XCORR_HALF_WINDOW_MS;
  const endMs = centerMs + STAGE3_MICRO_XCORR_HALF_WINDOW_MS;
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
  const amplitude = extractionResult.amplitude;

  useEffect(() => {
    setSelectedPassIdx((prev) => (prev >= 0 && prev < folds.length ? prev : -1));
  }, [folds.length]);

  const activeFold: MicroOnsetFoldSnapshot | null = useMemo(() => {
    if (folds.length === 0) return null;
    if (selectedPassIdx >= 0 && selectedPassIdx < folds.length) {
      return folds[selectedPassIdx];
    }
    return repFold ?? folds[folds.length - 1];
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
        'Awaiting locked watch segment — 2 kHz Adaptive 2D Micro epoch activates once Stage 3 locks.',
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
      const blkCount = activeFold.accumulatedBlocks;
      const durSec = activeFold.accumulatedDurationSec ?? (activeFold.cycleCount * activeFold.cyclePeriodMs) / 1000;
      const epTag = activeFold.passIndex !== undefined ? `Ep #${activeFold.passIndex + 1} · ` : '';
      const leftHudText =
        blkCount !== undefined
          ? `2D Micro ${epTag}${activeFold.cycleCount}c (${blkCount}b · ${durSec.toFixed(1)}s)`
          : `2D Micro ${epTag}${activeFold.cycleCount}c`;
      const midHudText = `2×T₀ Leading-Edge CFD Fold (${activeFold.cyclePeriodMs.toFixed(1)} ms · ${binMs.toFixed(2)}ms/bin)`;
      const beTag = activeFold.highConfidence
        ? `BE=${activeFold.beatErrorMs.toFixed(2)}ms`
        : `BE=${extractionResult.macroCentroidBeatErrorMs.toFixed(2)}ms (fallback)`;
      const rightHudText = `Tick φ₁=${activeFold.evenOnsetPhaseMs.toFixed(1)}ms · Tock φ₂=${activeFold.oddOnsetPhaseMs.toFixed(1)}ms (${beTag})`;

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

      const panels: Array<{
        onsetMs: number;
        macroMs: number;
        spanMs: number;
        clicks: MicroCorridorClick[];
        color: string;
        bgTint: string;
        xOffset: number;
      }> = [
        {
          onsetMs: activeFold.evenOnsetPhaseMs,
          macroMs: activeFold.evenMacroPhaseMs,
          spanMs: activeFold.evenBurstSpanMs,
          clicks: activeFold.evenClicks ?? [],
          color: '#22D3EE',
          bgTint: 'rgba(6, 182, 212, 0.06)',
          xOffset: 0,
        },
        {
          onsetMs: activeFold.oddOnsetPhaseMs,
          macroMs: activeFold.oddMacroPhaseMs,
          spanMs: activeFold.oddBurstSpanMs,
          clicks: activeFold.oddClicks ?? [],
          color: '#FBBF24',
          bgTint: 'rgba(245, 158, 11, 0.06)',
          xOffset: halfW,
        },
      ];

      for (const p of panels) {
        const left = p.xOffset + padX;
        const w = halfW - padX * 2;
        const relToX = (relMs: number) => left + ((relMs - ZOOM_MIN_REL_MS) / zoomSpanMs) * w;

        const liftSel = selectModeParityLiftTimeMs(p.clicks, activeFold.beatPeriodMs, amplitude.liftAngleDeg, amplitude.testMode);
        const displaySpanMs =
          liftSel?.liftTimeMs ?? (p.spanMs > 0 ? p.spanMs : Math.max(activeFold.evenBurstSpanMs, activeFold.oddBurstSpanMs));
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
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.4)';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          ctx.moveTo(mx, 24);
          ctx.lineTo(mx, baseLineY);
          ctx.stroke();
          ctx.setLineDash([]);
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

        // Draw detected P1..Pk CFD-35 onset markers and symmetric lift-time bracket
        drawOnsetFootMarker(ctx, relToX(0), 22, baseLineY, p.color);
        ctx.font = '9px "IBM Plex Mono", monospace';
        for (let idx = 0; idx < p.clicks.length; idx++) {
          const clk = p.clicks[idx];
          if (clk.relOnsetMs < ZOOM_MIN_REL_MS || clk.relOnsetMs > ZOOM_MAX_REL_MS) continue;
          const cx = relToX(clk.relOnsetMs);
          const isLockClick = liftSel?.lockClickIndex === idx;
          if (idx > 0) {
            ctx.strokeStyle = isLockClick ? '#34D399' : 'rgba(148, 163, 184, 0.55)';
            ctx.lineWidth = isLockClick ? 1.5 : 1;
            ctx.setLineDash(isLockClick ? [3, 2] : [2, 3]);
            ctx.beginPath();
            ctx.moveTo(cx, 32);
            ctx.lineTo(cx, baseLineY);
            ctx.stroke();
            ctx.setLineDash([]);
          }
          ctx.fillStyle = idx === 0 ? p.color : isLockClick ? '#34D399' : '#94A3B8';
          ctx.textAlign = 'center';
          ctx.fillText(`P${idx + 1}`, cx, 31);
        }

        if (liftSel && liftSel.liftTimeMs > 0 && liftSel.liftTimeMs <= ZOOM_MAX_REL_MS) {
          const x0 = relToX(0);
          const x1 = relToX(liftSel.liftTimeMs);
          const brY = 40;
          ctx.strokeStyle = 'rgba(52, 211, 153, 0.85)';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(x0, brY - 3);
          ctx.lineTo(x0, brY);
          ctx.lineTo(x1, brY);
          ctx.lineTo(x1, brY - 3);
          ctx.stroke();
          ctx.fillStyle = '#34D399';
          ctx.textAlign = 'center';
          ctx.fillText(`Δt ${liftSel.liftTimeMs.toFixed(2)}ms`, 0.5 * (x0 + x1), brY + 10);
        }

        ctx.fillStyle = '#64748B';
        ctx.textAlign = 'center';
        for (const tickMs of [-2, 0, 2, 5, 8, 11, 14]) {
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
        `Tick φ₁=${activeFold.evenOnsetPhaseMs.toFixed(2)}ms${activeFold.evenLiftTimeMs ? ` · Δt=${activeFold.evenLiftTimeMs.toFixed(2)}ms` : ''}`,
        10,
        15,
      );
      ctx.fillStyle = '#FBBF24';
      ctx.fillText(
        `Tock φ₂=${activeFold.oddOnsetPhaseMs.toFixed(2)}ms${activeFold.oddLiftTimeMs ? ` · Δt=${activeFold.oddLiftTimeMs.toFixed(2)}ms` : ''}`,
        halfW + 10,
        15,
      );
      ctx.textAlign = 'right';
      ctx.fillStyle = activeFold.highConfidence ? '#34D399' : '#FBBF24';
      ctx.fillText(
        activeFold.highConfidence
          ? `BE=${activeFold.beatErrorMs.toFixed(2)}ms (CFD)`
          : `BE=${extractionResult.macroCentroidBeatErrorMs.toFixed(2)}ms (centroid)`,
        CANVAS_WIDTH - 10,
        15,
      );
      ctx.textAlign = 'left';
    }
  }, [activeFold, amplitude.liftAngleDeg, amplitude.testMode, extractionResult.macroCentroidBeatErrorMs, viewMode]);

  const gates: MicroConfidenceGateStatus | null = activeFold?.gates ?? extractionResult.microGates ?? null;
  const needsMoreSplitBlocks =
    activeFold?.accumulatedBlocks !== undefined && activeFold.accumulatedBlocks < STAGE3_MICRO_MIN_SPLIT_HALF_BLOCKS;
  const gateIndicators = useMemo(() => {
    return [
      {
        id: 'micro-gate-1',
        label: 'G1 Split-Half',
        passed: gates?.splitHalfPassed ?? null,
        detail: !gates
          ? '—'
          : needsMoreSplitBlocks
            ? `Need ≥${STAGE3_MICRO_MIN_SPLIT_HALF_BLOCKS} blks`
            : `Δ${gates.splitHalfBeatErrorDiffMs.toFixed(2)}ms · r=${Math.round(gates.splitHalfLogCorr * 100)}%`,
        tooltip: 'Gate 1 — Split-Half Stability: |BE_A − BE_B| ≤ 0.25 ms AND min(rHalfLog_E, rHalfLog_O) ≥ 90%',
      },
      {
        id: 'micro-gate-2',
        label: 'G2 Pre-Onset',
        passed: gates?.preOnsetPassed ?? null,
        detail: !gates
          ? '—'
          : needsMoreSplitBlocks
            ? `Need ≥${STAGE3_MICRO_MIN_SPLIT_HALF_BLOCKS} blks`
            : `C=${gates.preOnsetCoincZ.toFixed(1)}σ · X=${gates.preOnsetCrossZ.toFixed(1)}`,
        tooltip: 'Gate 2 — Pre-Onset Null Test (H₀ on [-10.0, -2.5] ms before P1): coincZ ≤ 2.2σ AND crossZ ≤ 2.5',
      },
      {
        id: 'micro-gate-3',
        label: 'G3 Peaks/SNR',
        passed: gates?.clickPowerPassed ?? null,
        detail: !gates ? '—' : `${gates.evenPeakCount}/${gates.oddPeakCount} pk · ${Math.min(gates.evenMaxZ, gates.oddMaxZ).toFixed(0)}σ`,
        tooltip: 'Gate 3 — Click Count & Power: min(N_E, N_O) ≥ 2; if N = 2 on either parity, require Z_max ≥ 50σ',
      },
      {
        id: 'micro-gate-4',
        label: 'G4 Bg Clean',
        passed: gates?.backgroundPassed ?? null,
        detail: !gates ? '—' : `max ${gates.bgMaxZ.toFixed(1)}σ`,
        tooltip: 'Gate 4 — Quiet Background Cleanliness: inter-beat bgMaxZ ≤ 4.0σ',
      },
    ];
  }, [gates, needsMoreSplitBlocks]);
  const passedGateCount = gateIndicators.filter((g) => g.passed === true).length;

  return (
    <section
      aria-label="Stage 3 Micro 2 kHz Onset Fold Module"
      data-testid="micro-onset-fold-module"
      className="bg-white border border-slate-200 rounded-md overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-slate-100 border-b border-slate-300">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <Crosshair className="w-4 h-4 text-cyan-700" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-800">
              Stage 3 Micro: Repeating 2D Fold, Onsets &amp; Lift Time (2×T₀)
            </h2>
          </div>

          {activeFold ? (
            <>
              <span className="text-xs font-mono text-slate-600 tabular-nums">
                Epoch:{' '}
                <strong className="text-slate-900">
                  {activeFold.cycleCount}c{activeFold.accumulatedBlocks !== undefined ? ` · ${activeFold.accumulatedBlocks}b` : ''} (
                  {(activeFold.accumulatedDurationSec ?? (activeFold.cycleCount * activeFold.cyclePeriodMs) / 1000).toFixed(1)}s /{' '}
                  {STAGE3_MICRO_MAX_DURATION_SEC.toFixed(0)}s · {(activeFold.cyclePeriodMs / activeFold.profile.length).toFixed(2)} ms/bin)
                </strong>
                {activeFold.isFinal !== undefined && (
                  <span className="ml-1 text-slate-500">[{activeFold.isFinal ? 'finalized' : 'accumulating'}]</span>
                )}
                {(extractionResult.microInProgressBlocks ?? 0) > 0 && (
                  <span className="ml-1 text-cyan-700">(next: {extractionResult.microInProgressBlocks}b)</span>
                )}
              </span>
              <span aria-hidden="true" className="hidden sm:inline text-slate-300">
                ·
              </span>
              <span data-testid="micro-onset-be-readout" className="text-xs font-mono text-slate-600 tabular-nums">
                {activeFold.highConfidence ? (
                  <>
                    Onset BE: <strong className="text-cyan-700">{activeFold.beatErrorMs.toFixed(2)} ms</strong>{' '}
                    <span className="text-slate-500">(vs Macro centroid {extractionResult.macroCentroidBeatErrorMs.toFixed(2)} ms)</span>
                  </>
                ) : (
                  <>
                    Active BE: <strong className="text-amber-700">{extractionResult.macroCentroidBeatErrorMs.toFixed(2)} ms</strong>{' '}
                    <span className="text-slate-500">(Macro fallback · CFD cand. {activeFold.beatErrorMs.toFixed(2)} ms)</span>
                  </>
                )}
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
                {activeFold.highConfidence ? (
                  <>
                    <strong className="text-emerald-700">CFD Onset</strong> <span>(HIGH)</span>
                  </>
                ) : (
                  <>
                    <strong className="text-amber-700">Centroid Fallback</strong> <span>(LOW)</span>
                  </>
                )}
              </span>
              <span
                data-testid="micro-amplitude-readout"
                title={amplitude.reason}
                className="text-xs font-mono text-slate-600 tabular-nums"
              >
                Amp:{' '}
                {amplitude.status === 'valid' && amplitude.amplitudeDeg !== null ? (
                  <strong className="text-teal-700">
                    {Math.round(amplitude.amplitudeDeg)}° ±{Math.round(amplitude.uncertaintyDeg ?? 0)}°
                  </strong>
                ) : (
                  <strong className="text-slate-400">—</strong>
                )}{' '}
                <span className="text-slate-500">
                  (Δt {activeFold.evenLiftTimeMs != null ? activeFold.evenLiftTimeMs.toFixed(1) : activeFold.evenBurstSpanMs.toFixed(1)} /{' '}
                  {activeFold.oddLiftTimeMs != null ? activeFold.oddLiftTimeMs.toFixed(1) : activeFold.oddBurstSpanMs.toFixed(1)} ms)
                </span>
              </span>
            </>
          ) : (
            <span className="text-xs font-mono text-slate-500">Standby (waiting for locked watch segment)</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {folds.length > 1 && (
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
              <span>Epoch</span>
              <select
                aria-label="Select Stage 3 Micro Fold Epoch"
                data-testid="micro-onset-pass-select"
                value={String(activePassIndex)}
                onChange={(e) => setSelectedPassIdx(Number(e.target.value))}
                className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
              >
                {folds.map((f, idx) => (
                  <option key={`${f.segmentId}-${f.passIndex ?? idx}-${f.startCycle}`} value={String(idx)}>
                    Seg #{f.segmentId} Ep #{(f.passIndex ?? idx) + 1} (c{f.startCycle}–{f.endCycle} · {f.highConfidence ? 'HIGH' : 'LOW'} ·
                    BE=
                    {f.beatErrorMs.toFixed(2)}ms)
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

      {/* 4 Statistical Confidence Gate Pass/Fail Indicators */}
      <div
        data-testid="micro-confidence-gates"
        className="flex flex-wrap items-center gap-2 px-4 py-1.5 bg-slate-50 border-b border-slate-200 text-[11px] font-mono tabular-nums"
      >
        <span className="text-slate-600 font-semibold uppercase tracking-wide">
          Confidence Gates ({gates ? `${passedGateCount}/4` : '—/4'}):
        </span>
        {gateIndicators.map((gate) => {
          const isPass = gate.passed === true;
          const isFail = gate.passed === false;
          const pillClass = isPass
            ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
            : isFail
              ? 'bg-rose-50 border-rose-300 text-rose-900'
              : 'bg-slate-100 border-slate-200 text-slate-400';
          return (
            <span
              key={gate.id}
              data-testid={gate.id}
              data-gate-passed={gate.passed === null ? 'pending' : String(gate.passed)}
              title={gate.tooltip}
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border ${pillClass}`}
            >
              {isPass ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" aria-label="Passed" />
              ) : isFail ? (
                <XCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" aria-label="Failed" />
              ) : (
                <span className="inline-block w-2 h-2 rounded-full bg-slate-300 shrink-0" aria-hidden="true" />
              )}
              <strong className="font-semibold">{gate.label}</strong>
              <span className={isPass ? 'text-emerald-700' : isFail ? 'text-rose-700' : 'text-slate-400'}>{gate.detail}</span>
            </span>
          );
        })}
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
                Stage 3 Micro: Cycles {activeFold.startCycle}–{activeFold.endCycle} (seg #{activeFold.segmentId} · ep #
                {(activeFold.passIndex ?? 0) + 1}/{folds.length})
              </span>
              <span aria-hidden="true">·</span>
              <span>
                2×T₀ Pair: {activeFold.cyclePeriodMs.toFixed(2)} ms (T_beat={activeFold.beatPeriodMs.toFixed(3)} ms)
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Tick φ₁={activeFold.evenOnsetPhaseMs.toFixed(2)} ms · Tock φ₂={activeFold.oddOnsetPhaseMs.toFixed(2)} ms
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
