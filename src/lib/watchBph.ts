export const COMMON_WATCH_BPH_PRESETS = [12000, 14400, 18000, 19800, 21600, 25200, 28800, 36000, 43200] as const;

export const MIN_WATCH_BPH = 3600;
export const MAX_WATCH_BPH = 72000;

export function sanitizeWatchBph(bph?: number): number {
  if (bph === undefined || !Number.isFinite(bph) || bph <= 0) return 0;
  return Math.max(MIN_WATCH_BPH, Math.min(MAX_WATCH_BPH, Math.round(bph)));
}

export function isPresetWatchBph(bph: number): boolean {
  return (COMMON_WATCH_BPH_PRESETS as readonly number[]).includes(bph);
}

export function bphToTickPeriodMs(bph: number): number {
  const valid = sanitizeWatchBph(bph);
  return valid > 0 ? 3600000 / valid : 0;
}
