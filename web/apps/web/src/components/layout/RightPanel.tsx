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
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  appDevBoardProjectQueryKey,
  fetchAppDevBoardProject,
} from "./app-dev-board-project"
import type { ProjectMessageContext } from "@/lib/project-message-context"
import { AppMirrorTab } from "./right-panel/AppMirrorTab"
import { EmptyState, PanelLoading } from "./right-panel/panel-states"
import { PlanPanel } from "./right-panel/PlanPanel"
import { RightPanelActions } from "./right-panel/RightPanelActions"
import { TabBar } from "./right-panel/TabBar"
import { resolveEffectiveTab } from "./right-panel/tab-resolution"
import { useAgentBoardFileReveal } from "./right-panel/use-agent-board-file-reveal"
import { useAgentMirrorUsage } from "./right-panel/use-agent-mirror-usage"
import { useAppMirrorRunning } from "./right-panel/use-app-mirror-running"
import { useBrowserMirrorAvailable } from "./right-panel/use-browser-mirror-available"
import { usePlainFileAreaTab } from "./right-panel/use-plain-file-area-tab"
import { WorkspaceTabBar } from "./right-panel/WorkspaceTabBar"

export {
  appMirrorRunningGraceBaseline,
  appMirrorRunningPollInterval,
} from "./right-panel/use-app-mirror-running"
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
  // 调用方明确要求打开的页签（路由 / URL 参数），会强制切过去。
  workspaceInitialTab?: string
  // 没有更好选择时的默认落位建议：只在当前页签对这个会话不可用时才生效。
  workspaceDefaultTab?: string
  workspaceTabActivationId?: number
  projectMessageContext?: ProjectMessageContext | null
  // URL 里 `right_panel=board/<卡片号>` 指定要展开的看板卡片。
  boardTaskId?: number | null
  // 用户手动点右侧页签时回调（自动跳转不触发），用于把页签写进 URL 以便刷新恢复。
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
  // 右侧页签状态跨会话保留，但镜像连接不能跟着旧会话的选择进入新会话。
  const browserSelectedInSession = Boolean(activeSessionId && browserSelectedSessionId === activeSessionId)
  const requestedTab = localTab ?? routedStoreTab
  const tab = requestedTab === "browser" && !browserSelectedInSession ? "files" : requestedTab
  const setTabState = useCallback(
    (next: string) => {
      const knownTabs: string[] = ["situation", "preview", "browser", "app-mirror", "skill-test", "vibe-service", "vibe-preview", "vibe-board"]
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
      // 用户手动选的页签跨刷新、跨会话记住；自动跳转不走这里，不会污染记忆。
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
    // 还没有看板时要接着探：智能体是在对话进行中用 `blade kanban` 建的第一张卡，
    // 那一刻前端还没订阅这块看板，没有任何东西会让这个 key 失效；全局 query
    // client 又关了 focus refetch，光靠 staleTime 不会再发请求，页签就一直不出现。
    refetchInterval: (query) => (query.state.data ? false : 15_000),
  })

  const hasBrowserMirror = useBrowserMirrorAvailable(activeSessionId)
  const appMirrorRunning = useAppMirrorRunning(activeSessionId, isStreaming)

  // Check if there are planning messages to decide whether to show the "规划" tab
  const messages = useSessionState(activeSessionId, (state) => state.messages)
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0
  const { agentUsedBrowser, agentUsedComputerMirror, agentBrowserActive } = useAgentMirrorUsage({
    activeSessionId,
    messages,
    isStreaming,
    appMirrorRunning,
  })
  const shouldHideEmptyPreview =
    !hasPlan &&
    !hasSkillTest &&
    !isAppDev &&
    !hasExtraTabs &&
    !activeSessionId &&
    artifacts.length === 0
  // Refetch skill file status when streaming completes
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
    // appmirrord 无条件注入，没有「功能开没开」这层要判断，标签出现只看用没用过。
    if (activeSessionId && agentUsedComputerMirror) {
      result.push(["app-mirror", "电脑镜像"])
    }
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
      // 普通对话只有真的派过任务才有看板。软件工厂那边页签常驻（上面那支），
      // 这里不能给每个对话都挂一个点开永远空着的页签。
      result.push(["vibe-board", "看板（任务进度）"])
    }
    if (!workspaceMode) return result
    const byId = new Map(result)
    return ["vibe-preview", "browser", "app-mirror", "files", "board", "my-tasks", "git", "members"]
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
    agentUsedBrowser,
    agentBrowserActive,
    agentUsedComputerMirror,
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

  // 恢复用户上次选的页签，整个生命周期只做一次：再灌一次会把他当下的操作顶掉。
  // 路由明确指定页签时（深链接进 /p/:id/git 之类）让位给它，并且**不**记成已恢复——
  // 否则从这种深链接进来的用户，在本次页面里永远等不到自己的页签。
  // 记住的页签对这个会话可能无效，交给 resolveEffectiveTab 兜底。
  const restoredRightTabRef = useRef(false)
  useEffect(() => {
    if (restoredRightTabRef.current || workspaceInitialTab) return
    restoredRightTabRef.current = true
    const remembered = readStoredRightTab()
    // 浏览器是实时连接，跨会话/刷新恢复旧页签会无意唤醒 Chrome。
    if (remembered && remembered !== "browser") setTabState(remembered)
  }, [setTabState, workspaceInitialTab])

  // 普通聊天会话用图标页签顶栏；软件工厂 / 技能测试保留原有动态页签。
  const isPlainChat = Boolean(activeSessionId) && !isAppDev && !hasSkillTest && !hasExtraTabs
  const { plainTabs, activePlainTab, handlePlainTabSelect } = usePlainFileAreaTab({
    activeSessionId,
    storeTab,
    rightTabActivationId,
    browserSelectedInSession,
    hasPlan,
    hasBrowserMirror,
    agentUsedComputerMirror,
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
          // 旧 TabBar 的 files 未读徽标语义：面板折叠期间来了新文件 → 预览页签亮点；
          // 后台浏览器活动只提示更新。
          unreadTabs={[
            ...(unreadTabs.includes("files") ? (["preview"] as FileAreaTab[]) : []),
            ...(unreadTabs.includes("browser") ? (["browser"] as FileAreaTab[]) : []),
            ...(unreadTabs.includes("app-mirror") ? (["app-mirror"] as FileAreaTab[]) : []),
            // 看板事件把 vibe-board 标成未读；普通对话这套页签栏
            // 用的是 board 这个名字，不映射的话这个红点永远出不来、也永远消不掉。
            ...(unreadTabs.includes("vibe-board") ? (["board"] as FileAreaTab[]) : []),
          ]}
          actions={actions}
        />
        <div className="min-h-0 flex-1">
          {activePlainTab === "plan" ? (
            <PlanPanel sessionId={activeSessionId} />
          ) : activePlainTab === "board" ? (
            <AppDevBoardPanel sessionId={activeSessionId} taskId={boardTaskId} />
          ) : activePlainTab === "browser" ? (
            <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
          ) : activePlainTab === "app-mirror" ? (
            <AppMirrorTab sessionId={activeSessionId} />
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
            artifacts={artifacts}
            activeIndex={activeIndex}
            compactLayout={compactLayout}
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
          <FilePreviewTab sessionId={activeSessionId} compactLayout={compactLayout} />
        ) : effectiveTab === "browser" && activeSessionId ? (
          <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
        ) : effectiveTab === "app-mirror" && activeSessionId ? (
          <AppMirrorTab sessionId={activeSessionId} />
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
