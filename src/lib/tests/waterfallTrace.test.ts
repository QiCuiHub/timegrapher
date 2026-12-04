import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RADON_BOOTSTRAP_BEATS,
  TimegrapherStreamProcessor,
  deriveCombMaxHarmonic,
  resolveBufferSampleClock,
  type WatchBeatDataPoint,
} from '../dsp_pipeline/main';
import { PipelineCollator, WaterfallTraceStore, type SegmentOnsetShift } from '../frontend/main';
import { parseWavPcmSamples } from '../recordRtcBridge';

test('Polished waterfall trace stays continuous through Micro onset convergence and matches the debug Stage 3/4 trace up to a constant offset', () => {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const rawBuf = fs.readFileSync(path.resolve(thisDir, '../test_signals/high_snr.wav'));
  const parsed = parseWavPcmSamples(rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength));
  assert.ok(parsed && parsed.samples.length > 0);

  const bph = 21600;
  const nominalPeriodSec = 3600 / bph;
  const config = {
    sampleRate: parsed.sampleRate,
    bph,
    windowDurationMs: 2.5,
    bootstrapBeats: DEFAULT_RADON_BOOTSTRAP_BEATS,
    combMaxHarmonic: deriveCombMaxHarmonic((2 * 3600000) / bph),
  };
  const resolvedClock = resolveBufferSampleClock({
    nominalSampleRateHz: parsed.sampleRate,
    stampedClock: undefined,
    config: { compensationMode: 'bypass', manualDriftPpm: 0 },
  });

  const proc = new TimegrapherStreamProcessor(config);
  const collator = new PipelineCollator();
  const trace = new WaterfallTraceStore(0);
  let sawNonZeroShift = false;

  // Live-like streaming: re-project after every chunk that produced events, exactly like TimegrapherPage
  const chunkSize = 1024;
  for (let off = 0; off < parsed.samples.length; off += chunkSize) {
    const chunk = Float32Array.from(parsed.samples.subarray(off, Math.min(parsed.samples.length, off + chunkSize)));
    const events = proc.pushPcm(chunk);
    if (events.length === 0 || !collator.ingest(events)) continue;
    const snap = collator.project({ resolvedClock, windowMode: 'rolling', horizonSec: 130, fallbackConfig: config });
    for (const s of snap.segmentOnsetShifts.values()) {
      if (Math.abs(s.evenSec) > 1e-3 || Math.abs(s.oddSec) > 1e-3) sawNonZeroShift = true;
    }
    trace.ingest({
      foldedBeats: snap.stage3.points,
      unfoldedBeats: snap.unfoldedBeats,
      segmentOnsetShifts: snap.segmentOnsetShifts,
      appliedClockDriftPpm: resolvedClock.appliedDriftPpm,
      nominalPeriodSec,
    });
  }

  // Fixture must exercise the bug: Micro converges mid-stream with a multi-ms onset shift
  assert.ok(sawNonZeroShift, 'high_snr.wav should converge Micro onset with a > 1 ms shift mid-stream');

  const debugSnap = collator.project({ resolvedClock, windowMode: 'rolling', horizonSec: 130, fallbackConfig: config });
  const debugFoldedByKey = new Map(debugSnap.stage3.points.map((p) => [`folded:${p.segmentId ?? 0}:${p.beatIndex}:${p.parity}`, p]));
  const debugUnfoldedByKey = new Map(debugSnap.unfoldedBeats.map((p) => [`unfolded:${p.segmentId ?? 0}:${p.beatIndex}:${p.parity}`, p]));
  assert.ok(trace.foldedDots.length >= 8, 'expected folded dots stamped across the clip');
  assert.ok(trace.unfoldedDots.length >= 40, 'expected 0x unfolded dots stamped across the clip');

  // Every stamped folded AND unfolded dot must sit on the debug trace (re-projected with final shifts) up to ONE shared offset
  const allOffsets: number[] = [];
  for (const d of trace.foldedDots) {
    const dbg = debugFoldedByKey.get(d.key);
    assert.ok(dbg, `debug projection missing ${d.key}`);
    allOffsets.push(trace.phaseMsOf(d) - dbg.phaseDeviationMs);
  }
  for (const d of trace.unfoldedDots) {
    const dbg = debugUnfoldedByKey.get(d.key);
    assert.ok(dbg, `debug projection missing ${d.key}`);
    allOffsets.push(trace.phaseMsOf(d) - dbg.phaseDeviationMs);
  }
  const spreadMs = Math.max(...allOffsets) - Math.min(...allOffsets);
  assert.ok(spreadMs < 0.01, `waterfall vs debug offset spread (folded + 0x) must be ~0 ms, got ${spreadMs.toFixed(3)} ms`);

  // No step discontinuities between consecutive same-parity folded dots
  for (const parity of ['even', 'odd'] as const) {
    const dots = trace.foldedDots.filter((d) => d.parity === parity);
    for (let i = 1; i < dots.length; i++) {
      const step = Math.abs(trace.phaseMsOf(dots[i]) - trace.phaseMsOf(dots[i - 1]));
      assert.ok(step < 3, `${parity} trace step ${step.toFixed(2)} ms at t=${dots[i].timeSec.toFixed(2)}s looks like a false lock loss`);
    }
  }
});

test('WaterfallTraceStore preserves vertical continuity across Stage 0 drift toggles and isolates per-segment anchors', () => {
  const nominalPeriodSec = 1 / 6;
  const store = new WaterfallTraceStore(0);

  const makeBeat = (
    segId: number,
    beatIndex: number,
    nominalArrivalSec: number,
    driftPpm: number,
    shiftSec: number,
  ): WatchBeatDataPoint => {
    const slope = 1 + driftPpm * 1e-6;
    const arrivalTimeSec = (nominalArrivalSec + shiftSec) / slope;
    return {
      beatIndex,
      parity: beatIndex % 2 === 0 ? 'even' : 'odd',
      segmentId: segId,
      arrivalTimeSec,
      nominalTimeSec: arrivalTimeSec,
      phaseDeviationMs: 0,
      peakAmplitude: 1,
    };
  };

  // Segment 0 at 0 ppm, zero Micro shift
  const seg0Shifts = new Map<number, SegmentOnsetShift>([[0, { evenSec: 0, oddSec: 0 }]]);
  const b0 = makeBeat(0, 0, 100.0, 0, 0);
  const b1 = makeBeat(0, 2, 100.0 + 2 * nominalPeriodSec, 0, 0);
  store.ingest({ foldedBeats: [b0, b1], unfoldedBeats: [], segmentOnsetShifts: seg0Shifts, appliedClockDriftPpm: 0, nominalPeriodSec });

  // Stage 0 locks at +50 ppm AND Micro converges simultaneously
  const driftPpm = 50;
  const slope = 1 + driftPpm * 1e-6;
  const shiftsAfter = new Map<number, SegmentOnsetShift>([[0, { evenSec: -0.009 / slope, oddSec: -0.007 / slope }]]);
  const b2 = makeBeat(0, 4, 100.0 + 4 * nominalPeriodSec, driftPpm, -0.009);
  store.ingest({
    foldedBeats: [makeBeat(0, 0, 100.0, driftPpm, -0.009), makeBeat(0, 2, 100.0 + 2 * nominalPeriodSec, driftPpm, -0.009), b2],
    unfoldedBeats: [],
    segmentOnsetShifts: shiftsAfter,
    appliedClockDriftPpm: driftPpm,
    nominalPeriodSec,
  });

  // Continuity between b1 (pre-lock/pre-micro) and b2 (post-lock/post-micro): expected drift over 0.333s at +50ppm is ~0.017 ms
  const stepAfterLockMs = Math.abs(store.phaseMsOf(store.foldedDots[2]) - store.phaseMsOf(store.foldedDots[1]));
  assert.ok(stepAfterLockMs < 0.05, `expected continuous trace across Stage 0 + Micro transition, got ${stepAfterLockMs.toFixed(4)} ms`);

  // Segment 1 starts in the same batch as a trailing segment 0 unfolded beat — anchors must remain isolated per segmentId
  const seg1Beat = makeBeat(1, 0, 120.05, driftPpm, 0);
  const trailingSeg0Unfolded = makeBeat(0, 6, 100.0 + 6 * nominalPeriodSec, driftPpm, -0.009);
  store.ingest({
    foldedBeats: [seg1Beat],
    unfoldedBeats: [trailingSeg0Unfolded],
    segmentOnsetShifts: shiftsAfter,
    appliedClockDriftPpm: driftPpm,
    nominalPeriodSec,
  });

  const stepSeg0Trailing = Math.abs(store.phaseMsOf(store.unfoldedDots[0]) - store.phaseMsOf(store.foldedDots[2]));
  assert.ok(stepSeg0Trailing < 0.05, `segment 0 anchor must not be clobbered by segment 1, got ${stepSeg0Trailing.toFixed(4)} ms`);
  assert.equal(store.phaseMsOf(store.foldedDots[3]), 0, 'new segment 1 anchors cleanly at 0 ms');
});
