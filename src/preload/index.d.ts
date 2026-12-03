import type { LanifShellApi } from './index'

declare global {
  interface Window {
    lanifshell: LanifShellApi
  }
}

export {}
