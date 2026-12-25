import { Modal } from '../common/Modal'
import { Switch } from '../common/Switch'
import { useApp, type ThemeMode } from '../../store/app'
import { useUi } from '../../store/ui'
import { useT } from '../../lib/i18n'
import {
  MONITOR_REFRESH_OPTIONS,
  clampMonitorRefresh
} from '../../../../shared/monitorRefresh'
import type { MessageKey } from '../../../../shared/i18n'
import { TERMINAL_FONTS } from '../../lib/terminalFonts'

// Two themes only: the classic dark and light palettes.
const THEMES: { id: ThemeMode; key: MessageKey }[] = [
  { id: 'dark', key: 'settingsPage.appearance.theme.classicDark' },
  { id: 'light', key: 'settingsPage.appearance.theme.classicLight' }
]

function Group({
  title,
  subtitle,
  children
}: {
  title: string
  subtitle?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section className="settings-group">
      <h3 className="settings-group-title">{title}</h3>
      {subtitle && <p className="settings-group-sub">{subtitle}</p>}
      <div className="settings-rows">{children}</div>
    </section>
  )
}

function Row({
  label,
  hint,
  children
}: {
  label: string
  hint?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <span className="settings-row-label">{label}</span>
        {hint && <span className="settings-row-hint">{hint}</span>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  )
}

/**
 * The common settings, restored after the feature purge.
 *
 * Everything here is a setting the lean build still honours: appearance, the
 * terminal, the monitor strip, the file browser and SSH connection reuse. The
 * upstream Settings page had fourteen tabs; the features behind the other
 * thirteen are gone, so their controls would only be dead switches.
 */
export function SettingsModal(): React.JSX.Element | null {
  const t = useT()
  const open = useUi((s) => s.settingsOpen)
  const setOpen = useUi((s) => s.setSettingsOpen)
  const theme = useApp((s) => s.theme)
  const setTheme = useApp((s) => s.setTheme)
  const settings = useApp((s) => s.settings)
  const setSettings = useApp((s) => s.setSettings)

  if (!open) return null

  const close = (): void => setOpen(false)

  return (
    <Modal
      title={t('common.settings')}
      onClose={close}
      size="lg"
      cancelLabel={null}
      confirm={{ label: t('common.close'), onClick: close }}
    >
      <div className="settings-scroll">
        <Group title={t('settingsPage.appearance.heading')}>
          <Row label={t('settingsPage.appearance.theme.title')} hint={t('settingsPage.appearance.theme.desc')}>
            <select
              className="input"
              value={theme}
              onChange={(e) => setTheme(e.target.value as ThemeMode)}
            >
              {THEMES.map((th) => (
                <option key={th.id} value={th.id}>
                  {t(th.key)}
                </option>
              ))}
            </select>
          </Row>
          <Row label={t('settingsPage.appearance.compact.title')} hint={t('settingsPage.appearance.compact.desc')}>
            <Switch
              checked={settings.compactDensity}
              onChange={(v) => setSettings({ compactDensity: v })}
              label={t('settingsPage.appearance.compact.title')}
            />
          </Row>
        </Group>

        <Group title={t('settingsPage.terminal.heading')} subtitle={t('settingsPage.terminal.sub')}>
          <Row label={t('settingsPage.terminal.fontSize.title')} hint={t('settingsPage.terminal.fontSize.desc')}>
            <input
              className="input settings-number"
              type="number"
              min={9}
              max={28}
              value={settings.terminalFontSize}
              onChange={(e) => {
                const n = Number(e.target.value)
                if (Number.isFinite(n)) setSettings({ terminalFontSize: Math.min(28, Math.max(9, n)) })
              }}
            />
          </Row>
          <Row label={t('settingsPage.terminal.fontFamily.title')} hint={t('settingsPage.terminal.fontFamily.desc')}>
            <select
              className="input"
              value={settings.terminalFontFamily || ''}
              onChange={(e) => setSettings({ terminalFontFamily: e.target.value })}
            >
              <option value="">{t('settingsPage.terminal.fontFamily.appDefault')}</option>
              {TERMINAL_FONTS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                  {f.bundled
                    ? ''
                    : ` · ${t('settingsPage.terminal.fontFamily.systemFont')}`}
                </option>
              ))}
              {/* A family saved before the picker became a list is still in
                  use, so it stays selectable rather than being silently
                  replaced by the default the next time this opens. */}
              {settings.terminalFontFamily &&
                !TERMINAL_FONTS.some((f) => f.id === settings.terminalFontFamily) && (
                  <option value={settings.terminalFontFamily}>{settings.terminalFontFamily}</option>
                )}
            </select>
          </Row>
          <Row label={t('settingsPage.terminal.cursorBlink.title')} hint={t('settingsPage.terminal.cursorBlink.desc')}>
            <Switch
              checked={settings.terminalCursorBlink}
              onChange={(v) => setSettings({ terminalCursorBlink: v })}
              label={t('settingsPage.terminal.cursorBlink.title')}
            />
          </Row>
          <Row label={t('settingsPage.terminal.closeOnExit.title')} hint={t('settingsPage.terminal.closeOnExit.desc')}>
            <Switch
              checked={settings.closeTabOnShellExit}
              onChange={(v) => setSettings({ closeTabOnShellExit: v })}
              label={t('settingsPage.terminal.closeOnExit.title')}
            />
          </Row>
          <Row label={t('settingsPage.terminal.localTarget.title')} hint={t('settingsPage.terminal.localTarget.desc')}>
            <Switch
              checked={settings.localTerminalEnabled}
              onChange={(v) => setSettings({ localTerminalEnabled: v })}
              label={t('settingsPage.terminal.localTarget.title')}
            />
          </Row>
          <Row label={t('settingsPage.terminal.osc52.title')} hint={t('settingsPage.terminal.osc52.desc')}>
            <Switch
              checked={settings.terminalOsc52}
              onChange={(v) => setSettings({ terminalOsc52: v })}
              label={t('settingsPage.terminal.osc52.title')}
            />
          </Row>
          <Row
            label={t('settingsPage.terminal.shellIntegration.title')}
            hint={t('settingsPage.terminal.shellIntegration.desc')}
          >
            <Switch
              checked={settings.shellIntegration === true}
              onChange={(v) => setSettings({ shellIntegration: v })}
              label={t('settingsPage.terminal.shellIntegration.title')}
            />
          </Row>
        </Group>

        <Group title={t('settingsPage.monitoring.heading')} subtitle={t('settingsPage.monitoring.sub')}>
          <Row label={t('settingsPage.monitoring.alerts.title')} hint={t('settingsPage.monitoring.alerts.desc')}>
            <Switch
              checked={settings.resourceAlertsEnabled}
              onChange={(v) => setSettings({ resourceAlertsEnabled: v })}
              label={t('settingsPage.monitoring.alerts.title')}
            />
          </Row>
          <Row label={t('settingsPage.monitoring.threshold.title')} hint={t('settingsPage.monitoring.threshold.desc')}>
            <input
              className="input settings-number"
              type="number"
              min={1}
              max={99}
              disabled={!settings.resourceAlertsEnabled}
              value={settings.resourceAlertThreshold}
              onChange={(e) => {
                const n = Number(e.target.value)
                if (Number.isFinite(n)) {
                  setSettings({ resourceAlertThreshold: Math.min(99, Math.max(1, n)) })
                }
              }}
            />
          </Row>
          <Row
            label={t('settingsPage.monitoring.refresh.title')}
            hint={t('settingsPage.monitoring.refresh.desc')}
          >
            <select
              className="input"
              value={clampMonitorRefresh(settings.monitorRefreshMs)}
              onChange={(e) => setSettings({ monitorRefreshMs: Number(e.target.value) })}
            >
              {MONITOR_REFRESH_OPTIONS.map((sec) => (
                <option key={sec} value={sec * 1000}>
                  {t('settingsPage.monitoring.refresh.option', { seconds: sec })}
                </option>
              ))}
            </select>
          </Row>
        </Group>

        <Group title={t('settingsPage.editor.heading')} subtitle={t('settingsPage.editor.sub')}>
          <Row label={t('settingsPage.editor.openExternally.title')} hint={t('settingsPage.editor.openExternally.desc')}>
            <Switch
              checked={settings.openFilesExternally}
              onChange={(v) => setSettings({ openFilesExternally: v })}
              label={t('settingsPage.editor.openExternally.title')}
            />
          </Row>
          <Row label={t('settingsPage.editor.external.title')} hint={t('settingsPage.editor.external.desc')}>
            <input
              className="input"
              value={settings.externalEditorCommand}
              placeholder={t('settingsPage.editor.external.placeholder')}
              onChange={(e) => setSettings({ externalEditorCommand: e.target.value })}
            />
          </Row>
        </Group>

        <Group title={t('settingsPage.ssh.heading')} subtitle={t('settingsPage.ssh.sub')}>
          <Row
            label={t('settingsPage.ssh.reuse.title')}
            hint={t('settingsPage.ssh.reuse.desc')}
          >
            <span className="chip ok">{t('settingsPage.ssh.reuse.value')}</span>
          </Row>
          <Row
            label={t('settingsPage.ssh.reconnectOnLaunch.title')}
            hint={t('settingsPage.ssh.reconnectOnLaunch.desc')}
          >
            <Switch
              checked={settings.reconnectOnLaunch !== false}
              onChange={(v) => setSettings({ reconnectOnLaunch: v })}
              label={t('settingsPage.ssh.reconnectOnLaunch.title')}
            />
          </Row>
        </Group>
      </div>
    </Modal>
  )
}
