import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { useServerMetrics, type LiveMetrics } from '../../hooks/useServerMetrics'
import { LOCAL_HOST, useActiveServer } from '../../lib/activeHost'
import { useApp } from '../../store/app'
import { clampMonitorRefresh } from '../../../../shared/monitorRefresh'
import type { Server } from '../../types'

interface ActiveHost {
  server: Server | undefined
  metrics: LiveMetrics | null
}

const Ctx = createContext<ActiveHost>({ server: undefined, metrics: null })

/**
 * One poll for the host every panel on screen is showing.
 *
 * The sidebar summary, the monitor panel and the terminal strip all want the
 * same numbers. Each of them used to own a `useServerMetrics` call, which is
 * one SSH exec every two seconds per panel and three copies of the history.
 * The provider is the single subscriber; consumers read the same object.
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
  // Called unconditionally (hooks cannot be conditional). With no active host
  // the poll is switched off and the placeholder only supplies the type; it is
  // never sampled because `active` is false.
  const polled = useServerMetrics(server ?? LOCAL_HOST, server !== undefined, true, intervalMs)
  const value = useMemo<ActiveHost>(
    () => ({ server, metrics: server ? polled : null }),
    [server, polled]
  )
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function ActiveHostMetricsProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const server = useActiveServer()
  return <HostPoller server={server}>{children}</HostPoller>
}

export function useActiveHost(): ActiveHost {
  return useContext(Ctx)
}
