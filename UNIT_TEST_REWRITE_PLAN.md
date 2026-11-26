# Unit Test Rewrite Plan — Streaming DSP Pipeline & Frontend Module

> **Status**: Completed — all 4 modular test suites migrated and verified; legacy monolithic test file and test-only batch wrapper removed.

## Goal

Replace the legacy batch-oriented test file ([`src/lib/tests/timegrapherDSPPipeline.test.ts`](src/lib/tests/timegrapherDSPPipeline.test.ts)) with a clean, modular test suite aligned directly with the new two-module architecture (`src/lib/dsp_pipeline/` ← `src/lib/frontend/`), preserving **100% of existing horological and signal-processing coverage** while adding dedicated streaming, realtime, and collation tests — with zero legacy batch wrappers kept alive.

---

## Target Test File Structure

```text
src/lib/tests/
├── sampleClockCalibration.test.ts        # Stage 0 clock calibration (updated Stage 5 import -> frontend/main)
├── dspPrimitives.test.ts                 # Pure Stage 1, Stage 2, Stage 4 & sharedMath unit tests
├── streamPipeline.test.ts                # Source-blind TimegrapherStreamProcessor integration & realtime suite
└── frontendCollationAndStage5.test.ts    # PipelineCollator, Stage 5 Consensus-Gated OLS & LiveTelemetryTracker
```

Remove the monolithic legacy file `src/lib/tests/timegrapherDSPPipeline.test.ts` once all scenarios below are migrated and passing under `npm test`.

---

## Phase 1: Update Stage 0 Clock Calibration Tests

- **Modify** [`src/lib/tests/sampleClockCalibration.test.ts`](src/lib/tests/sampleClockCalibration.test.ts):
  - Keep all 5 Stage 0 unit tests (`estimateSampleClockDrift`, `segmentContiguousClockPoints`, quantization SE floor, deduplication, `SampleClockCalibrator`) importing from `../dsp_pipeline/main`.
  - Update Test 6 (`Stage 5 propagates stamped clockUncertaintyPpm in quadrature and resamplePcmLinear preserves exact rate`) to import `regressWatchBeatPoints` from `../frontend/main`.

---

## Phase 2: Pure DSP Primitives Suite (`src/lib/tests/dspPrimitives.test.ts`)

Tests low-level mathematical invariants in `src/lib/dsp_pipeline/` directly without full end-to-end boilerplate:

1. **Shared Math (`sharedMath.ts`)**
   - `computeArrayMedian`: empty, small, large (`> 64`), and subarray inputs without mutating source buffers.
   - `findConsensusValue1D`: 1D MSAC consensus center and tie-breaking behavior.
   - `refineParabolicPeakIndex`: strict concavity guard rejecting flat/convex triplets.
2. **Stage 1 Streaming Whitener (`StreamingSpectralWhitener`)**
   - Rayleigh noise constant ($\sigma_k = \operatorname{median}|X| / \sqrt{\ln 2}$), Nyquist/passband clamps, exact window duration (`1.5 ms` vs. `2.5 ms`), and deterministic execution.
   - Warm-up flush on short clips (`< 2.5 s`) vs. steady-state causal `1.25 s` noise-floor updates.
   - Dead-bin protection: band-limited `16 kHz` mic immunity to `-70 dBFS` upper-band whine.
   - `log1p` soft-whitening immunity to intermittent narrowband tones.
   - Local sliding `2.5 s` Rayleigh noise floor recovery after `> 50%` quiet leader + `300×` noise-floor step.
   - Bounded sliding `frameEnvelope` memory cap (`60 s` retention, `15 s` compaction step) advancing `baseFrameIndex` continuously with zero frame loss.
   - Mid-stream `updateParams({ fMinHz, fMaxHz, whiteningGamma })` without resetting `totalFrames` or `baseFrameIndex`.
3. **Stage 2 Folding, Comb Cancellation & Radon (`stage2SubEpochFolding.ts`)**
   - `evaluateTwoPeakConcentration`: accepts Tick+Tock pairs; rejects wide Beat Error, distributed comb teeth, and flat noise; enforces configurable `minPeakSnrDb`, `minTwoPeakConcentration`, `maxBeatErrorMs`, `energyNoiseGateSigma`.
   - `cancelSubPeriodHarmonicComb`:
     - Strips 20-tooth `60 Hz` comb with variable tooth heights while preserving `4×` weaker Tick+Tock.
     - Preserves Tick+Tock for `m = 4` and blocks fake `2m` doubling on odd combs (`m = 3, 5, 15`).
     - Dual combs (`m = 16` + `m = 20`), dual-pulse `60 + 120 Hz` flank-horn avoidance, watch-free `combTemplate`, `> 60%` duty-cycle rescue, and frequency-scaled `deriveCombMaxHarmonic`.
   - `createStage2StreamingFolder` & `executeRadonOnCycleChunk`:
     - Sliding `baseFrameIndex` coordinate indexing produces identical folded profiles before and after ring-buffer compaction.
     - Direct Radon velocity sweep collapses `8` cycles at `+180 s/day`; pre-sweep comb cancellation prevents strong `60 Hz` comb from pulling fast drift to `0`.
     - Intra-cycle drift compensation on `foldedBeatErrorMs` & `parityShiftSec` at `±300 s/day`.
     - Full-precision `cyclePeriodMs`/`tickPeriodMs`, non-wrap-jumping template origin (`extractTemplatesDirectlyFromStage2Fold`), and single-cycle bootstrap clamp.
4. **Stage 4 Primitives (`stage4BeatExtraction.ts`)**
   - 3-state `KalmanFilter` predict and sequential Even/Odd correct mechanics.
   - Circular Pearson NCC (`measureBeatInFoldedProfile`) unbiased peak location and wide multi-click escapement lock (valley at centroid).
   - `pickMicroCrossParityOnsets`: soft-saturated presence cross-correlation and anchored onset foot markers.

---

## Phase 3: Unified Streaming DSP Integration Suite (`src/lib/tests/streamPipeline.test.ts`)

Exercises `TimegrapherStreamProcessor` (`src/lib/dsp_pipeline/streamPipeline.ts`) piped into `PipelineCollator` + `regressWatchBeatPoints` (`src/lib/frontend/main.ts`):

1. **Source-Blindness & Chunk-Size Invariance**
   - Streaming a synthetic watch clip in `128`-sample `AudioWorklet`-sized chunks produces **bit-for-bit identical** Stage 2, Stage 4, and Stage 5 outputs as pushing the entire clip in one `pushPcm(clip)` + `flush()` call.
2. **Core Tracking, Cadence & Interference Rejection (migrated from legacy suite)**
   - Synthetic `21,600 BPH` watch (`+8.5 s/d`, `0.40 ms` BE, injected outlier beat): verifies new Even/Odd beat pairs emit strictly every `ceil(M / 2)` cycles (`M = 5, 9, 15`) and single-cycle blocks (`kalmanBlockCycles = 1`).
   - Empty room noise + `48 Hz` (`m = 16`) and uneven `60 Hz` (`m = 20`) combs remain in `SEARCHING` (`0` locked beats).
   - Clean watch ticks mixed with `48 Hz` and strong `60 Hz` combs suppress combs and lock accurately.
   - Initial room-noise leader (`SEARCHING` self-loop) → acquisition → lock → watch removal at end (trailing `SEARCHING` segment in `lockTimeline`).
   - Causal `pendingUpgrade`: skips half-empty straddling chunk `[0..7]` and locks cleanly on `[4..11]` with all beats inside `[1.4 s, 4.2 s]`.
   - Out-of-band `< 250 Hz` rumble immunity directly on raw PCM (confirming no 250 Hz pre-HPF is needed).
   - Mid-clip dropout + `+80 ms` phase shift + parity swap → lock loss → rewind & Radon re-acquisition → new `segmentId` → unbiased multi-segment OLS.
   - Rate-step tracking without prior-pinned staircase lag.
3. **Asymmetric Escapement Micro $3\times$ Suite (all 10 legacy scenarios migrated)**
   - **Suite 1**: Reversed unlock/drop energy (`0.00 ms` true BE) eliminates `> 1.4 ms` centroid bias while preserving OLS rate.
   - **Suite 2**: Non-zero BE (`0.85 ms` and `2.40 ms`) opposing centroid pull recovered within `0.20 ms`.
   - **Suite 3**: `15 dB` (`5.6×`) Tick/Tock loudness imbalance free of threshold time-walk (`< 0.20 ms`).
   - **Suite 4**: High-beat `36,000 BPH` tight 3-click escapement (`[0, 1.5, 5.0 ms]` reversed) recovers `0.50 ms` BE within `0.20 ms`.
   - **Suite 5**: High drift (`+120 s/day`) + strong `60 Hz` comb de-slopes and cancels comb at `2 kHz`.
   - **Suite 6**: Mid-clip dropout + `+80 ms` phase shift + parity swap aligns Micro onset independently per `segmentId`.
   - **Suite 7**: Short clip (`3.2 s`, `< 3` blocks) partial flush refines BE and rescues missing Tock unlocking via cross-parity.
   - **Suite 8**: Faint Tick unlocking (`+15.3 s/d` real-watch model) avoids `+3.6 ms` impulse jump and skips short trailing partial tail.
   - **Suite 9**: Drifting `60.018 Hz` (`+300 ppm`) dual `60 + 120 Hz` comb cancelled post-fold in `3×` super-fold (`+27.2 s/d`).
   - **Suite 10**: Seamless `2×T_beat` folding eliminates `0 / 2×T_0` wrap-boundary stretch and tear at `±300 s/d`.
4. **Realtime Long-Run & Mid-Stream Reactivity Tests**
   - **Long-Run Cumulative Drift & Memory Cap**: Stream `> 85 s` of synthetic watch PCM at `-250 s/day` and `+250 s/day` (crossing `> 1` full `2×T_0` cycle boundary AND triggering `> 60 s` sliding `frameEnvelope` compaction); verify zero lock loss, nearest-physical-watch-cycle Kalman stepping, bounded memory, and accurate drift rate.
   - **Mid-Stream `updateConfig`**:
     - Changing `bootstrapBeats` (`15 -> 5`), `foldMethod`, `combCancellation`, or Stage 1 `fMinHz`/`fMaxHz`/`whiteningGamma` preserves Kalman lock and collated points while immediately applying new settings to subsequent blocks.
     - Changing `bph` (`21600 -> 28800`) emits `pipeline-reset`, clears collated points, and re-locks onto `28,800 BPH` audio.
   - **Real Fixture Smoke Tests**: Stream [`src/lib/test_signals/high_snr.wav`](src/lib/test_signals/high_snr.wav) and [`src/lib/test_signals/low_snr.wav`](src/lib/test_signals/low_snr.wav) through `TimegrapherStreamProcessor` in `128`-sample chunks and verify lock acquisition and consistent rate/BE against single-shot replay.

---

## Phase 4: Frontend Collation, Stage 5 & Telemetry Suite (`src/lib/tests/frontendCollationAndStage5.test.ts`)

Tests `src/lib/frontend/` in complete isolation from audio capture and React:

1. **Stage 5 Consensus-Gated Parity-Coupled OLS (`stage5LinearRegression.ts`)**
   - LMS/MSAC consensus gate rejects `40%` clustered bumps, single-parity outliers, and E2E `+2.5 ms` nudge.
   - Handles 3-inlier short clips, imbalanced parity, and symmetric all-odd beats cleanly.
   - Preserves `beatIndex` & `parity` on `RawBeatTimestamp[]` and uses unrounded `21,600 BPH` period.
   - Duplicate timestamp safety, large-timestamp `S_xx` cancellation avoidance, Student-$t$ 95% CI calibration, and quadrature `clockUncertaintyPpm` propagation.
   - Multi-segment fixed-effects OLS immunity to `+80 ms` jumps, tiny-BE parity swaps, and singleton segments.
2. **Data Collation (`PipelineCollator`)**
   - **Dynamic Stage 0 Wall-Clock Scaling**: Updating `resolvedClock` (`+50 ppm` / `Auto` / `Manual` / `Bypass`) immediately shifts Stage 5 drift rate by `+4.32 s/day` without re-streaming PCM.
   - **Rolling Horizon & Y-Axis Re-Centering**: Projecting `horizonSec = 15` / `60` on a long drifting session clips points and `lockTimeline` to `[elapsed - H, elapsed]` and re-centers `phaseDeviationMs` around `0 ms` with unbiased drift slope and beat error.
   - **Non-Destructive Micro $3\times$ Shifts**: Upgrading `1× -> 2× -> 3×` super-fold shifts updates Beat Error smoothly while leaving within-segment drift slope strictly invariant.
   - **Partial Flushed Stage 2 Tail Guard**: Tiny `< 50%` flushed Stage 2 tail does not overwrite a full $M$-beat Stage 2 display profile.
   - **Session Beat Cap & Reset**: Enforces `MAX_COLLATED_SESSION_BEATS` gracefully and clears all state on `pipeline-reset` / `reset()`.
3. **Live Stream Telemetry (`LiveTelemetryTracker`)**
   - Computes accurate `>= 250 Hz` Dominant Peak Hz, RMS, Std Dev, elapsed seconds, and total processed samples across `128`-sample chunks and resets cleanly.

---

## Verification Checklist (When Executing This Plan)

- [x] Remove legacy `src/lib/tests/timegrapherDSPPipeline.test.ts`.
- [x] Run `npm test` — all 4 test files pass with 0 failures and 0 skipped tests.
- [x] Run `npm run lint` (`tsc --noEmit`) — 0 TypeScript errors across both `src/` and `src/lib/tests/`.
- [x] Run `npm run build` — clean production bundle.
