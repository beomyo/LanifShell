import { useApp } from '../store/app'
import { LOCAL_ID, LOCAL_NAME } from '../../../shared/execTarget'
import type { Server } from '../types'

/**
 * This machine, in the shape a monitor panel takes.
 *
 * A module constant rather than a stored row: it is never written anywhere,
 * and the fields exist only because the metrics hook and the panels are typed
 * against `Server`. `demo: false` marks it as a real target; `id` is what the
 * metrics hook matches to send the local marker rather than an SSH config.
 */
function localPlatformName(): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
  if (/Windows/i.test(ua)) return 'windows'
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macos'
  if (/Linux|X11/i.test(ua)) return 'linux'
  return 'this machine'
}

export const LOCAL_HOST = {
  id: LOCAL_ID,
  workspaceId: '',
  folderId: null,
  name: LOCAL_NAME,
  host: 'localhost',
  port: 0,
  username: '',
  auth: 'key',
  status: 'online',
  tags: [],
  favorite: false,
  os: localPlatformName(),
  route: [],
  vpnProfileId: null,
  demo: false
} as unknown as Server

/**
 * The host the active tab is pointed at, or undefined when there is no session.
 *
 * Local shells report this machine; SSH tabs report their saved server. RDP is
 * excluded: a desktop has no SSH channel, so there is nothing to sample.
 */
export function useActiveServer(): Server | undefined {
  const tabs = useApp((s) => s.tabs)
  const activeTabId = useApp((s) => s.activeTabId)
  const servers = useApp((s) => s.servers)
  const tab = tabs.find((t) => t.id === activeTabId)
  if (!tab) return undefined
  if (tab.kind === 'local') return LOCAL_HOST
  if (tab.kind === 'ssh') return servers.find((s) => s.id === tab.serverId)
  return undefined
}
