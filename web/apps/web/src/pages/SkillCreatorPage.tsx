import {
  apiFetch,
  getSocket,
  useAgents,
  useChatStore,
  useDataSources,
  useKnowledgeBases,
  useSessionStore,
  useToolProviders,
  useUiStore,
} from "@agent/core"
import { useQuery } from "@tanstack/react-query"
import { ChevronDown, ChevronRight, Search, Database, BookOpen, Wrench, Bot, Settings } from "lucide-react"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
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

type ResourceCategoryKey = "database" | "knowledge" | "tools" | "agent" | "env"

type ResourceCategoryConfig = {
  key: ResourceCategoryKey
  icon: ReactNode
  label: string
  colorClass: string
  items: string[]
}

type ResourceDragPayload = {
  name: string
  type: string
  category: string
  label?: string
}

export function SkillCreatorPage() {
  const [, setLocation] = useLocation()

  // Get parameters from URL query params
  const params = new URLSearchParams(window.location.search)
  const sessionId = params.get("session_id")
  const embedMode = params.get("embed") === "1"

  // Get skill info from session
  const { data: skillInfo } = useQuery({
    queryKey: ["sessions", sessionId, "skill-info"],
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId!)}/skill-info`)
      return response as { name?: string; description?: string } | null
    },
    enabled: !!sessionId,
  })

  const skillName = skillInfo?.name || "SKILL"

  // Track initialization to prevent StrictMode double-execution
  const initializedRef = useRef(false)

  // Initialize session and send seed message on mount
  useEffect(() => {
    if (!sessionId || initializedRef.current) return
    initializedRef.current = true

    const sessionStore = useSessionStore.getState()
    sessionStore.setMode(sessionId, "executing")
    sessionStore.setActiveSession(sessionId)

    const skillCreatorStore = useSkillCreatorStore.getState()
    const skillInfo = skillCreatorStore.getSkillInfo(sessionId)
    if (skillInfo) {
      const messages = useChatStore.getState().messages[sessionId] ?? []
      if (messages.length === 0) {
        const message = `用户想要创建 ${skillInfo.name} SKILL。当前已经初始化了目录skill_data。查看文件内容并引导用户继续编辑`
        getSocket().send(sessionId, message, "executing")
      }
      skillCreatorStore.clearSkillInfo(sessionId)
    }
  }, [sessionId])

  const rightPanelCollapsed = useUiStore((s) => s.rightPanelCollapsed)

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
      <SkillCreatorHeader
        sessionId={sessionId}
        skillName={skillName}
      />
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={18} minSize={16} collapsible>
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
  const [query, setQuery] = useState("")
  const [expandedResources, setExpandedResources] = useState<Set<ResourceCategoryKey>>(
    new Set(["database", "knowledge", "tools", "agent", "env"]),
  )

  const {
    data: toolProviders = [],
    loading: toolsLoading,
    error: toolsError,
  } = useToolProviders()
  const {
    data: dataSources = [],
    loading: dataSourcesLoading,
    error: dataSourcesError,
  } = useDataSources()
  const {
    data: knowledgeBases = [],
    loading: knowledgeLoading,
    error: knowledgeError,
  } = useKnowledgeBases()
  const {
    data: agents = [],
    loading: agentsLoading,
    error: agentsError,
  } = useAgents()

  const toggleResource = (type: ResourceCategoryKey) => {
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

  const envVariables = useMemo(() => [
    "API_KEY",
    "DATABASE_URL",
    "SECRET_KEY",
  ], [])

  const resourceCategories = useMemo<ResourceCategoryConfig[]>(() => {
    const filteredTools = toolProviders
      .map((tool) => tool.name)
      .sort((a, b) => a.localeCompare(b))
    const filteredDataSources = dataSources
      .map((source) => source.name)
      .sort((a, b) => a.localeCompare(b))
    const filteredKnowledge = knowledgeBases
      .map((knowledge) => knowledge.name)
      .sort((a, b) => a.localeCompare(b))
    const filteredAgents = agents
      .map((agent) => agent.name)
      .sort((a, b) => a.localeCompare(b))
    const filteredEnv = envVariables

    const matchQuery = query.trim().toLowerCase()
    const filterItems = (items: string[]) =>
      matchQuery.length === 0 ? items : items.filter((item) => item.toLowerCase().includes(matchQuery))

    return [
      {
        key: "tools",
        icon: <Wrench size={14} />,
        label: "工具",
        colorClass: "text-orange-500",
        items: filterItems(filteredTools),
      },
      {
        key: "database",
        icon: <Database size={14} />,
        label: "数据库",
        colorClass: "text-blue-500",
        items: filterItems(filteredDataSources),
      },
      {
        key: "knowledge",
        icon: <BookOpen size={14} />,
        label: "知识库",
        colorClass: "text-green-500",
        items: filterItems(filteredKnowledge),
      },
      {
        key: "agent",
        icon: <Bot size={14} />,
        label: "智能体",
        colorClass: "text-violet-500",
        items: filterItems(filteredAgents),
      },
      {
        key: "env",
        icon: <Settings size={14} />,
        label: "环境变量",
        colorClass: "text-yellow-500",
        items: filterItems(filteredEnv),
      },
    ]
  }, [toolProviders, dataSources, knowledgeBases, agents, query, envVariables])

  const loading = toolsLoading || dataSourcesLoading || knowledgeLoading || agentsLoading
  const hasError = Boolean(toolsError || dataSourcesError || knowledgeError || agentsError)

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      {/* 工作区 */}
      <div className="border-b px-3 py-3">
        <div className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          工作区
        </div>
        <div className="mt-3">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
              size={14}
            />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索文件..."
              className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] pl-9 pr-3 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
            />
          </div>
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
            {loading ? (
              <span className="text-[10px] text-[hsl(var(--muted-foreground))]">加载中...</span>
            ) : null}
          </div>
          {hasError ? (
            <div className="px-3 pb-2 text-xs text-amber-300">
              资源加载失败，请检查网络或后端代理配置
            </div>
          ) : null}
        <div className="px-2 pb-4">
            {resourceCategories.map((category) => (
              <ResourceCategory
                key={category.key}
                icon={category.icon}
                label={category.label}
                count={category.items.length}
                expanded={expandedResources.has(category.key)}
                onToggle={() => toggleResource(category.key)}
                items={category.items}
                dotClass={category.colorClass}
                category={category.key}
                onItemDragStart={(event, item, categoryKey, label) => {
                  event.dataTransfer.setData(
                    "application/json",
                    JSON.stringify({
                      name: item,
                      type: categoryKey,
                      category: categoryKey,
                      label,
                    } satisfies ResourceDragPayload),
                  )
                  event.dataTransfer.effectAllowed = "copy"
                  event.currentTarget.style.opacity = "0.6"
                }}
                onItemDragEnd={(event) => {
                  event.currentTarget.style.opacity = ""
                }}
              />
            ))}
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
  dotClass,
  category,
  onItemDragStart,
  onItemDragEnd,
}: {
  icon: ReactNode
  label: string
  count: number
  expanded: boolean
  onToggle: () => void
  items: string[]
  dotClass: string
  category: ResourceCategoryKey
  onItemDragStart: (
    event: React.DragEvent<HTMLDivElement>,
    item: string,
    category: ResourceCategoryKey,
    label: string,
  ) => void
  onItemDragEnd: (event: React.DragEvent<HTMLDivElement>) => void
}) {
  const resolveDotClass = (value: string) => {
    if (value.startsWith("text-")) {
      return `bg-${value.slice(5)}`
    }
    return "bg-slate-400"
  }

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
        <span className={dotClass}>{icon}</span>
        <span className="text-sm text-[hsl(var(--foreground))]">{label}</span>
        <span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">{count}</span>
      </button>
      {expanded && (
        <div className="ml-6 space-y-0.5">
          {items.length === 0 ? (
            <div className="px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">
              无匹配资源
            </div>
          ) : (
            items.map((item) => (
              <div
                key={item}
                draggable
                onDragStart={(event) => onItemDragStart(event, item, category, label)}
                onDragEnd={(event) => onItemDragEnd(event)}
                className="cursor-grab flex items-center gap-2 px-2 py-1 text-sm text-[hsl(var(--muted-foreground))] transition-opacity"
              >
                <span className={`w-1.5 h-1.5 rounded-full ${resolveDotClass(dotClass)}`} />
                {item}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  )
}
