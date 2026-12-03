import type { SshHop } from '../../shared/ssh'
import type { CloudTarget } from '../../shared/cloud'
import { getCachedServer } from './mcpDataCache'
import { resolveChainSecrets } from './credentialResolver'

/**
 * Attach the cloud target a saved server is reached through.
 *
 * A pure annotation resolved in main from the saved record rather than sent by
 * the renderer: a saved server decides where it connects, never a caller.
 * A server with no cloud target is returned untouched.
 */
export function withCloudTransport<
  T extends SshHop & { serverId?: string; cloudTarget?: CloudTarget }
>(cfg: T): T & { cloudTarget?: CloudTarget } {
  if (!cfg.serverId) return cfg
  const cloud = getCachedServer(cfg.serverId)?.cloud
  if (!cloud) return cfg.cloudTarget ? { ...cfg, cloudTarget: undefined } : cfg
  return { ...cfg, cloudTarget: cloud }
}

/**
 * Credentials and the cloud target, resolved for one SSH target.
 *
 * This used to live in `services/vpn/transport.ts` and also annotated a VPN
 * profile. VPN support is gone, so what remains is the two halves every SSH
 * path needs: credentials merged from the encrypted store, and the cloud
 * annotation that lets a provider-brokered host be dialled.
 */
export function preparedSshTarget<
  T extends SshHop & { serverId?: string; hops?: SshHop[]; cloudTarget?: CloudTarget }
>(cfg: T): T & { cloudTarget?: CloudTarget } {
  const withRev =
    cfg.rev === undefined && cfg.serverId
      ? { ...cfg, rev: getCachedServer(cfg.serverId)?.rev }
      : cfg
  return withCloudTransport(resolveChainSecrets(withRev))
}
