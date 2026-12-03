/// <reference types="vite/client" />
import type { LanifShellApi } from '../../preload/index'

declare global {
  interface Window {
    lanifshell: LanifShellApi
  }
}

export {}
