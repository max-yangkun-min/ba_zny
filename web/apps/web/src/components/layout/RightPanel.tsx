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
import { availableRightTabs, canRevealRightTab, rightTabPresentation, rightTabViews } from "@/agent/lib/right-tab-registry"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { FileAreaTabBar, type FileAreaTab } from "./FileAreaTabBar"
import { Code, File, PanelRightOpen } from "lucide-react"
import type { ReactNode } from "react"
import { Suspense, useDeferredValue, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  appDevBoardProjectQueryKey,
  fetchAppDevBoardProject,
} from "./app-dev-board-project"
import type { ProjectMessageContext } from "@/lib/project-message-context"
import { EmptyState, PanelLoading } from "./right-panel/panel-states"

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

const { browser: BrowserMirror, phone: PhoneMirror, preview: PreviewPanel,
  "vibe-preview": AppDevPreviewPanel, "vibe-board": AppDevBoardPanel,
  "skill-test": SkillTestPanel, files: FilePreviewTab, situation: PlanPanel, outline: MessageOutlinePanel } = rightTabViews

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
  const profile = usePackProfileStore((state) => state.profile)
  const profileError = usePackProfileStore((state) => state.error)
  const globalActiveSessionId = useSessionStore((state) => state.activeSessionId)
  const activeSessionId = sessionId === undefined ? globalActiveSessionId : sessionId
  const solutionId = useSessionDetail(activeSessionId)?.solution_id
  const isAppDev = solutionId === "app-dev"

  const storeTab = useUiStore((state) => state.activeRightTab)
  const rightTabActivationId = useUiStore((state) => state.rightTabActivationId)
  const browserSelectedSessionId = useUiStore((state) => state.browserSelectedSessionId)
  const unreadTabs = useUiStore((state) => state.rightPanelUnreadTabs)
  const setStoreTab = useUiStore((state) => state.revealRightTab)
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
      if (!canRevealRightTab(next)) return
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
  const { data: appDevBoardProject, refetch: refetchBoardProject } = useQuery({
    queryKey: appDevBoardProjectQueryKey(activeSessionId ?? ""),
    queryFn: () => fetchAppDevBoardProject(activeSessionId!),
    enabled: Boolean(activeSessionId && appDevBoardTabId),
    staleTime: 60_000,
  })
  const latestBoardWrite = useSessionState(activeSessionId, (state) => {
    for (const turn of state.turns.slice().reverse()) {
      const call = turn.tool_calls.find(
        (item) =>
          item.status === "done" &&
          /(?:platform:)?kanban\/(create|update)|elite-design\s+create/.test(item.arguments ?? ""),
      )
      if (call) return call.id
    }
    return null
  })
  const previousStream = useRef({ sessionId: activeSessionId, isStreaming })
  useEffect(() => {
    if (activeSessionId && appDevBoardTabId && latestBoardWrite) void refetchBoardProject()
  }, [activeSessionId, appDevBoardTabId, latestBoardWrite, refetchBoardProject])
  useEffect(() => {
    const ended = previousStream.current.sessionId === activeSessionId && previousStream.current.isStreaming && !isStreaming
    previousStream.current = { sessionId: activeSessionId, isStreaming }
    if (ended && activeSessionId) void refetchSkillFile()
    if (ended && activeSessionId && appDevBoardTabId && !appDevBoardProject) {
      void refetchBoardProject()
    }
  }, [activeSessionId, appDevBoardProject, appDevBoardTabId, isStreaming, refetchBoardProject, refetchSkillFile])

  const hasBrowserMirror = useBrowserMirrorAvailable(activeSessionId, isStreaming)
  // 本会话启用了手机时右侧才有「手机」页签；手机掉线时页签留着，点进去能看到原因。
  const hasPhonePreview = usePhoneAvailable(activeSessionId)

  const messages = useSessionState(activeSessionId, (state) => state.messages)
  const activePlan = useSessionState(activeSessionId, (state) => state.activePlan)
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = Boolean(activePlan) || planMessages.length > 0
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

  const prevShouldHide = useRef(shouldHideEmptyPreview)
  useEffect(() => {
    if (shouldHideEmptyPreview && !prevShouldHide.current) {
      setRightPanelCollapsed(true)
    }
    prevShouldHide.current = shouldHideEmptyPreview
  }, [setRightPanelCollapsed, shouldHideEmptyPreview])

  useAgentBoardFileReveal(appDevBoardProject?.id, appDevBoardTabId)

  const tabs = useMemo<[string, string][]>(() => {
    const result = availableRightTabs({ sessionId: activeSessionId, isAppDev, hasPlan, hasSkillTest,
      hasExtraTabs, hasBrowserMirror, hasPhonePreview, agentUsedBrowser, agentBrowserActive,
      showBoard: Boolean(showAppDevBoard && activeSessionId && (isAppDev || appDevBoardProject)),
    }, extraTabs, profile)
    return workspaceMode ? result.filter(([id]) => ["vibe-preview", "browser", "outline", "files", "board", "my-tasks", "git", "members"].includes(id)) : result
  }, [profile, workspaceMode, hasPlan, hasSkillTest, isAppDev, showAppDevBoard, extraTabs, activeSessionId,
    hasExtraTabs, hasBrowserMirror, hasPhonePreview, agentUsedBrowser, agentBrowserActive, appDevBoardProject])

  const tabIcons = Object.fromEntries(tabs.map(([id]) => [id, rightTabPresentation(profile, id).icon]))

  const effectiveTab = useMemo(
    () => resolveEffectiveTab(tab, tabs.map(([id]) => id), workspaceDefaultTab),
    [tab, tabs, workspaceDefaultTab],
  )

  const deferredTab = useDeferredValue(effectiveTab)
  const displayedTab = tabs.some(([id]) => id === deferredTab) ? deferredTab : effectiveTab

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
    hasPlan: hasPlan && canRevealRightTab("situation"),
    hasBrowserMirror: hasBrowserMirror && canRevealRightTab("browser"),
    hasPhonePreview: hasPhonePreview && canRevealRightTab("phone"),
    hasTaskBoard: Boolean(appDevBoardProject) && canRevealRightTab("vibe-board"),
    onManualTabChange,
    setStoreTab,
    clearRightPanelTabUnread,
  })

  const deferredPlainTab = useDeferredValue(activePlainTab)
  const displayedPlainTab = plainTabs.includes(deferredPlainTab) ? deferredPlainTab : activePlainTab

  const actions = (
    <RightPanelActions
      isAppDev={isAppDev}
      activeSessionId={activeSessionId}
      isStreaming={isStreaming}
      workspaceMode={workspaceMode}
    />
  )

  if (!profile && profileError && !isPlainChat) {
    return <EmptyState icon={PanelRightOpen} title="界面设置暂时无法加载" description="请稍后重试，也可以在设置中恢复原版。" />
  }
  if (tabs.length === 0 && !isPlainChat) return <div className="h-full" />

  if (isPlainChat && activeSessionId) {
    // Preview and source are separate modes of the same file tab.
    const presentation = Object.fromEntries(plainTabs
      .filter((id) => id !== "preview" && id !== "code")
      .map((id) => [id, rightTabPresentation(profile, id === "board" ? "vibe-board" : id)]))
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <FileAreaTabBar
          tabs={plainTabs}
          presentation={presentation}
          activeTab={activePlainTab}
          onSelect={handlePlainTabSelect}
          unreadTabs={[
            ...(unreadTabs.includes("files") ? (["preview"] as FileAreaTab[]) : []),
            ...(unreadTabs.includes("browser") ? (["browser"] as FileAreaTab[]) : []),
            ...(unreadTabs.includes("vibe-board") ? (["board"] as FileAreaTab[]) : []),
          ]}
          actions={actions}
        />
        <Suspense key={activeSessionId} fallback={<PanelLoading label="加载中..." />}><div className="min-h-0 flex-1">
          {plainTabs.length === 0 ? null : displayedPlainTab === "outline" ? (
            <MessageOutlinePanel key={activeSessionId} sessionId={activeSessionId} onLocate={compactLayout ? () => setRightPanelCollapsed(true) : undefined} />
          ) : displayedPlainTab === "plan" ? (
            <PlanPanel sessionId={activeSessionId} />
          ) : displayedPlainTab === "board" ? (
            <AppDevBoardPanel sessionId={activeSessionId} taskId={boardTaskId} />
          ) : displayedPlainTab === "browser" ? (
            <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
          ) : displayedPlainTab === "phone" && activeSessionId ? (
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
        </div></Suspense>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {workspaceMode ? (
        <WorkspaceTabBar
          fileIcon={isAppDev ? Code : File}
          tabs={tabs}
          tabIcons={tabIcons}
          tab={effectiveTab}
          setTab={setTab}
          unreadTabs={unreadTabs}
          actions={actions}
        />
      ) : (
        <TabBar
          tabs={tabs}
          tabIcons={tabIcons}
          tab={effectiveTab}
          setTab={setTab}
          unreadTabs={unreadTabs}
          actions={actions}
        />
      )}
      <Suspense key={activeSessionId} fallback={<PanelLoading label="加载中..." />}><div className="min-h-0 flex-1">
        {displayedTab === "preview" ? (
          <PreviewPanel
            sessionId={activeSessionId ?? undefined}
            artifacts={artifacts}
            activeIndex={activeIndex}
            compactLayout={compactLayout}
            appDevPreviewSessionId={isAppDev ? activeSessionId ?? undefined : undefined}
          />
        ) : displayedTab === "outline" && activeSessionId ? (
          <MessageOutlinePanel key={activeSessionId} sessionId={activeSessionId} onLocate={compactLayout ? () => setRightPanelCollapsed(true) : undefined} />
        ) : displayedTab === "vibe-preview" && activeSessionId ? (
          <AppDevPreviewPanel
            sessionId={activeSessionId}
            projectContext={projectMessageContext}
          />
        ) : displayedTab === "skill-test" ? (
          <SkillTestPanel />
        ) : displayedTab === "vibe-board" && showAppDevBoard && activeSessionId ? (
          <AppDevBoardPanel sessionId={activeSessionId} taskId={boardTaskId} />
        ) : displayedTab === "files" && activeSessionId ? (
          <FilePreviewTab
            sessionId={activeSessionId}
            compactLayout={compactLayout}
            appDevPreviewSessionId={isAppDev ? activeSessionId : undefined}
          />
        ) : displayedTab === "browser" && activeSessionId ? (
          <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
        ) : displayedTab === "phone" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载手机画面..." />}>
            <PhoneMirror key={activeSessionId} sessionId={activeSessionId} />
          </Suspense>
        ) : extraTabs?.find((t) => t.id === displayedTab) ? (
          <Suspense fallback={<PanelLoading label="加载中..." />}>
            {extraTabs.find((t) => t.id === displayedTab)!.render()}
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
      </div></Suspense>
    </div>
  )
}
