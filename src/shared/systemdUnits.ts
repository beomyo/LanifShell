// Managing systemd units from the host monitor: what the panel can show, what
// it is allowed to change, and the commands for both.
//
// The list the two-second metrics poll carries is `list-units` — only those
// currently running, failed or activating — and carries nothing beyond the four
// columns it prints. That was enough for a status strip and not enough for
// management: a stopped unit, an enabled-but-inactive one, load state, unit
// file path, restart counts and the journal all have to be asked for, and asked
// for when the monitor is open and the host changed something, not every two
// seconds on the connection a terminal types over.
//
// The action list is shared with shared/serviceAction.ts, which is the single
// description of what is refused (ssh/sshd interrupting actions) and how the
// action is verified. This module adds only what a panel needs over that: the
// full unit list command, its parser, the journal command and the pair of
// read-only detail commands.

import { shellQuote } from './curl'
import { SERVICE_ACTIONS, type ServiceAction } from './serviceAction'

export type SystemdUnitAction = ServiceAction

/** One row of `systemctl list-unit-files` joined with `list-units`. */
export interface SystemdUnitRow {
  unit: string
  /** `active`, `inactive`, `failed`, `activating`, `deactivating` … */
  active: string
  /** `running`, `exited`, `dead`, `failed`, `waiting` … */
  sub: string
  /** `enabled`, `disabled`, `static`, `masked`, `indirect`, `generated` … */
  unitFile: string
  /** `loaded`, `not-found`, `masked`, `error`, `bad-setting` … */
  load: string
  /** Human description; for inactive units `list-units --all` leaves it empty
   *  and `list-unit-files` carries it instead. */
  description: string
}

export interface SystemdUnitList {
  units: SystemdUnitRow[]
  /** False when systemd is not on the host or refused to answer. */
  available: boolean
  /** A reason the list could not be read, when not available. */
  reason?: string
}

export interface SystemdUnitDetail {
  unit: string
  active: string
  sub: string
  unitFileState: string
  loadState: string
  fragmentPath: string
  mainPid: number | null
  restarts: number | null
  /** `ActiveEnterTimestamp`, as printed by systemctl. */
  since: string
  /** `ExecMainStartTimestamp` or the last status change. */
  startedAt: string
  memoryBytes: number | null
  /** Process and file descriptor counts systemd accounts for the unit. */
  tasks: number | null
  /** `Description`, which `list-units` leaves out for inactive units. */
  description: string
  /** `WorkingDirectory` when the unit sets one. */
  workingDir: string
  /** `ExecStart` command lines, as systemd prints them. */
  execStart: string[]
  /** The unit's own journal tail, oldest first, already cleaned. */
  journal: string[]
}

const LIST_MARK = '__SU_LIST__'
const DETAIL_MARK = (name: string): string => `__SU_${name}__`

/**
 * The full unit inventory, in two `systemctl` calls combined in one round trip.
 *
 * `list-units --all` answers which units systemd has loaded and what they are
 * doing now, including inactive ones and failed ones that are no longer in the
 * run queue. `list-unit-files` answers whether each is enabled to start at
 * boot. The panel needs both: "inactive" and "disabled" are different answers
 * to why something is not running, and an operator deciding whether to enable
 * or disable needs the second column.
 *
 * `systemctl` exits non-zero when it is not PID 1's manager (a container) or not
 * installed, so the marker still tells "no systemd" apart from "no units".
 */
export function buildSystemdListCommand(): string {
  return [
    `echo ${LIST_MARK}`,
    'if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then',
    `systemctl list-units --all --no-pager --no-legend --plain --type=service --type=socket --type=timer 2>/dev/null | LC_ALL=C awk '{$1=$1; print "U\\t" $0}'`,
    `systemctl list-unit-files --no-pager --no-legend --type=service --type=socket --type=timer 2>/dev/null | LC_ALL=C awk '{$1=$1; print "F\\t" $0}'`,
    'else echo "UNAVAILABLE"; fi'
  ].join('\n')
}

const UNIT_SUFFIX_RE = /\.(service|socket|timer)$/

interface ParsedUnitLine {
  unit: string
  load: string
  active: string
  sub: string
  description: string
}

function parseListUnits(lines: string[]): Map<string, ParsedUnitLine> {
  const out = new Map<string, ParsedUnitLine>()
  for (const raw of lines) {
    const line = raw.replace(/^[●*✓✗\s]+/, '').trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length < 4) continue
    const [unit, load, active, sub, ...rest] = parts
    if (!UNIT_SUFFIX_RE.test(unit)) continue
    // `--plain` still leaves some systemd versions with a bullet glyph as its
    // own whitespace-separated token before the unit name (● nginx.service …),
    // which shifts every column by one and reads the load state as the unit.
    if (!UNIT_SUFFIX_RE.test(load) && UNIT_SUFFIX_RE.test(active)) {
      const [load2, active2, sub2, ...rest2] = parts.slice(1)
      out.set(unit, { unit, load: load2, active: active2, sub: sub2, description: rest2.join(' ') })
      continue
    }
    out.set(unit, { unit, load, active, sub, description: rest.join(' ') })
  }
  return out
}

/**
 * Parse the combined list command's output.
 *
 * Lines are sectioned by the leading `U\t` / `F\t` tags the awk step adds,
 * because `list-units` and `list-unit-files` both print plain aligned tables
 * and the second's column order changed between systemd versions. Detecting
 * the order per line from which column carries the unit suffix keeps both.
 */
export function parseSystemdList(output: string): SystemdUnitList {
  const marker = output.indexOf(LIST_MARK)
  const body = marker === -1 ? output : output.slice(marker + LIST_MARK.length)
  if (/\bUNAVAILABLE\b/.test(body) && !/^U\t/m.test(body)) {
    return { units: [], available: false, reason: 'systemd is not running on this host' }
  }
  const unitLines: string[] = []
  const fileLines: string[] = []
  for (const raw of body.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line.startsWith('U\t')) unitLines.push(line.slice(2))
    else if (line.startsWith('F\t')) fileLines.push(line.slice(2))
  }
  const loaded = parseListUnits(unitLines)
  // `list-unit-files` on some versions prints `unit state`, on others `state unit`.
  const files = new Map<string, { state: string; description: string }>()
  for (const raw of fileLines) {
    const parts = raw.trim().split(/\s+/)
    if (parts.length < 2) continue
    // Both column orders exist across systemd versions: `STATE UNIT` and
    // `UNIT STATE`. The state token is the one that is not a unit name.
    const unitAt = parts.findIndex((p) => UNIT_SUFFIX_RE.test(p))
    if (unitAt === -1) continue
    const unit = parts[unitAt]
    const state = parts.find((p, i) => i !== unitAt && p !== '') ?? '—'
    const description = parts
      .filter((_, i) => i !== unitAt && parts[i] !== state)
      .join(' ')
    files.set(unit, { state, description })
  }

  const units: SystemdUnitRow[] = []
  const seen = new Set<string>()
  for (const [unit, u] of loaded) {
    const f = files.get(unit)
    units.push({
      unit,
      active: u.active,
      sub: u.sub,
      load: u.load,
      unitFile: f?.state ?? '—',
      description: u.description || f?.description || ''
    })
    seen.add(unit)
  }
  // Enabled units that are not loaded — inactive but configured to start at
  // boot — are exactly what someone managing services wants to see next to
  // the running ones. Static/disabled inactive units are ordinary and would
  // drown the list (hundreds per host), so only enabled-or-masked ones join.
  for (const [unit, f] of files) {
    if (seen.has(unit)) continue
    if (f.state !== 'enabled' && f.state !== 'masked' && f.state !== 'enabled-runtime') continue
    units.push({
      unit,
      active: 'inactive',
      sub: 'dead',
      load: 'loaded',
      unitFile: f.state,
      description: f.description
    })
  }
  units.sort((a, b) => a.unit.localeCompare(b.unit))
  return { units, available: true }
}

/**
 * One unit's detail, plus a journal tail. Name validated first: the unit is
 * interpolated into a shell command, so it is checked here exactly as
 * buildUnitDetailCommand does for the older detail read.
 */
const UNIT_NAME_RE = /^[A-Za-z0-9@._:\\-]{1,128}$/

export function isSystemdUnitName(unit: string): boolean {
  return UNIT_NAME_RE.test(unit) && UNIT_SUFFIX_RE.test(unit)
}

export function buildSystemdUnitDetailCommand(unit: string): string | null {
  if (!isSystemdUnitName(unit)) return null
  const properties = [
    'Id',
    'Description',
    'LoadState',
    'ActiveState',
    'SubState',
    'UnitFileState',
    'FragmentPath',
    'WorkingDirectory',
    'MainPID',
    'NRestarts',
    'ActiveEnterTimestamp',
    'StateChangeTimestamp',
    'MemoryCurrent',
    'TasksCurrent',
    'ExecStart'
  ].join(',')
  return [
    `echo ${DETAIL_MARK('PROPS')}`,
    `systemctl show --no-pager -p ${properties} ${shellQuote(unit)} 2>/dev/null`,
    `echo ${DETAIL_MARK('JOURNAL')}`,
    `journalctl -u ${shellQuote(unit)} -n 30 --no-pager -o short-iso 2>/dev/null`,
    `echo ${DETAIL_MARK('END')}`
  ].join('\n')
}

function detailSection(text: string, name: string): string {
  const start = text.indexOf(DETAIL_MARK(name))
  if (start === -1) return ''
  const from = start + DETAIL_MARK(name).length
  const next = text.indexOf('__SU_', from)
  return text.slice(from, next === -1 ? undefined : next).trim()
}

function prop(map: Map<string, string>, key: string): string {
  return map.get(key)?.trim() ?? ''
}

function cleanLine(s: string, max = 300): string {
  return s.replace(/\p{Cc}/gu, ' ').trim().slice(0, max)
}

function numOrNull(v: string): number | null {
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) return null
  // 18446744073709551615 is systemd's "unset" for a uint64 property.
  if (n >= Number.MAX_SAFE_INTEGER) return null
  return n
}

export function parseSystemdUnitDetail(output: string, unit: string): SystemdUnitDetail | { error: string } {
  const propsText = detailSection(output, 'PROPS')
  if (!propsText) return { error: 'the host did not return unit properties' }
  const props = new Map<string, string>()
  const execStart: string[] = []
  let currentKey = ''
  for (const raw of propsText.split('\n')) {
    const line = raw.replace(/\r$/, '')
    // `systemctl show` wraps long values or prints ExecStart as an array of
    // `{ path=… ; argv[]=… }` entries split over lines. A line without `= `
    // continues the previous key.
    const m = /^([A-Za-z]+)=(.*)$/.exec(line)
    if (m) {
      currentKey = m[1]
      props.set(currentKey, m[2])
      if (currentKey === 'ExecStart') execStart.push(m[2])
    } else if (currentKey === 'ExecStart' && line.trim()) {
      execStart.push(line)
    } else if (currentKey) {
      props.set(currentKey, `${props.get(currentKey) ?? ''}\n${line}`)
    }
  }
  const mainPid = numOrNull(prop(props, 'MainPID'))
  const journal = detailSection(output, 'JOURNAL')
    .split('\n')
    .map((l) => cleanLine(l, 400))
    .filter(Boolean)
    .slice(-30)
  return {
    unit: prop(props, 'Id') || unit,
    description: cleanLine(prop(props, 'Description'), 200),
    loadState: cleanLine(prop(props, 'LoadState'), 32),
    active: cleanLine(prop(props, 'ActiveState'), 32),
    sub: cleanLine(prop(props, 'SubState'), 32),
    unitFileState: cleanLine(prop(props, 'UnitFileState'), 32),
    fragmentPath: cleanLine(prop(props, 'FragmentPath'), 300),
    workingDir: cleanLine(prop(props, 'WorkingDirectory'), 300),
    mainPid: mainPid !== null && mainPid > 0 ? mainPid : null,
    restarts: numOrNull(prop(props, 'NRestarts')),
    since: cleanLine(prop(props, 'ActiveEnterTimestamp'), 80),
    startedAt: cleanLine(prop(props, 'StateChangeTimestamp'), 80),
    memoryBytes: (() => {
      const v = prop(props, 'MemoryCurrent')
      if (!/^\d+$/.test(v)) return null
      const n = Number(v)
      return Number.isFinite(n) && n < Number.MAX_SAFE_INTEGER ? n : null
    })(),
    tasks: numOrNull(prop(props, 'TasksCurrent')),
    execStart: execStart.map((e) => cleanLine(e, 400)).filter(Boolean),
    journal
  }
}

/**
 * The pair for an action: run it, then immediately read the unit's state back.
 *
 * The action's exit status is the status of ASKING, not of the outcome — a
 * unit that starts and dies immediately still exits 0 from `systemctl start`.
 * The read-back is what the panel shows the operator: whatever systemd says
 * the unit is doing the moment the command returned, so a unit that failed a
 * second after starting is seen as failed rather than reported as started.
 * sudo -n only: it never prompts and never consumes a cached credential.
 */
export function buildSystemdActionCommand(
  action: SystemdUnitAction,
  unit: string,
  opts: { sudo?: boolean } = {}
): { run: string; readback: string } | null {
  if (!isSystemdUnitName(unit)) return null
  if (!(SERVICE_ACTIONS as readonly string[]).includes(action)) return null
  const s = opts.sudo ? 'sudo -n ' : ''
  const q = shellQuote(unit)
  return {
    run: `${s}systemctl ${action} ${q} 2>&1`,
    readback: `systemctl is-active ${q} 2>/dev/null; echo; systemctl is-enabled ${q} 2>/dev/null`
  }
}

/**
 * Whether a unit is in the normal running state, in the one place the panel
 * colour, the filter counts and the row label agree.
 */
export type SystemdTone = 'ok' | 'warn' | 'danger' | 'muted'

export function systemdTone(active: string, sub: string): SystemdTone {
  if (active === 'failed' || sub === 'failed') return 'danger'
  if (active === 'activating' || sub === 'start' || sub === 'auto-restart') return 'warn'
  if (active === 'active' && sub === 'running') return 'ok'
  if (sub === 'exited') return 'muted'
  return 'muted'
}

/** The row's label key: what state the unit is in, in one word. */
export function systemdStateKey(
  active: string,
  sub: string
): 'failed' | 'starting' | 'running' | 'exited' | 'inactive' {
  const tone = systemdTone(active, sub)
  if (tone === 'danger') return 'failed'
  if (tone === 'warn') return 'starting'
  if (tone === 'ok') return 'running'
  if (sub === 'exited') return 'exited'
  return 'inactive'
}

/** What the row and the manage dialog may offer for a unit in this state. */
export interface SystemdActionPlan {
  /** Process-control actions that apply now, in display order. */
  process: SystemdUnitAction[]
  /** The single most useful action on the collapsed row, or null. */
  primary: SystemdUnitAction | null
  /** The boot-time toggle that applies now, or null when neither enable nor
   *  disable makes sense (a masked, static or generated unit). */
  boot: 'enable' | 'disable' | null
}

/**
 * The controls a unit offers, derived once in shared code rather than repeated
 * between the row and the dialog.
 *
 * Only actions that apply to the current state are listed: a stopped unit is
 * not offered "stop" or "reload", a running one is not offered "start". Reload
 * is offered only for a unit whose sub-state is `running` — an exited oneshot
 * has no process to tell to reload — and enable/disable only when the unit's
 * file state makes it meaningful.
 */
export function systemdActionPlan(
  active: string,
  sub: string,
  unitFile: string
): SystemdActionPlan {
  const failed = active === 'failed' || sub === 'failed'
  const running =
    active === 'active' &&
    (sub === 'running' || sub === 'exited' || sub === 'waiting' || sub === 'start' || sub === 'start-post')
  const changing = active === 'activating' || active === 'deactivating'
  const enabled = /^enabled/.test(unitFile)
  // Static, masked, generated and alias units have no enable/disable state of
  // their own; the dash stands for a unit that came from the sampled fallback
  // list before the full inventory loaded.
  const noBootToggle =
    unitFile === 'masked' ||
    unitFile === 'static' ||
    unitFile === 'generated' ||
    unitFile === 'alias' ||
    unitFile === 'indirect' ||
    unitFile === '—'

  let process: SystemdUnitAction[]
  let primary: SystemdUnitAction | null
  if (failed) {
    process = ['restart', 'stop']
    primary = 'restart'
  } else if (running) {
    process = sub === 'running' ? ['restart', 'reload', 'stop'] : ['restart', 'stop']
    primary = 'restart'
  } else if (changing) {
    // A unit that is already activating can only be stopped; one already
    // deactivating has nothing left to offer.
    process = active === 'activating' ? ['stop'] : []
    primary = process[0] ?? null
  } else {
    process = ['start']
    primary = 'start'
  }
  const boot: 'enable' | 'disable' | null = enabled ? 'disable' : noBootToggle ? null : 'enable'
  return { process, primary, boot }
}
