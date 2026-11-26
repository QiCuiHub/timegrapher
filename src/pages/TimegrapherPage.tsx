import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Mic, Pause, Play, Radio, RotateCcw } from 'lucide-react';
import { connectLiveMicrophone, LiveMicrophoneMonitor } from '../lib/recordRtcBridge';
import { COMMON_WATCH_BPH_PRESETS, sanitizeWatchBph } from '../lib/watchBph';
import {
  DEFAULT_RADON_BOOTSTRAP_BEATS,
  DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG,
  DEFAULT_STAGE1_FMAX_HZ,
  DEFAULT_STAGE1_FMIN_HZ,
  DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
  DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
  DEFAULT_WHITENING_GAMMA,
  SampleClockCalibrationConfig,
  SampleClockCalibrationSnapshot,
  SampleClockCalibrator,
  StampedBufferClock,
  StreamPipelineConfig,
  TimegrapherStreamProcessor,
  deriveCombMaxHarmonic,
  resolveStage0BufferClock,
} from '../lib/dsp_pipeline/main';
import {
  LIVE_TELEMETRY_INTERVAL_MS,
  MetricWindowOption,
  PipelineCollator,
  VisualWindowOption,
  runStage5Regression,
} from '../lib/frontend/main';
import { CompactSpectrogram } from '../components/timegrapher/CompactSpectrogram';
import { TimegrapherWaterfall } from '../components/timegrapher/TimegrapherWaterfall';
import { HorologicalMetricsBar } from '../components/timegrapher/HorologicalMetricsBar';

export function TimegrapherPage() {
  const [isMicConnected, setIsMicConnected] = useState<boolean>(false);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [hasStartedCapture, setHasStartedCapture] = useState<boolean>(false);
  const [watchBph, setWatchBph] = useState<number>(21600);

  // Strictly decoupled visual window (10/30/60/120s) vs metric calculation window (10/30/60/120s / last-lock)
  const [visualWindowSec, setVisualWindowSec] = useState<VisualWindowOption>(30);
  const [metricWindow, setMetricWindow] = useState<MetricWindowOption>('last-lock');

  const [nominalSampleRate, setNominalSampleRate] = useState<number>(48000);
  const [micDeviceLabel, setMicDeviceLabel] = useState<string | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [clockConfig, setClockConfig] = useState<SampleClockCalibrationConfig>(DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG);
  const [liveClockStamp, setLiveClockStamp] = useState<StampedBufferClock | undefined>(undefined);
  const [liveRevision, setLiveRevision] = useState<number>(0);
  const [streamElapsedSec, setStreamElapsedSec] = useState<number>(0);
  const [resetToken, setResetToken] = useState<number>(0);

  const calibratorRef = useRef<SampleClockCalibrator | null>(null);
  if (!calibratorRef.current) {
    calibratorRef.current = new SampleClockCalibrator();
  }
  const [calibratorSnapshot, setCalibratorSnapshot] = useState<SampleClockCalibrationSnapshot>(() =>
    calibratorRef.current!.getSnapshot(),
  );

  const micMonitorRef = useRef<LiveMicrophoneMonitor | null>(null);
  const processorRef = useRef<TimegrapherStreamProcessor | null>(null);
  const collatorRef = useRef<PipelineCollator | null>(null);
  if (!collatorRef.current) {
    collatorRef.current = new PipelineCollator();
  }
  const pcmUnsubRef = useRef<(() => void) | null>(null);
  const totalStreamSamplesRef = useRef<number>(0);
  const lastElapsedEmitMsRef = useRef<number>(0);
  const isRunningRef = useRef<boolean>(false);

  useEffect(() => {
    isRunningRef.current = isRunning;
  }, [isRunning]);

  const activeBph = sanitizeWatchBph(watchBph) || 21600;

  const streamConfig = useMemo<StreamPipelineConfig>(() => {
    const cyclePeriodMs = (2 * 3600000) / activeBph;
    return {
      sampleRate: nominalSampleRate,
      bph: activeBph,
      fMinHz: DEFAULT_STAGE1_FMIN_HZ,
      fMaxHz: DEFAULT_STAGE1_FMAX_HZ,
      whiteningGamma: DEFAULT_WHITENING_GAMMA,
      windowDurationMs: 2.5,
      bootstrapBeats: DEFAULT_RADON_BOOTSTRAP_BEATS,
      combCancellationEnabled: DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
      combMaxHarmonic: deriveCombMaxHarmonic(cyclePeriodMs),
      combMarginSigma: DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
    };
  }, [nominalSampleRate, activeBph]);

  // Keep live Stage 0 sample-clock calibrator snapshot & stamp synchronized while mic is connected
  useEffect(() => {
    const calibrator = calibratorRef.current;
    if (!calibrator) return;

    return calibrator.subscribe((snap) => {
      setCalibratorSnapshot(snap);
      if (micMonitorRef.current && (isRunningRef.current || !processorRef.current)) {
        const label = micMonitorRef.current.deviceLabel;
        const nextStamp = calibrator.stampCurrentClock(label);
        setLiveClockStamp((prev) => {
          if (
            prev?.deviceLabel === nextStamp?.deviceLabel &&
            prev?.driftPpm === nextStamp?.driftPpm &&
            prev?.uncertaintyPpm === nextStamp?.uncertaintyPpm
          ) {
            return prev;
          }
          return nextStamp;
        });
      }
    });
  }, []);

  const resolvedClock = useMemo(() => {
    return resolveStage0BufferClock({
      nominalSampleRateHz: nominalSampleRate,
      stampedClock: liveClockStamp,
      config: clockConfig,
    });
  }, [nominalSampleRate, liveClockStamp, clockConfig]);

  // Propagate BPH changes cleanly into the running stream processor
  useEffect(() => {
    const proc = processorRef.current;
    const collator = collatorRef.current;
    if (!proc || !collator) return;

    const events = proc.updateConfig(streamConfig);
    if (events.length === 0) return;

    if (events.some((ev) => ev.type === 'pipeline-reset')) {
      totalStreamSamplesRef.current = 0;
      setStreamElapsedSec(0);
      setResetToken((t) => t + 1);
    }
    if (collator.ingest(events)) {
      setLiveRevision((r) => r + 1);
    }
  }, [streamConfig]);

  const stopPcmFeed = useCallback(() => {
    if (pcmUnsubRef.current) {
      pcmUnsubRef.current();
      pcmUnsubRef.current = null;
    }
  }, []);

  const ingestIncomingPcm = useCallback((chunk: Float32Array, chunkSr: number) => {
    totalStreamSamplesRef.current += chunk.length;
    const proc = processorRef.current;
    const collator = collatorRef.current;
    if (proc && collator) {
      const events = proc.pushPcm(chunk);
      if (events.length > 0 && collator.ingest(events)) {
        setLiveRevision((r) => r + 1);
      }
    }
    const now = performance.now();
    if (now - lastElapsedEmitMsRef.current >= LIVE_TELEMETRY_INTERVAL_MS) {
      lastElapsedEmitMsRef.current = now;
      setStreamElapsedSec(totalStreamSamplesRef.current / Math.max(1000, chunkSr));
    }
  }, []);

  const initProcessorAndCollator = useCallback(
    (sr: number) => {
      processorRef.current = new TimegrapherStreamProcessor({
        ...streamConfig,
        sampleRate: sr,
      });
      collatorRef.current!.reset();
      totalStreamSamplesRef.current = 0;
      setStreamElapsedSec(0);
      setLiveRevision((r) => r + 1);
      setResetToken((t) => t + 1);
    },
    [streamConfig],
  );

  const attachCalibratorToMonitor = useCallback((monitor: LiveMicrophoneMonitor) => {
    calibratorRef.current?.start({
      provider: {
        getOutputTimestamp: () => monitor.audioContext.getOutputTimestamp(),
      },
      deviceLabel: monitor.deviceLabel,
      nominalSampleRateHz: monitor.sampleRate,
    });
  }, []);

  const startMicStreaming = useCallback(
    (monitor: LiveMicrophoneMonitor, fresh: boolean) => {
      stopPcmFeed();
      const sr = monitor.sampleRate;
      setNominalSampleRate(sr);
      setMicDeviceLabel(monitor.deviceLabel);
      setLiveClockStamp(calibratorRef.current?.stampCurrentClock(monitor.deviceLabel));

      if (fresh || !processorRef.current || processorRef.current.sampleRate !== sr) {
        initProcessorAndCollator(sr);
      } else {
        const syncEvents = processorRef.current.updateConfig({ ...streamConfig, sampleRate: sr });
        if (collatorRef.current!.ingest(syncEvents)) {
          setLiveRevision((r) => r + 1);
        }
      }

      lastElapsedEmitMsRef.current = performance.now();
      pcmUnsubRef.current = monitor.subscribeLivePcm(ingestIncomingPcm);
      setIsMicConnected(true);
      setHasStartedCapture(true);
      setIsRunning(true);
    },
    [stopPcmFeed, initProcessorAndCollator, streamConfig, ingestIncomingPcm],
  );

  // Attempt automatic microphone connection on mount (starts PAUSED while Stage 0 calibration warms up)
  useEffect(() => {
    let cancelled = false;
    connectLiveMicrophone()
      .then((monitor) => {
        if (cancelled) {
          monitor.disconnect();
          return;
        }
        micMonitorRef.current = monitor;
        setNominalSampleRate(monitor.sampleRate);
        setMicDeviceLabel(monitor.deviceLabel);
        setIsMicConnected(true);
        attachCalibratorToMonitor(monitor);
      })
      .catch(() => {
        // Remain cleanly in standby until the user clicks Connect Microphone
      });

    return () => {
      cancelled = true;
      stopPcmFeed();
      calibratorRef.current?.stop();
      if (micMonitorRef.current) {
        micMonitorRef.current.disconnect();
        micMonitorRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleConnectAndStartMic = useCallback(async () => {
    setMicError(null);
    try {
      let monitor = micMonitorRef.current;
      const isFresh = !monitor;
      if (!monitor) {
        monitor = await connectLiveMicrophone();
        micMonitorRef.current = monitor;
        attachCalibratorToMonitor(monitor);
      }
      startMicStreaming(monitor, isFresh);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      setMicError(`Microphone unavailable (${detail}). Grant microphone permission in your browser to begin live capture.`);
    }
  }, [attachCalibratorToMonitor, startMicStreaming]);

  const handleToggleRunPause = useCallback(async () => {
    setMicError(null);

    if (isRunning) {
      stopPcmFeed();
      if (micMonitorRef.current) {
        setLiveClockStamp(calibratorRef.current?.stampCurrentClock(micMonitorRef.current.deviceLabel));
      }
      setStreamElapsedSec(totalStreamSamplesRef.current / Math.max(1000, nominalSampleRate));
      setIsRunning(false);
      return;
    }

    await handleConnectAndStartMic();
  }, [isRunning, stopPcmFeed, nominalSampleRate, handleConnectAndStartMic]);

  const handleResetSession = useCallback(() => {
    if (processorRef.current) {
      const events = processorRef.current.reset('manual');
      collatorRef.current!.ingest(events);
    } else {
      collatorRef.current!.reset();
    }
    totalStreamSamplesRef.current = 0;
    setStreamElapsedSec(0);
    if (!isRunningRef.current) {
      setHasStartedCapture(false);
    }
    setLiveRevision((r) => r + 1);
    setResetToken((t) => t + 1);
  }, []);

  const handleToggleCalibration = useCallback(() => {
    const nextMode = clockConfig.compensationMode === 'bypass' ? 'auto' : 'bypass';
    calibratorRef.current?.updateConfig({ compensationMode: nextMode });
    setClockConfig((prev) => ({ ...prev, compensationMode: nextMode }));
  }, [clockConfig.compensationMode]);

  // 1) VISUAL-ONLY PROJECTION: retains up to 130s of raw arrivals for the stationary sweep buffer
  //    (switching visualWindowSec only changes the hardware sweep width W without re-projecting or affecting metrics)
  const visualSnapshot = useMemo(() => {
    return collatorRef.current!.project({
      resolvedClock,
      windowMode: 'rolling',
      horizonSec: 130,
      fallbackConfig: streamConfig,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedClock, streamConfig, liveRevision]);

  // 2) METRIC-ONLY PROJECTION: depends strictly on metricWindow (5 / 10 / 30 / 60 / 120s / 'last-lock')
  //    Changing visualWindowSec NEVER triggers or alters this computation!
  const metricSnapshot = useMemo(() => {
    if (metricWindow === 'last-lock') {
      return collatorRef.current!.project({
        resolvedClock,
        windowMode: 'last-lock',
        fallbackConfig: streamConfig,
      });
    }
    return collatorRef.current!.project({
      resolvedClock,
      windowMode: 'rolling',
      horizonSec: metricWindow,
      anchorToLatestBeat: true,
      fallbackConfig: streamConfig,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedClock, metricWindow, streamConfig, liveRevision]);

  // 3) STAGE 5 OLS REGRESSION ON METRIC SNAPSHOT ONLY
  const metricRegression = useMemo(() => {
    return runStage5Regression(metricSnapshot.stage4, {
      clockUncertaintyPpm: resolvedClock.uncertaintyPpm,
    });
  }, [metricSnapshot.stage4, resolvedClock.uncertaintyPpm]);

  // Determine statistical readiness of Rate, Uncertainty (95% CI), and Beat Error
  const metricValidity = useMemo(() => {
    const inliers = metricRegression.beats.filter((b) => b.isInlier);
    const bySeg = new Map<number, { evenTimes: number[]; oddTimes: number[] }>();
    for (const b of inliers) {
      let grp = bySeg.get(b.segmentId);
      if (!grp) {
        grp = { evenTimes: [], oddTimes: [] };
        bySeg.set(b.segmentId, grp);
      }
      if (b.parity === 'even') grp.evenTimes.push(b.arrivalTimeSec);
      else grp.oddTimes.push(b.arrivalTimeSec);
    }

    let hasValidRate = false;
    let hasValidBeatError = false;
    let activeGroups = 0;

    for (const { evenTimes, oddTimes } of bySeg.values()) {
      if (evenTimes.length > 0) activeGroups++;
      if (oddTimes.length > 0) activeGroups++;
      if (evenTimes.length > 0 && oddTimes.length > 0) {
        hasValidBeatError = true;
      }
      if (evenTimes.length >= 2 && Math.max(...evenTimes) - Math.min(...evenTimes) > 0.01) {
        hasValidRate = true;
      }
      if (oddTimes.length >= 2 && Math.max(...oddTimes) - Math.min(...oddTimes) > 0.01) {
        hasValidRate = true;
      }
    }

    const df = inliers.length - (activeGroups + 1);
    const hasValidUncertainty = hasValidRate && df >= 1;

    return { hasValidRate, hasValidUncertainty, hasValidBeatError };
  }, [metricRegression.beats]);

  const rawLockState = metricSnapshot.stage4.pllState.lockState;
  const isCurrentlyLocked = hasStartedCapture && rawLockState === 'locked';
  const resolvedLockState: 'standby' | 'paused' | 'searching' | 'locked' | 'paused-locked' | 'paused-searching' = !isMicConnected
    ? 'standby'
    : !hasStartedCapture && !isRunning
      ? 'paused'
      : isRunning
        ? rawLockState === 'locked'
          ? 'locked'
          : 'searching'
        : rawLockState === 'locked'
          ? 'paused-locked'
          : 'paused-searching';

  const readSpectrogramSamples = useMemo(() => {
    if (isMicConnected && micMonitorRef.current) {
      const monitor = micMonitorRef.current;
      return (fftSize: number) => monitor.readTimeDomainSamples(fftSize);
    }
    return null;
  }, [isMicConnected]);

  const effectiveSlope = 1 + resolvedClock.appliedDriftPpm * 1e-6;
  const calibratedElapsedSec = Math.max(
    visualSnapshot.elapsedSec,
    streamElapsedSec / (effectiveSlope > 0 ? effectiveSlope : 1),
  );

  return (
    <div className="min-h-screen lg:h-screen flex flex-col bg-[#070B14] text-slate-100 selection:bg-teal-500/25 selection:text-teal-200">
      {/* Top Horological Instrument Header */}
      <header className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 bg-[#0B101D] border-b border-slate-800/90">
        {/* Brand Wordmark & Mic Device */}
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-teal-500/15 border border-teal-500/35 flex items-center justify-center">
            <Activity className="w-4 h-4 text-teal-400" />
          </div>
          <div className="flex items-baseline gap-2.5">
            <span className="text-lg font-bold tracking-tight text-slate-100">SignalBook</span>
            <span className="text-[11px] font-mono uppercase tracking-[0.14em] text-slate-400">Timegrapher</span>
          </div>

          {isMicConnected && micDeviceLabel && (
            <span
              className="hidden xl:inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono text-slate-400 bg-slate-900/80 border border-slate-800 rounded-md max-w-[260px] truncate"
              title={micDeviceLabel}
            >
              <Mic className="w-3 h-3 text-teal-400 shrink-0" />
              <span className="truncate">{micDeviceLabel}</span>
            </span>
          )}
        </div>

        {/* Prominent Primary Instrument Controls: BPH Selector, Pause/Resume, Reset */}
        <div className="flex flex-wrap items-center gap-3">
          {/* Prominent Watch Beat Frequency (BPH) Dropdown */}
          <label className="inline-flex items-center gap-2.5 h-10 px-3.5 bg-[#11192B] hover:bg-[#152036] border border-slate-600/90 hover:border-slate-500 rounded-lg text-sm font-mono text-slate-200 transition-colors cursor-pointer shadow-xs">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">BPH</span>
            <select
              aria-label="Watch Beat Rate BPH"
              data-testid="polished-bph-select"
              value={String(activeBph)}
              onChange={(e) => setWatchBph(Number(e.target.value))}
              className="bg-transparent pr-1 text-sm sm:text-base font-semibold text-white focus:outline-none cursor-pointer tabular-nums"
            >
              {COMMON_WATCH_BPH_PRESETS.map((preset) => (
                <option key={preset} value={String(preset)} className="bg-[#0D121F] text-slate-100">
                  {preset.toLocaleString()}
                </option>
              ))}
            </select>
          </label>

          {/* Prominent Start / Pause / Resume Button */}
          <button
            type="button"
            onClick={handleToggleRunPause}
            data-testid="polished-run-pause-btn"
            className={`inline-flex items-center justify-center gap-2 h-10 min-w-[126px] px-5 text-sm font-semibold rounded-lg transition-all cursor-pointer whitespace-nowrap ${
              isRunning
                ? 'bg-amber-400 hover:bg-amber-300 text-slate-950 shadow-[0_0_18px_rgba(251,191,36,0.25)]'
                : 'bg-teal-400 hover:bg-teal-300 text-slate-950 shadow-[0_0_18px_rgba(45,212,191,0.28)]'
            }`}
          >
            {isRunning ? (
              <>
                <Pause className="w-4 h-4 fill-current" />
                <span>Pause</span>
              </>
            ) : (
              <>
                {!isMicConnected ? <Radio className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
                <span>{!isMicConnected ? 'Start Mic' : hasStartedCapture ? 'Resume' : 'Start'}</span>
              </>
            )}
          </button>

          {/* Prominent Reset Button */}
          <button
            type="button"
            onClick={handleResetSession}
            disabled={!hasStartedCapture}
            data-testid="polished-reset-btn"
            title="Clear session beats and restart from t = 0s"
            className="inline-flex items-center justify-center gap-2 h-10 px-4 text-sm font-semibold font-mono text-slate-100 bg-[#151F33] hover:bg-[#1E2B45] border border-slate-600 hover:border-slate-400 rounded-lg transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shadow-xs"
          >
            <RotateCcw className="w-4 h-4" />
            <span>Reset</span>
          </button>
        </div>
      </header>

      {/* Main Centered Instrument Console */}
      <main className="flex-1 min-h-0 flex flex-col max-w-[1440px] w-full mx-auto p-3.5 sm:p-4 gap-3.5">
        {micError && (
          <div
            role="status"
            className="px-4 py-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs font-mono text-amber-200 flex items-center justify-between gap-3"
          >
            <span>{micError}</span>
            <button
              type="button"
              onClick={() => setMicError(null)}
              className="text-amber-300 hover:text-amber-100 underline underline-offset-2 shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Horological Status & Metrics Bar (Lock/Searching, Calibration + Drift, Window, Beat Rate ± CI, Beat Error) */}
        <HorologicalMetricsBar
          regression={metricRegression}
          metricWindow={metricWindow}
          onChangeMetricWindow={setMetricWindow}
          hasValidRate={isCurrentlyLocked && metricValidity.hasValidRate}
          hasValidUncertainty={isCurrentlyLocked && metricValidity.hasValidUncertainty}
          hasValidBeatError={isCurrentlyLocked && metricValidity.hasValidBeatError}
          lockState={resolvedLockState}
          lastLockDurationSec={metricSnapshot.lastLockDurationSec}
          meanMatchCorr={metricSnapshot.stage4.meanMatchedFilterCorr}
          calibratorSnapshot={calibratorSnapshot}
          resolvedClock={resolvedClock}
          onToggleCalibration={handleToggleCalibration}
        />

        {/* Unified Dual-Display Housing: Compact Spectrogram ON TOP of Generously Sized Timegrapher Waterfall */}
        <div className="flex-1 min-h-0 flex flex-col bg-[#0B0F19] border border-slate-800/90 rounded-xl overflow-hidden shadow-2xl">
          <CompactSpectrogram
            readTimeDomainSamples={readSpectrogramSamples}
            sampleRate={nominalSampleRate}
            isRunning={isRunning}
            isActive={isMicConnected}
            resetToken={resetToken}
          />

          <div className="border-t border-slate-800/90 flex-1 min-h-0 flex flex-col">
            <TimegrapherWaterfall
              foldedBeats={visualSnapshot.stage4.points}
              unfoldedBeats={visualSnapshot.unfoldedBeats}
              visualWindowSec={visualWindowSec}
              onChangeVisualWindow={setVisualWindowSec}
              elapsedSec={calibratedElapsedSec}
              appliedClockDriftPpm={resolvedClock.appliedDriftPpm}
              resetToken={resetToken}
              isRunning={isRunning}
              isStandby={!isMicConnected}
              isSearching={rawLockState !== 'locked'}
              bph={activeBph}
              onConnectMic={handleConnectAndStartMic}
            />
          </div>
        </div>
      </main>
    </div>
  );
}
