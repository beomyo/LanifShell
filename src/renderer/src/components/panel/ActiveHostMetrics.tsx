import { createContext, useContext, useMemo, useRef, type ReactNode } from 'react'
import { useServerMetrics, type LiveMetrics } from '../../hooks/useServerMetrics'
import { LOCAL_HOST, useActiveServer } from '../../lib/activeHost'
import { useApp } from '../../store/app'
import { useUi } from '../../store/ui'
import { clampMonitorRefresh } from '../../../../shared/monitorRefresh'
import type { Server } from '../../types'

interface ActiveHost {
  server: Server | undefined
  metrics: LiveMetrics | null
}

/**
 * Three views of the same poll, split so a hidden panel does not pay for it.
 *
 * The poll itself is one per window — every panel used to own a
 * `useServerMetrics` call, which was one SSH exec every two seconds per panel.
 * But handing the ticking metrics to every consumer meant anything under this
 * provider that only needed the server re-rendered on every sample, and the
 * Monitor panel — kept mounted behind `display: none` once visited — rebuilt its
 * process table, login lists and cards every two seconds while the user was in
 * a terminal. The terminal is on the same main thread, so that work showed up
 * as typing lag. Three contexts keep each consumer on the smallest slice it
 * actually draws:
 *
 *  - ServerCtx: the server record only. Docker, processes and login history
 *    poll on their own (paused when hidden) and never need the live sample.
 *  - LiveCtx: the sidebar gauges, which are always on screen.
 *  - MonitorCtx: the Monitor panel's metrics. Frozen while the Monitor view is
 *    hidden, so a background panel has nothing to reconcile. It snaps to the
 *    live sample the moment the view is shown.
 */
const ServerCtx = createContext<Server | undefined>(undefined)
const LiveCtx = createContext<ActiveHost>({ server: undefined, metrics: null })
const MonitorCtx = createContext<ActiveHost>({ server: undefined, metrics: null })

/**
 * One poll for the host every panel on screen is showing.
 *
 * The sidebar summary, the monitor panel and the terminal strip all want the
 * same numbers. The provider is the single subscriber; consumers read the same
 * object.
 *
 * The poller is NOT keyed on the server. This component wraps the sidebar and
 * the whole workspace panel, so remounting it to get a fresh history would
 * unmount every open terminal under it — the scrollback loss the pane design
 * exists to prevent. Host changes reset the history inside `useServerMetrics`
 * instead, keyed on the record's id and revision.
 */
function HostPoller({
  server,
  children
}: {
  server: Server | undefined
  children: ReactNode
}): React.JSX.Element {
  const intervalMs = useApp((s) => clampMonitorRefresh(s.settings.monitorRefreshMs))
  const centerView = useUi((s) => s.centerView)
  const monitorVisible = centerView === 'monitor'
  // Called unconditionally (hooks cannot be conditional). With no active host
  // the poll is switched off and the placeholder only supplies the type; it is
  // never sampled because `active` is false.
  const polled = useServerMetrics(server ?? LOCAL_HOST, server !== undefined, true, intervalMs)
  // The last sample actually shown on the Monitor view, kept beside the server
  // it belongs to: a tab switch while the view is hidden must not hand the new
  // host the old host's numbers.
  const shown = useRef<{ server: Server | undefined; metrics: LiveMetrics | null } | null>(null)
  if (monitorVisible) shown.current = { server, metrics: polled }
  const monitorMetrics =
    monitorVisible
      ? polled
      : shown.current && shown.current.server === server
        ? shown.current.metrics
        : null
  const liveValue = useMemo<ActiveHost>(
    () => ({ server, metrics: server ? polled : null }),
    [server, polled]
  )
  const monitorValue = useMemo<ActiveHost>(
    () => ({ server, metrics: server ? monitorMetrics : null }),
    [server, monitorMetrics]
  )
  return (
    <ServerCtx.Provider value={server}>
      <LiveCtx.Provider value={liveValue}>
        <MonitorCtx.Provider value={monitorValue}>{children}</MonitorCtx.Provider>
      </LiveCtx.Provider>
    </ServerCtx.Provider>
  )
}

export function ActiveHostMetricsProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const server = useActiveServer()
  return <HostPoller server={server}>{children}</HostPoller>
}

/** The active host's server record, without the two-second sample beside it. */
export function useActiveHostServer(): Server | undefined {
  return useContext(ServerCtx)
}

/** The live sample: sidebar gauges. Ticks every poll. */
export function useActiveHost(): ActiveHost {
  return useContext(LiveCtx)
}

/** The Monitor panel's view: frozen while that view is hidden. */
export function useActiveMonitorHost(): ActiveHost {
  return useContext(MonitorCtx)
}
