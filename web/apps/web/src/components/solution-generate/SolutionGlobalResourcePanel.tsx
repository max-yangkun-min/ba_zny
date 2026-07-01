import {
  AlertCircle,
  BookOpen,
  Bot,
  ChevronDown,
  ChevronRight,
  Database,
  Loader2,
  Search,
  Wrench,
} from "lucide-react"
import { useMemo, useState, type ReactNode } from "react"
import {
  type AgentResource,
  type DatabaseResource,
  type KnowledgeResource,
  type ResourceBase,
  type ToolResource,
  useAgents,
  useDataSources,
  useKnowledgeBases,
  useToolProviders,
} from "@blade-hq/agent-kit/react"

type GlobalResource = ResourceBase & {
  type?: string
  subtype?: string
  health_status?: string
  healthStatus?: string
  status?: string
  connection_status?: string
  is_healthy?: unknown
  connected?: unknown
  [key: string]: unknown
}

type RegistryResource = ToolResource | DatabaseResource | KnowledgeResource | AgentResource

type CategoryKey = "tool" | "data" | "knowledge" | "agent"

type CategoryConfig = {
  key: CategoryKey
  title: string
  icon: ReactNode
  resources: RegistryResource[]
  type: "tools" | "data" | "knowledge" | "agent"
}

type GlobalResourcePanelProps = {
  onSelectResource?: (resource: GlobalResource) => void
}

export function SolutionGlobalResourcePanel({ onSelectResource }: GlobalResourcePanelProps) {
  const [query, setQuery] = useState("")
  const [expandedGroups, setExpandedGroups] = useState<Set<CategoryKey>>(
    () => new Set(["tool", "data", "knowledge", "agent"]),
  )

  const {
    data: tools = [],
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
    loading: knowledgeBasesLoading,
    error: knowledgeBasesError,
  } = useKnowledgeBases()
  const {
    data: agents = [],
    loading: agentsLoading,
    error: agentsError,
  } = useAgents()

  const handleSelect = onSelectResource ?? (() => undefined)
  const normalizedQuery = query.trim().toLowerCase()
  const isLoading = toolsLoading || dataSourcesLoading || knowledgeBasesLoading || agentsLoading
  const anyError = toolsError ?? dataSourcesError ?? knowledgeBasesError ?? agentsError

  const resourceGroups: CategoryConfig[] = useMemo(() => {
    const filter = (items: RegistryResource[]) =>
      items.filter((item) => {
        if (normalizedQuery === "") return true

        const name = String(item.name || "").toLowerCase()
        const description = String(item.description || "").toLowerCase()
        const tags = Array.isArray(item.tags) ? item.tags.join(" ").toLowerCase() : ""

        return (
          name.includes(normalizedQuery) ||
          description.includes(normalizedQuery) ||
          tags.includes(normalizedQuery)
        )
      })

    return [
      {
        key: "tool" as const,
        title: "工具",
        icon: <Wrench size={14} />,
        resources: filter(tools as RegistryResource[]),
        type: "tools",
      },
      {
        key: "data" as const,
        title: "数据源",
        icon: <Database size={14} />,
        resources: filter(dataSources as RegistryResource[]),
        type: "data",
      },
      {
        key: "knowledge" as const,
        title: "知识库",
        icon: <BookOpen size={14} />,
        resources: filter(knowledgeBases as RegistryResource[]),
        type: "knowledge",
      },
      {
        key: "agent" as const,
        title: "智能体",
        icon: <Bot size={14} />,
        resources: filter(agents as RegistryResource[]),
        type: "agent",
      },
    ]
  }, [tools, dataSources, knowledgeBases, agents, normalizedQuery])

  const visibleResourceCount = useMemo(
    () => resourceGroups.reduce((total, group) => total + group.resources.length, 0),
    [resourceGroups],
  )

  const toggleGroup = (key: CategoryKey) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))] border-r border-[hsl(var(--border))]">
      <div className="border-b border-[hsl(var(--border))] px-3 py-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
            全局技能
          </span>
        </div>
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
            size={14}
          />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索名称、描述或标签"
            className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] pl-9 pr-3 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
          />
          {isLoading && (
            <Loader2
              className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-[hsl(var(--muted-foreground))]"
              size={14}
            />
          )}
        </div>
      </div>

      {anyError ? (
        <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2 text-xs text-amber-200/90">
          <AlertCircle size={14} />
          获取技能失败，请检查网络或后端代理配置
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {visibleResourceCount === 0 ? (
          <div className="px-3 py-5 text-center text-xs text-[hsl(var(--muted-foreground))]">
            {query.trim() ? "未找到匹配技能" : "暂无可用技能"}
          </div>
        ) : (
          <div className="space-y-1 px-2 py-3">
            {resourceGroups.map((group) => (
              <ResourceCategory
                key={group.key}
                title={group.title}
                icon={group.icon}
                count={group.resources.length}
                expanded={expandedGroups.has(group.key)}
                onToggle={() => toggleGroup(group.key)}
                resources={group.resources}
                onSelectResource={handleSelect}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function ResourceCategory({
  title,
  icon,
  count,
  expanded,
  onToggle,
  resources,
  onSelectResource,
}: {
  title: string
  icon: ReactNode
  count: number
  expanded: boolean
  onToggle: () => void
  resources: RegistryResource[]
  onSelectResource: (resource: GlobalResource) => void
}) {
  return (
    <div className="mb-1 rounded-md">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-[hsl(var(--accent))] transition-colors"
      >
        {expanded ? (
          <ChevronDown size={14} className="text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))]" />
        )}
        <span className="text-[hsl(var(--foreground))]">{icon}</span>
        <span className="text-sm text-[hsl(var(--foreground))]">{title}</span>
        <span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">{count}</span>
      </button>

      {expanded && (
        <div className="mt-1 space-y-0.5">
          {resources.length === 0 ? (
            <div className="px-2 py-2 text-xs text-[hsl(var(--muted-foreground))]">
              无匹配技能
            </div>
          ) : (
            resources.map((resource) => {
              const status = resolveResourceStatus(resource)
              const resourceType = getResourceTypeLabel(resource.type)
              const description =
                typeof resource.description === "string"
                  ? resource.description
                  : "暂无描述"

              return (
                <button
                  key={resource.id}
                  type="button"
                  onClick={() => onSelectResource(resource)}
                  className="flex w-full items-start gap-2 rounded-md px-2 py-2 text-left hover:bg-[hsl(var(--accent))] transition-colors"
                >
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[hsl(var(--studio-primary))]" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start gap-2">
                      <span className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                        {resource.name}
                      </span>
                      <span className="shrink-0 rounded-full bg-[hsl(var(--muted))]/35 px-2 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                        {resourceType}
                      </span>
                    </div>
                    <p className="mt-1 truncate text-xs text-[hsl(var(--muted-foreground))]">
                      {description}
                    </p>
                    {status ? (
                      <span className={`mt-1.5 inline-flex rounded-full px-2 py-0.5 text-[10px] ${status.className}`}>
                        {status.label}
                      </span>
                    ) : null}
                  </div>
                </button>
              )
            })
          )}
        </div>
      )}
    </div>
  )
}

function resolveResourceStatus(resource: GlobalResource): { label: string; className: string } | null {
  const candidateKeys = [
    "health_status",
    "healthStatus",
    "status",
    "connection_status",
    "connectionStatus",
  ]

  for (const key of candidateKeys) {
    const rawValue = resource[key]
    if (typeof rawValue === "string" && rawValue.trim()) {
      const normalized = rawValue.trim().toLowerCase()

      if (["ok", "healthy", "connected", "online", "active", "normal"].includes(normalized)) {
        return { label: "已连接", className: "bg-emerald-500/20 text-emerald-300" }
      }

      if (["error", "failed", "offline", "disconnected", "inactive", "unhealthy"].includes(normalized)) {
        return { label: "异常", className: "bg-red-500/20 text-red-300" }
      }

      return { label: rawValue, className: "bg-white/15 text-[hsl(var(--muted-foreground))]" }
    }
    if (typeof rawValue === "boolean") {
      return rawValue
        ? { label: "已连接", className: "bg-emerald-500/20 text-emerald-300" }
        : { label: "未连接", className: "bg-amber-500/20 text-amber-300" }
    }
  }

  const isHealthy = resource.is_healthy
  if (typeof isHealthy === "boolean") {
    return isHealthy
      ? { label: "健康", className: "bg-emerald-500/20 text-emerald-300" }
      : { label: "不健康", className: "bg-amber-500/20 text-amber-300" }
  }

  return null
}

function getResourceTypeLabel(value: string | undefined) {
  if (value === "tools") return "工具"
  if (value === "data") return "数据源"
  if (value === "knowledge") return "知识库"
  if (value === "agent") return "智能体"
  return value || "技能"
}
