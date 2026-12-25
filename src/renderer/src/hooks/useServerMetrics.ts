import { useEffect, useRef, useState } from 'react'
import { LOCAL_ID, LOCAL_TARGET } from '../../../shared/execTarget'
import type { Server } from '../types'
import { sshHopsFor } from '../lib/ssh'
import { checkResourceAlerts } from '../store/alerts'
import { powerTotal } from '../../../shared/power'
import { useFleet } from '../store/fleet'
import type {HostMetrics, SshAuth} from '../../../shared/ssh'

export interface LiveMetrics {
  cpu: number
  ram: number
  disk: number
  rx: number // bytes/sec
  tx: number
  cpuHistory: number[]
  ramHistory: number[]
  diskHistory: number[]
  rxHistory: number[]
  txHistory: number[]
  /**
   * Per-core history, one 40-point array per core.
   *
   * Kept beside the aggregate so the monitor can answer "is this host busy or
   * is one core pinned" over time rather than in the latest sample only.
   * Empty until the first sample that carried per-core readings.
   */
  coreHistory: number[][]
  /** System power draw history in watts (40 points), from powerTotal when the
   *  host reports any power source. Nulls while a cumulative counter has only
   *  one reading. */
  powerHistory: (number | null)[]
  /** Block I/O rates, derived from the same two samples as rx/tx. */
  diskRead: number
  diskWrite: number
  iops: number
  /** Percentage of wall time at least one I/O was in flight. */
  ioUtil: number
  /** Swap pages in/out per second. */
  swapIn: number
  swapOut: number
  /** Receive+transmit errors and drops per second. */
  netErrs: number
  netDrops: number
  /** Per-interface byte rates, keyed by the name the host printed. */
  ifaceRates: Record<string, { rx: number; tx: number }>
  /** Percentage of transmitted TCP segments that were retransmitted. */
  retransPct: number
  /** The collector's own round trip, milliseconds. Null on a cache hit. */
  latencyMs: number | null
  /** Last detected reboot, epoch ms. Set when uptime went backwards. */
  rebootAt: number | null
  /** New OOM kills observed while this hook was running. */
  oomKills: number
  /** When the most recent of those was observed, epoch ms. */
  oomAt: number | null
  host: HostMetrics | null
  error: string | null
  loading: boolean
}

interface CounterSnapshot {
  rx: number
  tx: number
  errs: number
  drops: number
  read: number
  write: number
  ios: number
  ioMs: number
  swapIn: number
  swapOut: number
  tcpOut: number
  tcpRetrans: number
  uptime: number
  oom: number
  /** Cumulative bytes per interface, for the per-NIC rates. */
  iface: Record<string, { rx: number; tx: number }>
  t: number
}

const LEN = 40
const push = (arr: number[], v: number): number[] => [...arr.slice(1), v]
const asAuth = (a: string): SshAuth => (a === 'password' || a === 'agent' ? a : 'key')

function seed(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 100
  return h
}

function initial(server: Server): LiveMetrics {
  const real = server.demo === false
  const b = seed(server.id)
  const cpu = real ? 0 : 20 + (b % 40)
  const ram = real ? 0 : 45 + (b % 30)
  const disk = real ? 0 : 60 + (b % 25)
  return {
    cpu,
    ram,
    disk,
    rx: 0,
    tx: 0,
    cpuHistory: Array(LEN).fill(cpu),
    ramHistory: Array(LEN).fill(ram),
    diskHistory: Array(LEN).fill(disk),
    rxHistory: Array(LEN).fill(0),
    txHistory: Array(LEN).fill(0),
    coreHistory: [],
    powerHistory: Array(LEN).fill(null),
    diskRead: 0,
    diskWrite: 0,
    iops: 0,
    ioUtil: 0,
    swapIn: 0,
    swapOut: 0,
    netErrs: 0,
    netDrops: 0,
    ifaceRates: {},
    retransPct: 0,
    latencyMs: null,
    rebootAt: null,
    oomKills: 0,
    oomAt: null,
    host: null,
    error: null,
    loading: real
  }
}

function walk(prev: number, min: number, max: number, step: number): number {
  return Math.max(min, Math.min(max, prev + (Math.random() - 0.5) * step))
}

// Live metrics for a server. Real servers are polled over SSH every 2s;
// demo servers use a smooth random walk so the UI still animates.
export function useServerMetrics(
  server: Server,
  active: boolean,
  /**
   * True where a person is looking at THIS host: the Monitor tab and the
   * terminal's monitor strip. False — the default — for the fleet grid, which
   * polls every server at once and must not be able to raise a
   * verification-code dialog per host out of a screen nobody clicked into.
   */
  interactive = false,
  /**
   * Poll interval in milliseconds. Comes from the monitor-refresh setting and
   * is already clamped there; the floor here is a second line of defence for
   * callers that pass nothing sensible.
   */
  intervalMs = 2_000
): LiveMetrics {
  const real = server.demo === false
  const pollMs = Math.max(1_000, Math.round(intervalMs))
  // Lazily built once per mount. `useRef(initial(server))` evaluates the
  // argument on every render, which allocated five 40-element history arrays
  // every two seconds for a value that is immediately discarded.
  const ref = useRef<LiveMetrics | null>(null)
  const state = (): LiveMetrics => (ref.current ??= initial(server))
  const counters = useRef<CounterSnapshot | null>(null)
  const [, tick] = useState(0)
  // Host identity, id + saved-record revision. A different host — or the same
  // host after an edit — starts a fresh sparkline rather than carrying the
  // previous machine's five histories into the new connection.
  const identity = `${server.id}:${server.rev ?? 0}`
  const identityRef = useRef(identity)

  useEffect(() => {
    if (!active) return
    if (identityRef.current !== identity) {
      identityRef.current = identity
      ref.current = initial(server)
      counters.current = null
    }
    let alive = true

    if (real) {
      const cfg = {
        sessionId: `metrics-${server.id}`,
        serverId: server.id,
        host: server.host,
        port: server.port,
        username: server.username,
        auth: asAuth(server.auth),
        cols: 80,
        rows: 24,
        hops: sshHopsFor(server)
      }
      const poll = async (): Promise<void> => {
        // Nobody is looking at a window they cannot see, and a poll is an exec
        // channel on the connection the terminal types over. The Docker and
        // process panels already back off this way; the active host's gauges
        // were the one monitor that kept knocking every two seconds while the
        // app sat minimised. The next tick after the window is shown samples
        // immediately, so nothing stale is on screen for long.
        if (document.visibilityState === 'hidden') return
        /**
         * This machine sends the marker, not a connection config.
         *
         * `isLocalTarget` in main is what decides between the SSH collector
         * and the local one, and it is deliberately exact — a config that
         * merely carries a `local` field must not be mistaken for it, because
         * the difference decides whether a command runs here or on somebody's
         * production host. So the marker is sent as itself rather than mixed
         * into the config above.
         */
        const res = await window.lanifshell?.metrics.sample(
          server.id,
          server.id === LOCAL_ID ? (LOCAL_TARGET as unknown as typeof cfg) : cfg,
          interactive
        )
        if (!alive) return
        const s = state()
        if (res?.ok && res.data) {
          const d = res.data
          const prev = counters.current
          const now = Date.now()
          const dtSec = prev && now > prev.t ? (now - prev.t) / 1000 : 0
          const dtMs = dtSec * 1000
          /**
           * A counter that went backwards means the host rebooted (or the
           * kernel restarted the counter). Treating the difference as a rate
           * would invent a negative one, so it is detected first and every
           * counter starts again from this sample.
           */
          const rebooted =
            prev !== null && prev.uptime > 0 && d.uptime > 0 && d.uptime < prev.uptime - 5
          const rate = (cur: number | null | undefined, was: number): number =>
            dtSec > 0 && cur != null ? Math.max(0, cur - was) / dtSec : 0
          const rx = rate(d.netRx, prev?.rx ?? d.netRx)
          const tx = rate(d.netTx, prev?.tx ?? d.netTx)
          const diskRead = rate(d.diskReadBytes, prev?.read ?? 0)
          const diskWrite = rate(d.diskWriteBytes, prev?.write ?? 0)
          const iops = rate(d.diskIos, prev?.ios ?? 0)
          const ioBusyMs =
            dtMs > 0 && d.diskIoMs != null ? Math.max(0, d.diskIoMs - (prev?.ioMs ?? d.diskIoMs)) : 0
          const ioUtil = dtMs > 0 ? Math.min(100, (ioBusyMs / dtMs) * 100) : 0
          const swapIn = rate(d.swapInPages, prev?.swapIn ?? 0)
          const swapOut = rate(d.swapOutPages, prev?.swapOut ?? 0)
          const netErrs = rate(d.netErrs, prev?.errs ?? 0)
          const netDrops = rate(d.netDrops, prev?.drops ?? 0)
          // One rate per interface, from the same two samples. An interface
          // that appeared since the last poll starts at zero rather than
          // reporting its whole boot-time counter as one interval's traffic.
          const ifaceRates: Record<string, { rx: number; tx: number }> = {}
          for (const st of d.ifaceStats ?? []) {
            const was = prev?.iface[st.name]
            ifaceRates[st.name] = was && dtSec > 0
              ? {
                  rx: Math.max(0, st.rxBytes - was.rx) / dtSec,
                  tx: Math.max(0, st.txBytes - was.tx) / dtSec
                }
              : { rx: 0, tx: 0 }
          }
          const outSegs = rebooted ? 0 : d.tcpOutSegs != null ? Math.max(0, d.tcpOutSegs - (prev?.tcpOut ?? d.tcpOutSegs)) : 0
          const retrans =
            rebooted || d.tcpRetransSegs == null
              ? 0
              : Math.max(0, d.tcpRetransSegs - (prev?.tcpRetrans ?? d.tcpRetransSegs))
          const retransPct = outSegs > 0 ? Math.min(100, (retrans / outSegs) * 100) : s.retransPct
          const oomDelta =
            rebooted || d.oomKills == null
              ? 0
              : Math.max(0, d.oomKills - (prev?.oom ?? d.oomKills))
          const oomKills = rebooted || d.oomKills == null ? 0 : s.oomKills + oomDelta
          counters.current = {
            // A reboot zeroes the kernel's counters, so the new snapshot has to
            // take THIS sample's values rather than the previous ones.
            rx: d.netRx,
            tx: d.netTx,
            errs: rebooted ? (d.netErrs ?? 0) : (d.netErrs ?? prev?.errs ?? 0),
            drops: rebooted ? (d.netDrops ?? 0) : (d.netDrops ?? prev?.drops ?? 0),
            read: rebooted ? (d.diskReadBytes ?? 0) : (d.diskReadBytes ?? prev?.read ?? 0),
            write: rebooted ? (d.diskWriteBytes ?? 0) : (d.diskWriteBytes ?? prev?.write ?? 0),
            ios: rebooted ? (d.diskIos ?? 0) : (d.diskIos ?? prev?.ios ?? 0),
            ioMs: rebooted ? (d.diskIoMs ?? 0) : (d.diskIoMs ?? prev?.ioMs ?? 0),
            swapIn: rebooted ? (d.swapInPages ?? 0) : (d.swapInPages ?? prev?.swapIn ?? 0),
            swapOut: rebooted ? (d.swapOutPages ?? 0) : (d.swapOutPages ?? prev?.swapOut ?? 0),
            tcpOut: rebooted ? (d.tcpOutSegs ?? 0) : (d.tcpOutSegs ?? prev?.tcpOut ?? 0),
            tcpRetrans: rebooted
              ? (d.tcpRetransSegs ?? 0)
              : (d.tcpRetransSegs ?? prev?.tcpRetrans ?? 0),
            uptime: d.uptime,
            oom: rebooted ? (d.oomKills ?? 0) : (d.oomKills ?? prev?.oom ?? 0),
            iface: Object.fromEntries(
              (d.ifaceStats ?? []).map((st) => [st.name, { rx: st.rxBytes, tx: st.txBytes }])
            ),
            t: now
          }
          // A sweep that could not read the CPU or the memory holds the last
          // number the gauge had rather than dropping it to zero. Zero is a
          // perfectly idle machine, and a trough in the sparkline for a probe
          // that failed is a picture of something that did not happen. What
          // the reading actually was — including null — is on `host`, which is
          // what every honest reader of this hook uses.
          const cpu = d.cpu ?? s.cpu
          const ram = d.memPct ?? s.ram
          // Held like cpu and ram: the gauge keeps the last figure it had
          // rather than dropping to zero on one failed probe. What the
          // reading actually was stays on `host`, and the alert path below
          // uses that rather than this.
          const disk = d.diskPct ?? s.disk
          const coreHistory =
            d.cpuCores && d.cpuCores.length > 0
              ? d.cpuCores.map((v, i) => push(s.coreHistory[i] ?? Array(LEN).fill(0), v))
              : s.coreHistory
          const powerWatts = d.power ? powerTotal(d.power.readings) : null
          ref.current = {
            cpu,
            ram,
            disk,
            rx,
            tx,
            cpuHistory: push(s.cpuHistory, cpu),
            ramHistory: push(s.ramHistory, ram),
            diskHistory: push(s.diskHistory, disk),
            rxHistory: push(s.rxHistory, rx),
            txHistory: push(s.txHistory, tx),
            coreHistory,
            powerHistory: [...s.powerHistory.slice(1), powerWatts],
            diskRead,
            diskWrite,
            iops,
            ioUtil,
            swapIn,
            swapOut,
            netErrs,
            netDrops,
            ifaceRates,
            retransPct,
            // A cache hit carries no measurement, so the last real one stays.
            latencyMs: res.rttMs ?? s.latencyMs,
            rebootAt: rebooted ? now - d.uptime * 1000 : s.rebootAt,
            oomKills,
            oomAt: oomDelta > 0 ? now : s.oomAt,
            host: d,
            error: null,
            loading: false
          }
          // Evaluated from samples that are already being collected, so
          // alerting never adds SSH load of its own.
          // A disk of null rather than 0 when df reported nothing: see
          // checkResourceAlerts. 0 would read as an empty disk and clear a
          // real alert.
          checkResourceAlerts(server.id, server.name, {
            // The raw reading, not the held display value above: the gauge may
            // keep showing the last number it had, but nothing may raise or
            // resolve on a measurement that did not happen.
            cpu: d.cpu ?? null,
            ram: d.memPct ?? null,
            // Was `diskTotal > 0 ? diskPct : null`, which asked the same
            // question sideways. diskPct is null when it was not measured.
            disk: d.diskPct,
            // Both already null when the host could not answer; passing them
            // through unchanged is the point. `?? null` covers a sample taken
            // by an older build of main, where the fields do not exist at all —
            // which is "not measured", not "fine".
            inode: d.inodePct ?? null,
            load: d.load1 === null || d.load1 === undefined ? null : d.load1 / Math.max(1, d.cores)
          })
          // Publish capacity so the Fleet Monitor can total the estate without
          // sampling anything itself.
          useFleet.getState().report(server.id, d)
        } else {
          ref.current = { ...s, error: res?.error ?? 'unavailable', loading: false }
        }
        tick((n) => n + 1)
      }
      // Chained rather than on a fixed interval: when a link is slow, an
      // interval queues polls faster than they finish, and each queued poll is
      // another exec channel on the same connection the terminal types over.
      // Waiting for one to land before scheduling the next keeps at most one
      // outstanding.
      let timer: ReturnType<typeof setTimeout> | null = null
      const loop = async (): Promise<void> => {
        await poll()
        if (!alive) return
        timer = setTimeout(() => void loop(), pollMs)
      }
      void loop()
      return () => {
        alive = false
        if (timer) clearTimeout(timer)
      }
    }

    // Demo random walk.
    const iv = setInterval(() => {
      if (document.visibilityState === 'hidden') return
      const s = state()
      const cpu = walk(s.cpu, 3, 96, 14)
      const ram = walk(s.ram, 30, 92, 5)
      const disk = walk(s.disk, s.disk - 0.1, 95, 0.3)
      const rx = walk(s.rx || 2_000_000, 200_000, 9_000_000, 2_000_000)
      const tx = walk(s.tx || 600_000, 80_000, 3_000_000, 800_000)
      ref.current = {
        ...s,
        cpu,
        ram,
        disk,
        rx,
        tx,
        cpuHistory: push(s.cpuHistory, cpu),
        ramHistory: push(s.ramHistory, ram),
        diskHistory: push(s.diskHistory, disk),
        rxHistory: push(s.rxHistory, rx),
        txHistory: push(s.txHistory, tx)
      }
      tick((n) => n + 1)
    }, pollMs)
    return () => {
      alive = false
      clearInterval(iv)
    }
    // `server.rev` and not just `server.id`: editing a connection bumps the
    // revision while the id stays the same, and the poll closure captured the
    // old host, port and credential at mount. The terminal redialled on the
    // revision; the gauges kept reporting the machine the record used to name.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, real, server.id, server.rev, interactive, pollMs])

  return state()
}
