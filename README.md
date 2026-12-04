# Timegrapher

A browser-based acoustic timegrapher for mechanical watches, designed to work reliably in **low-SNR environments**—such as noisy rooms, built-in laptop/phone microphones, and everyday mics without a dedicated piezo clip or soundproof box.

## What It Measures

- **Rate** (±s/day with 95% CI, corrected for microphone sample-clock drift)
- **Beat Error** (ms)
- **Amplitude**
- **Live Waterfall & Spectrogram** (`4–16 kHz` escapement passband)

## Built for Low-SNR Environments

- **Unprocessed 48 kHz PCM capture** — disables browser voice processing (AGC, echo cancellation, noise suppression) that normally wipes out faint watch ticks.
- **Spectral whitening & comb cancellation** — isolates high-frequency escapement transients while suppressing room rumble, narrowband hums, and 60/120 Hz interference.
- **Synchronous multi-cycle folding & PLL lock** — records ticks across multiple cycles and folds them coherently with a Kalman filter so faint signals emerge cleanly from noisy backgrounds.
- **Outlier-resistant regression**

## Quick Start

```bash
npm install
npm run dev
```

Open `http://localhost:3000/timegrapher/` (or `http://localhost:3000/timegrapher/debug` for the stage-by-stage DSP workbench).

## Architecture & Details

See [STRUCTURE.md](STRUCTURE.md) for the full DSP pipeline breakdown, project layout, and scripts.
