import { useCallback, useRef } from 'react'
import { Plus, FolderPlus, Download } from 'lucide-react'
import { useApp } from '../../store/app'
import { clsx } from '../../lib/format'
import { ConnectionTree } from '../connections/ConnectionTree'
import { SidebarMonitor } from '../panel/SidebarMonitor'
import { useT } from '../../lib/i18n'

/**
 * The connection list.
 *
 * One destination now, so the title is fixed rather than looked up in a map of
 * views that no longer exist.
 */
export function Sidebar(): React.JSX.Element | null {
  const t = useT()
  const collapsed = useApp((s) => s.sidebarCollapsed)
  const width = useApp((s) => s.sidebarWidth)
  const setWidth = useApp((s) => s.setSidebarWidth)
  const setModal = useApp((s) => s.setModal)
  const addFolder = useApp((s) => s.addFolder)
  const dragging = useRef(false)

  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      dragging.current = true
      const startX = e.clientX
      const startW = width
      const move = (ev: MouseEvent): void => {
        if (dragging.current) setWidth(startW + (ev.clientX - startX))
      }
      const up = (): void => {
        dragging.current = false
        document.removeEventListener('mousemove', move)
        document.removeEventListener('mouseup', up)
      }
      document.addEventListener('mousemove', move)
      document.addEventListener('mouseup', up)
    },
    [width, setWidth]
  )

  if (collapsed) return null

  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sidebar-header">
        <span className="sidebar-title">{t('layout.activity.connections')}</span>
        <div className="sidebar-actions">
          <button
            className="icon-btn"
            title={t('layout.sidebar.newFolder')}
            onClick={() => addFolder(t('layout.sidebar.newFolderName'))}
          >
            <FolderPlus size={15} />
          </button>
          <button
            className="icon-btn"
            title={t('layout.sidebar.importSsh')}
            onClick={() => setModal('import-ssh')}
          >
            <Download size={15} />
          </button>
          <button
            className="icon-btn"
            title={t('layout.sidebar.addServer')}
            onClick={() => setModal('add-server')}
          >
            <Plus size={16} />
          </button>
        </div>
      </div>

      <div className="sidebar-scroll">
        <ConnectionTree />
      </div>

      {/* The four host gauges, docked under the connections they belong to. */}
      <SidebarMonitor />

      <div className={clsx('resizer', dragging.current && 'dragging')} onMouseDown={onMouseDown} />
    </aside>
  )
}
