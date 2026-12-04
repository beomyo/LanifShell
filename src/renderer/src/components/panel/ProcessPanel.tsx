import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Search,
  Skull,
  X
} from 'lucide-react'
import { useActiveHost } from './ActiveHostMetrics'
import { useT } from '../../lib/i18n'
import { clsx } from '../../lib/format'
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
  | 'state'
  | 'elapsed'
  | 'command'

/** Columns whose interesting end is the large one. */
const NUMERIC: SortKey[] = ['pid', 'ppid', 'cpu', 'mem', 'rss', 'vsz', 'elapsed']

const SORT_LABEL: Record<SortKey, string> = {
  pid: 'PID',
  ppid: 'PPID',
  user: 'USER',
  cpu: 'CPU%',
  mem: 'MEM%',
  rss: 'RSS',
  vsz: 'VSZ',
  state: 'STATE',
  elapsed: 'ELAPSED',
  command: 'COMMAND'
}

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

const execTargetFor = (server: Server): ReturnType<typeof sshTargetFor> =>
  server.id === LOCAL_ID
    ? (LOCAL_TARGET as unknown as ReturnType<typeof sshTargetFor>)
    : sshTargetFor(server)

function pctTone(pct: number): string {
  return pct >= 50 ? 'var(--danger)' : pct >= 20 ? 'var(--warn)' : 'var(--text)'
}

function compare(a: RemoteProcess, b: RemoteProcess, key: SortKey): number {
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
    case 'elapsed':
      return elapsedSeconds(a.elapsed) - elapsedSeconds(b.elapsed)
    case 'state':
      return a.state.localeCompare(b.state)
    case 'user':
      return a.user.localeCompare(b.user)
    case 'command':
      return a.command.localeCompare(b.command)
  }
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
export function ProcessPanel({
  visible = true,
  embedded = false
}: {
  visible?: boolean
  /** Rendered inside the monitor card: no window chrome, no duplicate title,
   *  and the table fills the card's fixed height instead of 95vh. */
  embedded?: boolean
}): React.JSX.Element {
  const t = useT()
  const server = useActiveHost().server

  const [data, setData] = useState<RemoteProcessesInfo | null>(null)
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
  const [expanded, setExpanded] = useState<number | null>(null)
  const [nonce, setNonce] = useState(0)
  const [ctx, setCtx] = useState<{ x: number; y: number; proc: RemoteProcess } | null>(null)
  const alive = useRef(true)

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
    setData(null)
    setError(null)
    setFilter('')
    setExpanded(null)
  }, [server?.id])

  useEffect(() => {
    if (!server || !real || !visible) return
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
          setError(null)
        }
      } catch (e) {
        if (alive.current) setError(e instanceof Error ? e.message : String(e))
      } finally {
        if (alive.current) setLoading(false)
      }
    }

    void read()
    timer = setInterval(() => void read(), POLL_MS)
    return () => {
      alive.current = false
      if (timer) clearInterval(timer)
    }
  }, [server, real, nonce, visible])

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
          p.command.toLowerCase().includes(q)
      )
    list.sort((a, b) => (desc ? compare(b, a, sortKey) : compare(a, b, sortKey)))
    return list
  }, [classified, filter, sortKey, desc, hideSystem])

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
    </th>
  )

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
              title={t('processes.remote.refresh')}
              disabled={loading}
            >
              <RefreshCw size={15} className={loading ? 'spin' : undefined} />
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
                <table className="process-table">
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
                      <SortHead label="STATE" k="state" hint={t('panel.processes.hint.state')} />
                      <SortHead label="ELAPSED" k="elapsed" hint={t('panel.processes.hint.elapsed')} />
                      <SortHead label="COMMAND" k="command" hint={t('panel.processes.hint.command')} />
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
                            <td className="pcell mono">{p.state}</td>
                            <td className="pcell mono">{p.elapsed}</td>
                            <td className="pcell mono ellipsis" title={p.command}>
                              {p.command}
                            </td>
                          </tr>
                          {open && (
                            <tr key={`${p.pid}-detail`} className="process-detail-row">
                              <td colSpan={11}>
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
                {t('processes.remote.updated', { time: new Date(data.capturedAt).toLocaleTimeString() })}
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
