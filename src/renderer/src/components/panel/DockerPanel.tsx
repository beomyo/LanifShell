import { memo, useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Container,
  Loader2,
  Play,
  RefreshCw,
  RotateCw,
  Square,
  TerminalSquare
} from 'lucide-react'
import { useActiveHostServer } from './ActiveHostMetrics'
import { sshTargetFor } from '../../lib/ssh'
import { LOCAL_ID, LOCAL_TARGET } from '../../../../shared/execTarget'
import { DOCKER_FAILURE_HELP, type DockerContainer, type DockerProbe } from '../../../../shared/docker'
import { toast } from '../../store/toast'
import { clsx } from '../../lib/format'
import { useT } from '../../lib/i18n'
import type { Server } from '../../types'

const POLL_MS = 6_000

function targetFor(server: Server): ReturnType<typeof sshTargetFor> {
  return server.id === LOCAL_ID
    ? (LOCAL_TARGET as unknown as ReturnType<typeof sshTargetFor>)
    : sshTargetFor(server)
}

const live = (c: DockerContainer): boolean => c.state === 'running' || c.state === 'restarting'

/**
 * Containers on the active host, in a column of their own.
 *
 * The list refreshes on a slow timer — Docker's own `ps` is cheap but the
 * connection is shared with the terminal, so six seconds is the compromise
 * between "I just started something" and "stop typing over me". Logs are only
 * fetched when a row is opened, and only once per open.
 */
function DockerPanelImpl({
  visible = true,
  embedded = false
}: {
  visible?: boolean
  /** Rendered as a card inside the host monitor rather than as its own view. */
  embedded?: boolean
}): React.JSX.Element {
  const t = useT()
  const server = useActiveHostServer()
  const [probe, setProbe] = useState<DockerProbe | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [openLog, setOpenLog] = useState<string | null>(null)
  const [logs, setLogs] = useState<Record<string, string>>({})
  const [nonce, setNonce] = useState(0)
  const alive = useRef(true)

  const real = server?.demo === false

  useEffect(() => {
    setProbe(null)
    setOpenLog(null)
    setLogs({})
  }, [server?.id])

  useEffect(() => {
    if (!server || !real || !visible) return
    alive.current = true
    const cfg = targetFor(server)
    const read = async (): Promise<void> => {
      if (document.visibilityState === 'hidden') return
      setLoading(true)
      try {
        const r = await window.lanifshell?.docker?.list?.(cfg)
        if (alive.current && r) setProbe(r)
      } catch (e) {
        if (alive.current) {
          setProbe({ ok: false, reason: 'unknown', detail: e instanceof Error ? e.message : String(e) })
        }
      } finally {
        if (alive.current) setLoading(false)
      }
    }
    void read()
    const timer = setInterval(() => void read(), POLL_MS)
    return () => {
      alive.current = false
      clearInterval(timer)
    }
  }, [server, real, nonce, visible])

  // Logs are read once when a row opens; the list poll does not touch them.
  useEffect(() => {
    if (!server || !real || !openLog) return
    if (logs[openLog] !== undefined) return
    let live = true
    const cfg = targetFor(server)
    void window.lanifshell?.docker
      ?.logs?.(cfg, openLog, 200)
      .then((r) => {
        if (!live) return
        setLogs((prev) => ({
          ...prev,
          [openLog]: r?.ok ? r.output || '(no output)' : r?.error ?? 'unavailable'
        }))
      })
      .catch((e: unknown) => {
        if (live) setLogs((prev) => ({ ...prev, [openLog]: e instanceof Error ? e.message : String(e) }))
      })
    return () => {
      live = false
    }
  }, [server, real, openLog, logs])

  const act = useCallback(
    async (c: DockerContainer, action: 'start' | 'stop' | 'restart'): Promise<void> => {
      if (!server) return
      setBusy(c.id)
      try {
        const r = await window.lanifshell?.docker?.act?.(targetFor(server), action, [c.shortId || c.id])
        if (r && !r.ok) toast(`${c.name}: ${DOCKER_FAILURE_HELP[r.reason] ?? r.detail}`, 'error')
        else if (r) {
          const bad = r.outcomes.find((o) => !o.ok)
          if (bad) toast(`${c.name}: ${bad.error ?? 'failed'}`, 'error')
        }
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e), 'error')
      } finally {
        setBusy(null)
        setNonce((n) => n + 1)
      }
    },
    [server]
  )

  const body = (
    <>
      {!server && <div className="rp-empty">打开一个会话后查看其容器。</div>}
      {server && !real && <div className="rp-empty">演示服务器不读取 Docker。</div>}
      {server && real && loading && !probe && (
        <div className="rp-empty">
          <Loader2 size={18} className="spin" />
        </div>
      )}
      {probe && !probe.ok && (
        <div className="rp-error">
          <AlertTriangle size={13} />
          <span>{DOCKER_FAILURE_HELP[probe.reason] ?? probe.detail}</span>
          <span className="faint mono rp-small">{probe.detail}</span>
        </div>
      )}
      {probe?.ok && probe.containers.length === 0 && (
        <div className="rp-empty">没有容器。</div>
      )}
      {probe?.ok &&
        probe.containers.map((c) => {
          const isOpen = openLog === c.id
          return (
            <section className="rp-card docker-row" key={c.id}>
              <div className="docker-line">
                <span className={clsx('status-dot', live(c) ? 'online' : 'offline')} />
                <span className="docker-name mono ellipsis" title={c.name}>
                  {c.name}
                </span>
                <span className="faint rp-small ellipsis" title={c.image}>
                  {c.image}
                </span>
              </div>
              <div className="docker-sub faint rp-small">
                {c.status}
                {c.ports ? ` · ${c.ports}` : ''}
              </div>
              <div className="docker-actions">
                {live(c) ? (
                  <>
                    <button className="btn sm" disabled={busy === c.id} onClick={() => void act(c, 'stop')}>
                      <Square size={11} /> 停止
                    </button>
                    <button className="btn sm" disabled={busy === c.id} onClick={() => void act(c, 'restart')}>
                      <RotateCw size={11} /> 重启
                    </button>
                  </>
                ) : (
                  <button className="btn sm" disabled={busy === c.id} onClick={() => void act(c, 'start')}>
                    <Play size={11} /> 启动
                  </button>
                )}
                <button
                  className="btn sm"
                  onClick={() => setOpenLog(isOpen ? null : c.id)}
                  title="查看日志"
                >
                  <TerminalSquare size={11} /> 日志
                  {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                </button>
              </div>
              {isOpen && (
                <pre className="log-drawer docker-log">
                  {logs[c.id] ?? '正在读取日志…'}
                </pre>
              )}
            </section>
          )
        })}
    </>
  )

  if (embedded) {
    return (
      <section className="rp-card mon-docker">
        <h4>
          <Container size={13} /> Docker
          <span className="spacer" />
          {probe?.ok && probe.version && <span className="faint mono rp-small">{probe.version}</span>}
          <button className="icon-btn xs" title={t('common.refresh')} onClick={() => setNonce((n) => n + 1)}>
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          </button>
        </h4>
        <div className="mon-docker-body">{body}</div>
      </section>
    )
  }

  return (
    <div className="center-panel docker-panel">
      <div className="rp-head">
        <span className="rp-title">
          <Container size={14} /> Docker
        </span>
        {probe?.ok && probe.version && <span className="rp-host mono">{probe.version}</span>}
        <span className="spacer" />
        <button className="icon-btn xs" title={t('common.refresh')} onClick={() => setNonce((n) => n + 1)}>
          <RefreshCw size={13} className={loading ? 'spin' : undefined} />
        </button>
      </div>

      <div className="rp-body">{body}</div>
    </div>
  )
}

/** Props are stable while the parent re-renders on the live sample: memo keeps
 *  this card from reconciling its container list every two seconds. */
export const DockerPanel = memo(DockerPanelImpl)
