// Per-hardware power draw, as far as a host exposes it without root.
//
// Sources, in the order rows are shown:
//  - Linux RAPL (/sys/class/powercap/*/energy_uj): cumulative microjoules for
//    each CPU package, the DRAM domain and (on some platforms) psys, the whole
//    platform. It is an energy counter, so watts are a delta between two polls,
//    exactly like CPU percentage from /proc/stat.
//  - Linux hwmon (power*_input / power*_average, microwatts): many GPUs
//    (amdgpu), NVMe drives and a few NICs/DIMMs expose their own sensor.
//  - nvidia-smi: the proprietary NVIDIA driver does not expose power through
//    hwmon, so the query tool is asked directly; it reports watts already.
//  - Batteries (/sys/class/power_supply/BAT*, Windows BatteryStatus, macOS
//    AppleSmartBattery): the battery's own flow in watts, labelled as battery
//    power rather than system draw because when charging it is power going
//    INTO the battery, not the machine's consumption.
//
// Nothing here runs sudo. On kernels where energy_uj is root-only the zone is
// simply absent and the rest of the list still appears. A host with none of
// these sources reports `available: false`, which the UI treats as "do not
// draw the card" rather than as zero watts.

export type PowerKind = 'cpu' | 'psys' | 'dram' | 'gpu' | 'sensor' | 'battery'
export type BatteryState = 'charging' | 'discharging' | 'full' | 'unknown'

export interface PowerReading {
  /** Stable across polls: the UI keys rows on it and deltas match on it. */
  id: string
  kind: PowerKind
  /** Raw hardware name: RAPL zone name (`package-0`), GPU model, chip name,
   *  or battery name (`BAT0`). The UI turns this into a localized label. */
  name: string
  /** Watts, or null when a cumulative counter has only been read once. */
  watts: number | null
  /** GPU board limit, when the driver reports one. */
  limitWatts?: number | null
  batteryPct?: number | null
  batteryState?: BatteryState
  /** Where the number came from, for the row's hover text. */
  detail?: string
}

export interface PowerMetrics {
  /** True when at least one power source was found on the host. */
  available: boolean
  readings: PowerReading[]
}

/** Raw cumulative counters kept between polls, per key. */
export interface EnergySnap {
  energyUj: number
  maxUj: number
  at: number
}
export type PowerSnap = Record<string, EnergySnap>

/** Below this window a delta is mostly the measurement itself (same rule the
 *  CPU percentage follows with MIN_CPU_WINDOW_MS). */
export const MIN_POWER_WINDOW_MS = 1000

/** A reading above this is a counter reset (reboot) mistaken for a wrap, not
 *  a machine drawing that much. The largest server package is under 1 kW. */
const MAX_PLAUSIBLE_WATTS = 2000

function clean(s: string | undefined, max = 64): string {
  return (s ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, max)
}

function finite(v: string | undefined): number | null {
  if (v === undefined) return null
  const n = Number(v.trim())
  return Number.isFinite(n) ? n : null
}

/**
 * Shell commands for the Linux metrics sampler, appended after the other
 * sections. Every line is one self-contained pipeline and optional: a host
 * without powercap, hwmon power sensors, a battery or nvidia-smi simply prints
 * nothing under the marker. `find` rather than a glob because the glob would
 * abort under zsh's default `nomatch` on a host with no powercap.
 */
export function linuxPowerCommands(): string[] {
  return [
    'echo __POWER__',
    `find /sys/class/powercap -maxdepth 2 -name energy_uj 2>/dev/null | while read d; do [ -r "$d" ] || continue; z=\${d%/energy_uj}; echo "RAPL|$z|$(cat "$z/name" 2>/dev/null)|$(cat "$d" 2>/dev/null)|$(cat "$z/max_energy_range_uj" 2>/dev/null)"; done`,
    `find /sys/class/hwmon -maxdepth 2 \\( -name 'power*_input' -o -name 'power*_average' \\) 2>/dev/null | while read f; do [ -r "$f" ] || continue; h=\${f%/*}; echo "HWMON|$(cat "$h/name" 2>/dev/null)|$(basename "$f" 2>/dev/null)|$(cat "$f" 2>/dev/null)"; done`,
    `find /sys/class/power_supply -maxdepth 1 -name 'BAT*' 2>/dev/null | while read b; do [ -d "$b" ] || continue; echo "BAT|\${b##*/}|$(cat "$b/status" 2>/dev/null)|$(cat "$b/capacity" 2>/dev/null)|$(cat "$b/power_now" 2>/dev/null)|$(cat "$b/current_now" 2>/dev/null)|$(cat "$b/voltage_now" 2>/dev/null)"; done`,
    `command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=index,name,power.draw,power.limit --format=csv,noheader,nounits 2>/dev/null | sed 's/^/NV|/'`
  ]
}

function hwmonKind(chip: string): PowerKind {
  return /amdgpu|radeon|nouveau|i915|^xe$/i.test(chip) ? 'gpu' : 'sensor'
}

const KIND_ORDER: Record<PowerKind, number> = {
  cpu: 0,
  psys: 1,
  dram: 2,
  gpu: 3,
  sensor: 4,
  battery: 5
}

function sortReadings(readings: PowerReading[]): PowerReading[] {
  return [...readings].sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id)
  )
}

function finish(readings: PowerReading[]): PowerMetrics {
  const sorted = sortReadings(readings)
  return { available: sorted.length > 0, readings: sorted }
}

function nvidiaNumber(text: string | undefined): number | null {
  if (text === undefined) return null
  // nvidia-smi prints `[N/A]`, `[Not Supported]` or `[Unknown Error]`.
  if (/\[.*\]/.test(text) || !text.trim()) return null
  const n = Number(text.trim())
  return Number.isFinite(n) && n >= 0 ? n : null
}

/**
 * One `nvidia-smi --query-gpu=index,name,power.draw,power.limit` line per GPU.
 *
 * Shared by the SSH/metrics path and the Windows local collector, which both
 * embed this exact query. The name may contain a comma, so the first column is
 * the index and the LAST two are draw and limit; everything between is name.
 */
export function parseNvidiaPowerLines(output: string): PowerReading[] {
  const out: PowerReading[] = []
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim().replace(/^NV\|/, '')
    if (!line) continue
    const cols = line.split(',').map((c) => c.trim())
    if (cols.length < 4) continue
    const index = cols[0]
    const draw = nvidiaNumber(cols[cols.length - 2])
    const limit = nvidiaNumber(cols[cols.length - 1])
    const name = clean(cols.slice(1, cols.length - 2).join(', '), 64) || `GPU ${index}`
    // A card whose driver cannot report draw contributes no row: an absent
    // number is not a zero reading.
    if (draw === null) continue
    out.push({
      id: `gpu:nv:${clean(index, 8) || String(out.length)}`,
      kind: 'gpu',
      name,
      watts: draw,
      ...(limit !== null ? { limitWatts: limit } : {}),
      detail: 'nvidia-smi'
    })
    if (out.length >= 8) break
  }
  return out
}

function batteryStateFromText(status: string): BatteryState {
  const s = status.trim().toLowerCase()
  if (s === 'charging') return 'charging'
  if (s === 'discharging') return 'discharging'
  if (s === 'full') return 'full'
  return 'unknown'
}

/**
 * Parse the Linux `__POWER__` section and compute RAPL watts from `prev`.
 *
 * Returns the readings plus the snapshot the next poll should diff against
 * (null when no cumulative source was present).
 */
export function parsePowerSection(
  output: string,
  prev: PowerSnap | null,
  now: number = Date.now()
): { metrics: PowerMetrics; snap: PowerSnap | null } {
  const readings: PowerReading[] = []
  const snap: PowerSnap = {}
  const seen = new Set<string>()
  /** hwmon power channels keyed by chip + channel, preferring `_input`. */
  const hwmon = new Map<string, { chip: string; channel: string; micro: number; file: string }>()
  const batteries: PowerReading[] = []
  const gpus: PowerReading[] = []

  const uniqueId = (base: string): string => {
    if (!seen.has(base)) {
      seen.add(base)
      return base
    }
    let i = 2
    while (seen.has(`${base}:${i}`)) i++
    const id = `${base}:${i}`
    seen.add(id)
    return id
  }

  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('RAPL|')) {
      const rest = line.slice(5)
      const p1 = rest.indexOf('|')
      const p2 = rest.indexOf('|', p1 + 1)
      const p3 = rest.indexOf('|', p2 + 1)
      if (p1 < 0 || p2 < 0 || p3 < 0) continue
      const zonePath = rest.slice(0, p1)
      const zoneName = clean(rest.slice(p1 + 1, p2), 48)
      const energy = finite(rest.slice(p2 + 1, p3))
      const max = finite(rest.slice(p3 + 1)) ?? 0
      if (energy === null) continue
      // Only the top-level package zones and their DRAM domain are shown:
      // `core`/`uncore` are sub-domains inside the package and counting both
      // would double the CPU figure.
      let kind: PowerKind | null = null
      if (/^package-\d+$/.test(zoneName)) kind = 'cpu'
      else if (zoneName === 'psys') kind = 'psys'
      else if (zoneName === 'dram') kind = 'dram'
      if (!kind) continue
      const id = uniqueId(`rapl:${zoneName}`)
      let watts: number | null = null
      const was = prev?.[id]
      if (was && now > was.at && now - was.at >= MIN_POWER_WINDOW_MS) {
        let delta = energy - was.energyUj
        if (delta < 0 && was.maxUj > 0) delta += was.maxUj
        // A counter that went backwards without a usable wrap range is a reset
        // (reboot); the range-corrected delta above is the only wrap trusted.
        if (delta >= 0) {
          const w = delta / 1_000_000 / ((now - was.at) / 1000)
          if (w <= MAX_PLAUSIBLE_WATTS) watts = w
        }
      }
      snap[id] = { energyUj: energy, maxUj: max, at: now }
      readings.push({
        id,
        kind,
        name: zoneName,
        watts,
        detail: `RAPL ${zonePath.split('/').pop() ?? zoneName}`
      })
    } else if (line.startsWith('HWMON|')) {
      const rest = line.slice(6)
      const p1 = rest.indexOf('|')
      const p2 = rest.indexOf('|', p1 + 1)
      if (p1 < 0 || p2 < 0) continue
      const chip = clean(rest.slice(0, p1), 32) || 'hwmon'
      const file = clean(rest.slice(p1 + 1, p2), 32)
      const micro = finite(rest.slice(p2 + 1))
      if (micro === null || micro <= 0) continue
      const m = /^(power\d+)_(input|average)$/.exec(file)
      if (!m) continue
      const key = `${chip}|${m[1]}`
      const existing = hwmon.get(key)
      // `power1_average` and `power1_input` are the same rail on amdgpu; the
      // input value wins when both exist.
      if (existing && (existing.file.endsWith('_input') || m[2] === 'average')) continue
      hwmon.set(key, { chip, channel: m[1], micro, file })
    } else if (line.startsWith('BAT|')) {
      const rest = line.slice(4).split('|')
      const name = clean(rest[0], 32) || 'BAT'
      const status = rest[1] ?? ''
      const pctNum = finite(rest[2])
      const powerNow = finite(rest[3])
      const currentNow = finite(rest[4])
      const voltageNow = finite(rest[5])
      let watts: number | null = null
      if (powerNow !== null && powerNow > 0) watts = powerNow / 1_000_000
      else if (currentNow !== null && voltageNow !== null && currentNow !== 0 && voltageNow > 0) {
        // current_now is µA, voltage_now is µV: product is picowatts.
        watts = (Math.abs(currentNow) * voltageNow) / 1e12
      }
      batteries.push({
        id: `bat:${name}`,
        kind: 'battery',
        name,
        watts,
        batteryPct: pctNum !== null && pctNum >= 0 && pctNum <= 100 ? Math.round(pctNum) : null,
        batteryState: batteryStateFromText(status),
        detail: 'power_supply'
      })
    } else if (line.startsWith('NV|')) {
      gpus.push(...parseNvidiaPowerLines(line))
    }
  }

  for (const [key, h] of hwmon) {
    readings.push({
      id: `hwmon:${key}`,
      kind: hwmonKind(h.chip),
      name: h.chip,
      watts: h.micro / 1_000_000,
      detail: `hwmon ${h.chip}/${h.file}`
    })
  }
  readings.push(...gpus, ...batteries)

  // Battery-only values are informative for a laptop but are a flow on the
  // battery rail, not a host total; the UI excludes them from the total.
  const metrics = finish(readings)
  return { metrics, snap: Object.keys(snap).length > 0 ? snap : null }
}

/** Windows local: battery rate from root\wmi BatteryStatus and nvidia-smi. */
export interface WindowsBatteryInput {
  name?: string | null
  pct?: number | null
  discharging?: boolean | null
  charging?: boolean | null
  dischargeRateMw?: number | null
  chargeRateMw?: number | null
}

export function parseWindowsPower(
  battery: WindowsBatteryInput | null | undefined,
  gpuPower: string | null | undefined
): PowerMetrics {
  const readings: PowerReading[] = []
  if (battery) {
    const name = clean(battery.name ?? undefined, 32) || 'Battery'
    const discharging = battery.discharging === true || (battery.dischargeRateMw ?? 0) > 0
    const charging = battery.charging === true
    let watts: number | null = null
    let state: BatteryState = 'unknown'
    if (discharging && (battery.dischargeRateMw ?? 0) > 0) {
      watts = (battery.dischargeRateMw ?? 0) / 1000
      state = 'discharging'
    } else if (charging && (battery.chargeRateMw ?? 0) > 0) {
      watts = (battery.chargeRateMw ?? 0) / 1000
      state = 'charging'
    } else if ((battery.pct ?? 0) >= 100) {
      state = 'full'
    }
    if (watts !== null) {
      readings.push({
        id: `bat:${name}`,
        kind: 'battery',
        name,
        watts,
        batteryPct:
          typeof battery.pct === 'number' && battery.pct >= 0 && battery.pct <= 100
            ? Math.round(battery.pct)
            : null,
        batteryState: state,
        detail: 'BatteryStatus'
      })
    }
  }
  if (typeof gpuPower === 'string' && gpuPower.trim()) {
    readings.push(...parseNvidiaPowerLines(gpuPower))
  }
  return finish(readings)
}

/**
 * macOS local: `ioreg -rn AppleSmartBattery` lines.
 *
 * `SystemPowerIn` (mW, Apple Silicon) is the closest thing to a platform total;
 * otherwise Voltage (mV) × InstantAmperage (mA) is the battery rail, negative
 * when discharging. Desktop Macs have no battery and produce no readings.
 */
export function parseDarwinPower(output: string): PowerMetrics {
  const readings: PowerReading[] = []
  if (!output.trim()) return finish(readings)
  const numberOf = (re: RegExp): number | null => {
    const m = re.exec(output)
    if (!m) return null
    const n = Number(m[1])
    return Number.isFinite(n) ? n : null
  }
  const systemMw =
    numberOf(/"SystemPowerIn"\s*=\s*(\d+)/) ?? numberOf(/\bSystemPowerIn\s*=\s*(\d+)/)
  if (systemMw !== null && systemMw > 0) {
    readings.push({
      id: 'psys:apple',
      kind: 'psys',
      name: 'SystemPowerIn',
      watts: systemMw / 1000,
      detail: 'AppleSmartBattery'
    })
  }
  const voltageMv = numberOf(/"Voltage"\s*=\s*(\d+)/)
  const amperageMa =
    numberOf(/"InstantAmperage"\s*=\s*(-?\d+)/) ?? numberOf(/"Amperage"\s*=\s*(-?\d+)/)
  const current = numberOf(/"CurrentCapacity"\s*=\s*(\d+)/)
  const max = numberOf(/"MaxCapacity"\s*=\s*(\d+)/)
  const charging = /"IsCharging"\s*=\s*Yes/i.test(output)
  const external = /"ExternalConnected"\s*=\s*Yes/i.test(output)
  if (voltageMv !== null && amperageMa !== null && voltageMv > 0) {
    // mV × mA = µW.
    const watts = Math.abs(voltageMv * amperageMa) / 1_000_000
    const state: BatteryState = charging
      ? 'charging'
      : amperageMa < 0
        ? 'discharging'
        : external
          ? 'full'
          : 'unknown'
    const pct =
      current !== null && max !== null && max > 0 && max <= 100 && current <= max
        ? Math.round((current / max) * 100)
        : null
    readings.push({
      id: 'bat:apple',
      kind: 'battery',
      name: 'Battery',
      watts,
      batteryPct: pct,
      batteryState: state,
      detail: 'AppleSmartBattery'
    })
  }
  return finish(readings)
}

/**
 * The one number the card headline shows: a measured total where there is one.
 *
 * `psys` (if present) already covers the platform, so it replaces the sum of
 * the parts. Otherwise the parts are summed. Batteries are excluded because a
 * charging battery is power going in, not the machine's draw; only when no
 * other source exists does a discharging battery stand in for the total.
 */
export function powerTotal(readings: readonly PowerReading[]): number | null {
  const measured = readings.filter((r) => r.kind !== 'battery' && r.watts !== null)
  if (measured.length > 0) {
    const psys = measured.filter((r) => r.kind === 'psys')
    const list = psys.length > 0 ? psys : measured
    return list.reduce((sum, r) => sum + (r.watts ?? 0), 0)
  }
  const discharging = readings.filter(
    (r) => r.kind === 'battery' && r.watts !== null && r.batteryState === 'discharging'
  )
  if (discharging.length > 0) return discharging.reduce((sum, r) => sum + (r.watts ?? 0), 0)
  return null
}
