import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  Folder,
  Loader2,
  RefreshCw
} from 'lucide-react'
import { sshTargetFor } from '../../lib/ssh'
import { bytes, clsx } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { LOCAL_TARGET } from '../../../../shared/execTarget'
import type { DiskUsageEntry, DiskUsageMeasure } from '../../../../shared/diskUsage'
import type { Server } from '../../types'

/** Rows rendered per level; the rest is summarised. */
const MAX_ROWS = 400
/** Segments in the overview bar before the tail is folded into "other". */
const MAX_SEGMENTS = 12
/** Children measured at once. Enough to fill a list quickly without turning
 *  one `du` into a stampede on a shared connection. */
const MEASURE_CONCURRENCY = 3

type SortKey = 'name' | 'size' | 'mtime' | 'files' | 'folders'

const numeric = (key: SortKey): boolean => key !== 'name'

interface UiEntry extends DiskUsageEntry {
  /** Set when this child could not be measured; the row stays, with a dash. */
  measureError?: string
}

interface DirState {
  entries: UiEntry[]
  loading: boolean
  error: string | null
  /** Children still waiting for their size. */
  pending: number
  truncated: boolean
}

function compareEntries(a: UiEntry, b: UiEntry, key: SortKey): number {
  switch (key) {
    case 'name':
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    case 'size':
      return (a.size ?? 0) - (b.size ?? 0)
    case 'mtime':
      return (a.mtime ?? 0) - (b.mtime ?? 0)
    case 'files':
      return (a.files ?? 0) - (b.files ?? 0)
    case 'folders':
      return (a.folders ?? 0) - (b.folders ?? 0)
  }
}

/** Unmeasured rows sort after measured ones in both directions. */
function sortEntries(list: UiEntry[], key: SortKey, desc: boolean): UiEntry[] {
  return [...list].sort((a, b) => {
    if (key !== 'name') {
      const av = a[key]
      const bv = b[key]
      if (av === null && bv === null) return a.name.localeCompare(b.name)
      if (av === null) return 1
      if (bv === null) return -1
    }
    const n = compareEntries(a, b, key)
    return desc ? -n : n
  })
}

function shortTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const COLORS = [
  '#4f9cf9',
  '#3ccf91',
  '#f2b04a',
  '#e06c9f',
  '#a78bfa',
  '#38bdf8',
  '#f97362',
  '#84cc16'
]

const swatchFor = (path: string): string => {
  let h = 0
  for (let i = 0; i < path.length; i++) h = (h * 31 + path.charCodeAt(i)) | 0
  return COLORS[Math.abs(h) % COLORS.length]
}

interface Segment {
  path: string
  name: string
  size: number
  pct: number
  color: string
  other?: boolean
}

/**
 * Where the current folder's bytes went.
 *
 * TreeSize's idea inside the Files pane, but filled in progressively: listing
 * a directory is one fast read, then each child is sized by its own call, so
 * names appear at once and the numbers, bars and percentages settle as the
 * host answers. A single recursive command could not do this — it returns
 * nothing until the whole tree has been walked, which on a large directory
 * outlasts the transport timeout.
 *
 * It is mounted only while the pane's analysis button is on; with the button
 * off the folder behaves exactly as a plain SFTP browser.
 */
export function DiskUsageView({
  server,
  root,
  query = '',
  excluded,
  onRowMenu
}: {
  server?: Server
  /** The directory the Files pane is currently showing. */
  root: string
  /** The pane's own filter, applied to names at every level. */
  query?: string
  /** Absolute paths the analysis skips. They stay listed, greyed out, so the
   *  choice can be undone from the same row. */
  excluded: ReadonlySet<string>
  /** Right-click a row. `depth` is 0 for the open directory's own children. */
  onRowMenu?: (entry: DiskUsageEntry, depth: number, ev: React.MouseEvent) => void
}): React.JSX.Element {
  const t = useT()

  const [dirs, setDirs] = useState<Record<string, DirState>>({})
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [sortKey, setSortKey] = useState<SortKey>('size')
  const [sortDesc, setSortDesc] = useState(true)
  const [nonce, setNonce] = useState(0)
  // Bumped whenever the root or the host changes; stale measurement results
  // from the previous tree are dropped instead of painting into the new one.
  const generation = useRef(0)
  const inFlight = useRef<Set<string>>(new Set())
  /** Every path already handed to the measurement queue, started or not. */
  const scheduled = useRef<Set<string>>(new Set())

  const target = server ? sshTargetFor(server) : (LOCAL_TARGET as unknown as ReturnType<typeof sshTargetFor>)

  const measure = async (dir: string, entries: UiEntry[], gen: number): Promise<void> => {
    for (const e of entries) scheduled.current.add(e.path)
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < entries.length) {
        const entry = entries[next++]
        let r: DiskUsageMeasure | { error: string } | undefined
        try {
          r = await window.lanifshell?.fleet?.diskMeasure?.(target, entry.path)
        } catch {
          r = undefined
        } finally {
          scheduled.current.delete(entry.path)
        }
        if (gen !== generation.current) return
        setDirs((prev) => {
          const state = prev[dir]
          if (!state) return prev
          return {
            ...prev,
            [dir]: {
              ...state,
              entries: state.entries.map((x) =>
                x.path !== entry.path
                  ? x
                  : r && !('error' in r)
                    ? { ...x, size: r.size, files: r.files, folders: r.folders, mtime: r.mtime ?? x.mtime }
                    : { ...x, measureError: r && 'error' in r ? r.error : 'unavailable' }
              ),
              pending: Math.max(0, state.pending - 1)
            }
          }
        })
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(MEASURE_CONCURRENCY, entries.length) }, () => worker())
    )
  }

  const loadDir = async (dir: string): Promise<void> => {
    if (inFlight.current.has(dir)) return
    inFlight.current.add(dir)
    const gen = generation.current
    setDirs((prev) => ({
      ...prev,
      [dir]: { entries: [], loading: true, error: null, pending: 0, truncated: false }
    }))
    try {
      const r = await window.lanifshell?.fleet?.diskList?.(target, dir)
      if (gen !== generation.current) return
      if (!r) {
        setDirs((prev) => ({
          ...prev,
          [dir]: { entries: [], loading: false, error: 'IPC unavailable', pending: 0, truncated: false }
        }))
        return
      }
      if ('error' in r) {
        setDirs((prev) => ({
          ...prev,
          [dir]: { entries: [], loading: false, error: r.error, pending: 0, truncated: false }
        }))
        return
      }
      setDirs((prev) => ({
        ...prev,
        [dir]: {
          entries: r.entries,
          loading: false,
          error: null,
          // Excluded children are listed but never walked; that is the point
          // of excluding a large mount.
          pending: r.entries.filter((e) => !excluded.has(e.path)).length,
          truncated: r.truncated
        }
      }))
      void measure(
        dir,
        r.entries.filter((e) => !excluded.has(e.path)),
        gen
      )
    } finally {
      inFlight.current.delete(dir)
    }
  }

  // Analysis follows the pane: opening the button reads this folder, walking
  // to another folder reads that one, and switching it off unmounts the view.
  useEffect(() => {
    generation.current += 1
    inFlight.current = new Set()
    scheduled.current = new Set()
    setDirs({})
    setExpanded(new Set())
    void loadDir(root)
    return () => {
      generation.current += 1
    }
    // `loadDir` closes over the target, which `server` already covers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, server?.id, nonce])

  // A folder taken off the exclusion list still has no size: the queue skipped
  // it while it was out. Read it now, without re-listing anything.
  useEffect(() => {
    const gen = generation.current
    for (const [dir, state] of Object.entries(dirs)) {
      const todo = state.entries.filter(
        (e) =>
          !excluded.has(e.path) &&
          e.size === null &&
          !e.measureError &&
          !scheduled.current.has(e.path)
      )
      if (todo.length === 0) continue
      setDirs((prev) => {
        const s = prev[dir]
        if (!s) return prev
        return { ...prev, [dir]: { ...s, pending: s.pending + todo.length } }
      })
      void measure(dir, todo, gen)
    }
    // Only a change to the list can bring work back; `dirs` updates are the
    // results of the work itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [excluded])

  const toggle = (entry: UiEntry): void => {
    if (!entry.dir) return
    if (expanded.has(entry.path)) {
      const next = new Set(expanded)
      next.delete(entry.path)
      setExpanded(next)
      return
    }
    const next = new Set(expanded)
    next.add(entry.path)
    setExpanded(next)
    if (!dirs[entry.path] && !inFlight.current.has(entry.path)) void loadDir(entry.path)
  }

  const changeSort = (key: SortKey): void => {
    if (key === sortKey) setSortDesc((d) => !d)
    else {
      setSortKey(key)
      setSortDesc(numeric(key))
    }
  }

  const sortIcon = (key: SortKey): React.ReactNode =>
    sortKey !== key ? null : sortDesc ? <ArrowDown size={11} /> : <ArrowUp size={11} />

  const match = (name: string): boolean =>
    query.trim() === '' || name.toLowerCase().includes(query.trim().toLowerCase())

  const isSkipped = (e: DiskUsageEntry): boolean => e.dir && excluded.has(e.path)
  const rootState = dirs[root]
  const rootTotal = (rootState?.entries ?? []).reduce(
    (sum, e) => sum + (isSkipped(e) ? 0 : (e.size ?? 0)),
    0
  )
  const measurable = (rootState?.entries ?? []).filter((e) => !isSkipped(e))
  const measured = measurable.filter((e) => e.size !== null).length
  const totalRows = measurable.length

  const segments = useMemo<Segment[]>(() => {
    const known = (rootState?.entries ?? []).filter(
      (e): e is UiEntry & { size: number } => e.size !== null && !excluded.has(e.path)
    )
    const sorted = [...known].sort((a, b) => b.size - a.size)
    const top = sorted.slice(0, MAX_SEGMENTS)
    const rest = sorted.slice(MAX_SEGMENTS)
    const out: Segment[] = top.map((e) => ({
      path: e.path,
      name: e.name,
      size: e.size,
      pct: rootTotal > 0 ? (e.size / rootTotal) * 100 : 0,
      color: swatchFor(e.path)
    }))
    if (rest.length > 0) {
      const size = rest.reduce((sum, e) => sum + e.size, 0)
      out.push({
        path: '\u0000other',
        name: t('panel.disk.other'),
        size,
        pct: rootTotal > 0 ? (size / rootTotal) * 100 : 0,
        color: 'var(--text-faint)',
        other: true
      })
    }
    return out
  }, [rootState, rootTotal, t, excluded])

  const rows: React.ReactNode[] = []
  const walk = (dir: string, depth: number, inherited?: string): void => {
    const state = dirs[dir]
    if (!state) return
    const ordered = sortEntries(state.entries.filter((e) => match(e.name)), sortKey, sortDesc)
    const shown = ordered.slice(0, MAX_ROWS)
    const parentTotal = state.entries.reduce(
      (sum, e) => sum + (isSkipped(e) ? 0 : (e.size ?? 0)),
      0
    )
    for (const e of shown) {
      const skipped = isSkipped(e)
      const open = e.dir && !skipped && expanded.has(e.path)
      const swatch = depth === 0 ? swatchFor(e.path) : inherited ?? swatchFor(e.path)
      const pct = e.size !== null && !skipped && parentTotal > 0 ? (e.size / parentTotal) * 100 : 0
      rows.push(
        <div
          key={e.path}
          className={clsx('disk-row', e.dir && 'dir', open && 'open', skipped && 'excluded')}
          style={{ paddingLeft: 6 + depth * 16 }}
          onClick={() => {
            if (!skipped) toggle(e)
          }}
          onContextMenu={(ev) => onRowMenu?.(e, depth, ev)}
          title={skipped ? t('panel.disk.excludedHint') : e.path}
        >
          <span className="disk-chev">
            {e.dir && !skipped ? open ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
          </span>
          <span
            className="disk-file-icon"
            style={e.dir && !skipped ? { color: swatch } : undefined}
          >
            {e.dir ? <Folder size={14} /> : <FileIcon size={14} />}
          </span>
          <span className="disk-name">{e.name}</span>
          <span className="disk-bar">
            {e.size !== null && !skipped && (
              <span style={{ width: `${Math.min(100, pct)}%`, background: swatch }} />
            )}
          </span>
          <span className="disk-size mono">
            {skipped ? (
              t('panel.disk.excluded')
            ) : e.size !== null ? (
              bytes(e.size)
            ) : e.measureError ? (
              '—'
            ) : (
              <Loader2 size={11} className="spin" />
            )}
          </span>
          <span className="disk-mtime mono">{shortTime(e.mtime)}</span>
          <span className="disk-count mono">{skipped ? '—' : (e.files ?? '—')}</span>
          <span className="disk-count mono">{skipped ? '—' : (e.folders ?? '—')}</span>
          <span className={clsx('disk-pct mono', pct >= 10 ? '' : 'faint')}>
            {skipped || e.size === null ? '—' : `${pct.toFixed(1)}%`}
          </span>
        </div>
      )
      if (open) {
        const child = dirs[e.path]
        if (!child || (child.loading && child.entries.length === 0)) {
          rows.push(
            <div
              key={`${e.path}:loading`}
              className="disk-row disk-note"
              style={{ paddingLeft: 6 + (depth + 1) * 16 }}
            >
              <Loader2 size={12} className="spin" /> {t('panel.disk.loading')}
            </div>
          )
        } else if (child.error) {
          rows.push(
            <div
              key={`${e.path}:error`}
              className="disk-row disk-note danger-text"
              style={{ paddingLeft: 6 + (depth + 1) * 16 }}
              title={child.error}
            >
              <AlertTriangle size={12} /> {t('panel.disk.error', { error: child.error })}
            </div>
          )
        } else if (child.entries.length === 0) {
          rows.push(
            <div
              key={`${e.path}:empty`}
              className="disk-row disk-note"
              style={{ paddingLeft: 6 + (depth + 1) * 16 }}
            >
              {t('panel.disk.emptyFolder')}
            </div>
          )
        } else {
          if (child.entries.length > MAX_ROWS) {
            rows.push(
              <div
                key={`${e.path}:more`}
                className="disk-row disk-note"
                style={{ paddingLeft: 6 + (depth + 1) * 16 }}
              >
                {t('panel.disk.showingTop', { count: MAX_ROWS })}
              </div>
            )
          }
          walk(e.path, depth + 1, swatch)
        }
      }
    }
  }
  walk(root, 0)

  return (
    <div className="disk-inline">
      {!rootState && (
        <div className="rp-empty">
          <Loader2 size={18} className="spin" />
          <span>{t('panel.disk.loading')}</span>
        </div>
      )}

      {rootState?.error && (
        <div className="rp-error">
          <AlertTriangle size={13} /> <span className="mono">{rootState.error}</span>
        </div>
      )}

      {rootState && !rootState.error && (
        <>
          <div className="disk-summary">
            <span className="disk-path mono" title={root}>
              {root}
            </span>
            <span className="spacer" />
            <span className="disk-total mono">
              {rootState.pending > 0
                ? t('panel.disk.progress', { done: measured, total: totalRows })
                : t('panel.disk.total', { size: bytes(rootTotal) })}
            </span>
            <button
              className="icon-btn xs"
              title={t('panel.disk.rescan')}
              onClick={() => setNonce((n) => n + 1)}
            >
              <RefreshCw size={13} />
            </button>
          </div>

          {segments.length > 0 && (
            <div className="disk-map" role="img" aria-label={t('panel.disk.mapLabel')}>
              {segments.map((s) => (
                <span
                  key={s.path}
                  className={clsx('disk-map-seg', s.other && 'other')}
                  style={{ width: `${Math.max(0, s.pct)}%`, background: s.color }}
                  title={`${s.name} · ${bytes(s.size)} · ${s.pct.toFixed(1)}%`}
                />
              ))}
            </div>
          )}

          {rootState.truncated && (
            <span className="faint disk-note-text">{t('panel.disk.truncated')}</span>
          )}

          <div className="disk-head">
            <span className="disk-chev" />
            <span className="disk-file-icon" />
            <button className="disk-th disk-name-th" onClick={() => changeSort('name')}>
              {t('panel.disk.col.name')}
              {sortIcon('name')}
            </button>
            <span className="disk-bar" />
            <button className="disk-th disk-size-th" onClick={() => changeSort('size')}>
              {t('panel.disk.col.size')}
              {sortIcon('size')}
            </button>
            <button className="disk-th disk-mtime-th" onClick={() => changeSort('mtime')}>
              {t('panel.disk.col.mtime')}
              {sortIcon('mtime')}
            </button>
            <button className="disk-th disk-count-th" onClick={() => changeSort('files')}>
              {t('panel.disk.col.files')}
              {sortIcon('files')}
            </button>
            <button className="disk-th disk-count-th" onClick={() => changeSort('folders')}>
              {t('panel.disk.col.folders')}
              {sortIcon('folders')}
            </button>
            <span className="disk-th disk-pct-th" title={t('panel.disk.col.share')}>
              %
            </span>
          </div>

          {rows.length === 0 && !rootState.loading ? (
            <span className="faint disk-note-text">
              {query.trim() ? t('panel.files.noMatchTitle') : t('panel.disk.emptyFolder')}
            </span>
          ) : (
            rows
          )}
        </>
      )}
    </div>
  )
}
