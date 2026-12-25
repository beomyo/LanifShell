import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Loader2,
  Pin,
  RefreshCw,
  Search,
  Skull,
  X
} from 'lucide-react'
import { useActiveHostServer } from './ActiveHostMetrics'
import { useT } from '../../lib/i18n'
import { bytes as formatBytes, clsx, rate } from '../../lib/format'
import { sshTargetFor } from '../../lib/ssh'
import { ContextMenu, type MenuEntry } from '../connections/ContextMenu'
import { Switch } from '../common/Switch'
import { toast } from '../../store/toast'
import { LOCAL_ID, LOCAL_TARGET } from '../../../../shared/execTarget'
import {
  elapsedSeconds,
  formatKiB,
  isSystemProcess
} from '../../../../shared/remoteProcesses'
import type { RemoteProcess, RemoteProcessesInfo } from '../../../../shared/remoteProcesses'
import type { Server } from '../../types'

/** How often the open monitor re-reads the table. Fast enough to watch a
 *  process tree change, slow enough not to compete with a terminal on the same
 *  connection. */
const POLL_MS = 3_000
/** Rows rendered at once. A 2 000-row table is slow to paint and unreadable;
 *  the filter is there for the rest. */
const MAX_ROWS = 2000

type SortKey =
  | 'pid'
  | 'ppid'
  | 'user'
  | 'cpu'
  | 'mem'
  | 'rss'
  | 'vsz'
  | 'net'
  | 'state'
  | 'elapsed'
  | 'command'
  | 'cwd'

/** Columns whose interesting end is the large one. */
const NUMERIC: SortKey[] = ['pid', 'ppid', 'cpu', 'mem', 'rss', 'vsz', 'net', 'elapsed']

const SORT_LABEL: Record<SortKey, string> = {
  pid: 'PID',
  ppid: 'PPID',
  user: 'USER',
  cpu: 'CPU%',
  mem: 'MEM%',
  rss: 'RSS',
  vsz: 'VSZ',
  net: 'NET',
  state: 'STATE',
  elapsed: 'ELAPSED',
  command: 'COMMAND',
  cwd: 'LOCATION'
}

/** The table's columns, in draw order. Keyed by sort key so a header is one
 *  thing rather than a label and a separate width lookup; the expand chevron
 *  has no key because nothing sorts it. */
const COLUMN_IDS: SortKey[] = [
  'pid',
  'ppid',
  'user',
  'cpu',
  'mem',
  'rss',
  'vsz',
  'net',
  'state',
  'elapsed',
  'command',
  'cwd'
]

/** Where a column starts. The narrow numeric ones are sized for their
 *  contents; the command line and the location split what is left. */
const DEFAULT_WIDTHS: Record<SortKey, number> = {
  pid: 62,
  ppid: 62,
  user: 90,
  cpu: 60,
  mem: 60,
  rss: 78,
  vsz: 78,
  net: 196,
  state: 52,
  elapsed: 84,
  command: 320,
  cwd: 240
}
const MIN_COLUMN_WIDTH = 44
/** The chevron column is not resizable: it is one glyph. */
const EXPAND_WIDTH = 22
const WIDTHS_KEY = 'lanifshell.processes.widths'
const PIN_KEY = 'lanifshell.processes.pinned'

const HIDE_SYSTEM_KEY = 'lanifshell.processes.hideSystem'
const SORT_KEY = 'lanifshell.processes.sort'
const SORT_DESC_KEY = 'lanifshell.processes.sortDesc'

const isSortKey = (v: string | null): v is SortKey =>
  v !== null && Object.prototype.hasOwnProperty.call(SORT_LABEL, v)

function readBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key)
    return v === null ? fallback : v === '1'
  } catch {
    return fallback
  }
}

/** Dragged column widths, clamped and keyed to columns that still exist. */
function readWidths(): Partial<Record<SortKey, number>> {
  try {
    const raw = localStorage.getItem(WIDTHS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const widths: Partial<Record<SortKey, number>> = {}
    for (const id of COLUMN_IDS) {
      const w = (parsed as Record<string, unknown>)[id]
      if (typeof w === 'number' && Number.isFinite(w)) {
        widths[id] = Math.max(MIN_COLUMN_WIDTH, Math.round(w))
      }
    }
    return widths
  } catch {
    return {}
  }
}

const execTargetFor = (server: Server): ReturnType<typeof sshTargetFor> =>
  server.id === LOCAL_ID
    ? (LOCAL_TARGET as unknown as ReturnType<typeof sshTargetFor>)
    : sshTargetFor(server)

function pctTone(pct: number): string {
  return pct >= 50 ? 'var(--danger)' : pct >= 20 ? 'var(--warn)' : 'var(--text)'
}

type NetRate = { rx: number; tx: number }

function compare(
  a: RemoteProcess,
  b: RemoteProcess,
  key: SortKey,
  netRates?: Map<number, NetRate> | null
): number {
  switch (key) {
    case 'pid':
      return a.pid - b.pid
    case 'ppid':
      return a.ppid - b.ppid
    case 'cpu':
      return a.cpu - b.cpu
    case 'mem':
      return a.mem - b.mem
    case 'rss':
      return a.rss - b.rss
    case 'vsz':
      return a.vsz - b.vsz
    case 'net': {
      // Sorted by the rate currently on screen, not by the cumulative
      // counters: the question this column answers is "who is using the
      // bandwidth now", and a process that transferred a lot an hour ago
      // should not outrank one that is busy this second. The rates are
      // passed in, so a pinned table keeps the ordering of the sample it is
      // showing.
      const ra = netRates?.get(a.pid)
      const rb = netRates?.get(b.pid)
      return (ra ? ra.rx + ra.tx : 0) - (rb ? rb.rx + rb.tx : 0)
    }
    case 'elapsed':
      return elapsedSeconds(a.elapsed) - elapsedSeconds(b.elapsed)
    case 'state':
      return a.state.localeCompare(b.state)
    case 'user':
      return a.user.localeCompare(b.user)
    case 'command':
      return a.command.localeCompare(b.command)
    case 'cwd':
      // A process whose location the host would not report sorts as an empty
      // string: first ascending, last descending, and never interleaved with
      // real paths by accident.
      return (a.cwd ?? '').localeCompare(b.cwd ?? '')
  }
}

/** How a process's live network speed is drawn in the NET column. */
function NetRateCell({
  supported,
  rates,
  pid,
  unsupportedLabel
}: {
  supported: boolean
  rates: Map<number, NetRate> | null
  pid: number
  unsupportedLabel: string
}): React.JSX.Element {
  if (!supported) {
    return (
      <span className="faint" title={unsupportedLabel}>
        —
      </span>
    )
  }
  if (rates === null) return <span className="faint">…</span>
  const nr = rates.get(pid)
  if (!nr || (nr.rx === 0 && nr.tx === 0)) return <span className="faint">—</span>
  return (
    <span title={`↓ ${rate(nr.rx)}  ↑ ${rate(nr.tx)}`} className="net-active">
      {nr.rx > 0 && <span>↓{rate(nr.rx)} </span>}
      {nr.tx > 0 && <span>↑{rate(nr.tx)}</span>}
    </span>
  )
}

/**
 * The full process table for one host.
 *
 * A modal rather than a fourth tab view: it is opened by clicking a number on a
 * monitoring surface, and closing it returns to exactly what was underneath.
 * Every field `ps` can give portably is a column; a row opens to show the full
 * command line, which is usually where the answer is.
 *
 * The table is noisy on a Linux host — a stock desktop runs a few hundred
 * kernel threads whose commands are their bracketed names and nothing else.
 * "Hide system processes" folds those away, and every column is sortable so
 * the same list can be read by CPU, memory, age or owner without retyping the
 * filter.
 */
function ProcessPanelImpl({
  visible = true,
  embedded = false
}: {
  visible?: boolean
  /** Rendered inside the monitor card: no window chrome, no duplicate title,
   *  and the table fills the card's fixed height instead of 95vh. */
  embedded?: boolean
}): React.JSX.Element {
  const t = useT()
  const server = useActiveHostServer()

  const [data, setData] = useState<RemoteProcessesInfo | null>(null)
  /**
   * Per-process network rate, bytes per second, derived from two consecutive
   * samples of the host's cumulative socket counters. Null until a second
   * sample has landed — the first read has no earlier value to subtract, and
   * showing 0 B/s for that one poll would read as "nothing is using the link".
   */
  const [netRates, setNetRates] = useState<Map<number, NetRate> | null>(null)
  /**
   * Whether the last sample said the host reports per-socket counters. Kept
   * beside the data rather than derived from it, so a pinned table keeps the
   * answer it was pinned with.
   */
  const [netSupported, setNetSupported] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState('')
  const [sortKey, setSortKey] = useState<SortKey>(() => {
    try {
      const saved = localStorage.getItem(SORT_KEY)
      return isSortKey(saved) ? saved : 'rss'
    } catch {
      return 'rss'
    }
  })
  const [desc, setDesc] = useState(() => readBool(SORT_DESC_KEY, true))
  const [hideSystem, setHideSystem] = useState(() => readBool(HIDE_SYSTEM_KEY, false))
  /**
   * A pinned table stops reading.
   *
   * The poll is three seconds, which is right for watching a host and wrong for
   * reading one: a row can be gone by the time the pointer reaches it, and the
   * pid someone was about to kill is not there any more. Pinning is the pause
   * button for that — the table on screen stays exactly as it is, with the
   * time it was captured on the foot, until it is unpinned.
   */
  const [pinned, setPinned] = useState(() => readBool(PIN_KEY, false))
  const [widths, setWidths] = useState<Partial<Record<SortKey, number>>>(readWidths)
  const [expanded, setExpanded] = useState<number | null>(null)
  const [nonce, setNonce] = useState(0)
  const [ctx, setCtx] = useState<{ x: number; y: number; proc: RemoteProcess } | null>(null)
  const alive = useRef(true)
  /**
   * Whether a pin restored from the last session has had its one read yet.
   *
   * A restored pin must not open onto an empty card, so it still reads once and
   * then holds. Set false when that read finishes — success or failure — so a
   * host that errors does not quietly keep polling under a pin.
   */
  const pendingPinRead = useRef(pinned)

  const real = server?.demo === false

  // Sticky across sessions: which rows someone considers noise, and how they
  // read a table, does not change because they closed the window.
  useEffect(() => {
    try {
      localStorage.setItem(HIDE_SYSTEM_KEY, hideSystem ? '1' : '0')
    } catch {
      // Private mode or a full quota: the choice still holds for this session.
    }
  }, [hideSystem])
  useEffect(() => {
    try {
      localStorage.setItem(SORT_KEY, sortKey)
      localStorage.setItem(SORT_DESC_KEY, desc ? '1' : '0')
    } catch {
      // Same.
    }
  }, [sortKey, desc])
  useEffect(() => {
    try {
      localStorage.setItem(PIN_KEY, pinned ? '1' : '0')
    } catch {
      // Same.
    }
  }, [pinned])

  useEffect(() => {
    setData(null)
    setError(null)
    setFilter('')
    setExpanded(null)
    setNetRates(null)
    setNetSupported(true)
  }, [server?.id])

  useEffect(() => {
    if (!server || !real || !visible) return
    // A pin restored from the last session must not leave an empty card: it
    // gets one read and then holds. A pin the user just pressed gets none —
    // there is a table on screen by definition, and freezing it is the point.
    if (pinned && !pendingPinRead.current) return
    alive.current = true
    let timer: ReturnType<typeof setInterval> | null = null

    const read = async (): Promise<void> => {
      // Nothing while the window is in the background. The table is a redraw,
      // not a supervised thing that has to keep running.
      if (document.visibilityState === 'hidden') return
      setLoading(true)
      try {
        const res = await window.lanifshell?.fleet?.processes?.(execTargetFor(server))
        if (!alive.current) return
        if (res && 'error' in res) {
          setError(res.error)
        } else if (res) {
          setData(res)
          setNetSupported(res.netSupported)
          setError(null)
        }
      } catch (e) {
        if (alive.current) setError(e instanceof Error ? e.message : String(e))
      } finally {
        if (alive.current) {
          setLoading(false)
          pendingPinRead.current = false
        }
      }
    }

    void read()
    timer = setInterval(() => void read(), POLL_MS)
    return () => {
      alive.current = false
      if (timer) clearInterval(timer)
    }
    // `pinned` is a dependency, not a guard inside `read`: releasing the pin
    // tears this effect down and runs it again, which reads at once rather
    // than waiting out whatever was left of the interval.
  }, [server, real, nonce, visible, pinned])

  // Derive per-process rates from the new sample and the previous one the
  // reader in main attached. The counters are cumulative per socket, so the
  // rate is the delta over the wall time between the two reads. A counter that
  // went backwards means the socket closed (or the process restarted) between
  // samples; that delta is treated as zero rather than as a huge negative
  // rate. The previous sample lives in main, so closing and reopening the
  // monitor does not blank the column for one poll.
  useEffect(() => {
    if (!data) return
    const prev = data.netPrev
    if (!prev || !data.netSupported) {
      setNetRates(null)
      return
    }
    const dt = (data.capturedAt - prev.at) / 1000
    if (dt <= 0.2) return
    const rates = new Map<number, NetRate>()
    for (const p of data.processes) {
      if (!p.net) continue
      const was = prev.byPid[p.pid]
      if (!was) continue
      const rx = Math.max(0, p.net.rx - was.rx) / dt
      const tx = Math.max(0, p.net.tx - was.tx) / dt
      if (rx > 0 || tx > 0) rates.set(p.pid, { rx, tx })
    }
    setNetRates(rates)
  }, [data])

  // Classify once per sample rather than inside two filters and a counter.
  const classified = useMemo(
    () => (data?.processes ?? []).map((p) => ({ p, system: isSystemProcess(p) })),
    [data]
  )
  const systemCount = useMemo(() => classified.filter((r) => r.system).length, [classified])

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase()
    const list = classified
      .filter((r) => !(hideSystem && r.system))
      .map((r) => r.p)
      .filter(
        (p) =>
          !q ||
          String(p.pid).includes(q) ||
          String(p.ppid).includes(q) ||
          p.user.toLowerCase().includes(q) ||
          p.state.toLowerCase().includes(q) ||
          p.elapsed.toLowerCase().includes(q) ||
          p.command.toLowerCase().includes(q) ||
          (p.cwd ?? '').toLowerCase().includes(q)
      )
    list.sort((a, b) =>
      desc ? compare(b, a, sortKey, netRates) : compare(a, b, sortKey, netRates)
    )
    return list
  }, [classified, filter, sortKey, desc, hideSystem, netRates])

  if (!server) {
    return (
      <div className="center-panel process-panel">
        <div className="rp-empty">{t('panel.monitor.noHost')}</div>
      </div>
    )
  }

  const kill = async (proc: RemoteProcess): Promise<void> => {
    const r = await window.lanifshell?.fleet?.killProcess?.(execTargetFor(server), proc.pid, true)
    if (r?.ok) {
      toast(t('panel.processes.killDone', { pid: proc.pid }), 'ok')
      setNonce((n) => n + 1)
    } else {
      toast(t('panel.processes.killFailed', { pid: proc.pid, error: r?.error ?? '' }), 'error')
    }
  }

  const ctxEntries = (proc: RemoteProcess): MenuEntry[] => [
    {
      label: t('panel.processes.kill'),
      detail: `${proc.pid} · ${proc.command.slice(0, 80)}`,
      icon: <Skull size={14} />,
      danger: true,
      onClick: () => void kill(proc)
    }
  ]

  const columnWidth = (id: SortKey): number =>
    Math.max(MIN_COLUMN_WIDTH, Math.round(widths[id] ?? DEFAULT_WIDTHS[id]))

  /** Drag a column's right edge. Same gesture as the file browser's. */
  const startResize = (e: React.MouseEvent, id: SortKey): void => {
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const startWidth = columnWidth(id)
    let latest: Partial<Record<SortKey, number>> = widths
    const move = (ev: MouseEvent): void => {
      const next = { ...latest, [id]: Math.max(MIN_COLUMN_WIDTH, Math.round(startWidth + ev.clientX - startX)) }
      latest = next
      setWidths(next)
    }
    // Written once the drag ends, not on every mousemove: a drag is dozens of
    // events and one decision. From the drag's own copy rather than the
    // render's, which is the state before it began.
    const up = (): void => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      try {
        localStorage.setItem(WIDTHS_KEY, JSON.stringify(latest))
      } catch {
        // Private mode or a full quota: the widths still hold for this session.
      }
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  const pickSort = (key: SortKey): void => {
    if (key === sortKey) setDesc((d) => !d)
    else {
      setSortKey(key)
      // The numeric columns are most useful worst-first; text reads A–Z.
      setDesc(NUMERIC.includes(key))
    }
  }

  const SortHead = ({
    label,
    k,
    right,
    hint
  }: {
    label: string
    k: SortKey
    right?: boolean
    hint: string
  }): React.JSX.Element => (
    <th
      className={clsx('pth', right && 'num')}
      onClick={() => pickSort(k)}
      title={`${hint}\n${t('processes.remote.sortHint')}`}
      aria-sort={sortKey === k ? (desc ? 'descending' : 'ascending') : 'none'}
    >
      {label}
      {sortKey === k ? (desc ? ' ▼' : ' ▲') : ''}
      <span
        className="pth-resize"
        aria-hidden="true"
        onClick={(ev) => ev.stopPropagation()}
        onMouseDown={(ev) => startResize(ev, k)}
      />
    </th>
  )

  // The table is exactly as wide as its columns, as in the file browser: a
  // 100%-wide fixed table hands the leftover back to the columns, which is the
  // width-absorbing a dragged width must not do.
  const tableWidth = EXPAND_WIDTH + COLUMN_IDS.reduce((sum, id) => sum + columnWidth(id), 0)

  const total = data?.total ?? 0
  const shown = Math.min(rows.length, MAX_ROWS)

  return (
    <div className={clsx('center-panel process-panel', embedded && 'embedded')}>
        {!embedded && (
          <div className="process-head">
            <div className="process-head-text">
              <h2>{t('processes.remote.title')}</h2>
              <span className="faint">
                {t('processes.remote.subtitle', { host: server.name || server.host })}
              </span>
            </div>
            <span className="spacer" />
            {data && (
              <span className="faint mono" style={{ fontSize: 'var(--fs-sm)' }}>
                {t('processes.remote.count', { shown, total })}
              </span>
            )}
            <button
              className="icon-btn"
              onClick={() => setNonce((n) => n + 1)}
              title={pinned ? t('processes.remote.unpinTitle') : t('processes.remote.refresh')}
              disabled={loading || pinned}
            >
              <RefreshCw size={15} className={loading && !pinned ? 'spin' : undefined} />
            </button>
          </div>
        )}

        <div className="process-toolbar">
          <Search size={14} className="faint" />
          <input
            className="input"
            autoFocus={!embedded}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('processes.remote.filter')}
          />
          {filter && (
            <button className="icon-btn" onClick={() => setFilter('')} title={t('common.clear')}>
              <X size={14} />
            </button>
          )}
          <span className="spacer" />
          <button
            className={clsx('btn sm process-pin', pinned && 'active')}
            onClick={() => {
              // A read still in flight when the pin goes on is abandoned by the
              // effect's cleanup, so its spinner would otherwise spin forever.
              setPinned((v) => !v)
              setLoading(false)
            }}
            title={pinned ? t('processes.remote.unpinTitle') : t('processes.remote.pinTitle')}
            aria-pressed={pinned}
          >
            <Pin size={12} />
            <span>{t('processes.remote.pin')}</span>
          </button>
          <label className="process-toggle" title={t('processes.remote.systemHint')}>
            <Switch
              checked={hideSystem}
              onChange={setHideSystem}
              label={t('processes.remote.hideSystem')}
            />
            <span>{t('processes.remote.hideSystem')}</span>
            {systemCount > 0 && <span className="faint mono">{systemCount}</span>}
          </label>
          <select
            className="input process-sort-select"
            value={sortKey}
            onChange={(e) => {
              const k = e.target.value
              if (isSortKey(k)) {
                setSortKey(k)
                setDesc(NUMERIC.includes(k))
              }
            }}
            title={t('processes.remote.sortBy')}
          >
            {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => (
              <option key={k} value={k}>
                {SORT_LABEL[k]}
              </option>
            ))}
          </select>
          <button
            className="icon-btn"
            onClick={() => setDesc((d) => !d)}
            title={desc ? t('processes.remote.descending') : t('processes.remote.ascending')}
          >
            {desc ? <ArrowDown size={14} /> : <ArrowUp size={14} />}
          </button>
        </div>

        {!real && <div className="process-note">{t('processes.remote.demo')}</div>}

        {hideSystem && systemCount > 0 && (
          <div className="process-note">
            {t('processes.remote.systemHidden', { count: systemCount })}
          </div>
        )}

        {data && !netSupported && (
          <div className="process-note">{t('processes.remote.netUnsupported')}</div>
        )}

        {error && (
          <div className="process-note danger">
            <AlertTriangle size={14} /> {t('processes.remote.failed')}: <span className="mono">{error}</span>
          </div>
        )}

        {loading && !data && !error && (
          <div className="process-empty">
            <Loader2 size={20} className="spin" />
            <span>{t('processes.remote.loading')}</span>
          </div>
        )}

        {data && (
          <>
            {rows.length > MAX_ROWS && (
              <div className="process-note">
                {t('processes.remote.truncated', { shown: MAX_ROWS, total: rows.length })}
              </div>
            )}
            {rows.length === 0 && !error && (
              <div className="process-empty">{t('processes.remote.empty')}</div>
            )}
            {rows.length > 0 && (
              <div className="process-table-wrap">
                <table className="process-table" style={{ width: tableWidth }}>
                  {/* Fixed layout plus one width per column is what makes a
                      dragged width stick; without it the browser re-flows the
                      columns around their contents and the drag does nothing. */}
                  <colgroup>
                    <col style={{ width: EXPAND_WIDTH }} />
                    {COLUMN_IDS.map((id) => (
                      <col key={id} style={{ width: columnWidth(id) }} />
                    ))}
                  </colgroup>
                  <thead>
                    <tr>
                      <th className="pth narrow" aria-label="expand" />
                      <SortHead label="PID" k="pid" right hint={t('panel.processes.hint.pid')} />
                      <SortHead label="PPID" k="ppid" right hint={t('panel.processes.hint.ppid')} />
                      <SortHead label="USER" k="user" hint={t('panel.processes.hint.user')} />
                      <SortHead label="CPU%" k="cpu" right hint={t('panel.processes.hint.cpu')} />
                      <SortHead label="MEM%" k="mem" right hint={t('panel.processes.hint.mem')} />
                      <SortHead label="RSS" k="rss" right hint={t('panel.processes.hint.rss')} />
                      <SortHead label="VSZ" k="vsz" right hint={t('panel.processes.hint.vsz')} />
                      <SortHead label="NET" k="net" right hint={t('panel.processes.hint.net')} />
                      <SortHead label="STATE" k="state" hint={t('panel.processes.hint.state')} />
                      <SortHead label="ELAPSED" k="elapsed" hint={t('panel.processes.hint.elapsed')} />
                      <SortHead label="COMMAND" k="command" hint={t('panel.processes.hint.command')} />
                      <SortHead label="LOCATION" k="cwd" hint={t('panel.processes.hint.cwd')} />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, MAX_ROWS).map((p) => {
                      const open = expanded === p.pid
                      const system = isSystemProcess(p)
                      return (
                        <Fragment key={p.pid}>
                          <tr
                            className={clsx('process-row', open && 'open', system && 'system')}
                            onClick={() => setExpanded(open ? null : p.pid)}
                            onContextMenu={(e) => {
                              e.preventDefault()
                              setCtx({ x: e.clientX, y: e.clientY, proc: p })
                            }}
                          >
                            <td className="pcell narrow">
                              {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            </td>
                            <td className="pcell num mono">{p.pid}</td>
                            <td className="pcell num mono">{p.ppid || '—'}</td>
                            <td className="pcell mono ellipsis" title={p.user}>
                              {p.user}
                            </td>
                            <td className="pcell num mono" style={{ color: pctTone(p.cpu) }}>
                              {p.cpu.toFixed(1)}
                            </td>
                            <td className="pcell num mono" style={{ color: pctTone(p.mem) }}>
                              {p.mem.toFixed(1)}
                            </td>
                            <td className="pcell num mono">{formatKiB(p.rss)}</td>
                            <td className="pcell num mono">{formatKiB(p.vsz)}</td>
                            <td className="pcell num mono net-cell">
                              <NetRateCell
                                supported={netSupported}
                                rates={netRates}
                                pid={p.pid}
                                unsupportedLabel={t('processes.remote.netUnsupported')}
                              />
                            </td>
                            <td className="pcell mono">{p.state}</td>
                            <td className="pcell mono">{p.elapsed}</td>
                            <td className="pcell mono ellipsis" title={p.command}>
                              {p.command}
                            </td>
                            <td className="pcell mono ellipsis" title={p.cwd}>
                              {p.cwd ?? '—'}
                            </td>
                          </tr>
                          {open && (
                            <tr key={`${p.pid}-detail`} className="process-detail-row">
                              <td colSpan={13}>
                                <div className="process-detail">
                                  <div>
                                    <span className="faint">PID</span>
                                    <span className="mono">{p.pid}</span>
                                  </div>
                                  <div>
                                    <span className="faint">PPID</span>
                                    <span className="mono">{p.ppid || '—'}</span>
                                  </div>
                                  <div>
                                    <span className="faint">USER</span>
                                    <span className="mono">{p.user}</span>
                                  </div>
                                  <div>
                                    <span className="faint">{t('processes.remote.kind')}</span>
                                    <span className="mono">
                                      {system
                                        ? t('processes.remote.kindSystem')
                                        : t('processes.remote.kindUser')}
                                    </span>
                                  </div>
                                  <div>
                                    <span className="faint">CPU</span>
                                    <span className="mono">{p.cpu.toFixed(2)}%</span>
                                  </div>
                                  <div>
                                    <span className="faint">MEM</span>
                                    <span className="mono">
                                      {p.mem.toFixed(2)}% · {formatKiB(p.rss)}
                                    </span>
                                  </div>
                                  <div>
                                    <span className="faint">VSZ</span>
                                    <span className="mono">{formatKiB(p.vsz)}</span>
                                  </div>
                                  <div>
                                    <span className="faint">{t('processes.remote.net')}</span>
                                    <span className="mono">
                                      {!netSupported
                                        ? '—'
                                        : netRates === null
                                          ? '…'
                                          : (() => {
                                              const nr = netRates.get(p.pid)
                                              if (!nr || (nr.rx === 0 && nr.tx === 0)) return '—'
                                              return `↓ ${rate(nr.rx)}  ↑ ${rate(nr.tx)}`
                                            })()}
                                    </span>
                                  </div>
                                  {p.net && (
                                    <div>
                                      <span className="faint">{t('processes.remote.netTotal')}</span>
                                      <span className="mono">
                                        ↓ {formatBytes(p.net.rx)} ↑ {formatBytes(p.net.tx)}
                                      </span>
                                    </div>
                                  )}
                                  <div>
                                    <span className="faint">STATE</span>
                                    <span className="mono">{p.state}</span>
                                  </div>
                                  <div>
                                    <span className="faint">ELAPSED</span>
                                    <span className="mono">{p.elapsed}</span>
                                  </div>
                                  <div className="wide">
                                    <span className="faint">{t('processes.remote.command')}</span>
                                    <span className="mono selectable">{p.command}</span>
                                  </div>
                                  <div className="wide">
                                    <span className="faint">{t('processes.remote.cwd')}</span>
                                    <span className="mono selectable">{p.cwd ?? '—'}</span>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {data && (
              <div className="process-foot faint">
                {t(pinned ? 'processes.remote.pinnedAt' : 'processes.remote.updated', {
                  time: new Date(data.capturedAt).toLocaleTimeString()
                })}
                {' · '}
                {t('processes.remote.sortedBy', {
                  column: SORT_LABEL[sortKey]
                })}
                {hideSystem && systemCount > 0 && (
                  <>
                    {' · '}
                    {t('processes.remote.systemHiddenShort', { count: systemCount })}
                  </>
                )}
              </div>
            )}
          </>
        )}
      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          entries={ctxEntries(ctx.proc)}
          onClose={() => setCtx(null)}
        />
      )}
    </div>
  )
}

/** Memoised against the parent's live-sample re-renders; the table only
 *  redraws when its own poll lands or a control is used. */
export const ProcessPanel = memo(ProcessPanelImpl)
