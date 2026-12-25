import { useMemo } from 'react'
import { PlugZap } from 'lucide-react'
import { Sparkline } from '../common/Sparkline'
import { useT } from '../../lib/i18n'
import { clsx } from '../../lib/format'
import { formatWatts, labelPowerReadings } from '../../lib/power'
import { powerTotal, type PowerMetrics } from '../../../../shared/power'

/**
 * The power KPI tile in the live overview.
 *
 * Shown only when the host reported at least one power source, so a VM or a
 * machine with no RAPL, hwmon sensor, NVIDIA GPU or battery keeps the plain
 * four-tile overview rather than a tile full of dashes. The headline is a
 * measured total (PSYS alone when the platform exposes it, otherwise the sum
 * of the parts); the rows below are each hardware source the host names.
 * Batteries are listed but left out of the total unless nothing else answered,
 * because a charging battery is power going in, not the machine's draw.
 */
export function PowerTile({
  power,
  history,
  compact = false
}: {
  power: PowerMetrics
  /** Recent total-watts history, nulls where no reading existed yet. */
  history: (number | null)[]
  /** Slightly shorter variant for narrow layouts. */
  compact?: boolean
}): React.JSX.Element {
  const t = useT()
  const rows = useMemo(() => labelPowerReadings(t, power.readings), [t, power.readings])
  const total = powerTotal(power.readings)
  const measured = rows.some((r) => r.watts !== null)
  const spark = history.map((v) => v ?? 0)
  const battery = rows.find((r) => r.kind === 'battery')
  const batteryPct = battery?.batteryPct ?? null
  const batteryStateKey = battery?.batteryState
  const batteryState =
    batteryStateKey && batteryStateKey !== 'unknown'
      ? t(`panel.monitor.power.batteryState.${batteryStateKey}` as never)
      : ''

  return (
    <div
      className={clsx('mon-kpi', 'mon-kpi-power', compact && 'compact')}
      style={{ borderTopColor: 'var(--info)' }}
      title={t('panel.monitor.power.note')}
    >
      <div className="mon-kpi-head">
        <span className="row" style={{ gap: 4, minWidth: 0 }}>
          <PlugZap size={12} /> {t('panel.monitor.power.title')}
        </span>
        {batteryPct !== null && (
          <span
            className="mon-kpi-head-detail mono"
            title={batteryState ? `${batteryState} · ${batteryPct}%` : `${batteryPct}%`}
          >
            {batteryState ? `${batteryState} ` : ''}
            {batteryPct}%
          </span>
        )}
        <span className="spacer" />
        <b className="mono" style={{ color: total === null ? 'var(--text-faint)' : 'var(--text)' }}>
          {total === null ? '—' : formatWatts(total)}
        </b>
      </div>

      {measured ? (
        <Sparkline data={spark} color="var(--info)" height={compact ? 18 : 22} fill={false} />
      ) : (
        <span className="faint rp-small mon-kpi-power-note">
          {t('panel.monitor.power.notMeasured')}
        </span>
      )}

      <div className="mon-kpi-power-list mono">
        {rows.map((r) => (
          <div className="mon-kpi-power-row" key={r.id} title={r.detail ?? undefined}>
            <span className="mon-kpi-power-name ellipsis">{r.label}</span>
            {r.limitWatts != null && (
              <span className="mon-kpi-power-limit faint">
                {t('panel.monitor.power.limit', { w: formatWatts(r.limitWatts) })}
              </span>
            )}
            <span
              className={clsx(
                'mon-kpi-power-watts',
                r.kind === 'battery' && 'faint',
                r.watts === null && 'faint'
              )}
            >
              {r.watts === null ? '—' : formatWatts(r.watts)}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
