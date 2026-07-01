import { apiFetch, type ResourceBase } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { ArrowUpRight, BookOpen, Database, Wrench } from "lucide-react"
import { useEffect, useMemo, useState, type ReactNode } from "react"

type SkillInfoResourceItem = {
  id?: string | number
  name?: string
  description?: string
  type?: string
  subtype?: string
  driver?: string
  base_url?: string
  kg_name?: string
  provider_type?: string
  config?: Record<string, unknown>
  tags?: string[] | string
  [key: string]: unknown
}

type SkillInfoResponse = {
  name?: string | null
  description?: string | null
  skill_md?: string
  resources?: {
    datasource?: SkillInfoResourceItem[]
    knowledge?: SkillInfoResourceItem[]
    tools?: SkillInfoResourceItem[]
    agent?: SkillInfoResourceItem[]
    [key: string]: SkillInfoResourceItem[] | undefined
  }
}

type MarkdownViewProps = {
  sessionId: string
  onSelectResource: (resource: ResourceBase) => void
}

type ResourceCategory = "datasource" | "knowledge" | "tools" | "agent"

type ResourceCategoryConfig = {
  key: ResourceCategory
  title: string
  label: string
  items: SkillInfoResourceItem[]
}

type ResourceIcon = (props: { size?: number; className?: string }) => ReactNode

export function SolutionMarkdownView({ sessionId, onSelectResource }: MarkdownViewProps) {
  const [markdown, setMarkdown] = useState("")

  const { data: skillInfo, isLoading } = useQuery({
    queryKey: ["sessions", sessionId, "skill-info"],
    queryFn: async () => {
      const response = await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/skill-info`,
      )
      return response as SkillInfoResponse
    },
    enabled: !!sessionId,
  })

  useEffect(() => {
    if (!skillInfo?.skill_md) {
      setMarkdown("")
      return
    }
    setMarkdown(skillInfo.skill_md)
  }, [skillInfo?.skill_md])

  const resourceGroups = useMemo<ResourceCategoryConfig[]>(() => {
    const resources = skillInfo?.resources ?? {}
    const datasource = Array.isArray(resources.datasource) ? resources.datasource : []
    const knowledge = Array.isArray(resources.knowledge) ? resources.knowledge : []
    const tools = Array.isArray(resources.tools) ? resources.tools : []
    const agent = Array.isArray(resources.agent) ? resources.agent : []

    return [
      {
        key: "datasource",
        title: "数据源",
        label: "数据源",
        items: datasource,
      },
      {
        key: "knowledge",
        title: "知识库",
        label: "知识库",
        items: knowledge,
      },
      {
        key: "tools",
        title: "工具",
        label: "工具",
        items: tools,
      },
      {
        key: "agent",
        title: "输出目标",
        label: "输出目标",
        items: agent,
      },
    ]
  }, [skillInfo])

  const totalCount = useMemo(
    () => resourceGroups.reduce((sum, group) => sum + group.items.length, 0),
    [resourceGroups],
  )

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-[hsl(var(--card))] text-[hsl(var(--foreground))]">
      <section className="flex flex-1 min-h-0 flex-col border-b border-[hsl(var(--border))]">
        <header className="px-4 py-2 border-b border-[hsl(var(--border))]">
          <h2 className="text-xs font-medium uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
            SKILL.md
          </h2>
        </header>
        <textarea
          value={isLoading ? "" : markdown}
          onChange={(event) => setMarkdown(event.target.value)}
          placeholder="暂无SKILL.md内容"
          className="min-h-0 flex-1 resize-none border-0 bg-[hsl(var(--background))] p-4 font-mono text-xs leading-6 text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--studio-primary))] md:text-sm"
          aria-label="SKILL.md 编辑器"
        />
      </section>

      <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <header className="px-4 py-2 border-b border-[hsl(var(--border))]">
          <h2 className="text-xs font-medium uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
            引用技能（{totalCount}）
          </h2>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          {isLoading ? (
            <div className="flex items-center justify-center px-4 py-8 text-xs text-[hsl(var(--muted-foreground))]">
              正在加载资源...
            </div>
          ) : totalCount === 0 ? (
            <div className="text-center text-xs text-[hsl(var(--muted-foreground))]">
              当前技能未引用任何资源
            </div>
          ) : (
            <div className="space-y-4">
              {resourceGroups.map((group) => (
                <ResourceGroup
                  key={group.key}
                  title={group.title}
                  label={group.label}
                  icon={groupIcon(group.key)}
                  resources={group.items}
                  onSelectResource={(resource) => {
                    onSelectResource(normalizeResource(resource, group.key))
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

function ResourceGroup({
  title,
  label,
  icon,
  resources,
  onSelectResource,
}: {
  title: string
  label: string
  icon: ResourceIcon
  resources: SkillInfoResourceItem[]
  onSelectResource: (resource: SkillInfoResourceItem) => void
}) {
  if (resources.length === 0) {
    return (
      <div className="space-y-1.5">
        <div className="flex items-center gap-2 text-xs font-medium text-[hsl(var(--foreground))]">
          {icon({ size: 14, className: "text-[hsl(var(--muted-foreground))]" })}
          <span>{title}</span>
          <span className="ml-auto text-[10px] text-[hsl(var(--muted-foreground))]">0</span>
        </div>
        <div className="rounded-md border border-dashed border-[hsl(var(--border))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
          该分组无技能
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 text-xs font-medium text-[hsl(var(--foreground))]">
        {icon({ size: 14, className: "text-[hsl(var(--muted-foreground))]" })}
        <span>{title}</span>
        <span className="ml-auto text-[10px] text-[hsl(var(--muted-foreground))]">
          {resources.length}
        </span>
      </div>

      <div className="space-y-1.5">
        {resources.map((resource, index) => {
          const resourceId = `${resource.id ?? "resource"}-${index}`
          const summary = getResourceSummaries(resource, label)

          return (
            <button
              key={resourceId}
              type="button"
              onClick={() => onSelectResource(resource)}
              className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-left transition-colors hover:border-[hsl(var(--studio-primary))] hover:bg-[hsl(var(--studio-accent))]"
            >
              <div className="mb-1.5 flex items-start justify-between gap-2">
                <h3 className="text-sm font-semibold text-[hsl(var(--foreground))]">
                  {resource.name || String(resource.id || "未命名资源")}
                </h3>
                <span className="shrink-0 rounded-full border border-[hsl(var(--studio-primary))] px-2 py-0.5 text-[10px] text-[hsl(var(--studio-primary))]">
                  {label}
                </span>
              </div>
              <div className="space-y-1">
                {summary.length === 0 ? (
                  <p className="text-xs text-[hsl(var(--muted-foreground))]">暂无关键配置字段</p>
                ) : (
                  summary.map((row) => (
                    <p key={row.label} className="text-xs text-[hsl(var(--muted-foreground))]">
                      <span className="text-[hsl(var(--foreground))]">{row.label}：</span>
                      {row.value}
                    </p>
                  ))
                )}
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function groupIcon(key: ResourceCategory) {
  if (key === "datasource") return Database
  if (key === "knowledge") return BookOpen
  if (key === "tools") return Wrench
  return ArrowUpRight
}

function normalizeResource(resource: SkillInfoResourceItem, category: ResourceCategory): ResourceBase {
  const rawId = resource.id
  const rawTags = resource.tags
  const tags = Array.isArray(rawTags)
    ? rawTags.filter((tag): tag is string => typeof tag === "string")
    : typeof rawTags === "string"
      ? rawTags
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean)
      : []

  return {
    id: typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : "resource",
    name: resource.name || String(rawId || "未命名资源"),
    description: resource.description || "",
    tags,
    type:
      category === "datasource"
        ? "data"
        : category === "knowledge"
          ? "knowledge"
          : category === "tools"
            ? "tools"
            : "agent",
    subtype: resource.subtype,
    driver: resource.driver,
    base_url: resource.base_url,
    kg_name: resource.kg_name,
    provider_type: resource.provider_type,
    config: resource.config,
  } as ResourceBase
}

function getResourceSummaries(resource: SkillInfoResourceItem, fallbackTypeLabel: string) {
  const lines: Array<{ label: string; value: string }> = []

  pushSummary(lines, "类型", resource.subtype || fallbackTypeLabel)
  pushSummary(lines, "驱动", resource.driver)
  pushSummary(lines, "基地址", resource.base_url)
  pushSummary(lines, "服务", resource.provider_type)

  if (resource.kg_name) {
    pushSummary(lines, "知识库", resource.kg_name)
  }

  if (resource.config) {
    for (const [key, value] of Object.entries(resource.config)) {
      if (lines.length >= 3) break
      pushSummary(lines, key, formatSummaryValue(value))
    }
  }

  return lines.slice(0, 3)
}

function pushSummary(
  lines: Array<{ label: string; value: string }>,
  label: string,
  value: unknown,
) {
  if (value === undefined || value === null) return
  const rawText = formatSummaryValue(value)
  if (!rawText.trim()) return
  lines.push({ label, value: rawText })
}

function formatSummaryValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return ""
    return value
      .slice(0, 2)
      .map((item) => formatSummaryValue(item))
      .filter(Boolean)
      .join(", ")
  }
  try {
    return JSON.stringify(value)
  } catch {
    return ""
  }
}
