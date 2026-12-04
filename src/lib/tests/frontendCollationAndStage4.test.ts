import test from 'node:test';
import assert from 'node:assert/strict';
import kalmanFilterPkg from 'kalman-filter';
import {
  PipelineStreamEvent,
  ResolvedBufferSampleClock,
  STFT_BEAT_ERROR_CENTROID_FLOOR_MS,
  STFT_BEAT_ERROR_CFD_FLOOR_MS,
  Stage2FoldEvent,
  Stage3BlockEvent,
  Stage3MicroEvent,
  TimegrapherPllState,
  amplitudeDegToLiftTimeMs,
  makeInitialKalmanCovariance,
  resolveBufferSampleClock,
  streamClipThroughPipeline,
} from '../dsp_pipeline/main';
import {
  LiveTelemetryTracker,
  MAX_COLLATED_SESSION_BEATS,
  PipelineCollator,
  RawBeatTimestamp,
  regressWatchBeatPoints,
} from '../frontend/main';
import { synthesizeWatchTimegrapherPcm } from '../syntheticWatchPcm';

const { State } = kalmanFilterPkg;

function makeNominalClock(sampleRate = 48000): ResolvedBufferSampleClock {
  return {
    bufferDeviceLabel: null,
    nominalSampleRateHz: sampleRate,
    effectiveSampleRateHz: sampleRate,
    appliedDriftPpm: 0,
    appliedBiasSPerDay: 0,
    uncertaintyPpm: null,
    source: 'nominal',
  };
}

function makeDummyPll(bph = 21600): TimegrapherPllState {
  const nominalBeatIntervalSec = 3600 / bph;
  const kfState = new State({
    mean: [[0], [nominalBeatIntervalSec], [0]],
    covariance: makeInitialKalmanCovariance(nominalBeatIntervalSec * (40 / 86400)),
    index: 0,
  });
  return {
    bph,
    nominalBeatIntervalSec,
    cyclePeriodSec: 2 * nominalBeatIntervalSec,
    kalmanBaseTimeSec: 0,
    kalmanPeriodSec: nominalBeatIntervalSec,
    kalmanParityOffsetSec: 0,
    kalmanState: kfState,
    refCycle: 0,
    driftRateSPerDay: 0,
    beatErrorMs: 0,
    lockState: 'locked',
    hasGlobalEpochLock: true,
    segmentLockedBlocks: 1,
    consecutiveMissBlocks: 0,
    bootstrapBeats: 20,
    bootstrapCycles: 10,
    radonBootstrapCount: 1,
    hasFrozenTemplate: true,
    stage2ClosedLoopFoldCount: 1,
  };
}

// ============================================================================
// 1. STAGE 4 CONSENSUS-GATED PARITY-COUPLED OLS (stage4LinearRegression.ts)
// ============================================================================

test('Stage 4 LMS/MSAC consensus gate rejects 40% clustered bumps and single-parity outliers cleanly', () => {
  const bph = 21600;
  const T = 3600 / bph;
  const trueDrift = 10.0;
  const trueBeMs = 0.5;
  const slope = trueDrift / 86.4;

  const makeBlocks = (nBlocks: number) => {
    const pts = [];
    for (let b = 0; b < nBlocks; b++) {
      const tE = 1.2 + b * 16 * T;
      const tO = tE + T;
      pts.push(
        {
          beatIndex: 7 + b * 16,
          parity: 'even' as const,
          arrivalTimeSec: tE,
          nominalTimeSec: tE,
          phaseDeviationMs: slope * tE - trueBeMs * 0.5,
          peakAmplitude: 1,
        },
        {
          beatIndex: 8 + b * 16,
          parity: 'odd' as const,
          arrivalTimeSec: tO,
          nominalTimeSec: tO,
          phaseDeviationMs: slope * tO + trueBeMs * 0.5,
          peakAmplitude: 1,
        },
      );
    }
    return pts;
  };

  // 1) 40% clustered +4 ms bump (8 of 20 beats)
  const clust = makeBlocks(10);
  for (let i = 12; i < 20; i++) clust[i].phaseDeviationMs += 4.0;
  const rClust = regressWatchBeatPoints(clust, { bph });
  assert.equal(rClust.inlierCount, 12);
  assert.equal(rClust.outlierCount, 8);
  assert.ok(Math.abs(rClust.driftSecPerDay - trueDrift) < 0.2);
  assert.ok(Math.abs(rClust.beatErrorMs - trueBeMs) < 0.05);

  // 2) 5/10 odd beats shifted +4 ms (all 10 even beats clean)
  const oddCorrupt = makeBlocks(10);
  for (let b = 5; b < 10; b++) oddCorrupt[2 * b + 1].phaseDeviationMs += 4.0;
  const rOdd = regressWatchBeatPoints(oddCorrupt, { bph });
  assert.equal(rOdd.inlierCount, 15);
  assert.ok(Math.abs(rOdd.driftSecPerDay - trueDrift) < 0.2);
  assert.ok(Math.abs(rOdd.beatErrorMs - trueBeMs) < 0.05);
});

test('Stage 4 handles 3-inlier short clips, imbalanced parity, and symmetric all-odd beats cleanly', () => {
  const bph = 21600;
  const T = 3600 / bph;
  const slope = 10.0 / 86.4;

  // 1) 4-beat clip with 1 +5 ms outlier -> 3 clean inliers recover exact +10.0 s/d and 0.5 ms BE
  const short4 = [
    {
      beatIndex: 7,
      parity: 'even' as const,
      arrivalTimeSec: 1.2,
      nominalTimeSec: 1.2,
      phaseDeviationMs: slope * 1.2 - 0.25,
      peakAmplitude: 1,
    },
    {
      beatIndex: 8,
      parity: 'odd' as const,
      arrivalTimeSec: 1.2 + T,
      nominalTimeSec: 1.2 + T,
      phaseDeviationMs: slope * (1.2 + T) + 0.25,
      peakAmplitude: 1,
    },
    {
      beatIndex: 23,
      parity: 'even' as const,
      arrivalTimeSec: 1.2 + 16 * T,
      nominalTimeSec: 1.2 + 16 * T,
      phaseDeviationMs: slope * (1.2 + 16 * T) - 0.25,
      peakAmplitude: 1,
    },
    {
      beatIndex: 24,
      parity: 'odd' as const,
      arrivalTimeSec: 1.2 + 17 * T,
      nominalTimeSec: 1.2 + 17 * T,
      phaseDeviationMs: slope * (1.2 + 17 * T) + 0.25 + 5.0,
      peakAmplitude: 1,
    },
  ];
  const rShort = regressWatchBeatPoints(short4, { bph });
  assert.equal(rShort.inlierCount, 3);
  assert.ok(Math.abs(rShort.driftSecPerDay - 10.0) < 0.2);
  assert.ok(Math.abs(rShort.beatErrorMs - 0.5) < 0.05);

  // 2) All-odd beats with +3.0 ms offset report beatErrorMs = 0 (symmetric with all-even)
  const allOdd = Array.from({ length: 8 }, (_, b) => {
    const t = 1.2 + b * 16 * T + T;
    return {
      beatIndex: 8 + b * 16,
      parity: 'odd' as const,
      arrivalTimeSec: t,
      nominalTimeSec: t,
      phaseDeviationMs: slope * t + 3.0,
      peakAmplitude: 1,
    };
  });
  const rOddOnly = regressWatchBeatPoints(allOdd, { bph });
  assert.equal(rOddOnly.beatErrorMs, 0);
  assert.ok(Math.abs(rOddOnly.driftSecPerDay - 10.0) < 0.1);
});

test('Stage 4 preserves beatIndex & parity on RawBeatTimestamp[] and uses unrounded 21,600 BPH period', () => {
  const bph = 21600;
  const T = 3600 / bph;
  const actualT = T * (1 - 12.0 / 86400);

  // Block-sampled raw timestamps (beatIndex 7, 8, 23, 24, ...)
  const blockRaw: RawBeatTimestamp[] = [];
  for (let b = 0; b < 8; b++) {
    for (const off of [0, 1]) {
      const k = 7 + b * 16 + off;
      blockRaw.push({
        beatIndex: k,
        parity: off === 0 ? 'even' : 'odd',
        arrivalTimeSec: 0.1 + k * actualT + (off === 1 ? 0.0006 : 0),
      });
    }
  }
  const rBlock = regressWatchBeatPoints(blockRaw, { bph });
  assert.equal(rBlock.inlierCount, 16);
  assert.ok(Math.abs(rBlock.driftSecPerDay - 12.0) < 0.05);
  assert.ok(Math.abs(rBlock.beatErrorMs - 0.6) < 0.02);

  // 40 consecutive raw beats missing beat #20 in the middle
  const missingMid: RawBeatTimestamp[] = [];
  for (let k = 0; k < 40; k++) {
    if (k === 20) continue;
    missingMid.push({
      beatIndex: k,
      arrivalTimeSec: 0.1 + k * actualT + (k % 2 === 1 ? 0.0005 : 0),
    });
  }
  const rMid = regressWatchBeatPoints(missingMid, { bph });
  assert.equal(rMid.inlierCount, 39);
  assert.ok(Math.abs(rMid.driftSecPerDay - 12.0) < 0.05);
  assert.ok(Math.abs(rMid.beatErrorMs - 0.5) < 0.02);
});

test('Stage 4 handles duplicate timestamps safely, avoids large-timestamp S_xx cancellation, calibrates Student-t CI95, and propagates clockUncertaintyPpm in quadrature', () => {
  const bph = 21600;
  const T = 3600 / bph;
  const slope = 10.0 / 86.4;

  // 1) Duplicate timestamps must not throw
  const dup = [
    { beatIndex: 0, parity: 'even' as const, arrivalTimeSec: 1.0, nominalTimeSec: 1.0, phaseDeviationMs: 0, peakAmplitude: 1 },
    { beatIndex: 1, parity: 'odd' as const, arrivalTimeSec: 1.0, nominalTimeSec: 1.0, phaseDeviationMs: 0.5, peakAmplitude: 1 },
    { beatIndex: 2, parity: 'even' as const, arrivalTimeSec: 1.0, nominalTimeSec: 1.0, phaseDeviationMs: 0.1, peakAmplitude: 1 },
    { beatIndex: 3, parity: 'odd' as const, arrivalTimeSec: 1.0, nominalTimeSec: 1.0, phaseDeviationMs: 0.6, peakAmplitude: 1 },
  ];
  assert.equal(regressWatchBeatPoints(dup, { bph }).driftSecPerDay, 0);

  // 2) Large UNIX-epoch timestamps (1.7e9 s) retain valid non-zero CI95 and quadrature clock propagation
  const epochPts = [];
  for (let b = 0; b < 8; b++) {
    const tE = 1_700_000_000 + 1.2 + b * 16 * T;
    const tO = tE + T;
    const jit = (b % 2 === 0 ? 1 : -1) * 0.04;
    epochPts.push(
      {
        beatIndex: 7 + b * 16,
        parity: 'even' as const,
        arrivalTimeSec: tE,
        nominalTimeSec: tE,
        phaseDeviationMs: slope * (tE - 1_700_000_000) - 0.25 + jit,
        peakAmplitude: 1,
      },
      {
        beatIndex: 8 + b * 16,
        parity: 'odd' as const,
        arrivalTimeSec: tO,
        nominalTimeSec: tO,
        phaseDeviationMs: slope * (tO - 1_700_000_000) + 0.25 - jit,
        peakAmplitude: 1,
      },
    );
  }
  const rEpoch = regressWatchBeatPoints(epochPts, { bph });
  const rEpochUncertain = regressWatchBeatPoints(epochPts, { bph, clockUncertaintyPpm: 10.0 });
  assert.ok(Math.abs(rEpoch.driftSecPerDay - 10.0) < 0.2);
  assert.ok(rEpoch.confidence95SecPerDay > 0.05 && rEpoch.confidence95SecPerDay < 2.0);
  const expectedClockCi = 1.959963984540054 * 10.0 * 1e-6 * 86400; // ~1.693 s/d
  const expectedQuad = Math.hypot(rEpoch.confidence95SecPerDay, expectedClockCi);
  assert.ok(
    Math.abs(rEpochUncertain.confidence95SecPerDay - expectedQuad) < 0.05,
    `Expected quadrature CI95 ~${expectedQuad.toFixed(2)}, got ${rEpochUncertain.confidence95SecPerDay}`,
  );

  // 3) Student-t CI95 coverage on 4-beat (df=1) Gaussian clips
  let seed = 0x42424242;
  const randn = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const u1 = Math.max(1e-9, seed / 4294967296);
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * (seed / 4294967296));
  };
  let covered = 0;
  const trials = 200;
  for (let tr = 0; tr < trials; tr++) {
    const pts = [];
    for (let b = 0; b < 2; b++) {
      const tE = 1.2 + b * 16 * T;
      const tO = tE + T;
      pts.push(
        {
          beatIndex: 7 + b * 16,
          parity: 'even' as const,
          arrivalTimeSec: tE,
          nominalTimeSec: tE,
          phaseDeviationMs: slope * tE - 0.25 + 0.2 * randn(),
          peakAmplitude: 1,
        },
        {
          beatIndex: 8 + b * 16,
          parity: 'odd' as const,
          arrivalTimeSec: tO,
          nominalTimeSec: tO,
          phaseDeviationMs: slope * tO + 0.25 + 0.2 * randn(),
          peakAmplitude: 1,
        },
      );
    }
    const fit = regressWatchBeatPoints(pts, { bph });
    if (Math.abs(fit.driftSecPerDay - 10.0) <= fit.confidence95SecPerDay) covered++;
  }
  assert.ok(covered / trials >= 0.88, `Expected ~95% CI coverage, got ${((covered / trials) * 100).toFixed(1)}%`);
});

test('Stage 4 multi-segment fixed-effects OLS is immune to +80 ms jumps, tiny-BE parity swaps, and singleton segments', () => {
  const bph = 21600;
  const T = 3600 / bph;
  const trueDrift = 12.0;
  const slope = trueDrift / 86.4;
  const tinyBeMs = 0.1;

  const seg0 = [];
  const seg1 = [];
  for (let b = 0; b < 4; b++) {
    const t0 = 1.0 + b * 16 * T;
    const jit = (b % 2 === 0 ? 1 : -1) * 0.03;
    seg0.push(
      {
        beatIndex: 7 + b * 16,
        parity: 'even' as const,
        segmentId: 0,
        arrivalTimeSec: t0,
        nominalTimeSec: t0,
        phaseDeviationMs: slope * t0 - tinyBeMs * 0.5 + jit,
        peakAmplitude: 1,
      },
      {
        beatIndex: 8 + b * 16,
        parity: 'odd' as const,
        segmentId: 0,
        arrivalTimeSec: t0 + T,
        nominalTimeSec: t0 + T,
        phaseDeviationMs: slope * (t0 + T) + tinyBeMs * 0.5 - jit,
        peakAmplitude: 1,
      },
    );
    const t1 = 16.0 + b * 16 * T;
    seg1.push(
      {
        beatIndex: 97 + b * 16,
        parity: 'even' as const,
        segmentId: 1,
        arrivalTimeSec: t1,
        nominalTimeSec: t1,
        phaseDeviationMs: slope * t1 + 80.0 + tinyBeMs * 0.5 - jit,
        peakAmplitude: 1,
      },
      {
        beatIndex: 98 + b * 16,
        parity: 'odd' as const,
        segmentId: 1,
        arrivalTimeSec: t1 + T,
        nominalTimeSec: t1 + T,
        phaseDeviationMs: slope * (t1 + T) + 80.0 - tinyBeMs * 0.5 + jit,
        peakAmplitude: 1,
      },
    );
  }

  const fitBoth = regressWatchBeatPoints([...seg0, ...seg1], { bph });
  assert.equal(fitBoth.segments.length, 2);
  assert.equal(fitBoth.inlierCount, 16);
  assert.ok(Math.abs(fitBoth.driftSecPerDay - trueDrift) < 0.05);
  assert.ok(Math.abs(fitBoth.beatErrorMs - tinyBeMs) < 0.02);

  const singletonSeg2 = [
    {
      beatIndex: 200,
      parity: 'even' as const,
      segmentId: 2,
      arrivalTimeSec: 34.0,
      nominalTimeSec: 34.0,
      phaseDeviationMs: 50.0,
      peakAmplitude: 1,
    },
    {
      beatIndex: 201,
      parity: 'odd' as const,
      segmentId: 2,
      arrivalTimeSec: 34.0 + T,
      nominalTimeSec: 34.0 + T,
      phaseDeviationMs: 50.1,
      peakAmplitude: 1,
    },
  ];
  const fitWithSingleton = regressWatchBeatPoints([...seg0, ...seg1, ...singletonSeg2], { bph });
  assert.equal(fitWithSingleton.segments.length, 3);
  assert.equal(fitWithSingleton.driftSecPerDay, fitBoth.driftSecPerDay);
  assert.equal(fitWithSingleton.confidence95SecPerDay, fitBoth.confidence95SecPerDay);
});

// ============================================================================
// 2. DATA COLLATION (PipelineCollator)
// ============================================================================

test('PipelineCollator dynamically scales Stage 0 wall-clock (+50 ppm / Auto / Manual / Bypass) shifting Stage 4 rate by +4.32 s/d without re-streaming PCM', () => {
  const sampleRate = 48000;
  const pcm = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 7.0,
    bph: 21600,
    driftSecPerDay: 10.0,
    beatErrorMs: 0.35,
    injectOutlierBeatIndex: -1,
  });

  // Stream once into collator at nominal 48 kHz
  const events = streamClipThroughPipeline(pcm, { sampleRate, bph: 21600 });
  const collator = new PipelineCollator();
  collator.ingest(events);

  const clockBypass = resolveBufferSampleClock({
    nominalSampleRateHz: sampleRate,
    stampedClock: { deviceLabel: 'USB Mic', driftPpm: 50.0, uncertaintyPpm: 0.5 },
    config: { compensationMode: 'bypass', manualDriftPpm: -25.0 },
  });
  const clockAuto = resolveBufferSampleClock({
    nominalSampleRateHz: sampleRate,
    stampedClock: { deviceLabel: 'USB Mic', driftPpm: 50.0, uncertaintyPpm: 0.5 },
    config: { compensationMode: 'auto', manualDriftPpm: -25.0 },
  });
  const clockManual = resolveBufferSampleClock({
    nominalSampleRateHz: sampleRate,
    stampedClock: { deviceLabel: 'USB Mic', driftPpm: 50.0, uncertaintyPpm: 0.5 },
    config: { compensationMode: 'manual', manualDriftPpm: -25.0 },
  });

  const snapBypass = collator.project({ resolvedClock: clockBypass, horizonSec: 0 });
  const snapAuto = collator.project({ resolvedClock: clockAuto, horizonSec: 0 });
  const snapManual = collator.project({ resolvedClock: clockManual, horizonSec: 0 });

  const s4Bypass = regressWatchBeatPoints(snapBypass.stage3, { bph: 21600 });
  const s4Auto = regressWatchBeatPoints(snapAuto.stage3, { bph: 21600 });
  const s4Manual = regressWatchBeatPoints(snapManual.stage3, { bph: 21600 });

  // +50 ppm ADC clock => +4.32 s/day shift; -25 ppm manual => -2.16 s/day shift
  assert.ok(
    Math.abs(s4Auto.driftSecPerDay - s4Bypass.driftSecPerDay - 4.32) < 0.05,
    `Expected +4.32 s/d shift for +50 ppm Auto clock, got ${(s4Auto.driftSecPerDay - s4Bypass.driftSecPerDay).toFixed(3)}`,
  );
  assert.ok(
    Math.abs(s4Manual.driftSecPerDay - s4Bypass.driftSecPerDay - -2.16) < 0.05,
    `Expected -2.16 s/d shift for -25 ppm Manual clock, got ${(s4Manual.driftSecPerDay - s4Bypass.driftSecPerDay).toFixed(3)}`,
  );
  assert.equal(snapAuto.clock.source, 'measured');
  assert.equal(snapManual.clock.source, 'manual');
  assert.equal(snapBypass.clock.source, 'bypass');
});

test('PipelineCollator rolling horizon (15s / 60s) clips points & lockTimeline to [elapsed-H, elapsed] and re-centers phaseDeviationMs around 0 ms', () => {
  const bph = 21600;
  const T = 3600 / bph;
  const trueDrift = 60.0; // +60 s/day -> ~62.5 ms accumulated drift over 90 s
  const actualT = T * (1 - trueDrift / 86400);
  const trueBeSec = 0.0005;
  const pll = makeDummyPll(bph);

  const collator = new PipelineCollator();
  const totalBlocks = 34; // 34 blocks * 8 cycles * (1/3 s) ~= 90.67 s
  const blockEvents: PipelineStreamEvent[] = [];

  for (let b = 0; b < totalBlocks; b++) {
    const cStart = b * 8;
    const cEnd = cStart + 7;
    const cMid = Math.round(0.5 * (cStart + cEnd));
    const gridEven = 2 * cMid;
    const arrivalEven = 0.08 + gridEven * actualT;
    const arrivalOdd = arrivalEven + actualT + trueBeSec;
    const blk: Stage3BlockEvent = {
      blockIdx: b,
      cStart,
      cEnd,
      startTimeSec: cStart * (2 * T),
      endTimeSec: (cEnd + 1) * (2 * T),
      state: 'locked',
      beats: [
        {
          blockIdx: b,
          cStart,
          cEnd,
          kalmanPeriodSec: actualT,
          segmentId: 0,
          gridIndex: gridEven,
          parity: 'even',
          nominalArrivalSec: arrivalEven,
          amplitude: 1.0,
          ncc: 0.99,
        },
        {
          blockIdx: b,
          cStart,
          cEnd,
          kalmanPeriodSec: actualT,
          segmentId: 0,
          gridIndex: gridEven + 1,
          parity: 'odd',
          nominalArrivalSec: arrivalOdd,
          amplitude: 1.0,
          ncc: 0.99,
        },
      ],
      pllState: pll,
      stage2ClosedLoopFoldCount: b + 1,
      kalmanAlignedRowsCount: b,
      isPartialFlush: false,
    };
    blockEvents.push({ type: 'stage3-block', block: blk });
  }
  collator.ingest(blockEvents);

  const fullSnap = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0 });
  assert.equal(fullSnap.stage3.points.length, totalBlocks * 2);
  assert.equal(fullSnap.windowStartSec, 0);

  for (const horizonSec of [15, 60]) {
    const snap = collator.project({ resolvedClock: makeNominalClock(), horizonSec });
    const expectedStart = snap.elapsedSec - horizonSec;
    assert.ok(Math.abs(snap.windowStartSec - expectedStart) < 1e-3);
    assert.ok(snap.stage3.points.length > 4 && snap.stage3.points.length < fullSnap.stage3.points.length);
    assert.ok(snap.stage3.points.every((pt) => pt.arrivalTimeSec >= snap.windowStartSec - 1e-4));
    assert.ok(snap.stage3.lockTimeline.every((seg) => seg.startTimeSec >= snap.windowStartSec - 0.01));

    // Re-centered Y-axis: mean phaseDeviationMs inside the rolling window stays centered near 0 ms (not shifted by +40 ms!)
    const meanDev = snap.stage3.points.reduce((s, p) => s + p.phaseDeviationMs, 0) / snap.stage3.points.length;
    assert.ok(
      Math.abs(meanDev) < 1.0,
      `horizon=${horizonSec}s: expected phaseDeviationMs re-centered near 0 ms, got mean ${meanDev.toFixed(3)} ms`,
    );

    const s4 = regressWatchBeatPoints(snap.stage3, { bph });
    assert.ok(Math.abs(s4.driftSecPerDay - trueDrift) < 0.1, `horizon=${horizonSec}s: got rate ${s4.driftSecPerDay}`);
    assert.ok(Math.abs(s4.beatErrorMs - 0.5) < 0.02, `horizon=${horizonSec}s: got BE ${s4.beatErrorMs}`);
  }
});

test('PipelineCollator applies non-destructive Micro 3x shifts (1x -> 2x -> 3x) updating Beat Error while leaving OLS slope strictly invariant', () => {
  const bph = 21600;
  const T = 3600 / bph;
  const actualT = T * (1 - 14.0 / 86400);
  const pll = makeDummyPll(bph);
  const collator = new PipelineCollator();

  // Ingest 6 locked blocks with a 2.0 ms Macro centroid bias on Odd beats
  for (let b = 0; b < 6; b++) {
    const cStart = b * 8;
    const cEnd = cStart + 7;
    const cMid = Math.round(0.5 * (cStart + cEnd));
    const gridEven = 2 * cMid;
    const tE = 0.08 + gridEven * actualT;
    const tO = tE + actualT + 0.002; // 2.0 ms macro centroid bias
    collator.ingest([
      {
        type: 'stage3-block',
        block: {
          blockIdx: b,
          cStart,
          cEnd,
          startTimeSec: cStart * (2 * T),
          endTimeSec: (cEnd + 1) * (2 * T),
          state: 'locked',
          beats: [
            {
              blockIdx: b,
              cStart,
              cEnd,
              kalmanPeriodSec: actualT,
              segmentId: 0,
              gridIndex: gridEven,
              parity: 'even',
              nominalArrivalSec: tE,
              amplitude: 1,
              ncc: 0.99,
            },
            {
              blockIdx: b,
              cStart,
              cEnd,
              kalmanPeriodSec: actualT,
              segmentId: 0,
              gridIndex: gridEven + 1,
              parity: 'odd',
              nominalArrivalSec: tO,
              amplitude: 1,
              ncc: 0.99,
            },
          ],
          pllState: pll,
          stage2ClosedLoopFoldCount: b + 1,
          kalmanAlignedRowsCount: b,
          isPartialFlush: false,
        },
      },
    ]);
  }

  const baseSnap = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0 });
  const baseS4 = regressWatchBeatPoints(baseSnap.stage3, { bph });
  assert.ok(Math.abs(baseS4.beatErrorMs - 2.0) < 0.02);

  // Progressively upgrade Micro pass 0 from 1x -> 2x -> 3x (final) removing the 2.0 ms centroid bias to 0.40 ms
  const makeMicroEv = (cycles: number, isFinal: boolean, deltaOddSec: number, beMs: number): Stage3MicroEvent => ({
    segmentId: 0,
    passIndex: 0,
    isFinal,
    snapshot: {
      segmentId: 0,
      startCycle: 0,
      endCycle: cycles - 1,
      cycleCount: cycles,
      cyclePeriodMs: 1000 / 3,
      beatPeriodMs: 500 / 3,
      profile: new Float64Array(667),
      baselineSigma: 0.002,
      evenMacroPhaseMs: 60,
      oddMacroPhaseMs: 228.67,
      evenOnsetPhaseMs: 59,
      oddOnsetPhaseMs: 225.67 + beMs,
      evenBurstSpanMs: 8.0,
      oddBurstSpanMs: 8.0,
      xcorrSimilarity: 0.92,
      beatErrorMs: beMs,
      highConfidence: true,
    },
    segmentShift: { deltaEvenSec: -0.001, deltaOddSec },
    segmentSummary: { highConfidence: true, xcorrSimilarity: 0.92, evenBurstSpanMs: 8.0, oddBurstSpanMs: 8.0 },
  });

  for (const [cycles, isFinal, deltaOddSec, expectedBe] of [
    [8, false, -0.002, 1.0],
    [16, false, -0.0024, 0.6],
    [24, true, -0.0026, 0.4],
  ] as const) {
    collator.ingest([{ type: 'stage3-micro', micro: makeMicroEv(cycles, isFinal, deltaOddSec, expectedBe) }]);
    const snap = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0 });
    const s4 = regressWatchBeatPoints(snap.stage3, { bph });
    assert.equal(
      snap.stage3.microSuperFoldCount,
      1,
      'Upgrading passIndex 0 in-place must replace 1x -> 2x -> 3x without duplicating entries',
    );
    assert.equal(snap.stage3.microRepresentativeFold?.cycleCount, cycles);
    assert.ok(Math.abs(s4.beatErrorMs - expectedBe) < 0.02, `cycles=${cycles}: expected BE ${expectedBe} ms, got ${s4.beatErrorMs}`);
    assert.ok(
      Math.abs(s4.driftSecPerDay - baseS4.driftSecPerDay) < 1e-6,
      `Non-destructive Micro shift must leave within-segment OLS drift rate strictly invariant (${s4.driftSecPerDay} vs ${baseS4.driftSecPerDay})`,
    );
  }

  // Pure Fallback Policy: low-confidence Micro events must preserve Macro Centroid BE and expose gate diagnostics
  const lowEv: Stage3MicroEvent = {
    ...makeMicroEv(24, true, -0.0026, 0.4),
    snapshot: {
      ...makeMicroEv(24, true, -0.0026, 0.4).snapshot,
      highConfidence: false,
      fallbackToCentroid: true,
      gates: {
        splitHalfPassed: true,
        splitHalfBeatErrorDiffMs: 0.05,
        splitHalfLogCorr: 0.94,
        preOnsetPassed: true,
        preOnsetCoincZ: 1.1,
        preOnsetCrossZ: 0.4,
        clickPowerPassed: false,
        evenPeakCount: 1,
        oddPeakCount: 1,
        evenMaxZ: 120,
        oddMaxZ: 115,
        backgroundPassed: true,
        bgMaxZ: 2.8,
      },
    },
    segmentSummary: {
      highConfidence: false,
      xcorrSimilarity: 0.94,
      evenBurstSpanMs: 8.0,
      oddBurstSpanMs: 8.0,
      fallbackToCentroid: true,
    },
  };
  collator.ingest([{ type: 'stage3-micro', micro: lowEv }]);
  const lowSnap = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0 });
  const lowS4 = regressWatchBeatPoints(lowSnap.stage3, { bph });
  assert.equal(lowSnap.stage3.microBeatErrorConfidence, 'low');
  assert.equal(lowSnap.stage3.microFallbackToCentroid, true);
  assert.equal(lowSnap.stage3.microGates?.clickPowerPassed, false);
  assert.ok(Math.abs(lowS4.beatErrorMs - 2.0) < 0.02, `Low-confidence fallback must keep Macro BE ~2.0 ms, got ${lowS4.beatErrorMs}`);
});

test('PipelineCollator guards full M-beat Stage 2 fold against tiny <50% partial flushed tail, enforces MAX_COLLATED_SESSION_BEATS cap, and resets cleanly', () => {
  const collator = new PipelineCollator();

  const makeStage2Fold = (overrides: Partial<Stage2FoldEvent>): Stage2FoldEvent => ({
    bph: 21600,
    durationSec: 5.33,
    tickPeriodMs: 500 / 3,
    cyclePeriodMs: 1000 / 3,
    bootstrapBeats: 20,
    bootstrapCycles: 10,
    candidateStartCycle: 0,
    candidateEndCycle: 9,
    radonCandidateAttempts: 1,
    numBeatsTotal: 32,
    masterFoldedProfile: new Float64Array(667).fill(0.5),
    masterBaselineFloor: 0.01,
    lockedPhaseMs: 50,
    secondaryLockedPhaseMs: 217,
    foldedBeatErrorMs: 0.35,
    coherentSnrGainDb: 12.04,
    foldedPeakSnrDb: 34.0,
    twoPeakConcentration: 0.94,
    peakCorridorMs: 10,
    combCancellationEnabled: true,
    combMaxHarmonic: 24,
    cancelledCombHarmonics: [],
    combSuppressionDb: 0,
    hasGlobalEpochLock: true,
    radonRateSPerDay: 8.5,
    isLiveBlockFold: true,
    isPartialFlush: false,
    ...overrides,
  });

  // 1) Partial flushed tail must not overwrite full M-beat Stage 2 display profile
  const fullFold = makeStage2Fold({ isPartialFlush: false, foldedPeakSnrDb: 34.0, durationSec: 5.33, numBeatsTotal: 32 });
  const partialTail = makeStage2Fold({
    isPartialFlush: true,
    foldedPeakSnrDb: 11.0,
    masterFoldedProfile: new Float64Array(667).fill(0.1),
    durationSec: 6.0,
    numBeatsTotal: 36,
    radonCandidateAttempts: 2,
  });

  collator.ingest([{ type: 'stage2-fold', fold: fullFold }]);
  collator.ingest([{ type: 'stage2-fold', fold: partialTail }]);
  const snapTail = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0 });
  assert.equal(snapTail.stage2.foldedPeakSnrDb, 34.0, 'Full M-beat Stage 2 profile SNR must be preserved over partial tail');
  assert.equal(snapTail.stage2.masterFoldedProfile[0], 0.5, 'Full M-beat Stage 2 waveform must not be overwritten by partial tail');
  assert.equal(snapTail.stage2.durationSec, 6.0, 'Metadata durationSec should still update from partial flush');
  assert.equal(snapTail.stage2.numBeatsTotal, 36);

  // 2) Enforce MAX_COLLATED_SESSION_BEATS cap gracefully
  const pll = makeDummyPll(21600);
  const T = 3600 / 21600;
  const totalIngested = MAX_COLLATED_SESSION_BEATS + 100;
  const batchSize = 500;
  const capEvents: PipelineStreamEvent[] = [];
  for (let start = 0; start < totalIngested; start += batchSize) {
    const count = Math.min(batchSize, totalIngested - start);
    const beats = Array.from({ length: count }, (_, j) => {
      const idx = start + j;
      return {
        blockIdx: Math.floor(start / batchSize),
        cStart: idx,
        cEnd: idx,
        kalmanPeriodSec: T,
        segmentId: 0,
        gridIndex: idx,
        parity: (idx % 2 === 0 ? 'even' : 'odd') as 'even' | 'odd',
        nominalArrivalSec: 0.1 + idx * T,
        amplitude: 1.0,
        ncc: 0.99,
      };
    });
    capEvents.push({
      type: 'stage3-block',
      block: {
        blockIdx: Math.floor(start / batchSize),
        cStart: start,
        cEnd: start + count - 1,
        startTimeSec: start * T,
        endTimeSec: (start + count) * T,
        state: 'locked',
        beats,
        pllState: pll,
        stage2ClosedLoopFoldCount: 1,
        kalmanAlignedRowsCount: 1,
        isPartialFlush: false,
      },
    });
  }
  collator.ingest(capEvents);
  assert.equal(collator.sessionBeatCount, totalIngested);
  const capSnap = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0 });
  assert.equal(capSnap.sessionTotalBeats, totalIngested);
  assert.equal(capSnap.stage3.points.length, MAX_COLLATED_SESSION_BEATS);

  // 3) pipeline-reset and reset() clear all collated state
  collator.ingest([{ type: 'pipeline-reset', reason: 'bph-change', bph: 28800, sampleRate: 48000 }]);
  assert.equal(collator.hasData, false);
  assert.equal(collator.sessionBeatCount, 0);
  const resetSnap = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0 });
  assert.equal(resetSnap.stage3.points.length, 0);
  assert.equal(resetSnap.stage2.hasGlobalEpochLock, false);

  collator.ingest([{ type: 'stage2-fold', fold: fullFold }]);
  assert.equal(collator.hasData, true);
  collator.reset();
  assert.equal(collator.hasData, false);
});

// ============================================================================
// 3. LIVE STREAM TELEMETRY (LiveTelemetryTracker)
// ============================================================================

test('LiveTelemetryTracker computes >= 250 Hz Dominant Peak Hz, RMS, Std Dev, elapsedSec, and totalSamples across 128-sample chunks and resets cleanly', () => {
  const sampleRate = 48000;
  const tracker = new LiveTelemetryTracker(sampleRate);

  const emptySnap = tracker.getSnapshot();
  assert.equal(emptySnap.totalSamples, 0);
  assert.equal(emptySnap.rms, 0);
  assert.equal(emptySnap.dominantFreqHz, 0);

  // Synthesize 0.5 s = 24,000 samples containing a strong 100 Hz hum (< 250 Hz, must be ignored for dominant peak)
  // plus a 1,500 Hz tone (amp = 0.4)
  const totalSamples = 24000;
  const ampHum = 0.8;
  const ampTone = 0.4;
  const pcm = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    pcm[i] = ampHum * Math.sin(2 * Math.PI * 100 * t) + ampTone * Math.sin(2 * Math.PI * 1500 * t);
  }

  for (let offset = 0; offset < totalSamples; offset += 128) {
    tracker.push(pcm.subarray(offset, Math.min(totalSamples, offset + 128)), sampleRate);
  }

  const snap = tracker.getSnapshot();
  assert.equal(snap.totalSamples, totalSamples);
  assert.equal(snap.elapsedSec, 0.5);
  assert.equal(snap.sampleRate, sampleRate);

  // Dominant Peak Hz must ignore 100 Hz hum (< 250 Hz) and lock onto 1,500 Hz within 1 FFT bin (~23.4 Hz)
  assert.ok(Math.abs(snap.dominantFreqHz - 1500) <= 25, `Expected dominant peak near 1500 Hz, got ${snap.dominantFreqHz} Hz`);
  assert.ok(snap.dominantPowerDb > -20, `Expected strong peak power > -20 dB, got ${snap.dominantPowerDb} dB`);

  // Expected theoretical RMS of two orthogonal sinusoids: sqrt((0.8^2 + 0.4^2) / 2) = sqrt(0.4) ~= 0.63246
  const expectedRms = Math.sqrt((ampHum * ampHum + ampTone * ampTone) / 2);
  assert.ok(Math.abs(snap.rms - expectedRms) < 0.02, `Expected RMS near ${expectedRms.toFixed(4)}, got ${snap.rms}`);
  assert.ok(Math.abs(snap.stdev - expectedRms) < 0.02, `Expected stdev near ${expectedRms.toFixed(4)}, got ${snap.stdev}`);

  // Clean reset with updated sample rate
  tracker.reset(44100);
  const afterReset = tracker.getSnapshot();
  assert.equal(afterReset.totalSamples, 0);
  assert.equal(afterReset.elapsedSec, 0);
  assert.equal(afterReset.rms, 0);
  assert.equal(afterReset.stdev, 0);
  assert.equal(afterReset.dominantFreqHz, 0);
  assert.equal(afterReset.sampleRate, 44100);
});

test('PipelineCollator supports last-lock segment isolation and beat-anchored short metric windows independently of visual horizons', () => {
  const bph = 21600;
  const T = 3600 / bph; // 166.67 ms
  const pll = makeDummyPll(bph);
  const collator = new PipelineCollator();

  // Segment 0: 4 locked blocks (t = 0..10.67s) with +25.0 s/day drift and 0.80 ms beat error
  const drift0 = 25.0;
  const actualT0 = T * (1 - drift0 / 86400);
  for (let b = 0; b < 4; b++) {
    const cStart = b * 8;
    const cEnd = cStart + 7;
    const cMid = Math.round(0.5 * (cStart + cEnd));
    const gridEven = 2 * cMid;
    const tE = 0.08 + gridEven * actualT0;
    const tO = tE + actualT0 + 0.0008;
    collator.ingest([
      {
        type: 'stage3-block',
        block: {
          blockIdx: b,
          cStart,
          cEnd,
          startTimeSec: cStart * (2 * T),
          endTimeSec: (cEnd + 1) * (2 * T),
          state: 'locked',
          beats: [
            {
              blockIdx: b,
              cStart,
              cEnd,
              kalmanPeriodSec: actualT0,
              segmentId: 0,
              gridIndex: gridEven,
              parity: 'even',
              nominalArrivalSec: tE,
              amplitude: 1,
              ncc: 0.96,
            },
            {
              blockIdx: b,
              cStart,
              cEnd,
              kalmanPeriodSec: actualT0,
              segmentId: 0,
              gridIndex: gridEven + 1,
              parity: 'odd',
              nominalArrivalSec: tO,
              amplitude: 1,
              ncc: 0.96,
            },
          ],
          pllState: pll,
          stage2ClosedLoopFoldCount: b + 1,
          kalmanAlignedRowsCount: b,
          isPartialFlush: false,
        },
      },
    ]);
  }

  // Searching gap: cycles 32..39 (t = 10.67..13.33s)
  collator.ingest([
    {
      type: 'stage3-block',
      block: {
        blockIdx: 4,
        cStart: 32,
        cEnd: 39,
        startTimeSec: 32 * (2 * T),
        endTimeSec: 40 * (2 * T),
        state: 'searching',
        beats: [],
        pllState: { ...pll, lockState: 'searching' },
        stage2ClosedLoopFoldCount: 4,
        kalmanAlignedRowsCount: 3,
        isPartialFlush: false,
      },
    },
  ]);

  // Segment 1 (latest lock): 4 locked blocks (cycles 40..71, t = 13.33..24.0s) with -12.0 s/day drift and 0.25 ms beat error
  const drift1 = -12.0;
  const actualT1 = T * (1 - drift1 / 86400);
  for (let k = 0; k < 4; k++) {
    const bIdx = 5 + k;
    const cStart = 40 + k * 8;
    const cEnd = cStart + 7;
    const cMid = Math.round(0.5 * (cStart + cEnd));
    const gridEven = 2 * cMid;
    const tE = 0.14 + gridEven * actualT1;
    const tO = tE + actualT1 + 0.00025;
    collator.ingest([
      {
        type: 'stage3-block',
        block: {
          blockIdx: bIdx,
          cStart,
          cEnd,
          startTimeSec: cStart * (2 * T),
          endTimeSec: (cEnd + 1) * (2 * T),
          state: 'locked',
          beats: [
            {
              blockIdx: bIdx,
              cStart,
              cEnd,
              kalmanPeriodSec: actualT1,
              segmentId: 1,
              gridIndex: gridEven,
              parity: 'even',
              nominalArrivalSec: tE,
              amplitude: 1,
              ncc: 0.98,
            },
            {
              blockIdx: bIdx,
              cStart,
              cEnd,
              kalmanPeriodSec: actualT1,
              segmentId: 1,
              gridIndex: gridEven + 1,
              parity: 'odd',
              nominalArrivalSec: tO,
              amplitude: 1,
              ncc: 0.98,
            },
          ],
          pllState: pll,
          stage2ClosedLoopFoldCount: bIdx,
          kalmanAlignedRowsCount: bIdx - 1,
          isPartialFlush: false,
        },
      },
    ]);
  }

  // Simulate elapsed wall-clock advancing 2.2s past the latest block end before next block finishes
  collator.ingest([
    {
      type: 'stage1-meta',
      meta: {
        sampleRate: 48000,
        durationSec: 26.2,
        fftSize: 128,
        hopSize: 24,
        frameRateHz: 2000,
        numFrames: 52400,
        fMinHz: 4000,
        fMaxHz: 16000,
        whiteningGamma: 3,
        windowDurationMs: 2.5,
        activePassbandBins: 33,
      },
    },
  ]);

  // 1) 'last-lock' isolates Segment 1 exclusively (-12.0 s/d, 0.25 ms BE), ignoring Segment 0 (+25.0 s/d)
  const lastLockSnap = collator.project({ resolvedClock: makeNominalClock(), windowMode: 'last-lock' });
  assert.equal(lastLockSnap.latestLockSegmentId, 1);
  assert.equal(lastLockSnap.stage3.points.length, 8);
  assert.ok(lastLockSnap.stage3.points.every((p) => p.segmentId === 1));
  assert.ok(lastLockSnap.lastLockDurationSec >= 10.5, `Expected lastLockDurationSec >= 10.5s, got ${lastLockSnap.lastLockDurationSec}`);
  const lastLockFit = regressWatchBeatPoints(lastLockSnap.stage3, { bph });
  assert.ok(Math.abs(lastLockFit.driftSecPerDay - drift1) < 0.15, `Expected ${drift1} s/d, got ${lastLockFit.driftSecPerDay}`);
  assert.ok(Math.abs(lastLockFit.beatErrorMs - 0.25) < 0.02, `Expected 0.25 ms BE, got ${lastLockFit.beatErrorMs}`);

  // 2) Beat-anchored 5s rolling window retains >= 2 blocks (4 beats) even when elapsedSec is 2.2s past last block end
  const short5sSnap = collator.project({
    resolvedClock: makeNominalClock(),
    horizonSec: 5,
    anchorToLatestBeat: true,
  });
  assert.ok(short5sSnap.stage3.points.length >= 4, `Expected >= 4 beats in anchored 5s window, got ${short5sSnap.stage3.points.length}`);
  const short5sFit = regressWatchBeatPoints(short5sSnap.stage3, { bph });
  assert.ok(Math.abs(short5sFit.driftSecPerDay - drift1) < 0.15, `Expected ${drift1} s/d in 5s window, got ${short5sFit.driftSecPerDay}`);
});

test('Stage 4 Beat Error uncertainty combines locked 2.5 ms STFT floor (CFD vs Centroid), OLS CI95, and multi-epoch spread in quadrature', () => {
  const bph = 21600;
  const T = 3600 / bph;
  const slope = 8.0 / 86.4;

  const makeJitteredPoints = (jitterMs: number) => {
    const pts = [];
    for (let b = 0; b < 8; b++) {
      const tE = 1.0 + b * 16 * T;
      const tO = tE + T;
      const j = (b % 2 === 0 ? 1 : -1) * jitterMs;
      pts.push(
        {
          beatIndex: 7 + b * 16,
          parity: 'even' as const,
          arrivalTimeSec: tE,
          nominalTimeSec: tE,
          phaseDeviationMs: slope * tE - 0.25 + j,
          peakAmplitude: 1,
        },
        {
          beatIndex: 8 + b * 16,
          parity: 'odd' as const,
          arrivalTimeSec: tO,
          nominalTimeSec: tO,
          phaseDeviationMs: slope * tO + 0.25 - j,
          peakAmplitude: 1,
        },
      );
    }
    return pts;
  };

  // Clean beats on raw array default to macro-centroid basis -> 1.25 ms STFT floor
  const cleanMacro = regressWatchBeatPoints(makeJitteredPoints(0), { bph });
  assert.equal(cleanMacro.beatErrorBasis, 'macro-centroid');
  assert.equal(cleanMacro.beatErrorStftFloorMs, STFT_BEAT_ERROR_CENTROID_FLOOR_MS);
  assert.equal(cleanMacro.beatErrorOlsCi95Ms, 0);
  assert.equal(cleanMacro.beatErrorUncertaintyMs, 1.25);

  // Explicit micro-cfd basis applies ~0.204 ms STFT floor and combines OLS CI95 + epoch spread in exact quadrature
  const cleanCfd = regressWatchBeatPoints(makeJitteredPoints(0), { bph, beatErrorBasis: 'micro-cfd' });
  assert.equal(cleanCfd.beatErrorBasis, 'micro-cfd');
  assert.ok(Math.abs(cleanCfd.beatErrorStftFloorMs - STFT_BEAT_ERROR_CFD_FLOOR_MS) < 0.002);
  assert.equal(cleanCfd.beatErrorUncertaintyMs, 0.2);

  const jitteredCfd = regressWatchBeatPoints(makeJitteredPoints(0.18), {
    bph,
    beatErrorBasis: 'micro-cfd',
    beatErrorEpochSpreadMs: 0.15,
  });
  assert.ok(jitteredCfd.beatErrorOlsCi95Ms > 0.05, `Expected non-zero OLS CI95, got ${jitteredCfd.beatErrorOlsCi95Ms}`);
  const expectedTotal = Math.hypot(jitteredCfd.beatErrorStftFloorMs, jitteredCfd.beatErrorOlsCi95Ms, 0.15);
  assert.ok(
    Math.abs(jitteredCfd.beatErrorUncertaintyMs - expectedTotal) < 0.015,
    `Expected quadrature BE uncertainty ~${expectedTotal.toFixed(3)} ms, got ${jitteredCfd.beatErrorUncertaintyMs}`,
  );
});

test('PipelineCollator aggregates repeating Micro epochs (passIndex 0..2), prevents flicker during in-progress epochs, and updates Witschi amplitude reactively', () => {
  const bph = 28800;
  const T = 3600 / bph; // 125 ms
  const beatPeriodMs = T * 1000;
  const actualT = T * (1 - 6.0 / 86400);
  const pll = makeDummyPll(bph);
  const collator = new PipelineCollator();

  // Ingest 9 locked blocks spanning t = 0..22.5 s (10 cycles = 2.5 s/block)
  for (let b = 0; b < 9; b++) {
    const cStart = b * 10;
    const cEnd = cStart + 9;
    const cMid = Math.round(0.5 * (cStart + cEnd));
    const gridEven = 2 * cMid;
    const tE = 0.05 + gridEven * actualT;
    const tO = tE + actualT + 0.0018; // 1.8 ms macro bias
    collator.ingest([
      {
        type: 'stage3-block',
        block: {
          blockIdx: b,
          cStart,
          cEnd,
          startTimeSec: cStart * (2 * T),
          endTimeSec: (cEnd + 1) * (2 * T),
          state: 'locked',
          beats: [
            {
              blockIdx: b,
              cStart,
              cEnd,
              kalmanPeriodSec: actualT,
              segmentId: 0,
              gridIndex: gridEven,
              parity: 'even',
              nominalArrivalSec: tE,
              amplitude: 1,
              ncc: 0.99,
            },
            {
              blockIdx: b,
              cStart,
              cEnd,
              kalmanPeriodSec: actualT,
              segmentId: 0,
              gridIndex: gridEven + 1,
              parity: 'odd',
              nominalArrivalSec: tO,
              amplitude: 1,
              ncc: 0.99,
            },
          ],
          pllState: pll,
          stage2ClosedLoopFoldCount: b + 1,
          kalmanAlignedRowsCount: b,
          isPartialFlush: false,
        },
      },
    ]);
  }

  const liftAt270 = amplitudeDegToLiftTimeMs(270, beatPeriodMs, 52)!;
  const makeClicks = (dtMs: number) => [
    { onsetPhaseMs: 40, peakPhaseMs: 40.6, relOnsetMs: 0, z: 75 },
    { onsetPhaseMs: 40 + dtMs * 0.4, peakPhaseMs: 40 + dtMs * 0.4 + 0.6, relOnsetMs: dtMs * 0.4, z: 60 },
    { onsetPhaseMs: 40 + dtMs, peakPhaseMs: 40 + dtMs + 0.6, relOnsetMs: dtMs, z: 90 },
  ];

  // Emit 3 independent converged Micro epochs (passIndex = 0, 1, 2) + 1 in-progress low epoch (passIndex = 3)
  const epochSpecs = [
    { passIndex: 0, isFinal: true, high: true, t0: 0, t1: 5.0, deltaOddSec: -0.0024, beMs: 0.4, dtMs: liftAt270 },
    { passIndex: 1, isFinal: true, high: true, t0: 5.0, t1: 10.0, deltaOddSec: -0.00245, beMs: 0.45, dtMs: liftAt270 + 0.1 },
    { passIndex: 2, isFinal: true, high: true, t0: 10.0, t1: 15.0, deltaOddSec: -0.00235, beMs: 0.35, dtMs: liftAt270 - 0.1 },
    { passIndex: 3, isFinal: false, high: false, t0: 15.0, t1: 17.5, deltaOddSec: -0.001, beMs: 1.8, dtMs: liftAt270 },
  ];

  for (const ep of epochSpecs) {
    const clicks = makeClicks(ep.dtMs);
    const ev: Stage3MicroEvent = {
      segmentId: 0,
      passIndex: ep.passIndex,
      isFinal: ep.isFinal,
      snapshot: {
        segmentId: 0,
        passIndex: ep.passIndex,
        isFinal: ep.isFinal,
        isConverged: ep.isFinal && ep.high,
        accumulatedBlocks: ep.isFinal ? 2 : 1,
        accumulatedDurationSec: ep.t1 - ep.t0,
        startTimeSec: ep.t0,
        endTimeSec: ep.t1,
        startCycle: Math.round(ep.t0 / (2 * T)),
        endCycle: Math.round(ep.t1 / (2 * T)) - 1,
        cycleCount: ep.isFinal ? 20 : 10,
        cyclePeriodMs: 2 * beatPeriodMs,
        beatPeriodMs,
        profile: new Float64Array(500),
        baselineSigma: 0.002,
        evenMacroPhaseMs: 45,
        oddMacroPhaseMs: 170,
        evenOnsetPhaseMs: 40,
        oddOnsetPhaseMs: 165 + ep.beMs,
        evenBurstSpanMs: ep.dtMs + 0.6,
        oddBurstSpanMs: ep.dtMs + 0.6,
        evenClicks: clicks,
        oddClicks: clicks,
        evenLiftTimeMs: ep.dtMs,
        oddLiftTimeMs: ep.dtMs,
        xcorrSimilarity: 0.96,
        beatErrorMs: ep.beMs,
        highConfidence: ep.high,
        fallbackToCentroid: !ep.high,
      },
      segmentShift: { deltaEvenSec: -0.001, deltaOddSec: ep.deltaOddSec },
      segmentSummary: {
        highConfidence: ep.high,
        xcorrSimilarity: 0.96,
        evenBurstSpanMs: ep.dtMs + 0.6,
        oddBurstSpanMs: ep.dtMs + 0.6,
        fallbackToCentroid: !ep.high,
      },
    };
    collator.ingest([{ type: 'stage3-micro', micro: ev }]);
  }

  const snap52 = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0, testMode: 'standard', liftAngleDeg: 52 });
  const snap50 = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0, testMode: 'standard', liftAngleDeg: 50 });
  const snapSp1 = collator.project({ resolvedClock: makeNominalClock(), horizonSec: 0, testMode: 'special1', liftAngleDeg: 38 });

  // No flicker back to Macro while passIndex 3 is in progress
  assert.equal(snap52.stage3.microBeatErrorConfidence, 'high');
  assert.equal(snap52.stage3.microFallbackToCentroid, false);
  assert.equal(snap52.stage3.microConvergedEpochCount, 3);
  assert.equal(snap52.stage3.microInProgressBlocks, 1);
  assert.ok(snap52.stage3.microEpochBeatErrorSpreadMs > 0, 'Expected non-zero multi-epoch BE spread across 3 epochs');

  // Instant reactive Lift Angle & Test Mode re-projection without re-streaming PCM
  assert.equal(snap52.stage3.amplitude.status, 'valid');
  assert.ok(Math.abs(snap52.stage3.amplitude.amplitudeDeg! - 270) < 1.0);
  assert.equal(snap50.stage3.amplitude.status, 'valid');
  assert.ok(snap50.stage3.amplitude.amplitudeDeg! < snap52.stage3.amplitude.amplitudeDeg! - 5);
  assert.equal(snapSp1.stage3.amplitude.status, 'valid');
  assert.equal(snapSp1.stage3.amplitude.testMode, 'special1');
  assert.ok(snapSp1.stage3.amplitude.amplitudeDeg! < 210);

  // Stage 4 OLS Drift Rate remains strictly invariant across reactive amplitude / mode projections
  const fit52 = regressWatchBeatPoints(snap52.stage3, { bph });
  const fit50 = regressWatchBeatPoints(snap50.stage3, { bph });
  assert.equal(fit52.driftSecPerDay, fit50.driftSecPerDay);
  assert.ok(Math.abs(fit52.driftSecPerDay - 6.0) < 0.1);
  assert.equal(fit52.beatErrorBasis, 'micro-cfd');
  assert.ok(fit52.beatErrorUncertaintyMs >= STFT_BEAT_ERROR_CFD_FLOOR_MS - 0.005);
});
