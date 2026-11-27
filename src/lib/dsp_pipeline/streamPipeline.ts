import kalmanFilterPkg from 'kalman-filter';
import { bphToTickPeriodMs, sanitizeWatchBph } from '../watchBph';
import * as consts from './consts';
import { circularBinDistance, clamp, computeArrayMedian, computeMedianAndMadSigma, roundTo, wrapMod } from './sharedMath';
import { StreamingSpectralWhitener } from './stage1SpectralWhitening';
import {
  collapse2DWithWeights,
  computeWatchCaseWienerWeights,
  createStage2StreamingFolder,
  evaluateTwoPeakConcentration,
  extractTemplatesDirectlyFromStage2Fold,
  resolveTwoPeakPickerConfig,
} from './stage2SubEpochFolding';
import {
  H_ODD_PROJ,
  computeCircularMedianBin,
  createBeatKalmanFilter,
  makeInitialKalmanCovariance,
  measureBeatInFoldedProfile,
  pickMicroCrossParityOnsets,
  toZeroMeanUnitTemplate,
} from './stage4BeatExtraction';
import type {
  KalmanState,
  MicroOnsetFoldSnapshot,
  MicroPassShift,
  PipelineStreamEvent,
  PipelineStreamListener,
  Stage2FoldEvent,
  Stage2RadonChunkEvaluation,
  Stage4MicroEvent,
  StreamPipelineConfig,
  StreamedMacroBeat,
  StreamedUnfoldedBeat,
  TimegrapherPllState,
  TwoPeakPickerParams,
} from './types';

const { State } = kalmanFilterPkg;
const round = Math.round;
const floor = Math.floor;

interface ActiveTemplates {
  evenTemplate: Float64Array;
  oddTemplate: Float64Array;
  offsetBins: Int32Array;
  templateCycleBins: number;
  templateParityShiftSec: number;
  templatePhaseAtOriginSec: number;
  templateBootBeatPeriodSec: number;
}

interface SegmentLockedBlock {
  blockIdx: number;
  cStart: number;
  cEnd: number;
  kalmanPeriodSec: number;
  beats: StreamedMacroBeat[];
}

interface SegmentMicroState {
  segmentId: number;
  blocks: SegmentLockedBlock[];
  completedPasses: MicroPassShift[];
  activeTailPass: MicroPassShift | null;
}

/**
 * Unified, source-blind streaming DSP pipeline (Stages 1 -> 2 -> 4).
 *
 * - Streams raw PCM chunks in via `pushPcm(samples)` (and `flush()` for finite clips).
 * - Streams discrete `PipelineStreamEvent` packets out (`stage1-meta`, `stage2-fold`,
 *   `stage4-block`, `stage4-micro`, `pipeline-reset`) identically whether audio originates
 *   from a live AudioWorklet microphone or a recorded clip played through `pushPcm + flush`.
 * - Completely blind to Stage 0 wall-clock scaling, Stage 5 regression, horizons, and UI state.
 */
export class TimegrapherStreamProcessor {
  public readonly sampleRate: number;

  private bph: number;
  private tickPeriodMs!: number;
  private nominalBeatIntervalSec!: number;
  private cyclePeriodMs!: number;
  private cyclePeriodSec!: number;
  private numCycleBins!: number;
  private binStepSec!: number;
  private maxCorridorBins!: number;

  private bootstrapBeats!: number;
  private bootstrapCycles!: number;
  private blockCycles!: number;
  private customKalmanBlockCycles?: number;
  private combCancellationEnabled: boolean;
  private combMinHarmonic: number;
  private combMaxHarmonic: number;
  private combMarginSigma: number;
  private pickerParams: TwoPeakPickerParams;

  private singleBeatMeasStdMs: number;
  private processPhaseNoiseMsPerBeat: number;
  private processRateNoiseSPerDayPerBeat: number;
  private processParityNoiseMsPerBeat: number;
  private initRateStdSPerDay: number;
  private gateSigma: number;
  private minMatchedFilterNcc: number;
  private enableMicroOnsetBeatError: boolean;

  private whitener: StreamingSpectralWhitener;
  private beatKalmanFilter!: ReturnType<typeof createBeatKalmanFilter>['filter'];
  private initPeriodStdSec!: number;
  private singleBeatMeasVar!: number;
  private kfState!: KalmanState;
  private pll!: TimegrapherPllState;

  private activeTemplates: ActiveTemplates | null = null;
  private frozenWienerEffWeights: Float64Array | null = null;
  private hasEpochLock = false;
  private nextCycleCursor = 0;
  private nextUnfoldedCycle = 0;
  private latestCombHarmonics: number[] = [];
  private blockCounter = 0;
  private currentSegmentId = 0;
  private hasEmittedAnyLockedBeat = false;
  private hasFirstLockedStepInSegment = false;
  private kalmanWatchCycleIdx = 0;
  private radonCandidateAttempts = 0;
  private kalmanAlignedRowsCount = 0;
  private initialCandidateEndCycle = -1;
  private lastTimelineEndCycle = -1;
  private segmentMicro: SegmentMicroState | null = null;

  private listeners = new Set<PipelineStreamListener>();

  constructor(config: StreamPipelineConfig = {}) {
    this.sampleRate = Math.max(8000, Number.isFinite(config.sampleRate) ? Number(config.sampleRate) : consts.DEFAULT_SAMPLE_RATE_HZ);
    this.bph = sanitizeWatchBph(config.bph) || consts.DEFAULT_WATCH_BPH;
    this.customKalmanBlockCycles =
      config.kalmanBlockCycles !== undefined && Number.isFinite(config.kalmanBlockCycles)
        ? Math.max(1, round(config.kalmanBlockCycles))
        : undefined;
    this.pickerParams = resolveTwoPeakPickerConfig(config);

    this.singleBeatMeasStdMs = config.singleBeatMeasStdMs ?? consts.DEFAULT_STAGE4_SINGLE_BEAT_MEAS_STD_MS;
    this.processPhaseNoiseMsPerBeat = config.processPhaseNoiseMsPerBeat ?? consts.DEFAULT_STAGE4_PROCESS_PHASE_NOISE_MS_PER_BEAT;
    this.processRateNoiseSPerDayPerBeat =
      config.processRateNoiseSPerDayPerBeat ?? consts.DEFAULT_STAGE4_PROCESS_RATE_NOISE_S_PER_DAY_PER_BEAT;
    this.processParityNoiseMsPerBeat = config.processParityNoiseMsPerBeat ?? consts.DEFAULT_STAGE4_PROCESS_PARITY_NOISE_MS_PER_BEAT;
    this.initRateStdSPerDay = config.initRateStdSPerDay ?? consts.DEFAULT_STAGE4_INIT_RATE_STD_S_PER_DAY;
    this.gateSigma = config.innovationGateSigma ?? consts.DETECTION_GATE_SIGMA;
    this.minMatchedFilterNcc = config.minMatchedFilterNcc ?? consts.DEFAULT_STAGE4_MIN_MATCHED_FILTER_NCC;
    this.enableMicroOnsetBeatError = config.enableMicroOnsetBeatError ?? true;

    this.initBphGeometry(this.bph, config.bootstrapBeats ?? consts.DEFAULT_RADON_BOOTSTRAP_BEATS);

    this.combCancellationEnabled = config.combCancellationEnabled ?? consts.DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED;
    this.combMinHarmonic = config.combMinHarmonic ?? consts.DEFAULT_STAGE2_COMB_MIN_HARMONIC;
    this.combMaxHarmonic = config.combMaxHarmonic ?? consts.deriveCombMaxHarmonic(this.cyclePeriodMs);
    this.combMarginSigma = config.combMarginSigma ?? consts.DEFAULT_STAGE2_COMB_MARGIN_SIGMA;

    const initialWarmupSec = Math.min(consts.STAGE1_LOCAL_NOISE_BLOCK_SEC, this.bootstrapCycles * this.cyclePeriodSec);
    this.whitener = new StreamingSpectralWhitener({
      sampleRate: this.sampleRate,
      fMinHz: config.fMinHz,
      fMaxHz: config.fMaxHz,
      whiteningGamma: config.whiteningGamma,
      windowDurationMs: config.windowDurationMs,
      warmupSec: initialWarmupSec,
    });

    this.resetTrackingState();
  }

  private initBphGeometry(bph: number, requestedBootstrapBeats: number): void {
    this.bph = sanitizeWatchBph(bph) || consts.DEFAULT_WATCH_BPH;
    this.tickPeriodMs = bphToTickPeriodMs(this.bph) ?? consts.DEFAULT_STAGE2_FALLBACK_TICK_PERIOD_MS;
    this.nominalBeatIntervalSec = this.tickPeriodMs / consts.MS_PER_SEC;
    this.cyclePeriodMs = this.tickPeriodMs * consts.STAGE2_BEATS_PER_CYCLE;
    this.cyclePeriodSec = this.cyclePeriodMs / consts.MS_PER_SEC;
    this.numCycleBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, round(this.cyclePeriodSec * consts.DEFAULT_STAGE2_FOLD_RATE_HZ));
    this.binStepSec = this.cyclePeriodSec / this.numCycleBins;
    this.maxCorridorBins = Math.max(
      consts.STAGE4_MIN_CORRIDOR_BINS,
      floor((consts.DEFAULT_STAGE4_MAX_CORRIDOR_BEAT_FRACTION * this.nominalBeatIntervalSec) / this.binStepSec),
    );

    this.bootstrapBeats = clamp(round(requestedBootstrapBeats), consts.STAGE2_MIN_BOOTSTRAP_BEATS, consts.STAGE2_MAX_BOOTSTRAP_BEATS);
    this.bootstrapCycles = Math.max(2, Math.ceil(this.bootstrapBeats / consts.STAGE2_BEATS_PER_CYCLE));
    this.blockCycles = this.customKalmanBlockCycles ?? this.bootstrapCycles;

    const kfBundle = createBeatKalmanFilter({
      nominalBeatIntervalSec: this.nominalBeatIntervalSec,
      initRateStdSPerDay: this.initRateStdSPerDay,
      singleBeatMeasStdMs: this.singleBeatMeasStdMs,
      processPhaseNoiseMsPerBeat: this.processPhaseNoiseMsPerBeat,
      processRateNoiseSPerDayPerBeat: this.processRateNoiseSPerDayPerBeat,
      processParityNoiseMsPerBeat: this.processParityNoiseMsPerBeat,
    });
    this.beatKalmanFilter = kfBundle.filter;
    this.initPeriodStdSec = kfBundle.initPeriodStdSec;
    this.singleBeatMeasVar = kfBundle.singleBeatMeasVar;
  }

  private resetTrackingState(): void {
    this.kfState = new State({
      mean: [[0], [this.nominalBeatIntervalSec], [0]],
      covariance: makeInitialKalmanCovariance(this.initPeriodStdSec),
      index: 0,
    });
    this.pll = {
      bph: this.bph,
      nominalBeatIntervalSec: this.nominalBeatIntervalSec,
      cyclePeriodSec: this.cyclePeriodSec,
      kalmanBaseTimeSec: 0,
      kalmanPeriodSec: this.nominalBeatIntervalSec,
      kalmanParityOffsetSec: 0,
      kalmanState: this.kfState,
      refCycle: 0,
      driftRateSPerDay: 0,
      beatErrorMs: 0,
      lockState: 'searching',
      hasGlobalEpochLock: false,
      segmentLockedBlocks: 0,
      consecutiveMissBlocks: 0,
      bootstrapBeats: this.bootstrapBeats,
      bootstrapCycles: this.bootstrapCycles,
      radonBootstrapCount: 0,
      hasFrozenTemplate: false,
      stage2ClosedLoopFoldCount: 0,
    };
    this.activeTemplates = null;
    this.frozenWienerEffWeights = null;
    this.hasEpochLock = false;
    this.nextCycleCursor = 0;
    this.nextUnfoldedCycle = 0;
    this.latestCombHarmonics = [];
    this.blockCounter = 0;
    this.currentSegmentId = 0;
    this.hasEmittedAnyLockedBeat = false;
    this.hasFirstLockedStepInSegment = false;
    this.kalmanWatchCycleIdx = 0;
    this.radonCandidateAttempts = 0;
    this.kalmanAlignedRowsCount = 0;
    this.initialCandidateEndCycle = -1;
    this.lastTimelineEndCycle = -1;
    this.segmentMicro = null;
  }

  public subscribe(listener: PipelineStreamListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getPllState(): TimegrapherPllState {
    return { ...this.pll };
  }

  /**
   * Resets Stages 1 -> 2 -> 4 back to t = 0 and emits `pipeline-reset` + fresh `stage1-meta`.
   */
  public reset(reason: 'manual' | 'bph-change' = 'manual'): PipelineStreamEvent[] {
    const initialWarmupSec = Math.min(consts.STAGE1_LOCAL_NOISE_BLOCK_SEC, this.bootstrapCycles * this.cyclePeriodSec);
    this.whitener.reset(initialWarmupSec);
    this.resetTrackingState();
    const emitted: PipelineStreamEvent[] = [
      { type: 'pipeline-reset', reason, bph: this.bph, sampleRate: this.sampleRate },
      { type: 'stage1-meta', meta: this.whitener.getMeta() },
    ];
    return this.dispatchEvents(emitted);
  }

  /**
   * Applies Stage 1 / Stage 2 / Stage 4 configuration updates seamlessly mid-stream.
   * Changing `bph` resets tracking and emits `pipeline-reset`; all other parameter changes
   * apply immediately to subsequent frames and blocks without losing lock or history.
   */
  public updateConfig(partial: Partial<StreamPipelineConfig>): PipelineStreamEvent[] {
    const emitted: PipelineStreamEvent[] = [];

    const nextBph = partial.bph !== undefined ? sanitizeWatchBph(partial.bph) || this.bph : this.bph;
    const bphChanged = nextBph !== this.bph;

    if (partial.kalmanBlockCycles !== undefined && Number.isFinite(partial.kalmanBlockCycles)) {
      this.customKalmanBlockCycles = Math.max(1, round(partial.kalmanBlockCycles));
    }
    if (partial.combCancellationEnabled !== undefined) {
      this.combCancellationEnabled = partial.combCancellationEnabled;
    }
    if (partial.combMinHarmonic !== undefined) {
      this.combMinHarmonic = partial.combMinHarmonic;
    }
    if (partial.combMaxHarmonic !== undefined) {
      this.combMaxHarmonic = partial.combMaxHarmonic;
    }
    if (partial.combMarginSigma !== undefined) {
      this.combMarginSigma = partial.combMarginSigma;
    }
    if (partial.minMatchedFilterNcc !== undefined) {
      this.minMatchedFilterNcc = partial.minMatchedFilterNcc;
    }
    if (partial.innovationGateSigma !== undefined) {
      this.gateSigma = partial.innovationGateSigma;
    }
    if (partial.enableMicroOnsetBeatError !== undefined) {
      this.enableMicroOnsetBeatError = partial.enableMicroOnsetBeatError;
    }

    if (
      partial.minPeakSnrDb !== undefined ||
      partial.minTwoPeakConcentration !== undefined ||
      partial.maxBeatErrorMs !== undefined ||
      partial.peakCorridorMs !== undefined ||
      partial.energyNoiseGateSigma !== undefined
    ) {
      this.pickerParams = resolveTwoPeakPickerConfig({ ...this.pickerParams, ...partial });
    }

    const stage1Changed = this.whitener.updateParams({
      fMinHz: partial.fMinHz,
      fMaxHz: partial.fMaxHz,
      whiteningGamma: partial.whiteningGamma,
    });

    if (bphChanged) {
      const nextBeats = partial.bootstrapBeats ?? this.bootstrapBeats;
      this.initBphGeometry(nextBph, nextBeats);
      if (partial.combMaxHarmonic === undefined) {
        this.combMaxHarmonic = consts.deriveCombMaxHarmonic(this.cyclePeriodMs);
      }
      return this.reset('bph-change');
    }

    if (partial.bootstrapBeats !== undefined && Number.isFinite(partial.bootstrapBeats)) {
      const clampedBeats = clamp(round(partial.bootstrapBeats), consts.STAGE2_MIN_BOOTSTRAP_BEATS, consts.STAGE2_MAX_BOOTSTRAP_BEATS);
      this.bootstrapBeats = clampedBeats;
      this.bootstrapCycles = Math.max(2, Math.ceil(clampedBeats / consts.STAGE2_BEATS_PER_CYCLE));
      this.blockCycles = this.customKalmanBlockCycles ?? this.bootstrapCycles;
      this.pll.bootstrapBeats = this.bootstrapBeats;
      this.pll.bootstrapCycles = this.bootstrapCycles;
    }

    if (stage1Changed) {
      const nextPass2D = this.whitener.getStage1Input().passband2D;
      if (this.frozenWienerEffWeights && (!nextPass2D || nextPass2D.numBins !== this.frozenWienerEffWeights.length)) {
        this.frozenWienerEffWeights = null;
      }
      emitted.push({ type: 'stage1-meta', meta: this.whitener.getMeta() });
    }

    return this.dispatchEvents(emitted);
  }

  /**
   * Ingests an arbitrary-length PCM chunk, slicing internally so large recorded buffers
   * produce identical events to 128-sample live AudioWorklet chunks while keeping memory bounded.
   */
  public pushPcm(samples: ArrayLike<number>): PipelineStreamEvent[] {
    const n = samples.length;
    if (n === 0) return [];

    const emitted: PipelineStreamEvent[] = [];
    const sliceSize = consts.STREAM_PCM_INTERNAL_SLICE_SAMPLES;

    for (let offset = 0; offset < n; offset += sliceSize) {
      const end = Math.min(n, offset + sliceSize);
      let slice: ArrayLike<number>;
      if (samples instanceof Float32Array || samples instanceof Float64Array) {
        slice = samples.subarray(offset, end);
      } else {
        const copy = new Float64Array(end - offset);
        for (let i = 0; i < copy.length; i++) {
          copy[i] = samples[offset + i];
        }
        slice = copy;
      }
      this.whitener.push(slice);
      this.advance(false, emitted);
    }

    if (emitted.length > 0) {
      emitted.unshift({ type: 'stage1-meta', meta: this.whitener.getMeta() });
    }
    return this.dispatchEvents(emitted);
  }

  /**
   * Flushes any buffered warm-up frames and trailing partial block
   * at the end of a finite recorded clip.
   */
  public flush(): PipelineStreamEvent[] {
    const emitted: PipelineStreamEvent[] = [];
    this.whitener.flush();
    this.advance(true, emitted);
    this.finalizeMicroOnFlush(emitted);

    // Always emit final Stage 1 metadata on flush so short/silent clips reflect exact duration
    emitted.unshift({ type: 'stage1-meta', meta: this.whitener.getMeta() });
    return this.dispatchEvents(emitted);
  }

  private dispatchEvents(events: PipelineStreamEvent[]): PipelineStreamEvent[] {
    if (this.listeners.size > 0 && events.length > 0) {
      for (const ev of events) {
        for (const listener of this.listeners) {
          listener(ev);
        }
      }
    }
    return events;
  }

  private syncPllFromKalmanState(state: KalmanState): void {
    this.pll.kalmanState = state;
    this.pll.kalmanBaseTimeSec = state.mean[0][0];
    this.pll.kalmanPeriodSec = state.mean[1][0];
    this.pll.kalmanParityOffsetSec = state.mean[2][0];
    this.pll.driftRateSPerDay = roundTo(
      ((this.nominalBeatIntervalSec - this.pll.kalmanPeriodSec) / this.nominalBeatIntervalSec) * consts.SECONDS_PER_DAY,
      2,
    );
    this.pll.beatErrorMs = roundTo(Math.abs(this.pll.kalmanParityOffsetSec * consts.MS_PER_SEC), 3);
  }

  private makeStage2Folder() {
    const s1Input = this.whitener.getStage1Input();
    const folder = createStage2StreamingFolder(s1Input, {
      sampleRate: this.sampleRate,
      bph: this.bph,
      bootstrapBeats: this.bootstrapBeats,
      combCancellationEnabled: this.combCancellationEnabled,
      combMinHarmonic: this.combMinHarmonic,
      combMaxHarmonic: this.combMaxHarmonic,
      combMarginSigma: this.combMarginSigma,
      ...this.pickerParams,
    });
    const frameStepSec = (s1Input.hopSize ?? this.whitener.hopSize) / this.sampleRate;
    const availDurationSec = (s1Input.totalFrames ?? 0) * frameStepSec;
    const minAvailableCycle = Math.ceil(((s1Input.baseFrameIndex ?? 0) * frameStepSec) / this.cyclePeriodSec);
    const totalCompleteCycles = Math.floor(availDurationSec / this.cyclePeriodSec);
    return { s1Input, folder, availDurationSec, minAvailableCycle, totalCompleteCycles };
  }

  private isCycleRangeReady(cStart: number, cEnd: number, availDurationSec: number): boolean {
    const kCycles = Math.max(1, cEnd - cStart + 1);
    const driftGuardSec = 0.5 * kCycles * this.cyclePeriodSec * (consts.MAX_WATCH_DRIFT_S_PER_DAY / consts.SECONDS_PER_DAY);
    const requiredSec = (cEnd + 1) * this.cyclePeriodSec + consts.DEFAULT_STAGE4_END_GUARD_SEC + driftGuardSec;
    return availDurationSec >= requiredSec;
  }

  private advance(isFlushing: boolean, emitted: PipelineStreamEvent[]): void {
    const { s1Input, folder, availDurationSec, minAvailableCycle, totalCompleteCycles } = this.makeStage2Folder();
    const lastAvailableCycle = totalCompleteCycles - 1;

    if (this.nextCycleCursor < minAvailableCycle) {
      this.nextCycleCursor = minAvailableCycle;
    }

    // Safety guard against runaway iterations
    let safety = 0;
    const maxIters = 2048;

    while (safety++ < maxIters) {
      // Case A: SEARCHING — run Radon acquisition on next bootstrap chunk
      if (!this.hasEpochLock) {
        const cStart = this.nextCycleCursor;
        const cEndTarget = cStart + this.bootstrapCycles - 1;

        if (isFlushing) {
          if (totalCompleteCycles < 1 || cStart > lastAvailableCycle) {
            this.emitTrailingSearchingIfNeeded(lastAvailableCycle, s1Input.durationSec ?? availDurationSec, emitted);
            break;
          }
          const cEnd = Math.min(lastAvailableCycle, cEndTarget);
          // Avoid tiny 1-cycle re-searches after earlier misses unless the entire clip is 1 cycle
          if (cEnd - cStart + 1 < 2 && this.radonCandidateAttempts > 0) {
            this.emitTrailingSearchingIfNeeded(lastAvailableCycle, s1Input.durationSec ?? availDurationSec, emitted);
            this.nextCycleCursor = lastAvailableCycle + 1;
            break;
          }
          this.evaluateRadonSearchChunk(cStart, cEnd, true, lastAvailableCycle, availDurationSec, folder, emitted);
          continue;
        }

        if (!this.isCycleRangeReady(cStart, cEndTarget, availDurationSec)) {
          break;
        }
        this.evaluateRadonSearchChunk(cStart, cEndTarget, false, lastAvailableCycle, availDurationSec, folder, emitted);
        continue;
      }

      // Case B: LOCKED — fold next M-beat block and update 3-state Kalman/PLL
      const cStart = this.nextCycleCursor;
      const cEndTarget = cStart + this.blockCycles - 1;

      if (isFlushing) {
        if (cStart > lastAvailableCycle) {
          break;
        }
        const cEnd = Math.min(lastAvailableCycle, cEndTarget);
        const kCycles = cEnd - cStart + 1;
        const isPartialFlush = kCycles < Math.ceil(this.blockCycles * 0.5);
        this.processLockedBlock(cStart, cEnd, isPartialFlush, minAvailableCycle, s1Input.durationSec ?? availDurationSec, folder, emitted);
        continue;
      }

      if (!this.isCycleRangeReady(cStart, cEndTarget, availDurationSec)) {
        break;
      }

      this.processLockedBlock(cStart, cEndTarget, false, minAvailableCycle, availDurationSec, folder, emitted);
    }

    // Emit visual-only 0x unfolded per-cycle matched-filter beats for every completed 2*T0 cycle
    this.advanceUnfoldedCycles(
      isFlushing,
      minAvailableCycle,
      lastAvailableCycle,
      s1Input.durationSec ?? availDurationSec,
      availDurationSec,
      folder,
      emitted,
    );
  }

  private advanceUnfoldedCycles(
    isFlushing: boolean,
    minAvailableCycle: number,
    lastAvailableCycle: number,
    totalDurationSec: number,
    availDurationSec: number,
    folder: ReturnType<typeof createStage2StreamingFolder>,
    emitted: PipelineStreamEvent[],
  ): void {
    if (this.nextUnfoldedCycle < minAvailableCycle) {
      this.nextUnfoldedCycle = minAvailableCycle;
    }

    while (this.nextUnfoldedCycle <= lastAvailableCycle) {
      const cyc = this.nextUnfoldedCycle;
      if (!isFlushing && availDurationSec < (cyc + 1) * this.cyclePeriodSec + consts.DEFAULT_STAGE4_END_GUARD_SEC) {
        break;
      }
      this.emitUnfoldedCycle(cyc, folder, isFlushing ? totalDurationSec : availDurationSec, emitted);
      this.nextUnfoldedCycle = cyc + 1;
    }
  }

  private emitUnfoldedCycle(
    cyc: number,
    folder: ReturnType<typeof createStage2StreamingFolder>,
    maxAvailSec: number,
    emitted: PipelineStreamEvent[],
  ): void {
    const templates = this.activeTemplates;
    const canDetect = this.hasEpochLock && this.pll.lockState === 'locked' && templates !== null && templates.evenTemplate.length > 0;
    if (!canDetect) return;

    const rawProfile = folder.extractUnfoldedCycleProfile(cyc, {
      combHarmonics: this.latestCombHarmonics,
      numCycleBins: this.numCycleBins,
    });

    const cycleStartSec = cyc * this.cyclePeriodSec;
    const cycleCenterSec = cycleStartSec + 0.5 * this.cyclePeriodSec;
    const beats: StreamedUnfoldedBeat[] = [];

    const actCycleSec = consts.STAGE2_BEATS_PER_CYCLE * this.pll.kalmanPeriodSec;

    // Independently pick the Even and Odd watch cycles whose predicted arrival lies inside THIS
    // nominal cycle [cycleStartSec, cycleStartSec + 2*T0). Once cumulative drift wraps Even into
    // the second half [T0, 2*T0), the Odd beat living in [0, T0) belongs to (evenWatchCycleIdx - 1),
    // not evenWatchCycleIdx (whose Odd beat lies past maxBeatTimeSec in the next nominal cycle).
    const evenDeltaCycles = round((cycleCenterSec - this.pll.kalmanBaseTimeSec) / Math.max(consts.EPS_TIME_SEC, actCycleSec));
    const evenWatchCycleIdx = this.kalmanWatchCycleIdx + evenDeltaCycles;
    const predEvenSec = this.pll.kalmanBaseTimeSec + evenDeltaCycles * actCycleSec;

    const oddBaseSec = this.pll.kalmanBaseTimeSec + this.pll.kalmanPeriodSec + this.pll.kalmanParityOffsetSec;
    const oddDeltaCycles = round((cycleCenterSec - oddBaseSec) / Math.max(consts.EPS_TIME_SEC, actCycleSec));
    const oddWatchCycleIdx = this.kalmanWatchCycleIdx + oddDeltaCycles;
    const predOddSec = oddBaseSec + oddDeltaCycles * actCycleSec;

    const minBeatTimeSec = consts.DEFAULT_STAGE4_MIN_BEAT_TIME_SEC;
    const maxBeatTimeSec = maxAvailSec - consts.DEFAULT_STAGE4_END_GUARD_SEC;
    const searchRadiusSec = consts.STAGE4_UNFOLDED_SEARCH_RADIUS_MS / consts.MS_PER_SEC;
    const searchCorridorBins = Math.max(consts.STAGE4_MIN_CORRIDOR_BINS, Math.ceil(searchRadiusSec / this.binStepSec));
    const visualPredStdSec = searchRadiusSec / Math.max(1, this.gateSigma);

    const slots = [
      {
        parity: 'even' as const,
        gridIndex: consts.STAGE2_BEATS_PER_CYCLE * evenWatchCycleIdx,
        predSec: predEvenSec,
        template: templates.evenTemplate,
      },
      {
        parity: 'odd' as const,
        gridIndex: consts.STAGE2_BEATS_PER_CYCLE * oddWatchCycleIdx + 1,
        predSec: predOddSec,
        template: templates.oddTemplate,
      },
    ];

    for (const slot of slots) {
      if (slot.predSec < minBeatTimeSec || slot.predSec > maxBeatTimeSec) continue;
      const meas = measureBeatInFoldedProfile({
        activeProf: rawProfile,
        profMed: 0,
        cycleStartSec,
        activeBinStepSec: this.binStepSec,
        predictedArrivalSec: slot.predSec,
        template: slot.template,
        activeOffsetBins: templates.offsetBins,
        predStdSec: visualPredStdSec,
        gateSigma: this.gateSigma,
        maxCorridorBins: Math.min(this.maxCorridorBins, searchCorridorBins),
      });

      const withinRadius = Math.abs(meas.arrivalSec - slot.predSec) <= searchRadiusSec;
      if (withinRadius && meas.ncc >= consts.STAGE4_UNFOLDED_MIN_NCC) {
        beats.push({
          cycleIndex: cyc,
          segmentId: this.currentSegmentId,
          gridIndex: slot.gridIndex,
          parity: slot.parity,
          nominalArrivalSec: meas.arrivalSec,
          amplitude: meas.amplitude,
          ncc: roundTo(meas.ncc, 4),
        });
      }
    }

    if (beats.length > 0) {
      emitted.push({ type: 'unfolded-cycle', cycle: { cycleIndex: cyc, beats } });
    }
  }

  private evaluateRadonSearchChunk(
    cStart: number,
    cEnd: number,
    isFlushing: boolean,
    lastAvailableCycle: number,
    availDurationSec: number,
    folder: ReturnType<typeof createStage2StreamingFolder>,
    emitted: PipelineStreamEvent[],
  ): void {
    this.radonCandidateAttempts++;
    this.pll.radonBootstrapCount++;
    const boot = folder.executeRadonOnCycleChunk(cStart, cEnd);

    if (boot.chunkHasEpochLock) {
      this.commitRadonCandidate(cStart, cEnd, boot, folder, availDurationSec, emitted);
      return;
    }

    // No candidate found in this chunk: emit searching Stage 2 profile & step forward by 50% overlap
    emitted.push({
      type: 'stage2-fold',
      fold: this.buildStage2FoldEventFromRadon(boot, isFlushing && cEnd - cStart + 1 < Math.ceil(this.bootstrapCycles * 0.5)),
    });

    const stepCycles = Math.max(1, this.bootstrapCycles >> 1);
    const searchEndCycle = isFlushing && cEnd === lastAvailableCycle ? cEnd : Math.min(cEnd, cStart + stepCycles - 1);
    this.emitSearchingBlock(cStart, searchEndCycle, Math.min(availDurationSec, (searchEndCycle + 1) * this.cyclePeriodSec), emitted);
    this.nextCycleCursor = isFlushing && cEnd === lastAvailableCycle ? lastAvailableCycle + 1 : cStart + stepCycles;
  }

  private commitRadonCandidate(
    cStart: number,
    cEnd: number,
    boot: Stage2RadonChunkEvaluation,
    folder: ReturnType<typeof createStage2StreamingFolder>,
    availDurationSec: number,
    emitted: PipelineStreamEvent[],
  ): void {
    // Fill any unemitted searching prefix (e.g., if sliding compaction advanced nextCycleCursor)
    if (cStart > this.lastTimelineEndCycle + 1) {
      const gapStart = this.lastTimelineEndCycle + 1;
      const gapEnd = cStart - 1;
      this.emitSearchingBlock(gapStart, gapEnd, Math.min(availDurationSec, cStart * this.cyclePeriodSec), emitted);
    }

    const bootFoldInput = folder.toBootstrapFoldInput(boot);
    const boot1DTemplates = extractTemplatesDirectlyFromStage2Fold(bootFoldInput);
    const bootBeatPeriodSec = boot1DTemplates.templateBootBeatPeriodSec;
    const bootCycleMs = consts.STAGE2_BEATS_PER_CYCLE * bootBeatPeriodSec * consts.MS_PER_SEC;

    // Learn & freeze exact MMSE Wiener weights on Block 0 (same centerCycle as Radon boot)
    // and re-slice frozen 2D-Wiener templates so every locked 1x block sees a strictly constant
    // linear spectral filter (preventing frequency-weight drift from biasing Stage 5 OLS rate).
    let rawTemplates = boot1DTemplates;
    this.frozenWienerEffWeights = null;
    const bootFold2D = folder.foldCycleWindow2D({
      startCycle: cStart,
      endCycle: cEnd,
      centerCycle: 0.5 * (cStart + cEnd),
      beatPeriodSec: bootBeatPeriodSec,
      numCycleBins: this.numCycleBins,
    });
    if (bootFold2D.used2D && bootFold2D.binProfiles.length > 0) {
      const { effWeights } = computeWatchCaseWienerWeights(
        bootFold2D.binProfiles,
        boot.chunkEvenBinFloat,
        boot.chunkOddBinFloat,
        bootCycleMs,
      );
      this.frozenWienerEffWeights = effWeights;
      const wienerProf = collapse2DWithWeights(bootFold2D.binProfiles, effWeights);
      const { med: wMed } = computeMedianAndMadSigma(wienerProf);
      const master2D = Float64Array.from(wienerProf, (v) => Math.max(0, v - wMed));
      rawTemplates = extractTemplatesDirectlyFromStage2Fold({
        ...bootFoldInput,
        masterFoldedProfile: master2D,
      });
    }

    this.activeTemplates = {
      ...rawTemplates,
      evenTemplate: toZeroMeanUnitTemplate(rawTemplates.evenTemplate),
      oddTemplate: toZeroMeanUnitTemplate(rawTemplates.oddTemplate),
    };

    if (this.hasEmittedAnyLockedBeat) {
      this.currentSegmentId++;
    }
    this.segmentMicro = {
      segmentId: this.currentSegmentId,
      blocks: [],
      completedPasses: [],
      activeTailPass: null,
    };

    if (this.initialCandidateEndCycle < 0) {
      this.initialCandidateEndCycle = cEnd;
    }

    this.kfState = new State({
      mean: [
        [this.activeTemplates.templatePhaseAtOriginSec],
        [this.activeTemplates.templateBootBeatPeriodSec],
        [this.activeTemplates.templateParityShiftSec],
      ],
      covariance: makeInitialKalmanCovariance(this.initPeriodStdSec),
      index: this.blockCounter,
    });
    this.syncPllFromKalmanState(this.kfState);
    this.pll.refCycle = cStart;
    this.pll.hasGlobalEpochLock = true;
    this.pll.hasFrozenTemplate = this.activeTemplates.evenTemplate.length > 0;
    this.pll.consecutiveMissBlocks = 0;
    this.pll.segmentLockedBlocks = 0;

    this.hasEpochLock = true;
    this.latestCombHarmonics = [...boot.chunkCancelledHarmonics];
    this.hasFirstLockedStepInSegment = false;
    this.kalmanWatchCycleIdx = cStart;

    // Emit the Radon bootstrap Stage 2 event immediately
    emitted.push({
      type: 'stage2-fold',
      fold: this.buildStage2FoldEventFromRadon(boot, false),
    });

    // Position cursor on the newly acquired chunk so Case B evaluates and emits its first Even/Odd pair
    this.nextCycleCursor = cStart;
  }

  private processLockedBlock(
    cStart: number,
    cEnd: number,
    isPartialFlush: boolean,
    minAvailableCycle: number,
    maxAvailSec: number,
    folder: ReturnType<typeof createStage2StreamingFolder>,
    emitted: PipelineStreamEvent[],
  ): void {
    const templates = this.activeTemplates;
    if (!templates) {
      this.hasEpochLock = false;
      return;
    }

    const bIdx = this.blockCounter++;
    const kCycles = Math.max(1, cEnd - cStart + 1);
    const cMid = 0.5 * (cStart + cEnd);
    // Use an integer anchorCycle so centerTimeBase = anchorCycle * cyclePeriodSec is always an even
    // multiple of T0, avoiding half-cycle parity shifts and cumulative drift lock-loss over long runs.
    const anchorCycle = round(cMid);
    const cycleStartSec = anchorCycle * this.cyclePeriodSec;

    const actCycleSec = consts.STAGE2_BEATS_PER_CYCLE * this.pll.kalmanPeriodSec;
    const rawDeltaCycles = round((cycleStartSec - this.pll.kalmanBaseTimeSec) / Math.max(consts.EPS_TIME_SEC, actCycleSec));
    const deltaCycles = this.hasFirstLockedStepInSegment ? rawDeltaCycles : Math.max(0, rawDeltaCycles);
    const deltaBeats = consts.STAGE2_BEATS_PER_CYCLE * deltaCycles;

    if (deltaBeats > 0) {
      this.kfState = this.beatKalmanFilter.predict({ previousCorrected: this.kfState, deltaBeats });
      this.syncPllFromKalmanState(this.kfState);
      this.kalmanWatchCycleIdx += deltaCycles;
      this.pll.refCycle = anchorCycle;
    }
    this.hasFirstLockedStepInSegment = true;

    const blockFoldPeriodSec = this.pll.kalmanPeriodSec;
    const blockBinStepSec = (consts.STAGE2_BEATS_PER_CYCLE * blockFoldPeriodSec) / this.numCycleBins;

    this.pll.stage2ClosedLoopFoldCount++;
    let foldRes = folder.foldCycleWindow2D(
      {
        startCycle: cStart,
        endCycle: cEnd,
        centerCycle: anchorCycle,
        beatPeriodSec: blockFoldPeriodSec,
        numCycleBins: this.numCycleBins,
      },
      { frozenEffWeights: this.frozenWienerEffWeights },
    );

    // If Stage 1 passband bin count changed mid-stream (`updateConfig`), seamlessly re-learn
    // frozen Wiener weights on the first full 2D block under the new passband without dropping lock.
    if (
      foldRes.used2D &&
      foldRes.binProfiles.length > 0 &&
      (!this.frozenWienerEffWeights || this.frozenWienerEffWeights.length !== foldRes.binProfiles.length)
    ) {
      const oddPriorInit = State.matMul({ state: this.kfState, matrix: H_ODD_PROJ });
      const predEvenBin = wrapMod((this.kfState.mean[0][0] - cycleStartSec) / blockBinStepSec, this.numCycleBins);
      const predOddBin = wrapMod((oddPriorInit.mean[0][0] - cycleStartSec) / blockBinStepSec, this.numCycleBins);
      const { effWeights } = computeWatchCaseWienerWeights(
        foldRes.binProfiles,
        predEvenBin,
        predOddBin,
        consts.STAGE2_BEATS_PER_CYCLE * blockFoldPeriodSec * consts.MS_PER_SEC,
      );
      this.frozenWienerEffWeights = effWeights;
      const profile = collapse2DWithWeights(foldRes.binProfiles, effWeights);
      const { med: wMed, sigma: wSigma } = computeMedianAndMadSigma(profile);
      foldRes = { ...foldRes, profile, profMed: wMed, profSigma: wSigma, wienerWeights: effWeights };
    }

    // Propagate all confirmed harmonics (both pre-fold stationary and post-fold drifting) so 0x
    // single-cycle extraction cancels them at each cycle's exact instantaneous phase and height.
    this.latestCombHarmonics = [...foldRes.cancelledHarmonics];
    const foldedProf = foldRes.profile;
    const profMed = foldRes.profMed;
    const rBlock = this.singleBeatMeasVar / kCycles;

    const minBeatTimeSec = consts.DEFAULT_STAGE4_MIN_BEAT_TIME_SEC;
    const maxBeatTimeSec = maxAvailSec - consts.DEFAULT_STAGE4_END_GUARD_SEC;

    const oddPrior = State.matMul({ state: this.kfState, matrix: H_ODD_PROJ });
    const paritySlots = [
      {
        parity: 'even' as const,
        gridOffset: 0,
        template: templates.evenTemplate,
        predSec: this.kfState.mean[0][0],
        predVar: this.kfState.covariance[0][0],
      },
      {
        parity: 'odd' as const,
        gridOffset: 1,
        template: templates.oddTemplate,
        predSec: oddPrior.mean[0][0],
        predVar: oddPrior.covariance[0][0],
      },
    ].map((slot) => {
      const inBounds = slot.predSec >= minBeatTimeSec && slot.predSec <= maxBeatTimeSec;
      const meas = measureBeatInFoldedProfile({
        activeProf: foldedProf,
        profMed,
        cycleStartSec,
        activeBinStepSec: blockBinStepSec,
        predictedArrivalSec: slot.predSec,
        template: slot.template,
        activeOffsetBins: templates.offsetBins,
        predStdSec: Math.sqrt(slot.predVar + rBlock),
        gateSigma: this.gateSigma,
        maxCorridorBins: this.maxCorridorBins,
      });
      const crestSigma = meas.amplitude / Math.max(consts.EPS_NOISE_FLOOR, foldRes.profSigma);
      const detected =
        this.hasEpochLock && inBounds && meas.ncc >= this.minMatchedFilterNcc && crestSigma >= consts.STAGE4_LOCKED_MIN_CREST_SIGMA;
      return { ...slot, inBounds, meas, detected, valid: false };
    });

    const [evenSlot, oddSlot] = paritySlots;

    for (const slot of paritySlots) {
      if (!slot.detected) continue;
      const proj = slot.parity === 'odd' ? State.matMul({ state: this.kfState, matrix: H_ODD_PROJ }) : this.kfState;
      const innovStdSec = Math.sqrt(proj.covariance[0][0] + rBlock);

      if (Math.abs(slot.meas.arrivalSec - proj.mean[0][0]) <= this.gateSigma * innovStdSec) {
        this.kfState = this.beatKalmanFilter.correct({
          predicted: this.kfState,
          observation: [slot.meas.arrivalSec],
          parity: slot.parity,
          rMeas: rBlock,
        });
        slot.valid = true;
      }
    }

    if (evenSlot.valid || oddSlot.valid) {
      this.syncPllFromKalmanState(this.kfState);
    }

    const epochLocked =
      this.hasEpochLock &&
      (evenSlot.inBounds ? evenSlot.valid : true) &&
      (oddSlot.inBounds ? oddSlot.valid : true) &&
      (evenSlot.inBounds || oddSlot.inBounds);
    const anyBeatLockedInBlock = this.hasEpochLock && ((evenSlot.inBounds && evenSlot.valid) || (oddSlot.inBounds && oddSlot.valid));
    const missLimitBlocks = this.blockCycles < 3 ? 3 : 2;

    const blockStartSec = cStart * this.cyclePeriodSec;
    const blockEndSec = Math.min(maxAvailSec, (cEnd + 1) * this.cyclePeriodSec);

    if (epochLocked || (this.pll.lockState === 'locked' && this.pll.consecutiveMissBlocks === 0 && anyBeatLockedInBlock)) {
      this.pll.consecutiveMissBlocks = epochLocked ? 0 : this.pll.consecutiveMissBlocks + 1;
      this.pll.segmentLockedBlocks++;
      this.pll.lockState = 'locked';
      this.pll.hasFrozenTemplate = templates.evenTemplate.length > 0;
      if (cEnd > this.initialCandidateEndCycle) {
        this.kalmanAlignedRowsCount++;
      }

      const emittedBeats: StreamedMacroBeat[] = paritySlots
        .filter((slot) => slot.inBounds && slot.valid)
        .map((slot) => ({
          blockIdx: bIdx,
          cStart,
          cEnd,
          kalmanPeriodSec: this.pll.kalmanPeriodSec,
          segmentId: this.currentSegmentId,
          gridIndex: consts.STAGE2_BEATS_PER_CYCLE * this.kalmanWatchCycleIdx + slot.gridOffset,
          parity: slot.parity,
          nominalArrivalSec: slot.meas.arrivalSec,
          amplitude: slot.meas.amplitude,
          ncc: roundTo(slot.meas.ncc, 4),
        }));

      if (emittedBeats.length > 0) {
        this.hasEmittedAnyLockedBeat = true;
      }

      // Emit live Stage 2 folded waveform for this M-beat Kalman-aligned block
      emitted.push({
        type: 'stage2-fold',
        fold: this.buildStage2FoldEventFromLockedBlock(cStart, cEnd, kCycles, blockFoldPeriodSec, foldRes, isPartialFlush),
      });

      this.lastTimelineEndCycle = Math.max(this.lastTimelineEndCycle, cEnd);
      emitted.push({
        type: 'stage4-block',
        block: {
          blockIdx: bIdx,
          cStart,
          cEnd,
          startTimeSec: roundTo(blockStartSec, 4),
          endTimeSec: roundTo(blockEndSec, 4),
          state: 'locked',
          beats: emittedBeats,
          pllState: { ...this.pll },
          stage2ClosedLoopFoldCount: this.pll.stage2ClosedLoopFoldCount,
          kalmanAlignedRowsCount: this.kalmanAlignedRowsCount,
          isPartialFlush,
        },
      });

      this.nextCycleCursor = cEnd + 1;

      // Advance the 0x unfolded cursor past the newly acquired initial block without backfilling
      // so 0x beats only emit forward at the live edge and remain strictly chunk-size invariant.
      if (this.pll.segmentLockedBlocks === 1 && this.nextUnfoldedCycle <= cEnd) {
        this.nextUnfoldedCycle = cEnd + 1;
      }

      if (this.enableMicroOnsetBeatError && emittedBeats.length > 0 && this.segmentMicro) {
        this.segmentMicro.blocks.push({
          blockIdx: bIdx,
          cStart,
          cEnd,
          kalmanPeriodSec: this.pll.kalmanPeriodSec,
          beats: emittedBeats,
        });
        this.evaluateActiveSegmentMicro(false, minAvailableCycle, folder, emitted);
      }
      return;
    }

    // Missed block
    this.pll.consecutiveMissBlocks++;

    this.lastTimelineEndCycle = Math.max(this.lastTimelineEndCycle, cEnd);
    emitted.push({
      type: 'stage4-block',
      block: {
        blockIdx: bIdx,
        cStart,
        cEnd,
        startTimeSec: roundTo(blockStartSec, 4),
        endTimeSec: roundTo(blockEndSec, 4),
        state: 'searching',
        beats: [],
        pllState: { ...this.pll },
        stage2ClosedLoopFoldCount: this.pll.stage2ClosedLoopFoldCount,
        kalmanAlignedRowsCount: this.kalmanAlignedRowsCount,
        isPartialFlush,
      },
    });
    this.nextCycleCursor = cEnd + 1;

    if (this.pll.consecutiveMissBlocks >= missLimitBlocks) {
      this.pll.consecutiveMissBlocks = 0;
      this.pll.segmentLockedBlocks = 0;
      this.pll.lockState = 'searching';
      this.hasEpochLock = false;
      this.frozenWienerEffWeights = null;
      this.pll.hasGlobalEpochLock = false;
    }
  }

  private evaluateActiveSegmentMicro(
    isFlushing: boolean,
    minAvailableCycle: number,
    folder: ReturnType<typeof createStage2StreamingFolder>,
    emitted: PipelineStreamEvent[],
  ): void {
    const seg = this.segmentMicro;
    if (!seg || seg.blocks.length === 0) return;

    const superStep = consts.STAGE4_MICRO_SUPERFOLD_BLOCKS;
    const passIndex = seg.completedPasses.length;
    const winBlocks = seg.blocks.slice(0, superStep);
    if (winBlocks.length === 0) return;

    const wStart = winBlocks[0].cStart;
    const wEnd = winBlocks[winBlocks.length - 1].cEnd;
    if (wStart < minAvailableCycle) return;

    const winCycleCount = wEnd - wStart + 1;
    const isFullPass = winBlocks.length >= superStep;
    const minTailCycles = Math.max(1, Math.ceil(superStep * this.blockCycles * consts.STAGE4_MICRO_MIN_PARTIAL_BLOCK_RATIO));

    // Skip short noisy trailing partial tails when at least one full 3x super-fold already completed
    if (passIndex > 0 && !isFullPass && winCycleCount < minTailCycles) {
      return;
    }

    const winBeats = winBlocks.flatMap((b) => b.beats);
    const winEvens = winBeats.filter((b) => b.parity === 'even');
    const winOdds = winBeats.filter((b) => b.parity === 'odd');
    if (winEvens.length === 0 || winOdds.length === 0) return;

    const wCenter = round(0.5 * (wStart + wEnd));
    const winBeatPeriodSec = winBlocks[winBlocks.length - 1].kalmanPeriodSec;
    const winCycleSec = consts.STAGE2_BEATS_PER_CYCLE * winBeatPeriodSec;
    const winCycleMs = winCycleSec * consts.MS_PER_SEC;
    const winBinStepSec = winCycleSec / this.numCycleBins;
    const winBinMs = winCycleMs / this.numCycleBins;

    const projectToWindowBin = (beat: StreamedMacroBeat): number =>
      wrapMod(beat.nominalArrivalSec - wCenter * this.cyclePeriodSec, winCycleSec) / winBinStepSec;

    const evenMacroBin = computeCircularMedianBin(winEvens.map(projectToWindowBin), this.numCycleBins);
    const oddMacroBin = computeCircularMedianBin(winOdds.map(projectToWindowBin), this.numCycleBins);

    const superFold = folder.foldCycleWindow({
      startCycle: wStart,
      endCycle: wEnd,
      centerCycle: wCenter,
      beatPeriodSec: winBeatPeriodSec,
      numCycleBins: this.numCycleBins,
    });

    const onset = pickMicroCrossParityOnsets(
      superFold.profile,
      evenMacroBin,
      oddMacroBin,
      winCycleMs,
      winBeatPeriodSec * consts.MS_PER_SEC,
    );
    if (!onset.valid) return;

    const deltaEvenSec = circularBinDistance(onset.evenOnsetBin, evenMacroBin, this.numCycleBins) * winBinStepSec;
    const deltaOddSec = circularBinDistance(onset.oddOnsetBin, oddMacroBin, this.numCycleBins) * winBinStepSec;
    const highConfidence = onset.xcorrSimilarity >= consts.STAGE4_MICRO_MIN_XCORR_SIMILARITY;
    const passParityBins = circularBinDistance(onset.oddOnsetBin, onset.evenOnsetBin + 0.5 * this.numCycleBins, this.numCycleBins);
    const passBeatErrorMs = roundTo(Math.abs(passParityBins) * winBinMs, 3);

    const snapshot: MicroOnsetFoldSnapshot = {
      segmentId: seg.segmentId,
      startCycle: wStart,
      endCycle: wEnd,
      cycleCount: winCycleCount,
      cyclePeriodMs: roundTo(winCycleMs, 3),
      beatPeriodMs: roundTo(winBeatPeriodSec * consts.MS_PER_SEC, 4),
      profile: Float64Array.from(superFold.profile, (v) => Math.max(0, v - onset.bgMed)),
      baselineSigma: roundTo(onset.bgSigma, 6),
      evenMacroPhaseMs: roundTo(evenMacroBin * winBinMs, 3),
      oddMacroPhaseMs: roundTo(oddMacroBin * winBinMs, 3),
      evenOnsetPhaseMs: roundTo(onset.evenOnsetBin * winBinMs, 3),
      oddOnsetPhaseMs: roundTo(onset.oddOnsetBin * winBinMs, 3),
      evenBurstSpanMs: roundTo(onset.evenSpanMs, 2),
      oddBurstSpanMs: roundTo(onset.oddSpanMs, 2),
      xcorrSimilarity: roundTo(onset.xcorrSimilarity, 4),
      beatErrorMs: passBeatErrorMs,
      highConfidence,
    };

    const passShift: MicroPassShift = {
      deltaEvenSec,
      deltaOddSec,
      evenSpanMs: onset.evenSpanMs,
      oddSpanMs: onset.oddSpanMs,
      xcorrSimilarity: onset.xcorrSimilarity,
      highConfidence,
    };

    if (isFullPass) {
      seg.completedPasses.push(passShift);
      seg.activeTailPass = null;
      // Drop blocks consumed by the finalized 3x pass to keep O(1) memory across hours
      seg.blocks.splice(0, superStep);
    } else {
      seg.activeTailPass = passShift;
    }

    const allPasses = seg.activeTailPass ? [...seg.completedPasses, seg.activeTailPass] : seg.completedPasses;
    const highConfPasses = allPasses.filter((p) => p.highConfidence);
    const chosenPasses = highConfPasses.length > 0 ? highConfPasses : allPasses;

    const segDeltaEvenSec = computeArrayMedian(Float64Array.from(chosenPasses, (p) => p.deltaEvenSec));
    const segDeltaOddSec = computeArrayMedian(Float64Array.from(chosenPasses, (p) => p.deltaOddSec));

    const microEvent: Stage4MicroEvent = {
      segmentId: seg.segmentId,
      passIndex,
      isFinal: isFullPass || isFlushing,
      snapshot,
      segmentShift: {
        deltaEvenSec: segDeltaEvenSec,
        deltaOddSec: segDeltaOddSec,
      },
      segmentSummary: {
        highConfidence: highConfPasses.length > 0,
        xcorrSimilarity: roundTo(computeArrayMedian(Float64Array.from(chosenPasses, (p) => p.xcorrSimilarity)), 4),
        evenBurstSpanMs: roundTo(computeArrayMedian(Float64Array.from(chosenPasses, (p) => p.evenSpanMs)), 2),
        oddBurstSpanMs: roundTo(computeArrayMedian(Float64Array.from(chosenPasses, (p) => p.oddSpanMs)), 2),
      },
    };

    emitted.push({ type: 'stage4-micro', micro: microEvent });
  }

  private finalizeMicroOnFlush(emitted: PipelineStreamEvent[]): void {
    if (!this.enableMicroOnsetBeatError || !this.segmentMicro || this.segmentMicro.blocks.length === 0) return;
    const { folder, minAvailableCycle } = this.makeStage2Folder();
    this.evaluateActiveSegmentMicro(true, minAvailableCycle, folder, emitted);
  }

  private emitSearchingBlock(cStart: number, cEnd: number, endTimeSec: number, emitted: PipelineStreamEvent[]): void {
    if (cEnd < cStart) return;
    const bIdx = this.blockCounter++;
    this.lastTimelineEndCycle = Math.max(this.lastTimelineEndCycle, cEnd);
    emitted.push({
      type: 'stage4-block',
      block: {
        blockIdx: bIdx,
        cStart,
        cEnd,
        startTimeSec: roundTo(cStart * this.cyclePeriodSec, 4),
        endTimeSec: roundTo(Math.max(cStart * this.cyclePeriodSec, endTimeSec), 4),
        state: 'searching',
        beats: [],
        pllState: { ...this.pll },
        stage2ClosedLoopFoldCount: this.pll.stage2ClosedLoopFoldCount,
        kalmanAlignedRowsCount: this.kalmanAlignedRowsCount,
        isPartialFlush: false,
      },
    });
  }

  private emitTrailingSearchingIfNeeded(lastAvailableCycle: number, totalDurationSec: number, emitted: PipelineStreamEvent[]): void {
    const startCycle = Math.max(0, this.lastTimelineEndCycle + 1);
    const startSec = startCycle * this.cyclePeriodSec;
    if (totalDurationSec <= startSec + consts.EPS_TIME_SEC && this.blockCounter > 0) return;
    const endCycle = Math.max(startCycle, lastAvailableCycle);
    this.emitSearchingBlock(startCycle, endCycle, totalDurationSec, emitted);
  }

  private buildStage2FoldEventFromRadon(boot: Stage2RadonChunkEvaluation, isPartialFlush: boolean): Stage2FoldEvent {
    const foldedCycles = Math.max(1, boot.endCycle - boot.startCycle + 1);
    const durationSec = this.whitener.durationSec;
    const numBeatsTotal = Math.max(1, Math.floor(durationSec / this.nominalBeatIntervalSec));
    const effectiveFoldBeats = Math.max(1, Math.min(numBeatsTotal, foldedCycles * consts.STAGE2_BEATS_PER_CYCLE));
    return {
      bph: this.bph,
      durationSec,
      tickPeriodMs: this.tickPeriodMs,
      cyclePeriodMs: this.cyclePeriodMs,
      bootstrapBeats: this.bootstrapBeats,
      bootstrapCycles: this.bootstrapCycles,
      candidateStartCycle: boot.startCycle,
      candidateEndCycle: boot.endCycle,
      radonCandidateAttempts: this.radonCandidateAttempts,
      numBeatsTotal,
      masterFoldedProfile: Float64Array.from(boot.chunkMasterProfile),
      masterBaselineFloor: roundTo(boot.chunkMasterSigma, 6),
      lockedPhaseMs: boot.chunkLockedPhaseMs,
      secondaryLockedPhaseMs: boot.chunkSecondaryLockedPhaseMs,
      foldedBeatErrorMs: boot.chunkFoldedBeatErrorMs,
      coherentSnrGainDb: roundTo(10 * Math.log10(effectiveFoldBeats), 2),
      foldedPeakSnrDb: boot.chunkFoldedPeakSnrDb,
      twoPeakConcentration: boot.chunkTwoPeakConcentration,
      peakCorridorMs: this.pickerParams.peakCorridorMs,
      combCancellationEnabled: this.combCancellationEnabled,
      combMaxHarmonic: this.combMaxHarmonic,
      cancelledCombHarmonics: boot.chunkCancelledHarmonics,
      combSuppressionDb: boot.chunkCombSuppressionDb,
      hasGlobalEpochLock: boot.chunkHasEpochLock,
      radonRateSPerDay: boot.chunkRadonRateSPerDay,
      isLiveBlockFold: false,
      isPartialFlush,
    };
  }

  private buildStage2FoldEventFromLockedBlock(
    cStart: number,
    cEnd: number,
    kCycles: number,
    blockBeatPeriodSec: number,
    foldRes: {
      profile: Float64Array;
      profMed: number;
      profSigma: number;
      cancelledHarmonics: number[];
      combSuppressionDb: number;
    },
    isPartialFlush: boolean,
  ): Stage2FoldEvent {
    const profile = foldRes.profile.map((v) => Math.max(0, v - foldRes.profMed));
    const sigma = Math.max(consts.EPS_NOISE_FLOOR, foldRes.profSigma);
    const actCycleMs = consts.STAGE2_BEATS_PER_CYCLE * blockBeatPeriodSec * consts.MS_PER_SEC;
    const evalRes = evaluateTwoPeakConcentration(profile, 0, sigma, actCycleMs, {
      ...this.pickerParams,
      expectedBeatPeriodMs: blockBeatPeriodSec * consts.MS_PER_SEC,
    });
    const durationSec = this.whitener.durationSec;
    const numBeatsTotal = Math.max(1, Math.floor(durationSec / this.nominalBeatIntervalSec));
    const effectiveFoldBeats = Math.max(1, Math.min(numBeatsTotal, kCycles * consts.STAGE2_BEATS_PER_CYCLE));

    return {
      bph: this.bph,
      durationSec,
      tickPeriodMs: this.tickPeriodMs,
      cyclePeriodMs: this.cyclePeriodMs,
      bootstrapBeats: this.bootstrapBeats,
      bootstrapCycles: this.bootstrapCycles,
      candidateStartCycle: cStart,
      candidateEndCycle: cEnd,
      radonCandidateAttempts: this.radonCandidateAttempts,
      numBeatsTotal,
      masterFoldedProfile: profile,
      masterBaselineFloor: roundTo(sigma, 6),
      lockedPhaseMs: evalRes.primaryPhaseMs,
      secondaryLockedPhaseMs: evalRes.secondaryPhaseMs,
      foldedBeatErrorMs: evalRes.beatErrorMs,
      coherentSnrGainDb: roundTo(10 * Math.log10(effectiveFoldBeats), 2),
      foldedPeakSnrDb: evalRes.primarySnrDb,
      twoPeakConcentration: evalRes.twoPeakConcentration,
      peakCorridorMs: this.pickerParams.peakCorridorMs,
      combCancellationEnabled: this.combCancellationEnabled,
      combMaxHarmonic: this.combMaxHarmonic,
      cancelledCombHarmonics: foldRes.cancelledHarmonics,
      combSuppressionDb: foldRes.combSuppressionDb,
      hasGlobalEpochLock: true,
      radonRateSPerDay: this.pll.driftRateSPerDay,
      isLiveBlockFold: true,
      isPartialFlush,
    };
  }
}

/**
 * Convenience helper playing a finite PCM clip through `TimegrapherStreamProcessor` (`pushPcm + flush`),
 * exercising the exact same streaming code path as live AudioWorklet capture.
 */
export function streamClipThroughPipeline(pcmSamples: ArrayLike<number>, config: StreamPipelineConfig = {}): PipelineStreamEvent[] {
  const processor = new TimegrapherStreamProcessor(config);
  const events: PipelineStreamEvent[] = [];
  if (pcmSamples.length > 0) {
    events.push(...processor.pushPcm(pcmSamples));
  }
  events.push(...processor.flush());
  return events;
}
