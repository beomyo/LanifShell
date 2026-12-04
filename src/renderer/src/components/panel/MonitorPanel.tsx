import { useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  Cpu,
  HardDrive,
  Loader2,
  Network,
  RefreshCw,
  Search,
  Server as ServerIcon,
  X
} from 'lucide-react'
import { Sparkline } from '../common/Sparkline'
import { DockerPanel } from './DockerPanel'
import { useActiveHost } from './ActiveHostMetrics'
import { useFleet } from '../../store/fleet'
import { useApp } from '../../store/app'
import { sshTargetFor } from '../../lib/ssh'
import { bytes, clsx, rate } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { clampMonitorRefresh } from '../../../../shared/monitorRefresh'
import { isStubResolver, type NetworkInfo } from '../../../../shared/network'
import {
  filterByProto,
  protoCounts,
  type ListeningPort,
  type ListeningPortsInfo,
  type ProtoFilter
} from '../../../../shared/listeningPorts'
import { LOCAL_ID, LOCAL_TARGET } from '../../../../shared/execTarget'
import type { SysInfo } from '../../../../shared/sysinfo'
import type { Server } from '../../types'

const execTargetFor = (server: Server): ReturnType<typeof sshTargetFor> =>
  server.id === LOCAL_ID
    ? (LOCAL_TARGET as unknown as ReturnType<typeof sshTargetFor>)
    : sshTargetFor(server)

type PortSort = 'port' | 'process' | 'address'
type MountSort = 'usage' | 'mount'
type ServiceFilter = 'all' | 'failed' | 'running'

/**
 * What a systemd unit is doing, in the one word a row has room for.
 *
 * `systemctl list-units` prints ACTIVE and SUB as separate columns — `active`
 * + `running` is a healthy service, `failed` + `failed` is a broken one,
 * `activating` + `start` is coming up. The panel used to colour the row from
 * SUB alone, which left an `exited` oneshot and a `running` daemon looking
 * identical, and it tested ACTIVE against the word `running`, which systemd
 * never prints there. Both are fixed here, in one function, so the list, the
 * filter counts and the summary cannot disagree.
 */
type ServiceTone = 'ok' | 'warn' | 'danger' | 'muted'

function serviceStatus(s: { active: string; sub: string }): {
  key: 'failed' | 'starting' | 'running' | 'exited' | 'other'
  tone: ServiceTone
  raw: string
} {
  if (s.active === 'failed' || s.sub === 'failed') return { key: 'failed', tone: 'danger', raw: s.sub }
  if (s.active === 'activating' || s.sub === 'start' || s.sub === 'auto-restart') {
    return { key: 'starting', tone: 'warn', raw: s.sub }
  }
  if (s.active === 'active' && s.sub === 'running') return { key: 'running', tone: 'ok', raw: s.sub }
  if (s.sub === 'exited') return { key: 'exited', tone: 'muted', raw: s.sub }
  return { key: 'other', tone: 'muted', raw: s.sub || s.active }
}

const asPct = (v: number | null | undefined): string =>
  v === null || v === undefined ? '—' : `${v.toFixed(0)}%`

function tone(pct: number): string {
  if (pct >= 90) return 'var(--danger)'
  if (pct >= 75) return 'var(--warn)'
  return 'var(--ok)'
}

function mib(kb: number | null): string {
  return kb === null ? '—' : bytes(kb * 1024)
}

function comparePorts(a: ListeningPort, b: ListeningPort, key: PortSort): number {
  if (key === 'process') {
    // Owned sockets first, then by owner; the unowned tail is an absence of
    // privilege, not an absence of a listener, so it goes last.
    const ap = a.process ?? '￿'
    const bp = b.process ?? '￿'
    const byProcess = ap.localeCompare(bp)
    if (byProcess !== 0) return byProcess
  }
  if (key === 'address') {
    const byAddress = a.address.localeCompare(b.address)
    if (byAddress !== 0) return byAddress
  }
  return a.port - b.port || a.proto.localeCompare(b.proto)
}

/**
 * The host monitor.
 *
 * It used to be a tab beside the terminal, which meant watching a host and
 * typing at it were mutually exclusive. Now it sits beside the shell for the
 * whole session. The four headline gauges live at the bottom of the left
 * column; this panel is what explains them: the live figures first, then the
 * host's identity, filesystems, services, interfaces and listening sockets.
 *
 * Everything here is read from data the two-second poll already collects or
 * from the one-shot facts read on open. The panel adds no traffic of its own —
 * which is why the detail is arranged around those reads rather than around a
 * wish list.
 */
export function MonitorPanel({ visible = true }: { visible?: boolean }): React.JSX.Element {
  const t = useT()
  const { server, metrics: m } = useActiveHost()
  const [nonce, setNonce] = useState(0)

  const [sys, setSys] = useState<SysInfo | { error: string } | null>(null)
  const [net, setNet] = useState<NetworkInfo | { error: string } | null>(null)
  const [ports, setPorts] = useState<ListeningPortsInfo | { error: string } | null>(null)
  const [proto, setProto] = useState<ProtoFilter>('tcp')
  const [portFilter, setPortFilter] = useState('')
  const [portSort, setPortSort] = useState<PortSort>('port')
  const [mountSort, setMountSort] = useState<MountSort>('usage')
  const [svcFilter, setSvcFilter] = useState<ServiceFilter>('all')
  const [svcQuery, setSvcQuery] = useState('')

  const refreshMs = useApp((s) => clampMonitorRefresh(s.settings.monitorRefreshMs))
  const refreshSeconds = refreshMs / 1000

  const real = server?.demo === false
  const local = server?.id === LOCAL_ID

  useEffect(() => {
    if (!server || !real || !visible) return
    let live = true
    const target = execTargetFor(server)
    setSys(null)
    setNet(null)
    setPorts(null)
    void window.lanifshell?.fleet
      ?.sysinfo?.(target)
      .then((r) => live && setSys(r))
      .catch((e: unknown) => live && setSys({ error: e instanceof Error ? e.message : String(e) }))
    void window.lanifshell?.fleet
      ?.network?.(target)
      .then((r) => live && setNet(r))
      .catch((e: unknown) => live && setNet({ error: e instanceof Error ? e.message : String(e) }))
    void window.lanifshell?.fleet
      ?.listeningPorts?.(target)
      .then((r) => live && setPorts(r))
      .catch((e: unknown) => live && setPorts({ error: e instanceof Error ? e.message : String(e) }))
    return () => {
      live = false
    }
  }, [server, real, nonce, visible])

  const facts = useFleet((st) => (server ? st.facts[server.id]?.facts ?? null : null))
  const distro =
    facts?.prettyName ??
    (facts?.distroId
      ? `${facts.distroId}${facts.distroVersion ? ` ${facts.distroVersion}` : ''}`
      : null)

  const host = m?.host ?? null

  const mounts = useMemo(() => {
    const list = [...(m?.host?.mounts ?? [])]
    list.sort((a, b) =>
      mountSort === 'mount'
        ? a.mount.localeCompare(b.mount)
        : b.usedPercent - a.usedPercent
    )
    return list
  }, [m?.host?.mounts, mountSort])

  const filteredPorts = useMemo(() => {
    if (!ports || 'error' in ports) return []
    const q = portFilter.trim().toLowerCase()
    const list = filterByProto(ports.ports, proto).filter(
      (p) =>
        !q ||
        String(p.port).includes(q) ||
        p.proto.toLowerCase().includes(q) ||
        p.address.toLowerCase().includes(q) ||
        (p.process ?? '').toLowerCase().includes(q) ||
        String(p.pid ?? '').includes(q)
    )
    list.sort((a, b) => comparePorts(a, b, portSort))
    return list
  }, [ports, proto, portFilter, portSort])

  const services = host?.services ?? null
  const failedServices = useMemo(
    () => (services ?? []).filter((s) => serviceStatus(s).key === 'failed'),
    [services]
  )
  const runningServices = useMemo(
    () => (services ?? []).filter((s) => serviceStatus(s).key === 'running'),
    [services]
  )
  // Failed units first, then alphabetical. A degraded host's answer is at the
  // top without scrolling, and the ordering is stable across refreshes so a
  // row does not jump under the cursor every two seconds.
  const orderedServices = useMemo(
    () =>
      [...(services ?? [])].sort((a, b) => {
        const af = serviceStatus(a).key === 'failed' ? 0 : 1
        const bf = serviceStatus(b).key === 'failed' ? 0 : 1
        return af - bf || a.name.localeCompare(b.name)
      }),
    [services]
  )
  const shownServices = useMemo(() => {
    const q = svcQuery.trim().toLowerCase()
    return orderedServices.filter((s) => {
      const key = serviceStatus(s).key
      if (svcFilter === 'failed' && key !== 'failed') return false
      if (svcFilter === 'running' && key !== 'running') return false
      return !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
    })
  }, [orderedServices, svcFilter, svcQuery])

  if (!server) {
    return (
      <div className="center-panel monitor-panel">
        <div className="rp-head">
          <span className="rp-title">
            <Activity size={14} /> {t('panel.monitorStrip.title')}
          </span>
        </div>
        <div className="rp-empty">{t('panel.monitor.noHost')}</div>
      </div>
    )
  }

  const loading = real && m?.loading && !host
  const cores = host?.cores ?? (sys && 'cores' in sys && sys.cores ? sys.cores : 0)

  const uptime =
    host?.uptime != null
      ? t('panel.monitor.uptime', {
          d: Math.floor(host.uptime / 86400),
          h: Math.floor((host.uptime % 86400) / 3600),
          m: Math.floor((host.uptime % 3600) / 60)
        })
      : '—'

  const swapTotal = host?.swapTotal ?? 0
  const swapFree = host?.swapFree ?? 0
  const swapUsed = Math.max(0, swapTotal - swapFree)
  const swapPct = swapTotal > 0 ? (swapUsed / swapTotal) * 100 : null

  const loadValues = [host?.load1, host?.load5, host?.load15]
  const loadText = loadValues.some((v) => v !== null && v !== undefined)
    ? loadValues.map((v) => (v === null || v === undefined ? '—' : v.toFixed(2))).join(' / ')
    : '—'
  const loadPerCore =
    host?.load1 != null && cores > 0
      ? t('panel.monitor.loadPerCore', { value: (host.load1 / cores).toFixed(2) })
      : ''

  const splitChips = [
    { key: 'user', label: t('panel.monitor.cpu.user'), value: host?.cpuUserPct, tone: 'var(--text)' },
    { key: 'system', label: t('panel.monitor.cpu.system'), value: host?.cpuSystemPct, tone: 'var(--warn)' },
    { key: 'iowait', label: t('panel.monitor.cpu.iowait'), value: host?.cpuIowaitPct, tone: 'var(--warn)' },
    { key: 'steal', label: t('panel.monitor.cpu.steal'), value: host?.cpuStealPct, tone: 'var(--danger)' }
  ].filter((c) => c.value !== null && c.value !== undefined && c.value >= 0.05)

  const info: [string, string][] = [
    [t('panel.monitor.info.hostname'), host?.hostname ?? server.name],
    [t('panel.monitor.info.os'), sys && 'osName' in sys ? sys.osName || distro || server.os : distro ?? server.os],
    [t('panel.monitor.info.kernel'), sys && 'kernel' in sys && sys.kernel ? sys.kernel : host?.kernel ?? '—'],
    [t('panel.sysinfo.arch'), sys && 'arch' in sys && sys.arch ? sys.arch : '—'],
    [t('panel.sysinfo.cpuModel'), sys && 'cpuModel' in sys && sys.cpuModel ? sys.cpuModel : '—'],
    [t('panel.monitor.info.cores'), t('panel.monitor.vcpu', { count: cores })],
    [t('panel.sysinfo.cpuMhz'), sys && 'cpuMhz' in sys && sys.cpuMhz ? `${sys.cpuMhz} MHz` : '—'],
    [t('panel.monitor.info.memory'), host ? bytes(host.memTotal) : sys && 'memTotalKb' in sys ? mib(sys.memTotalKb) : '—'],
    [
      t('panel.monitor.info.usedMemory'),
      host
        ? `${bytes(host.memUsed)}${host.memPct === null ? '' : ` (${host.memPct.toFixed(0)}%)`}`
        : '—'
    ],
    [t('panel.monitor.info.availableMemory'), host?.memAvailable ? bytes(host.memAvailable) : '—'],
    [t('panel.monitor.info.freeMemory'), host?.memFree ? bytes(host.memFree) : '—'],
    [t('panel.monitor.info.cache'), host?.memCache ? bytes(host.memCache) : '—'],
    [
      t('panel.monitor.info.swap'),
      swapTotal > 0
        ? `${bytes(swapUsed)} / ${bytes(swapTotal)}${swapPct === null ? '' : ` (${swapPct.toFixed(0)}%)`}`
        : host?.swapTotal !== undefined
          ? t('panel.monitor.swapNone')
          : '—'
    ],
    [t('panel.monitor.info.load'), loadText + loadPerCore],
    [
      t('panel.monitor.info.processes'),
      host?.procTotal != null
        ? t('panel.monitor.procCount', {
            running: host.procRunning ?? 0,
            total: host.procTotal
          })
        : '—'
    ],
    [t('panel.monitor.info.uptime'), uptime],
    [t('panel.sysinfo.bootedAt'), sys && 'bootedAt' in sys && sys.bootedAt ? sys.bootedAt : '—'],
    [t('panel.sysinfo.virtualization'), sys && 'virtualization' in sys && sys.virtualization ? sys.virtualization : '—'],
    [t('panel.sysinfo.timezone'), sys && 'timezone' in sys && sys.timezone ? sys.timezone : '—'],
    [
      t('panel.monitor.info.inodes', { root: host?.diskRoot ?? '/' }),
      host?.inodePct == null ? '—' : asPct(host.inodePct)
    ],
    [
      t('panel.monitor.info.usedDisk', { root: host?.diskRoot ?? '/' }),
      host
        ? `${bytes(host.diskUsed)} / ${bytes(host.diskTotal)}${host.diskPct === null ? '' : ` (${host.diskPct.toFixed(0)}%)`}`
        : '—'
    ],
    [t('panel.monitor.info.serverIp'), server.host]
  ]

  // The live strip reads the same poll the four sidebar gauges do. `host` is
  // the raw sample and may be null while a probe is failing; the held display
  // values on `m` are what the gauges keep, and this bar follows them so the
  // two surfaces never disagree.
  const cpuVal = m?.cpu ?? 0
  const ramVal = m?.ram ?? 0
  const diskVal = m?.disk ?? 0
  // Disk usage is reported, never graded. A nearly full partition is still a
  // number someone may need to read calmly, so it stays green at every level
  // instead of turning amber and red as it fills.
  const kpiTone = (key: string, value: number): string =>
    key === 'disk' ? 'var(--ok)' : tone(value)
  const kpis = [
    {
      key: 'cpu',
      label: t('panel.monitorStrip.cpu'),
      value: cpuVal,
      detail: host?.cpuCores ? t('panel.monitor.coreCount', { count: cores }) : '',
      history: m?.cpuHistory ?? []
    },
    {
      key: 'ram',
      label: t('panel.monitorStrip.memory'),
      value: ramVal,
      detail: host ? `${bytes(host.memUsed)} / ${bytes(host.memTotal)}` : '',
      history: m?.ramHistory ?? []
    },
    {
      key: 'disk',
      label: t('panel.monitorStrip.disk'),
      value: diskVal,
      detail: host ? `${bytes(host.diskUsed)} / ${bytes(host.diskTotal)}` : '',
      history: m?.diskHistory ?? []
    }
  ]

  // Only things that need acting on. An idle host shows no strip at all, so
  // the absence of this row is itself the "all clear" — one fewer surface to
  // read on the hosts that are fine.
  const alerts: { key: string; text: string; tone: 'danger' | 'warn' }[] = []
  if (real && m?.error) alerts.push({ key: 'probe', text: t('panel.monitor.alert.probe'), tone: 'danger' })
  if (failedServices.length > 0) {
    alerts.push({
      key: 'services',
      text: t('panel.monitor.alert.failed', { count: failedServices.length }),
      tone: 'danger'
    })
  }
  if (cpuVal >= 90) {
    alerts.push({ key: 'cpu', text: t('panel.monitor.alert.cpu', { pct: cpuVal.toFixed(0) }), tone: 'warn' })
  }
  if (ramVal >= 90) {
    alerts.push({ key: 'memory', text: t('panel.monitor.alert.memory', { pct: ramVal.toFixed(0) }), tone: 'warn' })
  }

  return (
    <div className="center-panel monitor-panel">
      <div className="rp-head">
        <span className="rp-title">
          <Activity size={14} /> {t('panel.monitorStrip.title')}
        </span>
        <span className="rp-host mono" title={`${server.username}@${server.host}`}>
          {server.name}
        </span>
        <span className="spacer" />
        <button
          className="icon-btn xs"
          title={t('common.refresh')}
          onClick={() => setNonce((n) => n + 1)}
        >
          <RefreshCw size={13} />
        </button>
      </div>

      <div className="rp-body">
        {loading && (
          <div className="rp-empty">
            <Loader2 size={18} className="spin" />
            <span>{local ? t('panel.monitor.collectingLocal') : t('panel.monitor.collecting', { host: server.host })}</span>
          </div>
        )}

        {real && m?.error && (
          <div className="rp-error">
            <AlertTriangle size={13} /> <span className="mono">{m.error}</span>
          </div>
        )}

        {alerts.length > 0 && (
          <div className="mon-alerts" role="status">
            <span className="mon-alerts-title">
              <AlertTriangle size={13} /> {t('panel.monitor.alert.title')}
            </span>
            {alerts.map((a) => (
              <span key={a.key} className={clsx('chip', a.tone)}>
                {a.text}
              </span>
            ))}
          </div>
        )}

        <div className="mon-layout">
        <section className="rp-card mon-overview">
          <h4>
            <Activity size={13} /> {t('panel.monitor.liveOverview')}
            <span className="spacer" />
            <span className="mon-live-note">
              {t('panel.monitor.pollingEvery', {
                seconds: Number.isInteger(refreshSeconds) ? refreshSeconds : refreshSeconds.toFixed(1)
              })}
            </span>
          </h4>

          <div className="mon-kpis">
            {kpis.map((k) => (
              <div className="mon-kpi" key={k.key}>
                <div className="mon-kpi-head">
                  <span>{k.label}</span>
                  <b className="mono" style={{ color: kpiTone(k.key, k.value) }}>
                    {k.value.toFixed(0)}%
                  </b>
                </div>
                <div className="mon-bar">
                  <span
                    style={{
                      width: `${Math.min(100, Math.max(0, k.value))}%`,
                      background: kpiTone(k.key, k.value)
                    }}
                  />
                </div>
                {k.detail && <span className="mon-kpi-detail mono" title={k.detail}>{k.detail}</span>}
                <Sparkline data={k.history} color={kpiTone(k.key, k.value)} height={28} />
              </div>
            ))}
            <div className="mon-kpi">
              <div className="mon-kpi-head">
                <span>{t('panel.monitorStrip.network')}</span>
              </div>
              <div className="mon-net-rates mono">
                <span>↓ {rate(m?.rx ?? 0)}</span>
                <span>↑ {rate(m?.tx ?? 0)}</span>
              </div>
              {host && (
                <span className="mon-kpi-detail mono">
                  {t('panel.monitor.totalTransferred', {
                    rx: bytes(host.netRx),
                    tx: bytes(host.netTx)
                  })}
                </span>
              )}
              <Sparkline data={m?.rxHistory ?? []} color="var(--accent)" height={28} />
            </div>
          </div>

          {host?.cpuCores && host.cpuCores.length > 0 && (
            <div className="mon-cores-wrap">
              <span className="mon-sub">{t('panel.monitor.perCore')}</span>
              <div className="mon-cores">
                {host.cpuCores.map((v, i) => (
                  <div
                    className="mon-core"
                    key={i}
                    title={`CPU ${i} · ${v.toFixed(1)}%`}
                  >
                    <span
                      style={{
                        height: `${Math.max(4, Math.min(100, v))}%`,
                        background: tone(v)
                      }}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          {(splitChips.length > 0 || host?.procTotal != null || loadText !== '—') && (
            <div className="mon-chips">
              {loadText !== '—' && (
                <span className="chip" title={t('panel.monitor.info.load')}>
                  {t('panel.monitor.loadShort')} {loadText}
                  {loadPerCore}
                </span>
              )}
              {host?.procTotal != null && (
                <span className="chip" title={t('panel.monitor.info.processes')}>
                  {t('panel.monitor.processesShort', {
                    running: host.procRunning ?? 0,
                    total: host.procTotal
                  })}
                </span>
              )}
              {splitChips.map((c) => (
                <span className="chip" key={c.key} style={{ color: c.tone }}>
                  {c.label} {c.value?.toFixed(1)}%
                </span>
              ))}
            </div>
          )}
        </section>

        <section className="rp-card mon-info">
          <h4>
            <Cpu size={13} /> {t('panel.monitor.systemInfo')}
          </h4>
          <div className="info-grid">
            {info.map(([k, v]) => (
              <div className="info-item" key={k}>
                <span className="k">{k}</span>
                <span className="v selectable">{v}</span>
              </div>
            ))}
          </div>
        </section>

        {mounts.length > 0 && (
          <section className="rp-card mon-filesystems">
            <h4>
              <HardDrive size={13} /> {t('panel.monitor.filesystems')}
              <span className="spacer" />
              <span className="segment">
                {(['usage', 'mount'] as const).map((f) => (
                  <button
                    key={f}
                    className={clsx('seg-btn', mountSort === f && 'active')}
                    onClick={() => setMountSort(f)}
                  >
                    {f === 'usage' ? t('panel.monitor.sortByUsage') : t('panel.monitor.sortByMount')}
                  </button>
                ))}
              </span>
            </h4>
            <div className="col mon-scroll" style={{ gap: 8 }}>
              {mounts.map((mt) => (
                <div className="mon-mount" key={mt.mount}>
                  <div className="mon-mount-head">
                    <span className="mono ellipsis" title={`${mt.device} (${mt.type})`}>
                      {mt.mount}
                    </span>
                    <span className="chip faint">{mt.type}</span>
                    <span className="spacer" />
                    <span className="mon-kpi-detail mono">
                      {bytes(mt.usedKb * 1024)} / {bytes(mt.totalKb * 1024)}
                    </span>
                    <span className="chip ok">{mt.usedPercent}%</span>
                  </div>
                  <div className="mon-bar">
                    <span
                      style={{
                        width: `${Math.min(100, Math.max(0, mt.usedPercent))}%`,
                        background: 'var(--ok)'
                      }}
                    />
                  </div>
                  {mt.inodesUsedPercent !== null && (
                    <span
                      className="mon-sub mono"
                      title={t('panel.monitor.inodeHint')}
                    >
                      {t('panel.monitor.inodesShort', {
                        pct: mt.inodesUsedPercent,
                        total: mt.inodesTotal ?? 0
                      })}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {host !== null && (
          <section className="rp-card mon-services">
            <h4>
              <ServerIcon size={13} /> {t('panel.monitor.services')}
              <span className="spacer" />
              {host.systemdState && (
                <span
                  className={clsx(
                    'chip',
                    host.systemdState === 'degraded' && 'danger',
                    host.systemdState === 'running' && 'ok',
                    host.systemdState === 'starting' && 'warn'
                  )}
                  title={t('panel.monitor.systemd.stateHint')}
                >
                  {host.systemdState}
                </span>
              )}
              {services !== null && services.length > 0 && (
                <span className={clsx('chip', failedServices.length > 0 && 'danger')}>
                  {t('panel.monitor.servicesSummary', {
                    failed: failedServices.length,
                    running: runningServices.length
                  })}
                </span>
              )}
            </h4>
            {services === null ? (
              <span className="faint rp-small">{t('panel.monitor.servicesUnavailable')}</span>
            ) : services.length === 0 ? (
              <span className="faint rp-small">{t('panel.monitor.servicesNone')}</span>
            ) : (
              <>
                <div className="mon-port-tools">
                  <Search size={12} className="faint" />
                  <input
                    className="input mon-port-filter"
                    value={svcQuery}
                    onChange={(e) => setSvcQuery(e.target.value)}
                    placeholder={t('panel.monitor.systemd.search')}
                  />
                  {svcQuery && (
                    <button className="icon-btn xs" onClick={() => setSvcQuery('')} title={t('common.clear')}>
                      <X size={12} />
                    </button>
                  )}
                  <span className="spacer" />
                  <span className="segment">
                    {(['all', 'failed', 'running'] as const).map((f) => (
                      <button
                        key={f}
                        className={clsx('seg-btn', svcFilter === f && 'active')}
                        onClick={() => setSvcFilter(f)}
                      >
                        {f === 'all'
                          ? t('panel.monitor.systemd.filterAll')
                          : f === 'failed'
                            ? t('panel.monitor.systemd.filterFailed')
                            : t('panel.monitor.systemd.filterRunning')}{' '}
                        <span className="count">
                          {f === 'all'
                            ? services.length
                            : f === 'failed'
                              ? failedServices.length
                              : runningServices.length}
                        </span>
                      </button>
                    ))}
                  </span>
                </div>
                <div className="mon-svc-list mon-scroll">
                  {shownServices.map((s) => {
                    const status = serviceStatus(s)
                    const label =
                      status.key === 'failed'
                        ? t('panel.monitor.systemd.failed')
                        : status.key === 'starting'
                          ? t('panel.monitor.systemd.starting')
                          : status.key === 'running'
                            ? t('panel.monitor.systemd.running')
                            : status.key === 'exited'
                              ? t('panel.monitor.systemd.exited')
                              : status.raw
                    return (
                      <div
                        className={clsx('mon-svc', `tone-${status.tone}`)}
                        key={s.name}
                        title={`${s.name} · ${s.active}/${s.sub}${s.description ? ` — ${s.description}` : ''}`}
                      >
                        <span className={clsx('mon-dot', status.tone)} />
                        <span className="mon-svc-text">
                          <span className="mono ellipsis">{s.name}</span>
                          {s.description && (
                            <span className="faint ellipsis mon-sub">{s.description}</span>
                          )}
                        </span>
                        <span className={clsx('chip', status.tone !== 'muted' && status.tone)}>
                          {label}
                        </span>
                      </div>
                    )
                  })}
                  {shownServices.length === 0 && (
                    <span className="faint rp-small">{t('panel.monitor.systemd.noMatch')}</span>
                  )}
                </div>
              </>
            )}
          </section>
        )}

        {net !== null && (
          <section className="rp-card mon-network">
            <h4>
              <Network size={13} /> {t('panel.monitor.network')}
              <span className="spacer" />
              {host && (
                <span className="mon-kpi-detail mono">
                  ↓ {rate(m?.rx ?? 0)} · ↑ {rate(m?.tx ?? 0)}
                </span>
              )}
            </h4>
            {'error' in net ? (
              <span className="faint rp-small">{t('panel.monitor.readFailed', { error: net.error })}</span>
            ) : (
              <div className="col" style={{ gap: 8 }}>
                {net.interfaces.map((iface) => (
                  <div className="col" key={iface.name} style={{ gap: 2 }}>
                    <span className="mono">{iface.name}</span>
                    {iface.addresses.map((a) => (
                      <span key={`${a.family}-${a.address}`} className="mono faint rp-small selectable">
                        {a.address}
                        {a.prefix === null ? '' : `/${a.prefix}`}
                      </span>
                    ))}
                  </div>
                ))}
                {net.dns.length > 0 && (
                  <div className="col" style={{ gap: 2 }}>
                    <span className="faint rp-small">DNS</span>
                    <span className="mono rp-small selectable">{net.dns.join('  ')}</span>
                    {isStubResolver(net) && <span className="faint rp-small">{t('panel.monitor.stubResolver')}</span>}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {ports !== null && (          <section className="rp-card mon-ports">
            <h4>
              {t('panel.monitor.listeningPorts')}
              <span className="spacer" />
              <span className="segment">
                {(['tcp', 'udp', 'all'] as const).map((f) => (
                  <button key={f} className={clsx('seg-btn', proto === f && 'active')} onClick={() => setProto(f)}>
                    {f === 'all' ? t('panel.monitor.protoAll') : f.toUpperCase()}{' '}
                    <span className="count">{'ports' in ports ? protoCounts(ports.ports)[f] : 0}</span>
                  </button>
                ))}
              </span>
            </h4>
            {'error' in ports ? (
              <span className="faint rp-small">{t('panel.monitor.readFailed', { error: ports.error })}</span>
            ) : (
              <>
                <div className="mon-port-tools">
                  <Search size={12} className="faint" />
                  <input
                    className="input mon-port-filter"
                    value={portFilter}
                    onChange={(e) => setPortFilter(e.target.value)}
                    placeholder={t('panel.monitor.filterPorts')}
                  />
                  {portFilter && (
                    <button className="icon-btn xs" onClick={() => setPortFilter('')} title={t('common.clear')}>
                      <X size={12} />
                    </button>
                  )}
                  <span className="spacer" />
                  <span className="segment">
                    {(['port', 'process', 'address'] as const).map((s) => (
                      <button
                        key={s}
                        className={clsx('seg-btn', portSort === s && 'active')}
                        onClick={() => setPortSort(s)}
                      >
                        {s === 'port'
                          ? t('panel.monitor.sortByPort')
                          : s === 'process'
                            ? t('panel.monitor.sortByProcess')
                            : t('panel.monitor.sortByAddress')}
                      </button>
                    ))}
                  </span>
                </div>
                <div className="col mon-scroll" style={{ gap: 3 }}>
                  {filteredPorts.map((p) => (
                    <div className="row rp-port mono" key={`${p.proto}-${p.address}-${p.port}`}>
                      <span style={{ minWidth: 46 }}>{p.port}</span>
                      <span className="faint rp-small" style={{ minWidth: 26 }}>{p.proto}</span>
                      <span className="faint rp-small ellipsis" style={{ flex: 1 }}>{p.address}</span>
                      {p.pid !== undefined && (
                        <span className="faint rp-small mono">{p.pid}</span>
                      )}
                      <span className="ellipsis" style={{ maxWidth: 110 }} title={p.process}>
                        {p.process ?? '—'}
                      </span>
                    </div>
                  ))}
                  {filteredPorts.length === 0 && (
                    <span className="faint rp-small">
                      {portFilter
                        ? t('panel.monitor.noPortMatch')
                        : proto === 'all'
                          ? t('panel.monitor.nothingListening')
                          : t('panel.monitor.nothingListeningProto', { proto: proto.toUpperCase() })}
                    </span>
                  )}
                  {ports.partialOwners && (
                    <span className="faint rp-small">{t('panel.monitor.partialOwners')}</span>
                  )}
                </div>
              </>
            )}
          </section>
        )}

        {/* Containers used to have a tab of their own. They are part of what
            this host is doing, so they live on the same dashboard, last. */}
        <DockerPanel embedded visible={visible} />
        </div>
      </div>
    </div>
  )
}
