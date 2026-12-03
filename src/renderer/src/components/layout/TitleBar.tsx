import { useEffect, useState } from 'react'
import { Minus, Square, Copy, X, Settings, PanelLeft } from 'lucide-react'
import { bridgeOn } from '../../lib/bridge'
import { useApp } from '../../store/app'
import { useUi } from '../../store/ui'
import { useT } from '../../lib/i18n'

/**
 * The window chrome: two app controls and the window buttons.
 *
 * The brand mark and the activity rail are gone; this bar is chrome, not a
 * place to say the product's name.
 */
export function TitleBar(): React.JSX.Element {
  const t = useT()
  const toggleSidebar = useApp((s) => s.toggleSidebar)
  const openSettings = useUi((s) => s.setSettingsOpen)
  const [maximized, setMaximized] = useState(false)
  const [isMac, setIsMac] = useState(false)

  useEffect(() => {
    window.lanifshell?.platform().then((p) => setIsMac(p === 'darwin'))
    window.lanifshell?.window.isMaximized().then(setMaximized)
    const off = bridgeOn('window.onMaximizedChange', window.lanifshell?.window?.onMaximizedChange, setMaximized)
    return off
  }, [])

  const ctrl = (a: 'minimize' | 'toggle-maximize' | 'close'): void => {
    window.lanifshell?.window.control(a)
  }

  return (
    <div className="titlebar" style={isMac ? { paddingLeft: 78 } : undefined}>
      <span className="spacer" style={{ flex: 1 }} />

      <div className="titlebar-actions">
        <button
          className="win-btn"
          onClick={toggleSidebar}
          title={t('layout.activity.toggleSidebar')}
          aria-label={t('layout.activity.toggleSidebar')}
        >
          <PanelLeft size={15} />
        </button>
        <button
          className="win-btn"
          onClick={() => openSettings(true)}
          title={t('common.settings')}
          aria-label={t('common.settings')}
        >
          <Settings size={15} />
        </button>
      </div>

      {!isMac && (
        <div className="win-controls">
          <button className="win-btn" onClick={() => ctrl('minimize')} aria-label={t('layout.titlebar.minimize')}>
            <Minus size={15} />
          </button>
          <button className="win-btn" onClick={() => ctrl('toggle-maximize')} aria-label={t('layout.titlebar.maximize')}>
            {maximized ? <Copy size={12} /> : <Square size={12} />}
          </button>
          <button className="win-btn close" onClick={() => ctrl('close')} aria-label={t('common.close')}>
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  )
}
