// One systemd unit, in the detail a failed row deserves.
//
// The unit list is sampled every two seconds and carries only the columns
// `list-units` prints. Restart count, the last start time, current memory and
// the journal tail are what a person needs next, and they belong to the ONE
// unit somebody clicked — paying for all of them on every poll would turn a
// cheap sweep into a process spawn per unit.
//
// Asked for on click, read through the same guarded exec as sysinfo. The unit
// name is validated here because it is interpolated into a shell command; the
// pattern is the timers module's, which already had to solve this.

export interface UnitDetail {
  unit: string
  /** `systemctl is-active`. */
  active: string
  restarts: number | null
  /** `ActiveEnterTimestamp` as printed, or empty. */
  since: string
  /** `MemoryCurrent` in bytes, or null when unset/unreadable. */
  memoryBytes: number | null
  /** Last lines of the unit's journal, oldest first, already cleaned. */
  journal: string[]
}

const MARK = (name: string): string => `__UD_${name}__`

/** A systemd unit name. Deliberately narrower than the timers module's: no
 *  backslash, because this string is interpolated into a shell command. */
const UNIT_NAME = /^[A-Za-z0-9:_.@-]{1,128}$/

/** Returns null rather than a command built from a name that is not one. */
export function buildUnitDetailCommand(unit: string): string | null {
  if (!UNIT_NAME.test(unit)) return null
  if (!/\.(service|socket|timer|mount|target)$/.test(unit)) return null
  return [
    `echo ${MARK('ACTIVE')}`,
    `systemctl is-active ${unit} 2>/dev/null`,
    `echo ${MARK('RESTARTS')}`,
    `systemctl show -p NRestarts --value ${unit} 2>/dev/null`,
    `echo ${MARK('SINCE')}`,
    `systemctl show -p ActiveEnterTimestamp --value ${unit} 2>/dev/null`,
    `echo ${MARK('MEM')}`,
    `systemctl show -p MemoryCurrent --value ${unit} 2>/dev/null`,
    `echo ${MARK('JOURNAL')}`,
    `journalctl -u ${unit} -n 8 --no-pager -o cat 2>/dev/null`
  ].join('; ')
}

function section(text: string, name: string): string {
  const marker = MARK(name)
  const start = text.indexOf(marker)
  if (start === -1) return ''
  const from = start + marker.length
  const next = text.indexOf('__UD_', from)
  return text.slice(from, next === -1 ? undefined : next).trim()
}

function clean(s: string, max = 200): string {
  return s.replace(/\p{Cc}/gu, ' ').slice(0, max)
}

export function parseUnitDetail(output: string, unit: string): UnitDetail {
  const restartsText = section(output, 'RESTARTS').split('\n')[0]?.trim() ?? ''
  const restarts = /^\d+$/.test(restartsText) ? Number(restartsText) : null
  const memText = section(output, 'MEM').split('\n')[0]?.trim() ?? ''
  // `[not set]` and a uint64 max value both mean "no meaningful reading"; the
  // second is what the kernel prints for a unit that has never run.
  const memoryBytes =
    /^\d+$/.test(memText) && Number(memText) < Number.MAX_SAFE_INTEGER ? Number(memText) : null
  return {
    unit,
    active: clean(section(output, 'ACTIVE').split('\n')[0] ?? '', 32),
    restarts,
    since: clean(section(output, 'SINCE').split('\n')[0] ?? '', 64),
    memoryBytes,
    journal: section(output, 'JOURNAL')
      .split('\n')
      .map((l) => clean(l.trimEnd()))
      .filter(Boolean)
      .slice(-8)
  }
}
