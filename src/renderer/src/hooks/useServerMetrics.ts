import { useEffect, useRef, useState } from 'react'
import { LOCAL_ID, LOCAL_TARGET } from '../../../shared/execTarget'
import type { Server } from '../types'
import { sshHopsFor } from '../lib/ssh'
import { checkResourceAlerts } from '../store/alerts'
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
  host: HostMetrics | null
  error: string | null
  loading: boolean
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
  const net = useRef<{ rx: number; tx: number; t: number } | null>(null)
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
      net.current = null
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
          let rx = 0
          let tx = 0
          const now = Date.now()
          if (net.current) {
            const dt = (now - net.current.t) / 1000
            if (dt > 0) {
              rx = Math.max(0, (d.netRx - net.current.rx) / dt)
              tx = Math.max(0, (d.netTx - net.current.tx) / dt)
            }
          }
          net.current = { rx: d.netRx, tx: d.netTx, t: now }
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
