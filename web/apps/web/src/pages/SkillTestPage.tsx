import {
  apiFetch,
  skillDisplayName,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { Share2 } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
} from "react-resizable-panels"
import { ResizeHandle } from "@/components/layout/ResizeHandle"
import { FileTree } from "../components/workspace/FileTree"
import { RightPanel } from "../components/layout/RightPanel"
import { CenterPanel } from "../components/layout/CenterPanel"
import { queryKeys } from "@/lib/query-keys"

export function SkillTestPage() {
  const [, setLocation] = useLocation()

  // Get parameters from URL query params
  const params = new URLSearchParams(window.location.search)
  const sourceSessionId = params.get("source_session_id")
  const testSessionId = params.get("session_id")
  const embedMode = params.get("embed") === "1"

  if (!sourceSessionId || !testSessionId) {
    return (
      <div className="flex h-screen items-center justify-center bg-[hsl(var(--background))]">
        <div className="text-center">
          <p className="text-lg font-medium mb-4">缺少技能测试会话参数</p>
          <button
            type="button"
            onClick={() => setLocation("/chat")}
            className="rounded px-4 py-2 bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))]"
          >
            返回首页
          </button>
        </div>
      </div>
    )
  }

  // Get skill info from source session
  const { data: skillInfo } = useQuery({
    queryKey: queryKeys.sessions.skillInfo(sourceSessionId),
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

  useEffect(() => {
    const store = useSessionStore.getState()
    store.setMode(testSessionId, "executing")
    store.setActiveSession(testSessionId)
  }, [testSessionId])

  const rightPanelCollapsed = useUiStore((s) => s.rightPanelCollapsed)
  const setRightPanelCollapsed = useUiStore((s) => s.setRightPanelCollapsed)
  const rightPanelRef = useRef<ImperativePanelHandle | null>(null)
  const [isRightPanelResizing, setIsRightPanelResizing] = useState(false)
  // 面板常驻挂载，用折叠代替条件卸载才有过渡可言——跟 AppShell.tsx 右侧面板同一个修法。
  useLayoutEffect(() => {
    const panel = rightPanelRef.current
    if (!panel) return
    if (rightPanelCollapsed) {
      panel.collapse()
    } else {
      panel.expand()
    }
  }, [rightPanelCollapsed])

  const handleShare = () => {
    const fullUrl = `${window.location.origin}/skill_test/?source_session_id=${encodeURIComponent(sourceSessionId)}&session_id=${encodeURIComponent(testSessionId)}`
    window.open(fullUrl, "_blank")
  }

  const handleReset = async () => {
    try {
      await apiFetch(
        `/api/sessions/${encodeURIComponent(testSessionId)}/reset-skill-test`,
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
          testSessionId={testSessionId}
          skillName={skillName}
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
          testSessionId={testSessionId}
          skillName={skillName}
          onReset={handleReset}
        />
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={20} minSize={16} collapsedSize={0} collapsible>
            <SkillTestLeftPanel testSessionId={testSessionId} sourceSessionId={sourceSessionId} />
          </Panel>
          <ResizeHandle />
          <Panel defaultSize={55} minSize={28}>
            <CenterPanel chatInputLabel="技能测试对话输入框" />
          </Panel>
          <ResizeHandle
            disabled={rightPanelCollapsed}
            tabIndex={rightPanelCollapsed ? -1 : 0}
            onDragging={setIsRightPanelResizing}
          />
          <Panel
            ref={rightPanelRef}
            className={isRightPanelResizing ? undefined : "motion-panel"}
            defaultSize={25}
            minSize={24}
            collapsedSize={0}
            collapsible
            onCollapse={() => setRightPanelCollapsed(true)}
            onExpand={() => setRightPanelCollapsed(false)}
          >
            {rightPanelCollapsed ? null : <RightPanel />}
          </Panel>
        </PanelGroup>
      </div>
    </div>
  )
}

function SkillTestHeader({
  sourceSessionId,
  testSessionId,
  skillName,
  embedMode,
  onShare,
  onReset,
}: {
  sourceSessionId: string
  testSessionId: string
  skillName: string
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
            测试 {sourceSessionId} 编写的 SKILL · 测试会话 {testSessionId}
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
  testSessionId: string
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
        <FileTree sessionId={testSessionId} />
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
