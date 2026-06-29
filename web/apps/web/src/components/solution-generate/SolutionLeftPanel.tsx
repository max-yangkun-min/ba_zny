import {
  apiFetch,
  useAgents,
  useDataSources,
  useKnowledgeBases,
  useToolProviders,
} from "@blade-hq/agent-kit/react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { BookOpen, Bot, Database, FlaskConical, Hammer, Search, Wrench } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"
import { useSolutionGenerateStore } from "../../stores/solution-generate-store"
import { SolutionResourceCategory } from "./SolutionResourceCategory"
import { SolutionAddResourceDialog } from "./SolutionAddResourceDialog"
import { SolutionHeader } from "./SolutionHeader"
import {
  buildResourceAddedKey,
  buildResourceConfigPayload,
  type ResourceCategoryConfig,
  type ResourceCategoryKey,
  type ResourceItem,
  type SkillInfoResources,
} from "./solution-utils"

type SolutionLeftPanelProps = {
  sessionId: string
}

export function SolutionLeftPanel({ sessionId }: SolutionLeftPanelProps) {
  const [query, setQuery] = useState("")
  const [expandedResources, setExpandedResources] = useState<Set<ResourceCategoryKey>>(
    new Set(["database", "knowledge", "tools", "agent", "env"]),
  )
  const [selectedResource, setSelectedResource] = useState<{
    item: ResourceItem
    category: ResourceCategoryConfig
  } | null>(null)
  const [addingResource, setAddingResource] = useState(false)
  const queryClient = useQueryClient()

  // Fetch skill-info to check which resources are already added
  const { data: skillInfo } = useQuery({
    queryKey: ["sessions", sessionId, "skill-info"],
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-info`)
      return response as {
        resources?: SkillInfoResources
        skill_test_session_id?: string | null
      } | null
    },
  })

  // Fetch solution-info to get solution test session id (for the solution_generate flow)
  const { data: solutionInfo } = useQuery({
    queryKey: ["sessions", sessionId, "solution-info"],
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/solution-info`)
      return response as {
        solution_test_session_id?: string | null
      } | null
    },
  })

  const skillTestSessionId = skillInfo?.skill_test_session_id ?? null
  const solutionTestSessionId = solutionInfo?.solution_test_session_id ?? null
  // 优先用 solution test session（solution_generate 场景），否则用 skill test session
  const testSessionId = solutionTestSessionId || skillTestSessionId
  const activeWorkspaceTab = useSolutionGenerateStore((s) => s.activeWorkspaceTab)
  const setActiveWorkspaceTab = useSolutionGenerateStore((s) => s.setActiveWorkspaceTab)
  const setSolutionTestSessionId = useSolutionGenerateStore((s) => s.setSolutionTestSessionId)
  // 把 solutionTestSessionId 写入全局 store，供 SolutionGeneratePage 读取以切换聊天会话
  useEffect(() => {
    setSolutionTestSessionId(solutionTestSessionId)
  }, [solutionTestSessionId, setSolutionTestSessionId])
  const workspaceTabSessionRef = useRef<string | null>(null)
  // 切换 skill session 时，把工作区 tab 重置为 "solution"，避免上一会话遗留的
  // "test" 选择直接套到新会话上、默认进入测试工作区。
  useEffect(() => {
    if (workspaceTabSessionRef.current === sessionId) return
    workspaceTabSessionRef.current = sessionId
    setActiveWorkspaceTab("solution")
  }, [sessionId, setActiveWorkspaceTab])
  const effectiveWorkspaceTab: "solution" | "test" =
    testSessionId && activeWorkspaceTab === "test" ? "test" : "solution"
  const workspaceSessionId =
    effectiveWorkspaceTab === "test" && testSessionId ? testSessionId : sessionId

  // Build a set of added resource IDs for quick lookup
  const addedResourceIds = useMemo(() => {
    const ids = new Set<string>()
    if (skillInfo?.resources) {
      for (const [resourceType, list] of Object.entries(skillInfo.resources)) {
        for (const item of list) {
          if (item.id) ids.add(buildResourceAddedKey(resourceType, String(item.id)))
        }
      }
    }
    return ids
  }, [skillInfo])

  const {
    data: toolProviders = [],
    error: toolsError,
  } = useToolProviders()
  const {
    data: dataSources = [],
    error: dataSourcesError,
  } = useDataSources()
  const {
    data: knowledgeBases = [],
    error: knowledgeError,
  } = useKnowledgeBases()
  const {
    data: agents = [],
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

  const resourceCategories = useMemo<ResourceCategoryConfig[]>(() => {
    const toResourceItem = <T extends { id: string; name: string; description?: string; tags?: string[] }>(
      item: T,
    ): ResourceItem => ({
      ...item,
      id: item.id,
      name: item.name,
      description: item.description,
      tags: item.tags,
    })

    const matchQuery = query.trim().toLowerCase()
    const filterItems = (items: ResourceItem[]) =>
      matchQuery.length === 0
        ? items
        : items.filter((item) => item.name.toLowerCase().includes(matchQuery))

    const sortItems = (items: ResourceItem[]) =>
      [...items].sort((a, b) => a.name.localeCompare(b.name))

    return [
      {
        key: "tools" as const,
        icon: <Wrench size={14} />,
        label: "工具",
        colorClass: "text-orange-500",
        items: filterItems(sortItems(toolProviders.map(toResourceItem))),
        apiType: "tools",
      },
      {
        key: "database" as const,
        icon: <Database size={14} />,
        label: "数据源",
        colorClass: "text-blue-500",
        items: filterItems(sortItems(dataSources.map(toResourceItem))),
        apiType: "datasource",
      },
      {
        key: "knowledge" as const,
        icon: <BookOpen size={14} />,
        label: "知识库",
        colorClass: "text-green-500",
        items: filterItems(sortItems(knowledgeBases.map(toResourceItem))),
        apiType: "knowledge",
      },
      {
        key: "agent" as const,
        icon: <Bot size={14} />,
        label: "智能体",
        colorClass: "text-violet-500",
        items: filterItems(sortItems(agents.map(toResourceItem))),
        apiType: "agent",
      },
    ]
  }, [toolProviders, dataSources, knowledgeBases, agents, query])

  const hasError = Boolean(toolsError || dataSourcesError || knowledgeError || agentsError)
  const hasAvailableResources =
    toolProviders.length > 0 || dataSources.length > 0 || knowledgeBases.length > 0 || agents.length > 0

  const handleAddResource = async () => {
    if (!selectedResource) return

    setAddingResource(true)
    try {
      const { item, category } = selectedResource
      const resourceData = {
        id: item.id,
        name: item.name,
        description: item.description || "",
        tags: item.tags || [],
        type: category.apiType,
        subtype: (item.subtype as string) || category.apiType,
        driver: (item.driver as string) || "",
        config: buildResourceConfigPayload(item),
        official_skill_id: (item.official_skill_id as string) || undefined,
      }

      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-add-resource`, {
        method: "POST",
        body: JSON.stringify(resourceData),
      })

      queryClient.invalidateQueries({ queryKey: ["sessions", sessionId, "skill-info"] })
      setSelectedResource(null)
    } catch (error) {
      console.error("Failed to add resource:", error)
      alert(error instanceof Error ? error.message : "添加技能失败")
    } finally {
      setAddingResource(false)
    }
  }

  const handleRemoveResource = async (item: ResourceItem, category: ResourceCategoryConfig) => {
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-delete-resource`, {
        method: "POST",
        body: JSON.stringify({
          type: category.apiType,
          subtype: (item.subtype as string) || category.apiType,
          id: item.id,
          name: item.name,
        }),
      })
      queryClient.invalidateQueries({ queryKey: ["sessions", sessionId, "skill-info"] })
    } catch (error) {
      console.error("Failed to remove resource:", error)
      alert(error instanceof Error ? error.message : "移除资源失败")
    }
  }

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      <SolutionHeader sessionId={sessionId} />
      <div className="flex min-h-0 flex-1 flex-col">
        {testSessionId ? (
          <div className="flex shrink-0 items-center gap-1 border-b border-[hsl(var(--border))] px-3 py-2">
            <button
              type="button"
              onClick={() => setActiveWorkspaceTab("solution")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                effectiveWorkspaceTab === "solution"
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <Hammer size={12} />
              Solution定义
            </button>
            <button
              type="button"
              onClick={() => setActiveWorkspaceTab("test")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                effectiveWorkspaceTab === "test"
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <FlaskConical size={12} />
              {solutionTestSessionId ? "Solution 测试" : "SKILL 测试"}
            </button>
          </div>
        ) : null}
        <WorkspaceFilesPanel
          key={workspaceSessionId}
          sessionId={workspaceSessionId}
          enableEditor
          className={`min-h-0 flex-1 px-3 py-3 ${hasAvailableResources ? "border-b" : ""}`}
          treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
        />

        {hasAvailableResources ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
                可用资源
              </span>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
                  size={14}
                />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索资源..."
                  className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] pl-9 pr-3 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
                />
              </div>
            </div>
            {hasError ? (
              <div className="px-3 pb-2 text-xs text-amber-300">
                部分资源加载失败，请检查网络或后端代理配置
              </div>
            ) : null}
            <div className="px-2 pb-4">
              {resourceCategories.map((category) => (
                <SolutionResourceCategory
                  key={category.key}
                  category={category}
                  expanded={expandedResources.has(category.key)}
                  onToggle={() => toggleResource(category.key)}
                  addedResourceIds={addedResourceIds}
                  onAddClick={(item) => setSelectedResource({ item, category })}
                  onRemoveClick={(item) => handleRemoveResource(item, category)}
                />
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {/* Add Resource Confirm Dialog */}
      {selectedResource && (
        <SolutionAddResourceDialog
          item={selectedResource.item}
          category={selectedResource.category}
          onClose={() => setSelectedResource(null)}
          onConfirm={handleAddResource}
          adding={addingResource}
        />
      )}
    </div>
  )
}
