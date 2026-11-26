import {
  stdlib,
  computeFFT,
  highpassFilter250Hz,
  DEFAULT_HIGHPASS_CUTOFF_HZ,
  SignalDataPoint,
  SpectrumBin,
  SignalSummary,
} from './stdlibRuntime';
import type { StampedBufferClock } from './dsp_pipeline/types';

export interface ActiveSignalBuffer {
  id: string;
  label: string;
  source: 'recordrtc-mic' | 'mic-spectrogram-snapshot' | 'mic-standby';
  sampleRate: number;
  durationSec: number;
  rawSamples: Float64Array;
  rawSampleRate: number;
  rawDurationSec: number;
  recordedAt: string;
  samples: Float64Array;
  points: SignalDataPoint[];
  spectrum: SpectrumBin[];
  stats: SignalSummary;
  dominantFreqHz: number;
  dominantPowerDb: number;
  deviceLabel?: string;
  stampedClock?: StampedBufferClock;
  blobUrl?: string;
  mimeType?: string;
  byteLength?: number;
}

export const WAV_EXPORT_SAMPLE_RATE = 48000;

/**
 * Resample a 1D PCM array from `fromRate` to `toRate` using linear interpolation
 */
export function resamplePcmLinear(samples: ArrayLike<number>, fromRate: number, toRate = WAV_EXPORT_SAMPLE_RATE): Float64Array {
  const srcLen = samples.length;
  if (srcLen === 0) return new Float64Array(0);
  const validFrom = Math.max(1000, Math.round(fromRate));
  const validTo = Math.max(1000, Math.round(toRate));
  if (validFrom === validTo) {
    return Float64Array.from(samples);
  }

  const targetLen = Math.max(1, Math.round((srcLen * validTo) / validFrom));
  const out = new Float64Array(targetLen);
  if (targetLen === 1 || srcLen === 1) {
    out[0] = samples[0];
    return out;
  }

  const scale = validFrom / validTo;
  for (let i = 0; i < targetLen; i++) {
    const pos = i * scale;
    const idx = Math.min(srcLen - 1, Math.floor(pos));
    const frac = pos - idx;
    const s0 = samples[idx];
    const s1 = idx + 1 < srcLen ? samples[idx + 1] : s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

/**
 * Encode a 1D PCM signal (-1.0 to +1.0) into a standard 44-byte RIFF/WAVE 16-bit mono PCM ArrayBuffer
 */
export function encodePcmToWavArrayBuffer(samples: ArrayLike<number>, sampleRate = WAV_EXPORT_SAMPLE_RATE): ArrayBuffer {
  const numSamples = samples.length;
  const sr = Math.max(1000, Math.floor(sampleRate));
  const dataByteLength = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, 1, true); // Mono = 1 channel
  view.setUint32(24, sr, true); // Sample rate
  view.setUint32(28, sr * 2, true); // Byte rate (sr * channels * bytesPerSample)
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample = 16
  writeAscii(36, 'data');
  view.setUint32(40, dataByteLength, true);

  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] || 0));
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(44 + i * 2, int16, true);
  }

  return buffer;
}

/**
 * Build an ActiveSignalBuffer from raw PCM samples captured via Microphone / RecordRTC
 */
export function createSignalBufferFromPCM(
  pcmSamples: ArrayLike<number>,
  sampleRate: number,
  options: {
    label: string;
    source: ActiveSignalBuffer['source'];
    deviceLabel?: string;
    stampedClock?: StampedBufferClock;
    blobUrl?: string;
    mimeType?: string;
    byteLength?: number;
  },
): ActiveSignalBuffer {
  const rawSampleRate = Math.max(1000, Math.round(sampleRate));
  const rawLen = Math.max(1, pcmSamples.length);
  const unfilteredRaw = new Float64Array(rawLen);
  for (let i = 0; i < pcmSamples.length; i++) {
    unfilteredRaw[i] = pcmSamples[i];
  }
  // Filter out all frequencies below 250 Hz (DC, 46.9 Hz / 60 Hz / 93.8 Hz hum & handling rumble)
  const rawSamples = highpassFilter250Hz(unfilteredRaw, rawSampleRate);
  const rawDurationSec = Number((rawLen / rawSampleRate).toFixed(3));

  const maxPoints = Math.min(rawLen, 1024);
  const stride = Math.max(1, Math.floor(rawLen / maxPoints));
  const downsampled = new Float64Array(maxPoints);
  for (let i = 0; i < maxPoints; i++) {
    const bucketStart = Math.min(i * stride, rawLen - 1);
    const bucketEnd = Math.min(rawLen, bucketStart + stride);
    let peakVal = rawSamples[bucketStart];
    let peakAbs = Math.abs(peakVal);
    for (let k = bucketStart + 1; k < bucketEnd; k++) {
      const v = rawSamples[k];
      const a = Math.abs(v);
      if (a > peakAbs) {
        peakAbs = a;
        peakVal = v;
      }
    }
    downsampled[i] = peakVal;
  }
  const effectiveSampleRate = Math.max(256, Math.round(rawSampleRate / stride));
  const durationSec = Number((maxPoints / effectiveSampleRate).toFixed(3));
  const filtered = stdlib.dsp.lowpass(downsampled, effectiveSampleRate * 0.18, effectiveSampleRate);
  const points: SignalDataPoint[] = [];

  for (let i = 0; i < maxPoints; i++) {
    const t = i / effectiveSampleRate;
    points.push({
      index: i,
      t: Number(t.toFixed(5)),
      clean: Number(filtered[i].toFixed(5)),
      noisy: Number(downsampled[i].toFixed(5)),
      filtered: Number(filtered[i].toFixed(5)),
      envelope: Number(Math.abs(downsampled[i]).toFixed(5)),
    });
  }

  const fft = computeFFT(rawSamples.subarray(0, Math.min(rawLen, 2048)), rawSampleRate, true);
  let dominantFreqHz = 0;
  let dominantPowerDb = -120;
  let maxMag = -1;
  for (const bin of fft.bins) {
    if (bin.freq < DEFAULT_HIGHPASS_CUTOFF_HZ) {
      bin.magnitude = 0;
      bin.powerDb = -120;
    } else if (bin.magnitude > 1e-9 && bin.magnitude > maxMag) {
      maxMag = bin.magnitude;
      dominantFreqHz = bin.freq;
      dominantPowerDb = bin.powerDb;
    }
  }
  const stats = stdlib.stats.summary(rawSamples);

  let blobUrl = options.blobUrl;
  let byteLength = options.byteLength;
  if (!blobUrl && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    try {
      const wavSamples48k = resamplePcmLinear(rawSamples, rawSampleRate, WAV_EXPORT_SAMPLE_RATE);
      const wavAb = encodePcmToWavArrayBuffer(wavSamples48k, WAV_EXPORT_SAMPLE_RATE);
      byteLength = wavAb.byteLength;
      const wavBlob = new Blob([wavAb], { type: 'audio/wav' });
      blobUrl = URL.createObjectURL(wavBlob);
    } catch {
      // ignore in non-browser contexts
    }
  }

  return {
    id: `mic-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    label: options.label,
    source: options.source,
    sampleRate: effectiveSampleRate,
    durationSec,
    rawSamples,
    rawSampleRate,
    rawDurationSec,
    recordedAt: new Date().toLocaleTimeString(),
    samples: downsampled,
    points,
    spectrum: fft.bins,
    stats,
    dominantFreqHz: Number(dominantFreqHz.toFixed(1)),
    dominantPowerDb: Number(dominantPowerDb.toFixed(2)),
    deviceLabel: options.deviceLabel,
    stampedClock: options.stampedClock,
    blobUrl,
    mimeType: options.mimeType ?? 'audio/wav',
    byteLength,
  };
}

/**
 * Create an initial standby microphone buffer before the first live microphone capture
 */
export function createInitialMicrophoneBuffer(sampleRate = WAV_EXPORT_SAMPLE_RATE, length = 512): ActiveSignalBuffer {
  const quietSamples = new Float64Array(length);
  return createSignalBufferFromPCM(quietSamples, sampleRate, {
    label: 'Microphone Buffer (Standby — Connect Mic to Capture)',
    source: 'mic-standby',
  });
}

/**
 * Create a pre-recorded 1.25s microphone acoustic calibration capture (voice-band harmonics + chirp)
 * so users can immediately click a captured microphone buffer to inspect its 2D spectrogram and play it back.
 */
export function createSampleCapturedMicBuffer(sampleRate = WAV_EXPORT_SAMPLE_RATE): ActiveSignalBuffer {
  const durationSec = 1.25;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const pcm = new Float64Array(totalSamples);

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    // Smooth attack/release envelope
    const env = Math.sin((Math.PI * i) / totalSamples) * (0.75 + 0.25 * Math.cos(2 * Math.PI * 3.2 * t));
    // Fundamental 520 Hz + 2nd harmonic 1040 Hz + ascending acoustic sweep (800 Hz -> 3600 Hz)
    const f1 = 0.45 * Math.sin(2 * Math.PI * 520 * t);
    const f2 = 0.28 * Math.sin(2 * Math.PI * 1040 * t);
    const sweepPhase = 2 * Math.PI * (800 * t + 0.5 * ((2800 / durationSec) * t * t));
    const fSweep = 0.32 * Math.sin(sweepPhase);
    pcm[i] = env * (f1 + f2 + fSweep);
  }

  // Superimpose 21,600 BPH (6 Hz, T0 = 166.67 ms) high-frequency watch escapement impulses
  // with +8.5 s/day drift and 0.40 ms beat error so the timegrapher module has live ticks out of the box
  const bph = 21600;
  const nominalPeriodSec = 3600 / bph;
  const driftFraction = 8.5 / 86400;
  const beatErrorSec = 0.0004;
  const t0Sec = 0.06;
  const maxBeats = Math.floor((durationSec - t0Sec - 0.03) / nominalPeriodSec);
  for (let k = 0; k <= maxBeats; k++) {
    const nominalTimeSec = t0Sec + k * nominalPeriodSec;
    const parityOffsetSec = k % 2 === 1 ? -beatErrorSec : 0;
    const exactArrivalSec = nominalTimeSec - driftFraction * (k * nominalPeriodSec) + parityOffsetSec;
    const exactSample = exactArrivalSec * sampleRate;
    const centerSample = Math.round(exactSample);
    for (let m = -24; m <= 24; m++) {
      const idx = centerSample + m;
      if (idx >= 0 && idx < totalSamples) {
        const dtSamples = idx - exactSample;
        const envClick = Math.exp(-(dtSamples * dtSamples) / (2 * 5.5 * 5.5));
        const tau = dtSamples / sampleRate;
        pcm[idx] += envClick * (0.065 * Math.cos(2 * Math.PI * 4400 * tau) + 0.075 * Math.cos(2 * Math.PI * 6200 * tau));
      }
    }
  }

  return createSignalBufferFromPCM(pcm, sampleRate, {
    label: 'RecordRTC Mic Capture — Acoustic Harmonic Clip (1.25s)',
    source: 'recordrtc-mic',
  });
}

/**
 * Create a 10.0s horological watch escapement calibration buffer with configurable BPH,
 * drift rate (s/day), beat error (ms), and an injected spurious outlier beat.
 */
export function createWatchCalibrationMicBuffer(
  sampleRate = WAV_EXPORT_SAMPLE_RATE,
  options: {
    bph?: number;
    driftSecPerDay?: number;
    beatErrorMs?: number;
  } = {},
): ActiveSignalBuffer {
  const bph = options.bph && options.bph > 0 ? options.bph : 21600;
  const driftSecPerDay = options.driftSecPerDay ?? 8.5;
  const beatErrorMs = options.beatErrorMs ?? 0.4;
  const pcm = stdlib.dsp.synthesizeWatchTimegrapherPcm({
    sampleRate,
    durationSec: 10.0,
    bph,
    driftSecPerDay,
    beatErrorMs,
    injectOutlierBeatIndex: 5,
    outlierShiftMs: 4.2,
  });

  const sign = driftSecPerDay >= 0 ? '+' : '';
  return createSignalBufferFromPCM(pcm, sampleRate, {
    label: `Watch Escapement Calibration — ${bph.toLocaleString()} BPH (${sign}${driftSecPerDay.toFixed(1)} s/d · ${beatErrorMs.toFixed(2)} ms BE)`,
    source: 'recordrtc-mic',
  });
}

/**
 * Remove a captured microphone buffer from history by ID and return the updated list
 * along with the next active buffer (falling back to a standby buffer if the list becomes empty).
 */
export function deleteBufferFromHistory(
  history: ActiveSignalBuffer[],
  activeBuffer: ActiveSignalBuffer,
  bufferIdToDelete: string,
): {
  nextHistory: ActiveSignalBuffer[];
  nextActive: ActiveSignalBuffer;
} {
  const deleted = history.find((b) => b.id === bufferIdToDelete);
  if (deleted?.blobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(deleted.blobUrl);
    } catch {
      // ignore
    }
  }

  const nextHistory = history.filter((b) => b.id !== bufferIdToDelete);
  if (activeBuffer.id !== bufferIdToDelete) {
    return { nextHistory, nextActive: activeBuffer };
  }

  if (nextHistory.length > 0) {
    return { nextHistory, nextActive: nextHistory[0] };
  }

  return {
    nextHistory: [],
    nextActive: createInitialMicrophoneBuffer(WAV_EXPORT_SAMPLE_RATE, 512),
  };
}
