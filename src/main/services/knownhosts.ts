import { app } from 'electron'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { readOpenSshKnownHosts, lookupInKnownHosts, canonicalHostname } from './opensshKnownHosts'
import { atomicWriteFileSync } from './atomicWrite'
import { clearHostKeyMark, hostKeyExpected } from './syncTrust'

// Trust-on-first-use host key checking. Without this, ssh2 accepts any host
// key presented, so a machine-in-the-middle on the path to a server can
// capture the session and any credentials sent over it.

const FILE = join(app.getPath('userData'), 'lanifshell-known-hosts.json')

export interface KnownHost {
  id: string // "host:port"
  fingerprint: string
  addedAt: string
}

type HostMap = Record<string, KnownHost>

/**
 * Which question the window should draw.
 *
 * `revoked` and the four trust-on-first-use variants need one explanation each;
 * `changed` is the only one that can be answered two ways — keep refusing, or
 * replace what this device trusted. The distinction lives here rather than in a
 * pre-composed sentence because the renderer owns the wording and the styling.
 */
export type HostKeyPromptKind =
  | 'unknown'
  | 'recognised'
  | 'otherKey'
  | 'shared'
  | 'changed'
  | 'revoked'

export interface HostKeyQuestion {
  kind: HostKeyPromptKind
  id: string
  fingerprint: string
  /** The fingerprint this device already trusts. Only for `changed`. */
  trusted?: string
  /** The name OpenSSH records the host under. Only for `recognised`. */
  resolvedHost?: string
  /** False for a background caller, which is never offered Replace. */
  person: boolean
}

/**
 * The window's answer.
 *
 * `null` means there was no window to ask in, which is a refusal for the same
 * reason Cancel is but is reported differently to the waiting connection —
 * "nobody could be asked" is not "somebody said no".
 */
export type HostKeyAnswer = 'trust' | 'replace' | 'cancel' | null

export type HostKeyPrompter = (q: HostKeyQuestion) => Promise<HostKeyAnswer>

let hostKeyPrompter: HostKeyPrompter | null = null

/**
 * Installed by main, which owns the window and the reply channel.
 *
 * A dialog drawn by the renderer rather than an OS message box: the native
 * prompt ignored the app's theme entirely, which on a dark UI meant a white
 * system sheet for the one question a first connection always asks. Without a
 * prompter — a headless test, a process with no window yet — every question is
 * refused, exactly as it was when `askInWindow` found no window.
 */
export function setHostKeyPrompter(p: HostKeyPrompter): void {
  hostKeyPrompter = p
}

async function ask(q: HostKeyQuestion): Promise<HostKeyAnswer> {
  if (!hostKeyPrompter) return null
  try {
    return await hostKeyPrompter(q)
  } catch {
    // A renderer that went away mid-question refused it.
    return 'cancel'
  }
}

function read(): HostMap {
  try {
    if (existsSync(FILE)) return JSON.parse(readFileSync(FILE, 'utf8')) as HostMap
  } catch {
    /* ignore corrupt file */
  }
  return {}
}

function write(map: HostMap): void {
  atomicWriteFileSync(FILE, JSON.stringify(map, null, 2))
}

// OpenSSH-style fingerprint: base64 SHA-256 of the raw key, padding stripped.
export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
}

export function knownHostList(): KnownHost[] {
  return Object.values(read()).sort((a, b) => a.id.localeCompare(b.id))
}

export function knownHostForget(id: string): void {
  // A synced-change mark goes too: forgetting is a decision made here.
  clearHostKeyMark(id)
  const map = read()
  if (!map[id]) return
  delete map[id]
  write(map)
}

/**
 * Prompts that could not be shown because LanifShell had no window open, so the
 * connection error can say that instead of "not accepted" — which reads as
 * though somebody pressed Cancel.
 *
 * Keyed by the prompt's own promise, not the host: every connection that
 * joined the prompt holds that same promise and gets the same answer, and a
 * later attempt, with its own prompt, is not coloured by this one.
 */
const noWindow = new WeakSet<Promise<boolean>>()

/** Whether `verdict`, from verifyHostKey, refused because nobody could be asked. */
export function askedWithoutWindow(verdict: Promise<boolean>): boolean {
  return noWindow.has(verdict)
}

// Collapses concurrent prompts for the same host into one dialog — metrics,
// SFTP and a terminal can all connect at once on first use.
const pending = new Map<string, Promise<boolean>>()

export async function verifyHostKey(
  host: string,
  port: number,
  key: Buffer,
  // Whether this caller may raise a dialog. A known-good key never prompts, and
  // a CHANGED key still refuses loudly regardless — an unattended caller only
  // loses the ability to establish trust for the first time, which is exactly
  // the decision that needs a person present.
  allowPrompt = true,
  /**
   * What to file this key under, when the dialled address is not the server's
   * identity — see SshHop.hostKeyId.
   */
  identity?: string
): Promise<boolean> {
  const id = identity ?? `${host}:${port || 22}`
  const fp = fingerprint(key)
  const map = read()
  const known = map[id]
  /**
   * WHAT THIS DEVICE ACCEPTED, NOT WHAT THE FILE SAYS.
   *
   * The known-hosts file syncs, so an entry in it may have been written by any
   * device on the account — including one that has also just pointed a server
   * at its own machine and planted that machine's key here, which turned a
   * redirect into a password captured with no prompt at all. Or it changes
   * only the fingerprint for the real host, and every device trusts a
   * machine-in-the-middle silently.
   *
   * So an entry that sync added or changed, and nobody here has accepted, is
   * held to what this device had before (services/syncTrust.ts marks it as it
   * lands). A host whose key this device already agreed with keeps working; a
   * synced entry for a host it never trusted is a first sighting and goes
   * through the normal prompt — which says another device shared it — and a
   * background caller refuses, as it would for any unknown host.
   */
  const trusted = hostKeyExpected(id, known?.fingerprint)
  if (trusted === fp) return Promise.resolve(true)
  const expected = trusted ?? (known && known.fingerprint !== fp ? known.fingerprint : undefined)

  if (expected) return changedKey(id, expected, fp, allowPrompt)

  // An unattended caller never prompts. It refuses and lets its own layer
  // report why.
  //
  // A trust-on-first-use dialog is only worth anything if it arrives at a
  // moment the person can reason about — "I am connecting to this host right
  // now, is that its fingerprint?" A background sweep raising one spontaneously,
  // with no action to correlate it to, teaches click-through on the single
  // dialog where click-through is how a machine-in-the-middle succeeds. Worse,
  // nothing cancels the pending promise, so five never-connected servers meant
  // five stacked modals nobody asked for.
  //
  // Deliberately decided in main and never taken from the renderer: a
  // renderer-settable "do not prompt" would let a compromised renderer suppress
  // host verification for real connections, which is the opposite of the point.
  if (!allowPrompt) return Promise.resolve(false)

  const inFlight = pending.get(id)
  if (inFlight) return inFlight

  // What OpenSSH already thinks of this host. This never grants trust by
  // itself — see opensshKnownHosts.ts for why — it only changes what the
  // prompt says, so a host you use daily in your terminal is not announced as
  // a total stranger. Revocation is the exception: it is a negative signal.
  const openssh = lookupInKnownHosts(readOpenSshKnownHosts(), host, port, fingerprint, fp)

  if (openssh.revoked) {
    // Nothing to decide: this is an explanation, and the only way out is to fix
    // ~/.ssh/known_hosts. Still asked so the user learns why, and still a
    // refusal whatever they press.
    await ask({ kind: 'revoked', id, fingerprint: fp, person: true })
    return false
  }

  const recognised = openssh.trusted
  // The same key, written into the synced file by another of the user's
  // devices. Said, because it is true and worth knowing; never trusted on its
  // own, because a device on the account is exactly who could have written it.
  const shared = known?.fingerprint === fp
  const kind: HostKeyPromptKind = recognised
    ? 'recognised'
    : openssh.knownUnderAnotherKey
      ? 'otherKey'
      : shared
        ? 'shared'
        : 'unknown'
  // The promise records itself in a holder rather than being named in its own
  // initializer: the refusal branch below has to add THIS promise to
  // `noWindow`, and the holder is set by the time the awaited ask returns.
  const self: { promise?: Promise<boolean> } = {}
  const prompt = (async () => {
    const answer = await ask({
      kind,
      id,
      fingerprint: fp,
      resolvedHost: recognised ? canonicalHostname(host, port) : undefined,
      person: true
    })
    // No window to ask in is a refusal, as Cancel is: see HostKeyAnswer.
    if (answer === null && self.promise) noWindow.add(self.promise)
    if (answer !== 'trust') return false
    const current = read()
    current[id] = { id, fingerprint: fp, addedAt: new Date().toISOString() }
    write(current)
    clearHostKeyMark(id)
    return true
  })().finally(() => pending.delete(id))
  self.promise = prompt

  pending.set(id, prompt)
  return prompt
}

/**
 * A key that differs from the one this device trusted: a rebuilt server, or an
 * interception. Never decided silently — but never a dead end either.
 *
 * When a person is connecting, the dialog offers the repair here: replace the
 * trusted key, behind a second question that says plainly what the first one
 * risks, with Cancel the default on both. The confirmation is drawn by the
 * renderer beside the first; this side only accepts a `replace` that comes back
 * from that flow. Copy puts both fingerprints on the clipboard, to compare
 * against the server's console.
 *
 * A BACKGROUND CALLER GETS NO REPLACE BUTTON. A sampler raising "trust this new
 * key?" at a moment nobody chose is the dialog the first-sighting branch above
 * refuses to show, and for the same reason: it teaches the click that lets an
 * interception through. It says what to do instead — open the server — and
 * that connection asks with the button. `person` carries that distinction, and
 * the renderer hides Replace when it is false.
 *
 * One dialog per host at a time, joined by every connection that hits it: a
 * terminal, SFTP and the sampler meeting the same rebuilt server stacked three
 * modals before.
 */
function changedKey(id: string, expected: string, fp: string, person: boolean): Promise<boolean> {
  const key = `changed:${id}`
  const inFlight = pending.get(key)
  if (inFlight) return inFlight
  const self: { promise?: Promise<boolean> } = {}
  const prompt = (async () => {
    const answer = await ask({ kind: 'changed', id, fingerprint: fp, trusted: expected, person })
    if (answer === null && self.promise) noWindow.add(self.promise)
    if (answer !== 'replace') return false
    const current = read()
    current[id] = { id, fingerprint: fp, addedAt: new Date().toISOString() }
    write(current)
    clearHostKeyMark(id)
    return true
  })().finally(() => pending.delete(key))
  self.promise = prompt
  pending.set(key, prompt)
  return prompt
}
