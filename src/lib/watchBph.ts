export const COMMON_WATCH_BPH_PRESETS = [18000, 19800, 21600, 25200, 28800, 36000] as const;

export function sanitizeWatchBph(bph?: number): number {
  if (bph === undefined || !Number.isFinite(bph) || bph <= 0) return 0;
  return Math.max(3600, Math.min(144000, Math.round(bph)));
}

export function bphToTickPeriodMs(bph: number): number {
  const valid = sanitizeWatchBph(bph);
  return valid > 0 ? 3600000 / valid : 0;
}

export function bphToTickRateHz(bph: number): number {
  const valid = sanitizeWatchBph(bph);
  return valid > 0 ? valid / 3600 : 0;
}
