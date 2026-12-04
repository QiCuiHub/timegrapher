import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  ActiveSignalBuffer,
  createInitialMicrophoneBuffer,
  createSampleCapturedMicBuffer,
  createWatchCalibrationMicBuffer,
  createSignalBufferFromPCM,
  deleteBufferFromHistory,
} from '../lib/notebookEngine';
import { connectLiveMicrophone, LiveMicrophoneMonitor } from '../lib/recordRtcBridge';
import { BufferAudioPlayer, PlaybackProgressState } from '../lib/audioPlayback';
import { SignalAcquisitionPanel } from '../components/SignalAcquisitionPanel';
import { RealtimeSpectrogramPanel } from '../components/RealtimeSpectrogramPanel';
import { SampleClockCalibrationPanel } from '../components/SampleClockCalibrationPanel';
import { SoftSpectralWhiteningPanel } from '../components/SoftSpectralWhiteningPanel';
import { SubEpochFoldingPanel } from '../components/SubEpochFoldingPanel';
import { MicroOnsetFoldPanel } from '../components/MicroOnsetFoldPanel';
import { WatchTimegrapherRegressionPanel } from '../components/WatchTimegrapherRegressionPanel';
import { bphToTickPeriodMs, sanitizeWatchBph } from '../lib/watchBph';
import {
  AGGRESSIVE_COMB_INTERFERENCE_HZ,
  COMMON_LIFT_ANGLE_PRESETS_DEG,
  DEFAULT_LIFT_ANGLE_DEG,
  DEFAULT_RADON_BOOTSTRAP_BEATS,
  DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG,
  DEFAULT_STAGE1_FMAX_HZ,
  DEFAULT_STAGE1_FMIN_HZ,
  DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
  DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
  DEFAULT_STAGE2_COMB_MAX_HARMONIC,
  DEFAULT_WHITENING_GAMMA,
  DEFAULT_WITSCHI_TEST_MODE,
  MAX_LIFT_ANGLE_DEG,
  MIN_LIFT_ANGLE_DEG,
  SampleClockCalibrationConfig,
  SampleClockCalibrator,
  StampedBufferClock,
  StreamPipelineConfig,
  TimegrapherStreamProcessor,
  WitschiTestMode,
  deriveCombMaxHarmonic,
  getDefaultLiftAngleForTestMode,
  resolveBufferSampleClock,
  sanitizeLiftAngleDeg,
  streamClipThroughPipeline,
} from '../lib/dsp_pipeline/main';
import {
  DEFAULT_LIVE_HORIZON_SEC,
  LIVE_TELEMETRY_INTERVAL_MS,
  LiveTelemetrySummary,
  LiveTelemetryTracker,
  PipelineCollator,
  PipelineMode,
} from '../lib/frontend/main';

interface DebugWorkbenchProps {
  onNavigate?: (path: string) => void;
}

export function DebugWorkbench({ onNavigate }: DebugWorkbenchProps) {
  const [initialBuffers] = useState<ActiveSignalBuffer[]>(() => [
    createSampleCapturedMicBuffer(48000),
    createInitialMicrophoneBuffer(48000, 512),
  ]);

  const [activeSignal, setActiveSignal] = useState<ActiveSignalBuffer>(() => initialBuffers[0]);
  const [signalHistory, setSignalHistory] = useState<ActiveSignalBuffer[]>(() => initialBuffers);

  const [spectrogramMode, setSpectrogramMode] = useState<'live' | 'buffer'>('buffer');
  const [pipelineMode, setPipelineMode] = useState<PipelineMode>('buffer');
  const [liveHorizonSec, setLiveHorizonSec] = useState<number>(DEFAULT_LIVE_HORIZON_SEC);

  const [watchBph, setWatchBph] = useState<number>(21600);
  const [testMode, setTestMode] = useState<WitschiTestMode>(DEFAULT_WITSCHI_TEST_MODE);
  const [liftAngleDeg, setLiftAngleDeg] = useState<number>(DEFAULT_LIFT_ANGLE_DEG);
  const [hasCustomLiftAngle, setHasCustomLiftAngle] = useState<boolean>(false);
  const [stage2CombCancellationEnabled, setStage2CombCancellationEnabled] = useState<boolean>(DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED);
  const [stage2CombMaxHarmonic, setStage2CombMaxHarmonic] = useState<number>(DEFAULT_STAGE2_COMB_MAX_HARMONIC);
  const [stage2CombMarginSigma, setStage2CombMarginSigma] = useState<number>(DEFAULT_STAGE2_COMB_MARGIN_SIGMA);
  const [stage1FMinHz, setStage1FMinHz] = useState<number>(DEFAULT_STAGE1_FMIN_HZ);
  const [stage1FMaxHz, setStage1FMaxHz] = useState<number>(DEFAULT_STAGE1_FMAX_HZ);
  const [whiteningGamma, setWhiteningGamma] = useState<number>(DEFAULT_WHITENING_GAMMA);

  const calibratorRef = useRef<SampleClockCalibrator | null>(null);
  if (!calibratorRef.current) {
    calibratorRef.current = new SampleClockCalibrator();
  }

  const [clockConfig, setClockConfig] = useState<SampleClockCalibrationConfig>(DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG);
  const [liveClockStamp, setLiveClockStamp] = useState<StampedBufferClock | undefined>(undefined);
  const [liveNominalSampleRate, setLiveNominalSampleRate] = useState<number>(48000);

  const [playbackState, setPlaybackState] = useState<PlaybackProgressState>({
    isPlaying: false,
    bufferId: null,
    currentTimeSec: 0,
    durationSec: 0,
    progress01: 0,
  });

  const [micMonitor, setMicMonitor] = useState<LiveMicrophoneMonitor | null>(null);
  const [isRecordingMic, setIsRecordingMic] = useState<boolean>(false);
  const [micError, setMicError] = useState<string | null>(null);

  // Unified streaming DSP processor & frontend collation store for live capture mode
  const liveProcessorRef = useRef<TimegrapherStreamProcessor | null>(null);
  const liveCollatorRef = useRef<PipelineCollator | null>(null);
  if (!liveCollatorRef.current) {
    liveCollatorRef.current = new PipelineCollator();
  }
  const liveTelemetryRef = useRef<LiveTelemetryTracker | null>(null);
  if (!liveTelemetryRef.current) {
    liveTelemetryRef.current = new LiveTelemetryTracker(48000);
  }
  const livePcmUnsubRef = useRef<(() => void) | null>(null);
  const lastTelemetryEmitMsRef = useRef<number>(0);

  const [liveRevision, setLiveRevision] = useState<number>(0);
  const [liveTelemetry, setLiveTelemetry] = useState<LiveTelemetrySummary>(() => liveTelemetryRef.current!.getSnapshot());

  const micMonitorRef = useRef<LiveMicrophoneMonitor | null>(null);
  const audioPlayerRef = useRef<BufferAudioPlayer | null>(null);

  if (!audioPlayerRef.current) {
    audioPlayerRef.current = new BufferAudioPlayer((state) => {
      setPlaybackState(state);
    });
  }

  const activeBph = sanitizeWatchBph(watchBph) || 21600;
  const activeLiftAngleDeg = sanitizeLiftAngleDeg(liftAngleDeg, testMode);

  const handleChangeTestMode = useCallback(
    (nextMode: WitschiTestMode) => {
      setTestMode(nextMode);
      if (!hasCustomLiftAngle) {
        setLiftAngleDeg(getDefaultLiftAngleForTestMode(nextMode));
      }
    },
    [hasCustomLiftAngle],
  );

  const handleChangeLiftAngle = useCallback(
    (nextAngle: number) => {
      const sanitized = sanitizeLiftAngleDeg(nextAngle, testMode);
      setLiftAngleDeg(sanitized);
      setHasCustomLiftAngle(Math.abs(sanitized - getDefaultLiftAngleForTestMode(testMode)) > 1e-6);
    },
    [testMode],
  );

  const currentStreamConfig = useMemo<StreamPipelineConfig>(
    () => ({
      sampleRate: pipelineMode === 'buffer' ? activeSignal.rawSampleRate : liveNominalSampleRate,
      bph: activeBph,
      fMinHz: stage1FMinHz,
      fMaxHz: stage1FMaxHz,
      whiteningGamma,
      windowDurationMs: 2.5,
      bootstrapBeats: DEFAULT_RADON_BOOTSTRAP_BEATS,
      combCancellationEnabled: stage2CombCancellationEnabled,
      combMaxHarmonic: stage2CombMaxHarmonic,
      combMarginSigma: stage2CombMarginSigma,
    }),
    [
      pipelineMode,
      activeSignal.rawSampleRate,
      liveNominalSampleRate,
      activeBph,
      stage1FMinHz,
      stage1FMaxHz,
      whiteningGamma,
      stage2CombCancellationEnabled,
      stage2CombMaxHarmonic,
      stage2CombMarginSigma,
    ],
  );

  // Resolve Stage 0 clock for either the selected buffer or the live / frozen stream
  const pipelineBufferClock = useMemo(() => {
    if (pipelineMode === 'buffer') {
      return resolveBufferSampleClock({
        nominalSampleRateHz: activeSignal.rawSampleRate,
        stampedClock: activeSignal.stampedClock,
        config: clockConfig,
      });
    }
    return resolveBufferSampleClock({
      nominalSampleRateHz: liveNominalSampleRate,
      stampedClock: liveClockStamp,
      config: clockConfig,
    });
  }, [pipelineMode, activeSignal.rawSampleRate, activeSignal.stampedClock, liveNominalSampleRate, liveClockStamp, clockConfig]);

  // Keep live Stage 0 clock stamp synchronized while Live Capture is actively running
  useEffect(() => {
    if (pipelineMode !== 'live-running') return;
    const calibrator = calibratorRef.current;
    if (!calibrator) return;

    return calibrator.subscribe(() => {
      const label = micMonitorRef.current?.deviceLabel;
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
    });
  }, [pipelineMode]);

  // Apply mid-stream Stage 1/2/BPH setting updates seamlessly into the live stream processor
  useEffect(() => {
    if (pipelineMode === 'buffer') return;
    const proc = liveProcessorRef.current;
    const collator = liveCollatorRef.current;
    if (!proc || !collator) return;

    const events = proc.updateConfig(currentStreamConfig);
    if (events.length === 0) return;

    if (events.some((ev) => ev.type === 'pipeline-reset')) {
      liveTelemetryRef.current?.reset(proc.sampleRate);
      setLiveTelemetry(liveTelemetryRef.current!.getSnapshot());
    }
    if (collator.ingest(events)) {
      setLiveRevision((r) => r + 1);
    }
  }, [pipelineMode, currentStreamConfig]);

  // Recorded Buffer Mode: replay activeSignal.rawSamples through the streaming DSP pipeline
  const bufferCollator = useMemo(() => {
    if (pipelineMode !== 'buffer') return null;
    const events = streamClipThroughPipeline(activeSignal.rawSamples, currentStreamConfig);
    const collator = new PipelineCollator();
    collator.ingest(events);
    return collator;
  }, [pipelineMode, activeSignal.rawSamples, currentStreamConfig]);

  // Project either Buffer or Live/Frozen collated events through the single Frontend Collation module
  const activeSnapshot = useMemo(() => {
    if (pipelineMode === 'buffer' && bufferCollator) {
      return bufferCollator.project({
        resolvedClock: pipelineBufferClock,
        horizonSec: 0,
        testMode,
        liftAngleDeg: activeLiftAngleDeg,
        fallbackConfig: currentStreamConfig,
      });
    }
    return liveCollatorRef.current!.project({
      resolvedClock: pipelineBufferClock,
      horizonSec: liveHorizonSec,
      testMode,
      liftAngleDeg: activeLiftAngleDeg,
      fallbackConfig: currentStreamConfig,
    });
    // liveRevision intentionally drives reactive re-projection on M-beat events
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pipelineMode, bufferCollator, pipelineBufferClock, liveHorizonSec, testMode, activeLiftAngleDeg, currentStreamConfig, liveRevision]);

  const stopLivePcmStream = useCallback(() => {
    if (livePcmUnsubRef.current) {
      livePcmUnsubRef.current();
      livePcmUnsubRef.current = null;
    }
  }, []);

  const attachCalibratorToMonitor = useCallback((monitor: LiveMicrophoneMonitor) => {
    calibratorRef.current?.start({
      provider: {
        getOutputTimestamp: () => monitor.audioContext.getOutputTimestamp(),
      },
      deviceLabel: monitor.deviceLabel,
      nominalSampleRateHz: monitor.sampleRate,
    });
  }, []);

  // Attempt automatic microphone connection & start Stage 0 sample-clock calibrator
  useEffect(() => {
    let cancelled = false;
    connectLiveMicrophone()
      .then((monitor) => {
        if (cancelled) {
          monitor.disconnect();
          return;
        }
        micMonitorRef.current = monitor;
        setMicMonitor(monitor);
        setLiveNominalSampleRate(monitor.sampleRate);
        attachCalibratorToMonitor(monitor);
      })
      .catch(() => {
        // User can connect microphone via button click
      });

    return () => {
      cancelled = true;
      stopLivePcmStream();
      calibratorRef.current?.stop();
      if (micMonitorRef.current) {
        micMonitorRef.current.disconnect();
        micMonitorRef.current = null;
      }
      if (audioPlayerRef.current) {
        audioPlayerRef.current.destroy();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleToggleMicConnection = async () => {
    setMicError(null);
    if (micMonitorRef.current) {
      stopLivePcmStream();
      if (pipelineMode === 'live-running') {
        setLiveTelemetry(liveTelemetryRef.current!.getSnapshot());
        setPipelineMode(liveCollatorRef.current?.hasData ? 'live-frozen' : 'buffer');
      }
      calibratorRef.current?.stop();
      await micMonitorRef.current.disconnect();
      micMonitorRef.current = null;
      setMicMonitor(null);
      setIsRecordingMic(false);
      return;
    }

    try {
      const monitor = await connectLiveMicrophone();
      micMonitorRef.current = monitor;
      setMicMonitor(monitor);
      setLiveNominalSampleRate(monitor.sampleRate);
      attachCalibratorToMonitor(monitor);
      setSpectrogramMode('live');
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      setMicError(`Microphone access unavailable (${detail}). Grant microphone permission in your browser to stream live audio.`);
    }
  };

  const handleToggleLiveCapture = async () => {
    setMicError(null);

    // Stop & Freeze Live Capture (zero recording saved; holds last live state for inspection)
    if (pipelineMode === 'live-running') {
      stopLivePcmStream();
      const label = micMonitorRef.current?.deviceLabel;
      setLiveClockStamp(calibratorRef.current?.stampCurrentClock(label));
      setLiveTelemetry(liveTelemetryRef.current!.getSnapshot());
      setPipelineMode('live-frozen');
      return;
    }

    try {
      if (playbackState.isPlaying) {
        audioPlayerRef.current?.stop();
      }

      let monitor = micMonitorRef.current;
      if (!monitor) {
        monitor = await connectLiveMicrophone();
        micMonitorRef.current = monitor;
        setMicMonitor(monitor);
        attachCalibratorToMonitor(monitor);
      }

      const sr = monitor.sampleRate;
      setLiveNominalSampleRate(sr);
      setLiveClockStamp(calibratorRef.current?.stampCurrentClock(monitor.deviceLabel));

      const shouldStartFresh = pipelineMode === 'buffer' || !liveProcessorRef.current || liveProcessorRef.current.sampleRate !== sr;

      if (shouldStartFresh) {
        liveProcessorRef.current = new TimegrapherStreamProcessor({
          ...currentStreamConfig,
          sampleRate: sr,
        });
        liveCollatorRef.current!.reset();
        liveTelemetryRef.current!.reset(sr);
        setLiveTelemetry(liveTelemetryRef.current!.getSnapshot());
        setLiveRevision((r) => r + 1);
      } else {
        const syncEvents = liveProcessorRef.current!.updateConfig({
          ...currentStreamConfig,
          sampleRate: sr,
        });
        if (liveCollatorRef.current!.ingest(syncEvents)) {
          setLiveRevision((r) => r + 1);
        }
      }

      stopLivePcmStream();
      lastTelemetryEmitMsRef.current = performance.now();
      livePcmUnsubRef.current = monitor.subscribeLivePcm((chunk, chunkSr) => {
        liveTelemetryRef.current!.push(chunk, chunkSr);
        const proc = liveProcessorRef.current;
        const collator = liveCollatorRef.current;
        if (proc && collator) {
          const events = proc.pushPcm(chunk);
          if (events.length > 0 && collator.ingest(events)) {
            setLiveRevision((r) => r + 1);
          }
        }
        const now = performance.now();
        if (now - lastTelemetryEmitMsRef.current >= LIVE_TELEMETRY_INTERVAL_MS) {
          lastTelemetryEmitMsRef.current = now;
          setLiveTelemetry(liveTelemetryRef.current!.getSnapshot());
        }
      });

      setSpectrogramMode('live');
      setPipelineMode('live-running');
    } catch (err: unknown) {
      stopLivePcmStream();
      const detail = err instanceof Error ? err.message : String(err);
      setMicError(`Could not start Live Timegrapher capture (${detail}). Ensure a microphone input is available and permitted.`);
    }
  };

  const handleResetLiveCapture = useCallback(() => {
    const sr = micMonitorRef.current?.sampleRate ?? liveNominalSampleRate;
    if (liveProcessorRef.current) {
      const events = liveProcessorRef.current.reset('manual');
      liveCollatorRef.current!.ingest(events);
    } else {
      liveCollatorRef.current!.reset();
    }
    liveTelemetryRef.current!.reset(sr);
    setLiveTelemetry(liveTelemetryRef.current!.getSnapshot());
    setLiveRevision((r) => r + 1);
  }, [liveNominalSampleRate]);

  const handleToggleMicRecording = async () => {
    setMicError(null);

    if (isRecordingMic && micMonitorRef.current) {
      try {
        const stampedClock = calibratorRef.current?.stampCurrentClock(micMonitorRef.current.deviceLabel);
        const captured = await micMonitorRef.current.stopRecordRTC(stampedClock);
        setIsRecordingMic(false);
        const nextHistory = [captured, ...signalHistory.slice(0, 7)];
        setActiveSignal(captured);
        setSignalHistory(nextHistory);
        setPipelineMode('buffer');
        setSpectrogramMode('buffer');
      } catch (err: unknown) {
        setIsRecordingMic(false);
        setMicError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    try {
      // Stop live mode cleanly before starting a WAV recording
      if (pipelineMode !== 'buffer') {
        stopLivePcmStream();
        setPipelineMode('buffer');
      }
      let monitor = micMonitorRef.current;
      if (!monitor) {
        monitor = await connectLiveMicrophone();
        micMonitorRef.current = monitor;
        setMicMonitor(monitor);
        setLiveNominalSampleRate(monitor.sampleRate);
        attachCalibratorToMonitor(monitor);
      }
      setSpectrogramMode('live');
      monitor.startRecordRTC();
      setIsRecordingMic(true);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      setMicError(`Could not start RecordRTC microphone capture (${detail}). Ensure a microphone input is available and permitted.`);
    }
  };

  const handleUpdateClockConfig = useCallback((partial: Partial<SampleClockCalibrationConfig>) => {
    calibratorRef.current?.updateConfig(partial);
    setClockConfig((prev) => ({ ...prev, ...partial }));
  }, []);

  const handleResetClockCalibration = useCallback(() => {
    calibratorRef.current?.resetCalibration();
  }, []);

  const handleSelectHistoryBuffer = (buf: ActiveSignalBuffer) => {
    if (pipelineMode !== 'buffer') {
      stopLivePcmStream();
      setPipelineMode('buffer');
    }
    if (playbackState.isPlaying && playbackState.bufferId !== buf.id) {
      audioPlayerRef.current?.stop();
    }
    setActiveSignal(buf);
    setSpectrogramMode('buffer');
  };

  const handleDeleteHistoryBuffer = (bufferId: string) => {
    if (playbackState.isPlaying && playbackState.bufferId === bufferId) {
      audioPlayerRef.current?.stop();
    }
    const { nextHistory, nextActive } = deleteBufferFromHistory(signalHistory, activeSignal, bufferId);
    setSignalHistory(nextHistory);
    setActiveSignal(nextActive);
  };

  const handleClearAllBuffers = () => {
    if (playbackState.isPlaying) {
      audioPlayerRef.current?.stop();
    }
    for (const buf of signalHistory) {
      if (buf.blobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try {
          URL.revokeObjectURL(buf.blobUrl);
        } catch {
          // ignore
        }
      }
    }
    const fallback = createInitialMicrophoneBuffer(48000, 512);
    setSignalHistory([]);
    setActiveSignal(fallback);
  };

  const handlePlayBuffer = (buf: ActiveSignalBuffer) => {
    if (pipelineMode !== 'buffer') {
      stopLivePcmStream();
      setPipelineMode('buffer');
    }
    if (buf.id !== activeSignal.id) {
      setActiveSignal(buf);
    }
    setSpectrogramMode('buffer');
    audioPlayerRef.current?.playBuffer(buf);
  };

  const handleChangeWatchBph = (nextBph: number) => {
    const resolvedNext = nextBph > 0 ? Math.round(nextBph) : 0;
    const prevCycleMs = 2 * (bphToTickPeriodMs(sanitizeWatchBph(watchBph) || 21600) ?? 1000 / 6);
    const nextCycleMs = 2 * (bphToTickPeriodMs(sanitizeWatchBph(resolvedNext) || 21600) ?? 1000 / 6);
    setStage2CombMaxHarmonic((cur) => {
      if (cur === deriveCombMaxHarmonic(prevCycleMs)) return deriveCombMaxHarmonic(nextCycleMs);
      if (cur === deriveCombMaxHarmonic(prevCycleMs, AGGRESSIVE_COMB_INTERFERENCE_HZ)) {
        return deriveCombMaxHarmonic(nextCycleMs, AGGRESSIVE_COMB_INTERFERENCE_HZ);
      }
      return cur;
    });
    setWatchBph(resolvedNext);
  };

  const handleStopPlayback = () => {
    audioPlayerRef.current?.stop();
  };

  const handleCaptureSpectrogramFrame = (samples: Float64Array, sampleRate: number, label: string) => {
    if (pipelineMode !== 'buffer') {
      stopLivePcmStream();
      setPipelineMode('buffer');
    }
    const deviceLabel = micMonitorRef.current?.deviceLabel;
    const stampedClock = calibratorRef.current?.stampCurrentClock(deviceLabel);
    const captured = createSignalBufferFromPCM(samples, sampleRate, {
      label,
      deviceLabel,
      stampedClock,
    });
    const nextHistory = [captured, ...signalHistory.slice(0, 7)];
    setActiveSignal(captured);
    setSignalHistory(nextHistory);
    setSpectrogramMode('buffer');
  };

  const handleLoadWatchCalibrationClip = (bph: number) => {
    if (pipelineMode !== 'buffer') {
      stopLivePcmStream();
      setPipelineMode('buffer');
    }
    const validBph = sanitizeWatchBph(bph) || 21600;
    const calBuf = createWatchCalibrationMicBuffer(48000, {
      bph: validBph,
      driftSecPerDay: 8.5,
      beatErrorMs: 0.4,
    });
    const nextHistory = [calBuf, ...signalHistory.slice(0, 7)];
    setActiveSignal(calBuf);
    setSignalHistory(nextHistory);
    handleChangeWatchBph(validBph);
    setSpectrogramMode('buffer');
  };

  const isLivePipeline = pipelineMode !== 'buffer';
  const stage1Analysis = activeSnapshot.stage1;
  const stage2FoldingAnalysis = activeSnapshot.stage2;
  const stage3ExtractionAnalysis = activeSnapshot.stage3;
  const displayDurationSec = isLivePipeline ? activeSnapshot.windowEndSec : activeSignal.rawDurationSec;

  return (
    <div className="min-h-screen flex flex-col bg-[#F8FAFC] text-[#0F172A]">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="flex items-center justify-between gap-8 px-6 py-3.5 bg-white border-b border-slate-200">
        {/* Zone 1: Single text element wordmark */}
        <a
          href={import.meta.env.BASE_URL}
          onClick={(e) => {
            if (onNavigate) {
              e.preventDefault();
              onNavigate('/');
            }
          }}
          className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          title="Return to Timegrapher Frontend"
        >
          Timegrapher
        </a>

        {/* Zone 2: Concise single-line text navigation links */}
        <nav aria-label="Primary Pipeline Navigation" className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
          <a
            href="#spectrogram-stage"
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
          >
            Spectrogram
          </a>
          <a
            href="#stage0-clock"
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
          >
            Stage 0 Clock
          </a>
          <a
            href="#stage1-whitening"
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
          >
            Stage 1 Whitening
          </a>
          <a
            href="#stage2-folding"
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
          >
            Stage 2 Folding
          </a>
          <a
            href="#stage3-micro-fold"
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
          >
            Stage 3 Micro
          </a>
          <a
            href="#stage3-4-timegrapher"
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
          >
            Stage 3/4 Timegrapher
          </a>
        </nav>

        {/* Zone 3: 1 primary action */}
        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => handleLoadWatchCalibrationClip(watchBph || 21600)}
            className="px-4 py-2 text-xs font-medium text-white bg-cyan-600 rounded-md hover:bg-cyan-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Load Calibration Clip
          </button>
        </div>
      </header>

      {/* Main Split Console Workspace */}
      <div id="pipeline-workspace" className="flex-1 flex flex-col lg:flex-row max-w-[1600px] w-full mx-auto">
        {/* Left Control: Live Microphone, Live Timegrapher & RecordRTC Capture Column */}
        <SignalAcquisitionPanel
          activeSignal={activeSignal}
          history={signalHistory}
          isMicConnected={micMonitor !== null}
          micDeviceLabel={micMonitor?.deviceLabel ?? null}
          micSampleRate={micMonitor?.sampleRate ?? null}
          isRecordingMic={isRecordingMic}
          micError={micError}
          spectrogramMode={spectrogramMode}
          pipelineMode={pipelineMode}
          liveHorizonSec={liveHorizonSec}
          liveTelemetry={liveTelemetry}
          liveSessionBeats={activeSnapshot.sessionTotalBeats}
          liveLockState={stage3ExtractionAnalysis.pllState.lockState}
          playbackState={playbackState}
          onToggleMicConnection={handleToggleMicConnection}
          onToggleLiveCapture={handleToggleLiveCapture}
          onResetLiveCapture={handleResetLiveCapture}
          onChangeLiveHorizon={setLiveHorizonSec}
          onToggleMicRecording={handleToggleMicRecording}
          onSelectHistoryBuffer={handleSelectHistoryBuffer}
          onDeleteHistoryBuffer={handleDeleteHistoryBuffer}
          onClearAllBuffers={handleClearAllBuffers}
          onPlayBuffer={handlePlayBuffer}
          onStopPlayback={handleStopPlayback}
        />

        {/* Right Main DSP Pipeline Stage */}
        <main id="pipeline-stages" className="flex-1 min-w-0 p-4 sm:p-6 space-y-5">
          {/* Workspace Sub-Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-200">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-lg font-bold text-slate-900 tracking-tight">Mechanical Watch Timegrapher DSP Pipeline</h1>
                {pipelineMode === 'live-running' && (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-mono font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 rounded">
                    ● LIVE STREAMING ({liveHorizonSec > 0 ? `${liveHorizonSec}s window` : 'Full Session'})
                  </span>
                )}
                {pipelineMode === 'live-frozen' && (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-mono font-semibold bg-amber-50 text-amber-800 border border-amber-200 rounded">
                    ⏸ LIVE FROZEN (Unsaved · Inspecting)
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-500 mt-0.5 tabular-nums">
                <span>Stage 0 Clock Calibration</span>
                <span aria-hidden="true">·</span>
                <span>Stage 1 Unified 2D STFT Soft-PHAT (2.5 ms)</span>
                <span aria-hidden="true">·</span>
                <span>Stage 2 Radon + 2D Wiener Fold</span>
                <span aria-hidden="true">·</span>
                <span>Stage 3/4 Repeating 2D CFD &amp; OLS</span>
              </div>
            </div>

            {/* Witschi Test Mode & Lift Angle Controls */}
            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <label className="inline-flex items-center gap-1.5 text-xs font-mono text-slate-700 bg-white border border-slate-300 rounded-md px-2.5 py-1.5 shadow-xs">
                <span className="text-slate-500 uppercase tracking-wide">Mode</span>
                <select
                  aria-label="Debug Witschi Test Mode"
                  data-testid="debug-test-mode-select"
                  value={testMode}
                  onChange={(e) => handleChangeTestMode(e.target.value as WitschiTestMode)}
                  className="bg-transparent font-semibold text-slate-900 focus:outline-none cursor-pointer"
                >
                  <option value="standard">Standard (Lever)</option>
                  <option value="special1">Special 1 (Co-Axial)</option>
                  <option value="special2">Special 2 (AP)</option>
                </select>
              </label>

              <label className="inline-flex items-center gap-1.5 text-xs font-mono text-slate-700 bg-white border border-slate-300 rounded-md px-2.5 py-1.5 shadow-xs">
                <span className="text-slate-500 uppercase tracking-wide">Lift</span>
                <input
                  type="number"
                  list="debug-lift-angle-presets"
                  aria-label="Debug Lift Angle Degrees"
                  data-testid="debug-lift-angle-input"
                  min={MIN_LIFT_ANGLE_DEG}
                  max={MAX_LIFT_ANGLE_DEG}
                  step={0.5}
                  value={activeLiftAngleDeg}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v)) handleChangeLiftAngle(v);
                  }}
                  className="w-12 text-right font-semibold text-slate-900 bg-transparent focus:outline-none tabular-nums"
                />
                <span className="text-slate-500">°</span>
                <datalist id="debug-lift-angle-presets">
                  {COMMON_LIFT_ANGLE_PRESETS_DEG.map((ang) => (
                    <option key={ang} value={ang} />
                  ))}
                </datalist>
              </label>
            </div>
          </div>

          {/* Real-Time & Captured Buffer STFT Spectrogram */}
          <div id="spectrogram-stage">
            <RealtimeSpectrogramPanel
              micMonitor={micMonitor}
              isMicConnected={micMonitor !== null}
              activeBuffer={activeSignal}
              spectrogramMode={spectrogramMode}
              playbackState={playbackState}
              onChangeSpectrogramMode={setSpectrogramMode}
              onConnectMicrophone={handleToggleMicConnection}
              onCaptureFrame={handleCaptureSpectrogramFrame}
              onPlayBuffer={handlePlayBuffer}
              onStopPlayback={handleStopPlayback}
            />
          </div>

          {/* STAGE 0: Sample-Clock Drift Calibration (Pre-Stage 1) */}
          <div id="stage0-clock">
            <SampleClockCalibrationPanel
              calibrator={calibratorRef.current!}
              resolvedBufferClock={pipelineBufferClock}
              onUpdateConfig={handleUpdateClockConfig}
              onResetCalibration={handleResetClockCalibration}
            />
          </div>

          {/* STAGE 1: Short-Window STFT & Soft Spectral Whitening */}
          <div id="stage1-whitening">
            <SoftSpectralWhiteningPanel
              fMinHz={stage1FMinHz}
              fMaxHz={stage1FMaxHz}
              whiteningGamma={whiteningGamma}
              stage1Result={stage1Analysis}
              onChangePassband={(minHz, maxHz) => {
                setStage1FMinHz(minHz);
                setStage1FMaxHz(maxHz);
              }}
              onChangeWhiteningGamma={setWhiteningGamma}
            />
          </div>

          {/* STAGE 2: 2×T₀ Cycle Folding & Radon Acquisition */}
          <div id="stage2-folding">
            <SubEpochFoldingPanel
              watchBph={watchBph}
              combCancellationEnabled={stage2CombCancellationEnabled}
              combMaxHarmonic={stage2CombMaxHarmonic}
              combMarginSigma={stage2CombMarginSigma}
              foldingResult={stage2FoldingAnalysis}
              isLiveMode={isLivePipeline}
              stage2IsLiveBlock={activeSnapshot.stage2IsLiveBlock}
              onChangeWatchBph={handleChangeWatchBph}
              onChangeCombPreset={(enabled, maxHarmonic, marginSigma) => {
                setStage2CombCancellationEnabled(enabled);
                setStage2CombMaxHarmonic(maxHarmonic);
                setStage2CombMarginSigma(marginSigma);
              }}
            />
          </div>

          {/* STAGE 3 MICRO: Repeating Adaptive 2D Fold, Leading-Edge Onsets & Lift Time */}
          <div id="stage3-micro-fold">
            <MicroOnsetFoldPanel extractionResult={stage3ExtractionAnalysis} />
          </div>

          {/* STAGE 3/4: Unified Beat Extraction, Lock Timeline & Consensus-Gated OLS Timegrapher */}
          <div id="stage3-4-timegrapher">
            <WatchTimegrapherRegressionPanel
              extractionResult={stage3ExtractionAnalysis}
              unfoldedBeats={activeSnapshot.unfoldedBeats}
              rawDurationSec={displayDurationSec}
              windowStartSec={activeSnapshot.windowStartSec}
              clockUncertaintyPpm={pipelineBufferClock.uncertaintyPpm}
              pipelineMode={pipelineMode}
              liveHorizonSec={liveHorizonSec}
              onChangeLiveHorizon={setLiveHorizonSec}
              onResetLiveSession={handleResetLiveCapture}
            />
          </div>
        </main>
      </div>
    </div>
  );
}
