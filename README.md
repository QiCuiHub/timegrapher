# SignalBook — Acoustic Watch Timegrapher Workbench

A browser-based Digital Signal Processing (DSP) workbench and acoustic mechanical watch timegrapher built with React 19, TypeScript, Vite 8, Tailwind CSS v4, `@stdlib`, `fft.js`, `kalman-filter`, `ml-*`, `RecordRTC`, and `d3`.

SignalBook captures uncompressed 48 kHz 16-bit PCM microphone audio without browser voice-processing distortion and runs it through a modular **5-stage DSP pipeline (Stages 0, 1, 2, 4, and 5)** to measure **Watch Drift Rate** ($\pm\text{s/day}$, $\pm\text{ppm}$), **Beat Error** ($\text{ms}$), **Inlier Jitter RMS**, **95% Confidence Interval**, and **Kalman/PLL Lock Telemetry**.

---

## Features & Architecture

### 1. Signal Acquisition, Playback & Calibration
- **Zero-Drop AudioWorklet + RecordRTC Capture** ([`src/lib/recordRtcBridge.ts`](src/lib/recordRtcBridge.ts), [`src/components/SignalAcquisitionPanel.tsx`](src/components/SignalAcquisitionPanel.tsx)):
  - Requests raw 48 kHz microphone audio with WebRTC `echoCancellation`, `noiseSuppression`, and `autoGainControl` explicitly disabled so $1\text{–}3\text{ ms}$ mechanical escapement clicks are preserved intact.
  - Captures live PCM on the audio rendering thread using an inline `AudioWorkletNode` (`WatchPcmCaptureProcessor`) to avoid main-thread buffer drops and phase jumps, falling back to `RecordRTC` (`StereoAudioRecorder`) WAV parsing when AudioWorklet capture is unavailable.
- **250 Hz Zero-Phase High-Pass Ingestion Filter** ([`src/lib/stdlibRuntime.ts`](src/lib/stdlibRuntime.ts), [`src/lib/notebookEngine.ts`](src/lib/notebookEngine.ts)):
  - Automatically removes DC offset, 50/60 Hz hum, and handling rumble on buffer ingestion with a zero-phase forward/backward 4th-order Butterworth high-pass filter (`highpassFilter250Hz`).
- **Buffer History, WAV Export & Playback** ([`src/lib/audioPlayback.ts`](src/lib/audioPlayback.ts)):
  - Manages multi-take recording history, 48 kHz 16-bit mono RIFF/WAVE downloads (`encodePcmToWavArrayBuffer`), Web Audio playback with synchronized playhead progress (`BufferAudioPlayer`), and deterministic synthetic watch calibration clips ([`src/lib/syntheticWatchPcm.ts`](src/lib/syntheticWatchPcm.ts)) for standard BPH presets (`18000`, `19800`, `21600`, `25200`, `28800`, `36000`).

---

### 2. Mel-Scale STFT Spectrogram & Waterfall
- **Live & Captured Buffer Modes** ([`src/lib/spectrogramEngine.ts`](src/lib/spectrogramEngine.ts), [`src/components/RealtimeSpectrogramPanel.tsx`](src/components/RealtimeSpectrogramPanel.tsx)):
  - Renders a 2D STFT spectrogram mapped onto 128 perceptual **Mel frequency bins ($0\text{–}20\text{ kHz}$)** using a Viridis colormap alongside a real-time/average spectral profile and interactive frequency/Mel/time/dB crosshair probe.
- **Zero-Dropped-Click Column Pooling**:
  - Evaluates $\ge 75\%$ overlapped STFT hops across each spectrogram column and max-pools peak bin energy so brief mechanical escapement impulses are never skipped on longer recordings.
- **Interactive Controls**:
  - Supports `Hanning` and `Blackman-Harris` windows, configurable FFT size (default `512`), zero-padding factor (default `2x`), dynamic range (default `85 dB`), gain, high-pass cutoff (default `2,500 Hz`), playback scrubbing indicator, and live frame snapshot capture.

---

### 3. Modular Timegrapher DSP Pipeline (`src/lib/dsp_pipeline/`)

The pipeline is orchestrated by [`src/lib/dsp_pipeline/main.ts`](src/lib/dsp_pipeline/main.ts) (`runTimegrapherPipeline` and per-stage runners) and flows strictly forward with closed-loop folding between Stage 4 and Stage 2:

```text
Raw PCM (48 kHz)
  │
  ▼
Stage 0: Sample-Clock Drift Calibration  ──▶ Effective Sample Rate (Hz)
  │
  ▼
Stage 1: Short-Window STFT & Soft Spectral Whitening (2.5 ms Hann, fftSize=128, 2,000 Hz)
  │
  ▼
Stage 2: 2×T₀ Sub-Epoch Folding, Comb Cancellation & Radon Bootstrap
  │  ▲
  │  └── Closed-loop Kalman-aligned 1× block & 3× super-fold queries + re-acquisition
  ▼
Stage 4: Macro 1× Kalman/PLL Rate + Micro 3× Cross-Parity Onset Beat Error
  │
  ▼
Stage 5: Consensus-Gated Parity-Coupled OLS Linear Regression
  │
  ▼
Drift Rate (±s/day, ±ppm) · Beat Error (ms) · 95% CI · Inlier/Outlier Beats
```

#### Stage 0 — Sample-Clock Drift Calibration
- **Files**: [`src/lib/dsp_pipeline/stage0ClockCalibration.ts`](src/lib/dsp_pipeline/stage0ClockCalibration.ts), [`src/components/SampleClockCalibrationPanel.tsx`](src/components/SampleClockCalibrationPanel.tsx)
- Synchronously polls `AudioContext.getOutputTimestamp()` (`(contextTime, performanceTime)`) while the microphone stream is active to measure hardware clock error before Stage 1 runs.
- Segments the timestamp stream across tab suspends or audio dropouts exceeding `10 ms` (`segmentContiguousClockPoints`), deduplicates repeated hardware quantum reads, computes fractional drift via **within-segment centered fixed-effects OLS** with a physical 1-sample quantization SE floor (`1 / Fs`), stamps captured buffers directly at capture time (`StampedBufferClock`), and propagates residual clock SE in quadrature into Stage 5's 95% confidence interval.
- Supports `auto`, `manual`, and `bypass` compensation modes.

#### Stage 1 — Short-Window STFT & Soft Spectral Whitening
- **Files**: [`src/lib/dsp_pipeline/stage1SpectralWhitening.ts`](src/lib/dsp_pipeline/stage1SpectralWhitening.ts), [`src/components/SoftSpectralWhiteningPanel.tsx`](src/components/SoftSpectralWhiteningPanel.tsx)
- Runs a single high-SNR Rayleigh soft-PHAT + Group-Delay Coherence STFT pass (`analyzeSoftSpectralWhitening`, `2.5 ms` Hann window, `fftSize = 128`, `hopSize = 24` / `0.5 ms` → `2,000 Hz`) across the configurable passband (default `4,000–16,000 Hz`), emitting a single pre-multiplied `frameEnvelope` for both Macro rate tracking and Micro Beat Error refinement.
- Estimates per-bin inverse noise $\sigma_k^{-1}$ across uniform 50%-overlapped `2.5 s` Rayleigh median blocks (`magMed / sqrt(ln 2)`), zeroing dead upsampled stopband bins (`< 0.01 * refSigma`) without separate mask arrays:
  $$\sigma_k = \frac{\operatorname{median}_m |X(m, k)|}{\sqrt{\ln 2}}$$
- Streams `log1p`-compressed soft-whitened SNR multiplied by adjacent-bin group-delay coherence $|Z(m)| \in [0, 1]$ without allocating 2D frame matrices:
  $$W(m, k) = \frac{X(m, k)}{\sqrt{|X(m, k)|^2 + (\gamma \sigma_k)^2}}, \qquad |Z(m)| = \left|\frac{1}{K - 1} \sum_{k} W(m, k+1)\,W^*(m, k)\right|$$

#### Stage 2 — $2\times T_0$ Sub-Epoch Folding, Comb Cancellation & Radon Bootstrap
- **Files**: [`src/lib/dsp_pipeline/stage2SubEpochFolding.ts`](src/lib/dsp_pipeline/stage2SubEpochFolding.ts), [`src/components/SubEpochFoldingPanel.tsx`](src/components/SubEpochFoldingPanel.tsx)
- **On-Demand Cycle Folder (`foldCycleWindow`)**: Folds Stage 1's `2,000 Hz` cross-spectrum coherence envelope over arbitrary Kalman-de-sloped Tick + Tock escapement cycles ($2\times T_0$, $T_0 = 3600 / \text{BPH}$) via Catmull-Rom cubic interpolation (`sampleCatmullRom`) and outlier-immune median-clipped stacking for both Stage 4's `1×` Macro blocks and `3×` Micro super-folds.
- **Sub-Period Harmonic Comb Cancellation (`cancelSubPeriodHarmonicComb`)**: Directly folds sub-periods $P_m = 2 T_0 / m$ ($m \in [3, 24]$ by default) using an $m - 2$ order-statistic filter (dropping the top 2 teeth so Tick and Tock never enter the comb model) and adaptive SCAD/Garrote shrinkage to suppress 48/50/60 Hz framing or mains combs while preserving the 2-beat watch pair.
- **Direct Coarse-to-Fine Radon Velocity Sweep**: Searches phase-drift slopes across short `2,000 Hz` bootstrap chunks (`20` beats = `10` cycles of $2\times T_0$) with pre-sweep comb cancellation, parabolic peak refinement, and extreme-value (look-elsewhere) null rejection.
- **Two-Peak Energy Concentration ($C_2$) Picker (`evaluateTwoPeakConcentration`)**: Locates Tick and opposite-Voronoi-half Tock landmarks via sliding corridor energy search and suprathreshold centroids, gating candidates on configurable `minPeakSnrDb` (`6.0 dB`), `minTwoPeakConcentration` (`0.55`), `maxBeatErrorMs` (`10.0 ms`), `peakCorridorMs` (`10.0 ms`), and `energyNoiseGateSigma` (`2.0σ`).
- **Direct Template Slicing (`extractTemplatesDirectlyFromStage2Fold`)**: Slices normalized unit-$L_2$ Even (Tick) and Odd (Tock) matched-filter templates (`-14 ms` to `+14 ms`) straight from Stage 2's 2,000 Hz `masterFoldedProfile`.

#### Stage 4 — Dual-Detector Matched Filter + Kalman/PLL (Macro Rate & Micro Cross-Parity Beat Error)
- **Files**: [`src/lib/dsp_pipeline/stage4BeatExtraction.ts`](src/lib/dsp_pipeline/stage4BeatExtraction.ts), [`src/components/MicroOnsetFoldPanel.tsx`](src/components/MicroOnsetFoldPanel.tsx), [`src/components/WatchTimegrapherRegressionPanel.tsx`](src/components/WatchTimegrapherRegressionPanel.tsx)
- **Macro Rate & Lock Tracker (`2,000 Hz`, `1×` blocks):** Tracks the 3-state vector $[t_{\text{even}},\; T_{\text{beat}},\; b_{\text{parity}}]^\top$ using `kalman-filter` (`KalmanFilter`, `State`), invoking Stage 2's `foldCycleWindow` in closed loop per block, correlating against frozen zero-mean unit-$L_2$ 57-tap Even/Odd templates via circular Pearson NCC (default `minMatchedFilterNcc = 0.60`), gating innovations inside $\pm 3.5\sigma$, and re-acquiring via `runRadonBootstrapChunk` if lock is lost.
- **Micro Cross-Parity Onset Detector (`2,000 Hz`, `3×` super-folds):** Groups contiguous locked blocks within each `segmentId` into Kalman-de-sloped, comb-cancelled `2,000 Hz` super-folds (`30` cycles $\approx 10.0\text{ s}$, skipping noisy short trailing tails `< 50%` of a full super-fold when full passes exist) and computes a soft-saturated sub-event presence envelope $P(i) = e(i) / \sqrt{e(i)^2 + s^2}$ so Unlock, Impulse, and Drop clicks weigh equally regardless of amplitude reversals or faint/missing unlocking clicks on one pallet stone. Parabolic Tick↔Tock cross-correlation locks the exact Beat Error lag (`~0.1 ms` RMSE), while corridor threshold crossings anchor both stones' visual onset markers and Unlock-to-Drop spans consistently across the shared lag (`MicroOnsetFoldPanel`).
- **Rate-Invariant Parity Alignment:** Applies a single converged constant per-`(segmentId, parity)` offset $(\bar{\Delta}_{\text{even},s}, \bar{\Delta}_{\text{odd},s})$ after the Macro Kalman loop—leaving Stage 5's within-`(segmentId, parity)` centered OLS **Drift Rate** mathematically unchanged while eliminating `1–4 ms` asymmetric unlock/impulse/drop centroid bias in **Beat Error**.
- Emits pure `WatchBeatDataPoint[]` coordinates tagged with contiguous `segmentId` indices, continuous `SEARCHING`/`LOCKED` `lockTimeline` segments, Micro cross-parity similarity & super-fold snapshots, and a pure `pllState` snapshot.

#### Stage 5 — Robust Timegrapher Linear Regression
- **Files**: [`src/lib/dsp_pipeline/stage5LinearRegression.ts`](src/lib/dsp_pipeline/stage5LinearRegression.ts), [`src/components/WatchTimegrapherRegressionPanel.tsx`](src/components/WatchTimegrapherRegressionPanel.tsx)
- Fits a within-`(segmentId, parity)` fixed-effects linear drift model to Stage 4's extracted beat points:
  $$r_k = (\text{nominalTimeSec}_k - \text{arrivalTimeSec}_k) \times 1000 = \hat{\beta}_1 \cdot \text{arrivalTimeSec}_k + c_{\text{seg},\text{parity}} + \epsilon_k$$
- Runs a deterministic **LMS/MSAC consensus gate** across same-`(segmentId, parity)` pair hypotheses to reject in-gate bumps or edge glitches, then fits **pure centered within-`(segmentId, parity)` OLS** on the consensus inliers with exact Student-$t$ 95% confidence intervals (unbiased across lock-loss gaps, phase jumps, and half-cycle parity swaps).
- Reports **Drift Rate** in $\text{s/day}$ ($\hat{\beta}_1 \times 86.4$) and $\text{ppm}$ ($\hat{\beta}_1 \times 1000$), **Beat Error** (weighted per-segment $|c_{\text{seg,even}} - c_{\text{seg,odd}}|$ in $\text{ms}$), **Inlier Jitter RMS** ($\text{ms}$), **95% Confidence Interval** ($\pm\text{s/day}$), per-segment fits, and per-beat inlier/outlier classification.

---

## Project Structure

```text
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
└── src/
    ├── main.tsx                                  # React entry point
    ├── index.css                                 # Tailwind CSS v4 & typography styles
    ├── App.tsx                                   # Workbench layout & pipeline state orchestration
    ├── components/
    │   ├── SignalAcquisitionPanel.tsx            # Microphone connection, RecordRTC WAV capture, playback & history
    │   ├── RealtimeSpectrogramPanel.tsx          # Live & buffer Mel-scale 2D STFT spectrogram + spectral profile
    │   ├── SampleClockCalibrationPanel.tsx       # Stage 0: Async ADC sample-clock calibration controls & residual plot
    │   ├── SoftSpectralWhiteningPanel.tsx        # Stage 1: Passband & gamma controls + group-delay coherence plot
    │   ├── SubEpochFoldingPanel.tsx              # Stage 2: 2xT0 folding, comb cancellation, C2 picker & Radon UI
    │   ├── MicroOnsetFoldPanel.tsx               # Stage 4 Micro: 2 kHz 3x super-fold & cross-parity onset visualizer
    │   └── WatchTimegrapherRegressionPanel.tsx   # Stage 4/5: Unified beat extraction, lock timeline & OLS regression UI
    ├── lib/
    │   ├── dsp_pipeline/
    │   │   ├── main.ts                           # Pipeline entry points & unified re-exports
    │   │   ├── consts.ts                         # Centralized physical & internal DSP constants
    │   │   ├── types.ts                          # Centralized Stages 0–5 pipeline interfaces & result types
    │   │   ├── sharedMath.ts                     # Median, MAD, parabolic refinement, Catmull-Rom & consensus math
    │   │   ├── stage0ClockCalibration.ts         # Stage 0: Fixed-effects OLS clock drift & per-device profile fusion
    │   │   ├── stage1SpectralWhitening.ts        # Stage 1: Short-window STFT & Rayleigh soft-PHAT whitening
    │   │   ├── stage2SubEpochFolding.ts          # Stage 2: 2xT0 folding, comb cancellation, Radon & template slicing
    │   │   ├── stage4BeatExtraction.ts           # Stage 4: Circular NCC matched filter & 3-state Kalman / 2nd-order PLL
    │   │   └── stage5LinearRegression.ts         # Stage 5: Consensus-gated parity-coupled OLS regression
    │   ├── tests/
    │   │   ├── sampleClockCalibration.test.ts    # Stage 0 unit tests (OLS, step rejection, wall-clock, fusion, async)
    │   │   └── timegrapherDSPPipeline.test.ts    # Stages 1–5 DSP unit & integration tests (comb, Radon, Kalman/PLL)
    │   ├── audioPlayback.ts                      # Web Audio API playback & requestAnimationFrame playhead tracker
    │   ├── notebookEngine.ts                     # ActiveSignalBuffer ingestion, resampling & 16-bit WAV encoder
    │   ├── recordRtcBridge.ts                    # AudioWorklet + RecordRTC live mic stream & WAV parser
    │   ├── spectrogramEngine.ts                  # Mel-scale STFT matrix builder, colormaps & peak-pooled columns
    │   ├── stdlibRuntime.ts                      # @stdlib, fft.js & Butterworth high-pass filter helpers
    │   ├── syntheticWatchPcm.ts                  # Synthetic mechanical watch acoustic PCM generator
    │   └── watchBph.ts                           # Watch BPH presets, sanitization & period/rate conversions
    └── types/                                    # Module type declarations for fft.js, kalman-filter, ml-* & recordrtc
```

---

## Getting Started

### Prerequisites
- Node.js (tested on Node 22+ / 26) and npm.
- A modern browser with Web Audio API support (and microphone permissions for live recording; `http://localhost:3000` is treated as a secure context for `getUserMedia`).

### Scripts

```bash
# Install dependencies
npm install

# Start the Vite dev server with HMR at http://localhost:3000
npm run dev

# Run all 61 unit & integration tests (Stage 0 + Stages 1–5 + Asymmetric Escapement Suite)
npm test

# Type-check with TypeScript
npm run lint

# Build the production bundle into dist/
npm run build

# Preview the production build locally at http://localhost:3000
npm run preview

# Remove dist/ build output
npm run clean
```

---

## Multi-Tier Acoustic Folding Hierarchy

| Tier | Fold Depth | Span (at 21,600 BPH) | Status | Role |
|---|---|---|---|---|
| **0× (No fold)** | 1 cycle | Raw (`333 ms`/cycle) | **Implemented** | Visual-only `0×` matched-filter Tick/Tock points overlaid in distinct colors on Stage 4/5 every tick-tock |
| **1× (1 block)** | `blockCycles` (default 10) | ~3.3 s | **Implemented** | `2,000 Hz` matched-filter NCC + 3-state Kalman/PLL phase, lock state, corridor centers, and **Rate** |
| **3× (3 blocks)** | `3 × blockCycles` (default 30) | ~10.0 s | **Implemented** | `2,000 Hz` Kalman-de-sloped, comb-cancelled super-fold + Soft-Saturated Presence Cross-Correlation & Anchored Tangent-Foot → **Beat Error** |
