/**
 * The processes running on a server, for the process monitor behind the
 * memory card.
 *
 * One `ps` round trip, parsed from its most portable shape. No state, no
 * polling helper here: the panel decides how often to ask, this file only
 * knows how to ask and how to read the answer.
 */

export interface RemoteProcess {
  pid: number
  ppid: number
  /** Login name as the host printed it. Sanitised before it reaches a panel. */
  user: string
  /** Percent of one CPU, as `ps` reports it (can exceed 100 on a multi-core
   *  box for a threaded process — that is ps's convention, not a bug). */
  cpu: number
  /** Percent of physical memory. */
  mem: number
  /** Resident set size, in KiB. */
  rss: number
  /** Virtual size, in KiB. */
  vsz: number
  /** Kernel state code, e.g. `S`, `R`, `D`, `Z`, `Ss+`. */
  state: string
  /** Elapsed wall time since start, as `[[dd-]hh:]mm:ss`. */
  elapsed: string
  /** Full command line, one line. */
  command: string
  /**
   * The directory the process is working in, when the host said.
   *
   * Absent — not empty — when the host could not say: a macOS box has no
   * `/proc` at all, and on Linux another user's process directory is readable
   * only as root. The panel draws that as a dash, because "/" would be a claim
   * about the process that nobody made.
   */
  cwd?: string
}

export interface RemoteProcessesInfo {
  processes: RemoteProcess[]
  /** Total before the cap, so the panel can say it truncated. */
  total: number
  /** When the read landed, epoch ms. */
  capturedAt: number
}

/** A busy host can run thousands of threads. `ps` output is capped rather than
 *  allowed to grow without bound; the UI says when it did. */
export const MAX_PROCESSES = 2000

/**
 * One command, three shapes.
 *
 * GNU `ps` first, BSD/macOS second, `ps aux` last. Each `||` only runs when the
 * previous form failed outright (an unsupported option exits non-zero), so a
 * host answers in whichever dialect it speaks. `LC_ALL=C` pins decimal points
 * and month names, which are otherwise localised.
 *
 * `args` / `command` is last on purpose: it contains spaces and must be the
 * tail of the line rather than a column.
 *
 * The working-directory listing is appended behind a marker, so one round trip
 * answers both "what is running" and "where is it running from".
 */

/**
 * Where the working-directory listing starts.
 *
 * A section marker rather than a second pass over the same stream: `ls -l`
 * rows and `ps` rows are both free text, and a command line that happened to
 * look like a symlink listing would otherwise be read as one. `=` is not
 * special to the shell in this position, and no `ps` row begins with it.
 */
const LOC_MARK = '===OM_PROC_LOC==='

export const PROCESS_LIST_CMD = [
  'LC_ALL=C ps -eww -o pid,ppid,user,pcpu,pmem,rss,vsz,stat,etime,args 2>/dev/null',
  '|| LC_ALL=C ps -axww -o pid,ppid,user,pcpu,pmem,rss,vsz,stat,etime,command 2>/dev/null',
  '|| LC_ALL=C ps aux 2>/dev/null',
  `; echo ${LOC_MARK}`,
  // Every process's working directory in one read: `ls` over the /proc links,
  // not a `readlink` per pid, which on a host with a thousand processes would
  // fork a thousand times on every poll of an open monitor.
  //
  // Guarded on /proc rather than run unconditionally, because a glob that
  // matches nothing aborts the command under zsh — and `ssh host 'command'`
  // runs the user's login shell, which on many servers is zsh. A host without
  // /proc prints the marker and nothing after it, which parses as "the host
  // did not report locations" rather than as a failure.
  '; if [ -d /proc/1 ]; then LC_ALL=C ls -l /proc/[0-9]*/cwd 2>/dev/null; fi'
].join(' ')

/** Ten columns, command last. */
const STRUCTURED =
  /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/

/** `ps aux`: USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND. */
const AUX =
  /^\s*(\S+)\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/

function clampText(s: string, max: number): string {
  // Control characters in a remote command line have no business being
  // rendered: replace anything that could move a cursor or forge a row before
  // collapsing the whitespace that is left.
  let clean = ''
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0
    clean += code < 32 || code === 127 ? ' ' : ch
  }
  clean = clean.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

function num(s: string): number {
  const n = Number(s)
  return Number.isFinite(n) ? n : 0
}

/**
 * A path, made safe to render and bounded.
 *
 * Unlike `clampText` this does NOT collapse whitespace: two spaces are two
 * spaces in a directory name, and a path printed with one of them is a path
 * that does not exist. Control characters are still replaced — this string is
 * drawn in a panel, and the remote host chose it.
 */
function clampPath(s: string, max = 1024): string {
  let clean = ''
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0
    clean += code < 32 || code === 127 ? ' ' : ch
  }
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/**
 * One `ls -l` line for a process's working directory:
 *
 *   lrwxrwxrwx 1 alice alice 0 Dec  8 15:53 /proc/4242/cwd -> /srv/app
 *
 * The pid comes from the link's own path, and the target runs to the end of the
 * line — the leftmost `/proc/` is the link, so a target that itself contains
 * `/proc/…/cwd` cannot be mistaken for it. A line with no `->` is a directory
 * this user may not read: the kernel prints the link without its target rather
 * than failing, and that process simply has no location.
 */
const CWD_LINE = /\/proc\/(\d+)\/cwd -> (.*)$/

function parseLocations(text: string): Map<number, string> {
  const map = new Map<number, string>()
  // Only lines the host finished. A read cut off by the transport's output cap
  // ends mid-line, and a half-written path is a SHORTER path — a directory the
  // process is not in — rather than a visibly broken one. Dropping the
  // unterminated tail costs one row and invents nothing.
  const lines = text.split('\n')
  if (!text.endsWith('\n')) lines.pop()
  for (const raw of lines) {
    if (!raw.startsWith('l')) continue
    const m = CWD_LINE.exec(raw)
    if (!m) continue
    const pid = Number(m[1])
    if (!Number.isInteger(pid) || pid <= 0) continue
    map.set(pid, clampPath(m[2]))
  }
  return map
}

/**
 * Parse whichever `ps` shape answered.
 *
 * Header lines (`PID PPID USER …`, `USER PID %CPU …`) fail both patterns and
 * are skipped, which is why no header-stripping step is needed and why a host
 * that prints only a header yields an empty list rather than an exception.
 */
export function parseProcessList(output: string, now = Date.now()): RemoteProcessesInfo {
  const processes: RemoteProcess[] = []
  let total = 0

  // The location listing follows the table behind a marker. It is optional:
  // a read cut short by the transport's output cap loses the tail, which is
  // the listing — the table above it survives, and its rows show no location
  // rather than a wrong one.
  const markAt = output.indexOf(LOC_MARK)
  const table = markAt === -1 ? output : output.slice(0, markAt)
  const locations = markAt === -1 ? null : parseLocations(output.slice(markAt + LOC_MARK.length))

  for (const raw of table.split('\n')) {
    if (!raw.trim()) continue
    let m = STRUCTURED.exec(raw)
    if (m) {
      total += 1
      if (processes.length >= MAX_PROCESSES) continue
      processes.push({
        pid: num(m[1]),
        ppid: num(m[2]),
        user: clampText(m[3], 64),
        cpu: num(m[4]),
        mem: num(m[5]),
        rss: num(m[6]),
        vsz: num(m[7]),
        state: clampText(m[8], 12),
        elapsed: clampText(m[9], 32),
        command: clampText(m[10], 2000)
      })
      continue
    }
    m = AUX.exec(raw)
    if (m) {
      total += 1
      if (processes.length >= MAX_PROCESSES) continue
      processes.push({
        pid: num(m[2]),
        // `ps aux` does not print PPID. Zero is the honest "not reported"
        // marker here; the table shows it as a dash.
        ppid: 0,
        user: clampText(m[1], 64),
        cpu: num(m[3]),
        mem: num(m[4]),
        vsz: num(m[5]),
        rss: num(m[6]),
        state: clampText(m[8], 12),
        elapsed: clampText(m[10], 32),
        command: clampText(m[11], 2000)
      })
    }
  }

  if (locations) {
    for (const p of processes) {
      const cwd = locations.get(p.pid)
      if (cwd !== undefined) p.cwd = cwd
    }
  }

  // Nothing here guarantees ordering; the panel sorts. Memory first gives a
  // sensible default for anyone who opens it and reads the top of the list.
  processes.sort((a, b) => b.rss - a.rss)
  return { processes, total, capturedAt: now }
}

/** KiB → a short human string. Kept here so main and the panel agree. */
export function formatKiB(kib: number): string {
  const bytes = kib * 1024
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

/**
 * The command that kills one pid. Null for anything that is not a positive
 * integer — the value reaches a shell, and a renderer-supplied string must
 * never get there.
 */
export function buildKillCommand(pid: number, force: boolean): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  return force ? `kill -9 ${pid}` : `kill ${pid}`
}

/**
 * Accounts that run the operating system rather than a person's workload.
 *
 * This is a DENYLIST, and it cannot be complete — a distro may invent an
 * account this file has never heard of. That is the right way round for a
 * filter that only ever HIDES rows on request: an unrecognised service shows
 * up in the list, which is visible, while a wrongly-included application would
 * vanish, which is not. The kernel-thread test below catches the rest.
 *
 * `root` is deliberately not in this set. Root frequently runs applications
 * (a container, a hand-started server, a build), so ownership alone is not
 * enough to call something system-owned; `isSystemProcess` asks where a
 * root-owned command came from as well.
 */
export const SYSTEM_ACCOUNTS = new Set([
  'daemon',
  'bin',
  'sys',
  'sync',
  'games',
  'man',
  'lp',
  'mail',
  'news',
  'uucp',
  'proxy',
  'www-data',
  'backup',
  'list',
  'irc',
  'gnats',
  'nobody',
  'nogroup',
  '_apt',
  'systemd-network',
  'systemd-resolve',
  'systemd-timesync',
  'systemd-oom',
  'systemd-coredump',
  'messagebus',
  'syslog',
  'ntp',
  'chrony',
  '_chrony',
  'dbus',
  'sshd',
  'avahi',
  'avahi-autoipd',
  'colord',
  'rtkit',
  'polkitd',
  'cups',
  'cups-pk-helper',
  'geoclue',
  'pulse',
  'gdm',
  'sddm',
  'lightdm',
  'saned',
  'kernoops',
  'landscape',
  'pollinate',
  'tcpdump',
  'fwupd-refresh',
  '_rpc',
  'rpc',
  'rpcuser',
  'nfsnobody',
  'postfix',
  'dovecot',
  'Debian-exim',
  '_lldpd',
  // Common service accounts. A database or a dashboard is part of the host's
  // plumbing, not of the workload someone is watching for.
  'postgres',
  'mysql',
  'redis',
  'mongodb',
  'elasticsearch',
  'logstash',
  'kibana',
  'grafana',
  'prometheus',
  'jenkins'
])

/** `/usr/sbin/sshd`, `/usr/lib/systemd/systemd`, `/lib/systemd/systemd-journald`. */
const SYSTEM_PATH = /^(?:\/usr)?\/(?:s?bin|lib(?:exec)?|lib64|etc)\//
/** Kernel threads are printed by `ps` as a bracketed name with no path. */
const KERNEL_THREAD = /^\[[^\]]+\]$/

/**
 * Whether a row is part of the operating system rather than someone's work.
 *
 * Four signals, in the order they can be trusted:
 *
 *  1. A bracketed command is a kernel thread (`[kworker/0:1]`, `[migration/0]`,
 *     `[brw_113]`). It has no executable file, no user session and no
 *     meaningful "kill" — it is the kernel.
 *  2. PID 1 is the init process by definition.
 *  3. PPID 2 is `kthreadd`, the parent of every kernel thread. Guarded on a
 *     non-zero ppid because the `ps aux` fallback does not print PPID at all
 *     and reports 0 for every row.
 *  4. A system account, or root running something out of a system directory.
 *     Root running from `/home` or from a relative path is an application and
 *     stays visible.
 */
export function isSystemProcess(p: RemoteProcess): boolean {
  const cmd = p.command.trim()
  if (!cmd) return true
  if (KERNEL_THREAD.test(cmd)) return true
  if (p.pid <= 1) return true
  if (p.ppid === 2) return true
  if (SYSTEM_ACCOUNTS.has(p.user) || p.user.startsWith('_')) return true
  return p.user === 'root' && SYSTEM_PATH.test(cmd)
}

/**
 * `ps` elapsed time, in seconds, for sorting.
 *
 * Accepts `[[dd-]hh:]mm:ss` — the form `etime` and `ps aux`'s TIME column both
 * use — and returns 0 for anything else, which sorts unknowns last under the
 * usual descending order rather than inventing a duration.
 */
export function elapsedSeconds(text: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim())
  if (!m) return 0
  const [, d, h, mm, ss] = m
  return Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(mm) * 60 + Number(ss)
}
