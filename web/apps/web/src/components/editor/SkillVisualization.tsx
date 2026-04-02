import { apiFetchText } from "@agent/core"
import { useQuery } from "@tanstack/react-query"
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileText,
  Loader2,
  Mail,
  MessageSquare,
  Send,
  Settings,
  Wrench,
} from "lucide-react"

interface SkillVisualizationProps {
  sessionId: string
}

interface SkillInfo {
  name: string | null
  description: string | null
  resources: {
    datasource: ResourceItem[]
    knowledge: ResourceItem[]
    tools: ResourceItem[]
    agent: ResourceItem[]
  }
}

interface ResourceItem {
  id: string
  name?: string
  type?: string
  subtype?: string
  _filename?: string
  [key: string]: unknown
}

interface SkillSection {
  title: string
  content: string[]
}

// Parse markdown content into sections
function parseSkillMarkdown(rawContent: string): {
  name: string
  description: string
  sections: Record<string, SkillSection>
} {
  const result = {
    name: "",
    description: "",
    sections: {} as Record<string, SkillSection>,
  }

  // Parse YAML header
  let content = rawContent
  if (rawContent.startsWith("--")) {
    const parts = rawContent.split("--", 3)
    if (parts.length >= 2) {
      const yamlContent = parts[1]
      const nameMatch = yamlContent.match(/name:\s*(.+)/)
      const descMatch = yamlContent.match(/description:\s*(.+)/)
      if (nameMatch) result.name = nameMatch[1].trim()
      if (descMatch) result.description = descMatch[1].trim()
      content = parts.slice(2).join("--")
    }
  }

  // Parse sections by ## headers
  const sectionRegex = /^##\s+(.+)$/gm
  const matches: Array<{ title: string; start: number }> = []
  for (let match = sectionRegex.exec(content); match !== null; match = sectionRegex.exec(content)) {
    matches.push({ title: match[1], start: match.index })
  }

  matches.forEach((m, i) => {
    const nextStart = i < matches.length - 1 ? matches[i + 1].start : content.length
    const sectionContent = content.slice(m.start + m.title.length + 3, nextStart).trim()
    const lines = sectionContent
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0)

    result.sections[m.title] = {
      title: m.title,
      content: lines,
    }
  })

  return result
}

// Get icon for resource type
function getResourceIcon(item: ResourceItem) {
  const filename = item._filename || ""
  const subtype = item.subtype || ""

  if (filename.includes("email") || subtype.includes("email") || subtype.includes("imap")) {
    return <Mail size={16} />
  }
  if (filename.includes("db") || subtype.includes("db") || subtype.includes("mysql") || subtype.includes("postgres")) {
    return <Database size={16} />
  }
  if (filename.includes("mcp") || subtype.includes("mcp")) {
    return <Wrench size={16} />
  }
  if (filename.includes("http") || subtype.includes("http")) {
    return <Send size={16} />
  }
  if (filename.includes("dify") || subtype.includes("dify")) {
    return <MessageSquare size={16} />
  }
  return <Settings size={16} />
}

// Get color for resource type
function getResourceColor(_item: ResourceItem, index: number) {
  const colors = [
    "border-blue-500 text-blue-400",
    "border-orange-500 text-orange-400",
    "border-green-500 text-green-400",
    "border-purple-500 text-purple-400",
    "border-pink-500 text-pink-400",
  ]
  return colors[index % colors.length]
}

// Get display name for resource
function getResourceName(item: ResourceItem) {
  if (item.name) return item.name
  if (item.id) return item.id
  const filename = item._filename || ""
  // Parse from filename like "db____mysql_001.json" -> "mysql_001"
  const match = filename.match(/____(.+)\.json$/)
  if (match) return match[1]
  return filename.replace(".json", "")
}

export function SkillVisualization({ sessionId }: SkillVisualizationProps) {
  // Fetch SKILL.md content
  const { data: skillContent, isLoading: contentLoading } = useQuery({
    queryKey: ["skill-content", sessionId],
    queryFn: async () => {
      const content = await apiFetchText(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/skill_data/SKILL.md`,
      )
      return content
    },
    enabled: !!sessionId,
  })

  // Fetch skill info (resources)
  const { data: skillInfo, isLoading: infoLoading } = useQuery({
    queryKey: ["skill-info", sessionId],
    queryFn: async () => {
      const response = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/skill-info`,
      )
      if (!response.ok) throw new Error("Failed to fetch skill info")
      return response.json() as Promise<SkillInfo>
    },
    enabled: !!sessionId,
  })

  if (contentLoading || infoLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="animate-spin text-[hsl(var(--muted-foreground))]" size={24} />
      </div>
    )
  }

  if (!skillContent) {
    return (
      <div className="flex h-full items-center justify-center text-[hsl(var(--muted-foreground))]">
        <p>无法加载 SKILL.md</p>
      </div>
    )
  }

  const parsed = parseSkillMarkdown(skillContent)
  const resources = skillInfo?.resources || { datasource: [], knowledge: [], tools: [], agent: [] }
  const allResources = [
    ...resources.datasource,
    ...resources.knowledge,
    ...resources.tools,
    ...resources.agent,
  ]

  return (
    <div className="flex h-full min-h-0 overflow-auto p-4">
      {/* Left main content */}
      <div className="flex-1 pr-4">
        {/* Header */}
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-purple-500/20 text-purple-400">
            <FileText size={16} />
          </div>
          <h1 className="text-lg font-semibold text-white">
            {parsed.name || skillInfo?.name || "未命名技能"}
          </h1>
        </div>

        {/* Main card */}
        <div className="rounded-xl border border-purple-500/30 bg-[hsl(var(--card))] p-4">
          <div className="grid gap-4 md:grid-cols-2">
            {/* 信息收集 - from 前置条件 */}
            {parsed.sections.前置条件 && (
              <div className="rounded-lg border border-white/10 bg-[hsl(var(--background))] p-4">
                <h3 className="mb-3 flex items-center gap-2 text-sm font-medium text-purple-400">
                  <FileText size={14} />
                  信息收集
                </h3>
                <div className="flex flex-wrap gap-2">
                  {parsed.sections.前置条件.content
                    .filter((line) => line.startsWith("-"))
                    .map((line, i) => {
                      const text = line.replace(/^-\s*/, "").trim()
                      const isRequired = text.includes("必") || text.includes("需要")
                      return (
                        <div
                          key={i}
                          className="flex items-center gap-2 rounded-md border border-white/10 bg-black/20 px-2 py-1 text-xs"
                        >
                          <span className="text-white/80">{text.slice(0, 15)}</span>
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] ${
                              isRequired
                                ? "bg-red-500/20 text-red-400"
                                : "bg-blue-500/20 text-blue-400"
                            }`}
                          >
                            {isRequired ? "必填" : "选填"}
                          </span>
                        </div>
                      )
                    })}
                </div>
              </div>
            )}

            {/* 注意事项 - from 警告项 */}
            {parsed.sections.警告项 && (
              <div className="rounded-lg border border-white/10 bg-[hsl(var(--background))] p-4">
                <h3 className="mb-3 flex items-center gap-2 text-sm font-medium text-orange-400">
                  <AlertTriangle size={14} />
                  注意事项
                </h3>
                <div className="space-y-2">
                  {parsed.sections.警告项.content
                    .filter((line) => line.startsWith("-"))
                    .map((line, i) => {
                      const text = line.replace(/^-\s*/, "").trim()
                      const isProhibition = text.includes("不能") || text.includes("不得") || text.includes("禁止")
                      return (
                        <div key={i} className="flex items-start gap-2 text-xs">
                          <span
                            className={`mt-0.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                              isProhibition ? "bg-red-500" : "bg-green-500"
                            }`}
                          />
                          <span className="text-white/70">{text}</span>
                        </div>
                      )
                    })}
                </div>
              </div>
            )}
          </div>

          {/* 执行流程 - from 步骤 */}
          {parsed.sections.步骤 && (
            <div className="mt-4 rounded-lg border border-white/10 bg-[hsl(var(--background))] p-4">
              <h3 className="mb-4 flex items-center gap-2 text-sm font-medium text-emerald-400">
                <CheckCircle2 size={14} />
                执行流程
              </h3>
              <div className="flex flex-wrap items-center gap-2">
                {/* Start node */}
                <div className="rounded-full bg-purple-500/30 px-4 py-1.5 text-sm text-purple-300">
                  开始
                </div>
                <div className="h-px w-4 bg-white/20" />

                {/* Steps */}
                {parsed.sections.步骤.content
                  .filter((line) => /^\d+\./.test(line))
                  .map((line, i, arr) => {
                    const text = line.replace(/^\d+\.\s*/, "").replace(/\*\*/g, "").trim()
                    // Extract step name (before colon or first few words)
                    const stepName = text.includes("：")
                      ? text.split("：")[0]
                      : text.includes(":")
                        ? text.split(":")[0]
                        : text.slice(0, 8)
                    return (
                      <div key={i} className="flex items-center gap-2">
                        <div className="rounded-md border border-blue-500/50 bg-blue-500/10 px-3 py-1.5 text-sm text-blue-300">
                          {stepName}
                        </div>
                        {i < arr.length - 1 && <div className="h-px w-4 bg-white/20" />}
                      </div>
                    )
                  })}

                <div className="h-px w-4 bg-white/20" />
                {/* End node */}
                <div className="rounded-full bg-emerald-500/30 px-4 py-1.5 text-sm text-emerald-300">
                  完成
                </div>
              </div>
            </div>
          )}

          {/* 目标 */}
          {parsed.sections.目标 && (
            <div className="mt-4 rounded-lg border border-white/10 bg-[hsl(var(--background))] p-4">
              <h3 className="mb-2 text-sm font-medium text-white/80">目标</h3>
              <p className="text-xs leading-relaxed text-white/60">
                {parsed.sections.目标.content.join(" ")}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Right sidebar - Resources */}
      <div className="w-48 shrink-0 space-y-3">
        {allResources.length > 0 ? (
          allResources.map((item, index) => (
            <div
              key={item.id || index}
              className={`flex items-center gap-2 rounded-lg border bg-[hsl(var(--card))] px-3 py-2 ${getResourceColor(item, index)}`}
            >
              {getResourceIcon(item)}
              <span className="text-sm text-white/90">{getResourceName(item)}</span>
            </div>
          ))
        ) : (
          <div className="text-center text-xs text-white/40">
            暂无资源
          </div>
        )}
      </div>
    </div>
  )
}
