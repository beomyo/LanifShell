import { useEffect, useRef, useState } from 'react'
import { FolderSharesIndicator } from './LocalMounts'
import {
  X,
  Plus,
  Copy,
  Pencil,
  ArrowLeftToLine,
  ArrowRightToLine,
  Terminal as TerminalIcon,
  SplitSquareHorizontal,
  SplitSquareVertical,
  Columns3,
  Search,
  Server as ServerIcon,
  Monitor as MonitorIcon,
  Activity,
  ListTree,
  Container,
  HardDrive,
  Box,
  Download
} from 'lucide-react'
import {
  MAX_PANES,
  splitDirectionOf,
  useApp,
  useWorkspaceServers,
  useWorkspaceTabs
} from '../../store/app'
import type { TabPanes } from '../../store/app'
import { ContextMenu, MenuEntry } from '../connections/ContextMenu'
import { clsx } from '../../lib/format'
import { EmptyState } from '../common/EmptyState'
import { TerminalView } from '../terminal/TerminalView'
import { containerTransport, localTransport, sshTransport } from '../../lib/transport'
import { LocalShellMenu } from '../terminal/LocalShellMenu'
import { TabStrip } from './TabStrip'
import { TitleBar } from '../layout/TitleBar'
import { PaneGrid } from './PaneGrid'
import { SftpView } from './SftpView'
import { RdpView } from './RdpView'
import { MonitorPanel } from './MonitorPanel'
import { ProcessPanel } from './ProcessPanel'
import { DockerPanel } from './DockerPanel'
import type { Server, Tab } from '../../types'
import { useUi, type CenterView } from '../../store/ui'
import { useT } from '../../lib/i18n'

/**
 * The file-transfer pane, docked under the terminal.
 *
 * It used to be a third view behind a "Files" button, which meant a transfer
 * and the shell it was for could never be seen at once. Dragging the handle
 * gives it more room; the height is per tab and lives only as long as the tab.
 */
function SftpDock({ children }: { children: React.ReactNode }): React.JSX.Element {
  const t = useT()
  const [height, setHeight] = useState(260)
  const dragging = useRef(false)

  const onDown = (e: React.MouseEvent): void => {
    e.preventDefault()
    dragging.current = true
    const startY = e.clientY
    const startH = height
    const move = (ev: MouseEvent): void => {
      if (!dragging.current) return
      const next = startH + (startY - ev.clientY)
      setHeight(Math.max(120, Math.min(window.innerHeight * 0.72, next)))
    }
    const up = (): void => {
      dragging.current = false
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  return (
    <div className="sftp-dock" style={{ height }}>
      <div className="sftp-dock-handle" onMouseDown={onDown} title={t('panel.pane.dragResize')} />
      <div className="sftp-dock-body">{children}</div>
    </div>
  )
}

// A single tab pane. Every view the user has opened (Terminal / Monitor /
// Files) stays mounted for the tab's lifetime — only visibility toggles — so
// the SSH shell, the SFTP browser (path/state) and the live monitor all
// survive switching views and switching between tabs. Views are mounted
// lazily: a view isn't created until it's first opened.
function TabPane({
  tab,
  server,
  tp,
  active
}: {
  tab: Tab
  server: Server | undefined
  // The tab's panes. Undefined only for a tab written into the store directly
  // rather than through one of the actions that create one — see Terminals().
  tp: TabPanes | undefined
  // Every tab stays mounted so sessions survive, so background work must be
  // gated on visibility rather than on being rendered.
  active: boolean
}): React.JSX.Element {
  const t = useT()

  if (tab.kind === 'local') {
    return (
      <div className="terminal-dock">
        <div className="terminal-dock-main">
          <Terminals tab={tab} tp={tp} />
        </div>
        <SftpDock>
          <SftpView tabId={tab.id} active={active} />
        </SftpDock>
      </div>
    )
  }

  if (!server) {
    return (
      <EmptyState
        icon={<TerminalIcon size={26} />}
        title={t('panel.pane.unavailableTitle')}
        message={t('panel.pane.serverGone')}
      />
    )
  }

  // An RDP tab has no terminal and no SFTP channel. It is one surface.
  if (tab.kind === 'rdp') {
    return <RdpView server={server} visible={active} />
  }

  // A files-only account has no shell to open, so the browser is the whole
  // surface rather than a dock under a terminal that would never connect.
  if (server.sftpOnly === true) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
        <SftpView server={server} tabId={tab.id} active={active} />
      </div>
    )
  }

  return (
    <div className="terminal-dock">
      <div className="terminal-dock-main">
        <Terminals tab={tab} tp={tp} />
      </div>
      {/* The file browser, permanently under the shell. A transfer and the
          command that made it are the same job, so they share one screen. */}
      <SftpDock>
        <SftpView server={server} tabId={tab.id} active={active} />
      </SftpDock>
    </div>
  )
}

// The terminal half of a tab: its panes, or — for a tab that somehow has none —
// the single-pane rendering this file had before panes existed.
//
// The fallback is unreachable through the store, which mints `panes[tab.id]` in
// every action that creates a tab. It exists so that a tab written straight into
// state (a test, or a future session-restore path) still shows a working
// terminal instead of a blank rectangle; it just cannot be split, and its
// session is keyed by the tab id rather than a pane id.
function Terminals({ tab, tp }: { tab: Tab; tp: TabPanes | undefined }): React.JSX.Element {
  const t = useT()
  const servers = useApp((s) => s.servers)
  const localShells = useApp((s) => s.localShells)
  const setServerStatus = useApp((s) => s.setServerStatus)

  if (tp) return <PaneGrid tabId={tab.id} tp={tp} />

  if (tab.kind === 'local') {
    const shell = localShells.find((sh) => sh.id === tab.shellId)
    if (!shell) {
      return (
        <EmptyState
          icon={<TerminalIcon size={26} />}
          title={t('panel.pane.unavailableTitle')}
          message={t('panel.pane.shellGone')}
        />
      )
    }
    return <TerminalView transport={localTransport(shell, tab.cwd)} tabId={tab.id} />
  }
  // An RDP tab never reaches here — TabPane returns RdpView before rendering
  // any terminal — but the narrowing has to say so, because everything below
  // reads fields that only an SSH tab has.
  if (tab.kind === 'rdp') {
    return (
      <EmptyState
        icon={<TerminalIcon size={26} />}
        title={t('panel.pane.unavailableTitle')}
        message={t('panel.pane.rdpNoTerminal')}
      />
    )
  }
  const server = servers.find((sv) => sv.id === tab.serverId)
  if (!server) {
    return (
      <EmptyState
        icon={<TerminalIcon size={26} />}
        title={t('panel.pane.unavailableTitle')}
        message={t('panel.pane.serverGone')}
      />
    )
  }
  // A demo server has no transport: TerminalView falls through to the
  // simulated shell, which is what `server` is still passed for.
  const transport =
    server.demo === false
      ? tab.containerRef
        ? containerTransport(server, tab.containerRef, setServerStatus, tab.containerSudo === true)
        : sshTransport(server, setServerStatus)
      : undefined
  return <TerminalView transport={transport} server={server} tabId={tab.id} />
}

// Two different empty states wearing one set of words.
//
// It used to say, always: "No open sessions. Select a server from the sidebar
// to open a terminal, or add your first connection to get started." On a fresh
// install the sidebar it points at reads `CONNECTIONS 0`, so the first half of
// the sentence describes an action the reader cannot take — and the headline
// names a session problem when the actual state is "there are no servers".
//
// The other half of the defect is what it did NOT offer. This audience
// overwhelmingly already has a ~/.ssh/config; the tour promotes importing it and
// the command palette advertises it as "Bulk-import servers you already have,
// ProxyJump included". Here it appeared only as an unlabelled download arrow in
// the sidebar header, so the fastest path in was the one nobody could see.
//
// The config is probed rather than assumed. `sshConfig.read()` already
// separates "no such file" from "could not read it", and Import is only made
// the primary action when a file was actually found — promoting it on a machine
// with no config would send a first-run user to a dialog that can only tell
// them there is nothing there.
function NoTabs(): React.JSX.Element {
  const t = useT()
  const setModal = useApp((s) => s.setModal)
  const servers = useWorkspaceServers()
  // null while the probe is outstanding: not "no config", which would make the
  // buttons jump once the answer arrives.
  const [config, setConfig] = useState<{ found: boolean; count: number } | null>(null)

  useEffect(() => {
    let live = true
    void window.lanifshell?.sshConfig?.read().then((r) => {
      if (!live) return
      setConfig(r?.ok ? { found: true, count: r.hosts?.length ?? 0 } : { found: false, count: 0 })
    })
    return () => {
      live = false
    }
  }, [])

  // Servers exist, so the original sentence is finally true.
  if (servers.length > 0) {
    return (
      <EmptyState
        icon={<ServerIcon size={26} />}
        title={t('panel.noTabs.noSessionsTitle')}
        message={t('panel.noTabs.noSessionsMessage')}
      />
    )
  }

  const importFirst = config?.found === true
  return (
    <EmptyState
      icon={<ServerIcon size={26} />}
      title={t('panel.noTabs.noServersTitle')}
      message={
        importFirst
          ? t('panel.noTabs.foundHosts', { count: config.count })
          : t('panel.noTabs.noServersMessage')
      }
      action={
        <div className="row" style={{ gap: 8, justifyContent: 'center' }}>
          <button
            className={clsx('btn', importFirst && 'primary')}
            onClick={() => setModal('import-ssh')}
          >
            <Download size={15} /> {t('panel.noTabs.import')}
          </button>
          <button
            className={clsx('btn', !importFirst && 'primary')}
            onClick={() => setModal('add-server')}
          >
            <Plus size={15} /> {t('panel.noTabs.addServer')}
          </button>
        </div>
      }
    />
  )
}

/**
 * What KIND of thing a tab is talking to.
 *
 * With shells on this machine, servers and desktops sharing one strip, the
 * title stops being enough to tell them apart — "web" could be any of them —
 * and the panel is the only other place that says which. A glyph in the tab
 * answers it without switching to find out.
 */
function TabKindIcon({ tab }: { tab: Tab }): React.JSX.Element {
  const size = 13
  if (tab.kind === 'rdp') return <MonitorIcon size={size} className="tab-kind" />
  if (tab.kind === 'local') return <HardDrive size={size} className="tab-kind" />
  // A shell inside a container is still an SSH tab, but it is not a shell on
  // the host and the strip is the only place that difference is visible.
  if (tab.containerRef) return <Box size={size} className="tab-kind" />
  return <TerminalIcon size={size} className="tab-kind" />
}

export function WorkspacePanel(): React.JSX.Element {
  const tr = useT()
  // Tabs shown in the bar: this workspace only.
  const tabs = useWorkspaceTabs()
  // Every tab in every workspace stays mounted, so switching workspace does
  // not tear down a session and kill whatever command is running in it.
  const allTabs = useApp((s) => s.tabs)
  const activeTabId = useApp((s) => s.activeTabId)
  const setActiveTab = useApp((s) => s.setActiveTab)
  const closeTab = useApp((s) => s.closeTab)
  const moveTab = useApp((s) => s.moveTab)
  const requestTerminalFind = useApp((s) => s.requestTerminalFind)
  const setModal = useApp((s) => s.setModal)
  const newSession = useApp((s) => s.newSession)
  const openLocalById = useApp((s) => s.openLocalById)
  const duplicateTab = useApp((s) => s.duplicateTab)
  const renameTab = useApp((s) => s.renameTab)
  const closeOtherTabs = useApp((s) => s.closeOtherTabs)
  const closeTabsToLeft = useApp((s) => s.closeTabsToLeft)
  const closeTabsToRight = useApp((s) => s.closeTabsToRight)
  const closeAllTabs = useApp((s) => s.closeAllTabs)
  const servers = useApp((s) => s.servers)
  const localShells = useApp((s) => s.localShells)
  const active = tabs.find((t) => t.id === activeTabId) ?? null
  const panes = useApp((s) => s.panes)
  const toggleSplit = useApp((s) => s.toggleSplit)
  const splitPane = useApp((s) => s.splitPane)
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; tabId: string } | null>(null)
  // Which tab the context menu asked to rename. The strip owns the editor.
  const [renaming, setRenaming] = useState<{ id: string; nonce: number } | null>(null)

  const server = active?.kind === 'ssh' ? servers.find((s) => s.id === active.serverId) : undefined
  const centerView = useUi((s) => s.centerView)
  const setCenterView = useUi((s) => s.setCenterView)
  const centerVisited = useRef<Set<CenterView>>(new Set(['terminal']))
  if (!centerVisited.current.has(centerView)) centerVisited.current.add(centerView)
  const filesOnly = server?.sftpOnly === true
  /**
   * A view the active tab cannot show must not stay selected.
   *
   * `centerView` is global, and the view switcher is deliberately absent on an
   * RDP tab and on a files-only account. Selecting one of those while the tab
   * strip was on Monitor/Processes/Docker therefore hid the tab's only surface
   * — the desktop or the browser is inside `.panel-body`, which is `display:
   * none` for every non-terminal view — with no control left to switch back.
   * The tab appeared blank and could only be recovered by moving to another
   * tab or restarting.
   */
  useEffect(() => {
    if (centerView === 'terminal') return
    if (active?.kind !== 'rdp' && !filesOnly) return
    setCenterView('terminal')
  }, [active?.id, active?.kind, centerView, filesOnly, setCenterView])
  // Null while the tab holds a single pane: `TabPanes.direction` always holds a
  // letter, but there is no split to highlight until there are two panes. This
  // is the replacement for reading `tabSplit[id]`, which is gone.
  const activeSplit = splitDirectionOf(panes, active?.id)
  const activePaneCount = active ? panes[active.id]?.panes.length ?? 1 : 1
  const atPaneCap = activePaneCount >= MAX_PANES
  // What the viewbar says the tab is talking to. An SSH tab names the account;
  // a local one names the shell it started, which is the only comparable fact
  // and the one the dead-session overlay shows too.
  const activeShellPath =
    active?.kind === 'local'
      ? localShells.find((sh) => sh.id === active.shellId)?.path
      : undefined
  // A new session on whatever the current tab is: another shell on the same
  // server, another shell of the same kind on this machine, or — with no tab
  // at all — the only thing left to offer, which is adding a server.
  const addTab = (): void => {
    if (active?.kind === 'ssh') newSession(active.serverId)
    else if (active?.kind === 'local') openLocalById(active.shellId, active.cwd)
    else setModal('add-server')
  }

  const tabMenuEntries = (tabId: string): MenuEntry[] => {
    const idx = tabs.findIndex((t) => t.id === tabId)
    return [
      {
        label: tr('panel.tabMenu.rename'),
        icon: <Pencil size={14} />,
        // The strip owns the editor; this only asks for it. A nonce, because
        // asking twice for the same tab must be two events.
        onClick: () => setRenaming({ id: tabId, nonce: Date.now() })
      },
      { label: tr('panel.tabMenu.duplicate'), icon: <Copy size={14} />, onClick: () => duplicateTab(tabId) },
      { separator: true, label: '' },
      { label: tr('common.close'), icon: <X size={14} />, onClick: () => closeTab(tabId) },
      {
        label: tr('panel.tabMenu.closeOthers'),
        icon: <X size={14} />,
        disabled: tabs.length < 2,
        onClick: () => closeOtherTabs(tabId)
      },
      {
        label: tr('panel.tabMenu.closeLeft'),
        icon: <ArrowLeftToLine size={14} />,
        disabled: idx <= 0,
        onClick: () => closeTabsToLeft(tabId)
      },
      {
        label: tr('panel.tabMenu.closeRight'),
        icon: <ArrowRightToLine size={14} />,
        disabled: idx === tabs.length - 1,
        onClick: () => closeTabsToRight(tabId)
      },
      { separator: true, label: '' },
      { label: tr('panel.tabMenu.closeAll'), icon: <X size={14} />, danger: true, onClick: () => closeAllTabs() }
    ]
  }

  return (
    <div className="main">
      <TabStrip
        label={tr('panel.tabs.sessionTabs')}
        items={tabs.map((t) => {
          const srv = t.kind === 'ssh' || t.kind === 'rdp' ? servers.find((s) => s.id === t.serverId) : undefined
          return {
            id: t.id,
            title: t.title,
            // The kind, at a glance. With local shells, servers and desktops
            // in one strip the name alone stops being enough: "web" could be
            // any of the three, and the icon is the only thing that says
            // which without reading the panel.
            icon: <TabKindIcon tab={t} />,
            status: srv ? <span className={clsx('status-dot', srv.status)} /> : undefined,
            // The full name plus what it is connected to, because the title
            // itself is ellipsised at 220px and a truncated hostname is the
            // one thing a user hovers a tab to find out.
            tooltip: srv ? tr('panel.tabs.tooltip', { title: t.title, server: srv.name }) : t.title
          }
        })}
        activeId={activeTabId}
        onSelect={setActiveTab}
        onClose={closeTab}
        onReorder={moveTab}
        onContextMenu={(tabId, x, y) => setTabMenu({ x, y, tabId })}
        onRename={renameTab}
        renameRequest={renaming ?? undefined}
      >
        {/* A split button: the plus repeats whatever the current tab is, the
            caret opens the list of shells on this machine. */}
        <button className="tab-new" title={tr('panel.tabs.newSession')} onClick={addTab}>
          <Plus size={16} />
        </button>
        <LocalShellMenu />
        {/* Window controls and app chrome share the tab bar's row: there is no
            separate title bar to spend 40px on an empty strip. */}
        <TitleBar />
      </TabStrip>

      {tabMenu && (
        <ContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          entries={tabMenuEntries(tabMenu.tabId)}
          onClose={() => setTabMenu(null)}
        />
      )}

      {/* One row carries both halves of "where am I": the middle views on the
          left and the session's own account@host:port on the right. The split
          controls and folder-share state belong only to the terminal view. */}
      <div className="viewbar">
        {active && active.kind !== 'rdp' && !filesOnly && (
          <div className="segment">
            {(
              [
                { id: 'terminal', label: tr('panel.view.terminal'), icon: <TerminalIcon size={14} /> },
                { id: 'monitor', label: tr('panel.monitorStrip.title'), icon: <Activity size={14} /> },
                { id: 'processes', label: tr('panel.processes.button'), icon: <ListTree size={14} /> },
                { id: 'docker', label: 'Docker', icon: <Container size={14} /> }
              ] as { id: CenterView; label: string; icon: React.ReactNode }[]
            ).map((v) => (
              <button
                key={v.id}
                className={clsx('seg-btn', centerView === v.id && 'active')}
                onClick={() => setCenterView(v.id)}
              >
                {v.icon} {v.label}
              </button>
            ))}
          </div>
        )}
        <span className="spacer" />
        {server && !filesOnly && !server.rdpOnly && centerView === 'terminal' && (
          <FolderSharesIndicator server={server} />
        )}
        <div className="server-meta mono">
          {server ? `${server.username}@${server.host}:${server.port}` : activeShellPath ?? ''}
        </div>
        {centerView === 'terminal' && active && active.kind !== 'rdp' && (
          <div className="row" style={{ gap: 2 }}>
            <button
              className="icon-btn"
              title={tr('panel.toolbar.find')}
              onClick={() => requestTerminalFind(panes[active.id]?.activePaneId ?? active.id)}
            >
              <Search size={15} />
            </button>
            <button
              className={clsx('icon-btn', activeSplit === 'v' && 'active')}
              title={tr('panel.toolbar.splitVertical')}
              onClick={() => toggleSplit(active.id, 'v')}
            >
              <SplitSquareHorizontal size={15} />
            </button>
            <button
              className={clsx('icon-btn', activeSplit === 'h' && 'active')}
              title={tr('panel.toolbar.splitHorizontal')}
              onClick={() => toggleSplit(active.id, 'h')}
            >
              <SplitSquareVertical size={15} />
            </button>
            <button
              className="icon-btn"
              disabled={atPaneCap}
              title={atPaneCap ? tr('panel.toolbar.paneCap', { max: MAX_PANES }) : tr('panel.toolbar.addPane')}
              onClick={() => splitPane(active.id, activeSplit ?? 'v')}
            >
              <Columns3 size={15} />
            </button>
          </div>
        )}
      </div>

      <div className="panel-body" style={{ display: centerView === 'terminal' ? undefined : 'none' }}>
        {/* Rendered inline rather than as an early return: returning early
            would unmount every pane, killing sessions in other workspaces. */}
        {tabs.length === 0 && <NoTabs />}
        {allTabs.map((t) => (
          <div
            key={t.id}
            className="tab-pane"
            style={{ display: t.id === activeTabId ? 'flex' : 'none' }}
          >
            <TabPane
              tab={t}
              // A local tab has no server and must never be handed one. An RDP
              // tab has the same server an SSH tab does — it is the same saved
              // machine — so it is looked up the same way; what differs is the
              // session, not the target.
              server={
                t.kind === 'local' ? undefined : servers.find((s) => s.id === t.serverId)
              }
              tp={panes[t.id]}
              active={t.id === activeTabId}
            />
          </div>
        ))}
      </div>

      {centerVisited.current.has('monitor') && (
        <div className="workspace-alt" style={{ display: centerView === 'monitor' ? 'flex' : 'none' }}>
          <MonitorPanel visible={centerView === 'monitor'} />
        </div>
      )}
      {centerVisited.current.has('processes') && (
        <div className="workspace-alt" style={{ display: centerView === 'processes' ? 'flex' : 'none' }}>
          <ProcessPanel visible={centerView === 'processes'} />
        </div>
      )}
      {centerVisited.current.has('docker') && (
        <div className="workspace-alt" style={{ display: centerView === 'docker' ? 'flex' : 'none' }}>
          <DockerPanel visible={centerView === 'docker'} />
        </div>
      )}
    </div>
  )
}
