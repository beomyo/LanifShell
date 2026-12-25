import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Folder,
  Upload,
  Download,
  ChevronRight,
  Home,
  RefreshCw,
  Search,
  Edit3,
  Trash2,
  Link2,
  FolderInput,
  Plus,
  X,
  Loader2,
  TableProperties,
  HardDrive,
  EyeOff,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  Scissors,
  ClipboardPaste,
  Copy,
  FolderPlus,
  AlertTriangle,
} from 'lucide-react'
import { ContextMenu, MenuEntry } from '../connections/ContextMenu'
import { Modal } from '../common/Modal'
import { useClickOutside } from '../../hooks/useClickOutside'
import { toast } from '../../store/toast'
import { useApp } from '../../store/app'
import { bytes, clsx } from '../../lib/format'
import { FileTypeIcon } from '../../lib/fileIcon'
import { sshHopsFor } from '../../lib/ssh'
import { LOCAL_TARGET } from '../../../../shared/execTarget'
import { REMOTE_CWD_BOOTSTRAP, cdLine, cdLineFor } from '../../../../shared/shellIntegration'
import { isAbsolutePath } from '../../../../shared/diskUsage'
import { withVaultUnlock } from '../../lib/withVaultUnlock'
import { classifyConnectionError, errorText } from '../../lib/connectionError'
import { openSettings } from '../../store/nav'
import type { Server } from '../../types'
import type { SftpEntry, SftpProgress, SftpResult, SftpUploadSummary, SshAuth } from '../../../../shared/ssh'
import { bridgeOn } from '../../lib/bridge'
import { EmptyState } from '../common/EmptyState'
import { useDiskAnalysis, type DiskRow } from '../../hooks/useDiskAnalysis'
import { usePaneCwd, usePanePrompt, usePaneSession } from '../../lib/terminalViewState'
import { t as tr, useT } from '../../lib/i18n'
import type { MessageKey } from '../../../../shared/i18n'

const asAuth = (a: string): SshAuth => (a === 'password' || a === 'agent' ? a : 'key')

function join(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`
}

// A join that also works for a drive root (`C:/` + `Users`). The tree keeps
// every path in the folded form, so this is the only join it uses.
function joinPath(dir: string, name: string): string {
  const d = normPath(dir)
  return d.endsWith('/') ? `${d}${name}` : `${d}/${name}`
}

// Local paths come from the OS, so they may be Windows-style.
function baseName(p: string): string {
  return p.split(/[\\/]/).pop() ?? p
}

/** Every time in the Files view: YYYY-MM-DD HH:mm:ss, local. */
function dateTime(ms?: number): string {
  if (!ms || ms <= 0) return '—'
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes()
  )}:${p(d.getSeconds())}`
}

// ---- Columns ---------------------------------------------------------------
//
// The listing is built from these. `name` is the one column that cannot be
// hidden; every other one is checked in the picker and all of them can be
// dragged into a different order.
const COLUMN_DEFS = [
  { id: 'name', label: 'panel.files.col.name' },
  // Shown only while the analyse button is on: it is the whole difference
  // between browsing a folder and reading its disk usage.
  { id: 'share', label: 'panel.disk.col.share' },
  { id: 'size', label: 'panel.files.col.size' },
  { id: 'folders', label: 'panel.disk.col.folders' },
  { id: 'files', label: 'panel.disk.col.files' },
  { id: 'ownerGroup', label: 'panel.files.col.ownerGroup' },
  { id: 'modified', label: 'panel.files.col.modified' },
  { id: 'created', label: 'panel.files.col.created' },
  { id: 'perms', label: 'panel.files.col.perms' },
  { id: 'type', label: 'panel.files.col.type' },
  { id: 'links', label: 'panel.files.col.links' },
  { id: 'uid', label: 'panel.files.col.uid' },
  { id: 'gid', label: 'panel.files.col.gid' },
  { id: 'accessed', label: 'panel.files.col.accessed' },
  { id: 'target', label: 'panel.files.col.target' }
] as const

type ColumnId = (typeof COLUMN_DEFS)[number]['id']
/** Columns that only exist while the disk analysis is on: they are what the
 *  analysis adds to the browser, and they would mean nothing without it. */
const ANALYSIS_COLUMNS: ReadonlySet<ColumnId> = new Set(['share', 'folders', 'files'])
const COLUMN_LABEL = new Map<string, string>(COLUMN_DEFS.map((c) => [c.id, c.label]))
/** Header text, where the picker's wording would not fit in a table head. */
const COLUMN_HEADER = new Map<string, string>([['share', 'panel.disk.col.shareShort']])
const COLUMN_IDS = COLUMN_DEFS.map((c) => c.id) as ColumnId[]
const DEFAULT_VISIBLE: ColumnId[] = ['name', 'size', 'ownerGroup', 'modified', 'perms']
const COLUMNS_KEY = 'lanifshell.sftp.columns'

/** Starting widths, in CSS pixels; the user can drag them from there. */
const DEFAULT_WIDTHS: Record<ColumnId, number> = {
  name: 260,
  share: 128,
  size: 96,
  folders: 84,
  files: 76,
  ownerGroup: 140,
  modified: 165,
  created: 165,
  perms: 110,
  type: 80,
  links: 70,
  uid: 70,
  gid: 70,
  accessed: 165,
  target: 200
}
const MIN_COLUMN_WIDTH = 60
/** Where a column cannot do its job at the generic minimum. The share column
 *  is a bar and a number side by side: below this the bar is a sliver and the
 *  column says nothing the size column does not. */
const COLUMN_FLOORS: Partial<Record<ColumnId, number>> = {
  // A bar and a number side by side: below this the bar is a sliver and the
  // column says nothing the size column does not.
  share: 104,
  // Five-digit file counts are ordinary on a home directory, and a count that
  // reads "348…" is a number the user cannot use.
  files: 72,
  folders: 76
}
const floorOf = (id: ColumnId): number => COLUMN_FLOORS[id] ?? MIN_COLUMN_WIDTH
/** The name gives space away last, and never below this unless the user made
 *  it narrower themselves. */
const NAME_FLOOR = 140
/** Above this, opening the built-in editor asks first: the read loads the
 *  whole file into the window. */
const OPEN_CONFIRM_BYTES = 1_000_000

/**
 * Directories the disk analysis skips, by absolute path.
 *
 * Two lists rather than one bare-name list: "skip /mnt" must not also skip
 * /home/alice/mnt, and a path worth skipping on one server is not necessarily
 * worth skipping on every server. The global list applies everywhere; the
 * per-server list is keyed by server id and applies to that target alone.
 */
const GLOBAL_EXCLUSIONS_KEY = 'lanifshell.disk.excluded.global'
const serverExclusionsKey = (id: string): string => `lanifshell.disk.excluded.server.${id}`

function loadList(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    return new Set(
      Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : []
    )
  } catch {
    return new Set()
  }
}

function saveList(key: string, list: ReadonlySet<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...list]))
  } catch {
    /* private mode or a full quota — the list still applies in this session */
  }
}

interface ColumnPrefs {
  order: ColumnId[]
  visible: Set<ColumnId>
  widths: Partial<Record<ColumnId, number>>
}

function loadColumnPrefs(): ColumnPrefs {
  try {
    const raw = localStorage.getItem(COLUMNS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { order?: unknown; visible?: unknown; widths?: unknown }
      const order = Array.isArray(parsed.order)
        ? parsed.order.filter((id): id is ColumnId => COLUMN_IDS.includes(id as ColumnId))
        : []
      for (const id of COLUMN_IDS) {
        if (order.includes(id)) continue
        // A column added after a preference was saved belongs beside the one it
        // belongs to, not after every column the user ever reordered.
        if (id === 'share') order.splice(Math.max(0, order.indexOf('name') + 1), 0, id)
        else if (id === 'files' || id === 'folders') {
          // Right after the size they break down.
          const size = order.indexOf('size')
          order.splice(size < 0 ? order.length : size + 1, 0, id)
        } else order.push(id)
      }
      // The analysis columns are not a preference: they are on exactly when
      // the analyse button is, so a stored copy is dropped here and re-added
      // by the toggle when it is switched on.
      const visible = Array.isArray(parsed.visible)
        ? parsed.visible.filter(
            (id): id is ColumnId =>
              COLUMN_IDS.includes(id as ColumnId) && !ANALYSIS_COLUMNS.has(id as ColumnId)
          )
        : DEFAULT_VISIBLE
      // The name column is what identifies the row; it is never hidden.
      if (!visible.includes('name')) visible.unshift('name')
      const widths: Partial<Record<ColumnId, number>> = {}
      if (parsed.widths && typeof parsed.widths === 'object') {
        for (const id of COLUMN_IDS) {
          const width = (parsed.widths as Record<string, unknown>)[id]
          if (typeof width === 'number' && Number.isFinite(width))
            widths[id] = Math.max(MIN_COLUMN_WIDTH, Math.round(width))
        }
      }
      return { order, visible: new Set(visible), widths }
    }
  } catch {
    // A storage-less or corrupt window gets the defaults.
  }
  return { order: [...COLUMN_IDS], visible: new Set(DEFAULT_VISIBLE), widths: {} }
}

function saveColumnPrefs(prefs: ColumnPrefs): void {
  try {
    localStorage.setItem(
      COLUMNS_KEY,
      JSON.stringify({ order: prefs.order, visible: [...prefs.visible], widths: prefs.widths })
    )
  } catch {
    // Preference only; the current session keeps working without it.
  }
}

interface SortState {
  key: ColumnId
  dir: 'asc' | 'desc'
}

function typeRank(entry: SftpEntry): number {
  return entry.dir ? 0 : entry.link ? 1 : 2
}

/** Compare two rows by one column; name is the tie-break so it is stable. */
function compareEntries(a: SftpEntry, b: SftpEntry, key: ColumnId): number {
  const byName = (): number => a.name.localeCompare(b.name)
  switch (key) {
    case 'name':
      return byName()
    // The disk analysis columns are measured, not stat'ed, so they sort in
    // compareRow below; here they fall back to the name.
    case 'share':
    case 'files':
    case 'folders':
      return byName()
    case 'size':
      return a.size - b.size || byName()
    case 'ownerGroup':
      return `${a.owner ?? ''}/${a.group ?? ''}`.localeCompare(`${b.owner ?? ''}/${b.group ?? ''}`) || byName()
    case 'modified':
      return a.mtime - b.mtime || byName()
    case 'created':
      return (a.ctime ?? 0) - (b.ctime ?? 0) || byName()
    case 'perms':
      return a.perms.localeCompare(b.perms) || byName()
    case 'type':
      return typeRank(a) - typeRank(b) || byName()
    case 'links':
      return (a.nlink ?? 0) - (b.nlink ?? 0) || byName()
    case 'uid':
      return (a.uid ?? 0) - (b.uid ?? 0) || byName()
    case 'gid':
      return (a.gid ?? 0) - (b.gid ?? 0) || byName()
    case 'accessed':
      return (a.atime ?? 0) - (b.atime ?? 0) || byName()
    case 'target':
      return (a.target ?? '').localeCompare(b.target ?? '') || byName()
    default:
      return byName()
  }
}

// The tree works on both POSIX and Windows paths: local panes hand us
// `C:\Users\…` from the OS, and everything is compared after folding the
// separators so one shape can be used for both.
function normPath(p: string): string {
  return p.replace(/\\/g, '/')
}

function parentPath(p: string): string | null {
  const n = normPath(p).replace(/\/+$/, '')
  if (n === '' || n === '/') return null
  const i = n.lastIndexOf('/')
  if (i < 0) return null
  if (i === 0) return '/'
  const parent = n.slice(0, i)
  return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent
}

/** The root the tree starts at: a drive root for a local Windows pane, / otherwise. */
function treeRootOf(home: string): string {
  const n = normPath(home)
  const drive = /^([A-Za-z]:)\//.exec(n)
  return drive ? `${drive[1]}/` : '/'
}

function samePath(a: string, b: string, ignoreCase: boolean): boolean {
  const x = normPath(a).replace(/\/+$/, '')
  const y = normPath(b).replace(/\/+$/, '')
  return ignoreCase ? x.toLowerCase() === y.toLowerCase() : x === y
}

/** Every directory from `root` down to `path`, inclusive, or [] if off-root. */
function ancestorsOf(path: string, root: string): string[] {
  const nRoot = normPath(root)
  let cur = normPath(path)
  const out: string[] = []
  for (;;) {
    out.unshift(cur)
    if (samePath(cur, nRoot, true)) break
    const parent = parentPath(cur)
    if (!parent || parent === cur) return []
    cur = parent
  }
  return samePath(out[0], nRoot, true) ? out : []
}

/** A short name for a tree root, which for a drive looks like `C:`. */
function rootLabel(p: string): string {
  const n = normPath(p).replace(/\/+$/, '')
  return n === '' ? '/' : n
}

/** Something the user can click about a failure. */
interface Fix {
  label: string
  run: () => void
}

interface SftpFailure {
  message: string
  detail?: string
  fix?: Fix
  retry: Fix
}

const MISSING = /no such file|ENOENT/i

// A file operation that failed, said as a sentence.
//
// "Rename failed" tells the user only that they already know. Which file, in
// which directory, and whether the server said "you may not" or "that is not
// there" is the part that decides what they do next — so that is what this
// says. An error nothing recognises keeps the server's own words: an unhelpful
// string still beats discarding the only evidence there is.
type FileVerb =
  | 'open'
  | 'read'
  | 'save'
  | 'create'
  | 'rename'
  | 'delete'
  | 'move'
  | 'copy'
  | 'upload'
  | 'download'

function fileFailure(verb: FileVerb, what: string, dir: string, error: string | undefined): string {
  if (classifyConnectionError(error) === 'permission') return tr(`panel.files.fail.denied.${verb}`, { dir, what })
  if (error && MISSING.test(error)) return tr('panel.files.fail.missing', { what, dir })
  return error
    ? tr(`panel.files.fail.failedDetail.${verb}`, { what, error })
    : tr(`panel.files.fail.failed.${verb}`, { what })
}

// Why the SSH chain behind the Files tab would not come up, and the one screen
// that holds the setting to change.
function connectFailure(
  server: Server,
  error: string | undefined,
  editServer: (id: string) => void,
  retry: Fix
): SftpFailure {
  const fixServer: Fix = { label: tr('panel.files.connect.editServer', { name: server.name }), run: () => editServer(server.id) }
  const of = (message: string, fix?: Fix): SftpFailure => ({ message, detail: error, fix, retry })

  switch (classifyConnectionError(error)) {
    case 'host-key':
      return of(tr('panel.files.connect.hostKey', { name: server.name }), {
        label: tr('panel.files.connect.reviewKeys'),
        run: () => openSettings('security')
      })
    case 'key-missing':
      return of(tr('panel.files.connect.keyMissing', { name: server.name }), fixServer)
    case 'passphrase':
      return of(tr('panel.files.connect.passphrase', { name: server.name }), fixServer)
    case 'auth':
      return of(tr('panel.files.connect.auth', { name: server.name }), fixServer)
    case 'refused':
      return of(tr('panel.files.connect.refused', { address: `${server.host}:${server.port}` }), fixServer)
    case 'unreachable':
      return of(tr('panel.files.connect.unreachable', { host: server.host }), fixServer)
    default:
      return of(tr('panel.files.connect.failed', { name: server.name }))
  }
}

// Partial files a transfer could not remove, said once with every path.
function reportLeftover(paths: string[] | undefined, where: 'server' | 'local'): void {
  if (!paths?.length) return
  const list = paths.join(', ')
  if (where === 'server')
    toast(
      paths.length === 1
        ? tr('panel.files.leftover.oneServer', { paths: list })
        : tr('panel.files.leftover.manyServer', { count: paths.length, paths: list }),
      'error'
    )
  else
    toast(
      paths.length === 1
        ? tr('panel.files.leftover.oneLocal', { paths: list })
        : tr('panel.files.leftover.manyLocal', { count: paths.length, paths: list }),
      'error'
    )
}

/** An upload or download waiting for the channel, or on it. */
type Transfer =
  | { kind: 'upload'; paths: string[]; dir: string }
  | { kind: 'folder'; path: string; dir: string }
  | { kind: 'download'; remotes: string[]; dir: string }

type OverwriteAnswer = 'overwrite' | 'skip' | 'cancel'

/**
 * Why the overwrite dialog is up. `exists`: files of these names are there.
 * `unchecked`: the folder could not be listed, so they may be. `dir` and
 * `owner`: main could not replace them with a new copy (see planUpload) and
 * they can only be overwritten in place.
 */
type OverwriteWhy = 'exists' | 'unchecked' | 'dir' | 'owner'

// The next few names in the queue, which is what tells the user their drop
// was kept.
function queueNames(queue: Transfer[]): string {
  const names = queue.flatMap((t) =>
    t.kind === 'upload'
      ? t.paths.map(baseName)
      : t.kind === 'folder'
        ? [baseName(t.path)]
        : t.remotes.map(baseName)
  )
  return names.length > 3
    ? tr('panel.files.queueMore', { names: names.slice(0, 3).join(', '), count: names.length - 3 })
    : names.join(', ')
}

// ---- Real SFTP -------------------------------------------------------------
function RealSftp({
  server,
  tabId,
  active = true
}: {
  server?: Server
  tabId?: string
  /**
   * Whether this tab is the one on screen.
   *
   * Every tab is mounted for the life of the window so its session (and the
   * Files pane's path, selection and scroll) survives switching. That is right
   * for state and wrong for the connection: the pane used to open its SFTP
   * channel on mount, so restoring eight tabs opened eight channels before the
   * user had asked for any of them, and a tab in a hidden workspace kept one
   * for as long as the app ran. The connection now waits for the first time
   * this tab is actually looked at.
   */
  active?: boolean
}): React.JSX.Element {
  const t = useT()
  // Absent server means this machine.
  const local = server === undefined
  // A restored session is dormant until somebody asks for it: the terminal
  // waits for Reconnect, and the file pane waits with it rather than dialling
  // the machine behind the card's back.
  const dormant = useApp((s) => (tabId ? s.tabs.find((x) => x.id === tabId)?.dormant : false)) === true
  // Latched: a tab that has been looked at keeps its connection while it is in
  // the background, which is what makes switching back instant.
  const [armed, setArmed] = useState(active)
  useEffect(() => {
    if (active) setArmed(true)
  }, [active])
  const waiting = !armed || (!local && dormant)
  // One session per server, as before; one for this machine, shared the same
  // way across every tab showing it.
  const key = server?.id ?? 'local'
  const [path, setPath] = useState('/')
  const [entries, setEntries] = useState<SftpEntry[]>([])
  // The directory tree on the left of the listing. `treeDirs` caches the
  // folders of every expanded node, so expanding one again is instant and a
  // listing of the main pane does not have to be repeated for the tree.
  const [home, setHome] = useState('/')
  const [connected, setConnected] = useState(false)
  const [treeDirs, setTreeDirs] = useState<Record<string, SftpEntry[]>>({})
  const [treeOpen, setTreeOpen] = useState<ReadonlySet<string>>(() => new Set())
  const [treeLoading, setTreeLoading] = useState<ReadonlySet<string>>(() => new Set())
  const [treeRev, setTreeRev] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<SftpFailure | null>(null)
  // The listing element, so a same-directory refresh can keep its scroll.
  const listRef = useRef<HTMLDivElement>(null)
  // Read inside `list` without making the callback depend on the array: a new
  // listing after a delete must keep the table mounted, and the decision to do
  // so is "is there something on screen for this path already".
  const entriesRef = useRef<SftpEntry[]>([])
  entriesRef.current = entries
  // Which `list` call owns the screen. A directory change that was superseded
  // by a newer one must not land later and put the older directory back —
  // following the terminal's cwd and a double-clicked folder can both be in
  // flight against the same channel.
  const listSeq = useRef(0)
  // The listing's own width, so the columns can be fitted to it instead of
  // always overflowing it. This is what kept a horizontal scrollbar pinned
  // along the bottom of the file pane: the default column widths sum to more
  // than a dock that is not full-screen, and a fixed-layout table cannot
  // shrink below them.
  const [paneWidth, setPaneWidth] = useState(0)
  useEffect(() => {
    const el = listRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const measure = (): void => setPaneWidth(el.clientWidth)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [connected])
  const [query, setQuery] = useState('')
  /** Whether the listing carries a share column.
   *  Off by default: analysing a directory walks every child on the host,
   *  which nobody should pay for just by opening a folder. */
  const [analyzing, setAnalyzing] = useState(false)
  // Turning the analysis on shows its columns and turning it off hides them;
  // which of the others are visible stays the user's own choice throughout.
  useEffect(() => {
    setColumns((prev) => {
      const visible = new Set(prev.visible)
      for (const id of ANALYSIS_COLUMNS) {
        if (analyzing) visible.add(id)
        else visible.delete(id)
      }
      if (visible.size === prev.visible.size && [...visible].every((id) => prev.visible.has(id)))
        return prev
      return { ...prev, visible }
    })
    if (analyzing) {
      // Clicking Analyse is a request to see what is big: the listing reorders
      // by measured size, largest first, as the numbers arrive. A user can
      // still click another heading afterwards.
      setSort({ key: 'share', dir: 'desc' })
    } else if (sort && ANALYSIS_COLUMNS.has(sort.key)) {
      setSort(null)
    }
    // `sort` is read to clear it, not to rebuild the columns on every sort.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analyzing])
  /** The two exclusion lists, kept separately because they have two scopes. */
  const serverKey = server?.id ?? 'local'
  const [globalExcluded, setGlobalExcluded] = useState<ReadonlySet<string>>(() =>
    loadList(GLOBAL_EXCLUSIONS_KEY)
  )
  const [serverExcluded, setServerExcluded] = useState<ReadonlySet<string>>(() =>
    loadList(serverExclusionsKey(serverKey))
  )
  const [exclusionsOpen, setExclusionsOpen] = useState(false)
  const [exclusionScope, setExclusionScope] = useState<'global' | 'server'>('server')
  const [exclusionDraft, setExclusionDraft] = useState('')
  const [exclusionError, setExclusionError] = useState<string | null>(null)

  useEffect(() => {
    setServerExcluded(loadList(serverExclusionsKey(serverKey)))
  }, [serverKey])

  const excluded = useMemo(
    () => new Set([...globalExcluded, ...serverExcluded]),
    [globalExcluded, serverExcluded]
  )
  // Sizes for this folder, read by `du` on the host. Only runs while the
  // analyse button is on; with it off no extra call is made.
  const disk = useDiskAnalysis({ server, root: path, enabled: analyzing, excluded })
  // Re-listing the same folder (after a delete, rename or upload) changes what
  // there is to measure, and the analysis is keyed on the PATH. A ref, not a
  // dependency: `list` must not be rebuilt every time a row is measured.
  const rescanDisk = useRef(disk.rescan)
  rescanDisk.current = disk.rescan
  const analyzingRef = useRef(analyzing)
  analyzingRef.current = analyzing
  const [ctx, setCtx] = useState<{ x: number; y: number; entry: SftpEntry; names: string[] } | null>(null)
  // A right-click that did not land on a row: the empty part of the listing.
  const [blankCtx, setBlankCtx] = useState<{ x: number; y: number } | null>(null)
  // Rows are selected by a single click; opening is a double-click. Ctrl/Cmd
  // toggles one row, Shift extends from the last plain/Ctrl click.
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [anchor, setAnchor] = useState<string | null>(null)
  // Which columns are shown, and in what order. Both are preferences, not a
  // per-directory choice, so they survive a restart.
  const [columns, setColumns] = useState<ColumnPrefs>(() => loadColumnPrefs())
  // Fixed-positioned at the button: the dock clips its own overflow, so an
  // absolutely positioned popover would be cut off at the bottom.
  const [colPicker, setColPicker] = useState<{ left: number; top: number } | null>(null)
  const colPickerRef = useRef<HTMLDivElement>(null)
  const colButtonRef = useRef<HTMLButtonElement>(null)
  useClickOutside(colPickerRef, () => setColPicker(null), !!colPicker)
  const [draggingCol, setDraggingCol] = useState<ColumnId | null>(null)
  // Clicking a header sorts by it: ascending, descending, then back to the
  // directory's own (name) order. A drag must not also count as a click.
  const [sort, setSort] = useState<SortState | null>(null)
  /**
   * How many rows of the current directory are in the DOM.
   *
   * A home directory with ten thousand entries built ten thousand `<tr>`s, and
   * typing a filter or clicking a column header re-sorted and re-rendered all
   * of them. The list is paged instead: 400 rows at a time, reset whenever the
   * directory, the filter or the sort order changes, with the remainder one
   * click away. A directory is still fully reachable; it is just not all
   * laid out at once.
   */
  const PAGE_ROWS = 400
  const [shownLimit, setShownLimit] = useState(PAGE_ROWS)
  useEffect(() => {
    setShownLimit(PAGE_ROWS)
  }, [path, query, sort])
  const sortDrag = useRef(false)
  const shownCols = columns.order.filter((id) => columns.visible.has(id))

  const toggleSort = (key: ColumnId): void =>
    setSort((prev) => {
      if (!prev || prev.key !== key) return { key, dir: 'asc' }
      return prev.dir === 'asc' ? { key, dir: 'desc' } : null
    })

  const toggleColumnPicker = (): void => {
    if (colPicker) return setColPicker(null)
    const rect = colButtonRef.current?.getBoundingClientRect()
    if (!rect) return
    setColPicker({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 236)),
      top: rect.bottom + 6
    })
  }

  const toggleColumn = (id: ColumnId): void => {
    if (id === 'name') return
    // A hidden column must not keep deciding the order.
    if (sort?.key === id) setSort(null)
    setColumns((prev) => {
      const visible = new Set(prev.visible)
      if (visible.has(id)) visible.delete(id)
      else visible.add(id)
      if (!visible.has('name')) visible.add('name')
      const next = { ...prev, visible }
      saveColumnPrefs(next)
      return next
    })
  }

  const moveColumn = (from: ColumnId, to: ColumnId): void => {
    if (from === to) return
    setColumns((prev) => {
      const order = prev.order.filter((id) => id !== from)
      const at = order.indexOf(to)
      order.splice(at < 0 ? order.length : at, 0, from)
      const next = { ...prev, order }
      saveColumnPrefs(next)
      return next
    })
  }

  const baseColumnWidth = (id: ColumnId): number => columns.widths[id] ?? DEFAULT_WIDTHS[id]
  /**
   * The widths actually drawn.
   *
   * The name is the one column a listing is useless without, so when the pane
   * is narrower than the stored widths, the OTHER columns give up their space
   * first — down to their own minimum — and only then does the name shrink.
   * Spare width is left alone rather than handed to the name: columns keep the
   * widths the user set, and the empty strip at the right is where the table
   * ends. The table is never allowed to grow past the pane, which is what kept
   * a horizontal scrollbar pinned along the bottom of the file area.
   */
  const displayedWidths = ((): Map<ColumnId, number> => {
    const widths = new Map<ColumnId, number>(shownCols.map((id) => [id, baseColumnWidth(id)]))
    if (paneWidth <= 0) return widths
    const nameId: ColumnId = 'name'
    const nameBase = widths.get(nameId) ?? 0
    const otherIds = shownCols.filter((id) => id !== nameId)
    const otherTotal = otherIds.reduce((sum, id) => sum + (widths.get(id) ?? 0), 0)
    const total = nameBase + otherTotal
    if (total <= paneWidth) return widths
    let deficit = total - paneWidth
    // Shrink the optional columns towards their floor, proportionally: the
    // deficit is taken from each one's reducible part, not its floor.
    const reducible = otherIds.reduce(
      (sum, id) => sum + Math.max(0, (widths.get(id) ?? 0) - floorOf(id)),
      0
    )
    const take = Math.min(deficit, reducible)
    if (reducible > 0 && take > 0) {
      const keep = 1 - take / reducible
      for (const id of otherIds) {
        const base = widths.get(id) ?? 0
        widths.set(id, floorOf(id) + Math.max(0, base - floorOf(id)) * keep)
      }
      deficit -= take
    }
    if (deficit > 0) {
      // Even the optional columns are at their floor. The name may shrink
      // towards its own floor, but no further; anything still overhangs is
      // clipped by the list rather than turned into a scrollbar.
      widths.set(nameId, Math.max(Math.min(nameBase, NAME_FLOOR), nameBase - deficit))
    }
    return widths
  })()
  const columnWidth = (id: ColumnId): number =>
    Math.max(1, Math.floor(displayedWidths.get(id) ?? baseColumnWidth(id)))
  // The table is exactly as wide as its columns. A 100%-wide fixed table hands
  // the leftover to the columns, which is the width-absorbing the name must
  // not do; the list then has an empty strip to the right instead.
  const tableWidth = shownCols.reduce((sum, id) => sum + columnWidth(id), 0)

  const setColumnWidth = (id: ColumnId, width: number): void =>
    setColumns((prev) => {
      const widths = { ...prev.widths, [id]: Math.max(MIN_COLUMN_WIDTH, Math.round(width)) }
      return { ...prev, widths }
    })

  // Persist once the drag ends rather than on every mousemove.
  const persistColumnWidths = (): void =>
    setColumns((prev) => {
      saveColumnPrefs(prev)
      return prev
    })

  // The in-app delete confirmation, anchored where the menu was opened.
  const [deleteAsk, setDeleteAsk] = useState<{
    targets: SftpEntry[]
    x: number
    y: number
    answer: (ok: boolean) => void
  } | null>(null)

  // Escape answers the same question the Cancel button does; the menu itself
  // is already gone by the time this is on screen.
  useEffect(() => {
    if (!deleteAsk) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        deleteAsk.answer(false)
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [deleteAsk])
  const [renaming, setRenaming] = useState<string | null>(null)
  /**
   * What Cut took: which target it came from and the entries themselves.
   *
   * The move is a rename into the folder that is current when Paste is
   * chosen, so the source has to survive navigating away — that is the whole
   * gesture. The key is kept so a paste on another server (or the local pane)
   * can say so instead of renaming a path that does not exist there.
   */
  const [clipboard, setClipboard] = useState<{
    /** Cut moves the entries; copy leaves them and makes a duplicate. */
    mode: 'move' | 'copy'
    key: string
    dir: string
    entries: SftpEntry[]
  } | null>(null)
  const [editor, setEditor] = useState<{ path: string; content: string } | null>(null)
  // A file over OPEN_CONFIRM_BYTES, waiting for the user to agree to load it.
  const [openAsk, setOpenAsk] = useState<SftpEntry | null>(null)
  const [progress, setProgress] = useState<SftpProgress | null>(null)
  const [queue, setQueue] = useState<Transfer[]>([])
  const [running, setRunning] = useState<Transfer | null>(null)
  const [overwrite, setOverwrite] = useState<{
    names: string[]
    dir: string
    why: OverwriteWhy
    answer: (a: OverwriteAnswer) => void
  } | null>(null)
  const [dropping, setDropping] = useState(false)
  // Non-null while the breadcrumb is being typed into.
  const [editingPath, setEditingPath] = useState<string | null>(null)
  // The folder tree's width, dragged by the handle under `.sftp-tree`. Per view,
  // of the tab's lifetime, like the dock height above it: a narrow tree for one
  // server's shallow layout says nothing about another's.
  const [treeWidth, setTreeWidth] = useState(210)
  const treeDrag = useRef<{ startX: number; startW: number } | null>(null)
  const onTreeHandleDown = (e: React.MouseEvent): void => {
    e.preventDefault()
    treeDrag.current = { startX: e.clientX, startW: treeWidth }
    const move = (ev: MouseEvent): void => {
      const d = treeDrag.current
      if (!d) return
      setTreeWidth(Math.max(120, Math.min(520, d.startW + (ev.clientX - d.startX))))
    }
    const up = (): void => {
      treeDrag.current = null
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }
  const editorCommand = useApp((s) => s.settings.externalEditorCommand)
  const preferExternal = useApp((s) => s.settings.openFilesExternally)
  const openServerEditor = useApp((s) => s.openServerEditor)

  // Remote writes triggered by an external save happen in the main process, so
  // the result is reported back here.
  useEffect(() => {
    return bridgeOn('sftp.onExternalSaved', window.lanifshell?.sftp?.onExternalSaved, (r) => {
      const name = r.remotePath.split('/').pop() ?? r.remotePath
      if (r.ok) toast(tr('panel.files.external.saved', { name }), 'ok')
      // No button: the file is open in the user's own editor, and saving it
      // there again is the retry — one that exists outside this window.
      else if (r.error) toast(tr('panel.files.external.notUploadedDetail', { name, error: r.error }), 'error')
      else toast(tr('panel.files.external.notUploaded', { name }), 'error')
    })
  }, [])
  // Two directions of the same idea, and only one at a time:
  //
  //   `linked`        the TERMINAL moves this pane (reads OSC 7).
  //   `folderLinked`  this pane moves the TERMINAL (types a `cd` into it).
  //
  // They are mutually exclusive because together they would chase each other:
  // the terminal moves the pane, the pane moves the terminal, and every step
  // is another `cd` typed into a shell that is already where it was asked to
  // go. Turning one on turns the other off, in the click handlers below.
  //
  // Terminal-following is on by default for a local pane, where it only reads
  // what the shell already reports. Off for a remote one: linking there types
  // the cwd bootstrap into the terminal, which may not be at a prompt — on by
  // default, opening this tab beside Claude Code on a server typed it into
  // Claude Code.
  const [linked, setLinked] = useState(local)
  const [folderLinked, setFolderLinked] = useState(false)
  const connectedRef = useRef(false)

  // Sync with the terminal: follow its cwd (via OSC 7).
  //
  // Both live under the **active pane's** id, not the tab's: a tab holds up to
  // four terminals and "the terminal" this view follows is whichever one has
  // focus. Reading `tabSession[tabId]` — which is what this did while a tab had
  // exactly one session — now matches nothing at all, so the link silently
  // stops working rather than following the wrong pane.
  //
  // And only a pane on *this* server: a tab can hold a local shell beside a
  // remote one, and a local pane's OSC-7 cwd is a path on this machine. Left
  // unfiltered, focusing it would send the browser off to list `/Users/…` on
  // the server and push a `cd` for it down the wrong session.
  const paneId = useApp((s) => {
    const tp = tabId ? s.panes[tabId] : undefined
    const pane = tp?.panes.find((p) => p.id === tp.activePaneId)
    if (!pane) return undefined
    // A local Files view follows a LOCAL pane, and a server's follows a pane on
    // that server. Crossing them would send the browser off to list a path
    // from the wrong machine and push a `cd` down the wrong session.
    if (local) return pane.target.kind === 'local' ? pane.id : undefined
    return pane.target.kind === 'ssh' && pane.target.serverId === server?.id ? pane.id : undefined
  })
  // The active pane's live terminal state, read per pane: written by the
  // terminal's output parser several times per command, so subscribing to the
  // whole app store for it re-rendered this entire view (and its table) on
  // every prompt. See lib/terminalViewState.ts.
  const session = usePaneSession(paneId)
  const reportedCwd = usePaneCwd(paneId)
  // The active pane's target, so a local pane's `cd` is typed in ITS dialect
  // (cmd and PowerShell quote differently) and down the right channel.
  const paneTarget = useApp((s) => {
    const tp = tabId ? s.panes[tabId] : undefined
    return tp?.panes.find((p) => p.id === tp.activePaneId)?.target
  })
  const localShells = useApp((s) => s.localShells)
  // True only when the shell is sitting at an EMPTY prompt — see tabPrompt.
  // `undefined` means it has not said anything yet, which is why the button
  // must not assume either way.
  const atPrompt = usePanePrompt(paneId)
  const setTabPrompt = useApp((s) => s.setTabPrompt)
  // A local shell only reports its directory when the shell-integration snippet
  // was injected at spawn, and that is a setting which ships OFF. Without it
  // there is nothing to follow and no amount of waiting will produce one.
  const integration = useApp((s) => s.settings.shellIntegration === true)

  /**
   * Ask a REMOTE shell to report its directory — only from a click on the link
   * button, and only the session active at that click.
   *
   * A local shell is spawned by this app and gets the OSC 7 emitter through its
   * own startup files (shared/shellIntegration.ts). Nothing spawns the remote
   * one, so the only way in is the channel the user types on — hence a line
   * typed into it, which echoes once.
   *
   * Never from an effect. This view stays mounted while hidden, so an effect
   * keyed on the session fired whenever focus moved to another pane on the
   * server or a reconnect minted a new session id — typing the line into
   * whatever that terminal was running, with nobody having clicked anything
   * here. A session not yet asked says so on the button and waits for a click.
   *
   * It cannot be made to work everywhere: the snippet installs a prompt hook in
   * bash and zsh, and deliberately evaluates to nothing in fish or dash rather
   * than erroring there. Those shells report no directory at all, which the
   * link button below has to say out loud.
   */
  const [asked, setAsked] = useState<ReadonlySet<string>>(() => new Set())
  const canAsk = !local && !!session && !asked.has(session)
  // A remote pane's reported cwd is trusted only from a session this view has
  // asked. tabCwd is kept per pane across reconnects and restarts (persist.ts),
  // so after either it holds the previous shell's folder — which would make the
  // pane look followed while a new, never-asked shell sits behind it.
  const termCwd = local || (session && asked.has(session)) ? reportedCwd : undefined
  const ask = (): void => {
    if (!session) return
    setAsked((prev) => new Set(prev).add(session))
    window.lanifshell?.ssh?.write(session, REMOTE_CWD_BOOTSTRAP)
  }

  /**
   * Whether following can work here at all, and why not when it cannot.
   *
   * Four distinct states, because they need four different things from the
   * user: there is no terminal to follow; the setting that makes a local shell
   * report is off; the shell has been asked and has not answered; or it works.
   * Collapsing them into an enabled-looking toggle is what made this read as
   * broken — the button was on, the pane never moved, and nothing said why.
   */
  const follow: { can: boolean; why: string; fix?: Fix } = server?.sftpOnly
    ? // A files-only tab still gets an ssh pane id, but no terminal is ever
      // started for it, so without this it read as "still connecting" forever.
      { can: false, why: t('panel.files.follow.noTerminalAccount') }
    : !paneId
    ? {
        can: false,
        why: local
          ? t('panel.files.follow.noLocalShell')
          : t('panel.files.follow.noTerminal', { server: server?.name ?? t('panel.files.thisServer') })
      }
    : local && !integration
      ? {
          can: false,
          why: t('panel.files.follow.integrationOff'),
          fix: { label: t('panel.files.follow.turnOnIntegration'), run: () => openSettings('terminal') }
        }
      : !session
        ? { can: false, why: t('panel.files.terminalNotConnected') }
        : !termCwd
          ? {
              can: true,
              why: local
                ? t('panel.files.follow.localNoReport')
                : canAsk
                  ? t('panel.files.follow.notAsked')
                  : t('panel.files.follow.noReport')
            }
          : { can: true, why: '' }
  const following = linked && follow.can && !!termCwd

  /**
   * The other direction: this pane moves the terminal.
   *
   * The line typed is built per shell — `cdLineFor` for a local cmd,
   * PowerShell, Git Bash or POSIX shell, `cdLine` for a remote one, whose far
   * end is assumed POSIX because there is no way to ask. A path that cannot be
   * quoted for that shell returns null and is refused rather than typed.
   *
   * WSL is refused on purpose: a local Files view lists Windows paths
   * (`C:/Users/…`), and the shell on the other side of wsl.exe reads
   * `/mnt/c/Users/…`. Translating one into the other here would be a guess
   * about the distro's mount table, and typing the wrong guess is a `cd` that
   * lands somewhere real.
   */
  const cdFor = useCallback(
    (target: string): string | null => {
      if (!local) return cdLine(target)
      if (paneTarget?.kind !== 'local') return null
      const shell = localShells.find((sh) => sh.id === paneTarget.shellId)
      if (!shell || shell.kind === 'wsl') return null
      return cdLineFor(shell.kind, target)
    },
    [local, paneTarget, localShells]
  )

  const shellKind = paneTarget?.kind === 'local' ? localShells.find((sh) => sh.id === paneTarget.shellId)?.kind : undefined
  const cdSupported = !local || (shellKind !== undefined && shellKind !== 'wsl')

  /**
   * Whether this direction can work, and why not.
   *
   * The condition that matters is not typing into a terminal that is busy. An
   * OSC 133 `D`/`C` mark says a command is running, and nothing is typed then.
   * For a LOCAL shell the app owns the snippet, so `false` and "no marks at
   * all" are both knowable — the second means shell integration is off, which
   * is said with the setting that fixes it.
   *
   * A REMOTE shell is a different bargain. Nothing here spawns it, so the
   * marks exist only if the far end's own dotfiles emit them; most do not.
   * Refusing there would make the button permanently dead on every server, so
   * "nothing heard yet" is allowed through — the user turned this on for a
   * shell they are looking at, and the one mark that does arrive (`C`, a
   * command starting) turns it off again for the duration of that command.
   */
  const followFolder: { can: boolean; why: string; fix?: Fix } = server?.sftpOnly
    ? { can: false, why: t('panel.files.cd.noTerminalAccount') }
    : !paneId
      ? {
          can: false,
          why: local
            ? t('panel.files.cd.noLocalShell')
            : t('panel.files.cd.noTerminal', { server: server?.name ?? t('panel.files.thisServer') })
        }
      : !session
        ? { can: false, why: t('panel.files.terminalNotConnected') }
        : !cdSupported
          ? {
              can: false,
              why:
                shellKind === 'wsl'
                  ? t('panel.files.followFolder.wsl')
                  : t('panel.files.followFolder.unknownShell')
            }
          : local && !integration
            ? {
                can: false,
                why: t('panel.files.followFolder.integrationOff'),
                fix: { label: t('panel.files.follow.turnOnIntegration'), run: () => openSettings('terminal') }
              }
            : { can: true, why: '' }
  const folderFollowing = folderLinked && followFolder.can

  // Type the folder into the terminal whenever the listing moves, and the
  // shell is at a prompt. `lastSent` is what keeps one navigation from being
  // typed twice — `atPrompt` changes on every command, and re-sending the same
  // `cd` on each one would be a stream of them.
  const lastSent = useRef<string | null>(null)
  useEffect(() => {
    if (!folderFollowing) {
      lastSent.current = null
      return
    }
    // `false` is a command running; `undefined` is a remote shell that emits no
    // marks, which is allowed through (see followFolder).
    if (!session || atPrompt === false) return
    if (lastSent.current === path) return
    const line = cdFor(path)
    if (line === null) return
    lastSent.current = path
    // At a prompt now, but a `cd` is a command: say so until its D arrives, so
    // the listing settling under a slow shell does not type it again. Only
    // for a shell that reports marks at all — a remote one that never does
    // would otherwise be marked busy by its own first `cd` and never send
    // again.
    if (paneId && atPrompt !== undefined) setTabPrompt(paneId, false)
    // Trailing CR, not LF: the terminal's Enter key sends a carriage return,
    // and the line discipline turns it into the newline the shell reads.
    const text = `${line}\r`
    if (local) window.lanifshell?.local?.write(session, text)
    else window.lanifshell?.ssh?.write(session, text)
  }, [folderFollowing, session, atPrompt, path, cdFor, local, paneId, setTabPrompt])

  const cfg = useCallback(
    () =>
      server === undefined
        ? LOCAL_TARGET
        : {
            sessionId: `sftp-${server.id}`,
            serverId: server.id,
            host: server.host,
            port: server.port,
            username: server.username,
            auth: asAuth(server.auth),
            cols: 80,
            rows: 24,
            hops: sshHopsFor(server)
          },
    [server]
  )

  // Any call over this channel can need a credential the vault holds, and the
  // handler rejects rather than returning a result when it is locked. Routing
  // through withVaultUnlock turns that into an unlock dialog and a call that
  // finishes, instead of a promise nobody catches and a spinner that never stops.
  const unlocked = useCallback(
    <T,>(run: () => Promise<T>): Promise<T> =>
      // Nothing on this machine needs a credential the vault holds, so a local
      // browse must not raise an unlock dialog.
      server === undefined
        ? run()
        : withVaultUnlock(tr('panel.files.unlockReason', { name: server.name }), run),
    [server]
  )

  const list = useCallback(
    async (p: string): Promise<boolean> => {
      // A re-list of the directory already on screen — after a delete, rename
      // or upload — must not swap the table for the loading block. Doing so
      // removed every row from the scroll container, which threw the user's
      // scroll position away and snapped the listing back to the top when the
      // new rows arrived. First loads and directory changes still show it.
      const sameDir = p === path && entriesRef.current.length > 0
      if (!sameDir) setLoading(true)
      setError(null)
      const seq = ++listSeq.current
      let res: SftpResult<SftpEntry[]> | undefined
      try {
        res = await unlocked(async () => window.lanifshell?.sftp.list(key, p))
        /**
         * A cached channel that main no longer has.
         *
         * Editing a server retires every connection keyed to its id, and an
         * idle timeout or a dropped link does the same. The store's answer was
         * `not connected`, and the pane's "Try again" re-ran this same call —
         * so the Files view stayed broken until the tab was closed and opened
         * again. Reopening here makes the retry actually retry.
         */
        if (!res?.ok && !local && /not connected/i.test(res?.error ?? '')) {
          const reopened = await unlocked(async () => window.lanifshell?.sftp.connect(key, cfg()))
          if (reopened?.ok) {
            connectedRef.current = true
            setConnected(true)
            res = await unlocked(async () => window.lanifshell?.sftp.list(key, p))
          }
        }
      } catch (err) {
        res = { ok: false, error: errorText(err) }
      }
      // A newer navigation owns the screen now; this answer is history.
      if (seq !== listSeq.current) return false
      if (res?.ok && res.data) {
        setEntries(res.data)
        setPath(p)
        setSelected(new Set())
        setAnchor(null)
        setLoading(false)
        if (!sameDir && listRef.current) listRef.current.scrollTop = 0
        // The analysis holds sizes for the folder as it was. A file that just
        // arrived would otherwise sit under a spinner forever.
        if (sameDir && analyzingRef.current) rescanDisk.current()
        return true
      }
      const detail = res?.error
      const message =
        classifyConnectionError(detail) === 'permission'
          ? tr('panel.files.list.denied', { path: p })
          : detail && MISSING.test(detail)
            ? tr('panel.files.list.missing', { path: p })
            : tr('panel.files.list.failed', { path: p })
      // A failed step into a directory leaves the last good one loaded, so the
      // way out is back to it rather than a retry that fails the same way.
      setError({
        message,
        detail,
        retry:
          p === path
            ? { label: tr('panel.files.tryAgain'), run: () => void list(p) }
            : { label: tr('panel.files.list.backTo', { path }), run: () => void list(path) }
      })
      setLoading(false)
      return false
    },
    [key, path, unlocked, local, cfg]
  )

  // ---- Directory tree ------------------------------------------------------
  //
  // Built from the same `sftp.list` the table uses, one level at a time: a
  // remote tree is walked over the one cached channel, and a local one over
  // node:fs, without either side needing a second listing API. A node's
  // children are cached until something changes on disk (see invalidateTree).
  const treeRoot = local ? treeRootOf(home) : '/'
  const treeCase = local && /^[A-Za-z]:/.test(normPath(treeRoot))
  const treeInFlight = useRef<Set<string>>(new Set())

  const loadTree = useCallback(
    async (p: string): Promise<void> => {
      if (treeInFlight.current.has(p)) return
      treeInFlight.current.add(p)
      setTreeLoading((prev) => new Set(prev).add(p))
      let res: SftpResult<SftpEntry[]> | undefined
      try {
        res = await unlocked(async () => window.lanifshell?.sftp.list(key, p))
      } catch (err) {
        res = { ok: false, error: errorText(err) }
      }
      treeInFlight.current.delete(p)
      setTreeLoading((prev) => {
        const next = new Set(prev)
        next.delete(p)
        return next
      })
      // A folder that cannot be read is cached as empty rather than retried on
      // every render — the reason is visible in the table when it is navigated
      // to, and a failing tree must not spin.
      setTreeDirs((prev) => ({
        ...prev,
        [p]: res?.ok && res.data ? res.data.filter((e) => e.dir) : []
      }))
    },
    [key, unlocked]
  )

  // A mutation elsewhere (delete, rename, new folder, folder upload) makes the
  // cached children stale. Clearing them lets the effects below refill only the
  // nodes that are open.
  useEffect(() => {
    if (treeRev === 0) return
    setTreeDirs({})
  }, [treeRev])

  // Reveal the directory being browsed: expand it and every ancestor between it
  // and the tree root, so the highlighted row is where the table is looking.
  useEffect(() => {
    if (!connected) return
    const chain = ancestorsOf(path, treeRoot)
    if (!chain.length) return
    setTreeOpen((prev) => {
      let changed = false
      const next = new Set(prev)
      for (const p of chain)
        if (!next.has(p)) {
          next.add(p)
          changed = true
        }
      return changed ? next : prev
    })
  }, [path, treeRoot, connected])

  // Fill in every open node that was not loaded yet.
  useEffect(() => {
    if (!connected) return
    for (const p of treeOpen) if (!(p in treeDirs)) void loadTree(p)
  }, [treeOpen, treeDirs, connected, loadTree])

  const toggleTree = (p: string): void =>
    setTreeOpen((prev) => {
      const next = new Set(prev)
      if (next.has(p)) next.delete(p)
      else next.add(p)
      return next
    })
  const invalidateTree = (): void => setTreeRev((r) => r + 1)

  // Opening the channel, and the way back in after it failed. Retrying a failed
  // connect has to redial — listing a key that never connected only produces a
  // second, less recognisable failure.
  const connect = useCallback(
    async (alive: () => boolean): Promise<void> => {
      setLoading(true)
      setError(null)
      setConnected(false)
      let res: SftpResult<{ home: string }> | undefined
      try {
        res = await unlocked(async () => window.lanifshell?.sftp.connect(key, cfg()))
      } catch (err) {
        res = { ok: false, error: errorText(err) }
      }
      if (!alive()) return
      if (res?.ok) {
        connectedRef.current = true
        setConnected(true)
        const start = normPath(res.data?.home || '/')
        setHome(start)
        // Start where the terminal is, if known; otherwise the SFTP home.
        await list(termCwd ? normPath(termCwd) : start)
        return
      }
      connectedRef.current = false
      setConnected(false)
      setError(
        // connectFailure names SSH failure modes — a changed host key, a
        // missing private key, a refused credential. None of them can happen
        // opening a folder on this machine, so a local failure is reported as
        // itself rather than dressed as a connection problem.
        server === undefined
          ? {
              message: res?.error ?? tr('panel.files.connect.localFailed'),
              retry: { label: tr('panel.files.tryAgain'), run: () => void connect(() => true) }
            }
          : connectFailure(server, res?.error, openServerEditor, {
              label: tr('panel.files.tryAgain'),
              run: () => void connect(() => true)
            })
      )
      setLoading(false)
    },
    // list and termCwd deliberately excluded: this reconnects a channel, and
    // rebuilding it whenever the current directory changes would redial the
    // whole jump chain on every navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, cfg, unlocked, server, openServerEditor]
  )

  useEffect(() => {
    // Nothing dials until this tab has been looked at, and a restored session
    // waits for the user to wake it. Both are what keeps launching with eight
    // restored tabs from opening eight SFTP channels before anyone asked.
    if (waiting) return
    let alive = true
    void connect(() => alive)
    return () => {
      // Keep the SFTP connection cached in the main process so re-opening the
      // Files tab is instant instead of re-establishing the SSH/jump chain.
      alive = false
    }
    // `server?.rev`: editing the record retires its cached channel in main, so
    // the pane has to reconnect against the new host/credential rather than
    // keep asking mains for a handle it has deleted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, server?.rev, waiting])

  // Follow the terminal's cwd when it changes (does not push cd back).
  //
  // `loading` is a dependency, not just a read. A cwd that arrives while a
  // listing is in flight — which is exactly what happens when the pane is
  // connecting and the shell prints its first prompt — was previously tested
  // once against a stale `loading`, dropped, and never re-tested, so the first
  // `cd` after opening the tab was the one most likely to be missed.
  //
  // Acts on a cwd once, not whenever it differs from `path`: browsing here no
  // longer moves the terminal, so the two legitimately disagree after any click,
  // and comparing against `path` would yank the pane back to the terminal's
  // directory as soon as the listing finished. Cleared on link, so linking
  // jumps to wherever the terminal is now.
  const followed = useRef<string | null>(null)
  useEffect(() => {
    if (!linked) followed.current = null
    else if (termCwd && connectedRef.current && !loading && termCwd !== followed.current) {
      followed.current = termCwd
      if (termCwd !== path) void list(termCwd)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [termCwd, linked, loading])

  const open = (e: SftpEntry): void => {
    if (e.dir) void list(join(path, e.name))
    else if (preferExternal) void openExternally(e)
    else void openFile(e)
  }

  // Opens in the user's own editor (VS Code by default) and writes the file
  // back on every save, instead of the built-in inline editor.
  const openExternally = async (e: SftpEntry): Promise<void> => {
    const remote = join(path, e.name)
    const r = await window.lanifshell?.sftp.editExternal(key, remote, editorCommand)
    if (r?.ok) toast(t('panel.files.external.opened', { name: e.name }), 'ok')
    else
      toast(fileFailure('open', e.name, path, r?.error), 'error', {
        label: t('panel.files.external.openHere'),
        run: () => void openFile(e)
      })
  }

  const openFile = async (e: SftpEntry): Promise<void> => {
    // A big file is not refused any more, but it is not a silent multi-megabyte
    // read either: the editor holds the whole text in this window.
    if (e.size > OPEN_CONFIRM_BYTES) {
      setOpenAsk(e)
      return
    }
    await readIntoEditor(e)
  }

  const readIntoEditor = async (e: SftpEntry): Promise<void> => {
    const res = await window.lanifshell?.sftp.read(key, join(path, e.name))
    if (res?.ok) setEditor({ path: join(path, e.name), content: res.data ?? '' })
    // No button: the same read through the external editor goes down the same
    // channel and is refused for the same reason.
    else toast(fileFailure('read', e.name, path, res?.error), 'error')
  }

  const saveFile = async (content: string): Promise<void> => {
    if (!editor) return
    const name = editor.path.split('/').pop() ?? editor.path
    const res = await window.lanifshell?.sftp.write(key, editor.path, content)
    if (res?.ok) {
      toast(t('panel.files.saved', { name }), 'ok')
      setEditor(null)
    } else
      // The editor stays open, so the retry writes exactly what is still on
      // screen rather than whatever the file happens to hold now.
      toast(fileFailure('save', name, path, res?.error), 'error', {
        label: t('panel.files.tryAgain'),
        run: () => void saveFile(content)
      })
  }

  const doRename = async (from: SftpEntry, to: string): Promise<void> => {
    setRenaming(null)
    if (!to.trim() || to === from.name) return
    const res = await window.lanifshell?.sftp.rename(key, join(path, from.name), join(path, to.trim()))
    if (res?.ok) {
      invalidateTree()
      void list(path)
    } else
      toast(fileFailure('rename', from.name, path, res?.error), 'error', {
        label: t('panel.files.renameAgain'),
        run: () => setRenaming(from.name)
      })
  }

  /**
   * Cut: remember the rows, and leave the rest to Paste.
   *
   * Deliberately not a drag-and-drop move. A listing lives in a dock under a
   * terminal, where a drag is as likely to leave the pane (and the window) as
   * it is to land on a folder; Cut → go there → paste at the blank area is the
   * gesture every file manager trains, and it is the one that works over an
   * arbitrary number of directories.
   */
  const cut = (names: string[]): void => {
    const targets = entries.filter((entry) => names.includes(entry.name))
    if (!targets.length) return
    setClipboard({ mode: 'move', key, dir: path, entries: targets })
    toast(
      targets.length === 1
        ? t('panel.files.cut.one', { name: targets[0].name })
        : t('panel.files.cut.many', { count: targets.length })
    )
  }

  /**
   * Copy: the same clipboard as Cut, in its other mode.
   *
   * The gesture is identical on purpose — copy here, open the folder, paste —
   * so the two differ only in what the paste does, and the menu says which is
   * held (and where it will come from). Nothing in the listing changes: the
   * originals stay exactly where they are.
   */
  const copyRows = (names: string[]): void => {
    const targets = entries.filter((entry) => names.includes(entry.name))
    if (!targets.length) return
    setClipboard({ mode: 'copy', key, dir: path, entries: targets })
    toast(
      targets.length === 1
        ? t('panel.files.copy.one', { name: targets[0].name })
        : t('panel.files.copy.many', { count: targets.length })
    )
  }

  /**
   * Paste: put what Cut or Copy took into the folder on screen.
   *
   * Cut renames each entry into place — one round trip, keeping its own mtimes
   * and permissions, and it works for folders. Copy duplicates instead: on a
   * server that is an out-and-back through a temporary name and a rename into
   * place (SFTP has no server-side copy), and locally it is a streamed copy
   * with the same temporary file. In both cases the copy lands under a free
   * name, "(copy)" first, so pasting into the folder it came from is useful
   * rather than a refusal.
   *
   * Neither ever overwrites: a move onto an existing name is reported instead
   * of being renamed over (which most servers would do silently), and the
   * target's listing is read first, so a folder that cannot be read is a
   * refusal rather than a blind paste.
   */
  const paste = async (): Promise<void> => {
    const clip = clipboard
    if (!clip) return
    if (clip.key !== key) {
      toast(t('panel.files.paste.wrongTarget'), 'error')
      return
    }
    const moving = clip.mode === 'move'
    // A move onto the folder it came from has already happened where it was;
    // saying so is better than a rename the server would refuse confusingly.
    // A copy from the folder on screen is fine and useful: it lands as
    // "(copy)", which is exactly what the naming rule is for.
    if (moving && samePath(clip.dir, path, treeCase)) {
      toast(t('panel.files.paste.sameDir'))
      return
    }
    const listed = await unlocked(async () => window.lanifshell?.sftp.list(key, path))
    // Without the target's listing there is no way to know whether a name is
    // already there, and a rename onto an existing file REPLACES it on most
    // servers. A blind paste is a silent overwrite, so it does not happen.
    if (!listed?.ok) {
      toast(
        listed?.error
          ? t('panel.files.paste.noListingDetail', { dir: path, error: listed.error })
          : t('panel.files.paste.noListing', { dir: path }),
        'error'
      )
      return
    }

    // Copy: main owns the naming, the walk and the temporary file, and the
    // destination is a folder the picker returned (main refuses anything
    // else). One call for the whole selection.
    if (!moving) {
      setProgress({
        key,
        name: clip.entries[0].name,
        transferred: 0,
        total: 0,
        index: 1,
        count: clip.entries.length,
        direction: 'down'
      })
      const res = await unlocked(async () =>
        window.lanifshell?.sftp.copy(key, clip.entries.map((e) => join(clip.dir, e.name)), path)
      )
      const made = res?.data?.uploaded ?? []
      const copied = made.length > 0
      const failed = res?.data?.failed ?? []
      if (made.length) {
        toast(
          made.length === 1
            ? t('panel.files.copy.madeOne', { name: baseName(made[0]), dir: path })
            : t('panel.files.copy.madeMany', { count: made.length, dir: path }),
          'ok'
        )
        invalidateTree()
        void list(path)
      }
      // The names the copies landed under are files, not the folder they went
      // into, so a failure is reported against the folder on screen.
      for (const f of failed) toast(fileFailure('copy', baseName(f.name), path, f.error), 'error')
      if (res?.data?.cancelled) toast(t('panel.files.copy.cancelled'), 'info')
      else if (!made.length && !failed.length && !res?.ok)
        toast(res?.error ?? t('panel.files.copy.nothing'), 'error')
      setProgress(null)
      // Everything that was held was pasted: release it, so a later paste in
      // another folder does not duplicate it by accident. A partial paste
      // keeps the clipboard, and the next paste is a retry.
      if (copied && !failed.length && !res?.data?.cancelled) setClipboard(null)
      return
    }

    const there = new Set((listed.data ?? []).map((e) => e.name))
    const moved: SftpEntry[] = []
    const clashed: string[] = []
    const failed: { entry: SftpEntry; error?: string }[] = []
    for (const entry of clip.entries) {
      if (there.has(entry.name)) {
        clashed.push(entry.name)
        continue
      }
      // A folder pasted into itself, or into one of its own descendants, is a
      // rename that would move the tree under its own path — servers answer
      // that with a confusing message, or worse, succeed at it. Refused here.
      const from = join(clip.dir, entry.name)
      if (entry.dir && ancestorsOf(path, from).length > 0) {
        clashed.push(entry.name)
        continue
      }
      const to = join(path, entry.name)
      const res = await unlocked(async () => window.lanifshell?.sftp.rename(key, from, to))
      if (res?.ok) moved.push(entry)
      else failed.push({ entry, error: res?.error })
    }
    if (moved.length) {
      toast(
        moved.length === 1
          ? t('panel.files.paste.movedOne', { name: moved[0].name, dir: path })
          : t('panel.files.paste.movedMany', { count: moved.length, dir: path }),
        'ok'
      )
      invalidateTree()
      void list(path)
    }
    for (const name of clashed)
      toast(t('panel.files.paste.exists', { name, dir: path }), 'error')
    for (const item of failed)
      toast(fileFailure('move', item.entry.name, clip.dir, item.error), 'error')
    const left = clip.entries.filter((e) => !moved.includes(e))
    setClipboard(left.length ? { ...clip, entries: left } : null)
    setSelected(new Set())
    setAnchor(null)
  }

  /** Create a folder in the listing on screen, and ask for its name in place. */
  const newFolder = async (): Promise<void> => {
    const base = t('panel.files.newFolderName')
    let name = base
    const listed = await unlocked(async () => window.lanifshell?.sftp.list(key, path))
    const there = new Set(listed?.ok ? (listed.data ?? []).map((e) => e.name) : [])
    if (there.has(name)) {
      let n = 2
      while (there.has(`${base} ${n}`)) n++
      name = `${base} ${n}`
    }
    const res = await unlocked(async () => window.lanifshell?.sftp.mkdir(key, join(path, name)))
    if (res?.ok) {
      invalidateTree()
      void list(path)
      // The name is a placeholder; the row's rename editor is where the real
      // one is typed, the same way a new tab or connection is named.
      setRenaming(name)
      toast(t('panel.files.created', { name }), 'ok')
    } else toast(fileFailure('create', name, path, res?.error), 'error')
  }

  const askDelete = (targets: SftpEntry[], at?: { x: number; y: number }): Promise<boolean> =>
    new Promise((resolve) =>
      setDeleteAsk({
        targets,
        x: at?.x ?? window.innerWidth / 2,
        y: at?.y ?? window.innerHeight / 2,
        answer: (ok) => {
          setDeleteAsk(null)
          resolve(ok)
        }
      })
    )

  const removeMany = async (names: string[], at?: { x: number; y: number }): Promise<void> => {
    const targets = entries.filter((entry) => names.includes(entry.name))
    if (!targets.length) return
    if (!(await askDelete(targets, at))) return
    const failed: { entry: SftpEntry; error?: string }[] = []
    let deleted = 0
    for (const entry of targets) {
      const res = await window.lanifshell?.sftp.remove(key, join(path, entry.name), entry.dir)
      if (res?.ok) deleted++
      else failed.push({ entry, error: res?.error })
    }
    if (deleted)
      toast(
        targets.length === 1
          ? t('panel.files.deleted', { name: targets[0].name })
          : t('panel.files.deletedMany', { count: deleted })
      )
    for (const item of failed) toast(fileFailure('delete', item.entry.name, path, item.error), 'error')
    setSelected(new Set())
    setAnchor(null)
    invalidateTree()
    void list(path)
    // Actionless on purpose: the same delete against the same permissions
    // fails the same way, and a button that repeats it is theatre.
  }

  // Transfer progress is reported from the main process while a transfer runs.
  useEffect(() => {
    return bridgeOn('sftp.onProgress', window.lanifshell?.sftp?.onProgress, (p) => {
      if (p.key === key) setProgress(p)
    })
  }, [key])

  // The listing on screen when a transfer ends, which is not necessarily the
  // one that was on screen when it was queued.
  const refresh = useRef<() => void>(() => {})
  refresh.current = () => void list(path)

  const askOverwrite = (names: string[], dir: string, why: OverwriteWhy): Promise<OverwriteAnswer> =>
    new Promise((resolve) =>
      setOverwrite({
        names,
        dir,
        why,
        answer: (a) => {
          setOverwrite(null)
          resolve(a)
        }
      })
    )

  const upload = (locals: string[]): void => {
    const paths = locals.filter(Boolean)
    if (paths.length) setQueue((q) => [...q, { kind: 'upload', paths, dir: path }])
  }

  const runUpload = async ({ paths, dir }: { paths: string[]; dir: string }): Promise<void> => {
    // Checked when the upload starts rather than when it was queued: the
    // transfer ahead of it may have just put a file of the same name there.
    // A listing that failed says nothing about what is there, and reading it
    // as "nothing clashes" is how a file gets replaced without a word. Every
    // name is treated as a possible clash instead, and the dialog says why.
    const listing = await window.lanifshell?.sftp.list(key, dir)
    const unchecked = !listing?.ok
    const there = new Set(unchecked ? paths.map(baseName) : (listing.data ?? []).map((x) => x.name))
    let chosen = paths
    const clashes = paths.map(baseName).filter((n) => there.has(n))
    if (clashes.length) {
      const answer = await askOverwrite(clashes, dir, unchecked ? 'unchecked' : 'exists')
      if (answer === 'cancel') return
      if (answer === 'skip') chosen = paths.filter((p) => !there.has(baseName(p)))
      if (!chosen.length) return
    }
    const send = async (files: string[], inPlace?: string[]): Promise<SftpResult<SftpUploadSummary> | undefined> => {
      // Shown immediately: the first step event only arrives once bytes move.
      setProgress({ key, name: baseName(files[0]), transferred: 0, total: 0, index: 1, count: files.length })
      return window.lanifshell?.sftp.upload(key, files, dir, inPlace)
    }
    const res = await send(chosen)
    const sum: SftpUploadSummary = {
      uploaded: [...(res?.data?.uploaded ?? [])],
      failed: [...(res?.data?.failed ?? [])],
      cancelled: res?.data?.cancelled,
      leftover: [...(res?.data?.leftover ?? [])],
      incomplete: [...(res?.data?.incomplete ?? [])]
    }
    // Files main could not replace with a new copy go out again, in place —
    // but only once the user has been told what that risks.
    const again = sum.cancelled ? [] : (res?.data?.needsInPlace ?? [])
    const approved: string[] = []
    for (const why of ['dir', 'owner'] as const) {
      const names = again.filter((x) => x.reason === why).map((x) => x.name)
      if (names.length && (await askOverwrite(names, dir, why)) === 'overwrite') approved.push(...names)
    }
    if (approved.length) {
      const second = await send(
        chosen.filter((p) => approved.includes(baseName(p))),
        approved
      )
      sum.uploaded.push(...(second?.data?.uploaded ?? []))
      sum.failed.push(...(second?.data?.failed ?? []))
      sum.leftover?.push(...(second?.data?.leftover ?? []))
      sum.incomplete?.push(...(second?.data?.incomplete ?? []))
      sum.cancelled ||= second?.data?.cancelled
      if (!second?.ok && second?.error && !second.data) sum.failed.push({ name: approved[0], error: second.error })
    }

    const done = sum.uploaded.length
    // One toast for how it ended. A Cancel that lands while a file is being
    // swapped into place lets that swap finish (see sftpUpload), so "cancelled"
    // and "uploaded" can both be true — said as what actually happened.
    if (sum.cancelled)
      toast(
        !done
          ? t('panel.files.upload.cancelled')
          : done === chosen.length
            ? t('panel.files.upload.finishedBeforeCancel')
            : t('panel.files.upload.partlyCancelled', { done, total: chosen.length, dir }),
        'info'
      )
    else if (done) toast(t('panel.files.upload.done', { count: done, dir }), 'ok')
    for (const f of sum.failed) {
      // The summary reports basenames; the local file that produced one is
      // still in `chosen`, which is what makes a per-file retry possible.
      const local = chosen.find((x) => baseName(x) === f.name)
      toast(
        fileFailure('upload', f.name, dir, f.error),
        'error',
        local
          ? { label: t('panel.files.tryAgain'), run: () => setQueue((q) => [...q, { kind: 'upload', paths: [local], dir }]) }
          : undefined
      )
    }
    // A new copy leaves the target untouched until it is complete (see
    // sftpUpload), so what a cancel or failure can leave is a temporary copy —
    // named whenever removing one failed — or, for a file the user agreed to
    // overwrite in place, the file itself, part-written.
    reportLeftover(sum.leftover, 'server')
    if (sum.incomplete?.length)
      toast(
        sum.incomplete.length === 1
          ? t('panel.files.upload.incompleteOne', { names: sum.incomplete.join(', ') })
          : t('panel.files.upload.incompleteMany', { names: sum.incomplete.join(', ') }),
        'error'
      )
    if (!sum.cancelled && !done && !sum.failed.length && !again.length)
      toast(
        res?.error
          ? t('panel.files.upload.nothingDetail', { dir, error: res.error })
          : t('panel.files.upload.nothing', { dir }),
        'error',
        {
          label: t('panel.files.upload.chooseFiles'),
          run: () => void pickAndUpload()
        }
      )
  }

  const pickAndUpload = async (): Promise<void> => {
    const picked = await window.lanifshell?.dialog.openUpload()
    if (picked?.length) upload(picked)
  }

  /**
   * A folder, walked on the server side of the transfer.
   *
   * The remote tree is created as it goes and every file gets the same
   * temporary-name-and-swap treatment as a single upload, so a failure part-way
   * leaves the files that landed and reports the ones that did not.
   */
  const runFolder = async ({ path: localDir, dir }: { path: string; dir: string }): Promise<void> => {
    const name = baseName(localDir)
    setProgress({ key, name, transferred: 0, total: 0, index: 1, count: 1 })
    const res = await window.lanifshell?.sftp.uploadFolder(key, localDir, dir)
    if (!res) {
      toast(t('panel.files.upload.nothing', { dir }), 'error')
      return
    }
    const done = res.data?.uploaded.length ?? 0
    const failed = res.data?.failed ?? []
    if (res.data?.cancelled) toast(t('panel.files.upload.cancelled'), 'info')
    else if (res.ok) toast(t('panel.files.folderUpload.done', { name, count: done, dir }), 'ok')
    else if (res.data) {
      toast(t('panel.files.folderUpload.partly', { name, count: done, failed: failed.length }), 'error')
    } else {
      toast(res.error ?? t('panel.files.upload.nothing', { dir }), 'error')
    }
    for (const f of failed.slice(0, 3)) toast(`${f.name}: ${f.error}`, 'error')
    if (res.data?.leftover?.length) reportLeftover(res.data.leftover, 'server')
    invalidateTree()
  }

  /**
   * Save the selected files and folders into a folder the user picks.
   *
   * One picker for the whole batch, and one transfer for it — main walks any
   * folder in the list recursively (see sftpDownloadAny / localFilesDownloadAny).
   * A folder used to be refused here, which made "download folder" in the
   * context menu impossible.
   */
  const downloadMany = async (names: string[]): Promise<void> => {
    const targets = entries.filter((entry) => names.includes(entry.name))
    if (!targets.length) return
    const dir = await window.lanifshell?.dialog.pickDownloadFolder()
    if (dir)
      setQueue((q) => [
        ...q,
        { kind: 'download', remotes: targets.map((entry) => join(path, entry.name)), dir }
      ])
  }

  const runDownload = async ({ remotes, dir }: { remotes: string[]; dir: string }): Promise<void> => {
    const name = (r: string): string => r.split('/').pop() ?? r
    const first = name(remotes[0])
    setProgress({ key, name: first, transferred: 0, total: 0, index: 1, count: remotes.length, direction: 'down' })
    const res = await window.lanifshell?.sftp.download(key, remotes, dir)
    const saved = res?.data?.saved ?? []
    const failed = res?.data?.failed ?? []
    if (saved.length)
      toast(
        saved.length === 1
          ? t('panel.files.download.savedOne', { name: saved[0], dir })
          : t('panel.files.download.savedMany', { count: saved.length, dir }),
        'ok'
      )
    for (const f of failed) {
      const remote = remotes.find((r) => name(r) === f.name)
      toast(
        fileFailure('download', f.name, remote ? remote.slice(0, -f.name.length - 1) || '/' : path, f.error),
        'error',
        remote
          ? { label: t('panel.files.tryAgain'), run: () => setQueue((q) => [...q, { kind: 'download', remotes: [remote], dir }]) }
          : undefined
      )
    }
    reportLeftover(res?.data?.leftover, 'local')
    if (res?.data?.cancelled) toast(t('panel.files.download.cancelled'), 'info')
    else if (!saved.length && !failed.length)
      toast(
        res?.error
          ? t('panel.files.download.nothingDetail', { error: res.error })
          : t('panel.files.download.nothing'),
        'error'
      )
  }

  // Pressed, and not yet answered. Main returns at once even on a stalled link,
  // so this is normally a flicker — but a button that looks unpressed after a
  // click invites a second one.
  const [cancelling, setCancelling] = useState(false)
  const cancelTransfer = (): void => {
    setCancelling(true)
    void window.lanifshell?.sftp.cancel(key)
  }

  // One transfer at a time: they share the single cached SFTP channel. What
  // arrives meanwhile — a second drop, the Upload button, a Download — waits
  // here in order. It used to be dropped on the floor, with nothing said.
  useEffect(() => {
    if (running || !queue.length) return
    const [next, ...rest] = queue
    setQueue(rest)
    setRunning(next)
    void (next.kind === 'upload'
      ? runUpload(next)
      : next.kind === 'folder'
        ? runFolder(next)
        : runDownload(next)).finally(() => {
      setProgress(null)
      setCancelling(false)
      setRunning(null)
      refresh.current()
    })
    // runUpload and runDownload are rebuilt every render; the queue is what
    // decides when the next one starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue, running])

  const onDrop = (ev: React.DragEvent): void => {
    ev.preventDefault()
    setDropping(false)
    const paths = Array.from(ev.dataTransfer.files)
      .map((f) => window.lanifshell?.sftp.pathFor(f))
      .filter((p): p is string => !!p)
    if (!paths.length) return
    // A drop carries paths and nothing else; a folder has to be asked about
    // before it is handed to a transfer. Dropping one used to send it down the
    // file-only upload and fail with EISDIR, so folders appeared impossible to
    // drag in at all.
    void (async () => {
      let info: { path: string; dir: boolean }[] | undefined
      try {
        info = await window.lanifshell?.sftp.classifyLocal(paths)
      } catch {
        info = undefined
      }
      const folders = info?.filter((i) => i.dir).map((i) => i.path) ?? []
      const files = info ? info.filter((i) => !i.dir).map((i) => i.path) : paths
      if (files.length) upload(files)
      if (folders.length)
        setQueue((q) => [...q, ...folders.map((p) => ({ kind: 'folder' as const, path: p, dir: path }))])
    })()
  }

  const menu = (names: string[]): MenuEntry[] => {
    const targets = entries.filter((entry) => names.includes(entry.name))
    const at = ctx ? { x: ctx.x, y: ctx.y } : undefined
    // More than one row: only actions that make sense for a mixed selection.
    if (targets.length > 1)
      return [
        {
          label: t('panel.files.menu.downloadSelected', { count: targets.length }),
          icon: <Download size={14} />,
          onClick: () => void downloadMany(names)
        },
        {
          label: t('panel.files.menu.cutSelected', { count: targets.length }),
          icon: <Scissors size={14} />,
          onClick: () => cut(names)
        },
        {
          label: t('panel.files.menu.copySelected', { count: targets.length }),
          icon: <Copy size={14} />,
          onClick: () => copyRows(names)
        },
        { separator: true, label: '' },
        {
          label: t('panel.files.menu.deleteSelected', { count: targets.length }),
          icon: <Trash2 size={14} />,
          danger: true,
          onClick: () => void removeMany(names, at)
        }
      ]
    const e = targets[0]
    if (!e) return []
    return [
      ...(e.dir
        ? [
            {
              label: t('panel.files.menu.open'),
              icon: <Folder size={14} />,
              onClick: () => void list(join(path, e.name))
            }
          ]
        : [
            {
              label: t('panel.files.menu.openInline'),
              icon: <Edit3 size={14} />,
              onClick: () => void openFile(e)
            }
          ]),
      { label: t('panel.files.menu.rename'), icon: <Edit3 size={14} />, onClick: () => setRenaming(e.name) },
      { label: t('panel.files.menu.cut'), icon: <Scissors size={14} />, onClick: () => cut([e.name]) },
      { label: t('panel.files.menu.copy'), icon: <Copy size={14} />, onClick: () => copyRows([e.name]) },
      {
        label: e.dir ? t('panel.files.menu.downloadFolder') : t('panel.files.menu.download'),
        icon: <Download size={14} />,
        onClick: () => void downloadMany([e.name])
      },
      { separator: true, label: '' },
      {
        label: t('common.delete'),
        icon: <Trash2 size={14} />,
        danger: true,
        onClick: () => void removeMany([e.name], at)
      }
    ]
  }

  // Breadcrumbs for both path shapes: `/opt/app` and `C:/Users/Administrator`.
  const pathNorm = normPath(path)
  const drive = /^([A-Za-z]:)\//.exec(pathNorm)
  const parts = drive
    ? pathNorm.slice(drive[0].length).split('/').filter(Boolean)
    : pathNorm.split('/').filter(Boolean)
  const crumbPath = (count: number): string =>
    drive ? `${drive[1]}/${parts.slice(0, count).join('/')}` : `/${parts.slice(0, count).join('/')}`
  // What the up button in the path bar walks to. `..` used to be a row in the
  // table; a control that only ever goes one place belongs with the address it
  // changes, and the row cost every listing a line that matched no filter.
  const parent = parentPath(pathNorm)

  /**
   * The rows, with the disk analysis folded in.
   *
   * One list, not two. The analysis used to replace the listing with a tree of
   * its own, so turning it on swapped the columns, the rows, the selection and
   * the context menu for a different set — and the only way to read a name was
   * to read it twice, once in each view. Here the browser's own rows gain the
   * measured size, the share bar and the counts; nothing else moves.
   */
  const measured = useMemo(() => {
    if (!analyzing) return null
    const byName = new Map(disk.rows.map((r) => [r.name, r] as const))
    return byName
  }, [analyzing, disk.rows])

  type Row = SftpEntry & { du?: DiskRow }
  const withDisk = (list: SftpEntry[]): Row[] =>
    measured ? list.map((e) => ({ ...e, du: measured.get(e.name) } as Row)) : list

  const visible: Row[] = withDisk(
    entries.filter((e) => e.name.toLowerCase().includes(query.toLowerCase()))
  )
  /** The bytes this row holds: measured for a folder, already known for a
   *  file. A folder's own stat size is the directory entry, not its contents,
   *  which is why it has to be walked. */
  const diskSize = (e: SftpEntry & { du?: DiskRow }): number | null => {
    const measured = e.du?.size
    if (measured != null) return measured
    return e.dir ? null : e.size
  }
  /** Still being measured, as opposed to having nothing to measure. */
  const isPending = (e: Row): boolean => !!e.dir && e.du?.size == null && !e.du?.measureError && !isExcluded(e)
  // The share is this row's bytes over the whole folder, not over the rows the
  // filter happens to leave: typing a query narrows what is listed, and a
  // percentage that moved with it would stop being about the folder at all.
  const folderTotal = (() => {
    if (!analyzing) return 0
    // Every child in this folder counts, excluded or not: excluding a path
    // stops future walks of it, it does not make the bytes already on disk
    // vanish. Files are the listing's own sizes, folders the measured ones.
    let total = 0
    for (const e of measured ? withDisk(entries) : entries) total += diskSize(e) ?? 0
    return total
  })()
  /** A row the analysis was told to skip: it stays listed (so the choice can be
   *  undone from the same place) but is never sized. */
  const isExcluded = (e: Row): boolean =>
    !!e.du && excluded.has(e.du.path)

  /** Compare on a measured value; unmeasured rows sort after measured ones in
   *  both directions, the same rule the listing uses for missing fields. */
  const byMetric = (
    a: SftpEntry & { du?: DiskRow },
    b: SftpEntry & { du?: DiskRow },
    pick: (e: SftpEntry & { du?: DiskRow }) => number | null
  ): number => {
    const av = pick(a)
    const bv = pick(b)
    if (av === null && bv === null) return a.name.localeCompare(b.name)
    if (av === null) return 1
    if (bv === null) return -1
    return av - bv || a.name.localeCompare(b.name)
  }
  const compareRow = (a: Row, b: Row, key: ColumnId): number => {
    switch (key) {
      case 'share':
        return byMetric(a, b, (e) => (e.du?.size == null ? null : e.du.size))
      case 'files':
        return byMetric(a, b, (e) => (e.du ? e.du.files : null))
      case 'folders':
        return byMetric(a, b, (e) => (e.du ? e.du.folders : null))
      case 'size':
        // The listing's own stat size is meaningless for a directory, so while
        // the analysis is on this column orders by what `du` measured.
        if (analyzing && (a.du || b.du)) return byMetric(a, b, diskSize)
        return compareEntries(a, b, key)
      default:
        return compareEntries(a, b, key)
    }
  }

  // Folders stay above files whatever the sort key is; the key orders the
  // folders among themselves and the files among themselves. Unmeasured rows
  // keep their place at the end rather than being interleaved with numbers
  // that are still arriving — the list stops reshuffling under the cursor.
  // Under the disk analysis the default order is by measured size, largest
  // first, with every row — folder or file — in one list, because the question
  // the analysis answers is "what is taking the space". Unmeasured folders
  // stay at the end while their numbers are still arriving, so rows do not
  // reshuffle under the cursor; the folders-above-files rule of the plain
  // browser is kept for every other sort key.
  const byDiskSize = (a: Row, b: Row): number => {
    const av = diskSize(a)
    const bv = diskSize(b)
    if (av === null && bv === null) return a.name.localeCompare(b.name)
    if (av === null) return 1
    if (bv === null) return -1
    const diff = av - bv
    return (sort?.dir === 'asc' ? diff : -diff) || a.name.localeCompare(b.name)
  }
  const ordered: Row[] = sort
    ? [...visible].sort((a, b) => {
        if (analyzing && (sort.key === 'share' || sort.key === 'size')) return byDiskSize(a, b)
        if (a.dir !== b.dir) return a.dir ? -1 : 1
        return compareRow(a, b, sort.key) * (sort.dir === 'asc' ? 1 : -1)
      })
    : visible

  const columnClass = (id: ColumnId): string | undefined =>
    id === 'name'
      ? 'col-name'
      : id === 'target'
        ? 'mono faint col-target'
        : id === 'perms'
          ? 'mono faint'
          : 'faint'

  const renderCell = (id: ColumnId, e: Row): React.ReactNode => {
    switch (id) {
      // The analysis column: a measured bar plus the number the browser's own
      // size column cannot give, because a directory's stat size is a lie.
      case 'share': {
        const size = diskSize(e)
        const pct = size !== null && folderTotal > 0 ? (size / folderTotal) * 100 : null
        if (size === null)
          // An excluded path is never measured, so it must not spin forever; a
          // row that failed says why on hover.
          return isExcluded(e) ? (
            <span className="faint" title={t('panel.disk.excludedRow')}>
              —
            </span>
          ) : e.du?.measureError ? (
            <span className="faint" title={e.du.measureError}>
              —
            </span>
          ) : isPending(e) ? (
            // Still in the queue, including a row the listing has and the
            // analysis has not reached yet.
            <Loader2 size={11} className="spin faint" aria-label={t('panel.disk.loading')} />
          ) : (
            '—'
          )
        return (
          <span className="disk-share" title={t('panel.disk.col.share')}>
            <span className="disk-share-track">
              <span style={{ width: `${Math.min(100, pct ?? 0)}%` }} />
            </span>
            <span className="disk-share-pct">{pct === null ? '—' : `${pct.toFixed(1)}%`}</span>
          </span>
        )
      }
      case 'files':
        return e.du ? (e.du.files ?? '—') : '—'
      case 'folders':
        return e.du ? (e.du.folders ?? '—') : '—'
      case 'name':
        return renaming === e.name ? (
          <input
            className="input"
            autoFocus
            style={{ height: 26 }}
            defaultValue={e.name}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter') void doRename(e, (ev.target as HTMLInputElement).value)
              if (ev.key === 'Escape') setRenaming(null)
            }}
            onBlur={(ev) => void doRename(e, ev.target.value)}
          />
        ) : (
          <span className="row" style={{ gap: 8, minWidth: 0 }}>
            <FileTypeIcon name={e.name} dir={e.dir} link={e.link} />
            <span className="sftp-name-text" title={e.name}>
              {e.name}
            </span>
          </span>
        )
      case 'size':
        // While the analysis is on, a folder's size is the measured one: `du`
        // walks it, whereas the listing only ever had the directory inode.
        return diskSize(e) === null ? (e.dir ? '—' : bytes(e.size)) : bytes(diskSize(e) as number)
      // One column, not two: "root/root" reads as the owner and its group at
      // a glance, and halves the width the pair takes.
      case 'ownerGroup':
        return `${e.owner || '—'}/${e.group || '—'}`
      case 'modified':
        return dateTime(e.du?.mtime ?? e.mtime)
      case 'created':
        return dateTime(e.ctime)
      case 'perms':
        return e.perms
      case 'type':
        return e.dir
          ? t('panel.files.type.folder')
          : e.link
            ? t('panel.files.type.link')
            : t('panel.files.type.file')
      case 'links':
        return e.nlink ?? '—'
      case 'uid':
        return e.uid ?? '—'
      case 'gid':
        return e.gid ?? '—'
      case 'accessed':
        return dateTime(e.atime)
      case 'target':
        return e.target || '—'
    }
  }

  // Single click selects; Ctrl/Cmd toggles; Shift extends from the last click.
  // The range is over the VISIBLE rows, which is what the user sees.
  const selectRow = (entry: SftpEntry, ev: React.MouseEvent): void => {
    if (ev.shiftKey && anchor) {
      const names = ordered.map((e) => e.name)
      const from = names.indexOf(anchor)
      const to = names.indexOf(entry.name)
      if (from >= 0 && to >= 0) {
        setSelected(new Set(names.slice(Math.min(from, to), Math.max(from, to) + 1)))
        return
      }
    }
    if (ev.ctrlKey || ev.metaKey) {
      setSelected((prev) => {
        const next = new Set(prev)
        if (next.has(entry.name)) next.delete(entry.name)
        else next.add(entry.name)
        return next
      })
      setAnchor(entry.name)
      return
    }
    setSelected(new Set([entry.name]))
    setAnchor(entry.name)
  }

  // The analysis's own menu: the row's panel actions, plus the one choice the
  // analysis adds to it — skip this path, or put it back.
  const diskMenu = (names: string[]): MenuEntry[] => {
    const base = menu(names)
    const targets = entries.filter((entry) => names.includes(entry.name))
    if (targets.length !== 1) return base
    const target = targets[0]
    const abs = join(path, target.name)
    const skip = excluded.has(abs)
    return [
      ...base,
      { separator: true, label: '' },
      {
        label: skip ? t('panel.disk.includeRow') : t('panel.disk.excludeRow'),
        icon: skip ? <RefreshCw size={14} /> : <EyeOff size={14} />,
        onClick: () => {
          // Adding goes to this server's list: the global one is for paths that
          // are never worth walking anywhere, and that is a decision the
          // exclusions dialog asks for explicitly. Removing clears both.
          if (skip) {
            if (serverExcluded.has(abs)) {
              const next = new Set(serverExcluded)
              next.delete(abs)
              setServerExcluded(next)
              saveList(serverExclusionsKey(serverKey), next)
            }
            if (globalExcluded.has(abs)) {
              const next = new Set(globalExcluded)
              next.delete(abs)
              setGlobalExcluded(next)
              saveList(GLOBAL_EXCLUSIONS_KEY, next)
            }
            return
          }
          const next = new Set(serverExcluded)
          next.add(abs)
          setServerExcluded(next)
          saveList(serverExclusionsKey(serverKey), next)
        }
      }
    ]
  }

  // Right-click acts on the whole selection when it lands inside it, and on
  // the clicked row alone otherwise — the behaviour of every file manager.
  const openContextMenu = (entry: SftpEntry, ev: React.MouseEvent): void => {
    ev.preventDefault()
    // The listing itself has a blank-area menu (Refresh). A row's menu must not
    // also open the one underneath it.
    ev.stopPropagation()
    const names = selected.has(entry.name) ? [...selected] : [entry.name]
    if (!selected.has(entry.name)) {
      setSelected(new Set([entry.name]))
      setAnchor(entry.name)
    }
    setCtx({ x: ev.clientX, y: ev.clientY, entry, names })
  }

  const addExclusion = (): void => {
    const path = exclusionDraft.trim()
    if (!isAbsolutePath(path)) {
      setExclusionError(t('panel.disk.exclusionInvalid'))
      return
    }
    const list = exclusionScope === 'global' ? globalExcluded : serverExcluded
    if (list.has(path)) {
      setExclusionError(t('panel.disk.exclusionDuplicate'))
      return
    }
    const next = new Set(list)
    next.add(path)
    if (exclusionScope === 'global') {
      setGlobalExcluded(next)
      saveList(GLOBAL_EXCLUSIONS_KEY, next)
    } else {
      setServerExcluded(next)
      saveList(serverExclusionsKey(serverKey), next)
    }
    setExclusionDraft('')
    setExclusionError(null)
  }

  const removeExclusion = (scope: 'global' | 'server', path: string): void => {
    const next = new Set(scope === 'global' ? globalExcluded : serverExcluded)
    next.delete(path)
    if (scope === 'global') {
      setGlobalExcluded(next)
      saveList(GLOBAL_EXCLUSIONS_KEY, next)
    } else {
      setServerExcluded(next)
      saveList(serverExclusionsKey(serverKey), next)
    }
  }

  // One level of the tree. Only folders are cached (loadTree filters), so a
  // branch is always a list of directories.
  const renderBranch = (dir: string, depth: number): React.JSX.Element[] =>
    (treeDirs[dir] ?? []).map((e) => {
      const p = joinPath(dir, e.name)
      const open = treeOpen.has(p)
      const active = samePath(p, path, treeCase)
      const select = (): void => {
        setTreeOpen((prev) => new Set(prev).add(p))
        void list(p)
      }
      return (
        <div key={p}>
          <div
            className={clsx('sftp-tree-row', active && 'active')}
            style={{ paddingLeft: 6 + depth * 12 }}
            title={p}
            role="button"
            tabIndex={0}
            onClick={select}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault()
                select()
              }
            }}
          >
            <button
              className="sftp-tree-chev"
              aria-label={t('panel.files.treeToggle')}
              onClick={(ev) => {
                ev.stopPropagation()
                toggleTree(p)
              }}
            >
              <ChevronRight
                size={12}
                style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform 120ms ease' }}
              />
            </button>
            <Folder size={13} style={{ color: 'var(--warn)', flex: 'none' }} />
            <span className="sftp-tree-name">{e.name}</span>
          </div>
          {open && renderBranch(p, depth + 1)}
          {open && treeLoading.has(p) && (
            <div className="sftp-tree-note" style={{ paddingLeft: 6 + (depth + 1) * 12 }}>
              {t('panel.files.treeLoading')}
            </div>
          )}
        </div>
      )
    })

  // Not dialled yet. A dormant tab says so and points at the terminal above;
  // a background tab is not visible, so its content does not matter, but the
  // same card is what it shows if a screenshot or a test looks at it.
  if (waiting) {
    return (
      <div className="content" style={{ paddingTop: 0 }}>
        <EmptyState
          compact
          title={t('panel.files.waitingTitle')}
          message={t('panel.files.terminalNotConnected')}
        />
      </div>
    )
  }

  return (
    <div
      className="content"
      style={{
        paddingTop: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        outline: dropping ? '2px dashed var(--accent)' : undefined,
        outlineOffset: -4
      }}
      onDragOver={(ev) => {
        // Without this the window would try to navigate to the dropped file.
        ev.preventDefault()
        setDropping(true)
      }}
      onDragLeave={(ev) => {
        if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={onDrop}
    >
      <div className="sftp-workspace">
        <div className="sftp-tree-pane" style={{ width: treeWidth }}>
          <aside
            className="sftp-tree"
            aria-label={t('panel.files.tree')}
          >
            <div
              className={clsx('sftp-tree-row', samePath(treeRoot, path, treeCase) && 'active')}
              style={{ paddingLeft: 6 }}
              title={treeRoot}
              role="button"
              tabIndex={0}
              onClick={() => {
                setTreeOpen((prev) => new Set(prev).add(treeRoot))
                void list(treeRoot)
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault()
                  setTreeOpen((prev) => new Set(prev).add(treeRoot))
                  void list(treeRoot)
                }
              }}
            >
              <button
                className="sftp-tree-chev"
                aria-label={t('panel.files.treeToggle')}
                onClick={(ev) => {
                  ev.stopPropagation()
                  toggleTree(treeRoot)
                }}
              >
                <ChevronRight
                  size={12}
                  style={{
                    transform: treeOpen.has(treeRoot) ? 'rotate(90deg)' : undefined,
                    transition: 'transform 120ms ease'
                  }}
                />
              </button>
              <span className="sftp-tree-name">{rootLabel(treeRoot)}</span>
            </div>
            {treeOpen.has(treeRoot) && renderBranch(treeRoot, 1)}
            {treeOpen.has(treeRoot) && treeLoading.has(treeRoot) && (
              <div className="sftp-tree-note">{t('panel.files.treeLoading')}</div>
            )}
          </aside>
        </div>
        <div
          className="sftp-tree-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('panel.files.treeResize')}
          title={t('panel.pane.dragResize')}
          onMouseDown={onTreeHandleDown}
          onDoubleClick={() => setTreeWidth(210)}
        />
        <div className="sftp-pane">
          <div className="sftp-toolbar">
            {parent !== null && (
              <button
                className="icon-btn"
                title={t('panel.files.parentDir')}
                aria-label={t('panel.files.parentDir')}
                onClick={() => void list(parent as string)}
              >
                <ArrowLeft size={15} />
              </button>
            )}

            {/* Click the trail to type a path.
              Crumbs are for walking a tree you are exploring; an administrator who
              already knows they want /etc/postgresql should not have to walk there.
              Editing turns the same strip into a field, which is where everyone looks
              for it — the address bar of a browser, the path bar of a file manager. */}
            {editingPath === null ? (
              <div
                className="row"
                style={{ gap: 2, flex: 1, overflow: 'hidden', cursor: 'text' }}
                title={t('panel.files.typePath')}
                onClick={() => setEditingPath(path)}
              >
                {parts.map((p, i) => (
                  <span key={i} className="row" style={{ gap: 2 }}>
                    <ChevronRight size={13} className="faint" />
                    <button
                      className="btn ghost sm"
                      onClick={(ev) => {
                        ev.stopPropagation()
                        void list(crumbPath(i + 1))
                      }}
                    >
                      {p}
                    </button>
                  </span>
                ))}
                {parts.length === 0 && <span className="faint mono">{pathNorm === '/' ? '/' : pathNorm}</span>}
              </div>
            ) : (
              <input
                className="input mono sftp-path-field"
                autoFocus
                aria-label={t('panel.files.pathLabel')}
                value={editingPath}
                // Typing a path is nearly always replacing the whole of it: the
                // click that opened this came from a strip, not from a place in
                // the text, and a caret parked at the end means "backspace the
                // folder you just escaped" for anyone who starts typing. Select it
                // all so the first keystroke — or Delete — clears the field.
                onFocus={(ev) => ev.currentTarget.select()}
                onChange={(ev) => setEditingPath(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter') {
                    const target = editingPath.trim()
                    setEditingPath(null)
                    // A path that does not exist reports itself through the usual
                    // failure banner rather than being validated here, so the
                    // message says what the server said.
                    if (target !== '') {
                      const absolute = /^[A-Za-z]:[\\/]/.test(target) || target.startsWith('/')
                      void list(absolute ? normPath(target) : `/${target}`)
                    }
                  }
                  if (ev.key === 'Escape') setEditingPath(null)
                }}
                onBlur={() => setEditingPath(null)}
              />
            )}
            <div className="sftp-filter">
              <Search size={13} className="faint" />
              <input
                className="input"
                placeholder={t('panel.files.filter')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            {/* Follow the terminal.
                Three visual states, not two. `active` means a directory is
                actually arriving; a link that is on but has heard nothing is lit
                no differently from one that is off, because a control that looks
                on and does nothing is the defect this path exists to fix.

                Not `disabled` when following is impossible: a disabled button
                swallows the click and the explanation with it. `aria-disabled`
                plus the muted styling says the same thing to a screen reader and
                to the eye, and the click still lands — on the reason, and on the
                one setting that fixes it. */}
            <button
              className={clsx('icon-btn', following && 'active')}
              style={follow.can ? undefined : { opacity: 0.45 }}
              aria-disabled={!follow.can}
              aria-label={t('panel.files.follow.label')}
              aria-pressed={follow.can ? linked : undefined}
              title={
                !follow.can
                  ? follow.why
                  : !linked
                    ? canAsk && !termCwd
                      ? t('panel.files.follow.linkAndAsk')
                      : t('panel.files.follow.link')
                    : termCwd
                      ? t('panel.files.follow.following', { cwd: termCwd })
                      : canAsk
                        ? t('panel.files.follow.ask')
                        : t('panel.files.follow.unlink', { why: follow.why })
              }
              onClick={() => {
                // A reason on a tooltip is a reason nobody on a keyboard ever
                // reads, and nobody reads one before clicking anyway. Say it when
                // they ask for the thing it prevents.
                if (!follow.can) return toast(follow.why, 'error', follow.fix)
                const asking = canAsk && !termCwd
                // Linked to a shell that has not been asked (focus moved, or the
                // terminal reconnected): the click asks rather than unlinking.
                if (linked && !asking) return setLinked(false)
                setLinked(true)
                // The other direction is off: the two would move each other in
                // a loop. See `folderLinked`.
                setFolderLinked(false)
                if (asking) {
                  ask()
                  toast(t('panel.files.follow.asked'), 'info')
                } else if (follow.why) toast(follow.why, 'error', follow.fix)
              }}
            >
              <Link2 size={15} />
            </button>
            {/* The other direction: this pane moves the terminal. Mutually
                exclusive with the link above — one follows, the other leads.

                Same not-`disabled` rule as the link button: an impossible
                action says why when clicked instead of swallowing the click. */}
            <button
              className={clsx('icon-btn', folderFollowing && 'active')}
              style={followFolder.can ? undefined : { opacity: 0.45 }}
              aria-disabled={!followFolder.can}
              aria-label={t('panel.files.followFolder.label')}
              aria-pressed={followFolder.can ? folderLinked : undefined}
              title={
                !followFolder.can
                  ? followFolder.why
                  : atPrompt === false
                    ? t('panel.files.followFolder.busy')
                    : folderLinked
                      ? t('panel.files.followFolder.on', { path })
                      : t('panel.files.followFolder.off')
              }
              onClick={() => {
                if (!followFolder.can) return toast(followFolder.why, 'error', followFolder.fix)
                if (folderLinked) return setFolderLinked(false)
                setFolderLinked(true)
                // Leading instead of following: the link must be off, or the
                // terminal's own cwd would drag this pane back on its next
                // prompt.
                setLinked(false)
                // A busy shell is not written to; the toast says the click was
                // taken and will land once the prompt is back.
                if (atPrompt === false) toast(t('panel.files.followFolder.busy'), 'info')
              }}
            >
              <FolderInput size={15} />
            </button>
            {/* Disk analysis for this folder. Off is the plain browser; on adds a
                share column to the same listing, measured on the host. Icon only,
                because the toolbar row is already full. */}
            <button
              className={clsx('icon-btn', analyzing && 'active')}
              aria-pressed={analyzing}
              aria-haspopup="dialog"
              aria-label={t('panel.files.analyzeDisk')}
              title={
                analyzing && disk.pending > 0
                  ? t('panel.disk.progress', { done: Math.max(0, disk.total - disk.pending), total: disk.total })
                  : t('panel.files.analyzeDiskHint')
              }
              onClick={() => setAnalyzing((v) => !v)}
              onContextMenu={(ev) => {
                ev.preventDefault()
                setExclusionError(null)
                setExclusionsOpen(true)
              }}
            >
              <HardDrive size={15} />
            </button>
            {/* Column picker. The checks decide what is shown; the headers
                themselves are the drag handles for order. */}
            <div className="sftp-col-wrap" ref={colPickerRef}>
              <button
                ref={colButtonRef}
                className={clsx('icon-btn', colPicker && 'active')}
                title={t('panel.files.columns')}
                aria-label={t('panel.files.columns')}
                aria-expanded={!!colPicker}
                onClick={toggleColumnPicker}
              >
                <TableProperties size={15} />
              </button>
              {colPicker && (
                <div
                  className="sftp-col-popover"
                  role="dialog"
                  aria-label={t('panel.files.columns')}
                  style={{
                    position: 'fixed',
                    left: colPicker.left,
                    top: colPicker.top,
                    maxHeight: Math.max(120, window.innerHeight - colPicker.top - 12),
                    overflowY: 'auto'
                  }}
                >
                  <div className="sftp-col-title">{t('panel.files.columns')}</div>
                  {COLUMN_DEFS.map((column) => {
                    // The analysis columns are not a choice here: they appear with
                    // the analyse button and leave with it. Listing them as
                    // checked and greyed says why, rather than hiding them and
                    // leaving the columns unexplained.
                    const analysis = ANALYSIS_COLUMNS.has(column.id)
                    return (
                      <label
                        key={column.id}
                        className={clsx('sftp-col-option', analysis && 'locked')}
                      >
                        <input
                          type="checkbox"
                          checked={columns.visible.has(column.id)}
                          disabled={column.id === 'name' || analysis}
                          onChange={() => toggleColumn(column.id)}
                        />
                        <span>{t(column.label)}</span>
                        {analysis && (
                          <span className="faint sftp-col-tag">{t('panel.disk.autoColumn')}</span>
                        )}
                      </label>
                    )
                  })}
                  <div className="sftp-col-hint">{t('panel.files.columnsHint')}</div>
                </div>
              )}
            </div>
          </div>
          {progress && (
            <div className="row" style={{ marginBottom: queue.length ? 4 : 12, gap: 10 }}>
              {progress.direction === 'down' ? (
                <Download size={14} className="faint" aria-label={t('panel.files.downloading')} />
              ) : (
                <Upload size={14} className="faint" aria-label={t('panel.files.uploading')} />
              )}
              <span className="faint" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                {progress.name}
                {progress.count > 1 ? ` · ${progress.index}/${progress.count}` : ''}
                {progress.total ? ` · ${bytes(progress.transferred)} / ${bytes(progress.total)}` : ''}
              </span>
              <div className="bar" style={{ flex: 1 }}>
                <span
                  style={{
                    width: `${progress.total ? Math.round((progress.transferred / progress.total) * 100) : 0}%`
                  }}
                />
              </div>
              <button className="btn ghost sm" disabled={cancelling} onClick={cancelTransfer}>
                {cancelling ? t('panel.files.cancelling') : t('common.cancel')}
              </button>
            </div>
          )}

          {queue.length > 0 && (
            <div className="row faint" style={{ marginBottom: 12, gap: 10, fontSize: 'var(--fs-caption)' }} data-testid="transfer-queue">
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {t('panel.files.queued', { count: queue.length, names: queueNames(queue) })}
              </span>
              <button className="btn ghost sm" onClick={() => setQueue([])}>
                {t('panel.files.clearQueue')}
              </button>
            </div>
          )}

            <div
              // The analysis tightens the columns because it adds one more to the
              // same width; the class is what the stylesheet keys that on.
              className={clsx('sftp-list', analyzing && 'analyzing')}
              ref={listRef}
              onContextMenu={(ev) => {
                // Rows call stopPropagation, so anything that reaches here is the
                // blank part of the listing (or its header): offer a re-read.
                ev.preventDefault()
                setBlankCtx({ x: ev.clientX, y: ev.clientY })
              }}
            >

          {loading && (
                <div className="empty" style={{ height: 200 }}>
                  <Loader2 size={22} className="spin" />
                  <p>{t('panel.files.loadingPath', { path })}</p>
                </div>
              )}

              {error && !loading && (
                <div className="empty" style={{ height: 220 }}>
                  <div className="empty-icon" style={{ color: 'var(--danger)' }}>
                    <AlertTriangle size={22} />
                  </div>
                  <h3>{error.message}</h3>
                  {error.detail && error.detail !== error.message && (
                    <p className="mono selectable" style={{ fontSize: 11 }}>
                      {error.detail}
                    </p>
                  )}
                  <div className="row" style={{ gap: 8 }}>
                    {error.fix && (
                      <button className="btn primary" onClick={error.fix.run}>
                        {error.fix.label}
                      </button>
                    )}
                    <button className="btn" onClick={error.retry.run}>
                      <RefreshCw size={14} /> {error.retry.label}
                    </button>
                  </div>
                </div>
              )}

              {!loading && !error && (
                <table className="table sftp-table" style={{ width: tableWidth }}>
                  <colgroup>
                    {shownCols.map((id) => (
                      <col key={id} style={{ width: columnWidth(id) }} />
                    ))}
                  </colgroup>
                  <thead>
                    <tr>
                      {shownCols.map((id) => (
                        <th
                          key={id}
                          className={clsx(id === 'name' && 'col-name', draggingCol === id && 'dragging')}
                          draggable
                          aria-sort={
                            sort?.key === id ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'
                          }
                          title={t('panel.files.columnDrag')}
                          onClick={() => {
                            if (sortDrag.current) {
                              sortDrag.current = false
                              return
                            }
                            toggleSort(id)
                          }}
                          onDragStart={(ev) => {
                            sortDrag.current = true
                            ev.dataTransfer.effectAllowed = 'move'
                            ev.dataTransfer.setData('text/plain', id)
                            setDraggingCol(id)
                          }}
                          onDragOver={(ev) => {
                            ev.preventDefault()
                            ev.dataTransfer.dropEffect = 'move'
                          }}
                          onDrop={(ev) => {
                            ev.preventDefault()
                            const from = (ev.dataTransfer.getData('text/plain') || draggingCol) as ColumnId
                            if (from) moveColumn(from, id)
                            setDraggingCol(null)
                          }}
                          onDragEnd={() => {
                            setDraggingCol(null)
                            window.setTimeout(() => {
                              sortDrag.current = false
                            }, 50)
                          }}
                        >
                          <span className="sftp-col-label">
                            {t((COLUMN_HEADER.get(id) ?? COLUMN_LABEL.get(id) ?? id) as MessageKey)}
                            {sort?.key === id &&
                              (sort.dir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
                            {/* What the analysis found, on the column it is
                                about: the total the shares divide, or how far
                                the walk has got. A strip of its own above the
                                table added a row that pushed the listing down
                                every time the button was pressed. */}
                            {id === 'share' && analyzing && (
                              <button
                                className={clsx('disk-head-note', disk.error && 'error')}
                                title={
                                  disk.error
                                    ? t('panel.disk.error', { error: disk.error })
                                    : disk.pending > 0
                                      ? t('panel.disk.progress', {
                                          done: Math.max(0, disk.total - disk.pending),
                                          total: disk.total
                                        })
                                      : t('panel.disk.rescan')
                                }
                                onClick={(ev) => {
                                  ev.stopPropagation()
                                  disk.rescan()
                                }}
                                onMouseDown={(ev) => ev.stopPropagation()}
                              >
                                {disk.error ? (
                                  <AlertTriangle size={11} />
                                ) : disk.pending > 0 ? (
                                  <Loader2 size={11} className="spin" />
                                ) : null}
                                {disk.error
                                  ? '!'
                                  : disk.pending > 0
                                    ? `${disk.total - disk.pending}/${disk.total}`
                                    : bytes(folderTotal)}
                              </button>
                            )}
                          </span>
                          <span
                            className="sftp-col-resize"
                            aria-hidden="true"
                            onClick={(ev) => ev.stopPropagation()}
                            onMouseDown={(ev) => {
                              ev.preventDefault()
                              ev.stopPropagation()
                              const startX = ev.clientX
                              const startWidth = (ev.currentTarget.parentElement as HTMLElement)
                                .getBoundingClientRect().width
                              const move = (e: MouseEvent): void =>
                                setColumnWidth(id, startWidth + e.clientX - startX)
                              const up = (): void => {
                                document.removeEventListener('mousemove', move)
                                document.removeEventListener('mouseup', up)
                                persistColumnWidths()
                              }
                              document.addEventListener('mousemove', move)
                              document.addEventListener('mouseup', up)
                            }}
                          />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {ordered.slice(0, shownLimit).map((e) => (
                      <tr
                        key={e.name}
                        className={clsx(
                          selected.has(e.name) && 'selected',
                          // A cut row reads as "about to leave": the same
                          // dimming every file manager uses, so navigating to
                          // the target does not lose track of what was taken.
                          // A copied row stays as it was — nothing about it is
                          // going anywhere.
                          clipboard?.mode === 'move' &&
                            clipboard.key === key &&
                            samePath(clipboard.dir, path, treeCase) &&
                            clipboard.entries.some((c) => c.name === e.name) &&
                            'cut',
                          analyzing && isExcluded(e) && 'excluded'
                        )}
                        style={{ cursor: 'pointer' }}
                        aria-selected={selected.has(e.name)}
                        onClick={(ev) => selectRow(e, ev)}
                        onDoubleClick={() => open(e)}
                        onContextMenu={(ev) => openContextMenu(e, ev)}
                      >
                        {shownCols.map((id) => (
                          <td key={id} className={columnClass(id)}>
                            {renderCell(id, e)}
                          </td>
                        ))}
                      </tr>
                    ))}
                    {ordered.length > shownLimit && (
                      <tr>
                        <td colSpan={shownCols.length} style={{ padding: 8, textAlign: 'center' }}>
                          <button
                            className="btn sm"
                            onClick={() => setShownLimit((n) => n + PAGE_ROWS)}
                          >
                            {t('panel.files.showMore', { count: ordered.length - shownLimit })}
                          </button>
                        </td>
                      </tr>
                    )}
                    {visible.length === 0 && (
                      <tr>
                        {/* Inside a table cell, so the compact variant: same three
                            parts as every other empty state, no glyph tile. It also
                            now distinguishes a directory with nothing in it from a
                            filter that matched nothing, which read identically. */}
                        <td colSpan={shownCols.length} style={{ padding: 0 }}>
                          <EmptyState
                            compact
                            title={query ? t('panel.files.noMatchTitle') : t('panel.files.emptyTitle')}
                            message={
                              query
                                ? t('panel.files.noMatchMessage', { query })
                                : t('panel.files.emptyMessage')
                            }
                          />
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
            </div>
        </div>
      </div>


      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          entries={analyzing ? diskMenu(ctx.names) : menu(ctx.names)}
          onClose={() => setCtx(null)}
        />
      )}

      {blankCtx && (
        <ContextMenu
          x={blankCtx.x}
          y={blankCtx.y}
          onClose={() => setBlankCtx(null)}
          entries={[
            // Paste sits first because the blank area is where a cut is put
            // back: selecting Cut left the target folder one navigation away,
            // and this menu was the only thing here.
            ...(clipboard
              ? [
                  {
                    label: t('panel.files.menu.paste'),
                    icon: <ClipboardPaste size={14} />,
                    detail:
                      clipboard.mode === 'move'
                        ? t('panel.files.menu.pasteDetail', {
                            count: clipboard.entries.length,
                            dir: clipboard.dir
                          })
                        : t('panel.files.menu.pasteCopyDetail', {
                            count: clipboard.entries.length,
                            dir: clipboard.dir
                          }),
                    // Another server (or the local pane) cannot rename a path
                    // that is not on it; the entry still says what is held, so
                    // the reason is not "why is there no Paste".
                    disabled: clipboard.key !== key,
                    onClick: () => void paste()
                  },
                  { separator: true, label: '' }
                ]
              : []),
            {
              label: t('panel.files.menu.newFolder'),
              icon: <FolderPlus size={14} />,
              onClick: () => {
                setBlankCtx(null)
                void newFolder()
              }
            },
            { separator: true, label: '' },
            {
              label: t('common.refresh'),
              icon: <RefreshCw size={14} />,
              onClick: () => {
                setBlankCtx(null)
                void list(path)
              }
            }
          ]}
        />
      )}

      {exclusionsOpen && (
        <Modal
          title={t('panel.disk.exclusionsTitle')}
          subtitle={t('panel.disk.exclusionsSubtitle')}
          onClose={() => setExclusionsOpen(false)}
          cancelLabel={t('common.close')}
        >
          <div className="disk-excl">
            <div className="segment">
              {(['global', 'server'] as const).map((scope) => (
                <button
                  key={scope}
                  className={clsx('seg-btn', exclusionScope === scope && 'active')}
                  onClick={() => {
                    setExclusionScope(scope)
                    setExclusionError(null)
                  }}
                >
                  {scope === 'global' ? t('panel.disk.scopeGlobal') : t('panel.disk.scopeServer')}
                  <span className="count">
                    {scope === 'global' ? globalExcluded.size : serverExcluded.size}
                  </span>
                </button>
              ))}
            </div>

            <div className="row" style={{ gap: 6 }}>
              <input
                className="input mono"
                value={exclusionDraft}
                placeholder={t('panel.disk.exclusionPlaceholder')}
                spellCheck={false}
                onChange={(e) => {
                  setExclusionDraft(e.target.value)
                  setExclusionError(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') addExclusion()
                }}
              />
              <button className="btn sm primary" onClick={addExclusion}>
                <Plus size={13} /> {t('panel.disk.addExclusion')}
              </button>
            </div>
            {exclusionError && <span className="rp-small danger-text">{exclusionError}</span>}

            <div className="disk-excl-list">
              {[...(exclusionScope === 'global' ? globalExcluded : serverExcluded)]
                .sort()
                .map((p) => (
                  <div className="disk-excl-row" key={p}>
                    <span className="mono ellipsis" title={p}>
                      {p}
                    </span>
                    <button
                      className="icon-btn xs"
                      title={t('panel.disk.removeExclusion')}
                      onClick={() => removeExclusion(exclusionScope, p)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              {(exclusionScope === 'global' ? globalExcluded : serverExcluded).size === 0 && (
                <span className="faint rp-small">{t('panel.disk.exclusionsEmpty')}</span>
              )}
            </div>

            <span className="faint rp-small">{t('panel.disk.exclusionsHint')}</span>
          </div>
        </Modal>
      )}

      {deleteAsk &&
        (() => {
          const many = deleteAsk.targets.length > 1
          const width = 360
          const height = Math.min(300, 150 + deleteAsk.targets.length * 18)
          const left = Math.max(8, Math.min(deleteAsk.x, window.innerWidth - width - 8))
          const top = Math.max(8, Math.min(deleteAsk.y, window.innerHeight - height - 8))
          return (
            <div
              className="sftp-confirm-scrim"
              onMouseDown={(ev) => {
                if (ev.target === ev.currentTarget) deleteAsk.answer(false)
              }}
            >
              <div
                className="sftp-confirm"
                role="alertdialog"
                aria-modal="true"
                style={{ left, top, width }}
                onMouseDown={(ev) => ev.stopPropagation()}
              >
                <div className="sftp-confirm-title">{t('panel.files.deleteTitle')}</div>
                <div className="sftp-confirm-body">
                  {many
                    ? t('panel.files.deleteSelectedConfirm', { count: deleteAsk.targets.length })
                    : t(
                        deleteAsk.targets[0].dir
                          ? 'panel.files.deleteFolderConfirm'
                          : 'panel.files.deleteConfirm',
                        { name: deleteAsk.targets[0].name }
                      )}
                </div>
                <ul className="sftp-confirm-list">
                  {deleteAsk.targets.slice(0, 8).map((entry) => (
                    <li key={entry.name} className="mono">
                      {entry.name}
                    </li>
                  ))}
                  {deleteAsk.targets.length > 8 && <li className="faint">…</li>}
                </ul>
                <div className="sftp-confirm-actions">
                  <button className="btn" autoFocus onClick={() => deleteAsk.answer(false)}>
                    {t('common.cancel')}
                  </button>
                  <button className="btn danger" onClick={() => deleteAsk.answer(true)}>
                    {t('common.delete')}
                  </button>
                </div>
              </div>
            </div>
          )
        })()}

      {overwrite && (
        <Modal
          title={
            overwrite.why === 'dir' || overwrite.why === 'owner'
              ? t('panel.files.overwrite.inPlaceTitle')
              : t('panel.files.overwrite.replaceTitle')
          }
          subtitle={overwrite.dir}
          // Closing an in-place question is a Skip: those files were the only
          // ones left, so there is nothing else to cancel.
          onClose={() => overwrite.answer(overwrite.why === 'dir' || overwrite.why === 'owner' ? 'skip' : 'cancel')}
          cancelLabel={overwrite.why === 'dir' || overwrite.why === 'owner' ? null : t('panel.files.overwrite.cancelAll')}
          footer={
            <button className="btn secondary size-28" onClick={() => overwrite.answer('skip')}>
              {t('common.skip')}
            </button>
          }
          confirm={{
            label:
              overwrite.why === 'dir' || overwrite.why === 'owner'
                ? t('panel.files.overwrite.inPlace')
                : t('panel.files.overwrite.overwrite'),
            destructive: true,
            onClick: () => overwrite.answer('overwrite')
          }}
        >
          <p style={{ marginTop: 0 }}>
            {overwrite.why === 'unchecked'
              ? t('panel.files.overwrite.unchecked', { dir: overwrite.dir })
              : overwrite.why === 'dir'
                ? t('panel.files.overwrite.dirNotWritable')
                : overwrite.why === 'owner'
                  ? t('panel.files.overwrite.owner')
                  : overwrite.names.length === 1
                    ? t('panel.files.overwrite.existsOne', { dir: overwrite.dir })
                    : t('panel.files.overwrite.existsMany', { dir: overwrite.dir })}
          </p>
          <ul className="mono" style={{ fontSize: 'var(--fs-identifier)', maxHeight: 180, overflow: 'auto' }}>
            {overwrite.names.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </Modal>
      )}

      {openAsk && (
        <Modal
          title={t('panel.files.largeOpenTitle')}
          subtitle={openAsk.name}
          onClose={() => setOpenAsk(null)}
          confirm={{
            label: t('panel.files.largeOpenConfirm'),
            onClick: () => {
              const file = openAsk
              setOpenAsk(null)
              void readIntoEditor(file)
            }
          }}
        >
          <p className="s-desc">
            {t('panel.files.largeOpenBody', { name: openAsk.name, size: bytes(openAsk.size) })}
          </p>
        </Modal>
      )}

      {editor && (
        <FileEditor
          path={editor.path}
          initial={editor.content}
          onClose={() => setEditor(null)}
          onSave={saveFile}
        />
      )}
    </div>
  )
}

function FileEditor({
  path,
  initial,
  onClose,
  onSave
}: {
  path: string
  initial: string
  onClose: () => void
  onSave: (c: string) => void
}): React.JSX.Element {
  const t = useT()
  const [content, setContent] = useState(initial)
  const dirty = content !== initial
  return (
    <Modal
      title={path.split('/').pop() ?? t('panel.files.editor.file')}
      subtitle={path}
      size="lg"
      onClose={onClose}
      footer={
        <>
          <span className="faint mono" style={{ fontSize: 11 }}>
            {t('panel.files.editor.bytes', { count: content.length })} {dirty ? t('panel.files.editor.modified') : ''}
          </span>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            {t('common.close')}
          </button>
          <button className="btn primary" disabled={!dirty} onClick={() => onSave(content)}>
            {t('common.save')}
          </button>
        </>
      }
    >
      <textarea
        className="textarea"
        style={{ minHeight: '52vh', fontSize: 12 }}
        value={content}
        spellCheck={false}
        onChange={(e) => setContent(e.target.value)}
      />
    </Modal>
  )
}

// ---- Demo (simulated) ------------------------------------------------------
const DEMO_TREE: Record<string, { name: string; dir: boolean; size: number; mtime: string; perms: string }[]> = {
  '/': [
    { name: 'etc', dir: true, size: 0, mtime: 'Apr 12', perms: 'drwxr-xr-x' },
    { name: 'home', dir: true, size: 0, mtime: 'Mar 02', perms: 'drwxr-xr-x' },
    { name: 'opt', dir: true, size: 0, mtime: 'Jan 20', perms: 'drwxr-xr-x' },
    { name: 'var', dir: true, size: 0, mtime: 'May 01', perms: 'drwxr-xr-x' }
  ],
  '/opt': [
    { name: 'app', dir: true, size: 0, mtime: 'May 08', perms: 'drwxr-xr-x' },
    { name: 'docker-compose.yml', dir: false, size: 2143, mtime: 'May 08', perms: '-rw-r--r--' },
    { name: '.env', dir: false, size: 512, mtime: 'May 08', perms: '-rw-------' }
  ],
  '/opt/app': [
    { name: 'src', dir: true, size: 0, mtime: 'May 07', perms: 'drwxr-xr-x' },
    { name: 'package.json', dir: false, size: 1820, mtime: 'May 07', perms: '-rw-r--r--' },
    { name: 'nginx.conf', dir: false, size: 3412, mtime: 'Apr 30', perms: '-rw-r--r--' },
    { name: 'server.js', dir: false, size: 9821, mtime: 'May 07', perms: '-rw-r--r--' }
  ]
}
const EDITORS = ['VS Code', 'Cursor', 'Sublime Text', 'Notepad++', 'System Default']

function DemoSftp(): React.JSX.Element {
  const t = useT()
  const setModal = useApp((s) => s.setModal)
  const [path, setPath] = useState('/opt/app')
  const [query, setQuery] = useState('')
  const [ctx, setCtx] = useState<{ x: number; y: number; name: string; dir: boolean } | null>(null)
  const entries = (DEMO_TREE[path] ?? []).filter((e) => e.name.toLowerCase().includes(query.toLowerCase()))
  const parts = path === '/' ? [] : path.split('/').filter(Boolean)

  // Everything in this pane is a fixture. Saying "(demo)" after the fact
  // explains nothing to someone who never chose a demo — the way out of it is
  // a real server, so that is the button.
  const notReal = (what: string): void =>
    toast(t('panel.files.demo.notReal', { what }), 'info', {
      label: t('panel.files.demo.addServer'),
      run: () => setModal('add-server')
    })

  const open = (e: { name: string; dir: boolean }): void => {
    if (e.dir) {
      const next = path === '/' ? `/${e.name}` : `${path}/${e.name}`
      if (DEMO_TREE[next]) setPath(next)
      else notReal(`${e.name}/`)
    } else notReal(e.name)
  }

  return (
    <div className="content" style={{ paddingTop: 0 }}>
      <div className="viewbar" style={{ margin: '0 -20px 16px', paddingLeft: 20, paddingRight: 20 }}>
        <button className="icon-btn" onClick={() => setPath('/')} title={t('panel.files.root')}>
          <Home size={15} />
        </button>
        <div className="row" style={{ gap: 2, flex: 1, overflow: 'hidden' }}>
          {parts.map((p, i) => (
            <span key={i} className="row" style={{ gap: 2 }}>
              <ChevronRight size={13} className="faint" />
              <button className="btn ghost sm" onClick={() => setPath('/' + parts.slice(0, i + 1).join('/'))}>
                {p}
              </button>
            </span>
          ))}
        </div>
        <span className="chip warn">{t('panel.files.demo.chip')}</span>
        {/* The only control in this pane that used to fail silently, in a pane
            whose entire design is "nothing works here, and it says so". */}
        <button className="btn sm" onClick={() => notReal(t('panel.files.upload'))}>
          <Upload size={13} /> {t('panel.files.upload')}
        </button>
      </div>

      <div className="row" style={{ marginBottom: 12, gap: 6, position: 'relative' }}>
        <Search size={14} className="faint" style={{ position: 'absolute', left: 10 }} />
        <input
          className="input grow"
          style={{ paddingLeft: 30 }}
          placeholder={t('panel.files.filter')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <table className="table">
        <thead>
          <tr>
            <th style={{ width: '50%' }}>{t('panel.files.col.name')}</th>
            <th>{t('panel.files.col.size')}</th>
            <th>{t('panel.files.col.modified')}</th>
            <th>{t('panel.files.col.perms')}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr
              key={e.name}
              style={{ cursor: 'pointer' }}
              onClick={() => open(e)}
              onContextMenu={(ev) => {
                ev.preventDefault()
                setCtx({ x: ev.clientX, y: ev.clientY, name: e.name, dir: e.dir })
              }}
            >
              <td>
                <span className="row" style={{ gap: 8, minWidth: 0 }}>
                  <FileTypeIcon name={e.name} dir={e.dir} />
                  <span className="sftp-name-text" title={e.name}>
                    {e.name}
                  </span>
                </span>
              </td>
              <td className="faint">{e.dir ? '—' : bytes(e.size)}</td>
              <td className="faint">{e.mtime}</td>
              <td className="mono faint">{e.perms}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          entries={[
            {
              label: t('panel.files.demo.download'),
              icon: <Download size={14} />,
              onClick: () => notReal(t('panel.files.demo.download'))
            },
            ...(!ctx.dir
              ? EDITORS.map((ed) => ({
                  label: t('panel.files.demo.openWith', { editor: ed }),
                  icon: <Edit3 size={14} />,
                  onClick: () => notReal(t('panel.files.demo.openWith', { editor: ed }))
                }))
              : []),
            { separator: true, label: '' },
            {
              label: t('common.delete'),
              icon: <Trash2 size={14} />,
              danger: true,
              onClick: () => notReal(t('common.delete'))
            }
          ]}
        />
      )}
    </div>
  )
}

/**
 * The Files view.
 *
 * `server` is optional: absent means this machine, which main serves from
 * node:fs behind the same channel and the same result shape. Deliberately not
 * a synthesized Server — see shared/execTarget.ts for why that row must not
 * exist.
 */
export function SftpView({
  server,
  tabId,
  active = true
}: {
  server?: Server
  tabId?: string
  /** Whether the owning tab is the one on screen. See RealSftp. */
  active?: boolean
}): React.JSX.Element {
  if (!server) return <RealSftp server={undefined} tabId={tabId} active={active} />
  return server.demo === false ? (
    <RealSftp server={server} tabId={tabId} active={active} />
  ) : (
    <DemoSftp />
  )
}
