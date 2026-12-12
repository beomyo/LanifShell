import type { WebContents } from 'electron'
import { basename, join, posix } from 'node:path'
import { statSync, readdirSync } from 'node:fs'
import { rename, rm, mkdir } from 'node:fs/promises'
import type { Client, SFTPWrapper, FileEntry, Stats } from 'ssh2'
import { acquire, release, type PooledConnection } from './ssh'
import { reserveLocalFile, safeLocalName, tempName } from './transferName'
import { LocalizedError } from '../../shared/i18n'
import { mt } from './locale'
import { debugRecord } from './debugLog'
import type {
  SftpCopySummary,
  SftpDownloadSummary,
  SftpEntry,
  SftpResult,
  SftpUploadSummary,
  SshConnectConfig
} from '../../shared/ssh'

interface Conn {
  conn: PooledConnection
  sftp: SFTPWrapper
  /** The record revision this handle was opened against. See Server.rev. */
  rev?: number
}

// One cached SFTP connection per server id. Opened lazily on first operation.
const conns = new Map<string, Conn>()

function openSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)))
  })
}

async function ensure(key: string, cfg: SshConnectConfig): Promise<SFTPWrapper> {
  const existing = conns.get(key)
  // The key is the server id, so it survives an edit that makes this cached
  // handle wrong -- and the fresh cfg the caller went to the trouble of
  // building was then discarded. `rev` is what tells the two apart. Without
  // this the file browser kept listing the filesystem of the machine the
  // record used to name, however many times the user reopened it.
  if (existing && existing.rev === cfg.rev) return existing.sftp
  if (existing) sftpDisconnect(key)
  // Shares the terminal's authenticated connection, so browsing files never
  // triggers a second login.
  const conn = await acquire(cfg)
  const client = conn.client
  const sftp = await openSftp(client)
  client.on('close', () => conns.delete(key))
  conns.set(key, { conn, sftp, rev: cfg.rev })
  return sftp
}

function permString(entry: FileEntry): string {
  // longname looks like: -rw-r--r--   1 user group   1234 May  8 12:00 name
  const first = entry.longname?.split(/\s+/)[0]
  if (first && first.length >= 10) return first
  const m = entry.attrs.mode & 0o777
  return m.toString(8).padStart(4, '0')
}

function mapEntry(e: FileEntry): SftpEntry {
  const mode = e.attrs.mode
  const isDir = (mode & 0o170000) === 0o040000
  const isLink = (mode & 0o170000) === 0o120000
  // longname: -rw-r--r-- 1 owner group 1234 May 8 12:00 name
  const fields = e.longname?.trim().split(/\s+/)
  const links = fields && /^\d+$/.test(fields[1] ?? '') ? Number(fields[1]) : undefined
  return {
    name: e.filename,
    dir: isDir,
    link: isLink,
    size: e.attrs.size,
    mtime: e.attrs.mtime * 1000,
    perms: permString(e),
    owner: fields?.[2],
    group: fields?.[3],
    uid: e.attrs.uid,
    gid: e.attrs.gid,
    atime: e.attrs.atime ? e.attrs.atime * 1000 : undefined,
    nlink: links
  }
}

export async function sftpConnect(key: string, cfg: SshConnectConfig): Promise<SftpResult<{ home: string }>> {
  try {
    const sftp = await ensure(key, cfg)
    const home = await new Promise<string>((resolve) => {
      sftp.realpath('.', (err, abs) => resolve(err ? '/' : abs))
    })
    return { ok: true, data: { home } }
  } catch (err) {
    return { ok: false, error: msg(err) }
  }
}

export async function sftpList(key: string, path: string): Promise<SftpResult<SftpEntry[]>> {
  const conn = conns.get(key)
  if (!conn) return { ok: false, error: 'not connected' }
  return new Promise((resolve) => {
    conn.sftp.readdir(path, (err, list) => {
      if (err) return resolve({ ok: false, error: err.message })
      const entries = list
        .map(mapEntry)
        .filter((e) => e.name !== '.' && e.name !== '..')
        .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
      // A symlink's target is one extra round trip each, and only for links.
      const links = entries.filter((e) => e.link)
      if (!links.length) return resolve({ ok: true, data: entries })
      let left = links.length
      for (const entry of links) {
        conn.sftp.readlink(remoteJoin(path, entry.name), (linkErr, target) => {
          if (!linkErr) entry.target = target
          if (--left === 0) resolve({ ok: true, data: entries })
        })
      }
    })
  })
}

export async function sftpRead(key: string, path: string): Promise<SftpResult<string>> {
  const conn = conns.get(key)
  if (!conn) return { ok: false, error: 'not connected' }
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    const stream = conn.sftp.createReadStream(path)
    stream.on('data', (c: Buffer) => chunks.push(c))
    stream.on('error', (e: Error) => resolve({ ok: false, error: e.message }))
    stream.on('end', () => resolve({ ok: true, data: Buffer.concat(chunks).toString('utf8') }))
  })
}

export async function sftpWrite(key: string, path: string, content: string): Promise<SftpResult> {
  const conn = conns.get(key)
  if (!conn) return { ok: false, error: 'not connected' }
  return new Promise((resolve) => {
    conn.sftp.writeFile(path, content, (err) =>
      resolve(err ? { ok: false, error: err.message } : { ok: true })
    )
  })
}

function remoteJoin(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
}

/**
 * One line per destructive rename, into the debug trace when it is recording.
 *
 * A move is the one Files-view operation whose failure can leave a name gone
 * from where the user last saw it — a server that refuses the rename, or one
 * that accepts it and does something unexpected — and the trace did not say
 * which paths any of them were. The rename itself never fails the operation if
 * this does; see debugRecord.
 */
function traceRename(key: string, operation: 'rename' | 'copy', from: string, to: string, err?: string): void {
  debugRecord('files.rename', { key, operation, from, to, ...(err ? { error: err } : {}) })
}

// fastPut and fastGet stream the file in parallel chunks rather than buffering
// it in memory, so moving a multi-GB archive either way is fine.
function xfer(
  sftp: SFTPWrapper,
  way: 'put' | 'get',
  from: string,
  to: string,
  onStep: (transferred: number, total: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    let reported = 0
    const opts = {
      // step fires per chunk; throttled to 512 KiB so a large file does not
      // flood the renderer with IPC messages.
      step: (transferred: number, _chunk: number, total: number) => {
        if (transferred === total || transferred - reported >= 512 * 1024) {
          reported = transferred
          onStep(transferred, total)
        }
      }
    }
    const done = (err?: Error | null): void => (err ? reject(err) : resolve())
    if (way === 'put') sftp.fastPut(from, to, opts, done)
    else sftp.fastGet(from, to, opts, done)
  })
}

function progressSender(
  wc: WebContents,
  key: string,
  name: string,
  index: number,
  count: number,
  direction: 'up' | 'down'
): (transferred: number, total: number) => void {
  return (transferred, total) => {
    if (!wc.isDestroyed()) wc.send('sftp:progress', { key, name, transferred, total, index, count, direction })
  }
}

interface Transfer {
  cancelled: boolean
  /**
   * True while an upload is being swapped into place. That swap is the commit
   * point: once the old file has been moved aside, stopping half-way leaves the
   * user's file under a name they do not know. So a Cancel that lands then is
   * recorded, and the channel is closed only once the swap has finished.
   *
   * The price: on a link that stalls during the swap itself — two or three
   * renames, one round trip each — Cancel waits for it like everything else
   * on that connection. Accepted, because the alternative is abandoning the
   * user's file half-moved.
   */
  committing: boolean
  /** This transfer's own channel, once open. */
  ch?: SFTPWrapper
  /**
   * Rejects the moment the transfer is cancelled.
   *
   * Every wait inside a transfer — except the swap above — is raced against
   * it, because ending a channel only SENDS a close: the requests in flight
   * fail when the server answers it, and on a stalled link that is never.
   * Without the race, Cancel on a dead connection would sit there as long as
   * the connection did, and so would everything queued behind it.
   */
  stop: Promise<never>
  cancel: () => void
}

// The transfer running on each key. One at a time per key: the Files view
// queues the rest, and a second view on the same server is refused rather
// than allowed to take over the slot Cancel looks in.
const running = new Map<string, Transfer>()

// Upload and download only: both are the Files view's, so their results are said in its language.
const busy = (): SftpResult<never> => ({ ok: false, error: mt('main.sftp.transferBusy') })

// Registered synchronously, before any await, so two calls cannot both see an
// empty slot.
function begin(key: string): Transfer {
  let reject!: (err: Error) => void
  const stop = new Promise<never>((_, r) => (reject = r))
  // Nothing may be racing it yet when a cancel lands.
  stop.catch(() => {})
  const t: Transfer = {
    cancelled: false,
    committing: false,
    stop,
    cancel: () => {
      t.cancelled = true
      if (!t.committing) t.ch?.end()
      reject(new Error('cancelled'))
    }
  }
  running.set(key, t)
  return t
}

function finish(key: string, t: Transfer): void {
  if (running.get(key) === t) running.delete(key)
  t.ch?.end()
}


/**
 * A channel of this transfer's own, on the server's existing connection.
 *
 * Not the cached one every other call on the key uses. ssh2's fastPut and
 * fastGet take no abort signal, so Cancel works by closing the channel under
 * them — and the cached channel is also carrying the external editor's
 * auto-save and the inline editor's writes, both of which truncate before they
 * write. Closing THAT one could leave a half-saved config on the server.
 *
 * The cost is one more session on the connection, and sshd's MaxSessions
 * (10 by default) is shared with every terminal on it. A refusal is said as
 * that rather than as ssh2's "Channel open failure", and the transfer does not
 * fall back to the shared channel: that would bring back the problem above.
 */
async function channelFor(conn: Conn, t: Transfer): Promise<SFTPWrapper> {
  const ch = await Promise.race([
    openSftp(conn.conn.client).then(
      (c) => {
        // Cancelled while it was opening: nothing will ever end it otherwise.
        if (t.cancelled) c.end()
        return c
      },
      (err) => {
        throw /channel open failure/i.test(msg(err)) ? new LocalizedError('main.sftp.sessionLimit') : err
      }
    ),
    t.stop
  ])
  t.ch = ch
  return ch
}

/** Stop the transfer running on this key. Anything queued is the view's. */
export function sftpCancel(key: string): void {
  running.get(key)?.cancel()
}

const MISSING_CODE = 2 // SFTP status NO_SUCH_FILE
const isMissing = (err: unknown): boolean => (err as { code?: number } | null)?.code === MISSING_CODE

/**
 * The swap could not be completed or undone, so files are sitting under
 * temporary names. `keep` is every one of them: none may be cleaned up.
 */
/**
 * The running copy was stopped between files, after the file in flight was
 * cleaned up. Thrown rather than returned so the walk unwinds at once, and
 * caught by `sftpCopyAny` and turned back into `cancelled: true`.
 */
class CopyStopped extends Error {}

class Stranded extends LocalizedError {
  constructor(
    vars: { target: string; old: string; tmp: string },
    readonly keep: string[]
  ) {
    super('main.sftp.stranded', vars)
  }
}

const call = (run: (cb: (err?: Error | null) => void) => void): Promise<Error | null> =>
  new Promise((resolve) => run((err) => resolve(err ?? null)))

/**
 * Move a finished upload over its target. Resolves with any file it had to
 * leave behind.
 *
 * posix-rename replaces in one step. A server without the extension — Windows
 * OpenSSH, proftpd's mod_sftp — only has plain rename, which refuses to
 * replace an existing file. Deleting the target first and then renaming loses
 * both copies if the rename fails. So the old file is moved ASIDE, the upload
 * is renamed into place, and only then is the old one deleted; a failed rename
 * puts it back. If even that fails, both names are reported and nothing is
 * deleted.
 */
async function replace(sftp: SFTPWrapper, tmp: string, target: string, name: string): Promise<string[]> {
  try {
    const err = await call((cb) => sftp.ext_openssh_rename(tmp, target, cb))
    if (err) throw err
    return []
  } catch (err) {
    // ssh2 throws synchronously when the server lacks the extension; any
    // other error is a real failure of the rename itself.
    if (!/does not support/i.test(msg(err))) throw err
  }
  const old = remoteJoin(posix.dirname(target), tempName(name, 'old'))
  const aside = await call((cb) => sftp.rename(target, old, cb))
  if (aside && !isMissing(aside)) throw aside
  const hadOld = !aside
  const into = await call((cb) => sftp.rename(tmp, target, cb))
  if (!into) {
    if (hadOld && (await call((cb) => sftp.unlink(old, cb)))) return [old]
    return []
  }
  if (!hadOld) throw into
  const back = await call((cb) => sftp.rename(old, target, cb))
  if (!back) throw into
  throw new Stranded({ target, old, tmp }, [tmp, old])
}

// Remove a remote file this transfer created, giving up after a few seconds:
// a Cancel on a stalled link has to come back, and says what it left instead.
// "No such file" is success — the rename may have landed first.
function removeRemote(sftp: SFTPWrapper, path: string): Promise<boolean> {
  return Promise.race([
    new Promise<boolean>((resolve) => sftp.unlink(path, (err) => resolve(!err || isMissing(err)))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))
  ])
}

const DENIED_CODE = 3 // SFTP status PERMISSION_DENIED
const UNSUPPORTED_CODE = 8 // SFTP status OP_UNSUPPORTED

// An ssh2 callback that also carries a value, as a promise of [error, value].
function ask<T>(run: (cb: (err: Error | null | undefined, v: T) => void) => void): Promise<[Error | null, T]> {
  return new Promise((resolve) => run((err, v) => resolve([err ?? null, v])))
}

/** Where an upload goes, and how it gets there. */
interface UploadPlan {
  /** The file being replaced, with any symlinks to it followed. */
  target: string
  /** The temporary file the upload is written to, when not in place. */
  tmp?: string
  /** Why it cannot be replaced by a new copy; nothing is left open when set. */
  needs?: 'dir' | 'owner'
}

/**
 * Decide how an upload onto `path` will be written, before a byte is moved.
 *
 * Normally to a temporary file beside the target that `replace` swaps in when
 * it is complete. But a rename replaces a FILE, where the in-place write this
 * used to be did not, and three things that write kept are kept here:
 *
 *  - A symlink (sites-enabled/foo) is followed to the file it names, and that
 *    file is replaced — not the link, which a rename would turn into a regular
 *    file.
 *  - The new copy gets the old one's permissions, so deploy.sh stays 0755
 *    rather than the server's umask default, and its owner and group. When
 *    they cannot be given, the copy is not made: the file would silently
 *    become the uploader's. `needs: 'owner'`.
 *  - A writable file in a folder that is not writable cannot have a temporary
 *    file beside it. `needs: 'dir'`.
 *
 * A file that did not exist before is created 0755: read/write/execute for the
 * uploader, read/execute for everyone else, where the server's umask would
 * otherwise leave 0644 and an uploaded script would not run. An overwrite
 * keeps the mode the file already had, above.
 *
 * Either `needs` goes back to the view, which asks before overwriting in
 * place and sends the file again with `inPlace`. The temporary file is created
 * empty here with `wx` and its attributes set on the handle, so every check
 * is done before the upload starts rather than after it has finished.
 */
async function planUpload(ch: SFTPWrapper, path: string, inPlace: boolean): Promise<UploadPlan> {
  let target = path
  let existing: Stats | undefined
  for (let hops = 0; ; hops++) {
    const [err, st] = await ask<Stats>((cb) => ch.lstat(target, cb))
    // Missing, or a dangling link: writing through it creates what it names,
    // which is what the in-place write did.
    if (err && isMissing(err)) break
    if (err) throw err
    if (!st.isSymbolicLink()) {
      existing = st
      break
    }
    if (hops === 40) throw new LocalizedError('main.sftp.symlinkLoop')
    const [lerr, link] = await ask<string>((cb) => ch.readlink(target, cb))
    if (lerr) throw lerr
    target = posix.resolve(posix.dirname(target), link)
  }
  if (inPlace) return { target }

  const tmp = remoteJoin(posix.dirname(target), tempName(posix.basename(target)))
  const [oerr, handle] = await ask<Buffer>((cb) => ch.open(tmp, 'wx', cb))
  if (oerr) {
    if (existing && (oerr as { code?: number }).code === DENIED_CODE) return { target, needs: 'dir' }
    throw oerr
  }
  // A file that did not exist gets 0755 — -rwxr-xr-x — where the server's
  // umask would leave 0644 and an uploaded script would not run. Best effort:
  // a server with no POSIX modes — some Windows OpenSSH builds — answers
  // OP_UNSUPPORTED and has nothing to set.
  if (!existing) await call((cb) => ch.fchmod(handle, 0o755, cb))
  let needs: UploadPlan['needs']
  if (existing) {
    const old = existing
    // A server with no POSIX modes — some Windows OpenSSH builds — answers
    // these with OP_UNSUPPORTED. There is nothing to preserve there, so the
    // swap goes ahead; asking about every overwrite on such a server would
    // only teach people to click through. Anything else is a refusal, and
    // means the new copy would differ from the file it replaces.
    const refused = (err: Error | null): boolean => !!err && (err as { code?: number }).code !== UNSUPPORTED_CODE
    const chmod = await call((cb) => ch.fchmod(handle, old.mode & 0o7777, cb))
    const [serr, mine] = await ask<Stats>((cb) => ch.fstat(handle, cb))
    const chown =
      serr || (mine.uid === old.uid && mine.gid === old.gid)
        ? null
        : await call((cb) => ch.fchown(handle, old.uid, old.gid, cb))
    if (refused(chmod) || refused(serr) || refused(chown)) needs = 'owner'
  }
  await call((cb) => ch.close(handle, cb))
  if (needs) {
    await call((cb) => ch.unlink(tmp, cb))
    return { target, needs }
  }
  return { target, tmp }
}

// Uploads local files into a remote directory, one at a time so progress is
// meaningful and a failure part-way through still reports what did land.
//
// Each file goes to a temporary name and is swapped over the target only once
// it is complete, so a cancelled or failed upload never leaves the target
// truncated — the file that was there before is untouched until the last step.
// `inPlace` names the files the user has agreed may be overwritten directly
// instead, because planUpload found they cannot be swapped.
export async function sftpUpload(
  wc: WebContents,
  key: string,
  localPaths: string[],
  remoteDir: string,
  inPlace: string[] = []
): Promise<SftpResult<SftpUploadSummary>> {
  const conn = conns.get(key)
  if (!conn) return { ok: false, error: mt('main.sftp.notConnected') }
  // Every path below is resolved with posix.resolve, which falls back to THIS
  // machine's working directory for a relative one. The view always sends the
  // absolute directory it lists, so anything else is refused.
  if (!posix.isAbsolute(remoteDir)) return { ok: false, error: mt('main.sftp.notAbsolute', { path: remoteDir }) }
  if (running.has(key)) return busy()
  const t = begin(key)

  const uploaded: string[] = []
  const failed: { name: string; error: string }[] = []
  const leftover: string[] = []
  const needsInPlace: { name: string; reason: 'dir' | 'owner' }[] = []
  const incomplete: string[] = []

  try {
    const ch = await channelFor(conn, t)
    for (let i = 0; i < localPaths.length && !t.cancelled; i++) {
      const local = localPaths[i]
      const name = basename(local)
      const send = progressSender(wc, key, name, i + 1, localPaths.length, 'up')
      let planning: Promise<UploadPlan> | undefined
      let plan: UploadPlan | undefined
      let put: Promise<void> | undefined
      try {
        // Directories would need a recursive walk; refuse them explicitly rather
        // than failing later with an opaque EISDIR.
        if (statSync(local).isDirectory()) throw new LocalizedError('main.sftp.foldersNotUploadable')
        planning = planUpload(ch, remoteJoin(remoteDir, name), inPlace.includes(name))
        plan = await Promise.race([planning, t.stop])
        if (plan.needs) {
          needsInPlace.push({ name, reason: plan.needs })
          continue
        }
        send(0, statSync(local).size)
        put = xfer(ch, 'put', local, plan.tmp ?? plan.target, send)
        await Promise.race([put, t.stop])
        if (plan.tmp) {
          // Not raced against Cancel: see Transfer.committing.
          t.committing = true
          try {
            leftover.push(...(await replace(ch, plan.tmp, plan.target, posix.basename(plan.target))))
          } finally {
            t.committing = false
            if (t.cancelled) ch.end()
          }
        }
        uploaded.push(name)
      } catch (err) {
        if (err instanceof Stranded) leftover.push(...err.keep)
        else if (plan && !plan.tmp) {
          // Overwritten in place, as agreed, and stopped part-way.
          if (put) incomplete.push(plan.target)
        } else {
          // The temporary file is this upload's and nothing else holds the
          // data in it. After a cancel the transfer's own channel is closing,
          // so the cached one does the removing — and does it again once the
          // cut-off work settles, because an open already on the wire can
          // create the file after the first removal has run. That includes
          // planning, which creates the file before the upload starts.
          const remove = (partial: string): Promise<boolean> => {
            const sftp = t.cancelled ? conns.get(key)?.sftp : ch
            return sftp ? removeRemote(sftp, partial) : Promise.resolve(false)
          }
          const partial = plan?.tmp
          if (partial) {
            if (!(await remove(partial))) leftover.push(partial)
            const again = (): Promise<boolean> => remove(partial)
            if (t.cancelled) void put?.then(again, again)
          } else if (t.cancelled)
            void planning?.then(
              (p) => (p.tmp ? remove(p.tmp) : undefined),
              () => {}
            )
        }
        if (t.cancelled) break
        failed.push({ name, error: shown(err) })
      }
    }
  } catch (err) {
    if (!t.cancelled) return { ok: false, error: shown(err) }
  } finally {
    finish(key, t)
  }

  const some = <T,>(xs: T[]): T[] | undefined => (xs.length ? xs : undefined)
  return {
    ok: failed.length === 0 && !t.cancelled,
    error: failed.length ? `${failed[0].name}: ${failed[0].error}` : undefined,
    data: {
      uploaded,
      failed,
      cancelled: t.cancelled || undefined,
      leftover: some(leftover),
      needsInPlace: some(needsInPlace),
      incomplete: some(incomplete)
    }
  }
}

/**
 * Uploads a whole local folder under the remote directory.
 *
 * Directories are created as needed, then each directory's files go through
 * `sftpUpload` — so every file keeps the temporary-name-and-swap behaviour and
 * a failed file does not abort its siblings. Sequential on purpose: the
 * connection is shared with the terminal, and a parallel walk would open as
 * many channels as there are files.
 */
export async function sftpUploadFolder(
  wc: WebContents,
  key: string,
  localDir: string,
  remoteDir: string
): Promise<SftpResult<SftpUploadSummary>> {
  if (!conns.get(key)) return { ok: false, error: mt('main.sftp.notConnected') }
  if (!posix.isAbsolute(remoteDir)) return { ok: false, error: mt('main.sftp.notAbsolute', { path: remoteDir }) }
  if (running.has(key)) return busy()
  try {
    if (!statSync(localDir).isDirectory()) throw new Error(`${localDir} is not a folder`)
  } catch (err) {
    return { ok: false, error: shown(err) }
  }

  const target = remoteJoin(remoteDir, basename(localDir))
  const uploaded: string[] = []
  const failed: { name: string; error: string }[] = []
  const leftover: string[] = []
  const needsInPlace: { name: string; reason: 'dir' | 'owner' }[] = []
  const incomplete: string[] = []
  let cancelled = false

  const ensureDir = async (dir: string): Promise<void> => {
    const exists = await sftpIsDirectory(key, dir)
    if (exists.ok && exists.data) return
    // 0755, like every file this upload creates — owner rwx, everyone else
    // rx — with the mode forced rather than left to the server's umask.
    const made = await sftpMkdir(key, dir, 0o755)
    // A concurrent writer may have created it between the check and the mkdir.
    if (!made.ok && !/exist/i.test(made.error ?? '')) throw new Error(made.error ?? 'mkdir failed')
  }

  const walk = async (local: string, remote: string): Promise<void> => {
    if (cancelled) return
    await ensureDir(remote)
    const entries = readdirSync(local, { withFileTypes: true })
    const files = entries.filter((e) => e.isFile()).map((e) => join(local, e.name))
    if (files.length > 0) {
      const r = await sftpUpload(wc, key, files, remote)
      if (r.data) {
        uploaded.push(...r.data.uploaded.map((n) => posix.join(remote, n)))
        failed.push(...r.data.failed.map((f) => ({ name: posix.join(remote, f.name), error: f.error })))
        if (r.data.leftover) leftover.push(...r.data.leftover)
        if (r.data.needsInPlace) {
          needsInPlace.push(
            ...r.data.needsInPlace.map((n) => ({ name: posix.join(remote, n.name), reason: n.reason }))
          )
        }
        if (r.data.incomplete) incomplete.push(...r.data.incomplete)
        if (r.data.cancelled) cancelled = true
      } else if (!r.ok) {
        failed.push({ name: remote, error: r.error ?? 'upload failed' })
      }
    }
    for (const d of entries.filter((e) => e.isDirectory())) {
      if (cancelled) return
      await walk(join(local, d.name), posix.join(remote, d.name))
    }
  }

  try {
    await walk(localDir, target)
  } catch (err) {
    if (!cancelled) return { ok: false, error: shown(err) }
  }

  const some = <T,>(xs: T[]): T[] | undefined => (xs.length ? xs : undefined)
  return {
    ok: failed.length === 0 && !cancelled,
    error: failed.length ? `${failed[0].name}: ${failed[0].error}` : undefined,
    data: {
      uploaded,
      failed,
      cancelled: cancelled || undefined,
      leftover: some(leftover),
      needsInPlace: some(needsInPlace),
      incomplete: some(incomplete)
    }
  }
}

/**
 * Downloads remote files into a local folder the user picked.
 *
 * The folder is checked by the IPC handler against the ones the native picker
 * returned; this only ever creates files directly inside it. The names are the
 * server's, so each is cleaned by safeLocalName and reserved without replacing
 * anything already there (transferName.ts).
 */
export async function sftpDownload(
  wc: WebContents,
  key: string,
  remotePaths: string[],
  localDir: string
): Promise<SftpResult<SftpDownloadSummary>> {
  const conn = conns.get(key)
  if (!conn) return { ok: false, error: mt('main.sftp.notConnected') }
  if (running.has(key)) return busy()
  const t = begin(key)

  const saved: string[] = []
  const failed: { name: string; error: string }[] = []
  const leftover: string[] = []

  try {
    const ch = await channelFor(conn, t)
    for (let i = 0; i < remotePaths.length && !t.cancelled; i++) {
      const remoteName = posix.basename(remotePaths[i])
      const name = safeLocalName(remoteName)
      if (!name) {
        failed.push({ name: remoteName, error: mt('main.sftp.nameNotSavable') })
        continue
      }
      let target: string | undefined
      let tmp: string | undefined
      let get: Promise<void> | undefined
      try {
        target = await reserveLocalFile(localDir, name)
        // fastGet opens its destination by path with 'w', which follows a
        // symlink. So it writes to a fresh name nobody can predict, and the
        // finished file is renamed over the placeholder — a rename replaces
        // whatever is at that path, even a link swapped in meanwhile, rather
        // than writing through it.
        tmp = join(localDir, tempName(name))
        const send = progressSender(wc, key, remoteName, i + 1, remotePaths.length, 'down')
        get = xfer(ch, 'get', remotePaths[i], tmp, send)
        await Promise.race([get, t.stop])
        await rename(tmp, target)
        saved.push(basename(target))
      } catch (err) {
        // Both files are ours: the placeholder reserveLocalFile created, and
        // the partial download beside it. Retried because on Windows fastGet
        // may still hold the partial open for a moment after a cancel, and
        // guarded because a file that will not go must not end the batch —
        // it is reported instead.
        for (const p of [tmp, target])
          if (p) await rm(p, { force: true, maxRetries: 3 }).catch(() => leftover.push(p))
        // A cancelled fastGet can still write to its file after the removal
        // above, until the channel close is answered. Once it settles, again.
        const partial = tmp
        if (t.cancelled && partial) {
          const again = (): Promise<void> => rm(partial, { force: true, maxRetries: 3 }).catch(() => {})
          void get?.then(again, again)
        }
        if (t.cancelled) break
        failed.push({ name: remoteName, error: shown(err) })
      }
    }
  } catch (err) {
    if (!t.cancelled) return { ok: false, error: shown(err) }
  } finally {
    finish(key, t)
  }

  return {
    ok: failed.length === 0 && !t.cancelled,
    error: failed.length ? `${failed[0].name}: ${failed[0].error}` : undefined,
    data: { saved, failed, cancelled: t.cancelled || undefined, leftover: leftover.length ? leftover : undefined }
  }
}

/**
 * Download files, folders, or a mix into one local directory.
 *
 * A folder is walked on the server and recreated locally, with each directory's
 * files going through `sftpDownload` — the same reserve-and-rename path every
 * single-file download uses. Splitting by kind here keeps the file batch one
 * transfer while letting a folder nest as deep as the server does.
 */
export async function sftpDownloadAny(
  wc: WebContents,
  key: string,
  remotePaths: string[],
  localDir: string
): Promise<SftpResult<SftpDownloadSummary>> {
  if (!conns.get(key)) return { ok: false, error: mt('main.sftp.notConnected') }
  if (running.has(key)) return busy()

  const saved: string[] = []
  const failed: { name: string; error: string }[] = []
  const leftover: string[] = []
  const files: string[] = []
  let cancelled = false

  for (const remote of remotePaths) {
    const isDir = await sftpIsDirectory(key, remote)
    if (isDir.ok && isDir.data) {
      const r = await downloadRemoteTree(wc, key, remote, localDir)
      if (r.leftover) leftover.push(...r.leftover)
      if (r.cancelled) cancelled = true
      if (r.ok) saved.push(posix.basename(remote))
      else failed.push({ name: posix.basename(remote), error: r.error ?? 'download failed' })
    } else {
      files.push(remote)
    }
  }

  if (files.length && !cancelled) {
    const r = await sftpDownload(wc, key, files, localDir)
    if (r.data) {
      saved.push(...r.data.saved)
      failed.push(...r.data.failed)
      if (r.data.leftover) leftover.push(...r.data.leftover)
      if (r.data.cancelled) cancelled = true
    } else if (!r.ok) {
      failed.push({ name: posix.basename(files[0]), error: r.error ?? 'download failed' })
    }
  }

  return {
    ok: failed.length === 0 && !cancelled,
    error: failed.length ? `${failed[0].name}: ${failed[0].error}` : undefined,
    data: {
      saved,
      failed,
      cancelled: cancelled || undefined,
      leftover: leftover.length ? leftover : undefined
    }
  }
}

async function downloadRemoteTree(
  wc: WebContents,
  key: string,
  remote: string,
  localParent: string
): Promise<{ ok: boolean; error?: string; leftover?: string[]; cancelled?: boolean }> {
  const base = posix.basename(remote)
  const name = safeLocalName(base)
  if (!name) return { ok: false, error: mt('main.sftp.nameNotSavable') }
  const dir = join(localParent, name)
  try {
    await mkdir(dir, { recursive: true })
  } catch (err) {
    return { ok: false, error: shown(err) }
  }
  const listing = await sftpList(key, remote)
  if (!listing.ok || !listing.data) return { ok: false, error: listing.error ?? 'not readable' }

  const files = listing.data.filter((e) => !e.dir).map((e) => remoteJoin(remote, e.name))
  const dirs = listing.data.filter((e) => e.dir && !e.link)
  const leftover: string[] = []
  let cancelled = false
  if (files.length) {
    const r = await sftpDownload(wc, key, files, dir)
    if (r.data?.leftover) leftover.push(...r.data.leftover)
    if (r.data?.cancelled) cancelled = true
    if (!r.ok) {
      const first = r.data?.failed[0]
      return {
        ok: false,
        error: first ? `${first.name}: ${first.error}` : (r.error ?? 'download failed'),
        leftover,
        cancelled
      }
    }
  }
  for (const child of dirs) {
    if (cancelled) break
    const r = await downloadRemoteTree(wc, key, remoteJoin(remote, child.name), dir)
    if (r.leftover) leftover.push(...r.leftover)
    if (r.cancelled) cancelled = true
    if (!r.ok) return { ok: false, error: r.error, leftover, cancelled }
  }
  return { ok: true, leftover: leftover.length ? leftover : undefined, cancelled }
}

// ---- Copying ---------------------------------------------------------------
//
// A copy on a server has no stream shortcut: SFTP has no server-side copy, so
// it is a download out and an upload back. Both halves are bounded in memory
// (fastGet/fastPut stream in chunks), so this is slow for a large file rather
// than dangerous, and that is what the progress bar and Cancel are for.
//
// It runs under the same one-transfer-per-key slot every upload and download
// uses: the read and the write share the server's cached channel, and a second
// copy started beside a transfer would take the slot Cancel looks in.

/** A remote file's size, and whether it is a real folder. */
async function remoteStat(sftp: SFTPWrapper, path: string): Promise<Stats> {
  return new Promise((resolve, reject) => sftp.stat(path, (err, st) => (err ? reject(err) : resolve(st))))
}

/**
 * A name in `dir` that nothing is using yet: `report.txt` becomes
 * `report (copy).txt`, then `report (copy 2).txt`, and so on.
 *
 * Checked against the directory's own listing rather than by attempting the
 * write, because a rename onto an existing name replaces it on most servers —
 * and a copy must never be the thing that silently eats the original.
 */
async function freeRemoteName(
  sftp: SFTPWrapper,
  dir: string,
  name: string,
  reserved: ReadonlySet<string>
): Promise<string> {
  // A directory that cannot be read is a refusal, not "nothing is here". The
  // first version treated it as empty, which let the free name come back as the
  // original one and made a same-folder copy target its own source.
  const listed = await new Promise<string[]>((resolve, reject) => {
    sftp.readdir(dir, (err, list) => (err ? reject(err) : resolve(list.map((e) => e.filename))))
  })
  const names = new Set(listed)
  for (const n of reserved) names.add(n)
  const has = (n: string): boolean => names.has(n)
  if (!has(name)) return name
  const dot = name.lastIndexOf('.')
  // A leading dot is a hidden file, not an extension: ".env" stays ".env".
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  const copy = `${stem} (copy)${ext}`
  if (!has(copy)) return copy
  for (let i = 2; i < 10000; i++) {
    const next = `${stem} (copy ${i})${ext}`
    if (!has(next)) return next
  }
  return `${stem} (copy ${Date.now()})${ext}`
}

/**
 * One remote file, copied server-side: a read stream off `from` piped straight
 * into a write stream at `to`.
 *
 * The first version used fastGet/fastPut, which move bytes between the server
 * and THIS MACHINE — so "download to a temp path on the server" actually wrote
 * a local file under a remote-looking name, and "upload the temp" could not
 * find it. Every folder was created and no file ever was. Both streams here
 * live on the server: the connection carries the payload, the local disk
 * carries nothing, and the temporary name still keeps a half-written copy out
 * of the destination until it is complete.
 */
function streamRemoteCopy(
  ch: SFTPWrapper,
  from: string,
  to: string,
  total: number,
  onStep: (transferred: number, total: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const read = ch.createReadStream(from)
    const write = ch.createWriteStream(to)
    let transferred = 0
    let reported = 0
    let done = false
    const fail = (err: Error): void => {
      if (done) return
      done = true
      read.destroy()
      write.destroy()
      reject(err)
    }
    read.on('data', (c: Buffer | string) => {
      transferred += typeof c === 'string' ? Buffer.byteLength(c) : c.length
      // Throttled like every other transfer, so a large file does not flood
      // the renderer with IPC messages.
      if (transferred - reported >= 512 * 1024) {
        reported = transferred
        onStep(transferred, total)
      }
    })
    read.on('error', fail)
    write.on('error', fail)
    // `close` on the write side, not `finish`: the handle is released, so the
    // rename that follows cannot race a file still open.
    write.on('close', () => {
      if (done) return
      done = true
      onStep(transferred, total || transferred)
      resolve()
    })
    read.pipe(write)
  })
}

/** One remote file, copied through a temporary name and renamed into place. */
async function copyRemoteFile(
  wc: WebContents,
  key: string,
  ch: SFTPWrapper,
  t: Transfer,
  from: string,
  to: string,
  label: string,
  index: number,
  count: number
): Promise<void> {
  const send = progressSender(wc, key, label, index, count, 'down')
  const tmp = remoteJoin(posix.dirname(to), tempName(label))
  const st = await remoteStat(ch, from)
  // The copy keeps the source's mode. The write stream creates the file with
  // the server's umask (0644 by default), so a copied script or binary lost
  // its execute bits and had to be chmodded by hand afterwards.
  const mode = st.mode & 0o7777
  const copy = streamRemoteCopy(ch, from, tmp, st.size, send)
  try {
    await Promise.race([copy, t.stop])
    // Best effort, and before the rename: a server with no POSIX modes
    // (Windows OpenSSH) answers OP_UNSUPPORTED and has nothing to set, while
    // the copy itself is already complete.
    await call((cb) => ch.chmod(tmp, mode, cb))
    // posix-rename replaces in one step. The free name was chosen against the
    // destination's listing, so `to` should not exist — but a server without
    // the extension falls back to plain rename, which still lands a file that
    // is not there.
    let ext: Error | null = null
    try {
      ext = await call((cb) => ch.ext_openssh_rename(tmp, to, cb))
    } catch (thrown) {
      // ssh2 throws SYNCHRONOUSLY when the server lacks the extension.
      ext = thrown instanceof Error ? thrown : new Error(String(thrown))
    }
    if (ext && /does not support/i.test(msg(ext))) {
      const plain = await call((cb) => ch.rename(tmp, to, cb))
      if (plain) throw plain
    } else if (ext) throw ext
  } catch (err) {
    // A copy that failed must not leave its half under a name nobody knows.
    // A cancel loses the race while the stream is still running, so the
    // stream's own channel is closed and the file is removed once it has
    // actually stopped writing — on the cached channel, which outlives this
    // transfer's channel closing.
    if (t.cancelled) {
      ch.end()
      await copy.catch(() => {})
    }
    const cleaner = conns.get(key)?.sftp ?? ch
    const gone = await removeRemote(cleaner, tmp)
    if (!gone) throw new Stranded({ target: to, old: tmp, tmp }, [tmp])
    throw err
  }
}

/**
 * Copies remote files and folders into `destDir`.
 *
 * A folder is recreated under a free name and walked; files are copied one at
 * a time through a temporary name and a rename into place, so a copy that
 * fails half-way leaves the original untouched and nothing half-written under
 * the new name.
 */
export async function sftpCopyAny(
  wc: WebContents,
  key: string,
  sources: string[],
  destDir: string
): Promise<SftpResult<SftpCopySummary>> {
  if (!conns.get(key)) return { ok: false, error: mt('main.sftp.notConnected') }
  if (running.has(key)) return busy()
  const t = begin(key)
  const uploaded: string[] = []
  const failed: { name: string; error: string }[] = []
  // Read after begin(): the channel a copy uses belongs to this transfer, and
  // the cached wrapper is what every other call on the key goes through too.
  const sftp = conns.get(key)!.sftp
  // Names this copy is about to take, so two sources pasted together do not
  // both land on "(copy)" — the second would otherwise be free to pick the
  // same name the first just chose, and replace it.
  const claimed = new Set<string>()
  // ONE channel for the whole copy. `copyRemoteFile` used to open its own per
  // file, and sshd's MaxSessions (10 by default) is shared with every terminal
  // on the connection — so the eleventh file in a folder failed with "channel
  // open failure", which reads as a server problem rather than this one.
  let ch: SFTPWrapper | undefined
  const channel = async (): Promise<SFTPWrapper> => (ch ??= await channelFor(conns.get(key)!, t))

  // A stopped transfer must not be reported as a failure: the file in flight
  // is cleaned up, and the loop simply ends with `cancelled: true`.
  const stopIfCancelled = (): void => {
    if (t.cancelled) throw new CopyStopped()
  }

  const walk = async (from: string, to: string, label: string, index: number, count: number): Promise<void> => {
    stopIfCancelled()
    const st = await remoteStat(sftp, from)
    if (st.isDirectory()) {
      // Destination inside the source would walk a tree that is being written
      // into. Checked before the mkdir, so a refused copy leaves no folder.
      if (to === from || to.startsWith(from + '/')) throw new Error('cannot copy a folder into itself')
      // The source folder's own mode, not a fixed 0755: a private 0700 folder
      // must not come back readable to everyone, and a shared one must not
      // come back private.
      const made = await sftpMkdir(key, to, st.mode & 0o7777)
      if (!made.ok && !/exist/i.test(made.error ?? '')) throw new Error(made.error ?? 'mkdir failed')
      const listing = await sftpList(key, from)
      if (!listing.ok || !listing.data) throw new Error(listing.error ?? 'not readable')
      for (const e of listing.data) {
        stopIfCancelled()
        await walk(remoteJoin(from, e.name), remoteJoin(to, e.name), e.name, index, count)
      }
      return
    }
    stopIfCancelled()
    await copyRemoteFile(wc, key, await channel(), t, from, to, label, index, count)
  }

  try {
    for (let i = 0; i < sources.length && !t.cancelled; i++) {
      const from = sources[i]
      const name = posix.basename(from)
      try {
        // The free name is chosen for the TOP of each source; children keep
        // their names, because a copied folder is a copy of that tree.
        const to = remoteJoin(destDir, await freeRemoteName(sftp, destDir, name, claimed))
        claimed.add(posix.basename(to))
        await walk(from, to, name, i + 1, sources.length)
        uploaded.push(posix.basename(to))
      } catch (err) {
        if (err instanceof CopyStopped || t.cancelled) break
        failed.push({ name, error: shown(err) })
      }
    }
  } catch (err) {
    if (!t.cancelled) return { ok: false, error: shown(err) }
  } finally {
    finish(key, t)
  }

  return {
    ok: failed.length === 0 && !t.cancelled,
    error: failed.length ? `${failed[0].name}: ${failed[0].error}` : undefined,
    data: { uploaded, failed, cancelled: t.cancelled || undefined }
  }
}

export async function sftpMkdir(key: string, path: string, mode?: number): Promise<SftpResult> {
  const conn = conns.get(key)
  if (!conn) return { ok: false, error: 'not connected' }
  const sftp = conn.sftp
  return new Promise((resolve) => {
    const done = (err?: Error | null): void => {
      if (err) return resolve({ ok: false, error: err.message })
      if (mode === undefined) return resolve({ ok: true })
      // OpenSSH's sftp-server applies the server's umask to mkdir, so the mode
      // is set again on the directory that was just made. Best effort: a
      // server with no POSIX modes answers OP_UNSUPPORTED and has nothing to
      // set, and the folder itself was created.
      sftp.chmod(path, mode, () => resolve({ ok: true }))
    }
    if (mode === undefined) sftp.mkdir(path, done)
    else sftp.mkdir(path, { mode }, done)
  })
}

export async function sftpRename(key: string, from: string, to: string): Promise<SftpResult> {
  const res = await op(key, (sftp, done) => sftp.rename(from, to, done))
  traceRename(key, 'rename', from, to, res.ok ? undefined : res.error)
  return res
}

// lstat, not stat: a symlink is reported as a link, never as what it points at.
export async function sftpIsDirectory(key: string, path: string): Promise<SftpResult<boolean>> {
  const conn = conns.get(key)
  if (!conn) return { ok: false, error: 'not connected' }
  return new Promise((resolve) => {
    conn.sftp.lstat(path, (err, st) => resolve(err ? { ok: false, error: err.message } : { ok: true, data: st.isDirectory() }))
  })
}

/**
 * Remove a folder and everything under it.
 *
 * `rmdir` alone only removes an EMPTY folder, so right-click → Delete on a
 * folder with anything in it failed with "Directory not empty" — which read as
 * the app being unable to delete folders at all. The confirmation now says the
 * contents go with it, and this walks them: children first, then the folder.
 * A symlink is unlinked, never followed, so deleting one cannot reach outside
 * the tree the user selected.
 */
export async function sftpDelete(key: string, path: string, dir: boolean): Promise<SftpResult> {
  const conn = conns.get(key)
  if (!conn) return { ok: false, error: 'not connected' }
  const sftp = conn.sftp
  const unlink = (p: string): Promise<Error | null> =>
    new Promise((resolve) => sftp.unlink(p, (err) => resolve(err ?? null)))
  const rmdir = (p: string): Promise<Error | null> =>
    new Promise((resolve) => sftp.rmdir(p, (err) => resolve(err ?? null)))
  const read = (p: string): Promise<[Error | null, FileEntry[]]> =>
    new Promise((resolve) => sftp.readdir(p, (err, list) => resolve([err ?? null, list ?? []])))

  const walk = async (p: string): Promise<void> => {
    const [err, entries] = await read(p)
    if (err) throw err
    for (const entry of entries) {
      if (entry.filename === '.' || entry.filename === '..') continue
      const child = remoteJoin(p, entry.filename)
      // readdir gives mode bits, not node Stats: S_IFMT/S_IFDIR/S_IFLNK.
      const kind = entry.attrs.mode & 0o170000
      // Some servers omit mode from readdir; lstat is the fallback rather than
      // calling unlink on a directory and failing the whole delete.
      const isDir =
        kind === 0o040000
          ? true
          : kind !== 0
            ? false
            : await new Promise<boolean>((resolve) => {
                sftp.lstat(child, (err, st) => resolve(!err && !!st?.isDirectory()))
              })
      if (isDir) {
        await walk(child)
        continue
      }
      // A symlink (0o120000) falls through to unlink, so a link to a folder
      // is removed as a link and its target is never touched.
      const failed = await unlink(child)
      if (failed) throw failed
    }
    const failed = await rmdir(p)
    if (failed) throw failed
  }

  try {
    if (dir) {
      await walk(path)
    } else {
      const failed = await unlink(path)
      if (failed) throw failed
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: msg(err) }
  }
}

export function sftpDisconnect(key: string): void {
  const conn = conns.get(key)
  if (!conn) return
  {
    try {
      release(conn.conn)
    } catch {
      /* ignore */
    }
  }
  conns.delete(key)
}

export function sftpDisposeAll(): void {
  for (const k of [...conns.keys()]) sftpDisconnect(k)
}

function op(key: string, run: (sftp: SFTPWrapper, done: (err?: Error | null) => void) => void): Promise<SftpResult> {
  const conn = conns.get(key)
  if (!conn) return Promise.resolve({ ok: false, error: 'not connected' })
  return new Promise((resolve) => {
    run(conn.sftp, (err) => resolve(err ? { ok: false, error: err.message } : { ok: true }))
  })
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** msg for a result only the Files view reads: ours in the user's language, the server's as it said it. */
function shown(err: unknown): string {
  return err instanceof LocalizedError ? mt(err.key, err.vars) : msg(err)
}
