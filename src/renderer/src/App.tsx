import { useEffect } from 'react'
import { useApp } from './store/app'
import { initPersistence } from './store/persist'
import { applyLanguage } from './lib/i18n'
import { useHotkeys } from './hooks/useHotkeys'
import { Sidebar } from './components/layout/Sidebar'
import { WorkspacePanel } from './components/panel/WorkspacePanel'
import { ActiveHostMetricsProvider } from './components/panel/ActiveHostMetrics'
import { AddServerModal } from './components/connections/AddServerModal'
import { RouteEditor } from './components/connections/RouteEditor'
import { SshConfigImport } from './components/connections/SshConfigImport'
import { SshPrompt } from './components/connections/SshPrompt'
import { HostKeyPrompt } from './components/connections/HostKeyPrompt'
import { SettingsModal } from './components/layout/SettingsModal'
import { VaultUnlockDialog } from './components/layout/VaultUnlockDialog'
import { Toasts } from './components/common/Toasts'

/**
 * Three things, in one window: an SSH shell, the file browser docked under it,
 * and the host's live metrics.
 *
 * Everything else the upstream project mounted here — the agent approval
 * watchers, the sync machinery, onboarding, the command palette, the seven
 * other workspaces — has been removed. Removing the UI rather than silencing it
 * is deliberate: an unmounted panel opens no connection and runs no poll, which
 * is also why the remaining surface is quiet until used.
 */
export default function App(): React.JSX.Element {
  useHotkeys()
  const theme = useApp((s) => s.theme)
  const modal = useApp((s) => s.modal)

  useEffect(() => {
    void initPersistence()
  }, [])

  useEffect(() => {
    // This build ships Chinese only. The persisted `settings.language` field
    // stays for data compatibility, but there is nothing to switch.
    void applyLanguage('zh-CN')
  }, [])

  useEffect(() => {
    // The title bar is gone, so macOS traffic lights now sit over the top row.
    // CSS uses this to keep the sidebar header clear of them.
    void window.lanifshell?.platform().then((p) => {
      document.documentElement.setAttribute('data-platform', p)
    })
  }, [])

  const compact = useApp((s) => s.settings.compactDensity)
  useEffect(() => {
    document.documentElement.toggleAttribute('data-compact', compact)
  }, [compact])

  useEffect(() => {
    // Two themes: classic dark and classic light. Older saved values
    // (`lanifshell`, `lanifshell-light`, `system`) collapse to the nearer of the two.
    const light = theme === 'light' || theme === 'lanifshell-light'
    document.documentElement.setAttribute('data-theme', light ? 'light' : 'dark')
    // Mirrored where the boot script can read it synchronously: the saved
    // theme lives in the data file behind async IPC, so the first frame would
    // otherwise always be dark and a light-theme user saw a dark flash on
    // every launch.
    try {
      localStorage.setItem('lanifshell-theme', light ? 'light' : 'dark')
    } catch {
      /* private mode or a full quota — the in-memory theme still applies */
    }
    window.lanifshell?.theme.set(light ? 'light' : 'dark')
  }, [theme])

  return (
    <div className="app">
      <div className="app-body">
        <ActiveHostMetricsProvider>
          <Sidebar />
          <WorkspacePanel />
        </ActiveHostMetricsProvider>
      </div>

      {modal === 'add-server' && <AddServerModal />}
      {modal === 'route-editor' && <RouteEditor />}
      {modal === 'import-ssh' && <SshConfigImport />}

      {/* Can appear during any connection attempt, including SFTP and metrics. */}
      <SshPrompt />

      {/* The first connection to a host, and a key that changed under one.
          Drawn here rather than as an OS message box so it belongs to the app. */}
      <HostKeyPrompt />

      {/* A credential kept in the vault blocks whatever asked for it until it is
          opened. `withVaultUnlock` and UnlockVaultButton both wait on this. */}
      <VaultUnlockDialog />

      {/* Common settings, opened from the gear in the title bar. */}
      <SettingsModal />

      <Toasts />
    </div>
  )
}
