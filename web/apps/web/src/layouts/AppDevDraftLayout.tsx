import { getSocket, sessionsApi, useSessionStore, type SessionInfo } from "@/agent"
import { FactoryWorkspaceSidebar } from "@/components/agent-board/FactoryWorkspaceSidebar"
import { CenterPanel } from "@/components/layout/CenterPanel"
import { RightPanel } from "@/components/layout/RightPanel"
import { useMediaQuery } from "@/hooks/use-media-query"
import { createProjectConversation, deleteProjectSession } from "@/lib/project-conversation"
import { PanelRight } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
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
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const upsertSession = useSessionStore((state) => state.upsertSession)
  const patchSession = useSessionStore((state) => state.patchSession)
  const isCompactScreen = useMediaQuery("(max-width: 900px)")
  const [showLeftPanel, setShowLeftPanel] = useState(true)
  const [showRightPanel, setShowRightPanel] = useState(false)

  useEffect(() => {
    upsertSession(session)
    if (activeSessionId !== sessionId) setActiveSession(sessionId)
  }, [activeSessionId, session, sessionId, setActiveSession, upsertSession])

  useEffect(() => {
    if (isCompactScreen) {
      setShowLeftPanel(false)
      setShowRightPanel(false)
    }
  }, [isCompactScreen])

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

  return (
    <div className="flex h-screen min-w-0 overflow-hidden bg-[hsl(var(--background))]">
      {!isCompactScreen ? (
        <FactoryWorkspaceSidebar
          currentProject={null}
          currentSessions={[]}
          activeSessionId={sessionId}
          collapsed={!showLeftPanel}
          creatingConversation={false}
          onToggle={() => setShowLeftPanel((visible) => !visible)}
          onCreateConversation={async (targetProjectId, workspaceMode) => {
            const targetSessionId = await createProjectConversation(
              targetProjectId,
              "",
              workspaceMode,
            )
            navigate(`/p/${targetProjectId}/chat/${targetSessionId}?focus=start`)
          }}
          onSelectDraft={(targetSessionId) =>
            navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${targetSessionId}`)
          }
          onSelectSession={(projectId, targetSessionId) =>
            navigate(`/p/${projectId}/chat/${targetSessionId}?focus=start`)
          }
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
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-[#2f6df6]/10 px-2 py-0.5 text-[11px] font-semibold text-[#2f6df6]">
                草稿
              </span>
              <h1 className="truncate text-sm font-semibold">
                {session.intent?.trim() || "未命名草稿"}
              </h1>
            </div>
            <p className="mt-0.5 flex items-center gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
              <span>尚未保存为长期项目</span>
              <button
                type="button"
                onClick={saveAsProject}
                className="font-semibold text-[#2f6df6] hover:underline"
              >
                现在保存
              </button>
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowRightPanel((visible) => !visible)}
            className="grid h-8 w-8 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            title={showRightPanel ? "隐藏成果面板" : "显示成果面板"}
          >
            <PanelRight size={16} />
          </button>
        </header>

        <PanelGroup direction="horizontal" className="min-h-0 flex-1 overflow-hidden">
          <Panel id="factory-draft-chat" order={1} defaultSize={showRightPanel ? 45 : 100} minSize={35}>
            <div className="h-full min-h-0 [&_.mx-auto.max-w-3xl]:max-w-6xl">
              <CenterPanel sessionId={sessionId} />
            </div>
          </Panel>
          {showRightPanel ? (
            <>
              <PanelResizeHandle className="w-px bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring))]" />
              <Panel id="factory-draft-results" order={2} defaultSize={55} minSize={38}>
                <RightPanel
                  sessionId={sessionId}
                  showAppDevBoard={false}
                  workspaceMode
                />
              </Panel>
            </>
          ) : null}
        </PanelGroup>
      </div>
    </div>
  )
}
