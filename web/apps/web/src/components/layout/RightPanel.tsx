import {
  type ActiveRightTab,
  readStoredRightTab,
  rememberRightTab,
  useCheckSkillFile,
  useSessionDetail,
  useSessionState,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { extractLatestPlanMessages } from "@/agent/components/plan"
import { BrowserMirror } from "../browser/BrowserMirror"
import { PreviewPanel } from "../preview/PreviewPanel"
import { FileAreaTabBar, type FileAreaTab } from "./FileAreaTabBar"
import { AppDevBoardPanel } from "./AppDevBoardPanel"
import { AppDevPreviewPanel } from "./AppDevPreviewPanel"
import { FilePreviewTab } from "./FilePreviewTab"
import { SkillTestPanel } from "./SkillTestPanel"
import { Code, File, PanelRightOpen } from "lucide-react"
import type { ReactNode } from "react"
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  appDevBoardProjectQueryKey,
  fetchAppDevBoardProject,
} from "./app-dev-board-project"
import type { ProjectMessageContext } from "@/lib/project-message-context"
import { EmptyState, PanelLoading } from "./right-panel/panel-states"
import { PlanPanel } from "./right-panel/PlanPanel"
import { MessageOutlinePanel } from "./MessageOutlinePanel"

// 手机画面把 WebRTC 和会话手机列表一起拉进来，体积不小；首屏不该为它付钱。
const PhoneMirror = lazy(() =>
  import("../phone/PhoneMirror").then((mod) => ({ default: mod.PhoneMirror })),
)
import { RightPanelActions } from "./right-panel/RightPanelActions"
import { TabBar } from "./right-panel/TabBar"
import { resolveEffectiveTab } from "./right-panel/tab-resolution"
import { useAgentBoardFileReveal } from "./right-panel/use-agent-board-file-reveal"
import { useAgentMirrorUsage } from "./right-panel/use-agent-mirror-usage"
import { useBrowserMirrorAvailable } from "./right-panel/use-browser-mirror-available"
import { usePhoneAvailable } from "./right-panel/use-phone-available"
import { usePlainFileAreaTab } from "./right-panel/use-plain-file-area-tab"
import { WorkspaceTabBar } from "./right-panel/WorkspaceTabBar"

export {
  buildPlainFileAreaTabs,
  resolveActivePlainFileAreaTab,
  resolveEffectiveTab,
} from "./right-panel/tab-resolution"

export interface ExtraTab {
  id: string
  label: string
  render: () => ReactNode
}


export function RightPanel({
  extraTabs,
  showAppDevBoard = true,
  sessionId,
  compactLayout = false,
  workspaceMode = false,
  workspaceInitialTab,
  workspaceDefaultTab,
  workspaceTabActivationId = 0,
  projectMessageContext,
  boardTaskId = null,
  onManualTabChange,
}: {
  extraTabs?: ExtraTab[]
  showAppDevBoard?: boolean
  sessionId?: string | null
  compactLayout?: boolean
  workspaceMode?: boolean
  workspaceInitialTab?: string
  workspaceDefaultTab?: string
  workspaceTabActivationId?: number
  projectMessageContext?: ProjectMessageContext | null
  boardTaskId?: number | null
  onManualTabChange?: (tabId: string) => void
} = {}) {
  const globalActiveSessionId = useSessionStore((state) => state.activeSessionId)
  const activeSessionId = sessionId === undefined ? globalActiveSessionId : sessionId
  const solutionId = useSessionDetail(activeSessionId)?.solution_id
  const isAppDev = solutionId === "app-dev"

  const storeTab = useUiStore((state) => state.activeRightTab)
  const rightTabActivationId = useUiStore((state) => state.rightTabActivationId)
  const browserSelectedSessionId = useUiStore((state) => state.browserSelectedSessionId)
  const unreadTabs = useUiStore((state) => state.rightPanelUnreadTabs)
  const setStoreTab = useUiStore((state) => state.setActiveRightTab)
  const clearRightPanelTabUnread = useUiStore((state) => state.clearRightPanelTabUnread)
  const [localTab, setLocalTab] = useState<string | null>(null)
  const activationRef = useRef(rightTabActivationId)
  const activeSessionIdRef = useRef(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const routedStoreTab = storeTab === "preview" && activeSessionId ? "files" : storeTab
  const browserSelectedInSession = Boolean(activeSessionId && browserSelectedSessionId === activeSessionId)
  const phoneSelectedSessionId = useUiStore((state) => state.phoneSelectedSessionId)
  const phoneSelectedInSession = Boolean(activeSessionId && phoneSelectedSessionId === activeSessionId)
  const requestedTab = localTab ?? routedStoreTab
  const tab = requestedTab === "browser" && !browserSelectedInSession ? "files" : requestedTab
  const setTabState = useCallback(
    (next: string) => {
      const knownTabs: string[] = ["situation", "preview", "browser", "skill-test", "vibe-service", "vibe-preview", "vibe-board", "outline"]
      if (knownTabs.includes(next)) {
        setLocalTab(null)
        setStoreTab(next as ActiveRightTab, activeSessionIdRef.current)
      } else {
        setLocalTab(next)
      }
    },
    [setStoreTab],
  )
  const setTab = useCallback(
    (next: string) => {
      const currentUnreadTabs = useUiStore.getState().rightPanelUnreadTabs
      const hasUnread = currentUnreadTabs.includes(next)
      if (hasUnread) {
        clearRightPanelTabUnread(next)
      }
      setTabState(next)
      rememberRightTab(next)
      onManualTabChange?.(next)
    },
    [
      clearRightPanelTabUnread,
      setTabState,
      onManualTabChange,
    ],
  )
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const setRightPanelCollapsed = useUiStore((state) => state.setRightPanelCollapsed)
  const { exists: hasSkillTest, refetch: refetchSkillFile } = useCheckSkillFile(activeSessionId)
  const isStreaming = useSessionState(activeSessionId, (state) => state.isStreaming)
  const hasExtraTabs = (extraTabs?.length ?? 0) > 0
  const appDevBoardTabId = showAppDevBoard
    ? "vibe-board"
    : extraTabs?.some((item) => item.id === "board")
      ? "board"
      : null
  const { data: appDevBoardProject } = useQuery({
    queryKey: appDevBoardProjectQueryKey(activeSessionId ?? ""),
    queryFn: () => fetchAppDevBoardProject(activeSessionId!),
    enabled: Boolean(activeSessionId && appDevBoardTabId),
    staleTime: 60_000,
    // 还没有看板时要接着探：智能体是在对话进行中用 kanban lazy 工具 建的第一张卡，
    // 那一刻前端还没订阅这块看板，没有任何东西会让这个 key 失效；全局 query
    // client 又关了 focus refetch，光靠 staleTime 不会再发请求，页签就一直不出现。
    refetchInterval: (query) => (query.state.data ? false : 15_000),
  })

  const hasBrowserMirror = useBrowserMirrorAvailable(activeSessionId)
  // 本会话启用了手机时右侧才有「手机」页签；手机掉线时页签留着，点进去能看到原因。
  const hasPhonePreview = usePhoneAvailable(activeSessionId)

  const messages = useSessionState(activeSessionId, (state) => state.messages)
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0
  const { agentUsedBrowser, agentBrowserActive } = useAgentMirrorUsage({
    activeSessionId,
    messages,
    isStreaming,
  })
  const shouldHideEmptyPreview =
    !hasPlan &&
    !hasSkillTest &&
    !isAppDev &&
    !hasExtraTabs &&
    !activeSessionId &&
    artifacts.length === 0
  useEffect(() => {
    if (activationRef.current === rightTabActivationId) return
    activationRef.current = rightTabActivationId
    setLocalTab(null)
  }, [rightTabActivationId])

  useEffect(() => {
    if (!isStreaming) {
      void refetchSkillFile()
    }
  }, [isStreaming, refetchSkillFile])

  const prevShouldHide = useRef(shouldHideEmptyPreview)
  useEffect(() => {
    if (shouldHideEmptyPreview && !prevShouldHide.current) {
      setRightPanelCollapsed(true)
    }
    prevShouldHide.current = shouldHideEmptyPreview
  }, [setRightPanelCollapsed, shouldHideEmptyPreview])

  useAgentBoardFileReveal(appDevBoardProject?.id, appDevBoardTabId)

  const tabs = useMemo<[string, string][]>(() => {
    const result: [string, string][] = []
    if (hasPlan) result.push(["situation", "规划"])
    if (activeSessionId) {
      result.push(["outline", "脉络"])
      result.push(["files", isAppDev ? "代码" : "文件"])
    } else if (!hasExtraTabs) {
      result.push(["preview", "预览"])
    }
    if (extraTabs) {
      for (const t of extraTabs) {
        result.push([t.id, t.label])
      }
    }
    if (hasSkillTest) result.push(["skill-test", "测试 SKILL"])
    if (activeSessionId && hasBrowserMirror && !isAppDev) result.push(["browser", "浏览器"])
    if (activeSessionId && hasPhonePreview && !isAppDev) result.push(["phone", "手机"])
    if (isAppDev) {
      result.push(["vibe-preview", "预览"])
      // 智能体自己在用的那台浏览器：只有它真的开过浏览器才给入口，否则是一个
      // 点开永远空着的页签。入口存不存在仍然粘住（agentUsedBrowser），但文案改成
      // 实时的——只有此刻真的在操作时才说「AI 正在使用电脑」，闲置时是中性的
      // 「浏览器」，不能让用户以为智能体一直在动，其实只是在生成文字。
      if (activeSessionId && hasBrowserMirror && agentUsedBrowser) {
        result.push(["browser", agentBrowserActive ? "AI 正在使用电脑" : "浏览器"])
      }
      if (showAppDevBoard) {
        result.push(["vibe-board", "看板（任务进度）"])
      }
    } else if (showAppDevBoard && appDevBoardProject) {
      result.push(["vibe-board", "看板（任务进度）"])
    }
    if (!workspaceMode) return result
    const byId = new Map(result)
    return ["vibe-preview", "browser", "outline", "files", "board", "my-tasks", "git", "members"]
      .filter((id) => byId.has(id))
      .map((id) => [id, byId.get(id)!])
  }, [
    hasPlan,
    hasSkillTest,
    isAppDev,
    showAppDevBoard,
    extraTabs,
    activeSessionId,
    hasExtraTabs,
    hasBrowserMirror,
    hasPhonePreview,
    agentUsedBrowser,
    agentBrowserActive,
    workspaceMode,
    appDevBoardProject,
  ])

  const effectiveTab = useMemo(
    () => resolveEffectiveTab(tab, tabs.map(([id]) => id), workspaceDefaultTab),
    [tab, tabs, workspaceDefaultTab],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: activation id intentionally retriggers the requested tab
  useEffect(() => {
    if (!workspaceInitialTab) return
    setTabState(workspaceInitialTab)
  }, [setTabState, workspaceInitialTab, workspaceTabActivationId])

  const restoredRightTabRef = useRef(false)
  useEffect(() => {
    if (restoredRightTabRef.current || workspaceInitialTab) return
    restoredRightTabRef.current = true
    const remembered = readStoredRightTab()
    if (remembered && remembered !== "browser") setTabState(remembered)
  }, [setTabState, workspaceInitialTab])

  const isPlainChat = Boolean(activeSessionId) && !isAppDev && !hasSkillTest && !hasExtraTabs
  const { plainTabs, activePlainTab, handlePlainTabSelect } = usePlainFileAreaTab({
    activeSessionId,
    storeTab,
    rightTabActivationId,
    browserSelectedInSession,
    phoneSelectedInSession,
    hasPlan,
    hasBrowserMirror,
    hasPhonePreview,
    hasTaskBoard: Boolean(appDevBoardProject),
    onManualTabChange,
    setStoreTab,
    clearRightPanelTabUnread,
  })

  const actions = (
    <RightPanelActions
      isAppDev={isAppDev}
      activeSessionId={activeSessionId}
      isStreaming={isStreaming}
      workspaceMode={workspaceMode}
    />
  )

  if (isPlainChat && activeSessionId) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <FileAreaTabBar
          tabs={plainTabs}
          activeTab={activePlainTab}
          onSelect={handlePlainTabSelect}
          unreadTabs={[
            ...(unreadTabs.includes("files") ? (["preview"] as FileAreaTab[]) : []),
            ...(unreadTabs.includes("browser") ? (["browser"] as FileAreaTab[]) : []),
            ...(unreadTabs.includes("vibe-board") ? (["board"] as FileAreaTab[]) : []),
          ]}
          actions={actions}
        />
        <div className="min-h-0 flex-1">
          {activePlainTab === "outline" ? (
            <MessageOutlinePanel
              key={activeSessionId}
              sessionId={activeSessionId}
              onLocate={compactLayout ? () => setRightPanelCollapsed(true) : undefined}
            />
          ) : activePlainTab === "plan" ? (
            <PlanPanel sessionId={activeSessionId} />
          ) : activePlainTab === "board" ? (
            <AppDevBoardPanel sessionId={activeSessionId} taskId={boardTaskId} />
          ) : activePlainTab === "browser" ? (
            <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
          ) : activePlainTab === "phone" && activeSessionId ? (
            <Suspense fallback={<PanelLoading label="加载手机画面..." />}>
              <PhoneMirror key={activeSessionId} sessionId={activeSessionId} />
            </Suspense>
          ) : (
            <FilePreviewTab
              sessionId={activeSessionId}
              compactLayout={compactLayout}
              modeControlledByTabBar
            />
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {workspaceMode ? (
        <WorkspaceTabBar
          fileIcon={isAppDev ? Code : File}
          tabs={tabs}
          tab={effectiveTab}
          setTab={setTab}
          unreadTabs={unreadTabs}
          actions={actions}
        />
      ) : (
        <TabBar
          tabs={tabs}
          tab={effectiveTab}
          setTab={setTab}
          unreadTabs={unreadTabs}
          actions={actions}
        />
      )}
      <div className="min-h-0 flex-1">
        {effectiveTab === "preview" ? (
          <PreviewPanel
            sessionId={activeSessionId ?? undefined}
            artifacts={artifacts}
            activeIndex={activeIndex}
            compactLayout={compactLayout}
            appDevPreviewSessionId={isAppDev ? activeSessionId ?? undefined : undefined}
          />
        ) : effectiveTab === "outline" && activeSessionId ? (
          <MessageOutlinePanel
            key={activeSessionId}
            sessionId={activeSessionId}
            onLocate={compactLayout ? () => setRightPanelCollapsed(true) : undefined}
          />
        ) : effectiveTab === "vibe-preview" && activeSessionId ? (
          <AppDevPreviewPanel
            sessionId={activeSessionId}
            projectContext={projectMessageContext}
          />
        ) : effectiveTab === "skill-test" ? (
          <SkillTestPanel />
        ) : effectiveTab === "vibe-board" && showAppDevBoard && activeSessionId ? (
          <AppDevBoardPanel sessionId={activeSessionId} taskId={boardTaskId} />
        ) : effectiveTab === "files" && activeSessionId ? (
          <FilePreviewTab
            sessionId={activeSessionId}
            compactLayout={compactLayout}
            appDevPreviewSessionId={isAppDev ? activeSessionId : undefined}
          />
        ) : effectiveTab === "browser" && activeSessionId ? (
          <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
        ) : effectiveTab === "phone" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载手机画面..." />}>
            <PhoneMirror key={activeSessionId} sessionId={activeSessionId} />
          </Suspense>
        ) : extraTabs?.find((t) => t.id === effectiveTab) ? (
          <Suspense fallback={<PanelLoading label="加载中..." />}>
            {extraTabs.find((t) => t.id === effectiveTab)!.render()}
          </Suspense>
        ) : activeSessionId ? (
          <PlanPanel sessionId={activeSessionId} />
        ) : (
          <EmptyState
            icon={PanelRightOpen}
            title="选择一个会话"
            description="右侧会显示规划进度和文件预览。"
          />
        )}
      </div>
    </div>
  )
}
