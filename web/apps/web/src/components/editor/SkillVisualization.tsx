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
  Target,
  Info,
} from "lucide-react"

interface SkillVisualizationProps {
  sessionId: string
  hideResources?: boolean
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

// Section category types
type SectionCategory = "purpose" | "steps" | "warnings" | "prerequisites" | "tools" | "generic"

// Keywords to categorize sections
const SECTION_KEYWORDS: Record<SectionCategory, string[]> = {
  purpose: ["目的", "目标", "简介", "概述", "介绍", "说明"],
  steps: ["步骤", "流程", "执行", "操作", "过程", "方法"],
  warnings: ["警告", "注意", "警告项", "注意事项", "提示", "重要"],
  prerequisites: ["前置条件", "前提", "条件", "依赖", "要求", "准备"],
  tools: ["工具", "使用工具", "可用工具", "工具集"],
  generic: [],
}

// Categorize a section by its title
function categorizeSection(title: string): SectionCategory {
  const normalizedTitle = title.trim()
  for (const [category, keywords] of Object.entries(SECTION_KEYWORDS)) {
    if (category === "generic") continue
    for (const keyword of keywords) {
      if (normalizedTitle.includes(keyword)) {
        return category as SectionCategory
      }
    }
  }
  return "generic"
}

// Get icon and color for category
function getCategoryStyle(category: SectionCategory) {
  switch (category) {
    case "purpose":
      return { icon: Target, color: "text-purple-400", borderColor: "border-purple-500/30" }
    case "steps":
      return { icon: CheckCircle2, color: "text-emerald-400", borderColor: "border-emerald-500/30" }
    case "warnings":
      return { icon: AlertTriangle, color: "text-orange-400", borderColor: "border-orange-500/30" }
    case "prerequisites":
      return { icon: FileText, color: "text-blue-400", borderColor: "border-blue-500/30" }
    case "tools":
      return { icon: Wrench, color: "text-cyan-400", borderColor: "border-cyan-500/30" }
    default:
      return { icon: Info, color: "text-gray-400", borderColor: "border-white/10" }
  }
}

// Parse markdown content into sections
function parseSkillMarkdown(rawContent: string): {
  name: string
  description: string
  sections: SkillSection[]
} {
  const result: {
    name: string
    description: string
    sections: SkillSection[]
  } = {
    name: "",
    description: "",
    sections: [],
  }

  // Parse YAML header
  let content = rawContent
  if (rawContent.startsWith("---")) {
    const endIndex = rawContent.indexOf("---", 3)
    if (endIndex !== -1) {
      const yamlContent = rawContent.slice(3, endIndex)
      const nameMatch = yamlContent.match(/name:\s*(.+)/)
      const descMatch = yamlContent.match(/description:\s*["']?([^"'\n]+)["']?/)
      if (nameMatch) result.name = nameMatch[1].trim()
      if (descMatch) result.description = descMatch[1].trim()
      content = rawContent.slice(endIndex + 3)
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

    result.sections.push({
      title: m.title,
      content: lines,
    })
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
  const match = filename.match(/____(.+)\.json$/)
  if (match) return match[1]
  return filename.replace(".json", "")
}

// Render section content based on its type
function SectionContent({ section, category }: { section: SkillSection; category: SectionCategory }) {
  const lines = section.content

  // Check content type
  const hasListItems = lines.some((l) => /^[-*]\s/.test(l))
  const hasNumberedItems = lines.some((l) => /^\d+\.\s/.test(l))

  // For steps category with numbered items, render as flow
  if (category === "steps" && hasNumberedItems) {
    const numberedItems = lines.filter((l) => /^\d+\.\s/.test(l))
    return (
      <div className="flex flex-wrap items-center gap-2">
        <div className="rounded-full bg-purple-500/30 px-3 py-1 text-xs text-purple-300">
          开始
        </div>
        <div className="h-px w-3 bg-white/20" />
        {numberedItems.map((line, i) => {
          const text = line.replace(/^\d+\.\s*/, "").replace(/\*\*/g, "").trim()
          const stepName = text.includes("：")
            ? text.split("：")[0]
            : text.includes(":")
              ? text.split(":")[0]
              : text.slice(0, 12)
          return (
            <div key={i} className="flex items-center gap-2">
              <div className="rounded-md border border-blue-500/50 bg-blue-500/10 px-2 py-1 text-xs text-blue-300">
                {stepName}
              </div>
              {i < numberedItems.length - 1 && <div className="h-px w-3 bg-white/20" />}
            </div>
          )
        })}
        <div className="h-px w-3 bg-white/20" />
        <div className="rounded-full bg-emerald-500/30 px-3 py-1 text-xs text-emerald-300">
          完成
        </div>
      </div>
    )
  }

  // For tools category, render as tool badges
  if (category === "tools") {
    const toolItems = hasListItems
      ? lines.filter((l) => /^[-*]\s/.test(l))
      : hasNumberedItems
        ? lines.filter((l) => /^\d+\.\s/.test(l))
        : lines

    return (
      <div className="flex flex-wrap gap-2">
        {toolItems.map((line, i) => {
          const text = line.replace(/^[-*\d.]\s*/, "").replace(/\*\*/g, "").trim()
          // Extract tool name (before colon)
          const toolName = text.includes(":")
            ? text.split(":")[0].trim()
            : text.includes("：")
              ? text.split("：")[0].trim()
              : text
          return (
            <div
              key={i}
              className="flex items-center gap-1.5 rounded-md border border-cyan-500/30 bg-cyan-500/10 px-2 py-1"
            >
              <Wrench size={12} className="text-cyan-400" />
              <span className="text-xs text-cyan-300">{toolName}</span>
            </div>
          )
        })}
      </div>
    )
  }

  // For warnings/notes, render with indicators
  if (category === "warnings" || category === "prerequisites") {
    const items = hasListItems
      ? lines.filter((l) => /^[-*]\s/.test(l))
      : hasNumberedItems
        ? lines.filter((l) => /^\d+\.\s/.test(l))
        : lines

    return (
      <div className="space-y-1.5">
        {items.map((line, i) => {
          const text = line.replace(/^[-*\d.]\s*/, "").trim()
          const isWarning = text.includes("不") || text.includes("禁止") || text.includes("警告")
          return (
            <div key={i} className="flex items-start gap-2 text-xs">
              <span
                className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
                  isWarning ? "bg-red-500" : "bg-emerald-500"
                }`}
              />
              <span className="text-white/70">{text}</span>
            </div>
          )
        })}
      </div>
    )
  }

  // For purpose/generic, render as paragraphs or list
  if (hasListItems || hasNumberedItems) {
    const items = lines.filter((l) => /^[-*\d.]\s/.test(l))
    return (
      <div className="space-y-1.5">
        {items.map((line, i) => {
          const text = line.replace(/^[-*\d.]\s*/, "").trim()
          return (
            <div key={i} className="flex items-start gap-2 text-xs">
              <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-white/40" />
              <span className="text-white/70">{text}</span>
            </div>
          )
        })}
      </div>
    )
  }

  // Plain text
  return (
    <p className="text-xs leading-relaxed text-white/70">
      {lines.join(" ")}
    </p>
  )
}

export function SkillVisualization({ sessionId, hideResources = false }: SkillVisualizationProps) {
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
          <div>
            <h1 className="text-lg font-semibold text-white">
              {parsed.name || skillInfo?.name || "未命名技能"}
            </h1>
            {parsed.description && (
              <p className="text-xs text-white/60">{parsed.description}</p>
            )}
          </div>
        </div>

        {/* Sections */}
        <div className="space-y-4">
          {parsed.sections.length > 0 ? (
            parsed.sections.map((section, index) => {
              const category = categorizeSection(section.title)
              const style = getCategoryStyle(category)
              const Icon = style.icon

              return (
                <div
                  key={index}
                  className={`nowheel rounded-lg border ${style.borderColor} bg-[hsl(var(--card))] p-4 max-h-60 overflow-y-auto`}
                >
                  <h3 className={`mb-3 flex items-center gap-2 text-sm font-medium ${style.color}`}>
                    <Icon size={14} />
                    {section.title}
                  </h3>
                  <SectionContent section={section} category={category} />
                </div>
              )
            })
          ) : (
            <div className="rounded-lg border border-white/10 bg-[hsl(var(--card))] p-4 text-center text-sm text-white/50">
              暂无内容节
            </div>
          )}
        </div>
      </div>

      {/* Right sidebar - Resources */}
      {!hideResources && (
        <div className="w-48 shrink-0 space-y-3">
          <div className="text-xs font-medium text-white/50 uppercase tracking-wide mb-2">
            关联资源
          </div>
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
      )}
    </div>
  )
}
