import { useMediaQuery } from "@/hooks/use-media-query"
import { useUiStore } from "@/agent"
import { useCallback } from "react"
import type { SidebarMode } from "./UnifiedShell"

/**
 * 侧栏展开/图标栏偏好，独立于 useSessionLayoutController：文件区自动布局、
 * 会话切换重置这些逻辑只有聊天页（AppShell）需要，但侧栏偏好本身是跨入口
 * 共享的——"新建对话"页（HomePage）用的是不受 AppShell 控制的 UnifiedShell，
 * 之前完全没接这份偏好，侧栏偏好就变成"只在聊天页里生效"，切到新建对话页
 * 又弹回默认展开。判定逻辑（该不该写偏好）只应该有一份，所以抽成这个小 hook，
 * 两个入口都调它，不各写一份。
 */
export function useSidebarPreference() {
  // 跟 UnifiedShell.tsx 的 isCompactScreen 断点保持一致——手机抽屉式侧栏那条
  // 窄屏线，用来判断"用户这次切换侧栏是不是在桌面宽度下做的"。
  const isCompactScreen = useMediaQuery("(max-width: 767px)")
  const sidebarMode = useUiStore((state) => state.sidebarMode)
  const desktopSidebarMode = useUiStore((state) => state.desktopSidebarMode)
  const desktopSidebarExpandedSize = useUiStore((state) => state.desktopSidebarExpandedSize)
  const setSidebarMode = useUiStore((state) => state.setSidebarMode)
  const setUserAdjustedSidebar = useUiStore((state) => state.setUserAdjustedSidebar)
  const setDesktopSidebarExpandedSize = useUiStore((state) => state.setDesktopSidebarExpandedSize)

  const handleSidebarModeChange = useCallback(
    (mode: SidebarMode, source: "user" | "system") => {
      setSidebarMode(mode)
      // 窄屏（手机抽屉式侧栏）下的切换不代表桌面偏好，不置位
      // userAdjustedSidebar——否则窄屏点一下汉堡菜单就会把这次临时切换当成
      // 用户的桌面选择记下来，污染 desktopSidebarMode 和落盘的记忆。
      if (source === "user" && !isCompactScreen) {
        setUserAdjustedSidebar(true)
      }
    },
    [isCompactScreen, setSidebarMode, setUserAdjustedSidebar],
  )

  // 拖拽把手松开时上报最终宽度；不区分 user/system 是因为宽度只可能来自用户
  // 拖拽（没有代码会程序化调用这个回调），跟 handleSidebarModeChange 不同，不用
  // 判断窄屏——UnifiedShell 只在非窄屏时才会调用它。
  const handleSidebarExpandedSizeChange = useCallback(
    (size: number) => {
      setDesktopSidebarExpandedSize(size)
    },
    [setDesktopSidebarExpandedSize],
  )

  return {
    isCompactScreen,
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    setSidebarMode,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  }
}
