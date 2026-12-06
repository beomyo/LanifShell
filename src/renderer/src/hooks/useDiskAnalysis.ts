import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { sshTargetFor } from '../lib/ssh'
import { LOCAL_TARGET } from '../../../shared/execTarget'
import type { OnDemandTarget } from '../../../shared/ssh'
import type { DiskUsageEntry, DiskUsageMeasure } from '../../../shared/diskUsage'
import type { Server } from '../types'

/** Children measured at once. Enough to fill a list quickly without turning
 *  one `du` into a stampede on a shared connection. */
const MEASURE_CONCURRENCY = 3

/** A row of the open directory, with the parts measurement adds. */
export interface DiskRow extends DiskUsageEntry {
  /** Set when this child could not be measured; the row stays, with a dash. */
  measureError?: string
}

export interface DiskAnalysis {
  rows: DiskRow[]
  loading: boolean
  error: string | null
  /** Children still waiting for their size. */
  pending: number
  total: number
  truncated: boolean
  /** Throw away every measurement and read the folder again. */
  rescan: () => void
}

/**
 * Sizes for the directory the Files pane is showing.
 *
 * The listing of names is one fast depth-1 read; each child is then sized by
 * its own call, so names appear at once and the numbers, bars and percentages
 * settle as the host answers. A single recursive command could not do this — it
 * returns nothing until the whole tree has been walked, which on a large
 * directory outlasts the transport timeout.
 *
 * Only the open directory is measured. The analysis is a column in the file
 * browser, not a tree of its own: expanding a folder to walk it is the browser's
 * own job, and doing both would double the reads a user pays for.
 */
export function useDiskAnalysis({
  server,
  root,
  enabled,
  excluded
}: {
  server?: Server
  root: string
  /** False leaves everything empty; no call is made until the column is on. */
  enabled: boolean
  excluded: ReadonlySet<string>
}): DiskAnalysis {
  const [rows, setRows] = useState<DiskRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(0)
  const [total, setTotal] = useState(0)
  const [truncated, setTruncated] = useState(false)
  const [nonce, setNonce] = useState(0)

  // Bumped whenever the root, the host or the exclusions change; stale
  // measurement results from the previous run are dropped instead of painting
  // into the new one.
  const generation = useRef(0)
  /** Every path already handed to the measurement queue. */
  const scheduled = useRef<Set<string>>(new Set())

  // Memoised: the effect below is keyed on it, and `sshTargetFor` builds a new
  // object on every render, which would re-read the whole folder on each one.
  const target: OnDemandTarget = useMemo(
    () => (server ? sshTargetFor(server) : (LOCAL_TARGET as OnDemandTarget)),
    // The record itself: `rev` is part of the server's identity for main's
    // connection pool, so an edited server builds a new target.
    [server]
  )

  const measure = useCallback(
    async (entries: DiskRow[], gen: number): Promise<void> => {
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
          setRows((prev) =>
            prev.map((x) =>
              x.path !== entry.path
                ? x
                : r && !('error' in r)
                  ? { ...x, size: r.size, files: r.files, folders: r.folders, mtime: r.mtime ?? x.mtime }
                  : { ...x, measureError: r && 'error' in r ? r.error : 'unavailable' }
            )
          )
          setPending((n) => Math.max(0, n - 1))
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(MEASURE_CONCURRENCY, entries.length) }, () => worker())
      )
    },
    [target]
  )

  useEffect(() => {
    generation.current += 1
    const gen = generation.current
    scheduled.current = new Set()
    if (!enabled) {
      setRows([])
      setLoading(false)
      setError(null)
      setPending(0)
      setTotal(0)
      setTruncated(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    setRows([])
    setPending(0)
    setTotal(0)
    setTruncated(false)
    void (async () => {
      let r: Awaited<ReturnType<NonNullable<typeof window.lanifshell.fleet.diskList>>> | undefined
      try {
        r = await window.lanifshell?.fleet?.diskList?.(target, root)
      } catch {
        r = undefined
      }
      if (!alive || gen !== generation.current) return
      if (!r) {
        setLoading(false)
        setError('IPC unavailable')
        return
      }
      if ('error' in r) {
        setLoading(false)
        setError(r.error)
        return
      }
      const listed: DiskRow[] = r.entries
      setRows(listed)
      setLoading(false)
      setTruncated(r.truncated)
      // Excluded children are listed but never walked; that is the point of
      // excluding a large mount. Files are never walked either: the listing
      // already stat'ed them, and a `du` round trip per file would be one call
      // per keystroke of a directory with a thousand documents in it.
      const todo = listed.filter((e) => e.dir && !excluded.has(e.path))
      setTotal(todo.length)
      setPending(todo.length)
      void measure(todo, gen)
    })()
    return () => {
      alive = false
      generation.current += 1
    }
    // `excluded` is read once per run on purpose: editing the list while the
    // column is on re-reads below, rather than on every keystroke of a draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, server?.id, enabled, nonce, target, measure])

  // A folder taken off the exclusion list still has no size: the queue skipped
  // it while it was out. Read it now, without re-listing anything.
  useEffect(() => {
    if (!enabled) return
    const gen = generation.current
    const todo = rows.filter(
      (e) =>
        e.dir &&
        !excluded.has(e.path) &&
        e.size === null &&
        !e.measureError &&
        !scheduled.current.has(e.path)
    )
    if (todo.length === 0) return
    setTotal((n) => n + todo.length)
    setPending((n) => n + todo.length)
    void measure(todo, gen)
    // Only grown, never shrunk: a path added to the list keeps its last number,
    // which is a truer answer than a dash.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [excluded])

  const rescan = useCallback(() => setNonce((n) => n + 1), [])

  return { rows, loading, error, pending, total, truncated, rescan }
}
