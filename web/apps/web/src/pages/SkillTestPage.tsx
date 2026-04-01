import {
  ChatView,
  apiFetch,
  sessionsApi,
  useSessionStore,
  useUiStore,
} from "@agent/core"
import { useQuery } from "@tanstack/react-query"
import { Info } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { FileTree } from "../components/workspace/FileTree"
import { RightPanel } from "../components/layout/RightPanel"
import {CenterPanel} from "../components/layout/CenterPanel"

export function SkillTestPage() {
  const [, setLocation] = useLocation()
  const [isCreatingSession, setIsCreatingSession] = useState(false)

  // Get parameters from URL query params
  const params = new URLSearchParams(window.location.search)
  const testSessionId = params.get("test_session_id")
  const sessionIdFromUrl = params.get("session_id")

  if (!testSessionId) {
    return (
      <div className="flex h-screen items-center justify-center bg-[hsl(var(--background))]">
        <div className="text-center">
          <p className="text-lg font-medium mb-4">Missing test session parameter</p>
          <button
            onClick={() => setLocation("/")}
            className="px-4 py-2 rounded bg-blue-500 text-white hover:bg-blue-600"
          >
            Back to home
          </button>
        </div>
      </div>
    )
  }

  const sourceSessionId = testSessionId
  const [actualTestSessionId, setActualTestSessionId] = useState<string | null>(sessionIdFromUrl)
  const initializingRef = useRef(false)

  // Get skill info from source session
  const { data: skillInfo } = useQuery({
    queryKey: ["sessions", sourceSessionId, "skill-info"],
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sourceSessionId)}/skill-info`)
      return response as { name?: string; description?: string } | null
    },
  })

  const skillName = skillInfo?.name || "SKILL"

  // Auto-create session if not already created
  useEffect(() => {
    if (!actualTestSessionId && !initializingRef.current) {
      initializingRef.current = true
      const initializeSession = async () => {
        try {
          setIsCreatingSession(true)
          const response = await sessionsApi.createSession(`SKILL Test for ${sourceSessionId}`)
          const newTestSessionId = response.session_id

          // Initialize the test session with skill_data from the source session
          await apiFetch(`/api/sessions/${encodeURIComponent(newTestSessionId)}/init-skill-test`, {
            method: "POST",
            body: JSON.stringify({ source_session_id: sourceSessionId }),
          })

          // Set mode to executing for skill test
          const store = useSessionStore.getState()
          store.setMode(newTestSessionId, "executing")
          // Set as active session for preview functionality
          store.setActiveSession(newTestSessionId)

          setActualTestSessionId(newTestSessionId)
          // Redirect URL to include session_id parameter
          setLocation(`/skill_test/?test_session_id=${encodeURIComponent(sourceSessionId)}&session_id=${encodeURIComponent(newTestSessionId)}`)
        } catch (error) {
          console.error("Failed to create test session:", error)
          setIsCreatingSession(false)
          initializingRef.current = false
        }
      }
      initializeSession()
    }
  }, [sourceSessionId, actualTestSessionId, setLocation])

  const rightPanelCollapsed = useUiStore((s) => s.rightPanelCollapsed)
  const artifacts = useUiStore((s) => s.artifacts)
  const activeIndex = useUiStore((s) => s.activeArtifactIndex)

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      <div className="min-h-0 flex-1">
        <SkillTestHeader
          sourceSessionId={sourceSessionId}
          testSessionId={actualTestSessionId || sourceSessionId}
          skillName={skillName}
          isWaiting={!actualTestSessionId}
        />
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={20} minSize={16} collapsedSize={0} collapsible>
            <SkillTestLeftPanel testSessionId={actualTestSessionId} sourceSessionId={sourceSessionId} />
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
         <Panel defaultSize={42} minSize={28}>
            <CenterPanel />
          </Panel>
          {!rightPanelCollapsed && (
            <>
              <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
              <Panel defaultSize={42} minSize={24} collapsible>
                <RightPanel />
              </Panel>
            </>
          )}
        </PanelGroup>
      </div>
    </div>
  )
}

function SkillTestHeader({
  sourceSessionId,
  testSessionId,
  skillName,
  isWaiting,
}: {
  sourceSessionId: string
  testSessionId: string
  skillName: string
  isWaiting?: boolean
}) {
  return (
    <header className="border-b border-[hsl(var(--border))] px-6 py-4">
      <div className="flex items-center gap-3">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <Info size={16} className="text-[hsl(var(--muted-foreground))]" />
        </div>
        <div className="flex flex-col gap-0.5">
          <h1 className="text-sm font-semibold">测试 {skillName}</h1>
          <p className="text-xs text-[hsl(var(--muted-foreground))]">
            {isWaiting ? `测试 ${sourceSessionId}编写的SKILL` : ` 测试${sourceSessionId}编写的SKILL 。 测试会话ID: ${testSessionId}`}
          </p>
        </div>
      </div>
    </header>
  )
}

function SkillTestLeftPanel({
  testSessionId,
  sourceSessionId,
}: {
  testSessionId: string | null
  sourceSessionId: string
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
        {testSessionId ? (
          <FileTree sessionId={testSessionId} />
        ) : (
          <p className="text-xs text-[hsl(var(--muted-foreground))]">等待测试会话创建...</p>
        )}
      </div>

      {/* SKILL 区 */}
      <div className="border-t border-b px-3 py-3">
        <div className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          SKILL定义
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <FileTree sessionId={sourceSessionId} checkActiveSession={false} />
      </div>
    </div>
  )
}

