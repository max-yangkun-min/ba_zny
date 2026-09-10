import { SettingsDialog } from "./SettingsDialog"
import { useSettingsDialog } from "./settings-dialog-store"

/**
 * 设置弹窗的唯一宿主，挂在 App 根部。所有入口（侧栏、顶栏、移动端抽屉、
 * 「连接电脑」等）都通过 settings-dialog-store 打开它，不再各自渲染一份。
 */
export function SettingsDialogHost() {
  const { open, tab, nonce, setOpen } = useSettingsDialog()

  return (
    <SettingsDialog
      open={open}
      tab={tab}
      focusNonce={nonce}
      onOpenChange={setOpen}
    />
  )
}
