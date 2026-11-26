import React, { useEffect, useRef, useState } from 'react';
import { Play, Pause, Camera, Mic, Volume2, Square, Radio } from 'lucide-react';
import {
  ColormapName,
  SpectrogramWindowType,
  SpectrogramScrollSpeed,
  BufferSpectrogramMatrixResult,
  computeMicrophoneSpectrogramFrame,
  computeBufferSpectrogramMatrix,
  computeWaterfallTimeOffsetSec,
  mapNormalizedToRgb,
  normalizeDb,
  hzToMel,
  freqToMelNormalized,
  melNormalizedToFreq,
  formatWindowDurationMs,
} from '../lib/spectrogramEngine';
import { LiveMicrophoneMonitor } from '../lib/recordRtcBridge';
import { ActiveSignalBuffer } from '../lib/notebookEngine';
import { PlaybackProgressState } from '../lib/audioPlayback';

interface RealtimeSpectrogramPanelProps {
  micMonitor: LiveMicrophoneMonitor | null;
  isMicConnected: boolean;
  activeBuffer: ActiveSignalBuffer;
  spectrogramMode: 'live' | 'buffer';
  playbackState: PlaybackProgressState;
  onChangeSpectrogramMode: (mode: 'live' | 'buffer') => void;
  onConnectMicrophone: () => void;
  onCaptureFrame: (samples: Float64Array, sampleRate: number, label: string) => void;
  onPlayBuffer: (buffer: ActiveSignalBuffer) => void;
  onStopPlayback: () => void;
}

const CANVAS_WIDTH = 760;
const CANVAS_HEIGHT = 210;
const WATERFALL_WIDTH = 620;
const PROFILE_WIDTH = CANVAS_WIDTH - WATERFALL_WIDTH;

const FIXED_COLORMAP: ColormapName = 'viridis';
const FIXED_MAX_FREQ_HZ = 20000;
const FIXED_SCROLL_SPEED_PX: SpectrogramScrollSpeed = 1;

export const RealtimeSpectrogramPanel: React.FC<RealtimeSpectrogramPanelProps> = ({
  micMonitor,
  isMicConnected,
  activeBuffer,
  spectrogramMode,
  playbackState,
  onChangeSpectrogramMode,
  onConnectMicrophone,
  onCaptureFrame,
  onPlayBuffer,
  onStopPlayback,
}) => {
  const [isRunning, setIsRunning] = useState<boolean>(true);
  const [windowType, setWindowType] = useState<SpectrogramWindowType>('hanning');
  const [zeroPaddingFactor, setZeroPaddingFactor] = useState<number>(2);
  const [rangeDb, setRangeDb] = useState<number>(85);
  const [gainDb, setGainDb] = useState<number>(0);
  const [fftSize, setFftSize] = useState<number>(512);
  const [highpassCutoffHz, setHighpassCutoffHz] = useState<number>(2500);

  const colormap = FIXED_COLORMAP;
  const maxFreqHz = FIXED_MAX_FREQ_HZ;
  const scrollSpeedPx = FIXED_SCROLL_SPEED_PX;

  const [telemetry, setTelemetry] = useState<{
    peakFreqHz: number;
    peakPowerDb: number;
    rms: number;
    sampleRate: number;
    effectiveFftBins: number;
  }>({
    peakFreqHz: activeBuffer.dominantFreqHz,
    peakPowerDb: activeBuffer.dominantPowerDb,
    rms: activeBuffer.stats.rms,
    sampleRate: activeBuffer.rawSampleRate,
    effectiveFftBins: 512,
  });

  const [hoverProbe, setHoverProbe] = useState<{
    freqHz: number;
    mel: number;
    timeOffsetSec: number;
    powerDb?: number;
  } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const bufferOffscreenRef = useRef<HTMLCanvasElement | null>(null);
  const bufferMatrixRef = useRef<BufferSpectrogramMatrixResult | null>(null);
  const micMonitorRef = useRef<LiveMicrophoneMonitor | null>(micMonitor);
  const playbackRef = useRef<PlaybackProgressState>(playbackState);

  const configRef = useRef({
    isRunning,
    spectrogramMode,
    colormap,
    windowType,
    zeroPaddingFactor,
    maxFreqHz,
    rangeDb,
    gainDb,
    fftSize,
    scrollSpeedPx,
    highpassCutoffHz,
  });

  const latestSliceRef = useRef<Float64Array>(new Float64Array(512));
  const elapsedSecRef = useRef<number>(0);

  useEffect(() => {
    micMonitorRef.current = micMonitor;
  }, [micMonitor]);

  useEffect(() => {
    playbackRef.current = playbackState;
  }, [playbackState]);

  useEffect(() => {
    configRef.current = {
      isRunning,
      spectrogramMode,
      colormap,
      windowType,
      zeroPaddingFactor,
      maxFreqHz,
      rangeDb,
      gainDb,
      fftSize,
      scrollSpeedPx,
      highpassCutoffHz,
    };
  }, [
    isRunning,
    spectrogramMode,
    colormap,
    windowType,
    zeroPaddingFactor,
    maxFreqHz,
    rangeDb,
    gainDb,
    fftSize,
    scrollSpeedPx,
    highpassCutoffHz,
  ]);

  // Recompute static 2D spectrogram offscreen image whenever activeBuffer or DSP settings change
  useEffect(() => {
    const matrix = computeBufferSpectrogramMatrix({
      pcmSamples: activeBuffer.rawSamples,
      sampleRate: activeBuffer.rawSampleRate,
      numColumns: WATERFALL_WIDTH,
      fftSize,
      maxFreqHz,
      gainDb,
      windowType,
      zeroPaddingFactor,
      highpassCutoffHz,
    });
    bufferMatrixRef.current = matrix;

    let bufCanvas = bufferOffscreenRef.current;
    if (!bufCanvas) {
      bufCanvas = document.createElement('canvas');
      bufCanvas.width = WATERFALL_WIDTH;
      bufCanvas.height = CANVAS_HEIGHT;
      bufferOffscreenRef.current = bufCanvas;
    }
    const bCtx = bufCanvas.getContext('2d');
    if (bCtx) {
      bCtx.fillStyle = '#070A12';
      bCtx.fillRect(0, 0, WATERFALL_WIDTH, CANVAS_HEIGHT);

      const numCols = matrix.melColumns.length;
      const colWidth = WATERFALL_WIDTH / Math.max(1, numCols);

      for (let c = 0; c < numCols; c++) {
        const colBins = matrix.melColumns[c];
        const numBins = colBins.length;
        const x = Math.floor(c * colWidth);
        const w = Math.max(1, Math.ceil(colWidth));

        for (let b = 0; b < numBins; b++) {
          const norm = normalizeDb(colBins[b], -rangeDb, 0);
          const [r, g, bl] = mapNormalizedToRgb(norm, colormap);
          const yTop = CANVAS_HEIGHT - ((b + 1) / numBins) * CANVAS_HEIGHT;
          const binHeight = Math.ceil(CANVAS_HEIGHT / numBins) + 1;
          bCtx.fillStyle = `rgb(${r},${g},${bl})`;
          bCtx.fillRect(x, Math.floor(yTop), w, binHeight);
        }
      }
    }

    if (spectrogramMode === 'buffer') {
      setTelemetry({
        peakFreqHz: matrix.peakFreqHz,
        peakPowerDb: matrix.peakPowerDb,
        rms: matrix.rms,
        sampleRate: matrix.sampleRate,
        effectiveFftBins: matrix.fftSize,
      });
    }
  }, [activeBuffer, spectrogramMode, colormap, windowType, zeroPaddingFactor, maxFreqHz, rangeDb, gainDb, fftSize, highpassCutoffHz]);

  // Mount canvas & single animation loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const offscreen = document.createElement('canvas');
    offscreen.width = WATERFALL_WIDTH;
    offscreen.height = CANVAS_HEIGHT;
    const offCtx = offscreen.getContext('2d');
    offscreenRef.current = offscreen;

    if (offCtx) {
      offCtx.fillStyle = '#070A12';
      offCtx.fillRect(0, 0, WATERFALL_WIDTH, CANVAS_HEIGHT);
    }

    let rafId = 0;
    let lastDrawMs = performance.now();
    let lastTelemetryMs = performance.now();

    const drawGridAndMarginal = (
      sourceCanvas: HTMLCanvasElement | null,
      powerDbBins: Float64Array | null,
      peakFreqHz: number,
      cfg: typeof configRef.current,
      playheadProgress01: number | null,
      playheadTimeSec: number | null,
      bufferDurationSec: number | null,
    ) => {
      if (sourceCanvas) {
        ctx.drawImage(sourceCanvas, 0, 0);
      } else {
        ctx.fillStyle = '#070A12';
        ctx.fillRect(0, 0, WATERFALL_WIDTH, CANVAS_HEIGHT);
      }

      // Draw horizontal Mel-scale frequency grid hairlines & labels on waterfall
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
      ctx.lineWidth = 1;
      ctx.fillStyle = 'rgba(226, 232, 240, 0.78)';
      ctx.font = '10px "IBM Plex Mono", monospace';

      const melGridFreqsHz = [500, 1500, 4000, 10000];
      for (const freqHz of melGridFreqsHz) {
        if (freqHz >= cfg.maxFreqHz) continue;
        const melNorm = freqToMelNormalized(freqHz, cfg.maxFreqHz);
        const y = Math.round(CANVAS_HEIGHT * (1 - melNorm)) + 0.5;
        const melVal = Math.round(hzToMel(freqHz));
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(WATERFALL_WIDTH, y);
        ctx.stroke();
        ctx.fillText(`${freqHz} Hz (${melVal} mel)`, 8, y - 4);
      }

      // In Buffer Spectrogram mode, draw vertical time axis ticks along bottom
      if (cfg.spectrogramMode === 'buffer' && bufferDurationSec && bufferDurationSec > 0) {
        const timeTicks = 4;
        ctx.fillStyle = 'rgba(226, 232, 240, 0.7)';
        for (let tIdx = 0; tIdx <= timeTicks; tIdx++) {
          const x = Math.min(WATERFALL_WIDTH - 38, Math.max(8, Math.round((WATERFALL_WIDTH * tIdx) / timeTicks)));
          const tVal = ((bufferDurationSec * tIdx) / timeTicks).toFixed(2);
          ctx.fillText(`${tVal}s`, x, CANVAS_HEIGHT - 6);
        }
      }

      // Draw active audio playback playhead line if playing
      if (cfg.spectrogramMode === 'buffer' && playheadProgress01 !== null && playheadTimeSec !== null) {
        const px = Math.round(playheadProgress01 * (WATERFALL_WIDTH - 2)) + 0.5;
        ctx.strokeStyle = '#F59E0B';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, CANVAS_HEIGHT);
        ctx.stroke();

        // Playhead time badge
        const badgeText = `${playheadTimeSec.toFixed(2)}s`;
        const badgeX = Math.min(WATERFALL_WIDTH - 48, Math.max(4, px + 4));
        ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
        ctx.fillRect(badgeX, 6, 42, 16);
        ctx.fillStyle = '#FBBF24';
        ctx.font = '10px "IBM Plex Mono", monospace';
        ctx.fillText(badgeText, badgeX + 4, 17);
      }

      // Right-side instantaneous / buffer FFT power profile panel
      ctx.fillStyle = '#0B0F19';
      ctx.fillRect(WATERFALL_WIDTH, 0, PROFILE_WIDTH, CANVAS_HEIGHT);

      ctx.strokeStyle = '#1E293B';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(WATERFALL_WIDTH + 0.5, 0);
      ctx.lineTo(WATERFALL_WIDTH + 0.5, CANVAS_HEIGHT);
      ctx.stroke();

      if (powerDbBins && powerDbBins.length > 0) {
        const numBins = powerDbBins.length;
        ctx.beginPath();
        for (let b = 0; b < numBins; b++) {
          const norm = normalizeDb(powerDbBins[b], -cfg.rangeDb, 0);
          const x = WATERFALL_WIDTH + 8 + norm * (PROFILE_WIDTH - 18);
          const y = CANVAS_HEIGHT - (b / Math.max(1, numBins - 1)) * CANVAS_HEIGHT;
          if (b === 0) {
            ctx.moveTo(x, y);
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.strokeStyle = '#22D3EE';
        ctx.lineWidth = 1.6;
        ctx.stroke();

        if (peakFreqHz > 0) {
          const peakMelNorm = freqToMelNormalized(peakFreqHz, cfg.maxFreqHz);
          const peakY = CANVAS_HEIGHT * (1 - peakMelNorm);
          ctx.fillStyle = '#F59E0B';
          ctx.beginPath();
          ctx.arc(WATERFALL_WIDTH + 8, Math.max(6, Math.min(CANVAS_HEIGHT - 6, peakY)), 3, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      ctx.fillStyle = '#94A3B8';
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.fillText(
        cfg.spectrogramMode === 'buffer' ? `Buf Mel (+${cfg.gainDb}dB)` : `Mic Mel (+${cfg.gainDb}dB)`,
        WATERFALL_WIDTH + 10,
        14,
      );
    };

    const renderFrame = (nowMs: number) => {
      rafId = window.requestAnimationFrame(renderFrame);
      const dtMs = nowMs - lastDrawMs;
      if (dtMs < 32) return;
      lastDrawMs = nowMs;

      const cfg = configRef.current;

      // Mode 1: Captured Buffer Spectrogram inspection & playback
      if (cfg.spectrogramMode === 'buffer') {
        const matrix = bufferMatrixRef.current;
        const pb = playbackRef.current;
        const isPlayingThis = pb.isPlaying;

        let activeBins: Float64Array | null = matrix ? matrix.melAveragePowerDbBins : null;
        if (matrix && isPlayingThis && matrix.melColumns.length > 0) {
          const colIdx = Math.min(matrix.melColumns.length - 1, Math.max(0, Math.floor(pb.progress01 * (matrix.melColumns.length - 1))));
          activeBins = matrix.melColumns[colIdx];
        }

        drawGridAndMarginal(
          bufferOffscreenRef.current,
          activeBins,
          matrix ? matrix.peakFreqHz : 0,
          cfg,
          isPlayingThis ? pb.progress01 : null,
          isPlayingThis ? pb.currentTimeSec : null,
          matrix ? matrix.durationSec : null,
        );
        return;
      }

      // Mode 2: Live Microphone Stream Waterfall
      const monitor = micMonitorRef.current;
      if (!monitor) {
        drawGridAndMarginal(offscreen, null, 0, cfg, null, null, null);
        return;
      }

      if (cfg.isRunning && offCtx) {
        elapsedSecRef.current += dtMs / 1000;
        const pcmSlice = monitor.readTimeDomainSamples(cfg.fftSize);
        latestSliceRef.current = pcmSlice;

        const frame = computeMicrophoneSpectrogramFrame({
          timestampSec: elapsedSecRef.current,
          pcmSamples: pcmSlice,
          sampleRate: monitor.sampleRate,
          fftSize: cfg.fftSize,
          maxFreqHz: cfg.maxFreqHz,
          gainDb: cfg.gainDb,
          windowType: cfg.windowType,
          zeroPaddingFactor: cfg.zeroPaddingFactor,
          highpassCutoffHz: cfg.highpassCutoffHz,
        });

        const stepPx = cfg.scrollSpeedPx;
        offCtx.drawImage(offscreen, stepPx, 0, WATERFALL_WIDTH - stepPx, CANVAS_HEIGHT, 0, 0, WATERFALL_WIDTH - stepPx, CANVAS_HEIGHT);

        const activeMelBins = frame.melPowerDbBins;
        const numBins = activeMelBins.length;
        for (let b = 0; b < numBins; b++) {
          const norm = normalizeDb(activeMelBins[b], -cfg.rangeDb, 0);
          const [r, g, bl] = mapNormalizedToRgb(norm, cfg.colormap);
          const yTop = CANVAS_HEIGHT - ((b + 1) / numBins) * CANVAS_HEIGHT;
          const binHeight = Math.ceil(CANVAS_HEIGHT / numBins) + 1;
          offCtx.fillStyle = `rgb(${r},${g},${bl})`;
          offCtx.fillRect(WATERFALL_WIDTH - stepPx, Math.floor(yTop), stepPx, binHeight);
        }

        drawGridAndMarginal(offscreen, activeMelBins, frame.peakFreqHz, cfg, null, null, null);

        if (nowMs - lastTelemetryMs >= 220) {
          lastTelemetryMs = nowMs;
          setTelemetry({
            peakFreqHz: frame.peakFreqHz,
            peakPowerDb: frame.peakPowerDb,
            rms: frame.rms,
            sampleRate: monitor.sampleRate,
            effectiveFftBins: frame.fftSize,
          });
        }
      }
    };

    rafId = window.requestAnimationFrame(renderFrame);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, []);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const scaleX = CANVAS_WIDTH / rect.width;
    const scaleY = CANVAS_HEIGHT / rect.height;
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;

    const melNorm = Math.max(0, Math.min(1, 1 - y / CANVAS_HEIGHT));
    const freqHz = Number(melNormalizedToFreq(melNorm, maxFreqHz).toFixed(1));
    const mel = Math.round(hzToMel(freqHz));

    if (spectrogramMode === 'buffer' && bufferMatrixRef.current) {
      const mat = bufferMatrixRef.current;
      const clampedX = Math.max(0, Math.min(WATERFALL_WIDTH, x));
      const ratioX = clampedX / WATERFALL_WIDTH;
      const timeSec = Number((ratioX * mat.durationSec).toFixed(3));
      const colIdx = Math.min(mat.melColumns.length - 1, Math.max(0, Math.floor(ratioX * (mat.melColumns.length - 1))));
      const col = mat.melColumns[colIdx];
      const binIdx = col ? Math.min(col.length - 1, Math.max(0, Math.floor(melNorm * (col.length - 1)))) : 0;
      const powerDb = col && col.length > 0 ? Number(col[binIdx].toFixed(1)) : undefined;
      setHoverProbe({ freqHz, mel, timeOffsetSec: timeSec, powerDb });
      return;
    }

    const timeOffsetSec = computeWaterfallTimeOffsetSec(x, WATERFALL_WIDTH, scrollSpeedPx);
    setHoverProbe({ freqHz, mel, timeOffsetSec });
  };

  const handleFreezeFrame = () => {
    const monitor = micMonitorRef.current;
    const src = monitor ? monitor.readTimeDomainSamples(1024) : latestSliceRef.current;
    const sr = monitor ? monitor.sampleRate : telemetry.sampleRate;
    onCaptureFrame(src, sr, `Mic Spectrogram Snapshot (${telemetry.peakFreqHz.toFixed(1)} Hz Peak)`);
  };

  const isPlayingRawBuffer = playbackState.isPlaying && playbackState.bufferId === activeBuffer.id;

  const effectiveSampleRate =
    spectrogramMode === 'buffer' ? Math.max(1000, activeBuffer.rawSampleRate) : Math.max(1000, telemetry.sampleRate || 48000);
  const currentFftWindowMs = formatWindowDurationMs(fftSize, effectiveSampleRate);

  return (
    <section
      aria-label="Real-Time Microphone STFT Waterfall Spectrogram"
      data-testid="realtime-spectrogram-panel"
      className="bg-white border border-slate-200 rounded-md overflow-hidden"
    >
      {/* Top Instrument Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-slate-50 border-b border-slate-200">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <Mic className="w-4 h-4 text-cyan-600" />
            <h2 className="text-sm font-semibold text-slate-900">
              {spectrogramMode === 'buffer' ? 'Captured Microphone Buffer Spectrogram' : 'Real-Time Microphone Spectrogram'}
            </h2>
          </div>

          {/* Mode Toggle: Captured Buffer vs Live Mic Stream */}
          <div className="inline-flex items-center bg-slate-200/80 p-0.5 rounded text-xs font-mono">
            <button
              type="button"
              onClick={() => onChangeSpectrogramMode('buffer')}
              data-testid="mode-captured-buffer-btn"
              className={`px-2 py-0.5 rounded transition-colors cursor-pointer whitespace-nowrap ${
                spectrogramMode === 'buffer' ? 'bg-white text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Captured Buffer
            </button>
            <button
              type="button"
              onClick={() => onChangeSpectrogramMode('live')}
              data-testid="mode-live-mic-btn"
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded transition-colors cursor-pointer whitespace-nowrap ${
                spectrogramMode === 'live' ? 'bg-white text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Radio className="w-3 h-3 text-cyan-600" />
              <span>Live Mic</span>
            </button>
          </div>

          <span className="text-xs font-mono text-slate-600 tabular-nums">
            Peak: <strong className="text-slate-900">{telemetry.peakFreqHz.toFixed(1)} Hz</strong> ({telemetry.peakPowerDb.toFixed(1)} dB)
          </span>
          <span aria-hidden="true" className="hidden sm:inline text-slate-300">
            ·
          </span>
          <span className="hidden sm:inline text-xs font-mono text-slate-600 tabular-nums">
            RMS: <strong className="text-slate-900">{telemetry.rms.toFixed(4)}</strong>
          </span>
        </div>

        {/* Spectrogram DSP Dropdown Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
            <span>Range</span>
            <select
              aria-label="Spectrogram Range"
              value={rangeDb}
              onChange={(e) => setRangeDb(Number(e.target.value))}
              className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
            >
              <option value={40}>40 dB (-40..0)</option>
              <option value={60}>60 dB (-60..0)</option>
              <option value={85}>85 dB (-85..0)</option>
              <option value={100}>100 dB (-100..0)</option>
              <option value={120}>120 dB (-120..0)</option>
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
            <span>Gain</span>
            <select
              aria-label="Spectrogram Gain"
              value={gainDb}
              onChange={(e) => setGainDb(Number(e.target.value))}
              className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
            >
              <option value={0}>0 dB</option>
              <option value={5}>+5 dB</option>
              <option value={10}>+10 dB</option>
              <option value={15}>+15 dB</option>
              <option value={20}>+20 dB</option>
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
            <span>Window</span>
            <select
              aria-label="Window Type"
              value={windowType}
              onChange={(e) => setWindowType(e.target.value as SpectrogramWindowType)}
              className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
            >
              <option value="hanning">Hanning ({currentFftWindowMs})</option>
              <option value="blackman-harris">Blackman-Harris ({currentFftWindowMs})</option>
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
            <span>Zero Pad</span>
            <select
              aria-label="Zero Padding Factor"
              value={zeroPaddingFactor}
              onChange={(e) => setZeroPaddingFactor(Number(e.target.value))}
              className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
            >
              <option value={1}>1x (None)</option>
              <option value={2}>2x</option>
              <option value={4}>4x</option>
              <option value={8}>8x</option>
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
            <span>Size</span>
            <select
              aria-label="FFT Window Size"
              value={fftSize}
              onChange={(e) => setFftSize(Number(e.target.value))}
              className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
            >
              {[256, 512, 1024].map((pts) => (
                <option key={pts} value={pts}>
                  {pts} pts ({formatWindowDurationMs(pts, effectiveSampleRate)})
                </option>
              ))}
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 font-mono">
            <span>High-Pass</span>
            <select
              aria-label="High-Pass Filter Cutoff"
              data-testid="spectrogram-highpass-select"
              value={highpassCutoffHz}
              onChange={(e) => setHighpassCutoffHz(Number(e.target.value))}
              className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded text-slate-800 focus:outline-none focus:border-cyan-600 cursor-pointer"
            >
              <option value={2500}>&gt; 2500 Hz (Cut &lt; 2.5 kHz)</option>
              <option value={1000}>&gt; 1000 Hz (Cut &lt; 1 kHz)</option>
              <option value={500}>&gt; 500 Hz (Cut &lt; 500 Hz)</option>
              <option value={250}>&gt; 250 Hz (Cut &lt; 250 Hz)</option>
              <option value={0}>Off (0 Hz)</option>
            </select>
          </label>

          {spectrogramMode === 'buffer' ? (
            <button
              type="button"
              data-testid="spectrogram-play-buffer-btn"
              onClick={() => (isPlayingRawBuffer ? onStopPlayback() : onPlayBuffer(activeBuffer))}
              className={`inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                isPlayingRawBuffer ? 'bg-amber-600 hover:bg-amber-700 text-white' : 'bg-cyan-600 hover:bg-cyan-700 text-white'
              }`}
            >
              {isPlayingRawBuffer ? (
                <>
                  <Square className="w-3 h-3 fill-current" />
                  <span>
                    Stop ({playbackState.currentTimeSec.toFixed(2)}s / {playbackState.durationSec.toFixed(2)}s)
                  </span>
                </>
              ) : (
                <>
                  <Volume2 className="w-3.5 h-3.5" />
                  <span>Play Captured Buffer ({activeBuffer.rawDurationSec.toFixed(2)}s)</span>
                </>
              )}
            </button>
          ) : !isMicConnected ? (
            <button
              type="button"
              onClick={onConnectMicrophone}
              className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-white bg-cyan-600 hover:bg-cyan-700 rounded transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Mic className="w-3.5 h-3.5" />
              <span>Connect Microphone</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setIsRunning((prev) => !prev)}
                aria-label={isRunning ? 'Pause real-time spectrogram' : 'Resume real-time spectrogram'}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-800 bg-white hover:bg-slate-100 border border-slate-300 rounded transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                {isRunning ? (
                  <>
                    <Pause className="w-3.5 h-3.5 text-amber-600" />
                    <span>Pause</span>
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5 text-emerald-600 fill-current" />
                    <span>Resume</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleFreezeFrame}
                className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Camera className="w-3.5 h-3.5 text-cyan-400" />
                <span>Capture Snapshot</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Canvas Viewport with Crosshair Coordinate Probe */}
      <div className="relative bg-[#070A12]">
        <canvas
          ref={canvasRef}
          width={CANVAS_WIDTH}
          height={CANVAS_HEIGHT}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverProbe(null)}
          data-testid="realtime-spectrogram-canvas"
          className="w-full h-[195px] block cursor-crosshair"
        />

        {spectrogramMode === 'live' && !isMicConnected && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="px-4 py-2 bg-slate-900/85 border border-slate-700 rounded text-xs font-mono text-slate-200">
              Microphone stream standby — click &ldquo;Connect Microphone&rdquo; or select a Captured Buffer on the left
            </div>
          </div>
        )}

        {/* Color Scale Legend & Crosshair Readout Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 bg-[#0B0F19] border-t border-slate-800 text-[11px] font-mono text-slate-400 tabular-nums">
          <div className="flex flex-wrap items-center gap-2.5">
            {spectrogramMode === 'buffer' && (
              <>
                <span className="text-cyan-300 font-medium truncate max-w-[260px]">Buffer: {activeBuffer.label}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span>
              Window: {windowType === 'blackman-harris' ? 'Blackman-Harris' : 'Hanning'} ({fftSize} pts / {currentFftWindowMs})
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Zero-Pad: {zeroPaddingFactor}x (N={fftSize * zeroPaddingFactor} FFT)
            </span>
            <span aria-hidden="true">·</span>
            <span>Gain: +{gainDb} dB</span>
            <span aria-hidden="true">·</span>
            <span>Range: -{rangeDb}..0 dB</span>
            <span aria-hidden="true">·</span>
            <span className="text-emerald-400">HPF: {highpassCutoffHz > 0 ? `>${highpassCutoffHz} Hz` : 'off'}</span>
            <span aria-hidden="true">·</span>
            <span>Speed: 0.5x (1 px/f)</span>
          </div>

          <div className="flex items-center gap-3">
            {hoverProbe ? (
              <span className="text-cyan-300">
                Cursor Probe: {hoverProbe.freqHz.toFixed(1)} Hz ({hoverProbe.mel} mel) ·{' '}
                {spectrogramMode === 'buffer' ? `t=${hoverProbe.timeOffsetSec.toFixed(2)}s` : `T-${hoverProbe.timeOffsetSec.toFixed(2)}s`}
                {hoverProbe.powerDb !== undefined ? ` (${hoverProbe.powerDb.toFixed(1)} dB)` : ''}
              </span>
            ) : (
              <span>Hover canvas for Mel-scale crosshair frequency probe</span>
            )}
            <span aria-hidden="true">·</span>
            <span>
              Scale: Mel (0–{(maxFreqHz / 1000).toFixed(0)} kHz, {colormap})
            </span>
          </div>
        </div>
      </div>
    </section>
  );
};
