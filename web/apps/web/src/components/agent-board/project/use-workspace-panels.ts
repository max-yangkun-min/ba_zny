import { sessionsApi } from "@/agent"
import { useMediaQuery } from "@/hooks/use-media-query"
import { queryKeys } from "@/lib/query-keys"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"

/**
 * 项目工作台的左右面板：开合状态、窄屏降级、右侧面板页签请求，以及「打开对话时右侧
 * 默认落在预览还是文件」的一次性决策。
 */
export function useWorkspacePanels({
  workspaceInitialTab,
  activeSessionId,
}: {
  workspaceInitialTab?: string
  /** 当前展示的对话（项目首页等无对话视图传 null） */
  activeSessionId: string | null
}) {
  const [, navigate] = useLocation()
  const [showLeftPanel, setShowLeftPanel] = useState(true)
  const [showRightPanel, setShowRightPanel] = useState(false)
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const isCompactScreen = useMediaQuery("(max-width: 900px)")
  const isNarrowScreen = useMediaQuery("(max-width: 1440px)")
  const effectiveShowRightPanel = showRightPanel && !isCompactScreen && !isMobile
  const compactShowingRightPanel = isCompactScreen && !isMobile && showRightPanel
  useEffect(() => {
    if (isCompactScreen || isMobile) {
      setShowLeftPanel(false)
      setShowRightPanel(false)
      return
    }
    setShowLeftPanel(true)
  }, [isCompactScreen, isMobile])
  const setRightPanelOpen = useCallback(
    (open: boolean) => {
      setShowRightPanel(open)
      const shouldCollapseLeft = isNarrowScreen ||
        (typeof window !== "undefined" && window.matchMedia("(max-width: 1440px)").matches)
      if (open && shouldCollapseLeft) setShowLeftPanel(false)
    },
    [isNarrowScreen],
  )
  const revealRightPanel = useCallback(() => setRightPanelOpen(true), [setRightPanelOpen])
  useEffect(() => {
    if (isNarrowScreen && showRightPanel) setShowLeftPanel(false)
  }, [isNarrowScreen, showRightPanel])

  const [workspaceTabRequest, setWorkspaceTabRequest] = useState({
    tab: workspaceInitialTab,
    activationId: 0,
  })
  // 「有应用预览就落在预览，否则落在文件」只是默认落位建议：用户自己选过的页签
  // 只要在本会话可用就优先，页签不可用（例如记着「浏览器」但这个会话智能体没开过）
  // 时才轮到它，不能让记忆把会话顶到一个空面板上。
  const [workspaceDefaultTab, setWorkspaceDefaultTab] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!workspaceInitialTab) {
      // 路由不再指定页签了（例如从 /p/:id/git 回到普通对话）：必须把上一次的强制请求清掉。
      // 留着它等于让一条已经不成立的「路由指定」永久压着默认落位和用户记住的页签。
      setWorkspaceTabRequest((current) =>
        current.tab === undefined ? current : { ...current, tab: undefined },
      )
      return
    }
    setWorkspaceTabRequest((current) => ({
      tab: workspaceInitialTab,
      activationId: current.activationId + 1,
    }))
  }, [workspaceInitialTab])
  // 用户手动点右侧页签 → 写进 URL 的 right_panel 参数（replace，保留其它 query），
  // 刷新时据此恢复；自动跳转不会触发这里，不影响 chat 动态切页签。
  const handleRightPanelTabChange = useCallback(
    (tabId: string) => {
      const params = new URLSearchParams(window.location.search)
      params.set("right_panel", tabId)
      navigate(`${window.location.pathname}?${params.toString()}`, { replace: true })
    },
    [navigate],
  )

  // 打开右侧「任务进度」看板（与任务进度提示条、标题旁看板任务号共用）。
  const openTaskBoard = useCallback(() => {
    setRightPanelOpen(true)
    setWorkspaceTabRequest((current) => ({
      tab: "board",
      activationId: current.activationId + 1,
    }))
  }, [setRightPanelOpen])

  const previewSessionQuery = useQuery({
    queryKey: queryKeys.appDev.previewSession(activeSessionId),
    queryFn: ({ signal }) => sessionsApi.getSession(activeSessionId as string, { signal }),
    enabled: Boolean(activeSessionId) && !workspaceInitialTab,
    staleTime: 0,
  })
  const previewDecisionSessionRef = useRef<string | null>(null)
  useEffect(() => {
    const sessionId = activeSessionId
    if (workspaceInitialTab) {
      setRightPanelOpen(true)
      return
    }
    if (!sessionId) {
      previewDecisionSessionRef.current = null
      setRightPanelOpen(false)
      return
    }
    if (previewDecisionSessionRef.current !== sessionId) {
      previewDecisionSessionRef.current = null
      setRightPanelOpen(false)
    }
    if (previewSessionQuery.isFetching || !previewSessionQuery.data) return
    if (previewDecisionSessionRef.current === sessionId) return
    previewDecisionSessionRef.current = sessionId
    const hasPreview = Boolean(previewSessionQuery.data.preview_url?.trim())
    setRightPanelOpen(!isMobile)
    setWorkspaceDefaultTab(hasPreview ? "vibe-preview" : "files")
  }, [activeSessionId, previewSessionQuery.data, isMobile, previewSessionQuery.isFetching, setRightPanelOpen, workspaceInitialTab])

  return {
    isMobile,
    isCompactScreen,
    showLeftPanel,
    setShowLeftPanel,
    showRightPanel,
    setShowRightPanel,
    effectiveShowRightPanel,
    compactShowingRightPanel,
    setRightPanelOpen,
    revealRightPanel,
    workspaceTabRequest,
    workspaceDefaultTab,
    handleRightPanelTabChange,
    openTaskBoard,
  }
}
