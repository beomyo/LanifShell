// Terminal-side state the Files pane and the follow-folder control read, kept
// in a tiny external store instead of the app store.
//
// These values change from a terminal's OUTPUT PARSER, not from a click: OSC 7
// rewrites the cwd on every prompt, OSC 133 flips the "at a prompt" flag at
// every prompt and every command boundary. Writing them into the app store
// meant a new state object on each report, and zustand notifies every
// subscriber of that store — so every `cd`, every prompt, every command start
// re-rendered the whole workspace shell and every Files pane in the window.
// In a window that also holds a live terminal, that is exactly the kind of
// background main-thread work that makes typing feel laggy.
//
// Here only the subscribers of the ONE pane that changed are notified, and the
// terminal hook subscribes to nothing: it writes. The Files pane reads through
// `useSyncExternalStore` scoped to its active pane id, so a prompt in another
// tab does not touch it at all. The store's persisted `tabSession` / `tabCwd`
// maps stay as the saved copy (tabCwd travels across restarts, and duplicateTab
// reads it); nothing live reads them any more.

import { useCallback, useSyncExternalStore } from 'react'

type Listener = () => void

interface PaneValues {
  session: string | undefined
  cwd: string | undefined
  prompt: boolean | undefined
}

const EMPTY: PaneValues = { session: undefined, cwd: undefined, prompt: undefined }
const values = new Map<string, PaneValues>()
/** Subscribers keyed by pane id. */
const byPane = new Map<string, Set<Listener>>()

function record(paneId: string): PaneValues {
  return values.get(paneId) ?? EMPTY
}

function notify(paneId: string): void {
  const set = byPane.get(paneId)
  if (set) for (const l of set) l()
}

function update(paneId: string, patch: Partial<PaneValues>): void {
  const cur = record(paneId)
  const next = { ...cur, ...patch }
  if (next.session === cur.session && next.cwd === cur.cwd && next.prompt === cur.prompt) return
  if (
    next.session === undefined &&
    next.cwd === undefined &&
    next.prompt === undefined
  ) {
    values.delete(paneId)
  } else {
    values.set(paneId, next)
  }
  notify(paneId)
}

export const paneTerminal = {
  session: (paneId: string | undefined): string | undefined =>
    paneId ? record(paneId).session : undefined,
  cwd: (paneId: string | undefined): string | undefined => (paneId ? record(paneId).cwd : undefined),
  prompt: (paneId: string | undefined): boolean | undefined =>
    paneId ? record(paneId).prompt : undefined,
  setSession: (paneId: string, session: string | undefined): void => update(paneId, { session }),
  setCwd: (paneId: string, cwd: string | undefined): void => update(paneId, { cwd }),
  setPrompt: (paneId: string, prompt: boolean | undefined): void => update(paneId, { prompt }),
  /** Drop every value for a pane whose terminal is gone. */
  clear: (paneId: string): void => {
    if (!values.has(paneId)) return
    values.delete(paneId)
    notify(paneId)
  },
  /** Subscribe to one pane's values; returns the unsubscribe. */
  subscribePane: (paneId: string, cb: Listener): (() => void) => {
    let set = byPane.get(paneId)
    if (!set) {
      set = new Set()
      byPane.set(paneId, set)
    }
    set.add(cb)
    return () => {
      set.delete(cb)
      if (set.size === 0) byPane.delete(paneId)
    }
  },
}

/** Re-render only when this pane's session id changes. */
export function usePaneSession(paneId: string | undefined): string | undefined {
  const subscribe = useCallback(
    (cb: Listener) => (paneId ? paneTerminal.subscribePane(paneId, cb) : () => {}),
    [paneId]
  )
  return useSyncExternalStore(
    subscribe,
    () => paneTerminal.session(paneId),
    () => paneTerminal.session(paneId)
  )
}

/** Re-render only when this pane's reported cwd changes. */
export function usePaneCwd(paneId: string | undefined): string | undefined {
  const subscribe = useCallback(
    (cb: Listener) => (paneId ? paneTerminal.subscribePane(paneId, cb) : () => {}),
    [paneId]
  )
  return useSyncExternalStore(
    subscribe,
    () => paneTerminal.cwd(paneId),
    () => paneTerminal.cwd(paneId)
  )
}

/** Re-render only when this pane's at-prompt flag changes. */
export function usePanePrompt(paneId: string | undefined): boolean | undefined {
  const subscribe = useCallback(
    (cb: Listener) => (paneId ? paneTerminal.subscribePane(paneId, cb) : () => {}),
    [paneId]
  )
  return useSyncExternalStore(
    subscribe,
    () => paneTerminal.prompt(paneId),
    () => paneTerminal.prompt(paneId)
  )
}
