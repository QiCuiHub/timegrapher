import { computeFFT, stdlib, highpassFilter, DEFAULT_HIGHPASS_CUTOFF_HZ } from './stdlibRuntime';

export type ColormapName = 'viridis' | 'inferno' | 'plasma' | 'cyan';
export type SpectrogramWindowType = 'hanning' | 'blackman-harris';

export function computeWindowDurationMs(windowPoints: number, rateHz: number): number {
  return windowPoints > 0 && rateHz > 0 && Number.isFinite(windowPoints) && Number.isFinite(rateHz) ? (windowPoints / rateHz) * 1000 : 0;
}

export function formatWindowDurationMs(windowPoints: number, rateHz: number): string {
  const ms = computeWindowDurationMs(windowPoints, rateHz);
  return ms < 10 ? `${ms.toFixed(2)} ms` : `${ms.toFixed(1)} ms`;
}

export interface SpectrogramFrameResult {
  timestampSec: number;
  sampleRate: number;
  windowLength: number;
  fftSize: number;
  zeroPaddingFactor: number;
  windowType: SpectrogramWindowType;
  gainDb: number;
  maxFreqHz: number;
  frequencies: Float64Array;
  powerDbBins: Float64Array;
  melPowerDbBins: Float64Array;
  timeDomainSlice: Float64Array;
  peakFreqHz: number;
  peakPowerDb: number;
  rms: number;
}

const DEFAULT_MEL_BINS = 128;

/**
 * Convert frequency in Hz to Mel perceptual pitch scale: m = 2595 * log10(1 + f / 700)
 */
export function hzToMel(hz: number): number {
  const f = Math.max(0, hz);
  return 2595 * Math.log10(1 + f / 700);
}

/**
 * Convert Mel perceptual pitch value to frequency in Hz: f = 700 * (10^(m / 2595) - 1)
 */
export function melToHz(mel: number): number {
  const m = Math.max(0, mel);
  return 700 * (Math.pow(10, m / 2595) - 1);
}

/**
 * Convert frequency in Hz to normalized [0, 1] vertical position on a Mel-scaled axis [0, maxFreqHz]
 */
export function freqToMelNormalized(freqHz: number, maxFreqHz = 20000): number {
  const maxMel = hzToMel(Math.max(1, maxFreqHz));
  if (maxMel <= 0) return 0;
  const clampedHz = Math.max(0, Math.min(maxFreqHz, freqHz));
  return hzToMel(clampedHz) / maxMel;
}

/**
 * Convert a normalized [0, 1] vertical Mel position to frequency in Hz within [0, maxFreqHz]
 */
export function melNormalizedToFreq(melNorm: number, maxFreqHz = 20000): number {
  const clamped = Math.max(0, Math.min(1, melNorm));
  const maxMel = hzToMel(Math.max(1, maxFreqHz));
  return melToHz(clamped * maxMel);
}

/**
 * Resample linear-frequency FFT powerDbBins onto a uniform Mel-scale grid of `numMelBins` bins
 * spanning [0 Hz .. maxFreqHz]. Uses linear interpolation at low frequencies where Mel bins are
 * narrower than FFT bin spacing, and max-pooling across covered FFT bins at high frequencies.
 */
export function resampleSpectrumToMelBins(
  frequencies: Float64Array,
  powerDbBins: Float64Array,
  numMelBins = DEFAULT_MEL_BINS,
  maxFreqHz = 20000,
): Float64Array {
  const out = new Float64Array(numMelBins);
  const srcLen = Math.min(frequencies.length, powerDbBins.length);
  if (srcLen === 0 || numMelBins <= 0) {
    out.fill(-120);
    return out;
  }
  if (srcLen === 1) {
    out.fill(powerDbBins[0]);
    return out;
  }

  const df = Math.max(1e-6, frequencies[1] - frequencies[0]);

  for (let m = 0; m < numMelBins; m++) {
    const normLow = m / numMelBins;
    const normCenter = (m + 0.5) / numMelBins;
    const normHigh = (m + 1) / numMelBins;

    const fLow = melNormalizedToFreq(normLow, maxFreqHz);
    const fCenter = melNormalizedToFreq(normCenter, maxFreqHz);
    const fHigh = melNormalizedToFreq(normHigh, maxFreqHz);

    const idxLow = Math.ceil(fLow / df);
    const idxHigh = Math.floor(fHigh / df);

    if (idxHigh >= idxLow && idxLow < srcLen) {
      let maxDb = -120;
      const start = Math.max(0, idxLow);
      const end = Math.min(srcLen - 1, idxHigh);
      for (let k = start; k <= end; k++) {
        if (powerDbBins[k] > maxDb) {
          maxDb = powerDbBins[k];
        }
      }
      out[m] = maxDb;
    } else {
      const exactIdx = Math.max(0, Math.min(srcLen - 1, fCenter / df));
      const i0 = Math.floor(exactIdx);
      const i1 = Math.min(srcLen - 1, i0 + 1);
      const frac = exactIdx - i0;
      out[m] = powerDbBins[i0] + (powerDbBins[i1] - powerDbBins[i0]) * frac;
    }
  }

  return out;
}

const COLORMAP_STOPS: Record<ColormapName, [number, number, number][]> = {
  viridis: [
    [68, 1, 84],
    [59, 82, 139],
    [33, 145, 140],
    [94, 201, 98],
    [253, 231, 37],
  ],
  inferno: [
    [4, 2, 18],
    [87, 16, 110],
    [188, 55, 84],
    [249, 142, 9],
    [252, 255, 164],
  ],
  plasma: [
    [13, 8, 135],
    [126, 3, 168],
    [204, 71, 120],
    [248, 149, 64],
    [240, 249, 33],
  ],
  cyan: [
    [7, 11, 22],
    [12, 54, 92],
    [6, 130, 178],
    [34, 211, 238],
    [224, 242, 254],
  ],
};

/**
 * Normalize a power dB value into [0, 1] given minDb and maxDb bounds
 */
export function normalizeDb(powerDb: number, minDb = -85, maxDb = 0): number {
  if (maxDb <= minDb) return 0;
  const clamped = Math.max(minDb, Math.min(maxDb, powerDb));
  return (clamped - minDb) / (maxDb - minDb);
}

/**
 * Map a normalized [0, 1] intensity to an RGB tuple [r, g, b] for the given scientific colormap
 */
export function mapNormalizedToRgb(t: number, colormap: ColormapName = 'viridis'): [number, number, number] {
  const stops = COLORMAP_STOPS[colormap] ?? COLORMAP_STOPS.viridis;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const c0 = stops[idx];
  const c1 = stops[idx + 1];
  return [
    Math.round(c0[0] + (c1[0] - c0[0]) * frac),
    Math.round(c0[1] + (c1[1] - c0[1]) * frac),
    Math.round(c0[2] + (c1[2] - c0[2]) * frac),
  ];
}

/**
 * Compute a real-time STFT frame from a live microphone time-domain PCM slice
 * with configurable Hanning / Blackman-Harris windowing, zero-padding factor, dB gain, and max frequency up to 20 kHz.
 */
export function computeMicrophoneSpectrogramFrame(params: {
  timestampSec: number;
  pcmSamples: ArrayLike<number>;
  sampleRate: number;
  fftSize?: number;
  maxFreqHz?: number;
  gainDb?: number;
  windowType?: SpectrogramWindowType;
  zeroPaddingFactor?: number;
  highpassCutoffHz?: number;
  preFilteredHighpass?: boolean;
}): SpectrogramFrameResult {
  const sampleRate = Math.max(1000, params.sampleRate);
  const windowLength = params.fftSize ?? 512;
  const maxFreqHz = Math.min(params.maxFreqHz ?? 20000, sampleRate / 2);
  const gainDb = params.gainDb ?? 0;
  const windowType: SpectrogramWindowType = params.windowType ?? 'hanning';
  const zeroPaddingFactor = Math.max(1, Math.min(8, params.zeroPaddingFactor ?? 1));
  const highpassCutoffHz = params.highpassCutoffHz ?? DEFAULT_HIGHPASS_CUTOFF_HZ;

  const rawSlice = new Float64Array(windowLength);
  const srcLen = params.pcmSamples.length;
  for (let i = 0; i < windowLength; i++) {
    rawSlice[i] = i < srcLen ? params.pcmSamples[i] : 0;
  }

  const slice = highpassCutoffHz > 0 && !params.preFilteredHighpass ? highpassFilter(rawSlice, highpassCutoffHz, sampleRate) : rawSlice;

  const fft = computeFFT(slice, sampleRate, windowType, zeroPaddingFactor);

  // Count bins <= maxFreqHz without intermediate object array allocation
  let binCount = 0;
  for (let i = 0; i < fft.bins.length; i++) {
    if (fft.bins[i].freq <= maxFreqHz) {
      binCount++;
    } else {
      break;
    }
  }

  const frequencies = new Float64Array(binCount);
  const powerDbBins = new Float64Array(binCount);

  let peakFreqHz = 0;
  let peakPowerDb = -120;

  for (let i = 0; i < binCount; i++) {
    const bin = fft.bins[i];
    frequencies[i] = bin.freq;
    if (highpassCutoffHz > 0 && bin.freq < highpassCutoffHz) {
      powerDbBins[i] = -120;
      continue;
    }
    const gainedDb = bin.powerDb + gainDb;
    powerDbBins[i] = gainedDb;
    if (i > 0 && bin.magnitude > 1e-9 && gainedDb > peakPowerDb) {
      peakPowerDb = gainedDb;
      peakFreqHz = bin.freq;
    }
  }

  const melPowerDbBins = resampleSpectrumToMelBins(frequencies, powerDbBins, DEFAULT_MEL_BINS, maxFreqHz);

  return {
    timestampSec: params.timestampSec,
    sampleRate,
    windowLength,
    fftSize: fft.fftSize,
    zeroPaddingFactor,
    windowType,
    gainDb,
    maxFreqHz,
    frequencies,
    powerDbBins,
    melPowerDbBins,
    timeDomainSlice: slice,
    peakFreqHz: Number(peakFreqHz.toFixed(1)),
    peakPowerDb: Number(peakPowerDb.toFixed(1)),
    rms: Number(stdlib.stats.rms(slice).toFixed(4)),
  };
}

export interface BufferSpectrogramMatrixResult {
  columns: Float64Array[];
  melColumns: Float64Array[];
  columnTimesSec: Float64Array;
  frequencies: Float64Array;
  averagePowerDbBins: Float64Array;
  melAveragePowerDbBins: Float64Array;
  peakFreqHz: number;
  peakPowerDb: number;
  rms: number;
  durationSec: number;
  sampleRate: number;
  windowLength: number;
  fftSize: number;
  zeroPaddingFactor: number;
  windowType: SpectrogramWindowType;
  gainDb: number;
  maxFreqHz: number;
}

/**
 * Compute a full 2D STFT spectrogram matrix across an entire captured microphone PCM buffer.
 * Uses uniform 75%-overlapping STFT windows (hop <= windowLength / 4) across the unmodified
 * PCM waveform and max-pools overlapping hops into each display column.
 */
export function computeBufferSpectrogramMatrix(params: {
  pcmSamples: ArrayLike<number>;
  sampleRate: number;
  numColumns?: number;
  fftSize?: number;
  maxFreqHz?: number;
  gainDb?: number;
  windowType?: SpectrogramWindowType;
  zeroPaddingFactor?: number;
  highpassCutoffHz?: number;
}): BufferSpectrogramMatrixResult {
  const sampleRate = Math.max(1000, params.sampleRate);
  const highpassCutoffHz = params.highpassCutoffHz ?? DEFAULT_HIGHPASS_CUTOFF_HZ;
  const activePcm = highpassCutoffHz > 0 ? highpassFilter(params.pcmSamples, highpassCutoffHz, sampleRate) : params.pcmSamples;
  const totalSamples = activePcm.length;
  const requestedFftSize = params.fftSize ?? 512;
  const numColumns = Math.max(8, Math.min(1024, params.numColumns ?? 620));
  const maxFreqHz = Math.min(params.maxFreqHz ?? 20000, sampleRate / 2);
  const gainDb = params.gainDb ?? 0;
  const windowType: SpectrogramWindowType = params.windowType ?? 'hanning';
  const userZeroPad = Math.max(1, Math.min(8, params.zeroPaddingFactor ?? 1));

  // Choose an STFT window length that slides across the buffer even for short snapshots
  let windowLength = requestedFftSize;
  if (totalSamples > 0 && totalSamples <= requestedFftSize) {
    windowLength = Math.max(64, 1 << Math.floor(Math.log2(Math.max(64, totalSamples >> 1))));
  }

  const halfWindow = windowLength >> 1;
  const maxStart = Math.max(0, totalSamples - windowLength);
  // 75% overlap (hop = windowLength / 4) ensures < 0.6 dB scallop loss for Blackman-Harris & Hanning windows
  const maxHop = Math.max(64, windowLength >> 2);

  const columns: Float64Array[] = [];
  const melColumns: Float64Array[] = [];
  const columnTimesSec = new Float64Array(numColumns);
  let frequencies: Float64Array = new Float64Array(0);
  let averagePowerDbBins: Float64Array = new Float64Array(0);
  let melAveragePowerDbBins: Float64Array = new Float64Array(DEFAULT_MEL_BINS);

  let globalPeakFreqHz = 0;
  let globalPeakPowerDb = -120;
  let effectiveFftSize = windowLength * userZeroPad;

  const sliceBuf = new Float64Array(windowLength);

  for (let c = 0; c < numColumns; c++) {
    const colStart = Math.floor((c * totalSamples) / numColumns);
    const colEnd = Math.max(colStart + 1, Math.min(totalSamples, Math.floor(((c + 1) * totalSamples) / numColumns)));
    const colSpan = colEnd - colStart;
    const colMid = Math.floor((colStart + colEnd) * 0.5);

    const timestampSec = Math.min(totalSamples, colMid) / sampleRate;
    columnTimesSec[c] = Number(timestampSec.toFixed(4));

    // Step uniformly across [colStart, colEnd) at maxHop so 100% of the buffer is covered with >=75% overlap
    const numHopsInCol = Math.max(1, Math.min(8, Math.ceil(colSpan / maxHop)));
    let pooledPowerDb: Float64Array | null = null;
    let pooledMelDb: Float64Array | null = null;

    for (let h = 0; h < numHopsInCol; h++) {
      const centerPos = numHopsInCol === 1 ? colMid : Math.floor(colStart + ((h + 0.5) * colSpan) / numHopsInCol);
      const startIdx = Math.max(0, Math.min(maxStart, centerPos - halfWindow));

      for (let i = 0; i < windowLength; i++) {
        const sampleIdx = startIdx + i;
        sliceBuf[i] = sampleIdx < totalSamples ? activePcm[sampleIdx] : 0;
      }

      const frame = computeMicrophoneSpectrogramFrame({
        timestampSec,
        pcmSamples: sliceBuf,
        sampleRate,
        fftSize: windowLength,
        maxFreqHz,
        gainDb,
        windowType,
        zeroPaddingFactor: userZeroPad,
        highpassCutoffHz,
        preFilteredHighpass: true,
      });

      effectiveFftSize = frame.fftSize;
      if (c === 0 && h === 0) {
        frequencies = frame.frequencies;
        averagePowerDbBins = new Float64Array(frame.powerDbBins.length);
        melAveragePowerDbBins = new Float64Array(frame.melPowerDbBins.length);
      }

      if (!pooledPowerDb || !pooledMelDb) {
        pooledPowerDb = frame.powerDbBins;
        pooledMelDb = frame.melPowerDbBins;
      } else {
        for (let b = 0; b < pooledPowerDb.length; b++) {
          if (frame.powerDbBins[b] > pooledPowerDb[b]) {
            pooledPowerDb[b] = frame.powerDbBins[b];
          }
        }
        for (let m = 0; m < pooledMelDb.length; m++) {
          if (frame.melPowerDbBins[m] > pooledMelDb[m]) {
            pooledMelDb[m] = frame.melPowerDbBins[m];
          }
        }
      }

      if (frame.peakPowerDb > globalPeakPowerDb && frame.peakFreqHz > 0) {
        globalPeakPowerDb = frame.peakPowerDb;
        globalPeakFreqHz = frame.peakFreqHz;
      }
    }

    const finalPowerDb = pooledPowerDb!;
    const finalMelDb = pooledMelDb!;
    columns.push(finalPowerDb);
    melColumns.push(finalMelDb);

    for (let b = 0; b < finalPowerDb.length; b++) {
      averagePowerDbBins[b] += finalPowerDb[b] / numColumns;
    }
    for (let m = 0; m < finalMelDb.length; m++) {
      melAveragePowerDbBins[m] += finalMelDb[m] / numColumns;
    }
  }

  const durationSec = Number((Math.max(1, totalSamples) / sampleRate).toFixed(3));
  const bufferRms = Number(stdlib.stats.rms(activePcm).toFixed(4));

  return {
    columns,
    melColumns,
    columnTimesSec,
    frequencies,
    averagePowerDbBins,
    melAveragePowerDbBins,
    peakFreqHz: Number(globalPeakFreqHz.toFixed(1)),
    peakPowerDb: Number(globalPeakPowerDb.toFixed(1)),
    rms: bufferRms,
    durationSec,
    sampleRate,
    windowLength,
    fftSize: effectiveFftSize,
    zeroPaddingFactor: userZeroPad,
    windowType,
    gainDb,
    maxFreqHz,
  };
}

export type SpectrogramScrollSpeed = 1 | 2 | 4 | 6 | 8;

/**
 * Compute historical time offset (in seconds) for a cursor x-coordinate on the live scrolling waterfall
 * given the waterfall width in pixels, scroll speed in pixels per frame, and frame interval in seconds.
 */
export function computeWaterfallTimeOffsetSec(
  xPx: number,
  waterfallWidthPx: number,
  scrollSpeedPx: number,
  frameIntervalSec = 0.032,
): number {
  if (xPx >= waterfallWidthPx || waterfallWidthPx <= 0) return 0;
  const clampedX = Math.max(0, xPx);
  const step = Math.max(1, scrollSpeedPx);
  const framesAgo = (waterfallWidthPx - clampedX) / step;
  return Number((framesAgo * frameIntervalSec).toFixed(2));
}
