import { Fragment, memo, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ChevronRight, LogIn, Loader2, Search, Trash2, X } from 'lucide-react'
import { Modal } from '../common/Modal'
import { toast } from '../../store/toast'
import { useActiveHostServer } from './ActiveHostMetrics'
import { sshTargetFor } from '../../lib/ssh'
import { clsx } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { LOCAL_ID, LOCAL_TARGET } from '../../../../shared/execTarget'
import type { MessageKey, Translate } from '../../../../shared/i18n'
import {
  accountRecordId,
  failedRecordId,
  loginRecordId,
  type AccountLastLogin,
  type CommandRecord,
  type FailedLoginRecord,
  type LoginHistoryInfo,
  type LoginRecord,
  type LoginSourceStatus,
  type LogonDetail,
  type OnlineSession
} from '../../../../shared/loginHistory'
import type { Server } from '../../types'

type LoginTab = 'logins' | 'failed' | 'commands' | 'accounts' | 'system'

function targetFor(server: Server): ReturnType<typeof sshTargetFor> {
  return server.id === LOCAL_ID
    ? (LOCAL_TARGET as unknown as ReturnType<typeof sshTargetFor>)
    : sshTargetFor(server)
}

const LOGON_TYPE_KEYS: Record<number, MessageKey> = {
  2: 'panel.monitor.logins.logonType.2',
  3: 'panel.monitor.logins.logonType.3',
  4: 'panel.monitor.logins.logonType.4',
  5: 'panel.monitor.logins.logonType.5',
  7: 'panel.monitor.logins.logonType.7',
  8: 'panel.monitor.logins.logonType.8',
  9: 'panel.monitor.logins.logonType.9',
  10: 'panel.monitor.logins.logonType.10',
  11: 'panel.monitor.logins.logonType.11',
  12: 'panel.monitor.logins.logonType.12',
  13: 'panel.monitor.logins.logonType.13'
}

function logonTypeLabel(type: number | null | undefined, t: Translate): string {
  if (type === null || type === undefined) return ''
  const key = LOGON_TYPE_KEYS[type]
  return key ? t(key) : t('panel.monitor.logins.logonType.other', { type })
}

function terminalLabel(tty: string, detail: LogonDetail | undefined, t: Translate): string {
  if (tty) return tty
  return logonTypeLabel(detail?.logonType, t) || '—'
}

/** Seconds as HH:MM:SS — numeric in every language. */
function durationText(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return ''
  const s = Math.round(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

function detailFields(d?: LogonDetail): Array<string | number | null | undefined> {
  return d ? [d.logonType, d.domain, d.auth, d.process, d.workstation, d.sessionId, d.failure] : []
}

interface FilterTerm {
  value: string
  exclude: boolean
}

/** Split a filter query into include and exclude terms (`-x` / `!x`). */
function parseFilter(raw: string): FilterTerm[] {
  const terms: FilterTerm[] = []
  for (const tok of raw.trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    if (tok.length > 1 && (tok[0] === '-' || tok[0] === '!')) {
      terms.push({ value: tok.slice(1), exclude: true })
    } else {
      terms.push({ value: tok, exclude: false })
    }
  }
  return terms
}

function matchesFilter(
  terms: FilterTerm[],
  fields: Array<string | number | null | undefined>
): boolean {
  if (terms.length === 0) return true
  const haystack = fields
    .filter((f): f is string | number => f !== null && f !== undefined)
    .map((f) => String(f).toLowerCase())
  for (const term of terms) {
    const hit = haystack.some((f) => f.includes(term.value))
    if (term.exclude ? hit : !hit) return false
  }
  return true
}

function sameIp(a: string, b: string): boolean {
  const x = a.trim().toLowerCase()
  const y = b.trim().toLowerCase()
  return x !== '' && x === y
}

function sessionTitle(s: OnlineSession, t: Translate): string {
  const parts: string[] = []
  if (s.user) parts.push(s.user)
  if (s.tty) parts.push(s.tty)
  if (s.from) parts.push(s.from)
  if (s.loginAt) parts.push(s.loginAt)
  if (s.idle) parts.push(`${t('panel.monitor.logins.col.idle')} ${s.idle}`)
  if (s.pid !== null) parts.push(`PID ${s.pid}`)
  if (s.what) parts.push(s.what)
  if (s.detail?.logonType != null) parts.push(logonTypeLabel(s.detail.logonType, t))
  if (s.detail?.domain) parts.push(`${t('panel.monitor.logins.detail.domain')} ${s.detail.domain}`)
  if (s.detail?.auth) parts.push(`${t('panel.monitor.logins.detail.auth')} ${s.detail.auth}`)
  if (s.detail?.sessionId) parts.push(`${t('panel.monitor.logins.detail.sessionId')} ${s.detail.sessionId}`)
  return parts.join(' · ')
}

function sourceNotice(
  t: Translate,
  kind: 'history' | 'failed' | 'accounts' | 'online',
  source: LoginSourceStatus,
  platform: 'posix' | 'windows'
): { text: string; detail: string } {
  if (source.state === 'ok') return { text: '', detail: '' }
  const isWindows = platform === 'windows'
  const what =
    kind === 'history' || kind === 'failed'
      ? isWindows
        ? t('panel.monitor.logins.source.windowsSecurity')
        : kind === 'history'
          ? 'wtmp'
          : 'btmp'
      : kind === 'accounts'
        ? 'lastlog'
        : isWindows
          ? t('panel.monitor.logins.source.windowsSessions')
          : 'utmp'
  const tool =
    kind === 'history'
      ? isWindows
        ? 'PowerShell'
        : 'last'
      : kind === 'failed'
        ? isWindows
          ? 'PowerShell'
          : 'lastb'
        : kind === 'accounts'
          ? 'lastlog'
          : isWindows
            ? 'CIM'
            : 'who'
  if (source.state === 'denied' && isWindows && (kind === 'history' || kind === 'failed')) {
    return { text: t('panel.monitor.logins.source.windowsDenied'), detail: source.detail }
  }
  if (source.state === 'denied' && kind === 'failed' && !isWindows) {
    return { text: t('panel.monitor.logins.source.failedDenied'), detail: source.detail }
  }
  if (source.state === 'denied') {
    return { text: t('panel.monitor.logins.source.denied', { what }), detail: source.detail }
  }
  if (source.state === 'absent') {
    return { text: t('panel.monitor.logins.source.absent', { what }), detail: source.detail }
  }
  if (source.state === 'no-tool') {
    return { text: t('panel.monitor.logins.source.noTool', { tool, what }), detail: source.detail }
  }
  if (source.state === 'unsupported') {
    return { text: t('panel.monitor.logins.source.unsupported', { what }), detail: source.detail }
  }
  return { text: t('panel.monitor.logins.source.error', { what, detail: source.detail || '—' }), detail: '' }
}

function KindChip({ kind, t }: { kind: LoginRecord['kind']; t: Translate }): React.JSX.Element {
  if (kind === 'login') return <>{t('panel.monitor.logins.kind.login')}</>
  const cls = kind === 'shutdown' ? 'warn' : kind === 'reboot' ? 'info' : 'faint'
  const label =
    kind === 'reboot'
      ? t('panel.monitor.logins.kind.reboot')
      : kind === 'shutdown'
        ? t('panel.monitor.logins.kind.shutdown')
        : t('panel.monitor.logins.kind.runlevel')
  return <span className={clsx('chip', cls)}>{label}</span>
}

function LoginStatus({ r, t }: { r: LoginRecord; t: Translate }): React.JSX.Element {
  if (r.active) {
    return (
      <span className="mon-login-status">
        <span className="chip ok">
          {r.kind === 'login'
            ? t('panel.monitor.logins.stillLoggedIn')
            : t('panel.monitor.logins.stillRunning')}
        </span>
        {r.durationSec !== null && r.durationSec > 0 && (
          <span className="faint mono">{durationText(r.durationSec)}</span>
        )}
      </span>
    )
  }
  if (r.durationSec !== null) {
    return (
      <span className="mono" title={r.status || undefined}>
        {durationText(r.durationSec)}
      </span>
    )
  }
  if (r.status) {
    if (/gone - no logout/i.test(r.status)) {
      return <span className="chip warn">{t('panel.monitor.logins.gone')}</span>
    }
    return <span className="faint">{r.status}</span>
  }
  return <span className="faint">—</span>
}

function LogonDetailLine({
  detail,
  t,
  omitFailure = false
}: {
  detail?: LogonDetail
  t: Translate
  omitFailure?: boolean
}): React.JSX.Element | null {
  if (!detail) return null
  const parts: string[] = []
  if (detail.domain) parts.push(`${t('panel.monitor.logins.detail.domain')} ${detail.domain}`)
  if (detail.auth) parts.push(`${t('panel.monitor.logins.detail.auth')} ${detail.auth}`)
  if (detail.workstation) {
    parts.push(`${t('panel.monitor.logins.detail.workstation')} ${detail.workstation}`)
  }
  if (detail.process) parts.push(`${t('panel.monitor.logins.detail.process')} ${detail.process}`)
  if (detail.sessionId) parts.push(`${t('panel.monitor.logins.detail.sessionId')} ${detail.sessionId}`)
  if (!omitFailure && detail.failure) {
    parts.push(`${t('panel.monitor.logins.detail.failure')} ${detail.failure}`)
  }
  if (parts.length === 0) return null
  return <div className="mon-login-extra mono">{parts.join(' · ')}</div>
}

interface RecordGroup<T> {
  kind: 'group'
  key: string
  from: string
  records: T[]
}

interface RecordSingle<T> {
  kind: 'single'
  key: string
  record: T
}

type GroupedRecord<T> = RecordGroup<T> | RecordSingle<T>

/**
 * Merge consecutive records from the same source address.
 *
 * "Consecutive" is the order the table already shows (newest first): a record
 * from another address, or a local one with no address, breaks the run. A run
 * of one stays an ordinary row.
 */
function groupConsecutiveFrom<T extends { from: string }>(
  records: T[],
  prefix: string,
  stamp: (r: T) => string
): GroupedRecord<T>[] {
  const items: GroupedRecord<T>[] = []
  let i = 0
  while (i < records.length) {
    const r = records[i]
    if (r.from) {
      let j = i + 1
      while (j < records.length && records[j].from === r.from) j++
      if (j - i > 1) {
        items.push({
          kind: 'group',
          key: `${prefix}:group:${r.from}:${i}:${j}`,
          from: r.from,
          records: records.slice(i, j)
        })
        i = j
        continue
      }
    }
    items.push({ kind: 'single', key: `${prefix}:single:${i}:${stamp(r)}`, record: r })
    i++
  }
  return items
}

function groupSummary(records: LoginRecord[]): {
  users: string[]
  ttys: string[]
  latestLoginAt: string
  latestLogoutAt: string
  totalDuration: number
  activeCount: number
} {
  const users: string[] = []
  const ttys: string[] = []
  let latest = records[0]
  let latestLogoutAt = ''
  let latestLogoutMs = -Infinity
  let totalDuration = 0
  let activeCount = 0
  for (const r of records) {
    if (r.user && !users.includes(r.user)) users.push(r.user)
    if (r.tty && !ttys.includes(r.tty)) ttys.push(r.tty)
    if ((r.loginMs ?? -Infinity) > (latest.loginMs ?? -Infinity)) latest = r
    if (r.logoutAt && (latestLogoutAt === '' || (r.logoutMs ?? -Infinity) > latestLogoutMs)) {
      latestLogoutMs = r.logoutMs ?? -Infinity
      latestLogoutAt = r.logoutAt
    }
    if (r.durationSec !== null && r.durationSec > 0) totalDuration += r.durationSec
    if (r.active) activeCount++
  }
  return {
    users,
    ttys,
    latestLoginAt: latest.loginAt,
    latestLogoutAt,
    totalDuration,
    activeCount
  }
}

function LoginGroupRow({
  from,
  records,
  open,
  onToggle,
  t
}: {
  from: string
  records: LoginRecord[]
  open: boolean
  onToggle: () => void
  t: Translate
}): React.JSX.Element {
  const s = groupSummary(records)
  const usersText =
    s.users.length > 2
      ? `${s.users.slice(0, 2).join(', ')} +${s.users.length - 2}`
      : s.users.join(', ')
  const ttyText =
    s.ttys.length === 1
      ? s.ttys[0]
      : s.ttys.length > 1
        ? t('panel.monitor.logins.group.terminals', { count: s.ttys.length })
        : '—'
  const label = open
    ? t('panel.monitor.logins.group.collapse')
    : t('panel.monitor.logins.group.expand')
  return (
    <div
      className={clsx(
        'mon-login-row',
        'mon-login-grid-logins',
        'mon-login-clickable',
        'mon-login-group',
        open && 'open'
      )}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      title={label}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onToggle()
        }
      }}
    >
      <span className="mon-login-cell user">
        <ChevronRight size={11} className={clsx('mon-login-chev', open && 'open')} />
        <span title={s.users.join(', ') || undefined}>{usersText || '—'}</span>
      </span>
      <span className="mon-login-cell mono">{ttyText}</span>
      <span className="mon-login-cell mono faint" title={from}>
        {from}
      </span>
      <span className="mon-login-cell mono">{s.latestLoginAt || '—'}</span>
      <span className="mon-login-cell mono faint">{s.latestLogoutAt || '—'}</span>
      <span className="mon-login-cell">
        <span className="mon-login-status">
          <span className={clsx('chip', s.activeCount > 0 && 'ok')}>
            {t('panel.monitor.logins.group.count', { count: records.length })}
          </span>
          {s.totalDuration > 0 && (
            <span className="mono faint">{durationText(s.totalDuration)}</span>
          )}
        </span>
      </span>
    </div>
  )
}

function SessionRow({
  r,
  t,
  nested = false
}: {
  r: LoginRecord
  t: Translate
  nested?: boolean
}): React.JSX.Element {
  const isSystem = r.kind !== 'login'
  const terminal = isSystem ? '—' : terminalLabel(r.tty, r.detail, t)
  return (
    <div className={clsx('mon-login-row', 'mon-login-grid-logins', nested && 'mon-login-nested')}>
      <span className="mon-login-cell user">
        {isSystem ? <KindChip kind={r.kind} t={t} /> : r.user || '—'}
      </span>
      <span className="mon-login-cell mono">{terminal}</span>
      <span className="mon-login-cell mono faint" title={r.from || undefined}>
        {r.from || (isSystem ? '—' : t('panel.monitor.logins.local'))}
      </span>
      <span className="mon-login-cell mono">{r.loginAt || '—'}</span>
      <span className="mon-login-cell mono faint">{r.logoutAt || '—'}</span>
      <span className="mon-login-cell">
        <LoginStatus r={r} t={t} />
      </span>
      <LogonDetailLine detail={r.detail} t={t} />
    </div>
  )
}

function CommandRow({
  c,
  t,
  onDelete
}: {
  c: CommandRecord
  t: Translate
  onDelete: () => void
}): React.JSX.Element {
  const sessionTitleText = c.matched
    ? [c.tty, c.from, c.loginAt].filter(Boolean).join(' · ')
    : undefined
  return (
    <div className="mon-login-row mon-login-grid-commands">
      <span className="mon-login-cell mono faint" title={sessionTitleText}>
        {c.at || '—'}
      </span>
      <span className="mon-login-cell user">{c.user || '—'}</span>
      <span className="mon-login-cell mono" title={sessionTitleText}>
        {c.tty || '—'}
      </span>
      <span className="mon-login-cell mono faint">
        {c.source === 'windows' ? 'Windows' : c.source}
      </span>
      <code className="mon-login-cell mono mon-login-cmd-text" title={c.command}>
        {c.command}
      </code>
      <span className="mon-login-cell mon-login-cmd-actions">
        <button
          type="button"
          className="icon-btn xs mon-login-del"
          title={t('panel.monitor.logins.commands.delete')}
          aria-label={t('panel.monitor.logins.commands.delete')}
          onClick={onDelete}
        >
          <Trash2 size={12} />
        </button>
      </span>
    </div>
  )
}

function FailedGroupRow({
  from,
  records,
  open,
  onToggle,
  t
}: {
  from: string
  records: FailedLoginRecord[]
  open: boolean
  onToggle: () => void
  t: Translate
}): React.JSX.Element {
  const users: string[] = []
  const ttys: string[] = []
  let latestAt = records[0]?.at ?? ''
  let latestMs = records[0]?.atMs ?? -Infinity
  for (const r of records) {
    if (r.user && !users.includes(r.user)) users.push(r.user)
    if (r.tty && !ttys.includes(r.tty)) ttys.push(r.tty)
    if ((r.atMs ?? -Infinity) > latestMs) {
      latestMs = r.atMs ?? -Infinity
      latestAt = r.at
    }
  }
  const usersText =
    users.length > 2
      ? `${users.slice(0, 2).join(', ')} +${users.length - 2}`
      : users.join(', ')
  const ttyText =
    ttys.length === 1
      ? ttys[0]
      : ttys.length > 1
        ? t('panel.monitor.logins.group.terminals', { count: ttys.length })
        : '—'
  const label = open
    ? t('panel.monitor.logins.group.collapse')
    : t('panel.monitor.logins.group.expand')
  return (
    <div
      className={clsx(
        'mon-login-row',
        'mon-login-grid-failed',
        'mon-login-clickable',
        'mon-login-group',
        open && 'open'
      )}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      title={label}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onToggle()
        }
      }}
    >
      <span className="mon-login-cell user">
        <ChevronRight size={11} className={clsx('mon-login-chev', open && 'open')} />
        <span title={users.join(', ') || undefined}>{usersText || '—'}</span>
      </span>
      <span className="mon-login-cell mono">{ttyText}</span>
      <span className="mon-login-cell mono faint" title={from}>
        {from}
      </span>
      <span className="mon-login-cell mono">{latestAt || '—'}</span>
      <span className="mon-login-cell">
        <span className="chip danger">
          {t('panel.monitor.logins.group.attempts', { count: records.length })}
        </span>
      </span>
    </div>
  )
}

function FailedRow({
  r,
  t,
  nested = false
}: {
  r: FailedLoginRecord
  t: Translate
  nested?: boolean
}): React.JSX.Element {
  const terminal = terminalLabel(r.tty, r.detail, t)
  return (
    <div className={clsx('mon-login-row', 'mon-login-grid-failed', nested && 'mon-login-nested')}>
      <span className="mon-login-cell user">{r.user || '—'}</span>
      <span className="mon-login-cell mono">{terminal}</span>
      <span className="mon-login-cell mono faint" title={r.from || undefined}>
        {r.from || t('panel.monitor.logins.local')}
      </span>
      <span className="mon-login-cell mono">{r.at || '—'}</span>
      <span className="mon-login-cell mono faint" title={r.detail?.failure || undefined}>
        {r.detail?.failure || '—'}
      </span>
      <LogonDetailLine detail={r.detail} t={t} omitFailure />
    </div>
  )
}

function AccountRow({ a, t }: { a: AccountLastLogin; t: Translate }): React.JSX.Element {
  return (
    <div className="mon-login-row mon-login-grid-accounts">
      <span className="mon-login-cell user">{a.user || '—'}</span>
      <span className="mon-login-cell mono">{a.tty || '—'}</span>
      <span className="mon-login-cell mono faint" title={a.from || undefined}>
        {a.from || '—'}
      </span>
      <span className="mon-login-cell mono">
        {a.never ? (
          <span className="chip faint">{t('panel.monitor.logins.never')}</span>
        ) : (
          <span>{a.at || '—'}</span>
        )}
      </span>
    </div>
  )
}

/**
 * Login history for the active host, as a card inside the host monitor.
 *
 * Asked for when the card becomes visible and refreshed with the monitor's own
 * refresh button, not on the two-second metrics poll: wtmp does not change
 * between samples, and on a large host `last`/`lastlog` are not reads to repeat
 * every couple of seconds over the connection a terminal is typing on.
 *
 * Five views share one read: wtmp logins (and reboot/shutdown records), btmp
 * failed attempts, the commands collected from shell history / 4688, lastlog's
 * last login per account, and who is online now. Each source carries its own
 * state, so an unreadable btmp says it needs root instead of pretending there
 * have been no failed logins.
 *
 * Consecutive records from the same source address collapse into one row;
 * expanding it shows the individual logins or failed attempts. Commands live on
 * their own subpage. The filter accepts include and exclude terms (`-ip` hides
 * an address); deleting an IP's access records or a single command record hides
 * them in this app only and never rewrites the host's logs or history files.
 */
function LoginHistoryPanelImpl({
  visible = true,
  nonce = 0
}: {
  visible?: boolean
  nonce?: number
}): React.JSX.Element {
  const t = useT()
  const server = useActiveHostServer()
  const [info, setInfo] = useState<LoginHistoryInfo | { error: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [tab, setTab] = useState<LoginTab>('logins')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [deleteIpOpen, setDeleteIpOpen] = useState(false)
  const [deleteIpInput, setDeleteIpInput] = useState('')
  const [pendingDeleteCommand, setPendingDeleteCommand] = useState<CommandRecord | null>(null)
  const real = server?.demo === false

  useEffect(() => {
    setTab('logins')
    setQuery('')
    setExpanded(new Set())
    setDeleteIpOpen(false)
    setDeleteIpInput('')
    setPendingDeleteCommand(null)
  }, [server?.id])

  useEffect(() => {
    if (!server || !real || !visible) return
    let live = true
    setLoading(true)
    setInfo(null)
    const cfg = targetFor(server)
    void window.lanifshell?.fleet
      ?.loginHistory?.(cfg)
      .then((r) => {
        if (live) setInfo(r)
      })
      .catch((e: unknown) => {
        if (live) setInfo({ error: e instanceof Error ? e.message : String(e) })
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [server, real, visible, nonce])

  const val = info && !('error' in info) ? info : null
  const records = val?.records
  const logins = useMemo(() => (records ?? []).filter((r) => r.kind === 'login'), [records])
  const system = useMemo(() => (records ?? []).filter((r) => r.kind !== 'login'), [records])
  const failedAll = val?.failed
  const accountsAll = val?.accounts
  const commandsAll = val?.commands
  const failed = useMemo(() => failedAll ?? [], [failedAll])
  const accounts = useMemo(() => accountsAll ?? [], [accountsAll])
  const commands = useMemo(() => commandsAll ?? [], [commandsAll])
  const online = val?.online ?? []
  const isWindows = val?.platform === 'windows'
  const cfg = server && real ? targetFor(server) : null

  const tabs = useMemo(() => {
    const list: { id: LoginTab; label: string; count: number }[] = [
      { id: 'logins', label: t('panel.monitor.logins.tab.logins'), count: logins.length },
      { id: 'failed', label: t('panel.monitor.logins.tab.failed'), count: failed.length },
      { id: 'commands', label: t('panel.monitor.logins.tab.commands'), count: commands.length }
    ]
    if (!isWindows) {
      list.push({ id: 'accounts', label: t('panel.monitor.logins.tab.accounts'), count: accounts.length })
      list.push({ id: 'system', label: t('panel.monitor.logins.tab.system'), count: system.length })
    }
    return list
  }, [t, logins.length, failed.length, commands.length, accounts.length, system.length, isWindows])

  const currentTab: LoginTab = tabs.some((item) => item.id === tab) ? tab : 'logins'
  const terms = useMemo(() => parseFilter(query), [query])
  const toggleExpanded = (key: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const shownLogins = useMemo(
    () =>
      logins.filter((r) =>
        matchesFilter(terms, [
          r.user,
          r.tty,
          r.from,
          r.loginAt,
          r.logoutAt,
          r.status,
          logonTypeLabel(r.detail?.logonType, t),
          ...detailFields(r.detail)
        ])
      ),
    [logins, terms, t]
  )
  const loginItems = useMemo(
    () => groupConsecutiveFrom(shownLogins, 'login', (r) => r.loginAt),
    [shownLogins]
  )
  const shownFailed = useMemo(
    () =>
      failed.filter((r) =>
        matchesFilter(terms, [
          r.user,
          r.tty,
          r.from,
          r.at,
          logonTypeLabel(r.detail?.logonType, t),
          ...detailFields(r.detail)
        ])
      ),
    [failed, terms, t]
  )
  const failedItems = useMemo(
    () => groupConsecutiveFrom(shownFailed, 'failed', (r) => r.at),
    [shownFailed]
  )
  const shownCommands = useMemo(
    () =>
      commands.filter((c) =>
        matchesFilter(terms, [c.user, c.at, c.source, c.command, c.tty, c.from, c.loginAt])
      ),
    [commands, terms]
  )
  const shownAccounts = useMemo(
    () =>
      accounts.filter((a) =>
        matchesFilter(terms, [
          a.user,
          a.tty,
          a.from,
          a.at,
          a.never ? t('panel.monitor.logins.never') : ''
        ])
      ),
    [accounts, terms, t]
  )
  const shownSystem = useMemo(
    () =>
      system.filter((r) =>
        matchesFilter(terms, [r.kind, r.user, r.tty, r.from, r.loginAt, r.logoutAt, r.status])
      ),
    [system, terms]
  )

  const ipInput = deleteIpInput.trim().toLowerCase()
  const ipStats = useMemo(() => {
    if (!val || !ipInput) return { logins: 0, failed: 0, accounts: 0, commands: 0, total: 0 }
    const loginCount = val.records.filter(
      (r) => r.kind === 'login' && sameIp(r.from, ipInput)
    ).length
    const failedCount = val.failed.filter((r) => sameIp(r.from, ipInput)).length
    const accountCount = val.accounts.filter((a) => sameIp(a.from, ipInput)).length
    const commandCount = val.commands.filter((c) => sameIp(c.from ?? '', ipInput)).length
    return {
      logins: loginCount,
      failed: failedCount,
      accounts: accountCount,
      commands: commandCount,
      total: loginCount + failedCount + accountCount + commandCount
    }
  }, [val, ipInput])
  const availableIps = useMemo(() => {
    if (!val) return []
    const counts = new Map<string, { ip: string; count: number }>()
    const bump = (from: string): void => {
      const ip = from.trim()
      if (!ip) return
      const key = ip.toLowerCase()
      const cur = counts.get(key)
      if (cur) cur.count++
      else counts.set(key, { ip, count: 1 })
    }
    for (const r of val.records) if (r.kind === 'login') bump(r.from)
    for (const r of val.failed) bump(r.from)
    for (const a of val.accounts) bump(a.from)
    for (const c of val.commands) if (c.from) bump(c.from)
    return [...counts.values()]
      .sort((a, b) => b.count - a.count || a.ip.localeCompare(b.ip))
      .slice(0, 24)
  }, [val])

  const suppressRemote = async (payload: {
    records?: string[]
    commands?: string[]
  }): Promise<boolean> => {
    if (!cfg) return false
    const res = await window.lanifshell?.fleet?.suppressLoginHistory?.(cfg, payload)
    if (!res || !res.ok) {
      toast(t('panel.monitor.logins.deleteFailed', { error: res?.error || '—' }), 'error')
      return false
    }
    return true
  }

  const deleteIpRecords = async (): Promise<void> => {
    if (!val || !ipInput) return
    const recordKeys: string[] = []
    for (const r of val.records) {
      if (r.kind === 'login' && sameIp(r.from, ipInput)) recordKeys.push(loginRecordId(r))
    }
    for (const r of val.failed) if (sameIp(r.from, ipInput)) recordKeys.push(failedRecordId(r))
    for (const a of val.accounts) if (sameIp(a.from, ipInput)) recordKeys.push(accountRecordId(a))
    const commandKeys = val.commands
      .filter((c) => sameIp(c.from ?? '', ipInput))
      .map((c) => c.id)
    if (recordKeys.length === 0 && commandKeys.length === 0) return
    if (!(await suppressRemote({ records: recordKeys, commands: commandKeys }))) return
    const keys = new Set(recordKeys)
    const cmdKeys = new Set(commandKeys)
    setInfo((prev) => {
      if (!prev || 'error' in prev) return prev
      return {
        ...prev,
        records: prev.records.filter((r) => !keys.has(loginRecordId(r))),
        failed: prev.failed.filter((r) => !keys.has(failedRecordId(r))),
        accounts: prev.accounts.filter((a) => !keys.has(accountRecordId(a))),
        commands: prev.commands.filter((c) => !cmdKeys.has(c.id))
      }
    })
    toast(
      t('panel.monitor.logins.deleteIp.deleted', {
        ip: ipInput,
        count: recordKeys.length + commandKeys.length
      }),
      'ok'
    )
    setDeleteIpOpen(false)
    setDeleteIpInput('')
  }

  const deleteCommandRecord = async (c: CommandRecord): Promise<void> => {
    if (!(await suppressRemote({ commands: [c.id] }))) return
    setInfo((prev) => {
      if (!prev || 'error' in prev) return prev
      return { ...prev, commands: prev.commands.filter((item) => item.id !== c.id) }
    })
    toast(t('panel.monitor.logins.commands.deleted'), 'ok')
    setPendingDeleteCommand(null)
  }

  const sourceKind: 'history' | 'failed' | 'accounts' | null =
    currentTab === 'failed'
      ? 'failed'
      : currentTab === 'accounts'
        ? 'accounts'
        : currentTab === 'commands'
          ? null
          : 'history'
  const source =
    val && sourceKind
      ? sourceKind === 'failed'
        ? val.sources.failed
        : sourceKind === 'accounts'
          ? val.sources.accounts
          : val.sources.history
      : null
  const notice =
    val && source && sourceKind ? sourceNotice(t, sourceKind, source, val.platform) : null
  const onlineSource = val?.sources.online
  const onlineNotice =
    val && onlineSource ? sourceNotice(t, 'online', onlineSource, val.platform) : null
  const windowText =
    currentTab === 'failed'
      ? val?.failedWindow
      : currentTab === 'accounts' || currentTab === 'commands'
        ? null
        : val?.historyWindow
  const truncatedTotal = source?.truncated === true ? source.total : null

  return (
    <section className="rp-card mon-logins">
      <h4>
        <LogIn size={13} /> {t('panel.monitor.logins.title')}
        <span className="spacer" />
        {val && (
          <>
            <span className={clsx('chip', online.length > 0 && 'ok')}>
              {t('panel.monitor.logins.onlineCount', { count: online.length })}
            </span>
            <span className="chip">
              {t('panel.monitor.logins.loginCount', { count: logins.length })}
            </span>
            {failed.length > 0 && (
              <span className="chip danger">
                {t('panel.monitor.logins.failedCount', { count: failed.length })}
              </span>
            )}
          </>
        )}
      </h4>
      <div className="mon-login-body">
        {!server || !real ? (
          <span className="faint rp-small">{t('panel.monitor.notApplicable')}</span>
        ) : loading && !info ? (
          <div className="rp-empty">
            <Loader2 size={18} className="spin" />
            <span>{t('panel.monitor.reading')}</span>
          </div>
        ) : info && 'error' in info ? (
          <div className="rp-error">
            <AlertTriangle size={13} /> <span className="mono">{info.error}</span>
          </div>
        ) : val ? (
          <>
            <div className="mon-login-online">
              <span className="mon-login-online-label">{t('panel.monitor.logins.online')}</span>
              {onlineNotice && onlineNotice.text ? (
                <span className="mon-login-inline-note">
                  <AlertTriangle size={11} /> {onlineNotice.text}
                  {onlineNotice.detail && (
                    <span className="faint mono" title={onlineNotice.detail}>
                      {' '}
                      · {onlineNotice.detail}
                    </span>
                  )}
                </span>
              ) : online.length === 0 ? (
                <span className="faint rp-small">{t('panel.monitor.logins.onlineNone')}</span>
              ) : (
                online.map((s, i) => (
                  <span
                    className="mon-login-session"
                    key={`${s.user}|${s.tty}|${s.loginAt}|${s.pid ?? i}`}
                    title={sessionTitle(s, t)}
                  >
                    <span className="mono">
                      {s.detail?.domain ? `${s.detail.domain}\\${s.user}` : s.user || '—'}
                    </span>
                    <span className="faint">{terminalLabel(s.tty, s.detail, t)}</span>
                    {s.from && <span className="mono faint">{s.from}</span>}
                    {s.loginAt && <span className="faint mono">{s.loginAt}</span>}
                    {s.idle && (
                      <span className="faint">
                        {t('panel.monitor.logins.idleShort', { idle: s.idle })}
                      </span>
                    )}
                    {s.pid !== null && <span className="faint mono">PID {s.pid}</span>}
                    {s.what && (
                      <span className="mono mon-login-what" title={s.what}>
                        {s.what}
                      </span>
                    )}
                  </span>
                ))
              )}
            </div>

            <div className="mon-port-tools">
              <Search size={12} className="faint" />
              <input
                className="input mon-port-filter"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('panel.monitor.logins.search')}
              />
              {query && (
                <button
                  className="icon-btn xs"
                  onClick={() => setQuery('')}
                  title={t('common.clear')}
                >
                  <X size={12} />
                </button>
              )}
              <button
                className="btn sm"
                onClick={() => {
                  setDeleteIpInput('')
                  setDeleteIpOpen(true)
                }}
                title={t('panel.monitor.logins.deleteIp.title')}
              >
                <Trash2 size={11} /> {t('panel.monitor.logins.deleteIp.button')}
              </button>
              <span className="spacer" />
              <span className="segment">
                {tabs.map((item) => (
                  <button
                    key={item.id}
                    className={clsx('seg-btn', currentTab === item.id && 'active')}
                    onClick={() => setTab(item.id)}
                  >
                    {item.label} <span className="count">{item.count}</span>
                  </button>
                ))}
              </span>
            </div>

            <div className="mon-login-scroll">
              {source && source.state !== 'ok' ? (
                <div className="mon-login-notice">
                  <AlertTriangle size={12} />
                  <span>{notice?.text}</span>
                  {notice?.detail && (
                    <span className="faint mono mon-login-notice-detail">{notice.detail}</span>
                  )}
                </div>
              ) : currentTab === 'logins' ? (
                shownLogins.length === 0 ? (
                  <div className="mon-login-empty">
                    {terms.length > 0
                      ? t('panel.monitor.logins.noMatch')
                      : t('panel.monitor.logins.empty.logins')}
                  </div>
                ) : (
                  <div className="mon-login-table">
                    <div className="mon-login-row head mon-login-grid-logins">
                      <span>{t('panel.monitor.logins.col.user')}</span>
                      <span>{t('panel.monitor.logins.col.terminal')}</span>
                      <span>{t('panel.monitor.logins.col.from')}</span>
                      <span>{t('panel.monitor.logins.col.login')}</span>
                      <span>{t('panel.monitor.logins.col.logout')}</span>
                      <span>{t('panel.monitor.logins.col.status')}</span>
                    </div>
                    {loginItems.map((item) =>
                      item.kind === 'group' ? (
                        <Fragment key={item.key}>
                          <LoginGroupRow
                            from={item.from}
                            records={item.records}
                            open={expanded.has(item.key)}
                            onToggle={() => toggleExpanded(item.key)}
                            t={t}
                          />
                          {expanded.has(item.key) && (
                            <div className="mon-login-group-members">
                              {item.records.map((r, idx) => (
                                <SessionRow key={`${item.key}:${idx}`} r={r} t={t} nested />
                              ))}
                            </div>
                          )}
                        </Fragment>
                      ) : (
                        <SessionRow key={item.key} r={item.record} t={t} />
                      )
                    )}
                  </div>
                )
              ) : currentTab === 'failed' ? (
                shownFailed.length === 0 ? (
                  <div className="mon-login-empty">
                    {terms.length > 0
                      ? t('panel.monitor.logins.noMatch')
                      : t('panel.monitor.logins.empty.failed')}
                  </div>
                ) : (
                  <div className="mon-login-table">
                    <div className="mon-login-row head mon-login-grid-failed">
                      <span>{t('panel.monitor.logins.col.user')}</span>
                      <span>{t('panel.monitor.logins.col.terminal')}</span>
                      <span>{t('panel.monitor.logins.col.from')}</span>
                      <span>{t('panel.monitor.logins.col.time')}</span>
                      <span>{t('panel.monitor.logins.col.failure')}</span>
                    </div>
                    {failedItems.map((item) =>
                      item.kind === 'group' ? (
                        <Fragment key={item.key}>
                          <FailedGroupRow
                            from={item.from}
                            records={item.records}
                            open={expanded.has(item.key)}
                            onToggle={() => toggleExpanded(item.key)}
                            t={t}
                          />
                          {expanded.has(item.key) && (
                            <div className="mon-login-group-members">
                              {item.records.map((r, idx) => (
                                <FailedRow key={`${item.key}:${idx}`} r={r} t={t} nested />
                              ))}
                            </div>
                          )}
                        </Fragment>
                      ) : (
                        <FailedRow key={item.key} r={item.record} t={t} />
                      )
                    )}
                  </div>
                )
              ) : currentTab === 'commands' ? (
                <>
                  {val.commandsSummary &&
                    (val.commandsSummary.untimed || val.commandsSummary.denied) && (
                      <div className="mon-login-notice">
                        <AlertTriangle size={12} />
                        <span>
                          {val.commandsSummary.untimed &&
                            t('panel.monitor.logins.commands.untimed')}
                          {val.commandsSummary.untimed && val.commandsSummary.denied && ' '}
                          {val.commandsSummary.denied &&
                            t('panel.monitor.logins.commands.denied')}
                        </span>
                      </div>
                    )}
                  {shownCommands.length === 0 ? (
                    <div className="mon-login-empty">
                      {terms.length > 0
                        ? t('panel.monitor.logins.noMatch')
                        : isWindows
                          ? t('panel.monitor.logins.empty.commandsWindows')
                          : t('panel.monitor.logins.empty.commands')}
                    </div>
                  ) : (
                    <div className="mon-login-table mon-login-commands-table">
                      <div className="mon-login-row head mon-login-grid-commands">
                        <span>{t('panel.monitor.logins.col.time')}</span>
                        <span>{t('panel.monitor.logins.col.user')}</span>
                        <span>{t('panel.monitor.logins.col.terminal')}</span>
                        <span>{t('panel.monitor.logins.col.shell')}</span>
                        <span>{t('panel.monitor.logins.col.command')}</span>
                        <span />
                      </div>
                      {shownCommands.map((c) => (
                        <CommandRow
                          key={c.id}
                          c={c}
                          t={t}
                          onDelete={() => setPendingDeleteCommand(c)}
                        />
                      ))}
                    </div>
                  )}
                </>
              ) : currentTab === 'accounts' ? (
                shownAccounts.length === 0 ? (
                  <div className="mon-login-empty">
                    {terms.length > 0
                      ? t('panel.monitor.logins.noMatch')
                      : t('panel.monitor.logins.empty.accounts')}
                  </div>
                ) : (
                  <div className="mon-login-table">
                    <div className="mon-login-row head mon-login-grid-accounts">
                      <span>{t('panel.monitor.logins.col.user')}</span>
                      <span>{t('panel.monitor.logins.col.terminal')}</span>
                      <span>{t('panel.monitor.logins.col.from')}</span>
                      <span>{t('panel.monitor.logins.col.lastLogin')}</span>
                    </div>
                    {shownAccounts.map((a, i) => (
                      <AccountRow key={`${a.user}|${i}`} a={a} t={t} />
                    ))}
                  </div>
                )
              ) : shownSystem.length === 0 ? (
                <div className="mon-login-empty">
                  {terms.length > 0
                    ? t('panel.monitor.logins.noMatch')
                    : t('panel.monitor.logins.empty.system')}
                </div>
              ) : (
                <div className="mon-login-table">
                  <div className="mon-login-row head mon-login-grid-logins">
                    <span>{t('panel.monitor.logins.col.event')}</span>
                    <span>{t('panel.monitor.logins.col.terminal')}</span>
                    <span>{t('panel.monitor.logins.col.from')}</span>
                    <span>{t('panel.monitor.logins.col.login')}</span>
                    <span>{t('panel.monitor.logins.col.logout')}</span>
                    <span>{t('panel.monitor.logins.col.status')}</span>
                  </div>
                  {shownSystem.map((r, i) => (
                    <SessionRow key={`${r.kind}|${r.loginAt}|${i}`} r={r} t={t} />
                  ))}
                </div>
              )}
            </div>

            {(windowText || truncatedTotal !== null) && (
              <div
                className="mon-login-window mono"
                title={[windowText, truncatedTotal !== null ? String(truncatedTotal) : null]
                  .filter(Boolean)
                  .join(' · ')}
              >
                {windowText && (
                  <span>{t('panel.monitor.logins.window', { window: windowText })}</span>
                )}
                {windowText && truncatedTotal !== null && <span> · </span>}
                {truncatedTotal !== null && (
                  <span>{t('panel.monitor.logins.truncated', { total: truncatedTotal })}</span>
                )}
              </div>
            )}
          </>
        ) : null}
      </div>
      {deleteIpOpen &&
        createPortal(
          <Modal
            title={t('panel.monitor.logins.deleteIp.title')}
            onClose={() => {
              setDeleteIpOpen(false)
              setDeleteIpInput('')
            }}
            confirm={{
              label: t('common.delete'),
              destructive: true,
              disabled: ipStats.total === 0,
              onClick: () => void deleteIpRecords()
            }}
          >
            <div className="mon-login-delete-ip">
              <input
                className="input"
                autoFocus
                value={deleteIpInput}
                onChange={(e) => setDeleteIpInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && ipStats.total > 0) {
                    e.preventDefault()
                    void deleteIpRecords()
                  }
                }}
                placeholder={t('panel.monitor.logins.deleteIp.placeholder')}
              />
              {availableIps.length > 0 && (
                <div className="mon-login-ip-chips">
                  {availableIps.map((item) => (
                    <button
                      key={item.ip}
                      type="button"
                      className={clsx('chip', ipInput === item.ip.toLowerCase() && 'ok')}
                      onClick={() => setDeleteIpInput(item.ip)}
                    >
                      {item.ip} <span className="faint">{item.count}</span>
                    </button>
                  ))}
                </div>
              )}
              <p className="s-desc">
                {ipInput
                  ? ipStats.total > 0
                    ? t('panel.monitor.logins.deleteIp.match', {
                        logins: ipStats.logins,
                        failed: ipStats.failed,
                        accounts: ipStats.accounts,
                        commands: ipStats.commands
                      })
                    : t('panel.monitor.logins.deleteIp.none')
                  : t('panel.monitor.logins.deleteIp.hint')}
              </p>
              <p className="s-desc faint">{t('panel.monitor.logins.localOnlyNote')}</p>
            </div>
          </Modal>,
          document.body
        )}
      {pendingDeleteCommand &&
        createPortal(
          <Modal
            title={t('panel.monitor.logins.commands.deleteTitle')}
            subtitle={
              pendingDeleteCommand.at
                ? `${pendingDeleteCommand.user} · ${pendingDeleteCommand.at}`
                : pendingDeleteCommand.user
            }
            onClose={() => setPendingDeleteCommand(null)}
            confirm={{
              label: t('common.delete'),
              destructive: true,
              onClick: () => void deleteCommandRecord(pendingDeleteCommand)
            }}
          >
            <code className="mon-login-delete-cmd mono">{pendingDeleteCommand.command}</code>
            <p className="s-desc faint">{t('panel.monitor.logins.localOnlyNote')}</p>
          </Modal>,
          document.body
        )}
    </section>
  )
}

/** Memoised against the parent's live-sample re-renders: the card is a slow
 *  inventory, fetched on open and on refresh, not every two seconds. */
export const LoginHistoryPanel = memo(LoginHistoryPanelImpl)
