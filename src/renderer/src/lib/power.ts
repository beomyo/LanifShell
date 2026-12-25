import type { PowerKind, PowerMetrics, PowerReading } from '../../../shared/power'
import type { Translate } from '../../../shared/i18n'

export type TT = Translate

/** Watts with one decimal under 100 W, whole watts above — a 12.3 W idle
 *  package is worth a decimal, a 250 W server is not. */
export function formatWatts(w: number | null | undefined): string {
  if (w === null || w === undefined || !Number.isFinite(w)) return '—'
  if (w >= 1000) return `${(w / 1000).toFixed(2)} kW`
  return w < 100 ? `${w.toFixed(1)} W` : `${Math.round(w)} W`
}

export interface LabeledPowerReading extends PowerReading {
  /** Localized row label, e.g. "CPU 1", "GPU · RTX 4090", "电池 BAT0". */
  label: string
}

/**
 * Turn raw readings into rows with display labels.
 *
 * CPU packages are numbered in the order the kernel lists them; GPUs and
 * sensors keep the driver's model/chip name (the most useful identifier) with
 * an ordinal fallback. Order within a kind follows the original readings so a
 * row never swaps places between polls.
 */
export function labelPowerReadings(t: TT, readings: readonly PowerReading[]): LabeledPowerReading[] {
  let cpu = 0
  let gpu = 0
  let sensor = 0
  return readings.map((r) => {
    let label: string
    switch (r.kind) {
      case 'cpu':
        cpu += 1
        label = t('panel.power.label.cpu', { n: cpu })
        break
      case 'psys':
        label = t('panel.power.label.psys')
        break
      case 'dram':
        label = t('panel.power.label.dram')
        break
      case 'gpu':
        gpu += 1
        label = r.name || t('panel.power.label.gpu', { n: gpu })
        break
      case 'sensor':
        sensor += 1
        label = r.name || t('panel.power.label.sensor', { n: sensor })
        break
      case 'battery':
        label = t('panel.power.label.battery', { name: r.name || 'BAT' })
        break
      default:
        label = r.name
    }
    return { ...r, label }
  })
}

export function powerKindLabel(t: TT, kind: PowerKind): string {
  return t(`panel.power.kind.${kind}` as never)
}

/** True when there is at least one source to show. */
export function hasPower(p: PowerMetrics | null | undefined): p is PowerMetrics {
  return !!p && p.available && p.readings.length > 0
}
