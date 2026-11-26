import cosPkg from '@stdlib/math-base-special-cos';
import expPkg from '@stdlib/math-base-special-exp';
import sinPkg from '@stdlib/math-base-special-sin';
import uniform from '@stdlib/random-base-uniform';
import { sanitizeWatchBph } from './watchBph';

export interface SyntheticWatchTimegrapherOptions {
  sampleRate?: number;
  durationSec?: number;
  bph?: number;
  driftSecPerDay?: number;
  beatErrorMs?: number;
  injectOutlierBeatIndex?: number;
  outlierShiftMs?: number;
  noiseLevel?: number;
  seed?: number;
}

/**
 * Synthesizes a 1D mechanical watch acoustic PCM signal with known drift rate (s/day),
 * beat error (ms), and optional injected outlier shift using `@stdlib/random-base-uniform`
 * and `@stdlib/math-base-special-*`.
 */
export function synthesizeWatchTimegrapherPcm(options: SyntheticWatchTimegrapherOptions = {}): Float64Array {
  const sampleRate = Math.max(8000, options.sampleRate ?? 48000);
  const durationSec = Math.max(0.5, options.durationSec ?? 3.0);
  const bph = sanitizeWatchBph(options.bph) || 21600;
  const driftSecPerDay = options.driftSecPerDay ?? 8.5;
  const beatErrorMs = options.beatErrorMs ?? 0.4;
  const injectOutlierBeatIndex = options.injectOutlierBeatIndex ?? 5;
  const outlierShiftMs = options.outlierShiftMs ?? 4.2;
  const noiseLevel = options.noiseLevel ?? 0.0025;
  const seed = options.seed ?? 0x2468ace0;

  const totalSamples = Math.floor(sampleRate * durationSec);
  const pcm = new Float64Array(totalSamples);

  const randUniform = uniform.factory({ seed: seed >>> 0 });
  for (let i = 0; i < totalSamples; i++) {
    pcm[i] = noiseLevel * randUniform(-0.5, 0.5);
  }

  const nominalPeriodSec = 3600 / bph;
  const driftFraction = driftSecPerDay / 86400;
  const beatErrorSec = beatErrorMs / 1000;
  const t0Sec = 0.06;
  const maxBeats = Math.floor((durationSec - t0Sec - 0.025) / nominalPeriodSec);

  for (let k = 0; k <= maxBeats; k++) {
    const nominalTimeSec = t0Sec + k * nominalPeriodSec;
    const parityOffsetSec = k % 2 === 1 ? -beatErrorSec : 0;
    const outlierOffsetSec = k === injectOutlierBeatIndex ? -outlierShiftMs / 1000 : 0;

    const exactArrivalSec = nominalTimeSec - driftFraction * (k * nominalPeriodSec) + parityOffsetSec + outlierOffsetSec;

    const exactSample = exactArrivalSec * sampleRate;
    const centerSample = Math.round(exactSample);

    for (let m = -28; m <= 28; m++) {
      const idx = centerSample + m;
      if (idx >= 0 && idx < totalSamples) {
        const dtSamples = idx - exactSample;
        const envClick = expPkg(-(dtSamples * dtSamples) / (2 * 5.2 * 5.2));
        const tau = dtSamples / sampleRate;
        pcm[idx] +=
          envClick *
          (0.18 * cosPkg(2 * Math.PI * 4400 * tau) + 0.22 * cosPkg(2 * Math.PI * 6200 * tau) + 0.12 * sinPkg(2 * Math.PI * 7800 * tau));
      }
    }
  }

  return pcm;
}

export interface EscapementSubClick {
  /** Sub-event offset relative to beat unlocking onset (ms; e.g., 0 = unlock, +2.5 = impulse, +7.5 = drop) */
  offsetMs: number;
  /** Peak relative amplitude of this sub-click */
  amp: number;
  /** Optional modal carrier frequencies (Hz); defaults to 6 broadband horological modes across 4.6-15.2 kHz */
  modesHz?: ReadonlyArray<number>;
  /** Exponential decay time constant (ms; defaults to 0.28 ms) */
  decayMs?: number;
}

export interface SyntheticAsymmetricWatchOptions {
  sampleRate?: number;
  durationSec?: number;
  bph?: number;
  driftSecPerDay?: number;
  /** Unsigned beat error magnitude (ms); shifts odd beats by -beatErrorMs unless oddOffsetMs is provided */
  beatErrorMs?: number;
  /** Explicit signed odd-beat offset relative to even + T_beat (ms) */
  oddOffsetMs?: number;
  evenClicks: ReadonlyArray<EscapementSubClick>;
  oddClicks: ReadonlyArray<EscapementSubClick>;
  whiteNoiseAmp?: number;
  coloredNoiseAmp?: number;
  /** Optional periodic interference comb frequency (e.g., 48 or 60 Hz) and amplitude */
  combFreqHz?: number;
  combAmp?: number;
  /** Optional active time segments [[startSec, endSec, phaseShiftMs?], ...] for dropout/jump tests */
  segments?: ReadonlyArray<readonly [number, number, number?]>;
  seed?: number;
}

const DEFAULT_ESCAPEMENT_MODES_HZ = [4600, 6100, 7900, 10300, 13100, 15200] as const;

/**
 * Synthesizes realistic multi-click mechanical watch PCM with configurable per-parity
 * unlocking, impulse, and drop sub-impulses, colored/HVAC room noise, periodic comb
 * interference, and optional multi-segment dropouts/phase jumps.
 */
export function synthesizeAsymmetricEscapementPcm(options: SyntheticAsymmetricWatchOptions): Float64Array {
  const sampleRate = Math.max(8000, options.sampleRate ?? 48000);
  const durationSec = Math.max(0.5, options.durationSec ?? 8.0);
  const bph = sanitizeWatchBph(options.bph) || 21600;
  const driftSecPerDay = options.driftSecPerDay ?? 8.5;
  const oddOffsetSec = (options.oddOffsetMs ?? -(options.beatErrorMs ?? 0)) / 1000;
  const whiteNoiseAmp = options.whiteNoiseAmp ?? 0.005;
  const coloredNoiseAmp = options.coloredNoiseAmp ?? 0.006;
  const combFreqHz = options.combFreqHz ?? 60;
  const combAmp = options.combAmp ?? 0;
  const seed = (options.seed ?? 0x13579bdf) >>> 0;

  const totalSamples = Math.floor(sampleRate * durationSec);
  const pcm = new Float64Array(totalSamples);
  const randUniform = uniform.factory({ seed });

  let lpState = 0;
  const combPeriodSamples = combFreqHz > 0 ? Math.max(1, Math.round(sampleRate / combFreqHz)) : 0;
  const combOffsetSamples = Math.round(0.0066 * sampleRate);

  for (let i = 0; i < totalSamples; i++) {
    const r = randUniform(-0.5, 0.5);
    lpState = 0.88 * lpState + 0.12 * r;
    const t = i / sampleRate;
    let v =
      whiteNoiseAmp * r +
      (coloredNoiseAmp > 0
        ? coloredNoiseAmp *
          (2.0 * lpState +
            0.6 * sinPkg(2 * Math.PI * 4730 * t) +
            0.45 * sinPkg(2 * Math.PI * 7180 * t + 0.7) +
            0.3 * sinPkg(2 * Math.PI * 9830 * t + 1.9))
        : 0);

    if (combAmp > 0 && combPeriodSamples > 0) {
      const ph = (i + combOffsetSamples) % combPeriodSamples;
      if (ph < 36) {
        v +=
          combAmp *
          expPkg(-ph / 9) *
          (sinPkg((2 * Math.PI * 5800 * i) / sampleRate) + 0.65 * sinPkg((2 * Math.PI * 8600 * i) / sampleRate));
      }
    }
    pcm[i] = v;
  }

  const nominalBeatSec = 3600 / bph;
  const actualBeatSec = nominalBeatSec * (1 - driftSecPerDay / 86400);
  const activeSegments = options.segments ?? [[0, durationSec, 0]];

  for (const [segStartSec, segEndSec, segShiftMs = 0] of activeSegments) {
    const shiftSec = segShiftMs / 1000;
    const minSample = Math.max(0, Math.floor(segStartSec * sampleRate));
    const maxSample = Math.min(totalSamples, Math.floor(segEndSec * sampleRate));

    for (let k = 0; ; k++) {
      const parityShiftSec = k % 2 === 1 ? oddOffsetSec : 0;
      const tBeatSec = 0.08 + k * actualBeatSec + parityShiftSec + shiftSec;
      if (tBeatSec > durationSec - 0.025) break;
      if (tBeatSec < segStartSec + 0.015 || tBeatSec > segEndSec - 0.02) continue;

      const clicks = k % 2 === 0 ? options.evenClicks : options.oddClicks;
      for (const clk of clicks) {
        const modes = clk.modesHz && clk.modesHz.length > 0 ? clk.modesHz : DEFAULT_ESCAPEMENT_MODES_HZ;
        const decaySec = Math.max(0.00008, (clk.decayMs ?? 0.28) / 1000);
        const spanSamples = Math.min(Math.floor(sampleRate * decaySec * 8), 2400);
        const exactStart = (tBeatSec + clk.offsetMs / 1000) * sampleRate;
        const iStart = Math.ceil(exactStart);
        const invModes = 1 / Math.sqrt(modes.length);

        for (let j = 0; j < spanSamples; j++) {
          const idx = iStart + j;
          if (idx < minSample || idx >= maxSample) continue;
          const dt = (idx - exactStart) / sampleRate;
          const attack = 1 - expPkg(-dt / 0.00005);
          let carrier = 0;
          for (let m = 0; m < modes.length; m++) {
            carrier += sinPkg(2 * Math.PI * modes[m] * dt + m * 0.41);
          }
          pcm[idx] += clk.amp * invModes * attack * expPkg(-dt / decaySec) * carrier;
        }
      }
    }
  }

  return pcm;
}
