import {
  apiFetch,
  getSocket,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@agent/core"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useState } from "react"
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
import {
  ChevronDown,
  ChevronRight,
  Database,
  Settings,
  Bot,
  Wrench,
  BookOpen,
  Plus,
} from "lucide-react"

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
  const [expandedResources, setExpandedResources] = useState<Set<string>>(new Set())

  const toggleResource = (type: string) => {
    setExpandedResources((prev) => {
      const next = new Set(prev)
      if (next.has(type)) {
        next.delete(type)
      } else {
        next.add(type)
      }
      return next
    })
  }

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      {/* 工作区 */}
      <div className="border-b px-3 py-3">
        <div className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          工作区
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="px-3 py-3">
          <FileTree sessionId={sessionId} enableEditor />
        </div>

        {/* Resources Section */}
        <div className="border-t border-[hsl(var(--border))]">
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
              可用资源
            </span>
            <button
              type="button"
              className="p-1 rounded hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
              title="添加资源"
            >
              <Plus size={14} />
            </button>
          </div>

          <div className="px-2 pb-4">
            <ResourceCategory
              icon={<Database size={14} />}
              label="数据库"
              count={2}
              expanded={expandedResources.has("database")}
              onToggle={() => toggleResource("database")}
              items={["MySQL", "PostgreSQL"]}
              color="text-blue-400"
            />
            <ResourceCategory
              icon={<BookOpen size={14} />}
              label="知识库"
              count={1}
              expanded={expandedResources.has("knowledge")}
              onToggle={() => toggleResource("knowledge")}
              items={["RAG 知识检索"]}
              color="text-green-400"
            />
            <ResourceCategory
              icon={<Wrench size={14} />}
              label="工具"
              count={2}
              expanded={expandedResources.has("tools")}
              onToggle={() => toggleResource("tools")}
              items={["飞书认证工具集", "飞书邮箱工具集"]}
              color="text-orange-400"
            />
            <ResourceCategory
              icon={<Bot size={14} />}
              label="智能体"
              count={1}
              expanded={expandedResources.has("agent")}
              onToggle={() => toggleResource("agent")}
              items={["Dify 助手"]}
              color="text-purple-400"
            />
            <ResourceCategory
              icon={<Settings size={14} />}
              label="环境变量"
              count={3}
              expanded={expandedResources.has("env")}
              onToggle={() => toggleResource("env")}
              items={["API_KEY", "DATABASE_URL", "SECRET_KEY"]}
              color="text-gray-400"
            />
          </div>
        </div>
      </div>
    </div>
  )
}

function ResourceCategory({
  icon,
  label,
  count,
  expanded,
  onToggle,
  items,
  color,
}: {
  icon: React.ReactNode
  label: string
  count: number
  expanded: boolean
  onToggle: () => void
  items: string[]
  color: string
}) {
  return (
    <div className="mb-1">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-2 py-1.5 rounded hover:bg-[hsl(var(--accent))] text-left transition-colors"
      >
        {expanded ? (
          <ChevronDown size={14} className="text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))]" />
        )}
        <span className={color}>{icon}</span>
        <span className="text-sm text-[hsl(var(--foreground))]">{label}</span>
        <span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">{count}</span>
      </button>
      {expanded && (
        <div className="ml-6 space-y-0.5">
          {items.map((item) => (
            <div
              key={item}
              className="flex items-center gap-2 px-2 py-1 text-sm text-[hsl(var(--muted-foreground))]"
            >
              <span className={`w-1.5 h-1.5 rounded-full ${color.replace("text-", "bg-")}`} />
              {item}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
