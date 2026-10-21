import { MarkdownContent, skillDisplayName } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { createContext, useContext } from "react"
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
  Zap,
} from "lucide-react"
import { MermaidDiagram } from "../MermaidDiagram"
import { sessionFileTextQueryOptions } from "@/lib/session-file-query"
import { useSkillInfo } from "../skill-editor/skill-info-query"

const SKILL_MD_PATH = "skill_data/SKILL.md"

/** 混合型:正文步骤里写了「运行流程 `x`」且 flows/x.yaml 存在,该步画实线 ⚡,点开进流程。 */
export const SkillFlowRefsContext = createContext<{ names: string[]; open: (name: string) => void } | null>(null)

const FLOW_REF_RE = /运行流程\s*`([a-z0-9][a-z0-9_-]{0,63})`/

export function referencedFlow(text: string, names: readonly string[]): string | null {
  const name = FLOW_REF_RE.exec(text)?.[1]
  return name && names.includes(name) ? name : null
}

/** 正文步骤:虚线 = 给模型的建议;引用了内部流程的一步是实线 ⚡。 */
function StepChip({ label, text }: { label: string; text: string }) {
  const refs = useContext(SkillFlowRefsContext)
  const flow = refs ? referencedFlow(text, refs.names) : null
  if (flow && refs) {
    return (
      <button
        type="button"
        onClick={() => refs.open(flow)}
        title={`固定步骤 ${flow}(点开查看)`}
        className="nodrag nopan flex items-center gap-1 rounded-md border border-amber-500/70 bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-600 hover:bg-amber-500/20"
      >
        <Zap size={12} />
        {label}
      </button>
    )
  }
  return (
    <div
      className="rounded-md border border-dashed border-muted-foreground/50 px-2 py-1 text-xs text-muted-foreground"
      title={`${text}\n灵活处理:按说明完成,需要时会问你`}
    >
      {label}
    </div>
  )
}

interface SkillVisualizationProps {
  sessionId: string
  hideResources?: boolean
  allowCanvasWheel?: boolean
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

type SectionCategory = "purpose" | "steps" | "warnings" | "prerequisites" | "tools" | "generic"

const SECTION_KEYWORDS: Record<SectionCategory, string[]> = {
  purpose: ["目的", "目标", "简介", "概述", "介绍", "说明", "何时使用"],
  steps: ["步骤", "流程", "执行", "操作", "过程", "方法"],
  warnings: ["警告", "注意", "警告项", "注意事项", "提示", "重要"],
  prerequisites: ["前置条件", "前提", "条件", "依赖", "要求", "准备", "产物规范"],
  tools: ["工具", "使用工具", "可用工具", "工具集"],
  generic: [],
}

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
        color: "text-muted-foreground",
        borderColor: "border-border",
      }
  }
}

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

  const sectionRegex = /^##\s+(.+)$/gm
  const sectionMatches: Array<{ title: string; start: number; end: number }> = []
  for (const match of content.matchAll(sectionRegex)) {
    sectionMatches.push({ title: match[1], start: match.index!, end: match.index! + match[0].length })
  }

  sectionMatches.forEach((m, i) => {
    const nextStart = i < sectionMatches.length - 1 ? sectionMatches[i + 1].start : content.length
    const sectionContent = content.slice(m.end, nextStart).trim()

    const subsectionRegex = /^###\s+(.+)$/gm
    const subsectionMatches: Array<{ title: string; start: number; end: number }> = []
    for (const subMatch of sectionContent.matchAll(subsectionRegex)) {
      subsectionMatches.push({ title: subMatch[1], start: subMatch.index!, end: subMatch.index! + subMatch[0].length })
    }

    const subsections: SubSection[] = []
    let mainContent: string[] = []

    if (subsectionMatches.length > 0) {
      const beforeFirst = sectionContent.slice(0, subsectionMatches[0].start).trim()
      if (beforeFirst) {
        mainContent = beforeFirst
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
      }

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
          <strong className="font-semibold text-foreground">{children}</strong>
        ),
      }}
    >
      {text}
    </MarkdownContent>
  )
}


function ContentLines({ lines, category }: { lines: string[]; category: SectionCategory }) {
  if (lines.length === 0) return null

  const hasListItems = lines.some((l) => /^[-*]\s/.test(l))
  const hasNumberedItems = lines.some((l) => /^\d+\.\s/.test(l))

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
              <span className="text-muted-foreground">
                <InlineMarkdown text={text} />
              </span>
            </div>
          )
        })}
      </div>
    )
  }

  if (hasListItems || hasNumberedItems) {
    const items = lines.filter((l) => /^[-*\d.]\s/.test(l))
    return (
      <div className="space-y-1.5">
        {items.map((line, i) => {
          const text = line.replace(/^[-*\d.]\s*/, "").trim()
          return (
            <div key={i} className="flex items-start gap-2 text-xs">
              <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground opacity-40" />
              <span className="text-muted-foreground">
                <InlineMarkdown text={text} />
              </span>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <p className="text-xs leading-relaxed text-muted-foreground">
      <InlineMarkdown text={lines.join(" ")} />
    </p>
  )
}

type OutlineStep = { label: string; text: string }

function subsectionSteps(subsections: SubSection[]): OutlineStep[] {
  return subsections.map((sub) => {
    let label = sub.title
    const colonIdx = Math.max(label.indexOf("："), label.indexOf(":"))
    if (colonIdx > 0) label = label.slice(colonIdx + 1).trim()
    if (label.length > 10) label = `${label.slice(0, 10)}...`
    return { label, text: [sub.title, ...sub.content].join("\n") }
  })
}

export function numberedSteps(lines: string[]): OutlineStep[] {
  // 编号项连同其后的子项(- / *)一起算一步(「运行流程 `x`」可能写在子项里);缩进已被剥掉,普通段落不算,免得列表后的说明串进最后一步
  const items: { line: string; body: string[] }[] = []
  let inFence = false
  for (const l of lines) {
    if (l.startsWith("```")) inFence = !inFence
    else if (inFence) continue
    else if (/^\d+\.\s/.test(l)) items.push({ line: l, body: [l] })
    else if (/^[-*]\s/.test(l)) items.at(-1)?.body.push(l)
  }
  return items
    .map(({ line, body }) => {
      const text = line.replace(/^\d+\.\s*/, "").replace(/\*\*/g, "").trim()
      let label = text.includes("：")
        ? text.split("：")[0]
        : text.includes(":")
          ? text.split(":")[0]
          : text.slice(0, 12)
      if (label.length > 10) label = `${label.slice(0, 10)}...`
      return { label, text: body.join("\n") }
    })
}

function StepRow({ steps }: { steps: OutlineStep[] }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="rounded-full bg-purple-500/30 px-3 py-1 text-xs text-purple-300">
        开始
      </div>
      {steps.map((step, i) => (
        <div key={i} className="flex items-center gap-2">
          <ChevronRight size={14} className="text-muted-foreground opacity-60" />
          <StepChip label={step.label} text={step.text} />
        </div>
      ))}
      <ChevronRight size={14} className="text-muted-foreground opacity-60" />
      <div className="rounded-full bg-emerald-500/30 px-3 py-1 text-xs text-emerald-300">
        完成
      </div>
    </div>
  )
}

function SectionContent({ section, category }: { section: SkillSection; category: SectionCategory }) {
  const { content, subsections, rawContent } = section

  if (/^```mermaid\s*$/m.test(rawContent)) {
    const parts = rawContent.split(/```mermaid\s*\n([\s\S]*?)```/)
    // 规范的「执行流程」一定带 Mermaid 图:图下面照样给出步骤大纲,否则 ⚡ 节点无处可画
    const outline =
      category === "steps" ? (subsections.length > 0 ? subsectionSteps(subsections) : numberedSteps(content)) : []
    if (outline.length === 0) {
      return (
        <div className="space-y-2">
          {parts.map((part, i) =>
            i % 2 === 1 ? (
              <MermaidDiagram key={i} code={part.trim()} />
            ) : part.trim() ? (
              <MarkdownContent key={i} className="prose prose-sm prose-invert max-w-none text-xs text-muted-foreground">
                {part.trim()}
              </MarkdownContent>
            ) : null,
          )}
        </div>
      )
    }
    // 有大纲时步骤原文与大纲重复,默认收起
    const prose = parts.filter((part, i) => i % 2 === 0 && part.trim()).map((part, i) => (
      <MarkdownContent key={i} className="prose prose-sm prose-invert max-w-none text-xs text-muted-foreground">
        {part.trim()}
      </MarkdownContent>
    ))
    const diagrams = parts.filter((_, i) => i % 2 === 1).map((code, i) => <MermaidDiagram key={i} code={code.trim()} />)
    return (
      <div className="space-y-2">
        {diagrams}
        <StepRow steps={outline} />
        {prose.length > 0 ? (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none">查看步骤原文</summary>
            <div className="mt-2 space-y-2">{prose}</div>
          </details>
        ) : null}
      </div>
    )
  }

  if (subsections.length > 0) {
    if (category === "steps") {
      return (
        <div className="space-y-3">
          {content.length > 0 && (
            <ContentLines lines={content} category={category} />
          )}
          <StepRow steps={subsectionSteps(subsections)} />
        </div>
      )
    }

    if (category === "tools") {
      return (
        <div className="space-y-3">
          {content.length > 0 && (
            <ContentLines lines={content} category={category} />
          )}
          <div className="grid gap-2">
            {subsections.map((sub, i) => {
              const toolName = sub.title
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
                    <p className="pl-4 text-xs text-muted-foreground">{description}</p>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    return (
      <div className="space-y-3">
        {content.length > 0 && (
          <ContentLines lines={content} category={category} />
        )}
        {subsections.map((sub, i) => (
          <div key={i} className="border-l-2 border-border pl-3">
            <h4 className="mb-1 text-xs font-medium text-foreground">{sub.title}</h4>
            <ContentLines lines={sub.content} category="generic" />
          </div>
        ))}
      </div>
    )
  }

  const hasListItems = content.some((l) => /^[-*]\s/.test(l))
  const hasNumberedItems = content.some((l) => /^\d+\.\s/.test(l))

  if (category === "steps" && hasNumberedItems) {
    return <StepRow steps={numberedSteps(content)} />
  }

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

  return <ContentLines lines={content} category={category} />
}

export function SkillVisualization({
  sessionId,
  hideResources = false,
  allowCanvasWheel = false,
}: SkillVisualizationProps) {
  const { data: skillContent, isLoading: contentLoading } = useQuery(
    sessionFileTextQueryOptions(sessionId, SKILL_MD_PATH),
  )
  const { data: skillInfo, isLoading: infoLoading } = useSkillInfo(sessionId)

  if (contentLoading || infoLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="animate-spin text-muted-foreground" size={24} />
      </div>
    )
  }

  if (!skillContent) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <p>无法加载 SKILL.md</p>
      </div>
    )
  }

  const parsed = parseSkillMarkdown(skillContent)
  const resources = skillInfo?.resources
  const allResources = [
    ...(resources?.datasource ?? []),
    ...(resources?.tools ?? []),
    ...(resources?.agent ?? []),
  ] as ResourceItem[]

  return (
    <div className="flex h-full min-h-0 overflow-auto p-4">
      <div className="flex-1 pr-4">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-purple-500/20 text-purple-400">
            <FileText size={16} />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-foreground">
              {skillDisplayName({
                skill_id: skillInfo?.skill_id,
                display_name: skillInfo?.display_name,
              }) || parsed.name || "未命名技能"}
            </h1>
            {parsed.description && (
              <p className="text-xs text-muted-foreground">{parsed.description}</p>
            )}
          </div>
        </div>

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
                  className={`${allowCanvasWheel ? "" : "nowheel"} rounded-lg border ${style.borderColor} bg-card p-4 ${hasMermaid ? "" : "max-h-60 overflow-y-auto"}`}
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
            <div className="rounded-lg border border-border bg-card p-4 text-center text-sm text-muted-foreground">
              暂无内容节
            </div>
          )}
        </div>
      </div>

      {!hideResources && (
        <div className="w-56 shrink-0 space-y-4">
          {skillInfo?.tools_by_skill && skillInfo.tools_by_skill.length > 0 && (
            <div>
              <div className="mb-2 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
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
                        <p className="mb-1.5 line-clamp-2 text-xs text-muted-foreground" title={tool.description}>
                          {tool.description.split("\n")[0]}
                        </p>
                      )}
                      {hasParams && (
                        <div className="flex flex-wrap gap-1">
                          {paramNames.map((param) => (
                            <span
                              key={param}
                              className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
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

          <div>
            <div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              关联资源
            </div>
            {allResources.length > 0 ? (
              <div className="space-y-2">
                {allResources.map((item, index) => (
                  <div
                    key={item.id || index}
                    className={`flex items-center gap-2 rounded-lg border bg-card px-3 py-2 ${getResourceColor(item, index)}`}
                  >
                    {getResourceIcon(item)}
                    <span className="text-sm text-foreground">{getResourceName(item)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-center text-xs text-muted-foreground">
                暂无资源
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
