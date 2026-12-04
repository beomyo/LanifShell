import { shellQuote } from './curl'

// Reading how a directory's bytes are distributed.
//
// Two calls, not one. Listing a directory is fast and gives the rows; sizing
// each child is the expensive part and is asked for one child at a time, so a
// huge directory shows its names immediately and fills in with numbers as each
// subtree finishes. A single recursive command could not do that: it returns
// nothing until the whole tree has been walked, which on a large home
// directory is longer than any reasonable transport timeout.

/** One child of the directory being read. */
export interface DiskUsageEntry {
  name: string
  path: string
  /** True for directories, false for regular files (and links). */
  dir: boolean
  /** Last modification time in milliseconds, or null when stat could not say. */
  mtime: number | null
  /** Bytes; null until this child has been measured. */
  size: number | null
  /** Regular files below this entry; 1 for a file row itself. Null until measured. */
  files: number | null
  /** Directories below this entry, excluding the entry itself. Null until measured. */
  folders: number | null
}

export interface DiskUsageListing {
  /** The directory that was read, absolute. */
  path: string
  entries: DiskUsageEntry[]
  /** True when the transport capped the listing; some children are omitted. */
  truncated: boolean
}

/** The result of sizing one child. */
export interface DiskUsageMeasure {
  path: string
  size: number
  files: number
  folders: number
  /** Included because measuring already walks the tree; stat is one more line. */
  mtime: number | null
}

export interface DiskUsageFailure {
  error: string
}

const DIRS_MARKER = '__LANIFSHELL_DU_DIRS__'
const FILES_MARKER = '__LANIFSHELL_DU_FILES__'
const STAT_MARKER = '__LANIFSHELL_DU_STAT__'
const SIZE_MARKER = '__LANIFSHELL_DU_SIZE__'
const COUNT_MARKER = '__LANIFSHELL_DU_COUNT__'

/**
 * Absolute paths only.
 *
 * Not cosmetic: the path is interpolated into a shell command, and an empty or
 * relative one would make `du` read the process's own working directory while
 * looking like it read what the user typed. `shellQuote` already makes the
 * value inert; this makes the argument mean what the panel says it means.
 */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
}

/** Strip the separator a person may have typed; the root separator survives. */
function normalizeRoot(path: string): string {
  if (path === '/' || /^[A-Za-z]:[\\/]$/.test(path)) return path
  return path.replace(/[\\/]+$/, '')
}

function parentPrefix(root: string): string {
  return root === '/' || root.endsWith('/') ? root : `${root}/`
}

/** `stat -c` is GNU's form and `stat -f %m` is BSD's; one command serves both. */
const STAT_MTIME = (p: string): string =>
  `$(stat -c %Y ${shellQuote(p)} 2>/dev/null || stat -f %m ${shellQuote(p)} 2>/dev/null)`

/**
 * The names, kinds and timestamps of one directory's children.
 *
 * No recursion: these are two depth-1 `find`s and one stat per child, which
 * answers in well under a second even on a directory with thousands of
 * entries. The sizes come later, one child at a time.
 */
export function buildListCommand(path: string): string {
  const quoted = shellQuote(path)
  return [
    `find ${quoted} -mindepth 1 -maxdepth 1 -type d -print 2>/dev/null`,
    `printf '\\n${DIRS_MARKER}\\n'`,
    `find ${quoted} -mindepth 1 -maxdepth 1 ! -type d -print 2>/dev/null`,
    `printf '\\n${FILES_MARKER}\\n'`,
    `find ${quoted} -mindepth 1 -maxdepth 1 -exec sh -c ` +
      `'for p do m=$(stat -c %Y "$p" 2>/dev/null || stat -f %m "$p" 2>/dev/null); ` +
      `printf "M\\t%s\\t%s\\n" "$m" "$p"; done' sh {} + 2>/dev/null`,
    `printf '\\n${STAT_MARKER}\\n'`
  ].join('; ')
}

/** Parse one directory listing. */
export function parseListing(
  stdout: string,
  root: string,
  truncated = false
): DiskUsageListing | DiskUsageFailure {
  const cleanRoot = normalizeRoot(root)
  const prefix = parentPrefix(cleanRoot)

  const dirAt = stdout.indexOf(DIRS_MARKER)
  const filesAt = stdout.indexOf(FILES_MARKER)
  const statAt = stdout.indexOf(STAT_MARKER)
  // A capped transport can cut the listing after the directories or the
  // files, taking the later markers with it. What did arrive is still useful,
  // and `truncated` says some rows are missing; only losing the first section
  // leaves nothing to show.
  if (dirAt === -1) return { error: 'the host did not return a directory listing' }

  // Each marker ends the section before it: dirs, herald, files, herald, stat.
  const dirsOut = stdout.slice(0, dirAt)
  const filesOut = filesAt === -1 ? '' : stdout.slice(dirAt + DIRS_MARKER.length, filesAt)
  const statOut =
    filesAt === -1 || statAt === -1 ? '' : stdout.slice(filesAt + FILES_MARKER.length, statAt)

  const cut = (path: string): string | null => {
    if (!path.startsWith(prefix)) return null
    const name = path.slice(prefix.length)
    return name && !name.includes('/') ? name : null
  }

  const mtimes = new Map<string, number>()
  for (const line of statOut.split('\n')) {
    if (!line.startsWith('M\t')) continue
    const rest = line.slice(2)
    const sep = rest.indexOf('\t')
    if (sep === -1) continue
    const seconds = Number(rest.slice(0, sep))
    const name = cut(rest.slice(sep + 1))
    if (name && Number.isFinite(seconds)) mtimes.set(name, seconds * 1000)
  }

  const seen = new Set<string>()
  const entries: DiskUsageEntry[] = []
  const add = (line: string, dir: boolean): void => {
    const p = line.trim() === '' ? '' : line.replace(/\r$/, '')
    if (!p) return
    const name = cut(p)
    if (!name || seen.has(name)) return
    seen.add(name)
    entries.push({
      name,
      path: p,
      dir,
      mtime: mtimes.get(name) ?? null,
      size: null,
      files: null,
      folders: null
    })
  }
  for (const line of dirsOut.split('\n')) add(line, true)
  for (const line of filesOut.split('\n')) add(line, false)

  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  return { path: cleanRoot, entries, truncated }
}

/**
 * Size one child, count its files and folders, and read its own timestamp.
 *
 * `du -k -s` walks the subtree once; the two `find | wc -l` walks are the
 * price of the count columns and are exactly the work the old single recursive
 * command also did — just split so each answer can arrive on its own.
 */
export function buildMeasureCommand(path: string): string {
  const quoted = shellQuote(path)
  return [
    `du -k -s ${quoted} 2>/dev/null`,
    `printf '\\n${SIZE_MARKER}\\n'`,
    `find ${quoted} -type f 2>/dev/null | wc -l`,
    `printf '\\n${COUNT_MARKER}\\n'`,
    `find ${quoted} -type d 2>/dev/null | wc -l`,
    `printf '\\n${STAT_MARKER}\\n'`,
    STAT_MTIME(quoted)
  ].join('; ')
}

/** Parse one child measurement. */
export function parseMeasure(stdout: string, path: string): DiskUsageMeasure | DiskUsageFailure {
  const sizeAt = stdout.indexOf(SIZE_MARKER)
  const countAt = stdout.indexOf(COUNT_MARKER)
  const statAt = stdout.indexOf(STAT_MARKER)
  if (sizeAt === -1 || countAt === -1 || statAt === -1) {
    return { error: 'the host did not return a measurement' }
  }

  const sizeOut = stdout.slice(0, sizeAt)
  const sizeLine = /^(\d+)\t/m.exec(sizeOut) ?? /^(\d+) /m.exec(sizeOut)
  if (!sizeLine) return { error: 'du could not read this path' }

  const files = Number(stdout.slice(sizeAt + SIZE_MARKER.length, countAt).trim())
  const dirs = Number(stdout.slice(countAt + COUNT_MARKER.length, statAt).trim())
  const seconds = Number(stdout.slice(statAt + STAT_MARKER.length).trim())

  return {
    path,
    size: Number(sizeLine[1]) * 1024,
    files: Number.isFinite(files) ? files : 0,
    // The directory walk includes the directory itself; the column means
    // "folders below this one".
    folders: Number.isFinite(dirs) ? Math.max(0, dirs - 1) : 0,
    mtime: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
  }
}
