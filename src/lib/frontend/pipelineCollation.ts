import kalmanFilterPkg from 'kalman-filter';
import studentTQuantile from '@stdlib/stats-base-dists-t-quantile';
import { bphToTickPeriodMs, sanitizeWatchBph } from '../watchBph';
import {
  DEFAULT_LIFT_ANGLE_DEG,
  DEFAULT_RADON_BOOTSTRAP_BEATS,
  DEFAULT_SAMPLE_RATE_HZ,
  DEFAULT_STAGE1_FMAX_HZ,
  DEFAULT_STAGE1_FMIN_HZ,
  DEFAULT_STAGE1_WINDOW_DURATION_MS,
  DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
  DEFAULT_STAGE2_FALLBACK_TICK_PERIOD_MS,
  DEFAULT_STAGE2_FOLD_RATE_HZ,
  DEFAULT_STAGE2_PEAK_CORRIDOR_MS,
  DEFAULT_STAGE3_INIT_RATE_STD_S_PER_DAY,
  DEFAULT_WATCH_BPH,
  DEFAULT_WHITENING_GAMMA,
  DEFAULT_WITSCHI_TEST_MODE,
  MAD_TO_STD_FACTOR,
  MS_PER_SEC,
  PPM_TO_FRACTION,
  SECONDS_PER_DAY,
  STAGE2_BEATS_PER_CYCLE,
  buildWatchBeatDataPointsFromTimestamps,
  clamp,
  computeArrayMedian,
  computeMadSigma,
  computeWitschiAmplitude,
  deriveCombMaxHarmonic,
  makeInitialKalmanCovariance,
  roundTo,
  sanitizeLiftAngleDeg,
} from '../dsp_pipeline/main';
import type {
  BeatLockTimelineSegment,
  MicroBeatErrorConfidence,
  MicroConfidenceGateStatus,
  MicroOnsetFoldSnapshot,
  PipelineStreamEvent,
  ResolvedBufferSampleClock,
  Stage1StreamMeta,
  Stage2FoldEvent,
  Stage3BlockEvent,
  StreamPipelineConfig,
  StreamedMacroBeat,
  StreamedUnfoldedBeat,
  SubEpochFoldingResult,
  TimegrapherPllState,
  WatchBeatDataPoint,
  WatchBeatPointExtractionResult,
  WitschiTestMode,
} from '../dsp_pipeline/main';
import {
  MAX_COLLATED_MICRO_SNAPSHOTS,
  MAX_COLLATED_SESSION_BEATS,
  MAX_COLLATED_UNFOLDED_BEATS,
  STAGE4_CONFIDENCE_T_QUANTILE_P,
} from './consts';
import type { CollatedPipelineSnapshot, SegmentOnsetShift } from './types';

const { State } = kalmanFilterPkg;

interface CollatedBlockRecord {
  blockIdx: number;
  startTimeSec: number;
  endTimeSec: number;
  state: 'locked' | 'searching';
  beats: StreamedMacroBeat[];
}

interface CollatedMicroPassRecord {
  key: string;
  segmentId: number;
  passIndex: number;
  isFinal: boolean;
  deltaEvenSec: number;
  deltaOddSec: number;
  highConfidence: boolean;
  fallbackToCentroid: boolean;
  xcorrSimilarity: number;
  evenBurstSpanMs: number;
  oddBurstSpanMs: number;
  gates: MicroConfidenceGateStatus | null;
  snapshot: MicroOnsetFoldSnapshot;
}

interface SegmentWindowMicroSelection {
  deltaEvenSec: number;
  deltaOddSec: number;
  activeHighPasses: CollatedMicroPassRecord[];
  displayPasses: CollatedMicroPassRecord[];
  inProgressBlocks: number;
  latestPass: CollatedMicroPassRecord;
}

export interface PipelineCollationProjectionOptions {
  resolvedClock: ResolvedBufferSampleClock;
  /** Rolling time horizon in seconds; 0 or <= 0 means Full Session */
  horizonSec?: number;
  /** Projection window selection mode: 'rolling' (default) or 'last-lock' (most recent contiguous lock segment) */
  windowMode?: 'rolling' | 'last-lock';
  /**
   * When true in 'rolling' mode while locked, anchors the rolling window end to the latest collated
   * macro beat so short metric windows (e.g. 10s) remain stable between M-beat block arrivals.
   */
  anchorToLatestBeat?: boolean;
  /** Active Witschi escapement test mode for reactive amplitude evaluation (default 'standard') */
  testMode?: WitschiTestMode;
  /** Active Witschi lift angle in degrees for reactive amplitude evaluation (default 52.0) */
  liftAngleDeg?: number;
  /** Active UI settings used for clean standby defaults before the first block arrives */
  fallbackConfig?: Partial<StreamPipelineConfig>;
}

/**
 * Frontend Data Collation Module.
 *
 * Consumes source-blind `PipelineStreamEvent` packets streamed out of `TimegrapherStreamProcessor`
 * and owns all frontend-side concerns:
 * - Collating streamed Stage 1 meta, Stage 2 folds, Stage 3 blocks/beats, and repeating Micro epochs.
 * - Applying Stage 0 wall-clock scaling (`t_cal = t_nom / (1 + appliedDriftPpm * 1e-6)`) dynamically.
 * - Aggregating per-segment window consensus Micro onset shifts (applied uniformly per segment so
 *   Stage 4 OLS Drift Rate remains strictly invariant while Beat Error & Amplitude track live epochs).
 * - Evaluating Witschi Amplitude reactively from lift angle + test mode with zero lock loss.
 */
export class PipelineCollator {
  private stage1Meta: Stage1StreamMeta | null = null;
  private latestStage2Fold: Stage2FoldEvent | null = null;
  private blocks: CollatedBlockRecord[] = [];
  private beats: StreamedMacroBeat[] = [];
  private latestPllState: TimegrapherPllState | null = null;
  private stage2ClosedLoopFoldCount = 0;
  private kalmanAlignedRowsCount = 0;
  private microPasses: CollatedMicroPassRecord[] = [];
  private microPassIndexByKey = new Map<string, number>();
  private unfoldedBeats: StreamedUnfoldedBeat[] = [];
  private unfoldedBeatCycles = new Set<number>();
  private totalSessionBeatsCount = 0;

  public reset(): void {
    this.stage1Meta = null;
    this.latestStage2Fold = null;
    this.blocks = [];
    this.beats = [];
    this.latestPllState = null;
    this.stage2ClosedLoopFoldCount = 0;
    this.kalmanAlignedRowsCount = 0;
    this.microPasses = [];
    this.microPassIndexByKey.clear();
    this.unfoldedBeats = [];
    this.unfoldedBeatCycles.clear();
    this.totalSessionBeatsCount = 0;
  }

  public get hasData(): boolean {
    return (
      this.stage1Meta !== null ||
      this.latestStage2Fold !== null ||
      this.blocks.length > 0 ||
      this.beats.length > 0 ||
      this.unfoldedBeats.length > 0
    );
  }

  public get sessionBeatCount(): number {
    return this.totalSessionBeatsCount;
  }

  /**
   * Ingests a batch of streamed DSP events. Returns `true` if any visible pipeline state changed.
   */
  public ingest(events: readonly PipelineStreamEvent[]): boolean {
    if (events.length === 0) return false;
    let changed = false;

    for (const ev of events) {
      switch (ev.type) {
        case 'pipeline-reset': {
          this.reset();
          changed = true;
          break;
        }
        case 'stage1-meta': {
          this.stage1Meta = ev.meta;
          changed = true;
          break;
        }
        case 'stage2-fold': {
          const incoming = ev.fold;
          if (incoming.isPartialFlush && this.latestStage2Fold && !this.latestStage2Fold.isPartialFlush) {
            this.latestStage2Fold = {
              ...this.latestStage2Fold,
              durationSec: incoming.durationSec,
              numBeatsTotal: incoming.numBeatsTotal,
              radonCandidateAttempts: incoming.radonCandidateAttempts,
            };
          } else {
            this.latestStage2Fold = incoming;
          }
          changed = true;
          break;
        }
        case 'stage3-block': {
          this.ingestStage3Block(ev.block);
          changed = true;
          break;
        }
        case 'stage3-micro': {
          const m = ev.micro;
          const key = `${m.segmentId}:${m.passIndex}`;
          const existingIdx = this.microPassIndexByKey.get(key);
          const fallbackToCentroid =
            m.segmentSummary.fallbackToCentroid ?? m.snapshot.fallbackToCentroid ?? !m.segmentSummary.highConfidence;
          const highConfidence = m.segmentSummary.highConfidence && m.snapshot.highConfidence && !fallbackToCentroid;

          const rec: CollatedMicroPassRecord = {
            key,
            segmentId: m.segmentId,
            passIndex: m.passIndex,
            isFinal: m.isFinal,
            deltaEvenSec: highConfidence ? m.segmentShift.deltaEvenSec : 0,
            deltaOddSec: highConfidence ? m.segmentShift.deltaOddSec : 0,
            highConfidence,
            fallbackToCentroid,
            xcorrSimilarity: m.segmentSummary.xcorrSimilarity,
            evenBurstSpanMs: m.segmentSummary.evenBurstSpanMs,
            oddBurstSpanMs: m.segmentSummary.oddBurstSpanMs,
            gates: m.segmentSummary.gates ?? m.snapshot.gates ?? null,
            snapshot: { ...m.snapshot, passIndex: m.passIndex, isFinal: m.isFinal },
          };

          if (existingIdx !== undefined) {
            this.microPasses[existingIdx] = rec;
          } else {
            this.microPassIndexByKey.set(key, this.microPasses.length);
            this.microPasses.push(rec);
            if (this.microPasses.length > MAX_COLLATED_MICRO_SNAPSHOTS) {
              const dropCount = this.microPasses.length - MAX_COLLATED_MICRO_SNAPSHOTS;
              this.microPasses.splice(0, dropCount);
              this.microPassIndexByKey.clear();
              for (let i = 0; i < this.microPasses.length; i++) {
                this.microPassIndexByKey.set(this.microPasses[i].key, i);
              }
            }
          }
          changed = true;
          break;
        }
        case 'unfolded-cycle': {
          this.ingestUnfoldedCycle(ev.cycle.cycleIndex, ev.cycle.beats);
          changed = true;
          break;
        }
      }
    }

    return changed;
  }

  private ingestUnfoldedCycle(cycleIndex: number, beats: readonly StreamedUnfoldedBeat[]): void {
    if (beats.length > 0) {
      if (this.unfoldedBeatCycles.has(cycleIndex)) {
        this.unfoldedBeats = this.unfoldedBeats.filter((b) => b.cycleIndex !== cycleIndex);
      }
      this.unfoldedBeats.push(...beats);
      this.unfoldedBeatCycles.add(cycleIndex);
      if (this.unfoldedBeats.length > MAX_COLLATED_UNFOLDED_BEATS) {
        const dropCount = this.unfoldedBeats.length - MAX_COLLATED_UNFOLDED_BEATS;
        const dropped = this.unfoldedBeats.splice(0, dropCount);
        const firstKeptCycle = this.unfoldedBeats[0]?.cycleIndex;
        for (const b of dropped) {
          if (b.cycleIndex !== firstKeptCycle) {
            this.unfoldedBeatCycles.delete(b.cycleIndex);
          }
        }
      }
    }
  }

  private ingestStage3Block(block: Stage3BlockEvent): void {
    this.blocks.push({
      blockIdx: block.blockIdx,
      startTimeSec: block.startTimeSec,
      endTimeSec: block.endTimeSec,
      state: block.state,
      beats: block.beats,
    });

    if (block.beats.length > 0) {
      this.beats.push(...block.beats);
      this.totalSessionBeatsCount += block.beats.length;

      if (this.beats.length > MAX_COLLATED_SESSION_BEATS) {
        const dropCount = this.beats.length - MAX_COLLATED_SESSION_BEATS;
        this.beats.splice(0, dropCount);
      }
    }

    const maxBlocks = MAX_COLLATED_SESSION_BEATS;
    if (this.blocks.length > maxBlocks) {
      this.blocks.splice(0, this.blocks.length - maxBlocks);
    }

    this.latestPllState = block.pllState;
    this.stage2ClosedLoopFoldCount = block.stage2ClosedLoopFoldCount;
    this.kalmanAlignedRowsCount = block.kalmanAlignedRowsCount;
  }

  /**
   * Resolves per-segment Micro epoch consensus for the active metric window `[windowStartSec, windowEndSec]`.
   * Applies one single constant `(deltaEvenSec, deltaOddSec)` per segment across the projected window
   * so Stage 4 OLS Drift Rate remains strictly invariant while Beat Error & Amplitude track live epochs.
   */
  private resolveSegmentMicroSelections(
    windowMode: 'rolling' | 'last-lock',
    windowStartSec: number,
    invSlope: number,
    cyclePeriodSec: number,
  ): Map<number, SegmentWindowMicroSelection> {
    const bySeg = new Map<number, CollatedMicroPassRecord[]>();
    for (const rec of this.microPasses) {
      let list = bySeg.get(rec.segmentId);
      if (!list) {
        list = [];
        bySeg.set(rec.segmentId, list);
      }
      list.push(rec);
    }

    const selections = new Map<number, SegmentWindowMicroSelection>();
    for (const [segId, list] of bySeg) {
      list.sort((a, b) => a.passIndex - b.passIndex);
      const finalAll = list.filter((p) => p.isFinal);
      const finalHigh = finalAll.filter((p) => p.highConfidence);
      const inProgress = list.filter((p) => !p.isFinal);
      const latestInProgress = inProgress.length > 0 ? inProgress[inProgress.length - 1] : null;
      const inProgressBlocks = latestInProgress ? (latestInProgress.snapshot.accumulatedBlocks ?? 0) : 0;

      // Display finalized passes when any exist; otherwise display live accumulating pass #0
      const displayPasses = finalAll.length > 0 ? finalAll : list;
      const latestPass = displayPasses[displayPasses.length - 1];

      // High-confidence epoch pool: prefer finalized HIGH epochs; fall back to interim HIGH if none finalized yet
      const highPool = finalHigh.length > 0 ? finalHigh : inProgress.filter((p) => p.highConfidence);

      let activeHighPasses: CollatedMicroPassRecord[] = [];
      let deltaEvenSec = 0;
      let deltaOddSec = 0;

      if (highPool.length > 0) {
        if (windowMode === 'last-lock' || windowStartSec <= 0) {
          activeHighPasses = highPool;
        } else {
          const overlapping = highPool.filter((p) => {
            const epEndNom = p.snapshot.endTimeSec ?? (p.snapshot.endCycle + 1) * cyclePeriodSec;
            return epEndNom * invSlope >= windowStartSec - 1e-6;
          });
          activeHighPasses = overlapping.length > 0 ? overlapping : [highPool[highPool.length - 1]];
        }
        deltaEvenSec = computeArrayMedian(Float64Array.from(activeHighPasses, (p) => p.deltaEvenSec));
        deltaOddSec = computeArrayMedian(Float64Array.from(activeHighPasses, (p) => p.deltaOddSec));
      }

      selections.set(segId, {
        deltaEvenSec,
        deltaOddSec,
        activeHighPasses,
        displayPasses,
        inProgressBlocks: finalAll.length > 0 ? inProgressBlocks : 0,
        latestPass,
      });
    }

    return selections;
  }

  /**
   * Projects the current collated session into UI-ready Stages 1, 2, and 3 snapshots,
   * applying Stage 0 clock scaling, window-consensus repeating Micro shifts, and Witschi amplitude evaluation.
   */
  public project(options: PipelineCollationProjectionOptions): CollatedPipelineSnapshot {
    const { resolvedClock, fallbackConfig } = options;
    const testMode: WitschiTestMode = options.testMode ?? DEFAULT_WITSCHI_TEST_MODE;
    const liftAngleDeg = sanitizeLiftAngleDeg(options.liftAngleDeg ?? DEFAULT_LIFT_ANGLE_DEG, testMode);
    const horizonSec =
      options.horizonSec !== undefined && Number.isFinite(options.horizonSec) && options.horizonSec > 0 ? options.horizonSec : 0;
    const effectiveSlope = 1 + resolvedClock.appliedDriftPpm * PPM_TO_FRACTION;
    const invSlope = 1 / (effectiveSlope > 0 ? effectiveSlope : 1);

    const nominalFs = this.stage1Meta?.sampleRate ?? resolvedClock.nominalSampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
    const effectiveFs = resolvedClock.effectiveSampleRateHz > 0 ? resolvedClock.effectiveSampleRateHz : nominalFs * effectiveSlope;
    const bph = sanitizeWatchBph(this.latestPllState?.bph ?? this.latestStage2Fold?.bph ?? fallbackConfig?.bph) || DEFAULT_WATCH_BPH;
    const tickPeriodMs = bphToTickPeriodMs(bph) ?? DEFAULT_STAGE2_FALLBACK_TICK_PERIOD_MS;
    const nominalBeatIntervalSec = tickPeriodMs / MS_PER_SEC;
    const cyclePeriodMs = tickPeriodMs * STAGE2_BEATS_PER_CYCLE;
    const cyclePeriodSec = cyclePeriodMs / MS_PER_SEC;
    const bootstrapBeats = this.latestStage2Fold?.bootstrapBeats ?? fallbackConfig?.bootstrapBeats ?? DEFAULT_RADON_BOOTSTRAP_BEATS;
    const bootstrapCycles = Math.max(2, Math.ceil(bootstrapBeats / STAGE2_BEATS_PER_CYCLE));

    const rawDurationSec = Math.max(
      this.stage1Meta?.durationSec ?? 0,
      this.latestStage2Fold?.durationSec ?? 0,
      this.blocks.length > 0 ? this.blocks[this.blocks.length - 1].endTimeSec : 0,
    );
    const calibratedDurationSec = rawDurationSec * invSlope;

    // --- Stage 1 View ---
    const stage1: Stage1StreamMeta = this.stage1Meta
      ? {
          ...this.stage1Meta,
          sampleRate: effectiveFs,
          frameRateHz: effectiveFs / Math.max(1, this.stage1Meta.hopSize),
          durationSec: calibratedDurationSec,
        }
      : {
          sampleRate: effectiveFs,
          durationSec: calibratedDurationSec,
          fftSize: 128,
          hopSize: Math.max(12, Math.round(nominalFs / DEFAULT_STAGE2_FOLD_RATE_HZ)),
          frameRateHz: effectiveFs / Math.max(12, Math.round(nominalFs / DEFAULT_STAGE2_FOLD_RATE_HZ)),
          numFrames: 0,
          fMinHz: fallbackConfig?.fMinHz ?? DEFAULT_STAGE1_FMIN_HZ,
          fMaxHz: fallbackConfig?.fMaxHz ?? DEFAULT_STAGE1_FMAX_HZ,
          whiteningGamma: fallbackConfig?.whiteningGamma ?? DEFAULT_WHITENING_GAMMA,
          windowDurationMs: fallbackConfig?.windowDurationMs ?? DEFAULT_STAGE1_WINDOW_DURATION_MS,
          activePassbandBins: Math.max(
            1,
            Math.ceil(((fallbackConfig?.fMaxHz ?? DEFAULT_STAGE1_FMAX_HZ) * 128) / nominalFs) -
              Math.floor(((fallbackConfig?.fMinHz ?? DEFAULT_STAGE1_FMIN_HZ) * 128) / nominalFs) +
              1,
          ),
        };

    // --- Stage 2 View ---
    const stage2: SubEpochFoldingResult = this.latestStage2Fold
      ? {
          ...this.latestStage2Fold,
          durationSec: calibratedDurationSec,
          radonRateSPerDay: this.latestStage2Fold.hasGlobalEpochLock
            ? roundTo(this.latestStage2Fold.radonRateSPerDay + resolvedClock.appliedBiasSPerDay, 2)
            : 0,
        }
      : {
          bph,
          durationSec: calibratedDurationSec,
          tickPeriodMs,
          cyclePeriodMs,
          bootstrapBeats,
          bootstrapCycles,
          candidateStartCycle: 0,
          candidateEndCycle: Math.max(0, bootstrapCycles - 1),
          radonCandidateAttempts: 0,
          numBeatsTotal: Math.max(0, Math.floor(calibratedDurationSec / nominalBeatIntervalSec)),
          masterFoldedProfile: new Float64Array(Math.max(64, Math.round(cyclePeriodSec * DEFAULT_STAGE2_FOLD_RATE_HZ))),
          masterBaselineFloor: 0,
          lockedPhaseMs: 0,
          secondaryLockedPhaseMs: 0,
          foldedBeatErrorMs: 0,
          coherentSnrGainDb: roundTo(10 * Math.log10(Math.max(1, bootstrapBeats)), 2),
          foldedPeakSnrDb: 0,
          twoPeakConcentration: 0,
          peakCorridorMs: fallbackConfig?.peakCorridorMs ?? DEFAULT_STAGE2_PEAK_CORRIDOR_MS,
          combCancellationEnabled: fallbackConfig?.combCancellationEnabled ?? DEFAULT_STAGE2_COMB_CANCELLATION_ENABLED,
          combMaxHarmonic: fallbackConfig?.combMaxHarmonic ?? deriveCombMaxHarmonic(cyclePeriodMs),
          cancelledCombHarmonics: [],
          combSuppressionDb: 0,
          hasGlobalEpochLock: false,
          radonRateSPerDay: 0,
        };

    // --- Preliminary Window Bounds for Repeating Micro-Epoch Filtering ---
    const windowMode = options.windowMode ?? 'rolling';
    const latestLockSegmentId = this.beats.length > 0 ? this.beats[this.beats.length - 1].segmentId : null;
    const latestBlock = this.blocks.length > 0 ? this.blocks[this.blocks.length - 1] : null;
    const isCurrentlyLocked = latestBlock?.state === 'locked';
    const rawMaxBeatCalSec = this.beats.length > 0 ? this.beats[this.beats.length - 1].nominalArrivalSec * invSlope : 0;
    const prelimElapsedSec = Math.max(calibratedDurationSec, rawMaxBeatCalSec);
    const prelimAnchorEndSec =
      options.anchorToLatestBeat && isCurrentlyLocked && this.beats.length > 0 ? rawMaxBeatCalSec : prelimElapsedSec;
    const prelimWindowStartSec =
      windowMode === 'rolling' && horizonSec > 0 && prelimAnchorEndSec > horizonSec ? prelimAnchorEndSec - horizonSec : 0;

    // Resolve window-aligned Micro epoch consensus per segment
    const segmentMicroSelections = this.resolveSegmentMicroSelections(windowMode, prelimWindowStartSec, invSlope, cyclePeriodSec);

    // --- Calibrated Beat Projection + Uniform Window Consensus Micro Shifts + Horizon Filtering ---
    const calibratedBeats = this.beats.map((b) => {
      const segMicro = segmentMicroSelections.get(b.segmentId);
      const shiftSec = segMicro ? (b.parity === 'even' ? segMicro.deltaEvenSec : segMicro.deltaOddSec) : 0;
      const arrivalCalSec = (b.nominalArrivalSec + shiftSec) * invSlope;
      return { beat: b, arrivalCalSec };
    });

    const maxBeatCalSec = calibratedBeats.length > 0 ? calibratedBeats[calibratedBeats.length - 1].arrivalCalSec : 0;
    const elapsedSec = Math.max(calibratedDurationSec, maxBeatCalSec);

    let lastLockStartSec = 0;
    let lastLockEndSec = 0;
    let lastLockDurationSec = 0;
    if (latestLockSegmentId !== null) {
      let minSegBlockStart = Infinity;
      let maxSegBlockEnd = -Infinity;
      for (const blk of this.blocks) {
        if (blk.state === 'locked' && blk.beats.some((b) => b.segmentId === latestLockSegmentId)) {
          const s = blk.startTimeSec * invSlope;
          const e = blk.endTimeSec * invSlope;
          if (s < minSegBlockStart) minSegBlockStart = s;
          if (e > maxSegBlockEnd) maxSegBlockEnd = e;
        }
      }
      if (!Number.isFinite(minSegBlockStart)) {
        for (const entry of calibratedBeats) {
          if (entry.beat.segmentId === latestLockSegmentId) {
            minSegBlockStart = entry.arrivalCalSec;
            break;
          }
        }
      }
      if (!Number.isFinite(maxSegBlockEnd)) {
        maxSegBlockEnd = maxBeatCalSec;
      }
      lastLockStartSec = Number.isFinite(minSegBlockStart) ? minSegBlockStart : 0;
      lastLockEndSec = Number.isFinite(maxSegBlockEnd) ? maxSegBlockEnd : lastLockStartSec;
      const effectiveLockEnd = isCurrentlyLocked ? Math.max(elapsedSec, lastLockEndSec) : lastLockEndSec;
      lastLockDurationSec = Math.max(0, effectiveLockEnd - lastLockStartSec);
    }

    let windowStartSec = 0;
    let visibleBeats: typeof calibratedBeats;

    if (windowMode === 'last-lock') {
      windowStartSec = latestLockSegmentId !== null ? lastLockStartSec : 0;
      visibleBeats = latestLockSegmentId !== null ? calibratedBeats.filter((entry) => entry.beat.segmentId === latestLockSegmentId) : [];
    } else {
      const anchorEndSec = options.anchorToLatestBeat && isCurrentlyLocked && calibratedBeats.length > 0 ? maxBeatCalSec : elapsedSec;
      windowStartSec = horizonSec > 0 && anchorEndSec > horizonSec ? anchorEndSec - horizonSec : 0;
      visibleBeats = windowStartSec > 0 ? calibratedBeats.filter((entry) => entry.arrivalCalSec >= windowStartSec - 1e-6) : calibratedBeats;
    }
    const windowEndSec = Math.max(windowStartSec, elapsedSec);

    const points: WatchBeatDataPoint[] = buildWatchBeatDataPointsFromTimestamps(
      visibleBeats.map((v) => v.arrivalCalSec),
      visibleBeats.map((v) => v.beat.amplitude),
      nominalBeatIntervalSec,
      visibleBeats.map((v) => v.beat.segmentId),
      visibleBeats.map((v) => v.beat.gridIndex),
      visibleBeats.map((v) => v.beat.parity),
    );

    // Build contiguous clipped lock timeline over [windowStartSec, windowEndSec]
    const lockTimeline = this.buildClippedLockTimeline(windowStartSec, windowEndSec, invSlope, points, visibleBeats);
    const totalTimelineDurationSec = lockTimeline.reduce((sum, seg) => sum + seg.durationSec, 0);
    const lockedDurationSec = lockTimeline.filter((seg) => seg.state === 'locked').reduce((sum, seg) => sum + seg.durationSec, 0);

    const numPts = points.length;
    const evenBeatCount = points.filter((pt) => pt.parity === 'even').length;
    const oddBeatCount = numPts - evenBeatCount;
    const devs = Float64Array.from(points, (pt) => pt.phaseDeviationMs);
    const phaseSpreadMadMs = numPts > 0 ? roundTo(computeMadSigma(devs, computeArrayMedian(devs)) / MAD_TO_STD_FACTOR, 4) : 0;
    const sumNcc = visibleBeats.reduce((sum, v) => sum + v.beat.ncc, 0);
    const meanMatchedFilterCorr = numPts > 0 ? roundTo(sumNcc / numPts, 4) : 0;
    const lockRatio =
      numPts > 0 && totalTimelineDurationSec > 0 ? roundTo(clamp(lockedDurationSec / totalTimelineDurationSec, 0, 1), 4) : 0;
    const lockAcquisitionTimeSec = numPts > 0 ? roundTo(points[0].arrivalTimeSec, 3) : null;

    // --- Stage 3 Repeating Micro-Epoch Summary & Amplitude Evaluation ---
    const visibleSegmentIds = new Set(visibleBeats.map((v) => v.beat.segmentId));
    const chosenSegSelections = [...segmentMicroSelections.entries()]
      .filter(([segId]) => visibleSegmentIds.size === 0 || visibleSegmentIds.has(segId))
      .map(([, sel]) => sel);
    const effectiveSegSelections = chosenSegSelections.length > 0 ? chosenSegSelections : [...segmentMicroSelections.values()];

    const allDisplayPasses = effectiveSegSelections.flatMap((s) => s.displayPasses);
    const allMicroFolds: MicroOnsetFoldSnapshot[] = allDisplayPasses.map((p) => p.snapshot);
    const activeHighPasses = effectiveSegSelections.flatMap((s) => s.activeHighPasses);
    const activeHighSnapshots = activeHighPasses.map((p) => p.snapshot);

    const lastSegId =
      visibleBeats.length > 0
        ? visibleBeats[visibleBeats.length - 1].beat.segmentId
        : this.beats.length > 0
          ? this.beats[this.beats.length - 1].segmentId
          : -1;
    const lastSegSelection = lastSegId >= 0 ? segmentMicroSelections.get(lastSegId) : undefined;

    const microOnsetActive = allMicroFolds.length > 0 && segmentMicroSelections.size > 0;
    const microConvergedEpochCount = activeHighPasses.length;
    const microInProgressBlocks = lastSegSelection?.inProgressBlocks ?? 0;

    let microBeatErrorConfidence: MicroBeatErrorConfidence = 'none';
    let microXcorrSimilarity = 0;
    let evenBurstSpanMs = 0;
    let oddBurstSpanMs = 0;
    let microEpochBeatErrorSpreadMs = 0;

    if (microOnsetActive) {
      const summarySource = activeHighPasses.length > 0 ? activeHighPasses : allDisplayPasses;
      microBeatErrorConfidence = activeHighPasses.length > 0 ? 'high' : 'low';
      microXcorrSimilarity = roundTo(computeArrayMedian(Float64Array.from(summarySource, (a) => a.xcorrSimilarity)), 4);
      evenBurstSpanMs = roundTo(computeArrayMedian(Float64Array.from(summarySource, (a) => a.evenBurstSpanMs)), 2);
      oddBurstSpanMs = roundTo(computeArrayMedian(Float64Array.from(summarySource, (a) => a.oddBurstSpanMs)), 2);

      // Empirical Beat Error uncertainty across converged epochs:
      // - K >= 2 independent epochs: Student-t 95% SE of epoch beat errors
      // - K == 1 epoch: split-half discrepancy |BE_A - BE_B| from Gate 1
      if (activeHighPasses.length >= 2) {
        const k = activeHighPasses.length;
        const bes = activeHighPasses.map((p) => p.snapshot.beatErrorMs);
        const mean = bes.reduce((s, v) => s + v, 0) / k;
        const sumSq = bes.reduce((s, v) => s + (v - mean) ** 2, 0);
        const sampleStd = Math.sqrt(sumSq / (k - 1));
        const tCrit = studentTQuantile(STAGE4_CONFIDENCE_T_QUANTILE_P, k - 1);
        microEpochBeatErrorSpreadMs = roundTo(tCrit * (sampleStd / Math.sqrt(k)), 4);
      } else if (activeHighPasses.length === 1) {
        const dBe = activeHighPasses[0].gates?.splitHalfBeatErrorDiffMs;
        if (dBe !== undefined && Number.isFinite(dBe) && dBe < 50) {
          microEpochBeatErrorSpreadMs = roundTo(dBe, 4);
        }
      }
    }

    // Prefer the latest converged epoch of the current segment as representative fold
    let microRepresentativeFold: MicroOnsetFoldSnapshot | null = null;
    if (allMicroFolds.length > 0) {
      microRepresentativeFold = allMicroFolds.reduce((best, cand) => {
        const score = (f: MicroOnsetFoldSnapshot) =>
          (f.segmentId === lastSegId ? 1e7 : 0) +
          (f.highConfidence ? 1e5 : 0) +
          (f.passIndex ?? 0) * 1000 +
          f.cycleCount * 10 +
          f.xcorrSimilarity;
        return score(cand) >= score(best) ? cand : best;
      });
    }

    // Reactive Witschi Amplitude & 2.5 ms STFT floor evaluation
    const amplitude = computeWitschiAmplitude({
      epochs: activeHighSnapshots.length > 0 ? activeHighSnapshots : allMicroFolds,
      testMode,
      liftAngleDeg,
    });

    // --- Calibrated PLL State Snapshot ---
    const basePll: TimegrapherPllState =
      this.latestPllState ??
      ({
        bph,
        nominalBeatIntervalSec,
        cyclePeriodSec,
        kalmanBaseTimeSec: 0,
        kalmanPeriodSec: nominalBeatIntervalSec,
        kalmanParityOffsetSec: 0,
        kalmanState: new State({
          mean: [[0], [nominalBeatIntervalSec], [0]],
          covariance: makeInitialKalmanCovariance(nominalBeatIntervalSec * (DEFAULT_STAGE3_INIT_RATE_STD_S_PER_DAY / SECONDS_PER_DAY)),
          index: 0,
        }),
        refCycle: 0,
        driftRateSPerDay: 0,
        beatErrorMs: 0,
        lockState: 'searching',
        hasGlobalEpochLock: false,
        segmentLockedBlocks: 0,
        consecutiveMissBlocks: 0,
        bootstrapBeats,
        bootstrapCycles,
        radonBootstrapCount: 0,
        hasFrozenTemplate: false,
        stage2ClosedLoopFoldCount: 0,
      } satisfies TimegrapherPllState);

    const calPeriodSec = basePll.kalmanPeriodSec * invSlope;
    const calRateSPerDay =
      numPts > 0 ? roundTo(((nominalBeatIntervalSec - calPeriodSec) / nominalBeatIntervalSec) * SECONDS_PER_DAY, 2) : 0;
    const macroCentroidBeatErrorMs = numPts > 0 ? roundTo(Math.abs(basePll.kalmanParityOffsetSec * invSlope) * MS_PER_SEC, 3) : 0;
    const microParityOffsetSec = lastSegSelection
      ? (basePll.kalmanParityOffsetSec + (lastSegSelection.deltaOddSec - lastSegSelection.deltaEvenSec)) * invSlope
      : basePll.kalmanParityOffsetSec * invSlope;
    const kalmanLockedBeatErrorMs = numPts > 0 ? roundTo(Math.abs(microParityOffsetSec) * MS_PER_SEC, 3) : 0;

    const projectedPll: TimegrapherPllState = {
      ...basePll,
      kalmanBaseTimeSec: (basePll.kalmanBaseTimeSec + (lastSegSelection?.deltaEvenSec ?? 0)) * invSlope,
      kalmanPeriodSec: calPeriodSec,
      kalmanParityOffsetSec: microParityOffsetSec,
      driftRateSPerDay: calRateSPerDay,
      beatErrorMs: kalmanLockedBeatErrorMs,
      lockState: numPts > 0 ? basePll.lockState : 'searching',
    };

    const stage3: WatchBeatPointExtractionResult = {
      bph,
      bootstrapBeats,
      bootstrapCycles,
      nominalBeatIntervalSec,
      cyclePeriodMs: roundTo(cyclePeriodMs, 3),
      stage2ClosedLoopFoldCount: this.stage2ClosedLoopFoldCount,
      kalmanAlignedRowsCount: this.kalmanAlignedRowsCount,
      totalBeats: numPts,
      evenBeatCount,
      oddBeatCount,
      phaseSpreadMadMs,
      meanMatchedFilterCorr,
      kalmanLockedRateSPerDay: calRateSPerDay,
      kalmanLockedBeatErrorMs,
      macroCentroidBeatErrorMs,
      microOnsetActive,
      microSuperFoldCount: allMicroFolds.length,
      microConvergedEpochCount,
      microEpochBeatErrorSpreadMs,
      microInProgressBlocks,
      microBeatErrorConfidence,
      microXcorrSimilarity,
      evenBurstSpanMs,
      oddBurstSpanMs,
      microSuperFolds: allMicroFolds,
      microRepresentativeFold,
      microGates: microRepresentativeFold?.gates ?? lastSegSelection?.latestPass.gates ?? null,
      microFallbackToCentroid: microOnsetActive ? microBeatErrorConfidence !== 'high' : false,
      amplitude,
      lockedBeatCount: numPts,
      lockRatio,
      lockAcquisitionTimeSec,
      lockTimeline,
      points,
      pllState: projectedPll,
    };

    // --- Visual-Only 0x Unfolded Beats (Projected into Folded t0BySeg Frame; Never Used by OLS) ---
    const foldedT0BySeg = new Map<number, number>();
    for (const pt of points) {
      const segId = pt.segmentId ?? 0;
      if (!foldedT0BySeg.has(segId)) {
        foldedT0BySeg.set(segId, pt.nominalTimeSec - pt.beatIndex * nominalBeatIntervalSec);
      }
    }

    const calibratedUnfolded = this.unfoldedBeats
      .map((b) => {
        const segMicro = segmentMicroSelections.get(b.segmentId);
        const shiftSec = segMicro ? (b.parity === 'even' ? segMicro.deltaEvenSec : segMicro.deltaOddSec) : 0;
        const arrivalCalSec = (b.nominalArrivalSec + shiftSec) * invSlope;
        return { beat: b, arrivalCalSec };
      })
      .filter((entry) => {
        if (windowMode === 'last-lock') {
          return latestLockSegmentId !== null && entry.beat.segmentId === latestLockSegmentId;
        }
        return windowStartSec <= 0 || entry.arrivalCalSec >= windowStartSec - 1e-6;
      });

    const fallbackOffsetsBySeg = new Map<number, number[]>();
    for (const { beat, arrivalCalSec } of calibratedUnfolded) {
      if (foldedT0BySeg.has(beat.segmentId)) continue;
      const offset = arrivalCalSec - beat.gridIndex * nominalBeatIntervalSec;
      const list = fallbackOffsetsBySeg.get(beat.segmentId);
      if (list) list.push(offset);
      else fallbackOffsetsBySeg.set(beat.segmentId, [offset]);
    }
    for (const [segId, offsets] of fallbackOffsetsBySeg) {
      foldedT0BySeg.set(segId, computeArrayMedian(offsets));
    }

    const unfoldedBeats: WatchBeatDataPoint[] = calibratedUnfolded.map(({ beat, arrivalCalSec }) => {
      const t0 = foldedT0BySeg.get(beat.segmentId) ?? 0;
      const nominalTimeSec = t0 + beat.gridIndex * nominalBeatIntervalSec;
      return {
        beatIndex: beat.gridIndex,
        parity: beat.parity,
        segmentId: beat.segmentId,
        arrivalTimeSec: roundTo(arrivalCalSec, 6),
        nominalTimeSec: roundTo(nominalTimeSec, 6),
        phaseDeviationMs: roundTo((nominalTimeSec - arrivalCalSec) * MS_PER_SEC, 4),
        peakAmplitude: roundTo(beat.amplitude, 5),
      };
    });

    const segmentOnsetShifts = new Map<number, SegmentOnsetShift>();
    for (const [segId, sel] of segmentMicroSelections) {
      segmentOnsetShifts.set(segId, { evenSec: sel.deltaEvenSec * invSlope, oddSec: sel.deltaOddSec * invSlope });
    }

    return {
      stage1,
      stage2,
      stage3,
      clock: resolvedClock,
      segmentOnsetShifts,
      unfoldedBeats,
      windowStartSec: roundTo(windowStartSec, 4),
      windowEndSec: roundTo(windowEndSec, 4),
      elapsedSec: roundTo(elapsedSec, 4),
      sessionTotalBeats: this.totalSessionBeatsCount,
      stage2IsLiveBlock: Boolean(this.latestStage2Fold?.isLiveBlockFold),
      latestLockSegmentId,
      lastLockDurationSec: roundTo(lastLockDurationSec, 3),
    };
  }

  private buildClippedLockTimeline(
    windowStartSec: number,
    windowEndSec: number,
    invSlope: number,
    points: readonly WatchBeatDataPoint[],
    visibleBeats: readonly { beat: StreamedMacroBeat; arrivalCalSec: number }[],
  ): BeatLockTimelineSegment[] {
    const makeSearching = (t0: number, t1: number): BeatLockTimelineSegment => {
      const start = roundTo(t0, 3);
      const end = roundTo(Math.max(t0, t1), 3);
      return {
        state: 'searching',
        startTimeSec: start,
        endTimeSec: end,
        durationSec: roundTo(Math.max(0, end - start), 3),
        beatCount: 0,
      };
    };

    if (this.blocks.length === 0) {
      return [makeSearching(windowStartSec, windowEndSec)];
    }

    const clippedBlocks: Array<{ state: 'locked' | 'searching'; startSec: number; endSec: number; blockIdx: number }> = [];
    for (const blk of this.blocks) {
      const s = blk.startTimeSec * invSlope;
      const e = blk.endTimeSec * invSlope;
      if (e <= windowStartSec || s >= windowEndSec) continue;
      clippedBlocks.push({
        state: blk.state,
        startSec: Math.max(windowStartSec, s),
        endSec: Math.min(windowEndSec, e),
        blockIdx: blk.blockIdx,
      });
    }

    if (clippedBlocks.length === 0) {
      return [makeSearching(windowStartSec, windowEndSec)];
    }

    const runs: Array<{ state: 'locked' | 'searching'; startSec: number; endSec: number; blockIndices: Set<number> }> = [];
    for (const cb of clippedBlocks) {
      const prev = runs[runs.length - 1];
      if (prev && prev.state === cb.state) {
        prev.endSec = Math.max(prev.endSec, cb.endSec);
        prev.blockIndices.add(cb.blockIdx);
      } else {
        runs.push({
          state: cb.state,
          startSec: cb.startSec,
          endSec: cb.endSec,
          blockIndices: new Set([cb.blockIdx]),
        });
      }
    }

    runs[0].startSec = windowStartSec;
    runs[runs.length - 1].endSec = Math.max(runs[runs.length - 1].endSec, windowEndSec);

    return runs.map((run): BeatLockTimelineSegment => {
      const startTimeSec = roundTo(run.startSec, 3);
      const endTimeSec = roundTo(Math.max(run.startSec, run.endSec), 3);
      if (run.state === 'searching') {
        return makeSearching(startTimeSec, endTimeSec);
      }
      let segBeatCount = 0;
      for (let i = 0; i < points.length; i++) {
        if (run.blockIndices.has(visibleBeats[i].beat.blockIdx)) {
          segBeatCount++;
        }
      }
      return {
        state: 'locked',
        startTimeSec,
        endTimeSec,
        durationSec: roundTo(Math.max(0, endTimeSec - startTimeSec), 3),
        beatCount: segBeatCount,
      };
    });
  }
}
