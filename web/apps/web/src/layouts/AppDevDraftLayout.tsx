import { getSocket, sessionsApi, useSessionStore, type SessionInfo } from "@/agent"
import { FactoryWorkspaceSidebar } from "@/components/agent-board/FactoryWorkspaceSidebar"
import { CenterPanel } from "@/components/layout/CenterPanel"
import { factoryChatClassNames } from "@/components/layout/factory-chat-layout"
import { RightPanel } from "@/components/layout/RightPanel"
import { SessionSettingsMenu } from "@/components/session/SessionSettingsMenu"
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
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { type ImperativePanelHandle, Panel, PanelGroup } from "react-resizable-panels"
import { ResizeHandle } from "@/components/layout/ResizeHandle"
import { toast } from "sonner"
import { useLocation } from "wouter"

const APP_DEV_SOLUTION_ID = "app-dev"

interface AppDevDraftLayoutProps {
  session: SessionInfo
  sessionId: string
}

export function AppDevDraftLayout({ session, sessionId }: AppDevDraftLayoutProps) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const settingsSession = useSessionStore((state) =>
    state.sessions.find((item) => item.id === sessionId),
  )
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const upsertSession = useSessionStore((state) => state.upsertSession)
  const patchSession = useSessionStore((state) => state.patchSession)
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const isCompactScreen = useMediaQuery("(max-width: 900px)")
  const [showLeftPanel, setShowLeftPanel] = useState(true)
  const [showRightPanel, setShowRightPanel] = useState(false)
  const rightPanelRef = useRef<ImperativePanelHandle | null>(null)
  const [isRightPanelResizing, setIsRightPanelResizing] = useState(false)
  const [mobileSessionLoading, setMobileSessionLoading] = useState(false)
  const revealRightPanel = useCallback(() => setShowRightPanel(true), [])

  useRightPanelReveal(revealRightPanel)

  // 面板常驻挂载，用折叠代替条件卸载才有过渡可言——跟 AppShell.tsx/
  // AgentBoardProjectPage.tsx 的右侧面板同一个修法。
  useLayoutEffect(() => {
    if (isMobile) return
    const panel = rightPanelRef.current
    if (!panel) return
    if (showRightPanel) {
      panel.expand()
    } else {
      panel.collapse()
    }
  }, [isMobile, showRightPanel])

  useEffect(() => {
    upsertSession(session)
    if (activeSessionId !== sessionId) setActiveSession(sessionId)
    setMobileSessionLoading(false)
  }, [activeSessionId, session, sessionId, setActiveSession, upsertSession])

  useEffect(() => {
    if (isCompactScreen || isMobile) {
      setShowLeftPanel(false)
      setShowRightPanel(false)
    }
  }, [isCompactScreen, isMobile])

  const saveAsProject = () => {
    // 保存成功与否由项目关联查询确认，这里只发起请求，不记成功事件。
    getSocket().send(
      sessionId,
      "请把当前成果保存为一个长期维护的软件工厂项目。请先读取 project-management Skill，并严格按照 Skill 的流程执行。",
      "executing",
    )
  }

  if (activeSessionId !== sessionId) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <p>加载软件工厂草稿中...</p>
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
        patchSession(targetSessionId, {
          intent: updated.intent,
          updated_at: updated.updated_at,
        })
      }}
      onRemoveSession={(targetProjectId, targetSessionId) => {
        void deleteProjectSession(targetProjectId, targetSessionId)
          .then(() =>
            queryClient.invalidateQueries({
              queryKey: ["agent-board", "sessions", String(targetProjectId)],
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
      className="relative flex h-screen min-w-0 overflow-hidden bg-[hsl(var(--background))]"
    >
      {isMobile && mobileSessionLoading ? <MobileFactoryNavigationLoading /> : null}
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
          className={`flex shrink-0 items-center border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] ${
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
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-[hsl(var(--foreground)/0.92)] hover:bg-[hsl(var(--muted))]"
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
              className={`mt-0.5 flex min-w-0 items-center text-[hsl(var(--muted-foreground))] ${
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
          {settingsSession && settingsSession.viewer_role !== "viewer" ? (
            <SessionSettingsMenu session={settingsSession} side="bottom" />
          ) : null}
          <button
            type="button"
            onClick={() => setShowRightPanel((visible) => !visible)}
            className="grid h-8 w-8 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            title={showRightPanel ? "隐藏成果面板" : "显示成果面板"}
          >
            {isMobile ? <Files size={16} /> : <PanelRight size={16} />}
          </button>
        </header>

        <PanelGroup direction="horizontal" className="min-h-0 flex-1 overflow-hidden">
          <Panel
            id="factory-draft-chat"
            order={1}
            defaultSize={45}
            minSize={isMobile ? 100 : 35}
          >
            <div className="h-full min-h-0">
              <CenterPanel
                sessionId={sessionId}
                chatClassNames={factoryChatClassNames(isMobile)}
                analyticsSurface="software_factory"
              />
            </div>
          </Panel>
          {!isMobile ? (
            <>
              <ResizeHandle
                disabled={!showRightPanel}
                tabIndex={showRightPanel ? 0 : -1}
                onDragging={setIsRightPanelResizing}
              />
              <Panel
                ref={rightPanelRef}
                id="factory-draft-results"
                order={2}
                className={isRightPanelResizing ? undefined : "motion-panel"}
                defaultSize={55}
                minSize={38}
                collapsedSize={0}
                collapsible
                onCollapse={() => setShowRightPanel(false)}
                onExpand={() => setShowRightPanel(true)}
              >
                {showRightPanel ? (
                  <RightPanel
                    sessionId={sessionId}
                    showAppDevBoard={false}
                    workspaceMode
                  />
                ) : null}
              </Panel>
            </>
          ) : null}
        </PanelGroup>
      </div>
    </div>
  )
}
