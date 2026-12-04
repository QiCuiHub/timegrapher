import test from 'node:test';
import assert from 'node:assert/strict';
import FFT from 'fft.js';
import kalmanFilterPkg from 'kalman-filter';
import {
  AGGRESSIVE_COMB_INTERFERENCE_HZ,
  AdaptiveMicro2DAccumulator,
  RAYLEIGH_MEDIAN_FACTOR,
  STFT_AMPLITUDE_TIME_FLOOR_MS,
  STFT_BEAT_ERROR_CENTROID_FLOOR_MS,
  STFT_BEAT_ERROR_CFD_FLOOR_MS,
  STREAM_2D_RING_COMPACT_STEP_SEC,
  STREAM_2D_RING_RETENTION_SEC,
  STREAM_ENVELOPE_COMPACT_STEP_SEC,
  STREAM_ENVELOPE_RETENTION_SEC,
  StreamingSpectralWhitener,
  amplitudeDegToLiftTimeMs,
  cancelSubPeriodHarmonicComb,
  collapse2DWithWeights,
  computeArrayMedian,
  computeWatchCaseWienerWeights,
  computeWitschiAmplitude,
  createBeatKalmanFilter,
  createStage2StreamingFolder,
  deriveCombMaxHarmonic,
  evaluateFoldedCircularNcc,
  evaluateTwoPeakConcentration,
  extractCombMedianForHarmonics,
  extractTemplatesDirectlyFromStage2Fold,
  findConsensusValue1D,
  liftTimeMsToAmplitudeDeg,
  measureBeatInFoldedProfile,
  pickMicroLeadingEdgeOnsets,
  propagateLiftTimeUncertaintyDeg,
  selectModeParityLiftTimeMs,
  subtractUnbiasedCombForHarmonics,
  toZeroMeanUnitTemplate,
  type MicroOnsetFoldSnapshot,
} from '../dsp_pipeline/main';
import { computeMedianAndMadSigma, refineParabolicPeakIndex } from '../dsp_pipeline/sharedMath';
import { synthesizeWatchTimegrapherPcm } from '../syntheticWatchPcm';

const { State } = kalmanFilterPkg;

// ============================================================================
// 1. SHARED MATH PRIMITIVES (sharedMath.ts)
// ============================================================================

test('computeArrayMedian handles empty, small, large (>64), and subarray inputs without mutating source buffers', () => {
  assert.equal(computeArrayMedian([]), 0);
  assert.equal(computeArrayMedian([42]), 42);
  assert.equal(computeArrayMedian([10, 2, 6]), 6);
  assert.equal(computeArrayMedian([10, 2, 6, 8]), 7);

  const buf = new Float64Array(150);
  for (let i = 0; i < 100; i++) {
    buf[i] = 100 - i;
  }
  const slice = buf.subarray(0, 100);
  assert.equal(computeArrayMedian(slice), 50.5);
  assert.equal(buf[0], 100, 'computeArrayMedian must not mutate input buffer');
  assert.equal(buf[99], 1);
});

test('findConsensusValue1D locates 1D MSAC consensus center and breaks exact ties toward tiebreakRef', () => {
  assert.equal(findConsensusValue1D([], 1.0), 0);
  assert.equal(findConsensusValue1D([3.5], 1.0), 3.5);

  // 7 tight inliers around 2.0 vs 3 distant outliers at +20.0
  const clustered = [1.9, 2.0, 2.05, 1.95, 2.1, 2.0, 2.0, 19.8, 20.0, 20.2];
  const center = findConsensusValue1D(clustered, 0.5);
  assert.ok(Math.abs(center - 2.0) < 0.05, `Expected consensus center near 2.0, got ${center}`);

  // Exact symmetric two-cluster tie at 0.0 vs 10.0 breaks deterministically toward tiebreakRef
  const tied = [0.0, 0.0, 0.0, 10.0, 10.0, 10.0];
  assert.ok(Math.abs(findConsensusValue1D(tied, 0.5, 0.2) - 0.0) < 1e-9);
  assert.ok(Math.abs(findConsensusValue1D(tied, 0.5, 9.8) - 10.0) < 1e-9);
});

test('refineParabolicPeakIndex enforces strict concavity guard against flat and convex triplets', () => {
  const convex = refineParabolicPeakIndex([0.8, 0.5, 0.9], 1, false);
  assert.equal(convex.exactIndex, 1);
  assert.equal(convex.peakValue, 0.5);

  const flat = refineParabolicPeakIndex([0.5, 0.5, 0.5], 1, false);
  assert.equal(flat.exactIndex, 1);
  assert.equal(flat.peakValue, 0.5);

  const concave = refineParabolicPeakIndex([0.4, 0.9, 0.7], 1, false);
  assert.ok(concave.exactIndex > 1 && concave.exactIndex < 1.5);
  assert.ok(concave.peakValue >= 0.9);

  // Circular wrap at index 0 refines toward index -0.25 (neighbor n-1 > neighbor 1)
  const circular = refineParabolicPeakIndex([0.9, 0.5, 0.2, 0.7], 0, true);
  assert.ok(circular.exactIndex < 0 && circular.exactIndex > -0.5, `Expected negative wrap delta, got ${circular.exactIndex}`);
  assert.ok(circular.peakValue >= 0.9);
});

// ============================================================================
// 2. STAGE 1 STREAMING WHITENER (StreamingSpectralWhitener)
// ============================================================================

test('StreamingSpectralWhitener verifies Rayleigh constant, Nyquist clamps, exact window duration (1.5 vs 2.5 ms), and determinism', () => {
  assert.ok(Math.abs(RAYLEIGH_MEDIAN_FACTOR - Math.sqrt(Math.LN2)) < 1e-12);

  // Nyquist passband clamping at sampleRate = 8000 Hz
  const sr8k = 8000;
  const sig8k = new Float32Array(sr8k);
  for (let i = 0; i < sr8k; i++) {
    sig8k[i] = Math.sin((2 * Math.PI * 2500 * i) / sr8k);
  }
  const w8k = new StreamingSpectralWhitener({ sampleRate: sr8k, fMinHz: 3600, fMaxHz: 6000 });
  w8k.push(sig8k);
  w8k.flush();
  const meta8k = w8k.getMeta();
  assert.equal(meta8k.durationSec, 1);
  assert.ok(meta8k.fMaxHz < sr8k * 0.5, `Expected fMaxHz < Nyquist, got ${meta8k.fMaxHz}`);
  assert.ok(meta8k.fMinHz < meta8k.fMaxHz);

  // Distinct windowDurationMs (1.5 ms vs 2.5 ms at 48 kHz) produces distinct windows & deterministic output
  const sr48k = 48000;
  const impulse = new Float32Array(4096);
  impulse[1000] = 1.0;

  const w15 = new StreamingSpectralWhitener({ sampleRate: sr48k, windowDurationMs: 1.5 });
  w15.push(impulse);
  w15.flush();
  const w25a = new StreamingSpectralWhitener({ sampleRate: sr48k, windowDurationMs: 2.5 });
  w25a.push(impulse);
  w25a.flush();
  const w25b = new StreamingSpectralWhitener({ sampleRate: sr48k, windowDurationMs: 2.5 });
  w25b.push(impulse);
  w25b.flush();

  assert.ok(Math.abs(w15.windowDurationMs - 1.5) < 0.05);
  assert.ok(Math.abs(w25a.windowDurationMs - 2.5) < 0.05);
  assert.notDeepEqual(w15.getStage1Input().frameEnvelope, w25a.getStage1Input().frameEnvelope);
  assert.deepEqual(w25a.getStage1Input().frameEnvelope, w25b.getStage1Input().frameEnvelope);
});

test('StreamingSpectralWhitener buffers short (<2.5s) clips until flush and updates steady-state Rayleigh floor causally every 1.25s', () => {
  const sampleRate = 48000;

  // 1) Short 1.0s clip stays buffered during warm-up until flush() emits all frames
  const shortClip = new Float32Array(sampleRate);
  let seed = 0x12345678;
  for (let i = 0; i < shortClip.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    shortClip[i] = 0.002 * (seed / 0xffffffff - 0.5);
  }
  const shortWhitener = new StreamingSpectralWhitener({ sampleRate });
  assert.equal(shortWhitener.push(shortClip), 0, 'Short clip (<2.5s) should stay in warm-up buffer prior to flush()');
  assert.equal(shortWhitener.totalFrames, 0);
  const flushed = shortWhitener.flush();
  assert.ok(flushed > 1900, `Expected flush() to emit ~2000 frames for 1.0s clip, got ${flushed}`);
  assert.equal(shortWhitener.totalFrames, flushed);

  // 2) Steady-state causal 1.25s noise-floor adaptation:
  //    [0..2.6s] quiet noise -> [2.6..7.2s] 25x louder noise (step starts strictly after 2.5s warm-up window).
  //    First 2.5s frames must be bit-for-bit identical to an all-quiet stream (strictly causal: future step cannot leak backward),
  //    and after >= 2.5s of loud noise (two 1.25s causal updates), steady-state normalized envelope recovers near baseline.
  const totalSec = 7.2;
  const totalSamples = Math.floor(totalSec * sampleRate);
  const stepSample = Math.floor(2.6 * sampleRate);
  const quietPcm = new Float32Array(totalSamples);
  const steppedPcm = new Float32Array(totalSamples);
  seed = 0xabcdef13;
  for (let i = 0; i < totalSamples; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const base = 0.001 * (seed / 0xffffffff - 0.5);
    quietPcm[i] = base;
    steppedPcm[i] = i < stepSample ? base : base * 25;
  }

  const wQuiet = new StreamingSpectralWhitener({ sampleRate });
  wQuiet.push(quietPcm);
  wQuiet.flush();
  const wStepped = new StreamingSpectralWhitener({ sampleRate });
  wStepped.push(steppedPcm);
  wStepped.flush();

  const envQuiet = wQuiet.getStage1Input().frameEnvelope;
  const envStepped = wStepped.getStage1Input().frameEnvelope;

  // Causal guarantee: first 2.5 s (frames 0..5000) must match all-quiet bit-for-bit
  for (let i = 0; i < 5000; i++) {
    assert.ok(Math.abs(envStepped[i] - envQuiet[i]) < 1e-12, `Causal violation at frame ${i}: ${envStepped[i]} vs ${envQuiet[i]}`);
  }

  const meanRange = (arr: Float64Array, a: number, b: number) => {
    let s = 0;
    for (let i = a; i < b; i++) s += arr[i];
    return s / Math.max(1, b - a);
  };
  const quietBaseMean = meanRange(envQuiet, 11000, 14000);
  const jumpTransientMean = meanRange(envStepped, 5400, 7000); // immediately after 2.6s step, before 1.25s update
  const adaptedMean = meanRange(envStepped, 11500, 14000); // t=5.75..7.0s, after rolling 2.5s ring fully replaced

  assert.ok(
    jumpTransientMean > quietBaseMean * 2.5,
    `Expected sharp transient surge after 25x noise step (${jumpTransientMean.toFixed(4)} vs ${quietBaseMean.toFixed(4)})`,
  );
  assert.ok(
    Math.abs(adaptedMean - quietBaseMean) < quietBaseMean * 0.35,
    `Expected causal 1.25s Rayleigh updates to normalize 25x step back near baseline (${adaptedMean.toFixed(4)} vs ${quietBaseMean.toFixed(4)})`,
  );
});

test('StreamingSpectralWhitener dead-bin protection keeps band-limited 16 kHz mics immune to -70 dBFS upper-band whine', () => {
  const sampleRate = 48000;
  const durationSec = 6.0;
  const baseWatch = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec,
    bph: 21600,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.4,
    noiseLevel: 0.015,
  });
  for (let i = 0; i < baseWatch.length; i++) baseWatch[i] *= 0.05;

  // Brick-wall low-pass at 7.5 kHz simulating a 16 kHz mic upsampled to 48 kHz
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

  const pcm = new Float64Array(baseWatch.length);
  for (let i = 0; i < pcm.length; i++) {
    const t = i / sampleRate;
    const whine = t % 0.41 < 0.14 ? 0.0003 * Math.sin(2 * Math.PI * 12000 * t) : 0;
    pcm[i] = out[i * 2] + whine;
  }

  const whitener = new StreamingSpectralWhitener({ sampleRate });
  whitener.push(pcm);
  whitener.flush();
  const folder = createStage2StreamingFolder(whitener.getStage1Input(), { sampleRate, bph: 21600 });
  const boot = folder.executeRadonOnCycleChunk(0, 7);

  assert.equal(boot.chunkHasEpochLock, true, 'Dead-bin protection must prevent -70 dBFS 12 kHz whine from breaking Stage 2 lock');
  assert.ok(boot.chunkTwoPeakConcentration > 0.85, `Expected C2 > 0.85, got ${boot.chunkTwoPeakConcentration}`);
});

test('StreamingSpectralWhitener log1p soft-whitening resists intermittent narrowband tones and recovers after >50% quiet leader + 300x noise step', () => {
  const sampleRate = 48000;

  // 1) Intermittent smooth narrowband 4.5 kHz bursts
  const tonePcm = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 6.0,
    bph: 21600,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.4,
    noiseLevel: 0.015,
  });
  for (let i = 0; i < tonePcm.length; i++) {
    tonePcm[i] *= 0.05;
    const t = i / sampleRate;
    if (t % 0.47 < 0.19) {
      const env = 0.5 * (1 - Math.cos((2 * Math.PI * (t % 0.47)) / 0.19));
      tonePcm[i] += 0.15 * env * Math.sin(2 * Math.PI * 4500 * t);
    }
  }
  const wTone = new StreamingSpectralWhitener({ sampleRate });
  wTone.push(tonePcm);
  wTone.flush();
  const folderTone = createStage2StreamingFolder(wTone.getStage1Input(), { sampleRate, bph: 21600 });
  const bootTone = folderTone.executeRadonOnCycleChunk(0, 7);
  assert.equal(bootTone.chunkHasEpochLock, true);
  assert.ok(
    bootTone.chunkTwoPeakConcentration > 0.8,
    `Expected C2 > 0.80 under narrowband tone, got ${bootTone.chunkTwoPeakConcentration}`,
  );

  // 2) >50% quiet leader followed by 300x noise-floor step + low-SNR watch ticks
  const durationSec = 14.0;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const split = Math.floor(totalSamples * 0.52);
  const watchOnly = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec,
    bph: 21600,
    driftSecPerDay: 8.5,
    beatErrorMs: 0.4,
    noiseLevel: 0,
  });
  const stepped = new Float64Array(totalSamples);
  let seed = 0x13572468;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296 - 0.5;
  };
  for (let i = 0; i < split; i++) stepped[i] = 0.00005 * rand();
  for (let i = split; i < totalSamples; i++) stepped[i] = watchOnly[i] * 0.05 + 0.015 * rand();

  const wStep = new StreamingSpectralWhitener({ sampleRate });
  wStep.push(stepped);
  wStep.flush();
  const folderStep = createStage2StreamingFolder(wStep.getStage1Input(), { sampleRate, bph: 21600 });
  // After split (~7.28 s -> cycle 22) + 2.5 s causal Rayleigh settling -> chunk [30..37] (~10.0..12.67 s) must lock cleanly
  const bootAfterStep = folderStep.executeRadonOnCycleChunk(30, 37);
  assert.equal(bootAfterStep.chunkHasEpochLock, true, 'Sliding 2.5 s Rayleigh floor must recover after 300x noise-floor step');
});

test('StreamingSpectralWhitener enforces bounded 60s sliding frameEnvelope compaction with zero frame loss and seamless mid-stream updateParams', () => {
  // Use 24 kHz (hopSize=12 -> exact 2,000 Hz frameRateHz) so 80 s exercises full 60 s + 15 s compaction quickly
  const sampleRate = 24000;
  const whitener = new StreamingSpectralWhitener({ sampleRate });
  assert.equal(whitener.frameRateHz, 2000);

  const retentionFrames = Math.round(STREAM_ENVELOPE_RETENTION_SEC * whitener.frameRateHz);
  const compactStepFrames = Math.round(STREAM_ENVELOPE_COMPACT_STEP_SEC * whitener.frameRateHz);
  const maxAllowedLen = retentionFrames + compactStepFrames;

  // Stream 80 s in 1 s chunks while tracking the exact envelope value at global frame 130,000 before & after compaction
  const chunkSamples = sampleRate;
  const chunk = new Float32Array(chunkSamples);
  let seed = 0x22446688;
  let capturedValueAt130k: number | null = null;

  for (let sec = 0; sec < 80; sec++) {
    for (let i = 0; i < chunkSamples; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      chunk[i] = 0.005 * (seed / 0xffffffff - 0.5);
    }
    // Inject a distinct synthetic pulse at t = 65.0 s so global frame 130,000 has a unique value
    if (sec === 65) {
      for (let i = 0; i < 64; i++) chunk[i] += 0.5 * Math.sin((2 * Math.PI * 6000 * i) / sampleRate);
    }
    whitener.push(chunk);

    const s1 = whitener.getStage1Input();
    assert.ok(s1.frameEnvelope.length <= maxAllowedLen, `Buffer exceeded cap: ${s1.frameEnvelope.length} > ${maxAllowedLen}`);
    assert.equal(s1.totalFrames, (s1.baseFrameIndex ?? 0) + s1.frameEnvelope.length);

    if (sec === 70) {
      const localIdx = 130000 - (s1.baseFrameIndex ?? 0);
      assert.ok(localIdx >= 0 && localIdx < s1.frameEnvelope.length);
      capturedValueAt130k = s1.frameEnvelope[localIdx];
    }
  }

  const afterCompaction = whitener.getStage1Input();
  assert.ok(
    (afterCompaction.baseFrameIndex ?? 0) >= compactStepFrames,
    `Expected compaction to advance baseFrameIndex, got ${afterCompaction.baseFrameIndex}`,
  );
  assert.ok(afterCompaction.frameEnvelope.length <= maxAllowedLen);
  assert.equal(afterCompaction.totalFrames, (afterCompaction.baseFrameIndex ?? 0) + afterCompaction.frameEnvelope.length);
  assert.ok(capturedValueAt130k !== null);
  const newLocalIdx = 130000 - (afterCompaction.baseFrameIndex ?? 0);
  assert.equal(
    afterCompaction.frameEnvelope[newLocalIdx],
    capturedValueAt130k,
    'Compaction must preserve exact frame values at their global frame indices without loss',
  );

  // Mid-stream updateParams (gamma and passband) must preserve totalFrames and baseFrameIndex
  const framesBeforeUpdate = whitener.totalFrames;
  const baseBeforeUpdate = afterCompaction.baseFrameIndex ?? 0;
  assert.equal(whitener.updateParams({ whiteningGamma: 2.0 }), true);
  assert.equal(whitener.totalFrames, framesBeforeUpdate);
  assert.equal(whitener.getStage1Input().baseFrameIndex, baseBeforeUpdate);
  assert.equal(whitener.getMeta().whiteningGamma, 2.0);

  assert.equal(whitener.updateParams({ fMinHz: 3000, fMaxHz: 10000 }), true);
  assert.equal(whitener.totalFrames, framesBeforeUpdate);
  assert.equal(whitener.getStage1Input().baseFrameIndex, baseBeforeUpdate);
  assert.equal(whitener.getMeta().fMinHz, 3000);
  assert.equal(whitener.getMeta().fMaxHz, 10000);

  // Pushing 1 more second continues monotonically past re-warmup
  whitener.push(chunk);
  assert.ok(whitener.totalFrames > framesBeforeUpdate);
});

// ============================================================================
// 3. STAGE 2 FOLDING, COMB CANCELLATION & RADON (stage2SubEpochFolding.ts)
// ============================================================================

test('evaluateTwoPeakConcentration accepts Tick+Tock pairs, rejects wide BE / comb / noise, and enforces configurable gates', () => {
  const nBins = 667;
  const cyclePeriodMs = 333.33;
  const floorVal = 0.01;
  const sigma = 0.002;

  const watchProfile = new Float64Array(nBins).fill(floorVal);
  const tickBin = 131;
  const tockBin = tickBin + Math.round(nBins * 0.5) + 2; // +1.0 ms BE
  for (let d = -4; d <= 4; d++) {
    const w = 0.25 * Math.exp(-(d * d) / 2.0);
    watchProfile[(tickBin + d + nBins) % nBins] += w;
    watchProfile[(tockBin + d + nBins) % nBins] += w;
  }
  const evalWatch = evaluateTwoPeakConcentration(watchProfile, floorVal, sigma, cyclePeriodMs);
  assert.equal(evalWatch.passed, true);
  assert.ok(evalWatch.twoPeakConcentration > 0.9);
  assert.ok(evalWatch.beatErrorMs < 2.0);

  // Configurable thresholds: raising minPeakSnrDb, minTwoPeakConcentration, tightening maxBeatErrorMs, or raising energyNoiseGateSigma
  assert.equal(
    evaluateTwoPeakConcentration(watchProfile, floorVal, sigma, cyclePeriodMs, { minPeakSnrDb: evalWatch.primarySnrDb + 5 }).passed,
    false,
  );
  assert.equal(evaluateTwoPeakConcentration(watchProfile, floorVal, sigma, cyclePeriodMs, { maxBeatErrorMs: 0.5 }).passed, false);
  // Adding minor off-beat clutter drops C2 below a strict 0.95 threshold while still passing default 0.55
  const slightlyCluttered = Float64Array.from(watchProfile);
  slightlyCluttered[260] += 0.2;
  const defaultClutterEval = evaluateTwoPeakConcentration(slightlyCluttered, floorVal, sigma, cyclePeriodMs);
  assert.equal(defaultClutterEval.passed, true);
  assert.equal(
    evaluateTwoPeakConcentration(slightlyCluttered, floorVal, sigma, cyclePeriodMs, {
      minTwoPeakConcentration: Math.min(0.98, defaultClutterEval.twoPeakConcentration + 0.05),
    }).passed,
    false,
  );
  // Raising energyNoiseGateSigma increases suprathreshold gate floor, lowering totalExcessEnergy
  const highGateEval = evaluateTwoPeakConcentration(watchProfile, floorVal, sigma, cyclePeriodMs, { energyNoiseGateSigma: 6.0 });
  assert.ok(highGateEval.totalExcessEnergy < evalWatch.totalExcessEnergy);

  // Wide Beat Error (33.3 ms) rejected
  const wideBeProfile = new Float64Array(nBins).fill(floorVal);
  const wideTockBin = (tickBin + Math.round(nBins * 0.6)) % nBins;
  for (let d = -4; d <= 4; d++) {
    const w = 0.25 * Math.exp(-(d * d) / 2.0);
    wideBeProfile[(tickBin + d + nBins) % nBins] += w;
    wideBeProfile[(wideTockBin + d + nBins) % nBins] += w;
  }
  assert.equal(evaluateTwoPeakConcentration(wideBeProfile, floorVal, sigma, cyclePeriodMs).passed, false);

  // Distributed 20-tooth 60 Hz comb rejected
  const combProfile = new Float64Array(nBins).fill(floorVal);
  const Lm = nBins / 20;
  for (let j = 0; j < 20; j++) {
    const center = Math.round(20 + j * Lm) % nBins;
    const amp = j === 3 || j === 13 ? 0.14 : 0.08;
    for (let d = -3; d <= 3; d++) {
      combProfile[(center + d + nBins) % nBins] += amp * Math.exp(-(d * d) / 1.5);
    }
  }
  const evalComb = evaluateTwoPeakConcentration(combProfile, floorVal, sigma, cyclePeriodMs);
  assert.equal(evalComb.passed, false);
  assert.ok(evalComb.twoPeakConcentration < 0.35);

  // Flat noisy profile rejected
  const noiseProfile = new Float64Array(nBins);
  let seed = 0xabcdef01;
  for (let i = 0; i < nBins; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    noiseProfile[i] = floorVal + (seed / 0xffffffff - 0.5) * 0.002;
  }
  assert.equal(evaluateTwoPeakConcentration(noiseProfile, floorVal, sigma, cyclePeriodMs).passed, false);
});

test('cancelSubPeriodHarmonicComb strips 20-tooth 60 Hz comb with variable tooth heights while preserving 4x weaker Tick+Tock', () => {
  const nBins = 667;
  const cyclePeriodMs = 333.33;
  const profile = new Float64Array(nBins);
  let seed = 0x9e3779b9;
  for (let p = 0; p < nBins; p++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    profile[p] = 0.01 + 0.0015 * (seed / 0xffffffff - 0.5);
  }

  const mTrue = 20;
  const Lm = nBins / mTrue;
  for (let j = 0; j < mTrue; j++) {
    const center = Math.round(14 + j * Lm) % nBins;
    const amp = j === 11 ? 1.55 : 1.0 + 0.14 * Math.sin(j * 1.7) + 0.08 * Math.cos(j * 2.9);
    for (let d = -4; d <= 4; d++) {
      profile[(center + d + nBins) % nBins] += amp * Math.exp(-(d * d) / 2.2);
    }
  }

  const tickBin = 106;
  const tockBin = 440;
  for (let d = -3; d <= 3; d++) {
    const w = 0.26 * Math.exp(-(d * d) / 1.8);
    profile[(tickBin + d + nBins) % nBins] += w;
    profile[(tockBin + d + nBins) % nBins] += w;
  }

  const res = cancelSubPeriodHarmonicComb(profile, {
    cyclePeriodMs,
    enabled: true,
    minHarmonic: 3,
    maxHarmonic: 24,
    marginSigma: 3.0,
  });

  assert.ok(res.cancelledHarmonics.includes(20));
  assert.ok(res.combSuppressionDb > 35);

  let peak1Bin = 0;
  let peak1Val = -Infinity;
  for (let p = 0; p < nBins; p++) {
    if (res.profile[p] > peak1Val) {
      peak1Val = res.profile[p];
      peak1Bin = p;
    }
  }
  let peak2Bin = 0;
  let peak2Val = -Infinity;
  for (let p = 0; p < nBins; p++) {
    const dist = Math.min(Math.abs(p - peak1Bin), nBins - Math.abs(p - peak1Bin));
    if (dist > 25 && res.profile[p] > peak2Val) {
      peak2Val = res.profile[p];
      peak2Bin = p;
    }
  }
  const detectedBins = [peak1Bin, peak2Bin].sort((a, b) => a - b);
  assert.ok(Math.abs(detectedBins[0] - tickBin) <= 1);
  assert.ok(Math.abs(detectedBins[1] - tockBin) <= 1);
  assert.ok(peak1Val - res.profMed > 0.23);
});

test('cancelSubPeriodHarmonicComb preserves Tick+Tock for m=4 and blocks fake 2m doubling on odd combs (m=3, 5, 15)', () => {
  // 1) Even m=4 coinciding with Tick+Tock
  const nBins216 = 667;
  const profM4 = new Float64Array(nBins216).fill(0.05);
  for (let j = 0; j < 4; j++) {
    const c = Math.round((j * nBins216) / 4);
    for (let d = -3; d <= 3; d++) profM4[(c + d + nBins216) % nBins216] += 2.0 * Math.exp(-(d * d) / 4);
  }
  for (const c of [0, Math.round(nBins216 / 2)]) {
    for (let d = -3; d <= 3; d++) profM4[(c + d + nBins216) % nBins216] += 10.0 * Math.exp(-(d * d) / 4);
  }
  const resM4 = cancelSubPeriodHarmonicComb(profM4, { cyclePeriodMs: 333.333333, enabled: true });
  assert.deepEqual(resM4.cancelledHarmonics, [4]);
  assert.ok(resM4.profile[0] > 9.5);
  assert.ok(resM4.profile[Math.round(nBins216 / 2)] > 9.5);
  assert.ok(resM4.profile[Math.round(nBins216 / 4)] < 0.25);

  // 2) Odd combs m=3, 5, 15 must cancel fundamental m rather than fake doubled 2m
  for (const [mOdd, nBins, cycleMs, maxH] of [
    [3, 667, 1000 / 3, 24],
    [5, 667, 1000 / 3, 24],
    [15, 500, 250, 40],
  ] as const) {
    const prof = new Float64Array(nBins).fill(0.05);
    for (let j = 0; j < mOdd; j++) {
      const c = Math.round((j * nBins) / mOdd);
      for (let d = -2; d <= 2; d++) prof[(c + d + nBins) % nBins] += 5.0 * Math.exp(-(d * d) / 2);
    }
    for (const c of [0, Math.round(nBins / 2)]) {
      for (let d = -2; d <= 2; d++) prof[(c + d + nBins) % nBins] += 10.0 * Math.exp(-(d * d) / 2);
    }
    const res = cancelSubPeriodHarmonicComb(prof, { cyclePeriodMs: cycleMs, enabled: true, maxHarmonic: maxH, marginSigma: 4.0 });
    assert.deepEqual(res.cancelledHarmonics, [mOdd], `Expected odd comb m=${mOdd} without fake 2m doubling`);
    assert.ok(res.profile[0] > 9.5);
    assert.ok(res.profile[Math.round(nBins / 2)] > 9.5);
  }
});

test('cancelSubPeriodHarmonicComb handles dual combs (m=16+20), 60+120 Hz flank-horn avoidance, watch-free combTemplate, >60% duty-cycle rescue, and frequency-scaled deriveCombMaxHarmonic', () => {
  const nBins = 667;
  const cyclePeriodMs = 1000 / 3;

  // 1) Clean watch stays untouched; dual combs (m=20 + m=16) are both stripped
  const cleanWatch = new Float64Array(nBins);
  let seed = 0x51515151;
  for (let p = 0; p < nBins; p++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    cleanWatch[p] = 0.01 + 0.0012 * (seed / 0xffffffff - 0.5);
  }
  for (let d = -3; d <= 3; d++) {
    const w = 0.45 * Math.exp(-(d * d) / 1.8);
    cleanWatch[(120 + d + nBins) % nBins] += w;
    cleanWatch[(454 + d + nBins) % nBins] += w;
  }
  const cleanRes = cancelSubPeriodHarmonicComb(cleanWatch, { cyclePeriodMs, enabled: true, minHarmonic: 3, maxHarmonic: 24 });
  assert.deepEqual(cleanRes.cancelledHarmonics, []);
  assert.equal(cleanRes.combSuppressionDb, 0);

  const dualComb = Float64Array.from(cleanWatch);
  for (const [mComb, amp, phase] of [
    [20, 1.1, 11],
    [16, 0.72, 23],
  ] as const) {
    const Lm = nBins / mComb;
    for (let j = 0; j < mComb; j++) {
      const center = Math.round(phase + j * Lm) % nBins;
      for (let d = -3; d <= 3; d++) dualComb[(center + d + nBins) % nBins] += amp * Math.exp(-(d * d) / 2.0);
    }
  }
  const dualRes = cancelSubPeriodHarmonicComb(dualComb, {
    cyclePeriodMs,
    enabled: true,
    minHarmonic: 3,
    maxHarmonic: 24,
    marginSigma: 3.0,
    maxPasses: 2,
  });
  assert.ok(dualRes.cancelledHarmonics.includes(20) && dualRes.cancelledHarmonics.includes(16));
  assert.ok(dualRes.profile[120] - dualRes.profMed > 0.4);
  assert.ok(dualRes.profile[454] - dualRes.profMed > 0.4);

  // 2) Dual-pulse 60+120 Hz flank-horn avoidance & watch-free combTemplate
  const dualPulse = new Float64Array(nBins);
  seed = 0x20261120;
  for (let p = 0; p < nBins; p++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    dualPulse[p] = 0.01 + 0.002 * (seed / 0xffffffff - 0.5);
  }
  const Lm = nBins / 20;
  const combOrigin = 11.0;
  for (let j = 0; j < 20; j++) {
    const ampScale = 1.0 + 0.08 * Math.sin(j * 1.7);
    const cMain = combOrigin + j * Lm;
    const cHalf = combOrigin + (j + 0.5) * Lm;
    for (let d = -4; d <= 4; d++) {
      const iMain = Math.round(cMain) + d;
      dualPulse[(iMain + nBins) % nBins] += 0.65 * ampScale * Math.exp(-((iMain - cMain) ** 2) / 1.8);
      const iHalf = Math.round(cHalf) + d;
      dualPulse[(iHalf + nBins) % nBins] += 0.16 * ampScale * Math.exp(-((iHalf - cHalf) ** 2) / 1.5);
    }
  }
  const tickHalfBin = Math.round(combOrigin + 7.5 * Lm);
  const tockHalfBin = Math.round(combOrigin + 17.5 * Lm);
  const tickFlankBin = Math.round(combOrigin + 8.0 * Lm) - 4;
  const tockFlankBin = Math.round(combOrigin + 18.0 * Lm) - 4;
  for (const [bin, amp] of [
    [tickHalfBin, 0.35],
    [tockHalfBin, 0.35],
    [tickFlankBin, 0.55],
    [tockFlankBin, 0.55],
  ] as const) {
    for (let d = -2; d <= 2; d++) dualPulse[(bin + d + nBins) % nBins] += amp * Math.exp(-(d * d) / 1.4);
  }

  const dpRes = cancelSubPeriodHarmonicComb(dualPulse, {
    cyclePeriodMs,
    enabled: true,
    maxHarmonic: deriveCombMaxHarmonic(cyclePeriodMs),
    marginSigma: 3.0,
  });
  assert.deepEqual(dpRes.cancelledHarmonics, [20]);
  assert.ok(dpRes.profile[tickFlankBin] - dpRes.profMed > 0.42);
  assert.ok(dpRes.profile[tockFlankBin] - dpRes.profMed > 0.42);
  assert.ok(dpRes.profile[tickHalfBin] - dpRes.profMed > 0.22);
  const nonWatchHalfBin = Math.round(combOrigin + 3.5 * Lm);
  assert.ok(Math.abs(dpRes.combTemplate[tickHalfBin] - dpRes.combTemplate[nonWatchHalfBin]) < 0.04);
  assert.ok(dpRes.profSigma > 0.0003 && dpRes.profSigma < 0.01);

  // 3) >60% duty-cycle dual-hump rescue + weak 5%-of-peak + pure Gaussian noise zero false triggers
  for (const [toothW, combAmp, label] of [
    [2.4, 0.16, '62%-duty dual-hump'],
    [1.5, 0.05, 'weak 5%-of-peak'],
  ] as const) {
    const prof = new Float64Array(nBins).fill(0.002);
    seed = 0x55123456;
    for (let i = 0; i < nBins; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      prof[i] += 0.001 * (seed / 4294967296);
    }
    for (let j = 0; j < 20; j++) {
      const c1 = 5 + j * Lm;
      const c2 = 5 + j * Lm + 9;
      for (let d = -10; d <= 10; d++) {
        const i1 = (Math.round(c1) + d + nBins) % nBins;
        const i2 = (Math.round(c2) + d + nBins) % nBins;
        prof[i1] += combAmp * Math.exp(-0.5 * ((i1 - c1) / toothW) ** 2);
        prof[i2] += 0.75 * combAmp * Math.exp(-0.5 * ((i2 - c2) / toothW) ** 2);
      }
    }
    for (const c of [70, 404]) {
      for (const [off, amp] of [
        [-12, 0.3],
        [-4, 0.5],
        [4, 1.0],
      ] as const) {
        for (let d = -5; d <= 5; d++) prof[(c + off + d + nBins) % nBins] += amp * Math.exp(-0.5 * (d / 1.5) ** 2);
      }
    }
    const res = cancelSubPeriodHarmonicComb(prof, { cyclePeriodMs, enabled: true, maxHarmonic: 24, marginSigma: 2.0 });
    assert.deepEqual(res.cancelledHarmonics, [20], `Expected m=20 cancelled for ${label}`);
    let quietMax = 0;
    for (let i = 0; i < nBins; i++) {
      if (Math.abs(i - 70) > 40 && Math.abs(i - 404) > 40) quietMax = Math.max(quietMax, res.profile[i] - res.profMed);
    }
    assert.ok(quietMax < 0.02, `Expected quiet baseline < 0.02 after ${label}, got ${quietMax}`);
    assert.ok(res.profile[74] - res.profMed > 0.9);
  }

  seed = 0x424242;
  const randn = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const u1 = Math.max(1e-9, seed / 4294967296);
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * (seed / 4294967296));
  };
  for (let tr = 0; tr < 30; tr++) {
    const noise = Float64Array.from({ length: nBins }, () => randn());
    const resNoise = cancelSubPeriodHarmonicComb(noise, { cyclePeriodMs, enabled: true, maxHarmonic: 24, marginSigma: 2.0 });
    assert.equal(resNoise.cancelledHarmonics.length, 0);
  }

  // 4) Frequency-scaled deriveCombMaxHarmonic
  assert.equal(deriveCombMaxHarmonic(1000 / 3), 24);
  assert.equal(deriveCombMaxHarmonic(400), 29);
  assert.ok(deriveCombMaxHarmonic(1000 / 3, AGGRESSIVE_COMB_INTERFERENCE_HZ) >= 40);
});

test('StreamingSpectralWhitener 2D passband ring compacts deterministically, stays chunk-invariant, and resizes cleanly on updateParams', () => {
  const sampleRate = 24000;
  const totalSec = 22;
  const pcm = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: totalSec,
    bph: 21600,
    driftSecPerDay: 10.0,
    beatErrorMs: 0.35,
  });

  const wSingle = new StreamingSpectralWhitener({ sampleRate });
  wSingle.push(pcm);
  wSingle.flush();

  const wChunked = new StreamingSpectralWhitener({ sampleRate });
  for (let i = 0; i < pcm.length; i += 128) {
    wChunked.push(pcm.subarray(i, Math.min(pcm.length, i + 128)));
  }
  wChunked.flush();

  const pSingle = wSingle.getStage1Input().passband2D!;
  const pChunked = wChunked.getStage1Input().passband2D!;
  const maxFrames2D = Math.round((STREAM_2D_RING_RETENTION_SEC + STREAM_2D_RING_COMPACT_STEP_SEC) * wSingle.frameRateHz);

  assert.ok(pSingle.numBins > 4);
  assert.ok(pSingle.numFrames <= maxFrames2D, `2D ring exceeded cap: ${pSingle.numFrames} > ${maxFrames2D}`);
  assert.ok(pSingle.baseFrameIndex > 0, 'Expected 2D ring compaction across 22 s');
  assert.equal(pSingle.totalFrames, pSingle.baseFrameIndex + pSingle.numFrames);
  assert.equal(pChunked.baseFrameIndex, pSingle.baseFrameIndex);
  assert.equal(pChunked.numFrames, pSingle.numFrames);
  assert.deepEqual(pChunked.data, pSingle.data, '2D passband ring must be bit-for-bit identical across 128-sample vs single-shot push');

  // Mid-stream passband update reallocates 2D ring cleanly without resetting totalFrames
  const prevTotal = wSingle.totalFrames;
  assert.equal(wSingle.updateParams({ fMinHz: 3000, fMaxHz: 10000 }), true);
  const pAfterResize = wSingle.getStage1Input().passband2D!;
  assert.equal(pAfterResize.baseFrameIndex, prevTotal);
  assert.equal(pAfterResize.numFrames, 0);
  assert.notEqual(pAfterResize.numBins, pSingle.numBins);
});

test('Unbiased per-bin comb subtraction preserves zero-mean noise and Tick+Tock while computeWatchCaseWienerWeights isolates resonant bins', () => {
  const nBins = 667;
  const cyclePeriodMs = 1000 / 3;
  const Lm = nBins / 20;
  const tickBin = 120;
  const tockBin = 454;

  // 1) Unbiased `-cMed` subtraction removes m=20 comb without clamping quiet floor to 0
  let seed = 0x13579bdf;
  const randn = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const u1 = Math.max(1e-9, seed / 4294967296);
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * (seed / 4294967296));
  };

  const noisyBin = new Float64Array(nBins);
  for (let p = 0; p < nBins; p++) noisyBin[p] = 0.02 * randn();
  for (let j = 0; j < 20; j++) {
    const c = Math.round(11 + j * Lm) % nBins;
    for (let d = -3; d <= 3; d++) noisyBin[(c + d + nBins) % nBins] += 0.4 * Math.exp(-(d * d) / 2.0);
  }
  for (let d = -3; d <= 3; d++) {
    const w = 0.5 * Math.exp(-(d * d) / 1.8);
    noisyBin[(tickBin + d + nBins) % nBins] += w;
    noisyBin[(tockBin + d + nBins) % nBins] += w;
  }

  const cMed = extractCombMedianForHarmonics(noisyBin, [20]);
  const cleaned = subtractUnbiasedCombForHarmonics(noisyBin, [20]);
  assert.ok(cMed[11] > 0.3, `Expected comb median near 0.4, got ${cMed[11]}`);
  assert.ok(cleaned[tickBin] > 0.42 && cleaned[tockBin] > 0.42, 'Tick and Tock must remain intact');

  // Quiet bins must retain symmetric noise (no zero-clamp MAD collapse)
  const quietVals = Array.from(cleaned).filter((_, p) => Math.abs(p - tickBin) > 30 && Math.abs(p - tockBin) > 30);
  const { med: qMed, sigma: qSigma } = computeMedianAndMadSigma(Float64Array.from(quietVals));
  assert.ok(Math.abs(qMed) < 0.015, `Expected near-zero quiet median, got ${qMed}`);
  assert.ok(qSigma > 0.012 && qSigma < 0.04, `Expected preserved noise sigma ~0.02, got ${qSigma}`);

  // 2) Exact MMSE Wiener weights boost resonant watch bins and suppress noise-only & dead bins
  const binProfiles: Float64Array[] = [];
  for (let b = 0; b < 8; b++) {
    const prof = new Float64Array(nBins);
    if (b === 7) {
      // Dead stopband bin
      binProfiles.push(prof);
      continue;
    }
    const noiseStd = b === 5 ? 0.25 : 0.02; // bin 5 is heavily polluted noise-only
    for (let p = 0; p < nBins; p++) prof[p] = noiseStd * randn();
    if (b === 1 || b === 2) {
      // Strong watch resonances only in bins 1 and 2
      for (let d = -4; d <= 4; d++) {
        const w = 0.8 * Math.exp(-(d * d) / 2.0);
        prof[(tickBin + d + nBins) % nBins] += w;
        prof[(tockBin + d + nBins) % nBins] += w;
      }
    }
    binProfiles.push(prof);
  }

  const { wienerWeights, effWeights } = computeWatchCaseWienerWeights(binProfiles, tickBin, tockBin, cyclePeriodMs);
  assert.ok(
    wienerWeights[1] > 0.9 && wienerWeights[2] > 0.9,
    `Expected resonant bins w > 0.9, got ${wienerWeights[1]}, ${wienerWeights[2]}`,
  );
  assert.equal(wienerWeights[7], 0, 'Dead bin must receive zero Wiener weight');
  assert.ok(wienerWeights[5] < 0.15, `Expected polluted noise bin muted, got ${wienerWeights[5]}`);
  assert.ok(effWeights[1] + effWeights[2] > 0.85, 'Normalized effective weights should concentrate on resonant bins');

  const collapsed = collapse2DWithWeights(binProfiles, effWeights);
  const { med: cFloor, sigma: cSigma } = computeMedianAndMadSigma(collapsed);
  const peakSnr = (collapsed[tickBin] - cFloor) / cSigma;
  assert.ok(peakSnr > 25, `Expected high Wiener-collapsed peak SNR, got ${peakSnr}`);
});

test('createStage2StreamingFolder produces identical folded profiles before and after sliding baseFrameIndex ring-buffer compaction', () => {
  const sampleRate = 48000;
  const pcm = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 6.0,
    bph: 21600,
    driftSecPerDay: 14.0,
    beatErrorMs: 0.45,
  });
  const whitener = new StreamingSpectralWhitener({ sampleRate });
  whitener.push(pcm);
  whitener.flush();
  const fullS1 = whitener.getStage1Input();

  // Simulate ring-buffer compaction dropping the first 3,000 frames (1.5 s) while advancing baseFrameIndex
  const dropFrames = 3000;
  const compactedS1 = {
    ...fullS1,
    frameEnvelope: fullS1.frameEnvelope.subarray(dropFrames),
    baseFrameIndex: (fullS1.baseFrameIndex ?? 0) + dropFrames,
    totalFrames: fullS1.totalFrames,
  };

  const folderFull = createStage2StreamingFolder(fullS1, { sampleRate, bph: 21600 });
  const folderCompacted = createStage2StreamingFolder(compactedS1, { sampleRate, bph: 21600 });

  // Fold cycles [8..15] (t = 2.67..5.33 s, safely after the 1.5 s compaction cutoff)
  const foldFull = folderFull.foldCycleWindow({ startCycle: 8, endCycle: 15, centerCycle: 11, beatPeriodSec: 3600 / 21600 });
  const foldComp = folderCompacted.foldCycleWindow({ startCycle: 8, endCycle: 15, centerCycle: 11, beatPeriodSec: 3600 / 21600 });

  assert.deepEqual(foldComp.profile, foldFull.profile);
  assert.equal(foldComp.profMed, foldFull.profMed);
  assert.equal(foldComp.profSigma, foldFull.profSigma);

  const radonFull = folderFull.executeRadonOnCycleChunk(8, 15);
  const radonComp = folderCompacted.executeRadonOnCycleChunk(8, 15);
  assert.deepEqual(radonComp.chunkMasterProfile, radonFull.chunkMasterProfile);
  assert.equal(radonComp.chunkRadonRateSPerDay, radonFull.chunkRadonRateSPerDay);
  assert.equal(radonComp.chunkFoldedBeatErrorMs, radonFull.chunkFoldedBeatErrorMs);
});

test('executeRadonOnCycleChunk collapses 8 cycles at +180 s/d and pre-sweep comb cancel resists strong 60 Hz comb pull to 0', () => {
  const sampleRate = 48000;
  const watchPcm = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 5.0,
    bph: 21600,
    driftSecPerDay: 180.0,
    beatErrorMs: 0.45,
  });

  // 1) Clean +180 s/d watch
  const wClean = new StreamingSpectralWhitener({ sampleRate });
  wClean.push(watchPcm);
  wClean.flush();
  const folderClean = createStage2StreamingFolder(wClean.getStage1Input(), { sampleRate, bph: 21600, bootstrapBeats: 15 });
  const bootClean = folderClean.executeRadonOnCycleChunk(0, 7);
  assert.equal(bootClean.chunkHasEpochLock, true);
  assert.equal(bootClean.chunkRadonActive, true);
  assert.equal(bootClean.chunkMasterProfile.length, 667);
  assert.ok(Math.abs(bootClean.chunkRadonRateSPerDay - 180.0) < 35.0, `Got ${bootClean.chunkRadonRateSPerDay} s/d`);

  // 2) Same +180 s/d watch buried under strong 60 Hz (m=20) comb
  const combPcm = new Float32Array(watchPcm.length);
  const combPeriod = Math.round(sampleRate / 60);
  const combOffset = Math.round(0.0052 * sampleRate);
  for (let i = 0; i < watchPcm.length; i++) {
    const toothIdx = Math.floor((i + combPeriod - combOffset) / combPeriod);
    const phaseInComb = (i - combOffset + combPeriod * 100) % combPeriod;
    const toothMod = toothIdx % 20 === 11 ? 1.35 : 1.0 + 0.08 * Math.sin(toothIdx * 1.3);
    const combEnv = phaseInComb < 36 ? toothMod * Math.exp(-phaseInComb / 9) : 0;
    const carrier = Math.sin((2 * Math.PI * 5800 * i) / sampleRate) + 0.65 * Math.sin((2 * Math.PI * 8600 * i) / sampleRate);
    combPcm[i] = watchPcm[i] + 0.22 * combEnv * carrier;
  }

  const wComb = new StreamingSpectralWhitener({ sampleRate });
  wComb.push(combPcm);
  wComb.flush();
  const folderComb = createStage2StreamingFolder(wComb.getStage1Input(), {
    sampleRate,
    bph: 21600,
    bootstrapBeats: 15,
    combCancellationEnabled: true,
  });
  const bootComb = folderComb.executeRadonOnCycleChunk(0, 7);
  assert.equal(bootComb.chunkHasEpochLock, true);
  assert.equal(bootComb.chunkRadonActive, true);
  assert.ok(bootComb.chunkCancelledHarmonics.includes(20));
  assert.ok(Math.abs(bootComb.chunkRadonRateSPerDay - 180.0) < 35.0, `Got ${bootComb.chunkRadonRateSPerDay} s/d`);
});

test('Stage 2 compensates foldedBeatErrorMs & parityShiftSec at +/-300 s/d, preserves full-precision periods, avoids wrap-jump template origins, and clamps single-cycle bootstrap', () => {
  const sampleRate = 48000;

  // 1) Intra-cycle drift compensation at +/-300 s/d
  for (const driftSecPerDay of [-300, 300]) {
    const pcm = synthesizeWatchTimegrapherPcm({
      sampleRate,
      durationSec: 4.0,
      bph: 21600,
      driftSecPerDay,
      beatErrorMs: 0.4,
      noiseLevel: 0.002,
    });
    const w = new StreamingSpectralWhitener({ sampleRate });
    w.push(pcm);
    w.flush();
    const folder = createStage2StreamingFolder(w.getStage1Input(), { sampleRate, bph: 21600 });
    const boot = folder.executeRadonOnCycleChunk(0, 7);
    assert.equal(boot.chunkHasEpochLock, true);
    assert.ok(
      Math.abs(boot.chunkFoldedBeatErrorMs - 0.4) < 0.15,
      `Expected drift-compensated BE ~0.40 ms at ${driftSecPerDay} s/d, got ${boot.chunkFoldedBeatErrorMs} ms`,
    );
    assert.ok(boot.chunkParityShiftSec < 0, `Expected negative parityShiftSec at ${driftSecPerDay} s/d, got ${boot.chunkParityShiftSec}`);
  }

  // 2) Full-precision cyclePeriodMs / tickPeriodMs at 25,200 BPH & non-wrap-jumping template origin
  const bph = 25200;
  const exactTickMs = 3600000 / bph;
  const exactCycleMs = exactTickMs * 2;
  const pcm252 = synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 4.0,
    bph,
    driftSecPerDay: 15.0,
    beatErrorMs: 0.5,
    noiseLevel: 0.002,
  });
  const w252 = new StreamingSpectralWhitener({ sampleRate });
  w252.push(pcm252);
  w252.flush();
  const folder252 = createStage2StreamingFolder(w252.getStage1Input(), { sampleRate, bph });
  assert.ok(Math.abs(folder252.tickPeriodMs - exactTickMs) < 1e-9);
  assert.ok(Math.abs(folder252.cyclePeriodMs - exactCycleMs) < 1e-9);

  const boot252 = folder252.executeRadonOnCycleChunk(0, 7);
  const bootInput = folder252.toBootstrapFoldInput(boot252);
  const directTpl = extractTemplatesDirectlyFromStage2Fold(bootInput);
  assert.equal(directTpl.evenTemplate.length, 57);
  assert.equal(directTpl.oddTemplate.length, 57);

  // Late candidateStartCycle (384) accumulates zero rounding drift
  const tplLate = extractTemplatesDirectlyFromStage2Fold({
    ...bootInput,
    candidateStartCycle: 384,
    refCenterTimeSec: (387.5 * exactCycleMs) / 1000,
    radonActive: false,
  });
  const expectedOrigin =
    384 * (exactCycleMs / 1000) + (bootInput.evenBinFloat * (exactCycleMs / 1000)) / bootInput.masterFoldedProfile.length;
  assert.ok(Math.abs(tplLate.templatePhaseAtOriginSec - expectedOrigin) < 1e-9);

  // Boundary extrapolation across 0 does not wrapMod-jump by +cyclePeriodSec
  const tplBoundary = extractTemplatesDirectlyFromStage2Fold({
    cyclePeriodMs: 1000 / 3,
    tickPeriodMs: 500 / 3,
    candidateStartCycle: 0,
    masterFoldedProfile: bootInput.masterFoldedProfile,
    evenBinFloat: 0.4,
    oddBinFloat: 333.9,
    parityShiftSec: -0.0004,
    hasGlobalEpochLock: true,
    radonActive: true,
    radonRateSPerDay: -180,
    driftBinsPerSec: (180 / 86400) * 2000,
    refCenterTimeSec: 3.5 / 3,
  });
  assert.ok(tplBoundary.templatePhaseAtOriginSec < 0.01 && tplBoundary.templatePhaseAtOriginSec > -0.01);

  // 3) Single-cycle bootstrap clamp & exact hopSize/sampleRate cycle count derivation
  const fakeS1 = {
    sampleRate: 44100,
    fftSize: 128,
    hopSize: 22, // 2004.5454 Hz != rounded 2000 Hz
    frameRateHz: 2000,
    frameEnvelope: new Float64Array(720).fill(0.5), // ~0.359 s -> 1 full 2*T0 cycle at 21,600 BPH
  };
  const singleFolder = createStage2StreamingFolder(fakeS1, { sampleRate: 44100, bph: 21600, bootstrapBeats: 15 });
  assert.equal(singleFolder.numCyclesTotal, 1);
  assert.equal(singleFolder.numBeatsTotal, 2);
  const clampedChunk = singleFolder.executeRadonOnCycleChunk(0, singleFolder.bootstrapCycles - 1);
  assert.equal(clampedChunk.startCycle, 0);
  assert.equal(clampedChunk.endCycle, 0);
  assert.equal(clampedChunk.chunkRadonActive, false);
});

// ============================================================================
// 4. STAGE 3 PRIMITIVES (stage3BeatExtraction.ts)
// ============================================================================

test('createBeatKalmanFilter 3-state predict and sequential Even/Odd correct reduce phase covariance accurately', () => {
  const nominalBeatIntervalSec = 1 / 6;
  const { filter, singleBeatMeasVar } = createBeatKalmanFilter({
    nominalBeatIntervalSec,
    initMean: [[0.05], [nominalBeatIntervalSec], [0.0003]],
  });

  const init = filter.getInitState();
  const pred = filter.predict({ previousCorrected: init, deltaBeats: 4 });
  assert.ok(Math.abs(pred.mean[0][0] - (0.05 + 4 / 6)) < 1e-9);

  const corrEven = filter.correct({
    predicted: pred,
    observation: [0.05 + 4 / 6],
    parity: 'even',
    rMeas: singleBeatMeasVar,
  });
  const corrOdd = filter.correct({
    predicted: corrEven,
    observation: [0.05 + 5 / 6 + 0.0003],
    parity: 'odd',
    rMeas: singleBeatMeasVar,
  });

  assert.ok(corrOdd instanceof State);
  assert.ok(corrOdd.covariance[0][0] < pred.covariance[0][0]);
  assert.ok(corrOdd.covariance[2][2] < pred.covariance[2][2]);
  assert.ok(Math.abs(corrOdd.mean[2][0] - 0.0003) < 1e-6);
});

test('measureBeatInFoldedProfile and evaluateFoldedCircularNcc locate unbiased sub-bin peaks and lock wide multi-click escapements with valley at centroid', () => {
  const nBins = 667;
  const cyclePeriodSec = 1 / 3;
  const binStepSec = cyclePeriodSec / nBins; // ~0.5 ms/bin
  const halfTaps = 28; // 57 taps (-14 ms .. +14 ms)
  const offsetBins = Int32Array.from({ length: 2 * halfTaps + 1 }, (_, i) => i - halfTaps);

  // Build a wide 2-click escapement (valley = 0 right at centroid offset 0; peaks at -8 and +8 bins = +/-4 ms)
  const buildWideBurst = (prof: Float64Array, centerBinFloat: number, amp = 1.0) => {
    for (let i = 0; i < nBins; i++) {
      const d1 = i - (centerBinFloat - 8);
      const d2 = i - (centerBinFloat + 8);
      prof[i] += amp * (Math.exp(-(d1 * d1) / 3.0) + Math.exp(-(d2 * d2) / 3.0));
    }
  };

  const rawTemplate = new Float64Array(offsetBins.length);
  for (let m = 0; m < offsetBins.length; m++) {
    const off = offsetBins[m];
    rawTemplate[m] = Math.exp(-((off + 8) ** 2) / 3.0) + Math.exp(-((off - 8) ** 2) / 3.0);
  }
  const unitTemplate = toZeroMeanUnitTemplate(rawTemplate);

  const profile = new Float64Array(nBins).fill(0.02);
  const trueCenterBin = 140.35; // fractional sub-bin center with valley right at bin 140
  buildWideBurst(profile, trueCenterBin, 0.85);
  assert.ok(profile[140] < 0.05, 'Centroid bin itself must sit inside the inter-click valley');

  const nccAtExact = evaluateFoldedCircularNcc(profile, 0.02, 140, unitTemplate, offsetBins);
  assert.ok(nccAtExact > 0.96, `Expected high circular NCC at valley centroid, got ${nccAtExact}`);

  // Predict 5 bins away (~2.5 ms off) and confirm measureBeatInFoldedProfile locks onto trueCenterBin without prior bias
  const cycleStartSec = 2.0;
  const trueArrivalSec = cycleStartSec + trueCenterBin * binStepSec;
  const meas = measureBeatInFoldedProfile({
    activeProf: profile,
    profMed: 0.02,
    cycleStartSec,
    activeBinStepSec: binStepSec,
    predictedArrivalSec: cycleStartSec + (trueCenterBin + 5.0) * binStepSec,
    template: unitTemplate,
    activeOffsetBins: offsetBins,
    predStdSec: 0.002,
    gateSigma: 3.5,
    maxCorridorBins: 40,
  });

  assert.ok(meas.ncc > 0.96, `Expected NCC > 0.96, got ${meas.ncc}`);
  assert.ok(meas.amplitude > 0.75, `Expected peak amplitude across multi-click offsets > 0.75, got ${meas.amplitude}`);
  assert.ok(
    Math.abs(meas.arrivalSec - trueArrivalSec) * 1000 < 0.15,
    `Expected unbiased arrival within 0.15 ms of true center, err=${(Math.abs(meas.arrivalSec - trueArrivalSec) * 1000).toFixed(3)} ms`,
  );
});

test('pickMicroLeadingEdgeOnsets recovers unbiased CFD Beat Error across reversed/Co-Axial bursts and isolates all 4 confidence gates', () => {
  const nBins = 667;
  const cyclePeriodMs = 1000 / 3;
  const beatPeriodMs = cyclePeriodMs * 0.5;
  const binMs = cyclePeriodMs / nBins;
  const evenStartMs = 60.0;
  const oddStartMs = evenStartMs + beatPeriodMs + 0.6;

  const addClick = (prof: Float64Array, centerMs: number, amp: number, sigmaMs = 0.65) => {
    const centerBin = centerMs / binMs;
    const sigmaBins = sigmaMs / binMs;
    for (let i = 0; i < nBins; i++) {
      let d = i - centerBin;
      if (d > nBins * 0.5) d -= nBins;
      if (d < -nBins * 0.5) d += nBins;
      if (Math.abs(d) <= 12) prof[i] += amp * Math.exp(-0.5 * (d / sigmaBins) ** 2);
    }
  };

  let seed = 0x11335577;
  const makeNoisyBase = (noiseAmp = 0.002) => {
    const out = new Float64Array(nBins);
    for (let i = 0; i < nBins; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      out[i] = 0.01 + noiseAmp * (seed / 0xffffffff - 0.5);
    }
    return out;
  };

  const makePair = (
    evenClicks: Array<[number, number]>,
    oddClicks: Array<[number, number]>,
    opts: { noiseAmp?: number; oddShiftHalfBMs?: number; preBumpMs?: number; preBumpAmp?: number; bgSpikeAmp?: number } = {},
  ) => {
    const noiseAmp = opts.noiseAmp ?? 0.002;
    const profA = makeNoisyBase(noiseAmp);
    const profB = makeNoisyBase(noiseAmp);
    for (const [off, amp] of evenClicks) {
      addClick(profA, evenStartMs + off, amp);
      addClick(profB, evenStartMs + off, amp);
    }
    for (const [off, amp] of oddClicks) {
      addClick(profA, oddStartMs + off, amp);
      addClick(profB, oddStartMs + off + (opts.oddShiftHalfBMs ?? 0), amp);
    }
    if (opts.preBumpMs !== undefined && opts.preBumpAmp !== undefined) {
      addClick(profA, evenStartMs + opts.preBumpMs, opts.preBumpAmp, 0.7);
      addClick(profB, evenStartMs + opts.preBumpMs, opts.preBumpAmp, 0.7);
    }
    if (opts.bgSpikeAmp !== undefined) {
      addClick(profA, evenStartMs + 60.0, opts.bgSpikeAmp, 0.7);
      addClick(profB, evenStartMs + 60.0, opts.bgSpikeAmp, 0.7);
    }
    const profF = new Float64Array(nBins);
    for (let i = 0; i < nBins; i++) profF[i] = 0.5 * (profA[i] + profB[i]);
    return { profF, profA, profB };
  };

  // 1) Reversed unlock/drop amplitudes (3v3, BE = 0.60 ms) pass all 4 gates cleanly
  const rev = makePair(
    [
      [0.0, 0.95],
      [3.0, 0.45],
      [8.0, 0.3],
    ],
    [
      [0.0, 0.3],
      [3.0, 0.45],
      [8.0, 0.95],
    ],
  );
  const resRev = pickMicroLeadingEdgeOnsets({
    profileF: rev.profF,
    profileA: rev.profA,
    profileB: rev.profB,
    weightA: 10,
    weightB: 10,
    evenMacroBin: (evenStartMs + 2.0) / binMs,
    oddMacroBin: (oddStartMs + 6.0) / binMs,
    cyclePeriodMs,
    beatPeriodMs,
  });
  assert.equal(resRev.valid, true);
  assert.equal(resRev.highConfidence, true);
  assert.equal(resRev.fallbackToCentroid, false);
  assert.equal(resRev.gates.splitHalfPassed, true);
  assert.equal(resRev.gates.preOnsetPassed, true);
  assert.equal(resRev.gates.clickPowerPassed, true);
  assert.equal(resRev.gates.backgroundPassed, true);
  assert.ok(Math.abs(resRev.beatErrorMs - 0.6) < 0.15, `Expected BE ~0.60 ms, got ${resRev.beatErrorMs}`);

  // 2) Co-Axial asymmetric click counts (2v3 at high SNR >= 50 sigma) pass all 4 gates
  const coax = makePair(
    [
      [0.0, 0.8],
      [6.5, 0.95],
    ],
    [
      [0.0, 0.6],
      [3.5, 0.7],
      [7.8, 0.95],
    ],
  );
  const resCoax = pickMicroLeadingEdgeOnsets({
    profileF: coax.profF,
    profileA: coax.profA,
    profileB: coax.profB,
    weightA: 10,
    weightB: 10,
    evenMacroBin: (evenStartMs + 3.5) / binMs,
    oddMacroBin: (oddStartMs + 4.5) / binMs,
    cyclePeriodMs,
    beatPeriodMs,
  });
  assert.equal(resCoax.highConfidence, true);
  assert.equal(resCoax.gates.evenPeakCount, 2);
  assert.equal(resCoax.gates.oddPeakCount, 3);
  assert.ok(Math.abs(resCoax.beatErrorMs - 0.6) < 0.15, `Expected Co-Axial BE ~0.60 ms, got ${resCoax.beatErrorMs}`);

  // 3) Gate 1 isolation: split-half Beat Error shift > 0.25 ms fails Gate 1 while Gates 2-4 pass
  const g1 = makePair(
    [
      [0.0, 0.8],
      [3.0, 0.5],
      [8.0, 0.9],
    ],
    [
      [0.0, 0.8],
      [3.0, 0.5],
      [8.0, 0.9],
    ],
    { oddShiftHalfBMs: 0.75 },
  );
  const resG1 = pickMicroLeadingEdgeOnsets({
    profileF: g1.profF,
    profileA: g1.profA,
    profileB: g1.profB,
    weightA: 10,
    weightB: 10,
    evenMacroBin: (evenStartMs + 4.0) / binMs,
    oddMacroBin: (oddStartMs + 4.0) / binMs,
    cyclePeriodMs,
    beatPeriodMs,
  });
  assert.equal(resG1.gates.splitHalfPassed, false);
  assert.equal(resG1.gates.preOnsetPassed, true);
  assert.equal(resG1.gates.clickPowerPassed, true);
  assert.equal(resG1.gates.backgroundPassed, true);
  assert.equal(resG1.highConfidence, false);
  assert.equal(resG1.fallbackToCentroid, true);

  // 4) Gate 2 isolation: hidden sub-threshold pre-onset click at -5.0 ms fails Gate 2; negative trough does NOT
  const g2 = makePair(
    [
      [0.0, 0.8],
      [3.0, 0.5],
      [8.0, 0.9],
    ],
    [
      [0.0, 0.8],
      [3.0, 0.5],
      [8.0, 0.9],
    ],
    { preBumpMs: -5.0, preBumpAmp: 0.0014 },
  );
  const resG2 = pickMicroLeadingEdgeOnsets({
    profileF: g2.profF,
    profileA: g2.profA,
    profileB: g2.profB,
    weightA: 10,
    weightB: 10,
    evenMacroBin: (evenStartMs + 4.0) / binMs,
    oddMacroBin: (oddStartMs + 4.0) / binMs,
    cyclePeriodMs,
    beatPeriodMs,
  });
  assert.equal(resG2.gates.preOnsetPassed, false);
  assert.equal(resG2.gates.clickPowerPassed, true);
  assert.equal(resG2.gates.backgroundPassed, true);
  assert.equal(resG2.highConfidence, false);

  const g2Neg = makePair(
    [
      [0.0, 0.8],
      [3.0, 0.5],
      [8.0, 0.9],
    ],
    [
      [0.0, 0.8],
      [3.0, 0.5],
      [8.0, 0.9],
    ],
    { preBumpMs: -5.0, preBumpAmp: -0.006 },
  );
  const resG2Neg = pickMicroLeadingEdgeOnsets({
    profileF: g2Neg.profF,
    profileA: g2Neg.profA,
    profileB: g2Neg.profB,
    weightA: 10,
    weightB: 10,
    evenMacroBin: (evenStartMs + 4.0) / binMs,
    oddMacroBin: (oddStartMs + 4.0) / binMs,
    cyclePeriodMs,
    beatPeriodMs,
  });
  assert.equal(resG2Neg.gates.preOnsetPassed, true, 'Correlated negative trough must not falsely trip Gate 2');

  // 5) Gate 3 isolation: single-click (N=1) and low-SNR 2-click (maxZ < 50) both fail Gate 3
  const g3Single = makePair([[0.0, 0.8]], [[0.0, 0.8]]);
  const resG3Single = pickMicroLeadingEdgeOnsets({
    profileF: g3Single.profF,
    profileA: g3Single.profA,
    profileB: g3Single.profB,
    weightA: 10,
    weightB: 10,
    evenMacroBin: evenStartMs / binMs,
    oddMacroBin: oddStartMs / binMs,
    cyclePeriodMs,
    beatPeriodMs,
  });
  assert.equal(resG3Single.gates.clickPowerPassed, false);
  assert.equal(resG3Single.highConfidence, false);

  const g3Low2 = makePair(
    [
      [0.0, 0.006],
      [6.0, 0.008],
    ],
    [
      [0.0, 0.006],
      [6.0, 0.008],
    ],
    { noiseAmp: 0.002 },
  );
  const resG3Low2 = pickMicroLeadingEdgeOnsets({
    profileF: g3Low2.profF,
    profileA: g3Low2.profA,
    profileB: g3Low2.profB,
    weightA: 10,
    weightB: 10,
    evenMacroBin: (evenStartMs + 3.0) / binMs,
    oddMacroBin: (oddStartMs + 3.0) / binMs,
    cyclePeriodMs,
    beatPeriodMs,
  });
  assert.equal(resG3Low2.gates.evenPeakCount, 2);
  assert.equal(resG3Low2.gates.clickPowerPassed, false);
  assert.equal(resG3Low2.highConfidence, false);

  // 6) Gate 4 isolation: uncancelled clutter spike > 4 sigma in quiet background fails Gate 4
  const g4 = makePair(
    [
      [0.0, 0.8],
      [3.0, 0.5],
      [8.0, 0.9],
    ],
    [
      [0.0, 0.8],
      [3.0, 0.5],
      [8.0, 0.9],
    ],
    { bgSpikeAmp: 0.012 },
  );
  const resG4 = pickMicroLeadingEdgeOnsets({
    profileF: g4.profF,
    profileA: g4.profA,
    profileB: g4.profB,
    weightA: 10,
    weightB: 10,
    evenMacroBin: (evenStartMs + 4.0) / binMs,
    oddMacroBin: (oddStartMs + 4.0) / binMs,
    cyclePeriodMs,
    beatPeriodMs,
  });
  assert.equal(resG4.gates.backgroundPassed, false);
  assert.equal(resG4.gates.splitHalfPassed, true);
  assert.equal(resG4.gates.clickPowerPassed, true);
  assert.equal(resG4.highConfidence, false);
});

test('AdaptiveMicro2DAccumulator rigid-shifts drifting blocks, rejects comb/noise bins via online Wiener, and converges on unequal split-half weights', () => {
  const numBins2D = 12;
  const nBins = 667;
  const beatPeriodSec = 1 / 6;
  const cyclePeriodMs = 2 * beatPeriodSec * 1000;
  const binMs = cyclePeriodMs / nBins;
  const acc = new AdaptiveMicro2DAccumulator(numBins2D, nBins);

  let seed = 0x42429999;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff - 0.5;
  };
  const addClick = (arr: Float64Array, centerBin: number, amp: number, sigmaBins = 1.3) => {
    for (let i = 0; i < nBins; i++) {
      let d = i - centerBin;
      if (d > nBins * 0.5) d -= nBins;
      if (d < -nBins * 0.5) d += nBins;
      if (Math.abs(d) <= 10) arr[i] += amp * Math.exp(-0.5 * (d / sigmaBins) ** 2);
    }
  };

  // Push 3 blocks with progressive phase drift (+0, +4.3, +8.7 bins) and unequal cycle weights (10, 10, 5)
  const blockSpecs = [
    { driftBins: 0.0, cycles: 10, c0: 0, c1: 9 },
    { driftBins: 4.3, cycles: 10, c0: 10, c1: 19 },
    { driftBins: 8.7, cycles: 5, c0: 20, c1: 24 },
  ];
  const trueBeBins = 0.55 / binMs;

  for (const blk of blockSpecs) {
    const evenCenter = 120 + blk.driftBins;
    const oddCenter = evenCenter + 0.5 * nBins + trueBeBins;
    const binProfiles: Float64Array[] = [];
    for (let b = 0; b < numBins2D; b++) {
      const prof = new Float64Array(nBins);
      const isSignalBin = b >= 2 && b <= 6;
      const noiseAmp = isSignalBin ? 0.008 : 0.12;
      for (let p = 0; p < nBins; p++) prof[p] = noiseAmp * rand();
      if (isSignalBin) {
        const lin = new Float64Array(nBins);
        addClick(lin, evenCenter - 4, 14.0);
        addClick(lin, evenCenter + 1, 5.0);
        addClick(lin, evenCenter + 10, 2.5);
        addClick(lin, oddCenter - 4, 2.5);
        addClick(lin, oddCenter + 1, 5.0);
        addClick(lin, oddCenter + 10, 14.0);
        for (let p = 0; p < nBins; p++) prof[p] += Math.log1p(lin[p]);
      }
      binProfiles.push(prof);
    }
    acc.pushBlock({
      binProfiles,
      evenBinFloat: evenCenter + 1,
      oddBinFloat: oddCenter + 5,
      cycleCount: blk.cycles,
      beatPeriodSec,
      startCycle: blk.c0,
      endCycle: blk.c1,
    });
  }

  assert.equal(acc.blockCount, 3);
  assert.equal(acc.cycleCount, 25);
  const res = acc.evaluate();
  assert.equal(res.onset.highConfidence, true, `Expected all 4 gates to pass, got ${JSON.stringify(res.onset.gates)}`);
  assert.ok(Math.abs(res.onset.beatErrorMs - 0.55) < 0.15, `Expected BE ~0.55 ms, got ${res.onset.beatErrorMs}`);
});

// ============================================================================
// 5. WITSCHI AMPLITUDE & LOCKED 2.5 ms STFT UNCERTAINTY FLOOR (amplitudeEngine.ts)
// ============================================================================

test('Symmetric P1 CFD-35 -> P3 CFD-35 lift time eliminates rise-time bias across 18,000-36,000 BPH and scales STFT floor accurately', () => {
  const targetAmpDeg = 275;
  const liftAngleDeg = 52;
  const stftFloorsByBph: number[] = [];

  for (const bph of [18000, 21600, 28800, 36000]) {
    const beatPeriodMs = 3600000 / bph;
    const cyclePeriodMs = 2 * beatPeriodMs;
    const nBins = Math.round(cyclePeriodMs * 2); // 2,000 Hz = 0.50 ms/bin
    const binMs = cyclePeriodMs / nBins;
    const trueLiftMs = amplitudeDegToLiftTimeMs(targetAmpDeg, beatPeriodMs, liftAngleDeg);
    assert.ok(trueLiftMs !== null && trueLiftMs > 4 && trueLiftMs < 16);

    const profA = new Float64Array(nBins);
    const profB = new Float64Array(nBins);
    let seed = 0x51510000 + bph;
    for (let i = 0; i < nBins; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      profA[i] = 0.01 + 0.0015 * (seed / 0xffffffff - 0.5);
      seed = (seed * 1664525 + 1013904223) >>> 0;
      profB[i] = 0.01 + 0.0015 * (seed / 0xffffffff - 0.5);
    }

    const addClick = (prof: Float64Array, centerMs: number, amp: number, sigmaMs = 0.65) => {
      const centerBin = centerMs / binMs;
      const sigmaBins = sigmaMs / binMs;
      for (let i = 0; i < nBins; i++) {
        let d = i - centerBin;
        if (d > nBins * 0.5) d -= nBins;
        if (d < -nBins * 0.5) d += nBins;
        if (Math.abs(d) <= 12) prof[i] += amp * Math.exp(-0.5 * (d / sigmaBins) ** 2);
      }
    };

    const evenStartMs = 40.0;
    const oddStartMs = evenStartMs + beatPeriodMs + 0.35;
    const clicks: Array<[number, number]> = [
      [0.0, 0.9],
      [trueLiftMs * 0.42, 0.55],
      [trueLiftMs, 0.95],
    ];
    for (const [off, amp] of clicks) {
      addClick(profA, evenStartMs + off, amp);
      addClick(profB, evenStartMs + off, amp);
      addClick(profA, oddStartMs + off, amp);
      addClick(profB, oddStartMs + off, amp);
    }
    const profF = new Float64Array(nBins);
    for (let i = 0; i < nBins; i++) profF[i] = 0.5 * (profA[i] + profB[i]);

    const onset = pickMicroLeadingEdgeOnsets({
      profileF: profF,
      profileA: profA,
      profileB: profB,
      weightA: 10,
      weightB: 10,
      evenMacroBin: (evenStartMs + trueLiftMs * 0.5) / binMs,
      oddMacroBin: (oddStartMs + trueLiftMs * 0.5) / binMs,
      cyclePeriodMs,
      beatPeriodMs,
    });

    assert.equal(onset.highConfidence, true, `BPH=${bph}: expected 4/4 gates to pass`);
    assert.equal(onset.evenClicks.length, 3, `BPH=${bph}: expected 3 resolved even clicks`);
    assert.equal(onset.oddClicks.length, 3, `BPH=${bph}: expected 3 resolved odd clicks`);
    assert.ok(
      onset.evenLiftTimeMs !== null && Math.abs(onset.evenLiftTimeMs - trueLiftMs) < 0.25,
      `BPH=${bph}: symmetric P1->P3 CFD lift time (${onset.evenLiftTimeMs}) must match true ${trueLiftMs.toFixed(2)} ms`,
    );
    assert.ok(
      onset.evenSpanMs - trueLiftMs > 0.4,
      `BPH=${bph}: onset-to-crest burst span (${onset.evenSpanMs.toFixed(2)} ms) should show rise-time bias vs symmetric CFD lift time`,
    );

    const epoch: MicroOnsetFoldSnapshot = {
      segmentId: 0,
      passIndex: 0,
      isFinal: true,
      startCycle: 0,
      endCycle: 19,
      cycleCount: 20,
      cyclePeriodMs,
      beatPeriodMs,
      profile: profF,
      baselineSigma: onset.bgSigma,
      evenMacroPhaseMs: evenStartMs + trueLiftMs * 0.5,
      oddMacroPhaseMs: oddStartMs + trueLiftMs * 0.5,
      evenOnsetPhaseMs: onset.evenOnsetBin * binMs,
      oddOnsetPhaseMs: onset.oddOnsetBin * binMs,
      evenBurstSpanMs: onset.evenSpanMs,
      oddBurstSpanMs: onset.oddSpanMs,
      evenClicks: onset.evenClicks,
      oddClicks: onset.oddClicks,
      evenClicksA: onset.evenClicksA,
      oddClicksA: onset.oddClicksA,
      evenClicksB: onset.evenClicksB,
      oddClicksB: onset.oddClicksB,
      evenLiftTimeMs: onset.evenLiftTimeMs,
      oddLiftTimeMs: onset.oddLiftTimeMs,
      xcorrSimilarity: onset.xcorrSimilarity,
      beatErrorMs: onset.beatErrorMs,
      highConfidence: true,
      gates: onset.gates,
    };

    const amp = computeWitschiAmplitude({ epochs: [epoch], testMode: 'standard', liftAngleDeg });
    assert.equal(amp.status, 'valid', `BPH=${bph}: expected valid amplitude`);
    assert.ok(amp.amplitudeDeg !== null && Math.abs(amp.amplitudeDeg - targetAmpDeg) < 8.0, `BPH=${bph}: got ${amp.amplitudeDeg}°`);
    assert.ok(amp.stftFloorDeg !== null && amp.stftFloorDeg > 8 && amp.stftFloorDeg < 40, `BPH=${bph}: floor ${amp.stftFloorDeg}°`);
    assert.ok(amp.uncertaintyDeg !== null && amp.uncertaintyDeg >= amp.stftFloorDeg);
    stftFloorsByBph.push(amp.stftFloorDeg);
  }

  // Higher BPH => shorter lift time => steeper dA/dt => strictly larger STFT amplitude uncertainty floor
  for (let i = 1; i < stftFloorsByBph.length; i++) {
    assert.ok(stftFloorsByBph[i] > stftFloorsByBph[i - 1], `Expected STFT floor to increase with BPH: ${stftFloorsByBph.join(', ')}`);
  }
});

test('computeWitschiAmplitude handles Standard (3-click + 4-click banking rejection), Special 1 (Co-Axial), Special 2 (AP), out-of-range, and uncertainty floors', () => {
  // 1) Analytical locked 2.5 ms STFT floor constants
  assert.ok(Math.abs(STFT_BEAT_ERROR_CFD_FLOOR_MS - 0.5 / Math.sqrt(6)) < 1e-12);
  assert.equal(STFT_BEAT_ERROR_CENTROID_FLOOR_MS, 1.25);
  assert.ok(Math.abs(STFT_AMPLITUDE_TIME_FLOOR_MS - 0.551) < 0.005);

  const beatPeriodMs = 3600000 / 28800; // 125 ms
  const lift52At270 = amplitudeDegToLiftTimeMs(270, beatPeriodMs, 52)!;
  const lift38At270 = amplitudeDegToLiftTimeMs(270, beatPeriodMs, 38)!;
  assert.ok(Math.abs(liftTimeMsToAmplitudeDeg(lift52At270, beatPeriodMs, 52)! - 270) < 1e-6);

  const makeClicks = (rels: number[]) =>
    rels.map((rel, i) => ({
      onsetPhaseMs: 40 + rel,
      peakPhaseMs: 40 + rel + 0.6,
      relOnsetMs: rel,
      z: i === 0 ? 60 : 80,
    }));

  const makeEpoch = (
    evenRels: number[],
    oddRels: number[],
    opts: { highConfidence?: boolean; evenMaxZ?: number; oddMaxZ?: number } = {},
  ): MicroOnsetFoldSnapshot => ({
    segmentId: 0,
    passIndex: 0,
    isFinal: true,
    startCycle: 0,
    endCycle: 19,
    cycleCount: 20,
    cyclePeriodMs: 2 * beatPeriodMs,
    beatPeriodMs,
    profile: new Float64Array(500),
    baselineSigma: 0.002,
    evenMacroPhaseMs: 45,
    oddMacroPhaseMs: 170,
    evenOnsetPhaseMs: 40,
    oddOnsetPhaseMs: 165,
    evenBurstSpanMs: evenRels[evenRels.length - 1] ?? 0,
    oddBurstSpanMs: oddRels[oddRels.length - 1] ?? 0,
    evenClicks: makeClicks(evenRels),
    oddClicks: makeClicks(oddRels),
    xcorrSimilarity: 0.96,
    beatErrorMs: 0.2,
    highConfidence: opts.highConfidence ?? true,
    gates: {
      splitHalfPassed: true,
      splitHalfBeatErrorDiffMs: 0.04,
      splitHalfLogCorr: 0.96,
      preOnsetPassed: true,
      preOnsetCoincZ: 0.5,
      preOnsetCrossZ: 0.1,
      clickPowerPassed: true,
      evenPeakCount: evenRels.length,
      oddPeakCount: oddRels.length,
      evenMaxZ: opts.evenMaxZ ?? 90,
      oddMaxZ: opts.oddMaxZ ?? 90,
      backgroundPassed: true,
      bgMaxZ: 1.8,
    },
  });

  // 2) Standard 4-click banking rebound at P3 + 2.4 ms must select P3 (index 2), ignoring P4 rebound
  const fourClick = makeClicks([0, lift52At270 * 0.4, lift52At270, lift52At270 + 2.4]);
  const stdSel4 = selectModeParityLiftTimeMs(fourClick, beatPeriodMs, 52, 'standard');
  assert.ok(stdSel4 && stdSel4.lockClickIndex === 2 && Math.abs(stdSel4.liftTimeMs - lift52At270) < 1e-6);

  // 3) Standard rejects 2-click Co-Axial parity (insufficient-clicks), while Special 1 accepts 2v3 at 38 deg
  const coaxEpoch = makeEpoch([0, lift38At270], [0, lift38At270 * 0.45, lift38At270]);
  const stdOnCoax = computeWitschiAmplitude({ epochs: [coaxEpoch], testMode: 'standard', liftAngleDeg: 52 });
  assert.equal(stdOnCoax.status, 'insufficient-clicks');
  const sp1OnCoax = computeWitschiAmplitude({ epochs: [coaxEpoch], testMode: 'special1', liftAngleDeg: 38 });
  assert.equal(sp1OnCoax.status, 'valid');
  assert.ok(sp1OnCoax.amplitudeDeg !== null && Math.abs(sp1OnCoax.amplitudeDeg - 270) < 0.5);

  // 4) Special 2 (AP): when Tick/Tock spans diverge > 1.5 ms, prefers impulse-bearing parity (more clicks / higher Z)
  const apEpoch = makeEpoch([0, 2.5], [0, lift52At270 * 0.5, lift52At270], { evenMaxZ: 55, oddMaxZ: 95 });
  const sp2Res = computeWitschiAmplitude({ epochs: [apEpoch], testMode: 'special2', liftAngleDeg: 52 });
  assert.equal(sp2Res.status, 'valid');
  assert.ok(sp2Res.amplitudeDeg !== null && Math.abs(sp2Res.amplitudeDeg - 270) < 0.5);

  // 5) Low-confidence & out-of-range gating
  const lowRes = computeWitschiAmplitude({ epochs: [makeEpoch([0, 3, lift52At270], [0, 3, lift52At270], { highConfidence: false })] });
  assert.equal(lowRes.status, 'low-confidence');
  const oorRes = computeWitschiAmplitude({ epochs: [makeEpoch([0, 1.5, 3.0], [0, 1.5, 3.0])], testMode: 'standard', liftAngleDeg: 52 });
  assert.equal(oorRes.status, 'out-of-range');
  assert.equal(oorRes.amplitudeDeg, null);
  assert.equal(oorRes.liftTimeMs, 3.0);

  // 6) Multi-epoch spread & parity asymmetry widen uncertaintyDeg beyond pure stftFloorDeg
  const ep1 = makeEpoch([0, 3.0, lift52At270 - 1.2], [0, 3.0, lift52At270 - 1.2]);
  const ep2 = makeEpoch([0, 3.0, lift52At270 + 1.2], [0, 3.0, lift52At270 + 1.2]);
  const spreadRes = computeWitschiAmplitude({ epochs: [ep1, ep2], testMode: 'standard', liftAngleDeg: 52 });
  assert.equal(spreadRes.status, 'valid');
  assert.equal(spreadRes.epochCount, 2);
  assert.equal(spreadRes.dominantUncertaintySource, 'epoch-spread');
  assert.ok(spreadRes.uncertaintyDeg! > spreadRes.stftFloorDeg! + 5);

  const asymRes = computeWitschiAmplitude({
    epochs: [makeEpoch([0, 3.0, lift52At270 - 1.5], [0, 3.0, lift52At270 + 1.5])],
    testMode: 'standard',
    liftAngleDeg: 52,
  });
  assert.equal(asymRes.dominantUncertaintySource, 'parity-asymmetry');
  assert.ok(asymRes.uncertaintyDeg! > asymRes.stftFloorDeg! + 3);
  const exactFloor = propagateLiftTimeUncertaintyDeg(lift52At270, STFT_AMPLITUDE_TIME_FLOOR_MS, beatPeriodMs, 52)!;
  assert.ok(Math.abs(asymRes.stftFloorDeg! - exactFloor) < 0.2);
});
