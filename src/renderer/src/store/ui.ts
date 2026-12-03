import { create } from 'zustand'

export type CenterView = 'terminal' | 'monitor' | 'processes' | 'docker'

interface UiState {
  /** Which of the four middle views is showing. Session-only: where somebody
   *  was looking is not part of a backup. */
  centerView: CenterView
  setCenterView: (view: CenterView) => void
  /** Whether the settings dialog is open. Opened by the gear in the title bar;
   *  the dialog closes itself. */
  settingsOpen: boolean
  setSettingsOpen: (open: boolean) => void
}

export const useUi = create<UiState>((set) => ({
  centerView: 'terminal',
  setCenterView: (centerView) => set({ centerView }),
  settingsOpen: false,
  setSettingsOpen: (settingsOpen) => set({ settingsOpen })
}))

