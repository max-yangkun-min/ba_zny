import { type ActiveRightTab, useUiStore } from "@/agent"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { FileAreaTab } from "../FileAreaTabBar"
import { buildPlainFileAreaTabs, resolveActivePlainFileAreaTab } from "./tab-resolution"

/**
 * 普通聊天会话图标页签顶栏的页签列表、选中态与切换逻辑。从 RightPanel 原样搬出。
 */
export function usePlainFileAreaTab({
  activeSessionId,
  storeTab,
  rightTabActivationId,
  browserSelectedInSession,
  hasPlan,
  hasBrowserMirror,
  agentUsedComputerMirror,
  hasTaskBoard,
  onManualTabChange,
  setStoreTab,
  clearRightPanelTabUnread,
}: {
  activeSessionId: string | null | undefined
  storeTab: string
  rightTabActivationId: number
  browserSelectedInSession: boolean
  hasPlan: boolean
  hasBrowserMirror: boolean
  agentUsedComputerMirror: boolean
  hasTaskBoard: boolean
  onManualTabChange?: (tabId: string) => void
  setStoreTab: (tab: ActiveRightTab, sessionId?: string | null) => void
  clearRightPanelTabUnread: (tab: string) => void
}) {
  // 是否停在规划页签；预览/代码的区分只由 filePreviewMode 承担，避免双份状态。
  const [planTabActive, setPlanTabActive] = useState(false)
  const filePreviewMode = useUiStore((state) => state.filePreviewMode)
  const setFilePreviewMode = useUiStore((state) => state.setFilePreviewMode)
  const plainTabs = useMemo<FileAreaTab[]>(
    () =>
      buildPlainFileAreaTabs({
        hasPlan,
        hasBrowserMirror,
        hasComputerMirror: agentUsedComputerMirror,
        hasTaskBoard,
      }),
    [hasPlan, hasBrowserMirror, agentUsedComputerMirror, hasTaskBoard],
  )
  // 「浏览器」「电脑镜像」页签选中态直接由 store 的 activeRightTab 驱动：
  // event-bridge 检测到 agent 操作浏览器/应用镜像会 setActiveRightTab 触发自动跳转，
  // 普通聊天路径据此切过去（否则 store 信号到不了本地 plain tab 态，自动跳转对
  // 普通聊天会话失效）。
  const activePlainTab = resolveActivePlainFileAreaTab({
    storeTab,
    hasBrowserMirror,
    browserSelectedInSession,
    hasComputerMirror: agentUsedComputerMirror,
    hasPlan,
    hasTaskBoard,
    planTabActive,
    filePreviewMode,
  })
  const handlePlainTabSelect = useCallback(
    (next: FileAreaTab) => {
      setPlanTabActive(next === "plan")
      // 写回 URL 的 right_panel，刷新和分享都回到同一个页签。
      onManualTabChange?.(next)
      if (next === "board") {
        clearRightPanelTabUnread("vibe-board")
        // 看板由 storeTab 决定选中态（同浏览器/镜像那几个），否则 activePlainTab
        // 会被 filePreviewMode 拉回预览。
        // store 里统一用 vibe-board（`knownTabs` 里的那个名字），普通对话页签
        // 内部叫 board，两边在 resolveActivePlainFileAreaTab 里对齐。
        setStoreTab("vibe-board")
        return
      }
      if (next === "browser" || next === "app-mirror") {
        // 手动点浏览器/电脑镜像 = 想查看对应实时面板，与 store 同步；清掉未读徽标。
        clearRightPanelTabUnread(next)
        setStoreTab(next, activeSessionId)
      } else if (
        useUiStore.getState().activeRightTab === "browser" ||
        useUiStore.getState().activeRightTab === "app-mirror" ||
        useUiStore.getState().activeRightTab === "vibe-board"
      ) {
        // 离开浏览器/电脑镜像页签：把 store tab 切走，否则 activePlainTab 仍由
        // storeTab 拉回镜像页签。按目标页签映射：规划→situation，预览/代码→preview。
        // 不能一律切 preview——否则下面 plainActivationRef 那个 effect 会因
        // activeRightTab==="preview" 清掉 planTabActive，使「镜像→规划」被弹回
        // 预览、点不中规划。
        setStoreTab(next === "plan" ? "situation" : "preview")
      }
      if (next === "preview" || next === "code") {
        setFilePreviewMode(next === "code" ? "source" : "preview")
        // 回到文件区保留用户选中的文件，只清除顶层未读提示。
        if (useUiStore.getState().rightPanelUnreadTabs.includes("files")) {
          clearRightPanelTabUnread("files")
        }
      }
    },
    [
      clearRightPanelTabUnread,
      activeSessionId,
      onManualTabChange,
      setFilePreviewMode,
      setStoreTab,
    ],
  )
  // 切换会话：回到预览页签，清掉上个会话残留的 源码/规划 选择。
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 是触发源而非读取值
  useEffect(() => {
    setPlanTabActive(false)
    setFilePreviewMode("preview")
  }, [activeSessionId, setFilePreviewMode])
  // 首次出现规划内容时自动展示（与旧 TabBar 的 situation 默认行为对齐）。
  useEffect(() => {
    if (hasPlan) setPlanTabActive(true)
  }, [hasPlan])
  // 文件交付卡片 / 新产物 reveal 会 bump rightTabActivationId 并把 store 页签切到
  // preview——plain 顶栏不读 activeRightTab，这里同步离开规划页签，否则点卡片没反应。
  const plainActivationRef = useRef(rightTabActivationId)
  useEffect(() => {
    if (plainActivationRef.current === rightTabActivationId) return
    plainActivationRef.current = rightTabActivationId
    if (useUiStore.getState().activeRightTab === "preview") {
      setPlanTabActive(false)
    }
  }, [rightTabActivationId])

  return { plainTabs, activePlainTab, handlePlainTabSelect }
}
