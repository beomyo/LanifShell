import { useEffect, useState } from 'react'
import type { CapacityReport } from '../../../shared/capacity'

export interface CapacityState {
  report: CapacityReport | null
  loading: boolean
  /** Why there is no report, when the bridge answered but the store could not. */
  error: string | null
  /** True when this build's preload has no capacity bridge at all. */
  unavailable: boolean
}

/**
 * The stored trends for one host.
 *
 * One read on open, one when the window changes, and one every five minutes:
 * the samples behind it arrive on the fleet sampler's own schedule, so asking
 * faster than that only re-reads the same rows. A manual `nonce` is for the
 * refresh button — it means "look again", not "collect again".
 */
export function useCapacityReport(
  hostId: string | null,
  windowDays: number,
  visible: boolean,
  nonce = 0
): CapacityState {
  const [state, setState] = useState<CapacityState>({
    report: null,
    loading: false,
    error: null,
    unavailable: false
  })

  useEffect(() => {
    if (!hostId || !visible) return
    const bridge = window.lanifshell?.capacity
    if (typeof bridge?.trends !== 'function') {
      setState((s) => ({ ...s, unavailable: true, loading: false }))
      return
    }
    let live = true
    // A previous host's forecast must not sit under the new host's gauges
    // while the read is in flight — that is a wrong sentence, not a stale one.
    setState({ report: null, loading: true, error: null, unavailable: false })
    const read = (): void => {
      void bridge
        .trends(hostId, windowDays)
        .then((report) => {
          if (!live) return
          setState({
            report,
            loading: false,
            error: report === null ? 'the history store is unavailable' : null,
            unavailable: false
          })
        })
        .catch((e: unknown) => {
          if (!live) return
          setState((s) => ({
            ...s,
            loading: false,
            error: e instanceof Error ? e.message : String(e)
          }))
        })
    }
    read()
    const timer = setInterval(read, 5 * 60 * 1000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [hostId, windowDays, visible, nonce])

  return state
}
