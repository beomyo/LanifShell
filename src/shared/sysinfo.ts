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
  'cut -d. -f1 /proc/uptime 2>/dev/null'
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
    uptimeSeconds: num(section(output, 'UP'))
  }
}
