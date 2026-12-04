import { useRef, useState } from 'react'
import { Activity, ChevronDown, ChevronUp, Cpu, HardDrive, MemoryStick, Wifi } from 'lucide-react'
import { Sparkline } from '../common/Sparkline'
import { useActiveHost } from './ActiveHostMetrics'
import { bytes, clsx } from '../../lib/format'
import { useT } from '../../lib/i18n'

/** Where the summary's dragged height is remembered. */
const HEIGHT_KEY = 'lanifshell.sidebarMonitor.height'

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
  const [height, setHeight] = useState<number | null>(() => {
    try {
      const n = Number(localStorage.getItem(HEIGHT_KEY))
      return Number.isFinite(n) && n >= 120 ? n : null
    } catch {
      return null
    }
  })
  const root = useRef<HTMLDivElement | null>(null)
  const drag = useRef<{ y: number; h: number } | null>(null)

  // Dragging the strip at the top of the summary changes how much of the left
  // column it takes. Up is bigger, which is the direction the mouse moves when
  // somebody wants more of something at the bottom of the screen.
  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const el = root.current
    if (!el) return
    drag.current = { y: e.clientY, h: el.getBoundingClientRect().height }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = drag.current
    if (!d) return
    const parentH = root.current?.parentElement?.clientHeight ?? window.innerHeight
    const next = Math.round(
      Math.min(parentH * 0.85, Math.max(120, d.h + (d.y - e.clientY)))
    )
    setHeight(next)
  }
  const onResizeUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!drag.current) return
    drag.current = null
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // Not captured on this element any more.
    }
    try {
      const h = root.current?.getBoundingClientRect().height
      if (h) localStorage.setItem(HEIGHT_KEY, String(Math.round(h)))
    } catch {
      // The size still applies for this session.
    }
  }

  if (!server || !metrics) return null

  const m = metrics
  const host = m.host
  // Partition list for the disk card: worst first, so the one that is filling
  // is visible without scrolling a narrow column.
  const mounts = [...(host?.mounts ?? [])].sort((a, b) => b.usedPercent - a.usedPercent)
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
      return `${bytes(host.diskUsed)} / ${bytes(host.diskTotal)}`
    }
    if (key === 'net') {
      const totals = `↓${bytes(host.netRx)} ↑${bytes(host.netTx)}`
      return m.latencyMs === null ? totals : `${totals} · ${Math.round(m.latencyMs)} ms`
    }
    return ''
  }

  return (
    <div
      ref={root}
      className={clsx('sidebar-monitor', open && 'open')}
      style={height === null ? undefined : { height, maxHeight: 'none' }}
    >
      <div
        className="sm-resize"
        title={t('panel.monitorStrip.resize')}
        onPointerDown={onResizeDown}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
      />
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
              {s.key !== 'disk' && (
                <div className="ms-bar">
                  <span
                    style={{
                      width: `${Math.min(100, s.pct)}%`,
                      background: tone(s.pct)
                    }}
                  />
                </div>
              )}
              {s.key !== 'disk' && (
                <Sparkline
                  data={s.history}
                  color={tone(s.pct)}
                  height={14}
                />
              )}
              {detailFor(s.key) && (
                <span className="sm-card-detail mono" title={detailFor(s.key)}>
                  {detailFor(s.key)}
                </span>
              )}
              {s.key === 'disk' && mounts.length > 0 && (
                <div className="sm-mounts">
                  {mounts.map((mt) => (
                    <div
                      className="sm-mount"
                      key={mt.mount}
                      title={`${mt.mount} · ${mt.usedPercent}% · ${bytes(mt.usedKb * 1024)} / ${bytes(mt.totalKb * 1024)}`}
                    >
                      <div className="sm-mount-head">
                        <span className="mono ellipsis">{mt.mount}</span>
                        <span className="mono">{mt.usedPercent}%</span>
                      </div>
                      <div className="sm-mount-bar">
                        <span
                          style={{
                            width: `${Math.min(100, Math.max(0, mt.usedPercent))}%`,
                            background: 'var(--ok)'
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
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
