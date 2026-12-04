// Turning a capacity report into the words a monitor row has room for.
//
// The vocabulary is `shared/fleetForecast.ts`'s, not a second copy: the same
// refusal reasons are already translated there, and this app has paid once
// already for two screens describing one measurement in two sentences.

import type { CapacityMetric, Forecast, RefusalReason } from '../../../shared/capacity'
import { FORECAST_HORIZON_DAYS } from '../../../shared/capacity'
import type { MessageKey, Translate } from '../../../shared/i18n'

export const CAPACITY_METRIC_LABEL: Record<CapacityMetric, MessageKey> = {
  cpu: 'shared.fleetForecast.metric.cpu',
  memPct: 'shared.fleetForecast.metric.memPct',
  diskPct: 'shared.fleetForecast.metric.diskPct',
  inodePct: 'shared.fleetForecast.metric.inodePct'
}

const REFUSAL_KEY: Record<RefusalReason, MessageKey> = {
  'no-data': 'shared.fleetForecast.refusal.noData',
  stale: 'shared.fleetForecast.refusal.stale',
  'too-few-points': 'shared.fleetForecast.refusal.tooFewPoints',
  'window-too-short': 'shared.fleetForecast.refusal.windowTooShort',
  'already-past': 'shared.fleetForecast.refusal.alreadyPast',
  flat: 'shared.fleetForecast.refusal.flat',
  falling: 'shared.fleetForecast.refusal.falling',
  noisy: 'shared.fleetForecast.refusal.noisy',
  'step-change': 'shared.fleetForecast.refusal.stepChange',
  'beyond-horizon': 'shared.fleetForecast.refusal.beyondHorizon',
  sparse: 'shared.fleetForecast.refusal.sparse'
}

const CONFIDENCE_KEY: Record<'low' | 'medium' | 'high', MessageKey> = {
  low: 'shared.fleetForecast.confidence.low',
  medium: 'shared.fleetForecast.confidence.medium',
  high: 'shared.fleetForecast.confidence.high'
}

/** The whole sentence, for a tooltip or an expanded row. */
export function forecastSentence(t: Translate, metric: CapacityMetric, f: Forecast): string {
  const what = t(CAPACITY_METRIC_LABEL[metric])
  if (f.ok) {
    return t('shared.fleetForecast.rowCrossing', {
      what,
      threshold: f.threshold,
      days: f.days,
      hours: Math.max(1, Math.round((f.to - f.from) / 3_600_000)),
      confidence: t(CONFIDENCE_KEY[f.confidence])
    })
  }
  if (f.reason === 'already-past') return t('shared.fleetForecast.rowOver', { what })
  return t('shared.fleetForecast.rowRefused', { what, why: t(REFUSAL_KEY[f.reason]) })
}

/** Terse reasons for a chip; the full sentence is the tooltip's job. */
const QUIET_KEY: Record<RefusalReason, MessageKey> = {
  'no-data': 'monitor.capacity.quiet.noData',
  stale: 'monitor.capacity.quiet.stale',
  'too-few-points': 'monitor.capacity.quiet.notEnoughHistory',
  'window-too-short': 'monitor.capacity.quiet.notEnoughHistory',
  'already-past': 'monitor.capacity.quiet.alreadyPast',
  flat: 'monitor.capacity.quiet.flat',
  falling: 'monitor.capacity.quiet.falling',
  noisy: 'monitor.capacity.quiet.noisy',
  'step-change': 'monitor.capacity.quiet.stepChange',
  'beyond-horizon': 'monitor.capacity.quiet.beyondHorizon',
  sparse: 'monitor.capacity.quiet.sparse'
}

/**
 * The compact form a chip has room for: a date when there is one, the reason
 * when there is not.
 *
 * `full` / `busy` / `inodes` are three separate sentences in the locale packs
 * because "Full in 11 days", "Busy in 11 days" and "Out of inodes in 11 days"
 * are not interchangeable — a CPU does not fill up.
 */
export function forecastShort(t: Translate, metric: CapacityMetric, f: Forecast): string {
  if (!f.ok) {
    return f.reason === 'beyond-horizon'
      ? t(QUIET_KEY[f.reason], { days: FORECAST_HORIZON_DAYS })
      : t(QUIET_KEY[f.reason])
  }
  const span =
    f.days < 1
      ? t('monitor.capacity.span.hours', { hours: Math.max(1, Math.round(f.days * 24)) })
      : t('monitor.capacity.span.days', { days: Math.floor(f.days) })
  if (metric === 'cpu') {
    return f.days < 1
      ? t('monitor.capacity.fill.busyWithinDay')
      : t('monitor.capacity.fill.busyIn', { span })
  }
  if (metric === 'inodePct') {
    return f.days < 1
      ? t('monitor.capacity.fill.inodesWithinDay')
      : t('monitor.capacity.fill.inodesIn', { span })
  }
  return f.days < 1 ? t('monitor.capacity.fill.fullWithinDay') : t('monitor.capacity.fill.fullIn', { span })
}

/** Human window label, for the card's header. */
export function windowLabel(t: Translate, days: number): string {
  return days === 1 ? t('monitor.capacity.window.day') : t('monitor.capacity.window.days', { days })
}
