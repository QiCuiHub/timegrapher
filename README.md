# Timegrapher

A browser-based acoustic mechanical watch timegrapher and Digital Signal Processing (DSP) workbench built with React 19, TypeScript, Vite 8, Tailwind CSS v4, `@stdlib`, `fft.js`, `kalman-filter`, `RecordRTC`, and `d3`.

Timegrapher captures uncompressed 48 kHz 16-bit PCM microphone audio without browser voice-processing distortion and streams it through a **two-module architecture** — a source-blind streaming DSP engine (`src/lib/dsp_pipeline/`, Stages 0, 1, 2, and 3) paired with a frontend collation, regression, and telemetry module (`src/lib/frontend/`, Stage 4) — to measure **Watch Drift Rate** (±s/day, ±ppm), **Balance Amplitude** (° ± STFT uncertainty floor), **Beat Error** (ms ± STFT uncertainty floor), **Inlier Jitter RMS**, **95% Confidence Interval**, and **Kalman/PLL Lock Telemetry**.

---

## Application Views

Timegrapher provides two client-side routes orchestrated by [`src/App.tsx`](src/App.tsx):

### 1. Live Timegrapher Console (`/` — [`src/pages/TimegrapherPage.tsx`](src/pages/TimegrapherPage.tsx))
A focused dark-mode horological instrument console modeled after Witschi Chronoscope controls:
- **Witschi Instrument Controls**:
  - **Manual Beat Number (BPH)**: Full Witschi preset list (`12,000`, `14,400`, `18,000`, `19,800`, `21,600`, `25,200`, `28,800`, `36,000`, `43,200`) plus `Custom…` numeric entry (`3,600–72,000 BPH`).
  - **Test Mode**: `Standard` (Swiss lever, default `52.0°` lift), `Special 1` (Omega Co-Axial `2v3`/`3v4`, default `38.0°` lift), and `Special 2` (Audemars Piguet / Direct-Impulse, default `52.0°` lift).
  - **Lift Angle**: `10.0°–90.0°` (`0.1°` step with quick-pick presets `38°`, `49°–55°`) — updates amplitude reactively without resetting pipeline lock.
  - Start/Pause/Resume capture, Reset session, and connected microphone readout.
- **Horological Metrics Bar** ([`src/components/timegrapher/HorologicalMetricsBar.tsx`](src/components/timegrapher/HorologicalMetricsBar.tsx)):
  - Displays live PLL lock status (`STANDBY`, `PAUSED`, `SEARCHING`, `LOCKED`), lock duration, and matched-filter correlation.
  - Displays Stage 0 hardware sample-clock calibration status, applied drift bias (s/day), and a one-click `auto`/`bypass` toggle.
  - Reports **Beat Rate** (±s/day with 95% confidence interval), **Amplitude** (° with explicit `±` locked `2.5 ms` STFT floor + empirical spread), and **Beat Error** (ms with explicit `±` locked `2.5 ms` STFT floor + empirical spread) over a selectable **Measuring Period** (`10s`, `30s`, `60s`, `120s`, `240s`, or `Last Lock`) strictly decoupled from the waterfall's visual sweep width.
- **Compact Live Spectrogram** ([`src/components/timegrapher/CompactSpectrogram.tsx`](src/components/timegrapher/CompactSpectrogram.tsx)):
  - Real-time scrolling Mel-scale spectrogram focused on the `4–16 kHz` escapement passband (`96` display Mel bins, `FFT 512`, `2×` zero-padding, `2.5 kHz` HPF) with an interactive frequency/time hover probe.
- **Hardware-Style Timegrapher Waterfall** ([`src/components/timegrapher/TimegrapherWaterfall.tsx`](src/components/timegrapher/TimegrapherWaterfall.tsx)):
  - Stationary left-to-right sweep-and-overwrite trace modeled after hardware timegraphers (Weishi 1900 / Witschi Chronoscope), stamping `0×` unfolded single-cycle detections underneath (`indigo` Tick / `fuchsia` Tock) and `1×` folded block detections on top (`teal` Tick / `amber` Tock).
  - Independent **Visual Sweep Window** selector (`10s`, `30s`, `60s`, `120s`) with a proportional vertical span of $`\pm 0.5 \times W`$ ms (`±5 ms` to `±60 ms`, keeping trace angle invariant across window widths) and seamless vertical modulo wrap.

### 2. DSP Debug Workbench (`/debug` — [`src/pages/DebugWorkbench.tsx`](src/pages/DebugWorkbench.tsx))
A full engineering console exposing every pipeline stage, recorded buffer management, and live tuning controls:
- **Dual Source Modes (`buffer` / `live-running` / `live-frozen`)**: Streams live microphone audio directly or replays recorded / synthetic calibration buffers through the exact same `TimegrapherStreamProcessor` streaming engine, with a configurable rolling live horizon (`15s`, `30s`, `60s`, `120s`, or `Full Session`) plus Witschi Test Mode & Lift Angle controls.
- **Signal Acquisition, History & Playback** ([`src/components/SignalAcquisitionPanel.tsx`](src/components/SignalAcquisitionPanel.tsx), [`src/lib/recordRtcBridge.ts`](src/lib/recordRtcBridge.ts), [`src/lib/audioPlayback.ts`](src/lib/audioPlayback.ts), [`src/lib/notebookEngine.ts`](src/lib/notebookEngine.ts)):
  - Captures raw 48 kHz microphone PCM with WebRTC `echoCancellation`, `noiseSuppression`, and `autoGainControl` explicitly disabled so 1–3 ms escapement clicks stay intact.
  - Uses an inline `AudioWorkletNode` (`WatchPcmCaptureProcessor`) on the audio rendering thread for zero-drop live PCM streaming and recording, with `RecordRTC` (`StereoAudioRecorder`) WAV parsing fallback.
  - Manages multi-take buffer history, `250 Hz` zero-phase Butterworth HPF conditioning (`highpassFilter250Hz`) for stored buffer inspection/export, 48 kHz 16-bit mono RIFF/WAVE downloads (`encodePcmToWavArrayBuffer`), Web Audio playback with synchronized playhead progress (`BufferAudioPlayer`), and deterministic synthetic watch calibration clips ([`src/lib/syntheticWatchPcm.ts`](src/lib/syntheticWatchPcm.ts)).
- **Interactive Mel-Scale STFT Spectrogram** ([`src/lib/spectrogramEngine.ts`](src/lib/spectrogramEngine.ts), [`src/components/RealtimeSpectrogramPanel.tsx`](src/components/RealtimeSpectrogramPanel.tsx)):
  - Renders live and captured-buffer 2D STFT spectrograms across 128 perceptual Mel bins (`0–20 kHz`, Viridis colormap) with ≥ 75% overlapped peak-pooled columns (preventing dropped clicks on long recordings), spectral profile plot, interactive crosshair probe, selectable `Hanning`/`Blackman-Harris` windows, FFT size (default `512`), zero-padding (`2×`), dynamic range (`85 dB`), gain, high-pass cutoff (`2,500 Hz`), playback scrubbing, and frame snapshot capture.
- **Per-Stage Diagnostic Panels**: Dedicated interactive visualizers for Stage 0 (`SampleClockCalibrationPanel`), Stage 1 (`SoftSpectralWhiteningPanel`), Stage 2 (`SubEpochFoldingPanel`), Stage 3 Micro Onset & Amplitude (`MicroOnsetFoldPanel`), and Stage 3/4 Lock Timeline & OLS Regression (`WatchTimegrapherRegressionPanel`).

---

## Two-Module DSP & Frontend Architecture

The system cleanly separates **source-blind real-time DSP** (`src/lib/dsp_pipeline/`) from **frontend collation, wall-clock scaling, Stage 4 regression, and telemetry** (`src/lib/frontend/`):

```text
Raw PCM Chunks (Live AudioWorklet Mic or Recorded Clip via pushPcm + flush)
  │
  ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  src/lib/dsp_pipeline/ — Source-Blind Streaming DSP Engine (2D Pipeline)     │
│  Orchestrator: TimegrapherStreamProcessor (pipeline_2d/streamPipeline.ts)    │
│                                                                              │
│  Stage 1: Causal Streaming 2.5 ms Hann STFT & Soft Whitening (2,000 Hz)      │
│    │                                                                         │
│    ▼                                                                         │
│  Stage 2: 2×T₀ Sub-Epoch Folding, 2D Wiener Comb Cancel & Forward Radon      │
│    │  ▲                                                                      │
│    │  └── Closed-loop Kalman-aligned 1× block & adaptive 2D Micro queries    │
│    ▼                                                                         │
│  Stage 3: Macro 1× Kalman/PLL Rate + 0× Visual Beats + Repeating 2D Micro    │
│           Epochs (4-Gate CFD-35 Onsets + P1..Pk Lift-Time Extraction)        │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     │ PipelineStreamEvent[]
                                     │ (stage1-meta, stage2-fold, stage3-block,
                                     │  stage3-micro, unfolded-cycle, reset)
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  src/lib/frontend/ — Collation, Stage 0 Scaling, Stage 4 OLS & Telemetry     │
│                                                                              │
│  Stage 0 Clock Resolution ──▶ PipelineCollator (dynamic wall-clock scaling,  │
│  (stage0ClockCalibration.ts)   rate-invariant repeating Micro consensus,     │
│                                reactive Witschi amplitude & STFT floor,      │
│                                rolling / last-lock horizon projection)       │
│                                     │                                        │
│                                     ▼                                        │
│  Stage 4: Consensus-Gated Parity-Coupled Fixed-Effects OLS Regression        │
│           + Quadrature Beat Error ± STFT Floor Uncertainty                   │
│  + LiveTelemetryTracker (lightweight >= 250 Hz peak/RMS ring tracker)        │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     │
                                     ▼
  Drift Rate (±s/day, ±ppm) · Amplitude (° ± floor) · Beat Error (ms ± floor)
```

### Streaming Engine (`src/lib/dsp_pipeline/`)

- **Unified Stream Processor** ([`src/lib/dsp_pipeline/pipeline_2d/streamPipeline.ts`](src/lib/dsp_pipeline/pipeline_2d/streamPipeline.ts), [`src/lib/dsp_pipeline/main.ts`](src/lib/dsp_pipeline/main.ts)):
  - `TimegrapherStreamProcessor` processes arbitrary PCM chunk sizes identically (producing bit-for-bit identical Stage 2, Stage 3, and Stage 4 outputs for `128`-sample `AudioWorklet` frames vs. single-shot `streamClipThroughPipeline` replay via `pushPcm` + `flush`).
  - Supports mid-stream `updateConfig(...)`: updating Stage 1 passband/`gamma` or Stage 2 comb/bootstrap parameters preserves Kalman lock seamlessly, while changing `bph` emits `pipeline-reset` and re-acquires cleanly.

#### Stage 0 — Sample-Clock Drift Calibration
- **Files**: [`src/lib/dsp_pipeline/stage0ClockCalibration.ts`](src/lib/dsp_pipeline/stage0ClockCalibration.ts), [`src/components/SampleClockCalibrationPanel.tsx`](src/components/SampleClockCalibrationPanel.tsx)
- Synchronously polls `AudioContext.getOutputTimestamp()` (`(contextTime, performanceTime)`) every `250 ms` (up to `2,400` samples / `10 min` rolling window) while a live microphone stream is connected.
- Segments the timestamp stream across tab suspends or audio dropouts exceeding `10 ms` (`segmentContiguousClockPoints`), deduplicates repeated hardware audio-quantum reads, and computes fractional oscillator drift via **within-segment centered fixed-effects OLS** with a physical 1-sample quantization SE floor (`1 / Fs`).
- Stamps captured buffers with an immutable `StampedBufferClock` (`SampleClockCalibrator.stampCurrentClock`) and resolves effective sample rates via `resolveBufferSampleClock` (`auto`, `manual`, or `bypass`). Downstream wall-clock scaling is applied dynamically inside `PipelineCollator`, allowing instant mode switching without re-streaming PCM, while residual clock SE propagates in quadrature into Stage 4's 95% confidence interval.

#### Stage 1 — Causal Streaming Short-Window STFT & Soft Spectral Whitening
- **Files**: [`src/lib/dsp_pipeline/pipeline_2d/stage1SpectralWhitening.ts`](src/lib/dsp_pipeline/pipeline_2d/stage1SpectralWhitening.ts), [`src/components/SoftSpectralWhiteningPanel.tsx`](src/components/SoftSpectralWhiteningPanel.tsx)
- Implemented as a single-pass causal `StreamingSpectralWhitener` with a **hard-locked `2.5 ms` Hann window** (`fftSize = 128`, `hopSize = 24` / `0.50 ms` → `2,000 Hz` envelope) across the configurable passband (default `4,000–16,000 Hz`). Ingests raw PCM directly without needing a 250 Hz pre-HPF (`< 250 Hz` hum/rumble is suppressed by `> 70 dB` at `4 kHz`).
- Buffers initial passband complex bins briefly during warm-up ($`\le \min(2.5\text{ s},\, \text{bootstrapWindow})`$), then causally updates per-bin inverse noise $`\sigma_k^{-1}`$ every `1.25 s` from a 50%-overlapped `2.5 s` subsampled Rayleigh median ring buffer, zeroing dead upsampled stopband bins (`< 0.01 * refSigma`):

  ```math
  \sigma_k = \frac{\mathrm{median}_m |X(m, k)|}{\sqrt{\ln 2}}
  ```

- Streams `log1p`-compressed soft-whitened SNR multiplied by adjacent-bin group-delay coherence $`|Z(m)| \in [0, 1]`$ into bounded sliding 1D (`60 s`) and 2D passband (`12 s`) ring buffers, keeping long-run memory compact:

  ```math
  W(m, k) = \frac{X(m, k)}{\sqrt{|X(m, k)|^2 + (\gamma \sigma_k)^2}}, \qquad |Z(m)| = \left|\frac{1}{K - 1} \sum_{k} W(m, k+1)\,W^*(m, k)\right|
  ```

#### Stage 2 — 2×T₀ Sub-Epoch Folding, Comb Cancellation & Forward Radon Acquisition
- **Files**: [`src/lib/dsp_pipeline/pipeline_2d/stage2SubEpochFolding.ts`](src/lib/dsp_pipeline/pipeline_2d/stage2SubEpochFolding.ts), [`src/lib/dsp_pipeline/pipeline_2d/combFilter.ts`](src/lib/dsp_pipeline/pipeline_2d/combFilter.ts), [`src/components/SubEpochFoldingPanel.tsx`](src/components/SubEpochFoldingPanel.tsx)
- **Streaming Cycle Folder (`createStage2StreamingFolder` / `foldCycleWindow` / `foldCycleWindow2D`)**: Reads Stage 1's `2,000 Hz` sliding envelope and 2D passband ring via monotonic `baseFrameIndex` coordinates and folds arbitrary Kalman-de-sloped $`2 \times T_{\text{beat}}`$ Tick + Tock cycles using Catmull-Rom cubic interpolation (`sampleCatmullRom`) and outlier-immune trimmed/median-clipped stacking — eliminating wrap-boundary tear across arbitrary cumulative drift.
- **2D Wiener & Sub-Period Harmonic Comb Cancellation (`cancelSubPeriodHarmonicComb`, `computeWatchCaseWienerWeights`)**: Directly folds sub-periods $`P_m = 2 T_0 / m`$ ($`m \in [3, m_{\max}]`$, default $`m_{\max}`$ derived via `deriveCombMaxHarmonic` for `72 Hz` or aggressive `125 Hz`) using unbiased per-bin comb subtraction and watch-case MMSE Wiener bin weighting to strip 48/50/60/120 Hz framing or mains combs while preserving the 2-beat watch pair.
- **Forward-Only Coarse-to-Fine Radon Velocity Sweep (`executeRadonOnCycleChunk`)**: Searches drift slopes up to ±400 s/day across short `2,000 Hz` bootstrap chunks (default `20` beats = `10` cycles of $`2 \times T_0`$) with pre-sweep comb cancellation, parabolic peak refinement, and extreme-value (look-elsewhere) null rejection — committing immediately on the first passing chunk without peeking or rewinding.
- **Two-Peak Energy Concentration ($`C_2`$) Picker & Direct Template Slicing (`evaluateTwoPeakConcentration`, `extractTemplatesDirectlyFromStage2Fold`)**: Locates Tick and opposite-Voronoi-half Tock landmarks via sliding corridor energy search and suprathreshold centroids, and slices normalized unit-$`L_2`$ Even/Odd templates (`-14 ms` to `+14 ms`) straight from Stage 2's folded profile.

#### Stage 3 — Matched Filter, 3-State Kalman/PLL, Repeating 2D Micro Epochs & Amplitude
- **Files**: [`src/lib/dsp_pipeline/pipeline_2d/stage3BeatExtraction.ts`](src/lib/dsp_pipeline/pipeline_2d/stage3BeatExtraction.ts), [`src/lib/dsp_pipeline/amplitudeEngine.ts`](src/lib/dsp_pipeline/amplitudeEngine.ts), [`src/lib/dsp_pipeline/pipeline_2d/streamPipeline.ts`](src/lib/dsp_pipeline/pipeline_2d/streamPipeline.ts), [`src/components/MicroOnsetFoldPanel.tsx`](src/components/MicroOnsetFoldPanel.tsx)
- **Macro Rate & Lock Tracker (`2,000 Hz`, `1×` blocks)**: Tracks the 3-state vector $`[t_{\text{even}},\; T_{\text{beat}},\; b_{\text{parity}}]^\top`$ via `kalman-filter` (`createBeatKalmanFilter`), folding each block in closed loop via Stage 2, correlating against frozen zero-mean unit-$`L_2`$ Even/Odd templates via circular Pearson NCC (`evaluateFoldedCircularNcc`, default `minMatchedFilterNcc = 0.60`), gating innovations inside $`\pm 3.5\sigma`$, rejecting persistent single-parity zombie lock, and re-acquiring via Radon into a fresh `segmentId` after dropouts or phase jumps.
- **Visual-Only `0×` Unfolded Detections**: Runs lightweight single-cycle circular NCC (`STAGE3_UNFOLDED_MIN_NCC = 0.45`, `±3.0 ms` search radius around Kalman predictions) to emit raw per-tick/tock visual dots without contaminating Stage 4 OLS regression.
- **Repeating Adaptive 2D Micro Epochs (`AdaptiveMicro2DAccumulator`, `pickMicroLeadingEdgeOnsets`)**: Accumulates rigid-shifted, online-Wiener-weighted 2D folds with interleaved split-half `A/B` buffers and evaluates 4 strict confidence gates (`G1 Split-Half`, `G2 Pre-Onset Null`, `G3 Multi-Click Power`, `G4 Background Clean`) after each block. Whenever all 4 gates pass (or the `30 s` horizon cap elapses), emits a finalized `stage3-micro` epoch (`passIndex = 0, 1, 2, …`, `isFinal: true`) containing symmetric `35%` Constant-Fraction Discriminator (CFD-35) onsets for every detected click `P1..Pk` and immediately resets to accumulate the next independent epoch.
- **Witschi Balance Amplitude & Locked `2.5 ms` STFT Uncertainty Floors (`computeWitschiAmplitude`)**: Computes symmetric lift time $`\Delta t`$ (`P1 CFD-35 → Locking CFD-35`, with mode-specific rules for `Standard` 3-click + 4-click banking rejection, `Special 1` Co-Axial `2v3`/`3v4`, and `Special 2` AP direct-impulse) and maps it through the harmonic balance formula:

  ```math
  A(\Delta t) = \frac{L}{2\sin\!\left(\frac{\pi\,\Delta t}{2\,T_{\text{beat}}}\right)}
  ```

  - **Amplitude `±` Floor**: Combines the irreducible `1σ` temporal width of the locked `2.5 ms` Hann STFT (`0.452 ms`) and 3-tap `[0.2, 0.6, 0.2]` smoother (`0.316 ms`) → `0.551 ms` in quadrature with multi-epoch SE and Tick/Tock parity spread, propagated nonlinearly through $`A(\Delta t \pm \delta t)`$.
  - **Beat Error `±` Floor**: Combines the `0.50 ms` STFT grid's 2-edge RMS quantization floor (`0.50 / √6 ≈ 0.204 ms` on `CFD HIGH`, or `1.25 ms` window-blur floor on Macro Centroid fallback) in quadrature with multi-epoch Beat Error spread and Stage 4 OLS parity-intercept 95% CI.

---

### Frontend Collation, Stage 4 Regression & Telemetry (`src/lib/frontend/`)

- **Frontend Data Collation (`PipelineCollator` — [`src/lib/frontend/pipelineCollation.ts`](src/lib/frontend/pipelineCollation.ts))**:
  - Ingests `PipelineStreamEvent[]` packets from `TimegrapherStreamProcessor`, dynamically applies Stage 0 wall-clock scaling ($`t_{\text{cal}} = t_{\text{nom}} / (1 + \text{drift}_{\text{ppm}} \times 10^{-6})`$), and aggregates in-window converged Micro epochs into a **single constant window consensus shift** per `(segmentId, parity)` — updating Beat Error and Amplitude continuously while leaving Stage 4 OLS Drift Rate mathematically invariant.
  - Reactively re-evaluates `computeWitschiAmplitude` whenever `liftAngleDeg` or `testMode` changes without re-streaming PCM or resetting lock.
  - Supports independent `rolling` (`horizonSec`) and `last-lock` projections (with optional beat-anchored short metric windows), automatic Y-axis phase re-centering, partial Stage 2 tail display guards, and bounded long-session caps (`20,000` macro beats, `20,000` unfolded beats, `240` Micro epochs).
- **Stage 4 — Consensus-Gated Parity-Coupled OLS Regression ([`src/lib/frontend/stage4LinearRegression.ts`](src/lib/frontend/stage4LinearRegression.ts))**:
  - Fits a within-`(segmentId, parity)` fixed-effects linear drift model (Frisch-Waugh-Lovell) to Stage 3's extracted beat points (`regressWatchBeatPoints`):

    ```math
    r_k = (\text{nominalTimeSec}_k - \text{arrivalTimeSec}_k) \times 1000 = \hat{\beta}_1 \cdot \text{arrivalTimeSec}_k + c_{\text{seg},\text{parity}} + \epsilon_k
    ```

  - Runs a deterministic **LMS/MSAC consensus gate** across same-`(segmentId, parity)` pair hypotheses to reject bumps or edge glitches, then fits centered within-`(segmentId, parity)` OLS on inliers with exact Student-$`t`$ 95% confidence intervals (propagating Stage 0 `clockUncertaintyPpm` in quadrature) and exact Frisch-Waugh-Lovell Beat Error 95% CI combined in quadrature with Stage 3's STFT floor and epoch spread.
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
    │   ├── TimegrapherPage.tsx                     # Polished live Witschi horological timegrapher console ('/')
    │   └── DebugWorkbench.tsx                      # Full multi-stage DSP debug & buffer workbench ('/debug')
    ├── components/
    │   ├── timegrapher/
    │   │   ├── HorologicalMetricsBar.tsx           # Lock/clock badges, period selector, Rate ± CI, Amplitude ± floor & Beat Error ± floor
    │   │   ├── CompactSpectrogram.tsx              # Live 4–16 kHz Mel-scale scrolling spectrogram + hover probe
    │   │   └── TimegrapherWaterfall.tsx            # Stationary sweep-and-overwrite 0x + 1x hardware-style waterfall
    │   ├── SignalAcquisitionPanel.tsx              # Mic connection, live streaming, RecordRTC WAV capture & history
    │   ├── RealtimeSpectrogramPanel.tsx            # Live & buffer Mel-scale 2D STFT spectrogram + spectral profile
    │   ├── SampleClockCalibrationPanel.tsx         # Stage 0: Sample-clock calibration controls & residual trace
    │   ├── SoftSpectralWhiteningPanel.tsx          # Stage 1: Passband & gamma controls
    │   ├── SubEpochFoldingPanel.tsx                # Stage 2: 2xT0 folding, comb cancellation, C2 picker & Radon UI
    │   ├── MicroOnsetFoldPanel.tsx                 # Stage 3 Micro: Repeating 2D epochs, 4-gate CFD onsets & lift-time Δt visualizer
    │   └── WatchTimegrapherRegressionPanel.tsx     # Stage 3/4: Beat extraction, lock timeline & OLS regression UI
    ├── lib/
    │   ├── dsp_pipeline/
    │   │   ├── main.ts                             # DSP pipeline public exports
    │   │   ├── consts.ts                           # Centralized physical, detection, Witschi & locked STFT floor constants
    │   │   ├── types.ts                            # Stages 0–3, Amplitude & PipelineStreamEvent interfaces
    │   │   ├── sharedMath.ts                       # Median, MAD, parabolic refinement, Catmull-Rom & consensus math
    │   │   ├── amplitudeEngine.ts                  # Witschi Standard/Special 1/Special 2 amplitude & 2.5 ms STFT floor engine
    │   │   ├── stage0ClockCalibration.ts           # Stage 0: getOutputTimestamp() polling & fixed-effects OLS drift
    │   │   └── pipeline_2d/
    │   │       ├── main.ts                         # 2D Stages 1–3 & stream processor exports
    │   │       ├── combFilter.ts                   # Period-aware 2D Wiener comb cancellation filter
    │   │       ├── stage1SpectralWhitening.ts      # Stage 1: Causal StreamingSpectralWhitener (2.5 ms Hann STFT + 2D bands)
    │   │       ├── stage2SubEpochFolding.ts        # Stage 2: Sliding 2xT0 folder (1D & 2D Wiener), Radon & templates
    │   │       ├── stage3BeatExtraction.ts         # Stage 3: Circular NCC, 3-state Kalman/PLL & Adaptive 2D Micro onsets
    │   │       └── streamPipeline.ts               # Source-blind TimegrapherStreamProcessor & repeating Micro epoch lifecycle
    │   ├── frontend/
    │   │   ├── main.ts                             # Frontend module unified exports
    │   │   ├── consts.ts                           # Stage 4, measuring period presets & live session retention constants
    │   │   ├── types.ts                            # Stage 4 regression, collation snapshot & telemetry interfaces
    │   │   ├── pipelineCollation.ts                # PipelineCollator (Stage 0 scaling, repeating Micro consensus, reactive amplitude)
    │   │   ├── stage4LinearRegression.ts           # Stage 4: Consensus-gated parity-coupled OLS + Beat Error uncertainty
    │   │   ├── waterfallTrace.ts                   # Continuous shift-free waterfall dot store
    │   │   └── liveTelemetry.ts                    # LiveTelemetryTracker (2048-sample >= 250 Hz FFT & RMS ring)
    │   ├── test_signals/
    │   │   ├── high_snr.wav                        # Real watch acoustic fixture (high SNR)
    │   │   └── low_snr.wav                         # Real watch acoustic fixture (low SNR)
    │   ├── tests/
    │   │   ├── sampleClockCalibration.test.ts      # Stage 0 OLS, step rejection, quantization floor & Stage 4 quadrature
    │   │   ├── dspPrimitives.test.ts               # Shared math, Stage 1–3 primitives & Witschi amplitude / STFT floor tests
    │   │   ├── streamPipeline.test.ts              # Chunk-invariance, 10 escapement suites, repeating epochs, long-run & WAV fixtures
    │   │   ├── frontendCollationAndStage4.test.ts  # Stage 4 OLS, Beat Error uncertainty, PipelineCollator & LiveTelemetryTracker
    │   │   └── waterfallTrace.test.ts              # Continuous waterfall rendering across Micro shifts & Stage 0 locks
    │   ├── audioPlayback.ts                        # Web Audio API playback & requestAnimationFrame playhead tracker
    │   ├── notebookEngine.ts                       # ActiveSignalBuffer ingestion, resampling & 16-bit WAV encoder
    │   ├── recordRtcBridge.ts                      # AudioWorklet + RecordRTC live mic stream & WAV parser
    │   ├── spectrogramEngine.ts                    # Mel-scale STFT matrix builder, colormaps & peak-pooled columns
    │   ├── stdlibRuntime.ts                        # @stdlib, fft.js & Butterworth high-pass filter helpers
    │   ├── syntheticWatchPcm.ts                    # Synthetic mechanical watch acoustic PCM generator
    │   └── watchBph.ts                             # Witschi manual BPH presets, custom range & period/rate conversions
    └── types/                                      # Module type declarations for fft.js, kalman-filter & recordrtc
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

# Run all unit & integration tests across 5 modular suites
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
| **0× (Unfolded)** | 1 cycle | Raw (`333 ms`/cycle) | Visual-only single-cycle matched-filter Tick/Tock detections overlaid underneath folded traces on the Timegrapher waterfall and Stage 3/4 plot (excluded from OLS) |
| **1× (1 block)** | `blockCycles` (default 10) | ~3.3 s | `2,000 Hz` matched-filter NCC + 3-state Kalman/PLL phase, lock state, corridor centers, and **Drift Rate** |
| **Adaptive 2D Micro Epochs** | `2+` blocks (up to `30 s` cap, repeating) | ~6.7–30 s per epoch | Rigid-shifted 2D Wiener fold + 4-gate split-half CFD-35 onsets (`P1..Pk`) → rate-invariant **Beat Error ± STFT floor** & **Witschi Amplitude ± STFT floor** |
