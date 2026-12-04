import { useState } from 'react'
import { Activity, ChevronDown, ChevronUp, Cpu, HardDrive, MemoryStick, Wifi } from 'lucide-react'
import { Sparkline } from '../common/Sparkline'
import { useActiveHost } from './ActiveHostMetrics'
import { useCapacityReport } from '../../hooks/useCapacityReport'
import { bytes, clsx } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { forecastShort, forecastSentence } from '../../lib/capacity'

function rate(bytesPerSec: number): string {
  if (bytesPerSec >= 1048576) return `${(bytesPerSec / 1048576).toFixed(1)} MB/s`
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`
  return `${Math.round(bytesPerSec)} B/s`
}

function tone(pct: number): string {
  if (pct >= 90) return 'var(--danger)'
  if (pct >= 75) return 'var(--warn)'
  return 'var(--ok)'
}

/**
 * The live host summary at the bottom of the left column.
 *
 * Expanded by default: these are the numbers someone opened the app to watch.
 * The header folds it to a single row of the same four figures when vertical
 * space matters.
 *
 * Everything the four gauges cannot say sits INSIDE its own card — load and the
 * run queue under CPU, swap under memory, used/total under disk, cumulative
 * bytes under network. They used to be a separate block of rows below the grid,
 * which read as a fifth, unlabelled card and pushed the whole summary past the
 * sidebar's height.
 */
export function SidebarMonitor(): React.JSX.Element | null {
  const t = useT()
  const { server, metrics } = useActiveHost()
  const [open, setOpen] = useState(true)
  // The sidebar is visible for the whole session, so this is the one place a
  // stored forecast is always on screen. One read per host, then the hook's
  // own five-minute refresh.
  const capacity = useCapacityReport(server?.id ?? null, 1, true)
  if (!server || !metrics) return null

  const m = metrics
  const host = m.host
  const diskForecast =
    capacity.report?.trends.find((tr) => tr.metric === 'diskPct')?.forecast ?? null
  const stats = [
    { key: 'cpu', label: t('panel.monitorStrip.cpu'), pct: m.cpu, history: m.cpuHistory, icon: <Cpu size={12} /> },
    { key: 'ram', label: t('panel.monitorStrip.memory'), pct: m.ram, history: m.ramHistory, icon: <MemoryStick size={12} /> },
    { key: 'disk', label: t('panel.monitorStrip.disk'), pct: m.disk, history: m.diskHistory, icon: <HardDrive size={12} /> }
  ]

  const load1 = host?.load1
  const load5 = host?.load5
  const load15 = host?.load15
  const loadText =
    load1 == null
      ? '—'
      : [load1, load5 ?? null, load15 ?? null]
          .map((v) => (v == null ? '—' : v.toFixed(2)))
          .join(' / ')

  const swapTotal = host?.swapTotal ?? 0
  const swapFree = host?.swapFree ?? 0
  const swapPct = swapTotal > 0 ? ((swapTotal - swapFree) / swapTotal) * 100 : null

  const detailFor = (key: string): string => {
    if (!host) return ''
    if (key === 'cpu') {
      const parts: string[] = []
      if (load1 != null) parts.push(`${t('panel.monitor.loadShort')} ${loadText}`)
      if (host.procTotal != null) {
        parts.push(`${t('panel.monitor.queueShort')} ${host.procRunning ?? 0}/${host.procTotal}`)
      }
      return parts.join(' · ')
    }
    if (key === 'ram') {
      const swap =
        swapPct == null
          ? host.swapTotal !== undefined
            ? t('panel.monitor.swapNone')
            : ''
          : `${t('panel.monitor.swap')} ${swapPct.toFixed(0)}%`
      const available = host.memAvailable == null ? '' : `${t('panel.monitor.availableShort')} ${bytes(host.memAvailable)}`
      return [swap, available].filter(Boolean).join(' · ')
    }
    if (key === 'disk') {
      const used = `${bytes(host.diskUsed)} / ${bytes(host.diskTotal)}`
      return diskForecast
        ? `${used} · ${forecastShort(t, 'diskPct', diskForecast)}`
        : used
    }
    if (key === 'net') {
      const totals = `↓${bytes(host.netRx)} ↑${bytes(host.netTx)}`
      return m.latencyMs === null ? totals : `${totals} · ${Math.round(m.latencyMs)} ms`
    }
    return ''
  }

  return (
    <div className={clsx('sidebar-monitor', open && 'open')}>
      <button className="sm-toggle" onClick={() => setOpen((v) => !v)} title={t('panel.monitorStrip.title')}>
        <Activity size={12} />
        <span className="sm-host mono">{server.name}</span>
        {!open && (
          <span className="sm-inline mono">
            CPU {m.cpu.toFixed(0)} · {t('panel.monitorStrip.memory')} {m.ram.toFixed(0)} · {t('panel.monitorStrip.disk')}{' '}
            {m.disk.toFixed(0)} · ↓{rate(m.rx)}
          </span>
        )}
        <span className="spacer" />
        {open ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
      </button>

      {open && (
        <div className="sm-grid">
          {stats.map((s) => (
            <div
              className="sm-card"
              key={s.key}
              title={
                s.key === 'ram' && host
                  ? `${bytes(host.memUsed)} / ${bytes(host.memTotal)}`
                  : s.key === 'cpu' && host
                    ? t('panel.monitor.coreCount', { count: host.cores })
                    : s.key === 'disk' && diskForecast
                      ? forecastSentence(t, 'diskPct', diskForecast)
                      : undefined
              }
            >
              <div className="sm-head">
                <span className="row" style={{ gap: 4 }}>
                  {s.icon} {s.label}
                </span>
                <b
                  className="mono"
                  style={{ color: s.key === 'disk' ? 'var(--ok)' : tone(s.pct) }}
                >
                  {s.pct.toFixed(0)}%
                </b>
              </div>
              <div className="ms-bar">
                <span
                  style={{
                    width: `${Math.min(100, s.pct)}%`,
                    background: s.key === 'disk' ? 'var(--ok)' : tone(s.pct)
                  }}
                />
              </div>
              <Sparkline
                data={s.history}
                color={s.key === 'disk' ? 'var(--ok)' : tone(s.pct)}
                height={14}
              />
              {detailFor(s.key) && (
                <span className="sm-card-detail mono" title={detailFor(s.key)}>
                  {detailFor(s.key)}
                </span>
              )}
            </div>
          ))}
          <div className="sm-card">
            <div className="sm-head">
              <span className="row" style={{ gap: 4 }}>
                <Wifi size={12} /> {t('panel.monitorStrip.network')}
              </span>
            </div>
            <div className="sm-net mono">
              <span>↓ {rate(m.rx)}</span>
              <span>↑ {rate(m.tx)}</span>
            </div>
            <div className="mon-net-stack">
              <Sparkline data={m.rxHistory} color="var(--accent)" height={12} />
              <Sparkline data={m.txHistory} color="var(--warn)" height={12} />
            </div>
            {detailFor('net') && (
              <span className="sm-card-detail mono" title={detailFor('net')}>
                {detailFor('net')}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
