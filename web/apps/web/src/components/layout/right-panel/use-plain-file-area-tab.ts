import { canRevealRightTab, rightComponentId } from "@/agent/lib/right-tab-registry"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { type ActiveRightTab, useUiStore } from "@/agent"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { FileAreaTab } from "../FileAreaTabBar"
import { buildPlainFileAreaTabs, isStickyStoreTab, resolveActivePlainFileAreaTab } from "./tab-resolution"

export function usePlainFileAreaTab({
  activeSessionId,
  storeTab,
  rightTabActivationId,
  browserSelectedInSession,
  phoneSelectedInSession = false,
  hasPlan,
  hasBrowserMirror,
  hasPhonePreview = false,
  hasTaskBoard,
  onManualTabChange,
  setStoreTab,
  clearRightPanelTabUnread,
}: {
  activeSessionId: string | null | undefined
  storeTab: string
  rightTabActivationId: number
  browserSelectedInSession: boolean
  phoneSelectedInSession?: boolean
  hasPlan: boolean
  hasBrowserMirror: boolean
  hasPhonePreview?: boolean
  hasTaskBoard: boolean
  onManualTabChange?: (tabId: string) => void
  setStoreTab: (tab: ActiveRightTab, sessionId?: string | null) => void
  clearRightPanelTabUnread: (tab: string) => void
}) {
  const profile = usePackProfileStore((state) => state.profile)
  const [planTabActive, setPlanTabActive] = useState(false)
  const filePreviewMode = useUiStore((state) => state.filePreviewMode)
  const setFilePreviewMode = useUiStore((state) => state.setFilePreviewMode)
  const plainTabs = useMemo<FileAreaTab[]>(
    () =>
      buildPlainFileAreaTabs({
        hasPlan,
        hasBrowserMirror,
        hasPhonePreview,
        hasTaskBoard,
      }).filter((id) => canRevealRightTab(id === "board" ? "vibe-board" : id === "preview" ? "files" : id))
      .sort((a,b) => {
        const order = (id: string) => profile?.regions.right?.findIndex((c) => c.id === rightComponentId(id === "board" ? "vibe-board" : id === "preview" ? "files" : id)) ?? -1
        return order(a)-order(b)
      }),
    [profile, hasPlan, hasBrowserMirror, hasPhonePreview, hasTaskBoard],
  )
  // 「浏览器」页签选中态直接由 store 的 activeRightTab 驱动：
  // event-bridge 检测到 agent 操作浏览器会 setActiveRightTab 触发自动跳转，
  // 普通聊天路径据此切过去（否则 store 信号到不了本地 plain tab 态，自动跳转对
  // 普通聊天会话失效）。
  const requestedPlainTab = resolveActivePlainFileAreaTab({
    storeTab,
    hasBrowserMirror,
    browserSelectedInSession,
    hasPhonePreview,
    phoneSelectedInSession,
    hasPlan,
    hasTaskBoard,
    planTabActive,
    filePreviewMode,
  })
  const activePlainTab = plainTabs.includes(requestedPlainTab) ? requestedPlainTab : plainTabs[0] ?? "preview"
  const handlePlainTabSelect = useCallback(
    (next: FileAreaTab) => {
      if (!canRevealRightTab(next === "board" ? "vibe-board" : next === "preview" ? "files" : next)) return
      setPlanTabActive(next === "plan")
      onManualTabChange?.(next)
      if (next === "board") {
        clearRightPanelTabUnread("vibe-board")
        // 看板由 storeTab 决定选中态（同浏览器等），否则 activePlainTab
        // 会被 filePreviewMode 拉回预览。
        // store 里统一用 vibe-board（`knownTabs` 里的那个名字），普通对话页签
        // 内部叫 board，两边在 resolveActivePlainFileAreaTab 里对齐。
        setStoreTab("vibe-board")
        return
      }
      if (next === "browser" || next === "phone") {
        clearRightPanelTabUnread(next)
        setStoreTab(next, activeSessionId)
      } else if (next === "outline") {
        clearRightPanelTabUnread(next)
        setStoreTab(next)
      } else if (isStickyStoreTab(useUiStore.getState().activeRightTab)) {
        // 离开浏览器页签：把 store tab 切走，否则 activePlainTab 仍由
        // storeTab 拉回镜像页签。按目标页签映射：规划→situation，预览/代码→preview。
        // 不能一律切 preview——否则下面 plainActivationRef 那个 effect 会因
        // activeRightTab==="preview" 清掉 planTabActive，使「镜像→规划」被弹回
        // 预览、点不中规划。
        setStoreTab(next === "plan" ? "situation" : "preview")
      }
      if (next === "preview" || next === "code") {
        setFilePreviewMode(next === "code" ? "source" : "preview")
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 是触发源而非读取值
  useEffect(() => {
    setPlanTabActive(false)
    setFilePreviewMode("preview")
  }, [activeSessionId, setFilePreviewMode])
  useEffect(() => {
    if (hasPlan) setPlanTabActive(true)
  }, [hasPlan])
  const plainActivationRef = useRef(rightTabActivationId)
  useEffect(() => {
    if (plainActivationRef.current === rightTabActivationId) return
    plainActivationRef.current = rightTabActivationId
    const nextTab = useUiStore.getState().activeRightTab
    if (nextTab === "preview") {
      setPlanTabActive(false)
    } else if (nextTab === "situation" && hasPlan) {
      setPlanTabActive(true)
    }
  }, [hasPlan, rightTabActivationId])

  return { plainTabs, activePlainTab, handlePlainTabSelect }
}
