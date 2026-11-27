import React, { useEffect, useRef } from 'react';
import { Mic } from 'lucide-react';
import type { WatchBeatDataPoint } from '../../lib/dsp_pipeline/main';
import { WATERFALL_VISUAL_WINDOW_PRESETS_SEC, VisualWindowOption } from '../../lib/frontend/main';

interface TimegrapherWaterfallProps {
  /** Streamed 0x single-cycle beat detections (indigo/fuchsia; stamped immutably on arrival) */
  unfoldedBeats: readonly WatchBeatDataPoint[];
  /** High-quality folded block beat detections (teal/amber; stamped immutably on top) */
  foldedBeats: readonly WatchBeatDataPoint[];
  /** Selected visual-only sweep width in seconds (10, 30, 60, 120) */
  visualWindowSec: VisualWindowOption;
  onChangeVisualWindow: (sec: VisualWindowOption) => void;
  /** Latest session elapsed timestamp (sec) driving the left-to-right write head */
  elapsedSec: number;
  /** Current applied Stage 0 sample-clock drift (ppm) for seamless anchor continuity */
  appliedClockDriftPpm: number;
  /** Increments on session reset or BPH change to clear stamped hardware trace */
  resetToken: number;
  isRunning: boolean;
  isStandby: boolean;
  isSearching: boolean;
  bph: number;
  onConnectMic: () => void;
}

interface StampedSweepDot {
  key: string;
  parity: 'even' | 'odd';
  /** Immutable arrival timestamp (sec) fixed at the moment the dot was stamped */
  timeSec: number;
  /** Immutable phase deviation (ms) relative to the fixed segment anchor */
  phaseMs: number;
}

const PAD_LEFT = 64;
const PAD_RIGHT = 16;
const PAD_TOP = 14;
const PAD_BOTTOM = 28;

/**
 * Proportional hardware-timegrapher vertical half-span: +/-0.5 * W ms (1.0 ms/s full-scale).
 * Keeps trace angle mathematically identical across 10s, 30s, 60s, and 120s windows:
 *   10s -> +/-5 ms | 30s -> +/-15 ms | 60s -> +/-30 ms | 120s -> +/-60 ms
 * Traces drifting beyond +/-halfSpanMs wrap cleanly top-to-bottom / bottom-to-top while
 * keeping every plotted dot completely stationary with zero dynamic Y-axis rescaling.
 */
function getHalfSpanMs(windowSec: VisualWindowOption): number {
  return windowSec * 0.5;
}

function getYTickDecimals(halfSpanMs: number): number {
  return halfSpanMs < 30 ? 1 : 0;
}

/** Blank erase zone immediately ahead of the live write cursor (fraction of sweep width) */
const ERASE_GAP_FRACTION = 0.04;
/** Retention horizon for stamped dots so switching up to 120s window always has full history */
const MAX_DOT_RETENTION_SEC = 135;

function getTimeGridStepSec(windowSec: VisualWindowOption): number {
  switch (windowSec) {
    case 10:
      return 2;
    case 30:
      return 5;
    case 60:
      return 15;
    case 120:
      return 30;
  }
}

function getDotRadii(windowSec: VisualWindowOption): { unfoldedR: number; foldedR: number } {
  switch (windowSec) {
    case 10:
      return { unfoldedR: 2.4, foldedR: 4.0 };
    case 30:
      return { unfoldedR: 2.1, foldedR: 3.7 };
    case 60:
      return { unfoldedR: 1.8, foldedR: 3.4 };
    case 120:
      return { unfoldedR: 1.5, foldedR: 3.0 };
  }
}

/** Modulo-wraps phase deviation cleanly into [-halfSpanMs, +halfSpanMs) like a hardware timegrapher */
function wrapPhaseMs(phaseMs: number, halfSpanMs: number): number {
  const span = 2 * halfSpanMs;
  return ((((phaseMs + halfSpanMs) % span) + span) % span) - halfSpanMs;
}

function pruneOldDots(dots: StampedSweepDot[], cutoffSec: number, seenKeys: Set<string>): void {
  if (dots.length === 0 || dots[0].timeSec >= cutoffSec) return;
  let firstKeep = 0;
  while (firstKeep < dots.length && dots[firstKeep].timeSec < cutoffSec) {
    seenKeys.delete(dots[firstKeep].key);
    firstKeep++;
  }
  if (firstKeep > 0) {
    dots.splice(0, firstKeep);
  }
}

/**
 * Generously sized hardware-style Timegrapher Waterfall display.
 * - Stationary sweep-and-overwrite rendering (like Weishi 1900 / Witschi Chronoscope):
 *   dots are stamped once at fixed (x, y) and remain completely still until the next
 *   left-to-right sweep erases and overwrites them.
 * - Distinct colors matching the debug waterfall:
 *   - 0x unfolded single-cycle points underneath: Indigo circle (Tick) & Fuchsia diamond (Tock)
 *   - High-quality folded points on top: Teal circle (Tick) & Amber diamond (Tock)
 * - Proportional +/-0.5 * W ms vertical range (+/-5 to +/-60 ms) with seamless vertical modulo wrap (zero Y-axis jumping).
 * - Clean beat traces only: NO regression lines, NO inlier bands, NO locked/unlocked timeline.
 * - Window selector (10 / 30 / 60 / 120s) changes sweep width only — zero bearing on metrics.
 */
export const TimegrapherWaterfall: React.FC<TimegrapherWaterfallProps> = ({
  unfoldedBeats,
  foldedBeats,
  visualWindowSec,
  onChangeVisualWindow,
  elapsedSec,
  appliedClockDriftPpm,
  resetToken,
  isRunning,
  isStandby,
  isSearching,
  bph,
  onConnectMic,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef<{ width: number; height: number }>({ width: 960, height: 420 });

  // Immutable stamped hardware dot buffers & shared fixed per-segment phase anchor
  const traceRef = useRef<{
    unfoldedDots: StampedSweepDot[];
    foldedDots: StampedSweepDot[];
    seenKeys: Set<string>;
    anchorSegmentId: number | null;
    anchorT0Sec: number;
    lastDriftPpm: number;
  }>({
    unfoldedDots: [],
    foldedDots: [],
    seenKeys: new Set(),
    anchorSegmentId: null,
    anchorT0Sec: 0,
    lastDriftPpm: appliedClockDriftPpm,
  });

  // Smooth monotonic clock anchor for silky 60 FPS left-to-right cursor sweep
  const clockAnchorRef = useRef<{ elapsedSec: number; wallMs: number; maxCursorSec: number }>({
    elapsedSec,
    wallMs: performance.now(),
    maxCursorSec: elapsedSec,
  });

  const renderStateRef = useRef({
    visualWindowSec,
    elapsedSec,
    isRunning,
    isStandby,
  });

  // Clear hardware trace cleanly on Reset or BPH change
  useEffect(() => {
    traceRef.current = {
      unfoldedDots: [],
      foldedDots: [],
      seenKeys: new Set(),
      anchorSegmentId: null,
      anchorT0Sec: 0,
      lastDriftPpm: appliedClockDriftPpm,
    };
    clockAnchorRef.current = {
      elapsedSec: 0,
      wallMs: performance.now(),
      maxCursorSec: 0,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetToken]);

  // Stamp any newly arrived 0x unfolded & high-quality folded beats immutably (existing dots NEVER move)
  useEffect(() => {
    const store = traceRef.current;
    const nominalPeriodSec = 3600 / Math.max(3600, bph);

    const hasIncoming = unfoldedBeats.length > 0 || foldedBeats.length > 0;
    if (hasIncoming) {
      // Keep vertical continuity if Stage 0 clock drift compensation locks or toggles mid-stream
      if (store.anchorSegmentId !== null && Math.abs(appliedClockDriftPpm - store.lastDriftPpm) > 1e-6) {
        const oldSlope = 1 + store.lastDriftPpm * 1e-6;
        const newSlope = 1 + appliedClockDriftPpm * 1e-6;
        const latestU = unfoldedBeats.length > 0 ? unfoldedBeats[unfoldedBeats.length - 1].arrivalTimeSec : 0;
        const latestF = foldedBeats.length > 0 ? foldedBeats[foldedBeats.length - 1].arrivalTimeSec : 0;
        const latestT = Math.max(latestU, latestF);
        if (newSlope > 0 && oldSlope > 0 && latestT > 0) {
          store.anchorT0Sec += latestT * (1 - newSlope / oldSlope);
        }
      }
      store.lastDriftPpm = appliedClockDriftPpm;

      const stampBatch = (tier: 'unfolded' | 'folded', incoming: readonly WatchBeatDataPoint[], target: StampedSweepDot[]) => {
        for (let i = 0; i < incoming.length; i++) {
          const b = incoming[i];
          const segId = b.segmentId ?? 0;
          const key = `${tier}:${segId}:${b.beatIndex}:${b.parity}`;
          if (store.seenKeys.has(key)) continue;

          if (store.anchorSegmentId === null || store.anchorSegmentId !== segId) {
            store.anchorSegmentId = segId;
            store.anchorT0Sec = b.arrivalTimeSec - b.beatIndex * nominalPeriodSec;
          }

          const phaseMs = (store.anchorT0Sec + b.beatIndex * nominalPeriodSec - b.arrivalTimeSec) * 1000;
          store.seenKeys.add(key);
          target.push({
            key,
            parity: b.parity,
            timeSec: b.arrivalTimeSec,
            phaseMs,
          });
        }
      };

      // Anchor on high-quality folded beats first when available, then stamp 0x unfolded beats in the exact same frame
      stampBatch('folded', foldedBeats, store.foldedDots);
      stampBatch('unfolded', unfoldedBeats, store.unfoldedDots);

      const cutoffSec = elapsedSec - MAX_DOT_RETENTION_SEC;
      pruneOldDots(store.unfoldedDots, cutoffSec, store.seenKeys);
      pruneOldDots(store.foldedDots, cutoffSec, store.seenKeys);
    } else {
      store.lastDriftPpm = appliedClockDriftPpm;
    }

    clockAnchorRef.current = {
      elapsedSec,
      wallMs: performance.now(),
      maxCursorSec: Math.max(clockAnchorRef.current.maxCursorSec, elapsedSec),
    };
    renderStateRef.current = {
      visualWindowSec,
      elapsedSec,
      isRunning,
      isStandby,
    };
  }, [unfoldedBeats, foldedBeats, bph, appliedClockDriftPpm, visualWindowSec, elapsedSec, isRunning, isStandby]);

  // Track responsive container dimensions without canvas feedback loop
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const syncSize = () => {
      const rect = container.getBoundingClientRect();
      sizeRef.current = {
        width: Math.max(320, Math.round(rect.width)),
        height: Math.max(260, Math.round(rect.height)),
      };
    };

    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  // High-DPI hardware sweep-and-overwrite render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;

    const draw = (nowMs: number) => {
      rafId = window.requestAnimationFrame(draw);

      const { width: cssW, height: cssH } = sizeRef.current;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pixelW = Math.round(cssW * dpr);
      const pixelH = Math.round(cssH * dpr);
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW;
        canvas.height = pixelH;
      }

      const { visualWindowSec: winSec, elapsedSec: curElapsed, isRunning: running, isStandby: standby } = renderStateRef.current;
      const { unfoldedDots, foldedDots } = traceRef.current;

      const plotW = Math.max(64, cssW - PAD_LEFT - PAD_RIGHT);
      const plotH = Math.max(64, cssH - PAD_TOP - PAD_BOTTOM);

      // Compute smooth strictly-monotonic sweep clock tNow (never drifts ahead or jitters backward)
      let tNow = curElapsed;
      if (running && curElapsed > 0) {
        const dtWall = Math.max(0, Math.min(0.35, (nowMs - clockAnchorRef.current.wallMs) / 1000));
        tNow = clockAnchorRef.current.elapsedSec + dtWall;
      }
      if (unfoldedDots.length > 0) {
        const lastU = unfoldedDots[unfoldedDots.length - 1].timeSec;
        if (lastU > tNow) tNow = lastU;
      }
      if (foldedDots.length > 0) {
        const lastF = foldedDots[foldedDots.length - 1].timeSec;
        if (lastF > tNow) tNow = lastF;
      }
      if (tNow < clockAnchorRef.current.maxCursorSec) {
        tNow = clockAnchorRef.current.maxCursorSec;
      } else {
        clockAnchorRef.current.maxCursorSec = tNow;
      }

      const gapSec = winSec * ERASE_GAP_FRACTION;
      const maxVisibleAgeSec = Math.max(0, winSec - gapSec);
      const currentSweepIdx = Math.floor(tNow / winSec);
      const cursorPhaseSec = tNow > 0 ? tNow % winSec : 0;
      const cursorX = PAD_LEFT + (cursorPhaseSec / winSec) * plotW;

      const halfSpanMs = getHalfSpanMs(winSec);
      const fullSpanMs = halfSpanMs * 2;
      const yDecimals = getYTickDecimals(halfSpanMs);

      const toX = (tSec: number) => {
        const phase = ((tSec % winSec) + winSec) % winSec;
        return PAD_LEFT + (phase / winSec) * plotW;
      };
      const toY = (wrappedMs: number) => {
        return PAD_TOP + plotH - ((wrappedMs + halfSpanMs) / fullSpanMs) * plotH;
      };

      ctx.save();
      ctx.scale(dpr, dpr);

      // Background
      ctx.fillStyle = '#070A12';
      ctx.fillRect(0, 0, cssW, cssH);

      // Subtle plot frame
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.lineWidth = 1;
      ctx.strokeRect(PAD_LEFT + 0.5, PAD_TOP + 0.5, plotW - 1, plotH - 1);

      // Proportional horizontal phase deviation gridlines (+/-halfSpanMs, +/-0.5*halfSpanMs, 0)
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.textAlign = 'right';
      const yFracs = [1, 0.5, 0, -0.5, -1];
      for (const frac of yFracs) {
        const valMs = frac * halfSpanMs;
        const y = Math.round(toY(valMs)) + 0.5;
        ctx.strokeStyle = frac === 0 ? 'rgba(148, 163, 184, 0.28)' : 'rgba(148, 163, 184, 0.11)';
        if (frac === 0) ctx.setLineDash([4, 5]);
        ctx.beginPath();
        ctx.moveTo(PAD_LEFT, y);
        ctx.lineTo(PAD_LEFT + plotW, y);
        ctx.stroke();
        if (frac === 0) ctx.setLineDash([]);

        ctx.fillStyle = frac === 0 ? '#94A3B8' : '#64748B';
        const sign = valMs > 0 ? '+' : '';
        ctx.fillText(`${sign}${valMs.toFixed(yDecimals)} ms`, PAD_LEFT - 8, y + 3.5);
      }
      ctx.textAlign = 'left';

      // Fixed left-to-right sweep time gridlines (0s .. winSec)
      const stepSec = getTimeGridStepSec(winSec);
      ctx.font = '10px "IBM Plex Mono", monospace';
      for (let s = 0; s <= winSec; s += stepSec) {
        const x = Math.round(PAD_LEFT + (s / winSec) * plotW) + 0.5;
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.09)';
        ctx.beginPath();
        ctx.moveTo(x, PAD_TOP);
        ctx.lineTo(x, PAD_TOP + plotH);
        ctx.stroke();

        ctx.fillStyle = '#64748B';
        ctx.textAlign = s === 0 ? 'left' : s === winSec ? 'right' : 'center';
        ctx.fillText(`${s}s`, s === winSec ? PAD_LEFT + plotW : s === 0 ? PAD_LEFT : x, cssH - 10);
      }
      ctx.textAlign = 'left';

      // Clip traces strictly inside plot frame
      ctx.save();
      ctx.beginPath();
      ctx.rect(PAD_LEFT + 1, PAD_TOP + 1, plotW - 2, plotH - 2);
      ctx.clip();

      // Subtle vertical sweep write-head cursor (shows live left-to-right overwrite position)
      if (!standby && tNow > 0) {
        const cx = Math.round(cursorX) + 0.5;
        const grad = ctx.createLinearGradient(cx - 24, 0, cx, 0);
        grad.addColorStop(0, 'rgba(45, 212, 191, 0)');
        grad.addColorStop(1, 'rgba(45, 212, 191, 0.06)');
        ctx.fillStyle = grad;
        ctx.fillRect(cx - 24, PAD_TOP + 1, 24, plotH - 2);

        ctx.strokeStyle = running ? 'rgba(45, 212, 191, 0.45)' : 'rgba(148, 163, 184, 0.32)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx, PAD_TOP + 1);
        ctx.lineTo(cx, PAD_TOP + plotH - 1);
        ctx.stroke();
      }

      const { unfoldedR, foldedR } = getDotRadii(winSec);

      // 1. 0x Unfolded single-cycle points underneath (Indigo Tick circle · Fuchsia Tock diamond)
      for (let i = 0; i < unfoldedDots.length; i++) {
        const d = unfoldedDots[i];
        const age = tNow - d.timeSec;
        if (age < -0.05 || age > maxVisibleAgeSec) continue;

        const isCurrentSweep = Math.floor(d.timeSec / winSec) === currentSweepIdx;
        const cx = toX(d.timeSec);
        const cy = toY(wrapPhaseMs(d.phaseMs, halfSpanMs));

        if (d.parity === 'even') {
          ctx.fillStyle = isCurrentSweep ? 'rgba(129, 140, 248, 0.78)' : 'rgba(129, 140, 248, 0.38)';
          ctx.beginPath();
          ctx.arc(cx, cy, unfoldedR, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const dr = unfoldedR * 1.12;
          ctx.fillStyle = isCurrentSweep ? 'rgba(232, 121, 249, 0.78)' : 'rgba(232, 121, 249, 0.38)';
          ctx.beginPath();
          ctx.moveTo(cx, cy - dr);
          ctx.lineTo(cx + dr, cy);
          ctx.lineTo(cx, cy + dr);
          ctx.lineTo(cx - dr, cy);
          ctx.closePath();
          ctx.fill();
        }
      }

      // 2. High-quality folded points on top (Teal Tick circle · Amber Tock diamond — matching debug waterfall)
      for (let i = 0; i < foldedDots.length; i++) {
        const d = foldedDots[i];
        const age = tNow - d.timeSec;
        if (age < -0.05 || age > maxVisibleAgeSec) continue;

        const isCurrentSweep = Math.floor(d.timeSec / winSec) === currentSweepIdx;
        const cx = toX(d.timeSec);
        const cy = toY(wrapPhaseMs(d.phaseMs, halfSpanMs));

        ctx.strokeStyle = isCurrentSweep ? '#070A12' : 'rgba(7, 10, 18, 0.65)';
        ctx.lineWidth = 1.2;

        if (d.parity === 'even') {
          ctx.fillStyle = isCurrentSweep ? '#2DD4BF' : 'rgba(45, 212, 191, 0.54)';
          ctx.beginPath();
          ctx.arc(cx, cy, foldedR, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        } else {
          const dr = foldedR * 1.12;
          ctx.fillStyle = isCurrentSweep ? '#F59E0B' : 'rgba(245, 158, 11, 0.54)';
          ctx.beginPath();
          ctx.moveTo(cx, cy - dr);
          ctx.lineTo(cx + dr, cy);
          ctx.lineTo(cx, cy + dr);
          ctx.lineTo(cx - dr, cy);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
      }

      ctx.restore();
      ctx.restore();
    };

    rafId = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const hasVisibleDots =
    traceRef.current.unfoldedDots.length > 0 ||
    traceRef.current.foldedDots.length > 0 ||
    unfoldedBeats.length > 0 ||
    foldedBeats.length > 0;

  return (
    <section
      aria-label="Timegrapher Waterfall Display"
      data-testid="polished-waterfall-section"
      className="flex-1 min-h-0 flex flex-col bg-[#0B0F19]"
    >
      {/* Waterfall Top Bar: Legend + Independent Visual Window Selector */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 border-b border-slate-800/80 bg-[#0D121F]">
        <div className="flex flex-wrap items-center gap-4">
          <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-300">Timegrapher Waterfall</span>

          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-teal-400 shadow-[0_0_6px_rgba(45,212,191,0.65)]" />
              <span className="text-slate-200">Folded Tick</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rotate-45 bg-amber-400 shadow-[0_0_6px_rgba(245,158,11,0.65)]" />
              <span className="text-slate-200">Folded Tock</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-indigo-400/90" />
              <span>0× Tick</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rotate-45 bg-fuchsia-400/90" />
              <span>0× Tock</span>
            </span>
          </div>
        </div>

        {/* Independent Visual-Only Window Selector */}
        <div
          className="flex items-center gap-2"
          title="Changes the visual sweep width of the timegrapher only — does not affect Beat Rate, Beat Error, or Uncertainty calculations"
        >
          <span className="text-[10px] font-mono uppercase tracking-wider text-slate-500">Window</span>
          <div
            role="group"
            aria-label="Waterfall Visual Window"
            className="inline-flex items-center bg-[#070A12] border border-slate-800 rounded-md p-0.5"
          >
            {WATERFALL_VISUAL_WINDOW_PRESETS_SEC.map((sec) => {
              const active = visualWindowSec === sec;
              return (
                <button
                  key={sec}
                  type="button"
                  data-testid={`visual-window-btn-${sec}`}
                  aria-pressed={active}
                  onClick={() => onChangeVisualWindow(sec)}
                  className={`px-2.5 py-1 text-[11px] font-mono rounded transition-colors cursor-pointer tabular-nums ${
                    active
                      ? 'bg-teal-500/20 text-teal-300 font-semibold border border-teal-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  {sec}s
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Generously Sized Responsive Waterfall Canvas */}
      <div ref={containerRef} className="relative flex-1 min-h-[340px] w-full bg-[#070A12] overflow-hidden">
        <canvas ref={canvasRef} data-testid="polished-waterfall-canvas" className="absolute inset-0 w-full h-full block" />

        {/* Standby Overlay (only when microphone is not yet connected) */}
        {isStandby && (
          <div className="absolute inset-0 flex items-center justify-center p-6">
            <div className="max-w-md w-full bg-[#0D1322]/95 border border-slate-800 rounded-xl p-6 text-center shadow-2xl backdrop-blur-xs">
              <div className="w-10 h-10 mx-auto mb-3 rounded-full bg-teal-500/10 border border-teal-500/30 flex items-center justify-center">
                <Mic className="w-5 h-5 text-teal-400" />
              </div>
              <h2 className="text-sm font-semibold text-slate-100">Ready to Measure Watch Movement</h2>
              <p className="mt-1.5 text-xs text-slate-400 leading-relaxed">
                Connect your microphone and rest the watch case against it to begin live timegrapher capture.
              </p>
              <div className="mt-4 flex items-center justify-center">
                <button
                  type="button"
                  onClick={onConnectMic}
                  data-testid="standby-connect-mic-btn"
                  className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold text-slate-950 bg-teal-400 hover:bg-teal-300 rounded-lg transition-colors cursor-pointer shadow-[0_0_16px_rgba(45,212,191,0.28)]"
                >
                  <Mic className="w-4 h-4" />
                  <span>Connect Microphone</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Calm Searching Cue when Running Before First Beat Lock */}
        {!isStandby && isRunning && isSearching && !hasVisibleDots && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
            <div className="px-4 py-2.5 rounded-lg bg-[#0D1322]/85 border border-amber-500/25 text-xs font-mono text-amber-200/90 flex items-center gap-2.5">
              <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
              <span>Searching for {bph.toLocaleString()} BPH escapement ticks…</span>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
