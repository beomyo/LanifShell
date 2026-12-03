/**
 * How often the live host monitor polls.
 *
 * A setting rather than a constant because the same two seconds is wrong at
 * both ends of the range: on a metered link every poll is an exec channel on
 * the connection the terminal is typing over, and someone watching a build
 * wants a faster refresh than someone glancing at a dashboard.
 *
 * The minimum is 2 seconds on purpose. CPU is a delta against the previous
 * sample, and the sampler refuses to divide a window shorter than
 * MIN_CPU_WINDOW_MS (2 000 ms) — polling faster would not produce fresher
 * numbers, it would alternate them with nulls while the base is held.
 */
export const MONITOR_REFRESH_DEFAULT_MS = 2_000
export const MONITOR_REFRESH_MIN_MS = 2_000
export const MONITOR_REFRESH_MAX_MS = 60_000

/** Offered by the settings control, in seconds. */
export const MONITOR_REFRESH_OPTIONS = [2, 3, 5, 10, 15, 30, 60] as const

/** Coerce anything that reached settings — a file on disk, an old build — into
 *  a poll interval the sampler can actually honour. */
export function clampMonitorRefresh(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : MONITOR_REFRESH_DEFAULT_MS
  return Math.min(MONITOR_REFRESH_MAX_MS, Math.max(MONITOR_REFRESH_MIN_MS, Math.round(n)))
}
