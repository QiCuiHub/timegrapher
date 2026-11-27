import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import FFT from 'fft.js';
import kalmanFilterPkg from 'kalman-filter';
import {
  PipelineStreamEvent,
  ResolvedBufferSampleClock,
  StreamPipelineConfig,
  TimegrapherStreamProcessor,
  streamClipThroughPipeline,
} from '../dsp_pipeline/main';
import { PipelineCollator, regressWatchBeatPoints } from '../frontend/main';
import { parseWavPcmSamples } from '../recordRtcBridge';
import { synthesizeAsymmetricEscapementPcm, synthesizeWatchTimegrapherPcm } from '../syntheticWatchPcm';

const { State } = kalmanFilterPkg;

function makeNominalClock(sampleRate: number): ResolvedBufferSampleClock {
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

function runStreamedPipeline(pcmSamples: ArrayLike<number>, config: StreamPipelineConfig = {}, chunkSize?: number) {
  const sampleRate = config.sampleRate ?? 48000;
  const bph = config.bph ?? 21600;
  const processor = new TimegrapherStreamProcessor({ sampleRate, bph, ...config });
  const collator = new PipelineCollator();
  const events: PipelineStreamEvent[] = [];

  if (chunkSize && chunkSize > 0) {
    for (let offset = 0; offset < pcmSamples.length; offset += chunkSize) {
      const end = Math.min(pcmSamples.length, offset + chunkSize);
      const chunk =
        pcmSamples instanceof Float32Array || pcmSamples instanceof Float64Array
          ? pcmSamples.subarray(offset, end)
          : Float64Array.from({ length: end - offset }, (_, i) => pcmSamples[offset + i]);
      const ev = processor.pushPcm(chunk);
      events.push(...ev);
      collator.ingest(ev);
    }
  } else {
    const ev = processor.pushPcm(pcmSamples);
    events.push(...ev);
    collator.ingest(ev);
  }
  const flushEv = processor.flush();
  events.push(...flushEv);
  collator.ingest(flushEv);

  const snapshot = collator.project({
    resolvedClock: makeNominalClock(sampleRate),
    horizonSec: 0,
    fallbackConfig: { sampleRate, bph, ...config },
  });
  const stage5 = regressWatchBeatPoints(snapshot.stage4, { bph });
  return { processor, collator, events, snapshot, stage5 };
}

// ============================================================================
// 1. SOURCE-BLINDNESS & CHUNK-SIZE INVARIANCE
// ============================================================================

test('TimegrapherStreamProcessor produces bit-for-bit identical Stages 2, 4, and 5 outputs for 128-sample AudioWorklet chunks vs single-shot pushPcm + flush', () => {
  const sampleRate = 48000;
  const pcm = synthesizeAsymmetricEscapementPcm({
    sampleRate,
    durationSec: 9.0,
    bph: 21600,
    driftSecPerDay: 11.2,
    beatErrorMs: 0.45,
    evenClicks: [
      { offsetMs: 0.0, amp: 0.9 },
      { offsetMs: 2.5, amp: 0.45 },
      { offsetMs: 7.5, amp: 0.35 },
    ],
    oddClicks: [
      { offsetMs: 0.0, amp: 0.35 },
      { offsetMs: 2.5, amp: 0.45 },
      { offsetMs: 7.5, amp: 0.9 },
    ],
  });

  const singleShot = runStreamedPipeline(pcm, { sampleRate, bph: 21600 });
  const chunked128 = runStreamedPipeline(pcm, { sampleRate, bph: 21600 }, 128);

  // Also verify subscribe() delivers identical event stream
  const subscribedEvents: PipelineStreamEvent[] = [];
  const subProc = new TimegrapherStreamProcessor({ sampleRate, bph: 21600 });
  const unsub = subProc.subscribe((ev) => subscribedEvents.push(ev));
  for (let i = 0; i < pcm.length; i += 128) {
    subProc.pushPcm(pcm.subarray(i, Math.min(pcm.length, i + 128)));
  }
  subProc.flush();
  unsub();
  assert.equal(subscribedEvents.length, chunked128.events.length);

  // Stage 2 bit-for-bit equality
  assert.deepEqual(chunked128.snapshot.stage2.masterFoldedProfile, singleShot.snapshot.stage2.masterFoldedProfile);
  assert.equal(chunked128.snapshot.stage2.foldedBeatErrorMs, singleShot.snapshot.stage2.foldedBeatErrorMs);
  assert.equal(chunked128.snapshot.stage2.radonRateSPerDay, singleShot.snapshot.stage2.radonRateSPerDay);
  assert.equal(chunked128.snapshot.stage2.twoPeakConcentration, singleShot.snapshot.stage2.twoPeakConcentration);

  // Stage 4 bit-for-bit equality
  assert.deepEqual(chunked128.snapshot.stage4.points, singleShot.snapshot.stage4.points);
  assert.deepEqual(chunked128.snapshot.stage4.lockTimeline, singleShot.snapshot.stage4.lockTimeline);
  assert.equal(chunked128.snapshot.stage4.kalmanLockedRateSPerDay, singleShot.snapshot.stage4.kalmanLockedRateSPerDay);
  assert.equal(chunked128.snapshot.stage4.kalmanLockedBeatErrorMs, singleShot.snapshot.stage4.kalmanLockedBeatErrorMs);
  assert.equal(chunked128.snapshot.stage4.microSuperFoldCount, singleShot.snapshot.stage4.microSuperFoldCount);
  assert.deepEqual(chunked128.snapshot.unfoldedBeats, singleShot.snapshot.unfoldedBeats);

  // Verify 0x unfolded cycles emit strictly forward at the live edge (no retroactive acquisition backfill)
  const firstLockedBlk = singleShot.events
    .filter((e): e is Extract<PipelineStreamEvent, { type: 'stage4-block' }> => e.type === 'stage4-block')
    .map((e) => e.block)
    .find((b) => b.state === 'locked');
  const unfoldedCycleIndices = singleShot.events
    .filter((e): e is Extract<PipelineStreamEvent, { type: 'unfolded-cycle' }> => e.type === 'unfolded-cycle')
    .map((e) => e.cycle.cycleIndex);
  assert.ok(firstLockedBlk && unfoldedCycleIndices.length > 0);
  assert.ok(
    unfoldedCycleIndices[0] > firstLockedBlk.cEnd,
    `Expected 0x cycles to start strictly after initial lock block cEnd=${firstLockedBlk.cEnd}, got ${unfoldedCycleIndices[0]}`,
  );
  for (let i = 1; i < unfoldedCycleIndices.length; i++) {
    assert.ok(unfoldedCycleIndices[i] > unfoldedCycleIndices[i - 1], '0x unfolded cycleIndex must be strictly monotonic');
  }

  // Stage 5 bit-for-bit equality
  assert.deepEqual(chunked128.stage5.beats, singleShot.stage5.beats);
  assert.equal(chunked128.stage5.driftSecPerDay, singleShot.stage5.driftSecPerDay);
  assert.equal(chunked128.stage5.beatErrorMs, singleShot.stage5.beatErrorMs);
  assert.equal(chunked128.stage5.confidence95SecPerDay, singleShot.stage5.confidence95SecPerDay);
});

// ============================================================================
// 2. CORE TRACKING, CADENCE & INTERFERENCE REJECTION
// ============================================================================

test('Synthetic 21,600 BPH watch emits Even/Odd pairs strictly every ceil(M/2) cycles (M=5, 9, 15) and supports single-cycle blocks', () => {
  const sampleRate = 48000;
  const pcm = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 6.0,
    bph: 21600,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.4,
    injectOutlierBeatIndex: 5,
    outlierShiftMs: 4.2,
  });

  // Verify M = 5, 9, 15, 20 block cadence: every streaming (pre-flush) locked block spans strictly ceil(M / 2) cycles and emits 1 Even + 1 Odd beat
  for (const bootstrapBeats of [5, 9, 15, 20]) {
    const expectedBlockCycles = Math.ceil(bootstrapBeats / 2);
    const clipForM =
      bootstrapBeats >= 20
        ? synthesizeWatchTimegrapherPcm({
            sampleRate,
            durationSec: 8.0,
            bph: 21600,
            driftSecPerDay: 8.5,
            beatErrorMs: 0.4,
            injectOutlierBeatIndex: 5,
            outlierShiftMs: 4.2,
          })
        : pcm;
    const proc = new TimegrapherStreamProcessor({ sampleRate, bph: 21600, bootstrapBeats });
    const col = new PipelineCollator();
    const streamedEvents = proc.pushPcm(clipForM);
    col.ingest(streamedEvents);
    col.ingest(proc.flush());
    const snapshot = col.project({
      resolvedClock: makeNominalClock(sampleRate),
      horizonSec: 0,
      fallbackConfig: { sampleRate, bph: 21600, bootstrapBeats },
    });
    const stage5 = regressWatchBeatPoints(snapshot.stage4, { bph: 21600 });

    const streamedLockedBlocks = streamedEvents
      .filter((e): e is Extract<PipelineStreamEvent, { type: 'stage4-block' }> => e.type === 'stage4-block')
      .map((e) => e.block)
      .filter((b) => b.state === 'locked');

    assert.ok(
      streamedLockedBlocks.length >= 2,
      `M=${bootstrapBeats}: expected >= 2 streamed locked blocks, got ${streamedLockedBlocks.length}`,
    );
    for (const blk of streamedLockedBlocks) {
      assert.equal(
        blk.cEnd - blk.cStart + 1,
        expectedBlockCycles,
        `M=${bootstrapBeats}: expected block span of ${expectedBlockCycles} cycles, got ${blk.cEnd - blk.cStart + 1}`,
      );
      assert.equal(blk.beats.length, 2, `M=${bootstrapBeats}: expected 1 Even + 1 Odd beat per full block`);
      assert.deepEqual(
        blk.beats.map((b) => b.parity),
        ['even', 'odd'],
      );
    }
    assert.equal(snapshot.stage4.lockRatio, 1);
    assert.ok(Math.abs(stage5.driftSecPerDay - 8.5) < 3.5, `M=${bootstrapBeats}: got rate ${stage5.driftSecPerDay}`);
    assert.ok(Math.abs(stage5.beatErrorMs - 0.4) < 0.25, `M=${bootstrapBeats}: got BE ${stage5.beatErrorMs}`);
  }

  // Verify single-cycle blocks (kalmanBlockCycles: 1 -> 8 complete cycles = 16 beats minus injected 4.2 ms outlier beat #5 -> 15 locked)
  const pcmShort = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 3.0,
    bph: 21600,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.4,
    injectOutlierBeatIndex: 5,
    outlierShiftMs: 4.2,
  });
  const singleCycle = runStreamedPipeline(pcmShort, { sampleRate, bph: 21600, bootstrapBeats: 9, kalmanBlockCycles: 1 });
  assert.ok(
    singleCycle.snapshot.stage4.lockedBeatCount >= 14,
    `Expected >= 14 locked beats, got ${singleCycle.snapshot.stage4.lockedBeatCount}`,
  );
  assert.equal(singleCycle.snapshot.stage4.totalBeats, singleCycle.snapshot.stage4.lockedBeatCount);
  assert.equal(
    singleCycle.snapshot.stage4.points.some((p) => p.beatIndex === 5),
    false,
    'Kalman innovation gate should reject injected +4.2 ms outlier at beatIndex 5 in single-cycle mode',
  );

  const rawPll = singleCycle.processor.getPllState();
  assert.ok(rawPll.kalmanState instanceof State);
  assert.equal(rawPll.kalmanState.mean.length, 3);
  assert.equal(rawPll.kalmanState.covariance.length, 3);
  assert.equal(rawPll.kalmanBaseTimeSec, rawPll.kalmanState.mean[0][0]);
  assert.equal(rawPll.kalmanPeriodSec, rawPll.kalmanState.mean[1][0]);
  assert.equal(rawPll.kalmanParityOffsetSec, rawPll.kalmanState.mean[2][0]);
});

test('Empty room noise with 48 Hz (m=16) and uneven 60 Hz (m=20) combs remains strictly in SEARCHING with 0 locked beats', () => {
  const sampleRate = 48000;

  // Case 1: 48 Hz (m=16) periodic comb noise
  const n48 = Math.floor(sampleRate * 10.0);
  const comb48 = new Float32Array(n48);
  let seed = 0x13579bdf;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff - 0.5;
  };
  const p48 = Math.round(sampleRate / 48);
  for (let i = 0; i < n48; i++) {
    const ph = i % p48;
    const env = ph < 48 ? Math.exp(-ph / 12) : 0;
    const carrier = Math.sin((2 * Math.PI * 5200 * i) / sampleRate) + 0.6 * Math.sin((2 * Math.PI * 8400 * i) / sampleRate);
    comb48[i] = 0.004 * nextRand() + 0.04 * env * carrier;
  }

  // Cases 2 & 3: Uneven 60 Hz (m=20) combs (off-beat BE=33ms and 6 Hz AM BE~0ms)
  const n60 = Math.floor(sampleRate * 5.0);
  const offbeat60 = new Float32Array(n60);
  const am60 = new Float32Array(n60);
  const p60 = Math.round(sampleRate / 60);
  seed = 0x77119933;
  for (let i = 0; i < n60; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = 0.003 * (seed / 0xffffffff - 0.5);
    const toothIdx = Math.floor(i / p60) % 20;
    const ph = i % p60;
    const scaleOffbeat = toothIdx === 4 || toothIdx === 16 ? 1.55 : 0.9 + 0.25 * Math.sin(toothIdx * 1.4);
    const scaleAm = 1.0 + 0.45 * Math.cos((2 * Math.PI * 2 * (toothIdx - 4)) / 20);
    const env = ph < 32 ? Math.exp(-ph / 8) : 0;
    const carrier = Math.sin((2 * Math.PI * 5600 * i) / sampleRate);
    offbeat60[i] = noise + 0.06 * scaleOffbeat * env * carrier;
    am60[i] = noise + 0.06 * scaleAm * env * carrier;
  }

  for (const [label, pcm, combEnabled] of [
    ['48Hz comb', comb48, true],
    ['off-beat 60Hz comb (cancel ON)', offbeat60, true],
    ['off-beat 60Hz comb (cancel OFF)', offbeat60, false],
    ['6Hz AM 60Hz comb (cancel ON)', am60, true],
    ['6Hz AM 60Hz comb (cancel OFF)', am60, false],
  ] as const) {
    const { snapshot } = runStreamedPipeline(pcm, {
      sampleRate,
      bph: 21600,
      bootstrapBeats: 15,
      combCancellationEnabled: combEnabled,
    });
    assert.equal(snapshot.stage2.hasGlobalEpochLock, false, `${label}: Stage 2 must stay unlocked`);
    assert.equal(snapshot.stage4.totalBeats, 0, `${label}: expected 0 beats`);
    assert.equal(snapshot.stage4.lockedBeatCount, 0, `${label}: expected 0 locked beats`);
    assert.equal(snapshot.stage4.lockRatio, 0);
    assert.equal(snapshot.stage4.lockAcquisitionTimeSec, null);
    assert.equal(snapshot.stage4.pllState.lockState, 'searching');
    assert.equal(snapshot.stage4.pllState.hasFrozenTemplate, false);
    assert.equal(snapshot.stage4.lockTimeline.length, 1);
    assert.equal(snapshot.stage4.lockTimeline[0].state, 'searching');
  }
});

test('Clean watch ticks mixed with 48 Hz and strong 60 Hz combs suppress combs and lock accurately', () => {
  const sampleRate = 48000;

  // 1) Watch + 48 Hz (m=16) framing glitches
  const watch48 = synthesizeWatchTimegrapherPcm({ sampleRate, durationSec: 7.0, bph: 21600, driftSecPerDay: 12.0, beatErrorMs: 0.6 });
  const mixed48 = new Float32Array(watch48.length);
  const p48 = Math.round(sampleRate / 48);
  const off48 = Math.round(0.0073 * sampleRate);
  for (let i = 0; i < watch48.length; i++) {
    const ph = (i - off48 + p48 * 100) % p48;
    const env = ph < 40 ? Math.exp(-ph / 10) : 0;
    const carrier = Math.sin((2 * Math.PI * 5600 * i) / sampleRate) + 0.7 * Math.sin((2 * Math.PI * 8200 * i) / sampleRate);
    mixed48[i] = watch48[i] + 0.08 * env * carrier;
  }
  const res48 = runStreamedPipeline(mixed48, { sampleRate, bph: 21600, bootstrapBeats: 15 });
  assert.equal(res48.snapshot.stage2.hasGlobalEpochLock, true);
  assert.ok(res48.snapshot.stage2.cancelledCombHarmonics.includes(16));
  assert.ok(res48.snapshot.stage4.lockedBeatCount >= 4);
  assert.ok(Math.abs(res48.stage5.driftSecPerDay - 12.0) < 4.0);

  // 2) Watch + strong 60 Hz (m=20) comb: fails without comb cancel, succeeds with comb cancel
  const watch60 = synthesizeWatchTimegrapherPcm({ sampleRate, durationSec: 6.0, bph: 21600, driftSecPerDay: 9.0, beatErrorMs: 0.45 });
  const mixed60 = new Float32Array(watch60.length);
  const p60 = Math.round(sampleRate / 60);
  const off60 = Math.round(0.0052 * sampleRate);
  for (let i = 0; i < watch60.length; i++) {
    const toothIdx = Math.floor((i + p60 - off60) / p60);
    const ph = (i - off60 + p60 * 100) % p60;
    const mod = toothIdx % 20 === 11 ? 1.35 : 1.0 + 0.08 * Math.sin(toothIdx * 1.3);
    const env = ph < 36 ? mod * Math.exp(-ph / 9) : 0;
    const carrier = Math.sin((2 * Math.PI * 5800 * i) / sampleRate) + 0.65 * Math.sin((2 * Math.PI * 8600 * i) / sampleRate);
    mixed60[i] = watch60[i] + 0.22 * env * carrier;
  }

  const res60Off = runStreamedPipeline(mixed60, { sampleRate, bph: 21600, combCancellationEnabled: false });
  assert.equal(res60Off.snapshot.stage4.lockedBeatCount, 0, 'Strong 60 Hz comb should prevent lock when comb cancellation is disabled');

  const res60On = runStreamedPipeline(mixed60, { sampleRate, bph: 21600, combCancellationEnabled: true });
  assert.equal(res60On.snapshot.stage2.hasGlobalEpochLock, true);
  assert.ok(res60On.snapshot.stage2.cancelledCombHarmonics.includes(20));
  assert.ok(res60On.snapshot.stage4.lockedBeatCount >= 4);
  assert.ok(Math.abs(res60On.stage5.driftSecPerDay - 9.0) < 4.0);
});

test('Initial room-noise leader (SEARCHING self-loop) acquires lock cleanly and records trailing SEARCHING segment when watch is removed', () => {
  const sampleRate = 48000;

  // 1) 2.8 s room noise leader + 5.5 s watch -> ['searching', 'locked']
  const noiseSamples = Math.floor(2.8 * sampleRate);
  const watchPcm = synthesizeWatchTimegrapherPcm({ sampleRate, durationSec: 5.5, bph: 21600, driftSecPerDay: 6.0, beatErrorMs: 0.3 });
  const leadPcm = new Float32Array(noiseSamples + watchPcm.length);
  let seed = 0x2468ace1;
  for (let i = 0; i < noiseSamples; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    leadPcm[i] = 0.002 * (seed / 0xffffffff - 0.5);
  }
  leadPcm.set(watchPcm, noiseSamples);

  const resLead = runStreamedPipeline(leadPcm, { sampleRate, bph: 21600, bootstrapBeats: 15 });
  assert.equal(resLead.snapshot.stage2.hasGlobalEpochLock, true);
  assert.ok(resLead.snapshot.stage2.radonCandidateAttempts >= 2);
  assert.ok(resLead.snapshot.stage4.lockedBeatCount >= 2);
  assert.ok(resLead.snapshot.stage4.points.every((pt) => pt.arrivalTimeSec >= 2.6));
  assert.deepEqual(
    resLead.snapshot.stage4.lockTimeline.map((s) => s.state),
    ['searching', 'locked'],
  );
  assert.ok(resLead.snapshot.stage4.lockRatio > 0 && resLead.snapshot.stage4.lockRatio < 0.85);

  // 2) 5.0 s watch + 6.0 s trailing noise -> ['locked', 'searching']
  const watchFront = synthesizeWatchTimegrapherPcm({ sampleRate, durationSec: 5.0, bph: 21600, driftSecPerDay: 5.0, beatErrorMs: 0.3 });
  const tailNoiseLen = Math.floor(6.0 * sampleRate);
  const trailPcm = new Float32Array(watchFront.length + tailNoiseLen);
  trailPcm.set(watchFront, 0);
  seed = 0x98765432;
  for (let i = watchFront.length; i < trailPcm.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    trailPcm[i] = 0.002 * (seed / 0xffffffff - 0.5);
  }

  const resTrail = runStreamedPipeline(trailPcm, { sampleRate, bph: 21600, bootstrapBeats: 15 });
  assert.deepEqual(
    resTrail.snapshot.stage4.lockTimeline.map((s) => s.state),
    ['locked', 'searching'],
  );
  assert.equal(resTrail.snapshot.stage4.lockTimeline[0].startTimeSec, 0);
  assert.equal(resTrail.snapshot.stage4.lockTimeline[1].beatCount, 0);
  assert.ok(resTrail.snapshot.stage4.lockTimeline[1].durationSec >= 4.0);
  assert.ok(resTrail.snapshot.stage4.lockRatio > 0.25 && resTrail.snapshot.stage4.lockRatio < 0.65);
});

test('Forward-only Radon commits immediately on first passing chunk without peeking or rewinding', () => {
  const sampleRate = 48000;
  const durationSec = 6.0;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const pcm = new Float64Array(totalSamples);
  let seed = 0x24681357;
  for (let i = 0; i < totalSamples; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    pcm[i] = 0.003 * (seed / 4294967296 - 0.5);
  }

  const watchClip = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec,
    bph: 21600,
    driftSecPerDay: 10.0,
    beatErrorMs: 0.5,
    noiseLevel: 0,
  });
  const s0 = Math.floor(1.4 * sampleRate);
  const s1 = Math.floor(4.2 * sampleRate);
  for (let i = s0; i < s1; i++) pcm[i] += watchClip[i] * 0.5;

  const { events, snapshot } = runStreamedPipeline(pcm, { sampleRate, bph: 21600, bootstrapBeats: 15 }, 128);
  const firstLockedRadon = events
    .filter((e): e is Extract<PipelineStreamEvent, { type: 'stage2-fold' }> => e.type === 'stage2-fold')
    .map((e) => e.fold)
    .find((f) => f.hasGlobalEpochLock && !f.isLiveBlockFold);

  assert.ok(firstLockedRadon, 'Expected a locked Radon acquisition fold');
  assert.equal(
    firstLockedRadon.radonCandidateAttempts,
    1,
    `Expected immediate commit without straddling peek, got ${firstLockedRadon.radonCandidateAttempts} attempts`,
  );
  assert.ok(snapshot.stage4.lockedBeatCount >= 2);
  assert.ok(Math.abs(snapshot.stage4.kalmanLockedBeatErrorMs - 0.5) < 0.2);

  const stage4Blocks = events
    .filter((e): e is Extract<PipelineStreamEvent, { type: 'stage4-block' }> => e.type === 'stage4-block')
    .map((e) => e.block);
  for (let i = 1; i < stage4Blocks.length; i++) {
    assert.ok(
      stage4Blocks[i].cStart > stage4Blocks[i - 1].cEnd,
      `Expected strictly forward-only stage4-block cycles, got cStart=${stage4Blocks[i].cStart} after cEnd=${stage4Blocks[i - 1].cEnd}`,
    );
  }
});

test('Out-of-band <250 Hz rumble and ultrasonic interference require no 250 Hz pre-HPF on raw PCM', () => {
  const sampleRate = 48000;
  const cleanWatch = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 5.0,
    bph: 21600,
    driftSecPerDay: 5.0,
    beatErrorMs: 0.4,
  });
  const rumbleWatch = new Float64Array(cleanWatch.length);
  for (let i = 0; i < cleanWatch.length; i++) {
    rumbleWatch[i] =
      cleanWatch[i] +
      0.8 * Math.sin((2 * Math.PI * 60 * i) / sampleRate) +
      0.8 * Math.sin((2 * Math.PI * 120 * i) / sampleRate) +
      0.3 * Math.sin((2 * Math.PI * 22500 * i) / sampleRate);
  }

  const { snapshot, stage5 } = runStreamedPipeline(rumbleWatch, { sampleRate, bph: 21600 }, 128);
  assert.equal(snapshot.stage2.hasGlobalEpochLock, true);
  assert.ok(snapshot.stage4.lockedBeatCount >= 4);
  assert.ok(Math.abs(stage5.driftSecPerDay - 5.0) < 2.0);
  assert.ok(Math.abs(stage5.beatErrorMs - 0.4) < 0.25);
});

test('Mid-clip dropout + phase shifts (+80ms, -65ms, +166.7ms parity swap) re-acquire via Radon into new segmentId for unbiased multi-segment OLS', () => {
  const sampleRate = 48000;
  const bph = 21600;
  const trueDrift = 10.0;
  const trueBeMs = 0.5;

  const scenarios = [
    { name: 'gap +80ms shift', durationSec: 18.5, seg1: [0, 6.0] as const, seg2: [12.5, 18.5] as const, shiftMs: 80 },
    { name: 'gap -65ms shift', durationSec: 18.5, seg1: [0, 6.0] as const, seg2: [12.5, 18.5] as const, shiftMs: -65 },
    { name: 'gap +166.7ms parity swap', durationSec: 20.0, seg1: [0, 6.0] as const, seg2: [12.5, 20.0] as const, shiftMs: 166.7 },
    { name: 'late start + gap +50ms shift', durationSec: 30.0, seg1: [6.0, 10.0] as const, seg2: [14.0, 30.0] as const, shiftMs: 50 },
  ];

  for (const sc of scenarios) {
    const totalSamples = Math.floor(sampleRate * sc.durationSec);
    const baseWatch = synthesizeWatchTimegrapherPcm({
      sampleRate,
      durationSec: sc.durationSec + 0.5,
      bph,
      driftSecPerDay: trueDrift,
      beatErrorMs: trueBeMs,
      noiseLevel: 0,
    });
    const pcm = new Float64Array(totalSamples);
    let seed = 0x55aa33cc;
    const shiftSamples = Math.round((sc.shiftMs / 1000) * sampleRate);
    const s1a = Math.floor(sc.seg1[0] * sampleRate);
    const s1b = Math.floor(sc.seg1[1] * sampleRate);
    const s2a = Math.floor(sc.seg2[0] * sampleRate);
    const s2b = Math.floor(sc.seg2[1] * sampleRate);
    for (let i = 0; i < totalSamples; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      let v = 0.004 * (seed / 4294967296 - 0.5);
      if (i >= s1a && i < s1b) v += baseWatch[i];
      else if (i >= s2a && i < s2b) {
        const srcIdx = i - shiftSamples;
        if (srcIdx >= 0 && srcIdx < baseWatch.length) v += baseWatch[srcIdx];
      }
      pcm[i] = v;
    }

    const { events, snapshot, stage5 } = runStreamedPipeline(pcm, { sampleRate, bph });
    const stage4Blocks = events
      .filter((e): e is Extract<PipelineStreamEvent, { type: 'stage4-block' }> => e.type === 'stage4-block')
      .map((e) => e.block);
    for (let i = 1; i < stage4Blocks.length; i++) {
      assert.ok(
        stage4Blocks[i].cStart > stage4Blocks[i - 1].cEnd,
        `${sc.name}: stage4-block cycles must remain strictly forward-only without rewind`,
      );
    }
    const unfoldedCycleIndices = events
      .filter((e): e is Extract<PipelineStreamEvent, { type: 'unfolded-cycle' }> => e.type === 'unfolded-cycle')
      .map((e) => e.cycle.cycleIndex);
    for (let i = 1; i < unfoldedCycleIndices.length; i++) {
      assert.ok(
        unfoldedCycleIndices[i] > unfoldedCycleIndices[i - 1],
        `${sc.name}: 0x unfolded cycleIndex must remain strictly forward-only across lock loss`,
      );
    }
    assert.ok(snapshot.stage4.lockedBeatCount >= 8, `${sc.name}: expected >= 8 locked beats, got ${snapshot.stage4.lockedBeatCount}`);
    assert.ok(snapshot.stage4.pllState.radonBootstrapCount >= 2, `${sc.name}: expected Radon re-acquisition`);
    assert.ok(stage5.segments.length >= 2, `${sc.name}: expected >= 2 segments, got ${stage5.segments.length}`);
    assert.ok(Math.abs(stage5.driftSecPerDay - trueDrift) < 1.5, `${sc.name}: got drift ${stage5.driftSecPerDay}`);
    assert.ok(Math.abs(stage5.beatErrorMs - trueBeMs) < 0.25, `${sc.name}: got BE ${stage5.beatErrorMs}`);

    if (sc.seg1[0] === 0) {
      assert.deepEqual(
        snapshot.stage4.lockTimeline.map((s) => s.state),
        ['locked', 'searching', 'locked'],
        `${sc.name}: expected locked -> searching -> locked`,
      );
    }
  }
});

test('Rate-step tracking (+10 -> +40 s/d) tracks without prior-pinned staircase lag and wide multi-click escapements lock cleanly', () => {
  const sampleRate = 48000;
  const bph = 21600;
  const nominalBeatSec = 3600 / bph;

  // 1) Rate step from +10 s/d to +40 s/d at t = 8 s over 24 s
  const durationSec = 24.0;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const stepPcm = new Float64Array(totalSamples);
  let seed = 0x77771111;
  for (let i = 0; i < totalSamples; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    stepPcm[i] = 0.004 * (seed / 4294967296 - 0.5);
  }
  const clickLen = Math.floor(0.002 * sampleRate);
  let tCursor = 0.08;
  for (let k = 0; tCursor < durationSec - 0.02; k++) {
    const rate = tCursor < 8.0 ? 10.0 : 40.0;
    const beatSec = tCursor + (k % 2 === 1 ? 0.0005 : 0);
    const s0 = Math.floor(beatSec * sampleRate);
    for (let j = 0; j < clickLen && s0 + j < totalSamples; j++) {
      const t = j / sampleRate;
      stepPcm[s0 + j] += 0.9 * Math.exp(-t / 0.0004) * Math.sin(2 * Math.PI * 6200 * t);
    }
    tCursor += nominalBeatSec * (1 - rate / 86400);
  }

  const resStep = runStreamedPipeline(stepPcm, { sampleRate, bph });
  assert.ok(resStep.snapshot.stage4.lockedBeatCount >= 16);
  assert.ok(resStep.snapshot.stage4.meanMatchedFilterCorr > 0.95);
  assert.ok(
    Math.abs(resStep.snapshot.stage4.kalmanLockedRateSPerDay - 40.0) < 4.0,
    `Expected Kalman rate near +40 s/d, got ${resStep.snapshot.stage4.kalmanLockedRateSPerDay}`,
  );

  // 2) Wide multi-click escapements (valley at centroid)
  const clickLayouts = [
    {
      name: '3-click 12ms Swiss lever',
      clicks: [
        { offsetMs: 0, amp: 0.9, freqHz: 6200 },
        { offsetMs: 4.5, amp: 0.7, freqHz: 4800 },
        { offsetMs: 11.5, amp: 0.85, freqHz: 7400 },
      ],
    },
    {
      name: '2-click 8ms equal amplitude',
      clicks: [
        { offsetMs: 0, amp: 0.9, freqHz: 6200 },
        { offsetMs: 8.0, amp: 0.9, freqHz: 7100 },
      ],
    },
  ];
  const actualBeatSec = nominalBeatSec * (1 - 10.0 / 86400);
  for (const layout of clickLayouts) {
    const nWide = Math.floor(sampleRate * 8.0);
    const widePcm = new Float64Array(nWide);
    seed = 0x13572468;
    for (let i = 0; i < nWide; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      widePcm[i] = 0.004 * (seed / 4294967296 - 0.5);
    }
    const cLen = Math.floor(0.0018 * sampleRate);
    for (let k = 0; ; k++) {
      const beatSec = 0.08 + k * actualBeatSec + (k % 2 === 1 ? 0.0005 : 0);
      if (beatSec > 8.0 - 0.03) break;
      for (const clk of layout.clicks) {
        const s0 = Math.floor((beatSec + clk.offsetMs / 1000) * sampleRate);
        for (let j = 0; j < cLen && s0 + j < nWide; j++) {
          const t = j / sampleRate;
          widePcm[s0 + j] += clk.amp * Math.exp(-t / 0.00035) * Math.sin(2 * Math.PI * clk.freqHz * t);
        }
      }
    }
    const resWide = runStreamedPipeline(widePcm, { sampleRate, bph });
    assert.ok(resWide.snapshot.stage4.lockedBeatCount >= 6, `${layout.name}: expected >= 6 locked beats`);
    assert.ok(Math.abs(resWide.stage5.driftSecPerDay - 10.0) < 1.5, `${layout.name}: got ${resWide.stage5.driftSecPerDay}`);
    assert.ok(Math.abs(resWide.stage5.beatErrorMs - 0.5) < 0.25, `${layout.name}: got ${resWide.stage5.beatErrorMs}`);
  }
});

test('End-to-end streaming pipeline resists +2.5 ms nudge, intermittent narrowband tone, and upsampled 16 kHz mic whine', () => {
  const sampleRate = 48000;
  const bph = 21600;
  const T = 3600 / bph;

  // 1) +2.5 ms nudge at t = 10.5 s in 23 s clip drops lock, re-acquires forward-only into segment 1, and preserves unbiased OLS
  const nudgeDurationSec = 23.0;
  const nNudge = Math.floor(sampleRate * nudgeDurationSec);
  const nudgePcm = new Float64Array(nNudge);
  let seed = 0x99887766;
  for (let i = 0; i < nNudge; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    nudgePcm[i] = 0.004 * (seed / 4294967296 - 0.5);
  }
  const actualBeatSec = T * (1 - 10.0 / 86400);
  const clickLen = Math.floor(0.002 * sampleRate);
  for (let k = 0; ; k++) {
    let tBeat = 0.08 + k * actualBeatSec + (k % 2 === 1 ? 0.0005 : 0);
    if (tBeat >= 10.5) tBeat += 0.0025;
    if (tBeat > nudgeDurationSec - 0.02) break;
    const s0 = Math.floor(tBeat * sampleRate);
    for (let j = 0; j < clickLen && s0 + j < nNudge; j++) {
      const t = j / sampleRate;
      nudgePcm[s0 + j] += 0.9 * Math.exp(-t / 0.0004) * Math.sin(2 * Math.PI * 6200 * t);
    }
  }
  const resNudge = runStreamedPipeline(nudgePcm, { sampleRate, bph });
  assert.ok(Math.abs(resNudge.stage5.driftSecPerDay - 10.0) < 1.5, `Got ${resNudge.stage5.driftSecPerDay}`);
  assert.ok(Math.abs(resNudge.stage5.beatErrorMs - 0.5) < 0.15, `Got ${resNudge.stage5.beatErrorMs}`);
  assert.ok(resNudge.stage5.beats.every((b) => !b.isInlier || b.segmentId !== 0 || b.arrivalTimeSec < 10.5));
  assert.ok(resNudge.stage5.segments.length >= 2 || resNudge.stage5.outlierCount >= 1);

  // 2) Upsampled 16 kHz mic with -70 dBFS 12 kHz whine
  const baseWatch = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 6.0,
    bph,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.4,
    noiseLevel: 0.015,
  });
  for (let i = 0; i < baseWatch.length; i++) baseWatch[i] *= 0.05;
  const fftLen = 1 << Math.ceil(Math.log2(baseWatch.length));
  const fft = new FFT(fftLen);
  const spec = new Float64Array(fftLen * 2);
  const inp = new Float64Array(fftLen);
  inp.set(baseWatch);
  fft.realTransform(spec, inp);
  const cutBin = Math.floor((7500 * fftLen) / sampleRate);
  for (let k = cutBin; k <= fftLen / 2; k++) {
    spec[k * 2] = 0;
    spec[k * 2 + 1] = 0;
  }
  fft.completeSpectrum(spec);
  const out = new Float64Array(fftLen * 2);
  fft.inverseTransform(out, spec);
  const whinePcm = new Float64Array(baseWatch.length);
  for (let i = 0; i < whinePcm.length; i++) {
    const t = i / sampleRate;
    whinePcm[i] = out[i * 2] + (t % 0.41 < 0.14 ? 0.0003 * Math.sin(2 * Math.PI * 12000 * t) : 0);
  }
  const resWhine = runStreamedPipeline(whinePcm, { sampleRate, bph });
  assert.ok(resWhine.snapshot.stage4.lockedBeatCount >= 4);
  assert.ok(Math.abs(resWhine.stage5.driftSecPerDay - 8.5) < 2.5);
  assert.ok(Math.abs(resWhine.stage5.beatErrorMs - 0.4) < 0.25);
});

// ============================================================================
// 3. ASYMMETRIC ESCAPEMENT MICRO 3x SUITE (ALL 10 SCENARIOS)
// ============================================================================

test('Asymmetric Escapement 1: Reversed unlock/drop energy (0.00 ms true BE) eliminates >1.4 ms centroid bias while preserving exact OLS rate', () => {
  const pcm = synthesizeAsymmetricEscapementPcm({
    sampleRate: 48000,
    durationSec: 8.5,
    bph: 21600,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.0,
    evenClicks: [
      { offsetMs: 0.0, amp: 0.95 },
      { offsetMs: 2.5, amp: 0.45 },
      { offsetMs: 7.5, amp: 0.3 },
    ],
    oddClicks: [
      { offsetMs: 0.0, amp: 0.3 },
      { offsetMs: 2.5, amp: 0.45 },
      { offsetMs: 7.5, amp: 0.95 },
    ],
  });

  const { snapshot, stage5 } = runStreamedPipeline(pcm, { sampleRate: 48000, bph: 21600 });
  assert.equal(snapshot.stage1.fftSize, 128);
  assert.equal(snapshot.stage1.frameRateHz, 2000);
  assert.equal(snapshot.stage4.microOnsetActive, true);
  assert.equal(snapshot.stage4.microBeatErrorConfidence, 'high');
  assert.ok(snapshot.stage4.microXcorrSimilarity > 0.7);
  assert.ok(snapshot.stage4.microSuperFolds.length >= 1);
  assert.ok(snapshot.stage4.microRepresentativeFold !== null);
  assert.ok(snapshot.stage4.microRepresentativeFold.profile.length >= 600 && snapshot.stage4.microRepresentativeFold.profile.length <= 750);
  assert.ok(snapshot.stage4.microRepresentativeFold.beatErrorMs < 0.2);
  assert.ok(snapshot.stage4.macroCentroidBeatErrorMs > 1.4);
  assert.ok(stage5.beatErrorMs < 0.2);
  assert.ok(snapshot.stage4.kalmanLockedBeatErrorMs < 0.2);
  assert.ok(Math.abs(stage5.driftSecPerDay - 8.5) < 1.5);

  const macroOnly = runStreamedPipeline(pcm, { sampleRate: 48000, bph: 21600, enableMicroOnsetBeatError: false });
  assert.ok(
    Math.abs(stage5.driftSecPerDay - macroOnly.stage5.driftSecPerDay) < 1e-6,
    `Micro shift must leave Stage 5 OLS rate invariant (${stage5.driftSecPerDay} vs ${macroOnly.stage5.driftSecPerDay})`,
  );
});

test('Asymmetric Escapement 2: Non-zero BE (0.85 ms and 2.40 ms) opposing centroid pull is recovered within 0.20 ms', () => {
  for (const trueBeMs of [0.85, 2.4]) {
    const pcm = synthesizeAsymmetricEscapementPcm({
      sampleRate: 48000,
      durationSec: 8.5,
      bph: 21600,
      driftSecPerDay: -11.0,
      oddOffsetMs: -trueBeMs,
      evenClicks: [
        { offsetMs: 0.0, amp: 0.95 },
        { offsetMs: 2.5, amp: 0.45 },
        { offsetMs: 7.5, amp: 0.3 },
      ],
      oddClicks: [
        { offsetMs: 0.0, amp: 0.3 },
        { offsetMs: 2.5, amp: 0.45 },
        { offsetMs: 7.5, amp: 0.95 },
      ],
    });
    const { stage5 } = runStreamedPipeline(pcm, { sampleRate: 48000, bph: 21600 });
    assert.ok(Math.abs(stage5.beatErrorMs - trueBeMs) < 0.2, `Expected BE ~${trueBeMs} ms, got ${stage5.beatErrorMs}`);
    assert.ok(Math.abs(stage5.driftSecPerDay - -11.0) < 1.5);
  }
});

test('Asymmetric Escapement 3: 15 dB (5.6x) Tick/Tock loudness imbalance stays free of threshold time-walk (<0.20 ms)', () => {
  const pcm = synthesizeAsymmetricEscapementPcm({
    sampleRate: 48000,
    durationSec: 8.5,
    bph: 21600,
    driftSecPerDay: 7.5,
    beatErrorMs: 0.4,
    evenClicks: [{ offsetMs: 0.0, amp: 1.0 }],
    oddClicks: [{ offsetMs: 0.0, amp: 0.178 }],
  });
  const { snapshot, stage5 } = runStreamedPipeline(pcm, { sampleRate: 48000, bph: 21600 });
  assert.equal(snapshot.stage4.microOnsetActive, true);
  assert.ok(Math.abs(stage5.beatErrorMs - 0.4) < 0.2);
  assert.ok(Math.abs(stage5.driftSecPerDay - 7.5) < 1.5);
});

test('Asymmetric Escapement 4: High-beat 36,000 BPH tight 3-click escapement ([0, 1.5, 5.0 ms] reversed) recovers 0.50 ms BE within 0.20 ms', () => {
  const pcm = synthesizeAsymmetricEscapementPcm({
    sampleRate: 48000,
    durationSec: 6.5,
    bph: 36000,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.5,
    evenClicks: [
      { offsetMs: 0.0, amp: 0.95, decayMs: 0.3 },
      { offsetMs: 1.5, amp: 0.45, decayMs: 0.3 },
      { offsetMs: 5.0, amp: 0.3, decayMs: 0.3 },
    ],
    oddClicks: [
      { offsetMs: 0.0, amp: 0.3, decayMs: 0.3 },
      { offsetMs: 1.5, amp: 0.45, decayMs: 0.3 },
      { offsetMs: 5.0, amp: 0.95, decayMs: 0.3 },
    ],
  });
  const { snapshot, stage5 } = runStreamedPipeline(pcm, { sampleRate: 48000, bph: 36000 });
  assert.equal(snapshot.stage4.microOnsetActive, true);
  assert.equal(snapshot.stage4.microBeatErrorConfidence, 'high');
  assert.ok(Math.abs(stage5.beatErrorMs - 0.5) < 0.2, `Got BE ${stage5.beatErrorMs}`);
  assert.ok(Math.abs(stage5.driftSecPerDay - 8.5) < 2.0);
});

test('Asymmetric Escapement 5: High drift (+120 s/day) + strong 60 Hz comb de-slopes and cancels comb at 2 kHz', () => {
  const pcm = synthesizeAsymmetricEscapementPcm({
    sampleRate: 48000,
    durationSec: 8.5,
    bph: 21600,
    driftSecPerDay: 120.0,
    beatErrorMs: 0.45,
    combFreqHz: 60,
    combAmp: 0.22,
    evenClicks: [
      { offsetMs: 0.0, amp: 0.85 },
      { offsetMs: 3.0, amp: 0.4 },
      { offsetMs: 7.5, amp: 0.3 },
    ],
    oddClicks: [
      { offsetMs: 0.0, amp: 0.3 },
      { offsetMs: 3.0, amp: 0.4 },
      { offsetMs: 7.5, amp: 0.85 },
    ],
  });
  const { snapshot, stage5 } = runStreamedPipeline(pcm, { sampleRate: 48000, bph: 21600 });
  assert.equal(snapshot.stage4.microOnsetActive, true);
  assert.ok(Math.abs(stage5.driftSecPerDay - 120.0) < 2.5, `Got rate ${stage5.driftSecPerDay}`);
  assert.ok(Math.abs(stage5.beatErrorMs - 0.45) < 0.2, `Got BE ${stage5.beatErrorMs}`);
});

test('Asymmetric Escapement 6: Mid-clip dropout + +166.7 ms parity swap aligns Micro onset independently per segmentId', () => {
  const pcm = synthesizeAsymmetricEscapementPcm({
    sampleRate: 48000,
    durationSec: 20.0,
    bph: 21600,
    driftSecPerDay: 10.0,
    beatErrorMs: 0.55,
    segments: [
      [0, 6.0, 0],
      [12.5, 20.0, 166.7],
    ],
    evenClicks: [
      { offsetMs: 0.0, amp: 0.9 },
      { offsetMs: 2.5, amp: 0.45 },
      { offsetMs: 7.5, amp: 0.3 },
    ],
    oddClicks: [
      { offsetMs: 0.0, amp: 0.3 },
      { offsetMs: 2.5, amp: 0.45 },
      { offsetMs: 7.5, amp: 0.9 },
    ],
  });
  const { stage5 } = runStreamedPipeline(pcm, { sampleRate: 48000, bph: 21600 });
  assert.ok(stage5.segments.length >= 2);
  assert.ok(Math.abs(stage5.driftSecPerDay - 10.0) < 1.5);
  assert.ok(Math.abs(stage5.beatErrorMs - 0.55) < 0.2, `Got BE ${stage5.beatErrorMs}`);
});

test('Asymmetric Escapement 7: Short clip (3.2 s, <3 blocks) partial flush refines BE and rescues missing Tock unlocking via cross-parity', () => {
  const shortValid = synthesizeAsymmetricEscapementPcm({
    sampleRate: 48000,
    durationSec: 3.2,
    bph: 21600,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.4,
    evenClicks: [
      { offsetMs: 0.0, amp: 0.9 },
      { offsetMs: 2.5, amp: 0.45 },
      { offsetMs: 7.5, amp: 0.3 },
    ],
    oddClicks: [
      { offsetMs: 0.0, amp: 0.3 },
      { offsetMs: 2.5, amp: 0.45 },
      { offsetMs: 7.5, amp: 0.9 },
    ],
  });
  const resValid = runStreamedPipeline(shortValid, { sampleRate: 48000, bph: 21600 });
  assert.equal(resValid.snapshot.stage4.microOnsetActive, true);
  assert.equal(resValid.snapshot.stage4.microSuperFoldCount, 1);
  assert.equal(resValid.snapshot.stage4.microBeatErrorConfidence, 'high');
  assert.ok(Math.abs(resValid.stage5.beatErrorMs - 0.4) < 0.2);

  const missingUnlock = synthesizeAsymmetricEscapementPcm({
    sampleRate: 48000,
    durationSec: 3.2,
    bph: 21600,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.4,
    evenClicks: [
      { offsetMs: 0.0, amp: 0.9 },
      { offsetMs: 3.5, amp: 0.45 },
      { offsetMs: 7.5, amp: 0.5 },
    ],
    oddClicks: [
      { offsetMs: 3.5, amp: 0.55 },
      { offsetMs: 7.5, amp: 0.9 },
    ],
  });
  const resMissing = runStreamedPipeline(missingUnlock, { sampleRate: 48000, bph: 21600 });
  assert.equal(resMissing.snapshot.stage4.microOnsetActive, true);
  assert.equal(resMissing.snapshot.stage4.microBeatErrorConfidence, 'high');
  assert.ok(resMissing.snapshot.stage4.microXcorrSimilarity > 0.55);
  assert.ok(Math.abs(resMissing.stage5.beatErrorMs - 0.4) < 0.22);
  assert.ok(Math.abs(resMissing.snapshot.stage4.evenBurstSpanMs - resMissing.snapshot.stage4.oddBurstSpanMs) > 2.0);
});

test('Asymmetric Escapement 8: Faint Tick unlocking (+15.3 s/d real-watch model) avoids +3.6 ms impulse jump and skips short trailing partial tail', () => {
  const pcm = synthesizeAsymmetricEscapementPcm({
    sampleRate: 48000,
    durationSec: 11.5,
    bph: 21600,
    driftSecPerDay: 15.3,
    beatErrorMs: 0.15,
    evenClicks: [
      { offsetMs: 0.0, amp: 0.05, decayMs: 0.45 },
      { offsetMs: 3.6, amp: 0.55, decayMs: 0.45 },
      { offsetMs: 11.6, amp: 0.95, decayMs: 0.5 },
    ],
    oddClicks: [
      { offsetMs: 0.0, amp: 0.72, decayMs: 0.35 },
      { offsetMs: 4.0, amp: 0.38, decayMs: 0.4 },
      { offsetMs: 11.6, amp: 0.95, decayMs: 0.5 },
    ],
    whiteNoiseAmp: 0.014,
    coloredNoiseAmp: 0.01,
  });

  const { snapshot, stage5 } = runStreamedPipeline(pcm, { sampleRate: 48000, bph: 21600 });
  assert.equal(snapshot.stage4.microOnsetActive, true);
  assert.equal(snapshot.stage4.microBeatErrorConfidence, 'high');
  assert.equal(snapshot.stage4.microSuperFoldCount, 1);
  assert.ok(snapshot.stage4.microXcorrSimilarity > 0.65);
  assert.ok(Math.abs(stage5.beatErrorMs - 0.15) < 0.22, `Got BE ${stage5.beatErrorMs}`);
  assert.ok(Math.abs(stage5.driftSecPerDay - 15.3) < 1.5, `Got rate ${stage5.driftSecPerDay}`);
});

test('Asymmetric Escapement 9: Drifting 60.018 Hz (+300 ppm) dual 60+120 Hz comb is cancelled post-fold in 3x super-fold (+27.2 s/d)', () => {
  const sampleRate = 48000;
  const pcm = synthesizeAsymmetricEscapementPcm({
    sampleRate,
    durationSec: 12.0,
    bph: 21600,
    driftSecPerDay: 27.2,
    beatErrorMs: 0.25,
    combAmp: 0,
    evenClicks: [
      { offsetMs: 0.0, amp: 0.5, decayMs: 0.35 },
      { offsetMs: 5.0, amp: 0.45, decayMs: 0.35 },
      { offsetMs: 12.0, amp: 0.9, decayMs: 0.4 },
    ],
    oddClicks: [
      { offsetMs: 0.0, amp: 0.5, decayMs: 0.35 },
      { offsetMs: 5.0, amp: 0.45, decayMs: 0.35 },
      { offsetMs: 12.0, amp: 0.9, decayMs: 0.4 },
    ],
  });

  const periodSamples = sampleRate / 60.018;
  for (let i = 0; i < pcm.length; i++) {
    const ph1 = (i + 317) % periodSamples;
    const ph2 = (i + 317 + 0.5 * periodSamples) % periodSamples;
    if (ph1 < 36) pcm[i] += 0.35 * Math.exp(-ph1 / 9) * Math.sin((2 * Math.PI * 5800 * i) / sampleRate);
    if (ph2 < 36) pcm[i] += 0.2 * Math.exp(-ph2 / 9) * Math.sin((2 * Math.PI * 6400 * i) / sampleRate);
  }

  const { snapshot, stage5 } = runStreamedPipeline(pcm, { sampleRate, bph: 21600, bootstrapBeats: 20 });
  assert.equal(snapshot.stage4.microOnsetActive, true);
  assert.ok(snapshot.stage4.microRepresentativeFold !== null);
  const fold = snapshot.stage4.microRepresentativeFold;
  const n = fold.profile.length;
  const binMs = fold.cyclePeriodMs / n;
  const maskBins = Math.round(22 / binMs);
  const evenBin = fold.evenMacroPhaseMs / binMs;
  const oddBin = fold.oddMacroPhaseMs / binMs;
  let peakVal = 0;
  let quietMax = 0;
  for (let i = 0; i < n; i++) {
    if (fold.profile[i] > peakVal) peakVal = fold.profile[i];
    const dE = Math.min(Math.abs(i - evenBin), n - Math.abs(i - evenBin));
    const dO = Math.min(Math.abs(i - oddBin), n - Math.abs(i - oddBin));
    if (dE > maskBins && dO > maskBins && fold.profile[i] > quietMax) quietMax = fold.profile[i];
  }
  assert.ok(quietMax / Math.max(1e-9, peakVal) < 0.08);
  assert.ok(snapshot.stage4.evenBurstSpanMs >= 10.5 && snapshot.stage4.evenBurstSpanMs <= 14.5 && snapshot.stage4.oddBurstSpanMs >= 10.5);
  assert.ok(Math.abs(stage5.beatErrorMs - 0.25) < 0.2);
  assert.ok(Math.abs(stage5.driftSecPerDay - 27.2) < 1.5);
});

test('Asymmetric Escapement 10: Seamless 2xT_beat folding eliminates 0 / 2xT0 wrap-boundary stretch and tear at +/-300 s/d', () => {
  for (const driftSecPerDay of [300, -300]) {
    const wrapShiftMs = driftSecPerDay > 0 ? 259.0 : 238.0;
    const pcm = synthesizeAsymmetricEscapementPcm({
      sampleRate: 48000,
      durationSec: 9.0,
      bph: 21600,
      driftSecPerDay,
      beatErrorMs: 0.45,
      segments: [[0, 9.0, wrapShiftMs]],
      evenClicks: [
        { offsetMs: 0.0, amp: 0.8, decayMs: 0.35 },
        { offsetMs: 5.0, amp: 0.45, decayMs: 0.35 },
        { offsetMs: 12.0, amp: 0.95, decayMs: 0.4 },
      ],
      oddClicks: [
        { offsetMs: 0.0, amp: 0.8, decayMs: 0.35 },
        { offsetMs: 5.0, amp: 0.45, decayMs: 0.35 },
        { offsetMs: 12.0, amp: 0.95, decayMs: 0.4 },
      ],
    });
    const { snapshot, stage5 } = runStreamedPipeline(pcm, { sampleRate: 48000, bph: 21600 });
    assert.equal(snapshot.stage4.microOnsetActive, true);
    assert.ok(snapshot.stage4.microRepresentativeFold !== null);
    const fold = snapshot.stage4.microRepresentativeFold;
    const straddlesZero = (phaseMs: number) => phaseMs > fold.cyclePeriodMs - 14 || phaseMs < 3;
    assert.ok(straddlesZero(fold.evenOnsetPhaseMs) || straddlesZero(fold.oddOnsetPhaseMs));
    assert.ok(Math.abs(snapshot.stage4.evenBurstSpanMs - snapshot.stage4.oddBurstSpanMs) < 0.6);
    assert.ok(Math.abs(stage5.beatErrorMs - 0.45) < 0.2);
    assert.ok(Math.abs(stage5.driftSecPerDay - driftSecPerDay) < 2.5);
  }
});

// ============================================================================
// 4. REALTIME LONG-RUN, MID-STREAM REACTIVITY & REAL WAV FIXTURES
// ============================================================================

test('Long-run >85s streaming at -250 s/d and +250 s/d crosses >1 full 2xT0 cycle boundary and >60s compaction with zero lock loss', () => {
  // 28,800 BPH (2*T0 = 250 ms) over 92 s at +/-250 s/d drifts +/-266.2 ms (> 1 full 2*T0 cycle)
  // and exceeds 60 s + 15 s = 75 s to trigger Stage 1 sliding frameEnvelope compaction.
  const sampleRate = 24000;
  const bph = 28800;
  const durationSec = 92.0;

  for (const driftSecPerDay of [-250.0, 250.0]) {
    const pcm = synthesizeWatchTimegrapherPcm({
      sampleRate,
      durationSec,
      bph,
      driftSecPerDay,
      beatErrorMs: 0.35,
      injectOutlierBeatIndex: -1,
      noiseLevel: 0.003,
    });
    const { snapshot, stage5 } = runStreamedPipeline(pcm, { sampleRate, bph, bootstrapBeats: 15 }, 4096);

    assert.equal(
      snapshot.stage4.lockRatio,
      1,
      `drift=${driftSecPerDay}: expected zero lock loss (lockRatio=1), got ${snapshot.stage4.lockRatio}`,
    );
    assert.equal(snapshot.stage4.pllState.radonBootstrapCount, 1, `drift=${driftSecPerDay}: expected single acquisition without lock loss`);
    assert.equal(stage5.segments.length, 1, `drift=${driftSecPerDay}: expected 1 continuous tracking segment`);
    assert.ok(
      snapshot.stage4.lockedBeatCount >= 80,
      `drift=${driftSecPerDay}: expected >= 80 locked beats, got ${snapshot.stage4.lockedBeatCount}`,
    );
    assert.ok(
      Math.abs(stage5.driftSecPerDay - driftSecPerDay) < 1.5,
      `drift=${driftSecPerDay}: expected rate near ${driftSecPerDay} s/d, got ${stage5.driftSecPerDay}`,
    );
    assert.ok(Math.abs(stage5.beatErrorMs - 0.35) < 0.2, `drift=${driftSecPerDay}: got BE ${stage5.beatErrorMs}`);

    // Verify nearest-physical-watch-cycle Kalman stepping: strictly increasing Even beat grid indices
    const evenIndices = snapshot.stage4.points.filter((p) => p.parity === 'even').map((p) => p.beatIndex);
    for (let i = 1; i < evenIndices.length; i++) {
      assert.ok(evenIndices[i] > evenIndices[i - 1], `Expected monotonic physical watch beatIndex stepping at idx ${i}`);
    }

    // Verify 0x unfolded visual detections preserve BOTH Even (Tick) and Odd (Tock) across a full 2*T0 wrap
    const unfoldedEven = snapshot.unfoldedBeats.filter((b) => b.parity === 'even');
    const unfoldedOdd = snapshot.unfoldedBeats.filter((b) => b.parity === 'odd');
    assert.ok(
      unfoldedOdd.length >= unfoldedEven.length * 0.9,
      `drift=${driftSecPerDay}: 0x Tocks dropped across wrap (${unfoldedOdd.length} odd vs ${unfoldedEven.length} even)`,
    );
    // Confirm no 10s slice loses 0x Tocks when Even wraps into the second half [T0, 2*T0) of nominal cycles
    for (let tStart = 10; tStart < durationSec - 10; tStart += 10) {
      const sliceOdd = unfoldedOdd.filter((b) => b.arrivalTimeSec >= tStart && b.arrivalTimeSec < tStart + 10).length;
      const sliceEven = unfoldedEven.filter((b) => b.arrivalTimeSec >= tStart && b.arrivalTimeSec < tStart + 10).length;
      assert.ok(
        sliceOdd >= Math.max(10, sliceEven * 0.8),
        `drift=${driftSecPerDay} [${tStart}..${tStart + 10}s]: expected continuous 0x Tocks, got ${sliceOdd} odd vs ${sliceEven} even`,
      );
    }
  }
});

test('Mid-stream updateConfig preserves lock on Stage 1/2 settings and emits pipeline-reset + re-locks on BPH change (21,600 -> 28,800)', () => {
  const sampleRate = 48000;
  const clip216 = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 12.0,
    bph: 21600,
    driftSecPerDay: 9.0,
    beatErrorMs: 0.4,
    injectOutlierBeatIndex: -1,
  });

  const proc = new TimegrapherStreamProcessor({ sampleRate, bph: 21600, bootstrapBeats: 15 });
  const collator = new PipelineCollator();

  // Stream first 6.0 s -> achieves lock at M=15 (8 cycles/block)
  const firstHalf = clip216.subarray(0, 6 * sampleRate);
  collator.ingest(proc.pushPcm(firstHalf));
  const snapBefore = collator.project({ resolvedClock: makeNominalClock(sampleRate), horizonSec: 0 });
  assert.equal(snapBefore.stage4.pllState.lockState, 'locked');
  const beatsBefore = snapBefore.stage4.totalBeats;
  assert.ok(beatsBefore >= 2);

  // Mid-stream update of bootstrapBeats (15 -> 5), combCancellationEnabled, and Stage 1 params
  const updEv = proc.updateConfig({
    bootstrapBeats: 5,
    combCancellationEnabled: false,
    fMinHz: 3500,
    fMaxHz: 15000,
    whiteningGamma: 2.2,
  });
  assert.equal(
    updEv.some((e) => e.type === 'pipeline-reset'),
    false,
    'Non-BPH config change must not emit pipeline-reset',
  );
  collator.ingest(updEv);

  // Stream second 6.0 s -> retains lock and collated points, emits new 3-cycle (M=5) blocks immediately
  const secondHalfEv = proc.pushPcm(clip216.subarray(6 * sampleRate));
  collator.ingest(secondHalfEv);
  const newLockedBlocks = secondHalfEv
    .filter((e): e is Extract<PipelineStreamEvent, { type: 'stage4-block' }> => e.type === 'stage4-block')
    .map((e) => e.block)
    .filter((b) => b.state === 'locked');
  assert.ok(newLockedBlocks.length >= 3, `Expected faster M=5 cadence (3 cycles/block), got ${newLockedBlocks.length} blocks`);
  assert.equal(newLockedBlocks[0].cEnd - newLockedBlocks[0].cStart + 1, 3);

  const snapAfter = collator.project({ resolvedClock: makeNominalClock(sampleRate), horizonSec: 0 });
  assert.equal(snapAfter.stage4.pllState.lockState, 'locked');
  assert.ok(snapAfter.stage4.totalBeats > beatsBefore + 4);
  assert.equal(snapAfter.stage2.combCancellationEnabled, false);
  assert.equal(snapAfter.stage1.fMinHz, 3500);
  assert.equal(snapAfter.stage1.fMaxHz, 15000);
  assert.equal(snapAfter.stage1.whiteningGamma, 2.2);

  // Mid-stream BPH change (21,600 -> 28,800): emits pipeline-reset, clears collated points, and re-locks on 28,800 BPH PCM
  const bphResetEv = proc.updateConfig({ bph: 28800, bootstrapBeats: 15, combCancellationEnabled: true });
  assert.ok(
    bphResetEv.some((e) => e.type === 'pipeline-reset' && e.reason === 'bph-change' && e.bph === 28800),
    'Changing BPH must emit pipeline-reset with reason bph-change',
  );
  collator.ingest(bphResetEv);
  assert.equal(collator.sessionBeatCount, 0);

  const clip288 = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 6.0,
    bph: 28800,
    driftSecPerDay: -6.5,
    beatErrorMs: 0.3,
    injectOutlierBeatIndex: -1,
  });
  collator.ingest(proc.pushPcm(clip288));
  collator.ingest(proc.flush());
  const snap288 = collator.project({ resolvedClock: makeNominalClock(sampleRate), horizonSec: 0 });
  const stage5_288 = regressWatchBeatPoints(snap288.stage4, { bph: 28800 });
  assert.equal(snap288.stage4.bph, 28800);
  assert.ok(snap288.stage4.lockedBeatCount >= 4);
  assert.ok(Math.abs(stage5_288.driftSecPerDay - -6.5) < 2.0, `Expected -6.5 s/d at 28,800 BPH, got ${stage5_288.driftSecPerDay}`);
});

test('Persistent single-parity loss drops lock instead of staying zombie-locked on Tock alone, and re-acquires both parities when shifted', () => {
  const sampleRate = 48000;
  const bph = 21600;
  const T = 3600 / bph;
  const actualBeatSec = T * (1 - 10.0 / 86400);
  const clickLen = Math.floor(0.002 * sampleRate);

  const makeSingleParityScenario = (durationSec: number, evenModeAfter7s: 'drop' | 'shift4ms') => {
    const n = Math.floor(sampleRate * durationSec);
    const pcm = new Float64Array(n);
    let seed = 0x31415926;
    for (let i = 0; i < n; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      pcm[i] = 0.003 * (seed / 4294967296 - 0.5);
    }
    for (let k = 0; ; k++) {
      const isEven = k % 2 === 0;
      let tBeat = 0.08 + k * actualBeatSec + (isEven ? 0 : 0.0004);
      if (tBeat > durationSec - 0.02) break;
      if (tBeat >= 7.0 && isEven) {
        if (evenModeAfter7s === 'drop') continue;
        tBeat += 0.004;
      }
      const s0 = Math.floor(tBeat * sampleRate);
      for (let j = 0; j < clickLen && s0 + j < n; j++) {
        const t = j / sampleRate;
        pcm[s0 + j] += 0.9 * Math.exp(-t / 0.0004) * Math.sin(2 * Math.PI * 6200 * t);
      }
    }
    return pcm;
  };

  // 1) Even (Tick) disappears after t = 7 s while Odd (Tock) keeps ticking -> must drop lock to 'searching'
  const droppedPcm = makeSingleParityScenario(18.0, 'drop');
  const resDrop = runStreamedPipeline(droppedPcm, { sampleRate, bph });
  assert.equal(resDrop.snapshot.stage4.pllState.lockState, 'searching', 'Persistent Tock-only signal must drop lock to searching');
  assert.deepEqual(
    resDrop.snapshot.stage4.lockTimeline.map((s) => s.state),
    ['locked', 'searching'],
  );

  // 2) Even (Tick) shifts +4.0 ms at t = 7 s while Odd (Tock) stays on grid -> drops single-parity lock and re-acquires both parities in segment 1
  const shiftedPcm = makeSingleParityScenario(22.0, 'shift4ms');
  const resShift = runStreamedPipeline(shiftedPcm, { sampleRate, bph });
  assert.equal(resShift.snapshot.stage4.pllState.lockState, 'locked');
  assert.ok(resShift.stage5.segments.length >= 2, `Expected re-acquisition into segment 1, got ${resShift.stage5.segments.length}`);
  const seg1Points = resShift.snapshot.stage4.points.filter((p) => (p.segmentId ?? 0) >= 1);
  const seg1Evens = seg1Points.filter((p) => p.parity === 'even');
  const seg1Odds = seg1Points.filter((p) => p.parity === 'odd');
  assert.ok(
    seg1Evens.length >= 2 && seg1Odds.length >= 2,
    `Expected both Even & Odd locked in seg 1, got ${seg1Evens.length}e/${seg1Odds.length}o`,
  );
  assert.ok(Math.abs(resShift.stage5.driftSecPerDay - 10.0) < 1.5, `Got drift ${resShift.stage5.driftSecPerDay}`);
});

test('Watch + strong 60 Hz comb drops lock cleanly to searching when watch is removed while 60 Hz comb keeps running', () => {
  const sampleRate = 48000;
  const bph = 21600;
  const watchDurSec = 8.0;
  const totalDurSec = 18.0;
  const totalSamples = Math.floor(sampleRate * totalDurSec);
  const watchPcm = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: watchDurSec,
    bph,
    driftSecPerDay: 11.0,
    beatErrorMs: 0.4,
    noiseLevel: 0.004,
  });

  const pcm = new Float32Array(totalSamples);
  const p60 = Math.round(sampleRate / 60);
  const off60 = Math.round(0.0052 * sampleRate);
  let seed = 0x55aa1234;
  for (let i = 0; i < totalSamples; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const roomNoise = 0.004 * (seed / 0xffffffff - 0.5);
    const toothIdx = Math.floor((i + p60 - off60) / p60);
    const ph = (i - off60 + p60 * 100) % p60;
    const mod = 1.0 + 0.1 * Math.sin(toothIdx * 1.3);
    const combEnv = ph < 36 ? mod * Math.exp(-ph / 9) : 0;
    const carrier = Math.sin((2 * Math.PI * 5800 * i) / sampleRate) + 0.65 * Math.sin((2 * Math.PI * 8600 * i) / sampleRate);
    pcm[i] = (i < watchPcm.length ? watchPcm[i] : roomNoise) + 0.2 * combEnv * carrier;
  }

  const res = runStreamedPipeline(pcm, { sampleRate, bph });
  assert.ok(res.snapshot.stage4.lockedBeatCount >= 4, 'Expected initial lock while watch is present');
  assert.ok(Math.abs(res.stage5.driftSecPerDay - 11.0) < 3.0, `Expected rate near +11 s/d, got ${res.stage5.driftSecPerDay}`);
  assert.equal(
    res.snapshot.stage4.pllState.lockState,
    'searching',
    '2D unbiased comb + crest-SNR gate must drop lock when watch is removed under ongoing 60 Hz comb',
  );
  assert.deepEqual(
    res.snapshot.stage4.lockTimeline.map((s) => s.state),
    ['locked', 'searching'],
  );
  assert.ok(
    res.snapshot.stage4.points.every((pt) => pt.arrivalTimeSec < watchDurSec + 2.0),
    'No zombie-locked beats should be emitted well after watch removal',
  );
});

test('Real WAV fixtures (high_snr.wav and low_snr.wav) lock cleanly via 128-sample chunks with identical rate/BE to single-shot replay', () => {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const fixtureDir = path.resolve(thisDir, '../test_signals');

  for (const filename of ['high_snr.wav', 'low_snr.wav']) {
    const rawBuf = fs.readFileSync(path.join(fixtureDir, filename));
    const ab = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength);
    const parsed = parseWavPcmSamples(ab);
    assert.ok(parsed && parsed.samples.length > 0, `Failed to parse WAV fixture ${filename}`);

    // Single-shot replay via streamClipThroughPipeline
    const singleEvents = streamClipThroughPipeline(parsed.samples, { sampleRate: parsed.sampleRate, bph: 21600 });
    const singleCol = new PipelineCollator();
    singleCol.ingest(singleEvents);
    const singleSnap = singleCol.project({ resolvedClock: makeNominalClock(parsed.sampleRate), horizonSec: 0 });
    const singleStage5 = regressWatchBeatPoints(singleSnap.stage4, { bph: 21600 });

    // Chunked 128-sample live-style replay
    const chunked = runStreamedPipeline(parsed.samples, { sampleRate: parsed.sampleRate, bph: 21600 }, 128);

    assert.ok(
      chunked.snapshot.stage4.lockedBeatCount >= 8,
      `${filename}: expected >= 8 locked beats, got ${chunked.snapshot.stage4.lockedBeatCount}`,
    );
    assert.ok(chunked.snapshot.stage4.lockRatio > 0.8, `${filename}: expected high lockRatio, got ${chunked.snapshot.stage4.lockRatio}`);
    assert.equal(chunked.snapshot.stage4.microOnsetActive, true, `${filename}: expected Micro 3x onset refinement`);
    assert.equal(chunked.stage5.driftSecPerDay, singleStage5.driftSecPerDay, `${filename}: chunked vs single-shot rate mismatch`);
    assert.equal(chunked.stage5.beatErrorMs, singleStage5.beatErrorMs, `${filename}: chunked vs single-shot BE mismatch`);
    assert.deepEqual(chunked.snapshot.stage4.points, singleSnap.stage4.points, `${filename}: chunked vs single-shot points mismatch`);
  }
});
