import { useEffect, useState } from 'react'
import { GitBranch, Wifi, WifiOff } from 'lucide-react'
import { useApp } from '../../store/app'
import { useT } from '../../lib/i18n'

/** Whether this machine has an interface up. Read from the OS, never by
 *  reaching out to an endpoint — a probe would say nothing about a server on
 *  the LAN. */
function NetworkChip(): React.JSX.Element {
  const t = useT()
  const [online, setOnline] = useState(() => navigator.onLine)
  useEffect(() => {
    const up = (): void => setOnline(true)
    const down = (): void => setOnline(false)
    window.addEventListener('online', up)
    window.addEventListener('offline', down)
    return () => {
      window.removeEventListener('online', up)
      window.removeEventListener('offline', down)
    }
  }, [])
  return (
    <div className="item" title={online ? t('layout.status.onlineTitle') : t('layout.status.offlineTitle')}>
      {online ? <Wifi size={12} /> : <WifiOff size={12} />}
      <span>{online ? t('layout.status.online') : t('layout.status.offline')}</span>
    </div>
  )
}

/** Sessions and how many of the saved servers are reachable. */
export function StatusBar(): React.JSX.Element {
  const t = useT()
  // A SESSION, not a tab. `tabs.length` counted restored (dormant) tabs and
  // tabs in hidden workspaces as though they were live, and one tab holding
  // four split panes as one. tabSession is written when a pane actually
  // connects and cleared when it closes.
  const sessions = useApp((s) => Object.keys(s.tabSession).length)
  const servers = useApp((s) => s.servers)
  const online = servers.filter((s) => s.status === 'online').length

  return (
    <div className="statusbar">
      <div className="item">
        <GitBranch size={12} />
        <span>{t('layout.status.sessions', { count: sessions })}</span>
      </div>
      {servers.length > 0 && (
        <div className="item">
          <span className="status-dot online" />
          <span>
            {online}/{servers.length}
          </span>
        </div>
      )}
      <div className="spacer" />
      <NetworkChip />
    </div>
  )
}
