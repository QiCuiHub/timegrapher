import React, { useEffect, useMemo, useRef } from 'react';
import { Layers } from 'lucide-react';
import { COMMON_WATCH_BPH_PRESETS, sanitizeWatchBph } from '../lib/watchBph';
import {
  AGGRESSIVE_COMB_INTERFERENCE_HZ,
  DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
  DEFAULT_STAGE2_COMB_MAX_HARMONIC,
  DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
  deriveCombMaxHarmonic,
  SubEpochFoldingResult,
} from '../lib/dsp_pipeline/main';

interface SubEpochFoldingPanelProps {
  watchBph: number;
  combCancellationEnabled?: boolean;
  combMaxHarmonic?: number;
  combMarginSigma?: number;
  foldingResult: SubEpochFoldingResult;
  isLiveMode?: boolean;
  stage2IsLiveBlock?: boolean;
  onChangeWatchBph: (bph: number) => void;
  onChangeCombPreset?: (enabled: boolean, maxHarmonic: number, marginSigma: number) => void;
}

const MODULE_CANVAS_WIDTH = 760;
const MODULE_CANVAS_HEIGHT = 162;

function buildStage2CombPresets(cyclePeriodMs: number): {
  id: string;
  label: string;
  enabled: boolean;
  maxHarmonic: number;
  marginSigma: number;
}[] {
  const stdMax = deriveCombMaxHarmonic(cyclePeriodMs);
  const aggMax = deriveCombMaxHarmonic(cyclePeriodMs, AGGRESSIVE_COMB_INTERFERENCE_HZ);
  return [
    {
      id: 'off',
      label: 'Off (Disabled)',
      enabled: false,
      maxHarmonic: stdMax,
      marginSigma: DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
    },
    {
      id: 'standard',
      label: `Standard ≤72 Hz (m=3..${stdMax} · 3.0σ)`,
      enabled: true,
      maxHarmonic: stdMax,
      marginSigma: DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
    },
    {
      id: 'aggressive',
      label: `Aggressive ≤125 Hz (m=3..${aggMax} · 4.0σ)`,
      enabled: true,
      maxHarmonic: aggMax,
      marginSigma: 4.0,
    },
  ];
}

export const SubEpochFoldingPanel: React.FC<SubEpochFoldingPanelProps> = ({
  watchBph,
  combCancellationEnabled = DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
  combMaxHarmonic = DEFAULT_STAGE2_COMB_MAX_HARMONIC,
  combMarginSigma = DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
  foldingResult,
  isLiveMode = false,
  stage2IsLiveBlock = false,
  onChangeWatchBph,
  onChangeCombPreset,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const activeBph = sanitizeWatchBph(watchBph) || 21600;
  const combPresets = useMemo(() => buildStage2CombPresets(foldingResult.cyclePeriodMs), [foldingResult.cyclePeriodMs]);

  const activeCombPresetId = useMemo(() => {
    if (!combCancellationEnabled) return 'off';
    const match = combPresets.find(
      (p) => p.enabled && p.maxHarmonic === combMaxHarmonic && Math.abs(p.marginSigma - combMarginSigma) < 1e-6,
    );
    return match ? match.id : 'custom';
  }, [combPresets, combCancellationEnabled, combMaxHarmonic, combMarginSigma]);

  const effectiveProfile = foldingResult.masterFoldedProfile;
  const effectiveBaselineFloor = foldingResult.masterBaselineFloor;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.fillStyle = '#070A12';
    ctx.fillRect(0, 0, MODULE_CANVAS_WIDTH, MODULE_CANVAS_HEIGHT);

    // Subtle horizontal measurement grid
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    for (const frac of [0.28, 0.56, 0.86]) {
      const y = Math.round(MODULE_CANVAS_HEIGHT * frac) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(MODULE_CANVAS_WIDTH, y);
      ctx.stroke();
    }

    const profile = effectiveProfile;
    const n = profile.length;
    if (n === 0) return;

    let maxVal = Math.max(1e-5, effectiveBaselineFloor * 2.2);
    for (let i = 0; i < n; i++) {
      if (profile[i] > maxVal) maxVal = profile[i];
    }

    const baseLineY = MODULE_CANVAS_HEIGHT * 0.86;
    const plotHeight = MODULE_CANVAS_HEIGHT * 0.6;
    const scaleY = plotHeight / maxVal;
    const cycleSpanMs = Math.max(1, foldingResult.cyclePeriodMs);

    if (foldingResult.hasGlobalEpochLock) {
      // Highlight Primary ("Tick") locked phase gate window
      const gateCenterFrac = foldingResult.lockedPhaseMs / cycleSpanMs;
      const gateHalfFrac = foldingResult.peakCorridorMs / cycleSpanMs;
      const gx0 = Math.max(8, (gateCenterFrac - gateHalfFrac) * (MODULE_CANVAS_WIDTH - 16) + 8);
      const gx1 = Math.min(MODULE_CANVAS_WIDTH - 8, (gateCenterFrac + gateHalfFrac) * (MODULE_CANVAS_WIDTH - 16) + 8);
      ctx.fillStyle = 'rgba(6, 182, 212, 0.14)';
      ctx.fillRect(gx0, 22, Math.max(4, gx1 - gx0), MODULE_CANVAS_HEIGHT - 22);
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.45)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      const gxCenter = gateCenterFrac * (MODULE_CANVAS_WIDTH - 16) + 8;
      ctx.moveTo(gxCenter, 22);
      ctx.lineTo(gxCenter, baseLineY);
      ctx.stroke();
      ctx.setLineDash([]);

      // Highlight Secondary ("Tock") phase gate window in the 2xT0 Tick+Tock cycle
      const secCenterFrac = foldingResult.secondaryLockedPhaseMs / cycleSpanMs;
      const sx0 = Math.max(8, (secCenterFrac - gateHalfFrac) * (MODULE_CANVAS_WIDTH - 16) + 8);
      const sx1 = Math.min(MODULE_CANVAS_WIDTH - 8, (secCenterFrac + gateHalfFrac) * (MODULE_CANVAS_WIDTH - 16) + 8);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.14)';
      ctx.fillRect(sx0, 22, Math.max(4, sx1 - sx0), MODULE_CANVAS_HEIGHT - 22);
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      const sxCenter = secCenterFrac * (MODULE_CANVAS_WIDTH - 16) + 8;
      ctx.moveTo(sxCenter, 22);
      ctx.lineTo(sxCenter, baseLineY);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Draw baseline floor line
    const floorY = Math.max(24, baseLineY - effectiveBaselineFloor * scaleY);
    ctx.strokeStyle = '#2DD4BF';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(8, floorY);
    ctx.lineTo(MODULE_CANVAS_WIDTH - 8, floorY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Draw Master Coherent Folded Profile F(tau)
    ctx.strokeStyle = '#F59E0B';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = (i / Math.max(1, n - 1)) * (MODULE_CANVAS_WIDTH - 16) + 8;
      const y = Math.max(24, baseLineY - profile[i] * scaleY);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Top HUD legend bar
    ctx.fillStyle = 'rgba(11, 15, 25, 0.90)';
    ctx.fillRect(0, 0, MODULE_CANVAS_WIDTH, 22);
    ctx.font = '10px "IBM Plex Mono", monospace';
    const leftHudText = stage2IsLiveBlock
      ? `Block Fold: ${foldingResult.bootstrapBeats}b (c${foldingResult.candidateStartCycle}–${foldingResult.candidateEndCycle})`
      : `Radon: ${foldingResult.bootstrapBeats}b (${foldingResult.bootstrapCycles}c)`;
    const midHudText = `2×T₀ Fold (${foldingResult.cyclePeriodMs.toFixed(1)} ms)`;
    const rightHudText = `Tick φ₁=${foldingResult.lockedPhaseMs.toFixed(1)}ms · Tock φ₂=${foldingResult.secondaryLockedPhaseMs.toFixed(1)}ms (BE=${foldingResult.foldedBeatErrorMs.toFixed(2)}ms)`;

    const leftW = ctx.measureText(leftHudText).width;
    const rightW = ctx.measureText(rightHudText).width;
    const midW = ctx.measureText(midHudText).width;
    const midSlotStart = 10 + leftW + 10;
    const midSlotEnd = MODULE_CANVAS_WIDTH - 10 - rightW - 10;
    const midX = Math.max(midSlotStart, 0.5 * (midSlotStart + midSlotEnd - midW));

    ctx.textAlign = 'left';
    ctx.fillStyle = '#94A3B8';
    ctx.fillText(leftHudText, 10, 15);
    ctx.fillStyle = '#F59E0B';
    ctx.fillText(midHudText, midX, 15);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#22D3EE';
    ctx.fillText(rightHudText, MODULE_CANVAS_WIDTH - 10, 15);
    ctx.textAlign = 'left';
  }, [foldingResult, effectiveProfile, effectiveBaselineFloor, stage2IsLiveBlock]);

  return (
    <section
      aria-label="Sub-Epoch Folding Module"
      data-testid="sub-epoch-folding-module"
      className="bg-white border border-slate-200 rounded-md overflow-hidden"
    >
      {/* Header & Telemetry Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-slate-100 border-b border-slate-300">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <Layers className="w-4 h-4 text-cyan-700" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-800">Stage 2: Epoch Folding on Beats (2×T₀)</h2>
          </div>

          <span className="text-xs font-mono text-slate-600 tabular-nums">
            Bootstrap:{' '}
            <strong className="text-slate-900">
              M={foldingResult.bootstrapBeats} beats ({foldingResult.bootstrapCycles} cycles)
            </strong>{' '}
            ({((foldingResult.bootstrapBeats * foldingResult.tickPeriodMs) / 1000).toFixed(2)}s · +
            {foldingResult.coherentSnrGainDb.toFixed(1)} dB gain)
          </span>
          <span aria-hidden="true" className="hidden sm:inline text-slate-300">
            ·
          </span>
          <span data-testid="sub-epoch-snr-readout" className="text-xs font-mono text-slate-600 tabular-nums">
            Folded Peak SNR: <strong className="text-amber-700">+{foldingResult.foldedPeakSnrDb.toFixed(1)} dB</strong>{' '}
            <span className="text-slate-500">(C₂={Math.round(foldingResult.twoPeakConcentration * 100)}%)</span>
          </span>
          <span aria-hidden="true" className="hidden sm:inline text-slate-300">
            ·
          </span>
          <span data-testid="sub-epoch-pll-readout" className="text-xs font-mono text-slate-600 tabular-nums">
            Alignment:{' '}
            <strong className={foldingResult.hasGlobalEpochLock ? 'text-cyan-800' : 'text-slate-500'}>
              {foldingResult.hasGlobalEpochLock
                ? `Locked (${foldingResult.bootstrapBeats}b Radon · ${
                    foldingResult.radonRateSPerDay >= 0 ? '+' : ''
                  }${foldingResult.radonRateSPerDay.toFixed(1)} s/d)`
                : `Searching (${foldingResult.radonCandidateAttempts} Radon windows)`}
            </strong>
          </span>
          <span aria-hidden="true" className="hidden sm:inline text-slate-300">
            ·
          </span>
          <span data-testid="sub-epoch-comb-readout" className="text-xs font-mono text-slate-600 tabular-nums">
            Comb Cancel:{' '}
            <strong
              className={
                !foldingResult.combCancellationEnabled
                  ? 'text-slate-500'
                  : foldingResult.cancelledCombHarmonics.length > 0
                    ? 'text-teal-700'
                    : 'text-slate-700'
              }
            >
              {!foldingResult.combCancellationEnabled
                ? 'Off'
                : foldingResult.cancelledCombHarmonics.length > 0
                  ? `m=${foldingResult.cancelledCombHarmonics.join(',')} (−${foldingResult.combSuppressionDb.toFixed(1)} dB)`
                  : `Armed (m=3..${foldingResult.combMaxHarmonic})`}
            </strong>
          </span>
        </div>

        {/* Interactive Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
            <span>Cadence</span>
            <select
              aria-label="Sub-Epoch Watch BPH Cadence"
              data-testid="sub-epoch-bph-select"
              value={
                COMMON_WATCH_BPH_PRESETS.includes(activeBph as (typeof COMMON_WATCH_BPH_PRESETS)[number]) ? String(activeBph) : 'custom'
              }
              onChange={(e) => {
                const val = Number(e.target.value);
                if (Number.isFinite(val) && val > 0) {
                  onChangeWatchBph(val);
                }
              }}
              className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
            >
              <option value="18000">18,000 BPH (200.0 ms)</option>
              <option value="19800">19,800 BPH (181.8 ms)</option>
              <option value="21600">21,600 BPH (166.7 ms)</option>
              <option value="25200">25,200 BPH (142.9 ms)</option>
              <option value="28800">28,800 BPH (125.0 ms)</option>
              <option value="36000">36,000 BPH (100.0 ms)</option>
              {!COMMON_WATCH_BPH_PRESETS.includes(activeBph as (typeof COMMON_WATCH_BPH_PRESETS)[number]) && (
                <option value="custom">{activeBph} BPH</option>
              )}
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
            <span>Comb Cancel</span>
            <select
              aria-label="Stage 2 Harmonic Comb Cancellation Preset"
              data-testid="sub-epoch-comb-preset-select"
              value={activeCombPresetId}
              onChange={(e) => {
                const preset = combPresets.find((p) => p.id === e.target.value);
                if (preset) {
                  onChangeCombPreset?.(preset.enabled, preset.maxHarmonic, preset.marginSigma);
                }
              }}
              className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
            >
              {combPresets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
              {activeCombPresetId === 'custom' && <option value="custom">Custom Comb</option>}
            </select>
          </label>
        </div>
      </div>

      {/* Diagnostic Canvas */}
      <div className="bg-[#070A12]">
        <canvas
          ref={canvasRef}
          width={MODULE_CANVAS_WIDTH}
          height={MODULE_CANVAS_HEIGHT}
          data-testid="sub-epoch-folding-canvas"
          className="w-full h-[150px] block"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 bg-[#0B0F19] border-t border-slate-800 text-[11px] font-mono text-slate-400 tabular-nums">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-cyan-300">
              Stage 2 Median-Clipped Fold:{' '}
              {stage2IsLiveBlock
                ? `${isLiveMode ? 'Live ' : ''}M=${foldingResult.bootstrapBeats}b Block`
                : `${foldingResult.bootstrapBeats}b Radon Boot`}{' '}
              (cycles {foldingResult.candidateStartCycle}–{foldingResult.candidateEndCycle})
            </span>
            <span aria-hidden="true">·</span>
            <span>
              2×T₀ Pair: {foldingResult.cyclePeriodMs.toFixed(2)} ms (T₀={foldingResult.tickPeriodMs.toFixed(2)} ms)
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Tick φ₁={foldingResult.lockedPhaseMs.toFixed(1)} ms · Tock φ₂={foldingResult.secondaryLockedPhaseMs.toFixed(1)} ms
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Total Beats: {foldingResult.numBeatsTotal} ({foldingResult.bootstrapCycles} boot cycles)
            </span>
          </div>
        </div>
      </div>
    </section>
  );
};
