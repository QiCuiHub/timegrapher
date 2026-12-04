import kalmanFilterPkg from 'kalman-filter';
import { bphToTickPeriodMs, sanitizeWatchBph } from '../../watchBph';
import * as consts from '../consts';
import { circularBinDistance, clamp, computeMedianAndMadSigma, roundTo, wrapMod } from '../sharedMath';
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
  AdaptiveMicro2DAccumulator,
  H_ODD_PROJ,
  createBeatKalmanFilter,
  makeInitialKalmanCovariance,
  measureBeatInFoldedProfile,
  toZeroMeanUnitTemplate,
} from './stage3BeatExtraction';
import type {
  KalmanState,
  MicroOnsetFoldSnapshot,
  PipelineStreamEvent,
  Stage2CombConfig,
  Stage2FoldEvent,
  Stage2RadonChunkEvaluation,
  StreamPipelineConfig,
  StreamedMacroBeat,
  StreamedUnfoldedBeat,
  TimegrapherPllState,
  TwoPeakPickerParams,
} from '../types';

const { State } = kalmanFilterPkg;
const round = Math.round;
const floor = Math.floor;
const PICKER_KEYS = ['minPeakSnrDb', 'minTwoPeakConcentration', 'maxBeatErrorMs', 'peakCorridorMs', 'energyNoiseGateSigma'] as const;

interface ActiveTemplates {
  evenTemplate: Float64Array;
  oddTemplate: Float64Array;
  offsetBins: Int32Array;
}

interface SegmentMicroState {
  segmentId: number;
  passIndex: number;
  hasFinalizedHighPass: boolean;
  accumulator: AdaptiveMicro2DAccumulator | null;
}

type Stage2Folder = ReturnType<typeof createStage2StreamingFolder>;

// Source-blind streaming DSP pipeline (Stages 1 -> 2 -> 3) emitting identical events for live mic and finite clips
export class TimegrapherStreamProcessor {
  public readonly sampleRate: number;

  private bph!: number;
  private nominalBeatIntervalSec!: number;
  private cyclePeriodSec!: number;
  private numCycleBins!: number;
  private binStepSec!: number;
  private maxCorridorBins!: number;
  private bootstrapBeats!: number;
  private bootstrapCycles!: number;
  private blockCycles!: number;
  private customKalmanBlockCycles?: number;

  private combConfig: Stage2CombConfig;
  private pickerParams: TwoPeakPickerParams;
  private readonly kalmanConfig: {
    singleBeatMeasStdMs: number;
    processPhaseNoiseMsPerBeat: number;
    processRateNoiseSPerDayPerBeat: number;
    processParityNoiseMsPerBeat: number;
    initRateStdSPerDay: number;
  };
  private gateSigma: number;
  private minMatchedFilterNcc: number;
  private enableMicroOnsetBeatError: boolean;

  private whitener: StreamingSpectralWhitener;
  private beatKalmanFilter!: ReturnType<typeof createBeatKalmanFilter>['filter'];
  private initPeriodStdSec!: number;
  private singleBeatMeasVar!: number;
  private pll!: TimegrapherPllState;

  private activeTemplates: ActiveTemplates | null = null;
  private frozenWienerEffWeights: Float64Array | null = null;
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

  constructor(config: StreamPipelineConfig = {}) {
    this.sampleRate = Math.max(8000, Number.isFinite(config.sampleRate) ? Number(config.sampleRate) : consts.DEFAULT_SAMPLE_RATE_HZ);
    this.customKalmanBlockCycles =
      config.kalmanBlockCycles !== undefined && Number.isFinite(config.kalmanBlockCycles)
        ? Math.max(1, round(config.kalmanBlockCycles))
        : undefined;
    this.pickerParams = resolveTwoPeakPickerConfig(config);
    this.kalmanConfig = {
      singleBeatMeasStdMs: config.singleBeatMeasStdMs ?? consts.DEFAULT_STAGE3_SINGLE_BEAT_MEAS_STD_MS,
      processPhaseNoiseMsPerBeat: config.processPhaseNoiseMsPerBeat ?? consts.DEFAULT_STAGE3_PROCESS_PHASE_NOISE_MS_PER_BEAT,
      processRateNoiseSPerDayPerBeat: config.processRateNoiseSPerDayPerBeat ?? consts.DEFAULT_STAGE3_PROCESS_RATE_NOISE_S_PER_DAY_PER_BEAT,
      processParityNoiseMsPerBeat: config.processParityNoiseMsPerBeat ?? consts.DEFAULT_STAGE3_PROCESS_PARITY_NOISE_MS_PER_BEAT,
      initRateStdSPerDay: config.initRateStdSPerDay ?? consts.DEFAULT_STAGE3_INIT_RATE_STD_S_PER_DAY,
    };
    this.gateSigma = config.innovationGateSigma ?? consts.DETECTION_GATE_SIGMA;
    this.minMatchedFilterNcc = config.minMatchedFilterNcc ?? consts.DEFAULT_STAGE3_MIN_MATCHED_FILTER_NCC;
    this.enableMicroOnsetBeatError = config.enableMicroOnsetBeatError ?? true;

    this.initBphGeometry(config.bph ?? consts.DEFAULT_WATCH_BPH, config.bootstrapBeats ?? consts.DEFAULT_RADON_BOOTSTRAP_BEATS);
    this.combConfig = {
      combCancellationEnabled: config.combCancellationEnabled ?? consts.DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
      combMinHarmonic: config.combMinHarmonic ?? consts.DEFAULT_STAGE2_COMB_MIN_HARMONIC,
      combMaxHarmonic: config.combMaxHarmonic ?? consts.deriveCombMaxHarmonic(this.cyclePeriodSec * consts.MS_PER_SEC),
      combMarginSigma: config.combMarginSigma ?? consts.DEFAULT_STAGE2_COMB_MARGIN_SIGMA,
    };

    this.whitener = new StreamingSpectralWhitener({
      sampleRate: this.sampleRate,
      fMinHz: config.fMinHz,
      fMaxHz: config.fMaxHz,
      whiteningGamma: config.whiteningGamma,
      windowDurationMs: config.windowDurationMs,
      warmupSec: Math.min(consts.STAGE1_LOCAL_NOISE_BLOCK_SEC, this.bootstrapCycles * this.cyclePeriodSec),
    });
    this.resetTrackingState();
  }

  private setBootstrapBeats(requested: number): void {
    this.bootstrapBeats = clamp(round(requested), consts.STAGE2_MIN_BOOTSTRAP_BEATS, consts.STAGE2_MAX_BOOTSTRAP_BEATS);
    this.bootstrapCycles = Math.max(2, Math.ceil(this.bootstrapBeats / consts.STAGE2_BEATS_PER_CYCLE));
    this.blockCycles = this.customKalmanBlockCycles ?? this.bootstrapCycles;
    if (this.pll) {
      this.pll.bootstrapBeats = this.bootstrapBeats;
      this.pll.bootstrapCycles = this.bootstrapCycles;
    }
  }

  private initBphGeometry(bph: number, requestedBootstrapBeats: number): void {
    this.bph = sanitizeWatchBph(bph) || consts.DEFAULT_WATCH_BPH;
    const tickPeriodMs = bphToTickPeriodMs(this.bph) ?? consts.DEFAULT_STAGE2_FALLBACK_TICK_PERIOD_MS;
    this.nominalBeatIntervalSec = tickPeriodMs / consts.MS_PER_SEC;
    this.cyclePeriodSec = this.nominalBeatIntervalSec * consts.STAGE2_BEATS_PER_CYCLE;
    this.numCycleBins = Math.max(consts.STAGE2_MIN_CYCLE_BINS, round(this.cyclePeriodSec * consts.DEFAULT_STAGE2_FOLD_RATE_HZ));
    this.binStepSec = this.cyclePeriodSec / this.numCycleBins;
    this.maxCorridorBins = Math.max(
      consts.STAGE3_MIN_CORRIDOR_BINS,
      floor((consts.DEFAULT_STAGE3_MAX_CORRIDOR_BEAT_FRACTION * this.nominalBeatIntervalSec) / this.binStepSec),
    );
    this.setBootstrapBeats(requestedBootstrapBeats);

    const kf = createBeatKalmanFilter({ nominalBeatIntervalSec: this.nominalBeatIntervalSec, ...this.kalmanConfig });
    this.beatKalmanFilter = kf.filter;
    this.initPeriodStdSec = kf.initPeriodStdSec;
    this.singleBeatMeasVar = kf.singleBeatMeasVar;
  }

  private resetTrackingState(): void {
    const initState = new State({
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
      kalmanState: initState,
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

  public getPllState(): TimegrapherPllState {
    return { ...this.pll };
  }

  // Resets Stages 1 -> 2 -> 3 back to t = 0 and emits pipeline-reset + fresh stage1-meta
  public reset(reason: 'manual' | 'bph-change' = 'manual'): PipelineStreamEvent[] {
    this.whitener.reset(Math.min(consts.STAGE1_LOCAL_NOISE_BLOCK_SEC, this.bootstrapCycles * this.cyclePeriodSec));
    this.resetTrackingState();
    return [
      { type: 'pipeline-reset', reason, bph: this.bph, sampleRate: this.sampleRate },
      { type: 'stage1-meta', meta: this.whitener.getMeta() },
    ];
  }

  // Updates config mid-stream without losing lock (except BPH changes, which reset the pipeline)
  public updateConfig(partial: Partial<StreamPipelineConfig>): PipelineStreamEvent[] {
    const nextBph = partial.bph !== undefined ? sanitizeWatchBph(partial.bph) || this.bph : this.bph;
    if (partial.kalmanBlockCycles !== undefined && Number.isFinite(partial.kalmanBlockCycles)) {
      this.customKalmanBlockCycles = Math.max(1, round(partial.kalmanBlockCycles));
      this.blockCycles = this.customKalmanBlockCycles;
    }
    if (partial.combCancellationEnabled !== undefined) this.combConfig.combCancellationEnabled = partial.combCancellationEnabled;
    if (partial.combMinHarmonic !== undefined) this.combConfig.combMinHarmonic = partial.combMinHarmonic;
    if (partial.combMaxHarmonic !== undefined) this.combConfig.combMaxHarmonic = partial.combMaxHarmonic;
    if (partial.combMarginSigma !== undefined) this.combConfig.combMarginSigma = partial.combMarginSigma;
    if (partial.minMatchedFilterNcc !== undefined) this.minMatchedFilterNcc = partial.minMatchedFilterNcc;
    if (partial.innovationGateSigma !== undefined) this.gateSigma = partial.innovationGateSigma;
    if (partial.enableMicroOnsetBeatError !== undefined) this.enableMicroOnsetBeatError = partial.enableMicroOnsetBeatError;

    if (PICKER_KEYS.some((k) => partial[k] !== undefined)) {
      const merged = { ...this.pickerParams };
      for (const k of PICKER_KEYS) if (partial[k] !== undefined) merged[k] = partial[k]!;
      this.pickerParams = resolveTwoPeakPickerConfig(merged);
    }

    const stage1Changed = this.whitener.updateParams({
      fMinHz: partial.fMinHz,
      fMaxHz: partial.fMaxHz,
      whiteningGamma: partial.whiteningGamma,
    });

    if (nextBph !== this.bph) {
      this.initBphGeometry(nextBph, partial.bootstrapBeats ?? this.bootstrapBeats);
      if (partial.combMaxHarmonic === undefined) {
        this.combConfig.combMaxHarmonic = consts.deriveCombMaxHarmonic(this.cyclePeriodSec * consts.MS_PER_SEC);
      }
      return this.reset('bph-change');
    }

    if (partial.bootstrapBeats !== undefined && Number.isFinite(partial.bootstrapBeats)) {
      this.setBootstrapBeats(partial.bootstrapBeats);
    }

    if (!stage1Changed) return [];
    const nextBins = this.whitener.getStage1Input().passband2D?.numBins ?? 0;
    if (this.frozenWienerEffWeights && nextBins !== this.frozenWienerEffWeights.length) this.frozenWienerEffWeights = null;
    if (this.segmentMicro?.accumulator && nextBins !== this.segmentMicro.accumulator.numBins2D) this.segmentMicro.accumulator = null;
    return [{ type: 'stage1-meta', meta: this.whitener.getMeta() }];
  }

  // Slices PCM internally to keep chunk-size invariance between live 128-sample worklets and finite clips
  public pushPcm(samples: ArrayLike<number>): PipelineStreamEvent[] {
    const n = samples.length;
    if (n === 0) return [];
    const emitted: PipelineStreamEvent[] = [];
    const isTyped = samples instanceof Float32Array || samples instanceof Float64Array;

    for (let off = 0; off < n; off += consts.STREAM_PCM_INTERNAL_SLICE_SAMPLES) {
      const end = Math.min(n, off + consts.STREAM_PCM_INTERNAL_SLICE_SAMPLES);
      const slice = isTyped ? samples.subarray(off, end) : Float64Array.from({ length: end - off }, (_, i) => samples[off + i]);
      this.whitener.push(slice);
      this.advance(false, emitted);
    }
    if (emitted.length > 0) emitted.unshift({ type: 'stage1-meta', meta: this.whitener.getMeta() });
    return emitted;
  }

  // Flushes warmup frames, trailing partial block, and incomplete first Micro epoch at end of clip
  public flush(): PipelineStreamEvent[] {
    const emitted: PipelineStreamEvent[] = [];
    this.whitener.flush();
    this.advance(true, emitted);
    const seg = this.segmentMicro;
    if (this.enableMicroOnsetBeatError && seg?.accumulator && seg.accumulator.blockCount > 0 && !seg.hasFinalizedHighPass) {
      this.evaluateActiveSegmentMicro(true, emitted);
    }
    emitted.unshift({ type: 'stage1-meta', meta: this.whitener.getMeta() });
    return emitted;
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

  private learnFrozenWiener(binProfiles: readonly Float64Array[], evenBin: number, oddBin: number, cycleMs: number) {
    const { effWeights } = computeWatchCaseWienerWeights(binProfiles, evenBin, oddBin, cycleMs);
    this.frozenWienerEffWeights = effWeights;
    const profile = collapse2DWithWeights(binProfiles, effWeights);
    const { med, sigma } = computeMedianAndMadSigma(profile);
    return { effWeights, profile, med, sigma };
  }

  private isCycleRangeReady(cStart: number, cEnd: number, availDurationSec: number): boolean {
    const kCycles = Math.max(1, cEnd - cStart + 1);
    const driftGuardSec = 0.5 * kCycles * this.cyclePeriodSec * (consts.MAX_WATCH_DRIFT_S_PER_DAY / consts.SECONDS_PER_DAY);
    return availDurationSec >= (cEnd + 1) * this.cyclePeriodSec + consts.DEFAULT_STAGE3_END_GUARD_SEC + driftGuardSec;
  }

  private advance(isFlushing: boolean, emitted: PipelineStreamEvent[]): void {
    const s1Input = this.whitener.getStage1Input();
    const folder = createStage2StreamingFolder(s1Input, {
      sampleRate: this.sampleRate,
      bph: this.bph,
      bootstrapBeats: this.bootstrapBeats,
      ...this.combConfig,
      ...this.pickerParams,
    });
    const frameStepSec = (s1Input.hopSize ?? this.whitener.hopSize) / this.sampleRate;
    const availDurationSec = (s1Input.totalFrames ?? 0) * frameStepSec;
    const minAvailableCycle = Math.ceil(((s1Input.baseFrameIndex ?? 0) * frameStepSec) / this.cyclePeriodSec);
    const totalCompleteCycles = floor(availDurationSec / this.cyclePeriodSec);
    const lastAvailableCycle = totalCompleteCycles - 1;
    const endDurSec = s1Input.durationSec ?? availDurationSec;

    if (this.nextCycleCursor < minAvailableCycle) this.nextCycleCursor = minAvailableCycle;

    let safety = 0;
    while (safety++ < 2048) {
      const cStart = this.nextCycleCursor;
      const isLocked = this.pll.hasGlobalEpochLock;
      const cEndTarget = cStart + (isLocked ? this.blockCycles : this.bootstrapCycles) - 1;

      if (isFlushing) {
        if (cStart > lastAvailableCycle || (!isLocked && totalCompleteCycles < 1)) {
          if (!isLocked) this.emitTrailingSearchingIfNeeded(lastAvailableCycle, endDurSec, emitted);
          break;
        }
        const cEnd = Math.min(lastAvailableCycle, cEndTarget);
        if (!isLocked && cEnd - cStart + 1 < 2 && this.radonCandidateAttempts > 0) {
          this.emitTrailingSearchingIfNeeded(lastAvailableCycle, endDurSec, emitted);
          this.nextCycleCursor = lastAvailableCycle + 1;
          break;
        }
        if (isLocked) {
          this.processLockedBlock(cStart, cEnd, cEnd - cStart + 1 < Math.ceil(this.blockCycles * 0.5), endDurSec, folder, emitted);
        } else {
          this.evaluateRadonSearchChunk(cStart, cEnd, true, lastAvailableCycle, availDurationSec, folder, emitted);
        }
        continue;
      }

      if (!this.isCycleRangeReady(cStart, cEndTarget, availDurationSec)) break;
      if (isLocked) this.processLockedBlock(cStart, cEndTarget, false, availDurationSec, folder, emitted);
      else this.evaluateRadonSearchChunk(cStart, cEndTarget, false, lastAvailableCycle, availDurationSec, folder, emitted);
    }

    // Emit visual-only 0x unfolded matched-filter beats for every completed 2*T0 cycle
    if (this.nextUnfoldedCycle < minAvailableCycle) this.nextUnfoldedCycle = minAvailableCycle;
    const maxAvailSec = isFlushing ? endDurSec : availDurationSec;
    while (this.nextUnfoldedCycle <= lastAvailableCycle) {
      const cyc = this.nextUnfoldedCycle;
      if (!isFlushing && availDurationSec < (cyc + 1) * this.cyclePeriodSec + consts.DEFAULT_STAGE3_END_GUARD_SEC) break;
      this.emitUnfoldedCycle(cyc, folder, maxAvailSec, emitted);
      this.nextUnfoldedCycle = cyc + 1;
    }
  }

  private emitUnfoldedCycle(cyc: number, folder: Stage2Folder, maxAvailSec: number, emitted: PipelineStreamEvent[]): void {
    const templates = this.activeTemplates;
    if (!this.pll.hasGlobalEpochLock || this.pll.lockState !== 'locked' || !templates || templates.evenTemplate.length === 0) return;

    const rawProfile = folder.extractUnfoldedCycleProfile(cyc, {
      combHarmonics: this.latestCombHarmonics,
      numCycleBins: this.numCycleBins,
    });
    const cycleStartSec = cyc * this.cyclePeriodSec;
    const cycleCenterSec = cycleStartSec + 0.5 * this.cyclePeriodSec;
    const actCycleSec = consts.STAGE2_BEATS_PER_CYCLE * this.pll.kalmanPeriodSec;
    const maxBeatTimeSec = maxAvailSec - consts.DEFAULT_STAGE3_END_GUARD_SEC;
    const searchRadiusSec = consts.STAGE3_UNFOLDED_SEARCH_RADIUS_MS / consts.MS_PER_SEC;
    const maxCorridor = Math.min(
      this.maxCorridorBins,
      Math.max(consts.STAGE3_MIN_CORRIDOR_BINS, Math.ceil(searchRadiusSec / this.binStepSec)),
    );
    const visualPredStdSec = searchRadiusSec / Math.max(1, this.gateSigma);

    const beats: StreamedUnfoldedBeat[] = [];
    const parities = [
      { parity: 'even' as const, gridOff: 0, baseSec: this.pll.kalmanBaseTimeSec, template: templates.evenTemplate },
      {
        parity: 'odd' as const,
        gridOff: 1,
        baseSec: this.pll.kalmanBaseTimeSec + this.pll.kalmanPeriodSec + this.pll.kalmanParityOffsetSec,
        template: templates.oddTemplate,
      },
    ];

    for (const slot of parities) {
      const dCyc = round((cycleCenterSec - slot.baseSec) / Math.max(consts.EPS_TIME_SEC, actCycleSec));
      const predSec = slot.baseSec + dCyc * actCycleSec;
      if (predSec < consts.DEFAULT_STAGE3_MIN_BEAT_TIME_SEC || predSec > maxBeatTimeSec) continue;

      const meas = measureBeatInFoldedProfile({
        activeProf: rawProfile,
        profMed: 0,
        cycleStartSec,
        activeBinStepSec: this.binStepSec,
        predictedArrivalSec: predSec,
        template: slot.template,
        activeOffsetBins: templates.offsetBins,
        predStdSec: visualPredStdSec,
        gateSigma: this.gateSigma,
        maxCorridorBins: maxCorridor,
      });
      if (Math.abs(meas.arrivalSec - predSec) <= searchRadiusSec && meas.ncc >= consts.STAGE3_UNFOLDED_MIN_NCC) {
        beats.push({
          cycleIndex: cyc,
          segmentId: this.currentSegmentId,
          gridIndex: consts.STAGE2_BEATS_PER_CYCLE * (this.kalmanWatchCycleIdx + dCyc) + slot.gridOff,
          parity: slot.parity,
          nominalArrivalSec: meas.arrivalSec,
          amplitude: meas.amplitude,
          ncc: roundTo(meas.ncc, 4),
        });
      }
    }

    if (beats.length > 0) emitted.push({ type: 'unfolded-cycle', cycle: { cycleIndex: cyc, beats } });
  }

  private evaluateRadonSearchChunk(
    cStart: number,
    cEnd: number,
    isFlushing: boolean,
    lastAvailableCycle: number,
    availDurationSec: number,
    folder: Stage2Folder,
    emitted: PipelineStreamEvent[],
  ): void {
    this.radonCandidateAttempts++;
    this.pll.radonBootstrapCount++;
    const boot = folder.executeRadonOnCycleChunk(cStart, cEnd);
    if (boot.chunkHasEpochLock) {
      this.commitRadonCandidate(cStart, cEnd, boot, folder, availDurationSec, emitted);
      return;
    }

    emitted.push({
      type: 'stage2-fold',
      fold: this.buildStage2FoldEventFromRadon(boot, isFlushing && cEnd - cStart + 1 < Math.ceil(this.bootstrapCycles * 0.5)),
    });
    const stepCycles = Math.max(1, this.bootstrapCycles >> 1);
    const hitEnd = isFlushing && cEnd === lastAvailableCycle;
    const searchEnd = hitEnd ? cEnd : Math.min(cEnd, cStart + stepCycles - 1);
    this.emitBlock(
      emitted,
      cStart,
      searchEnd,
      cStart * this.cyclePeriodSec,
      Math.min(availDurationSec, (searchEnd + 1) * this.cyclePeriodSec),
      'searching',
    );
    this.nextCycleCursor = hitEnd ? lastAvailableCycle + 1 : cStart + stepCycles;
  }

  private commitRadonCandidate(
    cStart: number,
    cEnd: number,
    boot: Stage2RadonChunkEvaluation,
    folder: Stage2Folder,
    availDurationSec: number,
    emitted: PipelineStreamEvent[],
  ): void {
    if (cStart > this.lastTimelineEndCycle + 1) {
      const gapStart = this.lastTimelineEndCycle + 1;
      this.emitBlock(
        emitted,
        gapStart,
        cStart - 1,
        gapStart * this.cyclePeriodSec,
        Math.min(availDurationSec, cStart * this.cyclePeriodSec),
        'searching',
      );
    }

    const bootFoldInput = folder.toBootstrapFoldInput(boot);
    let rawTemplates = extractTemplatesDirectlyFromStage2Fold(bootFoldInput);
    const bootBeatPeriodSec = rawTemplates.templateBootBeatPeriodSec;
    const bootCycleMs = consts.STAGE2_BEATS_PER_CYCLE * bootBeatPeriodSec * consts.MS_PER_SEC;

    // Learn & freeze Block 0 MMSE Wiener weights and re-slice templates so locked 1x blocks stay linearly invariant
    this.frozenWienerEffWeights = null;
    const bootFold2D = folder.foldCycleWindow2D({
      startCycle: cStart,
      endCycle: cEnd,
      centerCycle: 0.5 * (cStart + cEnd),
      beatPeriodSec: bootBeatPeriodSec,
      numCycleBins: this.numCycleBins,
    });
    if (bootFold2D.used2D && bootFold2D.binProfiles.length > 0) {
      const {
        profile: wienerProf,
        med: wMed,
        sigma: wSigma,
      } = this.learnFrozenWiener(bootFold2D.binProfiles, boot.chunkEvenBinFloat, boot.chunkOddBinFloat, bootCycleMs);
      const master2D = wienerProf.map((v) => Math.max(0, v - wMed));
      const eval2D = evaluateTwoPeakConcentration(master2D, 0, Math.max(consts.EPS_NOISE_FLOOR, wSigma), bootCycleMs, {
        ...this.pickerParams,
        expectedBeatPeriodMs: bootBeatPeriodSec * consts.MS_PER_SEC,
      });
      const maxShiftMs =
        Math.max(
          Math.abs(circularBinDistance(eval2D.evenBinFloat, bootFoldInput.evenBinFloat, master2D.length)),
          Math.abs(circularBinDistance(eval2D.oddBinFloat, bootFoldInput.oddBinFloat, master2D.length)),
        ) *
        (bootCycleMs / Math.max(1, master2D.length));
      rawTemplates = extractTemplatesDirectlyFromStage2Fold({
        ...bootFoldInput,
        masterFoldedProfile: master2D,
        ...(eval2D.passed && maxShiftMs > 2.0
          ? { evenBinFloat: eval2D.evenBinFloat, oddBinFloat: eval2D.oddBinFloat, parityShiftSec: eval2D.parityShiftSec }
          : {}),
      });
    }

    this.activeTemplates = {
      evenTemplate: toZeroMeanUnitTemplate(rawTemplates.evenTemplate),
      oddTemplate: toZeroMeanUnitTemplate(rawTemplates.oddTemplate),
      offsetBins: rawTemplates.offsetBins,
    };

    if (this.hasEmittedAnyLockedBeat) this.currentSegmentId++;
    this.segmentMicro = { segmentId: this.currentSegmentId, passIndex: 0, hasFinalizedHighPass: false, accumulator: null };
    if (this.initialCandidateEndCycle < 0) this.initialCandidateEndCycle = cEnd;

    this.syncPllFromKalmanState(
      new State({
        mean: [[rawTemplates.templatePhaseAtOriginSec], [rawTemplates.templateBootBeatPeriodSec], [rawTemplates.templateParityShiftSec]],
        covariance: makeInitialKalmanCovariance(this.initPeriodStdSec),
        index: this.blockCounter,
      }),
    );
    this.pll.refCycle = cStart;
    this.pll.hasGlobalEpochLock = true;
    this.pll.hasFrozenTemplate = this.activeTemplates.evenTemplate.length > 0;
    this.pll.consecutiveMissBlocks = 0;
    this.pll.segmentLockedBlocks = 0;
    this.latestCombHarmonics = [...boot.chunkCancelledHarmonics];
    this.hasFirstLockedStepInSegment = false;
    this.kalmanWatchCycleIdx = cStart;

    emitted.push({ type: 'stage2-fold', fold: this.buildStage2FoldEventFromRadon(boot, false) });
    this.nextCycleCursor = cStart;
  }

  private processLockedBlock(
    cStart: number,
    cEnd: number,
    isPartialFlush: boolean,
    maxAvailSec: number,
    folder: Stage2Folder,
    emitted: PipelineStreamEvent[],
  ): void {
    const templates = this.activeTemplates;
    if (!templates) {
      this.pll.hasGlobalEpochLock = false;
      return;
    }

    const kCycles = Math.max(1, cEnd - cStart + 1);
    const anchorCycle = round(0.5 * (cStart + cEnd));
    const cycleStartSec = anchorCycle * this.cyclePeriodSec;
    const actCycleSec = consts.STAGE2_BEATS_PER_CYCLE * this.pll.kalmanPeriodSec;
    const rawDeltaCycles = round((cycleStartSec - this.pll.kalmanBaseTimeSec) / Math.max(consts.EPS_TIME_SEC, actCycleSec));
    const deltaCycles = this.hasFirstLockedStepInSegment ? rawDeltaCycles : Math.max(0, rawDeltaCycles);
    const deltaBeats = consts.STAGE2_BEATS_PER_CYCLE * deltaCycles;

    if (deltaBeats > 0) {
      this.syncPllFromKalmanState(this.beatKalmanFilter.predict({ previousCorrected: this.pll.kalmanState, deltaBeats }));
      this.kalmanWatchCycleIdx += deltaCycles;
      this.pll.refCycle = anchorCycle;
    }
    this.hasFirstLockedStepInSegment = true;

    const blockFoldPeriodSec = this.pll.kalmanPeriodSec;
    const blockBinStepSec = (consts.STAGE2_BEATS_PER_CYCLE * blockFoldPeriodSec) / this.numCycleBins;

    this.pll.stage2ClosedLoopFoldCount++;
    let foldRes = folder.foldCycleWindow2D(
      { startCycle: cStart, endCycle: cEnd, centerCycle: anchorCycle, beatPeriodSec: blockFoldPeriodSec, numCycleBins: this.numCycleBins },
      { frozenEffWeights: this.frozenWienerEffWeights },
    );

    if (
      foldRes.used2D &&
      foldRes.binProfiles.length > 0 &&
      (!this.frozenWienerEffWeights || this.frozenWienerEffWeights.length !== foldRes.binProfiles.length)
    ) {
      const oddPriorInit = State.matMul({ state: this.pll.kalmanState, matrix: H_ODD_PROJ });
      const learned = this.learnFrozenWiener(
        foldRes.binProfiles,
        wrapMod((this.pll.kalmanState.mean[0][0] - cycleStartSec) / blockBinStepSec, this.numCycleBins),
        wrapMod((oddPriorInit.mean[0][0] - cycleStartSec) / blockBinStepSec, this.numCycleBins),
        consts.STAGE2_BEATS_PER_CYCLE * blockFoldPeriodSec * consts.MS_PER_SEC,
      );
      foldRes = { ...foldRes, profile: learned.profile, profMed: learned.med, profSigma: learned.sigma, wienerWeights: learned.effWeights };
    }

    this.latestCombHarmonics = [...foldRes.cancelledHarmonics];
    const rBlock = this.singleBeatMeasVar / kCycles;
    const maxBeatTimeSec = maxAvailSec - consts.DEFAULT_STAGE3_END_GUARD_SEC;
    const oddPrior = State.matMul({ state: this.pll.kalmanState, matrix: H_ODD_PROJ });

    const paritySlots = [
      {
        parity: 'even' as const,
        gridOffset: 0,
        template: templates.evenTemplate,
        predSec: this.pll.kalmanState.mean[0][0],
        predVar: this.pll.kalmanState.covariance[0][0],
      },
      {
        parity: 'odd' as const,
        gridOffset: 1,
        template: templates.oddTemplate,
        predSec: oddPrior.mean[0][0],
        predVar: oddPrior.covariance[0][0],
      },
    ].map((slot) => {
      const inBounds = slot.predSec >= consts.DEFAULT_STAGE3_MIN_BEAT_TIME_SEC && slot.predSec <= maxBeatTimeSec;
      const meas = measureBeatInFoldedProfile({
        activeProf: foldRes.profile,
        profMed: foldRes.profMed,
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
      const detected = inBounds && meas.ncc >= this.minMatchedFilterNcc && crestSigma >= consts.STAGE3_LOCKED_MIN_CREST_SIGMA;
      return { ...slot, inBounds, meas, detected, valid: false };
    });

    for (const slot of paritySlots) {
      if (!slot.detected) continue;
      const proj = slot.parity === 'odd' ? State.matMul({ state: this.pll.kalmanState, matrix: H_ODD_PROJ }) : this.pll.kalmanState;
      if (Math.abs(slot.meas.arrivalSec - proj.mean[0][0]) <= this.gateSigma * Math.sqrt(proj.covariance[0][0] + rBlock)) {
        this.pll.kalmanState = this.beatKalmanFilter.correct({
          predicted: this.pll.kalmanState,
          observation: [slot.meas.arrivalSec],
          parity: slot.parity,
          rMeas: rBlock,
        });
        slot.valid = true;
      }
    }

    const [evenSlot, oddSlot] = paritySlots;
    if (evenSlot.valid || oddSlot.valid) this.syncPllFromKalmanState(this.pll.kalmanState);

    const epochLocked =
      (!evenSlot.inBounds || evenSlot.valid) && (!oddSlot.inBounds || oddSlot.valid) && (evenSlot.inBounds || oddSlot.inBounds);
    const anyBeatLocked = (evenSlot.inBounds && evenSlot.valid) || (oddSlot.inBounds && oddSlot.valid);
    const blockStartSec = cStart * this.cyclePeriodSec;
    const blockEndSec = Math.min(maxAvailSec, (cEnd + 1) * this.cyclePeriodSec);

    if (epochLocked || (this.pll.lockState === 'locked' && this.pll.consecutiveMissBlocks === 0 && anyBeatLocked)) {
      this.pll.consecutiveMissBlocks = epochLocked ? 0 : this.pll.consecutiveMissBlocks + 1;
      this.pll.segmentLockedBlocks++;
      this.pll.lockState = 'locked';
      if (cEnd > this.initialCandidateEndCycle) this.kalmanAlignedRowsCount++;

      const emittedBeats: StreamedMacroBeat[] = paritySlots
        .filter((s) => s.inBounds && s.valid)
        .map((s) => ({
          blockIdx: this.blockCounter,
          cStart,
          cEnd,
          kalmanPeriodSec: this.pll.kalmanPeriodSec,
          segmentId: this.currentSegmentId,
          gridIndex: consts.STAGE2_BEATS_PER_CYCLE * this.kalmanWatchCycleIdx + s.gridOffset,
          parity: s.parity,
          nominalArrivalSec: s.meas.arrivalSec,
          amplitude: s.meas.amplitude,
          ncc: roundTo(s.meas.ncc, 4),
        }));
      if (emittedBeats.length > 0) this.hasEmittedAnyLockedBeat = true;

      emitted.push({
        type: 'stage2-fold',
        fold: this.buildStage2FoldEventFromLockedBlock(cStart, cEnd, blockFoldPeriodSec, foldRes, isPartialFlush),
      });
      this.emitBlock(emitted, cStart, cEnd, blockStartSec, blockEndSec, 'locked', emittedBeats, isPartialFlush);
      this.nextCycleCursor = cEnd + 1;
      if (this.pll.segmentLockedBlocks === 1 && this.nextUnfoldedCycle <= cEnd) this.nextUnfoldedCycle = cEnd + 1;

      // Feed locked 2D block into repeating Stage 3 Micro epoch accumulator
      const seg = this.segmentMicro;
      if (this.enableMicroOnsetBeatError && seg && evenSlot.valid && oddSlot.valid) {
        const blockProfiles2D = foldRes.used2D && foldRes.binProfiles.length > 0 ? foldRes.binProfiles : [foldRes.profile];
        const accPrev = seg.accumulator;
        const canAccept =
          !(isPartialFlush && seg.hasFinalizedHighPass) &&
          (!isPartialFlush || kCycles >= 2 || !accPrev || accPrev.blockCount < consts.STAGE3_MICRO_MIN_SPLIT_HALF_BLOCKS);
        if (canAccept) {
          const acc =
            accPrev && accPrev.numBins2D === blockProfiles2D.length
              ? accPrev
              : new AdaptiveMicro2DAccumulator(blockProfiles2D.length, this.numCycleBins);
          seg.accumulator = acc;
          acc.pushBlock({
            binProfiles: blockProfiles2D,
            evenBinFloat: wrapMod((evenSlot.meas.arrivalSec - cycleStartSec) / blockBinStepSec, this.numCycleBins),
            oddBinFloat: wrapMod((oddSlot.meas.arrivalSec - cycleStartSec) / blockBinStepSec, this.numCycleBins),
            cycleCount: kCycles,
            beatPeriodSec: blockFoldPeriodSec,
            startCycle: cStart,
            endCycle: cEnd,
            startTimeSec: blockStartSec,
            endTimeSec: blockEndSec,
          });
          this.evaluateActiveSegmentMicro(false, emitted);
        }
      }
      return;
    }

    // Missed block -> emit searching block and drop lock after missLimitBlocks
    this.pll.consecutiveMissBlocks++;
    this.emitBlock(emitted, cStart, cEnd, blockStartSec, blockEndSec, 'searching', [], isPartialFlush);
    this.nextCycleCursor = cEnd + 1;

    if (this.pll.consecutiveMissBlocks >= (this.blockCycles < 3 ? 3 : 2)) {
      this.pll.consecutiveMissBlocks = 0;
      this.pll.segmentLockedBlocks = 0;
      this.pll.lockState = 'searching';
      this.pll.hasGlobalEpochLock = false;
      this.frozenWienerEffWeights = null;
      this.segmentMicro = null;
    }
  }

  private evaluateActiveSegmentMicro(isFlushing: boolean, emitted: PipelineStreamEvent[]): void {
    const seg = this.segmentMicro;
    const acc = seg?.accumulator;
    if (!seg || !acc || acc.blockCount === 0) return;

    const { onset, profileF, evenMacroBin, oddMacroBin, beatPeriodSec, cyclePeriodMs } = acc.evaluate();
    const binStepSec = (consts.STAGE2_BEATS_PER_CYCLE * beatPeriodSec) / this.numCycleBins;
    const binMs = cyclePeriodMs / this.numCycleBins;
    const isPassComplete = onset.highConfidence || acc.accumulatedDurationSec >= consts.STAGE3_MICRO_MAX_DURATION_SEC - consts.EPS_TIME_SEC;
    const isFinal = isPassComplete || isFlushing;
    const evenSpanMs = roundTo(onset.evenSpanMs, 2);
    const oddSpanMs = roundTo(onset.oddSpanMs, 2);

    const snapshot: MicroOnsetFoldSnapshot = {
      segmentId: seg.segmentId,
      passIndex: seg.passIndex,
      startCycle: acc.startCycle,
      endCycle: acc.endCycle,
      startTimeSec: roundTo(acc.startTimeSec, 4),
      endTimeSec: roundTo(acc.endTimeSec, 4),
      cycleCount: acc.cycleCount,
      cyclePeriodMs: roundTo(cyclePeriodMs, 3),
      beatPeriodMs: roundTo(beatPeriodSec * consts.MS_PER_SEC, 4),
      profile: profileF.map((v) => Math.max(0, v - onset.bgMed)),
      baselineSigma: roundTo(onset.bgSigma, 6),
      evenMacroPhaseMs: roundTo(evenMacroBin * binMs, 3),
      oddMacroPhaseMs: roundTo(oddMacroBin * binMs, 3),
      evenOnsetPhaseMs: roundTo(onset.evenOnsetBin * binMs, 3),
      oddOnsetPhaseMs: roundTo(onset.oddOnsetBin * binMs, 3),
      evenBurstSpanMs: evenSpanMs,
      oddBurstSpanMs: oddSpanMs,
      evenLiftTimeMs: onset.evenLiftTimeMs,
      oddLiftTimeMs: onset.oddLiftTimeMs,
      evenClicks: onset.evenClicks,
      oddClicks: onset.oddClicks,
      evenClicksA: onset.evenClicksA,
      evenClicksB: onset.evenClicksB,
      oddClicksA: onset.oddClicksA,
      oddClicksB: onset.oddClicksB,
      xcorrSimilarity: onset.xcorrSimilarity,
      beatErrorMs: onset.beatErrorMs,
      highConfidence: onset.highConfidence,
      accumulatedBlocks: acc.blockCount,
      accumulatedDurationSec: roundTo(acc.accumulatedDurationSec, 2),
      isConverged: isPassComplete,
      isFinal,
      fallbackToCentroid: onset.fallbackToCentroid,
      gates: onset.gates,
    };

    emitted.push({
      type: 'stage3-micro',
      micro: {
        segmentId: seg.segmentId,
        passIndex: seg.passIndex,
        isFinal,
        snapshot,
        // Pure fallback: only emit non-zero Macro->Micro onset shift when all 4 confidence gates pass
        segmentShift: {
          deltaEvenSec: onset.highConfidence ? circularBinDistance(onset.evenOnsetBin, evenMacroBin, this.numCycleBins) * binStepSec : 0,
          deltaOddSec: onset.highConfidence ? circularBinDistance(onset.oddOnsetBin, oddMacroBin, this.numCycleBins) * binStepSec : 0,
        },
        segmentSummary: {
          highConfidence: onset.highConfidence,
          xcorrSimilarity: onset.xcorrSimilarity,
          evenBurstSpanMs: evenSpanMs,
          oddBurstSpanMs: oddSpanMs,
          fallbackToCentroid: onset.fallbackToCentroid,
          gates: onset.gates,
        },
      },
    });

    if (isPassComplete) {
      if (onset.highConfidence) seg.hasFinalizedHighPass = true;
      seg.passIndex++;
      seg.accumulator = null;
    }
  }

  private emitBlock(
    emitted: PipelineStreamEvent[],
    cStart: number,
    cEnd: number,
    startTimeSec: number,
    endTimeSec: number,
    state: 'locked' | 'searching',
    beats: StreamedMacroBeat[] = [],
    isPartialFlush = false,
  ): void {
    if (cEnd < cStart) return;
    this.lastTimelineEndCycle = Math.max(this.lastTimelineEndCycle, cEnd);
    emitted.push({
      type: 'stage3-block',
      block: {
        blockIdx: this.blockCounter++,
        cStart,
        cEnd,
        startTimeSec: roundTo(startTimeSec, 4),
        endTimeSec: roundTo(Math.max(startTimeSec, endTimeSec), 4),
        state,
        beats,
        pllState: { ...this.pll },
        stage2ClosedLoopFoldCount: this.pll.stage2ClosedLoopFoldCount,
        kalmanAlignedRowsCount: this.kalmanAlignedRowsCount,
        isPartialFlush,
      },
    });
  }

  private emitTrailingSearchingIfNeeded(lastAvailableCycle: number, totalDurationSec: number, emitted: PipelineStreamEvent[]): void {
    const startCycle = Math.max(0, this.lastTimelineEndCycle + 1);
    const startSec = startCycle * this.cyclePeriodSec;
    if (totalDurationSec <= startSec + consts.EPS_TIME_SEC && this.blockCounter > 0) return;
    this.emitBlock(emitted, startCycle, Math.max(startCycle, lastAvailableCycle), startSec, totalDurationSec, 'searching');
  }

  private buildStage2FoldEvent(
    cStart: number,
    cEnd: number,
    fields: Pick<
      Stage2FoldEvent,
      | 'masterFoldedProfile'
      | 'masterBaselineFloor'
      | 'lockedPhaseMs'
      | 'secondaryLockedPhaseMs'
      | 'foldedBeatErrorMs'
      | 'foldedPeakSnrDb'
      | 'twoPeakConcentration'
      | 'cancelledCombHarmonics'
      | 'combSuppressionDb'
      | 'hasGlobalEpochLock'
      | 'radonRateSPerDay'
      | 'isLiveBlockFold'
      | 'isPartialFlush'
    >,
  ): Stage2FoldEvent {
    const durationSec = this.whitener.durationSec;
    const numBeatsTotal = Math.max(1, floor(durationSec / this.nominalBeatIntervalSec));
    const effBeats = Math.max(1, Math.min(numBeatsTotal, Math.max(1, cEnd - cStart + 1) * consts.STAGE2_BEATS_PER_CYCLE));
    return {
      bph: this.bph,
      durationSec,
      tickPeriodMs: this.nominalBeatIntervalSec * consts.MS_PER_SEC,
      cyclePeriodMs: this.cyclePeriodSec * consts.MS_PER_SEC,
      bootstrapBeats: this.bootstrapBeats,
      bootstrapCycles: this.bootstrapCycles,
      candidateStartCycle: cStart,
      candidateEndCycle: cEnd,
      radonCandidateAttempts: this.radonCandidateAttempts,
      numBeatsTotal,
      coherentSnrGainDb: roundTo(10 * Math.log10(effBeats), 2),
      peakCorridorMs: this.pickerParams.peakCorridorMs,
      combCancellationEnabled: this.combConfig.combCancellationEnabled,
      combMaxHarmonic: this.combConfig.combMaxHarmonic,
      ...fields,
      masterBaselineFloor: roundTo(fields.masterBaselineFloor, 6),
    };
  }

  private buildStage2FoldEventFromRadon(boot: Stage2RadonChunkEvaluation, isPartialFlush: boolean): Stage2FoldEvent {
    return this.buildStage2FoldEvent(boot.startCycle, boot.endCycle, {
      masterFoldedProfile: Float64Array.from(boot.chunkMasterProfile),
      masterBaselineFloor: boot.chunkMasterSigma,
      lockedPhaseMs: boot.chunkLockedPhaseMs,
      secondaryLockedPhaseMs: boot.chunkSecondaryLockedPhaseMs,
      foldedBeatErrorMs: boot.chunkFoldedBeatErrorMs,
      foldedPeakSnrDb: boot.chunkFoldedPeakSnrDb,
      twoPeakConcentration: boot.chunkTwoPeakConcentration,
      cancelledCombHarmonics: boot.chunkCancelledHarmonics,
      combSuppressionDb: boot.chunkCombSuppressionDb,
      hasGlobalEpochLock: boot.chunkHasEpochLock,
      radonRateSPerDay: boot.chunkRadonRateSPerDay,
      isLiveBlockFold: false,
      isPartialFlush,
    });
  }

  private buildStage2FoldEventFromLockedBlock(
    cStart: number,
    cEnd: number,
    blockBeatPeriodSec: number,
    foldRes: { profile: Float64Array; profMed: number; profSigma: number; cancelledHarmonics: number[]; combSuppressionDb: number },
    isPartialFlush: boolean,
  ): Stage2FoldEvent {
    const profile = foldRes.profile.map((v) => Math.max(0, v - foldRes.profMed));
    const sigma = Math.max(consts.EPS_NOISE_FLOOR, foldRes.profSigma);
    const evalRes = evaluateTwoPeakConcentration(
      profile,
      0,
      sigma,
      consts.STAGE2_BEATS_PER_CYCLE * blockBeatPeriodSec * consts.MS_PER_SEC,
      {
        ...this.pickerParams,
        expectedBeatPeriodMs: blockBeatPeriodSec * consts.MS_PER_SEC,
      },
    );
    return this.buildStage2FoldEvent(cStart, cEnd, {
      masterFoldedProfile: profile,
      masterBaselineFloor: sigma,
      lockedPhaseMs: evalRes.primaryPhaseMs,
      secondaryLockedPhaseMs: evalRes.secondaryPhaseMs,
      foldedBeatErrorMs: evalRes.beatErrorMs,
      foldedPeakSnrDb: evalRes.primarySnrDb,
      twoPeakConcentration: evalRes.twoPeakConcentration,
      cancelledCombHarmonics: foldRes.cancelledHarmonics,
      combSuppressionDb: foldRes.combSuppressionDb,
      hasGlobalEpochLock: true,
      radonRateSPerDay: this.pll.driftRateSPerDay,
      isLiveBlockFold: true,
      isPartialFlush,
    });
  }
}

// Replays a finite PCM clip through TimegrapherStreamProcessor (pushPcm + flush)
export function streamClipThroughPipeline(pcmSamples: ArrayLike<number>, config: StreamPipelineConfig = {}): PipelineStreamEvent[] {
  const processor = new TimegrapherStreamProcessor(config);
  return [...(pcmSamples.length > 0 ? processor.pushPcm(pcmSamples) : []), ...processor.flush()];
}
