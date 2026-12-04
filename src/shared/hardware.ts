// Hardware the host can see that the two-second poll has no business carrying.
//
// Temperatures, GPUs, software RAID, ZFS pools and disk-health verdicts change
// slowly and are absent on most hosts, so they are ASKED FOR when the monitor
// opens rather than sampled — the same rule sysinfo.ts follows and for the same
// reason: every extra read rides the connection a terminal may be typing over.
//
// One command, guarded section by section. A marker is only printed when the
// tool behind it exists, so an empty section and an absent tool stay different
// answers. Every value that reaches a panel is shape-limited here.

export interface ThermalReading {
  label: string
  celsius: number
}

export interface GpuReading {
  name: string
  tempC: number | null
  utilPct: number | null
  memUsedMb: number | null
  memTotalMb: number | null
}

export interface RaidArray {
  name: string
  level: string
  state: string
  detail: string
}

export interface ZpoolReading {
  name: string
  size: string
  alloc: string
  capPct: number | null
  health: string
}

export interface SmartReading {
  device: string
  model: string
  /** null when smartctl ran but did not state a verdict this parser knows. */
  passed: boolean | null
  tempC: number | null
}

export interface HardwareInfo {
  /** Which probes found the tool or file they need. An empty list with a true
   *  probe is "nothing to report"; with a false probe it is "not installed". */
  probed: {
    thermal: boolean
    sensors: boolean
    gpu: boolean
    raid: boolean
    zfs: boolean
    smart: boolean
  }
  thermal: ThermalReading[]
  gpus: GpuReading[]
  raid: RaidArray[]
  zpools: ZpoolReading[]
  smart: SmartReading[]
}

const MARK = (name: string): string => `__HW_${name}__`

export const HARDWARE_CMD = [
  `echo ${MARK('THERMAL')}`,
  'for z in /sys/class/thermal/thermal_zone*; do [ -r "$z/temp" ] && echo "$(cat "$z/type" 2>/dev/null):$(cat "$z/temp" 2>/dev/null)"; done 2>/dev/null',
  // lm-sensors sees board and CPU sensors that thermal zones do not on many
  // physical machines. Marker only when the tool is installed.
  `command -v sensors >/dev/null 2>&1 && echo ${MARK('SENSORS')} && sensors 2>/dev/null`,
  `command -v nvidia-smi >/dev/null 2>&1 && echo ${MARK('GPU')} && nvidia-smi --query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null`,
  `[ -r /proc/mdstat ] && echo ${MARK('RAID')} && cat /proc/mdstat 2>/dev/null`,
  `command -v zpool >/dev/null 2>&1 && echo ${MARK('ZFS')} && zpool list -H -o name,size,alloc,cap,health 2>/dev/null`,
  // SMART needs privilege; `sudo -n` is the only escalation that cannot
  // prompt, so an account without passwordless sudo simply contributes
  // nothing. Four devices is the cap: this is an on-open read, not a sweep.
  `if command -v smartctl >/dev/null 2>&1; then echo ${MARK('SMART')}; for d in $(ls /sys/block 2>/dev/null | grep -vE '^(loop|ram|zram|dm-|md)' | head -4); do echo "DEV /dev/$d"; sudo -n smartctl -i -H -A "/dev/$d" 2>/dev/null | grep -E '^(Device Model|Model Number|Product|SMART overall-health|Temperature_Celsius|Temperature:|Current Drive Temperature)'; done; fi`
].join('; ')

function section(text: string, name: string): string {
  const marker = MARK(name)
  const start = text.indexOf(marker)
  if (start === -1) return ''
  const from = start + marker.length
  const next = text.indexOf('__HW_', from)
  return text.slice(from, next === -1 ? undefined : next).trim()
}

/** Host text made safe to render and bounded. */
function clean(s: string, max = 120): string {
  return s.replace(/\p{Cc}/gu, ' ').trim().slice(0, max)
}

function finite(s: string | undefined): number | null {
  if (s === undefined) return null
  const n = Number(s.trim())
  return Number.isFinite(n) ? n : null
}

/** `/sys/class/thermal/thermal_zone0/temp` is millidegrees Celsius. */
export function parseThermalZones(output: string): ThermalReading[] {
  const out: ThermalReading[] = []
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    const i = line.lastIndexOf(':')
    if (i <= 0) continue
    const label = clean(line.slice(0, i), 48)
    const milli = finite(line.slice(i + 1))
    if (!label || milli === null) continue
    const celsius = milli > 1000 ? milli / 1000 : milli
    // 0 and negative readings are "no sensor attached" on plenty of boards,
    // and 200°C is a parsing accident rather than a temperature.
    if (celsius <= 0 || celsius >= 200) continue
    out.push({ label, celsius: Math.round(celsius * 10) / 10 })
    if (out.length >= 24) break
  }
  return out
}

/** `sensors` prints `Package id 0:  +48.0°C  (high = +80.0°C, crit = +100.0°C)`. */
export function parseSensors(output: string): ThermalReading[] {
  const out: ThermalReading[] = []
  for (const raw of output.split('\n')) {
    const m = /^(.+?):\s*\+?(-?[\d.]+)\s*°C/.exec(raw.trim())
    if (!m) continue
    const label = clean(m[1], 48)
    const celsius = Number(m[2])
    if (!label || !Number.isFinite(celsius)) continue
    if (celsius <= 0 || celsius >= 200) continue
    if (out.some((t) => t.label === label)) continue
    out.push({ label, celsius })
    if (out.length >= 24) break
  }
  return out
}

export function parseGpus(output: string): GpuReading[] {
  const out: GpuReading[] = []
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const cols = line.split(',').map((c) => c.trim())
    const name = clean(cols[0] ?? '', 64)
    if (!name) continue
    // nvidia-smi prints "[N/A]" for a field the card does not report.
    const opt = (v: string | undefined): number | null => finite(v?.replace(/\[.*?\]/g, ''))
    out.push({
      name,
      tempC: opt(cols[1]),
      utilPct: opt(cols[2]),
      memUsedMb: opt(cols[3]),
      memTotalMb: opt(cols[4])
    })
    if (out.length >= 8) break
  }
  return out
}

/**
 * `/proc/mdstat` as arrays, without inventing health for a half-read file.
 *
 * The header line (`md0 : active raid1 sda1[0] sdb1[1]`) carries the level and
 * state; the next line carries the `[UU]` map, which is the one word that says
 * whether every member is in sync.
 */
export function parseRaid(output: string): RaidArray[] {
  const lines = output.split('\n')
  const out: RaidArray[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^(md\w+)\s*:\s*(.*)$/.exec(lines[i].trim())
    if (!m) continue
    const name = m[1]
    const rest = m[2]
    const level =
      rest
        .split(/\s+/)
        .find((w) => /^raid\d+$|^linear$|^multipath$/.test(w)) ?? ''
    const state = rest.split(/\s+/)[0] ?? ''
    const map = /\[([U_]+)\]/.exec(lines[i + 1] ?? '')?.[1] ?? ''
    out.push({
      name: clean(name, 32),
      level: clean(level, 16),
      state: clean(state, 24),
      detail: clean(map ? `[${map}]` : rest.replace(/^\[[^\]]*\]\s*/, ''), 80)
    })
    if (out.length >= 8) break
  }
  return out
}

/** `zpool list -H -o name,size,alloc,cap,health`, tab separated. */
export function parseZpools(output: string): ZpoolReading[] {
  const out: ZpoolReading[] = []
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const cols = line.split('\t')
    if (cols.length < 5) continue
    const cap = /^(\d+)%$/.exec(cols[3].trim())
    out.push({
      name: clean(cols[0], 64),
      size: clean(cols[1], 24),
      alloc: clean(cols[2], 24),
      capPct: cap ? Number(cap[1]) : null,
      health: clean(cols[4], 24)
    })
    if (out.length >= 12) break
  }
  return out
}

export function parseSmart(output: string): SmartReading[] {
  const out: SmartReading[] = []
  let current: SmartReading | null = null
  const flush = (): void => {
    if (current) out.push(current)
    current = null
  }
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const dev = /^DEV\s+(\S+)$/.exec(line)
    if (dev) {
      flush()
      current = { device: clean(dev[1], 64), model: '', passed: null, tempC: null }
      continue
    }
    if (!current) continue
    const model = /^(?:Device Model|Model Number|Product):\s*(.+)$/.exec(line)
    if (model) current.model = clean(model[1], 64)
    const health = /^SMART overall-health self-assessment test result:\s*(\S+)/i.exec(line)
    if (health) current.passed = /^PASSED$/i.test(health[1])
    // Three shapes, because smartctl's output depends on the drive:
    //   SCSI   Current Drive Temperature:     34 C
    //   ATA    Temperature_Celsius  0x0022  036  000  000  ...  36 (Min/Max 20/45)
    //   NVMe   Temperature:                        36 Celsius
    const scsi = /Current Drive Temperature:\s*(\d+)/i.exec(line)
    const ata = /^(?:\d+\s+)?Temperature_Celsius\s+\S+\s+\d+\s+\d+\s+\d+\s+\S+\s+\S+\s+\S+\s+(\d+)/.exec(line)
    const generic = /^Temperature(?: Sensor \d+)?:\s*(\d+)\s*C/i.exec(line)
    const temp = scsi?.[1] ?? ata?.[1] ?? generic?.[1]
    if (temp !== undefined) current.tempC = Number(temp)
    if (out.length >= 8) break
  }
  flush()
  return out
}

export function parseHardware(output: string): HardwareInfo {
  const has = (name: string): boolean => output.includes(MARK(name))
  const thermal = parseThermalZones(section(output, 'THERMAL'))
  const sensors = parseSensors(section(output, 'SENSORS'))
  // Sensors and thermal zones frequently report the same die; keep the thermal
  // zone's label (it names the kernel driver) and add only new labels.
  for (const s of sensors) {
    if (!thermal.some((t) => t.label === s.label)) thermal.push(s)
  }
  return {
    probed: {
      thermal: has('THERMAL'),
      sensors: has('SENSORS'),
      gpu: has('GPU'),
      raid: has('RAID'),
      zfs: has('ZFS'),
      smart: has('SMART')
    },
    thermal: thermal.slice(0, 32),
    gpus: parseGpus(section(output, 'GPU')),
    raid: parseRaid(section(output, 'RAID')),
    zpools: parseZpools(section(output, 'ZFS')),
    smart: parseSmart(section(output, 'SMART'))
  }
}
