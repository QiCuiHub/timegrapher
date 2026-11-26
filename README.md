# SignalBook — Acoustic Watch Timegrapher Workbench

A browser-based acoustic mechanical watch timegrapher and Digital Signal Processing (DSP) workbench built with React 19, TypeScript, Vite 8, Tailwind CSS v4, `@stdlib`, `fft.js`, `kalman-filter`, `ml-*`, `RecordRTC`, and `d3`.

SignalBook captures uncompressed 48 kHz 16-bit PCM microphone audio without browser voice-processing distortion and streams it through a **two-module architecture** — a source-blind streaming DSP engine (`src/lib/dsp_pipeline/`, Stages 0, 1, 2, and 4) paired with a frontend collation, regression, and telemetry module (`src/lib/frontend/`, Stage 5) — to measure **Watch Drift Rate** ($\pm\text{s/day}$, $\pm\text{ppm}$), **Beat Error** ($\text{ms}$), **Inlier Jitter RMS**, **95% Confidence Interval**, and **Kalman/PLL Lock Telemetry**.

---

## Application Views

SignalBook provides two client-side routes orchestrated by [`src/App.tsx`](src/App.tsx):

### 1. Live Timegrapher Console (`/` — [`src/pages/TimegrapherPage.tsx`](src/pages/TimegrapherPage.tsx))
A focused dark-mode horological instrument console for live microphone measurement:
- **Primary Instrument Controls**: Watch beat rate (BPH) selector (`18,000`, `19,800`, `21,600`, `25,200`, `28,800`, `36,000`), Start/Pause/Resume capture, Reset session, and connected microphone readout.
- **Horological Metrics Bar** ([`src/components/timegrapher/HorologicalMetricsBar.tsx`](src/components/timegrapher/HorologicalMetricsBar.tsx)):
  - Displays live PLL lock status (`STANDBY`, `PAUSED`, `SEARCHING`, `LOCKED`), lock duration, and matched-filter correlation.
  - Displays Stage 0 hardware sample-clock calibration status, applied drift bias ($\text{s/day}$), and a one-click `auto`/`bypass` toggle.
  - Reports **Beat Rate** ($\pm\text{s/day}$ with 95% confidence interval) and **Beat Error** ($\text{ms}$) over a selectable **Metric Window** (`10s`, `30s`, `60s`, `120s`, or `Last Lock`) strictly decoupled from the waterfall's visual sweep width.
- **Compact Live Spectrogram** ([`src/components/timegrapher/CompactSpectrogram.tsx`](src/components/timegrapher/CompactSpectrogram.tsx)):
  - Real-time scrolling Mel-scale spectrogram focused on the `4–16 kHz` escapement passband (`96` display Mel bins, `FFT 512`, `2×` zero-padding, `2.5 kHz` HPF) with an interactive frequency/time hover probe.
- **Hardware-Style Timegrapher Waterfall** ([`src/components/timegrapher/TimegrapherWaterfall.tsx`](src/components/timegrapher/TimegrapherWaterfall.tsx)):
  - Stationary left-to-right sweep-and-overwrite trace modeled after hardware timegraphers (Weishi 1900 / Witschi Chronoscope), stamping `0×` unfolded single-cycle detections underneath (`indigo` Tick / `fuchsia` Tock) and `1×` folded block detections on top (`teal` Tick / `amber` Tock).
  - Independent **Visual Sweep Window** selector (`10s`, `30s`, `60s`, `120s`) with a proportional vertical span of $\pm 0.5 \times W\text{ ms}$ (`±5 ms` to `±60 ms`, keeping trace angle invariant across window widths) and seamless vertical modulo wrap.

### 2. DSP Debug Workbench (`/debug` — [`src/pages/DebugWorkbench.tsx`](src/pages/DebugWorkbench.tsx))
A full engineering console exposing every pipeline stage, recorded buffer management, and live tuning controls:
- **Dual Source Modes (`buffer` / `live-running` / `live-frozen`)**: Streams live microphone audio directly or replays recorded / synthetic calibration buffers through the exact same `TimegrapherStreamProcessor` streaming engine, with a configurable rolling live horizon (`15s`, `30s`, `60s`, `120s`, or `Full Session`).
- **Signal Acquisition, History & Playback** ([`src/components/SignalAcquisitionPanel.tsx`](src/components/SignalAcquisitionPanel.tsx), [`src/lib/recordRtcBridge.ts`](src/lib/recordRtcBridge.ts), [`src/lib/audioPlayback.ts`](src/lib/audioPlayback.ts), [`src/lib/notebookEngine.ts`](src/lib/notebookEngine.ts)):
  - Captures raw 48 kHz microphone PCM with WebRTC `echoCancellation`, `noiseSuppression`, and `autoGainControl` explicitly disabled so $1\text{–}3\text{ ms}$ escapement clicks stay intact.
  - Uses an inline `AudioWorkletNode` (`WatchPcmCaptureProcessor`) on the audio rendering thread for zero-drop live PCM streaming and recording, with `RecordRTC` (`StereoAudioRecorder`) WAV parsing fallback.
  - Manages multi-take buffer history, `250 Hz` zero-phase Butterworth HPF conditioning (`highpassFilter250Hz`) for stored buffer inspection/export, 48 kHz 16-bit mono RIFF/WAVE downloads (`encodePcmToWavArrayBuffer`), Web Audio playback with synchronized playhead progress (`BufferAudioPlayer`), and deterministic synthetic watch calibration clips ([`src/lib/syntheticWatchPcm.ts`](src/lib/syntheticWatchPcm.ts)).
- **Interactive Mel-Scale STFT Spectrogram** ([`src/lib/spectrogramEngine.ts`](src/lib/spectrogramEngine.ts), [`src/components/RealtimeSpectrogramPanel.tsx`](src/components/RealtimeSpectrogramPanel.tsx)):
  - Renders live and captured-buffer 2D STFT spectrograms across 128 perceptual Mel bins (`0–20 kHz`, Viridis colormap) with $\ge 75\%$ overlapped peak-pooled columns (preventing dropped clicks on long recordings), spectral profile plot, interactive crosshair probe, selectable `Hanning`/`Blackman-Harris` windows, FFT size (default `512`), zero-padding (`2×`), dynamic range (`85 dB`), gain, high-pass cutoff (`2,500 Hz`), playback scrubbing, and frame snapshot capture.
- **Per-Stage Diagnostic Panels**: Dedicated interactive visualizers for Stage 0 (`SampleClockCalibrationPanel`), Stage 1 (`SoftSpectralWhiteningPanel`), Stage 2 (`SubEpochFoldingPanel`), Stage 4 Micro Onset (`MicroOnsetFoldPanel`), and Stage 4/5 Lock Timeline & OLS Regression (`WatchTimegrapherRegressionPanel`).

---

## Two-Module DSP & Frontend Architecture

The system cleanly separates **source-blind real-time DSP** (`src/lib/dsp_pipeline/`) from **frontend collation, wall-clock scaling, Stage 5 regression, and telemetry** (`src/lib/frontend/`):

```text
Raw PCM Chunks (Live AudioWorklet Mic or Recorded Clip via pushPcm + flush)
  │
  ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  src/lib/dsp_pipeline/ — Source-Blind Streaming DSP Engine                   │
│  Orchestrator: TimegrapherStreamProcessor (streamPipeline.ts)                │
│                                                                              │
│  Stage 1: Causal Streaming STFT & Soft Spectral Whitening (2,000 Hz env)     │
│    │                                                                         │
│    ▼                                                                         │
│  Stage 2: 2×T₀ Sub-Epoch Folding, Comb Cancellation & Forward Radon          │
│    │  ▲                                                                      │
│    │  └── Closed-loop Kalman-aligned 1× block & 3× super-fold queries        │
│    ▼                                                                         │
│  Stage 4: Macro 1× Kalman/PLL Rate + 0× Visual Beats + Micro 3× Onsets       │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     │ PipelineStreamEvent[]
                                     │ (stage1-meta, stage2-fold, stage4-block,
                                     │  stage4-micro, pipeline-reset)
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  src/lib/frontend/ — Collation, Stage 0 Scaling, Stage 5 OLS & Telemetry     │
│                                                                              │
│  Stage 0 Clock Resolution ──▶ PipelineCollator (dynamic wall-clock scaling,  │
│  (stage0ClockCalibration.ts)   rate-invariant Micro 3× shift application,    │
│                                rolling / last-lock horizon projection)       │
│                                     │                                        │
│                                     ▼                                        │
│  Stage 5: Consensus-Gated Parity-Coupled Fixed-Effects OLS Regression        │
│  + LiveTelemetryTracker (lightweight >= 250 Hz peak/RMS ring tracker)        │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     │
                                     ▼
  Drift Rate (±s/day, ±ppm) · Beat Error (ms) · 95% CI · Inlier/Outlier Beats
```

### Streaming Engine (`src/lib/dsp_pipeline/`)

- **Unified Stream Processor** ([`src/lib/dsp_pipeline/streamPipeline.ts`](src/lib/dsp_pipeline/streamPipeline.ts), [`src/lib/dsp_pipeline/main.ts`](src/lib/dsp_pipeline/main.ts)):
  - `TimegrapherStreamProcessor` processes arbitrary PCM chunk sizes identically (producing bit-for-bit identical Stage 2, Stage 4, and Stage 5 outputs for `128`-sample `AudioWorklet` frames vs. single-shot `streamClipThroughPipeline` replay via `pushPcm` + `flush`).
  - Supports mid-stream `updateConfig(...)`: updating Stage 1 passband/`gamma` or Stage 2 comb/bootstrap parameters preserves Kalman lock seamlessly, while changing `bph` emits `pipeline-reset` and re-acquires cleanly.

#### Stage 0 — Sample-Clock Drift Calibration
- **Files**: [`src/lib/dsp_pipeline/stage0ClockCalibration.ts`](src/lib/dsp_pipeline/stage0ClockCalibration.ts), [`src/components/SampleClockCalibrationPanel.tsx`](src/components/SampleClockCalibrationPanel.tsx)
- Synchronously polls `AudioContext.getOutputTimestamp()` (`(contextTime, performanceTime)`) every `250 ms` (up to `2,400` samples / `10 min` rolling window) while a live microphone stream is connected.
- Segments the timestamp stream across tab suspends or audio dropouts exceeding `10 ms` (`segmentContiguousClockPoints`), deduplicates repeated hardware audio-quantum reads, and computes fractional oscillator drift via **within-segment centered fixed-effects OLS** with a physical 1-sample quantization SE floor (`1 / Fs`).
- Stamps captured buffers with an immutable `StampedBufferClock` (`SampleClockCalibrator.stampCurrentClock`) and resolves effective sample rates via `resolveStage0BufferClock` / `resolveBufferSampleClock` (`auto`, `manual`, or `bypass`). Downstream wall-clock scaling is applied dynamically inside `PipelineCollator`, allowing instant mode switching without re-streaming PCM, while residual clock SE propagates in quadrature into Stage 5's 95% confidence interval.

#### Stage 1 — Causal Streaming Short-Window STFT & Soft Spectral Whitening
- **Files**: [`src/lib/dsp_pipeline/stage1SpectralWhitening.ts`](src/lib/dsp_pipeline/stage1SpectralWhitening.ts), [`src/components/SoftSpectralWhiteningPanel.tsx`](src/components/SoftSpectralWhiteningPanel.tsx)
- Implemented as a single-pass causal `StreamingSpectralWhitener` (`2.5 ms` Hann window, `fftSize = 128`, `hopSize = 24` / `0.5 ms` → `2,000 Hz` envelope) across the configurable passband (default `4,000–16,000 Hz`). Ingests raw PCM directly without needing a 250 Hz pre-HPF (`< 250 Hz` hum/rumble is suppressed by `> 70 dB` at `4 kHz`).
- Buffers initial passband complex bins briefly during warm-up ($\le \min(2.5\text{ s},\, \text{bootstrapWindow})$), then causally updates per-bin inverse noise $\sigma_k^{-1}$ every `1.25 s` from a 50%-overlapped `2.5 s` subsampled Rayleigh median ring buffer, zeroing dead upsampled stopband bins (`< 0.01 * refSigma`):
  $$\sigma_k = \frac{\operatorname{median}_m |X(m, k)|}{\sqrt{\ln 2}}$$
- Streams `log1p`-compressed soft-whitened SNR multiplied by adjacent-bin group-delay coherence $|Z(m)| \in [0, 1]$ into a bounded `60 s` sliding buffer (`15 s` compaction step advancing monotonic `baseFrameIndex`, keeping long-run memory `< 1 MB`):
  $$W(m, k) = \frac{X(m, k)}{\sqrt{|X(m, k)|^2 + (\gamma \sigma_k)^2}}, \qquad |Z(m)| = \left|\frac{1}{K - 1} \sum_{k} W(m, k+1)\,W^*(m, k)\right|$$

#### Stage 2 — $2\times T_0$ Sub-Epoch Folding, Comb Cancellation & Forward Radon Acquisition
- **Files**: [`src/lib/dsp_pipeline/stage2SubEpochFolding.ts`](src/lib/dsp_pipeline/stage2SubEpochFolding.ts), [`src/components/SubEpochFoldingPanel.tsx`](src/components/SubEpochFoldingPanel.tsx)
- **Streaming Cycle Folder (`createStage2StreamingFolder` / `foldCycleWindow`)**: Reads Stage 1's `2,000 Hz` sliding envelope via monotonic `baseFrameIndex` coordinates and folds arbitrary Kalman-de-sloped $2\times T_{\text{beat}}$ Tick + Tock cycles using Catmull-Rom cubic interpolation (`sampleCatmullRom`) and outlier-immune median-clipped stacking for `1×` Macro blocks and `3×` Micro super-folds — eliminating wrap-boundary tear across arbitrary cumulative drift.
- **Sub-Period Harmonic Comb Cancellation (`cancelSubPeriodHarmonicComb`)**: Directly folds sub-periods $P_m = 2 T_0 / m$ ($m \in [3, m_{\max}]$, default $m_{\max}$ derived via `deriveCombMaxHarmonic` for `72 Hz` or aggressive `125 Hz`) using an order-statistic filter that excludes Tick and Tock peaks plus adaptive shrinkage to strip 48/50/60/120 Hz framing or mains combs while preserving the 2-beat watch pair.
- **Forward-Only Coarse-to-Fine Radon Velocity Sweep (`executeRadonOnCycleChunk`)**: Searches drift slopes up to $\pm 400\text{ s/day}$ across short `2,000 Hz` bootstrap chunks (default `20` beats = `10` cycles of $2\times T_0$) with pre-sweep comb cancellation, parabolic peak refinement, and extreme-value (look-elsewhere) null rejection — committing immediately on the first passing chunk without peeking or rewinding.
- **Two-Peak Energy Concentration ($C_2$) Picker & Direct Template Slicing (`evaluateTwoPeakConcentration`, `extractTemplatesDirectlyFromStage2Fold`)**: Locates Tick and opposite-Voronoi-half Tock landmarks via sliding corridor energy search and suprathreshold centroids (`minPeakSnrDb = 6.0 dB`, `minTwoPeakConcentration = 0.55`, `maxBeatErrorMs = 10.0 ms`, `peakCorridorMs = 10.0 ms`, `energyNoiseGateSigma = 2.0σ`), and slices normalized unit-$L_2$ Even/Odd templates (`-14 ms` to `+14 ms`) straight from Stage 2's folded profile.

#### Stage 4 — Matched Filter, 3-State Kalman/PLL & Micro Cross-Parity Beat Error
- **Files**: [`src/lib/dsp_pipeline/stage4BeatExtraction.ts`](src/lib/dsp_pipeline/stage4BeatExtraction.ts), [`src/lib/dsp_pipeline/streamPipeline.ts`](src/lib/dsp_pipeline/streamPipeline.ts), [`src/components/MicroOnsetFoldPanel.tsx`](src/components/MicroOnsetFoldPanel.tsx), [`src/components/WatchTimegrapherRegressionPanel.tsx`](src/components/WatchTimegrapherRegressionPanel.tsx)
- **Macro Rate & Lock Tracker (`2,000 Hz`, `1×` blocks)**: Tracks the 3-state vector $[t_{\text{even}},\; T_{\text{beat}},\; b_{\text{parity}}]^\top$ via `kalman-filter` (`createBeatKalmanFilter`), folding each block in closed loop via Stage 2, correlating against frozen zero-mean unit-$L_2$ Even/Odd templates via circular Pearson NCC (`evaluateFoldedCircularNcc`, default `minMatchedFilterNcc = 0.60`), gating innovations inside $\pm 3.5\sigma$, rejecting persistent single-parity zombie lock, and re-acquiring via Radon into a fresh `segmentId` after dropouts or phase jumps.
- **Visual-Only `0×` Unfolded Detections**: Runs lightweight single-cycle circular NCC (`STAGE4_UNFOLDED_MIN_NCC = 0.35`, `±4.5 ms` search radius around Kalman predictions) to emit raw per-tick/tock visual dots without contaminating Stage 5 OLS regression.
- **Micro Cross-Parity Onset Detector (`2,000 Hz`, `3×` super-folds — `pickMicroCrossParityOnsets`)**: Groups up to `3` contiguous locked blocks per `segmentId` (`30` cycles $\approx 10.0\text{ s}$ at 21,600 BPH, skipping noisy `< 50%` trailing partial tails when full passes exist) into Kalman-de-sloped, comb-cancelled super-folds and computes a soft-saturated sub-event presence envelope $P(i) = e(i) / \sqrt{e(i)^2 + s^2}$. Parabolic Tick↔Tock cross-correlation recovers unbiased Beat Error even under reversed unlock/impulse/drop energy or faint/missing unlocking clicks, emitting `stage4-micro` shift packets.

---

### Frontend Collation, Stage 5 Regression & Telemetry (`src/lib/frontend/`)

- **Frontend Data Collation (`PipelineCollator` — [`src/lib/frontend/pipelineCollation.ts`](src/lib/frontend/pipelineCollation.ts))**:
  - Ingests `PipelineStreamEvent[]` packets from `TimegrapherStreamProcessor`, dynamically applies Stage 0 wall-clock scaling ($t_{\text{cal}} = t_{\text{nom}} / (1 + \text{drift}_{\text{ppm}} \times 10^{-6})$), and applies per-`(segmentId, parity)` Micro `3×` onset offsets non-destructively (refining Beat Error smoothly while leaving within-segment Drift Rate mathematically invariant).
  - Supports independent `rolling` (`horizonSec`) and `last-lock` projections (with optional beat-anchored short metric windows), automatic Y-axis phase re-centering, partial Stage 2 tail display guards, and bounded long-session caps (`20,000` macro beats, `20,000` unfolded beats, `240` Micro snapshots).
- **Stage 5 — Consensus-Gated Parity-Coupled OLS Regression ([`src/lib/frontend/stage5LinearRegression.ts`](src/lib/frontend/stage5LinearRegression.ts))**:
  - Fits a within-`(segmentId, parity)` fixed-effects linear drift model (Frisch-Waugh-Lovell) to Stage 4's extracted beat points (`runStage5Regression` / `regressWatchBeatPoints`):
    $$r_k = (\text{nominalTimeSec}_k - \text{arrivalTimeSec}_k) \times 1000 = \hat{\beta}_1 \cdot \text{arrivalTimeSec}_k + c_{\text{seg},\text{parity}} + \epsilon_k$$
  - Runs a deterministic **LMS/MSAC consensus gate** across same-`(segmentId, parity)` pair hypotheses to reject bumps or edge glitches, then fits centered within-`(segmentId, parity)` OLS on inliers with exact Student-$t$ 95% confidence intervals (propagating Stage 0 `clockUncertaintyPpm` in quadrature).
  - Reports **Drift Rate** in $\text{s/day}$ ($\hat{\beta}_1 \times 86.4$) and $\text{ppm}$ ($\hat{\beta}_1 \times 1000$), weighted per-segment **Beat Error** ($|c_{\text{seg,even}} - c_{\text{seg,odd}}|$ in $\text{ms}$), **Inlier Jitter RMS** ($\text{ms}$), **95% CI** ($\pm\text{s/day}$), per-segment fits, and per-beat inlier/outlier classifications.
- **Live Audio Telemetry (`LiveTelemetryTracker` — [`src/lib/frontend/liveTelemetry.ts`](src/lib/frontend/liveTelemetry.ts))**:
  - Lightweight 2,048-sample ring buffer computing `>= 250 Hz` dominant peak frequency/dB, RMS, standard deviation, and elapsed live sample duration at `250 ms` UI cadence without retaining raw audio recordings.

---

## Project Structure

```text
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
└── src/
    ├── main.tsx                                    # React entry point
    ├── index.css                                   # Tailwind CSS v4 & typography styles
    ├── App.tsx                                     # Client router: '/' (Timegrapher) & '/debug' (Debug Workbench)
    ├── pages/
    │   ├── TimegrapherPage.tsx                     # Polished live horological timegrapher console ('/')
    │   └── DebugWorkbench.tsx                      # Full multi-stage DSP debug & buffer workbench ('/debug')
    ├── components/
    │   ├── timegrapher/
    │   │   ├── HorologicalMetricsBar.tsx           # Lock/clock badges, metric window selector, Rate ± CI & Beat Error
    │   │   ├── CompactSpectrogram.tsx              # Live 4–16 kHz Mel-scale scrolling spectrogram + hover probe
    │   │   └── TimegrapherWaterfall.tsx            # Stationary sweep-and-overwrite 0x + 1x hardware-style waterfall
    │   ├── SignalAcquisitionPanel.tsx              # Mic connection, live streaming, RecordRTC WAV capture & history
    │   ├── RealtimeSpectrogramPanel.tsx            # Live & buffer Mel-scale 2D STFT spectrogram + spectral profile
    │   ├── SampleClockCalibrationPanel.tsx         # Stage 0: Sample-clock calibration controls & residual trace
    │   ├── SoftSpectralWhiteningPanel.tsx          # Stage 1: Passband & gamma controls + group-delay coherence plot
    │   ├── SubEpochFoldingPanel.tsx                # Stage 2: 2xT0 folding, comb cancellation, C2 picker & Radon UI
    │   ├── MicroOnsetFoldPanel.tsx                 # Stage 4 Micro: 2 kHz 3x super-fold & cross-parity onset visualizer
    │   └── WatchTimegrapherRegressionPanel.tsx     # Stage 4/5: Beat extraction, lock timeline & OLS regression UI
    ├── lib/
    │   ├── dsp_pipeline/
    │   │   ├── main.ts                             # DSP pipeline public exports & Stage 0 clock resolver helper
    │   │   ├── consts.ts                           # Centralized physical, detection & streaming DSP constants
    │   │   ├── types.ts                            # Stages 0–4 & PipelineStreamEvent interfaces
    │   │   ├── sharedMath.ts                       # Median, MAD, parabolic refinement, Catmull-Rom & consensus math
    │   │   ├── stage0ClockCalibration.ts           # Stage 0: getOutputTimestamp() polling & fixed-effects OLS drift
    │   │   ├── stage1SpectralWhitening.ts          # Stage 1: Causal StreamingSpectralWhitener (STFT soft-PHAT)
    │   │   ├── stage2SubEpochFolding.ts            # Stage 2: Sliding 2xT0 folder, comb cancellation, Radon & templates
    │   │   ├── stage4BeatExtraction.ts             # Stage 4: Circular NCC, 3-state Kalman/PLL & Micro onset primitives
    │   │   └── streamPipeline.ts                   # Source-blind TimegrapherStreamProcessor & streamClipThroughPipeline
    │   ├── frontend/
    │   │   ├── main.ts                             # Frontend module unified exports
    │   │   ├── consts.ts                           # Stage 5, horizon presets & live session retention constants
    │   │   ├── types.ts                            # Stage 5 regression, collation snapshot & telemetry interfaces
    │   │   ├── pipelineCollation.ts                # PipelineCollator (Stage 0 scaling, Micro shifts, horizons)
    │   │   ├── stage5LinearRegression.ts           # Stage 5: Consensus-gated parity-coupled fixed-effects OLS
    │   │   └── liveTelemetry.ts                    # LiveTelemetryTracker (2048-sample >= 250 Hz FFT & RMS ring)
    │   ├── test_signals/
    │   │   ├── high_snr.wav                        # Real watch acoustic fixture (high SNR)
    │   │   └── low_snr.wav                         # Real watch acoustic fixture (low SNR)
    │   ├── tests/
    │   │   ├── sampleClockCalibration.test.ts      # Stage 0 OLS, step rejection, quantization floor & Stage 5 quadrature
    │   │   ├── dspPrimitives.test.ts               # Shared math, Stage 1 streaming whitener, Stage 2 & Stage 4 primitives
    │   │   ├── streamPipeline.test.ts              # Chunk-invariance, 10 asymmetric escapement suites, long-run & WAV fixtures
    │   │   └── frontendCollationAndStage5.test.ts  # Stage 5 OLS, PipelineCollator scaling/horizons & LiveTelemetryTracker
    │   ├── audioPlayback.ts                        # Web Audio API playback & requestAnimationFrame playhead tracker
    │   ├── notebookEngine.ts                       # ActiveSignalBuffer ingestion, resampling & 16-bit WAV encoder
    │   ├── recordRtcBridge.ts                      # AudioWorklet + RecordRTC live mic stream & WAV parser
    │   ├── spectrogramEngine.ts                    # Mel-scale STFT matrix builder, colormaps & peak-pooled columns
    │   ├── stdlibRuntime.ts                        # @stdlib, fft.js & Butterworth high-pass filter helpers
    │   ├── syntheticWatchPcm.ts                    # Synthetic mechanical watch acoustic PCM generator
    │   └── watchBph.ts                             # Watch BPH presets, sanitization & period/rate conversions
    └── types/                                      # Module type declarations for fft.js, kalman-filter, ml-* & recordrtc
```

---

## Getting Started

### Prerequisites
- Node.js (tested on Node 22+) and npm.
- A modern browser with Web Audio API support (and microphone permissions for live capture; `http://localhost:3000` is treated as a secure context for `getUserMedia`).

### Scripts

```bash
# Install dependencies
npm install

# Start the Vite dev server with HMR at http://localhost:3000
#   - Live Timegrapher Console: http://localhost:3000/
#   - DSP Debug Workbench:      http://localhost:3000/debug
npm run dev

# Run all 59 unit & integration tests across 4 modular suites
npm test

# Type-check with TypeScript
npm run lint

# Format or verify code formatting with Prettier
npm run format
npm run format:check

# Build the production bundle into dist/
npm run build

# Preview the production build locally at http://localhost:3000
npm run preview

# Remove dist/ build output
npm run clean
```

---

## Multi-Tier Acoustic Folding Hierarchy

| Tier | Fold Depth | Span (at 21,600 BPH) | Role |
|---|---|---|---|
| **0× (Unfolded)** | 1 cycle | Raw (`333 ms`/cycle) | Visual-only single-cycle matched-filter Tick/Tock detections overlaid underneath folded traces on the Timegrapher waterfall and Stage 4/5 plot (excluded from OLS) |
| **1× (1 block)** | `blockCycles` (default 10) | ~3.3 s | `2,000 Hz` matched-filter NCC + 3-state Kalman/PLL phase, lock state, corridor centers, and **Drift Rate** |
| **3× (3 blocks)** | `3 × blockCycles` (default 30) | ~10.0 s | `2,000 Hz` Kalman-de-sloped, comb-cancelled super-fold + soft-saturated presence cross-correlation → rate-invariant **Beat Error** |
