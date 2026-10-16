import { create } from "zustand"
import type { SettingsTab } from "./SettingsDialog"

export type { SettingsTab }

interface SettingsDialogState {
  open: boolean
  tab: SettingsTab
  nonce: number
  openSettings: (tab?: SettingsTab) => void
  setOpen: (open: boolean) => void
}

export const useSettingsDialogStore = create<SettingsDialogState>()((set) => ({
  open: false,
  tab: "general",
  nonce: 0,
  openSettings: (tab) =>
    set((state) => ({
      open: true,
      tab: tab ?? "general",
      nonce: state.nonce + 1,
    })),
  setOpen: (open) => set({ open }),
}))

export function useSettingsDialog() {
  return useSettingsDialogStore()
}
