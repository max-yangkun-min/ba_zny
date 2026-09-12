import { create } from "zustand"
import type { SettingsTab } from "./SettingsDialog"

export type { SettingsTab }

interface SettingsDialogState {
  open: boolean
  tab: SettingsTab
  /** 每次 openSettings 都递增：弹窗已打开且停在目标 tab 时，宿主据此重新聚焦。 */
  nonce: number
  openSettings: (tab?: SettingsTab) => void
  setOpen: (open: boolean) => void
}

/**
 * 设置弹窗的全局单例状态。侧栏、顶栏、移动端抽屉以及「连接电脑」等外部调用方
 * 统一走这里，全仓只挂载一个 SettingsDialog 实例（见 SettingsDialogHost）。
 */
export const useSettingsDialogStore = create<SettingsDialogState>()((set) => ({
  open: false,
  tab: "general",
  nonce: 0,
  openSettings: (tab) =>
    set((state) => ({
      open: true,
      tab: tab ?? "general",
      // 即使弹窗已打开、tab 也没变，也要让 nonce 前进，宿主才会重新定位并聚焦。
      nonce: state.nonce + 1,
    })),
  setOpen: (open) => set({ open }),
}))

export function useSettingsDialog() {
  return useSettingsDialogStore()
}
