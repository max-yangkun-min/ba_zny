import { apiFetch, apiFetchText, MarkdownContent, skillDisplayName } from "@/agent"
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
  ChevronRight,
} from "lucide-react"
import { MermaidDiagram } from "../MermaidDiagram"
import { queryKeys } from "@/lib/query-keys"

interface SkillVisualizationProps {
  sessionId: string
  hideResources?: boolean
  allowCanvasWheel?: boolean
}

interface ToolParameter {
  title?: string
  type: string
  description?: string
}

interface ToolBySkill {
  name: string
  description: string
  parameters: {
    type: string
    properties: Record<string, ToolParameter>
    required?: string[]
  }
}

interface SkillInfo {
  skill_id: string | null
  display_name?: string | null
  description: string | null
  resources: {
    datasource: ResourceItem[]
    knowledge: ResourceItem[]
    tools: ResourceItem[]
    agent: ResourceItem[]
  }
  tools_by_skill?: ToolBySkill[]
}

interface ResourceItem {
  id: string
  name?: string
  type?: string
  subtype?: string
  _filename?: string
  [key: string]: unknown
}

interface SubSection {
  title: string
  content: string[]
}

interface SkillSection {
  title: string
  content: string[]
  subsections: SubSection[]
  rawContent: string
}

// Section category types
type SectionCategory = "purpose" | "steps" | "warnings" | "prerequisites" | "tools" | "generic"

// Keywords to categorize sections
const SECTION_KEYWORDS: Record<SectionCategory, string[]> = {
  purpose: ["目的", "目标", "简介", "概述", "介绍", "说明", "何时使用"],
  steps: ["步骤", "流程", "执行", "操作", "过程", "方法"],
  warnings: ["警告", "注意", "警告项", "注意事项", "提示", "重要"],
  prerequisites: ["前置条件", "前提", "条件", "依赖", "要求", "准备", "产物规范"],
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
      return {
        icon: Info,
        color: "text-[hsl(var(--muted-foreground))]",
        borderColor: "border-[hsl(var(--border))]",
      }
  }
}

// Parse markdown content into sections with subsections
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
  const sectionMatches: Array<{ title: string; start: number; end: number }> = []
  for (const match of content.matchAll(sectionRegex)) {
    sectionMatches.push({ title: match[1], start: match.index!, end: match.index! + match[0].length })
  }

  sectionMatches.forEach((m, i) => {
    const nextStart = i < sectionMatches.length - 1 ? sectionMatches[i + 1].start : content.length
    const sectionContent = content.slice(m.end, nextStart).trim()

    // Parse subsections by ### headers within this section
    const subsectionRegex = /^###\s+(.+)$/gm
    const subsectionMatches: Array<{ title: string; start: number; end: number }> = []
    for (const subMatch of sectionContent.matchAll(subsectionRegex)) {
      subsectionMatches.push({ title: subMatch[1], start: subMatch.index!, end: subMatch.index! + subMatch[0].length })
    }

    const subsections: SubSection[] = []
    let mainContent: string[] = []

    if (subsectionMatches.length > 0) {
      // Content before first subsection
      const beforeFirst = sectionContent.slice(0, subsectionMatches[0].start).trim()
      if (beforeFirst) {
        mainContent = beforeFirst
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
      }

      // Parse each subsection
      subsectionMatches.forEach((sub, j) => {
        const subNextStart = j < subsectionMatches.length - 1 ? subsectionMatches[j + 1].start : sectionContent.length
        const subContent = sectionContent.slice(sub.end, subNextStart).trim()
        const subLines = subContent
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 0)

        subsections.push({
          title: sub.title,
          content: subLines,
        })
      })
    } else {
      // No subsections, all content is main content
      mainContent = sectionContent
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
    }

    result.sections.push({
      title: m.title,
      content: mainContent,
      subsections,
      rawContent: sectionContent,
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

function InlineMarkdown({ text }: { text: string }) {
  return (
    <MarkdownContent
      className="inline"
      components={{
        p: ({ children }) => <>{children}</>,
        strong: ({ children }) => (
          <strong className="font-semibold text-[hsl(var(--foreground))]">{children}</strong>
        ),
      }}
    >
      {text}
    </MarkdownContent>
  )
}

// Render content lines (list items or plain text)

function ContentLines({ lines, category }: { lines: string[]; category: SectionCategory }) {
  if (lines.length === 0) return null

  const hasListItems = lines.some((l) => /^[-*]\s/.test(l))
  const hasNumberedItems = lines.some((l) => /^\d+\.\s/.test(l))

  // For warnings/prerequisites, render with colored indicators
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
          const isWarning = text.includes("不") || text.includes("禁止") || text.includes("警告") || text.includes("必须")
          return (
            <div key={i} className="flex items-start gap-2 text-xs">
              <span
                className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
                  isWarning ? "bg-orange-500" : "bg-emerald-500"
                }`}
              />
              <span className="text-[hsl(var(--muted-foreground))]">
                <InlineMarkdown text={text} />
              </span>
            </div>
          )
        })}
      </div>
    )
  }

  // For list items, render as bullet points
  if (hasListItems || hasNumberedItems) {
    const items = lines.filter((l) => /^[-*\d.]\s/.test(l))
    return (
      <div className="space-y-1.5">
        {items.map((line, i) => {
          const text = line.replace(/^[-*\d.]\s*/, "").trim()
          return (
            <div key={i} className="flex items-start gap-2 text-xs">
              <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-[hsl(var(--muted-foreground))] opacity-40" />
              <span className="text-[hsl(var(--muted-foreground))]">
                <InlineMarkdown text={text} />
              </span>
            </div>
          )
        })}
      </div>
    )
  }

  // Plain text
  return (
    <p className="text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">
      <InlineMarkdown text={lines.join(" ")} />
    </p>
  )
}

// Render section content based on its type
function SectionContent({ section, category }: { section: SkillSection; category: SectionCategory }) {
  const { content, subsections, rawContent } = section

  // If section contains a fenced mermaid code block, render diagram alongside surrounding text
  if (/^```mermaid\s*$/m.test(rawContent)) {
    const parts = rawContent.split(/```mermaid\s*\n([\s\S]*?)```/)
    // Keep paragraphs, links and inline formatting around the diagram intact.
    // ContentLines drops non-list lines whenever the same block has a list.
    return (
      <div className="space-y-2">
        {parts.map((part, i) =>
          i % 2 === 1 ? (
            <MermaidDiagram key={i} code={part.trim()} />
          ) : part.trim() ? (
            <MarkdownContent
              key={i}
              className="prose prose-sm prose-invert max-w-none text-xs text-[hsl(var(--muted-foreground))]"
            >
              {part.trim()}
            </MarkdownContent>
          ) : null,
        )}
      </div>
    )
  }

  // If has subsections, handle specially based on category
  if (subsections.length > 0) {
    // Steps category with subsections: render as flow diagram
    if (category === "steps") {
      return (
        <div className="space-y-3">
          {/* Main content if any */}
          {content.length > 0 && (
            <ContentLines lines={content} category={category} />
          )}
          {/* Steps flow */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="rounded-full bg-purple-500/30 px-3 py-1 text-xs text-purple-300">
              开始
            </div>
            {subsections.map((sub, i) => {
              // Extract step name from title like "步骤 1：创建射击任务" -> "创建射击任务"
              let stepName = sub.title
              const colonIdx = Math.max(stepName.indexOf("："), stepName.indexOf(":"))
              if (colonIdx > 0) {
                stepName = stepName.slice(colonIdx + 1).trim()
              }
              // Shorten if too long
              if (stepName.length > 10) {
                stepName = `${stepName.slice(0, 10)}...`
              }
              return (
                <div key={i} className="flex items-center gap-2">
                  <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))] opacity-60" />
                  <div
                    className="rounded-md border border-blue-500/50 bg-blue-500/10 px-2 py-1 text-xs text-blue-300"
                    title={sub.title}
                  >
                    {stepName}
                  </div>
                </div>
              )
            })}
            <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))] opacity-60" />
            <div className="rounded-full bg-emerald-500/30 px-3 py-1 text-xs text-emerald-300">
              完成
            </div>
          </div>
        </div>
      )
    }

    // Tools category with subsections: render as tool cards
    if (category === "tools") {
      return (
        <div className="space-y-3">
          {/* Main content if any */}
          {content.length > 0 && (
            <ContentLines lines={content} category={category} />
          )}
          {/* Tool cards */}
          <div className="grid gap-2">
            {subsections.map((sub, i) => {
              // Tool name is the title (may include params like "check_status(task_id: str)")
              const toolName = sub.title
              // Description is the content
              const description = sub.content.join(" ").slice(0, 100) + (sub.content.join(" ").length > 100 ? "..." : "")
              return (
                <div
                  key={i}
                  className="rounded-md border border-cyan-500/30 bg-cyan-500/5 p-2"
                >
                  <div className="flex items-center gap-1.5 mb-1">
                    <Wrench size={12} className="text-cyan-400" />
                    <span className="text-xs font-medium text-cyan-300 font-mono">{toolName}</span>
                  </div>
                  {description && (
                    <p className="pl-4 text-xs text-[hsl(var(--muted-foreground))]">{description}</p>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    // Generic subsections: render with titles
    return (
      <div className="space-y-3">
        {/* Main content if any */}
        {content.length > 0 && (
          <ContentLines lines={content} category={category} />
        )}
        {/* Subsections */}
        {subsections.map((sub, i) => (
          <div key={i} className="border-l-2 border-[hsl(var(--border))] pl-3">
            <h4 className="mb-1 text-xs font-medium text-[hsl(var(--foreground))]">{sub.title}</h4>
            <ContentLines lines={sub.content} category="generic" />
          </div>
        ))}
      </div>
    )
  }

  // No subsections - check content type
  const hasListItems = content.some((l) => /^[-*]\s/.test(l))
  const hasNumberedItems = content.some((l) => /^\d+\.\s/.test(l))

  // For steps category with numbered items (no subsections), render as flow
  if (category === "steps" && hasNumberedItems) {
    const numberedItems = content.filter((l) => /^\d+\.\s/.test(l))
    return (
      <div className="flex flex-wrap items-center gap-2">
        <div className="rounded-full bg-purple-500/30 px-3 py-1 text-xs text-purple-300">
          开始
        </div>
        {numberedItems.map((line, i) => {
          const text = line.replace(/^\d+\.\s*/, "").replace(/\*\*/g, "").trim()
          let stepName = text.includes("：")
            ? text.split("：")[0]
            : text.includes(":")
              ? text.split(":")[0]
              : text.slice(0, 12)
          if (stepName.length > 10) {
            stepName = `${stepName.slice(0, 10)}...`
          }
          return (
            <div key={i} className="flex items-center gap-2">
              <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))] opacity-60" />
              <div className="rounded-md border border-blue-500/50 bg-blue-500/10 px-2 py-1 text-xs text-blue-300">
                {stepName}
              </div>
            </div>
          )
        })}
        <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))] opacity-60" />
        <div className="rounded-full bg-emerald-500/30 px-3 py-1 text-xs text-emerald-300">
          完成
        </div>
      </div>
    )
  }

  // For tools category, render as tool badges
  if (category === "tools") {
    const toolItems = hasListItems
      ? content.filter((l) => /^[-*]\s/.test(l))
      : hasNumberedItems
        ? content.filter((l) => /^\d+\.\s/.test(l))
        : content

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

  // Default: use ContentLines
  return <ContentLines lines={content} category={category} />
}

export function SkillVisualization({
  sessionId,
  hideResources = false,
  allowCanvasWheel = false,
}: SkillVisualizationProps) {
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
    queryKey: queryKeys.sessions.skillInfo(sessionId),
    queryFn: async () => {
      return apiFetch<SkillInfo>(
        `/api/sessions/${encodeURIComponent(sessionId)}/skill-info`,
      )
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
            <h1 className="text-lg font-semibold text-[hsl(var(--foreground))]">
              {skillDisplayName({
                skill_id: skillInfo?.skill_id,
                display_name: skillInfo?.display_name,
              }) || parsed.name || "未命名技能"}
            </h1>
            {parsed.description && (
              <p className="text-xs text-[hsl(var(--muted-foreground))]">{parsed.description}</p>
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
              const hasMermaid = /```mermaid\s*\n/.test(section.rawContent)

              return (
                <div
                  key={index}
                  className={`${allowCanvasWheel ? "" : "nowheel"} rounded-lg border ${style.borderColor} bg-[hsl(var(--card))] p-4 ${hasMermaid ? "" : "max-h-60 overflow-y-auto"}`}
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
            <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-center text-sm text-[hsl(var(--muted-foreground))]">
              暂无内容节
            </div>
          )}
        </div>
      </div>

      {/* Right sidebar - Tools & Resources */}
      {!hideResources && (
        <div className="w-56 shrink-0 space-y-4">
          {/* Embedded Tools Section */}
          {skillInfo?.tools_by_skill && skillInfo.tools_by_skill.length > 0 && (
            <div>
              <div className="mb-2 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
                <Wrench size={12} />
                SKILL内嵌工具
              </div>
              <div className="space-y-2">
                {skillInfo.tools_by_skill.map((tool, index) => {
                  const paramNames = tool.parameters?.required || Object.keys(tool.parameters?.properties || {})
                  const hasParams = paramNames.length > 0
                  return (
                    <div
                      key={index}
                      className="rounded-lg border border-cyan-500/30 bg-cyan-500/5 p-2.5"
                    >
                      <div className="flex items-center gap-1.5 mb-1">
                        <Wrench size={12} className="text-cyan-400 shrink-0" />
                        <span className="text-xs font-medium text-cyan-300 font-mono truncate" title={tool.name}>
                          {tool.name}
                        </span>
                      </div>
                      {tool.description && (
                        <p className="mb-1.5 line-clamp-2 text-xs text-[hsl(var(--muted-foreground))]" title={tool.description}>
                          {tool.description.split("\n")[0]}
                        </p>
                      )}
                      {hasParams && (
                        <div className="flex flex-wrap gap-1">
                          {paramNames.map((param) => (
                            <span
                              key={param}
                              className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]"
                              title={tool.parameters?.properties?.[param]?.type}
                            >
                              {param}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Resources Section */}
          <div>
            <div className="mb-2 text-xs font-medium uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
              关联资源
            </div>
            {allResources.length > 0 ? (
              <div className="space-y-2">
                {allResources.map((item, index) => (
                  <div
                    key={item.id || index}
                    className={`flex items-center gap-2 rounded-lg border bg-[hsl(var(--card))] px-3 py-2 ${getResourceColor(item, index)}`}
                  >
                    {getResourceIcon(item)}
                    <span className="text-sm text-[hsl(var(--foreground))]">{getResourceName(item)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-center text-xs text-[hsl(var(--muted-foreground))]">
                暂无资源
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
