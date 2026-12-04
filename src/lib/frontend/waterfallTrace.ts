import type { WatchBeatDataPoint } from '../dsp_pipeline/main';
import type { SegmentOnsetShift } from './types';

export interface WaterfallTraceDot {
  key: string;
  parity: 'even' | 'odd';
  segmentId: number;
  /** Immutable arrival timestamp (sec) fixed at the moment the dot was stamped (drives sweep X) */
  timeSec: number;
  /** Immutable Micro-shift-free phase deviation (ms) relative to the fixed segment anchor */
  basePhaseMs: number;
}

export interface WaterfallTraceIngestInput {
  foldedBeats: readonly WatchBeatDataPoint[];
  unfoldedBeats: readonly WatchBeatDataPoint[];
  /** Per-segment Micro onset shifts currently baked into the incoming `arrivalTimeSec` values */
  segmentOnsetShifts?: ReadonlyMap<number, SegmentOnsetShift>;
  appliedClockDriftPpm: number;
  nominalPeriodSec: number;
  /** Dots stamped before this time (sec) are pruned (and may be re-stamped if they reappear) */
  pruneBeforeSec?: number;
}

function pruneOldDots(dots: WaterfallTraceDot[], cutoffSec: number, seenKeys: Set<string>): void {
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
 * Stamped-dot store behind the hardware-style sweep waterfall.
 *
 * Dots are stamped once on arrival so they never jump as the sweep advances. The one value that
 * is NOT final on arrival is the per-segment Micro onset shift: it is 0 until the segment's Micro
 * gates converge (several seconds after lock), then jumps to the onset-vs-centroid offset (often
 * 5-10 ms). Freezing it into each dot left a multi-ms step in the trace that looked like a lost
 * lock. Instead, dots store a shift-free phase and the *current* shift is applied at render time,
 * with its common-mode part (identical for Tick and Tock, so meaningless for a trace) removed.
 * This matches the debug Stage 3/4 waterfall up to a constant vertical offset.
 */
export class WaterfallTraceStore {
  public readonly unfoldedDots: WaterfallTraceDot[] = [];
  public readonly foldedDots: WaterfallTraceDot[] = [];
  private readonly seenKeys = new Set<string>();
  private readonly differentialShiftMs = new Map<number, { evenMs: number; oddMs: number }>();
  private readonly anchorT0BySeg = new Map<number, number>();
  private lastDriftPpm: number;

  constructor(initialDriftPpm = 0) {
    this.lastDriftPpm = initialDriftPpm;
  }

  public reset(driftPpm = 0): void {
    this.unfoldedDots.length = 0;
    this.foldedDots.length = 0;
    this.seenKeys.clear();
    this.differentialShiftMs.clear();
    this.anchorT0BySeg.clear();
    this.lastDriftPpm = driftPpm;
  }

  /** Render-time phase (ms): stamped shift-free phase minus the segment's current differential Micro shift */
  public phaseMsOf(dot: WaterfallTraceDot): number {
    const diff = this.differentialShiftMs.get(dot.segmentId);
    if (!diff) return dot.basePhaseMs;
    return dot.basePhaseMs - (dot.parity === 'even' ? diff.evenMs : diff.oddMs);
  }

  public ingest(input: WaterfallTraceIngestInput): void {
    const { foldedBeats, unfoldedBeats, segmentOnsetShifts, appliedClockDriftPpm, nominalPeriodSec } = input;

    if (segmentOnsetShifts) {
      this.differentialShiftMs.clear();
      for (const [segId, s] of segmentOnsetShifts) {
        const commonSec = 0.5 * (s.evenSec + s.oddSec);
        this.differentialShiftMs.set(segId, { evenMs: (s.evenSec - commonSec) * 1000, oddMs: (s.oddSec - commonSec) * 1000 });
      }
    }

    if (foldedBeats.length === 0 && unfoldedBeats.length === 0) {
      this.lastDriftPpm = appliedClockDriftPpm;
      return;
    }

    const shiftSecOf = (segId: number, parity: 'even' | 'odd'): number => {
      const s = segmentOnsetShifts?.get(segId);
      return s ? (parity === 'even' ? s.evenSec : s.oddSec) : 0;
    };

    const shiftFreeTimeOf = (b: WatchBeatDataPoint): number => b.arrivalTimeSec - shiftSecOf(b.segmentId ?? 0, b.parity);

    // Keep vertical continuity if Stage 0 clock drift compensation locks or toggles mid-stream
    if (this.anchorT0BySeg.size > 0 && Math.abs(appliedClockDriftPpm - this.lastDriftPpm) > 1e-6) {
      const oldSlope = 1 + this.lastDriftPpm * 1e-6;
      const newSlope = 1 + appliedClockDriftPpm * 1e-6;
      const latestU = unfoldedBeats.length > 0 ? shiftFreeTimeOf(unfoldedBeats[unfoldedBeats.length - 1]) : 0;
      const latestF = foldedBeats.length > 0 ? shiftFreeTimeOf(foldedBeats[foldedBeats.length - 1]) : 0;
      const latestT = Math.max(latestU, latestF);
      if (newSlope > 0 && oldSlope > 0 && latestT > 0) {
        const deltaT0 = latestT * (1 - newSlope / oldSlope);
        for (const [segId, t0] of this.anchorT0BySeg) {
          this.anchorT0BySeg.set(segId, t0 + deltaT0);
        }
      }
    }
    this.lastDriftPpm = appliedClockDriftPpm;

    const stampBatch = (tier: 'unfolded' | 'folded', incoming: readonly WatchBeatDataPoint[], target: WaterfallTraceDot[]) => {
      for (let i = 0; i < incoming.length; i++) {
        const b = incoming[i];
        const segId = b.segmentId ?? 0;
        const key = `${tier}:${segId}:${b.beatIndex}:${b.parity}`;
        if (this.seenKeys.has(key)) continue;

        const shiftFreeArrivalSec = shiftFreeTimeOf(b);
        let anchorT0 = this.anchorT0BySeg.get(segId);
        if (anchorT0 === undefined) {
          anchorT0 = shiftFreeArrivalSec - b.beatIndex * nominalPeriodSec;
          this.anchorT0BySeg.set(segId, anchorT0);
        }

        this.seenKeys.add(key);
        target.push({
          key,
          parity: b.parity,
          segmentId: segId,
          timeSec: shiftFreeArrivalSec,
          basePhaseMs: (anchorT0 + b.beatIndex * nominalPeriodSec - shiftFreeArrivalSec) * 1000,
        });
      }
    };

    // Anchor on high-quality folded beats first when available, then stamp 0x unfolded beats in the same frame
    stampBatch('folded', foldedBeats, this.foldedDots);
    stampBatch('unfolded', unfoldedBeats, this.unfoldedDots);

    if (input.pruneBeforeSec !== undefined && Number.isFinite(input.pruneBeforeSec)) {
      pruneOldDots(this.unfoldedDots, input.pruneBeforeSec, this.seenKeys);
      pruneOldDots(this.foldedDots, input.pruneBeforeSec, this.seenKeys);
    }
  }
}
