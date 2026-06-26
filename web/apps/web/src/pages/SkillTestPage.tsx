import {
  apiFetch,
  sessionsApi,
  skillDisplayName,
  useSessionStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { Share2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { FileTree } from "../components/workspace/FileTree"
import { RightPanel } from "../components/layout/RightPanel"
import { CenterPanel } from "../components/layout/CenterPanel"

export function SkillTestPage() {
  const [, setLocation] = useLocation()

  // Get parameters from URL query params
  const params = new URLSearchParams(window.location.search)
  const testSessionId = params.get("test_session_id")
  const sessionIdFromUrl = params.get("session_id")
  const embedMode = params.get("embed") === "1"

  if (!testSessionId) {
    return (
      <div className="flex h-screen items-center justify-center bg-[hsl(var(--background))]">
        <div className="text-center">
          <p className="text-lg font-medium mb-4">Missing test session parameter</p>
          <button
            type="button"
            onClick={() => setLocation("/chat")}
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
      return response as { skill_id?: string; display_name?: string; description?: string } | null
    },
  })

  const skillName =
    skillDisplayName({
      skill_id: skillInfo?.skill_id,
      display_name: skillInfo?.display_name,
    }) || "SKILL"

  // Auto-create session if not already created
  useEffect(() => {
    if (!actualTestSessionId && !initializingRef.current) {
      initializingRef.current = true
      const initializeSession = async () => {
        try {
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
          initializingRef.current = false
        }
      }
      initializeSession()
    }
  }, [sourceSessionId, actualTestSessionId, setLocation])

  // Initialize session when session_id is provided in URL
  useEffect(() => {
    if (actualTestSessionId && sessionIdFromUrl) {
      const store = useSessionStore.getState()
      store.setMode(actualTestSessionId, "executing")
      store.setActiveSession(actualTestSessionId)
    }
  }, [actualTestSessionId, sessionIdFromUrl])

  const rightPanelCollapsed = useUiStore((s) => s.rightPanelCollapsed)

  const handleShare = () => {
    const fullUrl = `${window.location.origin}/skill_test/?test_session_id=${encodeURIComponent(sourceSessionId)}&session_id=${encodeURIComponent(sessionIdFromUrl || actualTestSessionId || sourceSessionId)}`
    window.open(fullUrl, "_blank")
  }

  const handleReset = async () => {
    if (!actualTestSessionId) return

    try {
      await apiFetch(
        `/api/sessions/${encodeURIComponent(actualTestSessionId)}/reset-skill-test`,
        {
          method: "POST",
          body: JSON.stringify({ source_session_id: sourceSessionId }),
        }
      )
      // Refresh the page to reload the test session
      window.location.reload()
    } catch (error) {
      console.error("Failed to reset test session:", error)
      alert("Failed to reset test session")
    }
  }

  // In embed mode, only show center panel
  if (embedMode) {
    return (
      <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
        <SkillTestHeader
          sourceSessionId={sourceSessionId}
          testSessionId={actualTestSessionId || sourceSessionId}
          skillName={skillName}
          isWaiting={!actualTestSessionId}
          embedMode={true}
          onShare={handleShare}
          onReset={handleReset}
        />
        <div className="min-h-0 flex-1">
          <CenterPanel chatInputLabel="技能测试对话输入框" />
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      <div className="min-h-0 flex-1">
        <SkillTestHeader
          sourceSessionId={sourceSessionId}
          testSessionId={actualTestSessionId || sourceSessionId}
          skillName={skillName}
          isWaiting={!actualTestSessionId}
          onReset={handleReset}
        />
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={20} minSize={16} collapsedSize={0} collapsible>
            <SkillTestLeftPanel testSessionId={actualTestSessionId} sourceSessionId={sourceSessionId} />
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
          <Panel defaultSize={55} minSize={28}>
            <CenterPanel chatInputLabel="技能测试对话输入框" />
          </Panel>
          {!rightPanelCollapsed && (
            <>
              <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
              <Panel defaultSize={25} minSize={24} collapsible>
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
  embedMode,
  onShare,
  onReset,
}: {
  sourceSessionId: string
  testSessionId: string
  skillName: string
  isWaiting?: boolean
  embedMode?: boolean
  onShare?: () => void
  onReset?: () => void
}) {
  return (
    <header className="border-b border-[hsl(var(--border))] px-6 py-4">
      <div className="flex items-center justify-between">
        <div className="flex flex-col gap-0.5">
          <h1 className="text-sm font-semibold">测试 {skillName}</h1>
          <p className="text-xs text-[hsl(var(--muted-foreground))]">
            {isWaiting ? `测试 ${sourceSessionId}编写的SKILL` : ` 测试${sourceSessionId}编写的SKILL 。 测试会话ID: ${testSessionId}`}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {onReset && (
            <button
              type="button"
              onClick={onReset}
              className="px-2 py-1 text-xs rounded text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] transition-colors"
              title="Reset test session"
            >
              重新测试
            </button>
          )}
          {embedMode && onShare && (
            <button
              type="button"
              onClick={onShare}
              className="flex items-center gap-1 px-2 py-1 text-xs rounded text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] transition-colors"
              title="Open in full window"
            >
              <Share2 size={14} />
              <span>打开</span>
            </button>
          )}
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
