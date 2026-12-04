import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  BellOff,
  Check,
  ChevronRight,
  Cpu,
  Gauge,
  HardDrive,
  Loader2,
  Network,
  RefreshCw,
  Search,
  Server as ServerIcon,
  Thermometer,
  X
} from 'lucide-react'
import { Sparkline } from '../common/Sparkline'
import { DockerPanel } from './DockerPanel'
import { useActiveHost } from './ActiveHostMetrics'
import { useCapacityReport } from '../../hooks/useCapacityReport'
import { useFleet } from '../../store/fleet'
import { useApp } from '../../store/app'
import {
  acknowledgeAlert,
  hostThreshold,
  INODE_DANGER,
  LOAD_DANGER,
  snoozeAlert,
  useAlerts
} from '../../store/alerts'
import { sshTargetFor } from '../../lib/ssh'
import { bytes, clsx, rate } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { forecastShort, forecastSentence } from '../../lib/capacity'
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
import type { HardwareInfo } from '../../../../shared/hardware'
import type { UnitDetail } from '../../../../shared/unitDetail'
import type { RemoteProcessesInfo } from '../../../../shared/remoteProcesses'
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

const portKey = (p: ListeningPort): string => `${p.proto}|${p.address}|${p.port}`

interface AlertChip {
  key: string
  text: string
  tone: 'danger' | 'warn' | 'ok'
  /** Set for the readings the alert store tracks, so the chip can be snoozed
   *  or acknowledged from here instead of sending the reader to Settings. */
  kind?: 'cpu' | 'ram' | 'inode' | 'load'
}

/**
 * The host monitor.
 *
 * It sits beside the shell for the whole session. The four headline gauges live
 * at the bottom of the left column; this panel is what explains them: the live
 * figures first, then the host's identity, filesystems, services, interfaces,
 * listening sockets, hardware and containers.
 *
 * The capacity forecast is not a card of its own. A date is a property of the
 * disk it is about, so it sits on the disk KPI and on the root filesystem row,
 * where a reader is already looking at the number it describes.
 *
 * Everything read on the two-second poll is already collected by the sampler;
 * everything slow is asked for once when the panel opens. The panel adds no
 * polling of its own beyond the process summary, which backs off to ten
 * seconds and stops when the panel is hidden.
 */
export function MonitorPanel({ visible = true }: { visible?: boolean }): React.JSX.Element {
  const t = useT()
  const { server, metrics: m } = useActiveHost()
  const [nonce, setNonce] = useState(0)

  const [sys, setSys] = useState<SysInfo | { error: string } | null>(null)
  const [net, setNet] = useState<NetworkInfo | { error: string } | null>(null)
  const [ports, setPorts] = useState<ListeningPortsInfo | { error: string } | null>(null)
  const [hw, setHw] = useState<HardwareInfo | { error: string } | null>(null)
  const [procs, setProcs] = useState<RemoteProcessesInfo | null>(null)
  const [proto, setProto] = useState<ProtoFilter>('tcp')
  const [portFilter, setPortFilter] = useState('')
  const [portSort, setPortSort] = useState<PortSort>('port')
  const [mountSort, setMountSort] = useState<MountSort>('usage')
  const [svcFilter, setSvcFilter] = useState<ServiceFilter>('all')
  const [svcQuery, setSvcQuery] = useState('')
  const [openUnit, setOpenUnit] = useState<string | null>(null)
  const [unitDetail, setUnitDetail] = useState<UnitDetail | { error: string } | null>(null)
  const [unitLoading, setUnitLoading] = useState(false)
  const [coreSel, setCoreSel] = useState<number | null>(null)

  const refreshMs = useApp((s) => clampMonitorRefresh(s.settings.monitorRefreshMs))
  const refreshSeconds = refreshMs / 1000
  const alertSettings = useApp((s) => s.settings)
  const alertState = useAlerts((s) => s.active)

  const real = server?.demo === false
  const local = server?.id === LOCAL_ID

  // The ports that were listening when this host was first read, so the panel
  // can point at what appeared while it was open. A new public listener is a
  // deploy, a port forward — or something nobody meant to start.
  const portBaseline = useRef<{ serverId: string; keys: Set<string> } | null>(null)

  const capacity = useCapacityReport(server?.id ?? null, 1, visible, nonce)

  useEffect(() => {
    if (!server || !real || !visible) return
    let live = true
    const target = execTargetFor(server)
    setSys(null)
    setNet(null)
    setPorts(null)
    setHw(null)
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
    void window.lanifshell?.fleet
      ?.hardware?.(target)
      .then((r) => live && setHw(r))
      .catch((e: unknown) => live && setHw({ error: e instanceof Error ? e.message : String(e) }))
    return () => {
      live = false
    }
  }, [server, real, nonce, visible])

  // The process summary is the one read this panel owns. Ten seconds, and only
  // while the panel is on screen: a process list is a living thing, and paying
  // for it at the monitor's two-second cadence would compete with the terminal
  // on the same connection.
  useEffect(() => {
    if (!server || !real || !visible) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const target = execTargetFor(server)
    const load = async (): Promise<void> => {
      if (document.visibilityState === 'hidden') {
        timer = setTimeout(() => void load(), 10_000)
        return
      }
      try {
        const r = await window.lanifshell?.fleet?.processes?.(target)
        if (live && r && !('error' in r)) setProcs(r)
      } catch {
        // The processes card says nothing rather than claiming the host has no
        // processes; the metrics strip already reports unreachability.
      }
      if (live) timer = setTimeout(() => void load(), 10_000)
    }
    void load()
    return () => {
      live = false
      if (timer) clearTimeout(timer)
    }
  }, [server, real, visible, nonce])

  useEffect(() => {
    if (!openUnit || !server || !real || !visible) return
    let live = true
    setUnitLoading(true)
    setUnitDetail(null)
    void window.lanifshell?.fleet
      ?.unitDetail?.(execTargetFor(server), openUnit)
      .then((r) => live && setUnitDetail(r))
      .catch((e: unknown) => live && setUnitDetail({ error: e instanceof Error ? e.message : String(e) }))
      .finally(() => live && setUnitLoading(false))
    return () => {
      live = false
    }
  }, [openUnit, server, real, visible])

  useEffect(() => {
    setOpenUnit(null)
    setUnitDetail(null)
    setProcs(null)
    setCoreSel(null)
  }, [server?.id, server?.rev])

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

  // "New since this panel opened", never "new since the host booted": the
  // baseline is the first answer, and it is reset when the server changes.
  const newPorts = useMemo(() => {
    if (!ports || 'error' in ports || !server) return new Set<string>()
    const current = new Set(ports.ports.map(portKey))
    const base = portBaseline.current
    if (!base || base.serverId !== server.id) {
      portBaseline.current = { serverId: server.id, keys: current }
      return new Set<string>()
    }
    return new Set([...current].filter((k) => !base.keys.has(k)))
  }, [ports, server])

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

  const topCpu = useMemo(() => {
    if (!procs) return []
    return [...procs.processes].sort((a, b) => b.cpu - a.cpu).slice(0, 5)
  }, [procs])
  const topMem = useMemo(() => {
    if (!procs) return []
    return [...procs.processes].sort((a, b) => b.mem - a.mem).slice(0, 5)
  }, [procs])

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

  const sysVal = sys && 'osName' in sys ? sys : null
  const hwVal = hw && !('error' in hw) ? hw : null
  const portsVal = ports && !('error' in ports) ? ports : null

  const readOnlyMounts = mounts.filter((mt) => mt.readOnly === true)
  const diskTrend = capacity.report?.trends.find((tr) => tr.metric === 'diskPct') ?? null
  const diskForecast = diskTrend?.forecast ?? null

  const ntpText =
    sysVal === null
      ? '—'
      : sysVal.ntpSynchronized === null
        ? '—'
        : sysVal.ntpSynchronized
          ? sysVal.clockOffsetMs !== null
            ? t('panel.monitor.ntp.syncedOffset', {
                ms: Math.round(Math.abs(sysVal.clockOffsetMs))
              })
            : t('panel.monitor.ntp.synced')
          : t('panel.monitor.ntp.unsynced')

  // Grouped so the identity rows that are always meaningful stay at the top
  // and the long tail of memory/disk/system fields does not tower over the
  // cards beside it. Rows the host could not answer are dropped rather than
  // printed as a column of dashes.
  const identityInfo: [string, string][] = [
    [t('panel.monitor.info.hostname'), host?.hostname ?? server.name],
    [t('panel.monitor.info.os'), sysVal?.osName || distro || server.os],
    [t('panel.monitor.info.kernel'), sysVal?.kernel || host?.kernel || '—'],
    [t('panel.sysinfo.arch'), sysVal?.arch || '—'],
    [t('panel.sysinfo.cpuModel'), sysVal?.cpuModel || '—'],
    [t('panel.monitor.info.cores'), t('panel.monitor.vcpu', { count: cores })],
    [t('panel.sysinfo.cpuMhz'), sysVal?.cpuMhz ? `${sysVal.cpuMhz} MHz` : '—']
  ]
  const memoryInfo: [string, string][] = [
    [t('panel.monitor.info.memory'), host ? bytes(host.memTotal) : sysVal?.memTotalKb ? mib(sysVal.memTotalKb) : '—'],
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
        ? t('panel.monitor.procCount', { running: host.procRunning ?? 0, total: host.procTotal })
        : '—'
    ],
    [t('panel.monitor.info.oomKills'), host?.oomKills != null ? String(host.oomKills) : '—']
  ]
  const diskInfo: [string, string][] = [
    [
      t('panel.monitor.info.usedDisk', { root: host?.diskRoot ?? '/' }),
      host
        ? `${bytes(host.diskUsed)} / ${bytes(host.diskTotal)}${host.diskPct === null ? '' : ` (${host.diskPct.toFixed(0)}%)`}`
        : '—'
    ],
    [
      t('panel.monitor.info.inodes', { root: host?.diskRoot ?? '/' }),
      host?.inodePct == null ? '—' : asPct(host.inodePct)
    ],
    [t('panel.monitor.info.readOnlyMounts'), t('panel.monitor.count', { count: readOnlyMounts.length })]
  ]
  const systemInfo: [string, string][] = [
    [t('panel.monitor.info.uptime'), uptime],
    [t('panel.sysinfo.bootedAt'), sysVal?.bootedAt || '—'],
    [t('panel.sysinfo.virtualization'), sysVal?.virtualization || '—'],
    [t('panel.sysinfo.timezone'), sysVal?.timezone || '—'],
    [t('panel.monitor.info.ntp'), ntpText],
    [
      t('panel.monitor.info.rebootRequired'),
      sysVal === null ? '—' : sysVal.rebootRequired === null ? '—' : sysVal.rebootRequired ? t('panel.monitor.yes') : t('panel.monitor.no')
    ],
    [
      t('panel.monitor.info.sessions'),
      sysVal === null ? '—' : t('panel.monitor.count', { count: sysVal.sessions.length })
    ],
    [
      t('panel.monitor.info.latency'),
      m?.latencyMs != null ? `${Math.round(m.latencyMs)} ms` : '—'
    ],
    [t('panel.monitor.info.serverIp'), server.host]
  ]

  // The live strip reads the same poll the four sidebar gauges do.
  const cpuVal = m?.cpu ?? 0
  const ramVal = m?.ram ?? 0
  const diskVal = m?.disk ?? 0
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

  /**
   * Only things that need acting on. An idle, healthy host shows no strip at
   * all, so the absence of this row is itself the all-clear.
   *
   * Resource readings use the SAME line the alert store uses — the per-host
   * threshold for CPU and memory, the fixed danger lines for inodes and load —
   * so the strip and the status-bar chip cannot disagree about one host.
   */
  const cpuLine = hostThreshold(
    alertSettings.resourceAlertThreshold,
    alertSettings.resourceAlertThresholds,
    server.id
  )
  const alerts: AlertChip[] = []
  if (real && m?.error) alerts.push({ key: 'probe', text: t('panel.monitor.alert.probe'), tone: 'danger' })
  if (failedServices.length > 0) {
    alerts.push({
      key: 'services',
      text: t('panel.monitor.alert.failed', { count: failedServices.length }),
      tone: 'danger'
    })
  }
  const resourceAlert = (kind: AlertChip['kind'], over: boolean, text: string): void => {
    if (!over || !kind) return
    // The reading is shown even when alerting is switched off — this strip is
    // a display of the host, not a notification. The snooze and acknowledge
    // actions are attached only when the alert store is actually tracking the
    // condition, because a button that writes a snooze for a chip the store
    // does not know about would silence nothing.
    const tracked = Boolean(alertState[`${server.id}:${kind}`])
    alerts.push({ key: kind, text, tone: 'warn', ...(tracked ? { kind } : {}) })
  }
  resourceAlert('cpu', cpuVal >= cpuLine, t('panel.monitor.alert.cpu', { pct: cpuVal.toFixed(0) }))
  resourceAlert('ram', ramVal >= cpuLine, t('panel.monitor.alert.memory', { pct: ramVal.toFixed(0) }))
  resourceAlert(
    'inode',
    host?.inodePct != null && host.inodePct > INODE_DANGER,
    t('panel.monitor.alert.inode', { pct: (host?.inodePct ?? 0).toFixed(0) })
  )
  resourceAlert(
    'load',
    host?.load1 != null && cores > 0 && host.load1 / cores >= LOAD_DANGER,
    t('panel.monitor.alert.load', { value: (host?.load1 ?? 0).toFixed(2) })
  )
  if (readOnlyMounts.length > 0) {
    alerts.push({
      key: 'readonly',
      text: t('panel.monitor.alert.readOnlyMounts', { count: readOnlyMounts.length }),
      tone: 'danger'
    })
  }
  // An OOM kill is an event, not a state: the alarm stands for ten minutes and
  // then the row is simply part of the host's history again.
  if (m?.oomKills && m.oomAt && Date.now() - m.oomAt < 10 * 60 * 1000) {
    alerts.push({ key: 'oom', text: t('panel.monitor.alert.oom', { count: m.oomKills }), tone: 'danger' })
  }
  if (m?.rebootAt && Date.now() - m.rebootAt < 24 * 60 * 60 * 1000) {
    alerts.push({
      key: 'reboot',
      text: t('panel.monitor.alert.rebooted', { when: new Date(m.rebootAt).toLocaleString() }),
      tone: 'warn'
    })
  }
  if (m && m.retransPct >= 1) {
    alerts.push({ key: 'retrans', text: t('panel.monitor.alert.retrans', { pct: m.retransPct.toFixed(1) }), tone: 'warn' })
  }
  if (m && (m.netErrs > 0.05 || m.netDrops > 0.05)) {
    alerts.push({ key: 'neterr', text: t('panel.monitor.alert.netErrors'), tone: 'warn' })
  }
  if (m && m.swapIn + m.swapOut > 0.5) {
    alerts.push({ key: 'swapact', text: t('panel.monitor.alert.swapActivity'), tone: 'warn' })
  }
  if (sysVal?.clockOffsetMs != null && Math.abs(sysVal.clockOffsetMs) > 1000) {
    alerts.push({
      key: 'clock',
      text: t('panel.monitor.alert.clock', { ms: Math.round(Math.abs(sysVal.clockOffsetMs)) }),
      tone: 'warn'
    })
  } else if (sysVal?.ntpSynchronized === false) {
    alerts.push({ key: 'ntp', text: t('panel.monitor.alert.ntp'), tone: 'warn' })
  }
  if (sysVal?.rebootRequired === true) {
    alerts.push({ key: 'rebootreq', text: t('panel.monitor.alert.rebootRequired'), tone: 'warn' })
  }
  if (newPorts.size > 0) {
    alerts.push({ key: 'newports', text: t('panel.monitor.alert.newPorts', { count: newPorts.size }), tone: 'warn' })
  }
  if (hwVal) {
    const failing = hwVal.smart.filter((d) => d.passed === false)
    if (failing.length > 0) {
      alerts.push({
        key: 'smart',
        text: t('panel.monitor.alert.smart', { count: failing.length }),
        tone: 'danger'
      })
    }
    const degraded = hwVal.raid.filter((a) => !/^active$/i.test(a.state))
    if (degraded.length > 0) {
      alerts.push({ key: 'raid', text: t('panel.monitor.alert.raid'), tone: 'danger' })
    }
    const badPool = hwVal.zpools.filter((p) => !/^ONLINE$/i.test(p.health))
    if (badPool.length > 0) {
      alerts.push({ key: 'zfs', text: t('panel.monitor.alert.zfs'), tone: 'danger' })
    }
    const hot = hwVal.thermal.filter((r) => r.celsius >= 90)
    if (hot.length > 0) {
      alerts.push({ key: 'hot', text: t('panel.monitor.alert.hot', { count: hot.length }), tone: 'warn' })
    }
  }

  const selectedCore = coreSel !== null ? m?.coreHistory[coreSel] : undefined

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
              <span key={a.key} className={clsx('chip', a.tone, a.kind && 'chip-with-actions')}>
                {a.text}
                {a.kind && (
                  <>
                    <button
                      className="chip-action"
                      title={t('panel.monitor.alert.snoozeHour')}
                      onClick={() => snoozeAlert(server.id, a.kind!, 60 * 60 * 1000)}
                    >
                      <BellOff size={10} />
                    </button>
                    <button
                      className="chip-action"
                      title={t('panel.monitor.alert.acknowledge')}
                      onClick={() => acknowledgeAlert(server.id, a.kind!)}
                    >
                      <Check size={10} />
                    </button>
                  </>
                )}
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
                {k.key === 'disk' && diskForecast && (
                  <span
                    className={clsx(
                      'mon-kpi-detail mono',
                      diskForecast.ok && diskForecast.days <= 7 && 'warn-text'
                    )}
                    title={forecastSentence(t, 'diskPct', diskForecast)}
                  >
                    {forecastShort(t, 'diskPct', diskForecast)}
                  </span>
                )}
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
              <div className="mon-net-stack">
                <Sparkline data={m?.rxHistory ?? []} color="var(--accent)" height={24} />
                <Sparkline data={m?.txHistory ?? []} color="var(--warn)" height={24} />
              </div>
            </div>
          </div>

          {host?.cpuCores && host.cpuCores.length > 0 && (
            <div className="mon-cores-wrap">
              <span className="mon-sub">{t('panel.monitor.perCore')}</span>
              <div className="mon-cores">
                {host.cpuCores.map((v, i) => (
                  <button
                    className={clsx('mon-core', coreSel === i && 'selected')}
                    key={i}
                    title={`CPU ${i} · ${v.toFixed(1)}%`}
                    onClick={() => setCoreSel((cur) => (cur === i ? null : i))}
                  >
                    <span
                      style={{
                        height: `${Math.max(4, Math.min(100, v))}%`,
                        background: tone(v)
                      }}
                    />
                  </button>
                ))}
              </div>
              {coreSel !== null && selectedCore && (
                <div className="mon-core-detail">
                  <span className="mon-sub mono">
                    CPU {coreSel} · {host.cpuCores[coreSel]?.toFixed(1) ?? '—'}%
                  </span>
                  <Sparkline data={selectedCore} color={tone(host.cpuCores[coreSel] ?? 0)} height={22} />
                </div>
              )}
            </div>
          )}

          {(splitChips.length > 0 || host?.procTotal != null || loadText !== '—' || m?.latencyMs != null) && (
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
              {host?.diskReadBytes != null && (
                <span className="chip" title={t('panel.monitor.diskIoHint')}>
                  {t('panel.monitor.diskIo')} ↓ {rate(m?.diskRead ?? 0)} ↑ {rate(m?.diskWrite ?? 0)}
                  {m ? ` · ${m.iops.toFixed(0)} IOPS · ${m.ioUtil.toFixed(0)}%` : ''}
                </span>
              )}
              {host?.swapInPages != null && (
                <span className="chip" title={t('panel.monitor.swapActivity')}>
                  {t('panel.monitor.swapActivityShort', {
                    in: (m?.swapIn ?? 0).toFixed(1),
                    out: (m?.swapOut ?? 0).toFixed(1)
                  })}
                </span>
              )}
              {host?.tcpRetransSegs != null && (
                <span className={clsx('chip', (m?.retransPct ?? 0) >= 1 && 'warn')} title={t('panel.monitor.retransHint')}>
                  {t('panel.monitor.retrans', { pct: (m?.retransPct ?? 0).toFixed(2) })}
                </span>
              )}
              {m?.latencyMs != null && (
                <span className="chip" title={t('panel.monitor.latencyHint')}>
                  {t('panel.monitor.latency', { ms: Math.round(m.latencyMs) })}
                </span>
              )}
            </div>
          )}
        </section>

        <section className="rp-card mon-info">
          <h4>
            <Cpu size={13} /> {t('panel.monitor.systemInfo')}
          </h4>
          <div className="info-grid">
            {identityInfo.map(([k, v]) => (
              <div className="info-item" key={k}>
                <span className="k">{k}</span>
                <span className="v selectable">{v}</span>
              </div>
            ))}
          </div>
          <div className="info-sections">
            {(
              [
                ['memory', t('panel.monitor.infoGroup.memory'), memoryInfo],
                ['disk', t('panel.monitor.infoGroup.disk'), diskInfo],
                ['system', t('panel.monitor.infoGroup.system'), systemInfo]
              ] as const
            ).map(([key, title, rows]) => {
              const shown = rows.filter(([, v]) => v !== '—')
              if (shown.length === 0) return null
              return (
                <details className="info-fold" key={key}>
                  <summary>
                    <ChevronRight size={11} /> {title}
                    <span className="mon-sub mono">{shown.length}</span>
                  </summary>
                  <div className="info-grid">
                    {shown.map(([k, v]) => (
                      <div className="info-item" key={k}>
                        <span className="k">{k}</span>
                        <span className="v selectable">{v}</span>
                      </div>
                    ))}
                  </div>
                </details>
              )
            })}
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
                    {mt.readOnly === true && (
                      <span className="chip danger" title={t('panel.monitor.readOnlyHint')}>
                        {t('panel.monitor.readOnly')}
                      </span>
                    )}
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
                  {mt.mount === (host?.diskRoot ?? '/') && diskForecast && (
                    <span
                      className="mon-sub mono"
                      title={forecastSentence(t, 'diskPct', diskForecast)}
                    >
                      {forecastShort(t, 'diskPct', diskForecast)}
                    </span>
                  )}
                </div>
              ))}
            </div>
            {mounts.length > 0 && (
              <span className="faint rp-small mon-capacity-note">
                {t('monitor.capacity.storage.rootOnly')}
              </span>
            )}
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
                    const open = openUnit === s.name
                    return (
                      <div key={s.name}>
                        <button
                          className={clsx('mon-svc', `tone-${status.tone}`, open && 'open')}
                          title={`${s.name} · ${s.active}/${s.sub}${s.description ? ` — ${s.description}` : ''}`}
                          onClick={() => setOpenUnit(open ? null : `${s.name}.service`)}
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
                          <ChevronRight size={11} className={clsx('mon-svc-chevron', open && 'open')} />
                        </button>
                        {open && (
                          <UnitDetailView
                            loading={unitLoading}
                            detail={unitDetail}
                          />
                        )}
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
          {net === null ? (
            <span className="faint rp-small">
              {real && visible ? t('panel.monitor.reading') : t('panel.monitor.notApplicable')}
            </span>
          ) : 'error' in net ? (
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
              {(host?.netErrs != null || host?.tcpRetransSegs != null) && (
                <div className="mon-net-health mono">
                  {host?.netErrs != null && (
                    <span className={clsx((m?.netErrs ?? 0) > 0.05 && 'danger-text')}>
                      {t('panel.monitor.netErrTotal', {
                        errs: host.netErrs,
                        drops: host.netDrops ?? 0
                      })}
                    </span>
                  )}
                  {host?.tcpRetransSegs != null && (
                    <span className={clsx((m?.retransPct ?? 0) >= 1 && 'danger-text')}>
                      {t('panel.monitor.retrans', { pct: (m?.retransPct ?? 0).toFixed(2) })}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        <section className="rp-card mon-ports">
          <h4>
            {t('panel.monitor.listeningPorts')}
            <span className="spacer" />
            <span className="segment">
              {(['tcp', 'udp', 'all'] as const).map((f) => (
                <button key={f} className={clsx('seg-btn', proto === f && 'active')} onClick={() => setProto(f)}>
                  {f === 'all' ? t('panel.monitor.protoAll') : f.toUpperCase()}{' '}
                  <span className="count">{portsVal ? protoCounts(portsVal.ports)[f] : 0}</span>
                </button>
              ))}
            </span>
          </h4>
          {ports === null ? (
            <span className="faint rp-small">
              {real && visible ? t('panel.monitor.reading') : t('panel.monitor.notApplicable')}
            </span>
          ) : 'error' in ports ? (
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
                {filteredPorts.map((p) => {
                  const isNew = newPorts.has(portKey(p))
                  return (
                    <div className={clsx('row rp-port mono', isNew && 'new-port')} key={`${p.proto}-${p.address}-${p.port}`}>
                      <span style={{ minWidth: 46 }}>{p.port}</span>
                      <span className="faint rp-small" style={{ minWidth: 26 }}>{p.proto}</span>
                      <span className="faint rp-small ellipsis" style={{ flex: 1 }}>{p.address}</span>
                      {isNew && <span className="chip warn">{t('panel.monitor.portNew')}</span>}
                      {p.pid !== undefined && (
                        <span className="faint rp-small mono">{p.pid}</span>
                      )}
                      <span className="ellipsis" style={{ maxWidth: 110 }} title={p.process}>
                        {p.process ?? '—'}
                      </span>
                    </div>
                  )
                })}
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

        {/* Hardware the poll has no business carrying: temperatures, GPUs,
            RAID, ZFS and SMART. Empty is the ordinary answer on a VM. */}
        <section className="rp-card mon-hardware">
          <h4>
            <Thermometer size={13} /> {t('panel.monitor.hardware')}
          </h4>
          {hw === null ? (
            <span className="faint rp-small">
              {real && visible ? t('panel.monitor.reading') : t('panel.monitor.notApplicable')}
            </span>
          ) : 'error' in hw ? (
            <span className="faint rp-small">{t('panel.monitor.readFailed', { error: hw.error })}</span>
          ) : (
            <HardwareView hw={hw} />
          )}
        </section>

        {/* Who is spending the CPU, without leaving the monitor for the
            Processes view. Ten-second reads, capped at five rows a side. */}
        <section className="rp-card mon-top">
          <h4>
            <Gauge size={13} /> {t('panel.monitor.topProcesses')}
            <span className="spacer" />
            {procs !== null && (
              <span className="mon-kpi-detail mono">
                {t('panel.monitor.procOf', { shown: Math.min(procs.total, 2000), total: procs.total })}
              </span>
            )}
          </h4>
          {procs === null ? (
            <span className="faint rp-small">
              {real && visible ? t('panel.monitor.reading') : t('panel.monitor.notApplicable')}
            </span>
          ) : (
            <div className="mon-top-grid">
              <TopList title={t('panel.monitor.topCpu')} rows={topCpu} metric="cpu" />
              <TopList title={t('panel.monitor.topMem')} rows={topMem} metric="mem" />
            </div>
          )}
        </section>

        {/* Containers used to have a tab of their own. They are part of what
            this host is doing, so they live on the same dashboard, last. */}
        <DockerPanel embedded visible={visible} />
        </div>
      </div>
    </div>
  )
}

function UnitDetailView({
  loading,
  detail
}: {
  loading: boolean
  detail: UnitDetail | { error: string } | null
}): React.JSX.Element {
  const t = useT()
  if (loading) {
    return (
      <div className="mon-unit-detail">
        <Loader2 size={12} className="spin" /> {t('panel.monitor.reading')}
      </div>
    )
  }
  if (!detail) return <div className="mon-unit-detail" />
  if ('error' in detail) {
    return <div className="mon-unit-detail faint">{t('panel.monitor.readFailed', { error: detail.error })}</div>
  }
  const facts = [
    detail.restarts !== null ? t('panel.monitor.unit.restarts', { count: detail.restarts }) : '',
    detail.since ? t('panel.monitor.unit.since', { when: detail.since }) : '',
    detail.memoryBytes !== null ? t('panel.monitor.unit.memory', { size: bytes(detail.memoryBytes) }) : ''
  ].filter(Boolean)
  return (
    <div className="mon-unit-detail">
      {facts.length > 0 && <span className="mon-sub mono">{facts.join(' · ')}</span>}
      {detail.journal.length > 0 ? (
        <pre className="mon-unit-journal mono">{detail.journal.join('\n')}</pre>
      ) : (
        <span className="faint rp-small">{t('panel.monitor.unit.noJournal')}</span>
      )}
    </div>
  )
}

function HardwareView({ hw }: { hw: HardwareInfo }): React.JSX.Element {
  const t = useT()
  const nothing =
    hw.thermal.length === 0 &&
    hw.gpus.length === 0 &&
    hw.raid.length === 0 &&
    hw.zpools.length === 0 &&
    hw.smart.length === 0
  if (nothing) {
    return <span className="faint rp-small">{t('panel.monitor.hardwareNone')}</span>
  }
  return (
    <div className="col mon-hw" style={{ gap: 8 }}>
      {hw.thermal.length > 0 && (
        <div className="mon-hw-row">
          <span className="mon-sub">{t('panel.monitor.hw.thermal')}</span>
          <div className="mon-hw-values">
            {hw.thermal.slice(0, 8).map((r) => (
              <span key={r.label} className={clsx('chip', r.celsius >= 90 && 'danger', r.celsius >= 80 && 'warn')}>
                {r.label} {r.celsius.toFixed(0)}°C
              </span>
            ))}
          </div>
        </div>
      )}
      {hw.gpus.length > 0 && (
        <div className="mon-hw-row">
          <span className="mon-sub">{t('panel.monitor.hw.gpu')}</span>
          <div className="mon-hw-values">
            {hw.gpus.map((g, i) => (
              <span className="chip" key={`${g.name}-${i}`}>
                {g.name}
                {g.utilPct !== null ? ` · ${g.utilPct}%` : ''}
                {g.tempC !== null ? ` · ${g.tempC}°C` : ''}
                {g.memUsedMb !== null && g.memTotalMb !== null
                  ? ` · ${Math.round(g.memUsedMb / 1024)}/${Math.round(g.memTotalMb / 1024)} GiB`
                  : ''}
              </span>
            ))}
          </div>
        </div>
      )}
      {hw.raid.length > 0 && (
        <div className="mon-hw-row">
          <span className="mon-sub">{t('panel.monitor.hw.raid')}</span>
          <div className="mon-hw-values">
            {hw.raid.map((a) => (
              <span key={a.name} className={clsx('chip', !/^active$/i.test(a.state) && 'danger')}>
                {a.name} {a.level} {a.state} <span className="mono">{a.detail}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      {hw.zpools.length > 0 && (
        <div className="mon-hw-row">
          <span className="mon-sub">{t('panel.monitor.hw.zfs')}</span>
          <div className="mon-hw-values">
            {hw.zpools.map((z) => (
              <span key={z.name} className={clsx('chip', !/^ONLINE$/i.test(z.health) && 'danger')}>
                {z.name} {z.size} · {z.alloc} · {z.capPct === null ? '—' : `${z.capPct}%`} · {z.health}
              </span>
            ))}
          </div>
        </div>
      )}
      {hw.smart.length > 0 && (
        <div className="mon-hw-row">
          <span className="mon-sub">{t('panel.monitor.hw.smart')}</span>
          <div className="mon-hw-values">
            {hw.smart.map((d) => (
              <span key={d.device} className={clsx('chip', d.passed === false && 'danger', d.passed === true && 'ok')}>
                {d.device}
                {d.model ? ` ${d.model}` : ''}
                {d.tempC !== null ? ` ${d.tempC}°C` : ''}
                {d.passed === false ? ` · ${t('panel.monitor.hw.failing')}` : ''}
                {d.passed === true ? ` · ${t('panel.monitor.hw.passed')}` : ''}
              </span>
            ))}
          </div>
        </div>
      )}
      {hw.probed.smart === false && (
        <span className="faint rp-small">{t('panel.monitor.hw.noSmart')}</span>
      )}
    </div>
  )
}

function TopList({
  title,
  rows,
  metric
}: {
  title: string
  rows: RemoteProcessesInfo['processes']
  metric: 'cpu' | 'mem'
}): React.JSX.Element {
  // Bars are relative to the leader in this list, not to 100%: the question is
  // "who is spending it", and on a host where the answer is 4% every bar being
  // a sliver would read as "nothing to see" rather than as a ranking.
  const peak = Math.max(0.01, ...rows.map((p) => (metric === 'cpu' ? p.cpu : p.mem)))
  return (
    <div className="mon-top-list">
      <span className="mon-sub">{title}</span>
      {rows.map((p) => {
        const value = metric === 'cpu' ? p.cpu : p.mem
        return (
          <div
            className="mon-top-row mono"
            key={p.pid}
            style={{
              background: `linear-gradient(to right, var(--accent-soft) ${Math.max(2, (value / peak) * 100).toFixed(1)}%, transparent ${Math.max(2, (value / peak) * 100).toFixed(1)}%)`
            }}
          >
            <span className="faint" style={{ minWidth: 48 }}>{p.pid}</span>
            <span className="ellipsis" style={{ flex: 1 }} title={p.command}>
              {p.command}
            </span>
            <span className="mon-top-value">
              {metric === 'cpu' ? `${p.cpu.toFixed(1)}%` : `${p.mem.toFixed(1)}%`}
            </span>
          </div>
        )
      })}
    </div>
  )
}
