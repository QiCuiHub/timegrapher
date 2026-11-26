import React from 'react';
import { Sparkles } from 'lucide-react';
import { SoftSpectralWhiteningResult } from '../lib/dsp_pipeline/main';

interface SoftSpectralWhiteningPanelProps {
  fMinHz: number;
  fMaxHz: number;
  whiteningGamma: number;
  stage1Result: SoftSpectralWhiteningResult;
  onChangePassband: (fMinHz: number, fMaxHz: number) => void;
  onChangeWhiteningGamma: (gamma: number) => void;
}

const PASSBAND_PRESETS: { label: string; fMin: number; fMax: number }[] = [
  { label: '4.0 – 16.0 kHz (Default · Speech/HVAC Reject)', fMin: 4000, fMax: 16000 },
  { label: '3.0 – 18.0 kHz (Standard Horological)', fMin: 3000, fMax: 18000 },
  { label: '2.5 – 18.0 kHz (Wide HPF > 2.5 kHz)', fMin: 2500, fMax: 18000 },
];

const GAMMA_PRESETS: { label: string; value: number }[] = [
  { label: 'γ = 1.2 (Ultra-Faint Ticks < -15 dB)', value: 1.2 },
  { label: 'γ = 1.5 (High Sensitivity)', value: 1.5 },
  { label: 'γ = 2.0 (Moderate Floor)', value: 2.0 },
  { label: 'γ = 2.5 (Conservative Floor)', value: 2.5 },
  { label: 'γ = 3.0 (Default · Stationary Hiss Gate)', value: 3.0 },
];

export const SoftSpectralWhiteningPanel: React.FC<SoftSpectralWhiteningPanelProps> = ({
  fMinHz,
  fMaxHz,
  whiteningGamma,
  stage1Result,
  onChangePassband,
  onChangeWhiteningGamma,
}) => {
  return (
    <section
      aria-label="Stage 1 Soft Spectral Whitening Module"
      className="bg-white border border-slate-300 rounded-sm shadow-xs overflow-hidden"
    >
      <div className="bg-slate-100 px-3.5 py-2 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <Sparkles className="w-4 h-4 text-emerald-700" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-800">
              Stage 1: Short-Window STFT &amp; Soft Spectral Whitening
            </h2>
          </div>

          <div className="hidden sm:flex items-center gap-2 text-[11px] font-mono text-slate-600 border-l border-slate-300 pl-2.5">
            <span>
              STFT: <strong className="text-slate-900">{stage1Result.windowDurationMs.toFixed(1)} ms Hann</strong> (N={stage1Result.fftSize}
              , hop={stage1Result.hopSize})
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {(stage1Result.fMinHz / 1000).toFixed(1)}–{(stage1Result.fMaxHz / 1000).toFixed(1)} kHz ({stage1Result.activePassbandBins}{' '}
              bins)
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center bg-white border border-slate-300 rounded-xs px-1.5 py-0.5 text-[11px]">
            <span className="text-slate-500 mr-1.5 font-medium">Passband</span>
            <select
              aria-label="Stage 1 Active Passband"
              value={`${fMinHz}-${fMaxHz}`}
              onChange={(e) => {
                const [minStr, maxStr] = e.target.value.split('-');
                onChangePassband(Number(minStr), Number(maxStr));
              }}
              className="font-mono text-slate-800 bg-transparent focus:outline-none cursor-pointer pr-1"
            >
              {PASSBAND_PRESETS.map((p) => (
                <option key={`${p.fMin}-${p.fMax}`} value={`${p.fMin}-${p.fMax}`}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center bg-white border border-slate-300 rounded-xs px-1.5 py-0.5 text-[11px]">
            <span className="text-slate-500 mr-1.5 font-medium">Regularization (γ)</span>
            <select
              aria-label="Soft Spectral Whitening Gamma"
              value={whiteningGamma}
              onChange={(e) => onChangeWhiteningGamma(Number(e.target.value))}
              className="font-mono text-slate-800 bg-transparent focus:outline-none cursor-pointer pr-1"
            >
              {GAMMA_PRESETS.map((g) => (
                <option key={g.value} value={g.value}>
                  {g.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>
    </section>
  );
};
