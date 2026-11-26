import React, { useEffect, useRef, useState } from 'react';
import {
  computeMicrophoneSpectrogramFrame,
  computeWaterfallTimeOffsetSec,
  hzToMel,
  mapNormalizedToRgb,
  melToHz,
  normalizeDb,
} from '../../lib/spectrogramEngine';

interface CompactSpectrogramProps {
  /** Reads the latest raw time-domain PCM slice from either live microphone or demo stream */
  readTimeDomainSamples: ((fftSize: number) => Float64Array) | null;
  sampleRate: number;
  isRunning: boolean;
  isActive: boolean;
  resetToken: number;
}

const PAD_LEFT = 64;
const PAD_RIGHT = 16;
const PAD_TOP = 6;
const PAD_BOTTOM = 6;
const MIN_FREQ_HZ = 4000;
const MAX_FREQ_HZ = 16000;
const MIN_MEL = hzToMel(MIN_FREQ_HZ);
const MAX_MEL = hzToMel(MAX_FREQ_HZ);
const DISPLAY_MEL_BINS = 96;
const HIGHPASS_CUTOFF_HZ = 2500;
const FFT_SIZE = 512;
const ZERO_PAD_FACTOR = 2;
const RANGE_DB = 85;
const GAIN_DB = 8;
const SCROLL_SPEED_PX = 1;
const FREQ_GRID_HZ = [6000, 10000];

function freqToBandNorm(freqHz: number): number {
  const mel = hzToMel(Math.max(MIN_FREQ_HZ, Math.min(MAX_FREQ_HZ, freqHz)));
  return (mel - MIN_MEL) / Math.max(1, MAX_MEL - MIN_MEL);
}

function bandNormToFreq(norm: number): number {
  const clamped = Math.max(0, Math.min(1, norm));
  return melToHz(MIN_MEL + clamped * (MAX_MEL - MIN_MEL));
}

function resampleBandMelBins(frequencies: Float64Array, powerDbBins: Float64Array, numBins: number): Float64Array {
  const out = new Float64Array(numBins);
  const srcLen = Math.min(frequencies.length, powerDbBins.length);
  if (srcLen < 2) {
    out.fill(-120);
    return out;
  }
  const df = Math.max(1e-6, frequencies[1] - frequencies[0]);
  for (let m = 0; m < numBins; m++) {
    const fLow = bandNormToFreq(m / numBins);
    const fCenter = bandNormToFreq((m + 0.5) / numBins);
    const fHigh = bandNormToFreq((m + 1) / numBins);
    const idxLow = Math.ceil(fLow / df);
    const idxHigh = Math.floor(fHigh / df);
    if (idxHigh >= idxLow && idxLow < srcLen) {
      let maxDb = -120;
      const start = Math.max(0, idxLow);
      const end = Math.min(srcLen - 1, idxHigh);
      for (let k = start; k <= end; k++) {
        if (powerDbBins[k] > maxDb) maxDb = powerDbBins[k];
      }
      out[m] = maxDb;
    } else {
      const exactIdx = Math.max(0, Math.min(srcLen - 1, fCenter / df));
      const i0 = Math.floor(exactIdx);
      const i1 = Math.min(srcLen - 1, i0 + 1);
      const frac = exactIdx - i0;
      out[m] = powerDbBins[i0] + (powerDbBins[i1] - powerDbBins[i0]) * frac;
    }
  }
  return out;
}

export const CompactSpectrogram: React.FC<CompactSpectrogramProps> = ({
  readTimeDomainSamples,
  sampleRate,
  isRunning,
  isActive,
  resetToken,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef<{ width: number; height: number }>({ width: 960, height: 124 });
  const elapsedRef = useRef<number>(0);

  const propsRef = useRef({ readTimeDomainSamples, sampleRate, isRunning, isActive });
  useEffect(() => {
    propsRef.current = { readTimeDomainSamples, sampleRate, isRunning, isActive };
  }, [readTimeDomainSamples, sampleRate, isRunning, isActive]);

  const [peakFreqHz, setPeakFreqHz] = useState<number>(0);
  const [hoverProbe, setHoverProbe] = useState<{ freqHz: number; timeOffsetSec: number } | null>(null);

  // Clear scrolling spectrogram buffer on session reset
  useEffect(() => {
    const offscreen = offscreenRef.current;
    if (!offscreen) return;
    const offCtx = offscreen.getContext('2d');
    if (offCtx) {
      offCtx.fillStyle = '#070A12';
      offCtx.fillRect(0, 0, offscreen.width, offscreen.height);
    }
    setPeakFreqHz(0);
  }, [resetToken]);

  // Track responsive canvas container size
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const syncSize = () => {
      const rect = container.getBoundingClientRect();
      const nextW = Math.max(320, Math.round(rect.width));
      const nextH = Math.max(96, Math.round(rect.height));
      if (sizeRef.current.width === nextW && sizeRef.current.height === nextH) return;
      sizeRef.current = { width: nextW, height: nextH };

      const plotW = Math.max(64, nextW - PAD_LEFT - PAD_RIGHT);
      const plotH = Math.max(48, nextH - PAD_TOP - PAD_BOTTOM);
      const prevOff = offscreenRef.current;
      const nextOff = document.createElement('canvas');
      nextOff.width = plotW;
      nextOff.height = plotH;
      const nextCtx = nextOff.getContext('2d');
      if (nextCtx) {
        nextCtx.fillStyle = '#070A12';
        nextCtx.fillRect(0, 0, plotW, plotH);
        if (prevOff && prevOff.width > 0 && prevOff.height > 0) {
          // Right-align existing history so recent spectrogram columns stay flush to the right edge
          const srcX = Math.max(0, prevOff.width - plotW);
          const copyW = Math.min(prevOff.width, plotW);
          const dstX = plotW - copyW;
          nextCtx.drawImage(prevOff, srcX, 0, copyW, prevOff.height, dstX, 0, copyW, plotH);
        }
      }
      offscreenRef.current = nextOff;
    };

    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  // Single 30 FPS spectrogram rendering loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const ensureOffscreen = (plotW: number, plotH: number) => {
      let off = offscreenRef.current;
      if (!off || off.width !== plotW || off.height !== plotH) {
        off = document.createElement('canvas');
        off.width = plotW;
        off.height = plotH;
        const offCtx = off.getContext('2d');
        if (offCtx) {
          offCtx.fillStyle = '#070A12';
          offCtx.fillRect(0, 0, plotW, plotH);
        }
        offscreenRef.current = off;
      }
      return off;
    };

    let rafId = 0;
    let lastDrawMs = performance.now();
    let lastPeakUpdateMs = performance.now();

    const drawFrame = (nowMs: number) => {
      rafId = window.requestAnimationFrame(drawFrame);
      const dtMs = nowMs - lastDrawMs;
      if (dtMs < 32) return;
      lastDrawMs = nowMs;

      const { width: cssW, height: cssH } = sizeRef.current;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetPixelW = Math.round(cssW * dpr);
      const targetPixelH = Math.round(cssH * dpr);
      if (canvas.width !== targetPixelW || canvas.height !== targetPixelH) {
        canvas.width = targetPixelW;
        canvas.height = targetPixelH;
      }

      const plotW = Math.max(64, cssW - PAD_LEFT - PAD_RIGHT);
      const plotH = Math.max(48, cssH - PAD_TOP - PAD_BOTTOM);
      const offscreen = ensureOffscreen(plotW, plotH);
      const offCtx = offscreen.getContext('2d');

      const { readTimeDomainSamples: reader, sampleRate: sr, isRunning: running, isActive: active } = propsRef.current;

      if (active && running && reader && offCtx) {
        elapsedRef.current += dtMs / 1000;
        const pcmSlice = reader(FFT_SIZE);
        const frame = computeMicrophoneSpectrogramFrame({
          timestampSec: elapsedRef.current,
          pcmSamples: pcmSlice,
          sampleRate: sr || 48000,
          fftSize: FFT_SIZE,
          maxFreqHz: MAX_FREQ_HZ,
          gainDb: GAIN_DB,
          windowType: 'hanning',
          zeroPaddingFactor: ZERO_PAD_FACTOR,
          highpassCutoffHz: HIGHPASS_CUTOFF_HZ,
        });

        offCtx.drawImage(offscreen, SCROLL_SPEED_PX, 0, plotW - SCROLL_SPEED_PX, plotH, 0, 0, plotW - SCROLL_SPEED_PX, plotH);

        const melBins = resampleBandMelBins(frame.frequencies, frame.powerDbBins, DISPLAY_MEL_BINS);
        const numBins = melBins.length;
        for (let b = 0; b < numBins; b++) {
          const norm = normalizeDb(melBins[b], -RANGE_DB, 0);
          const [r, g, bl] = mapNormalizedToRgb(norm, 'viridis');
          const yTop = plotH - ((b + 1) / numBins) * plotH;
          const binH = Math.ceil(plotH / numBins) + 1;
          offCtx.fillStyle = `rgb(${r},${g},${bl})`;
          offCtx.fillRect(plotW - SCROLL_SPEED_PX, Math.floor(yTop), SCROLL_SPEED_PX, binH);
        }

        if (nowMs - lastPeakUpdateMs >= 260) {
          lastPeakUpdateMs = nowMs;
          let bandPeakHz = 0;
          let bandPeakDb = -120;
          const nFreq = Math.min(frame.frequencies.length, frame.powerDbBins.length);
          for (let i = 0; i < nFreq; i++) {
            const f = frame.frequencies[i];
            if (f < MIN_FREQ_HZ || f > MAX_FREQ_HZ) continue;
            if (frame.powerDbBins[i] > bandPeakDb) {
              bandPeakDb = frame.powerDbBins[i];
              bandPeakHz = f;
            }
          }
          setPeakFreqHz(bandPeakHz);
        }
      }

      // Paint full high-DPI canvas
      ctx.save();
      ctx.scale(dpr, dpr);

      ctx.fillStyle = '#070A12';
      ctx.fillRect(0, 0, cssW, cssH);

      // Blit scrolling Mel waterfall into aligned plot viewport
      ctx.drawImage(offscreen, PAD_LEFT, PAD_TOP, plotW, plotH);

      // Subtle plot frame hairlines
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.lineWidth = 1;
      ctx.strokeRect(PAD_LEFT + 0.5, PAD_TOP + 0.5, plotW - 1, plotH - 1);

      // Mel-scale frequency gridlines & left axis ticks across 4-16 kHz (aligned with Timegrapher Waterfall below)
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.textAlign = 'right';
      for (const freqHz of FREQ_GRID_HZ) {
        const bandNorm = freqToBandNorm(freqHz);
        const y = Math.round(PAD_TOP + plotH * (1 - bandNorm)) + 0.5;
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.15)';
        ctx.beginPath();
        ctx.moveTo(PAD_LEFT, y);
        ctx.lineTo(PAD_LEFT + plotW, y);
        ctx.stroke();

        ctx.fillStyle = '#64748B';
        const label = `${(freqHz / 1000).toFixed(freqHz % 1000 === 0 ? 0 : 1)} kHz`;
        ctx.fillText(label, PAD_LEFT - 8, y + 3.5);
      }

      // Top & bottom band edge labels (16 kHz / 4 kHz)
      ctx.fillStyle = '#64748B';
      ctx.fillText('16 kHz', PAD_LEFT - 8, PAD_TOP + 9);
      ctx.fillText('4 kHz', PAD_LEFT - 8, PAD_TOP + plotH - 1);
      ctx.textAlign = 'left';

      ctx.restore();
    };

    rafId = window.requestAnimationFrame(drawFrame);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const plotW = Math.max(64, rect.width - PAD_LEFT - PAD_RIGHT);
    const plotH = Math.max(48, rect.height - PAD_TOP - PAD_BOTTOM);

    if (x < PAD_LEFT || x > PAD_LEFT + plotW || y < PAD_TOP || y > PAD_TOP + plotH) {
      setHoverProbe(null);
      return;
    }

    const bandNorm = Math.max(0, Math.min(1, 1 - (y - PAD_TOP) / plotH));
    const freqHz = Number(bandNormToFreq(bandNorm).toFixed(0));
    const timeOffsetSec = computeWaterfallTimeOffsetSec(x - PAD_LEFT, plotW, SCROLL_SPEED_PX);
    setHoverProbe({ freqHz, timeOffsetSec });
  };

  return (
    <section aria-label="Real-Time Acoustic Spectrogram" data-testid="polished-spectrogram-section" className="bg-[#0B0F19] shrink-0">
      {/* Slim Instrument Sub-Header */}
      <div className="flex items-center justify-between gap-3 px-4 py-1.5 border-b border-slate-800/80 bg-[#0D121F]">
        <div className="flex items-center gap-2.5">
          <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-300">Acoustic Spectrogram</span>
          <span className="text-[11px] font-mono text-slate-500 tabular-nums">4–16 kHz Mel</span>
        </div>

        <div className="text-[11px] font-mono text-slate-400 tabular-nums">
          {hoverProbe ? (
            <span className="text-cyan-300">
              {hoverProbe.freqHz >= 1000 ? `${(hoverProbe.freqHz / 1000).toFixed(2)} kHz` : `${hoverProbe.freqHz} Hz`} · T-
              {hoverProbe.timeOffsetSec.toFixed(1)}s
            </span>
          ) : isActive && peakFreqHz > 0 ? (
            <span>
              Peak <strong className="text-slate-200 font-medium">{(peakFreqHz / 1000).toFixed(2)} kHz</strong>
            </span>
          ) : (
            <span className="text-slate-500">{!isActive ? 'Standby' : isRunning ? 'Listening…' : 'Paused'}</span>
          )}
        </div>
      </div>

      {/* Compact Responsive Spectrogram Viewport */}
      <div ref={containerRef} className="relative h-[108px] sm:h-[116px] w-full bg-[#070A12] overflow-hidden">
        <canvas
          ref={canvasRef}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverProbe(null)}
          data-testid="polished-spectrogram-canvas"
          className="absolute inset-0 w-full h-full block cursor-crosshair"
        />
      </div>
    </section>
  );
};
