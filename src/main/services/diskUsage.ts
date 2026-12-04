import {
  buildListCommand,
  buildMeasureCommand,
  isAbsolutePath,
  parseListing,
  parseMeasure,
  type DiskUsageFailure,
  type DiskUsageListing,
  type DiskUsageMeasure
} from '../../shared/diskUsage'

/**
 * Reading directory sizes with `du`.
 *
 * Same injected-exec shape as HostFactsReader, for the same reason: tests can
 * hand over a function and never open a connection, and the dispatch between
 * "this machine" and "that server" stays in main's IPC layer where it already
 * exists for every other on-demand read.
 */
export type DiskUsageExec = (
  cfg: unknown,
  command: string,
  timeoutMs: number
) => Promise<{
  ok: boolean
  code?: number | null
  stdout?: string
  stderr?: string
  error?: string
  truncated?: boolean
}>

/** A listing is two depth-1 walks; even a huge directory answers quickly. */
export const DISK_LIST_TIMEOUT_MS = 30_000

/**
 * One child may be an entire home directory, so this is generous. It is also
 * per child: a child that does time out costs that row, not the whole view,
 * because the other rows are measured by their own calls.
 */
export const DISK_MEASURE_TIMEOUT_MS = 120_000

const badPath = (): DiskUsageFailure => ({ error: 'the path must be absolute' })

export class DiskUsageReader {
  constructor(private readonly deps: { exec: DiskUsageExec }) {}

  async list(cfg: unknown, path: string | null): Promise<DiskUsageListing | DiskUsageFailure> {
    try {
      const root = (path ?? '').trim()
      if (!isAbsolutePath(root)) return badPath()
      const r = await this.deps.exec(cfg, buildListCommand(root), DISK_LIST_TIMEOUT_MS)
      if (!r.ok && (r.stdout ?? '') === '') {
        return { error: r.error ?? 'could not reach the server' }
      }
      return parseListing(r.stdout ?? '', root, r.truncated === true)
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }

  async measure(cfg: unknown, path: string | null): Promise<DiskUsageMeasure | DiskUsageFailure> {
    try {
      const target = (path ?? '').trim()
      if (!isAbsolutePath(target)) return badPath()
      const r = await this.deps.exec(cfg, buildMeasureCommand(target), DISK_MEASURE_TIMEOUT_MS)
      if (!r.ok && (r.stdout ?? '') === '') {
        return { error: r.error ?? 'could not reach the server' }
      }
      return parseMeasure(r.stdout ?? '', target)
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }
}
