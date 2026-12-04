/**
 * A richer read of what a host is, for the top of the monitor panel.
 *
 * One command and one parse, asked for when the panel opens rather than on the
 * two-second metrics poll: the kernel version does not change between samples,
 * and `lscpu`-sized reads do not belong on a connection a terminal types over.
 */

export interface SysInfo {
  /** PRETTY_NAME from os-release, e.g. "Ubuntu 24.04.1 LTS". */
  osName: string
  osId: string
  osVersion: string
  kernel: string
  arch: string
  cpuModel: string
  /** Current core clock as the kernel reports it, MHz. Empty when absent. */
  cpuMhz: string
  cores: number | null
  memTotalKb: number | null
  swapTotalKb: number | null
  swapFreeKb: number | null
  /** One/five/fifteen-minute load average, space-free as "0.12 0.20 0.30". */
  load: string
  /** Boot time as the host printed it, or empty. */
  bootedAt: string
  virtualization: string
  timezone: string
  /** Seconds, from /proc/uptime. */
  uptimeSeconds: number | null
  /**
   * Whether the host's clock is synchronised to NTP — null when it could not
   * be asked.
   *
   * Not cosmetic: certificate validation, log correlation and `at`/cron all
   * assume a correct clock, and a drifting clock is otherwise invisible until
   * something downstream rejects a TLS handshake.
   */
  ntpSynchronized: boolean | null
  /** The system clock offset in milliseconds, signed, when chrony reported it. */
  clockOffsetMs: number | null
  /**
   * Whether the package manager has left a reboot-required marker.
   *
   * Read from the marker file rather than by running `needs-restarting`, which
   * takes seconds per probe. Null when the file could not be checked.
   */
  rebootRequired: boolean | null
  /** Logged-in sessions, from `who`. Empty when none or unreadable. */
  sessions: HostSession[]
}

export interface HostSession {
  user: string
  tty: string
  /** Login time as the host printed it. Unparsed on purpose: formats vary. */
  since: string
  /** Remote address, or empty for a local console. */
  from: string
}

const MARK = (name: string): string => `__OM_${name}__`

export const SYSINFO_CMD = [
  `echo ${MARK('OS')}`,
  'cat /etc/os-release 2>/dev/null',
  `echo ${MARK('UNAME')}`,
  'uname -srm 2>/dev/null',
  `echo ${MARK('CPU')}`,
  "grep -m1 -E '^(model name|cpu model)' /proc/cpuinfo 2>/dev/null",
  "grep -m1 -E '^cpu MHz' /proc/cpuinfo 2>/dev/null",
  `echo ${MARK('NPROC')}`,
  'nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null',
  `echo ${MARK('MEM')}`,
  "grep -E '^(MemTotal|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null",
  `echo ${MARK('LOAD')}`,
  'cat /proc/loadavg 2>/dev/null',
  `echo ${MARK('BOOT')}`,
  'uptime -s 2>/dev/null',
  `echo ${MARK('VIRT')}`,
  'systemd-detect-virt 2>/dev/null',
  `echo ${MARK('TZ')}`,
  'cat /etc/timezone 2>/dev/null',
  `echo ${MARK('UP')}`,
  'cut -d. -f1 /proc/uptime 2>/dev/null',
  `echo ${MARK('NTP')}`,
  // timedatectl answers whether the clock is synced on systemd hosts; chronyc
  // adds the size of the offset on hosts that run chrony directly. Either
  // alone is a partial answer, so both are tried and the section is parsed
  // for whichever replied.
  'timedatectl show -p NTPSynchronized --value 2>/dev/null; chronyc tracking 2>/dev/null',
  `echo ${MARK('REBOOT')}`,
  'if [ -e /var/run/reboot-required ] || [ -e /run/reboot-required ]; then echo yes; else echo no; fi',
  `echo ${MARK('WHO')}`,
  'who 2>/dev/null'
].join('; ')

function section(text: string, name: string): string {
  const start = text.indexOf(MARK(name))
  if (start === -1) return ''
  const from = start + MARK(name).length
  const next = text.indexOf('__OM_', from)
  return text.slice(from, next === -1 ? undefined : next).trim()
}

function num(s: string): number | null {
  const n = Number(s.trim().split(/\s+/)[0])
  return Number.isFinite(n) ? n : null
}

/** One string from the host, made safe to render and bounded. */
function text(s: string, max = 120): string {
  return s.replace(/\p{Cc}/gu, ' ').trim().slice(0, max)
}

/**
 * `who` rows: user, terminal, login date and time, and optionally a source.
 *
 * The date format is locale-dependent and has changed across distros, so the
 * two tokens between the terminal and the parenthesised source are kept as one
 * string rather than parsed into a Date that would be wrong somewhere.
 */
export function parseSessions(output: string): HostSession[] {
  const out: HostSession[] = []
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const cols = line.split(/\s+/)
    if (cols.length < 4) continue
    const user = text(cols[0], 32)
    const tty = text(cols[1], 32)
    if (!user || !tty) continue
    const fromMatch = /\s\(([^)]*)\)\s*$/.exec(line)
    const from = fromMatch ? text(fromMatch[1], 64) : ''
    const withoutFrom = fromMatch ? line.slice(0, fromMatch.index) : line
    const parts = withoutFrom.trim().split(/\s+/)
    const since = text(parts.slice(2).join(' '), 64)
    out.push({ user, tty, since, from })
    if (out.length >= 20) break
  }
  return out
}

export function parseSysInfo(output: string): SysInfo {
  const os = section(output, 'OS')
  const kv = Object.fromEntries(
    os
      .split('\n')
      .map((line) => line.match(/^([A-Z_]+)=(.*)$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => [m[1], m[2].replace(/^"|"$/g, '')])
  )

  const uname = section(output, 'UNAME').split(/\s+/).filter(Boolean)
  const cpuLines = section(output, 'CPU').split('\n').filter(Boolean)
  const cpuModel =
    cpuLines.find((l) => /model/i.test(l))?.split(':').slice(1).join(':').trim() ?? ''
  const cpuMhz = cpuLines.find((l) => /MHz/i.test(l))?.split(':').slice(1).join(':').trim() ?? ''

  const mem = section(output, 'MEM')
  const memValue = (key: string): number | null => {
    const m = new RegExp(`^${key}:\\s*(\\d+)`, 'm').exec(mem)
    return m ? Number(m[1]) : null
  }

  const load = section(output, 'LOAD').split(/\s+/).slice(0, 3).join(' ')

  const ntpText = section(output, 'NTP')
  const ntpLine = ntpText.split('\n').map((l) => l.trim()).find((l) => l === 'yes' || l === 'no')
  const offset = /System time\s*:\s*([\d.]+)\s+seconds\s+(slow|fast)/i.exec(ntpText)
  // Signed so that a positive number means the system clock is AHEAD. chrony
  // prints the correction it would apply, so "slow" is a clock that is behind.
  const clockOffsetMs = offset
    ? (offset[2].toLowerCase() === 'fast' ? 1 : -1) * Number(offset[1]) * 1000
    : null
  const rebootText = section(output, 'REBOOT').trim()

  return {
    osName: kv.PRETTY_NAME ?? kv.NAME ?? '',
    osId: kv.ID ?? '',
    osVersion: kv.VERSION_ID ?? '',
    kernel: uname[1] ?? '',
    arch: uname[2] ?? '',
    cpuModel,
    cpuMhz,
    cores: num(section(output, 'NPROC')),
    memTotalKb: memValue('MemTotal'),
    swapTotalKb: memValue('SwapTotal'),
    swapFreeKb: memValue('SwapFree'),
    load,
    bootedAt: section(output, 'BOOT'),
    virtualization: section(output, 'VIRT'),
    timezone: section(output, 'TZ'),
    uptimeSeconds: num(section(output, 'UP')),
    ntpSynchronized: ntpLine === undefined ? null : ntpLine === 'yes',
    clockOffsetMs: clockOffsetMs !== null && Number.isFinite(clockOffsetMs) ? clockOffsetMs : null,
    rebootRequired: rebootText === 'yes' ? true : rebootText === 'no' ? false : null,
    sessions: parseSessions(section(output, 'WHO'))
  }
}
