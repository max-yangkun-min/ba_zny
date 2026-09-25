import { useUiStore } from "@/agent"

/**
 * 侧栏展开/图标栏偏好。判定逻辑（该不该写偏好）只应该有一份，所有挂侧栏外壳的入口
 * 都走这个 hook，不各写一份。
 *
 * 只有桌面与平板宽度会画侧栏（手机宽度用 MobileShell 的抽屉），所以这里记下的都是
 * 用户在桌面宽度下的选择。
 */
export function useSidebarPreference() {
  const sidebarMode = useUiStore((state) => state.desktopSidebarMode)
  const desktopSidebarExpandedSize = useUiStore((state) => state.desktopSidebarExpandedSize)
  // 只在用户真的点了展开/收起、或把把手拖进/拖出折叠档时调用；代码自己同步面板状态不算。
  const handleSidebarModeChange = useUiStore((state) => state.setDesktopSidebarMode)
  // 拖拽把手松开时上报最终宽度：宽度只可能来自用户拖拽，没有代码会程序化调用它。
  const handleSidebarExpandedSizeChange = useUiStore((state) => state.setDesktopSidebarExpandedSize)

  return {
    sidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  }
}
