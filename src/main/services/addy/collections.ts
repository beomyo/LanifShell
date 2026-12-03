import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { atomicWriteFileSync } from '../atomicWrite'
import { dataFileExists, loadData, saveData } from '../store'
import { AddyError } from './sidecar'
import { SYNCED_COLLECTIONS, type SyncedCollection } from '../../../shared/addy'
import { DEFAULT_CHECK } from '../../../shared/httpMonitor'
import { markArrivals, markHostKeyArrivals } from '../syncTrust'
import type { HeldKind } from '../../../shared/addy'

/**
 * Where each synced collection actually lives on this machine.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS A REGISTRY AND NOT A SWITCH STATEMENT
 * ---------------------------------------------------------------------------
 *
 * `SYNCED_COLLECTIONS` is the protocol's list and `internal/protocol/
 * collections.go` is its other half. Neither says where the bytes come from,
 * and the natural way to write the engine — a `switch` with a `default: break`
 * — makes a collection nobody wired indistinguishable from one deliberately
 * left out. That is the same defect `NOT_SYNCED` exists to prevent on the
 * other side of the line, and it is worse here: a missing case means a
 * collection that silently never syncs, with no error, until somebody notices
 * their databases never reached the second laptop.
 *
 * So every name in `SYNCED_COLLECTIONS` must appear either in `SOURCES` or in
 * `PENDING` with a reason.
 *
 * ---------------------------------------------------------------------------
 * BYTES, NOT OBJECTS
 * ---------------------------------------------------------------------------
 *
 * A source reads and writes a `Buffer`, and the engine seals whatever it is
 * handed without looking inside. That is what lets `vault` travel at all: it
 * is `lanifshell-vault.json` verbatim, already ciphertext under the user's master
 * password, and nothing in the sync path may open it. Treating one collection
 * as bytes and the rest as JSON would have meant a second code path for the
 * one collection where a mistake is unrecoverable.
 */

export interface CollectionSource {
  /** The local bytes, or `null` when this machine has nothing to send.
   *
   *  `null` is not an empty value: an empty `servers` array is a real state a
   *  user can reach by deleting their last server, and pushing it is correct.
   *  `null` means the key or file is absent, which is "this machine has never
   *  had one" — and pushing THAT over another device's data is the mistake. */
  read(): Buffer | null
  /** Apply an inbound copy. Throws rather than half-writing. */
  write(body: Buffer): void
  /** True when applying this needs the renderer told, because the renderer
   *  holds the same data in memory and will otherwise write its stale copy
   *  back over the top on its next save. */
  readonly inRendererStore?: boolean
}

const userFile = (name: string): string => join(app.getPath('userData'), name)

/**
 * One key inside `lanifshell-data.json`.
 *
 * Eleven of the sixteen collections live in that one blob, which the RENDERER
 * owns: it holds the whole thing in a zustand store and writes all of it on
 * every change. So applying an inbound copy has two halves, and the second is
 * not optional — see `inRendererStore`. Writing the file alone would be undone
 * by the renderer's next keystroke.
 */
function blobKey(key: string): CollectionSource {
  /**
   * The blob, or a refusal.
   *
   * `loadData` answers null for BOTH "there is no file" and "the file and its
   * backup are corrupt", which is right for the renderer — it starts clean
   * either way — and dangerous here, where the answer decides whether to
   * write. A corrupt file read as "this machine has nothing", so every
   * collection was adopted from the relay and the blob was rebuilt from an
   * empty object: `settings`, `tabs`, `activeWorkspaceId` and every other key
   * with no relay copy were destroyed, along with the module state, the vault
   * auto-lock and the local-terminal kill switch. `saveData` copies the
   * corrupt file to the backup on its way past, so the one good copy went too.
   */
  const blobOrRefuse = (): Record<string, unknown> | null => {
    const data = loadData() as Record<string, unknown> | null
    if (data) return data
    if (dataFileExists()) {
      throw new AddyError('config-invalid', { key: 'main.addy.collections.dataUnreadable' })
    }
    return null
  }

  return {
    inRendererStore: true,
    read(): Buffer | null {
      const data = blobOrRefuse()
      if (!data || !(key in data)) return null
      return Buffer.from(JSON.stringify(data[key]), 'utf8')
    },
    write(body: Buffer): void {
      const data = blobOrRefuse() ?? {}
      // Parsed here rather than spliced as text: a body that is not JSON is a
      // corrupt object, and finding that out now is better than writing it
      // into the file every panel reads.
      const value = JSON.parse(body.toString('utf8'))
      data[key] = value
      saveData(data)

      /**
       * AND CHECK IT LANDED. `saveData` swallows every failure into a
       * `console.error` — correct for the renderer, which must not lose a
       * window because a save failed — and it makes this function's own
       * contract ("throws rather than half-writing") a lie.
       *
       * The consequence was not a missing write, it was an inverted one. The
       * engine recorded agreement for a pull that never reached disk, so the
       * next pass saw a local edit and no remote one and PUSHED the stale copy
       * over the account. Another device's work deleted everywhere, because a
       * disk was full, and the only trace a console line nobody reads.
       */
      const back = loadData() as Record<string, unknown> | null
      if (!back || JSON.stringify(back[key]) !== JSON.stringify(value)) {
        throw new AddyError('internal', {
          key: 'main.addy.collections.writeFailed',
          vars: { collection: key }
        })
      }
      awaitingReload.set(key, Date.now())
    }
  }
}

/**
 * Keys sync wrote into `lanifshell-data.json` that the renderer has not read back
 * yet, with when.
 *
 * THE RENDERER'S RELOAD IS ASYNCHRONOUS, so being told is not the same as
 * being up to date. `applied()` sends an event; the renderer answers by asking
 * for the file and only then replaces its copy. A save already queued in that
 * window — the 400 ms debounce after any change — carries the PRE-sync value,
 * lands first, and the reload then reads the revert back as the truth. The
 * next pass pushes it to every device as an ordinary local edit.
 */
const awaitingReload = new Map<string, number>()
/** ponytail: a fixed bound, so a renderer that never reloads (no window, a
 *  listener not yet attached) cannot pin a key to the synced copy for the rest
 *  of the session; an acknowledgement from the renderer would make it exact. */
const RELOAD_GRACE_MS = 10_000

/**
 * A renderer save, with every key sync wrote since the renderer last read the
 * file put back to what is on disk. Called by main's `data:save` before it
 * writes: whatever the renderer sent for those keys predates the sync write.
 * Everything else in the save is the renderer's, untouched.
 */
export function holdSyncedKeys(incoming: unknown): unknown {
  const now = Date.now()
  for (const [key, at] of awaitingReload) if (now - at > RELOAD_GRACE_MS) awaitingReload.delete(key)
  if (awaitingReload.size === 0 || !incoming || typeof incoming !== 'object') return incoming
  const disk = loadData() as Record<string, unknown> | null
  if (!disk) return incoming
  const held: Record<string, unknown> = { ...(incoming as Record<string, unknown>) }
  for (const key of awaitingReload.keys()) if (key in disk) held[key] = disk[key]
  return held
}

/** The renderer read the file (`data:load`), so what it holds from here on is
 *  at least as new as anything sync wrote. */
export function rendererReloaded(): void {
  awaitingReload.clear()
}

/** A whole file in userData, carried verbatim. */
function wholeFile(name: string): CollectionSource {
  return {
    read(): Buffer | null {
      const path = userFile(name)
      return existsSync(path) ? readFileSync(path) : null
    },
    write(body: Buffer): void {
      // Temp-then-rename, like every other writer of these files. A truncated
      // vault is the worst outcome available here.
      //
      // Through a string because that is what the shared writer takes, which
      // is exact for these three: all of them are JSON text, and a UTF-8 round
      // trip of UTF-8 is the same bytes. It would NOT be exact for arbitrary
      // binary, so a future binary collection needs a buffer-taking writer
      // rather than this function with its eyes shut.
      atomicWriteFileSync(userFile(name), body.toString('utf8'))
    }
  }
}

/**
 * `servers`, arriving disconnected.
 *
 * `Server.status` is live state about a socket THIS machine holds. It sits on
 * the server record because that is where the sidebar draws it from, and the
 * record is saved into `lanifshell-data.json` — which is how a connection ended
 * up inside a synced collection without anyone deciding it should be.
 *
 * A second device imported the estate and every indicator was green while
 * nothing was connected and monitoring was empty. Those were the first
 * device's sockets, drawn on the second device's screen, and a status
 * indicator that is green for a machine you have never dialled is worse than
 * none: the one widget whose whole job is "is this up" answering confidently
 * and wrongly.
 *
 * `offline` rather than absent, because the type has four states and none of
 * them means "no opinion" — and because it is the true one for a machine this
 * process has no connection to, which is what it has a moment after a sync.
 *
 * Only the WRITE side. Stripping the field on `read()` as well would stop a
 * connect and a disconnect churning the collection, but it would also make
 * this device's payload permanently unequal to the one every device on an
 * older build pushes — and the engine compares bytes, so that is a conflict
 * copy per pass for as long as the fleet is mixed.
 * ponytail: status still travels outbound; strip on read too once no shipped
 * build sends it.
 */
function serversSource(): CollectionSource {
  const inner = blobKey('servers')
  return {
    inRendererStore: true,
    read: () => inner.read(),
    write(body: Buffer): void {
      const value: unknown = JSON.parse(body.toString('utf8'))
      // Not an array is not this function's problem to fix: `blobKey.write`
      // parses it too and the file it lands in is the one every panel reads,
      // so a shape nobody expects should arrive intact and be found, not be
      // quietly reshaped here.
      if (!Array.isArray(value)) {
        inner.write(body)
        return
      }
      const landed = value.map((sv) => ({ ...(sv as Record<string, unknown>), status: 'offline' }))
      inner.write(Buffer.from(JSON.stringify(landed), 'utf8'))
    }
  }
}


/** The local copy of a blob collection as records, or nothing. */
function parseList(buf: Buffer | null): Record<string, unknown>[] {
  if (!buf) return []
  try {
    const v: unknown = JSON.parse(buf.toString('utf8'))
    return Array.isArray(v) ? v.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object') : []
  } catch {
    return []
  }
}

/**
 * `env`, never shrinking.
 *
 * Each pointer says "this vault entry's value was written into a file on that
 * server", and its one job on this device is redaction: values an agent reads
 * back from that host are blanked if they match. Nothing on a device removes
 * a pointer — `registerEnvSecret` only adds — so the only way one disappeared
 * was a synced copy without it, and a device on the account could switch off
 * redaction of AI output everywhere by pushing an empty list. So an inbound
 * copy is the UNION of what arrived and what is here. Redacting a value that
 * is no longer written anywhere costs nothing; failing to redact one that is
 * costs the secret.
 */
function envSource(): CollectionSource {
  const inner = wholeFile('lanifshell-env-secrets.json')
  return {
    read: () => inner.read(),
    write(body: Buffer): void {
      const incoming: unknown = JSON.parse(body.toString('utf8'))
      if (!Array.isArray(incoming)) {
        inner.write(body)
        return
      }
      const same = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
        a.serverId === b.serverId && a.vaultEntryId === b.vaultEntryId && a.slot === b.slot && a.fieldKey === b.fieldKey
      const merged = [...incoming]
      for (const ref of parseList(inner.read())) {
        if (!merged.some((r) => r && typeof r === 'object' && same(r as Record<string, unknown>, ref))) merged.push(ref)
      }
      inner.write(Buffer.from(JSON.stringify(merged), 'utf8'))
    }
  }
}

/**
 * `httpChecks`, without the two settings that are about THIS machine.
 *
 * Every device runs every enabled check, so a synced check is a request this
 * machine makes on its own, from its own network, on a timer. `intervalSec`
 * arrives clamped to between the default and a day: nothing this app creates
 * runs more often than the default, and a value of 1 from another device would
 * make every machine on the account fetch a URL every second — from inside
 * whatever network each one is on. `insecureTls` is never taken from another
 * device at all: whether to skip certificate checks is decided per machine,
 * and this machine's own answer, by id, is kept (off for a check it has never
 * had). Write side only, for the reason `serversSource()` gives.
 */
function httpChecksSource(): CollectionSource {
  const inner = blobKey('httpChecks')
  return {
    inRendererStore: true,
    read: () => inner.read(),
    write(body: Buffer): void {
      const value: unknown = JSON.parse(body.toString('utf8'))
      if (!Array.isArray(value)) {
        inner.write(body)
        return
      }
      const local = new Map(parseList(inner.read()).map((c) => [c.id, c.insecureTls === true]))
      const landed = value.map((raw) => {
        if (!raw || typeof raw !== 'object') return raw
        const check = { ...(raw as Record<string, unknown>) }
        const n = Number(check.intervalSec)
        check.intervalSec = Number.isFinite(n) ? Math.min(Math.max(n, DEFAULT_CHECK.intervalSec), 86_400) : DEFAULT_CHECK.intervalSec
        if (local.get(check.id)) check.insecureTls = true
        else delete check.insecureTls
        return check
      })
      inner.write(Buffer.from(JSON.stringify(landed), 'utf8'))
    }
  }
}

/**
 * A collection whose records can steer a credential, marked as it lands.
 *
 * Before the inbound copy is written, every destination or credential pointer
 * that arrives different from this device's copy is recorded in
 * services/syncTrust.ts, and held there until a person on this device
 * confirms it. Marked FIRST and by the same call, so a mark that cannot be
 * saved throws and the copy does not land unmarked — "throws rather than
 * half-writing", applied to the one half that matters for safety.
 */
function marking(kind: HeldKind, inner: CollectionSource): CollectionSource {
  return {
    inRendererStore: inner.inRendererStore,
    read: () => inner.read(),
    write(body: Buffer): void {
      const incoming: unknown = JSON.parse(body.toString('utf8'))
      if (Array.isArray(incoming)) markArrivals(kind, parseList(inner.read()), incoming)
      inner.write(body)
    }
  }
}

/** `knownHosts`, with every entry sync adds or changes marked the same way. */
function knownHostsSource(): CollectionSource {
  const inner = wholeFile('lanifshell-known-hosts.json')
  const parse = (b: Buffer | null): unknown => {
    try {
      return b ? JSON.parse(b.toString('utf8')) : {}
    } catch {
      return {}
    }
  }
  return {
    read: () => inner.read(),
    write(body: Buffer): void {
      markHostKeyArrivals(parse(inner.read()), JSON.parse(body.toString('utf8')))
      inner.write(body)
    }
  }
}

export const SOURCES: Partial<Record<SyncedCollection, CollectionSource>> = {
  apiCollections: blobKey('apiCollections'),
  apiWorkspace: blobKey('apiWorkspace'),
  cicdConnections: marking('cicd', blobKey('cicdConnections')),
  databases: marking('database', blobKey('databases')),
  folders: blobKey('folders'),
  httpChecks: httpChecksSource(),
  monitorGroups: blobKey('monitorGroups'),
  servers: marking('server', serversSource()),
  tunnels: blobKey('tunnels'),
  workspaces: blobKey('workspaces'),

  // Opaque. Already ciphertext under the master password, and the recovery
  // phrase is not a skeleton key for it — two secrets, each doing the job it
  // was designed for. Nothing in this path opens it.
  vault: wholeFile('lanifshell-vault.json'),
  // Hostnames and their key fingerprints. Syncing it is what stops a second
  // machine asking about every host in the estate as though it were new,
  // which is the prompt people learn to click through — for hosts this device
  // already agrees about. An entry it never accepted is marked as it lands,
  // and knownhosts.ts asks about it like any other first sighting.
  knownHosts: knownHostsSource(),
  // WHICH environment variables were registered as secret-bearing and what
  // they point at — not the values, which are in the keychain and machine
  // bound. The pointers are what a second machine needs.
  env: envSource()
}

/**
 * Named in the protocol, not carried yet, each with the reason.
 *
 * A REASON IS MANDATORY here for the same argument `NOT_SYNCED` makes: "we did
 * not get to it" and "this cannot be carried yet" look identical in a list of
 * names, and only one of them is a decision.
 */
export const PENDING: Partial<Record<SyncedCollection, string>> = {
  // There is no local store to read. The provisioning manifest is M6 work and
  // its format was deliberately designed early so this needs no protocol
  // change when it arrives — see docs/plans/addy.md. Wiring a source now would
  // mean inventing the file it reads.
  manifest:
    'hot-device provisioning has no local store yet; the collection name is reserved so M6 needs no protocol change',
  // Addy's own: what the user CALLS each device, keyed on pub_sign. Nothing
  // writes it because nothing can rename a device yet. The collection exists
  // because the roster label is a birth name and entries are immutable, so the
  // rename has to live somewhere that a rotation re-seals.
  deviceNames:
    'no rename affordance exists yet, so there is nothing local to carry; the roster label stands in until there is'
}

/** Every name accounted for, or the build fails. Exported for the test. */
export function unaccountedCollections(): string[] {
  return SYNCED_COLLECTIONS.filter((c) => !(c in SOURCES) && !(c in PENDING))
}
