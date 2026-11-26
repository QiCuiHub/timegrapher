import { resolveBufferSampleClock } from './stage0ClockCalibration';
import type { ResolvedBufferSampleClock, SampleClockCalibrationConfig, StampedBufferClock } from './types';

export * from './types';
export * from './consts';
export { clamp, computeArrayMedian, computeMadSigma, findConsensusValue1D, roundTo } from './sharedMath';
export * from './stage0ClockCalibration';
export * from './stage1SpectralWhitening';
export * from './stage2SubEpochFolding';
export * from './stage4BeatExtraction';
export * from './streamPipeline';

/**
 * Stage 0 coordinator: resolves effective sample rate from capture-stamped or live clock calibration.
 */
export function resolveStage0BufferClock(params: {
  nominalSampleRateHz: number;
  stampedClock?: StampedBufferClock;
  config?: Partial<SampleClockCalibrationConfig>;
}): ResolvedBufferSampleClock {
  return resolveBufferSampleClock(params);
}
