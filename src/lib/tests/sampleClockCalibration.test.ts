import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG,
  SampleClockCalibrator,
  SampleClockObservation,
  createCalibrationObservation,
  estimateSampleClockDrift,
  resolveBufferSampleClock,
  segmentContiguousClockPoints,
  streamClipThroughPipeline,
} from '../dsp_pipeline/main';
import { PipelineCollator, regressWatchBeatPoints } from '../frontend/main';
import { resamplePcmLinear } from '../notebookEngine';
import { synthesizeWatchTimegrapherPcm } from '../syntheticWatchPcm';

test('estimateSampleClockDrift recovers exact +45 ppm drift and effective sample rate', () => {
  const trueDriftPpm = 45.0;
  const trueSlope = 1 + trueDriftPpm * 1e-6;
  const observations: SampleClockObservation[] = [];

  for (let i = 0; i <= 40; i++) {
    const tPerfSec = i * 0.25; // 10 seconds total
    const obs = createCalibrationObservation({
      performanceTime: 1000 + tPerfSec * 1000,
      contextTime: 2.0 + tPerfSec * trueSlope,
    });
    assert.ok(obs);
    observations.push(obs);
  }

  const snap = estimateSampleClockDrift(observations, 48000, DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG, {
    isRunning: true,
    deviceLabel: 'USB Condenser Mic',
  });

  assert.equal(snap.status, 'locked');
  assert.ok(Math.abs(snap.appliedDriftPpm - 45.0) < 1e-6);
  assert.ok(Math.abs(snap.effectiveSampleRateHz - 48002.16) < 1e-6);
  assert.ok(Math.abs(snap.appliedBiasSPerDay - 3.888) < 1e-4);
  assert.equal(snap.segmentCount, 1);
  assert.equal(snap.observationCount, 41);
});

test('within-segment fixed-effects OLS rejects tab-suspend and 20ms WASAPI xrun steps cleanly', () => {
  const trueDriftPpm = -32.5;
  const trueSlope = 1 + trueDriftPpm * 1e-6;
  const observations: SampleClockObservation[] = [];

  // Segment 1: 6 seconds
  for (let i = 0; i <= 24; i++) {
    const tPerfSec = i * 0.25;
    observations.push({
      performanceTimeMs: 5000 + tPerfSec * 1000,
      contextTimeSec: 1.0 + tPerfSec * trueSlope,
    });
  }

  // Simulate a 4.0-second browser tab suspension where performanceTime advances by 4s
  // while AudioContext contextTime only advanced 0.1s (exceeds 10ms step threshold).
  for (let i = 0; i <= 24; i++) {
    const tPerfSec = 10.0 + i * 0.25;
    observations.push({
      performanceTimeMs: 5000 + tPerfSec * 1000,
      contextTimeSec: 1.0 + 6.0 * trueSlope + 0.1 + i * 0.25 * trueSlope,
    });
  }

  // Segment 3: 20ms WASAPI xrun dropout
  for (let i = 1; i <= 24; i++) {
    const tPerfSec = 16.0 + i * 0.25;
    observations.push({
      performanceTimeMs: 5000 + tPerfSec * 1000,
      contextTimeSec: 1.0 + 12.0 * trueSlope + 0.1 - 0.02 + i * 0.25 * trueSlope,
    });
  }

  const segments = segmentContiguousClockPoints(observations);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].points.length, 25);
  assert.equal(segments[1].points.length, 25);
  assert.equal(segments[2].points.length, 24);

  const snap = estimateSampleClockDrift(observations, 48000, DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG, {
    isRunning: true,
    deviceLabel: 'Built-in Mic',
  });

  assert.equal(snap.segmentCount, 3);
  assert.equal(snap.status, 'locked');
  assert.ok(Math.abs(snap.appliedDriftPpm - -32.5) < 1e-5);
  assert.ok(Math.abs(snap.effectiveSampleRateHz - 48000 * (1 - 32.5e-6)) < 1e-5);
});

test('1-sample quantization SE floor prevents short zero-SSE false lock while noisy streams stay calibrating', () => {
  const trueSlope = 1 + 40e-6;

  // 3 collinear points over 0.5s have SSE=0, but 1/Fs quantization floor keeps SE >> 5 ppm -> calibrating (0 ppm applied)
  const shortCollinear: SampleClockObservation[] = [
    { performanceTimeMs: 1000, contextTimeSec: 1.0 },
    { performanceTimeMs: 1250, contextTimeSec: 1.0 + 0.25 * trueSlope },
    { performanceTimeMs: 1500, contextTimeSec: 1.0 + 0.5 * trueSlope },
  ];
  const shortSnap = estimateSampleClockDrift(shortCollinear, 48000, DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG, {
    isRunning: true,
    deviceLabel: 'Short Clip Mic',
  });
  assert.equal(shortSnap.status, 'calibrating');
  assert.equal(shortSnap.appliedDriftPpm, 0);
  assert.ok((shortSnap.liveUncertaintyPpm ?? 0) > 50);

  // Heavy 3 ms timestamp jitter over 10s keeps SE >> 5 ppm -> calibrating (collect more data instead of applying noise)
  let seed = 0x11223344;
  const randn = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const u1 = Math.max(1e-9, seed / 4294967296);
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const u2 = seed / 4294967296;
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  const noisyObs: SampleClockObservation[] = [];
  for (let i = 0; i <= 40; i++) {
    const t = i * 0.25;
    noisyObs.push({
      performanceTimeMs: 1000 + t * 1000,
      contextTimeSec: 1.0 + t * trueSlope + 0.003 * randn(),
    });
  }
  const noisySnap = estimateSampleClockDrift(noisyObs, 48000, DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG, {
    isRunning: true,
    deviceLabel: 'Noisy Mic',
  });
  assert.equal(noisySnap.status, 'calibrating');
  assert.equal(noisySnap.appliedDriftPpm, 0);
});

test('deduplicates repeated getOutputTimestamp reads and computes exact multi-segment dof', () => {
  const trueSlope = 1 + 35e-6;
  const dupObs: SampleClockObservation[] = [];
  for (let i = 0; i <= 120; i++) {
    const qIdx = Math.floor((i * 0.1) / 0.15);
    const qSec = qIdx * 0.15;
    dupObs.push({
      performanceTimeMs: 1000 + qSec * 1000,
      contextTimeSec: 1.0 + qSec * trueSlope + (qIdx % 2 === 0 ? 1e-5 : -1e-5),
    });
  }
  const snap = estimateSampleClockDrift(dupObs, 48000, DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG, {
    isRunning: true,
    deviceLabel: 'BT Headset',
  });
  assert.equal(snap.segmentCount, 1);
  assert.equal(snap.status, 'locked');
  assert.ok(Math.abs(snap.appliedDriftPpm - 35.0) < 0.2);

  // 3 segments x 2 pts = 6 pts -> exact dof = 6 - (3 + 1) = 2 (must yield finite uncertainty)
  const segObs: SampleClockObservation[] = [
    { performanceTimeMs: 1000, contextTimeSec: 1.0 },
    { performanceTimeMs: 6000, contextTimeSec: 6.0002 },
    { performanceTimeMs: 9000, contextTimeSec: 7.0 },
    { performanceTimeMs: 14000, contextTimeSec: 12.00025 },
    { performanceTimeMs: 17000, contextTimeSec: 13.0 },
    { performanceTimeMs: 22000, contextTimeSec: 18.00015 },
  ];
  const segSnap = estimateSampleClockDrift(segObs, 48000, DEFAULT_SAMPLE_CLOCK_CALIBRATION_CONFIG, {
    isRunning: true,
  });
  assert.equal(segSnap.segmentCount, 3);
  assert.ok(segSnap.liveUncertaintyPpm !== null && segSnap.liveUncertaintyPpm > 0);
});

test('SampleClockCalibrator polls synchronously and stamps immutable buffer clock at capture', () => {
  const calibrator = new SampleClockCalibrator();
  let callIdx = 0;
  const trueSlope = 1 + 28.0 * 1e-6;

  calibrator.start({
    deviceLabel: 'Live USB Mic',
    nominalSampleRateHz: 48000,
    provider: {
      getOutputTimestamp: () => {
        const idx = callIdx++;
        if (idx < 2) {
          return { contextTime: 0, performanceTime: 0 };
        }
        const tSec = (idx - 2) * 0.5;
        return {
          contextTime: 1.0 + tSec * trueSlope,
          performanceTime: 10000 + tSec * 1000,
        };
      },
    },
  });

  // Initial poll had contextTime=0 -> warming-up
  assert.equal(calibrator.getSnapshot().status, 'warming-up');
  assert.equal(calibrator.getSnapshot().warmingUpSamples, 1);

  for (let i = 0; i < 14; i++) {
    calibrator.pollOnce();
  }

  const lockedSnap = calibrator.getSnapshot();
  assert.equal(lockedSnap.status, 'locked');
  assert.ok(Math.abs(lockedSnap.appliedDriftPpm - 28.0) < 1e-5);

  const stamp = calibrator.stampCurrentClock();
  assert.ok(stamp);
  assert.equal(stamp.deviceLabel, 'Live USB Mic');
  assert.ok(stamp.driftPpm !== null && Math.abs(stamp.driftPpm - 28.0) < 1e-5);
  assert.ok(stamp.uncertaintyPpm !== null && stamp.uncertaintyPpm <= 5.0);

  calibrator.stop();
  assert.equal(calibrator.getSnapshot().isRunning, false);

  // Stamped buffer clock remains immutable even if calibrator resets or changes device later
  calibrator.resetCalibration();
  const resolvedAuto = resolveBufferSampleClock({
    nominalSampleRateHz: 48000,
    stampedClock: stamp,
    config: { compensationMode: 'auto', manualDriftPpm: 0 },
  });
  assert.equal(resolvedAuto.source, 'measured');
  assert.ok(Math.abs(resolvedAuto.appliedDriftPpm - 28.0) < 1e-5);
  assert.ok(Math.abs(resolvedAuto.effectiveSampleRateHz - 48000 * (1 + 28e-6)) < 1e-5);

  const resolvedManual = resolveBufferSampleClock({
    nominalSampleRateHz: 48000,
    stampedClock: stamp,
    config: { compensationMode: 'manual', manualDriftPpm: -25.0 },
  });
  assert.equal(resolvedManual.source, 'manual');
  assert.equal(resolvedManual.appliedDriftPpm, -25.0);

  const resolvedBypass = resolveBufferSampleClock({
    nominalSampleRateHz: 48000,
    stampedClock: stamp,
    config: { compensationMode: 'bypass', manualDriftPpm: -25.0 },
  });
  assert.equal(resolvedBypass.source, 'bypass');
  assert.equal(resolvedBypass.appliedDriftPpm, 0);
  assert.equal(resolvedBypass.effectiveSampleRateHz, 48000);
});

test('Stage 4 propagates stamped clockUncertaintyPpm in quadrature and resamplePcmLinear preserves exact rate', () => {
  // 1. Verify Stage 4 quadrature propagation of clock uncertainty into confidence95SecPerDay
  const beats = Array.from({ length: 20 }, (_, k) => ({
    beatIndex: k,
    arrivalTimeSec: k * (1 / 6) + (k % 2 === 0 ? 0.0001 : -0.0001),
  }));
  const fitExactClock = regressWatchBeatPoints(beats, { bph: 21600 });
  const fitUncertainClock = regressWatchBeatPoints(beats, { bph: 21600, clockUncertaintyPpm: 15.0 });
  assert.ok(
    fitUncertainClock.confidence95SecPerDay > fitExactClock.confidence95SecPerDay + 1.0,
    `Expected 15 ppm clock SE (~±2.54 s/d 95% CI) to widen Stage 4 CI (${fitUncertainClock.confidence95SecPerDay} vs ${fitExactClock.confidence95SecPerDay})`,
  );

  // 2. Verify end-to-end pipeline applies stampedClock drift cleanly
  const driftPpm = 50.0; // +4.32 s/day ADC clock fast -> uncompensated watch looks -4.32 s/day slow
  const hwFs = 48000 * (1 + driftPpm * 1e-6);
  const pcm = synthesizeWatchTimegrapherPcm({
    sampleRate: hwFs,
    durationSec: 6.0,
    bph: 21600,
    driftSecPerDay: 10.0,
    beatErrorMs: 0.3,
  });
  const resolvedClock = resolveBufferSampleClock({
    nominalSampleRateHz: 48000,
    stampedClock: { deviceLabel: 'USB Mic', driftPpm: 50.0, uncertaintyPpm: 0.8 },
  });
  const events = streamClipThroughPipeline(pcm, { sampleRate: 48000, bph: 21600 });
  const collator = new PipelineCollator();
  collator.ingest(events);
  const snapshot = collator.project({
    resolvedClock,
    horizonSec: 0,
    fallbackConfig: { sampleRate: 48000, bph: 21600 },
  });
  const stage4 = regressWatchBeatPoints(snapshot.stage3, {
    bph: 21600,
    clockUncertaintyPpm: resolvedClock.uncertaintyPpm,
  });
  assert.equal(resolvedClock.source, 'measured');
  assert.ok(
    Math.abs(stage4.driftSecPerDay - 10.0) < 0.8,
    `Expected Stage 0 +50 ppm compensation to recover +10.0 s/d watch rate, got ${stage4.driftSecPerDay}`,
  );

  // 3. Verify resamplePcmLinear uses exact physical sample spacing validFrom / validTo (no (N-1)/(M-1) stretch)
  const fTone = 1000;
  const src44k = Float64Array.from({ length: 44100 }, (_, i) => Math.sin((2 * Math.PI * fTone * i) / 44100));
  const dst48k = resamplePcmLinear(src44k, 44100, 48000);
  // At sample i = 48000 - 48 (t = 0.999 s = 999.0 cycles of 1000 Hz), phase must be 0 without endpoint stretch
  const expected = Math.sin((2 * Math.PI * fTone * (48000 - 48)) / 48000);
  assert.ok(Math.abs(dst48k[48000 - 48] - expected) < 5e-4, `Expected unstretched phase near ${expected}, got ${dst48k[48000 - 48]}`);
});
