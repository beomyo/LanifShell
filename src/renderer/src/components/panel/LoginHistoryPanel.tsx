import { Fragment, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ChevronRight, LogIn, Loader2, Search, X } from 'lucide-react'
import { useActiveHost } from './ActiveHostMetrics'
import { sshTargetFor } from '../../lib/ssh'
import { clsx } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { LOCAL_ID, LOCAL_TARGET } from '../../../../shared/execTarget'
import type { MessageKey, Translate } from '../../../../shared/i18n'
import type {
  AccountLastLogin,
  FailedLoginRecord,
  LoginHistoryInfo,
  LoginRecord,
  LoginSourceStatus,
  LogonDetail,
  OnlineSession
} from '../../../../shared/loginHistory'
import type { Server } from '../../types'

type LoginTab = 'logins' | 'failed' | 'accounts' | 'system'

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

function matchesQuery(q: string, fields: Array<string | number | null | undefined>): boolean {
  if (!q) return true
  return fields.some((f) => f !== null && f !== undefined && String(f).toLowerCase().includes(q))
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

function SessionDetail({
  r,
  t,
  isWindows
}: {
  r: LoginRecord
  t: Translate
  isWindows: boolean
}): React.JSX.Element {
  const a = r.activity
  const commands = a?.commands ?? []
  const unattributed = a?.unattributed ?? []
  const shells = a?.shells ?? []
  const hasAny = commands.length > 0 || unattributed.length > 0
  return (
    <div className="mon-login-detail">
      {commands.length > 0 && (
        <>
          <div className="mon-login-cmds-head" title={shells.join(', ') || undefined}>
            {t('panel.monitor.logins.commands.title', { count: commands.length })}
          </div>
          <ol className="mon-login-cmds">
            {commands.map((c, i) => (
              <li className="mon-login-cmd" key={`${c.atMs ?? 0}|${i}`}>
                <span className="mon-login-cmd-time mono faint" title={c.source}>
                  {c.at ? c.at.slice(5) : '—'}
                </span>
                <code className="mon-login-cmd-text mono" title={c.command}>
                  {c.command}
                </code>
              </li>
            ))}
          </ol>
        </>
      )}
      {unattributed.length > 0 && (
        <>
          <div className="mon-login-cmds-head faint">
            {t('panel.monitor.logins.commands.untimedList', { count: unattributed.length })}
          </div>
          <ol className="mon-login-cmds">
            {unattributed.map((c, i) => (
              <li className="mon-login-cmd" key={`${c.source}|${i}`}>
                <code className="mon-login-cmd-text mono" title={c.command}>
                  {c.command}
                </code>
              </li>
            ))}
          </ol>
        </>
      )}
      {!hasAny && (
        <div className="mon-login-cmd-note">
          {a?.denied
            ? t('panel.monitor.logins.commands.denied')
            : a?.untimed
              ? t('panel.monitor.logins.commands.untimed')
              : isWindows
                ? t('panel.monitor.logins.commands.noneWindows')
                : t('panel.monitor.logins.commands.none')}
        </div>
      )}
      {hasAny && commands.length > 0 && a?.untimed && (
        <div className="mon-login-cmd-note">{t('panel.monitor.logins.commands.untimed')}</div>
      )}
      {hasAny && a?.denied && (
        <div className="mon-login-cmd-note">{t('panel.monitor.logins.commands.denied')}</div>
      )}
    </div>
  )
}

function SessionRow({
  r,
  t,
  open = false,
  onToggle,
  nested = false,
  isWindows = false
}: {
  r: LoginRecord
  t: Translate
  open?: boolean
  onToggle?: () => void
  nested?: boolean
  isWindows?: boolean
}): React.JSX.Element {
  const isSystem = r.kind !== 'login'
  const expandable = !isSystem && onToggle !== undefined
  const terminal = isSystem ? '—' : terminalLabel(r.tty, r.detail, t)
  const cmdCount = r.activity?.commands.length ?? 0
  const label = open
    ? t('panel.monitor.logins.commands.collapse')
    : cmdCount > 0
      ? t('panel.monitor.logins.commands.expandCount', { count: cmdCount })
      : t('panel.monitor.logins.commands.expand')
  const row = (
    <div
      className={clsx(
        'mon-login-row',
        'mon-login-grid-logins',
        nested && 'mon-login-nested',
        expandable && 'mon-login-clickable',
        open && 'open'
      )}
      {...(expandable
        ? {
            role: 'button',
            tabIndex: 0,
            'aria-expanded': open,
            title: label,
            onClick: onToggle,
            onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onToggle?.()
              }
            }
          }
        : {})}
    >
      <span className="mon-login-cell user">
        {expandable && <ChevronRight size={11} className={clsx('mon-login-chev', open && 'open')} />}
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
  if (!expandable) return row
  return (
    <>
      {row}
      {open && <SessionDetail r={r} t={t} isWindows={isWindows} />}
    </>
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
 * Four views share one read: wtmp logins (and reboot/shutdown records), btmp
 * failed attempts, lastlog's last login per account, and who is online now.
 * Each source carries its own state, so an unreadable btmp says it needs root
 * instead of pretending there have been no failed logins.
 *
 * Consecutive records from the same source address collapse into one row;
 * expanding it shows the individual logins or failed attempts. Each login can
 * then be expanded to show the commands its owner ran, when the host left a
 * timestamped history (or 4688 events on Windows).
 */
export function LoginHistoryPanel({
  visible = true,
  nonce = 0
}: {
  visible?: boolean
  nonce?: number
}): React.JSX.Element {
  const t = useT()
  const { server } = useActiveHost()
  const [info, setInfo] = useState<LoginHistoryInfo | { error: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [tab, setTab] = useState<LoginTab>('logins')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const real = server?.demo === false

  useEffect(() => {
    setTab('logins')
    setQuery('')
    setExpanded(new Set())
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
  const failed = useMemo(() => failedAll ?? [], [failedAll])
  const accounts = useMemo(() => accountsAll ?? [], [accountsAll])
  const online = val?.online ?? []
  const isWindows = val?.platform === 'windows'

  const tabs = useMemo(() => {
    const list: { id: LoginTab; label: string; count: number }[] = [
      { id: 'logins', label: t('panel.monitor.logins.tab.logins'), count: logins.length },
      { id: 'failed', label: t('panel.monitor.logins.tab.failed'), count: failed.length }
    ]
    if (!isWindows) {
      list.push({ id: 'accounts', label: t('panel.monitor.logins.tab.accounts'), count: accounts.length })
      list.push({ id: 'system', label: t('panel.monitor.logins.tab.system'), count: system.length })
    }
    return list
  }, [t, logins.length, failed.length, accounts.length, system.length, isWindows])

  const currentTab: LoginTab = tabs.some((item) => item.id === tab) ? tab : 'logins'
  const q = query.trim().toLowerCase()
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
        matchesQuery(q, [
          r.user,
          r.tty,
          r.from,
          r.loginAt,
          r.logoutAt,
          r.status,
          logonTypeLabel(r.detail?.logonType, t),
          ...detailFields(r.detail),
          ...(r.activity?.commands.map((c) => c.command) ?? []),
          ...(r.activity?.unattributed.map((c) => c.command) ?? [])
        ])
      ),
    [logins, q, t]
  )
  const loginItems = useMemo(
    () => groupConsecutiveFrom(shownLogins, 'login', (r) => r.loginAt),
    [shownLogins]
  )
  const shownFailed = useMemo(
    () =>
      failed.filter((r) =>
        matchesQuery(q, [
          r.user,
          r.tty,
          r.from,
          r.at,
          logonTypeLabel(r.detail?.logonType, t),
          ...detailFields(r.detail)
        ])
      ),
    [failed, q, t]
  )
  const failedItems = useMemo(
    () => groupConsecutiveFrom(shownFailed, 'failed', (r) => r.at),
    [shownFailed]
  )
  const shownAccounts = useMemo(
    () =>
      accounts.filter((a) =>
        matchesQuery(q, [
          a.user,
          a.tty,
          a.from,
          a.at,
          a.never ? t('panel.monitor.logins.never') : ''
        ])
      ),
    [accounts, q, t]
  )
  const shownSystem = useMemo(
    () =>
      system.filter((r) =>
        matchesQuery(q, [r.kind, r.user, r.tty, r.from, r.loginAt, r.logoutAt, r.status])
      ),
    [system, q]
  )

  const sourceKind: 'history' | 'failed' | 'accounts' =
    currentTab === 'failed' ? 'failed' : currentTab === 'accounts' ? 'accounts' : 'history'
  const source = val
    ? sourceKind === 'failed'
      ? val.sources.failed
      : sourceKind === 'accounts'
        ? val.sources.accounts
        : val.sources.history
    : null
  const notice = val && source ? sourceNotice(t, sourceKind, source, val.platform) : null
  const onlineSource = val?.sources.online
  const onlineNotice =
    val && onlineSource ? sourceNotice(t, 'online', onlineSource, val.platform) : null
  const windowText =
    currentTab === 'failed' ? val?.failedWindow : currentTab === 'accounts' ? null : val?.historyWindow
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
                    {query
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
                              {item.records.map((r, idx) => {
                                const key = `${item.key}:${idx}`
                                return (
                                  <SessionRow
                                    key={key}
                                    r={r}
                                    t={t}
                                    nested
                                    isWindows={isWindows}
                                    open={expanded.has(key)}
                                    onToggle={() => toggleExpanded(key)}
                                  />
                                )
                              })}
                            </div>
                          )}
                        </Fragment>
                      ) : (
                        <SessionRow
                          key={item.key}
                          r={item.record}
                          t={t}
                          isWindows={isWindows}
                          open={expanded.has(item.key)}
                          onToggle={() => toggleExpanded(item.key)}
                        />
                      )
                    )}
                  </div>
                )
              ) : currentTab === 'failed' ? (
                shownFailed.length === 0 ? (
                  <div className="mon-login-empty">
                    {query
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
              ) : currentTab === 'accounts' ? (
                shownAccounts.length === 0 ? (
                  <div className="mon-login-empty">
                    {query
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
                  {query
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
    </section>
  )
}
