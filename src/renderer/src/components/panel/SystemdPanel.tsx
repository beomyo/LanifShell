import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronRight,
  CirclePlay,
  CircleStop,
  Loader2,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  Server as ServerIcon,
  X
} from 'lucide-react'
import { Modal } from '../common/Modal'
import { useT } from '../../lib/i18n'
import { bytes, clsx } from '../../lib/format'
import { toast } from '../../store/toast'
import { sshTargetFor } from '../../lib/ssh'
import { LOCAL_ID, LOCAL_TARGET } from '../../../../shared/execTarget'
import {
  systemdActionPlan,
  systemdStateKey,
  systemdTone,
  type SystemdUnitAction,
  type SystemdUnitDetail,
  type SystemdUnitList,
  type SystemdUnitRow
} from '../../../../shared/systemdUnits'
import type { Server } from '../../types'

type ServiceFilter = 'all' | 'failed' | 'running' | 'inactive'

const execTargetFor = (server: Server): ReturnType<typeof sshTargetFor> =>
  server.id === LOCAL_ID
    ? (LOCAL_TARGET as unknown as ReturnType<typeof sshTargetFor>)
    : sshTargetFor(server)

const ACTION_LABEL: Record<SystemdUnitAction, string> = {
  start: 'panel.systemd.action.start',
  stop: 'panel.systemd.action.stop',
  restart: 'panel.systemd.action.restart',
  reload: 'panel.systemd.action.reload',
  enable: 'panel.systemd.action.enable',
  disable: 'panel.systemd.action.disable'
}

/** Actions that interrupt what the unit is serving, and therefore confirm first. */
const INTERRUPTING: ReadonlySet<SystemdUnitAction> = new Set(['stop', 'restart', 'reload'])

interface ConfirmAsk {
  unit: SystemdUnitRow
  action: SystemdUnitAction
  sudo: boolean
}

/**
 * Systemd services on the active host, as a card in the host monitor.
 *
 * The two-second metrics poll carries only running/failed/activating units and
 * nothing about whether a unit is enabled. That was enough for a status strip
 * and not enough to manage: this card reads the FULL inventory when the view
 * is shown or the refresh button is pressed, shows every unit with its real
 * state and enabled state, offers the one action that fits that state as a
 * labelled button on the row, and opens a manage dialog with the unit's
 * properties, command line and journal plus the full set of controls.
 *
 * Deliberate interaction rules:
 *  - every button has visible text, not just an icon or a raw command;
 *  - the row shows ONE primary action that applies to the current state
 *    (start for a stopped unit, restart for a running one), plus "管理";
 *  - the dialog lists only actions that apply to the state, grouped under
 *    "运行控制" and "开机自启", and disables the unusable ones with a reason;
 *  - interrupting actions confirm with a sentence about what will happen,
 *    never with just the shell command (the command is shown as secondary
 *    detail for anyone who wants it);
 *  - a refused unprivileged action offers a root retry as a separate,
 *    explicit press — sudo -n never prompts.
 */
function SystemdPanelImpl({
  server,
  visible,
  nonce,
  fallback
}: {
  server: Server
  /** False while the monitor view is hidden: no polling and no reads. */
  visible: boolean
  /** Bumped by the monitor's own refresh button. */
  nonce: number
  /** The units the two-second sample last saw, used until the full list loads. */
  fallback: {
    services: { name: string; active: string; sub: string; description: string }[] | null
    systemdState: string | null | undefined
  }
}): React.JSX.Element {
  const t = useT()
  const target = useMemo(() => execTargetFor(server), [server])
  const real = server.demo === false
  const [list, setList] = useState<SystemdUnitList | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<ServiceFilter>('all')
  const [query, setQuery] = useState('')
  const [manageName, setManageName] = useState<string | null>(null)
  const [detail, setDetail] = useState<SystemdUnitDetail | { error: string } | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmAsk | null>(null)
  const [reloadRev, setReloadRev] = useState(0)
  const alive = useRef(true)

  const read = useCallback(async (): Promise<void> => {
    if (!real) return
    setLoading(true)
    setError(null)
    try {
      const r = await window.lanifshell?.fleet?.systemdList?.(target)
      if (!alive.current) return
      if (!r) {
        setError(t('panel.systemd.readFailed', { error: 'IPC unavailable' }))
      } else if ('error' in r) {
        setError(t('panel.systemd.readFailed', { error: r.error }))
      } else {
        setList(r)
        if (!r.available) setError(r.reason ?? t('panel.systemd.unavailable'))
      }
    } finally {
      if (alive.current) setLoading(false)
    }
  }, [real, target, t])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // A different host's units are not this host's list: drop what was read so
  // the card never shows one server's services under another's name.
  useEffect(() => {
    setList(null)
    setError(null)
    setManageName(null)
    setConfirm(null)
    setActionError(null)
  }, [server.id, server.rev])

  // Read when the view is shown, when the refresh button asks, and when a unit
  // was changed here. Never on a timer: a unit inventory is two systemctl
  // calls on the connection the terminal types over.
  useEffect(() => {
    if (!visible || !real) return
    void read()
  }, [visible, real, nonce, reloadRev, read])

  const units: SystemdUnitRow[] = useMemo(() => {
    if (list && list.available) return list.units
    // The fallback is only the sampled running/failed set: still useful to
    // look at while the full list loads or on a host where it could not run.
    const fb = fallback.services ?? []
    return fb.map((s) => ({
      unit: `${s.name}.service`,
      active: s.active,
      sub: s.sub,
      unitFile: '—',
      load: 'loaded',
      description: s.description
    }))
  }, [list, fallback.services])

  // The dialog's unit is looked up from the live list, so after an action
  // (restart, stop, enable …) the dialog's buttons and state follow the new
  // row the list reload produced rather than the snapshot at click time.
  const manageRow = useMemo(
    () => (manageName ? units.find((u) => u.unit === manageName) ?? null : null),
    [units, manageName]
  )

  // Read the dialog's detail whenever it opens, after an action, or on refresh.
  useEffect(() => {
    if (!manageName || !real) return
    let live = true
    setDetail(null)
    setDetailLoading(true)
    void window.lanifshell?.fleet
      ?.systemdUnitDetail?.(target, manageName)
      .then((r) => live && setDetail(r ?? { error: 'IPC unavailable' }))
      .catch((e: unknown) => live && setDetail({ error: e instanceof Error ? e.message : String(e) }))
      .finally(() => live && setDetailLoading(false))
    return () => {
      live = false
    }
  }, [manageName, real, target, reloadRev])

  const counts = useMemo(() => {
    let failed = 0
    let running = 0
    let inactive = 0
    for (const u of units) {
      const k = systemdStateKey(u.active, u.sub)
      if (k === 'failed') failed++
      else if (k === 'running') running++
      else if (k === 'inactive') inactive++
    }
    return { failed, running, inactive }
  }, [units])

  const ordered = useMemo(() => {
    const rank = (u: SystemdUnitRow): number => {
      const k = systemdStateKey(u.active, u.sub)
      return k === 'failed' ? 0 : k === 'starting' ? 1 : k === 'running' ? 2 : 3
    }
    return [...units].sort((a, b) => rank(a) - rank(b) || a.unit.localeCompare(b.unit))
  }, [units])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return ordered.filter((u) => {
      const k = systemdStateKey(u.active, u.sub)
      if (filter === 'failed' && k !== 'failed') return false
      if (filter === 'running' && k !== 'running') return false
      if (filter === 'inactive' && k !== 'inactive') return false
      return !q || u.unit.toLowerCase().includes(q) || u.description.toLowerCase().includes(q)
    })
  }, [ordered, filter, query])

  /**
   * Route an action through the one confirmation rule.
   *
   * Interrupting actions (stop/restart/reload) and root retries confirm;
   * start/enable/disable run straight away and are undoable from the same row.
   */
  const requestAction = (unit: SystemdUnitRow, action: SystemdUnitAction, sudo = false): void => {
    setActionError(null)
    if (sudo || INTERRUPTING.has(action)) {
      setConfirm({ unit, action, sudo })
      return
    }
    void runAction(unit, action, false)
  }

  const runAction = async (unit: SystemdUnitRow, action: SystemdUnitAction, sudo: boolean): Promise<void> => {
    setConfirm(null)
    setBusyAction(`${unit.unit}:${action}`)
    try {
      const r = await window.lanifshell?.fleet?.systemdAct?.(target, action, unit.unit, { sudo })
      if (!r) {
        const msg = t('panel.systemd.actFailed', {
          unit: unit.unit,
          action: t(ACTION_LABEL[action] as never),
          error: 'IPC unavailable'
        })
        setActionError(msg)
        toast(msg, 'error')
        return
      }
      if (r.ok) {
        toast(
          t('panel.systemd.actDone', {
            unit: unit.unit,
            action: t(ACTION_LABEL[action] as never)
          }),
          'ok'
        )
        setReloadRev((n) => n + 1)
        return
      }
      if (r.sudoRefused) {
        // A refused unprivileged action: offer root as a second explicit press.
        // Never escalate silently — the user approved "restart this unit", not
        // "restart it as root if the unprivileged try says no".
        setConfirm({ unit, action, sudo: true })
        return
      }
      const msg = t('panel.systemd.actFailed', {
        unit: unit.unit,
        action: t(ACTION_LABEL[action] as never),
        error: r.error ?? ''
      })
      setActionError(msg)
      toast(msg, 'error')
    } catch (e) {
      const msg = t('panel.systemd.actFailed', {
        unit: unit.unit,
        action: t(ACTION_LABEL[action] as never),
        error: e instanceof Error ? e.message : String(e)
      })
      setActionError(msg)
      toast(msg, 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const stateLabel = (u: SystemdUnitRow): string => stateText(t, u.active, u.sub)

  return (
    <section className="rp-card mon-services">
      <h4>
        <ServerIcon size={13} /> {t('panel.monitor.services')}
        <span className="spacer" />
        {fallback.systemdState && (
          <span
            className={clsx(
              'chip',
              fallback.systemdState === 'degraded' && 'danger',
              fallback.systemdState === 'running' && 'ok',
              fallback.systemdState === 'starting' && 'warn'
            )}
            title={t('panel.monitor.systemd.stateHint')}
          >
            {fallback.systemdState}
          </span>
        )}
        {real && (
          <button
            className="icon-btn xs"
            title={t('panel.systemd.refresh')}
            aria-label={t('panel.systemd.refresh')}
            disabled={loading}
            onClick={() => void read()}
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          </button>
        )}
      </h4>
      {!real ? (
        <span className="faint rp-small">{t('panel.monitor.servicesUnavailable')}</span>
      ) : error && units.length === 0 ? (
        <span className="faint rp-small">{error}</span>
      ) : loading && units.length === 0 ? (
        <span className="faint rp-small">
          <Loader2 size={12} className="spin" /> {t('panel.monitor.reading')}
        </span>
      ) : units.length === 0 ? (
        <span className="faint rp-small">{t('panel.monitor.servicesNone')}</span>
      ) : (
        <>
          <div className="mon-port-tools">
            <Search size={12} className="faint" />
            <input
              className="input mon-port-filter"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('panel.monitor.systemd.search')}
            />
            {query && (
              <button
                className="icon-btn xs"
                onClick={() => setQuery('')}
                title={t('common.clear')}
                aria-label={t('common.clear')}
              >
                <X size={12} />
              </button>
            )}
            <span className="spacer" />
            <span className="segment">
              {(['all', 'failed', 'running', 'inactive'] as const).map((f) => (
                <button
                  key={f}
                  className={clsx('seg-btn', filter === f && 'active')}
                  onClick={() => setFilter(f)}
                >
                  {f === 'all'
                    ? t('panel.monitor.systemd.filterAll')
                    : f === 'failed'
                      ? t('panel.monitor.systemd.filterFailed')
                      : f === 'running'
                        ? t('panel.monitor.systemd.filterRunning')
                        : t('panel.systemd.filterInactive')}{' '}
                  <span className="count">
                    {f === 'all'
                      ? units.length
                      : f === 'failed'
                        ? counts.failed
                        : f === 'running'
                          ? counts.running
                          : counts.inactive}
                  </span>
                </button>
              ))}
            </span>
          </div>
          {list && list.available && (
            <div className="mon-svc-summary faint rp-small">
              {t('panel.systemd.summary', {
                failed: counts.failed,
                running: counts.running,
                inactive: counts.inactive
              })}
            </div>
          )}
          {actionError && (
            <div className="mon-svc-error rp-small" role="alert">
              <AlertTriangle size={12} /> <span>{actionError}</span>
              <button
                className="icon-btn xs"
                onClick={() => setActionError(null)}
                title={t('common.close')}
                aria-label={t('common.close')}
              >
                <X size={11} />
              </button>
            </div>
          )}
          <div className="mon-svc-list mon-scroll">
            {shown.map((u) => {
              const tone = systemdTone(u.active, u.sub)
              const busy = busyAction?.startsWith(`${u.unit}:`)
              const plan = systemdActionPlan(u.active, u.sub, u.unitFile)
              return (
                <div key={u.unit} className="mon-svc-item">
                  <div className="mon-svc-row">
                    <button
                      className={clsx('mon-svc', `tone-${tone}`)}
                      title={t('panel.systemd.row.openTitle', { unit: u.unit })}
                      onClick={() => setManageName(u.unit)}
                    >
                      <span className={clsx('mon-dot', tone)} />
                      <span className="mon-svc-text">
                        <span className="mono ellipsis">{u.unit}</span>
                        {u.description && <span className="faint ellipsis mon-sub">{u.description}</span>}
                      </span>
                      {u.unitFile && u.unitFile !== '—' && (
                        <span
                          className={clsx(
                            'chip mon-svc-enabled',
                            /^enabled/.test(u.unitFile) ? 'ok' : 'faint'
                          )}
                        >
                          {unitFileLabel(t, u.unitFile)}
                        </span>
                      )}
                      <span className={clsx('chip', tone !== 'muted' && tone)}>{stateLabel(u)}</span>
                      <ChevronRight size={11} className="mon-svc-chevron" />
                    </button>
                    <div className="mon-svc-row-actions">
                      {busy ? (
                        <span className="mon-svc-busy faint rp-small">
                          <Loader2 size={12} className="spin" /> {t('panel.systemd.working')}
                        </span>
                      ) : (
                        <>
                          {plan.primary && (
                            <button
                              className={clsx('btn sm', !INTERRUPTING.has(plan.primary) && 'primary')}
                              title={t('panel.systemd.action.primary', {
                                action: t(ACTION_LABEL[plan.primary] as never),
                                unit: u.unit
                              })}
                              onClick={(ev) => {
                                ev.stopPropagation()
                                requestAction(u, plan.primary as SystemdUnitAction)
                              }}
                            >
                              <ActionIcon action={plan.primary} />
                              {t(ACTION_LABEL[plan.primary] as never)}
                            </button>
                          )}
                          <button
                            className="btn sm"
                            title={t('panel.systemd.row.openTitle', { unit: u.unit })}
                            onClick={() => setManageName(u.unit)}
                          >
                            {t('panel.systemd.manage')}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
            {shown.length === 0 && (
              <span className="faint rp-small">{t('panel.monitor.systemd.noMatch')}</span>
            )}
          </div>
        </>
      )}

      {manageRow && (
        <UnitManageDialog
          unit={manageRow}
          detail={detail}
          loading={detailLoading}
          busyAction={busyAction}
          onClose={() => {
            setManageName(null)
            setDetail(null)
          }}
          onAction={(action) => requestAction(manageRow, action)}
          onReload={() => setReloadRev((n) => n + 1)}
        />
      )}

      {confirm && (
        <Modal
          title={
            confirm.sudo
              ? t('panel.systemd.confirm.sudoTitle')
              : t('panel.systemd.confirm.title', {
                  action: t(ACTION_LABEL[confirm.action] as never),
                  unit: confirm.unit.unit
                })
          }
          onClose={() => setConfirm(null)}
          cancelLabel={t('common.cancel')}
          focusCancel
          confirm={{
            label: confirm.sudo
              ? t('panel.systemd.confirm.sudoAction')
              : t('panel.systemd.confirm.actionLabel', {
                  action: t(ACTION_LABEL[confirm.action] as never)
                }),
            destructive: !confirm.sudo && INTERRUPTING.has(confirm.action),
            onClick: () => void runAction(confirm.unit, confirm.action, confirm.sudo)
          }}
        >
          <div className="systemd-confirm">
            <p>
              {confirm.sudo
                ? t('panel.systemd.confirm.sudoBody', {
                    action: t(ACTION_LABEL[confirm.action] as never),
                    unit: confirm.unit.unit
                  })
                : t(confirmBodyKey(confirm.action), {
                    unit: confirm.unit.unit
                  })}
            </p>
            <code className="systemd-confirm-cmd mono">
              {confirm.sudo ? 'sudo -n ' : ''}systemctl {confirm.action} {confirm.unit.unit}
            </code>
          </div>
        </Modal>
      )}
    </section>
  )
}

function confirmBodyKey(action: SystemdUnitAction): Parameters<ReturnType<typeof useT>>[0] {
  switch (action) {
    case 'stop':
      return 'panel.systemd.confirm.body.stop'
    case 'restart':
      return 'panel.systemd.confirm.body.restart'
    case 'reload':
      return 'panel.systemd.confirm.body.reload'
    case 'disable':
      return 'panel.systemd.confirm.body.disable'
    case 'enable':
      return 'panel.systemd.confirm.body.enable'
    case 'start':
    default:
      return 'panel.systemd.confirm.body.start'
  }
}

function unitFileLabel(t: ReturnType<typeof useT>, state: string): string {
  if (/^enabled/.test(state)) return t('panel.systemd.fileEnabled')
  if (state === 'disabled') return t('panel.systemd.fileDisabled')
  if (state === 'masked') return t('panel.systemd.fileMasked')
  if (state === 'static') return t('panel.systemd.fileStatic')
  if (state === 'generated') return t('panel.systemd.fileGenerated')
  if (state === 'indirect') return t('panel.systemd.fileIndirect')
  if (state === 'alias') return t('panel.systemd.fileAlias')
  return state
}

function ActionIcon({ action }: { action: SystemdUnitAction }): React.JSX.Element {
  switch (action) {
    case 'start':
      return <CirclePlay size={13} />
    case 'stop':
      return <CircleStop size={13} />
    case 'restart':
      return <RotateCw size={13} />
    case 'reload':
      return <RefreshCw size={13} />
    case 'enable':
      return <Power size={13} />
    case 'disable':
      return <Power size={13} />
    default:
      return <Power size={13} />
  }
}

function UnitManageDialog({
  unit,
  detail,
  loading,
  busyAction,
  onClose,
  onAction,
  onReload
}: {
  unit: SystemdUnitRow
  detail: SystemdUnitDetail | { error: string } | null
  loading: boolean
  busyAction: string | null
  onClose: () => void
  onAction: (action: SystemdUnitAction) => void
  onReload: () => void
}): React.JSX.Element {
  const t = useT()
  const plan = systemdActionPlan(unit.active, unit.sub, unit.unitFile)
  const d = detail && !('error' in detail) ? detail : null
  const busy = busyAction?.startsWith(`${unit.unit}:`)

  // Actions that do not apply to the current state are shown disabled with the
  // reason in the tooltip, rather than vanishing — a control that moves around
  // as a service starts and stops is harder to aim at than one that is greyed
  // out with a sentence explaining why.
  const controlActions: SystemdUnitAction[] = ['start', 'stop', 'restart', 'reload']
  const reasonFor = (a: SystemdUnitAction): string => {
    if (plan.process.includes(a)) return ''
    if (a === 'start') {
      // Starting is greyed out while the unit is active, activating, or
      // stopping (systemd would queue a start behind a stop).
      return unit.active === 'active' || unit.active === 'activating'
        ? t('panel.systemd.disabled.alreadyRunning')
        : t('panel.systemd.disabled.notApplicable')
    }
    if (a === 'reload') {
      return unit.active === 'inactive' || unit.sub === 'dead' || unit.sub === 'exited'
        ? t('panel.systemd.disabled.notRunning')
        : t('panel.systemd.disabled.notApplicable')
    }
    return t('panel.systemd.disabled.notApplicable')
  }
  const bootAction: 'enable' | 'disable' | null = plan.boot

  const rows: [string, string][] = []
  if (d) {
    rows.push([t('panel.systemd.field.state'), stateText(t, d.active, d.sub)])
    rows.push([t('panel.systemd.field.fileState'), unitFileLabel(t, d.unitFileState || '—')])
    rows.push([t('panel.systemd.field.load'), d.loadState || '—'])
    if (d.mainPid !== null) rows.push([t('panel.systemd.field.pid'), String(d.mainPid)])
    if (d.since) rows.push([t('panel.systemd.field.since'), d.since])
    if (d.startedAt) rows.push([t('panel.systemd.field.changed'), d.startedAt])
    if (d.memoryBytes !== null) rows.push([t('panel.systemd.field.memory'), bytes(d.memoryBytes)])
    if (d.tasks !== null) rows.push([t('panel.systemd.field.tasks'), String(d.tasks)])
    if (d.fragmentPath) rows.push([t('panel.systemd.field.fragment'), d.fragmentPath])
    if (d.workingDir) rows.push([t('panel.systemd.field.workingDir'), d.workingDir])
  }

  return (
    <Modal
      title={t('panel.systemd.dialog.title', { unit: unit.unit })}
      subtitle={d?.description || unit.description || undefined}
      onClose={onClose}
      size="lg"
      cancelLabel={null}
      confirm={{ label: t('common.close'), onClick: onClose }}
    >
      <div className="systemd-manage">
        <div className="systemd-status-bar">
          <span className={clsx('chip', systemdTone(unit.active, unit.sub) !== 'muted' && systemdTone(unit.active, unit.sub))}>
            {stateText(t, unit.active, unit.sub)}
          </span>
          {unit.unitFile && unit.unitFile !== '—' && (
            <span className={clsx('chip', /^enabled/.test(unit.unitFile) ? 'ok' : 'faint')}>
              {unitFileLabel(t, unit.unitFile)}
            </span>
          )}
          {busy && (
            <span className="faint rp-small">
              <Loader2 size={12} className="spin" /> {t('panel.systemd.working')}
            </span>
          )}
          <span className="spacer" />
          <button
            className="btn sm"
            disabled={loading || busy}
            onClick={onReload}
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} /> {t('common.refresh')}
          </button>
        </div>

        <div className="systemd-section">
          <h5>{t('panel.systemd.dialog.control')}</h5>
          <div className="systemd-btn-row">
            {controlActions.map((a) => {
              const applicable = plan.process.includes(a)
              const reason = reasonFor(a)
              const button = (
                <button
                  key={a}
                  className={clsx(
                    'btn sm',
                    applicable && a === plan.primary && 'primary',
                    INTERRUPTING.has(a) && 'danger'
                  )}
                  disabled={busy || !applicable}
                  title={reason || `${t(ACTION_LABEL[a] as never)} ${unit.unit}`}
                  onClick={() => onAction(a)}
                >
                  <ActionIcon action={a} /> {t(ACTION_LABEL[a] as never)}
                </button>
              )
              // A disabled button swallows hover in Chromium, so its tooltip
              // never appears; the wrapper carries the reason instead.
              return applicable ? (
                button
              ) : (
                <span key={a} className="systemd-btn-disabled" title={reason}>
                  {button}
                </span>
              )
            })}
          </div>
        </div>

        <div className="systemd-section">
          <h5>{t('panel.systemd.dialog.boot')}</h5>
          <div className="systemd-btn-row">
            {bootAction ? (
              <>
                <button
                  className={clsx('btn sm', bootAction === 'enable' && 'primary')}
                  disabled={busy}
                  title={t('panel.systemd.boot.hint', {
                    state: unitFileLabel(t, unit.unitFile)
                  })}
                  onClick={() => onAction(bootAction)}
                >
                  <ActionIcon action={bootAction} /> {t(ACTION_LABEL[bootAction] as never)}
                </button>
                <span className="faint rp-small">
                  {t('panel.systemd.boot.current', {
                    state: unitFileLabel(t, unit.unitFile)
                  })}
                </span>
              </>
            ) : (
              <span className="faint rp-small">
                {t('panel.systemd.boot.fixed', {
                  state: unitFileLabel(t, unit.unitFile)
                })}
              </span>
            )}
          </div>
        </div>

        {loading ? (
          <div className="rp-small faint">
            <Loader2 size={12} className="spin" /> {t('panel.monitor.reading')}
          </div>
        ) : detail && 'error' in detail ? (
          <div className="rp-small danger-text">
            <AlertTriangle size={12} /> {t('panel.monitor.readFailed', { error: detail.error })}
          </div>
        ) : d ? (
          <>
            <div className="systemd-section">
              <h5>{t('panel.systemd.dialog.info')}</h5>
              <div className="systemd-manage-meta">
                {rows.map(([k, v]) => (
                  <div className="systemd-manage-row" key={k}>
                    <span className="faint">{k}</span>
                    <span className="mono selectable">{v}</span>
                  </div>
                ))}
              </div>
            </div>
            {d.execStart.length > 0 && (
              <div className="systemd-section">
                <h5>{t('panel.systemd.field.exec')}</h5>
                <pre className="mon-unit-journal mono">{d.execStart.join('\n')}</pre>
              </div>
            )}
            <div className="systemd-section">
              <h5>{t('panel.systemd.journal')}</h5>
              {d.journal.length > 0 ? (
                <pre className="mon-unit-journal mono systemd-journal">{d.journal.join('\n')}</pre>
              ) : (
                <span className="faint rp-small">{t('panel.monitor.unit.noJournal')}</span>
              )}
            </div>
          </>
        ) : null}
      </div>
    </Modal>
  )
}

/**
 * The human-facing state of a unit, in words rather than systemd's two-column
 * vocabulary. "active/running" and "active/exited" are named separately because
 * an exited oneshot is a finished job, not a running service; anything not
 * named here falls back to the raw pair so nothing is invented.
 */
function stateText(t: ReturnType<typeof useT>, active: string, sub: string): string {
  if (active === 'failed' || sub === 'failed') return t('panel.monitor.systemd.failed')
  if (active === 'activating' || sub === 'auto-restart') return t('panel.monitor.systemd.starting')
  if (active === 'deactivating') return t('panel.systemd.state.stopping')
  if (active === 'reloading') return t('panel.systemd.state.reloading')
  if (active === 'active' && sub === 'running') return t('panel.monitor.systemd.running')
  if (sub === 'exited') return t('panel.monitor.systemd.exited')
  if (active === 'active' && sub === 'waiting') return t('panel.systemd.state.waiting')
  if (active === 'inactive' || sub === 'dead') return t('panel.systemd.state.stopped')
  if (!active || active === 'unknown') return t('panel.systemd.state.stopped')
  return t('panel.systemd.state.unknown', { active, sub: sub || '—' })
}

/** Memoised against the parent's live-sample re-renders; this card reads the
 *  full unit list on its own schedule. `fallback` is deliberately excluded from
 *  the comparison: it is only the loading placeholder for the sampled subset
 *  and is replaced by the full list as soon as that loads. */
export const SystemdPanel = memo(
  SystemdPanelImpl,
  (prev, next) =>
    prev.server === next.server &&
    prev.visible === next.visible &&
    prev.nonce === next.nonce
)
