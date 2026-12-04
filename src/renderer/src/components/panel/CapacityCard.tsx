import { TrendingUp } from 'lucide-react'
import { TrendChart } from '../common/TrendChart'
import { useT } from '../../lib/i18n'
import { clsx } from '../../lib/format'
import { CAPACITY_METRIC_LABEL, forecastSentence, forecastShort, windowLabel } from '../../lib/capacity'
import type { CapacityState } from '../../hooks/useCapacityReport'
import type { CapacityMetric, Forecast, Trend } from '../../../../shared/capacity'

/**
 * What is going to run out on this host, and when.
 *
 * Every number here is derived from samples the fleet sampler already writes;
 * opening this panel starts nothing. That is why a host added ten minutes ago
 * shows "not enough history yet" rather than a made-up date — the refusal
 * vocabulary is the feature, not an error state.
 */
export function CapacityCard({
  state,
  windowDays,
  onWindowChange
}: {
  state: CapacityState
  windowDays: number
  onWindowChange: (days: number) => void
}): React.JSX.Element {
  const t = useT()
  const { report, loading, error, unavailable } = state

  return (
    <section className="rp-card mon-capacity">
      <h4>
        <TrendingUp size={13} /> {t('panel.monitor.capacity')}
        <span className="spacer" />
        <span className="segment">
          {[1, 7].map((d) => (
            <button
              key={d}
              className={clsx('seg-btn', windowDays === d && 'active')}
              onClick={() => onWindowChange(d)}
            >
              {windowLabel(t, d)}
            </button>
          ))}
        </span>
      </h4>

      {unavailable ? (
        <span className="faint rp-small">{t('monitor.capacity.noBridge')}</span>
      ) : error ? (
        <span className="faint rp-small">{t('monitor.capacity.storeFailed')}</span>
      ) : loading && !report ? (
        <span className="faint rp-small">{t('monitor.capacity.reading')}</span>
      ) : !report || report.trends.length === 0 ? (
        <div className="col" style={{ gap: 3 }}>
          <span className="faint rp-small">{t('monitor.capacity.noHistory.subject')}</span>
          <span className="faint rp-small">{t('monitor.capacity.noHistory.note')}</span>
        </div>
      ) : (
        <div className="col mon-scroll" style={{ gap: 9 }}>
          {report.trends.map((trend) => (
            <TrendRow key={trend.metric} trend={trend} from={report.from} to={report.to} />
          ))}
        </div>
      )}

      {report && report.trends.length > 0 && (
        <span className="faint rp-small mon-capacity-note">{t('monitor.capacity.about')}</span>
      )}
    </section>
  )
}

function TrendRow({
  trend,
  from,
  to
}: {
  trend: Trend
  from: number
  to: number
}): React.JSX.Element {
  const t = useT()
  const f: Forecast | null = trend.forecast
  const latest = trend.latest
  const label = t(CAPACITY_METRIC_LABEL[trend.metric as CapacityMetric])
  const short = f ? forecastShort(t, trend.metric, f) : '—'
  const whole = f ? forecastSentence(t, trend.metric, f) : ''
  const urgent = f !== null && f.ok && f.days <= 7
  return (
    <div className="mon-trend" title={whole}>
      <div className="mon-trend-head">
        <span className="mon-trend-label">{label}</span>
        <b className="mono">{latest ? `${latest.v.toFixed(0)}%` : '—'}</b>
        <span className="spacer" />
        <span
          className={clsx(
            'chip',
            urgent && 'warn',
            f !== null && !f.ok && f.reason === 'already-past' && 'danger'
          )}
        >
          {short}
        </span>
      </div>
      <TrendChart segments={trend.segments} height={26} from={from} to={to} />
      {trend.low !== null && trend.high !== null && (
        <span className="mon-sub mono">
          {t('monitor.capacity.card.range', {
            low: trend.low.toFixed(0),
            high: trend.high.toFixed(0)
          })}
        </span>
      )}
    </div>
  )
}
