import { useAgentAppearance } from "@/agent/api/public-config"
import {
  patchSessionCaches,
  sendSessionMessage,
  sessionsApi,
  type SessionInfo,
  upsertKnownSession,
  useSessionDetail,
  useSessionStore,
} from "@/agent"
import { FactoryWorkspaceSidebar } from "@/components/agent-board/FactoryWorkspaceSidebar"
import { CenterPanel } from "@/components/layout/CenterPanel"
import { factoryChatClassNames } from "@/components/layout/factory-chat-layout"
import { RightPanel } from "@/components/layout/RightPanel"
import { SessionSettingsMenu } from "@/components/session/SessionSettingsMenu"
import { SessionTrajectorySwitcher } from "@/components/session/SessionTrajectorySwitcher"
import { useRightPanelReveal } from "@/components/layout/use-right-panel-reveal"
import { MobileFactoryPanelDrawer } from "@/components/mobile/factory/MobileFactoryPanelDrawer"
import {
  MobileFactoryNavigationLoading,
  startMobileFactoryNavigation,
} from "@/components/mobile/factory/MobileFactoryNavigationLoading"
import { useMediaQuery } from "@/hooks/use-media-query"
import { createProjectConversation, deleteProjectSession } from "@/lib/project-conversation"
import { Files, PanelLeft, PanelRight } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useState } from "react"
import { ResizablePanel, ResizablePanelGroup } from "@blade-hq/ui/composites/resizable"
import { PanelSeparator, useCollapsiblePanel } from "@/components/layout/ResizeHandle"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { queryKeys } from "@/lib/query-keys"

const APP_DEV_SOLUTION_ID = "app-dev"

interface AppDevDraftLayoutProps {
  session: SessionInfo
  sessionId: string
}

export function AppDevDraftLayout({ session, sessionId }: AppDevDraftLayoutProps) {
  const { softwareFactoryTitle } = useAgentAppearance()
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const settingsSession = useSessionDetail(sessionId)
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const isCompactScreen = useMediaQuery("(max-width: 900px)")
  const [showLeftPanel, setShowLeftPanel] = useState(true)
  const [showRightPanel, setShowRightPanel] = useState(false)
  const [isRightPanelResizing, setIsRightPanelResizing] = useState(false)
  const [mobileSessionLoading, setMobileSessionLoading] = useState(false)
  const revealRightPanel = useCallback(() => setShowRightPanel(true), [])

  useRightPanelReveal(revealRightPanel)

  const rightPanel = useCollapsiblePanel({
    panelId: "factory-draft-results",
    open: showRightPanel,
    onOpenChange: setShowRightPanel,
  })

  useEffect(() => {
    upsertKnownSession(session)
    if (activeSessionId !== sessionId) setActiveSession(sessionId)
    setMobileSessionLoading(false)
  }, [activeSessionId, session, sessionId, setActiveSession])

  useEffect(() => {
    if (isCompactScreen || isMobile) {
      setShowLeftPanel(false)
      setShowRightPanel(false)
    }
  }, [isCompactScreen, isMobile])

  const saveAsProject = () => {
    void sendSessionMessage(
      sessionId,
      "请把当前成果保存为一个长期维护的项目。请先读取 project-management Skill，并严格按照 Skill 的流程执行。",
      "executing",
    )
  }

  if (activeSessionId !== sessionId) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
        <p>加载{softwareFactoryTitle}草稿中...</p>
      </div>
    )
  }

  const factorySidebar = (
    <FactoryWorkspaceSidebar
      currentProject={null}
      currentSessions={[]}
      activeSessionId={sessionId}
      collapsed={isMobile ? false : !showLeftPanel}
      creatingConversation={false}
      onToggle={() => setShowLeftPanel((visible) => !visible)}
      onCreateConversation={async (targetProjectId) => {
        const targetSessionId = await createProjectConversation(targetProjectId, "")
        if (isMobile) setShowLeftPanel(false)
        navigate(`/p/${targetProjectId}/chat/${targetSessionId}?focus=start`)
      }}
      onSelectDraft={(targetSessionId) => {
        if (!isMobile || targetSessionId === sessionId) {
          if (isMobile) setShowLeftPanel(false)
          if (targetSessionId !== sessionId) {
            navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${targetSessionId}`)
          }
          return
        }
        startMobileFactoryNavigation(
          () => {
            setShowLeftPanel(false)
            setMobileSessionLoading(true)
          },
          () => navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${targetSessionId}`),
        )
      }}
      onSelectSession={(projectId, targetSessionId) => {
        if (!isMobile) {
          navigate(`/p/${projectId}/chat/${targetSessionId}?focus=start`)
          return
        }
        startMobileFactoryNavigation(
          () => {
            setShowLeftPanel(false)
            setMobileSessionLoading(true)
          },
          () => navigate(`/p/${projectId}/chat/${targetSessionId}?focus=start`),
        )
      }}
      onRenameSession={async (_projectId, targetSessionId, title) => {
        const updated = await sessionsApi.updateSession(targetSessionId, { intent: title })
        patchSessionCaches(targetSessionId, {
          intent: updated.intent,
          updated_at: updated.updated_at,
        })
      }}
      onRemoveSession={(targetProjectId, targetSessionId) => {
        void deleteProjectSession(targetProjectId, targetSessionId)
          .then(() =>
            queryClient.invalidateQueries({
              queryKey: queryKeys.agentBoard.projectSessions(targetProjectId),
            }),
          )
          .catch((error) => {
            toast.error(error instanceof Error ? error.message : "删除对话失败")
          })
      }}
    />
  )

  return (
    <div
      className="relative flex h-screen min-w-0 overflow-hidden bg-background"
    >
      {isMobile && mobileSessionLoading ? <MobileFactoryNavigationLoading /> : null}
      {!isCompactScreen && !isMobile ? factorySidebar : null}

      {isMobile ? (
        <>
          <MobileFactoryPanelDrawer
            open={showLeftPanel}
            onOpenChange={setShowLeftPanel}
            side="left"
            title={softwareFactoryTitle}
            showHeader={false}
          >
            {factorySidebar}
          </MobileFactoryPanelDrawer>
          <MobileFactoryPanelDrawer
            open={showRightPanel}
            onOpenChange={setShowRightPanel}
            side="right"
            title="项目内容"
          >
            <RightPanel
              sessionId={sessionId}
              showAppDevBoard={false}
              compactLayout
              workspaceMode
            />
          </MobileFactoryPanelDrawer>
        </>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header
          className={`flex shrink-0 items-center border-b border-border bg-card ${
            isMobile ? "h-12 gap-1.5 px-2" : "h-14 gap-3 px-4"
          }`}
        >
          {isMobile ? (
            <button
              type="button"
              onClick={() => {
                setShowRightPanel(false)
                setShowLeftPanel(true)
              }}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-foreground/92 hover:bg-muted"
              title="展开项目侧栏"
              aria-label="展开项目侧栏"
            >
              <PanelLeft size={18} />
            </button>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className={`flex min-w-0 items-center ${isMobile ? "gap-1" : "gap-2"}`}>
              <span
                className={`shrink-0 rounded-[6px] bg-muted font-semibold text-muted-foreground ${
                  isMobile ? "px-1.5 py-px text-[9px]" : "px-2 py-0.5 text-[11px]"
                }`}
              >
                草稿
              </span>
              <h1 className={`min-w-0 truncate font-semibold ${isMobile ? "text-xs" : "text-sm"}`}>
                {session.intent?.trim() || "未命名"}
              </h1>
            </div>
            <p
              className={`mt-0.5 flex min-w-0 items-center text-muted-foreground ${
                isMobile ? "gap-1 text-[9px]" : "gap-2 text-[11px]"
              }`}
            >
              <span className="truncate">尚未保存为长期项目</span>
              <button
                type="button"
                onClick={saveAsProject}
                className="font-semibold text-foreground underline underline-offset-2 transition-colors duration-[120ms] ease-out hover:text-muted-foreground"
              >
                现在保存
              </button>
            </p>
          </div>
          <SessionTrajectorySwitcher sessionId={sessionId} />
          {settingsSession && settingsSession.viewer_role !== "viewer" ? (
            <SessionSettingsMenu session={settingsSession} side="bottom" />
          ) : null}
          <button
            type="button"
            onClick={() => setShowRightPanel((visible) => !visible)}
            className="grid h-8 w-8 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            title={showRightPanel ? "隐藏成果面板" : "显示成果面板"}
          >
            {isMobile ? <Files size={16} /> : <PanelRight size={16} />}
          </button>
        </header>

        <ResizablePanelGroup
          orientation="horizontal"
          className="min-h-0 flex-1 overflow-hidden"
          onLayoutChanged={rightPanel.onLayoutChanged}
        >
          <ResizablePanel
            id="factory-draft-chat"
            defaultSize="45%"
            minSize={isMobile ? "100%" : "35%"}
            style={{ overflow: "hidden" }}
          >
            <div className="h-full min-h-0">
              <CenterPanel
                sessionId={sessionId}
                chatClassNames={factoryChatClassNames(isMobile)}
              />
            </div>
          </ResizablePanel>
          {!isMobile ? (
            <>
              <PanelSeparator
                disabled={!showRightPanel}
                onDragging={setIsRightPanelResizing}
              />
              <ResizablePanel
                panelRef={rightPanel.panelRef}
                id="factory-draft-results"
                data-motion-panel={isRightPanelResizing ? undefined : "true"}
                defaultSize="55%"
                minSize="38%"
                collapsedSize="0%"
                collapsible
                style={{ overflow: "hidden" }}
              >
                {showRightPanel ? (
                  <RightPanel
                    sessionId={sessionId}
                    showAppDevBoard={false}
                    workspaceMode
                  />
                ) : null}
              </ResizablePanel>
            </>
          ) : null}
        </ResizablePanelGroup>
      </div>
    </div>
  )
}
