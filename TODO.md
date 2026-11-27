# Adaptive 2D Super-Fold & Leading-Edge Beat Error Redesign — TODO

## 1. Motivation & Root Causes Addressed

Analysis of the Stage 4 Micro Beat Error extractor (fixed `3×` super-fold + soft-saturated cross-parity `xcorr`) exposed five failure modes:

1. **1-Peak False High Confidence**: When SNR is low enough that only one click per Tick/Tock survives, `pickMicroCrossParityOnsets` correlates the two lone peaks at `xcorrSimilarity ≈ 0.95 >= 0.35`, marking a potentially `10 ms`-wrong Beat Error (e.g. Even P1 vs. Odd P3) as `highConfidence`.
2. **2-on-3 Lag Slip & 1-on-1 Hijack**: The `0.12 * maxEx` saturation floor in cross-parity `xcorr` permanently locks into a 1-click lag slip on equidistant reversed escapements (`[0, 4, 8] ms`) even at high SNR (`K = 194` cycles, `Z > 1,300σ`).
3. **Comb-Shrinkage MAD Collapse**: Zero-clamping comb shrinkage zeroes quiet bins `<= cUp`. On comb-heavy recordings like `low_snr.wav`, hundreds of quiet bins collapse to `0`, distorting `bgSigma` in Micro onset picking.
4. **Co-Axial Structural Asymmetry**: Cross-parity `xcorr` assumes Tick and Tock have matching click counts/spacings. On Co-Axial escapements (direct vs. indirect impulse, e.g. `2v3` or `3v4` clicks), cross-parity `xcorr` biases Beat Error by `+1.5–3.9 ms`.
5. **Long-Window Rate-Wander Smear**: A single linear de-sloped re-fold over long windows smears weak `P1` clicks by `~7×` under `±6 s/day` rate wander and collides with Stage 1's 60 s envelope retention cap.

### Locked Design Constraints
- **Domain**: Strictly `2,000 Hz` STFT (`128`-pt Hann, `hop = 24`). No 48 kHz short-window time-domain envelopes (empirically noisier than `1×` `2,000 Hz` STFT).
- **Unified Passband (Updated)**: The 2D rolling ring shares Stage 1's unified `fMinHz..fMaxHz` passband (default `4,000–16,000 Hz`, `~33` bins at 48 kHz) rather than maintaining a separate `2–18 kHz` band, keeping one Rayleigh noise tracker and lower CPU/memory footprint.
- **Least-Heuristic / First-Principles**: Pure independent `CFD-50` leading-edge picker (**Option 2**) with **no** trailing-edge missing-P1 geometry veto and **no** escapement-mode toggle (works uniformly for Swiss Lever and Co-Axial).
- **Adaptive Horizon Cap**: Hard cap at **`T_max = 30 s`** per locked segment.
- **Pure Fallback Policy**: Whenever confidence is low (including if unresolved at `30 s`), fall back cleanly to **Macro Centroid Beat Error** (`deltaEvenSec = 0, deltaOddSec = 0`). `low_snr.wav` must be flagged `low` confidence.

---

## 2. Unified Architecture Overview & Current Status

The pipeline splits cleanly between **`SEARCHING` (1D Radon)** and **`LOCKED` (Unified Fast 2D `1×` + [Deferred] O(1) Split-Half Adaptive Micro)**:

```text
Raw 48 kHz PCM
  │
  ▼
Stage 1: StreamingSpectralWhitener (128-pt Hann, hop = 24 -> 2,000 Hz)  [DONE]
  ├─► 1D Envelope Ring (fMinHz..fMaxHz, log1p * |Z|, 60 s)
  │     ├─► Stage 2 Radon [SEARCHING]: 1D + hard cUp comb (combFilter.ts)           [DONE]
  │     ├─► 0x Unfolded Visual Beats: per-cycle known-harmonic comb + 3ms/0.45 NCC  [DONE]
  │     └─► Stage 4 Micro 3x Super-Fold (current pickMicroCrossParityOnsets)        [TEMPORARY — DEFERRED]
  │
  └─► Rolling 2D Passband Ring (unified fMinHz..fMaxHz, ~33 bins, 12s+4s Float32)   [DONE]
        │  stores per-bin soft-whitened log1p(u^2 / sqrt(u^2 + gamma^2))
        ▼
Stage 4 [LOCKED]: Shared-Harmonic Fast 2D 1x Block Fold                             [DONE]
  │  1. Detect 0-ppm stationary comb harmonics `preHarms` ONCE on 1D broadband mean
  │  2. Per active bin b: subtract unbiased `cMed` ONLY for `preHarms`, fold de-sloped w/ 10%-trimmed mean
  │  3. Detect post-fold comb harmonics `postHarms` ONCE on 1D sum -> per-bin unbiased `cMed` ONLY for `postHarms`
  │
  ├──► Macro 1x Tracking & Stage 5 OLS Rate                                         [DONE]
  │      • On Block 0 lock commit: learn & FREEZE `wienerW_1x[b] = SNR_b / (SNR_b + 1)` (w/ 2-SE null gate)
  │      • Re-slice FROZEN 2D `(evenTemplate, oddTemplate)` from Block 0 (prevents centroid drift -> unbiased OLS rate)
  │      • Lock-drop safeguard: `ncc >= 0.60` + `crestSigma >= 3.5` (STAGE4_LOCKED_MIN_CREST_SIGMA)
  │
  └──► Adaptive Micro Beat Error (O(1) Split-Half 2D Accumulator, cap = 30 s)       [TODO — DEFERRED]
         • Rigid-shift each locked 2D 1x block by Kalman-tracked block phase -> zero rate-wander smear!
         • Stack interleaved blocks into split-half 2D buffers (F_2D_A, F_2D_B)
         • Refine `wienerW_micro[b] = SNR_b / (SNR_b + 1)` online as SNR builds
         • Normalize bins & final profile with comb-immune split-half noise:
             sigma_split = 0.5 * MAD_sigma(F_A - F_B),  sigma = max(MAD_sigma(bg), sigma_split)
         • Run Pure Independent CFD-50 Picker + 4 Statistical Confidence Gates:
             ├─► All 4 gates PASS -> emit `high` confidence onset shift & freeze Micro for segment
             └─► Any gate FAILS  -> keep folding up to 30 s; emit Macro Centroid fallback (`delta = 0`, `low`)
```

---

## 3. Option 2 Leading-Edge Picker & 4 First-Principles Confidence Gates (Deferred)

### Pure Independent `CFD-50` Leading-Edge Picker
Applied independently to Even and Odd corridors (`±18 ms` around Macro centroids):
1. Z-normalize corridor by `(prof - bgMed) / sigma` using comb-immune `sigma = max(MAD_sigma(bg), 0.5 * MAD_sigma(bg_A - bg_B))`.
2. Light 3-tap smooth `[0.2, 0.6, 0.2]` for sub-bin rising-edge interpolation.
3. Detect local peaks meeting:
   - Height `>= zDet` (`4.5σ` on full fold — Sidak extreme-value threshold for `~25` independent `2.5 ms` cells at `α ≈ 1e-3`; `zDet / sqrt(2)` on split halves $F_A, F_B$ so marginal peaks do not flicker).
   - Prominence `>= 2.5σ` (or adjacent valley `<= 1.5σ`).
   - Minimum inter-peak spacing `>= 1.5 ms`.
4. Pick the earliest peak (`P1`) and interpolate its rising-edge **`CFD-50`** crossing at `base + 0.5 * (peakZ - base)` where `base = max(0, leftValleyMin)`.

### The 4 Statistical Confidence Gates (All 4 Required for `high` Confidence)
| # | Gate | Metric & Threshold | What It Catches |
| :-: | :--- | :--- | :--- |
| **1** | **Split-Half Stability** | `\|BE_A - BE_B\| <= 0.25 ms` **AND** `min(rHalfLog_E, rHalfLog_O) >= 0.90` | Unstable/flickering `P1` picks across odd/even block halves (`low_snr.wav`: `8.60 ms` vs. `0.00–0.03 ms` on clean signals). |
| **2** | **Pre-Onset Null Test ($H_0$)** | On `[-10.0 ms .. -2.5 ms]` before picked `P1` `CFD-50`: `preCoincZ = max min(Z_A, Z_B) <= 2.2σ` **AND** `preCrossZ = sum(Z_A * Z_B) / sqrt(M * 2.5) <= 2.5` | Hidden sub-threshold `P1` lurking ahead of a picked `P2`/`P3` (`low_snr.wav`: `(4.5, 2.6)/(10.4, 2.8)`; `S1 @ 10 s`: `(0.9, 3.1)/(0.5, 5.2)` vs. valid picks `<= 1.4 / <= 0.9`). |
| **3** | **Click Count & Dynamic-Range Power Check** | `min(N_E, N_O) >= 2`; if `N == 2` on a parity, require `Z_max >= 50σ` on that parity | Rules out 1-click ambiguity (`S8` → Centroid) and buried `-20 dB` `P1` in low-SNR 2-peak folds (`low_snr.wav`: `N_O = 2, Z_max = 14σ → LOW`; `CoAx-4`: `N_E = 2, Z_max = 295σ → HIGH`). |
| **4** | **Background Cleanliness** | Quiet inter-beat `bgMaxZ <= 4.0σ` | Uncancelled comb teeth or clutter leaking into the onset corridor (`low_snr.wav`: `4.9σ` vs. `2.3–3.4σ` on clean signals). |

---

## 4. Benchmark Highlights

### Implemented Unified-Passband Locked `1×` 2D Results (`4–16 kHz` Unified Ring)
| Fixture | Drift Rate | Inlier Jitter RMS | Min / Mean NCC | `C2` | CPU / 3.3 s block |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`high_snr.wav`** (`21.4 s`, `14/14` locked) | `+52.70 s/d` | `0.104 ms` | **`0.930` / `0.957`** | `0.998` | `96.7 ms` |
| **`low_snr.wav`** (`24.0 s`, `14/14` locked) | `+10.79 s/d` | `0.106 ms` | **`0.648` / `0.795`** | `0.928` | `98.7 ms` |

### Target Adaptive Micro Option 2 Outcomes (Pre-Implementation Validation, Deferred)
- **`high_snr.wav` (`10 s`)**: `HIGH` confidence, `BE ≈ 1.05 ms`, `dBE_AB ≤ 0.03 ms`.
- **`low_snr.wav` (`24 s`)**: `LOW` confidence (flagged by all 4 gates) → clean **Macro Centroid** fallback.
- **Weak Opposite P1 (`S1`)**: `LOW` at `10 s` (caught by Gate 2 pre-onset null test) → keeps folding → `HIGH` by `30 s` (`BE ≈ 0.30 ms`).
- **Equidistant Reversed `[0, 4, 8] ms` (`S3`)**: `HIGH` confidence, zero lag slip.
- **Co-Axial `25.2k 3v4` & `28.8k 2v3`**: `HIGH` confidence, `0.01–0.04 ms` error with no escapement toggle.
- **True 1-Click `15 dB` (`S8`)**: `LOW` confidence (Gate 3 `N = 1`) → clean **Macro Centroid** fallback.

---

## 5. Implementation Checklist

### Completed — Comb Cleanup & Locked `1×` 2D Pipeline
- [x] **Standalone Comb Filter (`src/lib/dsp_pipeline/combFilter.ts`)**:
  - Extracted minimal order-statistic comb filter (`cancelSubPeriodHarmonicComb`) out of `stage2SubEpochFolding.ts`, removing `applyAdaptiveCombShrinkage`, the 4-branch `0.75` tie-breaker, and ~14 internal heuristic constants.
  - Restored `q05..q20` + lower-25% MAD `1.8×` quiet-floor rescue and raised `ACTIVE_TOOTH_FLOOR_SIGMA` to `1.5`.
  - Added per-cycle `cancelKnownCombHarmonics` (used on unclamped `0×` cycles and post-fold 1D residual mop-up) and tightened `0×` visual gates (`STAGE4_UNFOLDED_MIN_NCC = 0.45`, `STAGE4_UNFOLDED_SEARCH_RADIUS_MS = 3.0`).
  - Added unbiased per-bin `extractCombMedianForHarmonics` and `subtractUnbiasedCombForHarmonics` (`- cMed`, no zero-clamping).
- [x] **Phase 0 (Locked `1×` Watch-Removal Safeguard)**:
  - Verified `STAGE4_LOCKED_MIN_CREST_SIGMA = 3.5` alongside `ncc >= 0.60` drops lock cleanly to `'searching'` when the watch is removed under an ongoing 60 Hz comb.
- [x] **Phase 1 (Locked `1×` 2D Constants & Types)**:
  - Added `STREAM_2D_RING_RETENTION_SEC = 12`, `STREAM_2D_RING_COMPACT_STEP_SEC = 4`, `STAGE2_2D_TRIM_FRACTION = 0.1`, `STAGE2_WIENER_BEAT_CORRIDOR_MS = 14.0`, `STAGE2_WIENER_BG_EXCLUSION_MS = 24.0`, and `STAGE4_LOCKED_MIN_CREST_SIGMA = 3.5` in `consts.ts`.
  - Added `Stage1Passband2DView` (optional `passband2D` on `Stage1WhiteningInput`) and `Stage2Fold2DResult` in `types.ts`.
- [x] **Phase 2 (`src/lib/dsp_pipeline/stage1SpectralWhitening.ts`)**:
  - Added unified-passband bounded `Float32Array` rolling 2D ring buffer (`ring2D`, `12 s + 4 s`, synced with `baseFrameIndex2D` / `totalFrames`) storing per-bin `log1p(u^2 / sqrt(u^2 + gamma^2))`.
  - Preserved 1D `envBuf` untouched for Stage 2 Radon `SEARCHING`, `0×` visual beats, and deferred 1D Micro.
  - Verified chunk-size invariance, deterministic compaction, `reset()`, and seamless mid-stream `updateParams()`.
- [x] **Phase 3 (`src/lib/dsp_pipeline/stage2SubEpochFolding.ts`)**:
  - Implemented `computeWatchCaseWienerWeights` ($w_b = \text{SNR}_b / (\text{SNR}_b + 1)$ with finite-sample 2-SE variance-ratio null gate) and `collapse2DWithWeights`.
  - Implemented `foldCycleWindow2D` with precomputed Catmull-Rom stencil, 1D shared harmonic discovery (`preHarms` & `postHarms`), per-bin unbiased `- cMed` subtraction, 10%-trimmed mean folding, and 1D fallback.
- [x] **Phase 4a (`src/lib/dsp_pipeline/streamPipeline.ts` — Locked `1×` Macro)**:
  - Learned & froze `frozenWienerEffWeights` and re-sliced frozen 2D-Wiener `(evenTemplate, oddTemplate)` on Radon Block 0 lock commit.
  - Wired `processLockedBlock` through `foldCycleWindow2D` with `crestSigma >= 3.5` watch-removal lock-drop gate and seamless re-learning on mid-stream passband resize.
- [x] **Phase 6a (2D `1×` Unit, Integration & Fixture Verification)**:
  - Added tests for 2D ring compaction/chunk-invariance/resize, unbiased `- cMed` + Wiener bin isolation, and watch-removal under 60 Hz comb (`62/62` tests passing, `lint` & `build` green).

---

### Remaining — Adaptive Micro Beat Error Redesign (Deferred)

#### Phase 0: Pre-Implementation Beat Error Edge-Case Checks
- [ ] Verify **`CFD-25` vs. `CFD-50`** on tight `36,000 BPH` `[0, 1.5, 5.0] ms` bursts (compare rising-edge bias vs. noise jitter).
- [ ] Audit existing tests in `src/lib/tests/streamPipeline.test.ts` (specifically `Asymmetric Escapement 7` with dead-silent Odd P1, and assertions referencing fixed `3×` super-fold or `xcorrSimilarity`).

#### Phase 1b: Micro Constants & Type Contracts
- [ ] **`src/lib/dsp_pipeline/consts.ts`**:
  - Add Adaptive Micro hard cap (`STAGE4_MICRO_MAX_DURATION_SEC = 30.0`, min split-half blocks `>= 2`).
  - Add Option 2 `CFD-50` & 4-gate constants (`zDet = 4.5`, prominence `2.5`, min peak spacing `1.5 ms`, `beDiffAB <= 0.25 ms`, `rHalfLog >= 0.90`, pre-onset window `[-10.0, -2.5] ms`, `preCoincZ <= 2.2`, `preCrossZ <= 2.5`, 2-peak dynamic range `Z_max >= 50`, `bgMaxZ <= 4.0`).
- [ ] **`src/lib/dsp_pipeline/types.ts`**:
  - Extend `MicroOnsetFoldSnapshot`, `Stage4MicroEvent`, `MicroPassShift`, and `WatchBeatPointExtractionResult` with adaptive accumulation metadata (`accumulatedBlocks`, `accumulatedDurationSec`, `isConverged`), split-half stability (`splitHalfBeatErrorDiffMs`, `splitHalfLogCorr`), pre-onset null metrics (`preOnsetCoincZ`, `preOnsetCrossZ`), detected click counts (`evenPeakCount`, `oddPeakCount`), background `bgMaxZ`, and `confidenceReason` / `fallbackToCentroid`.

#### Phase 4b: O(1) Split-Half Micro Accumulator & Option 2 Picker
- [ ] **`src/lib/dsp_pipeline/stage4BeatExtraction.ts`**:
  - Replace `pickMicroCrossParityOnsets` with `pickMicroLeadingEdgeOnsets` implementing pure independent `CFD-50` picking + split-half noise estimation + all 4 statistical confidence gates.
  - Add `AdaptiveMicro2DAccumulator` class/helper maintaining `O(1)` split-half 2D buffers (`F_2D_A`, `F_2D_B`, counts `nA`, `nB`, running `wienerW_micro` beat/quiet power accumulators), rigid-shifting incoming 2D `1×` blocks by Kalman block phase before stacking.
- [ ] **`src/lib/dsp_pipeline/streamPipeline.ts`**:
  - Feed `foldRes.binProfiles` (raw unbiased 2D `1×` block already computed in `processLockedBlock`) directly into the active segment's `AdaptiveMicro2DAccumulator` until either all 4 confidence gates pass (early freeze) or `30 s` is reached (removing the separate 1D `3×` super-fold call).
  - Emit `stage4-micro` updates with `deltaEvenSec = 0, deltaOddSec = 0` whenever `!highConfidence` (pure Macro Centroid fallback), and apply onset shifts strictly when `highConfidence === true`.
  - Reset `AdaptiveMicro2DAccumulator` cleanly on lock loss / new segment / passband bin-count change.

#### Phase 5: Frontend Collation & Visualization
- [ ] **`src/lib/frontend/pipelineCollation.ts`**:
  - Update `stage4-micro` ingestion and segment shift projection to support adaptive per-segment accumulation updates and pure Centroid fallback when `!highConfidence`.
  - Expose new confidence & split-half diagnostic fields on `WatchBeatPointExtractionResult`.
- [ ] **`src/components/MicroOnsetFoldPanel.tsx`**:
  - Render adaptive accumulation progress (`K cycles / T s` up to `30 s`), `CFD-50` onset markers on the 2D Wiener-collapsed profile, and a clear status badge distinguishing `High Confidence (CFD-50 Onset)` vs. `Low Confidence (Macro Centroid Fallback)` with gate diagnostics.

#### Phase 6b: Micro Unit Tests, Acoustic Fixtures & Build Verification
- [ ] **`src/lib/tests/dspPrimitives.test.ts`**:
  - Unit test `AdaptiveMicro2DAccumulator` rigid-shift stacking, split-half noise estimation, `CFD-50` picker accuracy, and each of the 4 confidence gates in isolation.
- [ ] **`src/lib/tests/streamPipeline.test.ts`**:
  - Verify `high_snr.wav` (`high` confidence, `BE ≈ 1.05 ms`) and `low_snr.wav` (`low` confidence → Centroid fallback).
  - Add regression cases for equidistant reversed `[0, 4, 8] ms`, weak-P1 30 s convergence, true 1-click Centroid fallback, and Co-Axial `2v3`/`3v4` escapements.
- [ ] Run full verification suite (`npm test`, `npm run lint`, `npm run build`).
