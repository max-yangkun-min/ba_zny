import { useAuthStore, useSessionStore } from "@/agent"
import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import { fetchProjectPublishedApps } from "@/components/agent-board/api/projects"
import { updateBoardTask } from "@/components/agent-board/api/board-tasks"
import type { AgentBoardProject, BoardTask, GitStatus } from "@/components/agent-board/api/types"
import { FactoryWorkspaceSidebar } from "@/components/agent-board/FactoryWorkspaceSidebar"
import { MyTodosView } from "@/components/agent-board/MyTodosView"
import { ProjectMembersPanel } from "@/components/agent-board/ProjectMembers"
import { ProjectTasksView } from "@/components/agent-board/ProjectTasksView"
import { useBoardTasks } from "@/components/agent-board/use-board-tasks"
import { factoryChatClassNames } from "@/components/layout/factory-chat-layout"
import {
  PanelSeparator,
  safeLayoutStorage,
  useCollapsiblePanel,
} from "@/components/layout/ResizeHandle"
import { type ExtraTab, RightPanel } from "@/components/layout/RightPanel"
import { useRightPanelReveal } from "@/components/layout/use-right-panel-reveal"
import {
  MobileFactoryNavigationLoading,
  startMobileFactoryNavigation,
} from "@/components/mobile/factory/MobileFactoryNavigationLoading"
import { MobileFactoryPanelDrawer } from "@/components/mobile/factory/MobileFactoryPanelDrawer"
import { queryKeys } from "@/lib/query-keys"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronRight, Files, Loader2, PanelLeft, PanelRight } from "lucide-react"
import {
  ResizablePanel,
  ResizablePanelGroup,
  useDefaultLayout,
} from "@blade-hq/ui/composites/resizable"
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react"
import { useLocation } from "wouter"
import { CompactSessionBar } from "./CompactSessionBar"
import { GitHistoryPanel } from "./GitHistoryPanel"
import { ProjectOverview } from "./ProjectOverview"
import { APP_DEV_SOLUTION_ID, isWorkerTaskSession, type ProjectView, type TasksSubTab } from "./project-model"
import { applyProjectSessionWorkspace } from "./project-session-workspace"
import { SessionPreview } from "./SessionPreview"
import { useProjectSessions } from "./use-project-sessions"
import { useWorkspacePanels } from "./use-workspace-panels"

const LAYOUT_BUTTON_CLASS =
  "grid shrink-0 place-items-center rounded-[8px] text-foreground/92 transition-colors hover:bg-sidebar-item-hover"

/**
 * 软件工厂项目工作台：左侧项目侧栏，中间是项目首页 / 成员 / 任务视图或当前对话，
 * 右侧是对话的成果面板（文件、预览、任务进度、版本记录）。
 */
export function ProjectWorkspace({
  projectId,
  project,
  urlSessionId,
  focus,
  targetTurnId,
  initialChatDraft,
  initialChatDraftKey,
  workspaceInitialTab,
  initialBoardView,
  projectHome = false,
  projectView = null,
  tasksSubTab = null,
  gitStatus,
  gitStatusLoading = false,
  gitStatusError = false,
  onProjectNameChange,
  onSessionChange,
}: {
  projectId: string
  project: AgentBoardProject
  urlSessionId: string | null
  focus: "start" | null
  targetTurnId: string | null
  initialChatDraft?: string
  initialChatDraftKey?: string
  workspaceInitialTab?: string
  initialBoardView?: "board" | "list"
  projectHome?: boolean
  projectView?: ProjectView | null
  tasksSubTab?: TasksSubTab | null
  gitStatus?: GitStatus
  gitStatusLoading?: boolean
  gitStatusError?: boolean
  onProjectNameChange?: (name: string) => Promise<void>
  onSessionChange: (sessionId: string, options?: { focus?: "start" }) => void
}) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const currentUserId = useAuthStore((s) => s.user?.id)
  const [activeSessionId, setActiveSessionIdRaw] = useState<string | null>(urlSessionId)
  // 点标题旁看板任务号 → 弹出该任务详情浮层（复用 AgentBoardPanel 的外部弹层）。
  const [boardDialogTaskId, setBoardDialogTaskId] = useState<number | null>(null)
  const [isRightPanelResizing, setIsRightPanelResizing] = useState(false)
  const [mobileOpeningSessionId, setMobileOpeningSessionId] = useState<string | null>(null)
  useEffect(() => {
    if (projectHome) {
      setActiveSessionIdRaw(null)
    } else if (urlSessionId) {
      setActiveSessionIdRaw(urlSessionId)
    }
  }, [projectHome, urlSessionId])
  const setActiveSessionId = useCallback(
    (sid: string | null, options?: { focus?: "start" }) => {
      setActiveSessionIdRaw(sid)
      if (sid) {
        onSessionChange(sid, options)
      }
    },
    [onSessionChange],
  )

  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const patchSession = useSessionStore((s) => s.patchSession)
  const upsertSession = useSessionStore((s) => s.upsertSession)

  const boardTasksQuery = useBoardTasks(projectId)
  const publishedAppsQuery = useQuery({
    queryKey: queryKeys.agentBoard.publishedApps(projectId),
    queryFn: () => fetchProjectPublishedApps(projectId),
    enabled: projectHome && !!projectId,
  })
  const boardTasks = useMemo(() => boardTasksQuery.data ?? [], [boardTasksQuery.data])
  // 只统计「本对话直接派生」且正在跑的智能体任务，不含项目内其它对话的任务。
  // 进度条文案是「你这轮对话派出去的任务」，所以按会话过滤
  const runningAgentTaskCount = boardTasks.filter(
    (task) =>
      task.assignee_type === "agent" &&
      task.status === "running" &&
      task.origin_session_id != null &&
      task.origin_session_id === activeSessionId,
  ).length
  // 切分支的安全门禁和「轮次结束刷新版本记录」要的是「这个项目里还有没有智能体
  // 在写文件」，跟当前看的是哪个会话无关：别的对话派出去的任务写的是同一个工作区。
  const runningProjectAgentTaskCount = boardTasks.filter(
    (task) => task.assignee_type === "agent" && task.status === "running",
  ).length
  const taskBySessionId = useMemo(
    () =>
      Object.fromEntries(
        boardTasks
          .filter((item): item is BoardTask & { session_id: string } => Boolean(item.session_id))
          .map((item) => [item.session_id, item]),
      ),
    [boardTasks],
  )

  const {
    sessionsQuery,
    sidebarSessions,
    sessions,
    conversationSessions,
    getSessionTitle,
    creatingConversation,
    createConversation,
    removeSession,
    renameSession,
  } = useProjectSessions({
    projectId,
    project,
    urlSessionId,
    activeSessionId,
    setActiveSessionId,
    taskBySessionId,
  })
  // 项目首页与任务/成员/我的待办等项目级视图都不默认选中任何对话（避免选到
  // 别人的会话显示奇怪）；只有真正的对话视图才在无指定会话时回落到第一个。
  const activeSession =
    projectHome || projectView !== null
      ? null
      : (sessions.find((s) => s.session_id === activeSessionId) ?? sessions[0] ?? null)

  const {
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
  } = useWorkspacePanels({
    workspaceInitialTab,
    activeSessionId: activeSession?.session_id ?? null,
  })
  // 右侧面板（对话/成果）常驻挂载、用折叠代替条件卸载，这样宽度变化才有过渡可言——
  // 条件卸载的话面板整个从 React 树里消失/出现，没有中间态可以过渡（AppShell.tsx 右侧面板同一个修法）。
  const rightPanel = useCollapsiblePanel({
    panelId: "project-right-panel",
    open: effectiveShowRightPanel,
    onOpenChange: setShowRightPanel,
  })
  const savedLayout = useDefaultLayout({
    id: "agent-board-project-main-v3",
    storage: safeLayoutStorage,
    onlySaveAfterUserInteractions: true,
  })
  useRightPanelReveal(
    revealRightPanel,
    Boolean(activeSession) && !projectHome && projectView === null,
  )
  useEffect(() => {
    if (mobileOpeningSessionId && activeSession?.session_id === mobileOpeningSessionId) {
      setMobileOpeningSessionId(null)
    }
  }, [activeSession?.session_id, mobileOpeningSessionId])
  useEffect(() => {
    if (!activeSession) return
    setActiveSession(activeSession.session_id)
  }, [activeSession, setActiveSession])
  // The project list is authoritative immediately, while session detail is
  // fetched asynchronously. Sync its workspace before the composer can
  // handle a file drop, including when the detail request is transiently
  // unavailable.
  useLayoutEffect(() => {
    applyProjectSessionWorkspace(
      activeSession
        ? {
            ...activeSession,
            viewer_role:
              !activeSession.owner_user_id || activeSession.owner_user_id === currentUserId
                ? "owner"
                : "viewer",
          }
        : null,
      patchSession,
      (sessionId) => useSessionStore.getState().sessions.some((s) => s.id === sessionId),
      upsertSession,
    )
  }, [activeSession, currentUserId, patchSession, upsertSession])

  const factoryExtraTabs = useMemo<ExtraTab[]>(() => {
    const tabs: ExtraTab[] = []
    if (boardTasks.length > 0 || workspaceInitialTab === "board") {
      tabs.push({
        id: "board",
        label: "任务进度",
        render: () => (
          <AgentBoardPanel
            projectId={projectId}
            project={project}
            variant="compact"
            initialView={initialBoardView}
            currentSessionId={activeSessionId}
          />
        ),
      })
    }
    // 「指派给我」与「成员」已迁移到项目首页卡片（/p/:id/my-todos、/p/:id/members），
    // 不再作为右侧面板 tab。
    // 「文件变更」已并入「版本记录」：未提交的变更是图顶那个虚节点，
    // 提交说明、文件清单和 diff 都在同一套详情里，没有 .git 时给初始化入口。
    tabs.push({
      id: "git",
      label: "版本记录",
      render: () => (
        <GitHistoryPanel
          project={project}
          sessionId={activeSession?.session_id ?? null}
          runningWorkerCount={runningProjectAgentTaskCount}
          restoreSession={
            // 看板任务的后台会话是只读围观视图，不能作为恢复指令的目标
            activeSession && !isWorkerTaskSession(activeSession)
              ? { id: activeSession.session_id }
              : null
          }
        />
      ),
    })
    return tabs
  }, [
    activeSession,
    activeSessionId,
    boardTasks.length,
    initialBoardView,
    projectId,
    project,
    runningProjectAgentTaskCount,
    workspaceInitialTab,
  ])

  const taskProgressBanner = runningAgentTaskCount > 0 ? (
    <button
      type="button"
      onClick={openTaskBoard}
      className="inline-flex h-8 shrink-0 items-center gap-2 rounded-full border border-border bg-muted px-3 text-left text-xs font-medium text-foreground transition-colors hover:border-border hover:bg-muted"
    >
      <Loader2 size={14} className="shrink-0 animate-spin" />
      <span>{runningAgentTaskCount} 个开发任务进行中</span>
      <ChevronRight size={14} className="shrink-0" />
    </button>
  ) : null

  const factoryChatLayoutClassNames = factoryChatClassNames(isMobile)

  const leadingLayoutControls = isMobile ? (
    <button
      type="button"
      className={`${LAYOUT_BUTTON_CLASS} h-9 w-9`}
      onClick={() => {
        setShowRightPanel(false)
        setShowLeftPanel(true)
      }}
      title="展开左侧栏"
      aria-label="展开左侧栏"
    >
      <PanelLeft size={18} />
    </button>
  ) : null

  const layoutControls = isMobile ? (
    <div className="flex items-center gap-1">
      <button
        type="button"
        className={`${LAYOUT_BUTTON_CLASS} h-9 w-9`}
        onClick={() => setRightPanelOpen(true)}
        title="展开项目内容"
        aria-label="展开项目内容"
      >
        <Files size={16} />
      </button>
    </div>
  ) : isCompactScreen ? null : (
    <div className="flex items-center">
      <button
        type="button"
        className={`${LAYOUT_BUTTON_CLASS} h-8 w-8 hover:text-foreground`}
        onClick={() => setRightPanelOpen(!showRightPanel)}
        title={showRightPanel ? "隐藏侧边面板" : "显示侧边面板"}
      >
        <PanelRight size={16} />
      </button>
    </div>
  )

  const rightPanelProps = {
    extraTabs: factoryExtraTabs,
    showAppDevBoard: false,
    sessionId: activeSession?.session_id ?? null,
    workspaceMode: true,
    workspaceInitialTab: workspaceTabRequest.tab,
    workspaceDefaultTab,
    workspaceTabActivationId: workspaceTabRequest.activationId,
    projectMessageContext: project,
    onManualTabChange: handleRightPanelTabChange,
  }

  const factorySidebar = (
    <FactoryWorkspaceSidebar
      currentProject={project}
      currentSessions={sidebarSessions}
      currentSessionsLoading={sessionsQuery.isPending}
      activeSessionId={activeSession?.session_id ?? null}
      collapsed={isMobile ? false : !showLeftPanel}
      creatingConversation={creatingConversation}
      onToggle={() => setShowLeftPanel((value) => !value)}
      onCreateConversation={async (targetProjectId) => {
        await createConversation(String(targetProjectId))
        if (isMobile) setShowLeftPanel(false)
      }}
      onSelectDraft={(draftSessionId) => {
        if (!isMobile) {
          navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${draftSessionId}`)
          return
        }
        startMobileFactoryNavigation(
          () => {
            setShowLeftPanel(false)
            setMobileOpeningSessionId(draftSessionId)
          },
          () => navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${draftSessionId}`),
        )
      }}
      onSelectSession={(targetProjectId, sessionId) => {
        const openSession = () => {
          if (targetProjectId === Number(projectId)) {
            setActiveSessionId(sessionId, { focus: "start" })
          } else {
            navigate(`/p/${targetProjectId}/chat/${sessionId}?focus=start`)
          }
        }
        if (!isMobile) {
          openSession()
          return
        }
        startMobileFactoryNavigation(
          () => {
            setShowLeftPanel(false)
            setMobileOpeningSessionId(sessionId)
          },
          openSession,
        )
      }}
      onRenameSession={renameSession}
      onRemoveSession={(targetProjectId, sessionId) => {
        void removeSession(String(targetProjectId), sessionId)
      }}
    />
  )

  const updateTaskField = async (taskId: number, payload: Record<string, unknown>) => {
    await updateBoardTask(projectId, taskId, payload)
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTasks(projectId) })
  }

  return (
    <div className="relative flex h-full min-w-0 overflow-hidden">
      {isMobile && mobileOpeningSessionId ? <MobileFactoryNavigationLoading /> : null}
      {!isCompactScreen && !isMobile ? factorySidebar : null}

      {isMobile ? (
        <>
          <MobileFactoryPanelDrawer
            open={showLeftPanel}
            onOpenChange={setShowLeftPanel}
            side="left"
            title="软件工厂"
            showHeader={false}
          >
            {factorySidebar}
          </MobileFactoryPanelDrawer>
          {!projectHome && !projectView ? (
            <MobileFactoryPanelDrawer
              open={showRightPanel}
              onOpenChange={setShowRightPanel}
              side="right"
              title="项目内容"
            >
              <RightPanel {...rightPanelProps} compactLayout />
            </MobileFactoryPanelDrawer>
          ) : null}
        </>
      ) : null}

      {projectHome ? (
        <ProjectOverview
          project={project}
          currentUserId={currentUserId}
          sessions={conversationSessions}
          sessionsLoading={sessionsQuery.isLoading}
          sessionsError={sessionsQuery.isError}
          tasks={boardTasks}
          tasksLoading={boardTasksQuery.isLoading}
          tasksError={boardTasksQuery.isError}
          publishedApps={publishedAppsQuery.data ?? []}
          publishedAppsLoading={publishedAppsQuery.isLoading}
          publishedAppsError={publishedAppsQuery.isError}
          gitStatus={gitStatus}
          gitStatusLoading={gitStatusLoading}
          gitStatusError={gitStatusError}
          creatingConversation={creatingConversation}
          onCreateConversation={() => createConversation(projectId)}
          onOpenSidebar={() => setShowLeftPanel(true)}
        />
      ) : projectView === "members" ? (
        <main className="min-w-0 flex-1 overflow-y-auto bg-background">
          <div className="w-full max-w-[760px] px-4 py-6">
            <ProjectMembersPanel projectId={project.id} currentUserId={currentUserId} />
          </div>
        </main>
      ) : projectView === "my-todos" ? (
        <MyTodosView projectId={projectId} currentUserId={currentUserId} />
      ) : projectView === "tasks" ? (
        <ProjectTasksView
          projectId={projectId}
          currentUserId={currentUserId}
          subTab={tasksSubTab ?? "types"}
        />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {isCompactScreen && !isMobile ? (
          <CompactSessionBar
            sessions={sessions}
            activeSessionId={activeSession?.session_id ?? null}
            loading={sessionsQuery.isLoading}
            showingResults={compactShowingRightPanel}
            getSessionTitle={getSessionTitle}
            onSelectSession={(sessionId) => setActiveSessionId(sessionId, { focus: "start" })}
            onCreateConversation={() => void createConversation()}
            onToggleResults={() => setRightPanelOpen(!showRightPanel)}
          />
        ) : null}

        <ResizablePanelGroup
          orientation="horizontal"
          className="min-h-0 flex-1 overflow-hidden"
          defaultLayout={savedLayout.defaultLayout}
          onLayoutChanged={(layout, meta) => {
            savedLayout.onLayoutChanged(layout, meta)
            rightPanel.onLayoutChanged(layout, meta)
          }}
        >
          <ResizablePanel
            id="project-session-preview"
            defaultSize="42%"
            minSize={isCompactScreen ? "70%" : "30%"}
            style={{ overflow: "hidden" }}
          >
            {compactShowingRightPanel ? (
              <RightPanel {...rightPanelProps} />
            ) : activeSession ? (
              <SessionPreview
                session={activeSession}
                title={getSessionTitle(activeSession)}
                project={project}
                task={taskBySessionId[activeSession.session_id] ?? null}
                onOpenTask={setBoardDialogTaskId}
                onProjectNameChange={onProjectNameChange}
                taskProgressBanner={taskProgressBanner}
                onTaskTitleChange={(taskId, nextTitle) => updateTaskField(taskId, { title: nextTitle })}
                scrollToStartKey={focus === "start" ? `${activeSession.session_id}:start` : null}
                scrollToEntryKey={targetTurnId}
                initialDraft={initialChatDraft}
                initialDraftKey={initialChatDraftKey}
                onTaskDescriptionChange={(taskId, nextDescription) =>
                  updateTaskField(taskId, { description: nextDescription })
                }
                surface="embedded"
                leadingControls={leadingLayoutControls}
                layoutControls={layoutControls}
                chatClassNames={factoryChatLayoutClassNames}
              />
            ) : (
              <div className="relative grid h-full place-items-center border-r border-border text-sm text-muted-foreground">
                <div className="absolute left-3 top-3">{leadingLayoutControls}</div>
                <div className="absolute right-3 top-3">{layoutControls}</div>
                选择或创建一个对话
              </div>
            )}
          </ResizablePanel>

          <PanelSeparator
            disabled={!effectiveShowRightPanel}
            onDragging={setIsRightPanelResizing}
          />
          <ResizablePanel
            panelRef={rightPanel.panelRef}
            id="project-right-panel"
            data-motion-panel={isRightPanelResizing ? undefined : "true"}
            defaultSize="58%"
            minSize="42%"
            maxSize="72%"
            collapsedSize="0%"
            collapsible
            style={{ overflow: "hidden" }}
          >
            {effectiveShowRightPanel ? <RightPanel {...rightPanelProps} /> : null}
          </ResizablePanel>
        </ResizablePanelGroup>
        </div>
      )}
      {boardDialogTaskId != null ? (
        <AgentBoardPanel
          projectId={projectId}
          project={project}
          variant="compact"
          externalDialogTaskId={boardDialogTaskId}
          onExternalDialogClose={() => setBoardDialogTaskId(null)}
        />
      ) : null}
    </div>
  )
}
