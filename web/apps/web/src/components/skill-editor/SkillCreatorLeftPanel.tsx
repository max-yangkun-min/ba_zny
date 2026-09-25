import {
  apiFetch,
  getAgentSession,
  sendSessionMessage,
  useAgents,
  useDataSources,
  useToolProviders,
} from "@/agent"
import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/components/toggle-group"
import { useQueryClient } from "@tanstack/react-query"
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  FlaskConical,
  Hammer,
  Minus,
  Plus,
  Search,
  Upload,
  Wrench,
} from "lucide-react"
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { queryKeys } from "@/lib/query-keys"
import { type WorkbenchTab, useSkillCreatorStore } from "@/stores/workbench-store"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"
import { SkillPublishDialog } from "./SkillPublishDialog"
import { useSkillInfo } from "./skill-info-query"

type ResourceCategoryKey = "database" | "knowledge" | "tools" | "agent" | "env"

type ResourceItem = {
  id: string
  name: string
  description?: string
  tags?: string[]
  config?: Record<string, unknown>
  [key: string]: unknown
}

type ResourceCategoryConfig = {
  key: ResourceCategoryKey
  icon: ReactNode
  label: string
  colorClass: string
  items: ResourceItem[]
  apiType: string // Type to send to API: 'datasource', 'knowledge', 'tools', 'agent'
}

function buildResourceAddedKey(resourceType: string, resourceId: string) {
  return `${resourceType}::${resourceId}`
}

/** 「技能定义 / SKILL 测试」切换项；hover 与 data-[state=on] 那几条是为了盖过 ToggleGroupItem 自带的底色。 */
const WORKSPACE_TAB_CLASS =
  "h-auto min-w-0 gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors text-muted-foreground hover:bg-muted hover:text-foreground data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary data-[state=on]:hover:text-primary-foreground"

function SkillCreatorHeader({
  sessionId,
  skillName,
}: {
  sessionId: string
  skillName: string
}) {
  const [showPublish, setShowPublish] = useState(false)

  return (
    <>
      <header className="border-b border-border px-6 py-4">
        <div className="flex items-center justify-between">
          <div className="flex flex-col gap-0.5">
            <h1 className="text-sm font-semibold">编辑 {skillName}</h1>
            <p className="text-xs text-muted-foreground">
              会话ID: {sessionId}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowPublish(true)}
            className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-accent"
          >
            <Upload size={12} />
            发布
          </button>
        </div>
      </header>
      {showPublish && (
        <SkillPublishDialog sessionId={sessionId} onClose={() => setShowPublish(false)} />
      )}
    </>
  )
}

export function SkillCreatorLeftPanel({
  sessionId,
  skillName,
}: {
  sessionId: string
  skillName: string
}) {
  const [query, setQuery] = useState("")
  const [expandedResources, setExpandedResources] = useState<Set<ResourceCategoryKey>>(
    new Set(["database", "knowledge", "tools", "agent", "env"]),
  )
  const queryClient = useQueryClient()

  // skill-info：判断哪些资源已加入技能、拿测试会话 ID
  const { data: skillInfo } = useSkillInfo(sessionId)

  const skillTestSessionId = skillInfo?.skill_test_session_id ?? null
  const activeWorkspaceTab = useSkillCreatorStore((s) => s.activeWorkspaceTab)
  const setActiveWorkspaceTab = useSkillCreatorStore((s) => s.setActiveWorkspaceTab)
  const workspaceTabSessionRef = useRef<string | null>(null)
  // 切换 skill session 时，把工作区 tab 重置为 "definition"，避免上一会话遗留的
  // "test" 选择直接套到新会话上、默认进入测试工作区。
  useEffect(() => {
    if (workspaceTabSessionRef.current === sessionId) return
    workspaceTabSessionRef.current = sessionId
    setActiveWorkspaceTab("definition")
  }, [sessionId, setActiveWorkspaceTab])
  const effectiveWorkspaceTab: WorkbenchTab =
    skillTestSessionId && activeWorkspaceTab === "test" ? "test" : "definition"
  const workspaceSessionId =
    effectiveWorkspaceTab === "test" && skillTestSessionId ? skillTestSessionId : sessionId

  // Build a set of added resource IDs for quick lookup
  const addedResourceIds = useMemo(() => {
    const ids = new Set<string>()
    if (skillInfo?.resources) {
      for (const [resourceType, list] of Object.entries(skillInfo.resources)) {
        for (const item of list ?? []) {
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
        colorClass: "text-[hsl(var(--swf-warning))]",
        items: filterItems(sortItems(toolProviders.map(toResourceItem))),
        apiType: "tools",
      },
      {
        key: "database" as const,
        icon: <Database size={14} />,
        label: "数据源",
        colorClass: "text-muted-foreground",
        items: filterItems(sortItems(dataSources.map(toResourceItem))),
        apiType: "datasource",
      },
      {
        key: "agent" as const,
        icon: <Bot size={14} />,
        label: "智能体",
        colorClass: "text-muted-foreground",
        items: filterItems(sortItems(agents.map(toResourceItem))),
        apiType: "agent",
      },
    ]
  }, [toolProviders, dataSources, agents, query])

  const hasError = Boolean(toolsError || dataSourcesError || agentsError)
  const hasAvailableResources =
    toolProviders.length > 0 || dataSources.length > 0 || agents.length > 0

  // 点「可用资源」里某项的加号:不再硬触发写 resource/*.json + SKILL.md「可用资源」段,
  // 而是直接把这个资源以一句话交给右侧智能体。关键设计:智能体只用 `blade resource get`
  // **验证**资源、了解结构,**不能把取到的配置值(尤其密码/密钥)写进技能文件**——而是把
  // `blade resource get <id>` 这条命令本身作为步骤写进技能流程,让运行期执行技能的智能体
  // 再动态取配置(凭据不落盘到 skill)。资源名是不可信数据(防 prompt 注入):去控制字符/尖
  // 括号 + 截断 + JSON 引号包裹;操作句柄只用不可变的 id。
  const handleSendResourceToAgent = (item: ResourceItem, category: ResourceCategoryConfig) => {
    // 智能体正在回复(streaming)时起新一轮会被后端拒(「当前回复尚未结束」)，
    // 直接提示用户等它结束再加,不做排队。
    if (getAgentSession(sessionId)?.getState().isStreaming) {
      toast.error("智能体正在回复中，请等它结束后再添加资源")
      return
    }
    const kind = [category.apiType, item.subtype, item.driver]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .join("/")
    const safeName = item.name.replace(/[\r\n\t<>]+/g, " ").slice(0, 80)
    const intent = `资源 id=${item.id}，类型 ${kind}，名称：${JSON.stringify(safeName)}。用 \`blade resource get ${item.id}\` 取配置来了解、验证它，但别把取到的值（尤其密码/密钥）写进技能文件——而是把 \`blade resource get ${item.id}\` 这条命令写进技能流程、与业务结合，让运行技能的智能体到那一步自己取最新配置。先想清楚把它放在流程哪一步、怎么用，给我你的方案，等我确认。`
    void sendSessionMessage(sessionId, intent, "executing")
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
      queryClient.invalidateQueries({ queryKey: queryKeys.sessions.skillInfo(sessionId) })
    } catch (error) {
      console.error("Failed to remove resource:", error)
      toast.error(error instanceof Error ? error.message : "移除资源失败")
    }
  }

  return (
    <div className="flex h-full flex-col bg-card">
      <SkillCreatorHeader
        sessionId={sessionId}
        skillName={skillName}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        {skillTestSessionId ? (
          <ToggleGroup
            type="single"
            spacing={1}
            value={effectiveWorkspaceTab}
            onValueChange={(value) => {
              // 单选：再点一次当前项不取消选中。
              if (value) setActiveWorkspaceTab(value as WorkbenchTab)
            }}
            aria-label="工作区"
            className="flex w-auto shrink-0 items-center gap-1 rounded-none border-b border-border px-3 py-2"
          >
            <ToggleGroupItem value="definition" className={WORKSPACE_TAB_CLASS}>
              <Hammer size={12} className="size-3" />
              技能定义
            </ToggleGroupItem>
            <ToggleGroupItem value="test" className={WORKSPACE_TAB_CLASS}>
              <FlaskConical size={12} className="size-3" />
              SKILL 测试
            </ToggleGroupItem>
          </ToggleGroup>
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
              <span className="text-[10px] font-medium tracking-[0.18em] text-muted-foreground uppercase">
                可用资源
              </span>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                  size={14}
                />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索资源..."
                  className="h-9 w-full rounded-md border border-border bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
                />
              </div>
            </div>
            {hasError ? (
              <div className="px-3 pb-2 text-xs text-[hsl(var(--swf-warning))]">
                部分资源加载失败，请检查网络或后端代理配置
              </div>
            ) : null}
            <div className="px-2 pb-4">
              {resourceCategories.map((category) => (
                <ResourceCategory
                  key={category.key}
                  category={category}
                  expanded={expandedResources.has(category.key)}
                  onToggle={() => toggleResource(category.key)}
                  addedResourceIds={addedResourceIds}
                  onAddClick={(item) => handleSendResourceToAgent(item, category)}
                  onRemoveClick={(item) => handleRemoveResource(item, category)}
                />
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function ResourceCategory({
  category,
  expanded,
  onToggle,
  addedResourceIds,
  onAddClick,
  onRemoveClick,
}: {
  category: ResourceCategoryConfig
  expanded: boolean
  onToggle: () => void
  addedResourceIds: Set<string>
  onAddClick: (item: ResourceItem) => void
  onRemoveClick: (item: ResourceItem) => void
}) {
  const { icon, label, colorClass, items } = category

  const resolveDotClass = (value: string) => {
    if (value.startsWith("text-")) {
      return `bg-${value.slice(5)}`
    }
    return "bg-muted-foreground"
  }

  return (
    <div className="mb-1">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-2 py-1.5 rounded hover:bg-accent text-left transition-colors"
      >
        {expanded ? (
          <ChevronDown size={14} className="text-muted-foreground" />
        ) : (
          <ChevronRight size={14} className="text-muted-foreground" />
        )}
        <span className={colorClass}>{icon}</span>
        <span className="text-sm text-foreground">{label}</span>
        <span className="ml-auto text-xs text-muted-foreground">{items.length}</span>
      </button>
      {expanded && (
        <div className="ml-6 space-y-0.5">
          {items.length === 0 ? (
            <div className="px-2 py-1 text-xs text-muted-foreground">
              无匹配资源
            </div>
          ) : (
            items.map((item) => {
              const isAdded = addedResourceIds.has(buildResourceAddedKey(category.apiType, item.id))
              return (
                <div
                  key={item.id}
                  className={`group flex items-center gap-2 px-2 py-1 text-sm rounded transition-colors ${
                    isAdded
                      ? "text-[hsl(var(--swf-success))] bg-[hsl(var(--swf-success-soft))]"
                      : "text-muted-foreground hover:bg-accent"
                  }`}
                >
                  {isAdded ? (
                    <Check size={12} className="text-[hsl(var(--swf-success))] shrink-0" />
                  ) : (
                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${resolveDotClass(colorClass)}`} />
                  )}
                  <span className="truncate flex-1">{item.name}</span>
                  {isAdded ? (
                    <button
                      type="button"
                      onClick={() => onRemoveClick(item)}
                      className="opacity-0 [@media(hover:none)]:opacity-100 group-hover:opacity-100 p-0.5 rounded hover:bg-[hsl(var(--swf-danger-soft))] transition-opacity"
                      title="从 SKILL 移除"
                    >
                      <Minus size={14} className="text-[hsl(var(--swf-danger))]" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onAddClick(item)}
                      className="opacity-0 [@media(hover:none)]:opacity-100 group-hover:opacity-100 p-0.5 rounded hover:bg-muted transition-opacity"
                      title="交给智能体处理"
                    >
                      <Plus size={14} className="text-muted-foreground" />
                    </button>
                  )}
                </div>
              )
            })
          )}
        </div>
      )}
    </div>
  )
}

