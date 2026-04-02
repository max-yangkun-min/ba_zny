import {
  apiFetch,
  getSocket,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@agent/core"
import { useQuery } from "@tanstack/react-query"
import { useEffect } from "react"
import { useLocation } from "wouter"
import { useSkillCreatorStore } from "@/stores/skill-creator-store"
import {
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { FileTree } from "../components/workspace/FileTree"
import { SkillCreatorPanel } from "../components/layout/SkillCreatorPanel"
import { CenterPanel } from "../components/layout/CenterPanel"

export function SkillCreatorPage() {
  const [, setLocation] = useLocation()

  // Get parameters from URL query params
  const params = new URLSearchParams(window.location.search)
  const sessionId = params.get("session_id")
  const embedMode = params.get("embed") === "1"

  if (!sessionId) {
    return (
      <div className="flex h-screen items-center justify-center bg-[hsl(var(--background))]">
        <div className="text-center">
          <p className="text-lg font-medium mb-4">Missing session parameter</p>
          <button
            type="button"
            onClick={() => setLocation("/")}
            className="px-4 py-2 rounded bg-blue-500 text-white hover:bg-blue-600"
          >
            Back to home
          </button>
        </div>
      </div>
    )
  }

  // Get skill info from session
  const { data: skillInfo } = useQuery({
    queryKey: ["sessions", sessionId, "skill-info"],
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-info`)
      return response as { name?: string; description?: string } | null
    },
  })

  const skillName = skillInfo?.name || "SKILL"

  // Initialize session when page loads
  useEffect(() => {
    const store = useSessionStore.getState()
    store.setMode(sessionId, "executing")
    store.setActiveSession(sessionId)
  }, [sessionId])

  // Send initial message if this is a new skill creation and no history messages
  useEffect(() => {
    const getSkillInfo = useSkillCreatorStore.getState().getSkillInfo
    const clearSkillInfo = useSkillCreatorStore.getState().clearSkillInfo
    const skillInfo = getSkillInfo(sessionId)

    if (skillInfo) {
      // Check if there are any messages in the current session
      const messages = useChatStore.getState().messages[sessionId] ?? []

      if (messages.length === 0) {
        const message = `用户想要创建 ${skillInfo.name} SKILL。当前已经初始化了目录skill_data。查看文件内容并引导用户继续编辑`
        getSocket().send(sessionId, message, "executing")
      }

      clearSkillInfo(sessionId)
    }
  }, [sessionId])

  const rightPanelCollapsed = useUiStore((s) => s.rightPanelCollapsed)

  // In embed mode, only show center panel
  if (embedMode) {
    return (
      <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
        <SkillCreatorHeader
          sessionId={sessionId}
          skillName={skillName}
        />
        <div className="min-h-0 flex-1">
          <CenterPanel />
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      <div className="min-h-0 flex-1">
        <SkillCreatorHeader
          sessionId={sessionId}
          skillName={skillName}
        />
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={18} minSize={16} collapsedSize={0} collapsible>
            <SkillCreatorLeftPanel sessionId={sessionId} />
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
          {!rightPanelCollapsed && (
            <>
              <Panel defaultSize={42} minSize={24} collapsible>
                <SkillCreatorPanel />
              </Panel>
              <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
            </>
          )}
          <Panel defaultSize={24} minSize={28}>
            <CenterPanel />
          </Panel>
        </PanelGroup>
      </div>
    </div>
  )
}

function SkillCreatorHeader({
  sessionId,
  skillName,
}: {
  sessionId: string
  skillName: string
}) {
  return (
    <header className="border-b border-[hsl(var(--border))] px-6 py-4">
      <div className="flex items-center justify-between">
        <div className="flex flex-col gap-0.5">
          <h1 className="text-sm font-semibold">编辑 {skillName}</h1>
          <p className="text-xs text-[hsl(var(--muted-foreground))]">
            会话ID: {sessionId}
          </p>
        </div>
      </div>
    </header>
  )
}

function SkillCreatorLeftPanel({
  sessionId,
}: {
  sessionId: string
}) {
  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      {/* 工作区 */}
      <div className="border-b px-3 py-3">
        <div className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          工作区
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <FileTree sessionId={sessionId} enableEditor />
      </div>
    </div>
  )
}
